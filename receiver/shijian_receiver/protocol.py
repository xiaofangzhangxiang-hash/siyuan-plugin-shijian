"""Version-one wire response models; exported into OpenAPI for direct consumers."""
from typing import Any, Literal
from pydantic import BaseModel, ConfigDict

class Response(BaseModel):
    model_config=ConfigDict(extra='allow')
class AccountInfo(Response):
    sourceId:str
    name:str
    bound:bool
    mediaPermission:Literal['unknown','available','unavailable']
    callbackPath:str
    encryption:Literal['plain','aes']
    callbackVerified:bool
class Capabilities(Response):
    backend:Literal['docker']='docker'
    mediaPrepare:bool=False
    mediaDownload:bool=True
    transcription:bool=False
    transcriptionUpdates:bool=True
class Info(Response):
    protocol:Literal[1]
    version:str
    instanceId:str
    workspaceId:str|None
    accounts:list[AccountInfo]
    backend:Literal['docker']='docker'
    authRole:Literal['client','admin']|None=None
    capabilities:Capabilities|None=None
class Attachment(Response):
    id:str
    name:str
    mime:str
    size:int
    status:Literal['pending','ready','failed']
    sha256:str|None=None
    error:str|None=None
    role:Literal['original','playback']='original'
    errorCode:str|None=None
    retryable:bool=True
    providerCode:int|None=None
class Operation(Response):
    id:str
    recordId:str
    target:dict[str,Any]
    owner:str
    generation:int
    leaseUntil:float
class Receipt(Response):
    recordId:str
    plannedRecordId:str
    recovered:bool
    destination:Literal['native','liuhui']
    savedAt:str
class Transcription(Response):
    status:Literal['disabled','queued','running','ready','failed']
    version:int
    inputSha256:str|None=None
    text:str|None=None
    errorCode:str|None=None
    retryable:bool
    metrics:dict[str,Any]|None=None
    playbackErrorCode:str|None=None
class Message(Response):
    id:str
    sourceId:str
    sourceName:str
    messageId:str
    type:str
    text:str
    title:str
    createdAt:str
    attachments:list[Attachment]
    status:Literal['pending','saved','failed','ignored']
    error:str|None=None
    operation:Operation|None=None
    receipt:Receipt|None=None
    transcription:Transcription|None=None
class Page(Response):
    items:list[Message]
    total:int
    nextCursor:str|None

class TranscriptionUpdate(Response):
    updateId:str
    messageRecordId:str
    recordId:str
    sourceId:str
    messageId:str
    target:dict[str,Any]
    version:int
    inputSha256:str
    text:str
    status:Literal['pending','applied','blocked']
    reason:str|None=None
    owner:str|None=None
    generation:int|None=None
    leaseUntil:float|None=None
class TranscriptionUpdatePage(Response):
    items:list[TranscriptionUpdate]
    total:int
    nextCursor:str|None
