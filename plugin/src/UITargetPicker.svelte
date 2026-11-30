<script lang="ts">
  import type { UIService, Target, NativeNode } from './types';
  export let services: UIService;
  export let value: Target | undefined = undefined;
  export let disabled = false;
  export let onchange: (target: Target | undefined) => void = () => {};
  let expanded = false;
  let nodes: NativeNode[] = [];
  let trail: NativeNode[] = [];
  let loading = false;
  let error = '';
  $: destination = value?.destination || '';
  $: mode = value?.mode || 'document';
  $: liuhui = services.liuhui();
  async function browse(node?: NativeNode) {
    loading = true;
    error = '';
    try {
      nodes = node ? await services.children(node) : await services.notebooks();
    } catch (e) {
      error = String(e instanceof Error ? e.message : e);
    } finally {
      loading = false;
    }
  }
  async function openTree() {
    expanded = !expanded;
    if (expanded) {
      trail = [];
      await browse();
    }
  }
  async function descend(node: NativeNode) {
    trail = [...trail, node];
    await browse(node);
  }
  async function back() {
    trail = trail.slice(0, -1);
    await browse(trail.at(-1));
  }
  function choose(node: NativeNode) {
    const doc = node.path !== '/' && node.id !== node.notebook;
    if (mode === 'append' && !doc) {
      error = '追加方式需要选择具体文档，请先展开笔记本。';
      return;
    }
    onchange({
      destination: 'native',
      mode,
      notebook: node.notebook,
      rootId: doc ? node.id : undefined,
      path: node.path,
      label: [...trail.map((x) => x.name), node.name].join(' / '),
    });
    expanded = false;
  }
  function changeDestination(next: string) {
    onchange(
      next === 'liuhui'
        ? { destination: 'liuhui', label: '留晖' }
        : next === 'native'
          ? { destination: 'native', mode: 'document' }
          : undefined,
    );
  }
  function changeMode(next: Target['mode']) {
    if (value) onchange({ ...value, mode: next });
  }
</script>

<div class="sj-target">
  <label class="sj-field">
    保存目的地
    <select
      value={destination}
      onchange={(e) => changeDestination(e.currentTarget.value)}
      {disabled}
    >
      <option value="">待整理时选择</option><option value="native">思源普通笔记</option><option
        value="liuhui"
      >
        留晖
      </option>
    </select>
  </label>
  {#if destination === 'native'}
    <label class="sj-field">
      保存方式
      <select
        value={mode}
        onchange={(e) => changeMode(e.currentTarget.value as Target['mode'])}
        {disabled}
      >
        <option value="document">每条独立笔记</option><option value="daily">
          按日期归档
        </option><option value="append">追加到文档</option>
      </select>
    </label>
    <button
      type="button"
      class="sj-location"
      onclick={openTree}
      {disabled}
      aria-expanded={expanded}
    >
      {value?.notebook ? value.label || '已选位置' : '选择保存位置'}
    </button>
    {#if mode === 'append' && !value?.rootId}<p class="sj-note">请选择要追加的具体文档。</p>{/if}
  {:else if destination === 'liuhui'}
    <p class="sj-note">
      {liuhui.reason ||
        (liuhui.available ? '使用留晖已设置的保存位置' : '留晖不可用，消息会保留待处理。')}
    </p>
  {/if}
  {#if expanded}
    <section class="sj-tree" aria-label="选择原生保存位置">
      <div class="sj-toolbar">
        <strong>{trail.at(-1)?.name || '选择笔记本'}</strong>{#if trail.length}<button
            type="button"
            onclick={back}
          >
            上一级
          </button>{/if}<button type="button" onclick={() => (expanded = false)}>关闭</button>
      </div>
      {#if loading}<p role="status">正在读取文档树…</p>{/if}
      {#each nodes as node (node.id)}
        <div class="sj-tree-row">
          <button
            type="button"
            class="sj-tree-name"
            onclick={() => descend(node)}
            aria-label={`展开 ${node.name}`}
          >
            {node.name}
          </button><button type="button" onclick={() => choose(node)}>选择</button>
        </div>
      {/each}
      {#if !loading && nodes.length === 0}<p class="sj-note">此位置没有下级文档。</p>{/if}
      {#if trail.at(-1)}<button type="button" onclick={() => choose(trail.at(-1)!)}>
          使用当前{mode === 'append' ? '文档' : '位置'}
        </button>{/if}
    </section>
  {/if}
  {#if error}<p class="sj-error" role="alert">{error}</p>{/if}
</div>
