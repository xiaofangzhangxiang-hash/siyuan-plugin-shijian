import json
import re
import subprocess
import sys
import time
from pathlib import Path
import pytest
from fastapi.testclient import TestClient
from wechatpy.crypto import WeChatCrypto
from shijian_receiver.app import create_app
from shijian_receiver.db import Conflict, Store
from shijian_receiver.config import Settings
from test_receiver import settings,headers,connect,bind,send,xml,query,sign,A,B,WORK,OWNER,OP,RID,claim,ack


def test_plain_echo_aes_echo_and_cors_exact_origin(tmp_path):
    s=settings(tmp_path,allowed_origins=['http://127.0.0.1:6806']);app=create_app(s,start_worker=False)
    with TestClient(app) as c:
        q=query(s.accounts[0]);q['echostr']='synthetic-echo'
        r=c.get('/wechat/callback/'+A,params=q);assert r.status_code==200 and r.text=='synthetic-echo'
        allowed=c.options('/v1/info',headers={'Origin':'http://127.0.0.1:6806','Access-Control-Request-Method':'GET','Access-Control-Request-Headers':'Authorization,X-Workspace-ID'})
        assert allowed.headers['access-control-allow-origin']=='http://127.0.0.1:6806'
        evil=c.options('/v1/info',headers={'Origin':'https://evil.example','Access-Control-Request-Method':'GET'})
        assert 'access-control-allow-origin' not in evil.headers
    s=settings(tmp_path/'aes');s.accounts[0].encryption='aes';s.accounts[0].encoding_aes_key='abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';a=s.accounts[0]
    crypto=WeChatCrypto(a.callback_token,a.encoding_aes_key,a.app_id);ts=str(int(time.time()));nonce='nonce'
    import xmltodict
    encrypted=xmltodict.parse(crypto.encrypt_message(b'synthetic-encrypted-echo',nonce,ts))['xml']
    with TestClient(create_app(s,start_worker=False)) as c:
        r=c.get('/wechat/callback/'+A,params={'echostr':encrypted['Encrypt'],'nonce':nonce,'timestamp':ts,'msg_signature':encrypted['MsgSignature']})
        assert r.status_code==200 and r.text=='synthetic-encrypted-echo'


def test_disk_failure_not_acknowledged_and_media_quota_retains_payload(tmp_path,monkeypatch):
    s=settings(tmp_path,max_media_bytes=1024,max_storage_bytes=1024*1024);app=create_app(s,start_worker=False)
    with TestClient(app) as c:
        connect(c);bind(c,s,s.accounts[0])
        original=app.state.store.insert
        def disk_full(*a,**kw):raise OSError('synthetic disk full')
        monkeypatch.setattr(app.state.store,'insert',disk_full)
        # An uncommitted message must not get WeChat's success ACK.
        assert send(c,s,s.accounts[0]).status_code==503
        monkeypatch.setattr(app.state.store,'insert',original)
        assert send(c,s,s.accounts[0]).status_code==200
        send(c,s,s.accounts[0],kind='image',mid='43',extra='<MediaId>synthetic_media</MediaId>')
        message=next(m for m in app.state.store.list('all','','',0,50)['items'] if m['type']=='image');aid=message['attachments'][0]['id']
        with pytest.raises(ValueError):app.state.store.finish_media(aid,b'x'*1025,'image/jpeg')
        assert app.state.store.get(message['id'])['attachments'][0]['status']=='pending'
        assert not (app.state.store.assets/aid).exists()
        assert claim(c,message['id']).status_code==409


def test_ignore_restore_failure_enum_recovered_id_and_token_rotation(tmp_path):
    s=settings(tmp_path);app=create_app(s,start_worker=False)
    with TestClient(app) as c:
        connect(c);bind(c,s,s.accounts[0]);send(c,s,s.accounts[0]);mid=app.state.store.list('all','','',0,50)['items'][0]['id']
        assert c.post('/v1/messages/'+mid+'/ignore',headers=headers(),json={}).json()['status']=='ignored'
        assert c.post('/v1/messages/'+mid+'/retry',headers=headers(),json={}).json()['status']=='pending'
        op=claim(c,mid).json()['operation']
        body={'operationId':op['id'],'owner':op['owner'],'generation':op['generation'],'error':'secret private body'}
        assert c.post('/v1/messages/'+mid+'/failure',headers=headers(),json=body).status_code==422
        body['error']='unknown_result'
        assert c.post('/v1/messages/'+mid+'/failure',headers=headers(),json=body).status_code==200
        alternate='20000101000000-8c5b95e'
        acknowledged={'operationId':op['id'],'owner':op['owner'],'generation':op['generation'],'recordId':alternate,'destination':'native'}
        assert c.post('/v1/messages/'+mid+'/ack',headers=headers(),json=acknowledged).status_code==409
        acknowledged['recovered']=True
        receipt=c.post('/v1/messages/'+mid+'/ack',headers=headers(),json=acknowledged).json();assert receipt['recordId']==alternate and receipt['plannedRecordId']==RID
        assert c.post('/v1/messages/'+mid+'/ack',headers=headers(),json=acknowledged).json()==receipt
    s.client_token='new_rotated_client_token_123456789012345678901234'
    with TestClient(create_app(s,start_worker=False)) as c:
        assert c.get('/v1/info',headers=headers()).status_code==401
        assert c.get('/v1/info',headers={'Authorization':'Bearer '+s.client_token}).status_code==200
    s.accounts[0].app_id='different-account-appid'
    with pytest.raises(ValueError,match='reassigned'):Store(s)


