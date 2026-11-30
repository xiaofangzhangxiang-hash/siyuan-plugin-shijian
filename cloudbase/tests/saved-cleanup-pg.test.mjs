import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createHash,randomBytes } from 'node:crypto';
const container=process.env.SHIJIAN_PG_CONTAINER;
const enabled=typeof container==='string'&&/^shijian-[a-z0-9-]+$/.test(container);
const quote=v=>"'"+String(v).replaceAll("'","''")+"'";
const hash=v=>createHash('sha256').update(v).digest('hex');
function sql(query){return new Promise((resolve,reject)=>{
 const p=spawn('docker',['exec','-i',container,'psql','-U','postgres','-qAt','-v','ON_ERROR_STOP=1']);let out='',err='';
 p.stdout.on('data',x=>out+=x);p.stderr.on('data',x=>err+=x);p.on('error',reject);p.on('close',c=>c===0?resolve(out.trim()):reject(Error(err||'isolated_pg_failure')));p.stdin.end(query);
});}
const rpc=(action,args)=>`public.shijian_rpc_v1(${quote(action)},${quote(JSON.stringify(args))}::jsonb)`;

test('cleanup 002 migration is non-destructive; saved text only, bounded/repeatable and receipt/source preserving',{skip:!enabled},async()=>{
 const snapshot=`select jsonb_build_object('instance',(select to_jsonb(i) from shijian_private.instance i),'messages',(select md5(coalesce(jsonb_agg(to_jsonb(m) order by m.seq)::text,'')) from shijian_private.messages m),'accounts',(select md5(coalesce(jsonb_agg(to_jsonb(a) order by a.source_id)::text,'')) from shijian_private.accounts a));`;
 const before=await sql(snapshot);const migration=await readFile(new URL('../sql/002_saved_text_cleanup.sql',import.meta.url),'utf8');
 assert(!/drop\s+(table|schema)|create\s+table|insert\s+into\s+shijian_private\.instance/i.test(migration));
 await sql(migration);assert.equal(await sql(snapshot),before);
 const source='saved_cleanup_test_source',ident=hash(source);
 const setup={accounts:[{sourceId:source,name:'清理合成',identityHash:ident}]};
 const ids=Array.from({length:10},(_,i)=>hash('saved-cleanup-case-'+i));
 const fixtures=ids.map((id,i)=>({id,sourceId:source,sender:'cleanup-owner',messageId:String(7000+i),payload:{sourceName:'清理合成',type:'text',title:'保留来源',text:'合成正文'.repeat(200),description:'不应残留说明',url:'https://example.test/private-description',createdAt:'2024-01-02T03:04:05Z',privateExtra:'不应残留额外正文'},assets:[],jobs:[]}));
 const run=await sql(`begin;set local role service_role;
 select ${rpc('initialize',setup)};
 do $review$
 declare w text;r jsonb;op jsonb;before_active bigint;before_used bigint;before_stable jsonb;after_stable jsonb;fixture_payload jsonb;fixture_id text;idx integer:=0;
 begin
  select workspace_id,active_count,used_bytes into w,before_active,before_used from shijian_private.instance where singleton;
  if w is null then raise exception 'isolated workspace fixture required';end if;
  perform public.shijian_rpc_v1('binding_create',jsonb_build_object('sourceId',${quote(source)},'workspaceId',w,'codeHash',repeat('a',64)));
  perform public.shijian_rpc_v1('ingest',jsonb_build_object('sourceId',${quote(source)},'sender','cleanup-owner','isBinding',true,'bindingHash',repeat('a',64)));
  for fixture_payload in select value from jsonb_array_elements(${quote(JSON.stringify(fixtures))}::jsonb) loop
   r:=public.shijian_rpc_v1('ingest',fixture_payload);if r->>'accepted'<>'true' then raise exception 'fixture ingest failed';end if;
   fixture_id:=fixture_payload->>'id';
   if idx not in(2,3,4) then
    r:=public.shijian_rpc_v1('claim',jsonb_build_object('id',fixture_id,'workspaceId',w,'operationId','cleanup_operation_12345','recordId','20000101000000-7caa8e6','target',jsonb_build_object('destination','native','rootId','20000101000000-21b839a'),'owner','cleanup_device_12345'));
    op:=r->'operation';
    r:=public.shijian_rpc_v1('ack',jsonb_build_object('id',fixture_id,'workspaceId',w,'operationId',op->>'id','recordId',op->>'recordId','destination','native','owner',op->>'owner','generation',op->'generation'));
    if r->>'recordId' is null then raise exception 'fixture ack failed';end if;
   end if;
   idx:=idx+1;
  end loop;
  update shijian_private.messages set saved_at=clock_timestamp()-interval '20 days',operation=jsonb_set(operation,'{leaseUntil}','0') where source_id=${quote(source)} and status='saved';
  update shijian_private.messages set saved_at=clock_timestamp() where id=${quote(ids[1])};
  update shijian_private.messages set status='failed',saved_at=clock_timestamp()-interval '20 days' where id=${quote(ids[3])};
  update shijian_private.messages set status='ignored',saved_at=clock_timestamp()-interval '20 days' where id=${quote(ids[4])};
  update shijian_private.messages set operation=jsonb_set(operation,'{leaseUntil}',to_jsonb(extract(epoch from(clock_timestamp()+interval '1 hour')))) where id=${quote(ids[5])};
  update shijian_private.messages set receipt=null where id=${quote(ids[6])};
  update shijian_private.messages set assets='[{"id":"fake-preserved-media","status":"ready","name":"合成附件"}]',media_jobs='[{"mediaId":"private-media-preserve"}]' where id=${quote(ids[7])};
  select jsonb_agg(jsonb_build_object('id',m.id,'source',m.source_id,'msg',m.wechat_msg_id,'seq',m.seq,'op',m.operation,'receipt',m.receipt,'status',m.status,'time',m.payload->'createdAt') order by m.seq) into before_stable from shijian_private.messages m where source_id=${quote(source)};
  select active_count into before_active from shijian_private.instance where singleton;
  r:=public.shijian_rpc_v1('cleanup',jsonb_build_object('workspaceId',w,'confirm',false));if r->>'httpStatus'<>'422' then raise exception 'confirmation was optional';end if;
  r:=public.shijian_rpc_v1('cleanup',jsonb_build_object('workspaceId','wrong_workspace_12345','confirm',true));if r->>'httpStatus'<>'403' then raise exception 'workspace mismatch accepted';end if;
  r:=public.shijian_rpc_v1('cleanup',jsonb_build_object('workspaceId',w,'confirm',true,'limit',1));
  if r->>'cleaned'<>'1' or r->>'remainingEligible'<>'2' or r->>'skippedMedia'<>'1' or r->>'skippedActive'<>'1' or r->>'retentionDays'<>'7' then raise exception 'incorrect bounded result: %',r;end if;
  r:=public.shijian_rpc_v1('cleanup',jsonb_build_object('workspaceId',w,'confirm',true));if r->>'cleaned'<>'2' or r->>'hasMore'<>'false' then raise exception 'second batch wrong: %',r;end if;
  r:=public.shijian_rpc_v1('cleanup',jsonb_build_object('workspaceId',w,'confirm',true));if r->>'cleaned'<>'0' or r->>'freedBytesEstimate'<>'0' then raise exception 'repeat cleanup mutated again';end if;
  select jsonb_agg(jsonb_build_object('id',m.id,'source',m.source_id,'msg',m.wechat_msg_id,'seq',m.seq,'op',m.operation,'receipt',m.receipt,'status',m.status,'time',m.payload->'createdAt') order by m.seq) into after_stable from shijian_private.messages m where source_id=${quote(source)};
  if before_stable is distinct from after_stable then raise exception 'identity/receipt/frozen scope changed';end if;
  if (select active_count from shijian_private.instance where singleton)<>before_active then raise exception 'active quota counter changed';end if;
  if (select count(*) from shijian_private.messages where source_id=${quote(source)} and body_cleared)<>3 then raise exception 'wrong records cleaned';end if;
  if exists(select 1 from shijian_private.messages where source_id=${quote(source)} and body_cleared and (payload->>'text'<>'' or payload->>'description'<>'' or payload->>'url'<>'' or payload ? 'privateExtra')) then raise exception 'payload remained';end if;
  if exists(select 1 from shijian_private.messages where source_id=${quote(source)} and not body_cleared and payload->>'text'='') then raise exception 'pending/fresh/active/media body removed';end if;
  -- Metadata-only references must also protect an object even when the public DTO is incomplete.
  update shijian_private.messages set assets='[]',media_jobs='[]' where id=${quote(ids[7])};
  insert into shijian_private.objects(id,reference_count) values(${quote(hash('cleanup-preserved-object'))},1);
  insert into shijian_private.message_assets values(${quote(ids[7])},${quote(hash('cleanup-preserved-attachment'))},${quote(hash('cleanup-preserved-object'))});
  r:=public.shijian_rpc_v1('cleanup',jsonb_build_object('workspaceId',w,'confirm',true));
  if r->>'cleaned'<>'0' or r->>'skippedMedia'<>'1' or (select reference_count from shijian_private.objects where id=${quote(hash('cleanup-preserved-object'))})<>1 then raise exception 'object relation was not protected';end if;
  fixture_payload:=${quote(JSON.stringify(fixtures[0]))}::jsonb;
  r:=public.shijian_rpc_v1('ingest',fixture_payload);if r->>'duplicate'<>'true' or r->'message'->>'text'<>'' then raise exception 'late replay resurrected payload';end if;
  r:=public.shijian_rpc_v1('copy',jsonb_build_object('id',fixture_payload->>'id','workspaceId',w,'copyId','copy_cleaned_123456','copyMessageId',repeat('f',64)));if r->>'httpStatus'<>'409' then raise exception 'cleaned payload copied';end if;
  raise notice 'saved text cleanup preservation PASS';
 end $review$;
 rollback;`);
 assert.equal(await sql(snapshot),before,'Fixture rollback must restore all original business data');
});

