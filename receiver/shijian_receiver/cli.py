"""Explicit local management; never reads or writes a SiYuan workspace."""
from __future__ import annotations
import argparse
import json
import os
from pathlib import Path
import secrets
import string
import shutil
import sqlite3
from .config import Settings
from .db import Store

def main():
    parser=argparse.ArgumentParser(prog='python -m shijian_receiver.cli')
    sub=parser.add_subparsers(dest='action',required=True)
    init=sub.add_parser('init',help='生成仅本机可读的新配置；不打印密钥')
    init.add_argument('--output',type=Path,required=True)
    init.add_argument('--accounts',type=int,default=1,choices=range(1,21))
    backup=sub.add_parser('backup',help='一致备份SQLite和媒体，不含凭据配置')
    backup.add_argument('--config',required=True)
    backup.add_argument('--output',type=Path,required=True)
    restore=sub.add_parser('restore',help='只恢复到不存在的新目录，不覆盖运行数据')
    restore.add_argument('--backup',type=Path,required=True)
    restore.add_argument('--output',type=Path,required=True)
    cleanup=sub.add_parser('cleanup',help='按保留期清理已确认正文/附件，保留来源及回执')
    cleanup.add_argument('--config',required=True)
    args=parser.parse_args()
    if args.action=='init':
        args.output.parent.mkdir(parents=True,exist_ok=True)
        fd=os.open(args.output,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
        config={'client_token':secrets.token_urlsafe(32),'admin_token':secrets.token_urlsafe(32),'data_dir':'/data','allowed_origins':[],'allow_loopback_origins':True,'transcription_enabled':False,
                'accounts':[{'source_id':secrets.token_hex(12),'name':f'我的公众号{i+1}','app_id':'REPLACE_WITH_APPID','recipient_id':'REPLACE_WITH_ORIGINAL_ID','callback_token':''.join(secrets.choice(string.ascii_letters+string.digits) for _ in range(32)),'encoding_aes_key':'REPLACE_WITH_43_CHARACTER_ENCODING_AES_KEY','encryption':'aes','app_secret':None,'media_permission':'unknown'} for i in range(args.accounts)]}
        with os.fdopen(fd,'w') as f:json.dump(config,f,ensure_ascii=False,indent=2);f.write('\n')
        print('已生成私有配置。填写各公众号AppID、原始ID和AESKey后再启动；密钥未打印。')
    elif args.action=='backup':
        Store(Settings.load(args.config),recover=False).backup(args.output)
        print('数据与媒体备份完成；公众号凭据配置须另行安全保管。')
    elif args.action=='restore':
        source=args.backup.resolve();dest=args.output.resolve()
        if any(p.is_symlink() for p in source.rglob('*')):raise SystemExit('备份包含符号链接，拒绝恢复')
        if dest.exists():raise SystemExit('拒绝覆盖：恢复目标必须不存在')
        with sqlite3.connect(f'file:{source / "receiver.sqlite3"}?mode=ro',uri=True) as db:
            if db.execute('PRAGMA integrity_check').fetchone()[0]!='ok':raise SystemExit('备份数据库校验失败')
            rows=db.execute("SELECT path,sha256 FROM media WHERE status='ready'").fetchall()
        import hashlib
        for path,sha in rows:
            if not path or len(path)!=64 or any(c not in '0123456789abcdef' for c in path):raise SystemExit('非法附件路径')
            asset=source/'media'/path
            if asset.is_symlink() or hashlib.sha256(asset.read_bytes()).hexdigest()!=sha:raise SystemExit('备份附件校验失败')
        shutil.copytree(source,dest,symlinks=False)
        os.chmod(dest,0o700);os.chmod(dest/'receiver.sqlite3',0o600)
        print('已恢复到新目录并核对数据库与附件。尚未切换运行服务；凭据须另行恢复。')
    elif args.action=='cleanup':
        Store(Settings.load(args.config),recover=False).cleanup()
        print('已按保留规则清理确认成功的暂存；未处理消息和去重回执保留。')
if __name__=='__main__':main()
