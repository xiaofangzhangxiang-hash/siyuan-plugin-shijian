import asyncio,hashlib,io,json,sqlite3,sys,time,wave
from pathlib import Path
import pytest,httpx
from fastapi.testclient import TestClient
from shijian_receiver.app import create_app
from shijian_receiver.audio import AudioError,AudioWorker
from shijian_receiver.audio_store import AUDIO_SCHEMA
from shijian_receiver.db import Store,SCHEMA,Conflict
from shijian_receiver.media import MediaWorker
from test_receiver import settings,headers,connect,bind,send,A,WORK,OWNER,OP,RID,claim,ack
RAW=b'#!AMR\nsynthetic-original-recording'
def wav_bytes():
    buffer=io.BytesIO()
    with wave.open(buffer,'wb') as w:w.setnchannels(1);w.setsampwidth(2);w.setframerate(16000);w.writeframes(b'\0\0'*160)
    return buffer.getvalue()
def voice(store,number='42'):
    mid,_=store.insert(A,number,{'type':'voice','sourceName':'合成','text':'','title':'语音','createdAt':'2026-11-29T00:00:00Z'},[{'media_id':'synthetic','name':'录音.amr','mime':'audio/amr'}]);aid=store.get(mid)['attachments'][0]['id'];store.finish_media(aid,RAW,'audio/amr');return mid,aid

def test_schema_one_atomic_migration_preserves_identity_and_rollback(tmp_path):
    s=settings(tmp_path);s.data_dir.mkdir();path=s.data_dir/'receiver.sqlite3'
    with sqlite3.connect(path) as db:db.executescript(SCHEMA);db.execute('PRAGMA user_version=1');db.execute("INSERT INTO metadata VALUES('instance_id','preserved-instance')")
    original=AUDIO_SCHEMA[:];AUDIO_SCHEMA.append('INVALID SQL')
    try:
        with pytest.raises(sqlite3.Error):Store(s)
    finally:AUDIO_SCHEMA[:]=original
    with sqlite3.connect(path) as db:assert db.execute('PRAGMA user_version').fetchone()[0]==1;assert 'role' not in {r[1] for r in db.execute('PRAGMA table_info(media)')};assert not db.execute("SELECT 1 FROM sqlite_master WHERE name='audio_jobs'").fetchone()
    st=Store(s);assert st.metadata('instance_id')=='preserved-instance'
    with st.connect() as db:assert db.execute('PRAGMA user_version').fetchone()[0]==2
    assert Store(s).metadata('instance_id')=='preserved-instance'
    with st.connect() as db:db.execute('PRAGMA user_version=3')
    with pytest.raises(RuntimeError):Store(s)

def test_callback_never_waits_audio_and_original_media_required(tmp_path,monkeypatch):
    s=settings(tmp_path,transcription_enabled=True);app=create_app(s,start_worker=False)
    async def forbidden(*args):raise AssertionError('callback must not run processing')
    monkeypatch.setattr(app.state.audio_worker,'_run',forbidden);monkeypatch.setattr(app.state.worker,'download',forbidden)
    with TestClient(app) as c:
        connect(c);bind(c,s,s.accounts[0]);assert send(c,s,s.accounts[0],kind='voice',extra='<MediaId>synthetic</MediaId>').status_code==200
        m=c.get('/v1/messages',headers=headers()).json()['items'][0];assert m['attachments'][0]['status']=='pending';assert claim(c,m['id']).status_code==409
        info=c.get('/v1/info',headers=headers()).json();assert info['capabilities']['mediaPrepare'] is False;assert info['capabilities']['maxMediaBytes']==s.max_media_bytes

