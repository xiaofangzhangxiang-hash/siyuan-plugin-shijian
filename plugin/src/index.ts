import { Plugin, Setting, openTab, openMobileFileById, getFrontend, showMessage } from 'siyuan';
import { mount, unmount } from 'svelte';
import App from './App.svelte';
import Settings from './Settings.svelte';
import { Inbox } from './core';
import { PluginStorage } from './plugin-storage';
import type { Config } from './types';
import './style.css';
export default class Shijian extends Plugin {
  private inbox!: Inbox;
  private views = new Map<HTMLElement, ReturnType<typeof mount>>();
  private settingView: ReturnType<typeof mount> | undefined;
  private writes: Promise<void> = Promise.resolve();
  private closed = false;
  private disk!: PluginStorage;
  private settingsOnly = false;
  private channel: BroadcastChannel | undefined;
  private onFocus = () => void this.reloadConfig();
  private async reloadConfig() {
    if (this.closed || !this.inbox) return;
    try {
      await this.writes.catch(() => {});
      const stored = await this.disk.read<Config>('config.json');
      if (this.closed) return;
      if (!stored?.workspaceId) throw Error('请重新打开拾简设置核对连接');
      Object.assign(this.inbox.config, stored);
      this.inbox.info = null;
      if (stored.url && stored.token) this.inbox.start();
      else this.inbox.stop();
      window.dispatchEvent(new Event('sj-refresh'));
    } catch (error) {
      this.inbox.stop();
      Object.assign(this.inbox.config, { url: '', token: '' });
      this.inbox.info = null;
      if (!this.closed) {
        showMessage(error instanceof Error ? error.message : '拾简配置尚未核验');
        window.dispatchEvent(new Event('sj-refresh'));
      }
    }
  }
  async onload() {
    this.settingsOnly = document.body.classList.contains('body--settings');
    this.disk = new PluginStorage(
      this.name,
      () => !this.closed && !window.siyuan.config?.readonly && !window.siyuan.isPublish,
    );
    const stored = await this.disk.read<Config>('config.json');
    if (this.closed) return;
    const config: Config = {
      version: 1,
      url: '',
      token: '',
      workspaceId: crypto.randomUUID(),
      rules: [],
      interval: 60,
      ...stored,
    };
    if (!stored?.workspaceId) await this.disk.write('config.json', config);
    if (this.closed) return;
    const plugin = this;
    this.inbox = new Inbox(
      config,
      {
        read: async (key) => {
          await this.writes.catch(() => {});
          return this.disk.read(key);
        },
        write: async (key, value) => {
          if (this.closed || window.siyuan.config?.readonly || window.siyuan.isPublish)
            throw Error('当前思源处于只读状态');
          const operation = this.writes
            .catch(() => {})
            .then(() => this.disk.write(key, value))
            .then(() => {
              if (key === 'config.json' && !this.closed)
                this.channel?.postMessage({ type: 'config' });
            });
          this.writes = operation;
          await operation;
        },
      },
      () => this.app.plugins as any,
      () => void this.openSetting(),
      (id) => this.openNative(id),
      undefined,
      !this.settingsOnly,
    );
    if (typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel('shijian-config');
      this.channel.onmessage = this.onFocus;
    }
    window.addEventListener('focus', this.onFocus);
    this.setting = new Setting({
      width: 'min(880px,94vw)',
      height: '85vh',
      destroyCallback: () => {
        if (this.settingView) {
          void unmount(this.settingView);
          this.settingView = undefined;
        }
      },
    });
    this.setting.addItem({
      title: '',
      direction: 'row',
      createActionElement: () => {
        const el = document.createElement('div');
        this.settingView = mount(Settings, { target: el, props: { services: this.inbox } });
        return el;
      },
    });
    if (this.settingsOnly) return;
    this.addIcons(
      '<symbol id="iconShijian" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M7 3h9v12H7zM4 7v11h11M3 15v6h18v-6M11 7h3M11 10h3"/></g></symbol>',
    );
    this.addTab({
      type: 'inbox',
      init() {
        plugin.attach(this.element as HTMLElement);
      },
      destroy() {
        const el = this.element as HTMLElement;
        const view = plugin.views.get(el);
        if (view) void unmount(view);
        plugin.views.delete(el);
      },
    });
    this.addTopBar({
      icon: 'iconShijian',
      title: '拾简',
      position: 'right',
      callback: () => this.openInbox(),
    });
    this.addCommand({ langKey: 'openInbox', callback: () => this.openInbox() });
    if (config.url && config.token) {
      this.inbox.start();
      void this.inbox.refresh().catch(() => {});
    }
  }
  private attach(el: HTMLElement) {
    if (this.views.has(el)) return;
    this.views.set(el, mount(App, { target: el, props: { services: this.inbox } }));
  }
  async onLayoutReady() {
    if (this.closed || !this.inbox) return;
    for (const tabs of Object.values(this.getOpenedTab()))
      for (const t of tabs) if (t.element) this.attach(t.element as HTMLElement);
  }
  private openInbox() {
    if (['mobile', 'browser-mobile'].includes(getFrontend())) {
      showMessage('请在思源桌面端使用拾简收集箱');
      return;
    }
    openTab({
      app: this.app,
      custom: { icon: 'iconShijian', title: '拾简', id: this.name + 'inbox' },
    });
  }
  private openNative(id: string) {
    if (!/^\d{14}-[a-z0-9]{7}$/.test(id)) throw Error('原生记录地址无效');
    if (['mobile', 'browser-mobile'].includes(getFrontend())) openMobileFileById(this.app, id);
    else openTab({ app: this.app, doc: { id } });
  }
  async onunload() {
    this.closed = true;
    window.removeEventListener('focus', this.onFocus);
    this.channel?.close();
    this.inbox?.stop();
    if (this.settingView) await unmount(this.settingView);
    await Promise.all([...this.views.values()].map((v) => unmount(v)));
    this.views.clear();
    await this.writes.catch(() => {});
  }
}
