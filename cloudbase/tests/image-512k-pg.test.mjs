import test from 'node:test';import assert from 'node:assert/strict';import {spawn} from 'node:child_process';import {readFile} from 'node:fs/promises';import {createHash,randomBytes} from 'node:crypto';import {PgStore} from '../lib/store.mjs';
const container=process.env.SHIJIAN_PG_CONTAINER,enabled=typeof container==='string'&&/^shijian-[a-z0-9-]+$/.test(container);
const quote=v=>"'"+String(v).replaceAll("'","''")+"'",hash=v=>createHash('sha256').update(v).digest('hex');
function sql(q){return new Promise((resolve,reject)=>{const p=spawn('docker',['exec','-i',container,'psql','-U','postgres','-qAt','-v','ON_ERROR_STOP=1']);let out='',err='';p.stdout.on('data',v=>out+=v);p.stderr.on('data',v=>err+=v);p.on('error',reject);p.on('close',c=>c?reject(Error(err)):resolve(out.trim()));p.stdin.end(q);});}
const rpc=async(action,args)=>JSON.parse(await sql(`set role service_role;select public.shijian_rpc_v1(${quote(action)},${quote(JSON.stringify(args))}::jsonb);`));
const owner='image512_device_12345';let pg,workspace,source,sequence=1000;
const meta=(job,size)=>({sha256:'a'.repeat(64),size,mime:'image/jpeg',name:'合成.jpg',objectId:'synthetic-512-object',bucket:'shijian-media',objectPath:job.objectPath});
async function image(type='image'){const r=await pg.ingest(source,'synthetic_sender',{messageId:String(sequence++),type,text:'',createdAt:'2026-11-29T00:00:00Z',attachments:[{name:'合成.jpg',mime:'image/jpeg',media_id:'synthetic',sourceURL:'https://mmbiz.qpic.cn/synthetic-only'}]});return r.message;}
const facts=async id=>JSON.parse(await sql(`select to_jsonb(j) from shijian_private.media_jobs j where attachment_id=${quote(id)}`));
const retry=async(id,extra={})=>rpc('retry',{id,workspaceId:workspace,configuredSourceIds:[source],...extra});
const snapshot=()=>sql(`select jsonb_build_object('instance',(select to_jsonb(i) from shijian_private.instance i),'jobs',(select jsonb_agg(to_jsonb(j) order by attachment_id) from shijian_private.media_jobs j),'reservations',(select jsonb_agg(to_jsonb(r) order by attachment_id,generation) from shijian_private.media_reservations r),'messages',(select jsonb_agg(to_jsonb(m) order by seq) from shijian_private.messages m),'objects',(select jsonb_agg(to_jsonb(o) order by id) from shijian_private.objects o));`);
test('004 preserves old 256KiB leases/ready objects and explicitly retries original too_large once at 512KiB',{skip:!enabled},async()=>{
 // Recreate only the legacy default for synthetic pre-004 fixtures; never run this test against a real database.
 await sql('alter table shijian_private.media_reservations alter column reserved_bytes set default 262144');
 await sql(await readFile(new URL('../sql/003_image_media.sql',import.meta.url),'utf8'));
 source='image512_'+randomBytes(6).toString('hex');pg=new PgStore({accounts:[{source_id:source,name:'512合成',app_id:'wx'+source,recipient_id:'gh'+source}],client:{rpc:async(_n,{p_action,p_args})=>({data:await rpc(p_action,p_args)})}});
 let info=await pg.info();workspace=info.workspaceId||'image512_workspace_12345';if(!info.workspaceId)await pg.claimWorkspace(workspace);
 await pg.createBinding(source,workspace,hash('SJ-'+'A'.repeat(32)));await pg.ingest(source,'synthetic_sender',{text:'SJ-'+'A'.repeat(32)});
 const failed=await image(),aid=failed.attachments[0].id,old=await pg.prepareMedia(aid,workspace,owner);assert.equal(old.maxBytes,262144);await pg.failMedia(aid,workspace,owner,1,'too_large');
 const already=await image(),readyId=already.attachments[0].id,readyJob=await pg.prepareMedia(readyId,workspace,owner);await pg.commitMedia(readyId,workspace,owner,1,meta(readyJob,100));const readyBefore=await pg.readMedia(readyId,workspace);
 const leased=await image(),leasedId=leased.attachments[0].id,lease=await pg.prepareMedia(leasedId,workspace,owner);
 // Counterexample against 003: the old retry alters DTO but leaves the job permanently failed.
 await retry(failed.id);assert.equal((await facts(aid)).stage,'failed');await assert.rejects(pg.prepareMedia(aid,workspace,owner),e=>e.code==='too_large');
 const before=await snapshot(),migration=await readFile(new URL('../sql/004_image_512k.sql',import.meta.url),'utf8');await sql(migration);assert.equal(await snapshot(),before,'004 must not eagerly retry or rewrite existing business rows');await sql(migration);assert.equal(await snapshot(),before,'004 reapplication preserves instance/data');
 assert.equal((await pg.info()).capabilities.imageMaxBytes,524288);assert.deepEqual(await pg.readMedia(readyId,workspace),readyBefore);
 assert.equal((await pg.mediaLease(leasedId,workspace,owner,1)).maxBytes,262144);await assert.rejects(pg.commitMedia(leasedId,workspace,owner,1,meta(lease,420908)),e=>e.code==='invalid_media_metadata');await pg.commitMedia(leasedId,workspace,owner,1,meta(lease,100));
 const original=await facts(aid),reservationBefore=await sql(`select sum(reserved_bytes) from shijian_private.media_reservations where attachment_id=${quote(aid)}`);await retry(failed.id);const rearmed=await facts(aid);assert.equal(rearmed.stage,'pending');assert.equal(rearmed.generation,original.generation);assert.equal(rearmed.attempts,1);assert.equal(rearmed.source_url,original.source_url);assert.equal(await sql(`select sum(reserved_bytes) from shijian_private.media_reservations where attachment_id=${quote(aid)}`),reservationBefore);
 const second=await pg.prepareMedia(aid,workspace,owner);assert.equal(second.generation,2);assert.equal(second.attempts,2);assert.equal(second.maxBytes,524288);assert.equal(await sql(`select reserved_bytes from shijian_private.media_reservations where attachment_id=${quote(aid)} and generation=1`),'262144');
 const counters=JSON.parse(await sql('select jsonb_build_object(\'r\',media_reserved_bytes,\'u\',media_used_bytes) from shijian_private.instance'));await pg.commitMedia(aid,workspace,owner,2,meta(second,420908));await pg.commitMedia(aid,workspace,owner,2,meta(second,420908));
 const after=JSON.parse(await sql('select jsonb_build_object(\'r\',media_reserved_bytes,\'u\',media_used_bytes) from shijian_private.instance'));assert.equal(counters.r-after.r,524288);assert.equal(after.u-counters.u,420908);
 const final=await pg.get(failed.id,workspace);assert.equal(final.id,failed.id);assert.equal(final.messageId,failed.messageId);assert.equal(final.operation,undefined);assert.equal(final.attachments[0].size,420908);assert.equal((await pg.prepareMedia(aid,workspace,owner)).maxBytes,524288);
 assert.equal(await sql('select (select coalesce(sum(reserved_bytes),0) from shijian_private.media_reservations)=media_reserved_bytes and (select coalesce(sum(size_bytes),0) from shijian_private.objects where stage=\'ready\')=media_used_bytes and media_reserved_bytes+media_used_bytes<=8388608 from shijian_private.instance'),'t');
});
test('retry re-arms only current configured bound image with no operation, too_large and attempts below two',{skip:!enabled},async()=>{
 const cases=['unconfigured','unbound','frozen','exhausted','wrong-code','voice'];
 for(const kind of cases){const msg=await image(kind==='voice'?'voice':'image'),aid=msg.attachments[0].id;await sql(`update shijian_private.media_jobs set stage='failed',failure_code=${quote(kind==='wrong-code'?'network_timeout':'too_large')},attempts=${kind==='exhausted'?2:1} where attachment_id=${quote(aid)}`);
 if(kind==='frozen')await sql(`update shijian_private.messages set operation='{"id":"preserve-operation","target":{"destination":"liuhui","liuhuiScope":"preserve-scope"}}' where id=${quote(msg.id)}`);
 if(kind==='unbound')await sql(`update shijian_private.accounts set sender=null where source_id=${quote(source)}`);
 const before=await facts(aid);try{await retry(msg.id,kind==='unconfigured'?{configuredSourceIds:[]}:{});assert.deepEqual(await facts(aid),before,kind+' must not rearm/reset job');}finally{if(kind==='unbound')await sql(`update shijian_private.accounts set sender='synthetic_sender' where source_id=${quote(source)}`);}
 if(kind==='frozen')assert.equal(await sql(`select operation->'target'->>'liuhuiScope' from shijian_private.messages where id=${quote(msg.id)}`),'preserve-scope');
 }
 const msg=await image();const aid=msg.attachments[0].id;await sql(`update shijian_private.media_jobs set stage='failed',failure_code='too_large',attempts=1 where attachment_id=${quote(aid)}`);
 const before=await facts(aid);assert.equal((await retry(msg.id,{workspaceId:'wrong_workspace_12345'})).httpStatus,403);assert.deepEqual(await facts(aid),before);
 const absent=await rpc('retry',{id:msg.id,workspaceId:workspace});assert.equal(absent.error,undefined);assert.deepEqual(await facts(aid),before,'Missing trusted configured source list fails closed');
});
test('512KiB generations keep the 8MiB ceiling and reject insufficient reservation without consuming an attempt',{skip:!enabled},async()=>{
 const msg=await image(),aid=msg.attachments[0].id;const used=Number(await sql('select media_used_bytes from shijian_private.instance')),reserved=Number(await sql('select media_reserved_bytes from shijian_private.instance'));
 try{
 await sql(`update shijian_private.instance set media_used_bytes=${8388608-reserved-524288+1} where singleton`);await assert.rejects(pg.prepareMedia(aid,workspace,owner),e=>e.code==='media_quota_exceeded');assert.equal((await facts(aid)).attempts,0);
 await sql(`update shijian_private.instance set media_used_bytes=${8388608-reserved-524288} where singleton`);const job=await pg.prepareMedia(aid,workspace,owner);assert.equal(job.maxBytes,524288);assert.equal(await sql('select media_used_bytes+media_reserved_bytes from shijian_private.instance'),'8388608');
 await assert.rejects(pg.commitMedia(aid,workspace,owner,job.generation,meta(job,524289)),e=>e.code==='invalid_media_metadata');
 }finally{await sql(`update shijian_private.instance set media_used_bytes=${used} where singleton;update shijian_private.media_jobs set lease_until=clock_timestamp()-interval '1 second' where attachment_id=${quote(aid)}`);}
});
test('004 retains unauthorized ingress, workspace and invoker/private-table denial',{skip:!enabled},async()=>{
 const r=await pg.ingest(source,'unbound_other_sender',{messageId:'99999',type:'image',createdAt:'2026-11-29T00:00:00Z',attachments:[{sourceURL:'https://mmbiz.qpic.cn/UNAUTHORIZED_SENTINEL',mime:'image/jpeg'}]});assert.equal(r.accepted,false);assert.equal(await sql("select count(*) from shijian_private.media_jobs where source_url like '%UNAUTHORIZED_SENTINEL%'"),'0');
 for(const role of ['anon','authenticated'])await assert.rejects(sql(`set role ${role};set request.jwt.claims='{"role":"service_role"}';select * from shijian_private.media_reservations;`),/permission denied/);
 assert.equal(await sql("select not prosecdef from pg_proc where oid='public.shijian_rpc_v1(text,jsonb)'::regprocedure"),'t');
});
