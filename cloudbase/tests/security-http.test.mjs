import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import WeChatCrypto from 'wechat-crypto';
import { createReceiverServer } from '../server.mjs';
import { loadConfig } from '../lib/config.mjs';

const account = {
  source_id: 'security_source_1', name: '独立合成号', app_id: 'wxSecurityOne', recipient_id: 'gh_security_one',
  callback_token: 'SecurityToken1234567890', encoding_aes_key: randomBytes(32).toString('base64').slice(0, 43), encryption: 'aes',
};
const second = {...account, source_id:'security_source_2', app_id:'wxSecurityTwo', recipient_id:'gh_security_two', encoding_aes_key:randomBytes(32).toString('base64').slice(0,43)};
const config = () => loadConfig({SHIJIAN_CONFIG_JSON:JSON.stringify({client_token:'synthetic_client_credential_1234567890',admin_token:'synthetic_admin_credential_1234567890',accounts:[account,second],allow_loopback_origins:true,allowed_origins:['https://notes.example.test']})});
function signed(raw, a = account) {
  const wx = new WeChatCrypto(a.callback_token, a.encoding_aes_key, a.app_id), timestamp=String(Math.floor(Date.now()/1000)), nonce='independent-nonce';
  const encrypted=wx.encrypt(raw), query=new URLSearchParams({timestamp,nonce,encrypt_type:'aes',msg_signature:wx.getSignature(timestamp,nonce,encrypted)});
  return {path:'/wechat/callback/'+a.source_id+'?'+query,body:`<xml><ToUserName>${a.recipient_id}</ToUserName><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`};
}
function message(to=account.recipient_id) {
  return `<xml><ToUserName>${to}</ToUserName><FromUserName>openid_synthetic_security</FromUserName><CreateTime>${Math.floor(Date.now()/1000)}</CreateTime><MsgType>text</MsgType><Content><![CDATA[仅合成消息；不包含真实凭据]]></Content><MsgId>18446744073709551615</MsgId></xml>`;
}
async function withServer(store, run) {
  const server=createReceiverServer({config:config(),store});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address(), base='http://127.0.0.1:'+address.port;
  try { return await run(base,server); }
  finally { server.closeAllConnections(); await new Promise(resolve=>server.close(resolve)); }
}
function request(base,path,{method='POST',body='',headers={}}={}) {
  return new Promise((resolve,reject)=>{
    const req=http.request(base+path,{method,headers},res=>{const chunks=[];res.on('data',x=>chunks.push(x));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString()}));});
    req.on('error',reject);req.end(body);
  });
}

test('independent HTTP ingress refuses cross-account, duplicate query and oversized XML before storage',async()=>{
  const captured=[];
  await withServer({ingest:async(...args)=>{captured.push(args);}},async(base)=>{
    const input=signed(message());
    const ok=await request(base,input.path,{body:input.body});
    assert.equal(ok.status,200);assert.equal(ok.body,'success');assert.equal(captured.length,1);
    assert.equal(captured[0][0],account.source_id);assert.equal(captured[0][1],'openid_synthetic_security');
    assert.equal(captured[0][2].messageId,'18446744073709551615');
    assert.equal((await request(base,input.path.replace(account.source_id,second.source_id),{body:input.body})).status,403);
    const wrongReceiver=signed(message(second.recipient_id));
    assert.equal((await request(base,wrongReceiver.path,{body:wrongReceiver.body})).status,403);
    assert.equal((await request(base,input.path+'&nonce=duplicate',{body:input.body})).status,400);
    assert.equal((await request(base,input.path,{body:'x'.repeat(512*1024+1)})).status,413);
    assert.equal(captured.length,1);
  });
});

