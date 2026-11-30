import asyncio
import hashlib
import json
import sqlite3
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import pytest
import httpx
from fastapi.testclient import TestClient
from wechatpy.crypto import WeChatCrypto
from shijian_receiver.app import create_app
from shijian_receiver.config import Settings
from shijian_receiver.db import Conflict, Store
from shijian_receiver.media import MediaWorker, sniff

A='source_a_12345678';B='source_b_12345678';WORK='workspace_123456789';OWNER='device_1234567890';OP='operation_123456789';RID='20000101000000-a27faca'

def settings(tmp_path,**kw):
    return Settings(client_token='c'*40,admin_token='a'*40,data_dir=tmp_path/'data',accounts=[dict(source_id=A,name='合成号A',app_id='wx-app-a',recipient_id='gh_synthetic_a',callback_token='synthetic_token_a',encryption='plain'),dict(source_id=B,name='合成号B',app_id='wx-app-b',recipient_id='gh_synthetic_b',callback_token='synthetic_token_b',encryption='plain')],**kw)

def headers(admin=False,workspace=True):
    d={'Authorization':'Bearer '+('a' if admin else 'c')*40}
    if workspace:d['X-Workspace-ID']=WORK
    return d

def sign(token,ts,nonce):return hashlib.sha1(''.join(sorted([token,str(ts),nonce])).encode()).hexdigest()
def query(a):
    ts=str(int(time.time()));n='synthetic_nonce'
    return dict(timestamp=ts,nonce=n,signature=sign(a.callback_token,ts,n))
def xml(a,sender='openid_synthetic_a',content='合成文字',mid='90071992547409931234',kind='text',extra=''):
    return f'<xml><ToUserName>{a.recipient_id}</ToUserName><FromUserName>{sender}</FromUserName><CreateTime>{int(time.time())}</CreateTime><MsgType>{kind}</MsgType><Content>{content}</Content><MsgId>{mid}</MsgId>{extra}</xml>'.encode()

def send(client,s,a,**kw):return client.post('/wechat/callback/'+a.source_id,params=query(a),content=xml(a,**kw))
def connect(client):
    r=client.post('/v1/workspace/claim',headers=headers(workspace=False),json={'workspaceId':WORK,'confirm':True});assert r.status_code==200,r.text
    return r.json()
def bind(client,s,a,sender='openid_synthetic_a'):
    r=client.post('/v1/accounts/'+a.source_id+'/binding',headers=headers(admin=True),json={'action':'create'});assert r.status_code==200,r.text
    code=r.json()['code'];assert len(code)==35
    assert send(client,s,a,sender=sender,content=code).status_code==200
    assert next(x for x in client.get('/v1/info',headers=headers()).json()['accounts'] if x['sourceId']==a.source_id)['bound']
    return code

def claim(client,mid,owner=OWNER,record=RID):
    return client.post('/v1/messages/'+mid+'/claim',headers=headers(),json={'operationId':OP,'recordId':record,'target':{'destination':'native','notebook':'synthetic','rootId':'synthetic'},'owner':owner})
def ack(client,mid,op):
    return client.post('/v1/messages/'+mid+'/ack',headers=headers(),json={'operationId':op['id'],'recordId':op['recordId'],'destination':op['target']['destination'],'owner':op['owner'],'generation':op['generation']})

