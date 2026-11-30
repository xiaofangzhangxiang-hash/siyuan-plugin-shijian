"""Create/verify one private media bucket using a temporary SCF, then remove it.
Only this script's random Event function is ever deployed/deleted. No HTTP route.
"""
import argparse
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tempfile

CLI = ['npm', 'exec', '--yes', '--package', '@cloudbase/cli@3.9.5', '--', 'tcb']


def find_package(value):
    if isinstance(value, dict):
        if 'PackageId' in value:
            return value
        for child in value.values():
            found = find_package(child)
            if found:
                return found
    if isinstance(value, list):
        for child in value:
            found = find_package(child)
            if found:
                return found
    return None


def run(args):
    root = Path(__file__).resolve().parents[1]
    project = root.parent
    private = args.private_dir.expanduser().resolve()
    if not re.fullmatch(r'[a-z0-9][a-z0-9-]{3,100}', args.env):
        raise RuntimeError('Invalid environment ID')
    if private == project or project in private.parents:
        raise RuntimeError('Private directory must be outside source')
    private.mkdir(mode=0o700, parents=True, exist_ok=True)
    if private.stat().st_mode & 0o077:
        raise RuntimeError('Private directory must have mode 700')
    log = private / 'storage-setup.private.log'
    if log.is_symlink():
        raise RuntimeError('Private log must not be a symlink')

    def call(parts):
        result = subprocess.run(CLI + parts + ['-e', args.env, '--json'],
                                capture_output=True, text=True, timeout=300)
        fd = os.open(log, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'w') as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write(result.stdout + '\n' + result.stderr + '\n')
        try:
            value = json.loads(result.stdout[result.stdout.index('{'):])
        except (ValueError, json.JSONDecodeError):
            raise RuntimeError('CLI returned no JSON; inspect private storage setup log') from None
        if result.returncode or value.get('error'):
            raise RuntimeError('CLI failed; inspect private storage setup log')
        return value.get('data', value)

    billing = find_package(call(['api', 'tcb', 'DescribeBillingInfo', '--body', json.dumps({'EnvId': args.env})]))
    if not billing or billing.get('PackageId') != 'baas_trial' or billing.get('EnableOverrun') is not False or billing.get('IsAutoRenew') is not False:
        raise RuntimeError('Stopped: genuine free plan, disabled overrun and disabled automatic renewal must all be verified')
    # Verify the installed compatibility seam without installing new dependencies.
    deps = root / 'node_modules'
    for package, version in [('@cloudbase/node-sdk', '4.2.1'), ('@cloudbase/js-sdk', '3.10.4')]:
        if json.loads((deps / package / 'package.json').read_text()).get('version') != version:
            raise RuntimeError('SDK version differs; compatibility seam needs review')
    name = 'shijian-storage-setup-' + secrets.token_hex(16)
    # Read only function metadata, never existing function configuration/secrets.
    # Do not infer an empty environment from missing/null/partial list responses.
    offset = 0
    expected_total = None
    seen = set()
    while True:
        page = call(['fn', 'list', '--limit', '20', '--offset', str(offset)])
        if not isinstance(page, dict) or not isinstance(page.get('Functions'), list):
            raise RuntimeError('Function absence could not be verified')
        rows, total = page['Functions'], page.get('TotalCount')
        if type(total) is not int or total < 0 or len(rows) > 20:
            raise RuntimeError('Function pagination could not be verified')
        if expected_total is None:
            expected_total = total
        if total != expected_total or offset + len(rows) > total:
            raise RuntimeError('Function inventory changed or was incomplete; retry')
        for row in rows:
            if not isinstance(row, dict) or row.get('Namespace') != args.env or not isinstance(row.get('FunctionName'), str) or not row['FunctionName']:
                raise RuntimeError('Function inventory identity could not be verified')
            existing_name = row['FunctionName']
            if existing_name == name:
                raise RuntimeError('Random function name already exists; no deployment or deletion attempted')
            if existing_name in seen:
                raise RuntimeError('Function pagination repeated a row; retry')
            seen.add(existing_name)
        offset += len(rows)
        if offset == total:
            break
        if not rows or offset >= 20000:
            raise RuntimeError('Function inventory was incomplete or exceeded the bounded scan')
    absence_verified = True
    attempted = False
    cleanup_pending = False
    success = False
    # All function contents are SDK dependencies and the fixed template only.
    with tempfile.TemporaryDirectory(prefix='shijian-storage-', dir=private) as tmp:
        stage = Path(tmp)
        shutil.copytree(deps, stage / 'node_modules', symlinks=False)
        shutil.copyfile(root / 'scripts/storage-setup.cjs', stage / 'index.js')
        (stage / 'package.json').write_text('{"private":true,"type":"commonjs"}\n')
        config = stage / 'cloudbaserc.json'
        config.write_text(json.dumps({'envId': args.env, 'functions': [{
            'name': name, 'dir': str(stage), 'type': 'Event', 'runtime': 'Nodejs20.19',
            'timeout': 3, 'memorySize': 256, 'handler': 'index.main', 'public': False,
            'installDependency': False, 'isWaitInstall': True, 'buildStrategy': 'zip',
            'envVariables': {'CLOUDBASE_ENV_ID': args.env}
        }]}))
        os.chmod(config, 0o600)
        try:
            # Set before the request: a timeout can still leave the deployment created.
            attempted = True
            deployed = call(['fn', 'deploy', name, '--config-file', str(config), '--runtime', 'Nodejs20.19', '--install-dependency', 'false'])
            if not deployed.get('success'):
                raise RuntimeError('Temporary function deployment did not report success')
            event = {'allowLimitUpgrade': True} if args.upgrade_image_limit else {}
            result = call(['fn', 'invoke', name, '-d', json.dumps(event)])
            safe = extract_result(result)
            if result.get('InvokeResult') != 0 or result.get('ErrMsg') or not safe or safe.get('ok') is not True or safe.get('private') is not True or safe.get('bucket') != 'shijian-media' or safe.get('fileSizeLimit') != 524288 or sorted(safe.get('allowedMimeTypes', [])) != sorted(['image/jpeg', 'image/png', 'image/gif', 'image/webp']):
                raise RuntimeError('Storage policy verification failed; inspect private storage setup log')
            success = True
        finally:
            if attempted and absence_verified and re.fullmatch(r'shijian-storage-setup-[0-9a-f]{32}', name):
                try:
                    deleted = call(['fn', 'delete', name])
                    if deleted.get('message') != 'Function deleted':
                        raise RuntimeError('Temporary function deletion was not confirmed')
                except (RuntimeError, OSError, subprocess.TimeoutExpired):
                    cleanup_pending = True
                    print(json.dumps({'ok': False, 'cleanupPending': name}), file=sys.stderr)
    if cleanup_pending:
        raise RuntimeError('Temporary function cleanup needs retry using only the reported name')
    if success:
        print(json.dumps({'ok': True, 'bucket': 'shijian-media', 'private': True, 'temporaryFunctionRemoved': True}))


def extract_result(value):
    if isinstance(value, str):
        try:
            return extract_result(json.loads(value))
        except (ValueError, TypeError):
            return None
    if isinstance(value, dict):
        if 'ok' in value and 'private' in value:
            return value
        for key in ('safe_ret', 'FunctionRetMsg', 'RetMsg', 'Result', 'RunResult', 'data', 'result'):
            if key in value:
                found = extract_result(value[key])
                if found:
                    return found
    return None


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--env', required=True)
    parser.add_argument('--private-dir', type=Path, required=True)
    parser.add_argument('--upgrade-image-limit', action='store_true', help='Explicitly upgrade only the matching private 256 KiB image bucket to 512 KiB')
    try:
        run(parser.parse_args())
    except (RuntimeError, OSError, KeyError, ValueError, subprocess.TimeoutExpired) as error:
        print('Storage setup stopped: ' + (str(error) if isinstance(error, RuntimeError) else type(error).__name__), file=sys.stderr)
        sys.exit(1)
