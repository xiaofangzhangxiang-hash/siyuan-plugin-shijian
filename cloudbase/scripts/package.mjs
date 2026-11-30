import {readFile,readdir,mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {zipSync,unzipSync} from '../../plugin/node_modules/fflate/esm/browser.js';
const project=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const manifest=JSON.parse(await readFile(path.join(project,'plugin/plugin.json'),'utf8'));
const deny=new Set(['node_modules','__pycache__','artifacts','.git','dist','private','config','.venv','.pytest_cache']);
async function walk(dir){const out=[];for(const e of await readdir(path.join(project,dir),{withFileTypes:true})){if(deny.has(e.name)||e.name.startsWith('.'))continue;const f=path.join(dir,e.name);if(e.isDirectory())out.push(...await walk(f));else if(e.isFile()&&!/\.(log|pyc|sqlite3?)$/.test(e.name)&&!e.name.includes('.private.'))out.push(f);}return out;}
const files=[...await walk('cloudbase'),...await walk('plugin'),...await walk('docs'),'README.md','AGENTS.md','LICENSE','CHANGELOG.md',`plugin/artifacts/shijian-${manifest.version}.zip`];
const entries={},hashes={};
for(const f of files){const b=await readFile(path.join(project,f));entries[f]=new Uint8Array(b);hashes[f]=createHash('sha256').update(b).digest('hex');}
entries['source-manifest.json']=new TextEncoder().encode(JSON.stringify({plugin:manifest.version,cloudbase:'0.1.0',protocol:1,validation:{realWechatTextNativeAccepted:true,mediaAccepted:false,liuhuiAccepted:true,liuhuiTextAccepted:true,realWechatImageAccepted:true,firstImageNeededManualBackendRecovery:true,afterFixFreshUnattendedImage:"not-tested",offlineAccepted:false},files:hashes},null,2)+'\n');
const bytes=zipSync(entries,{level:6,mtime:new Date(2026,0,1),os:0});const checked=unzipSync(bytes);
for(const [f,b] of Object.entries(entries))if(!Buffer.from(checked[f]).equals(Buffer.from(b)))throw Error('Archive validation failed');
await mkdir(path.join(project,'artifacts'),{recursive:true});
await writeFile(path.join(project,`artifacts/shijian-cloudbase-source-${manifest.version}.zip`),bytes);
console.log(`CloudBase source candidate ${manifest.version}: ${Object.keys(entries).length} files, ${bytes.length} bytes; no secrets or installed dependencies included.`);