def test_bind_auth_replay_cross_account_and_same_content(tmp_path):
    s=settings(tmp_path);app=create_app(s,start_worker=False)
    with TestClient(app) as c:
        assert c.get('/v1/info').status_code==401
        info=connect(c);assert info['workspaceId']==WORK and info['protocol']==1
        assert c.post('/v1/workspace/claim',headers=headers(),json={'workspaceId':'different_workspace_123','confirm':True}).status_code==409
        assert c.get('/v1/messages',headers={**headers(),'X-Workspace-ID':'another_workspace_123'}).status_code==403
        assert send(c,s,s.accounts[0],content='unauthorized private content').status_code==200
        assert app.state.store.list('all','','',0,50)['total']==0
        assert b'unauthorized private content' not in app.state.store.path.read_bytes()
        assert c.post('/v1/accounts/'+A+'/binding',headers=headers(),json={'action':'create'}).status_code==403
        code=bind(c,s,s.accounts[0]);assert send(c,s,s.accounts[0],content=code).status_code==200
        bind(c,s,s.accounts[1],sender='different_account_openid')
        assert send(c,s,s.accounts[0]).status_code==200
        assert send(c,s,s.accounts[0]).status_code==200
        assert send(c,s,s.accounts[1],sender='different_account_openid').status_code==200
        assert send(c,s,s.accounts[0],mid='90071992547409931235').status_code==200
        rows=c.get('/v1/messages',headers=headers()).json();assert rows['total']==3
        assert {m['messageId'] for m in rows['items']}=={'90071992547409931234','90071992547409931235'}
        assert len({m['id'] for m in rows['items']})==3
        c.post('/v1/accounts/'+A+'/binding',headers=headers(admin=True),json={'action':'revoke'})
        send(c,s,s.accounts[0],mid='other')
        assert c.get('/v1/messages',headers=headers()).json()['total']==3

def test_binding_codes_source_isolation_expiry_attempts_and_rebind(tmp_path):
    s=settings(tmp_path);app=create_app(s,start_worker=False)
    with TestClient(app) as c:
        connect(c);code=c.post('/v1/accounts/'+A+'/binding',headers=headers(admin=True),json={'action':'create'}).json()['code']
        send(c,s,s.accounts[1],content=code);assert not app.state.store.binding(B).get('sender')
        for _ in range(8):send(c,s,s.accounts[0],content='SJ-'+'F'*32)
        send(c,s,s.accounts[0],content=code);assert not app.state.store.binding(A).get('sender')
        code=c.post('/v1/accounts/'+A+'/binding',headers=headers(admin=True),json={'action':'create'}).json()['code']
        with app.state.store.transaction() as db:db.execute('UPDATE bindings SET expires=0 WHERE source_id=?',(A,))
        send(c,s,s.accounts[0],content=code);assert not app.state.store.binding(A).get('sender')
        bind(c,s,s.accounts[0]);assert app.state.store.list('all','','',0,50)['total']==0
        assert code.encode() not in app.state.store.path.read_bytes()

def test_signature_recipient_xml_size_and_aes_roundtrip(tmp_path):
    s=settings(tmp_path);s.accounts[0].encryption='aes';s.accounts[0].encoding_aes_key='abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG'
    app=create_app(s,start_worker=False);a=s.accounts[0]
    with TestClient(app) as c:
        connect(c)
        code=c.post('/v1/accounts/'+A+'/binding',headers=headers(admin=True),json={'action':'create'}).json()['code']
        def encrypted(raw,appid=None):
            crypto=WeChatCrypto(a.callback_token,a.encoding_aes_key,appid or a.app_id)
            ts=str(int(time.time()));n='testnonce';body=crypto.encrypt_message(raw,n,ts)
            import xmltodict
            parsed=xmltodict.parse(body)['xml'];q={'timestamp':ts,'nonce':n,'msg_signature':parsed['MsgSignature'],'encrypt_type':'aes'}
            return c.post('/wechat/callback/'+A,params=q,content=body)
        assert encrypted(xml(a,content=code)).status_code==200
        assert encrypted(xml(a)).status_code==200
        assert encrypted(xml(a,mid='2'),appid='wx-wrong-app').status_code==400
        wrong=xml(a,mid='3').replace(a.recipient_id.encode(),b'gh_wrong_recipient')
        assert encrypted(wrong).status_code==400
        assert c.post('/wechat/callback/'+A,params=query(a),content=xml(a)).status_code==400
        assert encrypted(b'<!DOCTYPE xml [<!ENTITY x SYSTEM "file:///etc/passwd">]><xml/>').status_code==400
        assert c.post('/wechat/callback/'+A,content=b'x'*(s.max_message_bytes+1)).status_code==413
        b=s.accounts[1];q=query(b);q['signature']='0'*40
        assert c.post('/wechat/callback/'+B,params=q,content=xml(b)).status_code==400
        q=query(b);q['timestamp']='1000000000';q['signature']=sign(b.callback_token,q['timestamp'],q['nonce'])
        assert c.post('/wechat/callback/'+B,params=q,content=xml(b)).status_code==400
        assert app.state.store.list('all','','',0,50)['total']==1

