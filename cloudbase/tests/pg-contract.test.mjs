import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { PgStore } from '../lib/store.mjs';
import { createApi } from '../lib/api.mjs';
import { createReceiverServer } from '../server.mjs';
import WeChatCrypto from 'wechat-crypto';
const container=process.env.SHIJIAN_PG_CONTAINER;
const enabled=!!container && /^shijian-[a-z0-9-]+$/.test(container);
function sql(query){return new Promise((resolve,reject)=>{
  const proc=spawn('docker',['exec','-i',container,'psql','-U','postgres','-qAt','-v','ON_ERROR_STOP=1']);let out='',err='';
  proc.stdout.on('data',(v)=>out+=v);proc.stderr.on('data',(v)=>err+=v);proc.on('error',reject);proc.on('close',(code)=>code===0?resolve(out.trim()):reject(Error(err||'isolated_pg_failed')));proc.stdin.end(query);
});}
const quote=(v)=>"'"+String(v).replaceAll("'","''")+"'";
const config={client_token:'c'.repeat(40),admin_token:'a'.repeat(40),allow_loopback_origins:true,accounts:[
  {source_id:'source_a_12345678',name:'合成号A',app_id:'synthetic_app_a',recipient_id:'synthetic_recipient_a'},
  {source_id:'source_b_12345678',name:'合成号B',app_id:'synthetic_app_b',recipient_id:'synthetic_recipient_b'}]};
