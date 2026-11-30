import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
test('patched axios 0.x and actual SDK rdb synthetic local transport remain compatible',async()=>{
  // SDK owns background token timers; run it in an explicitly bounded disposable process.
  // No host cloud credentials or proxy environment are passed to the child.
  const output=await new Promise((resolve,reject)=>{
    const p=spawn(process.execPath,[fileURLToPath(new URL('./fixtures/sdk-local-smoke.mjs',import.meta.url))],{env:{},timeout:8000});
    let out='',err='';p.stdout.on('data',v=>out+=v);p.stderr.on('data',v=>err+=v);
    p.on('error',reject);p.on('close',code=>code===0?resolve(out):reject(Error('Synthetic SDK child failed: '+err)));
  });
  const value=JSON.parse(output.trim());assert.equal(value.axios,'0.35.0');assert.equal(value.sdkRdbLocalTransport,true);
});