def test_claim_frozen_target_lost_ack_restart_copy_and_lease_generation(tmp_path):
    s=settings(tmp_path);app=create_app(s,start_worker=False)
    with TestClient(app) as c:
        connect(c);bind(c,s,s.accounts[0]);send(c,s,s.accounts[0]);mid=c.get('/v1/messages',headers=headers()).json()['items'][0]['id']
        op=claim(c,mid).json()['operation']
        assert claim(c,mid,owner='other_device_12345').status_code==409
        repeat=claim(c,mid,record='20000101000000-b21b45e').json()['operation'];assert repeat['recordId']==RID
        with app.state.store.transaction() as db:
            stale=dict(op);stale['leaseUntil']=0;db.execute('UPDATE messages SET operation=? WHERE id=?',(json.dumps(stale),mid))
        renewed=claim(c,mid,owner='other_device_12345',record='20000101000000-b21b45e').json()['operation'];assert renewed['recordId']==RID and renewed['generation']==2
        assert ack(c,mid,op).status_code==409
        assert ack(c,mid,renewed).status_code==200
        assert ack(c,mid,renewed).json()==ack(c,mid,renewed).json()
        cp=c.post('/v1/messages/'+mid+'/copy',headers=headers(),json={'confirm':True,'copyId':'copy_operation_12345'});assert cp.status_code==200,cp.text
        same=c.post('/v1/messages/'+mid+'/copy',headers=headers(),json={'confirm':True,'copyId':'copy_operation_12345'}).json();assert same['id']==cp.json()['id']
        assert same['status']=='pending' and 'operation' not in same
    with TestClient(create_app(s,start_worker=False)) as c:
        assert c.get('/v1/info',headers=headers()).json()['workspaceId']==WORK
        assert c.get('/v1/messages',headers=headers()).json()['total']==2
        assert c.post('/v1/messages/'+mid+'/ignore',headers=headers()).status_code==409

def test_media_worker_bounded_fixed_origin_auth_and_recovery(tmp_path):
    s=settings(tmp_path,media_retry_seconds=1);s.accounts[0].app_secret='synthetic_secret';s.accounts[0].media_permission='available'
    seen=[];good=False
    def mock(req):
        nonlocal good
        seen.append(str(req.url))
        assert req.url.host=='api.weixin.qq.com'
        if req.url.path.endswith('/stable_token'):return httpx.Response(200,json={'access_token':'synthetic_access','expires_in':7200})
        if not good:return httpx.Response(200,content=b'<script>bad</script>',headers={'content-type':'text/html'})
        return httpx.Response(200,content=b'\x89PNG\r\n\x1a\nsyntheticimage',headers={'content-type':'image/png'})
    app=create_app(s,start_worker=False,media_client=httpx.AsyncClient(transport=httpx.MockTransport(mock)))
    with TestClient(app) as c:
        connect(c);bind(c,s,s.accounts[0]);send(c,s,s.accounts[0],kind='image',extra='<MediaId>synthetic-media-id</MediaId><PicUrl>http://127.0.0.1/secret</PicUrl>')
        m=c.get('/v1/messages',headers=headers()).json()['items'][0];mid=m['id'];aid=m['attachments'][0]['id']
        assert claim(c,mid).status_code==409
        for _ in range(3):
            asyncio.run(app.state.worker.once())
            with app.state.store.transaction() as db:db.execute('UPDATE media SET next_attempt=0')
        assert c.get('/v1/messages/'+mid,headers=headers()).json()['status']=='failed'
        good=True;c.post('/v1/messages/'+mid+'/retry',headers=headers());asyncio.run(app.state.worker.once())
        r=c.get('/v1/media/'+aid,headers=headers());assert r.status_code==200,r.text
        assert hashlib.sha256(r.content).hexdigest()==r.headers['x-content-sha256']
        assert all('127.0.0.1' not in x for x in seen)
        assert c.get('/v1/media/'+aid,headers={**headers(),'X-Workspace-ID':'wrong_workspace_123'}).status_code==403
        assert claim(c,mid).status_code==200
    assert not list((s.data_dir/'media').glob('*.part'))

