"""GET URL verification must not weaken AES message POST validation."""
import time
import xmltodict
from fastapi.testclient import TestClient
from wechatpy.crypto import WeChatCrypto
from shijian_receiver.app import create_app
from test_receiver import settings,query,xml,sign


def account(tmp_path):
    s=settings(tmp_path);s.accounts[0].encryption='aes';s.accounts[0].encoding_aes_key='abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';return s,s.accounts[0]


def test_aes_account_accepts_normal_signed_get_without_downgrading_posts(tmp_path):
    s,a=account(tmp_path);path='/wechat/callback/'+a.source_id
    with TestClient(create_app(s,start_worker=False)) as client:
        q={**query(a),'echostr':'synthetic-url-validation-123456'}
        r=client.get(path,params=q);assert r.status_code==200;assert r.text==q['echostr']
        assert client.post(path,params=query(a),content=xml(a)).status_code==400
        for change in [{'signature':'0'*40},{'signature':''},{'nonce':''},{'timestamp':'1000000000'},{'echostr':''},{'echostr':'x'*8193}]:
            assert client.get(path,params={**q,**change}).status_code==400
        # A bad encrypted signature must never fall back to a good plain signature.
        assert client.get(path,params={**q,'msg_signature':'0'*40}).status_code==400


def test_encrypted_echo_variant_is_retained_and_wrong_appid_rejected(tmp_path):
    s,a=account(tmp_path);path='/wechat/callback/'+a.source_id
    with TestClient(create_app(s,start_worker=False)) as client:
        for appid,expected in [(a.app_id,200),('wx-wrong-app',400)]:
            ts=str(int(time.time()));nonce='synthetic-nonce';echo='synthetic-encrypted-echo'
            v=xmltodict.parse(WeChatCrypto(a.callback_token,a.encoding_aes_key,appid).encrypt_message(echo,nonce,ts))['xml']
            q={'timestamp':ts,'nonce':nonce,'msg_signature':v['MsgSignature'],'encrypt_type':'aes','echostr':v['Encrypt']}
            r=client.get(path,params=q);assert r.status_code==expected
            if expected==200:assert r.text==echo
