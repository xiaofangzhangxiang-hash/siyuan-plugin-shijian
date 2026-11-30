import test from 'node:test';
import assert from 'node:assert/strict';
import { Inbox } from '../src/core.ts';
import { NativeWriter } from '../src/native.ts';
import { PluginStorage } from '../src/plugin-storage.ts';
import type { Config, Message, Target } from '../src/types.ts';

const config = (): Config => ({
  version: 1,
  url: 'http://localhost:1234',
  token: 'synthetic-old-token',
  instanceId: 'old-instance',
  workspaceId: 'test-workspace-1234',
  rules: [],
  interval: 60,
});
const target: Target = {
  destination: 'native',
  notebook: '20000101000000-5f21196',
  mode: 'append',
  rootId: '20000101000000-c45fa9a',
};
const message: Message = {
  id: 'stable-message-id',
  sourceId: 'source_test',
  sourceName: '测试号',
  messageId: '123',
  type: 'text',
  text: '仅合成生命周期测试',
  title: '合成',
  createdAt: '2026-11-29T12:00:00Z',
  attachments: [],
  status: 'pending',
};
const noopStorage = { read: async () => null, write: async () => {} };
function info(c = config()) {
  return { protocol: 1, instanceId: c.instanceId, workspaceId: c.workspaceId, accounts: [] };
}
function claimed(body: any, value = message) {
  return {
    ...value,
    operation: {
      id: body.operationId,
      recordId: body.recordId,
      target: body.target,
      owner: body.owner,
      generation: 1,
    },
  };
}
function writerWithCounter() {
  let saves = 0;
  const writer = new NativeWriter();
  writer.validate = async () => {};
  writer.find = async () => null;
  writer.findImported = async () => null;
  writer.save = async (_m, _t, id) => {
    saves++;
    return id;
  };
  return { writer, saves: () => saves };
}

test('lifecycle: native journal rejection cannot become a successful save', async () => {
  const previous = globalThis.fetch;
  let acknowledgments = 0;
  globalThis.fetch = async (input, options) => {
    const url = String(input);
    if (url.endsWith('/info')) return Response.json(info());
    if (url.endsWith('/claim')) return Response.json(claimed(JSON.parse(String(options?.body))));
    if (url === '/api/file/getFile') return new Response('', { status: 404 });
    if (url === '/api/file/putFile') return Response.json({ code: -1, msg: 'synthetic disk full' });
    if (url.endsWith('/ack')) {
      acknowledgments++;
      return Response.json({});
    }
    throw Error('unexpected request ' + url);
  };
  const counter = writerWithCounter();
  const disk = new PluginStorage('siyuan-plugin-shijian', () => true);
  const box = new Inbox(
    config(),
    { read: (k) => disk.read(k), write: (k, v) => disk.write(k, v) },
    () => [],
    () => {},
    () => {},
    counter.writer,
  );
  try {
    await assert.rejects(box.save(message, target, []), /synthetic disk full/);
    assert.equal(counter.saves(), 0);
    assert.equal(acknowledgments, 0);
  } finally {
    globalThis.fetch = previous;
  }
});

test('lifecycle: stop during media response prevents a new native asset upload', async () => {
  const previous = globalThis.fetch;
  let box: Inbox,
    uploads = 0;
  const withImage: Message = {
    ...message,
    type: 'image',
    attachments: [
      {
        id: 'asset',
        name: 'a.png',
        mime: 'image/png',
        size: 3,
        status: 'ready',
        sha256: 'a'.repeat(64),
      },
    ],
  };
  globalThis.fetch = async (input, options) => {
    const url = String(input);
    if (url.endsWith('/info')) return Response.json(info());
    if (url.endsWith('/claim'))
      return Response.json(claimed(JSON.parse(String(options?.body)), withImage));
    if (url.endsWith('/media/asset')) {
      box.stop();
      return new Response('abc', { headers: { 'Content-Type': 'image/png' } });
    }
    if (url.endsWith('/failure')) return Response.json({});
    throw Error('unexpected request ' + url);
  };
  const counter = writerWithCounter();
  counter.writer.upload = async () => {
    uploads++;
    return { path: 'assets/a.png', name: 'a.png', mime: 'image/png', sha256: 'a'.repeat(64) };
  };
  box = new Inbox(
    config(),
    noopStorage,
    () => [],
    () => {},
    () => {},
    counter.writer,
  );
  try {
    await assert.rejects(box.save(withImage, target, []), /暂停|关闭|变化/);
    assert.equal(uploads, 0);
    assert.equal(counter.saves(), 0);
  } finally {
    box.stop();
    globalThis.fetch = previous;
  }
});

test('lifecycle: settings-only start never schedules a background receiver request', async () => {
  const previous = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    throw Error('settings must not run background sync');
  };
  const box = new Inbox(
    config(),
    noopStorage,
    () => [],
    () => {},
    () => {},
    undefined,
    false,
  );
  try {
    box.start();
    assert.equal((box as any).timer, undefined);
    await new Promise((resolve) => setTimeout(resolve, 140));
    assert.equal(requests, 0);
  } finally {
    box.stop();
    globalThis.fetch = previous;
  }
});

test('lifecycle: connection replacement during initial info cannot claim or write to the new service', async () => {
  const previous = globalThis.fetch;
  const mutable = config(),
    requests: string[] = [];
  globalThis.fetch = async (input, options) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith('/info')) {
      const old = info();
      mutable.url = 'http://localhost:5678';
      mutable.token = 'synthetic-new-token';
      mutable.instanceId = 'new-instance';
      return Response.json(old);
    }
    if (url.endsWith('/claim')) return Response.json(claimed(JSON.parse(String(options?.body))));
    if (url.endsWith('/ack') || url.endsWith('/failure')) return Response.json({});
    throw Error('unexpected request ' + url);
  };
  const counter = writerWithCounter();
  const box = new Inbox(
    mutable,
    noopStorage,
    () => [],
    () => {},
    () => {},
    counter.writer,
  );
  try {
    await assert.rejects(box.save(message, target, []), /变化|连接|服务/);
    assert.equal(counter.saves(), 0);
    assert(!requests.some((u) => u.startsWith('http://localhost:5678')));
    assert(!requests.some((u) => u.endsWith('/claim')));
  } finally {
    globalThis.fetch = previous;
  }
});

test('lifecycle: a completed in-flight native write acknowledges its original receiver after connection changes', async () => {
  const previous = globalThis.fetch;
  const mutable = config(),
    ackURLs: string[] = [];
  globalThis.fetch = async (input, options) => {
    const url = String(input);
    if (url.endsWith('/info')) return Response.json(info());
    if (url.endsWith('/claim')) return Response.json(claimed(JSON.parse(String(options?.body))));
    if (url.endsWith('/ack')) {
      ackURLs.push(url);
      return Response.json({});
    }
    if (url.endsWith('/failure')) return Response.json({});
    throw Error('unexpected request ' + url);
  };
  const counter = writerWithCounter();
  counter.writer.save = async (_m, _t, id) => {
    mutable.url = 'http://localhost:5678';
    mutable.token = 'synthetic-new-token';
    mutable.instanceId = 'new-instance';
    return id;
  };
  const box = new Inbox(
    mutable,
    noopStorage,
    () => [],
    () => {},
    () => {},
    counter.writer,
  );
  try {
    const result = await box.save(message, target, []);
    assert.equal(result.confirmed, true);
    assert.deepEqual(ackURLs, ['http://localhost:1234/v1/messages/stable-message-id/ack']);
  } finally {
    globalThis.fetch = previous;
  }
});
