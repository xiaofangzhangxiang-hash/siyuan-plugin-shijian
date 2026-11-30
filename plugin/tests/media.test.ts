import test from 'node:test';
import assert from 'node:assert/strict';
import { checkedMedia, mediaName } from '../src/media.ts';
import { NativeWriter, digest, compose } from '../src/native.ts';
test('active files disguised by a media header cannot become native assets', async () => {
  let writes = 0;
  const old = globalThis.fetch;
  globalThis.fetch = async () => {
    writes++;
    throw Error('must not upload');
  };
  try {
    const blob = new Blob(['<html><script>private()</script>'], { type: 'image/png' });
    await assert.rejects(
      new NativeWriter().upload(blob, 'attack.html', await digest(await blob.arrayBuffer())),
      /类型/,
    );
    assert.equal(writes, 0);
  } finally {
    globalThis.fetch = old;
  }
});
test('image bytes use canonical inert names even when a remote name claims HTML or executable content', () => {
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  assert.equal(checkedMedia(png, 'image/png').extension, '.png');
  assert.equal(mediaName('attack.html', 'image/png'), 'attack.png');
  assert.equal(mediaName('attack.exe', 'image/jpeg'), 'attack.jpg');
  assert.throws(() => checkedMedia(new TextEncoder().encode('MZ-executable'), 'image/jpeg'));
});

// AMR is preserved as an original download; only the compatible copy gets a player.
test('AMR original remains a link while the WAV playback copy has an audio player', () => {
  const m = {
    id: 'test',
    sourceId: 'test',
    sourceName: '合成',
    messageId: 'test',
    type: 'voice',
    text: '合成转写。',
    title: '语音',
    createdAt: '2026-11-29T12:00:00Z',
    attachments: [],
    status: 'pending' as const,
  };
  const body = compose(
    m,
    [
      {
        path: 'assets/original.amr',
        name: '原录音.amr',
        mime: 'audio/amr',
        sha256: 'a'.repeat(64),
      },
      {
        path: 'assets/playback.wav',
        name: '播放副本.wav',
        mime: 'audio/wav',
        sha256: 'b'.repeat(64),
      },
    ],
    [],
  );
  assert(body.includes('[原录音.amr](<assets/original.amr>)'));
  assert(body.includes('<audio controls="controls" src="assets/playback.wav"></audio>'));
  assert.equal((body.match(/<audio/g) || []).length, 1);
});
