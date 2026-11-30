import test from 'node:test';
import assert from 'node:assert/strict';
import { PluginStorage } from '../src/plugin-storage.ts';
const transport =
  (body: unknown, status = 200) =>
  async () =>
    new Response(JSON.stringify(body), { status });
test('plugin JSON storage distinguishes absent native files, invalid JSON and errors from empty defaults', async () => {
  for (const status of [200, 202])
    assert.equal(
      await new PluginStorage(
        'ours',
        () => true,
        transport({ code: 404, msg: 'missing' }, status) as typeof fetch,
      ).read('config.json'),
      null,
    );
  await assert.rejects(
    new PluginStorage(
      'ours',
      () => true,
      transport({ code: 403, msg: 'denied' }) as typeof fetch,
    ).read('config.json'),
    /denied/,
  );
  await assert.rejects(
    new PluginStorage('ours', () => true, (async () => new Response('{')) as typeof fetch).read(
      'config.json',
    ),
  );
  assert.deepEqual(
    await new PluginStorage('ours', () => true, transport({ value: 1 }) as typeof fetch).read(
      'config.json',
    ),
    { value: 1 },
  );
});
test('storage never reports a rejected write as saved and retains readonly/path boundaries', async () => {
  await assert.rejects(
    new PluginStorage(
      'ours',
      () => true,
      transport({ code: -1, msg: 'disk full' }) as typeof fetch,
    ).write('config.json', {}),
    /disk full/,
  );
  let calls = 0;
  const s = new PluginStorage('ours', () => false, (async () => {
    calls++;
    return new Response('{}');
  }) as typeof fetch);
  await assert.rejects(s.write('config.json', {}), /只读/);
  assert.equal(calls, 0);
  await assert.rejects(s.read('../other.json'), /文件名/);
});
test('native storage timeout rejects instead of leaving drafts or settings pending forever', async () => {
  const transport = (async (_path: any, init: any) =>
    new Promise<Response>((_resolve, reject) =>
      init.signal.addEventListener('abort', () =>
        reject(new DOMException('Aborted', 'AbortError')),
      ),
    )) as typeof fetch;
  await assert.rejects(
    new PluginStorage('ours', () => true, transport, 15).write('draft.json', {}),
    /超时/,
  );
});