def test_backup_restore_read_and_replay_identity(tmp_path):
    s=settings(tmp_path);st=Store(s);st.claim_workspace(WORK)
    code,_=st.new_binding(A);assert not st.authorize(A,'synthetic_sender',code);assert st.authorize(A,'synthetic_sender','body')
    mid,_=st.insert(A,'42',{'title':'合成备份','text':'原文','type':'image','createdAt':'2026-11-29T00:00:00Z','sourceName':'合成号A'},[{'media_id':'synthetic','name':'图.png','mime':'image/png'}])
    aid=st.get(mid)['attachments'][0]['id'];st.finish_media(aid,b'\x89PNG\r\n\x1a\nabc','image/png')
    snapshot=tmp_path/'backup';st.backup(snapshot)
    restored=Settings.model_validate({**s.model_dump(),'data_dir':snapshot});other=Store(restored)
    assert other.metadata('instance_id')==st.metadata('instance_id');assert other.metadata('workspace_id')==WORK
    assert other.get(mid)['attachments'][0]['status']=='ready'
    assert other.insert(A,'42',{'text':'repeat'},[])[1] is False
    assert other.authorize(A,'synthetic_sender','body')
    assert (snapshot/'media'/aid).read_bytes()==(st.assets/aid).read_bytes()

def test_concurrent_dedup_claim_and_pagination_quota(tmp_path):
    s=settings(tmp_path,max_messages=100);st=Store(s)
    def insert(i):return st.insert(A,str(i),{'text':str(i),'title':'合成','createdAt':'2026-11-29T00:00:00Z','sourceName':'A','type':'text'},[])
    with ThreadPoolExecutor(max_workers=8) as ex:results=list(ex.map(lambda _:insert(1),range(20)))
    assert sum(x[1] for x in results)==1
    for i in range(2,101):insert(i)
    with pytest.raises(Conflict):insert(101)
    a=st.list('all','','',0,20);b=st.list('all','','',int(a['nextCursor']),20)
    assert a['total']==100 and len(a['items'])==20 and not ({x['id'] for x in a['items']}&{x['id'] for x in b['items']})
    assert st.list('all',B,'',0,20)['total']==0

def test_cleaned_saved_tombstone_no_replay_and_shared_media_preserved(tmp_path):
    s=settings(tmp_path);st=Store(s)
    mid,_=st.insert(A,'42',{'title':'合成','text':'secret','type':'image','sourceName':'A','createdAt':'2026-11-29T00:00:00Z'},[{'media_id':'synthetic','name':'图.png','mime':'image/png'}])
    aid=st.get(mid)['attachments'][0]['id'];st.finish_media(aid,b'\x89PNG\r\n\x1a\nabc','image/png')
    op=st.claim(mid,OP,RID,{'destination':'native'},OWNER)['operation'];st.ack(mid,OP,RID,'native',OWNER,1)
    cp=st.copy_message(mid,'copy_operation_12345')
    with st.transaction() as db:db.execute('UPDATE messages SET saved_at=0 WHERE id=?',(mid,))
    st.cleanup();assert st.get(mid)['text']==''
    assert st.insert(A,'42',{'text':'late repeat'},[])[1] is False
    assert (st.assets/aid).is_file() and st.get(cp['id'])['attachments'][0]['status']=='ready'
    with pytest.raises(Conflict):st.copy_message(mid,'another_copy_12345')

def test_magic_reject_scripts_json_svg_and_category_mismatch():
    for data in [b'<svg/>',b'<html/>',b'{"video_url":"http://localhost"}',b'PK\x03\x04']:
        with pytest.raises(Exception):sniff(data,'image/jpeg')
    with pytest.raises(Exception):sniff(b'\x89PNG\r\n\x1a\nabc','audio/amr')
