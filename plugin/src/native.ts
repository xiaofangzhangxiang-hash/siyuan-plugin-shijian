import type { Message, Target, NativeNode } from './types.ts';
import { checkedMedia, mediaName } from './media.ts';
export type API = <T = any>(path: string, data: unknown) => Promise<T>;
export const api: API = async (path, data) => {
  const c = new AbortController(),
    t = setTimeout(() => c.abort(), 20000);
  try {
    const r = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      signal: c.signal,
    });
    if (!r.ok) throw Error(`思源操作失败（${r.status}）`);
    const v = await r.json();
    if (v.code !== 0) {
      const e = new Error(v.msg || '思源未能完成操作') as Error & { kernelCode?: number };
      e.kernelCode = v.code;
      throw e;
    }
    return v.data;
  } finally {
    clearTimeout(t);
  }
};
export const validId = (id: string) => /^\d{14}-[a-z0-9]{7}$/.test(id);
const isMissing = (e: unknown, id: string) => {
  const v = e as Error & { kernelCode?: number };
  return (
    v.kernelCode === -1 &&
    (v.message === 'block not found' ||
      v.message === `Content block with id [${id}] not found` ||
      v.message === `未找到 ID 为 [${id}] 的内容块`)
  );
};
export async function digest(value: string | ArrayBuffer): Promise<string> {
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest(
        'SHA-256',
        typeof value === 'string' ? new TextEncoder().encode(value) : value,
      ),
    ),
    (n) => n.toString(16).padStart(2, '0'),
  ).join('');
}
export function newId() {
  const d = new Date(),
    p = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-` +
    Array.from(
      crypto.getRandomValues(new Uint8Array(7)),
      (n) => 'abcdefghijklmnopqrstuvwxyz0123456789'[n % 36],
    ).join('')
  );
}
const attr = (s: string) =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
const literal = (s: string) => s.replace(/[\\`*_{}\[\]<>#!|]/g, '\\$&').replace(/\r/g, '');
export const safeURL = (s: string) => {
  try {
    const u = new URL(s);
    return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password ? u.href : '';
  } catch {
    return '';
  }
};
export interface Asset {
  path: string;
  name: string;
  mime: string;
  sha256: string;
}
export function compose(message: Message, assets: Asset[], tags: string[]) {
  const title = literal((message.title || message.text.slice(0, 32) || '微信收集').slice(0, 150));
  const pieces = [
    message.type === 'text' ? '' : title,
    literal(message.text || ''),
    message.description ? literal(message.description) : '',
    message.url && safeURL(message.url) ? `[原始链接](<${safeURL(message.url)}>)` : '',
  ];
  for (const a of assets) {
    const link = `[${literal(a.name)}](<${a.path}>)`;
    pieces.push(
      a.mime.startsWith('image/')
        ? '!' + link
        : a.mime.startsWith('audio/') && a.mime !== 'audio/amr'
          ? `<audio controls="controls" src="${a.path}"></audio>`
          : a.mime.startsWith('video/')
            ? `<video controls="controls" src="${a.path}"></video>`
            : link,
    );
  }
  if (tags.length) pieces.push(tags.map((t) => '#' + t + '#').join(' '));
  return pieces.filter(Boolean).join('\n\n');
}
export interface TranscriptInput {
  recordId: string;
  target: Target;
  sourceKey: string;
  updateId: string;
  version: number;
  inputSha256: string;
  text: string;
  expectedFingerprint: string;
}
export type TranscriptResult = {
  status: 'applied' | 'blocked';
  reason?: 'record_missing' | 'user_modified' | 'scope_changed';
};
class TranscriptBlocked extends Error {
  readonly reason: NonNullable<TranscriptResult['reason']>;
  constructor(reason: NonNullable<TranscriptResult['reason']>) {
    super(reason);
    this.reason = reason;
  }
}
const transcriptLocks = new Map<string, Promise<unknown>>();
const shaValid = (value: string) => /^[a-f0-9]{64}$/.test(value);
/** Strip native IAL, preserving code and all other body bytes, including blank lines. */
function transcriptBody(markdown: string): string {
  let fence = '',
    fenceSize = 0,
    ticks = 0;
  return markdown
    .split('\n')
    .map((line) => {
      const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (fence) {
        if (
          marker &&
          marker[1]![0] === fence &&
          marker[1]!.length >= fenceSize &&
          /^ {0,3}(?:`+|~+)\s*$/.test(line)
        )
          fence = '';
        return line;
      }
      if (!ticks && marker) {
        fence = marker[1]![0]!;
        fenceSize = marker[1]!.length;
        return line;
      }
      if (!ticks && /^(?: {4}|\t)/.test(line)) return line;
      let out = '';
      for (let pos = 0; pos < line.length;) {
        if (line[pos] === '\\' && pos + 1 < line.length) {
          out += line.slice(pos, pos + 2);
          pos += 2;
          continue;
        }
        if (line[pos] === '`') {
          const run = line.slice(pos).match(/^`+/)![0];
          if (!ticks) ticks = run.length;
          else if (ticks === run.length) ticks = 0;
          out += run;
          pos += run.length;
          continue;
        }
        if (!ticks && line.startsWith('{:', pos)) {
          const ial = line.slice(pos).match(/^\{:\s+(?:[\w-]+="[^"]*"\s*)+\}/);
          if (ial) {
            pos += ial[0].length;
            continue;
          }
        }
        out += line[pos++];
      }
      return out;
    })
    .join('\n');
}
export class NativeWriter {
  readonly call: API;
  constructor(call: API = api) {
    this.call = async <T>(path: string, data: unknown) => {
      for (let n = 0; ; n++) {
        try {
          return await call<T>(path, data);
        } catch (e) {
          if (
            (e as { kernelCode?: number }).kernelCode !== 3 ||
            n >= 6 ||
            !/(getBlockInfo|getBlockAttrs|getHPathByID|query\/sql)$/.test(path)
          )
            throw e;
          await new Promise((r) => setTimeout(r, Math.min(2000, 100 * 2 ** n)));
        }
      }
    };
  }
  private async transcriptScope(recordId: string, target: Target, key: string): Promise<any> {
    if (!validId(recordId) || !shaValid(key)) throw Error('转写记录或来源标识无效');
    let notebook = target.notebook,
      rootId = target.rootId;
    if (target.destination === 'liuhui') {
      const scope = target.liuhuiScope?.split(':');
      if (!scope || scope.length !== 2 || !scope.every(validId))
        throw new TranscriptBlocked('scope_changed');
      [notebook, rootId] = scope;
    } else if (
      target.destination !== 'native' ||
      !notebook ||
      !validId(notebook) ||
      (rootId && !validId(rootId))
    )
      throw new TranscriptBlocked('scope_changed');
    let parent: any;
    if (rootId) {
      try {
        parent = await this.call('/api/block/getBlockInfo', { id: rootId });
      } catch (cause) {
        if (isMissing(cause, rootId)) throw new TranscriptBlocked('scope_changed');
        throw cause;
      }
      if (
        !parent ||
        parent.box !== notebook ||
        parent.rootID !== rootId ||
        (target.destination === 'native' && target.path && target.path !== parent.path)
      )
        throw new TranscriptBlocked('scope_changed');
    }
    let info: any;
    try {
      info = await this.call('/api/block/getBlockInfo', { id: recordId });
    } catch (cause) {
      if (isMissing(cause, recordId)) throw new TranscriptBlocked('record_missing');
      throw cause;
    }
    if (!info) throw new TranscriptBlocked('record_missing');
    if (
      info.box !== notebook ||
      (parent &&
        info.path !== parent.path &&
        !info.path.startsWith(parent.path.replace(/\.sy$/, '') + '/'))
    )
      throw new TranscriptBlocked('scope_changed');
    const attrs = await this.call('/api/attr/getBlockAttrs', { id: recordId });
    const matches =
      target.destination === 'liuhui'
        ? attrs['custom-liuhui'] === 'memo' &&
          attrs['custom-liuhui-source'] === 'wechat' &&
          attrs['custom-liuhui-import-key'] === key
        : attrs['custom-shijian-key'] === key;
    if (!matches) throw new TranscriptBlocked('scope_changed');
    return info;
  }
  async snapshotTranscript(recordId: string, target: Target, sourceKey: string): Promise<string> {
    await this.transcriptScope(recordId, target, sourceKey);
    const native = await this.call<{ kramdown: string }>('/api/block/getBlockKramdown', {
      id: recordId,
    });
    if (typeof native?.kramdown !== 'string') throw Error('原生正文回读无效');
    return digest(transcriptBody(native.kramdown));
  }
  private async transcriptChild(
    input: TranscriptInput,
    childId: string,
    parent: any,
  ): Promise<boolean> {
    let info: any;
    try {
      info = await this.call('/api/block/getBlockInfo', { id: childId });
    } catch (cause) {
      if (isMissing(cause, childId)) return false;
      throw cause;
    }
    if (!info) return false;
    if (info.box !== parent.box || info.path !== parent.path || info.rootID !== parent.rootID)
      throw new TranscriptBlocked('scope_changed');
    const children = await this.call<{ id: string }[]>('/api/block/getChildBlocks', {
      id: input.recordId,
    });
    if (!Array.isArray(children) || !children.some((child) => child.id === childId))
      throw new TranscriptBlocked('scope_changed');
    const attrs = await this.call('/api/attr/getBlockAttrs', { id: childId });
    if (
      attrs['custom-shijian-transcript-update'] !== input.updateId ||
      attrs['custom-shijian-transcript-source'] !== input.sourceKey ||
      attrs['custom-shijian-transcript-parent'] !== input.recordId ||
      attrs['custom-shijian-transcript-version'] !== String(input.version) ||
      attrs['custom-shijian-transcript-input'] !== input.inputSha256
    )
      throw new TranscriptBlocked('scope_changed');
    return true;
  }
  async appendTranscript(input: TranscriptInput): Promise<TranscriptResult> {
    if (
      !validId(input.recordId) ||
      !shaValid(input.sourceKey) ||
      !shaValid(input.updateId) ||
      !shaValid(input.inputSha256) ||
      !shaValid(input.expectedFingerprint) ||
      !Number.isSafeInteger(input.version) ||
      input.version < 1 ||
      typeof input.text !== 'string' ||
      !input.text.trim() ||
      input.text.length > 100000
    )
      throw Error('转写输入无效');
    const prior = transcriptLocks.get(input.recordId) || Promise.resolve();
    const next = prior
      .catch(() => undefined)
      .then(async (): Promise<TranscriptResult> => {
        try {
          const parent = await this.transcriptScope(input.recordId, input.target, input.sourceKey);
          const childId = input.recordId.slice(0, 15) + input.updateId.slice(0, 7);
          if (await this.transcriptChild(input, childId, parent)) return { status: 'applied' };
          if (
            (await this.snapshotTranscript(input.recordId, input.target, input.sourceKey)) !==
            input.expectedFingerprint
          )
            return { status: 'blocked', reason: 'user_modified' };
          // No native cross-device compare-and-append exists; recheck ownership before append.
          await this.transcriptScope(input.recordId, input.target, input.sourceKey);
          const attrs = {
            id: childId,
            'custom-shijian-transcript-update': input.updateId,
            'custom-shijian-transcript-source': input.sourceKey,
            'custom-shijian-transcript-parent': input.recordId,
            'custom-shijian-transcript-version': String(input.version),
            'custom-shijian-transcript-input': input.inputSha256,
          };
          let failure: unknown;
          try {
            await this.call('/api/block/appendBlock', {
              parentID: input.recordId,
              dataType: 'markdown',
              data: `{{{row\n${literal(input.text)}\n}}}\n{: ${Object.entries(attrs)
                .map(([key, value]) => `${key}="${attr(value)}"`)
                .join(' ')} }`,
            });
          } catch (cause) {
            failure = cause;
          }
          const current = await this.transcriptScope(input.recordId, input.target, input.sourceKey);
          if (await this.transcriptChild(input, childId, current)) return { status: 'applied' };
          if (failure) throw failure;
          throw Error('转写提交结果尚未确认，请保留原记录并稍后重试');
        } catch (cause) {
          if (cause instanceof TranscriptBlocked)
            return { status: 'blocked', reason: cause.reason };
          throw cause;
        }
      });
    transcriptLocks.set(input.recordId, next);
    try {
      return await next;
    } finally {
      if (transcriptLocks.get(input.recordId) === next) transcriptLocks.delete(input.recordId);
    }
  }
  async notebooks(): Promise<NativeNode[]> {
    const r = await this.call('/api/notebook/lsNotebooks', {});
    return r.notebooks
      .filter((x: any) => !x.closed)
      .map((x: any) => ({ id: x.id, notebook: x.id, name: x.name, path: '/' }));
  }
  async children(node: NativeNode): Promise<NativeNode[]> {
    const r = await this.call('/api/filetree/listDocsByPath', {
      notebook: node.notebook,
      path: node.path,
    });
    return r.files.map((x: any) => ({
      id: x.id,
      name: x.name.replace(/\.sy$/, ''),
      notebook: node.notebook,
      path: x.path,
    }));
  }
  async validate(target: Target) {
    if (target.destination !== 'native' || !target.notebook || !validId(target.notebook))
      throw Error('请选择普通笔记保存位置');
    const books = await this.notebooks();
    if (!books.some((x) => x.id === target.notebook)) throw Error('保存笔记本已关闭或不可用');
    if (target.rootId) {
      if (!validId(target.rootId)) throw Error('保存位置无效');
      const info = await this.call('/api/block/getBlockInfo', { id: target.rootId });
      if (info.box !== target.notebook || info.rootID !== target.rootId)
        throw Error('保存位置不在所选笔记本中');
      if (target.path && target.path !== info.path) throw Error('保存位置已移动，请重新选择');
    } else if (target.mode === 'append') throw Error('追加保存必须选择具体文档');
  }
  async exists(recordId: string): Promise<boolean> {
    if (!validId(recordId)) throw Error('原生标识无效');
    try {
      const info = await this.call('/api/block/getBlockInfo', { id: recordId });
      return info != null;
    } catch (error) {
      if (isMissing(error, recordId)) return false;
      throw error;
    }
  }
  async find(recordId: string, target: Target, key: string): Promise<string | null> {
    if (!validId(recordId)) throw Error('保存记录标识无效');
    let info: any;
    try {
      info = await this.call('/api/block/getBlockInfo', { id: recordId });
    } catch (e) {
      if (isMissing(e, recordId)) return null;
      throw e;
    }
    if (info.box !== target.notebook) throw Error('已有保存结果不在所选笔记本，已停止');
    if (target.rootId) {
      const parent = await this.call('/api/block/getBlockInfo', { id: target.rootId });
      if (
        info.path !== parent.path &&
        !info.path.startsWith(parent.path.replace(/\.sy$/, '') + '/')
      )
        throw Error('已有保存结果超出所选位置');
    }
    const attrs = await this.call('/api/attr/getBlockAttrs', { id: recordId });
    if (attrs['custom-shijian-key'] !== key) throw Error('记录标识已被其他内容使用，请核对原文');
    return recordId;
  }
  async findImported(target: Target, key: string): Promise<string | null> {
    const text = (v: string) => "'" + v.replaceAll("'", "''") + "'";
    if (!/^[a-f0-9]{64}$/.test(key)) throw Error('来源标识无效');
    let scope = `b.box=${text(target.notebook || '')}`;
    if (target.rootId) {
      const root = await this.call('/api/block/getBlockInfo', { id: target.rootId });
      if (root.box !== target.notebook) throw Error('保存范围已变化');
      const dir = root.path.replace(/\.sy$/, '');
      scope += ` AND (b.path=${text(root.path)} OR b.path LIKE ${text(dir + '/%')})`;
    }
    const rows = await this.call('/api/query/sql', {
      stmt: `SELECT b.id FROM blocks b JOIN attributes a ON a.block_id=b.id WHERE ${scope} AND a.name='custom-shijian-key' AND a.value=${text(key)}`,
    });
    if (rows.length > 1) throw Error('发现重复来源记录，请先核对原文');
    if (!rows.length) return null;
    return this.find(rows[0].id, target, key);
  }
  async verifySaved(recordId: string, message: Message) {
    const attrs = await this.call('/api/attr/getBlockAttrs', { id: recordId });
    let assets: Asset[];
    try {
      assets = JSON.parse(attrs['custom-shijian-assets'] || '[]');
      if (!Array.isArray(assets)) throw Error();
    } catch {
      throw Error('原生附件凭据无效，收录状态保持待核对');
    }
    if (assets.length !== message.attachments.length)
      throw Error('原生附件不完整，收录状态保持待核对');
    for (let n = 0; n < assets.length; n++) {
      if (!message.attachments[n].sha256 || assets[n].sha256 !== message.attachments[n].sha256)
        throw Error('原生附件与来源校验不一致');
      await this.verifyAsset(assets[n].path, assets[n].sha256);
    }
  }
  async save(
    message: Message,
    target: Target,
    recordId: string,
    key: string,
    assets: Asset[],
    tags: string[],
  ) {
    await this.validate(target);
    const existing =
      (await this.find(recordId, target, key)) || (await this.findImported(target, key));
    if (existing) {
      await this.verifySaved(existing, message);
      return existing;
    }
    const body = compose(message, assets, tags);
    const wrapped = `{{{row\n${body}\n}}}\n{: id="${recordId}" custom-shijian-key="${key}" custom-shijian-source="${attr(message.sourceId)}" custom-shijian-created="${attr(message.createdAt)}" custom-shijian-assets="${attr(JSON.stringify(assets))}"}`;
    try {
      if (target.mode === 'append') {
        await this.call('/api/block/appendBlock', {
          parentID: target.rootId,
          dataType: 'markdown',
          data: wrapped,
        });
      } else {
        const date = message.createdAt.slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Error('消息日期无效');
        let parent = target.rootId;
        let parentHPath = parent
          ? await this.call<string>('/api/filetree/getHPathByID', { id: parent })
          : '';
        // Native createDocWithMd accepts an explicit id. The body record has its own fixed id.
        if (target.mode === 'daily') {
          const dayId =
            date.replaceAll('-', '') +
            '000000-' +
            (await digest(`day:${target.notebook}:${parent || '/'}:${date}`)).slice(0, 7);
          try {
            const i = await this.call('/api/block/getBlockInfo', { id: dayId });
            if (
              i.box !== target.notebook ||
              (target.rootId &&
                !i.path.startsWith(
                  (await this.call('/api/block/getBlockInfo', { id: target.rootId })).path.replace(
                    /\.sy$/,
                    '',
                  ) + '/',
                ))
            )
              throw Error('日期目录冲突');
            parent = dayId;
          } catch (e) {
            if ((e as Error).message === '日期目录冲突' || !isMissing(e, dayId)) throw e;
            await this.call('/api/filetree/createDocWithMd', {
              notebook: target.notebook,
              parentID: parent || '',
              path: parentHPath + '/' + date,
              markdown: '',
              id: dayId,
            });
            parent = dayId;
          }
          parentHPath = await this.call<string>('/api/filetree/getHPathByID', { id: parent });
        }
        const docId = recordId.slice(0, 15) + (await digest('document:' + key)).slice(0, 7);
        const title =
          (message.title || message.text || '微信收集')
            .replace(/[\\/\n\r<>:*?"|]/g, ' ')
            .trim()
            .slice(0, 60) || '微信收集';
        await this.call('/api/filetree/createDocWithMd', {
          notebook: target.notebook,
          parentID: parent || '',
          path: `${parentHPath}/${title} · ${recordId.slice(-7)}`,
          markdown: wrapped,
          id: docId,
        });
      }
    } catch {
      const found = await this.find(recordId, target, key);
      if (found) {
        await this.verifySaved(found, message);
        return found;
      }
      throw Error('保存结果未知，请保留消息并核对原有记录；不要再次新建');
    }
    const found = await this.find(recordId, target, key);
    if (!found) throw Error('笔记已提交，尚未能回读核验，请稍后核对');
    await this.verifySaved(found, message);
    return found;
  }
  async upload(blob: Blob, name: string, expected: string): Promise<Asset> {
    const bytes = await blob.arrayBuffer();
    const media = checkedMedia(new Uint8Array(bytes), blob.type);
    const hash = await digest(bytes);
    if (hash !== expected) throw Error('附件校验失败，请重新下载');
    const safeName = mediaName(name, media.mime);
    const form = new FormData();
    form.append('assetsDirPath', '/assets/');
    form.append(
      'file[]',
      new File([blob], `shijian-${hash}${media.extension}`, { type: media.mime }),
    );
    const response = await fetch('/api/asset/upload', {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(30000),
    });
    const result = await response.json();
    if (result.code !== 0 || result.data?.errFiles?.length) throw Error('思源附件上传失败');
    const path = Object.values(result.data?.succMap || {})[0];
    if (typeof path !== 'string' || !/^assets\/[\w\p{L} .()-]+$/u.test(path) || path.includes('..'))
      throw Error('思源未返回有效附件路径');
    await this.verifyAsset(path, hash);
    return { path, name: safeName, mime: blob.type, sha256: hash };
  }
  async verifyAsset(path: string, hash: string) {
    if (!/^assets\/[\w\p{L} .()-]+$/u.test(path) || path.includes('..'))
      throw Error('附件路径无效');
    const r = await fetch('/' + path, { signal: AbortSignal.timeout(30000) });
    if (!r.ok || (await digest(await r.arrayBuffer())) !== hash)
      throw Error('原生附件尚未核验成功');
  }
}
