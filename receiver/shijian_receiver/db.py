from __future__ import annotations
import contextlib
import hashlib
import json
import os
import re
import secrets
import sqlite3
import threading
import time
from pathlib import Path
from .config import Settings
from .audio_store import AudioStore, AUDIO_SCHEMA

SCHEMA = '''
CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bindings(source_id TEXT PRIMARY KEY, sender TEXT, code_hash TEXT, expires REAL, attempts INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, source_id TEXT NOT NULL, message_id TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', error TEXT, operation TEXT, receipt TEXT, saved_at REAL, UNIQUE(source_id,message_id));
CREATE INDEX IF NOT EXISTS message_status ON messages(status,seq);
CREATE INDEX IF NOT EXISTS message_source ON messages(source_id,seq);
CREATE TABLE IF NOT EXISTS media(id TEXT PRIMARY KEY,message_id TEXT NOT NULL REFERENCES messages(id), source_id TEXT NOT NULL, wechat_media_id TEXT NOT NULL,name TEXT NOT NULL,mime TEXT NOT NULL DEFAULT 'application/octet-stream',size INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT 'pending',sha256 TEXT,path TEXT,error TEXT,attempts INTEGER NOT NULL DEFAULT 0,next_attempt REAL NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS media_pending ON media(status,next_attempt);

'''

class Conflict(Exception):
    pass

