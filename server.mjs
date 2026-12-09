import http from 'node:http';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { brokerClient } from './broker-client.mjs';
import { RenderCache } from './cache.mjs';
import { socialPoster } from './social-poster.mjs';
import { sourceFromUrl, resolveSource } from './source.mjs';
import { buildLinks, escapeHtml } from './public/links.mjs';
import { homePage, playerPage, sharePage, siteAssets } from './site.mjs';

const KB=1024, formLimit=800*KB;
const formats={png:'image/png',gif:'image/gif',mp4:'video/mp4'};
const problems=new Map(Object.entries({
  bad_input:[400,'Supply exactly one valid source or public HTTPS URL.'],too_large:[413,'Input exceeds the size limit.'],
  link_too_long:[414,'This link is too long. Use a source URL instead.'],unsupported_source:[415,'Unsupported source representation.'],
  invalid_program:[422,'The Scroll program or its timeline could not be rendered.'],upstream_failed:[502,'Could not retrieve the source.'],
  busy:[429,'All render slots are busy. Try again shortly.'],sandbox_unavailable:[503,'The isolated render worker is unavailable.'],
  deadline:[504,'The operation exceeded its deadline.'],render_failed:[500,'Could not produce this render.'],
  not_found:[404,'Not found.'],method_not_allowed:[405,'Method not allowed.'],range:[416,'Requested byte range is not satisfiable.']
}));
const error=code=>Object.assign(new Error(code),{code});
const webpagePolicy="default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
function originFor(input) {
  const u=new URL(input);
  if (u.origin!==input.replace(/\/$/,'') || (u.protocol!=='https:' && !(u.protocol==='http:' && ['127.0.0.1','[::1]','localhost'].includes(u.hostname)))) throw new Error('PUBLIC_ORIGIN must be an HTTPS origin (HTTP is permitted on loopback).');
  return u.origin;
}
function playerPolicy(origin) {
  // The HTTP exception is only for a loopback deployment, never a public player.
  const ancestors=origin.startsWith('https:')?'https:':"https: 'self' http://127.0.0.1:* http://localhost:*";
  return `default-src 'none'; script-src 'none'; style-src 'self'; img-src 'self'; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors ${ancestors}`;
}
function oEmbed(origin,input) {
  const {player,socialPoster}=buildLinks(origin,input,'mp4');
  const width=1200,height=630;
  return JSON.stringify({
    version:'1.0',type:'video',provider_name:'Scryer',provider_url:origin,width,height,
    html:`<iframe src="${escapeHtml(player)}" width="${width}" height="${height}" title="Scryer video" allowfullscreen></iframe>`,
    thumbnail_url:socialPoster,thumbnail_width:width,thumbnail_height:height,
  });
}
function decodeField(s) {try{return decodeURIComponent(s.replace(/\+/g,' '));}catch{throw error('bad_input');}}
function inputFromForm(s,bundledSources) {
  if (!s || s.includes('&')) throw error('bad_input');
  const eq=s.indexOf('=');if(eq<1)throw error('bad_input');
  const key=decodeField(s.slice(0,eq)), value=decodeField(s.slice(eq+1));
  if((key!=='source' && key!=='url') || !value.trim() || value.includes('\0'))throw error('bad_input');
  if(Buffer.byteLength(value)>256*KB)throw error('too_large');
  // A served example is already in memory. Exact lookup also supports the
  // workstation's loopback origin without ever allowing a loopback fetch.
  if(key==='url' && bundledSources.has(value))return {url:value};
  return key==='source'?{source:value}:sourceFromUrl(value);
}
async function readForm(req) {
  if(!/^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type']??'') || (req.headers['content-encoding']??'identity')!=='identity')throw error('unsupported_source');
  if(Number(req.headers['content-length'])>formLimit)throw error('too_large');
  const chunks=[];let bytes=0;
  for await(const chunk of req.iterator({destroyOnReturn:false})) {bytes+=chunk.length;if(bytes>formLimit)throw error('too_large');chunks.push(chunk);}
  try{return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,bytes));}catch{throw error('bad_input');}
}
function rangeFor(header,total) {
  const m=/^bytes=(\d*)-(\d*)$/.exec(header);if(!m || (!m[1]&&!m[2]))throw error('range');
  const start=m[1]?Number(m[1]):Math.max(0,total-Number(m[2])), end=m[1]&&m[2]?Math.min(total-1,Number(m[2])):total-1;
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start> end||start>=total)throw error('range');return [start,end];
}
function send(req,res,status,type,body,headers={}) {
  if(res.destroyed)return;
  res.writeHead(status,{'Content-Type':type,'Content-Length':Buffer.byteLength(body),'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',...headers});
  // Keep the admission slot until the bytes flush. Cache eviction alone cannot
  // release a large response still referenced by a slow client.
  return new Promise(resolve=>{
    const timer=setTimeout(()=>res.destroy(),15000);
    const done=()=>{clearTimeout(timer);res.off('finish',done);res.off('close',done);resolve();};
    res.once('finish',done);res.once('close',done);res.end(req.method==='HEAD'?undefined:body);
  });
}
export function createService({publicOrigin='http://127.0.0.1:8787',twitterSite,worker=brokerClient(),resolver=resolveSource,cache=new RenderCache()}={}) {
  if(twitterSite!==undefined && (typeof twitterSite!=='string' || !/^@[A-Za-z0-9_]{1,15}$/.test(twitterSite))) throw new Error('TWITTER_SITE must be an @handle with 1–15 letters, digits or underscores.');
  const origin=originFor(publicOrigin),home=homePage(origin),playerCsp=playerPolicy(origin);
  // These are the exact, already-loaded public assets, not paths supplied by callers.
  const bundledSources=new Map();
  for(const [path,asset] of siteAssets) if(/^\/examples\/[^/]+\.scroll$/.test(path)) bundledSources.set(origin+path,asset.body);
  let active=0,resolving=0;
  const server=http.createServer({maxHeaderSize:16*KB,headersTimeout:10000,requestTimeout:15000,connectionsCheckingInterval:1000},async(req,res)=>{
    let admitted=false;const life=new AbortController();res.once('close',()=>life.abort());
    try{
      const target=req.url; if(Buffer.byteLength(target)>8192)throw error('link_too_long');
      const q=target.indexOf('?'),path=q<0?target:target.slice(0,q),query=q<0?'':target.slice(q+1);
      const view=/^\/view\/(png|gif|mp4)$/.exec(path),media=/^\/media\/render\.(png|gif|mp4)$/.exec(path),asset=siteAssets.get(path);
      const poster=path==='/media/poster.png',player=path==='/view/player',embed=path==='/view/oembed';
      if(!view && !player && !embed && !media && !poster && !asset && path!=='/')throw error('not_found');
      if(!['HEAD','GET'].includes(req.method) && !(media && req.method==='POST')) {res.setHeader('Allow',media?'GET, HEAD, POST':'GET, HEAD');throw error('method_not_allowed');}
      if(asset || path==='/') { if(query)throw error('bad_input'); await send(req,res,200,asset?asset.type:'text/html; charset=utf-8',asset?asset.body:home,{'Content-Security-Policy':webpagePolicy});return; }
      if(active>=20)throw error('busy');active++;admitted=true;
      if(req.method==='POST' && q!==-1)throw error('bad_input');
      const input=inputFromForm(req.method==='POST'?await readForm(req):query,bundledSources);
      // Discovery and the sterile player describe media; neither needs its bytes or a compiler.
      if(player || embed) {
        const headers={'Cache-Control':'public, max-age=60'};
        if(player) await send(req,res,200,'text/html; charset=utf-8',playerPage({origin,input}),{...headers,'Content-Security-Policy':playerCsp});
        else await send(req,res,200,'application/json; charset=utf-8',oEmbed(origin,input),{...headers,'Access-Control-Allow-Origin':'*'});
        return;
      }
      const format=poster?'png':(view??media)[1];
      const read=async signal=>{if(resolving>=8)throw error('busy');resolving++;try{return await resolver(input,{signal});}finally{resolving--;}};
      const source=bundledSources.get(input.url) ?? (input.url?await cache.get('url:'+input.url,60000,life.signal,read):await read(life.signal));
      const engine=await worker.engine(life.signal),digest=createHash('sha256').update(source).digest('hex'),key=JSON.stringify([engine,digest]);
      const compile=signal=>cache.get('html:'+key,Infinity,signal,s=>worker.compile(source,engine,s));
      // A bot can read a warm poster even after the compiled product was evicted.
      const compiled=poster?undefined:await compile(life.signal);
      const cc={'Cache-Control':req.method==='POST'?'no-store':'public, max-age=60','X-Scryer-Source-Sha256':digest};
      const render=(kind,signal)=>cache.get(kind+':'+key,Infinity,signal,async s=>worker.capture(compiled??await compile(s),kind,engine,s));
      // All share formats use the timeline's PNG poster, never an animation's
      // first frame. The nested flight belongs to the cache, not the first bot.
      const bytesForPoster=()=>cache.get('poster:'+key,Infinity,life.signal,async s=>socialPoster(await render('png',s),s));
      if(view){
        const body=sharePage({origin,input,format,title:compiled.title,description:compiled.description,twitterSite});
        await bytesForPoster();
        await send(req,res,200,'text/html; charset=utf-8',body,{...cc,'Content-Security-Policy':webpagePolicy});return;
      }
      let bytes=poster?await bytesForPoster():await render(format,life.signal);
      let status=200;const headers={...cc,'Content-Disposition':`inline; filename="${poster?'poster.png':'render.'+format}"`,'Access-Control-Allow-Origin':'*'};
      if(format==='mp4') {headers['Accept-Ranges']='bytes';if(req.headers.range) {let range;try{range=rangeFor(req.headers.range,bytes.length);}catch(e){res.setHeader('Content-Range','bytes */'+bytes.length);throw e;}const [a,b]=range;headers['Content-Range']=`bytes ${a}-${b}/${bytes.length}`;bytes=bytes.subarray(a,b+1);status=206;}}
      await send(req,res,status,formats[format],bytes,headers);
    }catch(e){
      if(res.headersSent||res.destroyed)return;const code=problems.has(e?.code)?e.code:'render_failed';const [status,message]=problems.get(code);
      const line=code==='invalid_program'&&Number.isSafeInteger(e.line)&&e.line>0&&e.line<=256*KB?e.line:undefined;
      await send(req,res,status,'application/json; charset=utf-8',JSON.stringify({error:code,message,line}),{'Cache-Control':'no-store',...(code==='busy'?{'Retry-After':'5'}:{}),...(!req.complete?{Connection:'close'}:{})});
    } finally{if(admitted)active--;}
  });
  server.maxConnections=64;
  server.maxRequestsPerSocket=1;
  return server;
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const port=Number(process.env.PORT||8787),origin=process.env.PUBLIC_ORIGIN||`http://127.0.0.1:${port}`;
  createService({publicOrigin:origin,twitterSite:process.env.TWITTER_SITE}).listen(port,'127.0.0.1',()=>console.log(`Scryer listening on 127.0.0.1:${port}`));
}
