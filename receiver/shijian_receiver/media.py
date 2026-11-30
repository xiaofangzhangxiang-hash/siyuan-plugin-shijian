from __future__ import annotations
import asyncio
import json
import time
import httpx
from .config import Settings
from .db import Store

class MediaFailure(Exception):
    def __init__(self,code='invalid_media',retryable=True,provider_code=None):
        self.code=code;self.retryable=retryable;self.provider_code=provider_code;super().__init__(code)

def provider_failure(data,phase='token'):
    # Never store/echo errmsg or the token-bearing request URL.
    code=data.get('errcode') if isinstance(data,dict) else None
    if not isinstance(code,int):return MediaFailure('invalid_response')
    kind={40001:'credentials_invalid',40013:'credentials_invalid',40125:'credentials_invalid',40014:'token_invalid',42001:'token_expired',40164:'ip_not_allowed',48001:'permission_denied',40007:'media_unavailable',45009:'provider_rate_limited'}.get(code,'provider_error')
    if code==40001 and phase=='media':kind='token_invalid'
    return MediaFailure(kind,kind in {'token_invalid','token_expired','provider_rate_limited','provider_error'},code)

def sniff(content: bytes, expected: str):
    if content.startswith(b'\xff\xd8\xff'): mime='image/jpeg'
    elif content.startswith(b'\x89PNG\r\n\x1a\n'): mime='image/png'
    elif content.startswith((b'GIF87a',b'GIF89a')): mime='image/gif'
    elif content[:4]==b'RIFF' and content[8:12]==b'WEBP': mime='image/webp'
    elif content.startswith(b'#!AMR'): mime='audio/amr'
    elif content.startswith(b'ID3') or content[:2] in (b'\xff\xfb',b'\xff\xf3',b'\xff\xf2'): mime='audio/mpeg'
    elif content[:4]==b'RIFF' and content[8:12]==b'WAVE': mime='audio/wav'
    elif len(content)>12 and content[4:8]==b'ftyp': mime='video/mp4'
    else: raise MediaFailure('unsupported_media_format',False)
    if mime.split('/')[0]!=expected.split('/')[0]: raise MediaFailure('media_type_mismatch',False)
    return mime

async def bounded_json(response):
    parts=[];total=0
    async for part in response.aiter_bytes():
        total+=len(part)
        if total>65536:raise MediaFailure('invalid_response',False)
        parts.append(part)
    try:return json.loads(b''.join(parts))
    except Exception:raise MediaFailure('invalid_response') from None

class MediaWorker:
    """One bounded worker. Only fixed official API origins; never download PicUrl/Url."""
    def __init__(self, settings: Settings, store: Store, client: httpx.AsyncClient | None=None):
        self.settings=settings;self.store=store
        self.client=client or httpx.AsyncClient(timeout=httpx.Timeout(20,connect=5),follow_redirects=False,trust_env=False)
        self.accounts={a.source_id:a for a in settings.accounts};self.tokens={};self.closed=False

    async def token(self, account):
        old=self.tokens.get(account.source_id)
        if old and old[1]>time.time(): return old[0]
        if not account.app_secret:raise MediaFailure('credentials_missing',False)
        if account.media_permission=='unavailable':raise MediaFailure('permission_denied',False)
        async with self.client.stream('POST','https://api.weixin.qq.com/cgi-bin/stable_token',json={'grant_type':'client_credential','appid':account.app_id,'secret':account.app_secret,'force_refresh':False}) as r:
            if r.status_code!=200:raise MediaFailure('provider_http_error',r.status_code>=500 or r.status_code==429)
            d=await bounded_json(r)
        if not isinstance(d,dict):raise MediaFailure('invalid_response')
        if not isinstance(d.get('access_token'),str):raise provider_failure(d)
        self.tokens[account.source_id]=(d['access_token'],time.time()+min(int(d.get('expires_in',300)),7200)-60)
        return d['access_token']

    async def download(self, row):
        if row.get('role','original')!='original':raise MediaFailure('derived_media_pending',False)
        account=self.accounts.get(row['source_id'])
        if not account: raise MediaFailure()
        token=await self.token(account)
        async with self.client.stream('GET','https://api.weixin.qq.com/cgi-bin/media/get',params={'access_token':token,'media_id':row['wechat_media_id']}) as r:
            if r.status_code!=200: raise MediaFailure()
            if 'json' in r.headers.get('content-type','').lower():
                # Video CDN redirects require a separately audited official-origin policy.
                # This version keeps the message incomplete instead of fetching arbitrary JSON URLs.
                data=await bounded_json(r)
                if isinstance(data,dict) and data.get('video_url'):raise MediaFailure('video_url_not_supported',False)
                failure=provider_failure(data,'media')
                if failure.code in ('token_invalid','token_expired'):self.tokens.pop(row['source_id'],None)
                raise failure
            size=0;parts=[]
            async for chunk in r.aiter_bytes():
                size+=len(chunk)
                if size>self.settings.max_media_bytes:raise MediaFailure('media_too_large',False)
                parts.append(chunk)
            content=b''.join(parts)
            return content,sniff(content,row['mime'])

    async def once(self):
        row=await asyncio.to_thread(self.store.next_media)
        if not row: return False
        if await asyncio.to_thread(self.store.recover_published,row['id']): return True
        try:
            content,mime=await self.download(row)
            await asyncio.to_thread(self.store.finish_media,row['id'],content,mime)
        except Exception as error:
            # Do not log httpx errors: request URLs include app secrets/access tokens.
            failure=error if isinstance(error,MediaFailure) else MediaFailure('network_timeout' if isinstance(error,httpx.TimeoutException) else 'network_error')
            await asyncio.to_thread(self.store.fail_media,row['id'],failure.code,failure.retryable,failure.provider_code)
        return True

    async def run(self):
        while not self.closed:
            try:
                if not await self.once():await asyncio.sleep(1)
            except asyncio.CancelledError:raise
            except Exception:await asyncio.sleep(2)

    async def close(self):
        self.closed=True;await self.client.aclose()
