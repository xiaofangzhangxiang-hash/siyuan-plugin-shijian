<script lang="ts">
  import { onMount } from 'svelte';
  import type { UIService, Info, Rule, Target, ConnectionProfile } from './types';
  import { connectionProfiles, capabilityRows } from './connections';
  import UITargetPicker from './UITargetPicker.svelte';
  export let services: UIService;
  let profiles = connectionProfiles(services.config);
  let selectedProfileId =
    services.config.activeProfileId || (services.config.url ? 'legacy-current' : '');
  let draft = newDraft();
  function newDraft(): ConnectionProfile {
    return {
      id: crypto.randomUUID(),
      name: '',
      mode: 'legacy',
      url: '',
      token: '',
      rules: [],
      interval: 60,
    };
  }
  let initial = profiles.find((profile) => profile.id === selectedProfileId);
  if (initial) draft = structuredClone(initial);
  let url = draft.url,
    token = draft.token;
  $: activeProfile = profiles.find(
    (profile) => profile.id === (services.config.activeProfileId || 'legacy-current'),
  );
  $: capabilities = info ? capabilityRows(info) : [];
  function selectProfile(id: string) {
    selectedProfileId = id;
    draft = structuredClone(profiles.find((profile) => profile.id === id) || newDraft());
    url = draft.url;
    token = draft.token;
    claim = false;
    error = '';
    notice = '';
  }
  let claim = false,
    connected = false,
    busy = false,
    saving = false;
  let info: Info | null = services.info;
  let rules: Rule[] = structuredClone(services.config.rules || []);
  let interval = services.config.interval || 60;
  let error = '',
    notice = '';
  let adminToken = '',
    bindingSource = '',
    bindingAction: 'create' | 'revoke' = 'create';
  let bindingConfirm = false;
  let codes: Record<string, { code?: string; expiresAt?: string }> = {};
  let disposed = false;
  $: liuhui = services.liuhui();
  function ruleFor(sourceId: string) {
    return rules.find((x) => x.sourceId === sourceId) || { sourceId, automatic: false };
  }
  function updateRule(sourceId: string, value: Partial<Rule>) {
    const old = ruleFor(sourceId);
    const next = { ...old, ...value };
    if (!next.target) next.automatic = false;
    rules = [...rules.filter((x) => x.sourceId !== sourceId), next];
  }
  function changeTarget(sourceId: string, target: Target | undefined) {
    updateRule(sourceId, { target });
  }
  async function connect() {
    busy = true;
    error = '';
    notice = '';
    try {
      if (!draft.name.trim()) throw Error('请为此连接填写名称。');
      if (draft.mode === 'legacy') throw Error('请确认此连接使用 CloudBase 还是自建服务器。');
      info = await services.connectProfile(
        { ...draft, name: draft.name.trim(), url: url.trim(), token },
        claim,
      );
      profiles = connectionProfiles(services.config);
      selectedProfileId = services.config.activeProfileId || draft.id;
      draft = structuredClone(profiles.find((profile) => profile.id === selectedProfileId)!);
      url = draft.url;
      token = draft.token;
      rules = structuredClone(services.config.rules);
      interval = services.config.interval;
      claim = false;
      cancelBinding();
      codes = {};
      connected = true;
      notice =
        '已启用此连接。请核对公众号绑定和保存规则；公众号回调未更改，连接成功不代表已完成真实试收。';
      window.dispatchEvent(new Event('sj-refresh'));
    } catch (e) {
      error = String(e instanceof Error ? e.message : e);
    } finally {
      busy = false;
    }
  }
  async function refresh() {
    busy = true;
    error = '';
    try {
      info = await services.refresh();
      connected = true;
    } catch (e) {
      error = String(e instanceof Error ? e.message : e);
    } finally {
      busy = false;
    }
  }
  async function save() {
    saving = true;
    error = '';
    notice = '';
    try {
      if (!Number.isInteger(interval) || interval < 30 || interval > 3600)
        throw Error('同步间隔请填写 30 至 3600 秒的整数。');
      for (const r of rules) {
        if (r.automatic && !r.target) throw Error('自动保存前，请先指定保存目的地。');
        if (
          r.automatic &&
          r.target?.destination === 'native' &&
          (!r.target.notebook || (r.target.mode === 'append' && !r.target.rootId))
        )
          throw Error('自动保存前，请选择有效的原生位置。');
        if (r.automatic && r.target?.destination === 'liuhui' && !liuhui.available)
          throw Error('留晖不可用，请先设置留晖或关闭该来源的自动保存。');
      }
      await services.saveConfig(rules, interval);
      profiles = connectionProfiles(services.config);
      if (selectedProfileId === activeProfile?.id) {
        draft = {
          ...draft,
          rules: structuredClone(services.config.rules),
          interval: services.config.interval,
        };
      }
      notice = '保存规则已更新，只影响后续尚未确定目的地的消息；已开始保存和历史笔记保持原样。';
      window.dispatchEvent(new Event('sj-refresh'));
    } catch (e) {
      error = String(e instanceof Error ? e.message : e);
    } finally {
      saving = false;
    }
  }
  function beginBinding(sourceId: string, action: 'create' | 'revoke') {
    bindingSource = sourceId;
    bindingAction = action;
    adminToken = '';
    bindingConfirm = false;
    error = '';
    notice = '';
  }
  async function bind() {
    if (!bindingSource || !adminToken || !bindingConfirm) return;
    busy = true;
    error = '';
    notice = '';
    const id = bindingSource,
      action = bindingAction;
    try {
      const result = await services.bind(id, action, adminToken);
      if (action === 'create') {
        codes = { ...codes, [id]: result };
        notice = '绑定码已生成。请本人向对应公众号发送，勿转发给他人。';
      } else {
        codes = { ...codes, [id]: {} };
        notice = '已解除此公众号的发送者绑定，旧身份不能继续收集。';
      }
      bindingSource = '';
      await refresh();
    } catch (e) {
      error = String(e instanceof Error ? e.message : e);
    } finally {
      adminToken = '';
      busy = false;
    }
  }
  function cancelBinding() {
    bindingSource = '';
    adminToken = '';
    bindingConfirm = false;
  }
  onMount(() => {
    if (services.config.url) void refresh();
    const timer = setInterval(() => {
      const expired = Object.entries(codes).filter(
        ([, value]) => value.expiresAt && new Date(value.expiresAt).valueOf() <= Date.now(),
      );
      if (expired.length) {
        codes = Object.fromEntries(
          Object.entries(codes).filter(([key]) => !expired.some(([id]) => id === key)),
        );
        notice = '绑定码已失效。需要绑定时请重新生成。';
      }
      const pending = Object.values(codes).some(
        (x) => x.expiresAt && new Date(x.expiresAt).valueOf() > Date.now(),
      );
      if (pending && !busy && !disposed) void refresh();
    }, 4000);
    return () => {
      disposed = true;
      adminToken = '';
      codes = {};
      clearInterval(timer);
    };
  });
