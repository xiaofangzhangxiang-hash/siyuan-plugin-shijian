import test from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../lib/api.mjs';
import { PgStore, ServiceError } from '../lib/store.mjs';
const config={client_token:'c'.repeat(40),admin_token:'a'.repeat(40),allow_loopback_origins:true,accounts:[{source_id:'source_a_12345678',name:'A',app_id:'wx-test-a',recipient_id:'gh-test-a'}]};
const W='workspace_synthetic_123';
const headers={Authorization:'Bearer '+config.client_token,'X-Workspace-ID':W};
test('API refuses missing/invalid credentials, wrong workspace and client binding without leaking runtime headers',async()=>{
  let calls=0;const api=createApi({config,store:{info:async()=>{calls++;return {protocol:1,workspaceId:W,instanceId:'a'.repeat(32),accounts:[]};}}});
  assert.equal((await api({method:'GET',path:'/v1/info',headers:{'x-cloudbase-context':'SECRET-CONTEXT'}})).status,401);assert.equal(calls,0);
  const info=await api({method:'GET',path:'/v1/info',headers});assert.equal(info.body.authRole,'client');assert(!JSON.stringify(info).includes(config.client_token));
  assert.equal((await api({method:'GET',path:'/v1/messages',headers:{...headers,'X-Workspace-ID':'different_workspace_123'}})).status,403);
  assert.equal((await api({method:'POST',path:'/v1/accounts/source_a_12345678/binding',headers,body:{action:'create'}})).status,403);
  assert.equal((await api({method:'GET',path:'/v1/info',headers:{...headers,Authorization:'Bearer '+config.admin_token}})).body.authRole,'admin');
});
test('CORS remains opt-in loopback only, no token still unauthorized, arbitrary input never echoed',async()=>{
  const api=createApi({config,store:{info:async()=>({workspaceId:W})}});
  const options={method:'OPTIONS',path:'/v1/messages',headers:{Origin:'http://127.0.0.1:52095','Access-Control-Request-Method':'GET','Access-Control-Request-Headers':'Authorization,X-Workspace-ID'}};
  assert.equal((await api(options)).headers['Access-Control-Allow-Origin'],options.headers.Origin);
  for(const Origin of ['null','http://localhost.evil.example:52095','http://192.168.1.1:6806'])assert.equal((await api({...options,headers:{...options.headers,Origin}})).status,400);
  assert.equal((await api({method:'GET',path:'/v1/messages',headers:{Origin:options.headers.Origin}})).status,401);
  const invalid=await api({method:'POST',path:'/v1/workspace/claim',headers,body:'{SECRET_CONTEXT_BAD_JSON'});assert.equal(invalid.status,422);assert(!JSON.stringify(invalid).includes('SECRET_CONTEXT'));
});
test('Binding generation passes only hash to store and returns a 128-bit short-lived control code once',async()=>{
  let received;
  const api=createApi({config,store:{info:async()=>({workspaceId:W}),createBinding:async(...args)=>{received=args;return {expiresAt:'2026-11-29T12:00:00Z'};}}});
  const r=await api({method:'POST',path:'/v1/accounts/source_a_12345678/binding',headers:{...headers,Authorization:'Bearer '+config.admin_token},body:{action:'create'}});
  assert.equal(r.status,200);assert.match(r.body.code,/^SJ-[A-F0-9]{32}$/);assert.match(received[2],/^[a-f0-9]{64}$/);assert(!JSON.stringify(received).includes(r.body.code));
});
test('PgStore keeps trusted intake separate, preserves 64-bit message IDs and sends only named RPCs',async()=>{
  const seen=[];const store=new PgStore({accounts:config.accounts,client:{rpc:async(name,args)=>{seen.push({name,args});return {data:args.p_action==='initialize'?{instanceId:'b'.repeat(32)}:{accepted:false}};}}});
  const m={messageId:'18446744073709551615',type:'text',text:'未绑定合成正文',title:'合成',createdAt:'2026-11-29T01:00:00Z'};
  assert.deepEqual(await store.ingest('source_a_12345678','synthetic_openid',m),{accepted:false});
  assert.equal(seen[1].args.p_args.messageId,m.messageId);assert(seen.every((x)=>x.name==='shijian_rpc_v1'));
  await store.ingest('source_a_12345678','synthetic_openid',{...m,text:'SJ-项目随记',messageId:'12345'});
  const ordinary=seen.at(-1).args.p_args;assert.equal(ordinary.isBinding,false);assert.equal(ordinary.payload.text,'SJ-项目随记');
  await store.ingest('source_a_12345678','synthetic_openid',{text:'  SJ-'+'A'.repeat(32)+'  '});
  const binding=seen.at(-1).args.p_args;assert.equal(binding.isBinding,true);assert.equal(binding.payload,undefined);assert(!JSON.stringify(binding).includes('SJ-'));
  const bad=new PgStore({accounts:config.accounts,client:{rpc:async()=>{throw Error('SECRET_RUNTIME_KEY');}}});
  await assert.rejects(bad.info(),e=>e instanceof ServiceError&&!e.message.includes('SECRET_RUNTIME_KEY'));
});

test('explicit saved-text cleanup requires admin, workspace, confirmation and bounded retention/batch',async()=>{
  const calls=[];const store={info:async()=>({workspaceId:W}),cleanup:async(...args)=>{calls.push(args);return {cleaned:1,skippedMedia:0,mode:'explicit-text-only'};}};
  const api=createApi({config,store}),path='/v1/maintenance/cleanup';
  const admin={...headers,Authorization:'Bearer '+config.admin_token};
  assert.equal((await api({method:'POST',path,headers:{},body:{confirm:true}})).status,401);
  assert.equal((await api({method:'POST',path,headers,body:{confirm:true}})).status,403);
  assert.equal((await api({method:'POST',path,headers:{...admin,'X-Workspace-ID':'other_workspace_12345'},body:{confirm:true}})).status,403);
  for(const body of [{},{confirm:false},{confirm:true,retentionDays:0},{confirm:true,retentionDays:366},{confirm:true,retentionDays:1.5},{confirm:true,limit:0},{confirm:true,limit:101},{confirm:true,unexpected:'not-allowed'}])
    assert.equal((await api({method:'POST',path,headers:admin,body})).status,422);
  assert.equal(calls.length,0);
  const ok=await api({method:'POST',path,headers:admin,body:{confirm:true}});
  assert.equal(ok.status,200);assert.equal(ok.body.cleaned,1);assert.deepEqual(calls,[[W,{confirm:true,retentionDays:7,limit:50}]]);
});
