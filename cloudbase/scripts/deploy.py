"""Explicit CLI deployment, guarded against paid/overrun/automatic-renewal plans.
Never prints function environment variables, tokens or raw provider errors.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

parser = argparse.ArgumentParser()
parser.add_argument('--env', required=True)
parser.add_argument('--private-dir', type=Path, required=True)
parser.add_argument('--stage-dir', type=Path, required=True)
parser.add_argument('--apply-schema', action='store_true')
parser.add_argument('--migration', choices=['002_saved_text_cleanup.sql','003_image_media.sql','004_image_512k.sql'])
parser.add_argument('--update', action='store_true')
args = parser.parse_args()
root = Path(__file__).resolve().parents[1]
private = args.private_dir.resolve()
cli = ['npm','exec','--yes','--package','@cloudbase/cli@3.9.5','--','tcb']

def call(parts):
    result = subprocess.run(cli + parts + ['-e',args.env,'--json'],capture_output=True,text=True,timeout=300)
    # The file is deliberately outside the source tree and only readable by owner.
    log = private / 'last-cli.private.log'
    fd = os.open(log,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
    with os.fdopen(fd,'w') as f: f.write(result.stdout + '\n' + result.stderr)
    os.chmod(log,0o600)
    try: value = json.loads(result.stdout[result.stdout.index('{'):])
    except (ValueError, json.JSONDecodeError): raise RuntimeError('CLI did not return JSON; inspect private last-cli log locally') from None
    if result.returncode or value.get('error'): raise RuntimeError('CLI failed; inspect private last-cli log locally')
    return value.get('data',value)

def find_package(value):
    if isinstance(value,dict):
        if 'PackageId' in value: return value
        for v in value.values():
            found=find_package(v)
            if found: return found
    if isinstance(value,list):
        for v in value:
            found=find_package(v)
            if found:return found
    return None

try:
    config_path=private/'cloudbaserc.private.json'
    if not private.is_dir() or private.stat().st_mode & 0o077: raise RuntimeError('Private directory must have mode 700')
    if config_path.stat().st_mode & 0o077: raise RuntimeError('Private deployment configuration must have mode 600')
    config=json.loads(config_path.read_text())
    fn=config['functions'][0]
    if config['envId']!=args.env or fn['name']!='shijian-receiver' or Path(fn['dir']).resolve()!=args.stage_dir.resolve(): raise RuntimeError('Prepared deployment target differs; rerun prepare')
    if fn['timeout']!=3 or fn['memorySize']!=256 or fn['runtime']!='Nodejs20.19':raise RuntimeError('Free runtime settings changed')
    billing=find_package(call(['api','tcb','DescribeBillingInfo','--body',json.dumps({'EnvId':args.env})]))
    if not billing or billing.get('PackageId')!='baas_trial' or billing.get('EnableOverrun') is not False or billing.get('IsAutoRenew') is not False:raise RuntimeError('Stopped: genuine free plan, disabled overrun and disabled automatic renewal must all be verified')
    print('Verified free experience plan; overrun and automatic renewal disabled.')
    if args.apply_schema and args.migration:raise RuntimeError('Choose initial schema application or one explicit migration')
    if args.migration:
        sql=root/'sql'/args.migration
        call(['db','execute','--sql',sql.read_text()])
        print('Applied migration:',sql.name)
    if args.apply_schema:
        for sql in sorted((root/'sql').glob('*.sql')):
            call(['db','execute','--sql',sql.read_text()])
            print('Applied schema:',sql.name)
    parts=['fn','deploy','shijian-receiver','--config-file',str(config_path),'--httpFn','--runtime','Nodejs20.19','--install-dependency','false','--metadata-file',str(private/'deploy-receipt.json')]
    if args.update:parts.append('--force')
    deployed=call(parts)
    if not deployed.get('success'):raise RuntimeError('Deployment did not report success')
    domains=call(['routes','list']).get('Domains',[])
    owned=[d for d in domains if d.get('IsDefault') and any(r.get('Path')=='/' and r.get('UpstreamResourceType')=='WEB_SCF' and r.get('UpstreamResourceName')=='shijian-receiver' for r in d.get('Routes',[]))]
    if len(owned)!=1:raise RuntimeError('Receiver deployed, but its dedicated default gateway route could not be identified')
    # Gateway automatic CORS duplicates the application's strict ACAO on HTTP functions.
    # The application remains responsible for exact-origin CORS, Bearer and workspace checks.
    route={'domain':owned[0]['Domain'],'routes':[{'path':'/','enableSafeDomain':False}]}
    call(['routes','edit','--data',json.dumps(route),'--yes'])
    print('Receiver deployed; strict application CORS retained without duplicate gateway headers. Validate HTTPS and real WeChat messages before declaring acceptance.')
except (RuntimeError,OSError,KeyError,ValueError,subprocess.TimeoutExpired) as e:
    # No raw provider payload or private configuration in errors.
    print('Deployment stopped: '+(str(e) if isinstance(e,RuntimeError) else type(e).__name__),file=sys.stderr)
    sys.exit(1)
