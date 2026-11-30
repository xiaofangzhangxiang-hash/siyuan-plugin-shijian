'use strict';
// Narrow compatibility seam for node-sdk 4.2.1 / js-sdk 3.10.4.
// SCF temporary IAM -> short-lived gateway credential; no permanent API Key.
const cb = require('@cloudbase/node-sdk');
const BUCKET = 'shijian-media';
const MIME = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
const LIMIT = 524288;
const PREVIOUS_LIMIT = 262144;
function matches(b, limit = LIMIT) {
  return b && b.id === BUCKET && b.name === BUCKET && b.public === false &&
    b.file_size_limit === limit && Array.isArray(b.allowed_mime_types) &&
    b.allowed_mime_types.length === MIME.length &&
    new Set(b.allowed_mime_types).size === MIME.length &&
    MIME.every(m => b.allowed_mime_types.includes(m));
}
exports.main = async (event = {}) => {
  try {
    const env = process.env.CLOUDBASE_ENV_ID;
    if (!/^[a-z0-9][a-z0-9-]{3,100}$/.test(env || '')) return {ok:false, reason:'environment'};
    const app = cb.init({env, timeout:600});
    if (typeof app.request?.reqClass?.getClientCredential !== 'function') return {ok:false, reason:'sdk_shape'};
    const token = await app.request.reqClass.getClientCredential({origin:app.request.getBaseEndPoint('GATEWAY')});
    if (typeof token !== 'string' || !token) return {ok:false, reason:'temporary_credential'};
    const storage = cb.init({env, accessKey:token, timeout:600}).storage;
    let current = await storage.getBucket(BUCKET);
    let created = false;
    let upgraded = false;
    if (current.error) {
      // Only a definite absence permits creation; unknown/auth failures stop.
      if (!['404', 'STORAGE_BUCKET_NOT_FOUND', 'NoSuchBucket'].includes(String(current.error.code)) && current.error.status !== 404) {
        return {ok:false, reason:'bucket_lookup'};
      }
      const made = await storage.createBucket(BUCKET, {public:false, fileSizeLimit:LIMIT, allowedMimeTypes:MIME});
      if (made.error) return {ok:false, reason:'bucket_create'};
      created = true;
      current = await storage.getBucket(BUCKET);
    }
    // Only an explicit migration may alter the exactly matching old private bucket.
    if (!current.error && event.allowLimitUpgrade === true && matches(current.data, PREVIOUS_LIMIT)) {
      const changed = await storage.updateBucket(BUCKET, {public:false, fileSizeLimit:LIMIT, allowedMimeTypes:MIME});
      if (changed.error) return {ok:false, reason:'bucket_upgrade'};
      upgraded = true;
      current = await storage.getBucket(BUCKET);
    }
    if (current.error || !matches(current.data)) return {ok:false, reason:'bucket_policy_mismatch'};
    return {ok:true, bucket:BUCKET, private:true, fileSizeLimit:LIMIT, allowedMimeTypes:MIME, created, upgraded};
  } catch (_) {
    return {ok:false, reason:'storage_setup_failed'};
  }
};
