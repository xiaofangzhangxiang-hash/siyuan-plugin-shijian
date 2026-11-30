import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeWriter, digest, type API, type TranscriptInput } from '../src/native.ts';
import type { Target } from '../src/types.ts';
const notebook = '20000101000000-5f21196';
const root = '20000101000000-c45fa9a';
const record = '20000101000000-77476a1';
const target: Target = {
  destination: 'native',
  notebook,
  rootId: root,
  path: `/${root}.sy`,
  mode: 'append',
};
const missing = (id: string) =>
  Object.assign(Error(`Content block with id [${id}] not found`), { kernelCode: -1 });
async function fixture(destination: 'native' | 'liuhui' = 'native') {
  const key = await digest(JSON.stringify(['shijian-v1', 'synthetic-source', 'voice-1']));
  const selected: Target =
    destination === 'native' ? { ...target } : { destination, liuhuiScope: `${notebook}:${root}` };
  const state = {
    exists: true,
    moved: false,
    wrongKey: false,
    child: false,
    childOutside: false,
    wrongParent: false,
    wrongUpdate: false,
    lostReply: false,
    writeFails: false,
    failRead: '',
    reverse: false,
    writes: 0,
    body: '原始录音\n\n<audio src="assets/synthetic.amr"></audio>',
    written: '',
    reads: [] as string[],
    childAttrs: {} as Record<string, string>,
  };
  const api: API = async <T>(path: string, data: any): Promise<T> => {
    state.reads.push(path + ':' + (data.id || ''));
    if (state.failRead && !path.endsWith('appendBlock')) throw Error(state.failRead);
    if (path.endsWith('getBlockInfo')) {
      if (data.id === record && !state.exists) throw missing(record);
      const isChild = data.id !== root && data.id !== record;
      if (isChild && !state.child) throw missing(data.id);
      return {
        box: notebook,
        rootID: root,
        path:
          (data.id === record && state.moved) || (isChild && state.childOutside)
            ? '/20000101000000-4ee356e.sy'
            : `/${root}.sy`,
      } as T;
    }
    if (path.endsWith('getBlockAttrs')) {
      if (data.id !== record)
        return {
          ...state.childAttrs,
          ...(state.wrongUpdate ? { 'custom-shijian-transcript-update': 'f'.repeat(64) } : {}),
        } as T;
      const attrs =
        destination === 'native'
          ? { 'custom-shijian-key': state.wrongKey ? 'f'.repeat(64) : key }
          : {
              'custom-liuhui': 'memo',
              'custom-liuhui-source': 'wechat',
              'custom-liuhui-import-key': state.wrongKey ? 'f'.repeat(64) : key,
            };
      return (state.reverse ? Object.fromEntries(Object.entries(attrs).reverse()) : attrs) as T;
    }
    if (path.endsWith('getBlockKramdown')) return { kramdown: state.body } as T;
    if (path.endsWith('getChildBlocks'))
      return (state.wrongParent ? [] : [{ id: record.slice(0, 15) + 'a'.repeat(7) }]) as T;
    if (path.endsWith('appendBlock')) {
      assert.equal(data.parentID, record);
      state.writes++;
      if (state.writeFails) throw Error('write denied');
      state.written = data.data;
      state.childAttrs = Object.fromEntries(
        [...data.data.matchAll(/([\w-]+)="([^"]*)"/g)].map((m: RegExpMatchArray) => [m[1], m[2]]),
      );
      state.child = true;
      state.body += '\n\n' + data.data;
      if (state.lostReply) throw Error('response lost');
      return [] as T;
    }
    throw Error('unexpected endpoint ' + path);
  };
  const writer = new NativeWriter(api);
  const input: TranscriptInput = {
    recordId: record,
    target: selected,
    sourceKey: key,
    updateId: 'a'.repeat(64),
    version: 1,
    inputSha256: 'b'.repeat(64),
    text: '合成转写文字',
    expectedFingerprint: await writer.snapshotTranscript(record, selected, key),
  };
  state.reads = [];
  return { state, writer, input };
}

test('late transcript appends one managed child, duplicate and lost reply do not repeat', async () => {
  for (const destination of ['native', 'liuhui'] as const) {
    const { state, writer, input } = await fixture(destination);
    state.lostReply = true;
    const before = state.body;
    assert.deepEqual(await writer.appendTranscript(input), { status: 'applied' });
    assert(state.body.startsWith(before));
    assert.deepEqual(await writer.appendTranscript(input), { status: 'applied' });
    assert.equal(state.writes, 1);
    assert(!state.reads.some((r) => /updateBlock|createDoc|deleteBlock/.test(r)));
  }
});

