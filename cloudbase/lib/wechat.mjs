import { timingSafeEqual } from 'node:crypto';
import WeChatCrypto from 'wechat-crypto';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import {normalizeImageSource} from './media-source.mjs';

export class CallbackError extends Error {
  constructor() { super('invalid_callback'); }
}
const parser = new XMLParser({ parseTagValue: false, parseAttributeValue: false,
  ignoreAttributes: false, trimValues: false, processEntities: true });
export function parseWechatXML(raw, limit = 512 * 1024) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > limit || /<!\s*(DOCTYPE|ENTITY)/i.test(raw)) throw new CallbackError();
  if (XMLValidator.validate(raw) !== true) throw new CallbackError();
  const doc = parser.parse(raw), names = Object.keys(doc).filter(k => k !== '?xml');
  if (names.length !== 1 || names[0] !== 'xml') throw new CallbackError();
  const v = doc.xml;
  // fast-xml-parser retains indentation between child elements as root #text.
  // Ignore only XML whitespace here; never trim scalar message fields such as Content.
  if (v && typeof v === 'object' && !Array.isArray(v) && typeof v['#text'] === 'string' && /^[ \t\r\n]*$/.test(v['#text'])) delete v['#text'];
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).length > 50 ||
      Object.entries(v).some(([k,x]) => !/^[A-Za-z][A-Za-z0-9_]*$/.test(k) || typeof x !== 'string')) throw new CallbackError();
  return v;
}
function signature(token, timestamp, nonce, encrypted = '') {
  // The mature SDK owns signature construction and AES framing; no copied crypto algorithm.
  return WeChatCrypto.prototype.getSignature.call({token}, timestamp, nonce, encrypted);
}
function matches(actual, expected) {
  return typeof actual === 'string' && /^[a-f0-9]{40}$/.test(actual) && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}
function checkClock(q, now) {
  if (!/^\d{10}$/.test(q.timestamp || '') || Math.abs(now / 1000 - Number(q.timestamp)) > 600 ||
      typeof q.nonce !== 'string' || !q.nonce || q.nonce.length > 128) throw new CallbackError();
}
function decrypt(account, q, encrypted) {
  if (!encrypted || encrypted.length > 1024 * 1024 || !/^[A-Za-z0-9+/=]+$/.test(encrypted)) throw new CallbackError();
  const wx = new WeChatCrypto(account.callback_token, account.encoding_aes_key, account.app_id);
  if (!matches(q.msg_signature, wx.getSignature(q.timestamp, q.nonce, encrypted))) throw new CallbackError();
  const result = wx.decrypt(encrypted);
  if (result.id !== account.app_id || typeof result.message !== 'string') throw new CallbackError();
  return result.message;
}
export function verifyWechatGET(account, q, now = Date.now()) {
  checkClock(q, now);
  const echo = q.echostr;
  if (typeof echo !== 'string' || !echo || echo.length > 8192) throw new CallbackError();
  // Official-account URL validation normally uses plaintext echostr even in AES mode.
  // Also accept the separately signed encrypted-echo variant; never downgrade POST.
  if (q.msg_signature && account.encryption === 'aes') return decrypt(account, q, echo);
  if (!matches(q.signature, signature(account.callback_token, q.timestamp, q.nonce))) throw new CallbackError();
  return echo;
}
export function decodeWechatPOST(account, q, raw, now = Date.now()) {
  checkClock(q, now);
  const outer = parseWechatXML(raw);
  let values;
  if ((account.encryption || 'aes') === 'aes') {
    if (q.encrypt_type && q.encrypt_type !== 'aes') throw new CallbackError();
    if (outer.ToUserName && outer.ToUserName !== account.recipient_id) throw new CallbackError();
    values = parseWechatXML(decrypt(account, q, outer.Encrypt));
  } else {
    if (q.encrypt_type || outer.Encrypt || !matches(q.signature, signature(account.callback_token, q.timestamp, q.nonce))) throw new CallbackError();
    values = outer;
  }
  if (values.ToUserName !== account.recipient_id || !values.FromUserName || values.FromUserName.length > 128) throw new CallbackError();
  return values;
}
export function toInboxMessage(values,{imageMediaEnabled=false}={}) {
  const type = values.MsgType;
  if (!['text','link','image','voice','video','shortvideo','location'].includes(type)) return null;
  if (!/^\d{1,32}$/.test(values.MsgId || '') || !/^\d{1,12}$/.test(values.CreateTime || '')) throw new CallbackError();
  const date = new Date(Number(values.CreateTime) * 1000);
  if (!Number.isFinite(date.valueOf())) throw new CallbackError();
  const text = type === 'text' ? (values.Content || '') : type === 'voice' ? (values.Recognition || '') : '';
  const out = {messageId:values.MsgId, type, text, title:text.slice(0,50) || '微信收集',
    createdAt:date.toISOString(), attachments:[]};
  if (type === 'link') {
    out.title = values.Title || '链接'; out.description = values.Description || '';
    try { const url = new URL(values.Url); if (['http:','https:'].includes(url.protocol) && !url.username && !url.password) out.url = url.href; } catch {}
  }
  if (type === 'location') {
    const latitude = Number(values.Location_X), longitude = Number(values.Location_Y);
    if (!values.Location_X || !values.Location_Y || !Number.isFinite(latitude) || !Number.isFinite(longitude) || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) throw new CallbackError();
    out.text = `${values.Label || '位置'}\n纬度：${latitude}；经度：${longitude}`;
  }
  if (['image','voice','video','shortvideo'].includes(type)) {
    if (!values.MediaId || values.MediaId.length > 512) throw new CallbackError();
    // Durable pending metadata only; never download while acknowledging a callback.
    const [name,mime] = type === 'image' ? ['图片.jpg','image/jpeg'] : type === 'voice' ? ['语音.amr','audio/amr'] : ['视频.mp4','video/mp4'];
    out.attachments = [{media_id: values.MediaId, name, mime, size:0, status:'pending'}];
    if(type==='image' && imageMediaEnabled){const sourceURL=normalizeImageSource(values.PicUrl,{enabled:true});if(sourceURL)out.attachments[0].sourceURL=sourceURL;}
  }
  return out;
}
export function createWechatHandler({store, config, clock = () => Date.now()}) {
  return async ({method, path, query, body}) => {
    const match = /^\/wechat\/callback\/([a-z0-9][a-z0-9_-]{7,63})$/.exec(path);
    const account = match && config.accounts.find(a => a.source_id === match[1]);
    if (!account || !['GET','POST'].includes(method)) return {status:404,body:'not_found'};
    try {
      if (method === 'GET') return {status:200,body:verifyWechatGET(account,query,clock())};
      const values = decodeWechatPOST(account,query,body,clock());
      const message = toInboxMessage(values,{imageMediaEnabled:config.image_media_enabled===true});
      if (message) await store.ingest(account.source_id,values.FromUserName,message);
      return {status:200,body:'success'};
    } catch (error) {
      if (error instanceof CallbackError || /invalid_callback|encodingAESKey/.test(error?.message || '')) return {status:403,body:'invalid_callback'};
      // Never log parser values, sender, plaintext, SDK errors, or request context.
      return {status:503,body:'temporarily_unavailable'};
    }
  };
}
