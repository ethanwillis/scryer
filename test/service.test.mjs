import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { DomUtils, parseDocument } from 'htmlparser2';
import { PNG } from 'pngjs';
import { createService } from '../server.mjs';
import { RenderCache } from '../cache.mjs';

const width = 1200, height = 630;
const bodyBytes = async response => Buffer.from(await response.arrayBuffer());
function solidPng(generation, deflateLevel = 6) {
  const pixel = Buffer.from([generation & 255, 68, 201, 255]);
  return PNG.sync.write({width, height, data: Buffer.alloc(width * height * 4, pixel)}, {filterType: 0, deflateLevel, deflateStrategy: 0});
}
async function fixture(t, {capture, ...overrides}={}) {
  let compiles=0;
  const formats=[];
  const worker={
    engine:async()=>'test-image-id',
    compile:async source=>({title:source,description:'A & B',generation:++compiles}),
    capture:async(c,format,...rest)=>{
      formats.push(format);
      if (capture) return capture(c,format,...rest);
      return format==='png'?solidPng(c.generation):Buffer.from(`test-${c.generation}-bytes`);
    },
  };
  const http=createService({publicOrigin:'https://cards.example',worker,...overrides}); http.listen(0,'127.0.0.1');await once(http,'listening');
  t.after(()=>new Promise(done=>{http.closeAllConnections();http.close(done);}));
  return {get:(url,opts)=>fetch(`http://127.0.0.1:${http.address().port}${url}`,opts),formats,counts:()=>[compiles,formats.length]};
}
test('attribute text, media URLs, and canonical URLs have separate escaping rules',async t=>{
  const s=await fixture(t), query=new URLSearchParams({source:'title A+B 100% <img/p> & "x"'});
  const response=await s.get(`/view/mp4?${query}`);assert.equal(response.status,200);const html=await response.text();
  assert.ok(html.includes('A+B 100% &lt;img/p&gt;'));assert.ok(!html.includes('<img/p>'));
  assert.ok(html.includes(`https://cards.example/media/render.png?${query}`));assert.ok(html.includes(`https://cards.example/media/render.mp4?${query}`));
  const image=DomUtils.findOne(el=>el.name==='meta' && el.attribs.property==='og:image',parseDocument(html).children);
  assert.equal(image?.attribs.content,`https://cards.example/media/poster.png?${query}`);
  assert.deepEqual(s.formats,['png']);
});

async function getAndHead(s,path) {
  const get=await s.get(path,{headers:{'X-Forwarded-Host':'somewhere-else.example'}});
  assert.equal(get.status,200);
  const body=await get.text();
  assert.equal(get.headers.get('content-length'),String(Buffer.byteLength(body)));
  assert.equal(get.headers.get('cache-control'),'public, max-age=60');
  const head=await s.get(path,{method:'HEAD'});
  assert.equal(head.status,200);
  for(const key of ['content-length','content-type','content-security-policy','access-control-allow-origin','cache-control'])
    assert.equal(head.headers.get(key),get.headers.get(key),`HEAD ${key}`);
  assert.equal(await head.text(),'');
  return {body,headers:get.headers};
}

