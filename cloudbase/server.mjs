import http from 'node:http';
import { pathToFileURL } from 'node:url';
import cloudbase from '@cloudbase/node-sdk';
import { PgStore } from './lib/store.mjs';
import { createApi } from './lib/api.mjs';
import { loadConfig, corsHeaders } from './lib/config.mjs';
import { createWechatHandler } from './lib/wechat.mjs';
import {createMediaService} from './lib/media.mjs';
import {createImageDownloader} from './lib/media-source.mjs';
import {createPrivateStorage} from './lib/storage.mjs';

export function createReceiverServer({config,store,media}) {
  const api = createApi({store,config,media}), wechat = createWechatHandler({store,config});
  return http.createServer(async (req,res) => {
    const deadlineAt=Date.now()+2600;
    const headers = corsHeaders(config,req.headers.origin);
    const respond = ({status = 200,body = '',headers: extra = {}}) => {
      if (res.writableEnded || res.destroyed) return;
      const binary = Buffer.isBuffer(body) || body instanceof Uint8Array;
      const json = !binary && typeof body === 'object';
      res.writeHead(status,{'Content-Type':json?'application/json; charset=utf-8':binary?'application/octet-stream':'text/plain; charset=utf-8',...headers,...extra});
      res.end(json?JSON.stringify(body):body);
    };
    const timer = setTimeout(()=>respond({status:503,body:{error:'temporarily_unavailable'}}),2700);
    timer.unref(); res.once('close',()=>clearTimeout(timer));
    try {
      const url = new URL(req.url,'http://receiver.internal');
      const path = decodeURIComponent(url.pathname);
      if (path === '/healthz' && req.method === 'GET') return respond({body:{ok:true}});
      if (req.method === 'OPTIONS') return respond(await api({method:'OPTIONS',path,headers:req.headers,body:{},query:{}}));
      let size = 0; const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 512 * 1024) { respond({status:413,body:{error:'request_too_large'}}); req.destroy(); return; }
        chunks.push(chunk);
      }
      const raw = new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
      const query = Object.fromEntries(url.searchParams);
      if ([...url.searchParams.keys()].some(k => url.searchParams.getAll(k).length !== 1)) return respond({status:400,body:{error:'invalid_request'}});
      if (path.startsWith('/wechat/callback/')) return respond(await wechat({method:req.method,path,query,body:raw}));
      let body = {};
      if (raw) { try { body = JSON.parse(raw); } catch { return respond({status:400,body:{error:'invalid_json'}}); } }
      respond(await api({method:req.method,path,headers:req.headers,query,body,deadlineAt}));
    } catch {
      // No request/header/context/environment or SDK exception echoes.
      respond({status:503,body:{error:'temporarily_unavailable'}});
    } finally { clearTimeout(timer); }
  });
}
export function main(env = process.env) {
  const config = loadConfig(env), envId = env.CLOUDBASE_ENV_ID || env.TCB_ENV || env.SCF_NAMESPACE;
  if (!envId) throw Error('Explicit CloudBase environment required');
  const app = cloudbase.init({env:envId});
  const store = new PgStore({client:app.rdb(),accounts:config.accounts});
  const media=config.image_media_enabled===true?createMediaService({store,storage:createPrivateStorage({envId}),downloadImage:createImageDownloader({enabled:true}),enabled:true}):undefined;
  const server = createReceiverServer({config,store,media});
  server.listen(Number(env.PORT || env.SCF_SERVER_PORT || 9000),'0.0.0.0');
  return server;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch { process.stderr.write('Receiver initialization failed; verify private service settings.\n'); process.exitCode = 1; }
}
