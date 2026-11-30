import test from 'node:test';
import assert from 'node:assert/strict';
import { connectionProfiles, capabilityRows } from '../src/connections.ts';
import type { Config, Info } from '../src/types.ts';

const config = (): Config => ({
  version: 1,
  url: 'https://synthetic.example',
  token: 'synthetic-client',
  workspaceId: 'synthetic-workspace',
  instanceId: 'cloud-instance',
  rules: [
    {
      sourceId: 'same-source',
      automatic: true,
      target: { destination: 'liuhui', liuhuiScope: 'synthetic-scope' },
    },
  ],
  interval: 300,
});
test('connection profiles: legacy configuration is preserved without guessing its backend or persisting', () => {
  const c = config(),
    before = structuredClone(c),
    profiles = connectionProfiles(c);
  assert.deepEqual(c, before);
  assert.equal(profiles.length, 1);
  assert.equal(profiles[0].mode, 'legacy');
  assert.equal(profiles[0].id, 'legacy-current');
  assert.equal(profiles[0].instanceId, c.instanceId);
  assert.equal(profiles[0].token, c.token);
  assert.deepEqual(profiles[0].rules, c.rules);
  profiles[0].rules[0].automatic = false;
  assert.equal(c.rules[0].automatic, true);
});
test('connection profiles: current rules override an old snapshot while the other backend keeps its own settings', () => {
  const c = config();
  c.activeProfileId = 'cloud';
  c.profiles = [
    {
      id: 'cloud',
      name: '云端',
      mode: 'cloudbase',
      url: c.url,
      token: c.token,
      rules: [],
      interval: 60,
    },
    {
      id: 'docker',
      name: '自建',
      mode: 'docker',
      url: 'https://docker.synthetic.example',
      token: 'synthetic-other',
      instanceId: 'docker-instance',
      rules: [{ sourceId: 'same-source', automatic: false }],
      interval: 120,
    },
  ];
  const before = structuredClone(c),
    profiles = connectionProfiles(c);
  assert.deepEqual(c, before);
  assert.equal(profiles.length, 2);
  assert.deepEqual(profiles[0].rules, c.rules);
  assert.equal(profiles[0].interval, 300);
  assert.equal(profiles[1].interval, 120);
  assert.equal(profiles[1].rules[0].automatic, false);
  profiles[1].rules[0].automatic = true;
  assert.equal(c.profiles[1].rules[0].automatic, false);
});
test('connection profiles: an unconfigured installation does not create a phantom active connection', () => {
  assert.deepEqual(connectionProfiles({ ...config(), url: '', token: '' }), []);
});
const info = (capabilities?: Info['capabilities']): Info => ({
  protocol: 1,
  instanceId: 'synthetic-instance',
  workspaceId: 'synthetic-workspace',
  accounts: [
    {
      sourceId: 'test',
      name: '合成',
      bound: true,
      mediaPermission: '有权限',
      callbackPath: '/synthetic',
    },
  ],
  capabilities,
});
const values = (i: Info) =>
  Object.fromEntries(capabilityRows(i).map((row) => [row.label, row.value]));
test('service capabilities: mediaDownload and account permissions never imply voice/video/transcription support', () => {
  const rows = values(
    info({
      mediaDownload: true,
      imageMaxBytes: 524288,
      mediaBudgetBytes: 8388608,
      cleanupEnabled: true,
      cleanupMode: 'explicit-text-only',
    }),
  );
  assert.equal(rows['语音下载'], '未声明');
  assert.equal(rows['视频下载'], '未声明');
  assert.equal(rows['自动转写'], '未声明');
  assert.equal(rows['图片大小上限'], '512 KiB');
  assert.match(rows['消息清理'], /附件不清理/);
  assert.equal(rows['消息类型'], '未声明');
});
test('service capabilities: explicit declarations and limited video are displayed faithfully', () => {
  const rows = values(
    info({
      messageTypes: ['text', 'link'],
      voiceDownload: false,
      videoDownload: true,
      videoDownloadMode: 'direct-only',
      transcription: true,
      transcriptionUpdates: false,
      maxMediaBytes: 30 * 1024 * 1024,
      cleanupEnabled: false,
    }),
  );
  assert.equal(rows['消息类型'], '文字、链接');
  assert.equal(rows['语音下载'], '不支持');
  assert.match(rows['视频下载'], /部分支持/);
  assert.equal(rows['自动转写'], '支持');
  assert.equal(rows['转写后续补充'], '不支持');
  assert.equal(rows['单个附件上限'], '30 MiB');
  assert.equal(rows['消息清理'], '不支持');
  assert(Object.values(values(info())).every((value) => value === '未声明'));
});
