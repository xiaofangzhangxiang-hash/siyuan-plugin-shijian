import test from 'node:test';
import assert from 'node:assert/strict';
import { Inbox } from '../src/core.ts';
import { NativeWriter } from '../src/native.ts';
import type { Config, Message, Target } from '../src/types.ts';

const native = '20000101000000-94e71bb';
const target: Target = {
  destination: 'native',
  notebook: '20000101000000-5f21196',
  rootId: '20000101000000-c45fa9a',
  mode: 'append',
};
const message: Message = {
  id: 'authority_message',
  sourceId: 'source_a',
  sourceName: '合成号',
  messageId: 'wx_123',
  type: 'text',
  text: '仅合成授权边界测试',
  title: '边界测试',
  createdAt: '2026-11-29T12:00:00Z',
  attachments: [],
  status: 'pending',
};
const config = (): Config => ({
  version: 1,
  url: 'http://localhost:1234',
  token: 'synthetic-client-token',
  workspaceId: 'synthetic-workspace-1234',
  instanceId: 'synthetic-instance',
  rules: [],
  interval: 60,
});
const info = () => ({
  protocol: 1,
  instanceId: config().instanceId,
  workspaceId: config().workspaceId,
  accounts: [],
});
function kernelWriter() {
  const counts = { saves: 0, finds: 0, verifies: 0 };
  const writer = new NativeWriter();
  writer.validate = async (value) => {
    assert.equal(value.rootId, target.rootId);
  };
  writer.find = async () => {
    counts.finds++;
    return null;
  };
  writer.findImported = async () => null;
  writer.verifySaved = async () => {
    counts.verifies++;
  };
  writer.save = async (_message, _target, id) => {
    counts.saves++;
    return id;
  };
  return { writer, counts };
}

test('authority: local intent is durable before a remote claim and a rewritten root is refused', async () => {
  const previous = globalThis.fetch;
  const disk = new Map<string, any>();
  let claimed = 0;
  globalThis.fetch = async (input, options) => {
    if (String(input).endsWith('/info')) return Response.json(info());
    if (String(input).endsWith('/claim')) {
      claimed++;
      const journal = [...disk.entries()].find(
        ([file, journal]) =>
          file.startsWith('operation-') && journal?.key && journal?.receiverIdentity,
      )?.[1];
      assert(journal, 'local native intent must exist before claim');
      assert.equal(journal.target.rootId, target.rootId);
      const body = JSON.parse(String(options?.body));
      return Response.json({
        ...message,
        operation: {
          id: body.operationId,
          recordId: body.recordId,
          target: { ...body.target, rootId: '20000101000000-84e857f' },
          generation: 1,
        },
      });
    }
    throw Error('unexpected request ' + input);
  };
  const { writer, counts } = kernelWriter();
  const box = new Inbox(
    config(),
    {
      read: async (key) => disk.get(key) || null,
      write: async (key, value) => {
        disk.set(key, structuredClone(value));
      },
    },
    () => [],
    () => {},
    () => {},
    writer,
  );
  try {
    await assert.rejects(box.save(message, target, []), /保存位置|不一致/);
    assert.equal(claimed, 1);
    assert.equal(counts.finds, 0);
    assert.equal(counts.saves, 0);
  } finally {
    globalThis.fetch = previous;
  }
});

test('authority: unknown remote operation without a local journal cannot create a new native record', async () => {
  const previous = globalThis.fetch;
  const remote = {
    ...message,
    operation: { id: 'remote_operation_1234', recordId: native, target },
  };
  let acknowledgments = 0;
  globalThis.fetch = async (input) => {
    if (String(input).endsWith('/info')) return Response.json(info());
    if (String(input).endsWith('/claim')) return Response.json(remote);
    if (String(input).endsWith('/failure')) return Response.json({});
    if (String(input).endsWith('/ack')) {
      acknowledgments++;
      return Response.json({});
    }
    throw Error('unexpected request ' + input);
  };
  const { writer, counts } = kernelWriter();
  const box = new Inbox(
    config(),
    { read: async () => null, write: async () => {} },
    () => [],
    () => {},
    () => {},
    writer,
  );
  try {
    await assert.rejects(box.save(remote, target, []), /不会自动重新创建|恢复凭据/);
    assert.equal(counts.saves, 0);
    assert.equal(acknowledgments, 0);
  } finally {
    globalThis.fetch = previous;
  }
});

test('authority: unknown remote operation may recover an existing verified native result without creating', async () => {
  const previous = globalThis.fetch;
  const remote = {
    ...message,
    operation: { id: 'remote_operation_1234', recordId: native, target },
  };
  let acknowledgments = 0;
  globalThis.fetch = async (input) => {
    if (String(input).endsWith('/info')) return Response.json(info());
    if (String(input).endsWith('/claim')) return Response.json(remote);
    if (String(input).endsWith('/ack')) {
      acknowledgments++;
      return Response.json({});
    }
    throw Error('unexpected request ' + input);
  };
  const { writer, counts } = kernelWriter();
  writer.find = async () => native;
  const box = new Inbox(
    config(),
    { read: async () => null, write: async () => {} },
    () => [],
    () => {},
    () => {},
    writer,
  );
  try {
    assert.deepEqual(await box.save(remote, target, []), { recordId: native, confirmed: true });
    assert.equal(counts.verifies, 1);
    assert.equal(counts.saves, 0);
    assert.equal(acknowledgments, 1);
  } finally {
    globalThis.fetch = previous;
  }
});

test('authority: a remote already-saved claim is checked against native scope before reporting success', async () => {
  const previous = globalThis.fetch;
  let nativeChecks = 0;
  globalThis.fetch = async (input) => {
    if (String(input).endsWith('/info')) return Response.json(info());
    if (String(input).endsWith('/claim'))
      return Response.json({
        ...message,
        status: 'saved',
        receipt: { recordId: native, destination: 'native', savedAt: '2026-11-29T12:00:00Z' },
      });
    throw Error('unexpected request ' + input);
  };
  const { writer, counts } = kernelWriter();
  writer.find = async () => {
    nativeChecks++;
    throw Error('existing receipt is outside selected scope');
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
    await assert.rejects(box.save(message, target, []), /scope|范围|核对/);
    assert.equal(nativeChecks, 1);
    assert.equal(counts.saves, 0);
  } finally {
    globalThis.fetch = previous;
  }
});
