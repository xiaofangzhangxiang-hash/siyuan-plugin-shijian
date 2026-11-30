import test from 'node:test';
import assert from 'node:assert/strict';
import { Inbox } from '../src/core.ts';
import { NativeWriter, digest } from '../src/native.ts';
import type { Config, ConnectionProfile, Message, Target } from '../src/types.ts';

const message: Message = {
  id: 'a'.repeat(64),
  sourceId: 'synthetic-source',
  sourceName: '合成公众号',
  messageId: 'same-message',
  type: 'voice',
  text: '合成原话',
  title: '',
  createdAt: '2026-11-29T12:00:00Z',
  attachments: [],
  status: 'pending',
};
const targetA: Target = {
  destination: 'native',
  notebook: '20000101000000-5f21196',
  mode: 'document',
};
const targetB: Target = { ...targetA, notebook: '20000101000000-49ec8af' };
const profile = (id: string): ConnectionProfile => ({
  id,
  name: id,
  mode: 'docker',
  url: `https://${id.toLowerCase()}.synthetic.invalid`,
  token: `synthetic-client-${id}`,
  instanceId: id,
  rules: [],
  interval: 60,
});
const config = (profiles = true): Config => ({
  version: 1,
  ...profile('A'),
  workspaceId: 'synthetic-workspace',
  ...(profiles ? { profiles: [profile('A')], activeProfileId: 'A' } : {}),
});

function fixture(initial = config()) {
  const data = new Map<string, any>();
  const writes: string[] = [];
  const calls: { host: string; path: string; body: any }[] = [];
  const records = new Map<string, Target>();
  const operations = new Map<string, any>();
  const nativeWrites: { id: string; target: Target }[] = [];
  const patches: any[] = [];
  let updates: any[] = [];
  let admin = false;
  const writer = new NativeWriter();
  writer.validate = async () => {};
  writer.findImported = async () => null;
  writer.verifySaved = async () => {};
  writer.find = async (id, target) => {
    const stored = records.get(id);
    if (!stored) return null;
    assert.equal(stored.notebook, target.notebook);
    return id;
  };
  writer.save = async (_m, target, id) => {
    records.set(id, structuredClone(target));
    nativeWrites.push({ id, target: structuredClone(target) });
    return id;
  };
  writer.snapshotTranscript = async () => 'c'.repeat(64);
  writer.appendTranscript = async (input) => {
    patches.push(input);
    return { status: 'applied' };
  };
  const storage = {
    read: async (key: string) => structuredClone(data.get(key) ?? null),
    write: async (key: string, value: unknown) => {
      writes.push(key);
      data.set(key, structuredClone(value));
    },
  };
  const box = new Inbox(
    initial,
    storage,
    () => [],
    () => {},
    () => {},
    writer,
    false,
  );
  const fetcher: typeof fetch = async (input, options) => {
    const url = new URL(String(input));
    const body = options?.body ? JSON.parse(String(options.body)) : {};
    calls.push({ host: url.host, path: url.pathname, body });
    const instance = url.hostname.split('.')[0]!.toUpperCase();
    if (url.pathname.endsWith('/info'))
      return Response.json({
        protocol: 1,
        instanceId: instance,
        workspaceId: initial.workspaceId,
        backend: 'docker',
        authRole: admin ? 'admin' : 'client',
        capabilities: { transcriptionUpdates: true },
        accounts: [],
      });
    if (url.pathname === '/v1/workspace/claim') return Response.json({});
    if (url.pathname === '/v1/transcription/updates')
      return Response.json({ items: updates, nextCursor: null });
    if (url.pathname.startsWith('/v1/transcription/updates/') && url.pathname.endsWith('/claim'))
      return Response.json({ ...updates[0], owner: body.owner, generation: 1 });
    if (url.pathname.startsWith('/v1/transcription/updates/') && url.pathname.endsWith('/ack'))
      return Response.json({});
    if (url.pathname.endsWith('/claim')) {
      const key = url.host + url.pathname;
      const op = operations.get(key) || {
        id: body.operationId,
        recordId: body.recordId,
        target: body.target,
      };
      op.owner = body.owner;
      op.generation = (op.generation || 0) + 1;
      operations.set(key, op);
      return Response.json({ ...message, operation: op });
    }
    if (url.pathname.endsWith('/ack')) return Response.json({});
    throw Error('Unexpected synthetic request ' + url.pathname);
  };
  return {
    box,
    data,
    writes,
    calls,
    records,
    nativeWrites,
    patches,
    storage,
    fetcher,
    setUpdates: (value: any[]) => {
      updates = value;
    },
    setAdmin: () => {
      admin = true;
    },
  };
}

test('independent receivers keep journals and chosen targets separate for identical source/message IDs', async () => {
  const old = globalThis.fetch;
  const f = fixture();
  globalThis.fetch = f.fetcher;
  try {
    const first = await f.box.save(message, targetA, []);
    const firstJournal = [...f.data.entries()].find(([key]) => key.startsWith('operation-'))!;
    assert.equal(typeof firstJournal[1].receiverIdentity, 'string');
    await f.box.connectProfile(profile('B'), true);
    const second = await f.box.save(message, targetB, []);
    assert.notEqual(second.recordId, first.recordId);
    assert.equal(f.nativeWrites.length, 2);
    assert.equal(f.nativeWrites[1]!.target.notebook, targetB.notebook);
    assert.equal([...f.data.keys()].filter((key) => key.startsWith('operation-')).length, 2);
    assert.deepEqual(f.data.get(firstJournal[0]), firstJournal[1]);
  } finally {
    globalThis.fetch = old;
  }
});

