"""Independent-server token regressions; synthetic messages and mock HTTPS only."""
import asyncio
import json
from types import SimpleNamespace

import httpx

from shijian_receiver.db import Store
from shijian_receiver.media import MediaWorker
from test_receiver import A, settings

AMR = b'#!AMR\nsynthetic-independent-recording'
SECRET = 'synthetic_appsecret_private_sentinel'


def account_settings(tmp_path):
    result = settings(tmp_path)
    result.accounts[0].app_secret = SECRET
    return result


def assert_stable_request(request):
    assert request.method == 'POST'
    assert request.url == 'https://api.weixin.qq.com/cgi-bin/stable_token'
    assert 'secret' not in request.url.params
    assert SECRET not in str(request.url)
    body = json.loads(request.content)
    assert body == {
        'grant_type': 'client_credential', 'appid': 'wx-app-a',
        'secret': SECRET, 'force_refresh': False,
    }


def test_two_media_downloads_share_one_cached_stable_token(tmp_path):
    s = account_settings(tmp_path)
    requests = []

    def reply(request):
        requests.append(request)
        assert request.url.host == 'api.weixin.qq.com'
        assert SECRET not in str(request.url)
        if request.url.path.endswith('/stable_token'):
            assert_stable_request(request)
            return httpx.Response(200, json={'access_token': 'synthetic-stable-access', 'expires_in': 7200})
        assert request.url.path == '/cgi-bin/media/get'
        assert request.url.params['access_token'] == 'synthetic-stable-access'
        return httpx.Response(200, content=AMR, headers={'content-type': 'audio/amr'})

    async def run():
        worker = MediaWorker(s, None, httpx.AsyncClient(transport=httpx.MockTransport(reply)))
        try:
            for number in ('one', 'two'):
                assert await worker.download({
                    'source_id': A, 'wechat_media_id': 'synthetic-' + number, 'mime': 'audio/amr',
                }) == (AMR, 'audio/amr')
        finally:
            await worker.close()

    asyncio.run(run())
    assert [request.url.path for request in requests].count('/cgi-bin/stable_token') == 1
    assert len(requests) == 3


def test_expired_token_uses_regular_stable_post_again_without_force_refresh(tmp_path, monkeypatch):
    s = account_settings(tmp_path)
    clock = [1000.0]
    monkeypatch.setattr('shijian_receiver.media.time', SimpleNamespace(time=lambda: clock[0]))
    token_requests = []
    downloaded_tokens = []

    def reply(request):
        if request.url.path.endswith('/stable_token'):
            assert_stable_request(request)
            token_requests.append(request)
            return httpx.Response(200, json={
                'access_token': 'synthetic-stable-' + str(len(token_requests)), 'expires_in': 120,
            })
        assert request.url.path == '/cgi-bin/media/get'
        downloaded_tokens.append(request.url.params['access_token'])
        return httpx.Response(200, content=AMR, headers={'content-type': 'audio/amr'})

    async def run():
        worker = MediaWorker(s, None, httpx.AsyncClient(transport=httpx.MockTransport(reply)))
        try:
            row = {'source_id': A, 'wechat_media_id': 'synthetic-media', 'mime': 'audio/amr'}
            await worker.download(row)
            clock[0] += 121
            await worker.download(row)
        finally:
            await worker.close()

    asyncio.run(run())
    assert len(token_requests) == 2
    assert downloaded_tokens == ['synthetic-stable-1', 'synthetic-stable-2']


def test_provider_errors_never_expose_appsecret_url_or_arbitrary_errmsg(tmp_path, capsys):
    raw_error = 'PRIVATE_PROVIDER_BODY:' + SECRET
    for phase in ('token', 'media'):
        s = account_settings(tmp_path / phase)
        store = Store(s)
        mid, _ = store.insert(A, 'synthetic-message-' + phase, {
            'type': 'voice', 'text': '', 'title': '合成语音',
            'createdAt': '2026-11-30T00:00:00Z', 'sourceName': '合成',
        }, [{'media_id': 'synthetic-original', 'name': '录音.amr', 'mime': 'audio/amr'}])

        def reply(request):
            assert SECRET not in str(request.url)
            if request.url.path.endswith('/stable_token'):
                assert_stable_request(request)
                if phase == 'media':
                    return httpx.Response(200, json={'access_token': 'synthetic-access', 'expires_in': 7200})
            return httpx.Response(200, json={'errcode': 40164, 'errmsg': raw_error})

        async def run():
            worker = MediaWorker(s, store, httpx.AsyncClient(transport=httpx.MockTransport(reply)))
            try:
                assert await worker.once()
            finally:
                await worker.close()

        asyncio.run(run())
        message = store.get(mid)
        aid = message['attachments'][0]['id']
        assert store.media_row(aid)['error_code'] == 'ip_not_allowed'
        assert store.media_row(aid)['provider_code'] == 40164
        visible = json.dumps(message, ensure_ascii=False)
        assert raw_error not in visible and SECRET not in visible
        assert b'PRIVATE_PROVIDER_BODY' not in store.path.read_bytes()
        assert SECRET.encode() not in store.path.read_bytes()
    captured = capsys.readouterr()
    assert SECRET not in captured.out + captured.err
    assert 'PRIVATE_PROVIDER_BODY' not in captured.out + captured.err
