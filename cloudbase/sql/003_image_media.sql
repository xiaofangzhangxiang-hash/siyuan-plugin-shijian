-- Migration 003: bounded staged image jobs. Preserve 001/002 business state and instance identity.
begin;
do $$ begin
 if to_regclass('shijian_private.instance') is null then raise exception 'shijian_schema_required';end if;
end $$;
alter table shijian_private.instance add column if not exists media_reserved_bytes bigint not null default 0;
alter table shijian_private.instance add column if not exists media_used_bytes bigint not null default 0;
alter table shijian_private.objects add column if not exists storage_id text;
create table if not exists shijian_private.media_jobs (
 attachment_id text primary key references shijian_private.objects(id),
 message_id text not null references shijian_private.messages(id),
 source_id text not null references shijian_private.accounts(source_id),
 source_url text,
 stage text not null default 'pending' check(stage in ('pending','leased','ready','failed','blocked')),
 owner text, generation bigint not null default 0, lease_until timestamptz,
 attempts integer not null default 0 check(attempts between 0 and 2),
 next_attempt_at timestamptz not null default '-infinity',
 object_path text, failure_code text
);
-- Every generation is accounted even after an indeterminate upload timeout. No implicit orphan deletion.
create table if not exists shijian_private.media_reservations (
 attachment_id text not null references shijian_private.media_jobs(attachment_id),
 generation bigint not null, object_path text not null unique,
 reserved_bytes bigint not null default 262144 check(reserved_bytes between 0 and 262144),
 primary key(attachment_id,generation)
);
alter table shijian_private.media_jobs enable row level security;
alter table shijian_private.media_reservations enable row level security;
do $$ declare t text;begin
 foreach t in array array['media_jobs','media_reservations'] loop
  execute format('drop policy if exists shijian_service_only on shijian_private.%I',t);
  execute format('create policy shijian_service_only on shijian_private.%I to service_role using (true) with check (true)',t);
 end loop;
