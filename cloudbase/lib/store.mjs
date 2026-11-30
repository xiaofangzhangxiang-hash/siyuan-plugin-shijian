import { createHash } from 'node:crypto';
const hash = (value) => createHash('sha256').update(value).digest('hex');
export class ServiceError extends Error {
  constructor(status = 503, code = 'temporarily_unavailable') { super(code); this.status = status; this.code = code; }
}
export class PgStore {
  constructor({ client, accounts }) {
    if (!client || typeof client.rpc !== 'function' || !Array.isArray(accounts) || accounts.length > 20) throw new ServiceError(503, 'invalid_configuration');
    this.client = client; this.accounts = accounts.map((a) => ({ ...a }));
    this.sources = new Map(this.accounts.map((a) => [a.source_id, a]));
    if (this.sources.size !== accounts.length) throw new ServiceError(503, 'invalid_configuration');
    this.ready = null; this.instanceId = null;
  }
  async invoke(action, args = {}) {
    let result;
    try { result = await this.client.rpc('shijian_rpc_v1', { p_action: action, p_args: args }); }
    catch { throw new ServiceError(503); }
    if (result?.error) {
      const code = String(result.error.code || '');
      throw new ServiceError(code === '42501' ? 403 : code === '40001' || code === '23505' ? 409 : 503,
        code === '42501' ? 'service_identity_required' : 'database_unavailable');
    }
    const data = result?.data;
    if (!data || typeof data !== 'object') throw new ServiceError(503, 'invalid_database_response');
    if (data.error) throw new ServiceError(Number.isInteger(data.httpStatus) ? data.httpStatus : 503, String(data.error));
    return data;
  }
  async initialize() {
    if (!this.ready) {
      const descriptors = this.accounts.map((a) => {
        if (!/^[a-z0-9][a-z0-9_-]{7,63}$/.test(a.source_id || '') || !a.app_id || !a.recipient_id || !a.name) throw new ServiceError(503, 'invalid_configuration');
        return { sourceId: a.source_id, name: a.name, identityHash: hash(a.app_id + '\0' + a.recipient_id), mediaPermission: a.media_permission || 'unknown', encryption: a.encryption || 'aes' };
      });
      this.ready = this.invoke('initialize', { accounts: descriptors }).then((v) => {
        if (!/^[a-f0-9]{32}$/.test(v.instanceId || '')) throw new ServiceError(503, 'invalid_database_response');
        this.instanceId = v.instanceId; return v;
      }).catch((error) => { this.ready = null; throw error; });
    }
    return this.ready;
  }
  async call(action, args) { await this.initialize(); return this.invoke(action, args); }
  info() { return this.call('info', {}); }
  claimWorkspace(workspaceId) { return this.call('workspace_claim', { workspaceId, confirm: true }); }
  createBinding(sourceId, workspaceId, codeHash) { return this.call('binding_create', { sourceId, workspaceId, codeHash }); }
  revokeBinding(sourceId, workspaceId) { return this.call('binding_revoke', { sourceId, workspaceId }); }
  markVerified(sourceId) { return this.call('verified', { sourceId }); }
  list(workspaceId, query) { return this.call('list', { ...query, workspaceId }); }
  get(id, workspaceId) { return this.call('get', { id, workspaceId }); }
  claim(id, workspaceId, input) { return this.call('claim', { ...input, id, workspaceId }); }
  ack(id, workspaceId, input) { return this.call('ack', { ...input, id, workspaceId }); }
  failure(id, workspaceId, input) { return this.call('failure', { ...input, id, workspaceId }); }
  ignore(id, workspaceId) { return this.call('ignore', { id, workspaceId }); }
  retry(id, workspaceId) { return this.call('retry', { id, workspaceId, configuredSourceIds:[...this.sources.keys()] }); }
  cleanup(workspaceId, options) {
    if (!options || options.confirm !== true) throw new ServiceError(422, 'cleanup_confirmation_required');
    return this.call('cleanup', { ...options, workspaceId });
  }
  prepareMedia(attachmentId, workspaceId, owner) { return this.call('media_prepare', { attachmentId, workspaceId, owner }); }
  mediaLease(attachmentId, workspaceId, owner, generation) { return this.call('media_lease', { attachmentId, workspaceId, owner, generation }); }
  commitMedia(attachmentId, workspaceId, owner, generation, metadata) { return this.call('media_commit', { attachmentId, workspaceId, owner, generation, metadata }); }
  failMedia(attachmentId, workspaceId, owner, generation, code) { return this.call('media_fail', { attachmentId, workspaceId, owner, generation, code }); }
  readMedia(attachmentId, workspaceId) { return this.call('media_read', { attachmentId, workspaceId }); }
  async copy(id, workspaceId, copyId) {
    const original = await this.get(id, workspaceId);
    const messageId = original.messageId + ':copy:' + copyId;
    if (messageId.length > 256) throw new ServiceError(422, 'message_identity_too_long');
    return this.call('copy', { id, workspaceId, copyId, copyMessageId: hash(this.instanceId + '\0' + original.sourceId + '\0' + messageId) });
  }
  async ingest(sourceId, sender, message) {
    const account = this.sources.get(sourceId);
    if (!account || typeof sender !== 'string' || !sender || sender.length > 128 || !message || typeof message !== 'object') throw new ServiceError(422, 'invalid_message');
    const text = typeof message.text === 'string' ? message.text : '';
    const bindingText = text.trim();
    if (/^SJ-[A-F0-9]{32}$/.test(bindingText)) return this.call('ingest', { sourceId, sender, isBinding: true, bindingHash: hash(bindingText) });
    if (!['text','image','link','voice','video','shortvideo','location'].includes(message.type) || !/^\d{1,32}$/.test(message.messageId || '') ||
      typeof message.createdAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(message.createdAt) || !Number.isFinite(new Date(message.createdAt).valueOf())) throw new ServiceError(422, 'invalid_message');
    if (Buffer.byteLength(JSON.stringify(message)) > 512 * 1024) throw new ServiceError(413, 'message_too_large');
    const media = message.attachments || [];
    if (!Array.isArray(media) || media.length > 8) throw new ServiceError(422, 'invalid_attachment');
    await this.initialize();
    const id = hash(this.instanceId + '\0' + sourceId + '\0' + message.messageId);
    const payload = { type: message.type, text, title: String(message.title || text.slice(0,50) || '收集内容').slice(0,500), sourceName: account.name, createdAt: message.createdAt };
    if (message.description != null) payload.description = String(message.description).slice(0,10000);
    if (message.url) {
      try { const u = new URL(message.url); if (['http:','https:'].includes(u.protocol) && !u.username && !u.password) payload.url = u.href; } catch { /* Unsafe links are not fetched or retained. */ }
    }
    const assets = media.map((m,i) => ({ id: hash(id + ':' + i), name: String(m.name || '附件').slice(0,200), mime: String(m.mime || 'application/octet-stream').slice(0,100), size: 0, status: 'pending' }));
    const jobs = media.map((m,i) => ({ attachmentId: assets[i].id, mediaId: String(m.mediaId || m.media_id || '').slice(0,512), ...(message.type === 'image' && typeof m.sourceURL === 'string' && m.sourceURL.length <= 4096 ? {sourceURL: m.sourceURL} : {}), status: 'pending' }));
    return this.invoke('ingest', { sourceId, sender, messageId: message.messageId, id, payload, assets, jobs, isBinding: false });
  }
}
