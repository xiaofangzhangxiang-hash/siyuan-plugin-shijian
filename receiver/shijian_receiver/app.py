from __future__ import annotations
import asyncio
from contextlib import asynccontextmanager, suppress
import hashlib
import json
import re
import secrets
import sqlite3
import time
from typing import Any, Literal
from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator
from . import __version__
from .config import Settings
from .db import Conflict, Store, re_safe_asset
from .media import MediaWorker
from .audio import AudioWorker
from .protocol import Info,Message,Page,Receipt,TranscriptionUpdate,TranscriptionUpdatePage
from .wechat import InvalidCallback, decode, payload_of, verification

ID = r'^\d{14}-[a-z0-9]{7}$'
UUID = r'^[a-zA-Z0-9_-]{16,128}$'
class Model(BaseModel):
    model_config=ConfigDict(extra='forbid')
class WorkspaceClaim(Model):
    workspaceId: str = Field(pattern=UUID)
    confirm: Literal[True]
class Binding(Model):
    action: Literal['create','revoke']
class Claim(Model):
    operationId: str = Field(min_length=16,max_length=128,pattern=UUID)
    recordId: str = Field(pattern=ID)
    target: dict[str,Any]
    owner: str = Field(pattern=UUID)
    @field_validator('target')
    @classmethod
    def target_safe(cls,v):
        if v.get('destination') not in ('native','liuhui') or len(json.dumps(v))>8192: raise ValueError('invalid target')
        return v
class Acknowledge(Model):
    operationId: str = Field(pattern=UUID)
    recordId: str = Field(pattern=ID)
    destination: Literal['native','liuhui']
    recovered: bool = False
    owner: str = Field(pattern=UUID)
    generation: int = Field(ge=1)
class Failure(Model):
    operationId: str = Field(pattern=UUID)
    owner: str = Field(pattern=UUID)
    generation: int = Field(ge=1)
    error: Literal['save_failed','unknown_result','attachment_failed','destination_unavailable'] = 'save_failed'
class Copy(Model):
    confirm: Literal[True]
    copyId: str = Field(pattern=UUID)

class TranscriptionRetry(Model):
    retryId:str=Field(pattern=UUID)
    expectedVersion:int=Field(ge=0,le=1000000000,strict=True)
class UpdateClaim(Model):
    owner:str=Field(pattern=UUID)
class UpdateAck(UpdateClaim):
    generation:int=Field(ge=1,strict=True)
    result:Literal['applied','blocked']
    reason:Literal['record_missing','user_modified','scope_changed']|None=None

class RateLimit:
    """Bounded process-local perimeter limit; binding-attempt limit is durable in SQLite."""
    def __init__(self): self.windows={}
    def allow(self,key,max_count=30,seconds=60):
        now=time.monotonic();start,count=self.windows.get(key,(now,0))
        if now-start>seconds:start,count=now,0
        if len(self.windows)>2048:
            self.windows={k:v for k,v in self.windows.items() if now-v[0]<seconds}
            if len(self.windows)>2048:return False
        self.windows[key]=(start,count+1)
        return count<max_count

