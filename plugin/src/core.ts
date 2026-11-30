import { Receiver } from './client.ts';
import { connectionProfiles } from './connections.ts';
import { checkedMedia } from './media.ts';
import { NativeWriter, digest, newId, validId, compose, type Asset } from './native.ts';
import type {
  Config,
  Info,
  Message,
  Target,
  Query,
  Page,
  Rule,
  UIService,
  ConnectionProfile,
  TranscriptUpdate,
} from './types.ts';
interface Journal {
  recordId: string;
  operationId?: string;
  actualRecordId?: string;
  key: string;
  target: Target;
  assets: Asset[];
  attempted?: boolean;
  saved?: boolean;
  bodyFingerprint?: string;
  transcriptionVersion?: number;
  receiverIdentity?: string;
}
interface Bridge {
  name: string;
  externalImportCapability?: () => {
    protocol: number;
    available: boolean;
    reason: string;
    scope?: string;
  };
  importExternalRecord?: (
    input: unknown,
  ) => Promise<{ status: string; recordId?: string; error?: string }>;
}
export class Inbox implements UIService {
  info: Info | null = null;
  private owner = crypto.randomUUID();
  private busy = new Map<string, Promise<{ recordId: string; confirmed: boolean }>>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private syncing = false;
  private connecting = false;
  private configWriting = false;
  private patching = false;
  private copying = false;
  private backoff = 0;
  private syncCursor: string | undefined;
  public config: Config;
  readonly storage: {
    read: (key: string) => Promise<any>;
    write: (key: string, value: unknown) => Promise<void>;
  };
  readonly plugins: () => Bridge[];
  readonly settings: () => void;
  readonly open: (id: string) => void;
  readonly writer: NativeWriter;
  readonly background: boolean;
  constructor(
    config: Config,
    storage: {
      read: (key: string) => Promise<any>;
      write: (key: string, value: unknown) => Promise<void>;
    },
    plugins: () => Bridge[],
    settings: () => void,
    open: (id: string) => void,
    writer = new NativeWriter(),
    background = true,
  ) {
    this.config = config;
    this.storage = storage;
    this.plugins = plugins;
    this.settings = settings;
    this.open = open;
    this.writer = writer;
    this.background = background;
  }
  private get receiver() {
    return new Receiver(this.config);
  }
  liuhui() {
    const p = this.plugins().find((x) => x.name === 'siyuan-plugin-liuhui');
    if (!p?.externalImportCapability || !p.importExternalRecord)
      return { available: false, reason: '留晖未启用，或尚不支持外部导入' };
    try {
      const c = p.externalImportCapability();
      return {
        available: c.protocol === 1 && c.available && !!c.scope,
        scope: c.scope,
        reason:
          c.protocol !== 1
            ? '留晖接口版本不兼容'
            : c.available && !c.scope
              ? '请升级留晖联动接口以核对保存范围'
              : c.reason,
      };
    } catch {
      return { available: false, reason: '暂时无法检查留晖' };
    }
  }
  private identity(receiver: Receiver) {
    return JSON.stringify([
      receiver.config.url,
      receiver.config.instanceId || null,
      receiver.config.workspaceId,
    ]);
  }
  private async journalFile(prefix: string, id: string, receiver: Receiver) {
    return prefix + '-' + (await digest(JSON.stringify([this.identity(receiver), id]))) + '.json';
  }
  private async legacyBinding(receiver: Receiver) {
    const key = 'legacy-journal-owner.json';
    let binding = (await this.storage.read(key)) as { identity: string } | null;
    if (
      !binding &&
      !this.config.profiles?.length &&
      receiver.config.instanceId &&
      receiver.config.url === this.config.url
    ) {
      binding = { identity: this.identity(receiver) };
      await this.storage.write(key, binding);
    }
    return binding?.identity === this.identity(receiver);
  }
  private async readJournal(prefix: string, id: string, receiver: Receiver): Promise<any> {
    const identity = this.identity(receiver);
    const value = await this.storage.read(await this.journalFile(prefix, id, receiver));
    if (value?.receiverIdentity === identity) return value;
    if (value?.receiverIdentity) throw Error('本地恢复凭据属于另一接收服务');
    const old = value || (await this.storage.read(prefix + '-' + id + '.json'));
    if (old && (await this.legacyBinding(receiver))) return { ...old, receiverIdentity: identity };
    return null;
  }
  async connect(url: string, token: string, confirm: boolean) {
    const profiles = connectionProfiles(this.config);
    const current = profiles.find(
      (p) => p.id === (this.config.activeProfileId || 'legacy-current'),
    );
    return this.connectProfile(
      {
        id: current?.id || crypto.randomUUID(),
        name: current?.name || '接收服务',
        mode: current?.mode || 'legacy',
        url,
        token,
        rules: this.config.rules,
        interval: this.config.interval,
        ...(url === this.config.url ? { instanceId: this.config.instanceId } : {}),
      },
      confirm,
    );
  }
  async connectProfile(value: ConnectionProfile, confirm: boolean) {
    if (!confirm) throw Error('请确认此队列仅由当前工作空间接收');
    if (
      this.connecting ||
      this.configWriting ||
      this.copying ||
      this.patching ||
      this.syncing ||
      this.busy.size
    )
      throw Error('正在处理消息，请完成后再切换连接');
    const profile = structuredClone(value);
    if (
      profile.id === (this.config.activeProfileId || 'legacy-current') &&
      profile.url === this.config.url
    ) {
      profile.rules = structuredClone(this.config.rules);
      profile.interval = this.config.interval;
    }
    if (
      !/^[A-Za-z0-9_-]{1,128}$/.test(profile.id) ||
      !profile.name.trim() ||
      profile.name.length > 80 ||
      !['cloudbase', 'docker', 'legacy'].includes(profile.mode)
    )
      throw Error('连接配置无效');
    if (!profile.token.trim()) throw Error('请输入插件访问密钥');
    if (
      !Array.isArray(profile.rules) ||
      !Number.isInteger(profile.interval) ||
      profile.interval < 30 ||
      profile.interval > 3600
    )
      throw Error('连接规则或同步间隔无效');
    const wasStopped = this.stopped;
    this.connecting = true;
    this.stop();
    try {
      const next: Config = {
        ...this.config,
        url: profile.url.replace(/\/$/, ''),
        token: profile.token.trim(),
        instanceId: profile.instanceId,
        rules: profile.rules,
        interval: profile.interval,
      };
      const client = new Receiver(next);
      const info = await client.info();
      if (info.authRole === 'admin') throw Error('这里需要插件访问密钥；管理员密钥不能长期保存');
      if (info.workspaceId && info.workspaceId !== next.workspaceId)
        throw Error('此服务已由其他工作空间接收，未更改任何消息');
      if (info.backend && profile.mode !== 'legacy' && info.backend !== profile.mode)
        throw Error('接收服务类型与所选模式不一致');
      await this.legacyBinding(this.receiver);
      await client.request('/v1/workspace/claim', { workspaceId: next.workspaceId, confirm: true });
      const profiles = connectionProfiles(this.config).filter((p) => p.id !== profile.id);
      profiles.push({ ...profile, url: next.url, token: next.token, instanceId: info.instanceId });
      next.instanceId = info.instanceId;
      next.profiles = profiles;
      next.activeProfileId = profile.id;
      await this.storage.write('config.json', next);
      Object.assign(this.config, next);
      this.info = { ...info, workspaceId: next.workspaceId };
      this.start();
      if (typeof window !== 'undefined') window.dispatchEvent(new Event('sj-connection-changed'));
      return this.info;
    } finally {
      this.connecting = false;
      if (!wasStopped && this.stopped) this.start();
    }
  }
  async refresh() {
    if (!this.config.url || !this.config.token) throw Error('请先连接自己的接收服务');
    const receiver = this.receiver;
    const info = await receiver.info();
    if (
      receiver.config.url !== this.config.url ||
      receiver.config.token !== this.config.token ||
      receiver.config.instanceId !== this.config.instanceId
    )
      throw Error('服务连接已变化，请刷新');
    if (info.workspaceId !== this.config.workspaceId) throw Error('接收服务不属于当前工作空间');
    this.info = info;
    return info;
  }
  async list(query: Query): Promise<Page> {
    await this.refresh();
    return this.receiver.list({ ...query, limit: Math.min(query.limit || 50, 100) });
  }
  message(id: string) {
    return this.receiver.request<Message>(`/v1/messages/${encodeURIComponent(id)}`);
  }
  recordExists(id: string) {
    return this.writer.exists(id);
  }
  notebooks() {
    return this.writer.notebooks();
  }
  children(node: Parameters<UIService['children']>[0]) {
    return this.writer.children(node);
  }
  async saveConfig(rules: Rule[], interval: number) {
    if (this.connecting || this.configWriting) throw Error('正在切换连接或保存规则，请稍后重试');
    this.configWriting = true;
    try {
      if (!Number.isFinite(interval) || interval < 30 || interval > 3600)
        throw Error('同步间隔应在30至3600秒之间');
      for (const r of rules) {
        if (r.automatic && !r.target) throw Error('自动保存前请选择固定目的地');
        if (r.target?.destination === 'native') await this.writer.validate(r.target);
        if (r.automatic && r.target?.destination === 'liuhui' && !this.liuhui().available)
          throw Error('留晖未就绪，暂不能启用自动保存');
      }
      const next = { ...this.config, rules, interval };
      if (next.activeProfileId) next.profiles = connectionProfiles(next);
      await this.storage.write('config.json', next);
      Object.assign(this.config, next);
      this.syncCursor = undefined;
      this.start();
    } finally {
      this.configWriting = false;
    }
  }
  bind(sourceId: string, action: 'create' | 'revoke', adminToken: string) {
    if (this.connecting) throw Error('正在切换连接，请稍后重试');
    if (!adminToken) throw Error('请输入接收服务管理员密钥');
    return this.receiver.request<{ code?: string; expiresAt?: string }>(
      `/v1/accounts/${encodeURIComponent(sourceId)}/binding`,
      { action },
      adminToken,
    );
  }
  async media(a: Message['attachments'][0]) {
    if (a.status !== 'ready' || !a.sha256) throw Error('附件尚未下载完整');
    const blob = await this.receiver.media(a.id);
    const bytes = await blob.arrayBuffer();
    if ((await digest(bytes)) !== a.sha256 || bytes.byteLength !== a.size)
      throw Error('附件校验失败');
    const media = checkedMedia(new Uint8Array(bytes), a.mime);
    return new Blob([bytes], { type: media.mime });
  }
  ignore(message: Message) {
    if (this.connecting) throw Error('正在切换连接，请稍后重试');
    if (message.operation) throw Error('此消息已有保存操作，请先核对保存结果');
    return this.receiver.request<void>(`/v1/messages/${encodeURIComponent(message.id)}/ignore`, {});
  }
  retry(message: Message) {
    if (this.connecting) throw Error('正在切换连接，请稍后重试');
    return this.receiver.request<void>(`/v1/messages/${encodeURIComponent(message.id)}/retry`, {});
  }
  async retryTranscription(message: Message) {
    if (this.connecting) throw Error('正在切换连接，请稍后重试');
    const receiver = this.receiver;
    const info = await receiver.info();
    this.currentReceiver(receiver);
    if (!info.capabilities?.transcription) throw Error('此接收服务未启用离线转写');
    await receiver.request(`/v1/messages/${encodeURIComponent(message.id)}/transcription/retry`, {
      retryId: crypto.randomUUID(),
      expectedVersion: message.transcription?.version || 0,
    });
  }
  async applyTranscription(message: Message) {
    if (this.connecting || this.patching) throw Error('正在处理连接或转写，请稍后重试');
    const receiver = this.receiver;
    const info = await receiver.info();
    this.currentReceiver(receiver);
    if (!info.capabilities?.transcriptionUpdates) throw Error('此服务不支持后续转写补充');
    return this.processTranscriptUpdates(receiver, message.id);
  }
  private async processTranscriptUpdates(receiver: Receiver, onlyMessage?: string) {
    if (this.patching) return { applied: 0, blocked: 0 };
    this.patching = true;
    const counts = { applied: 0, blocked: 0 };
    try {
      let cursor: string | undefined;
      let scanned = 0;
      do {
        this.currentReceiver(receiver);
        const page = await receiver.request<{
          items: TranscriptUpdate[];
          nextCursor: string | null;
        }>(
          '/v1/transcription/updates?limit=50' +
            (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
        );
        this.currentReceiver(receiver);
        for (const update of page.items) {
          scanned++;
          if (
            onlyMessage
              ? update.messageRecordId !== onlyMessage
              : !this.config.rules.some(
                  (r) => r.sourceId === update.sourceId && r.automatic && r.target,
                )
          )
            continue;
          if (
            !/^[a-f0-9]{64}$/.test(update.updateId) ||
            !/^[a-f0-9]{64}$/.test(update.messageRecordId) ||
            !validId(update.recordId) ||
            !/^[a-f0-9]{64}$/.test(update.inputSha256) ||
            !Number.isSafeInteger(update.version) ||
            update.version < 1 ||
            typeof update.text !== 'string' ||
            update.text.length > 100000
          )
            throw Error('转写更新凭据无效');
          const key = await digest(
            JSON.stringify(['shijian-v1', update.sourceId, update.messageId]),
          );
          const file = await this.journalFile('operation', update.messageRecordId, receiver);
          const journal = (await this.readJournal(
            'operation',
            update.messageRecordId,
            receiver,
          )) as Journal | null;
          this.currentReceiver(receiver);
          if (
            !journal?.saved ||
            journal.key !== key ||
            journal.actualRecordId !== update.recordId ||
            !journal.assets.some((a) => a.sha256 === update.inputSha256)
          )
            continue;
          const route = (t: Target) =>
            JSON.stringify([
              t.destination,
              t.notebook || '',
              t.rootId || '',
              t.path || '',
              t.mode || 'document',
              t.liuhuiScope || '',
            ]);
          const same = route(journal.target) === route(update.target);
          const claimed = await receiver.request<TranscriptUpdate>(
            `/v1/transcription/updates/${update.updateId}/claim`,
            { owner: this.owner },
          );
          this.currentReceiver(receiver);
          if (
            claimed.updateId !== update.updateId ||
            claimed.messageRecordId !== update.messageRecordId ||
            claimed.sourceId !== update.sourceId ||
            claimed.messageId !== update.messageId ||
            route(claimed.target) !== route(update.target) ||
            claimed.recordId !== update.recordId ||
            claimed.version !== update.version ||
            claimed.inputSha256 !== update.inputSha256 ||
            claimed.text !== update.text ||
            claimed.owner !== this.owner ||
            !Number.isSafeInteger(claimed.generation) ||
            claimed.generation! < 1
          )
            throw Error('转写领取结果已变化');
          let result: {
            status: 'applied' | 'blocked';
            reason?: 'record_missing' | 'user_modified' | 'scope_changed';
          };
          if (
            !same ||
            (journal.target.destination === 'liuhui' &&
              this.liuhui().scope !== journal.target.liuhuiScope)
          )
            result = { status: 'blocked', reason: 'scope_changed' };
          else if ((journal.transcriptionVersion || 0) >= update.version)
            result = { status: 'applied' };
          else if (!journal.bodyFingerprint)
            result = { status: 'blocked', reason: 'user_modified' };
          else
            result = await this.writer.appendTranscript({
              recordId: update.recordId,
              target: journal.target,
              sourceKey: key,
              updateId: update.updateId,
              version: update.version,
              inputSha256: update.inputSha256,
              text: update.text,
              expectedFingerprint: journal.bodyFingerprint,
            });
          this.currentReceiver(receiver);
          if (result.status === 'applied') {
            journal.transcriptionVersion = update.version;
            try {
              journal.bodyFingerprint = await this.writer.snapshotTranscript(
                update.recordId,
                journal.target,
                key,
              );
            } catch {
              journal.bodyFingerprint = undefined;
            }
            await this.storage.write(file, journal);
          }
          await receiver.request(`/v1/transcription/updates/${update.updateId}/ack`, {
            owner: this.owner,
            generation: claimed.generation,
            result: result.status,
            ...(result.reason ? { reason: result.reason } : {}),
          });
          counts[result.status]++;
        }
        cursor = page.nextCursor || undefined;
      } while (cursor && scanned < 500);
      return counts;
    } finally {
      this.patching = false;
    }
  }
  async copy(message: Message, target: Target, tags: string[], confirm: boolean) {
    if (!confirm || message.status !== 'saved') throw Error('再次保存会创建额外副本，请明确确认');
    if (this.connecting || this.copying) throw Error('正在切换连接或保存副本，请稍后重试');
    this.copying = true;
    const receiver = this.receiver;
    try {
      const file = await this.journalFile('copy', message.id, receiver);
      let pending = (await this.readJournal('copy', message.id, receiver)) as {
        copyId: string;
        target: Target;
        tags: string[];
        receiverIdentity?: string;
      } | null;
      if (!pending) {
        pending = {
          copyId: crypto.randomUUID(),
          target: structuredClone(target),
          tags: [...tags],
          receiverIdentity: this.identity(receiver),
        };
        await this.storage.write(file, pending);
      }
      this.currentReceiver(receiver);
      const copy = await receiver.request<Message>(
        `/v1/messages/${encodeURIComponent(message.id)}/copy`,
        { confirm: true, copyId: pending.copyId },
      );
      this.currentReceiver(receiver);
      const result = await this.save(copy, pending!.target, pending!.tags);
      if (result.confirmed) await this.storage.write(file, null);
      return result;
    } finally {
      this.copying = false;
    }
  }
  save(message: Message, target: Target, tags: string[]) {
    if (this.connecting) return Promise.reject(Error('正在切换连接，请稍后保存消息'));
    const active = this.busy.get(message.id);
    if (active) return active;
    const task = this.performSave(message, target, tags).finally(() =>
      this.busy.delete(message.id),
    );
    this.busy.set(message.id, task);
    return task;
  }
  private async performSave(message: Message, target: Target, tags: string[]) {
    if (this.stopped) throw Error('拾简已暂停，请重新打开后核对消息');
    const receiver = this.receiver;
    const ensureCurrent = () => {
      if (this.stopped) throw Error('拾简已暂停，消息仍待核对');
      if (
        this.config.url !== receiver.config.url ||
        this.config.token !== receiver.config.token ||
        this.config.workspaceId !== receiver.config.workspaceId ||
        this.config.instanceId !== receiver.config.instanceId
      )
        throw Error('服务连接已变化，请核对原有消息');
    };
    const info = await receiver.info();
    ensureCurrent();
    if (info.workspaceId !== receiver.config.workspaceId) throw Error('接收服务不属于当前工作空间');
    this.info = info;
    if (message.status === 'ignored') throw Error('请先恢复这条消息');
    if (message.status === 'saved' && message.receipt)
      throw Error('消息已有保存回执，请打开原文核对；另存需明确选择保存副本');
    const checkedTags = (value: unknown): string[] => {
      if (
        !Array.isArray(value) ||
        value.length > 50 ||
        value.some(
          (x) => typeof x !== 'string' || !x || x.length > 80 || /[\s#{}<>"\\\[\]]/.test(x),
        )
      )
        throw Error('标签不能含空格、#或特殊标记，最多50个');
      return [...value];
    };
    const validateMessage = (m: Message) => {
      if (
        typeof m.id !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(m.id) ||
        typeof m.sourceId !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(m.sourceId) ||
        typeof m.messageId !== 'string' ||
        !/^[a-zA-Z0-9_.:-]{1,256}$/.test(m.messageId) ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(
          m.createdAt,
        ) ||
        !Number.isFinite(new Date(m.createdAt).valueOf())
      )
        throw Error('消息来源或发生时间无效');
    };
    validateMessage(message);
    if (['queued', 'running'].includes(message.transcription?.status || ''))
      throw Error('语音仍在转写，完成后再保存。原始录音继续暂存。');
    tags = checkedTags(tags);
    if (!['native', 'liuhui'].includes(target.destination)) throw Error('请选择保存目的地');
    const key = await digest(JSON.stringify(['shijian-v1', message.sourceId, message.messageId]));
    const file = await this.journalFile('operation', message.id, receiver);
    let journal = (await this.readJournal('operation', message.id, receiver)) as Journal | null;
    ensureCurrent();
    if (journal && journal.key !== key) throw Error('本地恢复记录与来源不一致，已停止');
    // A cloud image must be staged before creating any native operation. Existing
    // journals/operations still take the recovery path, which probes native data first.
    if (
      info.capabilities?.mediaPrepare === true &&
      message.attachments.some((attachment) => attachment.status !== 'ready') &&
      !message.operation &&
      (!journal ||
        (!journal.attempted &&
          !journal.saved &&
          Array.isArray(journal.assets) &&
          journal.assets.length === 0))
    ) {
      if (message.type !== 'image')
        throw Error('此云服务暂不支持准备这类媒体，消息继续待处理；尚未开始创建笔记');
      if (info.capabilities.mediaDownload !== true)
        throw Error('接收服务尚未启用图片取回，消息继续待处理；尚未开始创建笔记');
      if (
        !message.attachments.every((attachment) => ['pending', 'ready'].includes(attachment.status))
      )
        throw Error('图片附件接收失败，请先重试接收；尚未开始创建笔记');
      // An explicit manual save is also allowed to stage one small image. This is
      // part of this save promise, with no nested save(), timer or automatic rule.
      const prepared = await this.prepareImage(message, receiver);
      ensureCurrent();
      validateMessage(prepared);
      if (
        (await digest(JSON.stringify(['shijian-v1', prepared.sourceId, prepared.messageId]))) !==
          key ||
        prepared.attachments.some((attachment) => attachment.status !== 'ready')
      )
        throw Error('图片尚未完整核验，消息继续待处理；尚未开始创建笔记');
      message = prepared;
    }
    let recoveryOnly = !journal && !!message.operation;
    const selected: Target = structuredClone(journal?.target || { ...target, tags });
    if (selected.destination === 'liuhui') {
      const cap = this.liuhui();
      if (!cap.available) throw Error(cap.reason);
      if (selected.liuhuiScope && selected.liuhuiScope !== cap.scope)
        throw Error('留晖保存位置已变化，请先核对原操作');
      if (journal && !selected.liuhuiScope) recoveryOnly = true;
      selected.liuhuiScope ||= cap.scope;
      if (
        message.attachments.length > 10 ||
        message.attachments.some((a) => a.size > 20 * 1024 * 1024)
      )
        throw Error('留晖每条最多10个附件，每个不超过20MB');
    } else await this.writer.validate(selected);
    const sameRoute = (a: Target, b: Target) =>
      a.destination === b.destination &&
      (a.destination === 'liuhui'
        ? a.liuhuiScope === b.liuhuiScope
        : a.notebook === b.notebook &&
          (a.rootId || '') === (b.rootId || '') &&
          (a.mode || 'document') === (b.mode || 'document'));
    if (message.operation) {
      const remote = structuredClone(message.operation.target);
      if (recoveryOnly && remote.destination === 'liuhui' && !remote.liuhuiScope)
        remote.liuhuiScope = selected.liuhuiScope;
      if (!sameRoute(remote, selected)) throw Error('此消息已确定其他保存位置，请在原工作空间核对');
    }
    if (!journal && !recoveryOnly) {
      journal = {
        recordId: newId(),
        operationId: crypto.randomUUID(),
        receiverIdentity: this.identity(receiver),
        key,
        target: selected,
        assets: [],
      };
      await this.storage.write(file, journal);
    }
    ensureCurrent();
    const claimed = await receiver.claim(message.id, {
      operationId: message.operation?.id || journal?.operationId || crypto.randomUUID(),
      recordId: message.operation?.recordId || journal?.recordId || newId(),
      target: selected,
      owner: this.owner,
    });
    ensureCurrent();
    validateMessage(claimed);
    if (
      claimed.id !== message.id ||
      claimed.sourceId !== message.sourceId ||
      claimed.messageId !== message.messageId
    )
      throw Error('接收服务返回了另一条消息，已停止');
    if (claimed.status === 'saved' && claimed.receipt) {
      if (
        !validId(claimed.receipt.recordId) ||
        claimed.receipt.destination !== selected.destination
      )
        throw Error('保存回执与本机目的地不一致');
      if (selected.destination !== 'native')
        throw Error('另一操作已完成留晖保存，请刷新后打开原文核对');
      const existing = await this.writer.find(claimed.receipt.recordId, selected, key);
      if (!existing) throw Error('原生保存回执尚未核验，请保留消息并核对原文');
      await this.writer.verifySaved(existing, claimed);
      return { recordId: claimed.receipt.recordId, confirmed: true };
    }
    const op = claimed.operation;
    if (!op || !validId(op.recordId)) throw Error('接收服务没有返回有效保存凭据');
    const frozen = structuredClone(op.target);
    if (recoveryOnly && frozen.destination === 'liuhui' && !frozen.liuhuiScope)
      frozen.liuhuiScope = selected.liuhuiScope;
    if (!sameRoute(frozen, selected)) throw Error('接收服务的保存位置与本机确认不一致，已停止');
    tags = checkedTags(frozen.tags || []);
    if (journal && journal.recordId !== op.recordId) {
      if (journal.attempted || journal.saved || journal.assets.length)
        throw Error('原生操作标识已变化，已停止');
      journal.recordId = op.recordId;
    }
    journal ||= {
      recordId: op.recordId,
      key,
      target: selected,
      assets: [],
      receiverIdentity: this.identity(receiver),
    };
    journal.operationId = op.id;
    journal.target = selected;
    if (!recoveryOnly) await this.storage.write(file, journal);
    try {
      ensureCurrent();
      // Recover a successful native write before touching expiring receiver media again.
      let saved: string | null = null;
      if (frozen.destination === 'native')
        saved =
          (await this.writer.find(op.recordId, frozen, key)) ||
          (await this.writer.findImported(frozen, key));
      if (saved) await this.writer.verifySaved(saved, claimed);
      if (!saved && frozen.destination === 'native' && (recoveryOnly || journal.saved))
        throw Error('未找到原有记录或本机恢复凭据，不会自动重新创建；请在原工作空间核对');
      if (!saved) {
        if (
          frozen.destination === 'liuhui' &&
          (recoveryOnly || journal.saved) &&
          !(await this.writer.exists(journal.actualRecordId || op.recordId))
        )
          throw Error('未找到原有留晖记录，不会自动重新创建；请恢复原工作空间凭据');
        for (let n = 0; n < claimed.attachments.length; n++) {
          ensureCurrent();
          const attachment = claimed.attachments[n];
          if (attachment.status !== 'ready' || !attachment.sha256)
            throw Error('附件尚未完整取得，请在附件恢复后重试');
          let asset = journal.assets[n];
          if (asset) {
            await this.writer.verifyAsset(asset.path, attachment.sha256);
          } else {
            const blob = await receiver.media(attachment.id);
            ensureCurrent();
            asset = await this.writer.upload(blob, attachment.name, attachment.sha256);
            ensureCurrent();
            journal.assets.push(asset);
            await this.storage.write(file, journal);
          }
        }
        const renewed = await receiver.claim(message.id, {
          operationId: op.id,
          recordId: op.recordId,
          target: frozen,
          owner: this.owner,
        });
        if (
          !renewed.operation ||
          renewed.operation.id !== op.id ||
          renewed.operation.recordId !== op.recordId ||
          !sameRoute(renewed.operation.target, frozen)
        )
          throw Error('保存操作已变化，请刷新核对');
        Object.assign(op, renewed.operation);
        ensureCurrent();
        journal.attempted = true;
        await this.storage.write(file, journal);
        ensureCurrent();
        if (frozen.destination === 'native')
          saved = await this.writer.save(claimed, frozen, op.recordId, key, journal.assets, tags);
        else {
          const bridge = this.plugins().find((x) => x.name === 'siyuan-plugin-liuhui');
          if (!bridge?.importExternalRecord || !this.liuhui().available)
            throw Error(this.liuhui().reason);
          const result = await bridge.importExternalRecord({
            protocol: 1,
            sourcePlugin: 'siyuan-plugin-shijian',
            sourceType: 'wechat',
            sourceId: claimed.sourceId,
            messageId: claimed.messageId,
            recordId: journal.saved ? journal.actualRecordId || op.recordId : op.recordId,
            expectedScope: frozen.liuhuiScope,
            occurredAt: claimed.createdAt,
            body: compose({ ...claimed, attachments: [] }, [], []),
            attachments: journal.assets,
            tags,
          });
          if (
            !['saved', 'duplicate'].includes(result.status) ||
            !result.recordId ||
            !/^\d{14}-[a-z0-9]{7}$/.test(result.recordId)
          )
            throw Error(result.error || '留晖保存结果尚未确认，请保留消息核对');
          saved = result.recordId;
        }
      }
      // A write already committed under the original connection finishes its receipt there.
      journal.saved = true;
      journal.actualRecordId = saved;
      journal.transcriptionVersion = Math.max(
        journal.transcriptionVersion || 0,
        op.contentVersion || 0,
      );
      if (claimed.type === 'voice' && !journal.bodyFingerprint) {
        try {
          journal.bodyFingerprint = await this.writer.snapshotTranscript(saved, frozen, key);
        } catch {
          /* Missing baseline prevents automatic patches. */
        }
      }
      await this.storage.write(file, journal);
      try {
        await receiver.ack(message.id, {
          operationId: op.id,
          recordId: saved,
          destination: frozen.destination,
          recovered: saved !== op.recordId,
          owner: this.owner,
          generation: (op as any).generation,
        });
        return { recordId: saved, confirmed: true };
      } catch {
        return { recordId: saved, confirmed: false };
      }
    } catch (error) {
      try {
        await receiver.request(`/v1/messages/${encodeURIComponent(message.id)}/failure`, {
          operationId: op.id,
          error: 'unknown_result',
          owner: this.owner,
          generation: (op as any).generation,
        });
      } catch {
        /* Keep original error, never clear operation. */
      }
      throw error;
    }
  }
  private currentReceiver(receiver: Receiver) {
    if (this.stopped) throw Error('拾简已暂停，媒体继续待处理');
    if (
      this.config.url !== receiver.config.url ||
      this.config.token !== receiver.config.token ||
      this.config.workspaceId !== receiver.config.workspaceId ||
      this.config.instanceId !== receiver.config.instanceId
    )
      throw Error('服务连接已变化，已停止原来的媒体处理');
  }
  private async prepareImage(message: Message, receiver: Receiver): Promise<Message> {
    const attachment = message.attachments.find((item) => item.status === 'pending');
    if (message.type !== 'image' || !attachment || !/^[a-f0-9]{64}$/.test(attachment.id))
      throw Error('图片准备标识无效，消息继续待处理');
    type Stage = {
      attachmentId: string;
      owner?: string;
      generation: number;
      stage: 'leased' | 'uploaded' | 'ready';
      maxBytes?: number;
      failureCode?: string;
    };
    const checkedStage = (value: unknown, expected?: number): Stage => {
      const stage = value as Partial<Stage> | null;
      if (
        !stage ||
        stage.attachmentId !== attachment.id ||
        !Number.isSafeInteger(stage.generation) ||
        stage.generation! < 1 ||
        stage.generation! > 999999999 ||
        (expected !== undefined && stage.generation !== expected) ||
        !['leased', 'uploaded', 'ready'].includes(stage.stage || '') ||
        (stage.owner !== undefined && stage.owner !== this.owner) ||
        (expected === undefined && stage.stage !== 'ready' && stage.owner !== this.owner) ||
        (stage.maxBytes !== undefined &&
          (!Number.isSafeInteger(stage.maxBytes) || stage.maxBytes < 1 || stage.maxBytes > 524288))
      )
        throw Error('接收服务的图片准备凭据不一致，已停止');
      return stage as Stage;
    };
    const endpoint = `/v1/media/${attachment.id}`;
    this.currentReceiver(receiver);
    let stage = checkedStage(await receiver.request(endpoint + '/prepare', { owner: this.owner }));
    this.currentReceiver(receiver);
    const generation = stage.generation;
    if (stage.stage === 'leased') {
      stage = checkedStage(
        await receiver.request(endpoint + '/transfer', { owner: this.owner, generation }),
        generation,
      );
      this.currentReceiver(receiver);
      // A completed upload can outlive its confirmation response. Only this explicit
      // transient code permits one fresh HTTP confirmation under the same lease.
      if (stage.stage === 'leased' && stage.failureCode === 'upload_confirmation_pending') {
        stage = checkedStage(
          await receiver.request(endpoint + '/transfer', { owner: this.owner, generation }),
          generation,
        );
        this.currentReceiver(receiver);
      }
      if (stage.stage !== 'uploaded' && stage.stage !== 'ready')
        throw Error('图片仍未上传完成，请在后续同步中重试');
    }
    if (stage.stage === 'uploaded') {
      stage = checkedStage(
        await receiver.request(endpoint + '/commit', { owner: this.owner, generation }),
        generation,
      );
      this.currentReceiver(receiver);
    }
    if (stage.stage !== 'ready') throw Error('图片尚未完整确认，消息继续待处理');
    const refreshed = await receiver.request<Message>(
      `/v1/messages/${encodeURIComponent(message.id)}`,
    );
    this.currentReceiver(receiver);
    const ready = refreshed.attachments?.find((item) => item.id === attachment.id);
    if (
      refreshed.id !== message.id ||
      refreshed.sourceId !== message.sourceId ||
      refreshed.messageId !== message.messageId ||
      !ready ||
      ready.status !== 'ready' ||
      !/^[a-f0-9]{64}$/.test(ready.sha256 || '') ||
      !Number.isSafeInteger(ready.size) ||
      ready.size < 1 ||
      ready.size > 524288 ||
      !['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(ready.mime)
    )
      throw Error('图片准备后的消息或附件未核验，继续待处理');
    return refreshed;
  }
  start() {
    this.stopped = false;
    this.syncCursor = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.background || !this.config.rules.some((r) => r.automatic && r.target)) return;
    this.timer = setTimeout(() => void this.sync(), 100);
  }
  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }
  private async sync() {
    if (this.stopped || this.syncing || this.connecting) return;
    this.syncing = true;
    try {
      const receiver = this.receiver;
      const info = await receiver.info();
      this.currentReceiver(receiver);
      if (info.workspaceId !== receiver.config.workspaceId)
        throw Error('接收服务不属于当前工作空间');
      this.info = info;
      const stagedMedia = info.capabilities?.mediaPrepare === true;
      let mediaJobs = 0;
      let cursor: string | undefined = this.syncCursor;
      let processed = 0;
      do {
        const p = await receiver.list({ status: 'pending', cursor, limit: 50 });
        this.currentReceiver(receiver);
        for (const message of p.items) {
          this.currentReceiver(receiver);
          processed++;
          const rule = this.config.rules.find((r) => r.sourceId === message.sourceId);
          if (rule?.automatic && rule.target) {
            if (['queued', 'running'].includes(message.transcription?.status || '')) continue;
            try {
              let ready = message;
              if (stagedMedia && message.attachments.some((item) => item.status !== 'ready')) {
                const journal = await this.readJournal('operation', message.id, receiver);
                this.currentReceiver(receiver);
                // A committed note can outlive temporary media. Let save recover it first.
                if (
                  !message.operation &&
                  (!journal ||
                    (!journal.attempted &&
                      !journal.saved &&
                      Array.isArray(journal.assets) &&
                      journal.assets.length === 0))
                ) {
                  if (
                    message.type !== 'image' ||
                    !message.attachments.some((item) => item.status === 'pending') ||
                    info.capabilities?.mediaDownload !== true ||
                    mediaJobs >= 1
                  )
                    continue;
                  mediaJobs++;
                  ready = await this.prepareImage(message, receiver);
                  if (ready.attachments.some((item) => item.status !== 'ready')) continue;
                }
              }
              this.currentReceiver(receiver);
              await this.save(ready, rule.target, []);
            } catch {
              // Preparation errors do not create native operations or unknown-result failures.
              // The existing save/recovery path owns failures only after it has claimed a write.
            }
          }
        }
        cursor = p.nextCursor || undefined;
      } while (cursor && processed < 500 && !this.stopped);
      this.syncCursor = cursor;
      if (info.capabilities?.transcriptionUpdates) await this.processTranscriptUpdates(receiver);
      this.backoff = 0;
      window.dispatchEvent(new Event('sj-refresh'));
    } catch {
      this.backoff = Math.min(3600, this.backoff ? this.backoff * 2 : 60);
    } finally {
      this.syncing = false;
      if (!this.stopped && this.config.rules.some((r) => r.automatic && r.target))
        this.timer = setTimeout(
          () => void this.sync(),
          Math.max(this.backoff, this.config.interval || 60) * 1000,
        );
    }
  }
}