test('late updates require a journal belonging to this receiver and switching back retains the original authority', async () => {
  const old = globalThis.fetch;
  const f = fixture();
  globalThis.fetch = f.fetcher;
  try {
    const saved = await f.box.save(message, targetA, []);
    const [file, journal] = [...f.data.entries()].find(([key]) => key.startsWith('operation-'))!;
    journal.assets = [{ sha256: 'b'.repeat(64) }];
    f.data.set(file, journal);
    f.setUpdates([
      {
        updateId: 'd'.repeat(64),
        messageRecordId: message.id,
        recordId: saved.recordId,
        sourceId: message.sourceId,
        messageId: message.messageId,
        target: journal.target,
        version: 1,
        inputSha256: 'b'.repeat(64),
        text: '后续合成转写',
        status: 'pending',
      },
    ]);
    await f.box.connectProfile(profile('B'), true);
    await f.box.applyTranscription(message);
    assert.equal(f.patches.length, 0);
    assert(!f.calls.some((call) => call.host.startsWith('b.') && call.path.includes('/updates/')));
    await f.box.connectProfile(profile('A'), true);
    await f.box.applyTranscription(message);
    assert.equal(f.patches.length, 1);
    assert.equal(f.patches[0].recordId, saved.recordId);
    assert.equal(f.data.get(file).transcriptionVersion, 1);
  } finally {
    globalThis.fetch = old;
  }
});

test('legacy recovery belongs only to the pre-profile connection and is retained on return', async () => {
  const old = globalThis.fetch;
  const f = fixture(config(false));
  const recordId = '20000101000000-77476a1';
  const legacyFile = 'operation-' + message.id + '.json';
  const journal = {
    recordId,
    actualRecordId: recordId,
    operationId: 'synthetic-legacy-operation',
    key: await digest(JSON.stringify(['shijian-v1', message.sourceId, message.messageId])),
    target: targetA,
    assets: [],
    attempted: true,
    saved: true,
  };
  f.data.set(legacyFile, structuredClone(journal));
  f.records.set(recordId, targetA);
  globalThis.fetch = f.fetcher;
  try {
    await f.box.connectProfile(profile('B'), true);
    assert(f.data.get('legacy-journal-owner.json').identity.includes('A'));
    const second = await f.box.save(message, targetB, []);
    assert.notEqual(second.recordId, recordId);
    await f.box.connectProfile(profile('A'), true);
    const recovered = await f.box.save(message, targetB, []);
    assert.equal(recovered.recordId, recordId);
    assert.equal(f.nativeWrites.length, 1);
    assert.deepEqual(f.data.get(legacyFile), journal);
  } finally {
    globalThis.fetch = old;
  }
});

test('existing profiles never adopt an unowned legacy journal', async () => {
  const old = globalThis.fetch;
  const f = fixture();
  const legacyFile = 'operation-' + message.id + '.json';
  const foreign = {
    key: 'foreign',
    recordId: '20000101000000-77476a1',
    target: targetB,
    saved: true,
  };
  f.data.set(legacyFile, foreign);
  globalThis.fetch = f.fetcher;
  try {
    const result = await f.box.save(message, targetA, []);
    assert(result.confirmed);
    assert.equal(f.nativeWrites[0]!.target.notebook, targetA.notebook);
    assert.deepEqual(f.data.get(legacyFile), foreign);
    assert(!f.data.has('legacy-journal-owner.json'));
  } finally {
    globalThis.fetch = old;
  }
});

test('copy blocks switching before its first storage await and keeps its original receiver', async () => {
  const old = globalThis.fetch;
  const f = fixture();
  let release!: () => void, started!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const read = f.storage.read;
  f.storage.read = async (key) => {
    started();
    await wait;
    return read(key);
  };
  f.box.save = async () => ({ recordId: '20000101000000-77476a1', confirmed: true });
  globalThis.fetch = async (input, options) => {
    if (String(input).endsWith('/copy')) {
      assert(String(input).startsWith(profile('A').url));
      f.calls.push({ host: 'a.synthetic.invalid', path: '/copy', body: {} });
      return Response.json(message);
    }
    return f.fetcher(input, options);
  };
  try {
    const pending = f.box.copy({ ...message, status: 'saved' }, targetA, [], true);
    await ready;
    await assert.rejects(f.box.connectProfile(profile('B'), true), /正在处理消息/);
    assert.equal(f.calls.length, 0);
    release();
    await pending;
    assert.equal(f.calls.length, 1);
    assert.equal(f.box.config.instanceId, 'A');
  } finally {
    release();
    globalThis.fetch = old;
  }
});

test('admin-secret rejection writes neither config nor the legacy binding', async () => {
  const old = globalThis.fetch;
  const f = fixture(config(false));
  f.setAdmin();
  globalThis.fetch = f.fetcher;
  try {
    await assert.rejects(f.box.connectProfile(profile('B'), true), /管理员密钥/);
    assert.deepEqual(f.writes, []);
    assert.equal(f.box.config.instanceId, 'A');
    assert.equal(f.calls.length, 1);
  } finally {
    globalThis.fetch = old;
  }
});
