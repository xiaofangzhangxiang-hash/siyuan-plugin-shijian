import test from 'node:test';
import assert from 'node:assert/strict';
import { Inbox } from '../src/core.ts';
import { NativeWriter, digest, type API } from '../src/native.ts';
import type { Config, Message, Target } from '../src/types.ts';

// Independent review regressions: synthetic kernel/service only, no live workspace writes.
const notebook = '20000101000000-5f21196';
const root = '20000101000000-c45fa9a';
const original = '20000101000000-77476a1';
const replacement = '20000101000000-f8b8371';
const target: Target = {
  destination: 'native',
  notebook,
  rootId: root,
  path: '/' + root + '.sy',
  mode: 'append',
};
const message: Message = {
  id: 'restored-service-row',
  sourceId: 'source_a',
  sourceName: '合成公众号',
  messageId: 'msg_1',
  type: 'text',
  text: '仅合成恢复测试',
  title: '恢复测试',
  createdAt: '2026-11-29T12:00:00Z',
  attachments: [],
  status: 'pending',
};
const config = (): Config => ({
  version: 1,
  url: 'http://localhost:1234',
  token: 'synthetic-token',
  workspaceId: 'workspace_synthetic_123',
  instanceId: 'receiver_synthetic_123',
  rules: [],
  interval: 60,
});
const notFound = () => Object.assign(new Error('block not found'), { kernelCode: -1 });
const keyOf = () => digest(JSON.stringify(['shijian-v1', message.sourceId, message.messageId]));

test('review F1: an unknown native-ID probe refuses any second write', async () => {
  let writes = 0;
  const call: API = async <T>(path: string, data: any): Promise<T> => {
    if (path.endsWith('lsNotebooks')) return { notebooks: [{ id: notebook }] } as T;
    if (path.endsWith('getBlockInfo')) {
      if (data.id === replacement) throw Error('network timeout while checking a committed record');
      return { box: notebook, rootID: root, path: target.path } as T;
    }
    if (/appendBlock|createDocWithMd/.test(path)) {
      writes++;
      return [] as T;
    }
    throw Error('unexpected endpoint ' + path);
  };
  const writer = new NativeWriter(call);
  await assert.rejects(
    writer.save(message, target, replacement, await keyOf(), [], []),
    /network timeout/,
  );
  assert.equal(writes, 0);
});

test('review F1: native indexing-busy is retried as a read, never considered absence', async () => {
  let probes = 0;
  const key = await keyOf();
  const writer = new NativeWriter(async <T>(path: string): Promise<T> => {
    if (path.endsWith('getBlockInfo')) {
      if (++probes <= 2) throw Object.assign(Error('index busy'), { kernelCode: 3 });
      return { box: notebook, rootID: root, path: target.path } as T;
    }
    if (path.endsWith('getBlockAttrs')) return { 'custom-shijian-key': key } as T;
    throw Error('a read retry must not write: ' + path);
  });
  assert.equal(await writer.find(original, target, key), original);
  assert.equal(probes, 4); // The fourth read verifies the selected parent scope.
});

test('review F2: restored receiver with a new native ID recovers the scoped source key without appending', async () => {
  let writes = 0,
    sourceQueries = 0;
  const key = await keyOf();
  const writer = new NativeWriter(async <T>(path: string, data: any): Promise<T> => {
    if (path.endsWith('lsNotebooks')) return { notebooks: [{ id: notebook }] } as T;
    if (path.endsWith('getBlockInfo')) {
      if (data.id === replacement) throw notFound();
      return { box: notebook, rootID: root, path: target.path } as T;
    }
    if (path.endsWith('sql')) {
      sourceQueries++;
      assert(data.stmt.includes(notebook) && data.stmt.includes(root));
      assert(data.stmt.includes('custom-shijian-key') && data.stmt.includes(key));
      assert(!/SELECT\s+\*|\.markdown|\.content/i.test(data.stmt));
      return [{ id: original }] as T;
    }
    if (path.endsWith('getBlockAttrs'))
      return { 'custom-shijian-key': key, 'custom-shijian-assets': '[]' } as T;
    if (/appendBlock|createDocWithMd/.test(path)) {
      writes++;
      return [] as T;
    }
    throw Error('unexpected endpoint ' + path);
  });
  assert.equal(await writer.save(message, target, replacement, key, [], []), original);
  assert.equal(sourceQueries, 1);
  assert.equal(writes, 0);
});

