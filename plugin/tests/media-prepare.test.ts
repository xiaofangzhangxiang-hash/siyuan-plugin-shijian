import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { Inbox } from '../src/core.ts';
import { NativeWriter, digest } from '../src/native.ts';
import type { Config, Info, Message, Target } from '../src/types.ts';

const target: Target = {
  destination: 'native',
  notebook: '20000101000000-5f21196',
  mode: 'document',
};
const config = (): Config => ({
  version: 1,
  url: 'http://localhost:1234',
  token: 'synthetic-client-token',
  workspaceId: 'isolated-workspace',
  instanceId: 'isolated-server',
  interval: 300,
  rules: [{ sourceId: 'source-a', automatic: true, target }],
});
const image = (n = 1, type = 'image'): Message => ({
  id: 'message-' + n,
  sourceId: 'source-a',
  sourceName: '合成公众号',
  messageId: String(n),
  type,
  text: '',
  title: '合成图片',
  createdAt: '2026-11-29T12:00:00Z',
  status: 'pending',
  attachments: [
    {
      id: n.toString(16).padStart(64, '0'),
      name: '合成图片.png',
      mime: 'image/png',
      size: 0,
      status: 'pending',
    },
  ],
});

type Stage = {
  attachmentId: string;
  owner?: string;
  generation: number;
  stage: string;
  maxBytes?: number;
  failureCode?: string;
};
async function fixture(
  run: (f: {
    box: Inbox;
    config: Config;
    messages: Message[];
    disk: Map<string, any>;
    calls: string[];
    counts: { claims: number; failures: number; saves: number; uploads: number; ack: number };
    options: {
      capabilities: Info['capabilities'];
      stage?: (action: string, stage: Stage) => Stage;
      afterPrepare?: () => void;
      prepareError?: boolean;
      initialStage?: string;
      existing?: string;
    };
  }) => Promise<void>,
  initial = [image()],
) {
  const oldFetch = globalThis.fetch,
    oldWindow = globalThis.window;
  const mutable = config(),
    messages = structuredClone(initial),
    disk = new Map<string, any>();
  const calls: string[] = [];
  const counts = { claims: 0, failures: 0, saves: 0, uploads: 0, ack: 0 };
  const options: {
    capabilities: Info['capabilities'];
    stage?: (action: string, stage: Stage) => Stage;
    afterPrepare?: () => void;
    prepareError?: boolean;
    initialStage?: string;
    existing?: string;
  } = { capabilities: { mediaPrepare: true, mediaDownload: true } };
  const operations = new Map<string, any>();
  globalThis.window = { dispatchEvent: () => true } as any;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.pathname.endsWith('/info'))
      return Response.json({
        protocol: 1,
        instanceId: 'isolated-server',
        workspaceId: 'isolated-workspace',
        accounts: [],
        capabilities: options.capabilities,
      });
    if (url.pathname === '/v1/messages')
      return Response.json({
        items: messages.filter((m) => m.status === 'pending'),
        total: messages.filter((m) => m.status === 'pending').length,
        nextCursor: null,
      });
    const stageMatch = /^\/v1\/media\/([a-f0-9]{64})\/(prepare|transfer|commit)$/.exec(
      url.pathname,
    );
    if (stageMatch) {
      const [, attachmentId, action] = stageMatch;
      if (action === 'prepare' && options.prepareError)
        throw Error('synthetic media preparation unavailable');
      const value: Stage = {
        attachmentId,
        owner: body.owner,
        generation: body.generation || 1,
        stage:
          action === 'prepare'
            ? options.initialStage || 'leased'
            : action === 'transfer'
              ? 'uploaded'
              : 'ready',
        maxBytes: 262144,
      };
      if (action === 'commit' || (action === 'prepare' && value.stage === 'ready')) {
        const attachment = messages
          .flatMap((m) => m.attachments)
          .find((a) => a.id === attachmentId)!;
        Object.assign(attachment, { status: 'ready', size: 3, sha256: 'a'.repeat(64) });
      }
      if (action === 'commit') delete value.owner; // The versioned service allows an omitted owner on ready.
      if (action === 'prepare') options.afterPrepare?.();
      return Response.json(options.stage?.(action, value) || value);
    }
    const messageMatch = /^\/v1\/messages\/([^/]+)(?:\/(claim|ack|failure))?$/.exec(url.pathname);
    if (messageMatch) {
      const message = messages.find((m) => m.id === messageMatch[1])!;
      switch (messageMatch[2]) {
        case 'claim': {
          counts.claims++;
          const operation = operations.get(message.id) || {
            id: body.operationId,
            recordId: body.recordId,
            target: body.target,
            owner: body.owner,
            generation: 1,
          };
          operations.set(message.id, operation);
          return Response.json({ ...message, operation });
        }
        case 'ack':
          counts.ack++;
          message.status = 'saved';
          return Response.json({});
        case 'failure':
          counts.failures++;
          return Response.json({});
        default:
          return Response.json(message);
      }
    }
    if (/^\/v1\/media\/[a-f0-9]{64}$/.test(url.pathname))
      return new Response('png', { headers: { 'Content-Type': 'image/png' } });
    throw Error('unexpected synthetic request: ' + url.pathname);
  };
  const writer = new NativeWriter();
  writer.validate = async () => {};
  writer.find = async () => options.existing || null;
  writer.findImported = async () => null;
  writer.verifySaved = async () => {};
  writer.verifyAsset = async () => {};
  writer.upload = async (_blob, name, sha256) => {
    counts.uploads++;
    return { path: 'assets/synthetic.png', name, sha256, mime: 'image/png' };
  };
  writer.save = async (_message, _target, id) => {
    counts.saves++;
    return id;
  };
  const box = new Inbox(
    mutable,
    {
      read: async (key) => structuredClone(disk.get(key) || null),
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
    await run({ box, config: mutable, messages, disk, calls, counts, options });
  } finally {
    box.stop();
    globalThis.fetch = oldFetch;
    globalThis.window = oldWindow;
  }
}
const cycle = (box: Inbox) => {
  clearTimeout((box as any).timer);
  return (box as any).sync() as Promise<void>;
};
const mediaCalls = (calls: string[]) => calls.filter((p) => /\/(prepare|transfer|commit)$/.test(p));

