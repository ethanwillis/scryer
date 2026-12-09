// Each cache key includes its operation. Slow calls count as one job even if multiple
// bots request the same media; only the last disconnect cancels the underlying work.
export class RenderCache {
  entries = new Map(); flights = new Map(); bytes = 0;
  constructor({now=Date.now, maxBytes=128*1024*1024, maxEntries=512}={}) {
    this.now=now; this.maxBytes=maxBytes; this.maxEntries=maxEntries;
  }
  remove(key) { const entry=this.entries.get(key); if(entry){this.bytes-=entry.size;this.entries.delete(key);} }
  async get(key, ttl, signal, load) {
    signal.throwIfAborted();
    const entry=this.entries.get(key);
    if(entry && entry.expires>this.now()) {this.entries.delete(key);this.entries.set(key,entry);return entry.value;}
    this.remove(key);
    let job=this.flights.get(key);
    if(!job) {
      job={abort:new AbortController(), users:0};this.flights.set(key,job);
      job.promise=Promise.resolve().then(()=>load(job.abort.signal)).then(value=>{
        if(!job.abort.signal.aborted) {
          const size=Buffer.byteLength(key)+(Buffer.isBuffer(value)?value.length:Buffer.byteLength(typeof value==='string'?value:JSON.stringify(value)));
          if(size<=this.maxBytes){this.remove(key);this.entries.set(key,{size,value,expires:this.now()+ttl});this.bytes+=size;}
          while(this.bytes>this.maxBytes || this.entries.size>this.maxEntries)this.remove(this.entries.keys().next().value);
        }
        return value;
      }).finally(()=>{if(this.flights.get(key)===job)this.flights.delete(key);});
    }
    job.users++;
    return new Promise((ok,fail)=>{
      let settled=false;
      const finish=(fn,val)=>{if(settled)return;settled=true;signal.removeEventListener('abort',cancel);if(--job.users===0 && this.flights.get(key)===job){this.flights.delete(key);job.abort.abort();} fn(val);};
      const cancel=()=>finish(fail,signal.reason);
      signal.addEventListener('abort',cancel,{once:true});job.promise.then(v=>finish(ok,v),e=>finish(fail,e));
    });
  }
}
