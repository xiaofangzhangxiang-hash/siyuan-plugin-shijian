import test from 'node:test';
import assert from 'node:assert/strict';
import WeChatCrypto from 'wechat-crypto';
import { generateEncodingAESKey } from '../lib/keys.mjs';
test('generated AES key is accepted by the WeChat alphanumeric form and round-trips through the mature SDK',()=>{
 const keys=new Set();
 for(let i=0;i<64;i++){
  const key=generateEncodingAESKey();assert.match(key,/^[A-Za-z0-9]{43}$/);
  const bytes=Buffer.from(key+'=','base64');assert.equal(bytes.length,32);assert.equal(bytes.toString('base64').slice(0,43),key);keys.add(key);
  const sdk=new WeChatCrypto('KnownSyntheticToken123',key,'wxSyntheticApp123');
  const encrypted=sdk.encrypt('<xml><Content>fixture</Content></xml>');
  assert.equal(sdk.decrypt(encrypted).message,'<xml><Content>fixture</Content></xml>');
 }
 assert.equal(keys.size,64);
});
