import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { ServiceError } from './store.mjs';
import {IMAGE_MAX_BYTES} from './media-source.mjs';
const nativeId = /^\d{14}-[a-z0-9]{7}$/;
const identity = /^[A-Za-z0-9_-]{16,128}$/;
const hash = (v) => createHash('sha256').update(v).digest();
function equal(a,b) { return typeof a === 'string' && typeof b === 'string' && timingSafeEqual(hash(a),hash(b)); }
function requireValue(test,status=422,code='invalid_request') { if (!test) throw new ServiceError(status,code); }
function obj(input) {
  if (input == null || input === '') return {};
  if (typeof input === 'string') {
    requireValue(Buffer.byteLength(input) <= 512*1024,413,'request_too_large');
    try { input=JSON.parse(input); } catch { throw new ServiceError(422,'invalid_request'); }
  }
  requireValue(typeof input === 'object' && !Array.isArray(input));
  requireValue(Buffer.byteLength(JSON.stringify(input)) <= 512*1024,413,'request_too_large');
  return input;
}
function exact(body,allowed) { requireValue(Object.keys(body).every((k)=>allowed.includes(k))); }
function cors(origin,config) {
  return typeof origin === 'string' && ((config.allowed_origins || []).includes(origin) ||
    (config.allow_loopback_origins === true && /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/.test(origin)));
}
export function createApi(dependencies) { return (request)=>dispatch(request,dependencies); }
export async function dispatch(request,{store,config,media}={}) {
  const headers={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'};
  try {
    requireValue(store && config && typeof config.client_token === 'string' && config.client_token.length>=32 &&
      typeof config.admin_token === 'string' && config.admin_token.length>=32 && config.client_token!==config.admin_token,503,'invalid_configuration');
    requireValue(!(config.allowed_origins || []).some((v)=>v==='*'||v==='null'),503,'invalid_configuration');
    const h=Object.fromEntries(Object.entries(request.headers || {}).map(([k,v])=>[k.toLowerCase(),v]));
    const origin=h.origin;
    if (cors(origin,config)) { headers['Access-Control-Allow-Origin']=origin; headers.Vary='Origin'; }
    const method=String(request.method || 'GET').toUpperCase(),path=String(request.path || '/');
    if (method==='OPTIONS') {
      requireValue(cors(origin,config),400,'origin_rejected');
      requireValue(['GET','POST'].includes(h['access-control-request-method'] || 'GET'),400,'method_rejected');
      const names=String(h['access-control-request-headers'] || '').toLowerCase().split(',').map((x)=>x.trim()).filter(Boolean);
      requireValue(names.every((x)=>['authorization','content-type','x-workspace-id'].includes(x)),400,'header_rejected');
      Object.assign(headers,{'Access-Control-Allow-Methods':'GET, POST','Access-Control-Allow-Headers':'Authorization, Content-Type, X-Workspace-ID','Access-Control-Max-Age':'600'});
      return {status:204,headers,body:''};
    }
    if (path==='/healthz' && method==='GET') return {status:200,headers,body:{ok:true}};
    requireValue(typeof h.authorization==='string' && h.authorization.startsWith('Bearer '),401,'unauthorized');
    const token=h.authorization.slice(7);requireValue(token.length<=256,401,'unauthorized');
    const role=equal(token,config.admin_token)?'admin':equal(token,config.client_token)?'client':null;
    requireValue(role,401,'unauthorized');
    const body=obj(request.body),workspace=h['x-workspace-id'];let result;
    if (path==='/v1/info' && method==='GET') {
      const info=await store.info();
      result={...info,authRole:role,capabilities:{...info.capabilities,mediaPrepare:!!media && info.capabilities?.mediaPrepare===true,mediaDownload:!!media && info.capabilities?.mediaDownload===true}};
    }
    else if (path==='/v1/workspace/claim' && method==='POST') {
      exact(body,['workspaceId','confirm']);requireValue(body.confirm===true && identity.test(body.workspaceId || ''));
      result=await store.claimWorkspace(body.workspaceId);
    } else {
      requireValue(identity.test(workspace || ''),403,'workspace_mismatch');
      const info=await store.info();requireValue(info.workspaceId && equal(info.workspaceId,workspace),403,'workspace_mismatch');
      const account=path.match(/^\/v1\/accounts\/([a-z0-9][a-z0-9_-]{7,63})\/binding$/);
      const item=path.match(/^\/v1\/messages\/([a-f0-9]{64})(?:\/(claim|ack|failure|ignore|retry|copy))?$/);
      if (path==='/v1/maintenance/cleanup' && method==='POST') {
        requireValue(role==='admin',403,'admin_required');
        exact(body,['confirm','retentionDays','limit']);
        const retentionDays=body.retentionDays ?? 7,limit=body.limit ?? 50;
        requireValue(body.confirm===true && Number.isInteger(retentionDays) && retentionDays>=1 && retentionDays<=365 && Number.isInteger(limit) && limit>=1 && limit<=100);
        result=await store.cleanup(workspace,{confirm:true,retentionDays,limit});
      } else if (account && method==='POST') {
        requireValue(role==='admin',403,'admin_required');exact(body,['action']);requireValue(['create','revoke'].includes(body.action));
        if (body.action==='revoke') result=await store.revokeBinding(account[1],workspace);
        else {
          const code='SJ-'+randomBytes(16).toString('hex').toUpperCase();
          result={...await store.createBinding(account[1],workspace,createHash('sha256').update(code).digest('hex')),code};
        }
      } else if (path==='/v1/messages' && method==='GET') {
        const q=request.query instanceof URLSearchParams?request.query:new URLSearchParams(request.query || {});
        const query={status:q.get('status') || 'all',sourceId:q.get('source') || '',q:q.get('q') || '',cursor:q.get('cursor') || '0',limit:Number(q.get('limit') || '50')};
        requireValue(['all','pending','saved','failed','ignored'].includes(query.status) && /^\d{1,18}$/.test(query.cursor) &&
          Number.isInteger(query.limit) && query.limit>=1 && query.limit<=100 && query.q.length<=200 && query.sourceId.length<=64);
        result=await store.list(workspace,query);
      } else if (item && !item[2] && method==='GET') result=await store.get(item[1],workspace);
      else if (item && item[2] && method==='POST') {
        const action=item[2],id=item[1];
        if (action==='claim') {
          exact(body,['operationId','recordId','target','owner']);
          requireValue(identity.test(body.operationId || '') && identity.test(body.owner || '') && nativeId.test(body.recordId || '') &&
            body.target && ['native','liuhui'].includes(body.target.destination) && Buffer.byteLength(JSON.stringify(body.target))<=8192);
          result=await store.claim(id,workspace,body);
        } else if (action==='ack'||action==='failure') {
          exact(body,action==='ack'?['operationId','recordId','destination','owner','generation','recovered']:['operationId','owner','generation','error']);
          requireValue(identity.test(body.operationId || '') && identity.test(body.owner || '') && Number.isSafeInteger(body.generation) && body.generation>=1);
          if (action==='ack') requireValue(nativeId.test(body.recordId || '') && ['native','liuhui'].includes(body.destination) && (body.recovered===undefined || typeof body.recovered==='boolean'));
          else requireValue(['save_failed','unknown_result','attachment_failed','destination_unavailable'].includes(body.error));
          result=await store[action](id,workspace,body);
        } else if (action==='copy') {
          exact(body,['confirm','copyId']);requireValue(body.confirm===true && identity.test(body.copyId || ''));result=await store.copy(id,workspace,body.copyId);
        } else {exact(body,[]);result=await store[action](id,workspace);}
      } else if (path.startsWith('/v1/media/')) {
        const match=/^\/v1\/media\/([a-f0-9]{64})(?:\/(prepare|transfer|commit))?$/.exec(path);
        requireValue(match,404,'not_found');
        requireValue(media,409,'media_processing_not_enabled');
        if (method==='POST' && match[2]) {
          const action=match[2];exact(body,action==='prepare'?['owner']:['owner','generation']);
          requireValue(identity.test(body.owner || '') && (action==='prepare' || (Number.isSafeInteger(body.generation) && body.generation>=1 && body.generation<=999999999)));
          const stage=await media[action](match[1],workspace,{...body,deadlineAt:request.deadlineAt});
          // Never expose trusted storage/job internals even if an adapter accidentally returns them.
          const safe=['attachmentId','owner','generation','stage','maxBytes','attempts','error','failureCode'];
          result=Object.fromEntries(Object.entries(stage || {}).filter(([key])=>safe.includes(key)));
        } else if (method==='GET' && !match[2]) {
          const asset=await media.read(match[1],workspace,{deadlineAt:request.deadlineAt});
          requireValue(asset && (Buffer.isBuffer(asset.bytes) || asset.bytes instanceof Uint8Array) && asset.bytes.length>0 && asset.bytes.length<=IMAGE_MAX_BYTES && /^[a-f0-9]{64}$/.test(asset.sha256 || '') && ['image/jpeg','image/png','image/gif','image/webp'].includes(asset.mime),503,'invalid_media_response');
          requireValue(createHash('sha256').update(asset.bytes).digest('hex')===asset.sha256,503,'media_integrity_failed');
          return {status:200,headers:{...headers,'Content-Type':asset.mime,'Content-Length':String(asset.bytes.length),'X-Content-SHA256':asset.sha256,'Access-Control-Expose-Headers':'X-Content-SHA256'},body:asset.bytes};
        } else throw new ServiceError(404,'not_found');
      }
      else throw new ServiceError(404,'not_found');
    }
    return {status:200,headers,body:result};
  } catch(error) {
    return {status:error instanceof ServiceError?error.status:503,headers,body:{error:error instanceof ServiceError?error.code:'temporarily_unavailable'}};
  }
}
