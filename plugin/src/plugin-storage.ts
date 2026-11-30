// Adapted from Liuhui checked native JSON storage (MIT); no runtime plugin dependency.
/** Checked access to this plugin's native JSON storage. No body cache or filesystem writes. */
export class PluginStorage {
  private name: string;
  private writable: () => boolean;
  private transport: typeof fetch;
  private timeoutMs: number;
  constructor(
    name: string,
    writable: () => boolean,
    transport: typeof fetch = fetch,
    timeoutMs = 15000,
  ) {
    if (!/^[a-z0-9-]+$/.test(name)) throw Error('插件存储名称无效');
    this.name = name;
    this.writable = writable;
    this.transport = transport;
    this.timeoutMs = timeoutMs;
  }
  private path(file: string) {
    if (!/^[a-zA-Z0-9_.-]+\.json$/.test(file) || file.includes('..'))
      throw Error('插件存储文件名无效');
    return `/data/storage/petal/${this.name}/${file}`;
  }
  private async send<T>(path: string, body: BodyInit, consume: (response: Response) => Promise<T>) {
    const controller = new AbortController(),
      timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await consume(
        await this.transport(path, { method: 'POST', body, signal: controller.signal }),
      );
    } catch (e) {
      if (controller.signal.aborted)
        throw Error('保存或读取超时，结果尚未确认，请保留当前内容后重试');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
  async read<T = any>(file: string): Promise<T | null> {
    return this.send(
      '/api/file/getFile',
      JSON.stringify({ path: this.path(file) }),
      async (response) => {
        if (response.status === 404) return null;
        if (!response.ok) throw Error('无法读取拾简配置，请稍后重试');
        const value = await response.json();
        if (value?.code === 404 && 'msg' in value) return null;
        if (value && typeof value.code === 'number' && 'msg' in value)
          throw Error(value.msg || '思源未能读取配置');
        return value as T;
      },
    );
  }
  async write(file: string, value: unknown) {
    if (!this.writable()) throw Error('当前为只读模式或插件已关闭，无法保存设置');
    const data = new FormData();
    data.append('path', this.path(file));
    data.append('isDir', 'false');
    data.append('file', new Blob([JSON.stringify(value)], { type: 'application/json' }), file);
    return this.send('/api/file/putFile', data, async (response) => {
      if (!response.ok) throw Error('拾简配置保存失败，请保留当前内容后重试');
      const result = await response.json();
      if (result?.code !== 0) throw Error(result?.msg || '思源未确认配置保存成功');
    });
  }
}