def test_cli_init_private_no_overwrite_and_restore_validates_media(tmp_path):
    output=tmp_path/'private.json'
    cmd=[sys.executable,'-m','shijian_receiver.cli','init','--output',str(output),'--accounts','2']
    r=subprocess.run(cmd,capture_output=True,text=True);assert r.returncode==0,r.stderr
    config=json.loads(output.read_text());assert config['client_token'] not in r.stdout and config['admin_token'] not in r.stdout
    assert output.stat().st_mode&0o077==0
    assert len({a['source_id'] for a in config['accounts']})==2
    assert config['allow_loopback_origins'] is True
    assert all(re.fullmatch(r'[A-Za-z0-9]{32}',a['callback_token']) for a in config['accounts'])
    assert subprocess.run(cmd,capture_output=True).returncode!=0
    st=Store(settings(tmp_path));backup=tmp_path/'snapshot';st.backup(backup);dest=tmp_path/'restored'
    r=subprocess.run([sys.executable,'-m','shijian_receiver.cli','restore','--backup',str(backup),'--output',str(dest)],capture_output=True,text=True);assert r.returncode==0,r.stderr
    assert (dest/'receiver.sqlite3').is_file()


def test_rename_before_database_commit_recovers_without_remote(tmp_path):
    s=settings(tmp_path);st=Store(s)
    mid,_=st.insert(A,'42',{'text':'','title':'合成图片','type':'image','sourceName':'A','createdAt':'2026-11-29T00:00:00Z'},[{'media_id':'synthetic-expired','name':'图.jpg','mime':'image/jpeg'}])
    aid=st.get(mid)['attachments'][0]['id'];content=b'\x89PNG\r\n\x1a\nsynthetic-durable-media'
    # Crash boundary: atomic publish happened; SQLite ready transaction never ran.
    (st.assets/aid).write_bytes(content)
    again=Store(s);attachment=again.get(mid)['attachments'][0]
    assert attachment['status']=='ready' and attachment['sha256']==__import__('hashlib').sha256(content).hexdigest()
    assert attachment['mime']=='image/png' and attachment['name'].endswith('.png')
    assert again.next_media() is None


def test_info_discloses_role_without_disclosing_credentials(tmp_path):
    s=settings(tmp_path)
    with TestClient(create_app(s,start_worker=False)) as c:
        client=c.get('/v1/info',headers=headers()).json()
        admin=c.get('/v1/info',headers=headers(admin=True)).json()
        assert client['authRole']=='client' and admin['authRole']=='admin'
        assert s.client_token not in json.dumps(client) and s.admin_token not in json.dumps(admin)


def test_dynamic_loopback_cors_explicit_opt_in_and_auth_unchanged(tmp_path):
    origins=['http://127.0.0.1:52095','https://localhost:61659','http://[::1]:52095','http://localhost','https://127.0.0.1']
    denied=['null','http://localhost.evil.example:52095','https://127.0.0.1.evil.example','http://192.168.1.10:6806','https://evil.example','http://127.0.0.2:52095','http://[::1].evil.example:52095','ftp://localhost:52095','http://user@localhost:52095','http://localhost:123456']
    s=settings(tmp_path,allow_loopback_origins=True,allowed_origins=['https://notes.example.test'])
    with TestClient(create_app(s,start_worker=False)) as c:
        connect(c)
        for origin in origins+['https://notes.example.test']:
            preflight=c.options('/v1/messages',headers={'Origin':origin,'Access-Control-Request-Method':'GET','Access-Control-Request-Headers':'Authorization,X-Workspace-ID'})
            assert preflight.status_code==200 and preflight.headers['access-control-allow-origin']==origin
            r=c.get('/v1/messages',headers={**headers(),'Origin':origin})
            assert r.status_code==200 and r.headers['access-control-allow-origin']==origin
            assert r.headers.get('access-control-allow-credentials') is None
        for origin in denied:
            r=c.options('/v1/messages',headers={'Origin':origin,'Access-Control-Request-Method':'GET'})
            assert r.status_code==400 and 'access-control-allow-origin' not in r.headers
        r=c.get('/v1/messages',headers={'Origin':origins[0],'X-Workspace-ID':WORK})
        assert r.status_code==401 and r.headers['access-control-allow-origin']==origins[0]
        r=c.get('/v1/messages',headers={**headers(),'Origin':origins[0],'X-Workspace-ID':'another_workspace_12345'})
        assert r.status_code==403
        assert c.post('/v1/accounts/'+A+'/binding',headers={**headers(),'Origin':origins[0]},json={'action':'create'}).status_code==403
    default=settings(tmp_path/'default',allowed_origins=['https://notes.example.test'])
    assert default.allow_loopback_origins is False
    with TestClient(create_app(default,start_worker=False)) as c:
        r=c.options('/v1/info',headers={'Origin':origins[0],'Access-Control-Request-Method':'GET'})
        assert r.status_code==400 and 'access-control-allow-origin' not in r.headers
        r=c.options('/v1/info',headers={'Origin':'https://notes.example.test','Access-Control-Request-Method':'GET'})
        assert r.status_code==200 and r.headers['access-control-allow-origin']=='https://notes.example.test'


def test_cors_exact_origin_configuration_rejects_wildcards_and_non_origins(tmp_path):
    for value in ['*','null','https://example.test/','https://example.test/path','https://user:password@example.test','ftp://example.test','https://example.test?query=1','https://example.test:99999']:
        with pytest.raises(ValueError):settings(tmp_path,allowed_origins=[value])
    assert settings(tmp_path,allowed_origins=['https://example.test','http://127.0.0.1:6806','http://[::1]:6806']).allowed_origins
