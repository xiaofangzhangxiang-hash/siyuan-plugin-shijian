/** Same bounded media signatures as receiver.media.sniff; no active document/file formats. */
const extensions: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'audio/amr': '.amr',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'video/mp4': '.mp4',
};
export function checkedMedia(bytes: Uint8Array, declared: string) {
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  let mime = '';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) mime = 'image/jpeg';
  else if (head.startsWith('\x89PNG\r\n\x1a\n')) mime = 'image/png';
  else if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) mime = 'image/gif';
  else if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') mime = 'image/webp';
  else if (head.startsWith('#!AMR')) mime = 'audio/amr';
  else if (head.startsWith('ID3') || (bytes[0] === 255 && [251, 243, 242].includes(bytes[1])))
    mime = 'audio/mpeg';
  else if (head.startsWith('RIFF') && head.slice(8, 12) === 'WAVE') mime = 'audio/wav';
  else if (bytes.length > 12 && head.slice(4, 8) === 'ftyp') mime = 'video/mp4';
  if (!mime || mime !== declared.toLowerCase().split(';')[0].trim())
    throw Error('附件内容或类型不受支持，消息保留待处理');
  return { mime, extension: extensions[mime] };
}
export function mediaName(original: string, mime: string) {
  const extension = extensions[mime];
  if (!extension) throw Error('附件类型不受支持');
  const stem =
    original
      .replace(/\.[^.]*$/, '')
      .replace(/[^\p{L}\p{N}._ -]/gu, '_')
      .slice(0, 100) || '附件';
  return stem + extension;
}
