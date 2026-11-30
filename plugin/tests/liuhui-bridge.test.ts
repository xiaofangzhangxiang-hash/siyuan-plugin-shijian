import test from 'node:test';
import assert from 'node:assert/strict';
import { Inbox } from '../src/core.ts';
import type { Config } from '../src/types.ts';
const config: Config = {
  version: 1,
  url: 'http://127.0.0.1:1234',
  token: 'synthetic-only',
  workspaceId: 'synthetic_workspace',
  rules: [],
  interval: 300,
};
function make(capability: () => any) {
  return new Inbox(
    config,
    { read: async () => null, write: async () => {} },
    () => [
      {
        name: 'siyuan-plugin-liuhui',
        externalImportCapability: capability,
        importExternalRecord: async () => ({ status: 'saved' }),
      },
    ],
    () => {},
    () => {},
    undefined,
    false,
  );
}
test('discovers the currently named Liuhui plugin through its public versioned capability', () => {
  const box = make(() => ({
    protocol: 1,
    available: true,
    reason: '',
    scope: 'synthetic_notebook:synthetic_root',
  }));
  try {
    assert.deepEqual(box.liuhui(), {
      available: true,
      scope: 'synthetic_notebook:synthetic_root',
      reason: '',
    });
  } finally {
    box.stop();
  }
});
test('a named Liuhui plugin still needs a ready compatible and scoped import capability', () => {
  for (const capability of [
    { protocol: 2, available: true, reason: '', scope: 'x' },
    { protocol: 1, available: true, reason: '' },
    { protocol: 1, available: false, reason: '请先配置保存位置' },
  ]) {
    const box = make(() => capability);
    try {
      assert.equal(box.liuhui().available, false);
      assert(box.liuhui().reason);
    } finally {
      box.stop();
    }
  }
});