</script>

<div class="sj-root sj-settings">
  <header class="sj-settings-heading">
    <h1>拾简设置</h1>
    <p>连接自己的接收服务，选择每个公众号的保存方式。</p>
  </header>
  {#if error}<div class="sj-banner sj-error" role="alert">{error}</div>{/if}
  {#if notice}<div class="sj-banner sj-success" role="status">{notice}</div>{/if}
  <section class="sj-settings-section" aria-labelledby="sj-connection-title">
    <h2 id="sj-connection-title">连接接收服务</h2>
    <p>当前使用：{activeProfile?.name || '尚未连接'}</p>
    <label class="sj-field">
      选择连接<select
        value={selectedProfileId}
        onchange={(e) => selectProfile(e.currentTarget.value)}
        disabled={busy || saving}
      >
        {#each profiles as profile (profile.id)}
          <option value={profile.id}>
            {profile.name}{profile.id === activeProfile?.id ? '（使用中）' : ''}
          </option>
        {/each}
        <option value="">添加连接</option>
      </select>
    </label>
    <p class="sj-note">
      选择连接只查看配置。勾选确认并启用后才切换；同一时间仅收取一个连接，不更改公众号回调。
    </p>
    <form
      onsubmit={(e) => {
        e.preventDefault();
        void connect();
      }}
    >
      <label class="sj-field">
        连接名称<input
          type="text"
          bind:value={draft.name}
          maxlength="80"
          required
          disabled={busy || saving}
          autocomplete="off"
        />
      </label>
      <label class="sj-field">
        接入方式<select
          bind:value={draft.mode}
          onchange={() => {
            claim = false;
          }}
          disabled={busy || saving}
        >
          {#if draft.mode === 'legacy'}<option value="legacy" disabled>
              {selectedProfileId ? '请选择原配置的接入方式' : '请选择接入方式'}
            </option>{/if}
          <option value="cloudbase">CloudBase</option>
          <option value="docker">自建服务器（Docker）</option>
        </select>
      </label>
      <label class="sj-field">
        服务地址<input
          type="url"
          bind:value={url}
          placeholder="https://你的域名"
          required
          autocomplete="url"
          disabled={busy || saving}
          oninput={() => {
            claim = false;
          }}
        />
      </label>
      <label class="sj-field">
        插件访问密钥<input
          type="password"
          bind:value={token}
          required
          autocomplete="off"
          spellcheck="false"
          disabled={busy || saving}
          oninput={() => {
            claim = false;
          }}
        />
      </label>
      <label class="sj-checkbox">
        <input type="checkbox" bind:checked={claim} disabled={busy || saving} /><span>
          确认此服务队列仅由当前思源工作空间接收，并启用此连接。
        </span>
      </label>
      <p class="sj-note">
        一个服务队列对应一个明确工作空间。其他工作空间不会自动取得消息；已绑定时不改变归属。插件访问密钥会保存在此工作空间的插件配置中，请保护配置备份。
      </p>
      <div class="sj-toolbar">
        <button
          type="submit"
          class="sj-primary"
          disabled={busy ||
            saving ||
            !url.trim() ||
            !token ||
            !draft.name.trim() ||
            draft.mode === 'legacy'}
        >
          {busy ? '正在检查…' : '核对并启用此连接'}
        </button>{#if info}<span class="sj-success">
            {connected ? '已连接' : '已有连接信息，请刷新核实'}
          </span><button type="button" onclick={refresh} disabled={busy}>重新检查</button>{/if}
      </div>
    </form>
    {#if info}
      <details class="sj-details">
        <summary>当前服务支持的功能</summary>
        <dl>
          {#each capabilities as capability (capability.label)}
            <dt>{capability.label}</dt>
            <dd>{capability.value}</dd>
          {/each}
        </dl>
        <p class="sj-note">
          以上为接收服务声明。能否取得微信媒体，还取决于公众号权限、素材有效期及实际取回结果；未声明的功能不视为已支持。
        </p>
      </details>
    {/if}
    <details class="sj-details">
      <summary>首次部署与添加公众号</summary>
      <ol>
        <li>
          按部署包教程在自己的云服务器、NAS 或具备公网接入的设备上启动一次接收服务，并配置 HTTPS。
        </li>
        <li>
          在服务端账号配置中添加每个公众号，分别填写 AppID、公众号原始 ID、回调 Token、需要时的
          AppSecret 和加密密钥。
        </li>
        <li>
          每个公众号使用服务提供的独立回调路径。先检查该公众号是否已有其他业务回调，不要直接覆盖。
        </li>
        <li>重启服务后在此刷新，逐个完成本人绑定和保存位置设置。</li>
      </ol>
      <p>
        微信凭据只留在接收服务；这里不需要思源管理员
        Token。注册数量、认证和媒体权限以你的公众号后台实际显示为准。
      </p>
    </details>
  </section>
  <section class="sj-settings-section" aria-labelledby="sj-accounts-title">
    <div class="sj-toolbar">
      <h2 id="sj-accounts-title">我的公众号</h2>
      {#if info}<button type="button" onclick={refresh} disabled={busy}>刷新状态</button>{/if}
    </div>
    {#if info}<p class="sj-note">
        以下公众号和规则属于当前使用的「{activeProfile?.name || '当前连接'}」。
      </p>{/if}
    {#if !info}<p class="sj-note">连接服务后查看公众号。连接成功不代表已完成真实微信试收。</p>
    {:else if info.accounts.length === 0}<p>
        服务尚未配置公众号。按上方说明在接收服务添加一个公众号即可使用。
      </p>{/if}
    {#each info?.accounts || [] as account (account.sourceId)}
      {@const rule =
        rules.find((x) => x.sourceId === account.sourceId) ||
        ({ sourceId: account.sourceId, automatic: false } as Rule)}
      <section class="sj-account" aria-label={`${account.name} 设置`}>
        <div class="sj-toolbar">
          <h3>{account.name}</h3>
          <span class:failed={!account.bound} class="sj-state">
            {account.bound ? '本人已绑定' : '尚未绑定本人微信'}
          </span>
        </div>
        <p class="sj-note">媒体权限：{account.mediaPermission || '尚未核实'}</p>
        {#if account.error}<p class="sj-error" role="alert">{account.error}</p>{/if}
        <details class="sj-details">
          <summary>查看独立回调路径</summary>
          <p class="sj-code">{account.callbackPath}</p>
          <p class="sj-note">
            仅在核实原有业务回调后由你自行配置。不同公众号需要分别绑定，同一个人的身份不能跨公众号套用。
          </p>
        </details>
        <div class="sj-toolbar">
          <button
            type="button"
            onclick={() => beginBinding(account.sourceId, 'create')}
            disabled={busy}
          >
            {account.bound ? '重新绑定本人' : '绑定本人微信'}
          </button>{#if account.bound}<button
              type="button"
              onclick={() => beginBinding(account.sourceId, 'revoke')}
              disabled={busy}
            >
              解除绑定
            </button>{/if}
        </div>
        {#if codes[account.sourceId]?.code}
          <div class="sj-binding-code" role="status">
            <p>向「{account.name}」发送以下绑定码：</p>
            <strong>{codes[account.sourceId].code}</strong>
            <p class="sj-note">
              有效至 {codes[account.sourceId].expiresAt
                ? new Date(codes[account.sourceId].expiresAt!).toLocaleTimeString()
                : '服务指定时间'}，一次使用。绑定码不会保存到正式笔记。
            </p>
            <button
              type="button"
              onclick={() => {
                codes = { ...codes, [account.sourceId]: {} };
              }}
            >
              收起绑定码
            </button>
          </div>
        {/if}
        {#if bindingSource === account.sourceId}
          <form
            class="sj-binding-form"
            onsubmit={(e) => {
              e.preventDefault();
              void bind();
            }}
          >
            <p>
              {bindingAction === 'revoke'
                ? '解除后，原微信身份不能继续发送到此收集箱；历史笔记保留。'
                : '重新生成会使旧绑定码失效。请使用接收服务的管理员密钥授权本次操作。'}
            </p>
            <label class="sj-field">
              管理员密钥<input
                type="password"
                bind:value={adminToken}
                autocomplete="off"
                spellcheck="false"
                required
                disabled={busy}
              />
            </label>
            <label class="sj-checkbox">
              <input type="checkbox" bind:checked={bindingConfirm} disabled={busy} /><span>
                {bindingAction === 'revoke'
                  ? '确认解除该公众号的本人绑定'
                  : '确认仅为本人或获授权的家庭成员生成绑定码'}
              </span>
            </label>
            <p class="sj-note">管理员密钥仅用于本次请求，不保存到插件配置。</p>
            <div class="sj-toolbar">
              <button type="submit" disabled={busy || !adminToken || !bindingConfirm}>
                {busy ? '正在处理…' : bindingAction === 'revoke' ? '确认解除' : '生成一次性绑定码'}
              </button><button type="button" onclick={cancelBinding} disabled={busy}>取消</button>
            </div>
          </form>
        {/if}
        <UITargetPicker
          {services}
          value={rule.target}
          onchange={(target) => changeTarget(account.sourceId, target)}
          disabled={saving}
        />
        <label class="sj-checkbox">
          <input
            type="checkbox"
            checked={rule.automatic}
            onchange={(e) => updateRule(account.sourceId, { automatic: e.currentTarget.checked })}
            disabled={saving || !rule.target}
          /><span>自动保存到以上目的地</span>
        </label>
        <p class="sj-note">
          默认人工整理。开启自动保存后，由思源插件在线时收录；思源离线时消息仍暂存在接收服务。
        </p>
      </section>
    {/each}
  </section>
  <section class="sj-settings-section" aria-labelledby="sj-sync-title">
    <h2 id="sj-sync-title">保存与同步</h2>
    <label class="sj-field sj-small-field">
      同步间隔（秒）<input
        type="number"
        min="30"
        max="3600"
        step="1"
        bind:value={interval}
        disabled={saving}
      />
    </label>
    <p class="sj-note">服务暂时离线时，当前页面保留已显示的消息。重开后需联网拉取，可手动刷新。</p>
    <p>留晖联动：{liuhui.reason || (liuhui.available ? '可用' : '未启用')}</p>
    <p class="sj-note">
      普通思源笔记无需留晖。留晖不可用时，原定留晖消息继续待处理，不会自动改存。
    </p>
    <p class="sj-note">
      修改规则只影响尚未确定目的地的后续消息。已开始保存及已保存笔记不会移动、删除或重复创建。
    </p>
    <button type="button" class="sj-primary" onclick={save} disabled={saving || busy}>
      {saving ? '正在保存…' : '保存规则与同步设置'}
    </button>
  </section>
</div>
