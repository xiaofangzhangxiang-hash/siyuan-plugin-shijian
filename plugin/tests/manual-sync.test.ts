import test from 'node:test';
import assert from 'node:assert/strict';
import { Inbox } from '../src/core.ts';
import type { Config } from '../src/types.ts';
const config = (): Config => ({
  version: 1,
  url: 'http://localhost:1234',
  token: 'synthetic-client-token',
  workspaceId: 'synthetic_workspace_12345',
  interval: 60,
  rules: [],
});
test('manual collection does not poll the cloud while no automatic rule is enabled', async () => {
  const old = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    throw Error('manual mode must not poll');
  };
  const c = config();
  c.rules = [
    {
      sourceId: 'synthetic_source',
      automatic: false,
      target: { destination: 'native', notebook: '20000101000000-caac178' },
    },
  ];
  const box = new Inbox(
    c,
    { read: async () => null, write: async () => {} },
    () => [],
    () => {},
    () => {},
  );
  try {
    box.start();
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(calls, 0);
    assert.equal((box as any).timer, undefined);
  } finally {
    box.stop();
    globalThis.fetch = old;
  }
});
test('switching from automatic to manual cancels the existing scheduled cloud request', () => {
  const c = config();
  c.rules = [
    {
      sourceId: 'synthetic_source',
      automatic: true,
      target: { destination: 'native', notebook: '20000101000000-caac178' },
    },
  ];
  const box = new Inbox(
    c,
    { read: async () => null, write: async () => {} },
    () => [],
    () => {},
    () => {},
  );
  try {
    box.start();
    assert((box as any).timer);
    c.rules[0].automatic = false;
    box.start();
    assert.equal((box as any).timer, undefined);
  } finally {
    box.stop();
  }
});
