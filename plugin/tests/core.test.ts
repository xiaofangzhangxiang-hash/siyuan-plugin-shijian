import test from 'node:test';
import assert from 'node:assert/strict';
import { Inbox } from '../src/core.ts';
import { NativeWriter, newId } from '../src/native.ts';
import type { Config, Message, Target } from '../src/types.ts';
const target: Target = {
  destination: 'native',
  notebook: '20000101000000-5f21196',
  mode: 'document',
};
const base: Message = {
  id: 'm-1',
  sourceId: 'source-a',
  sourceName: '合成公众号',
  messageId: '123',
  type: 'text',
  text: '合成消息',
  title: '标题',
  createdAt: '2026-11-29T12:00:00+08:00',
  attachments: [],
  status: 'pending',
};
const config = (): Config => ({
  version: 1,
  url: 'http://127.0.0.1:1234',
  token: 'synthetic-client-token',
  workspaceId: 'isolated-workspace',
  instanceId: 'isolated-server',
  rules: [],
  interval: 60,
});
test('lost acknowledgment + plugin restart finds existing native record before saving or uploading again', async () => {
  const old = globalThis.fetch;
  let ack = 0,
    writes = 0;
  let operation: any;
  const records = new Set<string>(),
    storage = new Map<string, any>();
  let current = { ...base };
  globalThis.fetch = async (input, options) => {
    const url = String(input),
      body = options?.body ? JSON.parse(String(options.body)) : {};
    if (url.endsWith('/info'))
      return Response.json({
        protocol: 1,
        instanceId: 'isolated-server',
        workspaceId: 'isolated-workspace',
        accounts: [],
      });
    if (url.endsWith('/claim')) {
      operation ||= { id: body.operationId, recordId: body.recordId, target: body.target };
      operation.owner = body.owner;
      operation.generation = (operation.generation || 0) + 1;
      current = { ...base, operation };
      return Response.json(current);
    }
    if (url.endsWith('/ack')) {
      ack++;
      if (ack === 1) throw Error('lost ack');
      assert.equal(body.operationId, operation.id);
      assert.equal(body.recordId, operation.recordId);
      return Response.json({ ok: true });
    }
    throw Error(url);
  };
  const writer = new NativeWriter();
  writer.validate = async () => {};
  writer.findImported = async () => null;
  writer.verifySaved = async () => {};
  writer.find = async (id) => (records.has(id) ? id : null);
  writer.save = async (_m, _t, id) => {
    writes++;
    records.add(id);
    return id;
  };
  writer.upload = async () => {
    throw Error('should not upload');
  };
  const make = () =>
    new Inbox(
      config(),
      {
        read: async (k) => structuredClone(storage.get(k) || null),
        write: async (k, v) => {
          storage.set(k, structuredClone(v));
        },
      },
      () => [],
      () => {},
      () => {},
      writer,
    );
  try {
    const first = await make().save({ ...base }, target, ['合成']);
    assert.equal(first.confirmed, false);
    const second = await make().save(current, { destination: 'liuhui' }, ['不应改变']);
    assert.equal(second.recordId, first.recordId);
    assert.equal(second.confirmed, true);
    assert.equal(writes, 1);
    assert.equal(operation.target.destination, 'native');
    assert.deepEqual(operation.target.tags, ['合成']);
  } finally {
    globalThis.fetch = old;
  }
});
test('unavailable Liuhui is retained and never substituted with native notes', async () => {
  let calls = 0;
  const old = globalThis.fetch;
  globalThis.fetch = async () => {
    calls++;
    return Response.json({
      protocol: 1,
      instanceId: 'isolated-server',
      workspaceId: 'isolated-workspace',
      accounts: [],
    });
  };
  try {
    const box = new Inbox(
      config(),
      { read: async () => null, write: async () => {} },
      () => [],
      () => {},
      () => {},
    );
    await assert.rejects(box.save({ ...base }, { destination: 'liuhui' }, []), /留晖/);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = old;
  }
});
test('server identity drift cannot consume a different receiver', async () => {
  const old = globalThis.fetch;
  globalThis.fetch = async () =>
    Response.json({
      protocol: 1,
      instanceId: 'different',
      workspaceId: 'isolated-workspace',
      accounts: [],
    });
  try {
    const box = new Inbox(
      config(),
      { read: async () => null, write: async () => {} },
      () => [],
      () => {},
      () => {},
    );
    await assert.rejects(box.refresh(), /身份已变化/);
  } finally {
    globalThis.fetch = old;
  }
});