const W='workspace_pg_synthetic_123';const OWNER='device_pg_owner_123456';const OP='operation_pg_123456';const RID='20000101000000-a27faca';
const headers={Authorization:'Bearer '+config.client_token,'X-Workspace-ID':W};
const m=(id='18446744073709551615',extra={})=>({messageId:id,type:'text',text:'合成同文',title:'合成',createdAt:'2026-11-29T01:00:00Z',...extra});
function setup(){
  const client={rpc:async(name,args)=>{
    assert.equal(name,'shijian_rpc_v1');
    const out=await sql(`set role service_role;select public.shijian_rpc_v1(${quote(args.p_action)},${quote(JSON.stringify(args.p_args))}::jsonb);`);
    return {data:JSON.parse(out)};
  }};
  const store=new PgStore({client,accounts:config.accounts});const api=createApi({config,store});return {store,api};
}
async function bind(api,store,source,sender){
  const r=await api({method:'POST',path:'/v1/accounts/'+source+'/binding',headers:{...headers,Authorization:'Bearer '+config.admin_token},body:{action:'create'}});
  assert.equal(r.status,200,JSON.stringify(r.body));assert.match(r.body.code,/^SJ-[A-F0-9]{32}$/);
  assert.equal((await store.ingest(source,sender,{text:r.body.code})).control,true);
  return r.body.code;
}
test('isolated PG: real transactions, binding, concurrent source identity and full v1 state contract',{skip:!enabled},async(t)=>{
  await sql('drop schema if exists shijian_private cascade;drop function if exists public.shijian_rpc_v1(text,jsonb);');
  await sql(await readFile(new URL('../sql/001_shijian.sql',import.meta.url),'utf8'));
  const {store,api}=setup();await store.initialize();
  const empty=new PgStore({client:store.client,accounts:[]});assert.equal((await empty.info()).workspaceId,null);
  await t.test('denial and durable identity binding',async()=>{
    assert.equal((await api({method:'GET',path:'/v1/info',headers:{}})).status,401);
    assert.equal((await store.ingest(config.accounts[0].source_id,'unbound_sender',m())).accepted,false);
    assert.equal(await sql('select count(*) from shijian_private.messages'), '0');
    assert.equal((await api({method:'POST',path:'/v1/workspace/claim',headers,body:{workspaceId:W,confirm:true}})).status,200);
    assert.equal((await api({method:'POST',path:'/v1/workspace/claim',headers,body:{workspaceId:'another_workspace_123456',confirm:true}})).status,409);
    await bind(api,store,config.accounts[0].source_id,'sender-a');await bind(api,store,config.accounts[1].source_id,'sender-b');
    assert.equal(await sql("select count(*) from shijian_private.messages where payload::text like '%SJ-%'"),'0');
  });
  let id;
  await t.test('same-source concurrent callbacks create one; different sources same MsgId stay distinct',async()=>{
    const results=await Promise.all(Array.from({length:8},()=>store.ingest(config.accounts[0].source_id,'sender-a',m())));
    assert.equal(results.filter((r)=>!r.duplicate).length,1);id=results[0].message.id;
    const other=await store.ingest(config.accounts[1].source_id,'sender-b',m());assert.notEqual(other.message.id,id);
    await store.ingest(config.accounts[0].source_id,'sender-a',m('18446744073709551614'));
    const page=await store.list(W,{status:'all',limit:2,cursor:'0'});assert.equal(page.total,3);assert.equal(page.items.length,2);assert(page.nextCursor);
    const next=await store.list(W,{status:'all',limit:2,cursor:page.nextCursor});assert.equal(next.items.length,1);assert.equal(next.nextCursor,null);
    assert.equal((await api({method:'GET',path:'/v1/messages',headers:{...headers,'X-Workspace-ID':'wrong_workspace_12345'}})).status,403);
  });
  let op;
  await t.test('concurrent claim CAS, immutable scope and lease-generation refusal',async()=>{
    const target={destination:'liuhui',liuhuiScope:'synthetic-scope-v1',rootId:'20000101000000-21b839a',tags:['合成']};
    const input={operationId:OP,recordId:RID,target,owner:OWNER};
    const r=await Promise.all([store.claim(id,W,input),store.claim(id,W,{...input,owner:'other_pg_device_123'})].map((p)=>p.then((v)=>({v}),e=>({e}))));
    assert.equal(r.filter((x)=>x.v).length,1);op=r.find((x)=>x.v).v.operation;
    const frozen=await store.claim(id,W,{...input,owner:op.owner,target:{destination:'native'},recordId:'20000101000000-30d0bfa'});assert.deepEqual(frozen.operation.target,target);assert.equal(frozen.operation.recordId,RID);
    await sql(`update shijian_private.messages set operation=jsonb_set(operation,'{leaseUntil}','0') where id=${quote(id)}`);
    const renewal=await store.claim(id,W,{...input,owner:'renewed_pg_device_123'});assert.equal(renewal.operation.generation,op.generation+1);assert.equal(renewal.operation.recordId,RID);
    await assert.rejects(store.ack(id,W,{operationId:op.id,recordId:RID,destination:'liuhui',owner:op.owner,generation:op.generation}),e=>e.status===409);
    op=renewal.operation;
  });
  await t.test('native success with lost ACK, recovered ID, copy idempotency, ignore/retry and incomplete media',async()=>{
    const ack={operationId:op.id,recordId:'20000101000000-b370dad',destination:'liuhui',owner:op.owner,generation:op.generation,recovered:true};
    const receipt=await store.ack(id,W,ack);assert.deepEqual(await store.ack(id,W,ack),receipt);assert.equal(receipt.plannedRecordId,RID);
    const copy=await store.copy(id,W,'explicit_copy_pg_12345');assert.equal(copy.status,'pending');assert.equal(copy.operation,undefined);assert.equal((await store.copy(id,W,'explicit_copy_pg_12345')).id,copy.id);
    await store.ignore(copy.id,W);assert.equal((await store.retry(copy.id,W)).status,'pending');
    const image=await store.ingest(config.accounts[0].source_id,'sender-a',m('99',{type:'image',text:'',attachments:[{mediaId:'private-media-id',name:'合成.png',mime:'image/png',status:'ready',sha256:'bad'}]}));
    assert.equal(image.message.attachments[0].status,'pending');assert(!JSON.stringify(image.message).includes('private-media-id'));
    await assert.rejects(store.claim(image.message.id,W,{operationId:OP,recordId:RID,target:{destination:'native'},owner:OWNER}),e=>e.status===409);
    assert.equal((await api({method:'GET',path:'/v1/media/'+image.message.attachments[0].id,headers})).status,409);
    const restarted=setup();assert.equal((await restarted.store.get(id,W)).receipt.recordId,ack.recordId);
  });
  await t.test('binding attempts and expiry survive new adapter instances, quotas refuse writes without erasing data',async()=>{
    const source=config.accounts[0].source_id;
    const issue=()=>api({method:'POST',path:'/v1/accounts/'+source+'/binding',headers:{...headers,Authorization:'Bearer '+config.admin_token},body:{action:'create'}});
    const before=await sql('select count(*) from shijian_private.messages');
    const issued=await issue();
    for(let i=0;i<8;i++)await store.ingest(source,'untrusted-sender',{text:'SJ-'+'0'.repeat(32)});
    await setup().store.ingest(source,'untrusted-sender',{text:issued.body.code});
    assert.equal(await sql(`select sender from shijian_private.accounts where source_id=${quote(source)}`),'sender-a');
    const expiring=await issue();await sql(`update shijian_private.accounts set expires_at=clock_timestamp()-interval '1 second' where source_id=${quote(source)}`);
    await store.ingest(source,'untrusted-sender',{text:expiring.body.code});
    assert.equal(await sql(`select sender from shijian_private.accounts where source_id=${quote(source)}`),'sender-a');
    assert.equal(await sql('select count(*) from shijian_private.messages'),before);
    await sql('update shijian_private.instance set max_messages=active_count');
    await assert.rejects(store.copy(id,W,'new_copy_over_quota_123'),e=>e.status===507);
    await assert.rejects(store.ingest(source,'sender-a',m('1000',{text:'quota-rejected-body'})),e=>e.status===507);
    assert.equal((await store.copy(id,W,'explicit_copy_pg_12345')).status,'pending');
    assert.equal(await sql("select count(*) from shijian_private.messages where payload::text like '%quota-rejected-body%'"),'0');
    await sql('update shijian_private.instance set max_messages=50000');
    await store.revokeBinding(source,W);
    assert.equal((await store.ingest(source,'sender-a',m('1001'))).accepted,false);
  });
  await t.test('concurrent first source registration cannot reassign a stable source ID',async()=>{
    const base={source_id:'source_c_12345678',name:'C',app_id:'synthetic_app_c',recipient_id:'synthetic_recipient_c'};
    const a=new PgStore({client:store.client,accounts:[base]}),b=new PgStore({client:store.client,accounts:[{...base,app_id:'different_app_c'}]});
    const results=await Promise.all([a.initialize(),b.initialize()].map((x)=>x.then(()=>true,()=>false)));
    assert.equal(results.filter(Boolean).length,1);
    assert.equal(await sql("select count(*) from shijian_private.accounts where source_id='source_c_12345678'"),'1');
  });
  await t.test('actual local HTTP server + signed WeChat callback + PG + v1 claim and ack',async()=>{
    const httpConfig={...config,allowed_origins:[],accounts:config.accounts.map((a)=>({...a,encryption:'plain',callback_token:'SyntheticCallbackToken1234567890'}))};
    const server=createReceiverServer({config:httpConfig,store});
    await new Promise((resolve)=>server.listen(0,'127.0.0.1',resolve));
    const base='http://127.0.0.1:'+server.address().port;
    const request=async(path,body,admin=false)=>{
      const r=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:{...headers,Authorization:'Bearer '+(admin?config.admin_token:config.client_token),'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
      return {status:r.status,body:await r.json()};
    };
    try{
      assert.equal((await fetch(base+'/v1/info')).status,401);
      const binding=await request('/v1/accounts/source_a_12345678/binding',{action:'create'},true);assert.equal(binding.status,200);
      const account=httpConfig.accounts[0];
      const send=async(text,mid)=>{
        const timestamp=String(Math.floor(Date.now()/1000)),nonce='synthetic-http-nonce';
        const signature=WeChatCrypto.prototype.getSignature.call({token:account.callback_token},timestamp,nonce,'');
        const xml=`<xml><ToUserName>${account.recipient_id}</ToUserName><FromUserName>http-sender</FromUserName><CreateTime>${timestamp}</CreateTime><MsgType>text</MsgType><Content>${text}</Content><MsgId>${mid}</MsgId></xml>`;
        const r=await fetch(base+'/wechat/callback/'+account.source_id+'?'+new URLSearchParams({timestamp,nonce,signature}),{method:'POST',body:xml});
        assert.equal(r.status,200);assert.equal(await r.text(),'success');
      };
      await send(binding.body.code,'2000');await send('HTTP-合成完整路径','2001');await send('HTTP-合成完整路径','2001');
      const page=await request('/v1/messages?q='+encodeURIComponent('HTTP-合成完整路径'));assert.equal(page.status,200);assert.equal(page.body.total,1);
      const record=page.body.items[0];const c=await request('/v1/messages/'+record.id+'/claim',{operationId:'http_operation_123456',recordId:RID,target:{destination:'native',rootId:'20000101000000-21b839a',mode:'document'},owner:'http_device_123456'});assert.equal(c.status,200);
      const a=await request('/v1/messages/'+record.id+'/ack',{operationId:c.body.operation.id,recordId:RID,destination:'native',owner:c.body.operation.owner,generation:c.body.operation.generation});assert.equal(a.status,200);
      assert.equal((await request('/v1/messages/'+record.id)).body.status,'saved');
    }finally{await new Promise((resolve)=>server.close(resolve));}
  });
  await t.test('authorized ordinary SJ- text is retained while only a complete binding code is control data',async()=>{
    const ordinary=await store.ingest(config.accounts[0].source_id,'http-sender',m('2002',{text:'SJ-项目随记'}));
    assert.equal(ordinary.accepted,true);assert.equal(ordinary.control,undefined);assert.equal(ordinary.message.text,'SJ-项目随记');
    const page=await store.list(W,{status:'all',q:'SJ-项目随记'});assert.equal(page.total,1);
  });
  await t.test('anonymous direct RPC/table and forged role argument cannot bypass invoker protection',async()=>{
    // Simulate a gateway that exposes the RPC despite its SQL EXECUTE grant.
    await sql('grant execute on function public.shijian_rpc_v1(text,jsonb) to anon,authenticated;');
    await assert.rejects(sql("set role anon;select public.shijian_rpc_v1('info','{\"role\":\"service_role\"}')"),/permission denied|shijian_service_identity_required/);
    // Even if schema discovery is accidentally allowed, the explicit trusted-role guard still rejects.
    await sql('grant usage on schema shijian_private to anon,authenticated;');
    await assert.rejects(sql("set role anon;select public.shijian_rpc_v1('info','{\"role\":\"service_role\"}')"),/shijian_service_identity_required/);
    await assert.rejects(sql('set role anon;select * from shijian_private.messages'),/permission denied/);
    await assert.rejects(sql('set role authenticated;select * from shijian_private.accounts'),/permission denied/);
    await sql('revoke execute on function public.shijian_rpc_v1(text,jsonb) from anon,authenticated;revoke usage on schema shijian_private from anon,authenticated;');
  });
});