def test_initial_asr_and_late_retry_preserve_frozen_content_and_scoped_update(tmp_path,monkeypatch):
    s=settings(tmp_path,transcription_enabled=True);app=create_app(s,start_worker=False);st=app.state.store
    with TestClient(app) as c:
        connect(c);mid,aid=voice(st);assert claim(c,mid).status_code==409
        async def first(path,playback):playback.write_bytes(wav_bytes());return {'text':'第一版原话。','errorCode':None,'metrics':{'elapsedSeconds':1},'playbackReady':True}
        monkeypatch.setattr(app.state.audio_worker,'_run',first);assert asyncio.run(app.state.audio_worker.once())
        ready=st.get(mid);assert ready['text']=='第一版原话。';assert {a['role'] for a in ready['attachments']}=={'original','playback'}
        op=claim(c,mid).json()['operation'];assert op['contentVersion']==1;receipt=ack(c,mid,op).json();frozen=st.get(mid);assert st.transcription_updates(0,50)['items']==[]
        route='/v1/messages/'+mid+'/transcription/retry';body={'retryId':'retry_synthetic_0001','expectedVersion':1};assert c.post(route,headers=headers(),json=body).json()['transcription']['version']==2;assert c.post(route,headers=headers(),json=body).json()['transcription']['version']==2
        assert c.post(route,headers=headers(),json={**body,'retryId':'retry_synthetic_0002'}).status_code==409
        async def late(path,playback):playback.write_bytes(wav_bytes());return {'text':'重新识别的原话。','errorCode':None,'metrics':{},'playbackReady':True}
        monkeypatch.setattr(app.state.audio_worker,'_run',late);asyncio.run(app.state.audio_worker.once());after=st.get(mid)
        assert after['text']==frozen['text'];assert after['attachments']==frozen['attachments'];assert after['receipt']==receipt;assert after['operation']==frozen['operation']
        page=c.get('/v1/transcription/updates',headers=headers()).json();assert page['total']==1;update=page['items'][0];uid=update['updateId'];assert update['recordId']==RID;assert update['sourceId']==A;assert update['messageId']=='42';assert update['inputSha256']==hashlib.sha256(RAW).hexdigest();assert update['target']==op['target']
        path='/v1/transcription/updates/'+uid
        assert c.post(path+'/claim',headers={**headers(),'X-Workspace-ID':'wrong_workspace_123'},json={'owner':OWNER}).status_code==403
        old=c.post(path+'/claim',headers=headers(),json={'owner':OWNER}).json()
        with st.transaction() as db:db.execute('UPDATE transcription_updates SET lease_until=0 WHERE update_id=?',(uid,))
        new=c.post(path+'/claim',headers=headers(),json={'owner':'second_device_12345'}).json();assert new['generation']>old['generation']
        assert c.post(path+'/ack',headers=headers(),json={'owner':OWNER,'generation':old['generation'],'result':'applied'}).status_code==409
        done={'owner':new['owner'],'generation':new['generation'],'result':'blocked','reason':'user_modified'};assert c.post(path+'/ack',headers=headers(),json=done).status_code==200;assert c.post(path+'/ack',headers=headers(),json=done).status_code==200
        assert c.get('/v1/transcription/updates',headers=headers()).json()['total']==0;assert st.get(mid)['status']=='saved'

def test_asr_failure_allows_recording_save_then_late_result_waits_original_ack(tmp_path):
    st=Store(settings(tmp_path,transcription_enabled=True));st.claim_workspace(WORK);mid,aid=voice(st);job=st.audio_claim(OWNER);st.finish_audio(job,error_code='model_missing')
    op=st.claim(mid,OP,RID,{'destination':'liuhui','liuhuiScope':'synthetic-scope'},OWNER)['operation'];before=st.get(mid)
    st.retry_transcription(mid,'retry_synthetic_0003',1);job=st.audio_claim(OWNER);st.finish_audio(job,text='后续转写。');assert st.get(mid)['text']==before['text'];assert st.get(mid)['attachments']==before['attachments'];assert st.transcription_updates(0,50)['total']==0
    st.ack(mid,OP,RID,'liuhui',OWNER,op['generation']);updates=st.transcription_updates(0,50);assert updates['total']==1;assert updates['items'][0]['target']['liuhuiScope']=='synthetic-scope';assert (st.assets/aid).read_bytes()==RAW

