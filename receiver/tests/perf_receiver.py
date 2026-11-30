"""Bounded synthetic local measurements; no external WeChat or SiYuan calls."""
import hashlib,json,platform,resource,statistics,sys,tempfile,time
from pathlib import Path
from fastapi.testclient import TestClient
from shijian_receiver.app import create_app
from test_receiver import settings,headers,connect,bind,send,A

def run():
    with tempfile.TemporaryDirectory(prefix='shijian-perf-') as tmp:
        s=settings(Path(tmp));app=create_app(s,start_worker=False);st=app.state.store
        started=time.perf_counter()
        for i in range(5000):
            st.insert(A,str(i),{'text':'合成收集内容 '+str(i),'title':'合成性能记录','type':'text','sourceName':'合成号A','createdAt':'2026-11-29T00:00:00Z'},[])
        seed=time.perf_counter()-started
        page=[]
        for _ in range(100):
            t=time.perf_counter();st.list('pending',A,'',0,50);page.append((time.perf_counter()-t)*1000)
        callback=[]
        with TestClient(app) as c:
            connect(c);bind(c,s,s.accounts[0])
            for i in range(100):
                t=time.perf_counter();r=send(c,s,s.accounts[0],mid=str(6000+i));assert r.status_code==200;callback.append((time.perf_counter()-t)*1000)
        attach=[]
        for i in range(16):
            mid,_=st.insert(A,str(7000+i),{'text':'','title':'合成图片','type':'image','sourceName':'合成号A','createdAt':'2026-11-29T00:00:00Z'},[{'media_id':'synthetic','name':'图.png','mime':'image/png'}])
            aid=st.get(mid)['attachments'][0]['id'];data=b'\x89PNG\r\n\x1a\n'+b'x'*(256*1024)
            t=time.perf_counter();st.finish_media(aid,data,'image/png');attach.append((time.perf_counter()-t)*1000)
        dbbytes=sum(p.stat().st_size for p in st.root.rglob('*') if p.is_file())
        def summary(x):return {'meanMs':round(statistics.mean(x),3),'p95Ms':round(sorted(x)[int(len(x)*.95)-1],3),'maxMs':round(max(x),3)}
        return {'scope':'synthetic local SQLite+FastAPI TestClient, no real WeChat/network latency','python':platform.python_version(),'platform':platform.platform(),'messages':5116,'seed5000Seconds':round(seed,3),'page50From5000':summary(page),'callbackReliablePersist100':summary(callback),'attachment256KiBPublication16':summary(attach),'diskBytes':dbbytes,'peakRssBytes':resource.getrusage(resource.RUSAGE_SELF).ru_maxrss*(1 if sys.platform=='darwin' else 1024),'limitations':['TestClient callback excludes TLS/公网/微信重试','附件测试为本地暂存发布，不含微信下载耗时','桌面Mac进程资源，非NAS或云服务器实耗']}
if __name__=='__main__':print(json.dumps(run(),ensure_ascii=False,indent=2))
