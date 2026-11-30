from __future__ import annotations
import json
import os
import re
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

SOURCE = re.compile(r'^[a-z0-9][a-z0-9_-]{7,63}$')

class Account(BaseModel):
    model_config = ConfigDict(extra='forbid',hide_input_in_errors=True)
    source_id: str
    name: str = Field(min_length=1, max_length=100)
    app_id: str = Field(min_length=3, max_length=128)
    recipient_id: str = Field(min_length=3, max_length=128)
    callback_token: str = Field(min_length=16, max_length=128)
    encoding_aes_key: str | None = None
    app_secret: str | None = None
    encryption: Literal['plain', 'aes'] = 'aes'
    media_permission: Literal['unknown', 'available', 'unavailable'] = 'unknown'

    @field_validator('source_id')
    @classmethod
    def valid_source(cls, v):
        if not SOURCE.fullmatch(v):
            raise ValueError('source_id must be a stable random identifier of 8–64 characters')
        return v

    @model_validator(mode='after')
    def encryption_key(self):
        if self.encryption == 'aes' and (not self.encoding_aes_key or not re.fullmatch(r'[A-Za-z0-9+/]{43}', self.encoding_aes_key)):
            raise ValueError('AES mode requires a 43-character EncodingAESKey')
        return self

class Settings(BaseModel):
    model_config = ConfigDict(extra='forbid',hide_input_in_errors=True)
    client_token: str = Field(min_length=32, max_length=256)
    admin_token: str = Field(min_length=32, max_length=256)
    accounts: list[Account] = Field(min_length=1, max_length=20)
    data_dir: Path = Path('/data')
    max_message_bytes: int = Field(default=512 * 1024, ge=1024, le=2 * 1024 * 1024)
    max_media_bytes: int = Field(default=20 * 1024 * 1024, ge=1024, le=50 * 1024 * 1024)
    max_storage_bytes: int = Field(default=1024 * 1024 * 1024, ge=1024 * 1024)
    max_messages: int = Field(default=50000, ge=100)
    saved_retention_days: int = Field(default=7, ge=1, le=365)
    callback_max_age: int = Field(default=600, ge=60, le=3600)
    lease_seconds: int = Field(default=120, ge=10, le=600)
    media_retry_seconds: int = Field(default=30, ge=1, le=3600)
    transcription_enabled: bool = False
    transcription_runner_argv: list[str] = Field(default_factory=list,max_length=20)
    transcription_model_dir: Path = Path('/models/sensevoice-small-int8')
    transcription_timeout_seconds: int = Field(default=120,ge=1,le=120)
    transcription_max_audio_seconds: int = Field(default=60,ge=1,le=60)
    allowed_origins: list[str] = Field(default_factory=list)
    allow_loopback_origins: bool = False

    @field_validator('transcription_model_dir')
    @classmethod
    def local_model_dir(cls,path):
        if not path.is_absolute():raise ValueError('model directory must be an absolute local path')
        return path

    @field_validator('transcription_runner_argv')
    @classmethod
    def safe_runner(cls,argv):
        if argv and (not Path(argv[0]).is_absolute() or Path(argv[0]).name in {'sh','bash','zsh','dash','cmd','powershell','curl','wget'} or any('://' in arg or '\x00' in arg for arg in argv)):
            raise ValueError('runner must be a trusted absolute executable, without shell or network URLs')
        return argv

    @field_validator('allowed_origins')
    @classmethod
    def exact_origins(cls, values):
        for origin in values:
            try:
                parsed=urlsplit(origin)
                port=parsed.port
                if (parsed.scheme not in ('http','https') or not parsed.hostname or
                    parsed.username is not None or parsed.password is not None or
                    parsed.path or parsed.query or parsed.fragment or '*' in origin or
                    any(c.isspace() for c in origin) or origin!=f'{parsed.scheme}://{parsed.netloc}'):
                    raise ValueError()
            except ValueError:
                raise ValueError('allowed_origins must contain exact HTTP(S) origins, without wildcard, credentials, path or trailing slash') from None
        return values

    @model_validator(mode='after')
    def distinct(self):
        if self.client_token == self.admin_token:
            raise ValueError('client and admin tokens must differ')
        if len({a.source_id for a in self.accounts}) != len(self.accounts):
            raise ValueError('duplicate source_id')
        if len({a.app_id for a in self.accounts}) != len(self.accounts):
            raise ValueError('duplicate AppID')
        if len({a.recipient_id for a in self.accounts}) != len(self.accounts):
            raise ValueError('duplicate recipient_id')
        return self

    @classmethod
    def load(cls, path: str | None = None):
        path = path or os.environ.get('SHIJIAN_CONFIG', '/config/accounts.json')
        config_path = Path(path)
        if os.name != 'nt' and config_path.stat().st_mode & 0o077:
            raise ValueError('config file must be private (chmod 600)')
        return cls.model_validate(json.loads(config_path.read_text()))
