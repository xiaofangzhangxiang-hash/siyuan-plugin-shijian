-- Migration 002: add explicit saved-text cleanup. No table rebuild or instance reinitialization.
-- Apply after 001 using the authorized environment owner. The existing function signature/ACL scope is retained.
begin;
do $$ begin
  if to_regclass('shijian_private.instance') is null then
    raise exception 'shijian_schema_1_required' using errcode='22023';
  end if;
  if not exists(select 1 from shijian_private.instance where singleton and schema_version=1) then
    raise exception 'shijian_schema_1_required' using errcode='22023';
  end if;
end $$;
-- Ordered lookup for bounded cleanup on the existing private table; no business rows are rewritten.
create index if not exists sj_messages_saved_cleanup
  on shijian_private.messages(saved_at,seq)
  where status='saved' and not body_cleared and receipt is not null;
create or replace function public.shijian_rpc_v1(p_action text,p_args jsonb default '{}')
returns jsonb language plpgsql security invoker set search_path=pg_catalog,shijian_private as $$
declare
  v_claims jsonb;
  v_i shijian_private.instance%rowtype;
  v_a shijian_private.accounts%rowtype;
  v_m shijian_private.messages%rowtype;
  v_old shijian_private.messages%rowtype;
  v_item jsonb; v_op jsonb; v_receipt jsonb; v_out jsonb; v_assets jsonb;
  v_now timestamptz := clock_timestamp();
  v_id text := p_args->>'id';
  v_source text := p_args->>'sourceId';
  v_status text := coalesce(p_args->>'status','all');
  v_q text := coalesce(p_args->>'q','');
  v_cursor bigint := 0; v_limit integer := 50; v_total bigint;
  v_n integer; v_size integer; v_identity text;
  v_owner text := p_args->>'owner';
  v_generation bigint;
  v_cleanup_ids text[];
  v_days integer;
  v_batch integer;
  v_cutoff timestamptz;
  v_cleaned integer := 0;
  v_skipped_media bigint := 0;
  v_skipped_active bigint := 0;
  v_remaining bigint := 0;
  v_freed bigint := 0;
  v_bytes_delta bigint := 0;
  v_after_size integer;
  v_payload jsonb;