test('oEmbed and its frameable player describe only same-origin media, without a resolver or worker',async t=>{
  const unavailable=async()=>{assert.fail('Metadata must not access the renderer or resolver');};
  const s=await fixture(t,{worker:{engine:unavailable},resolver:unavailable});
  const origin='https://cards.example';
  for(const input of [{source:'title 50% + <span data-program>café</span> & "quote"'},{url:'https://source.example.org/video.scroll?v=A%2BB&n=2'}]) {
    const query='?'+new URLSearchParams(input);
    const embed=await getAndHead(s,'/view/oembed'+query);
    assert.match(embed.headers.get('content-type'),/^application\/json\b/);
    assert.equal(embed.headers.get('access-control-allow-origin'),'*');
    assert.equal(embed.headers.get('access-control-allow-credentials'),null);
    const data=JSON.parse(embed.body);
    assert.equal(data.version,'1.0');assert.equal(data.type,'video');
    assert.equal(data.provider_name,'Scryer');assert.equal(data.provider_url,origin);
    assert.deepEqual([data.width,data.height,data.thumbnail_width,data.thumbnail_height],[width,height,width,height]);
    assert.equal(data.thumbnail_url,origin+'/media/poster.png'+query);
    const markup=DomUtils.findAll(()=>true,parseDocument(data.html).children);
    assert.deepEqual(markup.map(el=>el.name),['iframe']);
    const {src,srcdoc,width:w,height:h}=markup[0].attribs;
    assert.equal(src,origin+'/view/player'+query);
    assert.equal(srcdoc,undefined);assert.deepEqual([w,h],[String(width),String(height)]);

    const url=new URL(src);
    const player=await getAndHead(s,url.pathname+url.search);
    assert.match(player.headers.get('content-type'),/^text\/html\b/);
    assert.equal(player.headers.get('x-frame-options'),null);
    assert.equal(player.headers.get('referrer-policy'),'no-referrer');
    const policy=player.headers.get('content-security-policy').split(';').map(s=>s.trim());
    for(const rule of ["default-src 'none'","script-src 'none'","style-src 'self'","img-src 'self'","media-src 'self'","base-uri 'none'","form-action 'none'",'frame-ancestors https:'])
      assert.ok(policy.includes(rule),`Missing player CSP: ${rule}`);
    const tags=DomUtils.findAll(()=>true,parseDocument(player.body).children);
    assert.ok(!tags.some(el=>['script','iframe','object','embed','form','style'].includes(el.name) ||
      Object.keys(el.attribs).some(name=>name.startsWith('on') || name==='style' || name==='data-program')));
    const videos=tags.filter(el=>el.name==='video');
    assert.equal(videos.length,1);
    const video=videos[0].attribs;
    for(const flag of ['controls','playsinline','muted','loop']) assert.ok(flag in video,flag);
    assert.equal(new URL(video.src || tags.find(el=>el.name==='source')?.attribs.src,src).href,origin+'/media/render.mp4'+query);
    assert.equal(new URL(video.poster,src).href,data.thumbnail_url);
  }
});

test('lightweight player and oEmbed requests still share the global admission limit', {timeout:10000},async t=>{
  const full=Promise.withResolvers(),release=Promise.withResolvers();let started=0;
  const s=await fixture(t,{worker:{async engine(){
    if(++started===20) full.resolve();
    await release.promise;throw Object.assign(new Error(),{code:'sandbox_unavailable'});
  }}});
  const holders=Array.from({length:20},(_,n)=>s.get('/media/render.png?source='+n,{method:'HEAD'}));
  try {
    await Promise.race([full.promise,Promise.race(holders).then(()=>assert.fail('Failed to reserve 20 slots'))]);
    for(const [path,method] of [['/view/player','GET'],['/view/oembed','HEAD']]) {
      const waiting=await s.get(path+'?source=clip',{method});
      assert.equal(waiting.status,429);
      assert.equal(waiting.headers.get('retry-after'),'5');
      await waiting.arrayBuffer();
    }
  } finally {release.resolve();await Promise.all(holders);}
});

test('the frame exception does not apply to the home or share page; only a configured X publisher is emitted',async t=>{
  for(const twitterSite of [undefined,'@snickerdo0dle']) {
    const s=await fixture(t,{twitterSite});
    for(const path of ['/','/view/gif?source=publisher']) {
      const response=await s.get(path);
      assert.equal(response.status,200);
      assert.match(response.headers.get('content-security-policy'),/(?:^|;\s*)frame-ancestors 'none'(?:;|$)/);
      const doc=parseDocument(await response.text());
      if(path!=='/') {
        const sites=DomUtils.findAll(el=>el.name==='meta' && el.attribs.name==='twitter:site',doc.children);
        assert.deepEqual(sites.map(el=>el.attribs.content),twitterSite?[twitterSite]:[]);
      }
    }
  }
  for(const twitterSite of ['missing_at','@','@abcdefghijklmno1','@name.org','@name\n','@name"'])
    assert.throws(()=>createService({twitterSite}),/TWITTER_SITE/);
});