test('review F3: an existing native record without complete verified assets cannot be acknowledged', async () => {
  const oldFetch = globalThis.fetch;
  let acknowledgments = 0,
    failures = 0,
    assetReads = 0;
  const hash = await digest(new Uint8Array([1, 2, 3]).buffer);
  const withImage: Message = {
    ...message,
    type: 'image',
    attachments: [
      { id: 'image_1', name: 'a.png', mime: 'image/png', size: 3, status: 'ready', sha256: hash },
    ],
  };
  let manifest: string | undefined;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/info'))
      return Response.json({
        protocol: 1,
        instanceId: config().instanceId,
        workspaceId: config().workspaceId,
        accounts: [],
      });
    if (url.endsWith('/claim'))
      return Response.json({
        ...withImage,
        operation: {
          id: 'operation_synthetic_123',
          recordId: original,
          target,
          owner: 'owner_synthetic_123',
          generation: 1,
        },
      });
    if (url.endsWith('/ack')) {
      acknowledgments++;
      return Response.json({});
    }
    if (url.endsWith('/failure')) {
      failures++;
      return Response.json({});
    }
    if (url === '/assets/missing.png') {
      assetReads++;
      return new Response('missing', { status: 404 });
    }
    throw Error('unexpected request ' + url);
  };
  const writer = new NativeWriter(async <T>(path: string): Promise<T> => {
    if (path.endsWith('getBlockAttrs')) return { 'custom-shijian-assets': manifest } as T;
    throw Error('unexpected kernel request ' + path);
  });
  writer.validate = async () => {};
  writer.find = async () => original;
  const inbox = () =>
    new Inbox(
      config(),
      { read: async () => null, write: async () => {} },
      () => [],
      () => {},
      () => {},
      writer,
    );
  try {
    await assert.rejects(inbox().save(withImage, target, []), /附件不完整/);
    assert.equal(acknowledgments, 0);
    manifest = JSON.stringify([
      { path: 'assets/missing.png', name: 'a.png', mime: 'image/png', sha256: hash },
    ]);
    await assert.rejects(inbox().save(withImage, target, []), /附件尚未核验/);
    assert.equal(acknowledgments, 0);
    assert.equal(assetReads, 1);
    assert.equal(failures, 2);
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('review F4: moving a date directory outside the selected root prevents any write', async () => {
  let writes = 0;
  const writer = new NativeWriter(async <T>(path: string, data: any): Promise<T> => {
    if (path.endsWith('lsNotebooks')) return { notebooks: [{ id: notebook }] } as T;
    if (path.endsWith('getBlockInfo')) {
      if (data.id === replacement) throw notFound();
      if (data.id === root) return { box: notebook, rootID: root, path: target.path } as T;
      return { box: notebook, rootID: data.id, path: '/20000101000000-4ee356e.sy' } as T;
    }
    if (path.endsWith('sql')) return [] as T;
    if (path.endsWith('getHPathByID'))
      return (data.id === root ? '/授权根' : '/被移出的日期文档') as T;
    if (/appendBlock|createDocWithMd/.test(path)) {
      writes++;
      return [] as T;
    }
    throw Error('unexpected endpoint ' + path);
  });
  await assert.rejects(
    writer.save(message, { ...target, mode: 'daily' }, replacement, await keyOf(), [], []),
  );
  assert.equal(writes, 0);
});

test('review F2 direct consumer: recovered native ID is acknowledged with its original result', async () => {
  const oldFetch = globalThis.fetch;
  let verification = 0,
    acknowledgment: any;
  globalThis.fetch = async (input, options) => {
    const url = String(input);
    if (url.endsWith('/info'))
      return Response.json({
        protocol: 1,
        instanceId: config().instanceId,
        workspaceId: config().workspaceId,
        accounts: [],
      });
    if (url.endsWith('/claim'))
      return Response.json({
        ...message,
        operation: {
          id: 'operation_synthetic_123',
          recordId: replacement,
          target,
          owner: 'owner_synthetic_123',
          generation: 2,
        },
      });
    if (url.endsWith('/ack')) {
      acknowledgment = JSON.parse(String(options?.body));
      return Response.json({});
    }
    throw Error('unexpected request ' + url);
  };
  const writer = new NativeWriter();
  writer.validate = async () => {};
  writer.find = async () => null;
  writer.findImported = async () => original;
  writer.verifySaved = async (id) => {
    assert.equal(id, original);
    verification++;
  };
  writer.save = async () => {
    throw Error('recovery must not write');
  };
  try {
    const box = new Inbox(
      config(),
      { read: async () => null, write: async () => {} },
      () => [],
      () => {},
      () => {},
      writer,
    );
    assert.deepEqual(await box.save(message, target, []), { recordId: original, confirmed: true });
    assert.equal(verification, 1);
    assert.equal(acknowledgment.recordId, original);
    assert.equal(acknowledgment.recovered, true);
  } finally {
    globalThis.fetch = oldFetch;
  }
});
