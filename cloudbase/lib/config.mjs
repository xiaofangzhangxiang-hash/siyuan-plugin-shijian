export function loadConfig(env = process.env) {
  let config;
  try {
    if (env.SHIJIAN_CONFIG_B64 && !/^[A-Za-z0-9+/]+={0,2}$/.test(env.SHIJIAN_CONFIG_B64)) throw Error();
    const raw = env.SHIJIAN_CONFIG_B64 ? Buffer.from(env.SHIJIAN_CONFIG_B64, 'base64').toString('utf8') : env.SHIJIAN_CONFIG_JSON || '{}';
    config = JSON.parse(raw);
  } catch { throw Error('Invalid private service configuration'); }
  for (const key of ['client_token','admin_token'])
    if (typeof config[key] !== 'string' || config[key].length < 32 || config[key].length > 256) throw Error('Private service tokens required');
  if (config.client_token === config.admin_token) throw Error('Client and admin identities must differ');
  if (!Array.isArray(config.accounts) || config.accounts.length > 20) throw Error('Invalid account configuration');
  const ids = new Set(), appids = new Set(), recipients = new Set();
  for (const a of config.accounts) {
    if (!a || !/^[a-z0-9][a-z0-9_-]{7,63}$/.test(a.source_id || '') || ids.has(a.source_id) ||
        typeof a.name !== 'string' || !a.name || a.name.length > 100 || !/^wx[A-Za-z0-9]{3,126}$/.test(a.app_id || '') || appids.has(a.app_id) ||
        typeof a.recipient_id !== 'string' || a.recipient_id.length < 3 || a.recipient_id.length > 128 || recipients.has(a.recipient_id) ||
        typeof a.callback_token !== 'string' || !/^[A-Za-z0-9]{16,32}$/.test(a.callback_token) ||
        !['plain','aes'].includes(a.encryption || 'aes') || ((a.encryption || 'aes') === 'aes' && !/^[A-Za-z0-9+/]{43}$/.test(a.encoding_aes_key || '')))
      throw Error('Invalid account identity or encryption configuration');
    a.encryption ||= 'aes'; a.media_permission ||= 'unknown';
    ids.add(a.source_id); appids.add(a.app_id); recipients.add(a.recipient_id);
  }
  config.allow_loopback_origins ??= true;
  config.image_media_enabled ??= false;
  if(typeof config.image_media_enabled!=='boolean')throw Error('Invalid media configuration');
  config.allowed_origins ??= [];
  if (typeof config.allow_loopback_origins !== 'boolean' || !Array.isArray(config.allowed_origins)) throw Error('Invalid CORS configuration');
  for (const origin of config.allowed_origins) {
    let u; try { u = new URL(origin); } catch { throw Error('Invalid exact origin'); }
    if (!['https:','http:'].includes(u.protocol) || u.origin !== origin || u.username || u.password || origin === 'null') throw Error('Invalid exact origin');
  }
  return config;
}
export function corsHeaders(config, origin) {
  const headers = {'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
  if (!origin) return headers;
  if (config.allowed_origins.includes(origin) || (config.allow_loopback_origins && /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(origin))) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers.Vary = 'Origin';
    headers['Access-Control-Allow-Headers'] = 'Authorization,Content-Type,X-Workspace-ID';
    headers['Access-Control-Allow-Methods'] = 'GET,POST,OPTIONS';
    headers['Access-Control-Max-Age'] = '600';
  }
  return headers;
}
