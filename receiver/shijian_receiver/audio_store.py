"""SQLite-backed offline audio jobs and scoped, idempotent native supplement plans."""
from __future__ import annotations
import hashlib
import json
import time

AUDIO_SCHEMA = [
"ALTER TABLE media ADD COLUMN role TEXT NOT NULL DEFAULT 'original'",
"ALTER TABLE media ADD COLUMN error_code TEXT",
"ALTER TABLE media ADD COLUMN retryable INTEGER NOT NULL DEFAULT 1",
"ALTER TABLE media ADD COLUMN provider_code INTEGER",
'''CREATE TABLE audio_jobs(media_id TEXT PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,message_id TEXT UNIQUE NOT NULL REFERENCES messages(id),version INTEGER NOT NULL DEFAULT 1,status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN('queued','running','ready','failed')),input_sha256 TEXT NOT NULL,text TEXT,error_code TEXT,retryable INTEGER NOT NULL DEFAULT 1,playback_error TEXT,metrics TEXT,owner TEXT,generation INTEGER NOT NULL DEFAULT 0,lease_until REAL NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,updated_at REAL NOT NULL)''',
'''CREATE TABLE transcription_requests(message_id TEXT NOT NULL REFERENCES messages(id),retry_id TEXT NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(message_id,retry_id))''',
'''CREATE TABLE transcription_updates(seq INTEGER PRIMARY KEY AUTOINCREMENT,update_id TEXT UNIQUE NOT NULL,message_id TEXT NOT NULL REFERENCES messages(id),version INTEGER NOT NULL,input_sha256 TEXT NOT NULL,text TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN('pending','applied','blocked')),reason TEXT,owner TEXT,generation INTEGER NOT NULL DEFAULT 0,lease_until REAL NOT NULL DEFAULT 0,record_id TEXT NOT NULL,target TEXT NOT NULL,UNIQUE(message_id,version))''',
"CREATE INDEX audio_pending ON audio_jobs(status,lease_until)",
"CREATE INDEX transcription_updates_pending ON transcription_updates(status,seq)",
]