begin
  -- Do NOT rely solely on GRANT EXECUTE: the PG REST gateway can expose RPC names.
  v_claims := coalesce(nullif(current_setting('request.jwt.claims',true),'')::jsonb,'{}');
  if current_user <> 'service_role' and coalesce(v_claims->>'role','') <> 'service_role' then
    raise exception 'shijian_service_identity_required' using errcode='42501';
  end if;
  if p_args is null or jsonb_typeof(p_args)<>'object' then
    return jsonb_build_object('error','invalid_request','httpStatus',422);
  end if;
  select * into v_i from shijian_private.instance where singleton;
  if not found or v_i.schema_version<>1 then return jsonb_build_object('error','schema_unavailable','httpStatus',503); end if;

  if p_action='initialize' then
    if jsonb_typeof(p_args->'accounts')<>'array' or jsonb_array_length(p_args->'accounts') not between 0 and 20 then
      return jsonb_build_object('error','invalid_configuration','httpStatus',422);
    end if;
    for v_item in select value from jsonb_array_elements(p_args->'accounts') loop
      v_source:=v_item->>'sourceId'; v_identity:=v_item->>'identityHash';
      if v_source !~ '^[a-z0-9][a-z0-9_-]{7,63}$' or v_identity !~ '^[a-f0-9]{64}$' then
        raise exception 'invalid_source_configuration' using errcode='22023';
      end if;
      select * into v_a from shijian_private.accounts where source_id=v_source for update;
      if found and v_a.identity_hash<>v_identity then
        raise exception 'source_identity_change_refused' using errcode='22023';
      end if;
      insert into shijian_private.accounts(source_id,name,identity_hash,media_permission,encryption)
      values(v_source,left(v_item->>'name',100),v_identity,coalesce(v_item->>'mediaPermission','unknown'),coalesce(v_item->>'encryption','aes'))
      on conflict(source_id) do update set name=excluded.name,media_permission=excluded.media_permission,encryption=excluded.encryption
      where shijian_private.accounts.identity_hash=excluded.identity_hash;
      get diagnostics v_n = row_count;
      if v_n<>1 then raise exception 'source_identity_change_refused' using errcode='22023'; end if;
    end loop;
    return jsonb_build_object('instanceId',v_i.instance_id);
  end if;
  if p_action='info' then
    select coalesce(jsonb_agg(jsonb_build_object('sourceId',a.source_id,'name',a.name,'bound',a.sender is not null,
      'mediaPermission',a.media_permission,'encryption',a.encryption,'callbackVerified',a.verified,
      'callbackPath','/wechat/callback/'||a.source_id) order by a.source_id),'[]') into v_out from shijian_private.accounts a;
    return jsonb_build_object('protocol',1,'version','0.1.0-cloudbase','instanceId',v_i.instance_id,'workspaceId',v_i.workspace_id,'accounts',v_out,
      'capabilities',jsonb_build_object('mediaDownload',false,'mediaStatus','pending-only','cleanupEnabled',true,'cleanupMode','explicit-text-only'));
  end if;
  if p_action='verified' then
    update shijian_private.accounts set verified=true where source_id=v_source;
    return jsonb_build_object('verified',found);
  end if;
  if p_action='workspace_claim' then
    if coalesce(p_args->>'confirm','false')<>'true' or coalesce(p_args->>'workspaceId','') !~ '^[A-Za-z0-9_-]{16,128}$' then
      return jsonb_build_object('error','invalid_request','httpStatus',422);
    end if;
    select * into v_i from shijian_private.instance where singleton for update;
    if v_i.workspace_id is not null and v_i.workspace_id<>p_args->>'workspaceId' then
      return jsonb_build_object('error','workspace_mismatch','httpStatus',409);
    end if;
    update shijian_private.instance set workspace_id=p_args->>'workspaceId' where singleton;
    return public.shijian_rpc_v1('info','{}');
  end if;

  -- Trusted WeChat ingress is NOT a public /v1 mutation. The signed HTTP adapter calls it.
  if p_action='ingest' then
    select * into v_a from shijian_private.accounts where source_id=v_source for update;
    if not found then return jsonb_build_object('error','source_not_found','httpStatus',404); end if;
    if coalesce(p_args->>'isBinding', 'false')='true' then
      if v_a.code_hash is not null and v_a.expires_at>=v_now and v_a.attempts<8 then
        if v_a.code_hash=p_args->>'bindingHash' then
          update shijian_private.accounts set sender=p_args->>'sender',code_hash=null,expires_at=null,attempts=0,binding_version=binding_version+1 where source_id=v_source;
        else
          update shijian_private.accounts set attempts=attempts+1 where source_id=v_source;
        end if;
      end if;
      return jsonb_build_object('accepted',false,'control',true);
    end if;
    if v_a.sender is null or v_a.sender is distinct from p_args->>'sender' then return jsonb_build_object('accepted',false); end if;
    select * into v_m from shijian_private.messages where source_id=v_source and wechat_msg_id=p_args->>'messageId';
    if found then return jsonb_build_object('accepted',true,'duplicate',true,'message',shijian_private.message_dto(v_m)); end if;
    v_size:=octet_length((p_args->'payload')::text)+octet_length(coalesce(p_args->'assets','[]')::text)+1024;
    select * into v_i from shijian_private.instance where singleton for update;
    if v_i.active_count>=v_i.max_messages or v_i.used_bytes+v_size>v_i.max_bytes then
      return jsonb_build_object('error','storage_quota_exceeded','httpStatus',507);
    end if;
    insert into shijian_private.messages(id,source_id,wechat_msg_id,payload,assets,media_jobs,size_bytes)
    values(p_args->>'id',v_source,p_args->>'messageId',p_args->'payload',coalesce(p_args->'assets','[]'),coalesce(p_args->'jobs','[]'),v_size)
    returning * into v_m;
    for v_item in select value from jsonb_array_elements(v_m.assets) loop
      insert into shijian_private.objects(id,reference_count,mime) values(v_item->>'id',1,v_item->>'mime');
      insert into shijian_private.message_assets values(v_m.id,v_item->>'id',v_item->>'id');
    end loop;
    update shijian_private.instance set active_count=active_count+1,used_bytes=used_bytes+v_size where singleton;
    return jsonb_build_object('accepted',true,'duplicate',false,'message',shijian_private.message_dto(v_m));
  end if;

  if v_i.workspace_id is null or v_i.workspace_id is distinct from p_args->>'workspaceId' then
    return jsonb_build_object('error','workspace_mismatch','httpStatus',403);
  end if;
  if p_action in ('binding_create','binding_revoke') then
    select * into v_a from shijian_private.accounts where source_id=v_source for update;
    if not found then return jsonb_build_object('error','not_found','httpStatus',404); end if;
    if p_action='binding_revoke' then
      update shijian_private.accounts set sender=null,code_hash=null,expires_at=null,attempts=0,binding_version=binding_version+1 where source_id=v_source;
      return jsonb_build_object('revoked',true);
    end if;
    if coalesce(p_args->>'codeHash','') !~ '^[a-f0-9]{64}$' then return jsonb_build_object('error','invalid_request','httpStatus',422); end if;
    update shijian_private.accounts set code_hash=p_args->>'codeHash',expires_at=v_now+interval '5 minutes',attempts=0 where source_id=v_source;
    return jsonb_build_object('expiresAt',to_char((v_now+interval '5 minutes') at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
  end if;
  if p_action='list' then
    v_cursor:=coalesce(p_args->>'cursor','0')::bigint; v_limit:=coalesce(p_args->>'limit','50')::integer;
    if v_cursor<0 or v_limit not between 1 and 100 or v_status not in ('all','pending','saved','failed','ignored') or length(v_q)>200 then
      return jsonb_build_object('error','invalid_request','httpStatus',422);
    end if;
    with keys as materialized (
      select id,seq from shijian_private.messages m where (v_status='all' or m.status=v_status)
        and (coalesce(v_source,'')='' or m.source_id=v_source)
        and (v_q='' or strpos(m.payload::text,v_q)>0)
    ), page as (select id,seq from keys where seq>v_cursor order by seq limit v_limit+1)
    select jsonb_build_object('total',(select count(*) from keys),
      'items',coalesce((select jsonb_agg(shijian_private.message_dto(m) order by p.seq) from (select * from page order by seq limit v_limit) p join shijian_private.messages m using(id)),'[]'),
      'nextCursor',case when (select count(*) from page)>v_limit then (select seq::text from page order by seq offset v_limit-1 limit 1) else null end) into v_out;
    return v_out;
  end if;
  if p_action='cleanup' then
    -- Explicit maintenance only: no timer and no source-note API is called.
    if p_args->>'confirm' is distinct from 'true'
      or coalesce(p_args->>'retentionDays','7') !~ '^[0-9]{1,3}$'
      or coalesce(p_args->>'limit','50') !~ '^[0-9]{1,3}$' then
      return jsonb_build_object('error','invalid_request','httpStatus',422);
    end if;
    v_days:=coalesce(p_args->>'retentionDays','7')::integer;
    v_batch:=coalesce(p_args->>'limit','50')::integer;
    if v_days not between 1 and 365 or v_batch not between 1 and 100 then
      return jsonb_build_object('error','invalid_request','httpStatus',422);
    end if;
    v_cutoff:=v_now-(v_days*interval '24 hours');
    -- Materialize and lock the bounded batch BEFORE locking instance counters.
    -- SKIP LOCKED never waits on an active claim/ack/other cleanup.
    select coalesce(array_agg(c.id),array[]::text[]) into v_cleanup_ids from (
      select m.id from shijian_private.messages m
      where m.status='saved' and m.saved_at<v_cutoff and not m.body_cleared
        and m.receipt is not null and coalesce(m.receipt->>'recordId','')<>''
        and m.receipt->>'destination' in ('native','liuhui')
        and coalesce((m.operation->>'leaseUntil')::numeric,0)<=extract(epoch from v_now)
        and m.payload->>'type' in ('text','link','location')
        and jsonb_array_length(m.assets)=0 and jsonb_array_length(m.media_jobs)=0
        and not exists(select 1 from shijian_private.message_assets a where a.message_id=m.id)
      order by m.saved_at,m.seq limit v_batch for update of m skip locked
    ) c;
    if cardinality(v_cleanup_ids)>0 then
      -- Same lock order as ack/copy: message rows, then the single instance row.
      perform 1 from shijian_private.instance where singleton for update;
      for v_m in select * from shijian_private.messages where id=any(v_cleanup_ids) loop
        -- Whitelist retained provenance; remove arbitrary future/private payload fields too.
        v_payload:=jsonb_build_object('sourceName',v_m.payload->'sourceName','type',v_m.payload->'type',
          'createdAt',v_m.payload->'createdAt','title','已清理暂存正文','text','','description','','url','');
        v_after_size:=octet_length(v_payload::text)+octet_length('[]'::text)+1024;
        v_bytes_delta:=v_bytes_delta+v_after_size-v_m.size_bytes;
        v_freed:=v_freed+greatest(0,v_m.size_bytes-v_after_size);
        update shijian_private.messages set payload=v_payload,body_cleared=true,error=null,
          size_bytes=v_after_size,revision=revision+1 where id=v_m.id;
        v_cleaned:=v_cleaned+1;
      end loop;
      update shijian_private.instance set used_bytes=greatest(0,used_bytes+v_bytes_delta) where singleton;
    end if;
    -- These are live counts at the transaction snapshot, not proof of secure erasure.
    select count(*) into v_skipped_active from shijian_private.messages m
      where m.status='saved' and m.saved_at<v_cutoff and not m.body_cleared
        and m.receipt is not null
        and coalesce((m.operation->>'leaseUntil')::numeric,0)>extract(epoch from v_now);
    select count(*) into v_skipped_media from shijian_private.messages m
      where m.status='saved' and m.saved_at<v_cutoff and not m.body_cleared
        and m.receipt is not null
        and coalesce((m.operation->>'leaseUntil')::numeric,0)<=extract(epoch from v_now)
        and (coalesce(m.payload->>'type','') not in ('text','link','location')
          or jsonb_array_length(m.assets)>0 or jsonb_array_length(m.media_jobs)>0
          or exists(select 1 from shijian_private.message_assets a where a.message_id=m.id));
    select count(*) into v_remaining from shijian_private.messages m
      where m.status='saved' and m.saved_at<v_cutoff and not m.body_cleared
        and m.receipt is not null and coalesce(m.receipt->>'recordId','')<>''
        and m.receipt->>'destination' in ('native','liuhui')
        and coalesce((m.operation->>'leaseUntil')::numeric,0)<=extract(epoch from v_now)
        and m.payload->>'type' in ('text','link','location')
        and jsonb_array_length(m.assets)=0 and jsonb_array_length(m.media_jobs)=0
        and not exists(select 1 from shijian_private.message_assets a where a.message_id=m.id);
    return jsonb_build_object('cleaned',v_cleaned,'skippedMedia',v_skipped_media,'skippedActive',v_skipped_active,
      'remainingEligible',v_remaining,'hasMore',v_remaining>0,'freedBytesEstimate',v_freed,
      'retentionDays',v_days,'limit',v_batch,'mode','explicit-text-only',
      'cutoff',to_char(v_cutoff at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
  end if;
  select * into v_m from shijian_private.messages where id=v_id for update;
  if not found then return jsonb_build_object('error','not_found','httpStatus',404); end if;
  if p_action='get' then return shijian_private.message_dto(v_m); end if;
  if p_action='claim' then
    if v_m.status in ('saved','ignored') then return jsonb_build_object('error','message_not_pending','httpStatus',409); end if;
    if exists(select 1 from jsonb_array_elements(v_m.assets) a where a->>'status' is distinct from 'ready') then
      return jsonb_build_object('error','attachment_incomplete','httpStatus',409);
    end if;
    v_op:=v_m.operation;
    if v_op is not null then
      if v_op->>'owner' is distinct from v_owner and (v_op->>'leaseUntil')::numeric>extract(epoch from v_now) then
        return jsonb_build_object('error','lease_conflict','httpStatus',409);
      end if;
      v_generation:=(v_op->>'generation')::bigint+case when v_op->>'owner' is distinct from v_owner then 1 else 0 end;
      v_op:=v_op||jsonb_build_object('owner',v_owner,'generation',v_generation,'leaseUntil',extract(epoch from(v_now+interval '120 seconds')));
    else
      if p_args->'target'->>'destination' not in ('native','liuhui') then return jsonb_build_object('error','invalid_request','httpStatus',422); end if;
      v_op:=jsonb_build_object('id',p_args->>'operationId','recordId',p_args->>'recordId','target',p_args->'target','owner',v_owner,'generation',1,'leaseUntil',extract(epoch from(v_now+interval '120 seconds')));
    end if;
    update shijian_private.messages set operation=v_op,status='pending',error=null,revision=revision+1 where id=v_id returning * into v_m;
    return shijian_private.message_dto(v_m);
  end if;
  if p_action in ('ack','failure') then
    v_op:=coalesce(v_m.operation,'{}');
    if v_op->>'id' is distinct from p_args->>'operationId' then return jsonb_build_object('error','operation_mismatch','httpStatus',409); end if;
    if p_action='ack' then
      if v_op->'target'->>'destination' is distinct from p_args->>'destination'
        or (coalesce(p_args->>'recovered','false')<>'true' and v_op->>'recordId' is distinct from p_args->>'recordId') then
        return jsonb_build_object('error','operation_mismatch','httpStatus',409);
      end if;
      if v_m.status='saved' then
        if v_m.receipt->>'recordId'=p_args->>'recordId' and v_m.receipt->>'destination'=p_args->>'destination' then return v_m.receipt; end if;
        return jsonb_build_object('error','receipt_mismatch','httpStatus',409);
      end if;
    end if;
    if v_op->>'owner' is distinct from v_owner or v_op->>'generation' is distinct from p_args->>'generation' then
      return jsonb_build_object('error','lease_changed','httpStatus',409);
    end if;
    if p_action='failure' then
      if p_args->>'error' not in ('save_failed','unknown_result','attachment_failed','destination_unavailable') then return jsonb_build_object('error','invalid_request','httpStatus',422); end if;
      update shijian_private.messages set status=case when status='saved' then status else 'failed' end,error=case when status='saved' then error else '保存尚未确认，请核对原有记录后重试' end,revision=revision+1 where id=v_id returning * into v_m;
      return shijian_private.message_dto(v_m);
    end if;
    if v_m.status='ignored' or exists(select 1 from jsonb_array_elements(v_m.assets) a where a->>'status' is distinct from 'ready') then return jsonb_build_object('error','attachment_incomplete','httpStatus',409); end if;
    v_receipt:=jsonb_build_object('recordId',p_args->>'recordId','plannedRecordId',v_op->>'recordId','recovered',coalesce((p_args->>'recovered')::boolean,false),'destination',p_args->>'destination','savedAt',to_char(v_now at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
    update shijian_private.messages set status='saved',receipt=v_receipt,saved_at=v_now,error=null,revision=revision+1 where id=v_id;
    update shijian_private.instance set active_count=greatest(0,active_count-1) where singleton;
    return v_receipt;
  end if;
  if p_action='ignore' then
    if v_m.status='saved' or v_m.operation is not null then return jsonb_build_object('error','operation_frozen','httpStatus',409); end if;
    update shijian_private.messages set status='ignored',error=null,revision=revision+1 where id=v_id returning * into v_m;
    return shijian_private.message_dto(v_m);
  end if;
  if p_action='retry' then
    if v_m.status='saved' then return jsonb_build_object('error','already_saved','httpStatus',409); end if;
    select coalesce(jsonb_agg(case when a->>'status'='failed' then a||'{"status":"pending","error":null}'::jsonb else a end),'[]') into v_assets from jsonb_array_elements(v_m.assets) a;
    update shijian_private.messages set status='pending',assets=v_assets,error=null,revision=revision+1 where id=v_id returning * into v_m;
    return shijian_private.message_dto(v_m);
  end if;
  if p_action='copy' then
    if v_m.status<>'saved' or v_m.body_cleared then return jsonb_build_object('error','copy_unavailable','httpStatus',409); end if;
    v_identity:=v_m.wechat_msg_id||':copy:'||(p_args->>'copyId');
    select * into v_old from shijian_private.messages where source_id=v_m.source_id and wechat_msg_id=v_identity;
    if found then return shijian_private.message_dto(v_old); end if;
    select * into v_i from shijian_private.instance where singleton for update;
    if v_i.active_count>=v_i.max_messages or v_i.used_bytes+v_m.size_bytes>v_i.max_bytes then return jsonb_build_object('error','storage_quota_exceeded','httpStatus',507); end if;
    insert into shijian_private.messages(id,source_id,wechat_msg_id,payload,assets,media_jobs,size_bytes)
    values(p_args->>'copyMessageId',v_m.source_id,v_identity,v_m.payload,v_m.assets,'[]',v_m.size_bytes) returning * into v_old;
    insert into shijian_private.message_assets select v_old.id,attachment_id,object_id from shijian_private.message_assets where message_id=v_m.id;
    update shijian_private.objects set reference_count=reference_count+1 where id in (select object_id from shijian_private.message_assets where message_id=v_old.id);
    update shijian_private.instance set active_count=active_count+1,used_bytes=used_bytes+v_m.size_bytes where singleton;
    return shijian_private.message_dto(v_old);
  end if;
  return jsonb_build_object('error','unsupported_action','httpStatus',422);
end $$;
revoke all on function public.shijian_rpc_v1(text,jsonb) from public;
grant execute on function public.shijian_rpc_v1(text,jsonb) to service_role;
commit;