class Store(AudioStore):
    def __init__(self, settings: Settings, *, recover=True):
        self.settings = settings
        self.root = settings.data_dir.resolve()
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(self.root, 0o700)
        self.assets = self.root / 'media'
        self.assets.mkdir(exist_ok=True, mode=0o700)
        self.path = self.root / 'receiver.sqlite3'
        self.lock = threading.RLock()
        with self.connect() as db:
            version = db.execute('PRAGMA user_version').fetchone()[0]
            if version > 2:
                raise RuntimeError('Database is newer than this receiver; rollback refused')
            if version==0:
                db.execute('BEGIN IMMEDIATE')
                for statement in SCHEMA.split(';'):
                    if statement.strip():db.execute(statement)
                db.execute('PRAGMA user_version=1')
                version=1
            if version==1:
                if not db.in_transaction:db.execute('BEGIN IMMEDIATE')
                for statement in AUDIO_SCHEMA:db.execute(statement)
                db.execute('PRAGMA user_version=2')
            db.execute("INSERT OR IGNORE INTO metadata VALUES('instance_id',?)", (secrets.token_hex(16),))
            for account in settings.accounts:
                key='source_identity:'+account.source_id
                identity=hashlib.sha256((account.app_id+'\0'+account.recipient_id).encode()).hexdigest()
                old=db.execute('SELECT value FROM metadata WHERE key=?',(key,)).fetchone()
                if old and old[0]!=identity: raise ValueError('Stable source_id cannot be reassigned to another WeChat account')
                db.execute('INSERT OR IGNORE INTO metadata VALUES(?,?)',(key,identity))
                verification_key='callback_config:'+account.source_id
                verification_hash=hashlib.sha256((account.callback_token+'\0'+str(account.encoding_aes_key)+'\0'+account.encryption).encode()).hexdigest()
                old_verification=db.execute('SELECT value FROM metadata WHERE key=?',(verification_key,)).fetchone()
                if not old_verification or old_verification[0]!=verification_hash:
                    db.execute('DELETE FROM metadata WHERE key=?',('verified:'+account.source_id,))
                    db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)',(verification_key,verification_hash))
        os.chmod(self.path, 0o600)
        if recover:
            self._clean_partial_files()
            self.recover_published()
            self.queue_ready_audio()

    @contextlib.contextmanager
    def connect(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA journal_mode=WAL')
        db.execute('PRAGMA synchronous=FULL')
        db.execute('PRAGMA foreign_keys=ON')
        try:
            yield db
            db.commit()
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()

    @contextlib.contextmanager
    def transaction(self):
        with self.lock, self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            yield db

    def metadata(self, key):
        with self.connect() as db:
            r = db.execute('SELECT value FROM metadata WHERE key=?', (key,)).fetchone()
            return r[0] if r else None

    def claim_workspace(self, workspace):
        with self.transaction() as db:
            old = db.execute("SELECT value FROM metadata WHERE key='workspace_id'").fetchone()
            if old and old[0] != workspace:
                raise Conflict('此队列已绑定另一个工作空间，拒绝消费')
            db.execute("INSERT OR IGNORE INTO metadata VALUES('workspace_id',?)", (workspace,))
        return workspace

    def binding(self, source):
        with self.connect() as db:
            r = db.execute('SELECT * FROM bindings WHERE source_id=?', (source,)).fetchone()
            return dict(r) if r else {}

    def new_binding(self, source):
        code = 'SJ-' + secrets.token_hex(16).upper()
        expires = time.time() + 300
        digest = hashlib.sha256(code.encode()).hexdigest()
        with self.transaction() as db:
            db.execute('INSERT INTO bindings(source_id,code_hash,expires,attempts) VALUES(?,?,?,0) ON CONFLICT(source_id) DO UPDATE SET code_hash=excluded.code_hash, expires=excluded.expires, attempts=0', (source,digest,expires))
        return code, expires

    def revoke(self, source):
        with self.transaction() as db:
            db.execute('DELETE FROM bindings WHERE source_id=?', (source,))

    def authorize(self, source, sender, text):
        """No unauthorized payload or attachment is persisted, including binding attempts."""
        with self.transaction() as db:
            r = db.execute('SELECT * FROM bindings WHERE source_id=?', (source,)).fetchone()
            # A binding code is control data even if sent by the currently bound user.
            if text and re.fullmatch(r'SJ-[A-F0-9]{32}',text.strip()):
                if r and r['code_hash'] and r['expires'] >= time.time() and r['attempts'] < 8:
                    match = secrets.compare_digest(r['code_hash'],hashlib.sha256(text.strip().encode()).hexdigest())
                    if match:
                        db.execute('UPDATE bindings SET sender=?,code_hash=NULL,expires=NULL,attempts=0 WHERE source_id=?',(sender,source))
                    else:
                        db.execute('UPDATE bindings SET attempts=attempts+1 WHERE source_id=?',(source,))
                return False
            return bool(r and r['sender'] and secrets.compare_digest(r['sender'],sender))

    def insert(self, source, message_id, payload, media, sender=None):
        iid = self.metadata('instance_id')
        msg_id = hashlib.sha256(f'{iid}\0{source}\0{message_id}'.encode()).hexdigest()
        with self.transaction() as db:
            if sender is not None:
                binding=db.execute('SELECT sender FROM bindings WHERE source_id=?',(source,)).fetchone()
                if not binding or not binding['sender'] or not secrets.compare_digest(binding['sender'],sender):return None,False
            found = db.execute('SELECT id FROM messages WHERE source_id=? AND message_id=?',(source,message_id)).fetchone()
            if found:
                return found[0], False
            if db.execute("SELECT count(*) FROM messages WHERE status!='saved'").fetchone()[0] >= self.settings.max_messages:
                raise Conflict('暂存消息已达上限，请整理并执行清理')
            used = sum(p.stat().st_size for p in self.root.rglob('*') if p.is_file())
            if used + len(json.dumps(payload).encode()) >= self.settings.max_storage_bytes:
                raise Conflict('暂存空间已达上限')
            db.execute('INSERT INTO messages(id,source_id,message_id,payload) VALUES(?,?,?,?)',(msg_id,source,message_id,json.dumps(payload,ensure_ascii=False)))
            for idx, m in enumerate(media):
                aid = hashlib.sha256(f'{msg_id}:{idx}'.encode()).hexdigest()
                db.execute('INSERT INTO media(id,message_id,source_id,wechat_media_id,name,mime) VALUES(?,?,?,?,?,?)',(aid,msg_id,source,m['media_id'],m['name'],m['mime']))
        return msg_id, True

    def message(self, r, db):
        p = json.loads(r['payload'])
        p.update(id=r['id'],sourceId=r['source_id'],messageId=r['message_id'],status=r['status'])
        p['attachments'] = [dict(id=m['id'],name=m['name'],mime=m['mime'],size=m['size'],status=m['status'],sha256=m['sha256'],error=m['error'],role=m['role'],errorCode=m['error_code'],retryable=bool(m['retryable']),providerCode=m['provider_code']) for m in db.execute('SELECT * FROM media WHERE message_id=? ORDER BY id',(r['id'],))]
        if p.get('type')=='voice':p['transcription']=self.transcription(r['id'],db)
        if r['error']:
            p['error'] = r['error']
        if r['operation']:
            p['operation'] = json.loads(r['operation'])
        if r['receipt']:
            p['receipt'] = json.loads(r['receipt'])
        return p

    def get(self, msg_id):
        with self.connect() as db:
            r=db.execute('SELECT * FROM messages WHERE id=?',(msg_id,)).fetchone()
            if not r:
                raise KeyError(msg_id)
            return self.message(r,db)

    def list(self, status, source, q, cursor, limit):
        conditions=[]; args=[]
        if status!='all': conditions.append('status=?');args.append(status)
        if source: conditions.append('source_id=?');args.append(source)
        if q: conditions.append('instr(payload,?)>0');args.append(q)
        where=' AND '.join(conditions) or '1=1'
        with self.connect() as db:
            total=db.execute('SELECT count(*) FROM messages WHERE '+where,args).fetchone()[0]
            rows=db.execute('SELECT * FROM messages WHERE '+where+' AND seq>? ORDER BY seq LIMIT ?',args+[cursor,limit+1]).fetchall()
            return {'items':[self.message(r,db) for r in rows[:limit]],'total':total,'nextCursor':str(rows[limit-1]['seq']) if len(rows)>limit else None}

    def claim(self, msg_id, operation_id, record_id, target, owner):
        with self.transaction() as db:
            r=db.execute('SELECT * FROM messages WHERE id=?',(msg_id,)).fetchone()
            if not r: raise KeyError(msg_id)
            if r['status'] in ('saved','ignored'): raise Conflict('消息已保存或忽略')
            pending=db.execute("SELECT count(*) FROM media WHERE message_id=? AND status!='ready'",(msg_id,)).fetchone()[0]
            if pending: raise Conflict('附件尚未完整取得，不能确认收录')
            audio=db.execute('SELECT status,version FROM audio_jobs WHERE message_id=?',(msg_id,)).fetchone()
            if self.settings.transcription_enabled and audio and audio['status'] in ('queued','running'):raise Conflict('录音正在离线转写，请稍后收录')
            old=json.loads(r['operation']) if r['operation'] else None
            if old:
                if old['owner']!=owner and old['leaseUntil']>time.time(): raise Conflict('另一设备正在处理，请稍后核对原有记录')
                # Resume the SAME record and destination, even when the requester proposed a fresh ID.
                old['generation']=old.get('generation',1)+(old['owner']!=owner)
                old['owner']=owner; old['leaseUntil']=time.time()+self.settings.lease_seconds
                op=old
            else:
                op={'id':operation_id,'recordId':record_id,'target':target,'owner':owner,'generation':1,'leaseUntil':time.time()+self.settings.lease_seconds,'contentVersion':audio['version'] if audio and audio['status']=='ready' else 0}
            db.execute("UPDATE messages SET operation=?,status='pending',error=NULL WHERE id=?",(json.dumps(op),msg_id))
        return self.get(msg_id)

    def ack(self, msg_id, operation_id, record_id, destination, owner, generation, recovered=False):
        with self.transaction() as db:
            r=db.execute('SELECT * FROM messages WHERE id=?',(msg_id,)).fetchone()
            if not r: raise KeyError(msg_id)
            op=json.loads(r['operation']) if r['operation'] else {}
            if op.get('id')!=operation_id or (not recovered and op.get('recordId')!=record_id) or op.get('target',{}).get('destination')!=destination:
                raise Conflict('确认结果与冻结保存操作不一致')
            if r['status']=='saved':
                receipt=json.loads(r['receipt'])
                if receipt['recordId']!=record_id or receipt['destination']!=destination: raise Conflict('已完成确认与本次结果不符')
                return receipt
            if op.get('owner')!=owner or op.get('generation')!=generation: raise Conflict('保存租约已变化，请重新领取并核对原有记录')
            if r['status']=='ignored': raise Conflict('消息已忽略')
            if db.execute("SELECT count(*) FROM media WHERE message_id=? AND status!='ready'",(msg_id,)).fetchone()[0]: raise Conflict('附件未完整取得')
            receipt={'recordId':record_id,'plannedRecordId':op['recordId'],'recovered':bool(recovered),'destination':destination,'savedAt':time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime())}
            db.execute("UPDATE messages SET status='saved',error=NULL,receipt=?,saved_at=? WHERE id=?",(json.dumps(receipt),time.time(),msg_id))
            self._enqueue_transcription_update(db,msg_id)
        return receipt

    def failure(self, msg_id, operation_id, error, owner, generation):
        with self.transaction() as db:
            r=db.execute('SELECT operation FROM messages WHERE id=?',(msg_id,)).fetchone()
            if not r: raise KeyError(msg_id)
            op=json.loads(r[0]) if r[0] else {}
            if op.get('id')!=operation_id or op.get('owner')!=owner or op.get('generation')!=generation: raise Conflict('操作标识或保存租约不符')
            # Never accept raw plugin/HTTP diagnostics that could contain tokens or private bodies.
            db.execute("UPDATE messages SET status='failed',error='保存未完成，请核对原有记录后重试' WHERE id=? AND status!='saved'",(msg_id,))

    def ignore(self, msg_id):
        with self.transaction() as db:
            r=db.execute('SELECT status,operation FROM messages WHERE id=?',(msg_id,)).fetchone()
            if not r: raise KeyError(msg_id)
            if r['status']=='saved' or r['operation']: raise Conflict('已有保存操作，先核对结果，不能忽略')
            db.execute("UPDATE messages SET status='ignored',error=NULL WHERE id=?",(msg_id,))

    def retry(self, msg_id):
        with self.transaction() as db:
            r=db.execute('SELECT status FROM messages WHERE id=?',(msg_id,)).fetchone()
            if not r: raise KeyError(msg_id)
            if r['status']=='saved': raise Conflict('已保存消息不能作为失败重试')
            db.execute("UPDATE messages SET status='pending',error=NULL WHERE id=?",(msg_id,))
            db.execute("UPDATE media SET status='pending',error=NULL,error_code=NULL,provider_code=NULL,attempts=0,next_attempt=0 WHERE message_id=? AND role='original' AND status='failed'",(msg_id,))
            for media in db.execute("SELECT id FROM media WHERE message_id=? AND role='original' AND status='ready'",(msg_id,)).fetchall():self._queue_audio(db,media['id'])
        return self.get(msg_id)

    def copy_message(self, msg_id, copy_id):
        with self.transaction() as db:
            row=db.execute('SELECT * FROM messages WHERE id=?',(msg_id,)).fetchone()
            if not row: raise KeyError(msg_id)
            if row['status']!='saved': raise Conflict('只有已保存消息可以明确再存一份')
            payload=json.loads(row['payload'])
            if payload.get('title')=='已清理暂存正文': raise Conflict('暂存正文已按保留规则清理，请从原生笔记复制')
            identity=row['message_id']+':copy:'+copy_id
            iid=db.execute("SELECT value FROM metadata WHERE key='instance_id'").fetchone()[0]
            nid=hashlib.sha256(f"{iid}\0{row['source_id']}\0{identity}".encode()).hexdigest()
            old=db.execute('SELECT id FROM messages WHERE id=?',(nid,)).fetchone()
            if old: return self.get(nid)
            if db.execute("SELECT count(*) FROM messages WHERE status!='saved'").fetchone()[0]>=self.settings.max_messages: raise Conflict('暂存消息已达上限，请整理并执行清理')
            used=sum(p.stat().st_size for p in self.root.rglob('*') if p.is_file())
            if used+len(row['payload'].encode())+2048>=self.settings.max_storage_bytes: raise Conflict('暂存空间已达上限')
            db.execute('INSERT INTO messages(id,source_id,message_id,payload) VALUES(?,?,?,?)',(nid,row['source_id'],identity,row['payload']))
            copied_media={}
            for idx,m in enumerate(db.execute('SELECT * FROM media WHERE message_id=?',(msg_id,)).fetchall()):
                aid=hashlib.sha256(f'{nid}:{idx}'.encode()).hexdigest()
                db.execute('INSERT INTO media(id,message_id,source_id,wechat_media_id,name,mime,size,status,sha256,path,role,error_code,retryable,provider_code) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',(aid,nid,m['source_id'],m['wechat_media_id'],m['name'],m['mime'],m['size'],m['status'],m['sha256'],m['path'],m['role'],m['error_code'],m['retryable'],m['provider_code']))
                copied_media[m['id']]=aid
            audio=db.execute("SELECT * FROM audio_jobs WHERE message_id=? AND status IN('ready','failed')",(msg_id,)).fetchone()
            if audio and audio['media_id'] in copied_media:
                db.execute('INSERT INTO audio_jobs(media_id,message_id,version,status,input_sha256,text,error_code,retryable,metrics,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',(copied_media[audio['media_id']],nid,audio['version'],audio['status'],audio['input_sha256'],audio['text'],audio['error_code'],audio['retryable'],audio['metrics'],time.time()))
        return self.get(nid)

    def media_row(self, aid):
        with self.connect() as db:
            r=db.execute('SELECT * FROM media WHERE id=?',(aid,)).fetchone()
            if not r: raise KeyError(aid)
            return dict(r)

    def next_media(self):
        with self.connect() as db:
            r=db.execute("SELECT * FROM media WHERE status='pending' AND role='original' AND next_attempt<=? ORDER BY next_attempt,id LIMIT 1",(time.time(),)).fetchone()
            return dict(r) if r else None

    def finish_media(self, aid, content, mime):
        with self.lock:
            return self._finish_media(aid,content,mime)

    def _finish_media(self, aid, content, mime):
        sha=hashlib.sha256(content).hexdigest(); path=self.assets/aid
        with self.connect() as db:
            existing=db.execute('SELECT status,sha256 FROM media WHERE id=?',(aid,)).fetchone()
            if existing and existing['status']=='ready' and existing['sha256']!=sha:raise Conflict('已发布附件不可改写')
        if not content or len(content)>self.settings.max_media_bytes: raise ValueError('媒体为空或超过大小上限')
        used=sum(p.stat().st_size for p in self.root.rglob('*') if p.is_file())
        if used+len(content)>self.settings.max_storage_bytes: raise ValueError('暂存空间已达上限')
        tmp=self.assets/(aid+'.part')
        with open(tmp,'wb') as f:
            os.chmod(tmp,0o600); f.write(content);f.flush();os.fsync(f.fileno())
        tmp.replace(path)
        if os.name=='posix':
            directory=os.open(self.assets,os.O_RDONLY)
            try:os.fsync(directory)
            finally:os.close(directory)
        with self.transaction() as db:
            extension={'image/jpeg':'.jpg','image/png':'.png','image/gif':'.gif','image/webp':'.webp','audio/amr':'.amr','audio/mpeg':'.mp3','audio/wav':'.wav','video/mp4':'.mp4'}[mime]
            old=db.execute('SELECT name FROM media WHERE id=?',(aid,)).fetchone()
            name=Path(old[0]).stem+extension
            db.execute("UPDATE media SET status='ready',size=?,mime=?,name=?,sha256=?,path=?,error=NULL,error_code=NULL,provider_code=NULL,retryable=1 WHERE id=?",(len(content),mime,name,sha,aid,aid))
            db.execute("UPDATE messages SET status='pending',error=NULL WHERE id=(SELECT message_id FROM media WHERE id=?) AND status='failed' AND operation IS NULL",(aid,))
            self._queue_audio(db,aid)

    def recover_published(self, aid=None):
        """Recover rename-before-DB-commit without re-requesting expiring WeChat media."""
        from .media import sniff
        with self.lock, self.connect() as db:
            rows=db.execute("SELECT * FROM media WHERE status!='ready'"+(" AND id=?" if aid else ''),([aid] if aid else [])).fetchall()
            recovered=False
            for row in rows:
                if not re_safe_asset(row['id']): continue
                path=self.assets/row['id']
                if path.is_symlink() or not path.is_file() or path.stat().st_size>self.settings.max_media_bytes: continue
                content=path.read_bytes()
                try: mime=sniff(content,row['mime'])
                except Exception: continue
                sha=hashlib.sha256(content).hexdigest()
                extension={'image/jpeg':'.jpg','image/png':'.png','image/gif':'.gif','image/webp':'.webp','audio/amr':'.amr','audio/mpeg':'.mp3','audio/wav':'.wav','video/mp4':'.mp4'}[mime]
                name=Path(row['name']).stem+extension
                db.execute("UPDATE media SET status='ready',size=?,mime=?,name=?,sha256=?,path=?,error=NULL,error_code=NULL,provider_code=NULL,retryable=1 WHERE id=?",(len(content),mime,name,sha,row['id'],row['id']))
                db.execute("UPDATE messages SET status='pending',error=NULL WHERE id=? AND status='failed' AND operation IS NULL",(row['message_id'],))
                self._queue_audio(db,row['id'])
                recovered=True
            return recovered

    def fail_media(self, aid, code='network_error', retryable=True, provider_code=None):
        with self.transaction() as db:
            r=db.execute('SELECT attempts,message_id FROM media WHERE id=?',(aid,)).fetchone()
            attempts=r['attempts']+1; status='failed' if attempts>=3 or not retryable else 'pending'
            db.execute('UPDATE media SET attempts=?,status=?,next_attempt=?,error=? WHERE id=?',(attempts,status,time.time()+self.settings.media_retry_seconds*2**(attempts-1),'媒体未取得，请检查本号接口权限并重试',aid))
            db.execute('UPDATE media SET error_code=?,retryable=?,provider_code=? WHERE id=?',(code,int(retryable),provider_code,aid))
            if status=='failed': db.execute("UPDATE messages SET status='failed',error='附件未完整取得' WHERE id=? AND status!='saved'",(r['message_id'],))

    def _clean_partial_files(self):
        for p in self.assets.glob('*.part'): p.unlink()

    def cleanup(self):
        """Explicit retention applies only to acknowledged content; pending/failed/ignored are retained."""
        cutoff=time.time()-self.settings.saved_retention_days*86400
        with self.transaction() as db:
            ids=[r[0] for r in db.execute("SELECT id FROM messages WHERE status='saved' AND saved_at<?",(cutoff,))]
            for mid in ids:
                if db.execute("SELECT 1 FROM audio_jobs WHERE message_id=? AND status!='ready'",(mid,)).fetchone() or db.execute("SELECT 1 FROM transcription_updates WHERE message_id=? AND status='pending'",(mid,)).fetchone():continue
                for r in db.execute('SELECT path FROM media WHERE message_id=?',(mid,)):
                    if r[0] and re_safe_asset(r[0]) and db.execute('SELECT count(*) FROM media WHERE path=? AND message_id!=?',(r[0],mid)).fetchone()[0]==0: (self.assets/r[0]).unlink(missing_ok=True)
                db.execute('DELETE FROM audio_jobs WHERE message_id=?',(mid,))
                db.execute("UPDATE transcription_updates SET text='' WHERE message_id=? AND status!='pending'",(mid,))
                db.execute('DELETE FROM media WHERE message_id=?',(mid,))
                # Keep source key and receipt tombstone permanently to reject late callback replays.
                db.execute("UPDATE messages SET payload=json_set(payload,'$.text','','$.title','已清理暂存正文','$.description','','$.url',''),error=NULL WHERE id=?",(mid,))

    def backup(self, destination: Path):
        """SQLite backup API is WAL-safe; local lock only coordinates this process.
        Do not run cleanup concurrently with a separate-process CLI backup.
        """
        import shutil
        destination=destination.resolve()
        if destination.exists(): raise ValueError('备份目标必须不存在')
        with self.lock:
            destination.mkdir(mode=0o700,parents=True)
            with self.connect() as db, contextlib.closing(sqlite3.connect(destination/'receiver.sqlite3')) as target: db.backup(target)
            shutil.copytree(self.assets,destination/'media')
        os.chmod(destination/'receiver.sqlite3',0o600)

def re_safe_asset(value):
    return len(value)==64 and all(c in '0123456789abcdef' for c in value)
