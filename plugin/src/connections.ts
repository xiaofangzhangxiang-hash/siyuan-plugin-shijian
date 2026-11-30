import type { Config, ConnectionProfile, Info } from './types.ts';

/** Read-only compatibility view. Nothing is persisted until a connection is verified. */
export function connectionProfiles(config: Config): ConnectionProfile[] {
  const profiles = structuredClone(config.profiles || []);
  if (!config.url) return profiles;
  const id = config.activeProfileId || 'legacy-current';
  const index = profiles.findIndex((profile) => profile.id === id);
  const current: ConnectionProfile = {
    ...(index >= 0 ? profiles[index] : { id, name: '当前连接（原配置）', mode: 'legacy' as const }),
    url: config.url,
    token: config.token,
    instanceId: config.instanceId,
    rules: structuredClone(config.rules || []),
    interval: config.interval,
  };
  if (index >= 0) profiles[index] = current;
  else profiles.unshift(current);
  return profiles;
}

function declared(value: boolean | undefined) {
  return value === true ? '支持' : value === false ? '不支持' : '未声明';
}
function capacity(value: number | undefined) {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return '未声明';
  if (value >= 1024 * 1024) return `${Number((value / (1024 * 1024)).toFixed(2))} MiB`;
  if (value >= 1024) return `${Number((value / 1024).toFixed(2))} KiB`;
  return `${value} 字节`;
}

/** Only server declarations count; a download endpoint does not imply account permissions. */
export function capabilityRows(info: Info): { label: string; value: string }[] {
  const c = info.capabilities;
  const types: Record<string, string> = {
    text: '文字',
    link: '链接',
    image: '图片',
    voice: '语音',
    video: '视频',
    shortvideo: '短视频',
    location: '位置',
  };
  const cleanupModes: Record<string, string> = {
    'explicit-text-only': '手动清理已收录文字，附件不清理',
    'explicit-saved-media': '手动清理已收录消息及附件',
  };
  return [
    {
      label: '消息类型',
      value: c?.messageTypes?.length
        ? c.messageTypes.map((x) => types[x] || x).join('、')
        : '未声明',
    },
    { label: '图片大小上限', value: capacity(c?.imageMaxBytes) },
    { label: '单个附件上限', value: capacity(c?.maxMediaBytes) },
    { label: '附件总容量', value: capacity(c?.mediaBudgetBytes) },
    { label: '语音下载', value: declared(c?.voiceDownload) },
    {
      label: '视频下载',
      value:
        c?.videoDownload === true && c.videoDownloadMode === 'direct-only'
          ? '部分支持：仅直接返回的媒体文件'
          : declared(c?.videoDownload),
    },
    { label: '自动转写', value: declared(c?.transcription) },
    { label: '转写后续补充', value: declared(c?.transcriptionUpdates) },
    {
      label: '消息清理',
      value:
        c?.cleanupEnabled === true
          ? cleanupModes[c.cleanupMode || ''] || '支持，清理范围未声明'
          : declared(c?.cleanupEnabled),
    },
  ];
}
