import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import WeChatCrypto from 'wechat-crypto';
import { parseWechatXML, verifyWechatGET, decodeWechatPOST, createWechatHandler, toInboxMessage } from '../lib/wechat.mjs';
import { loadConfig, corsHeaders } from '../lib/config.mjs';
const now = Date.now();
const account = {source_id:'synthetic_source_1',name:'合成号',app_id:'wxSynthetic123',recipient_id:'gh_synthetic',callback_token:'SyntheticToken0123456789',encoding_aes_key:randomBytes(32).toString('base64').slice(0,43),encryption:'aes'};
const wx = new WeChatCrypto(account.callback_token,account.encoding_aes_key,account.app_id);
const base = {timestamp:String(Math.floor(now/1000)),nonce:'synthetic-nonce'};
const xml = (to=account.recipient_id) => `<xml><ToUserName><![CDATA[${to}]]></ToUserName><FromUserName>sender_1</FromUserName><CreateTime>${base.timestamp}</CreateTime><MsgType>text</MsgType><Content><![CDATA[仅本人绑定后保存 & 保留原文]]></Content><MsgId>18446744073709551615</MsgId></xml>`;
function encrypted(raw=xml(),crypto=wx) {const cipher=crypto.encrypt(raw);return {body:`<xml><ToUserName>${account.recipient_id}</ToUserName><Encrypt><![CDATA[${cipher}]]></Encrypt></xml>`,query:{...base,encrypt_type:'aes',msg_signature:crypto.getSignature(base.timestamp,base.nonce,cipher)}}}
test('image source capture is opt-in and only preserves exact official host without downloading',()=>{
 const v={MsgType:'image',MsgId:'1001',CreateTime:base.timestamp,MediaId:'fixture',PicUrl:'http://mmbiz.qpic.cn/mmbiz_png/fixture/0'};
 assert.equal(toInboxMessage(v).attachments[0].sourceURL,undefined);
 assert.equal(toInboxMessage(v,{imageMediaEnabled:true}).attachments[0].sourceURL,'https://mmbiz.qpic.cn/mmbiz_png/fixture/0');
 for(const PicUrl of ['https://mmbiz.qpic.cn.evil.example/a','http://127.0.0.1/a','https://mmbiz.qpic.cn@evil.example/a'])assert.equal(toInboxMessage({...v,PicUrl},{imageMediaEnabled:true}).attachments[0].sourceURL,undefined);
});
test('official account GET verification supports signed plaintext echo without allowing AES POST downgrade',()=>{
 const q={...base,echostr:'official-echo',signature:wx.getSignature(base.timestamp,base.nonce,'')};
 assert.equal(verifyWechatGET(account,q,now),'official-echo');
 assert.throws(()=>decodeWechatPOST(account,q,xml(),now));
 assert.throws(()=>verifyWechatGET(account,{...q,signature:'0'.repeat(40)},now));
 const e=wx.encrypt('encrypted-echo');assert.equal(verifyWechatGET(account,{...base,echostr:e,msg_signature:wx.getSignature(base.timestamp,base.nonce,e)},now),'encrypted-echo');
});
test('SDK encrypted callback rejects wrong signature, receiver, AppID, replay clock and XML entities',()=>{
 const e=encrypted();assert.equal(decodeWechatPOST(account,e.query,e.body,now).MsgId,'18446744073709551615');
 assert.throws(()=>decodeWechatPOST(account,{...e.query,msg_signature:'0'.repeat(40)},e.body,now));
 const wrongReceiver=encrypted(xml('gh_other'));assert.throws(()=>decodeWechatPOST(account,wrongReceiver.query,wrongReceiver.body,now));
 const other=new WeChatCrypto(account.callback_token,account.encoding_aes_key,'wxOther');const wrongApp=encrypted(xml(),other);assert.throws(()=>decodeWechatPOST(account,wrongApp.query,wrongApp.body,now));
 assert.throws(()=>decodeWechatPOST(account,e.query,e.body,now+601000));
 assert.throws(()=>parseWechatXML('<!DOCTYPE xml [<!ENTITY x "private">]><xml><Content>&x;</Content></xml>'));
 assert.throws(()=>parseWechatXML('<xml><Content><nested>private</nested></Content></xml>'));
});
test('callback returns success only after durable ingestion; database failure is retryable and never exposes plaintext',async()=>{
 let captured,finish;const gate=new Promise(r=>{finish=r});
 const handler=createWechatHandler({config:{accounts:[account]},clock:()=>now,store:{ingest:async(...args)=>{captured=args;await gate}}});
 const e=encrypted();let returned=false;const promise=handler({method:'POST',path:'/wechat/callback/'+account.source_id,...e}).then(x=>{returned=true;return x});
 await new Promise(r=>setImmediate(r));assert.equal(returned,false);assert.equal(captured[0],account.source_id);assert.equal(captured[1],'sender_1');assert.equal(captured[2].messageId,'18446744073709551615');
 finish();assert.deepEqual(await promise,{status:200,body:'success'});
 const failed=createWechatHandler({config:{accounts:[account]},clock:()=>now,store:{ingest:async()=>{throw Error('secret plaintext from SDK')}}});
 assert.deepEqual(await failed({method:'POST',path:'/wechat/callback/'+account.source_id,...e}),{status:503,body:'temporarily_unavailable'});
});
test('bad signature never reaches storage; independent account paths do not share callback identity',async()=>{
 let writes=0;const second={...account,source_id:'synthetic_source_2',recipient_id:'gh_second'};
 const handler=createWechatHandler({config:{accounts:[account,second]},clock:()=>now,store:{ingest:async()=>{writes++}}});const e=encrypted();
 assert.equal((await handler({method:'POST',path:'/wechat/callback/'+account.source_id,...e,query:{...e.query,msg_signature:'a'.repeat(40)}})).status,403);
 assert.equal((await handler({method:'POST',path:'/wechat/callback/'+second.source_id,...e})).status,403);assert.equal(writes,0);
});
test('private configuration and loopback CORS preserve authentication boundaries',()=>{
 const c={client_token:'c'.repeat(32),admin_token:'a'.repeat(32),accounts:[],allow_loopback_origins:true};
 const parsed=loadConfig({SHIJIAN_CONFIG_JSON:JSON.stringify(c)});assert.equal(parsed.accounts.length,0);
 assert.equal(corsHeaders(parsed,'http://127.0.0.1:6831')['Access-Control-Allow-Origin'],'http://127.0.0.1:6831');
 for(const origin of ['null','https://attacker.test','http://localhost.attacker.test','http://192.168.1.1'])assert.equal(corsHeaders(parsed,origin)['Access-Control-Allow-Origin'],undefined);
 assert.throws(()=>loadConfig({SHIJIAN_CONFIG_JSON:JSON.stringify({...c,allowed_origins:['*']})}));
 assert.throws(()=>loadConfig({SHIJIAN_CONFIG_JSON:JSON.stringify({...c,admin_token:c.client_token})}));
});
test('CLI deep JSON revival cannot change the private configuration environment value into an object',()=>{
 const config={client_token:'c'.repeat(32),admin_token:'a'.repeat(32),accounts:[]};
 const env={SHIJIAN_CONFIG_B64:Buffer.from(JSON.stringify(config)).toString('base64')};
 const revived=JSON.parse(JSON.stringify(env),(_k,v)=>{if(typeof v==='string'){try{const p=JSON.parse(v);if(typeof p==='object')return p}catch{}}return v});
 assert.equal(typeof revived.SHIJIAN_CONFIG_B64,'string');assert.equal(loadConfig(revived).client_token,config.client_token);
 assert.throws(()=>loadConfig({SHIJIAN_CONFIG_B64:'{not-base64}'}));
});
test('formatted WeChat XML ignores structural whitespace but preserves Content and rejects mixed root text',async()=>{
 const content=' \n本人的正文\n第二行  \n';
 const pretty=(raw)=>raw.replace('<xml>','<xml>\n  ').replace('</xml>','\n</xml>').replace(/(<\/[^>]+>)(?=<)/g,'$1\n  ');
 const inner=pretty(xml().replace('仅本人绑定后保存 & 保留原文',content));
 // Replacing tag boundaries must not trim or change the CDATA text itself.
 for(const prettyInner of [false,true])for(const prettyOuter of [false,true]){
  const e=encrypted(prettyInner?inner:xml().replace('仅本人绑定后保存 & 保留原文',content));
  if(prettyOuter)e.body=pretty(e.body);
  const values=decodeWechatPOST(account,e.query,e.body,now);assert.equal(values.Content,content);
  let captured;const handler=createWechatHandler({config:{accounts:[account]},clock:()=>now,store:{ingest:async(...args)=>{captured=args}}});
  assert.equal((await handler({method:'POST',path:'/wechat/callback/'+account.source_id,...e})).status,200);assert.equal(captured[2].text,content);
 }
 assert.throws(()=>parseWechatXML('<xml>untrusted mixed text\n<A>1</A></xml>'));
});
