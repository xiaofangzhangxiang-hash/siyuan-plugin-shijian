"""One on-demand offline subprocess slot; original audio remains immutable."""
from __future__ import annotations
import asyncio
import hashlib
import json
import math
import os
from pathlib import Path
import secrets
import signal
import sys
import tempfile
from .db import re_safe_asset

ERRORS={'model_missing','model_hash_mismatch','decoder_failed','duration_exceeded','unsupported_audio','asr_timeout','asr_failed','empty_audio','resource_unavailable','invalid_runner_output','input_corrupt','worker_interrupted','storage_full'}
class AudioError(Exception):
    def __init__(self,code):self.code=code if code in ERRORS else 'asr_failed';super().__init__(self.code)

def safe_metrics(value):
    result={}
    if isinstance(value,dict):
        for k in ('durationSeconds','elapsedSeconds','peakMemoryMiB','cpuSeconds'):
            v=value.get(k)
            if isinstance(v,(int,float)) and not isinstance(v,bool) and math.isfinite(v) and 0<=v<=1e12:result[k]=v
    return result

def valid_input(path,sha,max_bytes):
    if path.is_symlink() or not path.is_file() or path.stat().st_size>max_bytes:return False
    with path.open('rb') as source:return hashlib.file_digest(source,'sha256').hexdigest()==sha

class AudioWorker:
    def __init__(self,settings,store):
        self.settings=settings;self.store=store;self.owner=secrets.token_hex(16);self.last_error=None;self.run_lock=asyncio.Lock()

    async def _run(self,path,playback):
        async with self.run_lock:
            return await self._run_locked(path,playback)

    async def _run_locked(self,path,playback):
        argv=self.settings.transcription_runner_argv or [sys.executable,'-m','shijian_receiver.asr_runner']
        args=[*argv,'--input',str(path),'--playback-output',str(playback),'--model-dir',str(self.settings.transcription_model_dir),'--max-seconds',str(self.settings.transcription_max_audio_seconds)]
        env={'PATH':os.defpath,'LANG':'C.UTF-8','OMP_NUM_THREADS':'1','OPENBLAS_NUM_THREADS':'1','MKL_NUM_THREADS':'1','NUMEXPR_NUM_THREADS':'1','PYTHONPATH':str(Path(__file__).resolve().parent.parent)}
        process=await asyncio.create_subprocess_exec(*args,stdin=asyncio.subprocess.DEVNULL,stdout=asyncio.subprocess.PIPE,stderr=asyncio.subprocess.PIPE,env=env,start_new_session=os.name=='posix')
        async def bounded(stream,limit):
            parts=[];size=0
            while True:
                part=await stream.read(min(4096,limit-size+1))
                if not part:return b''.join(parts)
                size+=len(part)
                if size>limit:raise AudioError('invalid_runner_output')
                parts.append(part)
        async def kill():
            if process.returncode is None:
                try:
                    if os.name=='posix':os.killpg(process.pid,signal.SIGKILL)
                    else:process.kill()
                except ProcessLookupError:pass
            await process.wait()
        tasks=[asyncio.create_task(bounded(process.stdout,128*1024)),asyncio.create_task(bounded(process.stderr,8192)),asyncio.create_task(process.wait())]
        try:
            stdout,_,code=await asyncio.wait_for(asyncio.gather(*tasks),self.settings.transcription_timeout_seconds)
            if code<0:raise AudioError('resource_unavailable')
            try:result=json.loads(stdout)
            except Exception:raise AudioError('invalid_runner_output') from None
            if not isinstance(result,dict):raise AudioError('invalid_runner_output')
            error=result.get('errorCode')
            if error and error not in ERRORS:raise AudioError('invalid_runner_output')
            if code and not error:raise AudioError('asr_failed')
            text=result.get('text','')
            if not isinstance(text,str) or len(text)>20000:raise AudioError('invalid_runner_output')
            if not error and not text.strip():raise AudioError('empty_audio')
            return {'text':text.strip(),'errorCode':error,'metrics':safe_metrics(result.get('metrics')),'playbackReady':result.get('playbackReady') is True}
        except asyncio.TimeoutError:
            await kill();raise AudioError('asr_timeout') from None
        except BaseException:
            await kill();raise
        finally:
            for task in tasks:
                if not task.done():task.cancel()
            await asyncio.gather(*tasks,return_exceptions=True)

    async def once(self):
        if not self.settings.transcription_enabled:return False
        job=await asyncio.to_thread(self.store.audio_claim,self.owner)
        if not job:return False
        try:
            row=await asyncio.to_thread(self.store.media_row,job['media_id'])
            if not row['path'] or not re_safe_asset(row['path']):raise AudioError('input_corrupt')
            path=self.store.assets/row['path']
            if not await asyncio.to_thread(valid_input,path,job['input_sha256'],self.settings.max_media_bytes):raise AudioError('input_corrupt')
            with tempfile.TemporaryDirectory(prefix='shijian-audio-') as tmp:
                playback=Path(tmp)/'playback.wav'
                result=await self._run(path,playback)
                if result['playbackReady'] and playback.is_file() and not playback.is_symlink() and playback.stat().st_size<=self.settings.max_media_bytes:
                    from .media import sniff
                    content=await asyncio.to_thread(playback.read_bytes)
                    if sniff(content,'audio/wav')!='audio/wav':raise AudioError('decoder_failed')
                    try:await asyncio.to_thread(self.store.publish_playback,job,content)
                    except (OSError,ValueError):await asyncio.to_thread(self.store.playback_failure,job,'playback_publish_failed')
                await asyncio.to_thread(self.store.finish_audio,job,result['text'],result['errorCode'],True,result['metrics'])
        except asyncio.CancelledError:raise
        except Exception as error:
            code=error.code if isinstance(error,AudioError) else 'asr_failed'
            await asyncio.to_thread(self.store.finish_audio,job,None,code,True,{})
        return True

    async def run(self):
        while True:
            try:
                if not await self.once():await asyncio.sleep(1)
                self.last_error=None
            except asyncio.CancelledError:raise
            except Exception:
                self.last_error='audio_worker_unavailable';await asyncio.sleep(2)
