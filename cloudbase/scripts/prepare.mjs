import { mkdir, readFile, writeFile, chmod, cp, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { loadConfig } from '../lib/config.mjs';

const args = process.argv.slice(2);
function option(name) { const i = args.indexOf(name); if (i < 0 || !args[i+1] || args[i+1].startsWith('--')) throw Error(`Required: ${name}`); return args[i+1]; }
const envId = option('--env'), privateDir = path.resolve(option('--private-dir')), stageDir = path.resolve(option('--stage-dir'));
if (!/^[a-z0-9][a-z0-9-]{3,100}$/.test(envId)) throw Error('Invalid environment ID');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const project = path.dirname(root);
if (privateDir === project || privateDir.startsWith(project + path.sep) || stageDir === project || stageDir.startsWith(project + path.sep)) throw Error('Use private and staging directories outside source');
await mkdir(privateDir, {recursive:true,mode:0o700}); await chmod(privateDir,0o700);
const configPath = path.join(privateDir,'config.private.json');
if (args.includes('--init')) {
  await writeFile(configPath,JSON.stringify({client_token:randomBytes(24).toString('hex'),admin_token:randomBytes(24).toString('hex'),accounts:[],allow_loopback_origins:true,allowed_origins:[]},null,2)+'\n',{flag:'wx',mode:0o600});
}
const raw = await readFile(configPath,'utf8');
loadConfig({SHIJIAN_CONFIG_JSON:raw});
if (((await stat(configPath)).mode & 0o077) !== 0) throw Error('Private configuration must have mode 600');
await mkdir(stageDir,{recursive:true,mode:0o700}); await chmod(stageDir,0o700);
for (const name of ['lib','node_modules','server.mjs','scf_bootstrap','package.json','package-lock.json']) await cp(path.join(root,name),path.join(stageDir,name),{recursive:true});
await chmod(path.join(stageDir,'scf_bootstrap'),0o700);
const deployment = {envId,functions:[{name:'shijian-receiver',dir:stageDir,type:'HTTP',runtime:'Nodejs20.19',timeout:3,memorySize:256,installDependency:false,isWaitInstall:true,entry:'server.mjs',public:true,gatewayPath:'/',buildStrategy:'zip',envVariables:{CLOUDBASE_ENV_ID:envId,NODE_ENV:'production',SHIJIAN_CONFIG_B64:Buffer.from(raw).toString('base64')}}]};
await writeFile(path.join(privateDir,'cloudbaserc.private.json'),JSON.stringify(deployment,null,2)+'\n',{mode:0o600});
await chmod(path.join(privateDir,'cloudbaserc.private.json'),0o600);
console.log('Private configuration validated and runtime staged. No cloud resources changed.');
