from __future__ import annotations
from datetime import datetime, timezone
import hashlib
import re
import time
from urllib.parse import urlparse
import xmltodict
from wechatpy import parse_message
from wechatpy.crypto import WeChatCrypto
from wechatpy.utils import check_signature
from .config import Account, Settings

class InvalidCallback(Exception):
    pass

def safe_xml(body: bytes | str, limit: int):
    if isinstance(body,str): body=body.encode()
    if len(body)>limit or any(x in body.upper() for x in (b'<!DOCTYPE',b'<!ENTITY')): raise InvalidCallback()
    # The WeChat wire format only needs a shallow <xml> with scalar fields.
    data=xmltodict.parse(body,disable_entities=True)
    root=data.get('xml')
    if not isinstance(root,dict) or len(root)>50 or any(isinstance(v,(dict,list)) for v in root.values()): raise InvalidCallback()
    return root

def validate_clock(settings: Settings, query):
    stamp=query.get('timestamp','');nonce=query.get('nonce','')
    if not re.fullmatch(r'\d{10}',stamp) or abs(time.time()-int(stamp))>settings.callback_max_age or not nonce or len(nonce)>128: raise InvalidCallback()

def validate_query(account: Account, settings: Settings, query):
    validate_clock(settings,query)
    stamp=query['timestamp'];nonce=query['nonce']
    if account.encryption=='aes':
        # The configured mode determines policy; the caller cannot downgrade it.
        if query.get('encrypt_type') not in (None,'aes') or not re.fullmatch(r'[a-f0-9]{40}',query.get('msg_signature','')): raise InvalidCallback()
    else:
        if query.get('encrypt_type') or not re.fullmatch(r'[a-f0-9]{40}',query.get('signature','')): raise InvalidCallback()
        check_signature(account.callback_token,query['signature'],stamp,nonce)

def verification(account: Account, settings: Settings, query):
    validate_clock(settings,query)
    echo=query.get('echostr','')
    if not echo or len(echo)>8192: raise InvalidCallback()
    if account.encryption=='aes' and 'msg_signature' in query:
        validate_query(account,settings,query)
        # SDK validates signature, padding and recipient AppID. Business recipient
        # validation belongs to message parsing, not the encrypted echo payload.
        if not re.fullmatch(r'[A-Za-z0-9+/=]+',echo): raise InvalidCallback()
        return WeChatCrypto(account.callback_token,account.encoding_aes_key,account.app_id).decrypt_message(('<xml><Encrypt>'+echo+'</Encrypt></xml>').encode(),query['msg_signature'],query['timestamp'],query['nonce'])
    # Standard URL validation uses a signed plaintext echo, including AES accounts.
    # This GET-only branch never changes POST message encryption requirements.
    if query.get('encrypt_type') not in (None,'aes' if account.encryption=='aes' else None) or not re.fullmatch(r'[a-f0-9]{40}',query.get('signature','')):raise InvalidCallback()
    check_signature(account.callback_token,query['signature'],query['timestamp'],query['nonce'])
    return echo

def decode(account: Account, settings: Settings, query, body):
    validate_query(account,settings,query)
    outer=safe_xml(body,settings.max_message_bytes)
    if account.encryption=='aes':
        if 'Encrypt' not in outer: raise InvalidCallback()
        if outer.get('ToUserName') and outer['ToUserName']!=account.recipient_id: raise InvalidCallback()
        plain=WeChatCrypto(account.callback_token,account.encoding_aes_key,account.app_id).decrypt_message(body,query['msg_signature'],query['timestamp'],query['nonce'])
        values=safe_xml(plain,settings.max_message_bytes)
    else:
        if 'Encrypt' in outer: raise InvalidCallback()
        plain=body;values=outer
    if values.get('ToUserName')!=account.recipient_id: raise InvalidCallback()
    if not isinstance(values.get('FromUserName'),str) or not 1<=len(values['FromUserName'])<=128: raise InvalidCallback()
    message=parse_message(plain)
    return values,message

def payload_of(account, values, message):
    kind=values.get('MsgType')
    if kind not in {'text','image','link','voice','video','shortvideo','location'}: return None
    msg_id=values.get('MsgId','')
    if not re.fullmatch(r'\d{1,32}',str(msg_id)): raise InvalidCallback()
    try:
        created=datetime.fromtimestamp(int(values['CreateTime']),timezone.utc).isoformat().replace('+00:00','Z')
    except (ValueError,KeyError,OverflowError): raise InvalidCallback()
    text=values.get('Content','') if kind=='text' else ''
    p={'sourceName':account.name,'type':kind,'text':text,'title':text[:50] or {'image':'图片','voice':'语音','video':'视频','shortvideo':'短视频','location':'位置','link':'链接'}[kind] if kind!='text' else text[:50] or '文字','createdAt':created}
    media=[]
    if kind=='link':
        raw=values.get('Url','');u=urlparse(raw)
        p.update(title=values.get('Title') or '链接',description=values.get('Description') or '')
        if u.scheme in ('http','https') and u.hostname and not u.username and not u.password: p['url']=raw
        else: p.update(description='链接格式不受支持，未自动打开',text='')
    if kind=='voice': p['text']=values.get('Recognition') or ''
    if kind=='location':
        x=values.get('Location_X','');y=values.get('Location_Y','')
        try:
            if not (-90<=float(x)<=90 and -180<=float(y)<=180): raise ValueError()
        except ValueError: raise InvalidCallback()
        p['text']=f"{values.get('Label','位置')}\n纬度：{x}；经度：{y}"
    if kind in {'image','voice','video','shortvideo'}:
        mid=values.get('MediaId','')
        if not isinstance(mid,str) or not 1<=len(mid)<=512: raise InvalidCallback()
        extensions={'image':('图片.jpg','image/jpeg'),'voice':('语音.amr','audio/amr'),'video':('视频.mp4','video/mp4'),'shortvideo':('短视频.mp4','video/mp4')}
        name,mime=extensions[kind];media=[{'media_id':mid,'name':name,'mime':mime}]
    return str(msg_id),p,media
