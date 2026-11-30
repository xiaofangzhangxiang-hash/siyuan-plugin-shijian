<script lang="ts">
  import { onDestroy } from 'svelte';
  import { mediaName } from './media';
  import type { Attachment, UIService } from './types';
  export let attachment: Attachment;
  export let services: UIService;
  let objectURL = '';
  let busy = false;
  let error = '';
  let destroyed = false;
  let actualMime = '';
  async function load() {
    busy = true;
    error = '';
    try {
      const blob = await services.media(attachment);
      if (destroyed) return;
      if (objectURL) URL.revokeObjectURL(objectURL);
      actualMime = blob.type;
      objectURL = URL.createObjectURL(blob);
    } catch (e) {
      error = String(e instanceof Error ? e.message : e);
    } finally {
      busy = false;
    }
  }
  onDestroy(() => {
    destroyed = true;
    if (objectURL) URL.revokeObjectURL(objectURL);
  });
</script>

<div class="sj-attachment">
  <div class="sj-toolbar">
    <strong>{attachment.name}</strong><span class="sj-meta">
      {Math.ceil(attachment.size / 1024)} KB
    </span>
  </div>
  {#if attachment.status !== 'ready'}<p class="sj-note">
      {attachment.status === 'pending'
        ? '附件仍在接收，完成前不能确认完整保存。'
        : attachment.error || '附件接收失败，请重试。'}
    </p>
  {:else if !objectURL}<button type="button" onclick={load} disabled={busy}>
      {busy ? '正在读取附件…' : '查看附件'}
    </button>
  {:else}
    {#if ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(actualMime)}<img
        src={objectURL}
        alt={attachment.name}
      />
    {:else if ['audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/mp4'].includes(actualMime)}<audio
        controls
        src={objectURL}
      >
        <track kind="captions" />
      </audio>
    {:else if ['video/mp4', 'video/webm'].includes(actualMime)}<video controls src={objectURL}>
        <track kind="captions" />
      </video>{/if}
    <a href={objectURL} download={mediaName(attachment.name, actualMime)}>下载附件</a>
  {/if}
  {#if error}<p class="sj-error" role="alert">{error}</p>{/if}
</div>
