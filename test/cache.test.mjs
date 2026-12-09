import test from 'node:test';
import assert from 'node:assert/strict';
import {RenderCache} from '../cache.mjs';

test('one disconnected embed does not cancel a shared render for another viewer', async()=>{
  const cache=new RenderCache(), hot=new AbortController(), other=new AbortController();
  let workerSignal,complete;
  const load=signal=>{workerSignal=signal;return new Promise(resolve=>complete=resolve);};
  const first=cache.get('demo',60000,hot.signal,load), second=cache.get('demo',60000,other.signal,load);
  await Promise.resolve();hot.abort();await assert.rejects(first,{name:'AbortError'});assert.equal(workerSignal.aborted,false);
  complete('pixels');assert.equal(await second,'pixels');
});
test('abandoned work is cancelled and late output cannot replace a newer render',async()=>{
  const cache=new RenderCache(), a=new AbortController(), b=new AbortController();let finish,oldSignal;
  const old=cache.get('demo',1000,a.signal,s=>{oldSignal=s;return new Promise(r=>finish=r);});await Promise.resolve();
  a.abort();await assert.rejects(old,{name:'AbortError'});assert.equal(oldSignal.aborted,true);
  assert.equal(await cache.get('demo',1000,b.signal,async()=>'new'),'new');finish('stale');await new Promise(setImmediate);
  assert.equal(await cache.get('demo',1000,b.signal,()=>assert.fail('unnecessary render')),'new');
});
