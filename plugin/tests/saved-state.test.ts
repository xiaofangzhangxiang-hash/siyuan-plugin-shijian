import test from 'node:test';
import assert from 'node:assert/strict';
import { savedStates } from '../src/saved-state.ts';
import { NativeWriter } from '../src/native.ts';
import type { Message } from '../src/types.ts';
const id = '20000101000000-d279eba';
const message = (recordId = id): Message => ({
  id: 'message-' + recordId,
  sourceId: 'test',
  sourceName: '隔离样本',
  messageId: recordId,
  type: 'text',
  text: '合成',
  title: '',
  createdAt: '2026-11-29T12:00:00Z',
  attachments: [],
  status: 'saved',
  receipt: { recordId, destination: 'liuhui', savedAt: '2026-11-29T12:00:00Z' },
});
test('saved history remains saved after native deletion; restoration is checked again without a permanent tombstone', async () => {
  const m = message();
  const before = structuredClone(m);
  let present = false;
  assert.deepEqual(await savedStates([m], async () => present), { [id]: 'missing' });
  assert.deepEqual(m, before);
  present = true;
  assert.deepEqual(await savedStates([m], async () => present), { [id]: 'present' });
});
test('unreachable native metadata is unknown, never deletion; only saved receipts are checked once', async () => {
  let calls = 0;
  const m = message();
  const states = await savedStates(
    [m, m, { ...m, status: 'pending' }, { ...m, receipt: undefined }],
    async () => {
      calls++;
      throw Error('permission denied');
    },
  );
  assert.equal(calls, 1);
  assert.equal(states[id], 'unknown');
});
test('current page reads have at most four concurrent metadata requests and preserve every receipt', async () => {
  let inFlight = 0,
    max = 0,
    calls = 0;
  const rows = Array.from({ length: 50 }, (_, n) => message('receipt-' + n));
  const result = await savedStates(rows, async () => {
    calls++;
    inFlight++;
    max = Math.max(max, inFlight);
    await new Promise((r) => setTimeout(r, 1));
    inFlight--;
    return true;
  });
  assert.equal(calls, 50);
  assert.equal(Object.keys(result).length, 50);
  assert.equal(max, 4);
});
test('native presence requires metadata; only exact kernel absence means missing and other errors propagate', async () => {
  for (const value of [null, undefined])
    assert.equal(await new NativeWriter(async () => value).exists(id), false);
  assert.equal(await new NativeWriter(async () => ({ id })).exists(id), true);
  for (const text of [
    'block not found',
    `Content block with id [${id}] not found`,
    `未找到 ID 为 [${id}] 的内容块`,
  ]) {
    const missing = Object.assign(Error(text), { kernelCode: -1 });
    assert.equal(
      await new NativeWriter(async () => {
        throw missing;
      }).exists(id),
      false,
    );
  }
  for (const e of [
    Error('network down'),
    Object.assign(Error('block not found'), { kernelCode: 403 }),
    Object.assign(Error('permission denied'), { kernelCode: -1 }),
  ])
    await assert.rejects(
      new NativeWriter(async () => {
        throw e;
      }).exists(id),
      e,
    );
});