test('cold GET and HEAD share pages prepare the advertised still for an independent bot',async t=>{
  // Too big for this cache to retain the full PNG. If the view warmed only
  // render.png (or computed a poster without caching it), the bot would render again.
  const original=solidPng(17,0);
  assert.ok(original.length>700_000);
  const s=await fixture(t,{capture:()=>original,cache:new RenderCache({maxBytes:700_000,maxEntries:1})});
  for (const [method,format] of [['GET','gif'],['HEAD','mp4'],['HEAD','png']]) {
    const query=new URLSearchParams({source:`# Cold ${method} ${format}`});
    const before=s.formats.length;
    const share=await s.get(`/view/${format}?${query}`,{method});
    assert.equal(share.status,200);
    assert.deepEqual(s.formats.slice(before),['png'],'success must wait for the PNG, not render the selected animation');
    const expected=`https://cards.example/media/poster.png?${query}`;
    let url=new URL(expected);
    if (method==='HEAD') assert.equal(await share.text(),'');
    else {
      const doc=parseDocument(await share.text());
      const meta=DomUtils.findOne(el=>el.name==='meta' && el.attribs.property==='og:image',doc.children);
      url=new URL(meta.attribs.content);
      assert.equal(url.href,expected);
    }
    const warmCounts=s.counts();
    // No studio state, Cookie, Referer, or special Accept header.
    const bot=await s.get(url.pathname+url.search,{headers:{'User-Agent':'Discordbot/2.0',Accept:'*/*'}});
    const bytes=await bodyBytes(bot);
    assert.equal(bot.status,200);
    assert.equal(bot.headers.get('content-type'),'image/png');
    assert.equal(bot.headers.get('access-control-allow-origin'),'*');
    assert.equal(bot.headers.get('cache-control'),'public, max-age=60');
    assert.equal(bot.headers.get('x-scryer-source-sha256'),share.headers.get('x-scryer-source-sha256'));
    assert.ok(bytes.length<600_000);
    assert.deepEqual([...PNG.sync.read(bytes).data.subarray(0,4)],[17,68,201,255]);
    assert.deepEqual(s.formats.slice(before),['png']);
    assert.deepEqual(s.counts(),warmCounts,'the independent GET must need neither capture nor compilation');
  }
});

test('an oversized, detailed PNG yields a decodable social image without changing or recapturing the download',async t=>{
  // High-entropy pixels, not a tiny image padded with ancillary bytes.
  const data=Buffer.alloc(width*height*4);
  let noise=0x1e355ced;
  for(let p=0;p<data.length;p+=4) {
    noise^=noise<<13;noise^=noise>>>17;noise^=noise<<5;
    data[p]=noise & 255;data[p+1]=(noise>>>8) & 255;data[p+2]=(noise>>>16) & 255;data[p+3]=255;
  }
  const original=PNG.sync.write({width,height,data},{filterType:0});
  assert.ok(original.length>600_000);
  const s=await fixture(t,{capture:()=>original}),query='?source=detailed';
  const full=()=>s.get('/media/render.png'+query);
  assert.ok((await bodyBytes(await full())).equals(original)); // hot direct PNG, cold share
  const share=await s.get('/view/mp4'+query,{method:'HEAD'});
  assert.equal(share.status,200);
  const path='/media/poster.png'+query;
  const response=await s.get(path,{headers:{Accept:'image/webp, image/png;q=0.5'}});
  assert.equal(response.status,200);
  assert.equal(response.headers.get('content-type'),'image/png');
  const poster=await bodyBytes(response);
  assert.ok(poster.length<600_000);
  const decoded=PNG.sync.read(poster);
  assert.deepEqual([decoded.width,decoded.height],[width,height]);
  // Sample across the image: a logo, solid color, or scrambled/reordered
  // pixels could all fit the size limit but wouldn't depict this render.
  let difference=0,samples=0;
  for(let p=0;p<data.length;p+=4*97) for(let c=0;c<3;c++) {
    difference+=Math.abs(decoded.data[p+c]-data[p+c]);samples++;
  }
  assert.ok(difference/samples<36,'poster colors must track the original pixels');
  const head=await s.get(path,{method:'HEAD'});
  assert.equal(head.status,200);
  assert.equal(head.headers.get('content-length'),String(poster.length));
  assert.equal(await head.text(),'');
  assert.ok((await bodyBytes(await full())).equals(original));
  assert.deepEqual(s.formats,['png']);
});

