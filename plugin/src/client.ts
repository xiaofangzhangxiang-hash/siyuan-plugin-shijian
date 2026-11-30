import type { Config, Info, Message, Page, Query } from './types.ts';
export class Receiver {
  readonly config: Config;
  constructor(config: Config) {
    this.config = { ...config };
  }
  async request<T>(path: string, data?: unknown, adminToken?: string): Promise<T> {
    const url = new URL(this.config.url);
    if (
      url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    )
      throw Error('接收服务必须使用 HTTPS（本机隔离测试除外）');
    if (url.username || url.password || url.search || url.hash)
      throw Error('服务地址不能包含账号、查询参数或片段');
    const controller = new AbortController(),
      timer = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(this.config.url.replace(/\/$/, '') + path, {
        method: data === undefined ? 'GET' : 'POST',
        headers: {
          Authorization: `Bearer ${adminToken || this.config.token}`,
          'X-Workspace-ID': this.config.workspaceId,
          ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: data === undefined ? undefined : JSON.stringify(data),
        signal: controller.signal,
        redirect: 'error',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
      if (!response.ok) {
        // Never echo arbitrary server text: it can contain credentials or private callback content.
        const messages: Record<number, string> = {
          401: '访问密钥失效，请检查接收服务连接',
          403: '此工作空间未获准使用该队列',
          409: '消息正在其他设备处理，或保存位置已冻结，请刷新核对',
          413: '内容超过接收服务限额',
          429: '操作过于频繁，请稍后重试',
        };
        throw Error(messages[response.status] || `接收服务请求失败（${response.status}）`);
      }
      return (await response.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  }
  async info() {
    const info = await this.request<Info>('/v1/info');
    if (info.protocol !== 1) throw Error('接收服务协议版本不兼容');
    if (this.config.instanceId && info.instanceId !== this.config.instanceId)
      throw Error('接收服务身份已变化，请在设置中重新确认连接');
    return info;
  }
  list(query: Query) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query))
      if (v !== undefined && v !== '') params.set(k, String(v));
    return this.request<Page>('/v1/messages?' + params);
  }
  claim(id: string, data: unknown) {
    return this.request<Message>(`/v1/messages/${encodeURIComponent(id)}/claim`, data);
  }
  ack(id: string, data: unknown) {
    return this.request(`/v1/messages/${encodeURIComponent(id)}/ack`, data);
  }
  async media(id: string): Promise<Blob> {
    await this.info();
    const c = new AbortController(),
      t = setTimeout(() => c.abort(), 30000);
    try {
      const r = await fetch(
        this.config.url.replace(/\/$/, '') + '/v1/media/' + encodeURIComponent(id),
        {
          headers: {
            Authorization: `Bearer ${this.config.token}`,
            'X-Workspace-ID': this.config.workspaceId,
          },
          credentials: 'omit',
          redirect: 'error',
          signal: c.signal,
          referrerPolicy: 'no-referrer',
        },
      );
      if (!r.ok) throw Error('附件下载失败，请稍后重试');
      const length = Number(r.headers.get('content-length'));
      if (length > 30 * 1024 * 1024) throw Error('附件超出30MB限额');
      const reader = r.body?.getReader();
      if (!reader) throw Error('附件没有返回内容');
      let size = 0;
      const chunks: Uint8Array[] = [];
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 30 * 1024 * 1024) {
          await reader.cancel();
          throw Error('附件超出30MB限额');
        }
        chunks.push(value);
      }
      return new Blob(chunks as BlobPart[], {
        type: r.headers.get('content-type') || 'application/octet-stream',
      });
    } finally {
      clearTimeout(t);
    }
  }
}
