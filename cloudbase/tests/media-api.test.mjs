import test from 'node:test';import assert from 'node:assert/strict';import {createHash} from 'node:crypto';
import {createApi} from '../lib/api.mjs';import {PgStore} from '../lib/store.mjs';
const W='media_workspace_test_123',id='a'.repeat(64),owner='synthetic_media_owner';
const config={client_token:'c'.repeat(40),admin_token:'a'.repeat(40),accounts:[]};
const headers={Authorization:'Bearer '+config.client_token,'X-Workspace-ID':W};
const store={info:async()=>({workspaceId:W,capabilities:{mediaPrepare:true,mediaDownload:true}})};
test('media stages require token/workspace/exact input and never return source or storage internals',async()=>{
 const calls=[];const media={prepare:async(...args)=>{calls.push(args);return {attachmentId:id,owner,generation:1,stage:'leased',maxBytes:262144,sourceURL:'https://private-source.invalid/path',objectPath:'private/path',bucket:'private'};}};
 const api=createApi({config,store,media}),request={method:'POST',path:'/v1/media/'+id+'/prepare',headers,body:{owner},deadlineAt:12345};
 assert.equal((await api({...request,headers:{}})).status,401);
 assert.equal((await api({...request,headers:{...headers,'X-Workspace-ID':'wrong_workspace_123456'}})).status,403);
 for(const body of [{owner,url:'https://attacker.test'},{owner,bucket:'private'},{owner,deadlineAt:999999},{owner,generation:1},{}])assert.equal((await api({...request,body})).status,422);
 assert.equal(calls.length,0);const r=await api(request);assert.equal(r.status,200);assert.equal(r.body.generation,1);assert(!JSON.stringify(r).includes('private'));assert.deepEqual(calls,[[id,W,{owner,deadlineAt:12345}]]);
 assert.equal((await createApi({config,store})({method:'GET',path:'/v1/info',headers})).body.capabilities.mediaPrepare,false);
 assert.equal((await createApi({config,store})({method:'GET',path:'/v1/media/'+id,headers})).status,409);
});
test('private media bytes use hash header, exact MIME and body; corrupt bytes are refused',async()=>{
 const bytes=Buffer.from([137,80,78,71,13,10,26,10]),sha256=createHash('sha256').update(bytes).digest('hex');let called;
 const media={read:async(...args)=>{called=args;return {bytes,mime:'image/png',sha256};}};
 const api=createApi({config,store,media}),req={method:'GET',path:'/v1/media/'+id,headers,deadlineAt:777};
 const r=await api(req);assert.equal(r.status,200);assert.deepEqual(r.body,bytes);assert.equal(r.headers['Content-Type'],'image/png');assert.equal(r.headers['X-Content-SHA256'],sha256);assert.deepEqual(called,[id,W,{deadlineAt:777}]);
 const bad=createApi({config,store,media:{read:async()=>({bytes,mime:'image/png',sha256:'f'.repeat(64)})}});assert.equal((await bad(req)).status,503);
});
test('trusted image source is passed only in private RPC jobs, never in payload/assets; voice has no URL',async()=>{
 const calls=[];const pg=new PgStore({accounts:[{source_id:'synthetic_media_source',name:'合成',app_id:'wxSynthetic',recipient_id:'ghSynthetic'}],client:{rpc:async(_n,a)=>{calls.push(a);return {data:a.p_action==='initialize'?{instanceId:'b'.repeat(32)}:{accepted:false}};}}});
 const input={messageId:'12345',type:'image',text:'',createdAt:'2026-11-29T00:00:00Z',attachments:[{sourceURL:'https://mmbiz.qpic.cn/synthetic',media_id:'synthetic',mime:'image/jpeg'}]};
 await pg.ingest('synthetic_media_source','synthetic_sender',input);const args=calls.at(-1).p_args;assert.equal(args.jobs[0].sourceURL,input.attachments[0].sourceURL);assert(!JSON.stringify([args.payload,args.assets]).includes('qpic.cn'));
 await pg.ingest('synthetic_media_source','synthetic_sender',{...input,type:'voice'});assert.equal(calls.at(-1).p_args.jobs[0].sourceURL,undefined);
});