test('staged media: one image job per normal 300s cycle, re-read ready message before native save', async () => {
  await fixture(
    async ({ box, calls, counts, disk }) => {
      await cycle(box);
      assert.deepEqual(
        mediaCalls(calls).map((p) => p.split('/').at(-1)),
        ['prepare', 'transfer', 'commit'],
      );
      assert.equal(counts.saves, 1);
      assert.equal(counts.ack, 1);
      assert.equal(counts.failures, 0);
      assert(
        calls.indexOf('/v1/messages/message-1') < calls.indexOf('/v1/messages/message-1/claim'),
      );
      assert(!disk.has('operation-message-2.json'));
      await cycle(box);
      assert.equal(mediaCalls(calls).filter((p) => p.endsWith('/prepare')).length, 2);
      assert.equal(counts.saves, 2);
    },
    [image(1), image(2)],
  );
});

test('staged media: preparation failure does not claim a native operation, create journal or mark unknown_result', async () => {
  await fixture(async ({ box, options, counts, disk, calls }) => {
    options.prepareError = true;
    await cycle(box);
    assert.equal(mediaCalls(calls).length, 1);
    assert.equal(counts.claims, 0);
    assert.equal(counts.failures, 0);
    assert.equal(counts.saves, 0);
    assert.equal(disk.size, 0);
    await assert.rejects(box.save(image(), target, []), /synthetic media preparation unavailable/);
    assert.equal(counts.claims, 0);
    assert.equal(disk.size, 0);
  });
});

test('staged media: pending voice or disabled download capability never prepares or starts a native write', async () => {
  await fixture(
    async ({ box, counts, calls }) => {
      await cycle(box);
      assert.equal(mediaCalls(calls).length, 0);
      assert.equal(counts.claims, 0);
      assert.equal(counts.failures, 0);
      await assert.rejects(box.save(image(1, 'voice'), target, []), /暂不支持准备/);
      assert.equal(counts.claims, 0);
    },
    [image(1, 'voice')],
  );
  await fixture(async ({ box, options, counts, calls }) => {
    options.capabilities = { mediaPrepare: true, mediaDownload: false };
    await cycle(box);
    assert.equal(mediaCalls(calls).length, 0);
    assert.equal(counts.claims, 0);
  });
});

