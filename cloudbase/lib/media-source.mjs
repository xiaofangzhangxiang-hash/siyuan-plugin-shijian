import https from 'node:https';
import {Resolver} from 'node:dns/promises';
import {isIPv4} from 'node:net';

export const IMAGE_MAX_BYTES=512*1024;
const HOST='mmbiz.qpic.cn';
export class MediaSourceError extends Error {
  constructor(code='source_rejected'){super(code);this.code=code;}
}
/** Candidate is disabled by default. Only signed, bound-account sources may reach this module. */
export function normalizeImageSource(value,{enabled=false}={}) {
  if(!enabled || typeof value!=='string' || !value || value.length>4096 || value.includes('#') || /^[a-z]+:\/\/[^/]*@/i.test(value) || /[\\\s\u0000-\u001f\u007f]/u.test(value))return null;
  let url;try{url=new URL(value);}catch{return null;}
  if(!['http:','https:'].includes(url.protocol) || url.hostname!==HOST || url.username || url.password || url.hash || url.port || !url.pathname.startsWith('/') || url.pathname==='/')return null;
  // Some signed official PicUrl values use http; only upgrade this exact known host, never fetch http.
  url.protocol='https:';return url.href;
}
export function isPublicIPv4(address){
  if(!isIPv4(address))return false;
  const [a,b,c]=address.split('.').map(Number);
  return !(a===0 || a===10 || a===127 || a>=224 || (a===100&&b>=64&&b<=127) ||
    (a===169&&b===254) || (a===172&&b>=16&&b<=31) || (a===192&&(b===168 || (b===0&&(c===0||c===2)) || (b===88&&c===99))) ||
    (a===198&&(b===18||b===19||(b===51&&c===100))) || (a===203&&b===0&&c===113));
}
export function sniffImage(bytes){
  if(!(Buffer.isBuffer(bytes)||bytes instanceof Uint8Array)||bytes.length<3)throw new MediaSourceError('type_mismatch');
  const b=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if(b[0]===255&&b[1]===216&&b[2]===255)return {mime:'image/jpeg',extension:'.jpg'};
  if(b.length>=8&&b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return {mime:'image/png',extension:'.png'};
  if(b.length>=6&&['GIF87a','GIF89a'].includes(b.toString('ascii',0,6)))return {mime:'image/gif',extension:'.gif'};
  if(b.length>=12&&b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP')return {mime:'image/webp',extension:'.webp'};
  throw new MediaSourceError('type_mismatch');
}

/** All DNS A answers must be public; actual TLS socket uses a pinned answer, never a second lookup. */
export function createImageDownloader({enabled=false,clock=Date.now,
  resolverFactory=()=>new Resolver({timeout:300,tries:1}),request=https.request}={}) {
  return async function downloadImage(value,{deadlineAt,maxBytes=IMAGE_MAX_BYTES}={}) {
    const source=normalizeImageSource(value,{enabled});
    if(!source)throw new MediaSourceError('source_rejected');
    if(!Number.isFinite(deadlineAt)||deadlineAt-clock()<100 || !Number.isInteger(maxBytes)||maxBytes<1||maxBytes>IMAGE_MAX_BYTES)throw new MediaSourceError('network_timeout');
    const url=new URL(source),resolver=resolverFactory();
    let addresses,dnsExpired=false;
    const dnsTimer=setTimeout(()=>{dnsExpired=true;resolver.cancel();},Math.min(300,Math.max(1,deadlineAt-clock())));
    try{addresses=await resolver.resolve4(HOST);}catch{throw new MediaSourceError('network_timeout');}finally{clearTimeout(dnsTimer);}
    if(dnsExpired || deadlineAt-clock()<50)throw new MediaSourceError('network_timeout');
    if(!Array.isArray(addresses)||!addresses.length||addresses.some(a=>!isPublicIPv4(a)))throw new MediaSourceError('source_rejected');
    const pinned=addresses[0];
    return new Promise((resolve,reject)=>{
      let req,res,finished=false,parts=[],size=0;
      const finish=(error,bytes)=>{
        if(finished)return;finished=true;clearTimeout(timer);
        if(error){res?.destroy();req?.destroy();parts=[];reject(error);}else resolve(bytes);
      };
      const timer=setTimeout(()=>finish(new MediaSourceError('network_timeout')),Math.max(1,deadlineAt-clock()));
      try{
        req=request({protocol:'https:',hostname:HOST,servername:HOST,port:443,path:url.pathname+url.search,method:'GET',
          agent:false,rejectUnauthorized:true,minVersion:'TLSv1.2',headers:{Accept:'image/jpeg,image/png,image/gif,image/webp','Accept-Encoding':'identity'},
          lookup:(_hostname,options,callback)=>{if(typeof options==='function'){callback=options;options={};}callback(null,options?.all?[{address:pinned,family:4}]:pinned,options?.all?undefined:4);}},response=>{
          res=response;
          if(response.statusCode!==200){finish(new MediaSourceError('source_rejected'));return;}
          const encoding=response.headers['content-encoding'];
          if(encoding && encoding!=='identity'){finish(new MediaSourceError('source_rejected'));return;}
          const length=response.headers['content-length'];
          if(length!==undefined && (!/^\d{1,12}$/.test(String(length))||Number(length)>maxBytes)){finish(new MediaSourceError('too_large'));return;}
          response.on('data',chunk=>{if(finished)return;size+=chunk.length;if(size>maxBytes){finish(new MediaSourceError('too_large'));return;}parts.push(Buffer.from(chunk));});
          response.once('end',()=>{if(finished)return;try{const bytes=Buffer.concat(parts,size);sniffImage(bytes);finish(null,bytes);}catch{finish(new MediaSourceError('type_mismatch'));}});
          response.once('error',()=>finish(new MediaSourceError('network_timeout')));
          response.once('aborted',()=>finish(new MediaSourceError('network_timeout')));
        });
        req.once('error',()=>finish(new MediaSourceError('network_timeout')));req.end();
      }catch{finish(new MediaSourceError('network_timeout'));}
    });
  };
}
