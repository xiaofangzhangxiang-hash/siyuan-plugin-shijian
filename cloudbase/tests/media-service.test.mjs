import test from 'node:test';import assert from 'node:assert/strict';import {createHash} from 'node:crypto';
import {createMediaService} from '../lib/media.mjs';import {MediaSourceError} from '../lib/media-source.mjs';import {ServiceError} from '../lib/store.mjs';
const id='b'.repeat(64),owner='synthetic_media_owner',workspace='synthetic_workspace_123';
const job={attachmentId:id,messageId:'c'.repeat(64),owner,generation:1,leaseUntil:999999,objectPath:'shijian/'+'a'.repeat(32)+'/'+id+'/g1',sourceURL:'https://mmbiz.qpic.cn/private-source',stage:'leased',attempts:1,bucket:'shijian-media',maxBytes:262144};
const png=Buffer.from([137,80,78,71,13,10,26,10,0,0,0,0]),sha256=createHash('sha256').update(png).digest('hex');
function fixture(){const calls=[];let uploaded=null;const metadata={attachmentId:id,generation:1,sha256,size:png.length,mime:'image/png',name:'微信图片.png'};
 const store={prepareMedia:async()=>{calls.push('prepare');return job;},mediaLease:async()=>{calls.push('lease');return job;},commitMedia:async(...args)=>{calls.push(['commit',...args]);return{attachmentId:id,generation:1,stage:'ready'};},failMedia:async(...args)=>{calls.push(['fail',...args]);return{stage:'pending',failureCode:args.at(-1),attempts:1};},readMedia:async()=>({attachmentId:id,objectId:'private-object',bucket:job.bucket,objectPath:job.objectPath,size:png.length,mime:'image/png',sha256})};
 const storage={info:async(...args)=>{calls.push(['info',...args]);return uploaded;},upload:async(_b,_p,bytes,opts)=>{calls.push(['upload',opts]);assert.deepEqual(bytes,png);uploaded={objectId:'private-object',size:bytes.length,mime:opts.mime,metadata:opts.metadata};return{objectId:'private-object'};},download:async(...args)=>{calls.push(['download',...args]);return png;}};
 const downloadImage=async()=>{calls.push('cdn');return png;};return{calls,store,storage,downloadImage,metadata,setObject:value=>{uploaded=value;}};
}
const options={owner,generation:1};
test('a lost upload response reconciles trusted same-generation metadata without failure or redownload',async()=>{
 const f=fixture(),originalUpload=f.storage.upload;
 f.storage.upload=async(...args)=>{await originalUpload(...args);throw Error('ambiguous response');};
 const s=createMediaService({...f,enabled:true});const result=await s.transfer(id,workspace,options);
 assert.equal(result.stage,'uploaded');assert.equal(f.calls.filter(x=>x==='cdn').length,1);
 assert.equal(f.calls.filter(x=>Array.isArray(x)&&x[0]==='upload').length,1);
 assert.equal(f.calls.filter(x=>Array.isArray(x)&&x[0]==='fail').length,0);
 assert.equal((await s.commit(id,workspace,options)).stage,'ready');
});
test('unconfirmed upload remains leased; wrong-generation stored metadata cannot become uploaded',async()=>{
 for(const badMetadata of [false,true]){
  const f=fixture();f.storage.upload=async()=>{if(badMetadata)f.setObject({objectId:'private-object',size:png.length,mime:'image/png',metadata:{...f.metadata,generation:2}});throw Error('ambiguous response');};
  const s=createMediaService({...f,enabled:true});const result=await s.transfer(id,workspace,options);
  assert.equal(result.stage,'leased');assert.equal(result.failureCode,'upload_confirmation_pending');
  assert.equal(f.calls.filter(x=>Array.isArray(x)&&x[0]==='fail').length,0);
  assert.equal(f.calls.filter(x=>Array.isArray(x)&&x[0]==='commit').length,0);
 }
});
test('transfer and commit enforce the actual legacy or upgraded generation budget',async()=>{
 const bytes=Buffer.alloc(420908);bytes[0]=255;bytes[1]=216;bytes[2]=255;
 for(const maxBytes of [262144,524288]){
  const f=fixture();f.store.mediaLease=async()=>({...job,maxBytes});let uploaded=false;
  f.downloadImage=async(_source,opts)=>{assert.equal(opts.maxBytes,maxBytes);return bytes;};
  f.storage.upload=async(_b,_p,b,opts)=>{uploaded=true;assert.equal(b.length,420908);assert.equal(opts.metadata.size,420908);};
  const s=createMediaService({...f,enabled:true});const result=await s.transfer(id,workspace,options);
  assert.equal(uploaded,maxBytes===524288);assert.equal(result.maxBytes,maxBytes);
  assert.equal(result.stage,maxBytes===524288?'uploaded':'pending');
  if(maxBytes===262144)assert.equal(result.failureCode,'too_large');
  const metadata={...f.metadata,size:bytes.length,mime:'image/jpeg',sha256:createHash('sha256').update(bytes).digest('hex')};
  f.setObject({objectId:'private-object',size:bytes.length,mime:'image/jpeg',metadata});
  if(maxBytes===262144)await assert.rejects(s.commit(id,workspace,options),e=>e.code==='invalid_media_metadata');
  else assert.equal((await s.commit(id,workspace,options)).stage,'ready');
 }
});
test('media service defaults disabled without I/O and rejects exhausted deadline before store access',async()=>{
 const f=fixture();const disabled=createMediaService({...f});await assert.rejects(disabled.prepare(id,workspace,{owner}),e=>e.code==='media_processing_not_enabled');assert.deepEqual(f.calls,[]);
 const service=createMediaService({...f,enabled:true});await assert.rejects(service.prepare(id,workspace,{owner,deadlineAt:Date.now()+100}),e=>e.code==='media_budget_exhausted');assert.deepEqual(f.calls,[]);
});
test('prepare/transfer/commit are distinct, safe; recovery of already uploaded object skips original source',async()=>{
 const f=fixture(),service=createMediaService({...f,enabled:true});const prepared=await service.prepare(id,workspace,{owner});assert.equal(prepared.owner,owner);assert(!JSON.stringify(prepared).includes('private-source'));
 const transfer=await service.transfer(id,workspace,options);assert.equal(transfer.stage,'uploaded');assert.equal(transfer.owner,owner);assert(!f.calls.some(x=>Array.isArray(x)&&x[0]==='commit'));
 const before=f.calls.filter(x=>x==='cdn').length;assert.equal((await service.transfer(id,workspace,options)).stage,'uploaded');assert.equal(f.calls.filter(x=>x==='cdn').length,before);
 const committed=await service.commit(id,workspace,options);assert.equal(committed.stage,'ready');assert.equal(committed.owner,owner);assert.equal(committed.generation,1);const commit=f.calls.find(x=>Array.isArray(x)&&x[0]==='commit');assert.equal(commit[5].objectPath,job.objectPath);assert.equal(commit[5].sha256,sha256);assert(!JSON.stringify(committed).includes('shijian/'));
});
test('wrong lease generation never reaches storage/source, metadata is validated rather than accepted from client',async()=>{
 const f=fixture();f.store.mediaLease=async()=>({...job,generation:2});const service=createMediaService({...f,enabled:true});await assert.rejects(service.transfer(id,workspace,options),e=>e.code==='media_lease_changed');assert.deepEqual(f.calls,[]);
 const other=fixture();other.setObject({objectId:'private-object',size:png.length,mime:'image/png',metadata:{...other.metadata,generation:2}});const s=createMediaService({...other,enabled:true});await assert.rejects(s.commit(id,workspace,options),e=>e.code==='invalid_media_metadata');assert(!other.calls.some(x=>Array.isArray(x)&&x[0]==='commit'));
});
test('failure stores safe code, deadline shortage leaves lease pending and does not begin upload',async()=>{
 const f=fixture();f.downloadImage=async()=>{throw new MediaSourceError('too_large');};const service=createMediaService({...f,enabled:true});const failed=await service.transfer(id,workspace,options);assert.equal(failed.failureCode,'too_large');assert.equal(failed.stage,'pending');assert(!f.calls.some(x=>Array.isArray(x)&&x[0]==='upload'));
 let now=1000;const slow=fixture();slow.downloadImage=async()=>{now=3100;return png;};const s=createMediaService({...slow,enabled:true,clock:()=>now});const out=await s.transfer(id,workspace,{...options,deadlineAt:3600});assert.equal(out.stage,'leased');assert.equal(out.failureCode,'media_budget_exhausted');assert(!slow.calls.some(x=>Array.isArray(x)&&['upload','fail'].includes(x[0])));
});
test('storage failure is sanitized, bounded options supplied; bytes and digest verified before private read',async()=>{
 const f=fixture();f.storage.upload=async()=>{throw Error('SECRET-CDN-URL-OR-CREDENTIAL');};const service=createMediaService({...f,enabled:true});const r=await service.transfer(id,workspace,options);assert.equal(r.failureCode,'upload_confirmation_pending');assert(!JSON.stringify(r).includes('SECRET'));
 const read=await service.read(id,workspace,{});assert.deepEqual(read.bytes,png);assert.equal(read.sha256,sha256);const call=f.calls.find(x=>Array.isArray(x)&&x[0]==='download');assert.equal(call[3].timeoutMs,600);assert.equal(call[3].maxBytes,524288);
 f.storage.download=async()=>Buffer.from('corrupt');await assert.rejects(service.read(id,workspace,{}),e=>e.code==='media_integrity_failed');
});
test('RPC permission/lease failures propagate without accidental failure writes or guessed owner',async()=>{
 const f=fixture();f.store.mediaLease=async()=>{throw new ServiceError(409,'media_lease_expired');};const service=createMediaService({...f,enabled:true});await assert.rejects(service.transfer(id,workspace,options),e=>e.code==='media_lease_expired');assert.deepEqual(f.calls,[]);
});