test('failed poster preparation fails the share response and is retryable',async t=>{
  let fail=true;
  const small=solidPng(9);
  assert.ok(small.length<600_000);
  const s=await fixture(t,{capture:()=>{
    if (fail) throw Object.assign(new Error('private capture diagnostic'),{code:'busy'});
    return small;
  }});
  for (const method of ['HEAD','GET']) {
    const failed=await s.get('/view/gif?source=retry',{method});
    assert.equal(failed.status,429);
    assert.equal(failed.headers.get('cache-control'),'no-store');
    assert.ok(!(await failed.text()).includes('private capture diagnostic'));
  }
  fail=false;
  assert.equal((await s.get('/view/gif?source=retry',{method:'HEAD'})).status,200);
  const bot=await s.get('/media/poster.png?source=retry');
  assert.ok((await bodyBytes(bot)).equals(small),'a small PNG must pass through byte for byte');
  assert.deepEqual(s.formats,['png','png','png']);
});

test('disconnecting the last cold share consumer cancels its PNG capture', {timeout:5000},async t=>{
  const started=Promise.withResolvers(), cancelled=Promise.withResolvers();
  const s=await fixture(t,{capture:async(_compiled,_format,_engine,signal)=>{
    started.resolve();
    return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>{
      cancelled.resolve();reject(signal.reason);
    },{once:true}));
  }});
  const client=new AbortController();
  const response=s.get('/view/mp4?source=abort',{method:'HEAD',signal:client.signal});
  await Promise.race([started.promise,response.then(()=>assert.fail('unprepared share returned'))]);
  const disconnected=assert.rejects(response,{name:'AbortError'});
  client.abort();
  await Promise.all([disconnected,cancelled.promise]);
  assert.deepEqual(s.formats,['png']);
});
test('HEAD and byte ranges describe precisely the same MP4 representation',async t=>{
  const s=await fixture(t), path='/media/render.mp4?source=s';const full=await s.get(path),bytes=await full.text();
  assert.equal(full.status,200);assert.equal(full.headers.get('content-type'),'video/mp4');
  const head=await s.get(path,{method:'HEAD'});assert.equal(head.headers.get('content-length'),String(bytes.length));assert.equal(await head.text(),'');
  for (const [range,expected] of [['bytes=2-5',bytes.slice(2,6)],['bytes=-4',bytes.slice(-4)],['bytes=3-',bytes.slice(3)]]) {const r=await s.get(path,{headers:{range}});assert.equal(r.status,206);assert.equal(await r.text(),expected);}
  const beyond=await s.get(path,{headers:{range:'bytes=999-'}});assert.equal(beyond.status,416);assert.equal(beyond.headers.get('content-range'),`bytes */${bytes.length}`);assert.deepEqual(s.counts(),[1,1]);
  await beyond.arrayBuffer();
});
test('bad or repeated fields never reach compilation; large form uses POST, not an oversize embed',async t=>{
  const s=await fixture(t);
  for(const prefix of ['/media/render.png?','/media/poster.png?','/view/player?','/view/oembed?']) for(const query of ['source=','source=a&source=b','source=a&url=b','source=a&size=small','s=x','source=%ED%A0%80','source=%00','url=http%3A%2F%2Flocalhost']) {
    const bad=await s.get(prefix+query);
    assert.equal(bad.status,400);await bad.arrayBuffer();
  }
  for(const path of ['/media/poster.png','/view/png','/view/player','/view/oembed']) {
    const r=await s.get(path,{method:'POST',body:new URLSearchParams({source:'s'})});
    assert.equal(r.status,405);assert.equal(r.headers.get('allow'),'GET, HEAD');
    await r.arrayBuffer();
  }
  const missing=await s.get('/media/poster.gif?source=s');
  assert.equal(missing.status,404);await missing.arrayBuffer();
  const long=await s.get('/media/render.png?source='+'a'.repeat(8200));
  assert.equal(long.status,414);await long.arrayBuffer();assert.deepEqual(s.counts(),[0,0]);
  // The player request can fit even though the MP4 URL it must advertise doesn't.
  const fitting='a'.repeat(8192-'/media/render.mp4?source='.length);
  for(const path of ['/view/player?source=','/view/oembed?source=']) {
    const ok=await s.get(path+fitting,{method:'HEAD'});assert.equal(ok.status,200);await ok.arrayBuffer();
    const tooLong=await s.get(path+fitting+'a');assert.equal(tooLong.status,414);await tooLong.arrayBuffer();
  }
  const posted=await s.get('/media/render.png',{method:'POST',body:new URLSearchParams({source:'a'.repeat(8500)})});assert.equal(posted.status,200);assert.equal(posted.headers.get('cache-control'),'no-store');
  await posted.arrayBuffer();
});
test('moving remote refs expire independently of immutable content',async t=>{
  let now=0,source='red',fetches=0;const s=await fixture(t,{resolver:async()=>{fetches++;return source;},cache:new RenderCache({now:()=>now})});
  const query='?url=https%3A%2F%2Fsource.example.org%2Fchart.scroll';
  const direct=()=>s.get('/media/render.png'+query),poster=()=>s.get('/media/poster.png'+query);
  const red=await bodyBytes(await direct());source='blue';now=59999;
  assert.ok((await bodyBytes(await poster())).equals(red));now=60000;
  const blue=await bodyBytes(await poster());assert.ok(!blue.equals(red));
  assert.ok((await bodyBytes(await direct())).equals(blue));assert.equal(fetches,2);
  assert.deepEqual(s.counts(),[2,2]);
});
test('only exact public URLs of shipped Scroll examples use their bundled bytes',async t=>{
  const origin='https://scryer.example.org',resolved=[];
  const s=await fixture(t,{publicOrigin:origin,resolver:async({url})=>{resolved.push(url);return '# Remote source';}});
  const file='/examples/greeting.scroll';
  const example=await bodyBytes(await s.get(file));
  const render=url=>s.get('/media/render.mp4?'+new URLSearchParams({url}),{method:'HEAD'});
  const own=await render(origin+file);
  assert.equal(own.status,200);
  assert.equal(own.headers.get('x-scryer-source-sha256'),createHash('sha256').update(example).digest('hex'));
  assert.deepEqual(resolved,[]);
  const others=[origin+file+'?rev=1','https://other.example.org'+file,origin+'/examples/missing.scroll',origin+'/assets/site.css'];
  for(const url of others) assert.equal((await render(url)).status,200);
  assert.deepEqual(resolved,others);
});
test('unavailable broker fails closed without leaking diagnostics; landing page still works',async t=>{
  const s=await fixture(t,{worker:{async engine(){throw Object.assign(new Error('private marker'),{code:'sandbox_unavailable'});}}});
  const r=await s.get('/media/render.png?source=test');assert.equal(r.status,503);assert.equal(r.headers.get('cache-control'),'no-store');assert.ok(!(await r.text()).includes('private marker'));
  const home=await s.get('/');assert.equal(home.status,200);await home.arrayBuffer();
});