test('staged media: absent capability preserves the existing Docker media and failure path', async () => {
  await fixture(async ({ box, options, counts, calls }) => {
    options.capabilities = undefined;
    await cycle(box);
    assert.equal(mediaCalls(calls).length, 0);
    assert.equal(counts.claims, 1);
    assert.equal(counts.failures, 1);
  });
});

test('staged media: already-ready images use the existing native save without staging', async () => {
  const ready = image();
  Object.assign(ready.attachments[0], { status: 'ready', size: 3, sha256: 'a'.repeat(64) });
  await fixture(
    async ({ box, counts, calls }) => {
      await cycle(box);
      assert.equal(mediaCalls(calls).length, 0);
      assert.equal(counts.saves, 1);
      assert.equal(counts.ack, 1);
    },
    [ready],
  );
});

test('staged media: stop or connection replacement during prepare interrupts before transfer, commit or claim', async () => {
  for (const action of ['stop', 'replace'] as const) {
    await fixture(async ({ box, config, options, calls, counts, disk }) => {
      options.afterPrepare = () => {
        if (action === 'stop') box.stop();
        else config.token = 'synthetic-replacement-token';
      };
      await cycle(box);
      assert.deepEqual(
        mediaCalls(calls).map((p) => p.split('/').at(-1)),
        ['prepare'],
      );
      assert.equal(counts.claims, 0);
      assert.equal(counts.failures, 0);
      assert.equal(disk.size, 0);
    });
  }
});

test('staged media: mismatched attachment, owner or generation is rejected without claiming', async () => {
  const variations: Array<(action: string, stage: Stage) => Stage> = [
    (_action, value) => ({ ...value, attachmentId: 'b'.repeat(64) }),
    (_action, value) => ({ ...value, owner: 'other_synthetic_owner' }),
    (_action, value) => ({ ...value, generation: 0 }),
    (action, value) =>
      action === 'transfer' ? { ...value, generation: value.generation + 1 } : value,
    (action, value) => (action === 'commit' ? { ...value, owner: 'other_synthetic_owner' } : value),
  ];
  for (const stage of variations)
    await fixture(async ({ box, options, counts, disk }) => {
      options.stage = stage;
      await cycle(box);
      assert.equal(counts.claims, 0);
      assert.equal(counts.failures, 0);
      assert.equal(disk.size, 0);
    });
});

test('staged media: uploaded generation resumes at commit without downloading again', async () => {
  await fixture(async ({ box, options, counts, calls }) => {
    options.initialStage = 'uploaded';
    await cycle(box);
    assert.deepEqual(
      mediaCalls(calls).map((p) => p.split('/').at(-1)),
      ['prepare', 'commit'],
    );
    assert.equal(counts.saves, 1);
    assert.equal(counts.ack, 1);
  });
});

test('staged media: an existing successful native journal recovers before expired pending media is touched', async () => {
  await fixture(async ({ box, options, counts, calls, disk, messages }) => {
    const recordId = '20000101000000-c665a44';
    options.existing = recordId;
    const message = messages[0];
    const key = await digest(JSON.stringify(['shijian-v1', message.sourceId, message.messageId]));
    disk.set('operation-' + message.id + '.json', {
      recordId,
      operationId: 'synthetic-operation',
      key,
      target,
      assets: [],
      saved: true,
      attempted: true,
    });
    await cycle(box);
    assert.equal(mediaCalls(calls).length, 0);
    assert.equal(counts.saves, 0);
    assert.equal(counts.uploads, 0);
    assert.equal(counts.ack, 1);
    assert.equal(counts.failures, 0);
  });
});

test('staged media manual: explicit save stages one image with automatic rules off and no timer', async () => {
  await fixture(async ({ box, config, calls, counts }) => {
    config.rules = [];
    box.start();
    assert.equal((box as any).timer, undefined);
    const first = box.save(image(), target, []);
    const second = box.save(image(), target, []);
    assert.equal(first, second, 'double clicks reuse the in-flight save promise');
    const results = await Promise.all([first, second]);
    assert(results.every((result) => result.confirmed));
    assert.deepEqual(
      mediaCalls(calls).map((path) => path.split('/').at(-1)),
      ['prepare', 'transfer', 'commit'],
    );
    assert.equal(counts.saves, 1);
    assert.equal(counts.ack, 1);
    assert.equal(counts.failures, 0);
    assert.equal((box as any).timer, undefined);
    assert.deepEqual(config.rules, []);
  });
});

