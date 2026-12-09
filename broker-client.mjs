import http from 'node:http';

// No general-purpose transport: only socket-local operations with fixed routes.
export function brokerClient(socketPath = process.env.SCRYER_SOCKET || '/run/scryer/broker.sock') {
  function call(path, body, limit, signal) {
    return new Promise((resolve, reject) => {
      const method = body === undefined ? 'GET' : 'POST';
      const req = http.request({socketPath, path, method, signal, agent:false, maxHeaderSize:8192,
        headers:body === undefined ? {} : {'Content-Length':Buffer.byteLength(body),'Content-Type':path === '/compile' ? 'text/plain; charset=utf-8' : 'application/json'}}, res => {
        let bytes=0; const chunks=[];
        const cap = res.statusCode === 200 ? limit : 4096;
        res.on('error', fail);
        res.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > cap) { req.destroy(); fail(); return; }
          chunks.push(chunk);
        });
        res.on('end', () => {
          clearTimeout(timer);
          const data=Buffer.concat(chunks,bytes);
          if (res.statusCode !== 200) {
            try { const {error,line} = JSON.parse(data); reject(Object.assign(new Error('Worker failed'),{code:error,line})); }
            catch { fail(); } return;
          }
          resolve({data, engine:res.headers['x-scryer-engine']});
        });
      });
      // Do not cancel a valid queued render before its worker deadline. Broker
      // budgets: queue, read, execution, independent removal, response flush.
      const workerMs = path === '/compile' ? 15_000 : 60_000;
      const ipcMs = path === '/engine' ? 3000 : 65_000 + 8000 + workerMs + 10_000 + 8000 + 3000;
      const timer=setTimeout(()=>{fail('deadline');req.destroy();},ipcMs);
      function fail(code) {clearTimeout(timer);reject(Object.assign(new Error('Worker unavailable'),{code: code === 'deadline' ? code : 'sandbox_unavailable'}));}
      req.on('error',fail);
      req.end(body);
    });
  }
  return {
    async engine(signal) { const r=await call('/engine',undefined,2048,signal);const {engine}=JSON.parse(r.data);if(typeof engine!=='string'||!engine||engine.length>256)throw Object.assign(new Error(),{code:'sandbox_unavailable'}); return engine; },
    async compile(source,engine,signal) {const r=await call('/compile',source,2*1024*1024,signal);checkEngine(r,engine);return JSON.parse(r.data);},
    async capture(compiled,format,engine,signal) {const r=await call(`/capture/${format}`,JSON.stringify(compiled),16*1024*1024,signal);checkEngine(r,engine);return r.data;},
  };
}
function checkEngine(result,expected) {if(result.engine!==expected) throw Object.assign(new Error(),{code:'sandbox_unavailable'});}
