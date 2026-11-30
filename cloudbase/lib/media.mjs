import {createHash} from 'node:crypto';
import {ServiceError} from './store.mjs';
import {IMAGE_MAX_BYTES,MediaSourceError,sniffImage} from './media-source.mjs';
const BUCKET='shijian-media',IO_TIMEOUT=600,RPC_MIN=400,MARGIN=150;
const IMAGE_MIMES=new Set(['image/jpeg','image/png','image/gif','image/webp']);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
function safeJob(job,id,options){
  if(!job || job.attachmentId!==id || job.owner!==options.owner || job.generation!==options.generation || job.bucket!==BUCKET ||
    typeof job.objectPath!=='string' || !/^shijian\/[a-f0-9]{32}\/[a-f0-9]{64}\/g[1-9][0-9]*$/.test(job.objectPath) ||
    job.objectPath.split('/')[2]!==id || !job.objectPath.endsWith('/g'+job.generation) || ![262144,IMAGE_MAX_BYTES].includes(job.maxBytes))throw new ServiceError(409,'media_lease_changed');
  return job;
}
function trustedMetadata(info,job){
  const m=info?.metadata;
  if(!info || !m || m.attachmentId!==job.attachmentId || Number(m.generation)!==job.generation || !/^[a-f0-9]{64}$/.test(m.sha256 || '') ||
    !Number.isInteger(Number(m.size)) || Number(m.size)<1 || Number(m.size)>job.maxBytes || !IMAGE_MIMES.has(m.mime) ||
    typeof m.name!=='string' || !m.name || m.name.length>200 || Number(info.size)!==Number(m.size) || info.mime!==m.mime ||
    typeof info.objectId!=='string' || !info.objectId || info.objectId.length>1024)throw new ServiceError(503,'invalid_media_metadata');
  return {sha256:m.sha256,size:Number(m.size),mime:m.mime,name:m.name,objectId:info.objectId,bucket:BUCKET,objectPath:job.objectPath};
}
/** Adapter I/O must really abort within timeoutMs; never emulate it using Promise.race. */
export function createMediaService({store,storage,downloadImage,enabled=false,clock=Date.now}={}){
  if(enabled && (!store || !storage || !['info','upload','download'].every(k=>typeof storage[k]==='function') || typeof downloadImage!=='function'))throw new ServiceError(503,'invalid_media_configuration');
  function deadline(options={}){
    if(!enabled)throw new ServiceError(409,'media_processing_not_enabled');
    const end=options.deadlineAt??clock()+2600;
    if(!Number.isFinite(end)||end-clock()<=MARGIN)throw new ServiceError(409,'media_budget_exhausted');
    return end;
  }
  function check(end,minimum){if(end-clock()<minimum+MARGIN)throw new ServiceError(409,'media_budget_exhausted');}
  function io(end){check(end,IO_TIMEOUT);return {deadlineAt:end-MARGIN,timeoutMs:IO_TIMEOUT};}
  function publicStage(job,stage=job.stage){return {attachmentId:job.attachmentId,owner:job.owner,generation:job.generation,stage,maxBytes:job.maxBytes??IMAGE_MAX_BYTES};}
  async function recordFailure(job,workspace,end,code){
    if(end-clock()<RPC_MIN+MARGIN)return {...publicStage(job,'leased'),failureCode:'media_budget_exhausted'};
    try{const result=await store.failMedia(job.attachmentId,workspace,job.owner,job.generation,code);return {...publicStage(job,result.stage),failureCode:result.failureCode,attempts:result.attempts};}
    catch(e){if(e instanceof ServiceError)throw e;throw new ServiceError(503,'temporarily_unavailable');}
  }
  return {
    async prepare(id,workspace,options={}){
      const end=deadline(options);check(end,RPC_MIN);
      const job=await store.prepareMedia(id,workspace,options.owner);
      return publicStage(job);
    },
    async transfer(id,workspace,options={}){
      const end=deadline(options);check(end,RPC_MIN);
      const job=safeJob(await store.mediaLease(id,workspace,options.owner,options.generation),id,options);
      let uploadAttempted=false;
      try{
        const existing=await storage.info(BUCKET,job.objectPath,io(end));
        if(existing){trustedMetadata(existing,job);return publicStage(job,'uploaded');}
        check(end,800);
        const bytes=await downloadImage(job.sourceURL,{maxBytes:job.maxBytes,deadlineAt:Math.min(end-MARGIN,clock()+800)});
        if(!(Buffer.isBuffer(bytes)||bytes instanceof Uint8Array)||bytes.length<1||bytes.length>job.maxBytes)throw new MediaSourceError('too_large');
        const {mime,extension}=sniffImage(bytes);
        const metadata={attachmentId:id,generation:job.generation,sha256:sha(bytes),size:bytes.length,mime,name:'微信图片'+extension};
        // A separate commit reads trusted private-object metadata; transfer never marks PG assets ready.
        const uploadOptions={...io(end),mime,metadata};
        uploadAttempted=true;
        await storage.upload(BUCKET,job.objectPath,bytes,uploadOptions);
        return publicStage(job,'uploaded');
      }catch(e){
        if(uploadAttempted){
          // An uncertain SDK response can follow a successful private upload.
          // Reconcile the same immutable generation path; never mark it failed
          // merely because confirmation was lost, and never infer success.
          try{
            const existing=await storage.info(BUCKET,job.objectPath,io(end));
            if(existing){trustedMetadata(existing,job);return publicStage(job,'uploaded');}
          }catch{/* Keep the current lease for one bounded frontend confirmation. */}
          return {...publicStage(job,'leased'),failureCode:'upload_confirmation_pending'};
        }
        if(e instanceof ServiceError && e.code==='media_budget_exhausted')return {...publicStage(job,'leased'),failureCode:e.code};
        const code=e instanceof MediaSourceError?e.code:'storage_unavailable';
        return recordFailure(job,workspace,end,code);
      }
    },
    async commit(id,workspace,options={}){
      const end=deadline(options);check(end,RPC_MIN);
      const job=await store.mediaLease(id,workspace,options.owner,options.generation);
      if(job?.stage==='ready')return publicStage(job,'ready');
      safeJob(job,id,options);
      let info;try{info=await storage.info(BUCKET,job.objectPath,io(end));}catch(e){if(e instanceof ServiceError)throw e;throw new ServiceError(503,'storage_unavailable');}
      if(!info)throw new ServiceError(409,'media_upload_missing');
      const metadata=trustedMetadata(info,job);check(end,RPC_MIN);
      const result=await store.commitMedia(id,workspace,options.owner,options.generation,metadata);
      if(result?.stage!=='ready' || result.attachmentId!==id || result.generation!==job.generation)throw new ServiceError(503,'invalid_media_response');
      return publicStage(job,'ready');
    },
    async read(id,workspace,options={}){
      const end=deadline(options);check(end,RPC_MIN);
      const object=await store.readMedia(id,workspace);
      if(object?.attachmentId!==id || object?.bucket!==BUCKET || !Number.isInteger(object.size) || object.size<1 || object.size>IMAGE_MAX_BYTES || !IMAGE_MIMES.has(object.mime) ||
        !/^[a-f0-9]{64}$/.test(object.sha256||'') || typeof object.objectPath!=='string' || !/^shijian\/[a-f0-9]{32}\/[a-f0-9]{64}\/g[1-9][0-9]*$/.test(object.objectPath) || object.objectPath.split('/')[2]!==id)throw new ServiceError(503,'invalid_media_metadata');
      let bytes;try{bytes=await storage.download(BUCKET,object.objectPath,{...io(end),maxBytes:IMAGE_MAX_BYTES});}catch(e){if(e instanceof ServiceError)throw e;throw new ServiceError(503,'storage_unavailable');}
      if(!(Buffer.isBuffer(bytes)||bytes instanceof Uint8Array) || bytes.length!==object.size || sha(bytes)!==object.sha256)throw new ServiceError(503,'media_integrity_failed');
      try{if(sniffImage(bytes).mime!==object.mime)throw Error();}catch{throw new ServiceError(503,'media_integrity_failed');}
      return {bytes,mime:object.mime,sha256:object.sha256};
    },
  };
}
