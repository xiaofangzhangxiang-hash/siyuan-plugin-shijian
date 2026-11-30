<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { UIService, Message, Target, Info, Rule } from './types';
  import UITargetPicker from './UITargetPicker.svelte';
  import UIAttachment from './UIAttachment.svelte';
  import { savedStates, type SavedState } from './saved-state';
  export let services: UIService;
  const statuses = [
    { id: 'all', name: '全部收集' },
    { id: 'pending', name: '待整理' },
    { id: 'saved', name: '已保存' },
    { id: 'failed', name: '处理失败' },
    { id: 'ignored', name: '已忽略' },
  ];
  let root: HTMLDivElement;
  let status = 'pending',
    source = '',
    query = '';
  let items: Message[] = [],
    total = 0,
    nextCursor: string | null = null;
  let info: Info | null = services.info;
  let active: Message | null = null;
  let busy = false,
    writing = false,
    error = '',
    notice = '';
  let batchMode = false,
    batchConfirm = false;
  let copying = false,
    copyConfirm = false,
    copyTarget: Target | undefined,
    copyTags = '';
  let selected: string[] = [];
  let targets: Record<string, Target | undefined> = {};
  let tagValues: Record<string, string> = {};
  let rules: Rule[] = structuredClone(services.config.rules);
  type BatchEntry = { message: Message; target: Target | undefined; tags: string[] };
  let confirmedPlan: BatchEntry[] = [];
  let savedPresence: Record<string, SavedState> = {};
  let presenceSequence = 0;
  let requestSequence = 0;
  let disposed = false;
  let target: Target | undefined;
  let tags = '';
  $: currentName = statuses.find((x) => x.id === status)?.name || '收集';
  $: linked = !!info;
  $: liuhui = services.liuhui();
  $: selectedItems = items.filter((x) => selected.includes(x.id));
  $: batchPlan = planBatch(selectedItems, targets, rules, tagValues);
  $: batchSummary = summarizeBatch(batchConfirm ? confirmedPlan : batchPlan);
  function resolveTarget(
    message: Message,
    choices: Record<string, Target | undefined>,
    sourceRules: Rule[],
  ) {
    if (message.operation) return message.operation.target;
    if (Object.prototype.hasOwnProperty.call(choices, message.id)) return choices[message.id];
    return sourceRules.find((rule) => rule.sourceId === message.sourceId)?.target;
  }
  function targetFor(message: Message) {
    return resolveTarget(message, targets, rules);
  }
  function planBatch(
    messages: Message[],
    choices: Record<string, Target | undefined>,
    sourceRules: Rule[],
    values: Record<string, string>,
  ): BatchEntry[] {
    return messages.map((message) => ({
      message: structuredClone(message),
      target: structuredClone(resolveTarget(message, choices, sourceRules)),
      tags: [...(message.operation?.target.tags || parseTags(values[message.id] || ''))],
    }));
  }
  function summarizeBatch(plan: BatchEntry[]) {
    return plan.reduce(
      (out, entry) => {
        const t = entry.target;
        const name = t
          ? t.destination === 'liuhui'
            ? '留晖'
            : t.label || '尚未选择原生位置'
          : '未指定目的地';
        out[name] = (out[name] || 0) + 1;
        return out;
      },
      {} as Record<string, number>,
    );
  }
  function beginBatch() {
    confirmedPlan = structuredClone(batchPlan);
    batchConfirm = true;
  }
  function activate(message: Message) {
    active = message;
    target = targetFor(message);
    tags = tagValues[message.id] || '';
    notice = '';
    copying = false;
    copyConfirm = false;
    void checkActive(message);
    if (root?.clientWidth < 760)
      void tick().then(() => root.querySelector<HTMLButtonElement>('.sj-back')?.focus());
  }
  async function backToList() {
    const id = active?.id;
    active = null;
    await tick();
    if (id)
      root
        .querySelector<HTMLButtonElement>(`[data-sj-message="${CSS.escape(id)}"]`)
        ?.focus({ preventScroll: true });
  }
  function changeTarget(value: Target | undefined) {
    if (active && !active.operation) {
      targets = { ...targets, [active.id]: value };
      target = value;
      batchConfirm = false;
    }
  }
  function changeTags(value: string) {
    batchConfirm = false;
    tags = value;
    if (active) tagValues = { ...tagValues, [active.id]: value };
  }
  function parseTags(value: string) {
    return [
      ...new Set(
        value
          .split(/[,，\n]/)
          .map((x) => x.trim())
          .filter(Boolean),
      ),
    ];
  }
  function date(value: string) {
    const d = new Date(value);
    return Number.isFinite(d.valueOf())
      ? d.toLocaleString(undefined, {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        })
      : value;
  }
  function safeLink(value?: string) {
    try {
      const u = new URL(value || '');
      return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password ? u.href : '';
    } catch {
      return '';
    }
  }
  function stateLabel(message: Message, presence: Record<string, SavedState>) {
    return message.status === 'saved'
      ? message.receipt && presence[message.receipt.recordId] === 'missing'
        ? '原文未找到'
        : message.receipt && presence[message.receipt.recordId] === 'present'
          ? '已保存'
          : '原文待核对'
      : message.status === 'failed'
        ? '处理失败'
        : message.status === 'ignored'
          ? '已忽略'
          : message.operation
            ? '保存结果待核对'
            : '待整理';
  }
  async function checkActive(message: Message) {
    const ticket = ++presenceSequence;
    if (message.status !== 'saved' || !message.receipt) return;
    const result = await savedStates([message], (id) => services.recordExists(id));
    if (!disposed && ticket === presenceSequence && active?.id === message.id) {
      savedPresence = { ...savedPresence, ...result };
      return result[message.receipt.recordId];
    }
  }
  async function openSaved(message: Message) {
    if (!message.receipt) return;
    const state = await checkActive(message);
    if (disposed || active?.id !== message.id) return;
    if (state === 'present') services.open(message.receipt.recordId);
  }
  function canPrepareImage(message: Message) {
    return (
      info?.capabilities?.mediaPrepare === true &&
      info.capabilities.mediaDownload === true &&
      message.type === 'image' &&
      message.attachments.some((attachment) => attachment.status === 'pending') &&
      message.attachments.every((attachment) => ['pending', 'ready'].includes(attachment.status))
    );
  }
  function canSave(message: Message, value?: Target) {
    return (
      !!value &&
      (value.destination === 'liuhui'
        ? liuhui.available
        : !!value.notebook && (value.mode !== 'append' || !!value.rootId)) &&
      (message.attachments.every((a) => a.status === 'ready') || canPrepareImage(message)) &&
      !['queued', 'running'].includes(message.transcription?.status || '') &&
      message.status !== 'saved' &&
      message.status !== 'ignored'
    );
  }
  async function reload(more = false, checkConnection = false) {
    const seq = ++requestSequence;
    presenceSequence++;
    busy = true;
    error = '';
    try {
      if (checkConnection || !info) {
        info = await services.refresh();
      }
      const page = await services.list({
        status,
        source,
        q: query.trim(),
        cursor: more ? nextCursor || undefined : undefined,
        limit: 50,
      });
      const presence = await savedStates(page.items, (id) => services.recordExists(id));
      if (seq !== requestSequence || disposed) return;
      savedPresence = more ? { ...savedPresence, ...presence } : presence;
      items = more
        ? [...items, ...page.items.filter((m) => !items.some((x) => x.id === m.id))]
        : page.items;
      total = page.total;
      nextCursor = page.nextCursor;
      rules = structuredClone(services.config.rules);
      if (!writing) batchConfirm = false;
      if (active) {
        const activeId = active.id;
        const updated = items.find((x) => x.id === activeId) || (await services.message(activeId));
        if (seq !== requestSequence || disposed || active?.id !== activeId) return;
        if (updated) {
          active = updated;
          target = targetFor(updated);
          void checkActive(updated);
        }
      }
      selected = selected.filter((id) => items.some((x) => x.id === id));
    } catch (e) {
      if (seq === requestSequence) error = String(e instanceof Error ? e.message : e);
    } finally {
      if (seq === requestSequence) busy = false;
    }
  }
  function filter() {
    active = null;
    selected = [];
    batchConfirm = false;
    void reload();
  }
  function toggle(message: Message, checked: boolean) {
    selected = checked
      ? [...new Set([...selected, message.id])]
      : selected.filter((x) => x !== message.id);
    batchConfirm = false;
  }
  async function saveOne(message: Message, value?: Target, plannedTags?: string[]) {
    if (!value || !canSave(message, value)) throw Error('请先确认保存目的地、附件和留晖状态。');
    const result = await services.save(
      message,
      value,
      plannedTags ?? parseTags(tagValues[message.id] || (active?.id === message.id ? tags : '')),
    );
    notice = result.confirmed
      ? '已保存到原生笔记。'
      : '笔记已保存，收录状态待同步；再次核对不会重新创建。';
    await reload();
    return result;
  }
  async function saveActive() {
    if (!active || writing) return;
    const message = active;
    writing = true;
    error = '';
    notice = '';
    try {
      await saveOne(message, target);
    } catch (e) {
      const reason = String(e instanceof Error ? e.message : e);
      await reload();
      error = reason;
    } finally {
      writing = false;
    }
  }
  async function copyActive() {
    if (!active || !copyTarget || !copyConfirm || writing) return;
    writing = true;
    error = '';
    notice = '';
    try {
      const result = await services.copy(active, copyTarget, parseTags(copyTags), true);
      copying = false;
      copyConfirm = false;
      notice = result.confirmed
        ? '已明确创建额外副本。原保存结果保留。'
        : '副本已保存，收录状态待同步，请核对原有记录。';
      await reload();
    } catch (e) {
      error = String(e instanceof Error ? e.message : e);
    } finally {
      writing = false;
    }
  }
  async function runBatch() {
    if (writing || !batchConfirm || !confirmedPlan.length) return;
    const plan = structuredClone(confirmedPlan);
    writing = true;
    error = '';
    notice = '';
    batchConfirm = false;
    let saved = 0;
    const failed: string[] = [],
      reasons: string[] = [];
    for (const entry of plan) {
      const { message } = entry;
      try {
        const result = await saveOne(message, entry.target, entry.tags);
        if (result.confirmed) saved++;
        else {
          failed.push(message.id);
          reasons.push(`${message.title || '消息'}：笔记已保存，状态待确认`);
        }
      } catch (e) {
        failed.push(message.id);
        reasons.push(`${message.title || '消息'}：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    selected = failed;
    writing = false;
    await reload();
    notice = `已确认保存 ${saved} 条，${failed.length} 条仍待处理。`;
    if (reasons.length) error = reasons.join('\n');
  }
  async function ignore(message: Message) {
    writing = true;
    error = '';
    notice = '';
    try {
      await services.ignore(message);
      notice = '已忽略消息，正式笔记不会被删除。';
      active = null;
      await reload();
    } catch (e) {
      error = String(e instanceof Error ? e.message : e);
    } finally {
      writing = false;
    }
  }
  function transcriptionError(code?: string) {
    return (
      (
        {
          model_missing: '转写模型尚未准备好，请检查自建服务。',
          model_hash_mismatch: '转写模型校验失败，请重新核对下载文件。',
          duration_exceeded: '录音超过当前时长限制。',
          decoder_failed: '暂时无法读取这种音频格式。',
          asr_timeout: '本次转写超时，可稍后重试。',
          asr_failed: '本次识别未成功，可稍后重试。',
          empty_audio: '没有识别出可用文字，请核对录音。',
        } as Record<string, string>
      )[code || ''] || '可稍后重试或下载录音自行整理。'
    );
  }
  async function transcriptionAction(message: Message, apply = false) {
    writing = true;
    error = notice = '';
    let outcomeError = '';
    try {
      if (apply) {
        const result = await services.applyTranscription(message);
        if (result.blocked)
          outcomeError =
            '原文已删除、修改或移动，已停止自动补充。转写文字仍在这里，可自行复制整理。';
        else
          notice = result.applied
            ? '转写已补充到同一条原记录。'
            : '当前没有待补充的转写，或缺少本机恢复凭据；没有新建或覆盖笔记。';
      } else {
        await services.retryTranscription(message);
        notice = '已请求重新转写，原始录音仍保留。';
      }
      await reload();
      if (outcomeError) error = outcomeError;
    } catch (e) {
      error = String(e instanceof Error ? e.message : e);
    } finally {
      writing = false;
    }
  }
  async function retry(message: Message) {
    writing = true;
    error = '';
    notice = '';
    try {
      await services.retry(message);
      notice = '已请求重新处理。';
      await reload();
    } catch (e) {
      error = String(e instanceof Error ? e.message : e);
    } finally {
      writing = false;
    }
  }
  onMount(() => {
    if (services.config.url) void reload(false, true);
    const refresh = () => {
      void reload(false, true);
    };
    const connectionChanged = () => {
      requestSequence++;
      presenceSequence++;
      items = [];
      active = null;
      targets = {};
      selected = [];
      savedPresence = {};
      nextCursor = null;
      info = null;
      void reload(false, true);
    };
    window.addEventListener('sj-connection-changed', connectionChanged);
    window.addEventListener('sj-refresh', refresh);
    return () => {
      disposed = true;
      requestSequence++;
      presenceSequence++;
      window.removeEventListener('sj-refresh', refresh);
      window.removeEventListener('sj-connection-changed', connectionChanged);
    };
  });
</script>

<div class="sj-root" bind:this={root}>
  <header class="sj-header">
    <div class="sj-brand">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M6 14V4h9l3 3v7M9 4v10m-5-3v8h16v-8M4 15h4l2 3h4l2-3h4" />
      </svg><strong>拾简</strong><span class="sj-meta">
        {currentName}{#if linked}
          · {total}{/if}
      </span>
    </div>
    <div class="sj-toolbar">
      <button
        type="button"
        onclick={() => reload(false, true)}
        disabled={busy || writing || !services.config.url}
        aria-label="刷新收集箱"
      >
        {busy ? '正在同步…' : '刷新'}
      </button><button type="button" onclick={() => services.settings()} aria-label="打开拾简设置">
        设置
      </button>
    </div>
  </header>
  {#if error}<div class="sj-banner sj-error" role="alert">{error}</div>{/if}
  {#if notice}<div class="sj-banner sj-success" role="status">{notice}</div>{/if}
  {#if !services.config.url}
    <section class="sj-empty">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M4 5h16v14H4zM4 13h5l2 3h2l2-3h5" />
      </svg>
      <h2>先连接自己的接收服务</h2>
      <p>消息由你自行部署的服务接收，正式内容保存在思源。</p>
      <button type="button" class="sj-primary" onclick={() => services.settings()}>开始连接</button>
      <p class="sj-note">支持一个或多个自有公众号，拾简无需安装留晖即可使用。</p>
    </section>
  {:else}
    <div class="sj-layout" class:has-active={!!active}>
      <nav class="sj-nav" aria-label="收集箱分类">
        {#each statuses as item}<button
            type="button"
            class:chosen={status === item.id}
            aria-current={status === item.id ? 'page' : undefined}
            onclick={() => {
              status = item.id;
              filter();
            }}
            disabled={writing}
          >
            {item.name}
          </button>{/each}
        <div class="sj-nav-sources">
          <span class="sj-meta">公众号</span><button
            type="button"
            class:chosen={!source}
            onclick={() => {
              source = '';
              filter();
            }}
            disabled={writing}
          >
            全部公众号
          </button>{#each info?.accounts || [] as account}<button
              type="button"
              class:chosen={source === account.sourceId}
              onclick={() => {
                source = account.sourceId;
                filter();
              }}
              disabled={writing}
            >
              {account.name}
            </button>{/each}
        </div>
      </nav>
      <section class="sj-list-panel" aria-label="收集消息">
        <form
          class="sj-filters"
          onsubmit={(e) => {
            e.preventDefault();
            filter();
          }}
        >
          <div class="sj-compact-filter">
            <label>
              分类<select bind:value={status} onchange={filter} disabled={writing}>
                {#each statuses as item}<option value={item.id}>{item.name}</option>{/each}
              </select>
            </label>
          </div>
          <div class="sj-search">
            <input
              type="search"
              bind:value={query}
              placeholder="搜索消息"
              aria-label="搜索消息"
              disabled={writing}
            /><button type="submit" disabled={busy || writing}>搜索</button>
          </div>
          <label class="sj-source-filter">
            <span class="sj-sr-only">按公众号筛选</span><select
              bind:value={source}
              onchange={filter}
              disabled={writing}
            >
              <option value="">全部公众号</option>{#each info?.accounts || [] as account}<option
                  value={account.sourceId}
                >
                  {account.name}
                </option>{/each}
            </select>
          </label>
          <p class="sj-note">搜索接收服务中的消息</p>
        </form>
        <div class="sj-selection-bar">
          <span class="sj-meta">
            {total} 条{#if items.length < total}，当前已加载 {items.length} 条{/if}
          </span><button
            type="button"
            onclick={() => {
              batchMode = !batchMode;
              selected = [];
              batchConfirm = false;
            }}
            disabled={writing}
          >
            {batchMode ? '取消选择' : '选择'}
          </button>
        </div>
        {#if batchMode}<div class="sj-batch-bar">
            <span>已选择 {selected.length} 条</span><button
              type="button"
              class="sj-primary"
              disabled={!selected.length || writing}
              onclick={beginBatch}
            >
              批量保存
            </button>
          </div>{/if}
        {#if batchConfirm}<section class="sj-batch-confirm" aria-label="确认批量保存">
            <strong>
              将按以下目的地保存 {confirmedPlan.length} 条消息
            </strong>{#each Object.entries(batchSummary) as [name, count]}<p>
                {name}：{count} 条
              </p>{/each}
            <p class="sj-note">附件缺失或目的地不可用的消息会保留待处理。每条默认只保存一次。</p>
            <div class="sj-toolbar">
              <button type="button" onclick={runBatch} disabled={writing}>确认保存</button><button
                type="button"
                onclick={() => (batchConfirm = false)}
              >
                取消
              </button>
            </div>
          </section>{/if}
        <div class="sj-message-list" aria-busy={busy}>
          {#each items as message (message.id)}
            <div class="sj-message-row" class:chosen={active?.id === message.id}>
              {#if batchMode}<label class="sj-check">
                  <input
                    type="checkbox"
                    checked={selected.includes(message.id)}
                    onchange={(e) => toggle(message, e.currentTarget.checked)}
                    disabled={writing || message.status === 'saved' || message.status === 'ignored'}
                    aria-label={`选择 ${message.title || '消息'}`}
                  />
                </label>{/if}
              <button
                type="button"
                class="sj-message"
                data-sj-message={message.id}
                onclick={() => activate(message)}
                aria-pressed={active?.id === message.id}
                disabled={writing}
              >
                <span class="sj-message-meta">
                  <span>{message.sourceName}</span><time datetime={message.createdAt}>
                    {date(message.createdAt)}
                  </time>
                </span><strong>
                  {message.title || message.text.slice(0, 30) || '附件消息'}
                </strong><span class="sj-excerpt">
                  {message.text || message.description || `${message.attachments.length} 个附件`}
                </span><span class="sj-state" class:failed={message.status === 'failed'}>
                  {stateLabel(message, savedPresence)}
                </span>
              </button>
            </div>
          {/each}
          {#if !busy && items.length === 0}<div class="sj-list-empty">
              <p>
                {query || source
                  ? '没有符合条件的消息。'
                  : linked
                    ? '这里还没有消息。'
                    : '尚未连接到服务，请检查设置。'}
              </p>
              {#if query || source}<button
                  type="button"
                  onclick={() => {
                    query = '';
                    source = '';
                    filter();
                  }}
                >
                  清除筛选
                </button>{:else if linked}<p class="sj-note">
                  向已绑定的公众号发送一条消息后刷新。
                </p>{/if}
            </div>{/if}
          {#if nextCursor}<button
              type="button"
              class="sj-load-more"
              onclick={() => reload(true)}
              disabled={busy || writing}
            >
              {busy ? '正在加载…' : '加载更多'}
            </button>{/if}
        </div>
      </section>
      <section class="sj-reader" aria-label="消息预览">
        {#if active}
          <div class="sj-reader-scroll">
            <button type="button" class="sj-back" onclick={backToList} disabled={writing}>
              返回收集列表
            </button>
            <div class="sj-reader-heading">
              <p class="sj-meta">
                {active.sourceName} ·
                <time datetime={active.createdAt}>{date(active.createdAt)}</time>
              </p>
              <h1>{active.title || active.text.slice(0, 30) || '附件消息'}</h1>
              <span class="sj-state">{stateLabel(active, savedPresence)}</span>
            </div>
            <div class="sj-body">{active.text}</div>
            {#if active.url}{#if safeLink(active.url)}<p class="sj-link">
                  <a href={safeLink(active.url)} target="_blank" rel="noopener noreferrer">
                    {active.title || active.url}
                  </a>
                </p>{:else}<p class="sj-error">消息包含不受支持的链接，已禁止打开。</p>{/if}{/if}
            {#if active.description}<p class="sj-body">{active.description}</p>{/if}
            {#if canPrepareImage(active)}<p class="sj-note">
                点击保存时会先取回并核验小图片（最多512 KB），完整后再收录；不会开启自动保存。
              </p>{/if}
            {#each active.attachments as attachment (attachment.id)}<UIAttachment
                {attachment}
                {services}
              />{/each}
            {#if active.error}<p class="sj-error" role="alert">{active.error}</p>{/if}
            {#if active.status === 'saved'}
              {#if !copying}<details class="sj-details">
                  <summary>更多操作</summary><button
                    type="button"
                    onclick={() => {
                      copying = true;
                      copyTarget = targetFor(active!);
                      copyTags = '';
                      copyConfirm = false;
                    }}
                  >
                    再次保存一份
                  </button>
                </details>
              {:else}<section class="sj-copy-panel" aria-label="再次保存确认">
                  <h2>再次保存一份</h2>
                  <p>这会创建额外副本，原有笔记不会移动或删除。</p>
                  <UITargetPicker
                    {services}
                    value={copyTarget}
                    onchange={(value) => {
                      copyTarget = value;
                      copyConfirm = false;
                    }}
                    disabled={writing}
                  /><label class="sj-field">
                    副本标签<input
                      bind:value={copyTags}
                      placeholder="用逗号分隔，可不填"
                      disabled={writing}
                    />
                  </label><label class="sj-checkbox">
                    <input type="checkbox" bind:checked={copyConfirm} disabled={writing} /><span>
                      确认创建额外副本
                    </span>
                  </label>
                  <div class="sj-toolbar">
                    <button
                      type="button"
                      class="sj-primary"
                      onclick={copyActive}
                      disabled={writing ||
                        !copyConfirm ||
                        !copyTarget ||
                        (copyTarget.destination === 'native' && !copyTarget.notebook) ||
                        (copyTarget.destination === 'liuhui' && !liuhui.available)}
                    >
                      确认再次保存
                    </button><button
                      type="button"
                      onclick={() => {
                        copying = false;
                        copyConfirm = false;
                      }}
                      disabled={writing}
                    >
                      取消
                    </button>
                  </div>
                </section>{/if}
            {/if}
            {#if active.status !== 'saved' && active.status !== 'ignored'}
              <label class="sj-field">
                标签<input
                  value={tags}
                  oninput={(e) => changeTags(e.currentTarget.value)}
                  placeholder="用逗号分隔，可不填"
                  disabled={writing || !!active.operation}
                />
              </label>
              <UITargetPicker
                {services}
                value={target}
                onchange={changeTarget}
                disabled={writing || !!active.operation}
              />
              {#if active.operation}<p class="sj-note">
                  本条已开始保存，目的地已固定。再次核对会查找原有笔记，不会新建另一份。
                </p>{/if}
            {/if}
          </div>
          {#if active.transcription && active.transcription.status !== 'disabled'}
            <section class="sj-reader-body" aria-label="语音转写">
              <strong>语音转写</strong>
              {#if active.transcription.status === 'ready'}
                <p style="white-space:pre-wrap">{active.transcription.text}</p>
                {#if active.status === 'saved' && info?.capabilities?.transcriptionUpdates}<button
                    type="button"
                    disabled={writing}
                    onclick={() => transcriptionAction(active!, true)}
                  >
                    核对并补充到原记录
                  </button>{/if}
              {:else if active.transcription.status === 'failed'}
                <p class="sj-note">
                  转写未完成，原始录音仍保留。{transcriptionError(active.transcription.errorCode)}
                </p>
                {#if active.transcription.retryable && info?.capabilities?.transcription}<button
                    type="button"
                    disabled={writing}
                    onclick={() => transcriptionAction(active!)}
                  >
                    重新转写
                  </button>{/if}
              {:else}<p class="sj-note">正在处理语音，请稍后刷新。无需保持思源运行。</p>{/if}
            </section>
          {/if}
          <footer class="sj-reader-actions">
            {#if active.status === 'saved' && active.receipt}<div>
                {#if savedPresence[active.receipt.recordId] === 'missing'}
                  <span>原文未找到</span>
                  <p class="sj-note">
                    原文可能已删除，或所在笔记本未打开。这里保留收件历史，不会自动重新保存，也不会连带清除云端消息。
                  </p>
                {:else if savedPresence[active.receipt.recordId] === 'present'}
                  <span class="sj-success">
                    已保存到{active.receipt.destination === 'liuhui' ? '留晖' : '思源'}
                  </span>
                {:else}
                  <span>暂时无法核对原文</span>
                  <p class="sj-note">
                    请确认笔记本已打开，再刷新检查；收件历史和保存回执保持不变。
                  </p>
                {/if}
                <p class="sj-note">{date(active.receipt.savedAt)}</p>
              </div>
              <button
                type="button"
                class="sj-primary"
                disabled={savedPresence[active.receipt.recordId] !== 'present'}
                onclick={() => openSaved(active!)}
              >
                打开原生笔记
              </button>
            {:else if active.status === 'saved'}<p class="sj-error">
                服务标记已保存，但缺少可核对的原生笔记信息。请刷新检查，勿重复新建。
              </p>
            {:else if active.status === 'ignored'}<p class="sj-note">
                这条消息已忽略，未删除任何原生笔记。
              </p>
              <button type="button" onclick={() => retry(active!)} disabled={writing}>
                恢复为待整理
              </button>
            {:else}
              <button
                type="button"
                class="sj-primary"
                disabled={writing || !canSave(active, target)}
                onclick={saveActive}
              >
                {writing
                  ? '正在保存…'
                  : active.operation
                    ? '核对保存结果'
                    : target?.destination === 'liuhui'
                      ? '保存到留晖'
                      : '保存到思源'}
              </button>
              {#if active.status === 'failed' || active.attachments.some((x) => x.status === 'failed')}<button
                  type="button"
                  onclick={() => retry(active!)}
                  disabled={writing}
                >
                  重试接收
                </button>{/if}
              {#if !active.operation}<button
                  type="button"
                  onclick={() => ignore(active!)}
                  disabled={writing}
                >
                  忽略
                </button>{/if}
            {/if}
          </footer>
        {:else}<div class="sj-reader-empty">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M5 3h10l4 4v14H5zM9 11h6M9 15h6M15 3v5h4" />
            </svg>
            <p>选择一条消息，整理后保存。</p>
            <p class="sj-note">接收服务暂存与思源正式保存是两个步骤。</p>
          </div>{/if}
      </section>
    </div>
  {/if}
</div>
