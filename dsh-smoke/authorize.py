"""Run the DSH tool using short-lived authorization from the local Home Assistant."""

import base64
import hashlib
import json
import os
import re
import secrets
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

HA = 'http://127.0.0.1:8123'


class RejectRedirects(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


HTTP = build_opener(ProxyHandler({}), RejectRedirects())


def authorize():
    state = secrets.token_urlsafe(32)
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
    code = None

    class Callback(BaseHTTPRequestHandler):
        def setup(self):
            self.request.settimeout(5)
            super().setup()

        def log_message(self, *_):
            pass

        def do_GET(self):
            nonlocal code
            url = urlsplit(self.path)
            if url.path == '/':
                self.send_response(302)
                self.send_header('Location', authorize_url)
                self.end_headers()
                return
            query = parse_qs(url.query)
            if (url.path != '/callback' or not secrets.compare_digest(
                query.get('state', [''])[0], state
            ) or not query.get('code')):
                self.send_error(400, 'Invalid Home Assistant callback')
                return
            code = query['code'][0]
            self.send_response(200)
            self.send_header('Content-Type', 'text/plain; charset=utf-8')
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write('已收到授权。请回到对话查看读取结果。'.encode())

    port = int(os.environ.get('HOUSEHOLD_AUTH_PORT', '8765'))
    with ThreadingHTTPServer(('127.0.0.1', port), Callback) as server:
        client_id = f'http://127.0.0.1:{server.server_port}/'
        authorize_url = f'{HA}/auth/authorize?' + urlencode({
            'client_id': client_id,
            'redirect_uri': f'{client_id}callback',
            'state': state,
            'code_challenge': challenge.decode().rstrip('='),
            'code_challenge_method': 'S256',
        })
        print(f'请在本机浏览器打开 {client_id} 授权', flush=True)
        server.timeout = 1
        deadline = time.monotonic() + 600
        while code is None and time.monotonic() < deadline:
            server.handle_request()
        if code is None:
            raise TimeoutError('未在 10 分钟内收到 Home Assistant 授权')

    data = urlencode({
        'grant_type': 'authorization_code',
        'client_id': client_id,
        'code': code,
        'code_verifier': verifier,
    }).encode()
    with HTTP.open(f'{HA}/auth/token', data, timeout=10) as response:
        return json.load(response)


def run(prefix):
    skill = Path(__file__).with_name('read-dehumidifier.mjs').resolve()
    config = skill.parents[1] / 'runtime' / 'dsh-smoke-entity'
    entity_prefix = os.environ.get('HOUSEHOLD_DEHUMIDIFIER_ENTITY_PREFIX', '').strip()
    if not entity_prefix and config.is_file():
        entity_prefix = config.read_text(encoding='utf-8').strip()
    if not re.fullmatch(r'[a-z0-9_]+', entity_prefix):
        sys.exit('请在 runtime/dsh-smoke-entity 中填入除湿机实体 ID 去掉 humidifier. 后的部分。')

    tokens = authorize()
    try:
        subprocess.run(
            ['node', str(skill), str(Path(prefix).expanduser().resolve())],
            env={
                'PATH': os.environ['PATH'],
                'HOUSEHOLD_HA_TOKEN': tokens['access_token'],
                'HOUSEHOLD_DEHUMIDIFIER_ENTITY_PREFIX': entity_prefix,
            },
            check=True,
            timeout=30,
        )
    finally:
        body = urlencode({'token': tokens['refresh_token']}).encode()
        with HTTP.open(f'{HA}/auth/revoke', body, timeout=10):
            pass
        request = Request(f'{HA}/api/', headers={
            'Authorization': f"Bearer {tokens['access_token']}",
        })
        try:
            with HTTP.open(request, timeout=10):
                raise RuntimeError('Home Assistant 仍接受已撤销的令牌')
        except HTTPError as error:
            if error.code != 401:
                raise
        print('Home Assistant 临时授权已撤销（访问返回 HTTP 401）', flush=True)


if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit(f'用法: python3 {sys.argv[0]} <DSH 的 npm 安装目录>')
    run(sys.argv[1])
