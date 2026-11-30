import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeWriter, compose, digest, newId, safeURL, type API } from '../src/native.ts';
import type { Message } from '../src/types.ts';
const notebook = '20000101000000-5f21196';
const message: Message = {
  id: 'm1',
  sourceId: 'source-1',
  sourceName: '隔离测试',
  messageId: 'wx-1',
  type: 'text',
  text: '合成内容 <script>alert(1)</script>\n{: id="20000101000000-c45fa9a"}',
  title: '合成微信',
  createdAt: '2026-11-29T12:00:00+08:00',
  attachments: [],
  status: 'pending',
};
test('untrusted content is literal and URL protocols are limited', () => {
  assert.equal(safeURL('javascript:alert(1)'), '');
  assert.equal(safeURL('http://user:pass@example.com'), '');
  assert(!compose(message, [], []).includes('\n{: id='));
  assert(compose(message, [], []).includes('\\<script'));
  assert(!compose(message, [], []).includes('来源：'));
  assert(!compose(message, [], []).includes(message.createdAt));
});
test('existing fixed record outside target is refused before content read', async () => {
  const calls: string[] = [];
  const writer = new NativeWriter(async (path) => {
    calls.push(path);
    if (path.endsWith('getBlockInfo')) return { box: '20000101000000-9a09571' };
    throw Error('no');
  });
  await assert.rejects(
    writer.find(newId(), { destination: 'native', notebook }, 'a'.repeat(64)),
    /不在/,
  );
  assert.equal(calls.length, 1);
});
test(
  'live native: three modes, fixed identity, literal input, native retry without duplicate',
  { skip: process.env.SHIJIAN_LIVE_TEST !== '1' },
  async () => {
    const base = process.env.SIYUAN_TEST_URL || 'http://127.0.0.1:52095';
    const call: API = async (path, data) => {
      const r = await fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      const v = await r.json();
      if (v.code !== 0) {
        const e = new Error(v.msg || 'kernel error') as Error & { kernelCode?: number };
        e.kernelCode = v.code;
        throw e;
      }
      return v.data;
    };
    const writer = new NativeWriter(call);
    const root = newId();
    await call('/api/filetree/createDocWithMd', {
      notebook,
      path: '/拾简隔离验收-' + root.slice(-7),
      markdown: '仅合成验收数据',
      id: root,
    });
    const info = await call('/api/block/getBlockInfo', { id: root });
    const results = [];
    for (const mode of ['document', 'daily', 'append'] as const) {
      const recordId = newId(),
        key = await digest('live:' + root + ':' + mode);
      const target = {
        destination: 'native' as const,
        notebook,
        rootId: root,
        path: info.path,
        mode,
      };
      const id = await writer.save(
        { ...message, messageId: mode },
        target,
        recordId,
        key,
        [],
        ['隔离验收'],
      );
      assert.equal(id, recordId);
      assert.equal(
        await writer.save(
          { ...message, text: '故意变化，不能覆写' },
          target,
          recordId,
          key,
          [],
          [],
        ),
        recordId,
      );
      const md = await call('/api/block/getBlockKramdown', { id });
      assert(!md.kramdown.includes('故意变化'));
      results.push({ mode, id });
    }
    console.log(JSON.stringify({ isolatedRoot: root, results }));
  },
);

test('a generic kernel -1 permission failure is not absence and causes no native write', async () => {
  let writes = 0;
  const writer = new NativeWriter(async (path) => {
    if (path.endsWith('lsNotebooks')) return { notebooks: [{ id: notebook }] };
    if (path.endsWith('getBlockInfo'))
      throw Object.assign(Error('permission denied'), { kernelCode: -1 });
    if (/appendBlock|createDocWithMd/.test(path)) writes++;
    throw Error('unexpected');
  });
  await assert.rejects(
    writer.save(
      message,
      { destination: 'native', notebook, mode: 'document' },
      newId(),
      'a'.repeat(64),
      [],
      [],
    ),
    /permission denied/,
  );
  assert.equal(writes, 0);
});

test('generated text titles do not repeat the original body in native notes', () => {
  const m = { ...message, title: 'same literal body', text: 'same literal body' };
  assert.equal(compose(m, [], []).split('same literal body').length - 1, 1);
});
