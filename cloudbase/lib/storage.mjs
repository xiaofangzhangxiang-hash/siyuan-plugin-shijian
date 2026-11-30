import cloudbase from '@cloudbase/node-sdk';
import {ServiceError} from './store.mjs';

// Fixed SDK 4.2.1 adapter: reuse the same short-lived IAM exchange as its RDB
// implementation. The public auth helper currently signs this request differently.
// No long-lived API key, token persistence or client-supplied storage destination.
export function createPrivateStorage({envId,sdk=cloudbase,clock=Date.now}={}) {
  if(typeof envId!=='string'||!envId)throw new ServiceError(503,'invalid_media_configuration');
  let cached=null,validUntil=0;
  async function client(options={}) {
    const end=Math.min(options.deadlineAt??clock()+600,clock()+Math.min(options.timeoutMs??600,600));
    const remaining=()=>{const n=end-clock();if(n<100)throw new ServiceError(503,'storage_unavailable');return n;};
    if(!cached||clock()>=validUntil){
      const app=sdk.init({env:envId,timeout:remaining()});
      if(typeof app.request?.reqClass?.getClientCredential!=='function'||typeof app.request?.getBaseEndPoint!=='function')throw new ServiceError(503,'storage_sdk_incompatible');
      const token=await app.request.reqClass.getClientCredential({origin:app.request.getBaseEndPoint('GATEWAY')});
      if(typeof token!=='string'||token.length<20)throw new ServiceError(503,'storage_identity_unavailable');
      cached=token;validUntil=clock()+60000;
    }
    const app=sdk.init({env:envId,accessKey:cached,timeout:remaining()});
    return {storage:app.storage,remaining};
  }
  function value(result){if(result?.error||result?.data==null)throw new ServiceError(503,'storage_unavailable');return result.data;}
  function scope(bucket,path){if(bucket!=='shijian-media'||!/^shijian\/[a-f0-9]{32}\/[a-f0-9]{64}\/g[1-9][0-9]*$/.test(path))throw new ServiceError(503,'invalid_media_configuration');}
  return {
    async info(bucket,path,options){
      scope(bucket,path);const {storage}=await client(options);const r=await storage.from(bucket).info(path);
      if(r?.error&&(Number(r.error.status)===404||Number(r.error.statusCode)===404))return null;
      const d=value(r);return {objectId:d.id,size:d.size,mime:d.contentType,metadata:d.metadata};
    },
    async upload(bucket,path,bytes,options){
      scope(bucket,path);const {storage}=await client(options);
      const d=value(await storage.from(bucket).upload(path,bytes,{contentType:options.mime,metadata:options.metadata,upsert:false,cacheControl:'0'}));
      return {objectId:d.id};
    },
    async download(bucket,path,options){
      scope(bucket,path);const {storage,remaining}=await client(options);
      const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),remaining());
      let reader;
      try{
        const stream=value(await storage.from(bucket).download(path,{}, {signal:controller.signal,cache:'no-store'}).asStream());
        reader=stream.getReader();const parts=[];let size=0;
        for(;;){const {done,value:part}=await reader.read();if(done)break;size+=part.byteLength;if(size>options.maxBytes)throw new ServiceError(503,'media_integrity_failed');parts.push(Buffer.from(part));}
        if(controller.signal.aborted)throw new ServiceError(503,'storage_unavailable');
        return Buffer.concat(parts,size);
      }finally{clearTimeout(timer);controller.abort();if(reader)await reader.cancel().catch(()=>{});}
    },
  };
}
