"""Fixed SenseVoiceSmall int8/sherpa-onnx 2.0.3 adapter. No network or shell commands."""
from __future__ import annotations
import argparse
import array
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import resource
import subprocess
import sys
import time
import wave

class RunnerError(Exception):pass

def model_files(root):
    # Manifest is supplied with the separately controlled, read-only model volume.
    manifest=root/'model-manifest.json'
    if not manifest.is_file() or manifest.is_symlink():raise RunnerError('model_missing')
    try:data=json.loads(manifest.read_text())
    except Exception:raise RunnerError('model_hash_mismatch') from None
    files=data.get('files',{})
    pinned={'model.int8.onnx':'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51','tokens.txt':'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc'}
    if isinstance(files,list):files={v.get('name',v.get('path','')):v.get('sha256','') for v in files if isinstance(v,dict)}
    for name in ('model.int8.onnx','tokens.txt'):
        path=root/name;expected=files.get(name)
        if isinstance(expected,dict):expected=expected.get('sha256')
        if not path.is_file() or path.is_symlink():raise RunnerError('model_missing')
        if not isinstance(expected,str) or expected!=pinned[name]:raise RunnerError('model_hash_mismatch')
        with path.open('rb') as f:actual=hashlib.file_digest(f,'sha256').hexdigest()
        if actual!=expected:raise RunnerError('model_hash_mismatch')
    return root/'model.int8.onnx',root/'tokens.txt'

def run(args):
    start=time.monotonic();playback=False;metrics={}
    try:
        source=Path(args.input)
        if not source.is_absolute() or source.is_symlink() or not source.is_file() or source.stat().st_size>50*1024*1024:raise RunnerError('unsupported_audio')
        if not 1<=args.max_seconds<=60:raise RunnerError('duration_exceeded')
        # Local paths only; no URLs or arbitrary decoder arguments reach FFmpeg.
        probe=subprocess.run(['ffprobe','-v','error','-protocol_whitelist','file,pipe','-show_entries','format=duration','-of','json',str(source)],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=15,check=False)
        try:duration=float(json.loads(probe.stdout).get('format',{}).get('duration',0))
        except Exception:raise RunnerError('decoder_failed') from None
        if probe.returncode or not 0<duration<=args.max_seconds:raise RunnerError('duration_exceeded' if duration>args.max_seconds else 'decoder_failed')
        output=Path(args.playback_output)
        if not output.is_absolute() or output.exists():raise RunnerError('decoder_failed')
        conversion=subprocess.run(['ffmpeg','-nostdin','-v','error','-threads','1','-protocol_whitelist','file,pipe','-i',str(source),'-map','0:a:0','-vn','-ac','1','-ar','16000','-t',str(args.max_seconds+0.1),'-c:a','pcm_s16le','-f','wav',str(output)],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=25,check=False)
        if conversion.returncode:raise RunnerError('decoder_failed')
        with wave.open(str(output),'rb') as wav:
            rate,frames=wav.getframerate(),wav.getnframes()
            if wav.getnchannels()!=1 or wav.getsampwidth()!=2 or not 0<frames/rate<=args.max_seconds:raise RunnerError('duration_exceeded')
            samples=array.array('h',wav.readframes(frames))
        playback=True;metrics['durationSeconds']=frames/rate
        if sys.byteorder!='little':samples.byteswap()
        model,tokens=model_files(Path(args.model_dir))
        if importlib.metadata.version('sherpa-onnx')!='2.0.3' or importlib.metadata.version('sherpa-onnx-core')!='2.0.3':raise RunnerError('model_missing')
        import sherpa_onnx
        recognizer=sherpa_onnx.OfflineRecognizer.from_sense_voice(model=str(model),tokens=str(tokens),num_threads=1,provider='cpu',language='auto',use_itn=True,debug=False)
        stream=recognizer.create_stream();stream.accept_waveform(rate,[v/32768 for v in samples]);recognizer.decode_stream(stream)
        text=stream.result.text.strip()
        if not text:raise RunnerError('empty_audio')
        error=None
    except RunnerError as exc:text='';error=str(exc)
    except (FileNotFoundError,importlib.metadata.PackageNotFoundError):text='';error='model_missing'
    except subprocess.TimeoutExpired:text='';error='decoder_failed'
    except Exception:text='';error='asr_failed'
    usage=resource.getrusage(resource.RUSAGE_SELF)
    metrics.update(elapsedSeconds=time.monotonic()-start,cpuSeconds=usage.ru_utime+usage.ru_stime,peakMemoryMiB=usage.ru_maxrss/(1024*1024 if sys.platform=='darwin' else 1024))
    return {'text':text,'errorCode':error,'metrics':metrics,'playbackReady':playback}

def main():
    parser=argparse.ArgumentParser();parser.add_argument('--input',required=True);parser.add_argument('--playback-output',required=True);parser.add_argument('--model-dir',required=True);parser.add_argument('--max-seconds',type=int,default=60)
    args=parser.parse_args();print(json.dumps(run(args),ensure_ascii=False))
if __name__=='__main__':main()
