import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
const container=process.env.SHIJIAN_PG_CONTAINER;
const enabled=typeof container==='string'&&/^shijian-[a-z0-9-]+$/.test(container);
const quote=v=>"'"+String(v).replaceAll("'","''")+"'";
const hash=v=>createHash('sha256').update(v).digest('hex');
function sql(query){return new Promise((resolve,reject)=>{
 const p=spawn('docker',['exec','-i',container,'psql','-U','postgres','-qAt','-v','ON_ERROR_STOP=1']);let out='',err='';
 p.stdout.on('data',x=>out+=x);p.stderr.on('data',x=>err+=x);p.on('error',reject);p.on('close',code=>code===0?resolve(out.trim()):reject(Error(err||'isolated_pg_failure')));p.stdin.end(query);
});}

test('independent local PG: anon/authenticated cannot call RPC or private tables, including local forged claims',{skip:!enabled},async()=>{
 const rights=await sql(`select json_build_object('anon_rpc',has_function_privilege('anon','public.shijian_rpc_v1(text,jsonb)','EXECUTE'),'authenticated_rpc',has_function_privilege('authenticated','public.shijian_rpc_v1(text,jsonb)','EXECUTE'),'anon_schema',has_schema_privilege('anon','shijian_private','USAGE'),'authenticated_schema',has_schema_privilege('authenticated','shijian_private','USAGE'),'service_rpc',has_function_privilege('service_role','public.shijian_rpc_v1(text,jsonb)','EXECUTE'),'all_rls',(select bool_and(c.relrowsecurity) from pg_class c join pg_namespace n on c.relnamespace=n.oid where n.nspname='shijian_private' and c.relkind='r'));`);
 assert.deepEqual(JSON.parse(rights),{anon_rpc:false,authenticated_rpc:false,anon_schema:false,authenticated_schema:false,service_rpc:true,all_rls:true});
 await assert.rejects(sql("set role anon;select public.shijian_rpc_v1('info','{}');"),/permission denied|service_identity_required/);
 await assert.rejects(sql('set role authenticated;select * from shijian_private.messages;'),/permission denied/);
 // In-transaction temporary grants mimic an accidentally exposed RPC. Connection
 // failure rolls them back; no permissions remain changed after this adversarial case.
 await assert.rejects(sql(`begin;grant usage on schema shijian_private to anon;grant execute on function public.shijian_rpc_v1(text,jsonb) to anon;set local role anon;select set_config('request.jwt.claims','{"role":"service_role"}',true);select public.shijian_rpc_v1('info','{}');rollback;`),/permission denied/);
 assert.equal(await sql("select has_schema_privilege('anon','shijian_private','USAGE')"),'f');
});