test('deleted records are blocked and never recreated', async () => {
  const { state, writer, input } = await fixture();
  state.exists = false;
  assert.deepEqual(await writer.appendTranscript(input), {
    status: 'blocked',
    reason: 'record_missing',
  });
  assert.equal(state.writes, 0);
  assert(!state.reads.some((r) => r.includes('getBlockKramdown')));
});

test('real body blank lines, fenced and inline code changes block stale transcript', async () => {
  for (const [before, after] of [
    ['第一段\n\n第二段', '第一段\n\n\n第二段'],
    ['```md\n{: a="1" b="2"}\n```', '```md\n{: b="2" a="1"}\n```'],
    ['`{: a="1" b="2"}`', '`{: b="2" a="1"}`'],
  ]) {
    const { state, writer, input } = await fixture();
    state.body = before!;
    input.expectedFingerprint = await writer.snapshotTranscript(
      record,
      input.target,
      input.sourceKey,
    );
    state.body = after!;
    assert.deepEqual(await writer.appendTranscript(input), {
      status: 'blocked',
      reason: 'user_modified',
    });
    assert.equal(state.writes, 0);
  }
});

test('native IAL and attribute order does not change the body fingerprint', async () => {
  const { state, writer, input } = await fixture('liuhui');
  state.body = '正文\n{: id="20000101000000-77476a1" updated="20261129120000"}';
  const fingerprint = await writer.snapshotTranscript(record, input.target, input.sourceKey);
  state.reverse = true;
  state.body = '正文\n{: updated="20261129120001" id="20000101000000-77476a1"}';
  assert.equal(await writer.snapshotTranscript(record, input.target, input.sourceKey), fingerprint);
});

test('moved scope and wrong source refuse body access and writes', async () => {
  for (const flag of ['moved', 'wrongKey'] as const) {
    for (const destination of ['native', 'liuhui'] as const) {
      const { state, writer, input } = await fixture(destination);
      state[flag] = true;
      assert.deepEqual(await writer.appendTranscript(input), {
        status: 'blocked',
        reason: 'scope_changed',
      });
      assert.equal(state.writes, 0);
      assert(!state.reads.some((r) => r.includes('getBlockKramdown')));
    }
  }
});

test('stable child ID collisions require original parent and all update metadata', async () => {
  for (const flag of ['childOutside', 'wrongParent', 'wrongUpdate'] as const) {
    const { state, writer, input } = await fixture();
    assert.deepEqual(await writer.appendTranscript(input), { status: 'applied' });
    state[flag] = true;
    state.reads = [];
    assert.deepEqual(await writer.appendTranscript(input), {
      status: 'blocked',
      reason: 'scope_changed',
    });
    assert.equal(state.writes, 1);
    assert(!state.reads.some((r) => r.includes('getBlockKramdown')));
    if (flag === 'childOutside')
      assert(
        !state.reads.some((r) => r.startsWith('/api/attr/getBlockAttrs:') && !r.endsWith(record)),
      );
  }
});

test('untrusted transcript stays literal and cannot inject IAL, HTML or superblock escape', async () => {
  const { state, writer, input } = await fixture();
  input.text = '<script>alert(1)</script>\n}}}\n{: id="20000101000000-8027271"}\n#伪标签#';
  assert.deepEqual(await writer.appendTranscript(input), { status: 'applied' });
  assert(state.written.includes('\\<script\\>'));
  assert(state.written.includes('\\}\\}\\}'));
  assert(state.written.includes('\\{: id="20000101000000-8027271"\\}'));
  assert.equal((state.written.match(/\n\{:/g) || []).length, 1);
});

test('unknown reads and denied writes remain errors, never missing or successful', async () => {
  for (const message of ['network timeout', 'permission denied', 'block not found']) {
    const { state, writer, input } = await fixture();
    state.failRead = message;
    await assert.rejects(writer.appendTranscript(input), new RegExp(message));
    assert.equal(state.writes, 0);
  }
  const { state, writer, input } = await fixture();
  state.writeFails = true;
  await assert.rejects(writer.appendTranscript(input), /write denied/);
  assert.equal(state.writes, 1);
  assert.equal(state.child, false);
});

test('invalid transcript input fails before native reads; same-device concurrent retries append once', async () => {
  for (const changed of [
    { text: 'x'.repeat(100001) },
    { version: 0 },
    { updateId: 'bad' },
    { inputSha256: 'bad' },
  ]) {
    const { state, writer, input } = await fixture();
    await assert.rejects(writer.appendTranscript({ ...input, ...changed }), /输入无效/);
    assert.equal(state.reads.length, 0);
  }
  const { state, writer, input } = await fixture();
  const results = await Promise.all([
    writer.appendTranscript(input),
    writer.appendTranscript(input),
  ]);
  assert(results.every((r) => r.status === 'applied'));
  assert.equal(state.writes, 1);
});