end $$;
revoke all on shijian_private.media_jobs,shijian_private.media_reservations from public,anon,authenticated;
grant select,insert,update,delete on shijian_private.media_jobs,shijian_private.media_reservations to service_role;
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
  v_job shijian_private.media_jobs%rowtype;
  v_path text; v_meta jsonb; v_code text; v_delta bigint;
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
      'capabilities',jsonb_build_object('mediaPrepare',true,'mediaDownload',true,'mediaStatus','small-image-staged','imageMaxBytes',262144,'mediaBudgetBytes',8388608,'cleanupEnabled',true,'cleanupMode','explicit-text-only'));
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
    v_size:=octet_length((p_args->'payload')::text)+octet_length(coalesce(p_args->'assets','[]')::text)+octet_length(coalesce(p_args->'jobs','[]')::text)+1024;
    select * into v_i from shijian_private.instance where singleton for update;
    if v_i.active_count>=v_i.max_messages or v_i.used_bytes+v_size>v_i.max_bytes then
      return jsonb_build_object('error','storage_quota_exceeded','httpStatus',507);
    end if;
    insert into shijian_private.messages(id,source_id,wechat_msg_id,payload,assets,media_jobs,size_bytes)
    values(p_args->>'id',v_source,p_args->>'messageId',p_args->'payload',coalesce(p_args->'assets','[]'),(select coalesce(jsonb_agg(j-'sourceURL'),'[]') from jsonb_array_elements(coalesce(p_args->'jobs','[]')) j),v_size)
    returning * into v_m;
    for v_item in select value from jsonb_array_elements(v_m.assets) loop
      insert into shijian_private.objects(id,reference_count,mime) values(v_item->>'id',1,v_item->>'mime');
      insert into shijian_private.message_assets values(v_m.id,v_item->>'id',v_item->>'id');
      select value into v_meta from jsonb_array_elements(coalesce(p_args->'jobs','[]')) where value->>'attachmentId'=v_item->>'id' limit 1;
      insert into shijian_private.media_jobs(attachment_id,message_id,source_id,source_url,stage,failure_code)
      values(v_item->>'id',v_m.id,v_source,case when v_m.payload->>'type'='image' then nullif(v_meta->>'sourceURL','') else null end,
        case when v_m.payload->>'type'='image' and length(coalesce(v_meta->>'sourceURL','')) between 1 and 4096 then 'pending' else 'blocked' end,
        case when v_m.payload->>'type'<>'image' then 'unsupported_media' when coalesce(v_meta->>'sourceURL','')='' then 'source_missing' else null end);

    end loop;
    update shijian_private.instance set active_count=active_count+1,used_bytes=used_bytes+v_size where singleton;
    return jsonb_build_object('accepted',true,'duplicate',false,'message',shijian_private.message_dto(v_m));
  end if;

  if v_i.workspace_id is null or v_i.workspace_id is distinct from p_args->>'workspaceId' then
    return jsonb_build_object('error','workspace_mismatch','httpStatus',403);
  end if;
  if p_action in ('media_prepare','media_lease','media_commit','media_fail','media_read') then
    if coalesce(p_args->>'attachmentId','') !~ '^[a-f0-9]{64}$' then return jsonb_build_object('error','invalid_request','httpStatus',422);end if;
    if p_action='media_read' then
      select jsonb_build_object('attachmentId',a.attachment_id,'objectId',o.storage_id,'bucket',o.bucket,'objectPath',o.object_name,'size',o.size_bytes,'mime',o.mime,'sha256',o.sha256)
      into v_out from shijian_private.message_assets a join shijian_private.objects o on o.id=a.object_id
       join shijian_private.messages m on m.id=a.message_id
       where a.attachment_id=p_args->>'attachmentId' and o.stage='ready' and not m.body_cleared limit 1;
      if v_out is null then return jsonb_build_object('error','media_not_ready','httpStatus',409);end if;
      return v_out;
    end if;
    if coalesce(v_owner,'') !~ '^[A-Za-z0-9_-]{16,128}$' then return jsonb_build_object('error','invalid_request','httpStatus',422);end if;
    -- Message -> job -> instance lock order agrees with claim/ack/copy/cleanup.
    select m.* into v_m from shijian_private.messages m join shijian_private.media_jobs j on j.message_id=m.id
     where j.attachment_id=p_args->>'attachmentId' for update of m;
    if not found then return jsonb_build_object('error','source_missing','httpStatus',409);end if;
    select * into v_job from shijian_private.media_jobs where attachment_id=p_args->>'attachmentId' for update;
    if v_m.body_cleared or v_m.status in ('ignored','saved') then return jsonb_build_object('error','media_message_inactive','httpStatus',409);end if;
    if v_job.stage='blocked' then return jsonb_build_object('error',coalesce(v_job.failure_code,'source_missing'),'httpStatus',409);end if;
    if p_action='media_prepare' then
      if v_job.stage='failed' then return jsonb_build_object('error',coalesce(v_job.failure_code,'media_attempts_exhausted'),'httpStatus',409);end if;
      if v_job.stage='ready' then return jsonb_build_object('attachmentId',v_job.attachment_id,'stage','ready','generation',v_job.generation,'owner',v_job.owner);end if;
      if v_job.stage='leased' and v_job.lease_until>v_now then
        if v_job.owner is distinct from v_owner then return jsonb_build_object('error','media_lease_conflict','httpStatus',409);end if;
      else
        if v_job.attempts>=2 then return jsonb_build_object('error','media_attempts_exhausted','httpStatus',409);end if;
        if v_job.next_attempt_at>v_now then return jsonb_build_object('error','media_backoff','httpStatus',409);end if;
        select * into v_i from shijian_private.instance where singleton for update;
        if exists(select 1 from shijian_private.media_jobs where stage='leased' and lease_until>v_now and attachment_id<>v_job.attachment_id) then return jsonb_build_object('error','media_busy','httpStatus',409);end if;
        if v_i.media_reserved_bytes+v_i.media_used_bytes+262144>8388608 then return jsonb_build_object('error','media_quota_exceeded','httpStatus',507);end if;
        v_path:='shijian/'||v_i.instance_id||'/'||v_job.attachment_id||'/g'||(v_job.generation+1)::text;
        update shijian_private.media_jobs set stage='leased',owner=v_owner,generation=generation+1,attempts=attempts+1,
          lease_until=v_now+interval '120 seconds',object_path=v_path,failure_code=null where attachment_id=v_job.attachment_id returning * into v_job;
        insert into shijian_private.media_reservations(attachment_id,generation,object_path) values(v_job.attachment_id,v_job.generation,v_path);
        update shijian_private.instance set media_reserved_bytes=media_reserved_bytes+262144 where singleton;
      end if;
    else
      if coalesce(p_args->>'generation','') !~ '^[1-9][0-9]{0,8}$' or v_job.owner is distinct from v_owner or v_job.generation::text is distinct from p_args->>'generation' then return jsonb_build_object('error','media_lease_changed','httpStatus',409);end if;
      if p_action='media_commit' and v_job.stage='ready' then
        select * into v_meta from (select jsonb_build_object('sha256',sha256,'size',size_bytes,'mime',mime,'objectPath',object_name,'bucket',bucket) v from shijian_private.objects where id=v_job.attachment_id) q;
        if v_meta->>'sha256' is distinct from p_args->'metadata'->>'sha256' or v_meta->>'objectPath' is distinct from p_args->'metadata'->>'objectPath' then return jsonb_build_object('error','media_metadata_mismatch','httpStatus',409);end if;
        return jsonb_build_object('attachmentId',v_job.attachment_id,'stage','ready','generation',v_job.generation);
      end if;
      if v_job.stage<>'leased' or v_job.lease_until<=v_now then return jsonb_build_object('error','media_lease_expired','httpStatus',409);end if;
      if p_action='media_commit' then
        v_meta:=p_args->'metadata';
        if coalesce(v_meta->>'sha256','') !~ '^[a-f0-9]{64}$' or coalesce(v_meta->>'size','') !~ '^[0-9]{1,6}$'
          or (v_meta->>'size')::bigint not between 1 and 262144 or coalesce(v_meta->>'mime','') not in ('image/jpeg','image/png','image/gif','image/webp')
          or coalesce(v_meta->>'bucket','')<>'shijian-media' or v_meta->>'objectPath' is distinct from v_job.object_path
          or coalesce(v_meta->>'objectId','')='' or length(v_meta->>'objectId')>1024
          or coalesce(v_meta->>'name','')='' or length(v_meta->>'name')>200 then return jsonb_build_object('error','invalid_media_metadata','httpStatus',422);end if;
        select * into v_i from shijian_private.instance where singleton for update;
        update shijian_private.objects set storage_id=v_meta->>'objectId',bucket='shijian-media',object_name=v_job.object_path,size_bytes=(v_meta->>'size')::bigint,
          mime=v_meta->>'mime',sha256=v_meta->>'sha256',stage='ready',revision=revision+1 where id=v_job.attachment_id;
        update shijian_private.messages set assets=(select jsonb_agg(case when a->>'id'=v_job.attachment_id then a||jsonb_build_object('status','ready','sha256',v_meta->>'sha256','size',(v_meta->>'size')::bigint,'mime',v_meta->>'mime','name',v_meta->>'name','error',null) else a end) from jsonb_array_elements(assets) a),revision=revision+1 where id=v_job.message_id;
        update shijian_private.media_jobs set stage='ready',failure_code=null where attachment_id=v_job.attachment_id;
        update shijian_private.media_reservations set reserved_bytes=0 where attachment_id=v_job.attachment_id and generation=v_job.generation;
        update shijian_private.instance set media_reserved_bytes=media_reserved_bytes-262144,media_used_bytes=media_used_bytes+(v_meta->>'size')::bigint where singleton;
        return jsonb_build_object('attachmentId',v_job.attachment_id,'stage','ready','generation',v_job.generation);
      elsif p_action='media_fail' then
        v_code:=p_args->>'code';
        if coalesce(v_code,'') not in ('source_rejected','too_large','type_mismatch','network_timeout','storage_unavailable','source_missing','unsupported_media') then return jsonb_build_object('error','invalid_request','httpStatus',422);end if;
        -- An upload may have completed remotely: retain generation reservation until explicit future reconciliation/cleanup.
        update shijian_private.media_jobs set stage=case when attempts>=2 or v_code in ('source_rejected','too_large','type_mismatch','source_missing','unsupported_media') then 'failed' else 'pending' end,
          lease_until=v_now,next_attempt_at=v_now+interval '300 seconds',failure_code=v_code where attachment_id=v_job.attachment_id;
        update shijian_private.messages set assets=(select jsonb_agg(case when a->>'id'=v_job.attachment_id then a||jsonb_build_object('status',case when v_job.attempts>=2 or v_code in ('source_rejected','too_large','type_mismatch','source_missing','unsupported_media') then 'failed' else 'pending' end,'error',v_code) else a end) from jsonb_array_elements(assets) a),revision=revision+1 where id=v_job.message_id;
        return jsonb_build_object('attachmentId',v_job.attachment_id,'stage',case when v_job.attempts>=2 or v_code in ('source_rejected','too_large','type_mismatch','source_missing','unsupported_media') then 'failed' else 'pending' end,'failureCode',v_code,'attempts',v_job.attempts);
      end if;
    end if;
    return jsonb_build_object('attachmentId',v_job.attachment_id,'messageId',v_job.message_id,'owner',v_job.owner,'generation',v_job.generation,
      'leaseUntil',extract(epoch from v_job.lease_until),'objectPath',v_job.object_path,'sourceURL',v_job.source_url,'stage',v_job.stage,
      'attempts',v_job.attempts,'bucket','shijian-media','maxBytes',262144);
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