test('independent HTTP errors and CORS do not reveal config or temporary credential sentinels',async()=>{
  const sentinels=['synthetic_client_credential_1234567890','synthetic_admin_credential_1234567890','TEMP_CLOUD_KEY_CANARY','TEMP_CLOUD_TOKEN_CANARY'];
  await withServer({ingest:async()=>{throw Error(sentinels.join(' ')+' private callback body');}},async(base)=>{
    const input=signed(message());
    const failed=await request(base,input.path,{body:input.body});
    assert.equal(failed.status,503);assert.equal(failed.body,'temporarily_unavailable');
    for(const value of sentinels)assert(!failed.body.includes(value));
    const malformed=await request(base,'/v1/not-a-route',{body:'{"invalid":',headers:{Origin:'http://127.0.0.1:59123'}});
    assert.equal(malformed.status,400);assert.equal(malformed.body,'{"error":"invalid_json"}');
    assert.equal(malformed.headers['access-control-allow-origin'],'http://127.0.0.1:59123');
    assert.equal(malformed.headers['access-control-allow-credentials'],undefined);
    for(const origin of ['null','http://localhost.evil.test:59123','http://192.168.1.2:59123']) {
      const denied=await request(base,'/v1/messages',{method:'OPTIONS',headers:{Origin:origin,'Access-Control-Request-Method':'GET'}});
      assert.equal(denied.status,400);assert.equal(denied.headers['access-control-allow-origin'],undefined);
    }
    const allowed=await request(base,'/v1/messages',{method:'OPTIONS',headers:{Origin:'http://[::1]:59123','Access-Control-Request-Method':'GET'}});
    assert.equal(allowed.status,204);assert.equal(allowed.headers['access-control-allow-origin'],'http://[::1]:59123');
  });
});

test('independent HTTP deadline returns retryable failure before three seconds, never success before durable completion',async()=>{
  let committed=false;
  await withServer({ingest:async()=>{await new Promise(resolve=>setTimeout(resolve,3100));committed=true;}},async(base)=>{
    const input=signed(message()), start=performance.now();
    const response=await request(base,input.path,{body:input.body});
    const elapsed=performance.now()-start;
    assert.equal(response.status,503);assert.equal(response.body,'{"error":"temporarily_unavailable"}');
    assert.equal(committed,false);assert(elapsed>=2600&&elapsed<3000,`deadline response elapsed ${elapsed.toFixed(1)}ms`);
    // A timed-out PG operation can still commit later; the original request remains failure,
    // so the shared source identity/transaction must deduplicate a subsequent callback retry.
    await new Promise(resolve=>setTimeout(resolve,500));assert.equal(committed,true);
  });
});

test('independent HTTP authentication remains required for allowed local origins and admin operations',async()=>{
  let listCalls=0,bindingCalls=0;
  const workspace='independent_workspace_123456';
  await withServer({info:async()=>({protocol:1,workspaceId:workspace,instanceId:'a'.repeat(32),accounts:[]}),list:async()=>{listCalls++;return{items:[],total:0,nextCursor:null};},createBinding:async()=>{bindingCalls++;return{};}},async(base)=>{
    const origin='http://127.0.0.1:59123';
    assert.equal((await request(base,'/v1/info',{method:'GET',headers:{Origin:origin}})).status,401);
    const wrongToken=await request(base,'/v1/messages',{method:'GET',headers:{Origin:origin,Authorization:'Bearer '+ 'wrong_credential_'.repeat(3),'X-Workspace-ID':workspace}});
    assert.equal(wrongToken.status,401);
    const validHeaders={Origin:origin,Authorization:'Bearer '+config().client_token,'X-Workspace-ID':workspace};
    assert.equal((await request(base,'/v1/messages',{method:'GET',headers:{...validHeaders,'X-Workspace-ID':'wrong_workspace_123456'}})).status,403);
    assert.equal((await request(base,'/v1/accounts/'+account.source_id+'/binding',{body:JSON.stringify({action:'create'}),headers:validHeaders})).status,403);
    assert.equal(listCalls,0);assert.equal(bindingCalls,0);
    const correct=await request(base,'/v1/messages',{method:'GET',headers:validHeaders});
    assert.equal(correct.status,200);assert.equal(listCalls,1);
    assert.equal(correct.headers['access-control-allow-origin'],origin);
  });
});