test('independent local PG: unauthorized body/assets never persist; frozen target, stale ACK and quota refuse writes',{skip:!enabled},async()=>{
 const sourceA='security_review_source_a',sourceB='security_review_source_b';
 const idA=hash('independent-pg-a'),idB=hash('independent-pg-b'),idRejected=hash('independent-pg-rejected');
 const accounts=[{sourceId:sourceA,name:'独立合成A',identityHash:hash('identity-'+sourceA)},{sourceId:sourceB,name:'独立合成B',identityHash:hash('identity-'+sourceB)}];
 const body={id:idA,sourceId:sourceA,sender:'unbound-independent',messageId:'18446744073709551615',isBinding:false,payload:{type:'text',title:'unauthorized-persistence-canary',text:'private-body-canary',createdAt:'2026-11-29T00:00:00Z'},assets:[{id:hash('unbound-asset'),status:'pending',mime:'image/jpeg',name:'private-asset-canary'}],jobs:[{mediaId:'private-media-id-canary'}]};
 const run=await sql(`begin;
 set local role service_role;
 select public.shijian_rpc_v1('initialize',${quote(JSON.stringify({accounts}))}::jsonb);
 do $review$
 declare r jsonb; op jsonb; w text; before_objects bigint; before_active bigint; a text:=${quote(sourceA)}; b text:=${quote(sourceB)}; payload jsonb;
 begin
  select workspace_id,active_count into w,before_active from shijian_private.instance where singleton;
  if w is null then raise exception 'independent test requires existing isolated fixture workspace';end if;
  select count(*) into before_objects from shijian_private.objects;
  r:=public.shijian_rpc_v1('ingest',${quote(JSON.stringify(body))}::jsonb);
  if r->>'accepted'<>'false' or exists(select 1 from shijian_private.messages where source_id=a) or (select count(*) from shijian_private.objects)<>before_objects or exists(select 1 from shijian_private.message_assets where attachment_id=${quote(hash('unbound-asset'))}) then raise exception 'unauthorized persistence';end if;
  foreach a in array array[${quote(sourceA)},${quote(sourceB)}] loop
   perform public.shijian_rpc_v1('binding_create',jsonb_build_object('sourceId',a,'workspaceId',w,'codeHash',repeat('a',64)));
   perform public.shijian_rpc_v1('ingest',jsonb_build_object('sourceId',a,'sender','trusted-independent','isBinding',true,'bindingHash',repeat('a',64)));
  end loop;
  a:=${quote(sourceA)};
  payload:=jsonb_build_object('type','text','text','authorized-synthetic','title','独立合成','createdAt','2026-11-29T00:00:00Z');
  r:=public.shijian_rpc_v1('ingest',jsonb_build_object('id',${quote(idA)},'sourceId',a,'sender','trusted-independent','messageId','18446744073709551615','payload',payload,'assets','[]'::jsonb,'jobs','[]'::jsonb));
  r:=public.shijian_rpc_v1('ingest',jsonb_build_object('id',${quote(idA)},'sourceId',a,'sender','trusted-independent','messageId','18446744073709551615','payload',payload,'assets','[]'::jsonb,'jobs','[]'::jsonb));
  if r->>'duplicate'<>'true' then raise exception 'callback duplicate lost';end if;
  perform public.shijian_rpc_v1('ingest',jsonb_build_object('id',${quote(idB)},'sourceId',b,'sender','trusted-independent','messageId','18446744073709551615','payload',payload,'assets','[]'::jsonb,'jobs','[]'::jsonb));
  if (select count(*) from shijian_private.messages where source_id in(a,b))<>2 then raise exception 'cross-source identity collapsed';end if;
  r:=public.shijian_rpc_v1('claim',jsonb_build_object('id',${quote(idA)},'workspaceId',w,'operationId','independent_operation_1','recordId','20000101000000-03dff2b','target',jsonb_build_object('destination','native','rootId','20000101000000-861b791'),'owner','independent_owner_1'));
  op:=r->'operation';
  r:=public.shijian_rpc_v1('claim',jsonb_build_object('id',${quote(idA)},'workspaceId',w,'operationId','independent_operation_2','recordId','20000101000000-9db2ca9','target',jsonb_build_object('destination','liuhui'),'owner','independent_owner_1'));
  if r->'operation'->>'recordId'<>'20000101000000-03dff2b' or r->'operation'->'target'->>'destination'<>'native' then raise exception 'frozen target moved';end if;
  r:=public.shijian_rpc_v1('ack',jsonb_build_object('id',${quote(idA)},'workspaceId',w,'operationId',op->>'id','recordId',op->>'recordId','destination','liuhui','owner',op->>'owner','generation',1));
  if r->>'httpStatus'<>'409' then raise exception 'wrong target ack accepted';end if;
  r:=public.shijian_rpc_v1('ack',jsonb_build_object('id',${quote(idA)},'workspaceId',w,'operationId',op->>'id','recordId',op->>'recordId','destination','native','owner','wrong_independent_owner','generation',1));
  if r->>'httpStatus'<>'409' then raise exception 'stale owner ack accepted';end if;
  perform public.shijian_rpc_v1('ack',jsonb_build_object('id',${quote(idA)},'workspaceId',w,'operationId',op->>'id','recordId',op->>'recordId','destination','native','owner',op->>'owner','generation',1));
  update shijian_private.instance set max_messages=active_count where singleton;
  r:=public.shijian_rpc_v1('copy',jsonb_build_object('id',${quote(idA)},'workspaceId',w,'copyId','independent_copy_1','copyMessageId',${quote(idRejected)}));
  if r->>'httpStatus'<>'507' or exists(select 1 from shijian_private.messages where id=${quote(idRejected)}) then raise exception 'copy quota bypass';end if;
  r:=public.shijian_rpc_v1('ingest',jsonb_build_object('id',${quote(idRejected)},'sourceId',a,'sender','trusted-independent','messageId','999','payload',payload,'assets','[]'::jsonb,'jobs','[]'::jsonb));
  if r->>'httpStatus'<>'507' or exists(select 1 from shijian_private.messages where id=${quote(idRejected)}) then raise exception 'ingress quota bypass';end if;
 end $review$;
 select 'independent_pg_security_ok';
 rollback;`);
 assert.match(run,/independent_pg_security_ok/);
 assert.equal(await sql(`select count(*) from shijian_private.accounts where source_id in (${quote(sourceA)},${quote(sourceB)})`),'0');
});