test('staged media manual: failed preparation stays pending without native journal, claim or unknown result', async () => {
  await fixture(async ({ box, config, options, counts, disk }) => {
    config.rules = [];
    options.prepareError = true;
    await assert.rejects(box.save(image(), target, []), /synthetic media preparation unavailable/);
    assert.equal(counts.claims, 0);
    assert.equal(counts.failures, 0);
    assert.equal(disk.size, 0);
    assert.equal((box as any).timer, undefined);
  });
});

test('staged media manual: disabled capability, failed attachments or changed message identity cannot claim', async () => {
  await fixture(async ({ box, config, options, counts, calls }) => {
    config.rules = [];
    options.capabilities = { mediaPrepare: true, mediaDownload: false };
    await assert.rejects(box.save(image(), target, []), /尚未启用图片取回/);
    assert.equal(mediaCalls(calls).length, 0);
    assert.equal(counts.claims, 0);
  });
  await fixture(async ({ box, counts, calls }) => {
    const failed = image();
    failed.attachments[0].status = 'failed';
    await assert.rejects(box.save(failed, target, []), /附件接收失败/);
    assert.equal(mediaCalls(calls).length, 0);
    assert.equal(counts.claims, 0);
  });
  await fixture(async ({ box, options, counts, disk, messages }) => {
    options.stage = (action, stage) => {
      if (action === 'commit') messages[0].sourceId = 'different-source';
      return stage;
    };
    await assert.rejects(box.save(image(), target, []), /消息或附件未核验/);
    assert.equal(counts.claims, 0);
    assert.equal(counts.failures, 0);
    assert.equal(disk.size, 0);
  });
});

test('staged media manual: stopping or replacing the connection interrupts before native intent or transfer', async () => {
  for (const action of ['stop', 'replace'] as const) {
    await fixture(async ({ box, config, options, counts, calls, disk }) => {
      config.rules = [];
      options.afterPrepare = () => {
        if (action === 'stop') box.stop();
        else config.token = 'synthetic-replacement-token';
      };
      await assert.rejects(box.save(image(), target, []), /暂停|连接已变化/);
      assert.deepEqual(
        mediaCalls(calls).map((path) => path.split('/').at(-1)),
        ['prepare'],
      );
      assert.equal(counts.claims, 0);
      assert.equal(counts.failures, 0);
      assert.equal(disk.size, 0);
      assert.equal((box as any).timer, undefined);
    });
  }
});

test('staged media upgrade: unattempted legacy journal prepares in automatic and manual paths without replacing native intent', async () => {
  for (const manual of [false, true]) {
    await fixture(async ({ box, config, counts, calls, disk, messages }) => {
      const message = messages[0];
      const original = {
        recordId: '20000101000000-7399259',
        operationId: 'legacy-unclaimed-operation',
        key: await digest(JSON.stringify(['shijian-v1', message.sourceId, message.messageId])),
        target: { ...target, tags: ['升级保留'] },
        assets: [],
        attempted: false,
        saved: false,
      };
      disk.set('operation-' + message.id + '.json', original);
      if (manual) {
        config.rules = [];
        const result = await box.save(image(), target, ['不可替换']);
        assert(result.confirmed);
        assert.equal(result.recordId, original.recordId);
      } else await cycle(box);
      assert.deepEqual(
        mediaCalls(calls).map((path) => path.split('/').at(-1)),
        ['prepare', 'transfer', 'commit'],
      );
      assert.equal(counts.saves, 1);
      assert.equal(counts.ack, 1);
      const after = disk.get('operation-' + message.id + '.json');
      assert.equal(after.recordId, original.recordId);
      assert.equal(after.operationId, original.operationId);
      assert.deepEqual(after.target, original.target);
      assert.equal(after.key, original.key);
    });
  }
});

