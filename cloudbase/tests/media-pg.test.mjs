import test from 'node:test';import assert from 'node:assert/strict';import {spawn} from 'node:child_process';import {readFile} from 'node:fs/promises';import {createHash,randomBytes} from 'node:crypto';import {PgStore} from '../lib/store.mjs';
const container=process.env.SHIJIAN_PG_CONTAINER;const enabled=typeof container==='string'&&/^shijian-[a-z0-9-]+$/.test(container);
const quote=v=>"'"+String(v).replaceAll("'","''")+"'";const hash=v=>createHash('sha256').update(v).digest('hex');
function sql(q){return new Promise((resolve,reject)=>{const p=spawn('docker',['exec','-i',container,'psql','-U','postgres','-qAt','-v','ON_ERROR_STOP=1']);let out='',err='';p.stdout.on('data',x=>out+=x);p.stderr.on('data',x=>err+=x);p.on('error',reject);p.on('close',code=>code?reject(Error(err)):resolve(out.trim()));p.stdin.end(q);});}
const rpc=async(action,args)=>JSON.parse(await sql(`set role service_role;select public.shijian_rpc_v1(${quote(action)},${quote(JSON.stringify(args))}::jsonb);`));
const W='synthetic_media_workspace_123',owner='synthetic_media_device_123';
let pg,source,seq=1000;
async function setup(){await sql(await readFile(new URL('../sql/003_image_media.sql',import.meta.url),'utf8'));source='media_test_'+randomBytes(6).toString('hex');pg=new PgStore({accounts:[{source_id:source,name:'图片合成',app_id:'wx'+source,recipient_id:'gh'+source}],client:{rpc:async(_n,{p_action,p_args})=>({data:await rpc(p_action,p_args)})}});await pg.info();const info=await pg.info();if(!info.workspaceId)await pg.claimWorkspace(W);return info.workspaceId||W;}
async function bind(workspace){await pg.createBinding(source,workspace,hash('SJ-'+'A'.repeat(32)));await pg.ingest(source,'synthetic_sender',{text:'SJ-'+'A'.repeat(32)});}
async function image(type='image',url=true){const r=await pg.ingest(source,'synthetic_sender',{messageId:String(seq++),type,text:'',createdAt:'2026-11-29T00:00:00Z',attachments:[{name:'合成.jpg',mime:'image/jpeg',media_id:'synthetic',...(url?{sourceURL:'https://mmbiz.qpic.cn/synthetic-only'}:{})}]});return r.message;}
const meta=job=>({sha256:'a'.repeat(64),size:100,mime:'image/png',name:'合成.png',objectId:'synthetic-storage-id',bucket:'shijian-media',objectPath:job.objectPath});
test('003 image jobs preserve migration identity, reject unauthorized persistence, CAS/recovery and copied references',{skip:!enabled},async()=>{
 const before=await sql('select instance_id from shijian_private.instance');const workspace=await setup();assert.equal(await sql('select instance_id from shijian_private.instance'),before);await setup();assert.equal(await sql('select instance_id from shijian_private.instance'),before);
 const unauthorized=await pg.ingest(source,'unbound_sender',{messageId:'999',type:'image',createdAt:'2026-11-29T00:00:00Z',attachments:[{sourceURL:'https://mmbiz.qpic.cn/PRIVATE_SENTINEL',mime:'image/jpeg'}]});assert.equal(unauthorized.accepted,false);assert.equal(await sql("select count(*) from shijian_private.media_jobs where source_url like '%PRIVATE_SENTINEL%'"),'0');
 await bind(workspace);const msg=await image();assert(!JSON.stringify(msg).includes('qpic.cn'));const aid=msg.attachments[0].id;assert.equal(await sql(`select count(*) from shijian_private.messages where id=${quote(msg.id)} and media_jobs::text like '%qpic.cn%'`),'0');
 await assert.rejects(pg.prepareMedia(aid,'wrong_workspace_123456',owner),e=>e.status===403);
 const first=await pg.prepareMedia(aid,workspace,owner);assert.equal(first.sourceURL,'https://mmbiz.qpic.cn/synthetic-only');assert.equal(first.maxBytes,262144);assert.equal(first.generation,1);
 assert.equal((await pg.prepareMedia(aid,workspace,owner)).generation,1);await assert.rejects(pg.prepareMedia(aid,workspace,'other_media_device_12345'),e=>e.status===409);
 assert.deepEqual(await pg.mediaLease(aid,workspace,owner,1),first,'Same generation survives transfer-response loss for storage info reconciliation');
 await assert.rejects(pg.claim(msg.id,workspace,{operationId:'synthetic_operation_12345',recordId:'20000101000000-659d49f',owner,target:{destination:'liuhui',liuhuiScope:'synthetic'}}),e=>e.code==='attachment_incomplete');
 const reservationBefore=JSON.parse(await sql('select jsonb_build_object(\'reserved\',media_reserved_bytes,\'used\',media_used_bytes) from shijian_private.instance'));
 await assert.rejects(pg.commitMedia(aid,workspace,owner,1,{...meta(first),bucket:'public'}),e=>e.status===422);
 await assert.rejects(pg.commitMedia(aid,workspace,owner,1,{...meta(first),size:262145}),e=>e.status===422);
 await pg.commitMedia(aid,workspace,owner,1,meta(first));await pg.commitMedia(aid,workspace,owner,1,meta(first));
 const reservationAfter=JSON.parse(await sql('select jsonb_build_object(\'reserved\',media_reserved_bytes,\'used\',media_used_bytes) from shijian_private.instance'));assert.equal(reservationBefore.reserved-reservationAfter.reserved,262144);assert.equal(reservationAfter.used-reservationBefore.used,100);
 const ready=await pg.get(msg.id,workspace);assert.equal(ready.attachments[0].status,'ready');assert.equal(ready.attachments[0].mime,'image/png');const stored=await pg.readMedia(aid,workspace);assert.equal(stored.objectPath,first.objectPath);assert.equal(stored.objectId,'synthetic-storage-id');
 const claimed=await pg.claim(msg.id,workspace,{operationId:'synthetic_operation_12345',recordId:'20000101000000-659d49f',owner,target:{destination:'liuhui',liuhuiScope:'synthetic'}});await pg.ack(msg.id,workspace,{operationId:claimed.operation.id,recordId:claimed.operation.recordId,owner,generation:claimed.operation.generation,destination:'liuhui'});
 const copy=await pg.copy(msg.id,workspace,'synthetic_copy_123456');assert.equal(copy.attachments[0].id,aid);assert.equal((await pg.readMedia(aid,workspace)).sha256,meta(first).sha256);assert.equal(await sql(`select reference_count from shijian_private.objects where id=${quote(aid)}`),'2');
 const missing=await image('image',false);await assert.rejects(pg.prepareMedia(missing.attachments[0].id,workspace,owner),e=>e.code==='source_missing');const voice=await image('voice',true);await assert.rejects(pg.prepareMedia(voice.attachments[0].id,workspace,owner),e=>e.code==='unsupported_media');
});
test('media lease timeout fences old generations, bounded retries retain uncertain reservation and quota refuses growth',{skip:!enabled},async()=>{
 const workspace=await setup();await bind(workspace);const a=await image(),b=await image();const aid=a.attachments[0].id,bid=b.attachments[0].id;const first=await pg.prepareMedia(aid,workspace,owner);
 await assert.rejects(pg.prepareMedia(bid,workspace,owner),e=>e.code==='media_busy');
 await sql(`update shijian_private.media_jobs set lease_until=clock_timestamp()-interval '1 second' where attachment_id=${quote(aid)}`);
 await assert.rejects(pg.commitMedia(aid,workspace,owner,1,meta(first)),e=>e.code==='media_lease_expired');
 const next=await pg.prepareMedia(aid,workspace,'other_media_device_12345');assert.equal(next.generation,2);assert.notEqual(next.objectPath,first.objectPath);
 await assert.rejects(pg.commitMedia(aid,workspace,owner,1,meta(first)),e=>e.code==='media_lease_changed');
 await assert.rejects(pg.failMedia(aid,workspace,'other_media_device_12345',2,'SECRET_RAW_ERROR'),e=>e.status===422);
 const fail=await pg.failMedia(aid,workspace,'other_media_device_12345',2,'network_timeout');assert.equal(fail.stage,'failed');assert.equal(fail.failureCode,'network_timeout');await assert.rejects(pg.prepareMedia(aid,workspace,owner),e=>e.status===409);assert.equal(await sql(`select sum(reserved_bytes) from shijian_private.media_reservations where attachment_id=${quote(aid)}`),'524288');
 const base=await sql('select media_used_bytes from shijian_private.instance');await sql('update shijian_private.instance set media_used_bytes=8388608 where singleton');try{await assert.rejects(pg.prepareMedia(bid,workspace,owner),e=>e.status===507);assert.equal(await sql(`select attempts from shijian_private.media_jobs where attachment_id=${quote(bid)}`),'0');}finally{await sql(`update shijian_private.instance set media_used_bytes=${Number(base)} where singleton`);}
});
test('concurrent prepares reserve only one globally active job',{skip:!enabled},async()=>{
 const workspace=await setup();await bind(workspace);const a=await image(),b=await image();
 const results=await Promise.allSettled([pg.prepareMedia(a.attachments[0].id,workspace,owner),pg.prepareMedia(b.attachments[0].id,workspace,'other_media_device_12345')]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.filter(r=>r.status==='rejected'&&r.reason.code==='media_busy').length,1);
 const active=results.find(r=>r.status==='fulfilled').value;
 await sql(`update shijian_private.media_jobs set lease_until=clock_timestamp()-interval '1 second' where attachment_id=${quote(active.attachmentId)}`);
});
test('new private media tables deny anonymous and authenticated despite fabricated service claims',{skip:!enabled},async()=>{
 for(const role of ['anon','authenticated'])await assert.rejects(sql(`set role ${role};set request.jwt.claims='{"role":"service_role"}';select * from shijian_private.media_jobs;`),/permission denied/);
});