def create_app(settings: Settings, *, start_worker=True, media_client=None):
    store=Store(settings);limiter=RateLimit();accounts={a.source_id:a for a in settings.accounts}
    worker=MediaWorker(settings,store,media_client);audio_worker=AudioWorker(settings,store)
    @asynccontextmanager
    async def lifespan(app):
        task=asyncio.create_task(worker.run()) if start_worker else None
        audio_task=asyncio.create_task(audio_worker.run()) if start_worker and settings.transcription_enabled else None
        try: yield
        finally:
            for running in (task,audio_task):
                if running:
                    running.cancel()
                    with suppress(asyncio.CancelledError):await running
            await worker.close()
    app=FastAPI(title='拾简接收服务',version=__version__,lifespan=lifespan,docs_url=None,redoc_url=None,openapi_url=None)
    app.state.audio_worker=audio_worker
    app.state.store=store;app.state.worker=worker;app.state.settings=settings
    if settings.allowed_origins or settings.allow_loopback_origins:
        loopback_origin = r'^https?://(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$' if settings.allow_loopback_origins else None
        app.add_middleware(CORSMiddleware,allow_origins=settings.allowed_origins,allow_origin_regex=loopback_origin,allow_methods=['GET','POST'],allow_headers=['Authorization','Content-Type','X-Workspace-ID'],expose_headers=['X-Content-SHA256'],allow_credentials=False,max_age=600)

    @app.middleware('http')
    async def security(request:Request,call_next):
        length=request.headers.get('content-length')
        if length:
            try:
                if int(length)>settings.max_message_bytes: return JSONResponse({'error':'request_too_large'},413)
            except ValueError:return JSONResponse({'error':'invalid_request'},400)
        # Bound chunked bodies too, before Pydantic/XML parsing.
        size=0;parts=[]
        async for part in request.stream():
            size+=len(part)
            if size>settings.max_message_bytes:return JSONResponse({'error':'request_too_large'},413)
            parts.append(part)
        request._body=b''.join(parts)
        response=await call_next(request)
        response.headers['Cache-Control']='no-store'
        response.headers['X-Content-Type-Options']='nosniff'
        response.headers['Referrer-Policy']='no-referrer'
        return response

    @app.exception_handler(Conflict)
    async def conflict(_,exc):return JSONResponse({'error':'conflict','message':str(exc)},409)
    @app.exception_handler(KeyError)
    async def notfound(_,exc):return JSONResponse({'error':'not_found'},404)
    @app.exception_handler(RequestValidationError)
    async def invalid(_,exc):return JSONResponse({'error':'invalid_request','message':'请求参数无效'},422)
    @app.exception_handler(Exception)
    async def unexpected(_,exc):return JSONResponse({'error':'temporarily_unavailable','message':'暂时无法完成操作，请稍后重试'},503)

    def auth(request:Request,authorization:str|None=Header(default=None)):
        if not limiter.allow(('auth',request.client.host if request.client else ''),300):raise HTTPException(429,'rate_limited')
        raw=(authorization or '').removeprefix('Bearer ')
        if not authorization or not authorization.startswith('Bearer ') or len(raw)>256:raise HTTPException(401,'unauthorized')
        # Digests avoid keeping another raw-token copy in auth closures; config remains private.
        digest=hashlib.sha256(raw.encode()).digest()
        if secrets.compare_digest(digest,hashlib.sha256(settings.admin_token.encode()).digest()):return 'admin'
        if secrets.compare_digest(digest,hashlib.sha256(settings.client_token.encode()).digest()):return 'client'
        raise HTTPException(401,'unauthorized')

    def admin(role=Depends(auth)):
        if role!='admin':raise HTTPException(403,'admin_required')
        return role

    def workspace(role=Depends(auth),x_workspace_id:str|None=Header(default=None)):
        expected=store.metadata('workspace_id')
        if not expected or not x_workspace_id or not secrets.compare_digest(expected,x_workspace_id):raise HTTPException(403,'workspace_mismatch')
        return x_workspace_id

    def info():
        return {'protocol':1,'version':__version__,'instanceId':store.metadata('instance_id'),'workspaceId':store.metadata('workspace_id'),'backend':'docker','capabilities':{'backend':'docker','mediaPrepare':False,'mediaDownload':True,'mediaProcessing':'background','maxMediaBytes':settings.max_media_bytes,'imageMaxBytes':settings.max_media_bytes,'mediaBudgetBytes':settings.max_storage_bytes,'messageTypes':['text','link','image','voice','video','shortvideo','location'],'voiceDownload':True,'videoDownload':True,'videoDownloadMode':'direct-only','cleanupEnabled':True,'cleanupMode':'explicit-saved-media','transcription':settings.transcription_enabled,'transcriptionUpdates':True,'transcriptionEngine':'sensevoice-small-int8-2024-07-17/sherpa-onnx-2.0.3','transcriptionMaxSeconds':settings.transcription_max_audio_seconds,'attachmentCleanup':True},'accounts':[{'sourceId':a.source_id,'name':a.name,'bound':bool(store.binding(a.source_id).get('sender')),'mediaPermission':a.media_permission,'callbackPath':f'/wechat/callback/{a.source_id}','encryption':a.encryption,'callbackVerified':bool(store.metadata('verified:'+a.source_id))} for a in settings.accounts]}

    @app.get('/healthz')
    def health():
        store.metadata('instance_id')
        return {'ok':True,'version':__version__}

    @app.get('/v1/info',response_model=Info,response_model_exclude_none=False,dependencies=[Depends(auth)])
    def get_info(role=Depends(auth)):
        return {**info(),'authRole':role}

    @app.post('/v1/workspace/claim',response_model=Info,response_model_exclude_none=False,dependencies=[Depends(auth)])
    def workspace_claim(body:WorkspaceClaim):
        store.claim_workspace(body.workspaceId)
        return info()

    @app.post('/v1/accounts/{source_id}/binding',dependencies=[Depends(admin),Depends(workspace)])
    def binding(source_id:str,body:Binding):
        if source_id not in accounts:raise KeyError(source_id)
        if not limiter.allow(('binding',source_id),6):raise HTTPException(429,'rate_limited')
        if body.action=='revoke':store.revoke(source_id);return {'revoked':True}
        code,expires=store.new_binding(source_id)
        return {'code':code,'expiresAt':time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime(expires))}

    @app.get('/v1/messages',response_model=Page,response_model_exclude_none=False,dependencies=[Depends(workspace)])
    def messages(status:Literal['all','pending','saved','failed','ignored']='all',source:str=Query(default='',max_length=64),q:str=Query(default='',max_length=200),cursor:int=Query(default=0,ge=0),limit:int=Query(default=50,ge=1,le=100)):
        return store.list(status,source,q,cursor,limit)

    @app.get('/v1/messages/{msg_id}',response_model=Message,response_model_exclude_none=True,dependencies=[Depends(workspace)])
    def message(msg_id:str):return store.get(msg_id)

    @app.post('/v1/messages/{msg_id}/claim',response_model=Message,response_model_exclude_none=True,dependencies=[Depends(workspace)])
    def claim(msg_id:str,body:Claim):return store.claim(msg_id,body.operationId,body.recordId,body.target,body.owner)

    @app.post('/v1/messages/{msg_id}/ack',response_model=Receipt,response_model_exclude_none=True,dependencies=[Depends(workspace)])
    def ack(msg_id:str,body:Acknowledge):return store.ack(msg_id,body.operationId,body.recordId,body.destination,body.owner,body.generation,body.recovered)

    @app.post('/v1/messages/{msg_id}/failure',response_model=Message,response_model_exclude_none=True,dependencies=[Depends(workspace)])
    def failure(msg_id:str,body:Failure):
        store.failure(msg_id,body.operationId,body.error,body.owner,body.generation)
        return store.get(msg_id)

    @app.post('/v1/messages/{msg_id}/ignore',response_model=Message,response_model_exclude_none=True,dependencies=[Depends(workspace)])
    def ignore(msg_id:str):store.ignore(msg_id);return store.get(msg_id)

    @app.post('/v1/messages/{msg_id}/retry',response_model=Message,response_model_exclude_none=True,dependencies=[Depends(workspace)])
    def retry(msg_id:str):return store.retry(msg_id)

    @app.post('/v1/messages/{msg_id}/copy',response_model=Message,response_model_exclude_none=True,dependencies=[Depends(workspace)])
    def copy(msg_id:str,body:Copy):return store.copy_message(msg_id,body.copyId)

    @app.post('/v1/messages/{msg_id}/transcription/retry',response_model=Message,response_model_exclude_none=True,dependencies=[Depends(workspace)])
    def transcription_retry(msg_id:str,body:TranscriptionRetry):
        return store.retry_transcription(msg_id,body.retryId,body.expectedVersion)

    @app.get('/v1/transcription/updates',response_model=TranscriptionUpdatePage,response_model_exclude_none=False,dependencies=[Depends(workspace)])
    def updates(cursor:int=Query(default=0,ge=0),limit:int=Query(default=50,ge=1,le=100)):
        return store.transcription_updates(cursor,limit)

    @app.post('/v1/transcription/updates/{update_id}/claim',response_model=TranscriptionUpdate,response_model_exclude_none=True,dependencies=[Depends(workspace)])
    def update_claim(update_id:str,body:UpdateClaim):
        if not re_safe_asset(update_id):raise KeyError(update_id)
        return store.claim_update(update_id,body.owner)

    @app.post('/v1/transcription/updates/{update_id}/ack',response_model=TranscriptionUpdate,response_model_exclude_none=True,dependencies=[Depends(workspace)])
    def update_ack(update_id:str,body:UpdateAck):
        if not re_safe_asset(update_id):raise KeyError(update_id)
        if (body.result=='blocked')!=(body.reason is not None):raise HTTPException(422,'invalid_request')
        return store.ack_update(update_id,body.owner,body.generation,body.result,body.reason)

    @app.get('/v1/media/{aid}',dependencies=[Depends(workspace)])
    def media(aid:str):
        if not re_safe_asset(aid):raise KeyError(aid)
        row=store.media_row(aid)
        if row['status']!='ready' or not row['path'] or not re_safe_asset(row['path']):raise Conflict('附件尚未取得')
        path=store.assets/row['path']
        if path.is_symlink() or not path.is_file() or path.resolve().parent!=store.assets.resolve():raise KeyError(aid)
        # Detect local disk damage; metadata alone is not evidence of valid attachment bytes.
        if hashlib.sha256(path.read_bytes()).hexdigest()!=row['sha256']:raise Conflict('附件校验失败，请恢复备份')
        return FileResponse(path,media_type=row['mime'],filename=row['name'],headers={'X-Content-SHA256':row['sha256']})

    @app.get('/wechat/callback/{source_id}',response_class=PlainTextResponse,operation_id='verifyWeChatCallback')
    @app.post('/wechat/callback/{source_id}',response_class=PlainTextResponse,operation_id='receiveWeChatMessage')
    async def callback(source_id:str,request:Request):
        account=accounts.get(source_id)
        if not account:raise HTTPException(404,'not_found')
        if not limiter.allow(('callback',source_id,request.client.host if request.client else ''),240):raise HTTPException(429,'rate_limited')
        query=dict(request.query_params)
        if len(request.url.query)>12000:raise HTTPException(400,'invalid_callback')
        try:
            if request.method=='GET':
                echo=verification(account,settings,query)
                with store.transaction() as db:db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)',('verified:'+source_id,str(int(time.time()))))
                return PlainTextResponse(echo)
            values,message=decode(account,settings,query,await request.body())
            if not store.authorize(source_id,values['FromUserName'],values.get('Content','')):return PlainTextResponse('success')
            parsed=payload_of(account,values,message)
            if parsed:
                msg_id,payload,assets=parsed
                await asyncio.to_thread(store.insert,source_id,msg_id,payload,assets,values['FromUserName'])
            return PlainTextResponse('success')
        except (Conflict,OSError,sqlite3.Error):
            # Persistence failure is not acknowledged; WeChat may retry.
            return PlainTextResponse('temporarily unavailable',status_code=503)
        except Exception:
            # Do not return XML/parser/SDK exception details containing private payload.
            return PlainTextResponse('invalid callback',status_code=400)
    return app

def load_app():
    try:
        return create_app(Settings.load())
    except Exception:
        raise RuntimeError('接收服务配置或数据不可用；请在本机核对私有配置、权限和数据库版本。诊断不包含凭据。') from None