test('staged media upgrade: attempted native journal never re-enters preparation', async () => {
  await fixture(async ({ box, counts, calls, disk, messages }) => {
    const message = messages[0];
    const original = {
      recordId: '20000101000000-7399259',
      operationId: 'legacy-unknown-operation',
      key: await digest(JSON.stringify(['shijian-v1', message.sourceId, message.messageId])),
      target,
      assets: [],
      attempted: true,
    };
    disk.set('operation-' + message.id + '.json', original);
    await assert.rejects(box.save(image(), target, []), /附件尚未完整取得/);
    assert.equal(mediaCalls(calls).length, 0);
    assert.equal(counts.saves, 0);
    assert.equal(disk.get('operation-' + message.id + '.json').recordId, original.recordId);
  });
});

test('staged media UI policy: the real save-button predicate enables supported pending images only', () => {
  // No component-test framework is installed. Evaluate the actual component's
  // eligibility functions with the existing TS compiler instead of duplicating them.
  const source = readFileSync(new URL('../src/App.svelte', import.meta.url), 'utf8');
  const start = source.indexOf('  function canPrepareImage(');
  const end = source.indexOf('  async function reload(', start);
  assert(start >= 0 && end > start);
  const code = ts.transpile(source.slice(start, end), { target: ts.ScriptTarget.ES2022 });
  const policy = (capabilities?: Info['capabilities']) =>
    new Function('info', 'liuhui', code + ';return canSave;')(
      { capabilities },
      { available: true },
    ) as (message: Message, target: Target) => boolean;
  assert.equal(policy({ mediaPrepare: true, mediaDownload: true })(image(), target), true);
  assert.equal(policy()(image(), target), false);
  assert.equal(policy({ mediaPrepare: true, mediaDownload: false })(image(), target), false);
  assert.equal(
    policy({ mediaPrepare: true, mediaDownload: true })(image(1, 'voice'), target),
    false,
  );
  const failed = image();
  failed.attachments.push({ ...failed.attachments[0], id: 'f'.repeat(64), status: 'failed' });
  assert.equal(policy({ mediaPrepare: true, mediaDownload: true })(failed, target), false);
  assert.equal(
    policy({ mediaPrepare: true, mediaDownload: true })(image(), { destination: 'native' }),
    false,
  );
  const saved = image();
  saved.status = 'saved';
  assert.equal(policy({ mediaPrepare: true, mediaDownload: true })(saved, target), false);
});

test('staged media 512KiB: old 256KiB leases remain compatible and 420908B / 512KiB images are accepted', async () => {
  for (const [maxBytes, size] of [
    [262144, 3],
    [524288, 420908],
    [524288, 524288],
  ]) {
    await fixture(async ({ box, config, options, messages, counts }) => {
      config.rules = [];
      options.stage = (action, stage) => {
        if (action === 'commit') messages[0].attachments[0].size = size;
        return { ...stage, maxBytes };
      };
      const result = await box.save(image(), target, []);
      assert(result.confirmed);
      assert.equal(counts.saves, 1);
      assert.equal(counts.ack, 1);
      assert.equal((box as any).timer, undefined);
    });
  }
});

test('staged media 512KiB: an oversized lease or ready image is refused before any native intent', async () => {
  for (const invalid of ['lease', 'image'] as const) {
    await fixture(async ({ box, config, options, messages, counts, disk }) => {
      config.rules = [];
      options.stage = (action, stage) => {
        if (invalid === 'image' && action === 'commit') messages[0].attachments[0].size = 524289;
        return { ...stage, maxBytes: invalid === 'lease' ? 524289 : 524288 };
      };
      await assert.rejects(box.save(image(), target, []), /图片准备凭据不一致|消息或附件未核验/);
      assert.equal(counts.claims, 0);
      assert.equal(counts.failures, 0);
      assert.equal(counts.saves, 0);
      assert.equal(disk.size, 0);
    });
  }
});