class AudioStore:
    def _queue_audio(self, db, aid):
        if not self.settings.transcription_enabled:return
        r=db.execute("SELECT a.*,m.payload,m.operation,m.status AS message_status FROM media a JOIN messages m ON m.id=a.message_id WHERE a.id=?",(aid,)).fetchone()
        if not r or r['role']!='original' or r['status']!='ready' or json.loads(r['payload']).get('type')!='voice':return
        # Existing saved/frozen records opt in through explicit transcription/retry, never mass reprocessed.
        if r['operation'] or r['message_status'] in ('saved','ignored'):return
        db.execute("INSERT OR IGNORE INTO audio_jobs(media_id,message_id,input_sha256,updated_at) VALUES(?,?,?,?)",(aid,r['message_id'],r['sha256'],time.time()))

    def queue_ready_audio(self):
        if not self.settings.transcription_enabled:return
        with self.transaction() as db:
            for r in db.execute("SELECT id FROM media WHERE role='original' AND status='ready'").fetchall():self._queue_audio(db,r['id'])

    def transcription(self, msg_id, db):
        r=db.execute('SELECT * FROM audio_jobs WHERE message_id=?',(msg_id,)).fetchone()
        if not r:
            m=db.execute('SELECT status,operation FROM messages WHERE id=?',(msg_id,)).fetchone()
            original=db.execute("SELECT 1 FROM media WHERE message_id=? AND role='original' AND status='ready' LIMIT 1",(msg_id,)).fetchone()
            state='queued' if self.settings.transcription_enabled and m and not m['operation'] and m['status'] not in ('saved','ignored') else 'disabled'
            return {'status':state,'version':0,'retryable':bool(self.settings.transcription_enabled and original)}
        result={'status':r['status'],'version':r['version'],'inputSha256':r['input_sha256'],'retryable':bool(r['retryable'])}
        if r['text'] is not None:result['text']=r['text']
        if r['error_code']:result['errorCode']=r['error_code']
        if r['playback_error']:result['playbackErrorCode']=r['playback_error']
        if r['metrics']:result['metrics']=json.loads(r['metrics'])
        return result

    def audio_claim(self, owner):
        now=time.time()
        with self.transaction() as db:
            r=db.execute("SELECT j.* FROM audio_jobs j JOIN messages m ON m.id=j.message_id WHERE (j.status='queued' OR(j.status='running' AND j.lease_until<?)) AND m.status!='ignored' ORDER BY j.updated_at LIMIT 1",(now,)).fetchone()
            if not r:return None
            # At most one inference globally; a crashed process is recoverable after its bounded lease.
            if db.execute("SELECT 1 FROM audio_jobs WHERE status='running' AND lease_until>? LIMIT 1",(now,)).fetchone():return None
            if r['attempts']>=3:
                db.execute("UPDATE audio_jobs SET status='failed',error_code='worker_interrupted',retryable=1,updated_at=? WHERE media_id=?",(now,r['media_id']))
                return None
            db.execute("UPDATE audio_jobs SET status='running',owner=?,generation=generation+1,attempts=attempts+1,lease_until=?,updated_at=? WHERE media_id=?",(owner,now+self.settings.transcription_timeout_seconds+30,now,r['media_id']))
            return dict(db.execute('SELECT * FROM audio_jobs WHERE media_id=?',(r['media_id'],)).fetchone())

    def _audio_lease(self, db, job):
        from .db import Conflict
        r=db.execute('SELECT * FROM audio_jobs WHERE media_id=?',(job['media_id'],)).fetchone()
        if not r or r['status']!='running' or r['owner']!=job['owner'] or r['generation']!=job['generation'] or r['version']!=job['version'] or r['lease_until']<time.time():raise Conflict('转写任务租约已变化')
        media=db.execute('SELECT * FROM media WHERE id=?',(job['media_id'],)).fetchone()
        if not media or media['status']!='ready' or media['sha256']!=r['input_sha256']:raise Conflict('录音身份或完整性已变化')
        return r

    def publish_playback(self, job, content, mime='audio/wav'):
        """No attachment set change after a native operation has been allocated."""
        from .db import Conflict
        aid=hashlib.sha256((job['media_id']+':playback:v1').encode()).hexdigest()
        with self.lock:
            with self.transaction() as db:
                self._audio_lease(db,job)
                m=db.execute('SELECT operation FROM messages WHERE id=?',(job['message_id'],)).fetchone()
                if m['operation']:return None
                existing=db.execute("SELECT * FROM media WHERE message_id=? AND role='playback' AND status='ready' LIMIT 1",(job['message_id'],)).fetchone()
                if existing:
                    from .db import re_safe_asset
                    prior=self.assets/existing['path'] if existing['path'] and re_safe_asset(existing['path']) else None
                    if not prior or prior.is_symlink() or not prior.is_file() or hashlib.sha256(prior.read_bytes()).hexdigest()!=existing['sha256']:raise Conflict('播放副本校验失败，请恢复备份')
                    return existing['id']
                db.execute("INSERT OR IGNORE INTO media(id,message_id,source_id,wechat_media_id,name,mime,role) SELECT ?,message_id,source_id,'','播放副本.wav',?,'playback' FROM media WHERE id=?",(aid,mime,job['media_id']))
            try:self._finish_media(aid,content,mime)
            except Exception:
                # Keep durable published bytes for startup recovery; drop only an unmaterialized optional row.
                if not (self.assets/aid).exists():
                    with self.transaction() as db:db.execute("DELETE FROM media WHERE id=? AND status!='ready'",(aid,))
                raise
        return aid

    def playback_failure(self,job,code):
        with self.transaction() as db:
            self._audio_lease(db,job)
            db.execute('UPDATE audio_jobs SET playback_error=? WHERE media_id=?',(code,job['media_id']))

    def finish_audio(self, job, text=None, error_code=None, retryable=True, metrics=None):
        now=time.time()
        if not error_code and (not isinstance(text,str) or not text.strip() or len(text)>20000):error_code='invalid_runner_output';text=None
        if not error_code and sum(p.stat().st_size for p in self.root.rglob('*') if p.is_file())+len(text.encode())*2>self.settings.max_storage_bytes:error_code='storage_full';text=None
        with self.transaction() as db:
            self._audio_lease(db,job)
            db.execute("UPDATE audio_jobs SET status=?,text=?,error_code=?,retryable=?,metrics=?,lease_until=0,updated_at=? WHERE media_id=?",('failed' if error_code else 'ready',None if error_code else text,error_code,int(retryable),json.dumps(metrics or {}),now,job['media_id']))
            m=db.execute('SELECT * FROM messages WHERE id=?',(job['message_id'],)).fetchone()
            if not error_code and not m['operation']:
                p=json.loads(m['payload']);p['text']=text
                db.execute('UPDATE messages SET payload=? WHERE id=?',(json.dumps(p,ensure_ascii=False),job['message_id']))
            if not error_code:self._enqueue_transcription_update(db,job['message_id'])

    def _enqueue_transcription_update(self, db, msg_id):
        m=db.execute('SELECT * FROM messages WHERE id=?',(msg_id,)).fetchone()
        j=db.execute("SELECT * FROM audio_jobs WHERE message_id=? AND status='ready'",(msg_id,)).fetchone()
        if not m or m['status']!='saved' or not j:return
        op=json.loads(m['operation'] or '{}');receipt=json.loads(m['receipt'] or '{}')
        if j['version']<=op.get('contentVersion',0):return
        update_id=hashlib.sha256((m['id']+':transcription:'+str(j['version'])).encode()).hexdigest()
        db.execute("INSERT OR IGNORE INTO transcription_updates(update_id,message_id,version,input_sha256,text,record_id,target) VALUES(?,?,?,?,?,?,?)",(update_id,msg_id,j['version'],j['input_sha256'],j['text'],receipt['recordId'],json.dumps(op['target'])))

    def retry_transcription(self,msg_id,retry_id,expected_version):
        from .db import Conflict
        if not self.settings.transcription_enabled:raise Conflict('此接收服务未启用离线转写')
        with self.transaction() as db:
            m=db.execute('SELECT * FROM messages WHERE id=?',(msg_id,)).fetchone()
            if not m:raise KeyError(msg_id)
            if m['status']=='ignored':raise Conflict('请先恢复待处理消息，再重新转写')
            if json.loads(m['payload']).get('type')!='voice':raise Conflict('此消息不是录音')
            old=db.execute('SELECT version FROM transcription_requests WHERE message_id=? AND retry_id=?',(msg_id,retry_id)).fetchone()
            if old:return self.get(msg_id)
            j=db.execute('SELECT * FROM audio_jobs WHERE message_id=?',(msg_id,)).fetchone()
            version=j['version'] if j else 0
            if expected_version!=version:raise Conflict('转写版本已变化，请刷新')
            if j and j['status'] in ('queued','running'):raise Conflict('录音正在转写，请稍候')
            a=db.execute("SELECT * FROM media WHERE message_id=? AND role='original' AND status='ready' AND mime LIKE 'audio/%' LIMIT 1",(msg_id,)).fetchone()
            if not a:raise Conflict('原始录音尚未完整取得')
            # Verify immutable input locally before reserving another expensive task.
            from .db import re_safe_asset
            path=self.assets/a['path'] if a['path'] and re_safe_asset(a['path']) else None
            if not path or path.is_symlink() or not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest()!=a['sha256']:raise Conflict('原始录音校验失败')
            db.execute("INSERT INTO audio_jobs(media_id,message_id,version,input_sha256,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(media_id) DO UPDATE SET version=excluded.version,status='queued',text=NULL,error_code=NULL,retryable=1,playback_error=NULL,metrics=NULL,owner=NULL,lease_until=0,attempts=0,updated_at=excluded.updated_at",(a['id'],msg_id,version+1,a['sha256'],time.time()))
            db.execute('INSERT INTO transcription_requests VALUES(?,?,?)',(msg_id,retry_id,version+1))
        return self.get(msg_id)

    def _update_dto(self,r,db):
        m=db.execute('SELECT source_id,message_id FROM messages WHERE id=?',(r['message_id'],)).fetchone()
        out={'updateId':r['update_id'],'messageRecordId':r['message_id'],'recordId':r['record_id'],'sourceId':m['source_id'],'messageId':m['message_id'],'target':json.loads(r['target']),'version':r['version'],'inputSha256':r['input_sha256'],'text':r['text'],'status':r['status']}
        if r['reason']:out['reason']=r['reason']
        if r['owner']:out.update(owner=r['owner'],generation=r['generation'],leaseUntil=r['lease_until'])
        return out

    def transcription_updates(self,cursor,limit):
        with self.connect() as db:
            rows=db.execute("SELECT * FROM transcription_updates WHERE status='pending' AND seq>? ORDER BY seq LIMIT ?",(cursor,limit+1)).fetchall()
            return {'items':[self._update_dto(r,db) for r in rows[:limit]],'total':db.execute("SELECT count(*) FROM transcription_updates WHERE status='pending'").fetchone()[0],'nextCursor':str(rows[limit-1]['seq']) if len(rows)>limit else None}

    def claim_update(self,update_id,owner):
        from .db import Conflict
        now=time.time()
        with self.transaction() as db:
            r=db.execute('SELECT * FROM transcription_updates WHERE update_id=?',(update_id,)).fetchone()
            if not r:raise KeyError(update_id)
            if r['status']!='pending':return self._update_dto(r,db)
            if r['owner'] and r['owner']!=owner and r['lease_until']>now:raise Conflict('另一设备正在补充转写')
            generation=r['generation']+(not r['owner'] or r['owner']!=owner or r['lease_until']<=now)
            db.execute('UPDATE transcription_updates SET owner=?,generation=?,lease_until=? WHERE update_id=?',(owner,generation,now+self.settings.lease_seconds,update_id))
            return self._update_dto(db.execute('SELECT * FROM transcription_updates WHERE update_id=?',(update_id,)).fetchone(),db)

    def ack_update(self,update_id,owner,generation,result,reason):
        from .db import Conflict
        with self.transaction() as db:
            r=db.execute('SELECT * FROM transcription_updates WHERE update_id=?',(update_id,)).fetchone()
            if not r:raise KeyError(update_id)
            if r['owner']!=owner or r['generation']!=generation:raise Conflict('补写租约已变化')
            if r['status']!='pending':
                if r['status']!=result or r['reason']!=reason:raise Conflict('补写确认不一致')
                return self._update_dto(r,db)
            if r['lease_until']<time.time():raise Conflict('补写租约已过期')
            db.execute('UPDATE transcription_updates SET status=?,reason=?,lease_until=0 WHERE update_id=?',(result,reason,update_id))
            return self._update_dto(db.execute('SELECT * FROM transcription_updates WHERE update_id=?',(update_id,)).fetchone(),db)