def test_audio_restart_fences_old_worker_and_backup_preserves_jobs_updates(tmp_path):
    s=settings(tmp_path,transcription_enabled=True);st=Store(s);st.claim_workspace(WORK);mid,aid=voice(st);old=st.audio_claim(OWNER);assert st.audio_claim('other_worker_12345') is None
    with st.transaction() as db:db.execute('UPDATE audio_jobs SET lease_until=0 WHERE media_id=?',(aid,))
    restored=Store(s);new=restored.audio_claim('other_worker_12345');assert new['generation']>old['generation']
    with pytest.raises(Conflict):st.finish_audio(old,text='旧结果不得写入')
    restored.finish_audio(new,error_code='asr_failed');op=restored.claim(mid,OP,RID,{'destination':'native'},OWNER)['operation'];restored.ack(mid,OP,RID,'native',OWNER,op['generation']);restored.retry_transcription(mid,'retry_synthetic_0004',1);job=restored.audio_claim(OWNER);restored.finish_audio(job,text='备份保留结果')
    backup=tmp_path/'backup';restored.backup(backup)
    with sqlite3.connect(backup/'receiver.sqlite3') as db:assert db.execute('SELECT count(*) FROM audio_jobs').fetchone()[0]==1;assert db.execute('SELECT count(*) FROM transcription_updates').fetchone()[0]==1
    with restored.transaction() as db:db.execute('UPDATE messages SET saved_at=0 WHERE id=?',(mid,))
    restored.cleanup();assert (restored.assets/aid).exists();assert restored.get(mid)['title']!='已清理暂存正文'

def test_runner_timeout_invalid_json_and_config_reject_shell_url(tmp_path):
    runner=tmp_path/'synthetic_runner.py';runner.write_text("import os,time,json\nassert 'PRIVATE_SENTINEL' not in os.environ\ntime.sleep(3)\nprint(json.dumps({'text':'late'}))")
    s=settings(tmp_path,transcription_enabled=True,transcription_runner_argv=[sys.executable,str(runner)],transcription_timeout_seconds=1);worker=AudioWorker(s,Store(s))
    with pytest.raises(AudioError,match='asr_timeout'):asyncio.run(worker._run(tmp_path/'in.amr',tmp_path/'out.wav'))
    runner.write_text("print('not-json-secret-runtime')")
    with pytest.raises(AudioError,match='invalid_runner_output'):asyncio.run(worker._run(tmp_path/'in.amr',tmp_path/'out.wav'))
    for argv in [['/bin/sh','-c','echo bad'],['/usr/bin/python3','https://external.test/code.py']]:
        with pytest.raises(ValueError):settings(tmp_path,transcription_runner_argv=argv)

def test_provider_categories_and_video_json_do_not_leak_or_bypass_attachment_gate(tmp_path):
    for code,expected in [(40164,'ip_not_allowed'),(48001,'permission_denied'),(40001,'credentials_invalid'),(40007,'media_unavailable')]:
        s=settings(tmp_path/str(code));s.accounts[0].app_secret='SENTINEL_SECRET';st=Store(s);mid,aid=voice(st)
        with st.transaction() as db:db.execute("UPDATE media SET status='pending',path=NULL WHERE id=?",(aid,))
        (st.assets/aid).unlink()
        worker=MediaWorker(s,st,httpx.AsyncClient(transport=httpx.MockTransport(lambda req:httpx.Response(200,json={'errcode':code,'errmsg':'SENTINEL_PRIVATE'}))))
        asyncio.run(worker.once());row=st.media_row(aid);assert row['error_code']==expected;assert row['status']=='failed';assert 'SENTINEL' not in json.dumps(st.get(mid))
    s=settings(tmp_path/'video');s.accounts[0].app_secret='synthetic';st=Store(s);mid,aid=voice(st)
    with st.transaction() as db:db.execute("UPDATE media SET status='pending',path=NULL WHERE id=?",(aid,))
    (st.assets/aid).unlink()
    def reply(req):return httpx.Response(200,json={'access_token':'synthetic','expires_in':7200} if req.url.path.endswith('/stable_token') else {'video_url':'http://127.0.0.1/private'})
    worker=MediaWorker(s,st,httpx.AsyncClient(transport=httpx.MockTransport(reply)));asyncio.run(worker.once());assert st.media_row(aid)['error_code']=='video_url_not_supported'
    with pytest.raises(Conflict):st.claim(mid,OP,RID,{'destination':'native'},OWNER)