test('staged media confirmation: exactly one same-owner/generation confirmation can finish an uploaded image', async () => {
  for (const generation of [1, 7]) {
    await fixture(async ({ box, config, options, calls, counts }) => {
      config.rules = [];
      const transfers: Stage[] = [];
      options.stage = (action, stage) => {
        if (action === 'prepare') return { ...stage, generation };
        if (action === 'transfer') {
          transfers.push(stage);
          if (transfers.length === 1)
            return { ...stage, stage: 'leased', failureCode: 'upload_confirmation_pending' };
        }
        return stage;
      };
      const result = await box.save(image(), target, []);
      assert(result.confirmed);
      assert.deepEqual(
        mediaCalls(calls).map((path) => path.split('/').at(-1)),
        ['prepare', 'transfer', 'transfer', 'commit'],
      );
      assert.equal(transfers.length, 2);
      assert.equal(transfers[0].owner, transfers[1].owner);
      assert.equal(transfers[0].generation, generation);
      assert.equal(transfers[1].generation, generation);
      assert.equal(counts.saves, 1);
      assert.equal(counts.ack, 1);
      assert.equal((box as any).timer, undefined);
    });
  }
});

test('staged media confirmation: two unconfirmed transfers stay pending without native intent or further retries', async () => {
  await fixture(async ({ box, config, options, calls, counts, disk }) => {
    config.rules = [];
    options.stage = (action, stage) =>
      action === 'transfer'
        ? { ...stage, stage: 'leased', failureCode: 'upload_confirmation_pending' }
        : stage;
    await assert.rejects(box.save(image(), target, []), /图片仍未上传完成/);
    assert.deepEqual(
      mediaCalls(calls).map((path) => path.split('/').at(-1)),
      ['prepare', 'transfer', 'transfer'],
    );
    assert.equal(counts.claims, 0);
    assert.equal(counts.failures, 0);
    assert.equal(counts.saves, 0);
    assert.equal(disk.size, 0);
    assert.equal((box as any).timer, undefined);
  });
});

test('staged media confirmation: other failure codes never trigger an extra transfer', async () => {
  for (const failureCode of [
    undefined,
    'storage_unavailable',
    'media_budget_exhausted',
    'upload_confirmation_pending ',
  ]) {
    await fixture(async ({ box, options, calls, counts, disk }) => {
      options.stage = (action, stage) =>
        action === 'transfer' ? { ...stage, stage: 'leased', failureCode } : stage;
      await assert.rejects(box.save(image(), target, []), /图片仍未上传完成/);
      assert.equal(mediaCalls(calls).filter((path) => path.endsWith('/transfer')).length, 1);
      assert.equal(counts.claims, 0);
      assert.equal(counts.failures, 0);
      assert.equal(disk.size, 0);
    });
  }
});

test('staged media confirmation: a mismatched nonce, owner or attachment is rejected before retrying', async () => {
  const corruptions: Array<(stage: Stage) => Stage> = [
    (stage) => ({ ...stage, generation: stage.generation + 1 }),
    (stage) => ({ ...stage, owner: 'different-owner' }),
    (stage) => ({ ...stage, attachmentId: 'e'.repeat(64) }),
  ];
  for (const corrupt of corruptions) {
    await fixture(async ({ box, options, calls, counts, disk }) => {
      options.stage = (action, stage) =>
        action === 'transfer'
          ? corrupt({ ...stage, stage: 'leased', failureCode: 'upload_confirmation_pending' })
          : stage;
      await assert.rejects(box.save(image(), target, []), /图片准备凭据不一致/);
      assert.equal(mediaCalls(calls).filter((path) => path.endsWith('/transfer')).length, 1);
      assert.equal(counts.claims, 0);
      assert.equal(counts.failures, 0);
      assert.equal(disk.size, 0);
    });
  }
});

test('staged media confirmation: stop or connection drift cancels the confirmation request', async () => {
  for (const action of ['stop', 'replace'] as const) {
    await fixture(async ({ box, config, options, calls, counts, disk }) => {
      options.stage = (phase, stage) => {
        if (phase !== 'transfer') return stage;
        if (action === 'stop') box.stop();
        else config.token = 'synthetic-new-token';
        return { ...stage, stage: 'leased', failureCode: 'upload_confirmation_pending' };
      };
      await assert.rejects(box.save(image(), target, []), /暂停|连接已变化/);
      assert.equal(mediaCalls(calls).filter((path) => path.endsWith('/transfer')).length, 1);
      assert.equal(counts.claims, 0);
      assert.equal(disk.size, 0);
    });
  }
});
