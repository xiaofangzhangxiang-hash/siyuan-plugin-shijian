import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readFile} from 'node:fs/promises';
const mode=process.argv.find(v=>v.startsWith('--storage-fixture='))?.split('=')[1];
const PNG=Buffer.from([137,80,78,71,13,10,26,10,0,0,0,0]);
const PATH='shijian/'+'a'.repeat(32)+'/'+'b'.repeat(64)+'/g1';
async function serverFixture(handler,run){
  const timers=new Set(),sockets=new Set();
  const later=(fn,ms)=>{const timer=setTimeout(()=>{timers.delete(timer);fn();},ms);timers.add(timer);return timer;};
  const server=http.createServer((req,res)=>handler(req,res,later));
  server.on('connection',socket=>{sockets.add(socket);socket.once('close',()=>sockets.delete(socket));});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try{return await run('127.0.0.1:'+server.address().port);}finally{
    for(const timer of timers)clearTimeout(timer);for(const socket of sockets)socket.destroy();
    server.closeAllConnections();await new Promise(r=>server.close(r));
  }
}
async function uploadCases(){
  const {default:cloudbase}=await import('@cloudbase/node-sdk');const cases=[];
  for(const slowBody of [false,true]){
    let requestAt=0,closedAt=0,ended=null,close;const closed=new Promise(r=>{close=r;});let returnedAt=0;
    await serverFixture(async(req,res,later)=>{
      for await(const _ of req){};
      assert.match(req.url,/^\/v1\/storages\/object\/synthetic\//);requestAt=Date.now();
      res.once('close',()=>{closedAt=Date.now();ended=res.writableEnded;close();});
      if(slowBody){
        res.writeHead(200,{'Content-Type':'application/json'});res.write('{"Key":"');
        const tick=()=>{if(!res.destroyed){res.write('x');later(tick,40);}};later(tick,40);
        later(()=>{if(!res.destroyed)res.end('","Id":"synthetic-only"}');},1300);
      }else later(()=>{if(!res.destroyed){res.setHeader('Content-Type','application/json');res.end('{"Key":"synthetic/one.png","Id":"synthetic-only"}');}},1300);
    },async host=>{
      const app=cloudbase.init({env:'synthetic-upload-timeout-'+Number(slowBody),accessKey:'synthetic-local-only-not-a-credential',timeout:180});
      app.registerHost(host,'http');const start=Date.now();
      const result=await app.storage.from('synthetic').upload('one.png',PNG,{contentType:'image/png'});
      returnedAt=Date.now();assert(result.error,'Upload must not succeed after a deadline abort');
      assert(returnedAt-start<900,'Fixed timeout must precede delayed normal completion');
      await closed;assert.equal(ended,false,'Observe actual premature server-side socket close, not Promise.race');
      assert(closedAt-requestAt<700);assert(Math.abs(closedAt-returnedAt)<300);
    });
    cases.push({case:slowBody?'continuous-response-body':'delayed-response-headers',canceled:true,serverEnded:false});
  }
  return cases;
}
async function downloadCases(){
  const {default:cloudbase}=await import('@cloudbase/node-sdk');const {createPrivateStorage}=await import('../lib/storage.mjs');const cases=[];
  for(const scenario of ['slow-stream','too-large','complete']){
    let closedAt=0,ended=null,close;const closed=new Promise(r=>{close=r;});const paths=[];
    await serverFixture((req,res,later)=>{
      paths.push(req.url);
      if(req.url.includes('/auth/v1/token/clientCredential')){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({access_token:'synthetic-local-only-not-a-credential',expires_in:3600,token_type:'Bearer'}));return;}
      assert.match(req.url,/^\/v1\/storages\/object\/shijian-media\//);
      res.once('close',()=>{closedAt=Date.now();ended=res.writableEnded;close();});
      res.writeHead(200,{'Content-Type':'image/png'});res.write(PNG);
      if(scenario==='complete')res.end();
      else if(scenario==='too-large')res.write(Buffer.alloc(64));
      else{const tick=()=>{if(!res.destroyed){res.write(Buffer.from([0]));later(tick,40);}};later(tick,40);}
    },async host=>{
      // The adapter receives an injected SDK with explicit synthetic identity and an official
      // public endpoint override. No account IAM/SCF environment or host credentials reach it.
      const sdk={init(options){const app=cloudbase.init({...options,accessKey:options.accessKey||'synthetic-local-only-not-a-credential'});app.registerHost(host,'http');return app;}};
      const adapter=createPrivateStorage({envId:'synthetic-private-download-'+scenario,sdk});
      const start=Date.now(),options={deadlineAt:start+240,timeoutMs:240,maxBytes:scenario==='too-large'?32:262144};
      if(scenario==='complete')assert.deepEqual(await adapter.download('shijian-media',PATH,options),PNG);
      else{
        await assert.rejects(adapter.download('shijian-media',PATH,options),e=>scenario==='too-large'?e.code==='media_integrity_failed':true);
        await closed;assert.equal(ended,false,'Adapter must abort/cancel the live stream');assert(Date.now()-start<900);assert(closedAt-start<900);
      }
      assert(paths.some(p=>p.includes('/v1/storages/object/shijian-media/')));
    });
    cases.push({case:scenario,verified:true});
  }
  return cases;
}
async function runChild(which){
  assert.equal(JSON.parse(await readFile(new URL('../node_modules/@cloudbase/node-sdk/package.json',import.meta.url),'utf8')).version,'4.2.1');
  assert.equal(JSON.parse(await readFile(new URL('../node_modules/@cloudbase/js-sdk/package.json',import.meta.url),'utf8')).version,'3.10.4');
  const result=which==='upload'?await uploadCases():await downloadCases();
  process.stdout.write(JSON.stringify({cases:result,syntheticOnly:true})+'\n');process.exit(0);
}
function child(which){return new Promise((resolve,reject)=>{
  const p=spawn(process.execPath,[fileURLToPath(import.meta.url),'--storage-fixture='+which],{
    cwd:fileURLToPath(new URL('../',import.meta.url)),env:{},timeout:8000,
  });let stdout='',stderr='';p.stdout.on('data',x=>stdout+=x);p.stderr.on('data',x=>stderr+=x);p.on('error',reject);
  p.on('close',code=>{if(code!==0){reject(Error('Synthetic storage fixture failed: '+stderr));return;}try{resolve(JSON.parse(stdout.trim()));}catch{reject(Error('Invalid synthetic storage receipt'));}});
});}
if(mode){runChild(mode).catch(error=>{process.stderr.write(String(error?.stack||'Synthetic storage fixture failed')+'\n');process.exit(1);});}
else{
  test('fixed SDK upload timeout truly closes transport before headers and during a continuous response body',async()=>{
    const result=await child('upload');assert.equal(result.syntheticOnly,true);assert.equal(result.cases.length,2);assert(result.cases.every(c=>c.canceled&&c.serverEnded===false));
  });
  test('private storage adapter uses absolute signal cancellation, rejects streamed excess and returns exact small bytes',async()=>{
    const result=await child('download');assert.equal(result.syntheticOnly,true);assert.deepEqual(result.cases.map(c=>c.case),['slow-stream','too-large','complete']);assert(result.cases.every(c=>c.verified));
  });
}