def test_copy_audio_roles_and_content_version_and_optional_playback_publish_failure(tmp_path,monkeypatch):
    s=settings(tmp_path,transcription_enabled=True);st=Store(s);st.claim_workspace(WORK);mid,aid=voice(st);worker=AudioWorker(s,st)
    async def output(path,playback):playback.write_bytes(wav_bytes());return {'text':'合成可搜索正文','errorCode':None,'metrics':{},'playbackReady':True}
    monkeypatch.setattr(worker,'_run',output)
    def failure(*args):raise ValueError('synthetic quota')
    monkeypatch.setattr(st,'publish_playback',failure);asyncio.run(worker.once());m=st.get(mid);assert m['text']=='合成可搜索正文';assert m['transcription']['status']=='ready';assert m['transcription']['playbackErrorCode']=='playback_publish_failed';assert len(m['attachments'])==1
    op=st.claim(mid,OP,RID,{'destination':'native'},OWNER)['operation'];st.ack(mid,OP,RID,'native',OWNER,op['generation']);copy=st.copy_message(mid,'copy_audio_123456789');assert copy['transcription']['status']=='ready';assert copy['attachments'][0]['role']=='original';assert copy['text']==m['text']

def test_model_wrapper_hash_validation_and_real_local_ffmpeg_path(tmp_path):
    import shutil
    from shijian_receiver.asr_runner import model_files,RunnerError,run
    model=tmp_path/'model';model.mkdir();(model/'model-manifest.json').write_text(json.dumps({'files':{'model.int8.onnx':'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51','tokens.txt':'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc'}}));(model/'model.int8.onnx').write_bytes(b'invalid');(model/'tokens.txt').write_text('invalid')
    with pytest.raises(RunnerError,match='model_hash_mismatch'):model_files(model)
    if not shutil.which('ffmpeg') or not shutil.which('ffprobe'):pytest.skip('optional host FFmpeg absent; real model is verified separately')
    source=tmp_path/'synthetic.wav';source.write_bytes(wav_bytes())
    class Args:input=str(source);playback_output=str(tmp_path/'playback.wav');model_dir=str(tmp_path/'missing-model');max_seconds=60
    result=run(Args());assert result['errorCode']=='model_missing';assert result['playbackReady'] is True;assert Path(Args.playback_output).exists();assert result['metrics']['durationSeconds']>0

def test_maintenance_store_does_not_remove_active_partial_or_enqueue_jobs(tmp_path):
    st=Store(settings(tmp_path));part=st.assets/('a'*64+'.part');part.write_bytes(b'active-writer-bytes')
    Store(st.settings,recover=False);assert part.read_bytes()==b'active-writer-bytes'

def test_published_playback_is_immutable_across_new_transcription_versions(tmp_path):
    st=Store(settings(tmp_path,transcription_enabled=True));mid,aid=voice(st);job=st.audio_claim(OWNER);playback=st.publish_playback(job,wav_bytes());before=st.media_row(playback);old_bytes=(st.assets/before['path']).read_bytes();st.finish_audio(job,text='第一版')
    st.retry_transcription(mid,'retry_immutable_audio',1);second=st.audio_claim(OWNER);assert st.publish_playback(second,wav_bytes()+b'changed-output')==playback;assert st.media_row(playback)==before;assert (st.assets/before['path']).read_bytes()==old_bytes
    with pytest.raises(Conflict):st.finish_media(playback,wav_bytes()+b'changed-output','audio/wav')

def test_complete_binding_code_only_plain_sj_prefix_body_is_not_lost(tmp_path):
    s=settings(tmp_path);app=create_app(s,start_worker=False)
    with TestClient(app) as c:
        connect(c);bind(c,s,s.accounts[0]);assert send(c,s,s.accounts[0],content='SJ-项目随记',mid='78321').status_code==200
        messages=c.get('/v1/messages',headers=headers()).json()['items'];assert len(messages)==1 and messages[0]['text']=='SJ-项目随记'