test('lease takeover during media preparation prevents the native write', async () => {
  const old = globalThis.fetch;
  let claims = 0,
    writes = 0;
  globalThis.fetch = async (input, options) => {
    const url = String(input);
    const body = options?.body ? JSON.parse(String(options.body)) : {};
    if (url.endsWith('/info'))
      return Response.json({
        protocol: 1,
        instanceId: 'isolated-server',
        workspaceId: 'isolated-workspace',
        accounts: [],
      });
    if (url.endsWith('/claim')) {
      claims++;
      return claims === 1
        ? Response.json({
            ...base,
            operation: {
              id: body.operationId,
              recordId: body.recordId,
              target: body.target,
              owner: body.owner,
              generation: 1,
            },
          })
        : Response.json({ error: 'conflict' }, { status: 409 });
    }
    if (url.endsWith('/failure')) return Response.json({});
    throw Error(url);
  };
  const writer = new NativeWriter();
  writer.validate = async () => {};
  writer.find = async () => null;
  writer.findImported = async () => null;
  writer.save = async () => {
    writes++;
    return newId();
  };
  const box = new Inbox(
    config(),
    { read: async () => null, write: async () => {} },
    () => [],
    () => {},
    () => {},
    writer,
  );
  try {
    await assert.rejects(box.save({ ...base }, target, []), /其他设备|冻结/);
    assert.equal(writes, 0);
    assert.equal(claims, 2);
  } finally {
    globalThis.fetch = old;
  }
});

test('bounded background passes resume beyond 500 manual messages rather than starving later sources', async () => {
  const old = globalThis.fetch,
    oldWindow = globalThis.window;
  const seen: number[] = [];
  globalThis.window = { dispatchEvent: () => true } as any;
  globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname.endsWith('/info'))
      return Response.json({
        protocol: 1,
        instanceId: 'isolated-server',
        workspaceId: 'isolated-workspace',
        accounts: [],
      });
    const cursor = Number(u.searchParams.get('cursor') || 0);
    seen.push(cursor);
    const size = Math.min(50, 501 - cursor);
    return Response.json({
      items: Array.from({ length: size }, (_, n) => ({ ...base, id: String(cursor + n) })),
      total: 501,
      nextCursor: cursor + size < 501 ? String(cursor + size) : null,
    });
  };
  const box = new Inbox(
    config(),
    { read: async () => null, write: async () => {} },
    () => [],
    () => {},
    () => {},
  );
  try {
    await (box as any).sync();
    clearTimeout((box as any).timer);
    assert.equal((box as any).syncCursor, '500');
    await (box as any).sync();
    assert.equal(seen.at(-1), 500);
    assert.equal((box as any).syncCursor, undefined);
  } finally {
    box.stop();
    globalThis.fetch = old;
    globalThis.window = oldWindow;
  }
});

test('connecting with an admin secret is refused before plugin persistence', async () => {
  const old = globalThis.fetch;
  let writes = 0;
  globalThis.fetch = async () =>
    Response.json({
      protocol: 1,
      instanceId: 'isolated-server',
      workspaceId: null,
      accounts: [],
      authRole: 'admin',
    });
  const box = new Inbox(
    config(),
    {
      read: async () => null,
      write: async () => {
        writes++;
      },
    },
    () => [],
    () => {},
    () => {},
  );
  try {
    await assert.rejects(
      box.connect('http://localhost:1234', 'synthetic-admin-secret', true),
      /管理员密钥/,
    );
    assert.equal(writes, 0);
  } finally {
    box.stop();
    globalThis.fetch = old;
  }
});
