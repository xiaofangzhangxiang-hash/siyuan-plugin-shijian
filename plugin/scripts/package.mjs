import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { zipSync, unzipSync } from 'fflate';
const manifest = JSON.parse(await readFile('plugin.json', 'utf8'));
if (manifest.name !== 'siyuan-plugin-shijian' || !/^\d+\.\d+\.\d+$/.test(manifest.version))
  throw Error('Unexpected package identity');
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
if (pkg.name !== manifest.name || pkg.version !== manifest.version)
  throw Error('Manifest and package versions differ');
const files = {
  'index.js': 'dist/index.js',
  'index.css': 'dist/index.css',
  'plugin.json': 'plugin.json',
  'README.md': 'README.release.md',
  LICENSE: 'LICENSE',
  'THIRD_PARTY_NOTICES.md': 'THIRD_PARTY_NOTICES.md',
  'icon.png': 'icon.png',
  'preview.png': 'preview.png',
  'i18n/zh_CN.json': 'i18n/zh_CN.json',
  'i18n/en_US.json': 'i18n/en_US.json',
};
const entries = {};
for (const [name, path] of Object.entries(files))
  entries[name] = new Uint8Array(await readFile(path));
for (const [file, w, h, max] of [
  ['icon.png', 160, 160, 65536],
  ['preview.png', 1024, 768, 524288],
]) {
  const b = Buffer.from(entries[file]);
  if (
    b.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
    b.readUInt32BE(16) !== w ||
    b.readUInt32BE(20) !== h ||
    b.length > max
  )
    throw Error('Invalid packaged image ' + file);
}
if (/\/Users\/|(?:file|codex):\/\//.test(Buffer.from(entries['README.md']).toString()))
  throw Error('Private local path in public README');
const bytes = zipSync(entries, { level: 6, mtime: new Date(2026, 0, 1), os: 0 });
const check = unzipSync(bytes);
for (const [n, b] of Object.entries(entries))
  if (!Buffer.from(check[n]).equals(Buffer.from(b))) throw Error('Archive verification failed');
await mkdir('artifacts', { recursive: true });
await writeFile('artifacts/package.zip', bytes);
await writeFile(`artifacts/shijian-${manifest.version}.zip`, bytes);
console.log(
  `Candidate plugin ${manifest.version}: ${bytes.length} bytes, ${Object.keys(entries).length} files; no publication`,
);