test('concurrent cleanup skips locked rows and never interferes with a new active claim',{skip:!enabled},async()=>{
 const source='cleanup_race_'+randomBytes(6).toString('hex'),savedId=hash(source+'saved'),pendingId=hash(source+'pending');
 const workspace=await sql("select workspace_id from shijian_private.instance where singleton");
 const baseline=await sql("select jsonb_build_object('active',active_count,'bytes',used_bytes) from shijian_private.instance where singleton");
 const accounts={accounts:[{sourceId:source,name:'并发清理合成',identityHash:hash(source)}]};
 const text='CONCURRENT_SYNTHETIC_BODY_'.repeat(100);
 const payload={sourceName:'并发清理合成',type:'text',title:'并发合成',text,createdAt:'2024-01-02T03:04:05Z'};
 await sql(`begin;set local role service_role;select ${rpc('initialize',accounts)};
  select ${rpc('binding_create',{sourceId:source,workspaceId:workspace,codeHash:'b'.repeat(64)})};
  select ${rpc('ingest',{sourceId:source,sender:'cleanup-race-owner',isBinding:true,bindingHash:'b'.repeat(64)})};
  select ${rpc('ingest',{id:savedId,sourceId:source,sender:'cleanup-race-owner',messageId:'9001',payload,assets:[],jobs:[]})};
  select ${rpc('ingest',{id:pendingId,sourceId:source,sender:'cleanup-race-owner',messageId:'9002',payload,assets:[],jobs:[]})};
  select ${rpc('claim',{id:savedId,workspaceId:workspace,operationId:'saved_race_operation_123',recordId:'20000101000000-41773cd',target:{destination:'native'},owner:'saved_race_owner_123'})};
  select ${rpc('ack',{id:savedId,workspaceId:workspace,operationId:'saved_race_operation_123',recordId:'20000101000000-41773cd',destination:'native',owner:'saved_race_owner_123',generation:1})};
  update shijian_private.messages set saved_at=clock_timestamp()-interval '20 days',operation=jsonb_set(operation,'{leaseUntil}','0') where id=${quote(savedId)};commit;`);
 let holder;
 try{
  let mark;
  const locked=new Promise(resolve=>mark=resolve);
  const p=spawn('docker',['exec','-i',container,'psql','-U','postgres','-qAt','-v','ON_ERROR_STOP=1']);
  let out='',err='';p.stdout.on('data',v=>{out+=v;if(out.includes('cleanup_lock_ready'))mark();});p.stderr.on('data',v=>err+=v);
  holder=new Promise((resolve,reject)=>{p.on('error',reject);p.on('close',c=>c===0?resolve():reject(Error(err)));});
  p.stdin.end(`begin;set local role service_role;select id from shijian_private.messages where id=${quote(savedId)} for update;select 'cleanup_lock_ready';select pg_sleep(2);rollback;`);
  await Promise.race([locked,holder.then(()=>{throw Error('lock holder ended before ready');})]);
  const claimArgs={id:pendingId,workspaceId:workspace,operationId:'active_race_operation_123',recordId:'20000101000000-aa3449f',target:{destination:'liuhui',liuhuiScope:'unchanged-concurrent-scope'},owner:'active_race_owner_123'};
  const [cleaned,claimed]=await Promise.all([
    sql(`set statement_timeout='1500ms';set role service_role;select ${rpc('cleanup',{workspaceId:workspace,confirm:true})}`),
    sql(`set role service_role;select ${rpc('claim',claimArgs)}`)
  ]).then(values=>values.map(v=>JSON.parse(v)));
  assert.equal(cleaned.cleaned,0);assert.equal(cleaned.hasMore,true);
  assert.equal(claimed.status,'pending');assert.equal(claimed.text,text);assert.equal(claimed.operation.target.liuhuiScope,claimArgs.target.liuhuiScope);
  await holder;
  const after=JSON.parse(await sql(`set role service_role;select ${rpc('cleanup',{workspaceId:workspace,confirm:true})}`));assert.equal(after.cleaned,1);
  const pending=JSON.parse(await sql(`set role service_role;select ${rpc('get',{workspaceId:workspace,id:pendingId})}`));
  assert.equal(pending.text,text);assert.equal(pending.status,'pending');assert.deepEqual(pending.operation,claimed.operation);
 }finally{
  if(holder)await holder;
  // Remove only committed synthetic fixtures; preserve every other row and its quota contribution.
  await sql(`begin;
   update shijian_private.instance set active_count=active_count-(select count(*) from shijian_private.messages where source_id=${quote(source)} and status<>'saved'),
    used_bytes=used_bytes-(select coalesce(sum(size_bytes),0) from shijian_private.messages where source_id=${quote(source)}) where singleton;
   delete from shijian_private.messages where source_id=${quote(source)};
   delete from shijian_private.accounts where source_id=${quote(source)};commit;`);
 }
 assert.equal(await sql("select jsonb_build_object('active',active_count,'bytes',used_bytes) from shijian_private.instance where singleton"),baseline);
});
