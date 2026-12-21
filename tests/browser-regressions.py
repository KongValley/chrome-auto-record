"""Run with Playwright Python and Chromium installed, from any working directory."""

import json
import os
import re
import subprocess
import sys
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, Thread
from time import monotonic, sleep
from urllib.parse import parse_qs, unquote, urlsplit

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
CHROMIUM = os.environ.get('TEST_CHROMIUM_PATH')


class Fixture(BaseHTTPRequestHandler):
    def send_body(self, body, content_type='application/json', status=200):
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == '/':
            self.send_body(
                b'''<!doctype html>
                <html><body>
                  <input id="search" aria-label="search">
                  <input type="password" id="password">
                  <button id="go" onclick="fetch('/items')">Go</button>
                  <button id="plain-click">Plain</button>
                  <a id="open" href="/frame" target="_blank">Open</a>
                  <iframe id="inline-frame" srcdoc='<input id="inside">'></iframe>
                  <input id="upload" type="file" aria-label="upload">
                  <iframe id="input-frame" src="/frame" title="child frame"></iframe>
                </body></html>''',
                'text/html; charset=utf-8',
            )
        elif path == '/scroll':
            self.send_body(b'''<div id="list" style="height:80px;overflow:auto">
              <div style="height:260px"><div class="item">First</div></div>
            </div><script>
              const list = document.querySelector('#list');
              list.onscroll = () => {
                document.querySelector('.item').textContent = list.scrollTop < 120 ? 'Second' : 'Third';
              };
            </script>''', 'text/html')
        elif path == '/early':
            self.send_body(b"""<script>fetch('/api/initial')</script>""", 'text/html')
        elif path == '/delayed':
            self.server.release_response.wait(timeout=10)
            self.send_body(b'{"old":true}')
        elif path == '/frame':
            self.send_body(
                b'''<!doctype html>
                <html><body>
                  <input id="frame-input" aria-label="iframe search">
                  <button id="frame-go">Frame Go</button>
                </body></html>''',
                'text/html; charset=utf-8',
            )
        elif path.endswith('.js'):
            self.send_body(b'window.__fixtureScriptLoaded = true;', 'application/javascript')
        elif path.endswith('.css'):
            self.send_body(b'body { color: rgb(17, 34, 51); }', 'text/css')
        elif path == '/api/private':
            self.send_body(b'{"access_token":"response-secret","safe":true}')
        elif path == '/api/big-safe':
            payload = {'items': [{'id': i, 'title': f'safe-item-{i}-padding-content'} for i in range(90)]}
            self.send_body(json.dumps(payload).encode('utf-8'))
        else:
            self.send_body(b'{"items":[1,2]}')

    def do_POST(self):
        length = int(self.headers.get('Content-Length') or 0)
        data = self.rfile.read(length).decode()
        path = urlsplit(self.path).path
        if path == '/api/pages':
            body = json.loads(data) if 'json' in self.headers.get('Content-Type', '') else parse_qs(data, keep_blank_values=True)
            self.send_body(json.dumps({
                'query': parse_qs(urlsplit(self.path).query),
                'body': body,
                'auth': self.headers.get('Authorization'),
            }).encode())
        elif path == '/api/private':
            self.send_body(b'{"access_token":"response-secret","safe":true}')
        else:
            self.send_body(b'{"items":[1,2]}')

    def log_message(self, *args):
        pass


def open_extension(pw, profile):
    context = pw.chromium.launch_persistent_context(
        profile, channel='chromium', executable_path=CHROMIUM, headless=True,
        args=[f'--disable-extensions-except={ROOT}', f'--load-extension={ROOT}'],
    )
    context.set_default_timeout(5000)
    worker = context.service_workers[0] if context.service_workers else context.wait_for_event('serviceworker')
    panel = context.pages[0]
    panel.goto(worker.url.split('/src/')[0] + '/src/sidepanel/sidepanel.html')
    return context, panel


def get_state(panel):
    response = panel.evaluate(
        "async () => await chrome.runtime.sendMessage({ type: 'GET_STATE' })"
    )
    assert response and response.get('ok'), response
    return response['state']


def wait_for_state(panel, ready, description):
    deadline = monotonic() + 5
    while monotonic() < deadline:
        state = get_state(panel)
        if ready(state):
            return state
        sleep(0.025)
    raise AssertionError(f'Timed out waiting for {description}')


def wait_for_network(panel, path, query=None):
    def captured(state):
        return any(urlsplit(req['url']).path == path and (not query or query in req['url'])
                   for req in state['networkRequests'])

    wait_for_state(panel, captured, path)


def wait_for_step(panel, step_type):
    wait_for_state(panel, lambda state: any(step['type'] == step_type for step in state['steps']), step_type)


def wait_for_setting(panel, setting, expected):
    wait_for_state(panel, lambda state: state['settings'][setting] == expected, setting)


def wait_for_pagination_binding(panel):
    wait_for_state(panel, lambda state: state['pagination']['boundRequestId'], 'bound request')


def start_recording(panel, target):
    target.bring_to_front()
    panel.locator('#startBtn').click()
    expect(target.locator('.ar-hud')).to_be_visible()
    expect(panel.locator('#stopBtn')).to_be_visible()


def stop_recording(panel):
    panel.locator('#stopBtn').click()
    expect(panel.locator('#startBtn')).to_be_visible()


def stop_recording_immediately(panel):
    panel.evaluate("document.querySelector('#stopBtn').click()")
    expect(panel.locator('#startBtn')).to_be_visible()


def check_extension(url):
    with sync_playwright() as pw, tempfile.TemporaryDirectory() as profile:
        context, panel = open_extension(pw, profile)
        try:
            other = context.new_page()
            other.goto(url)
            target = context.new_page()
            target.goto(url)
            target.bring_to_front()
            start_recording(panel, target)
            target.locator('#go').click()
            expect(panel.locator('#netBadge')).to_have_text('1 API')

            card = panel.locator('.step-card').last
            card.locator('.step-card-header').click()
            card.locator('[data-field="selectorValue"]').fill('button#go')
            card.locator('[data-editor-action="save"]').click()
            expect(card.locator('.step-editor')).to_have_count(0)
            expect(card.locator('.step-sub')).to_have_text('css: button#go')
            panel.locator('#tabExport').click()
            expect(panel.locator('#codePreview')).to_contain_text('button#go')
            print('PASS: selector edit, collapse and export')

            panel.locator('#settingsToggleBtn').click()
            expect(panel.locator('#settingsDrawer')).to_be_visible()
            ignore = panel.locator('#optIgnoreStaticNetwork')
            capture = panel.locator('#optCaptureNetwork')
            expect(ignore).to_be_checked()
            expect(capture).to_be_checked()

            target.evaluate("""async () => {
                await fetch('/ignored-before.js').then(r => r.text());
                await fetch('/api/filter-control-1').then(r => r.text());
            }""")
            wait_for_network(panel, '/api/filter-control-1')
            expect(panel.locator('#netBadge')).to_have_text('2 API')
            state = get_state(panel)
            paths = [urlsplit(request['url']).path for request in state['networkRequests']]
            assert '/ignored-before.js' not in paths
            assert '/api/filter-control-1' in paths

            ignore.uncheck()
            wait_for_setting(panel, 'ignoreStaticNetwork', False)
            target.evaluate("fetch('/api/filter-control-2').then(r => r.text())")
            wait_for_network(panel, '/api/filter-control-2')
            target.evaluate("""async () => {
                await fetch('/visible.js').then(r => r.text());
                await new Promise(resolve => {
                    const xhr = new XMLHttpRequest();
                    xhr.open('GET', '/visible.css');
                    xhr.onload = () => resolve();
                    xhr.send();
                });
            }""")
            wait_for_network(panel, '/visible.js')
            wait_for_network(panel, '/visible.css')
            state = get_state(panel)
            paths = [urlsplit(request['url']).path for request in state['networkRequests']]
            assert '/visible.js' in paths and '/visible.css' in paths

            ignore.check()
            wait_for_setting(panel, 'ignoreStaticNetwork', True)
            target.evaluate("fetch('/api/filter-control-3').then(r => r.text())")
            wait_for_network(panel, '/api/filter-control-3')

            capture.uncheck()
            wait_for_setting(panel, 'captureNetwork', False)
            target.evaluate("""async () => {
                await fetch('/api/capture-off-1').then(r => r.text());
                await fetch('/api/capture-off-2').then(r => r.text());
            }""")
            capture.check()
            wait_for_setting(panel, 'captureNetwork', True)
            target.evaluate("""async () => {
                await fetch('/api/capture-on-1').then(r => r.text());
                await fetch('/api/capture-on-2').then(r => r.text());
            }""")
            wait_for_network(panel, '/api/capture-on-2')

            target.evaluate("""async () => {
                await fetch('/ignored-again.js').then(r => r.text());
                await fetch('/items?sort=desc&pageIndex=0').then(r => r.text());
            }""")
            wait_for_network(panel, '/items', 'sort=desc')

            state = get_state(panel)
            paths = [urlsplit(request['url']).path for request in state['networkRequests']]
            for expected in [
                '/api/filter-control-1',
                '/api/filter-control-2',
                '/api/filter-control-3',
                '/visible.js',
                '/visible.css',
                '/api/capture-on-2',
                '/items',
            ]:
                assert expected in paths, expected
            for rejected in [
                '/ignored-before.js',
                '/ignored-again.js',
                '/api/capture-off-1',
                '/api/capture-off-2',
            ]:
                assert rejected not in paths, rejected
            print('PASS: live static filtering and capture settings toggles')

            panel.locator('#tabNetwork').click()
            expect(panel.locator('.net-path').first).to_have_attribute(
                'title', re.compile(r'/items\?sort=desc&pageIndex=0$')
            )
            network_paths = panel.locator('.net-path').all_text_contents()
            assert '/visible.js' in network_paths and '/visible.css' in network_paths
            assert '/ignored-before.js' not in network_paths
            assert '/ignored-again.js' not in network_paths

            panel.locator('.net-card-header').first.click()
            panel.locator('[data-act="bind-pg"]').click()
            wait_for_pagination_binding(panel)
            assert get_state(panel)['pagination']['startPage'] == 0
            expect(panel.locator('#pgStartPage')).to_have_value('0')
            panel.locator('#tabExport').click()
            panel.locator('#exportFormatSelect').select_option('python-requests')
            expect(panel.locator('#codePreview')).to_contain_text('"sort": "desc"')
            expect(panel.locator('#codePreview')).to_contain_text('range(0, 5)')

            target.evaluate("fetch('/items?page=1&sort=asc').then(r => r.text())")
            wait_for_network(panel, '/items', 'page=1')
            panel.locator('#tabNetwork').click()
            expect(panel.locator('.net-path').first).to_have_attribute(
                'title', re.compile(r'/items\?page=1&sort=asc$')
            )
            panel.locator('.net-card-header').first.click()
            panel.locator('[data-act="bind-pg"]').click()
            wait_for_state(panel, lambda s: s['pagination']['startPage'] == 1, '1-based startPage reset')
            expect(panel.locator('#pgStartPage')).to_have_value('1')
            print('PASS: binding a specific request with a repeated path')

            target.close()
            expect(panel.locator('#resumeBtn')).to_be_visible()
            other.reload()
            other.locator('#go').click()
            expect(other.locator('.ar-hud')).to_have_count(0)
            state = get_state(panel)
            assert state['status'] == 'paused' and state['activeTabId'] is None
            assert state['stepCount'] == 2
            paths = [urlsplit(request['url']).path for request in state['networkRequests']]
            for rejected in ['/ignored-before.js', '/ignored-again.js', '/api/capture-off-1', '/api/capture-off-2']:
                assert rejected not in paths, rejected
            other.bring_to_front()
            panel.locator('#resumeBtn').click()
            expect(other.locator('.ar-hud')).to_be_visible()
            other.locator('#go').click()
            expect(panel.locator('#stepBadge')).to_contain_text('3')
            print('PASS: target closure, unrelated tab and explicit resume')

            stop_recording(panel)
            start_recording(panel, other)
            state = get_state(panel)
            assert state['status'] == 'recording'
            assert [step['type'] for step in state['steps']] == ['goto']
            assert state['steps'][0]['url'] == url
            assert state['networkRequests'] == []
            pagination = state['pagination']
            assert pagination['enabled'] is False
            assert pagination['boundRequestId'] is None
            assert pagination['listenApiPattern'] == ''
            assert pagination['nextButtonSelector'] is None
            assert pagination['itemSelector'] is None
            expect(panel.locator('#stepBadge')).to_have_text('1 步')
            expect(panel.locator('#netBadge')).to_have_text('0 API')
            print('PASS: restart recording resets step, network and pagination state')
            saved = panel.evaluate("""async () => ({
                local: (await chrome.storage.local.get('autoRecordState')).autoRecordState,
                target: (await chrome.storage.session.get('autoRecordTarget')).autoRecordTarget
            })""")
            assert 'activeTabId' not in saved['local'] and 'pendingNewTabId' not in saved['local']
            assert saved['target']['activeTabId'] == state['activeTabId']
        finally:
            context.close()

        context, panel = open_extension(pw, profile)
        try:
            restored = get_state(panel)
            assert restored['status'] == 'paused' and restored['activeTabId'] is None, restored['status']
            assert [step['type'] for step in restored['steps']] == ['goto']
            print('PASS: browser restart retains steps without reusing a tab ID')
        finally:
            context.close()


def check_defect_regressions(url, release_response):
    with sync_playwright() as pw, tempfile.TemporaryDirectory() as profile:
        context, panel = open_extension(pw, profile)
        try:
            target = context.new_page()
            target.goto(url)
            target.bring_to_front()

            start_recording(panel, target)
            target.locator('#search').fill('top-final')
            stop_recording_immediately(panel)
            state = get_state(panel)
            assert [step['type'] for step in state['steps']] == ['goto', 'fill'], state['steps']
            top_fill = state['steps'][-1]
            assert top_fill['value'] == 'top-final'
            assert top_fill['isTopFrame'] is True
            print('PASS: immediate stop flushes final top-frame input')

            start_recording(panel, target)
            expect(panel.locator('#stepBadge')).to_have_text('1 步')
            target.locator('#plain-click').click()
            expect(panel.locator('#stepBadge')).to_have_text('2 步')
            frame = target.frame_locator('#input-frame')
            frame.locator('#frame-go').click()
            expect(panel.locator('#stepBadge')).to_have_text('3 步')
            frame.locator('#frame-input').fill('iframe-final')
            stop_recording_immediately(panel)
            state = get_state(panel)
            fills = [step for step in state['steps'] if step['type'] == 'fill']
            assert len(fills) == 1, state['steps']
            iframe_fill = fills[0]
            assert iframe_fill['value'] == 'iframe-final'
            assert iframe_fill['isTopFrame'] is False
            assert iframe_fill['frameUrl'].endswith('/frame')
            assert iframe_fill['framePath'] == ['#input-frame'], iframe_fill['framePath']
            assert any(step['type'] == 'click' and step['isTopFrame'] is False for step in state['steps'])
            print('PASS: immediate stop flushes final iframe input')

            start_recording(panel, target)
            with target.expect_file_chooser() as chooser_info:
                target.locator('#upload').click()
            # A real path dispatches Chrome's trusted file-selection events.
            upload = Path(profile) / 'sample.txt'
            upload.write_bytes(b'upload regression')
            chooser_info.value.set_files(str(upload))
            wait_for_step(panel, 'upload')
            state = get_state(panel)
            assert [step['type'] for step in state['steps']] == ['goto', 'upload'], state['steps']
            assert state['steps'][-1]['files'] == ['sample.txt']
            print('PASS: file upload does not add a click step')
            with target.expect_request(url + 'delayed'):
                target.evaluate("() => { window.delayed = fetch('/delayed').then(r => r.text()); }")
            stop_recording(panel)

            start_recording(panel, target)
            release_response.set()
            target.evaluate('window.delayed')
            target.evaluate("fetch('/api/capture-ready').then(r => r.text())")
            wait_for_network(panel, '/api/capture-ready')
            assert get_state(panel)['networkCount'] == 1
            print('PASS: responses from an older recording are discarded')
            target.evaluate("""async () => {
                window.postMessage({
                    source: '__CRAWLER_AUTO_RECORD_BRIDGE__',
                    type: 'NET_CAPTURED',
                    payload: {
                        kind: 'fetch',
                        method: 'GET',
                        url: location.origin + '/forged-legacy-bridge',
                        pageUrl: location.href,
                        requestHeaders: {},
                        requestBody: '',
                        status: 200,
                        responseContentType: 'application/json',
                        responseBodyPreview: '{"forged":true}',
                        responseSize: 16,
                        durationMs: 1,
                        timestamp: Date.now()
                    }
                }, '*');
                await fetch('/api/legacy-bridge-control').then(r => r.text());
            }""")
            wait_for_network(panel, '/api/legacy-bridge-control')
            state = get_state(panel)
            paths = [urlsplit(request['url']).path for request in state['networkRequests']]
            assert paths == ['/api/capture-ready', '/api/legacy-bridge-control'], paths
            assert '/forged-legacy-bridge' not in paths
            expect(panel.locator('#netBadge')).to_have_text('2 API')
            print('PASS: legacy public postMessage cannot inject network entries')
            stop_recording(panel)

            start_recording(panel, target)
            target.evaluate("fetch('/api/capture-ready').then(r => r.text())")
            wait_for_network(panel, '/api/capture-ready')
            target.evaluate("""async () => {
                await fetch('/api/private?access_token=url-secret&safe=1', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'X-Access-Token': 'header-secret'
                    },
                    body: JSON.stringify({ password: 'body-secret', safe: 'ok' })
                }).then(r => r.text());
                await fetch('/api/large', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password: 'large-body-secret', padding: 'z'.repeat(5000) })
                }).then(r => r.text());
                await fetch('/api/big-safe').then(r => r.text());
            }""")
            wait_for_network(panel, '/api/private')
            wait_for_network(panel, '/api/large')
            wait_for_network(panel, '/api/big-safe')
            state = get_state(panel)
            requests = state['networkRequests']
            private = next(request for request in requests if urlsplit(request['url']).path == '/api/private')
            large = next(request for request in requests if urlsplit(request['url']).path == '/api/large')
            big_safe = next(request for request in requests if urlsplit(request['url']).path == '/api/big-safe')
            serialized = json.dumps(private, ensure_ascii=False)
            for secret in ['url-secret', 'header-secret', 'body-secret', 'response-secret']:
                assert secret not in serialized, secret
            assert 'safe=1' in private['url']
            assert 'MASKED' in unquote(private['url'])
            private_body = json.loads(private['requestBody'])
            assert private_body['safe'] == 'ok'
            assert 'MASKED' in private_body['password']
            assert private['bodyKind'] == 'json'
            assert private['bodyTruncated'] is False
            private_response = json.loads(private['responseBodyPreview'])
            assert private_response['safe'] is True
            assert 'MASKED' in private_response['access_token']
            assert 'large-body-secret' not in json.dumps(large, ensure_ascii=False)
            assert large['bodyKind'] == 'json'
            assert large['bodyTruncated'] is True
            assert large['requestBody'] == '{{MASKED}}'
            assert len(large['requestBody']) < 5000
            assert big_safe['isJson'] is True
            assert big_safe['responseTruncated'] is True
            assert big_safe['responseBodyPreview'] != '{{MASKED}}'
            assert 'safe-item-0-padding-content' in big_safe['responseBodyPreview']
            print('PASS: URL/body redaction and body truncation metadata')

            def message(payload):
                result = panel.evaluate('payload => chrome.runtime.sendMessage(payload)', payload)
                assert result['ok'], result
                return result['state']

            message({'type': 'UPDATE_SETTINGS', 'settings': {'maskPasswords': False}})
            target.locator('#password').fill('password-test-value')
            target.locator('#password').blur()
            wait_for_step(panel, 'fill')
            target.evaluate("fetch('/api/private?token=token-test-value').then(r => r.text())")
            wait_for_network(panel, '/api/private', 'token-test-value')
            state = get_state(panel)
            assert state['steps'][-1]['value'] == 'password-test-value'
            state = message({'type': 'UPDATE_SETTINGS', 'settings': {'maskPasswords': True}})
            assert '-test-value' not in json.dumps(state)
            state = message({'type': 'UPDATE_STEP', 'stepId': state['steps'][-1]['id'],
                             'patch': {'value': 'edited-test-value'}})
            assert '-test-value' not in json.dumps(state)
            assert state['steps'][-1]['value'] == '{{PASSWORD}}'
            print('PASS: masking cleans existing records and protects edits')

            target.goto(url + 'early')
            wait_for_network(panel, '/api/initial')
            target.goto('about:blank')
            wait_for_state(panel, lambda s: s['status'] == 'paused' and s['activeTabId'] is None, 'restricted navigation')
            print('PASS: page startup request and pause on restricted navigation')
        finally:
            context.close()


def export_script(steps, fmt, meta=None):
    return subprocess.check_output([
        'node', '-e', "const {exportSteps} = require('./src/shared/exporters'); "
        "process.stdout.write(exportSteps(JSON.parse(process.argv[1]), process.argv[2], JSON.parse(process.argv[3])))",
        json.dumps(steps), fmt, json.dumps(meta or {})
    ], cwd=ROOT, encoding='utf-8')


def check_requests_replay(url):
    request = {
        'method': 'POST', 'url': url + 'api/pages?tag=a&tag=b&pageIndex=0&token=%7B%7BMASKED%7D%7D',
        'requestHeaders': {'Content-Type': 'application/x-www-form-urlencoded', 'Authorization': '{{MASKED_HEADER}}'},
        'requestBody': 'q=sample&pageIndex=0&tag=c&tag=d&empty=&password=%7B%7BMASKED%7D%7D',
    }
    meta = {
        'networkRequests': [request],
        'pagination': {'enabled': True, 'startPage': 0, 'maxPages': 2, 'waitAfterPageMs': 100}
    }
    env = dict(os.environ, API_QUERY_TOKEN='sample-token', API_HEADER_AUTHORIZATION='sample-header',
               API_BODY_PASSWORD='sample-password')
    with tempfile.TemporaryDirectory() as folder:
        def run():
            code = export_script([], 'python-requests', meta)
            subprocess.run([sys.executable, '-X', 'utf8', '-c', code], cwd=folder, env=env,
                           stdout=subprocess.PIPE, check=True, timeout=15)
            return json.loads((Path(folder) / 'crawled_api_data.json').read_text(encoding='utf-8'))

        pages = run()
        assert len(pages) == 2
        for index, page in enumerate(pages):
            data = page['data']
            assert data['query'] == {'tag': ['a', 'b'], 'pageIndex': [str(index)], 'token': ['sample-token']}, data
            assert data['body'] == {'q': ['sample'], 'pageIndex': [str(index)], 'tag': ['c', 'd'],
                                    'empty': [''], 'password': ['sample-password']}, data
            assert data['auth'] == 'sample-header'

        request.update(url=url + 'api/pages', requestHeaders={'Content-Type': 'application/json'},
                       requestBody='[{"data":{"pageIndex":"0","enabled":true}}]')
        pages = run()
        assert len(pages) == 2
        for index, page in enumerate(pages):
            assert page['data']['query'] == {}
            assert page['data']['body'] == [{'data': {'pageIndex': str(index), 'enabled': True}}]
    print('PASS: requests replay, zero-based query/form sync, repeated fields, secrets and nested JSON')


def check_replay(url):
    steps = [
        {'type': 'goto', 'url': url},
        {'type': 'fill', 'selector': {'type': 'css', 'value': '#inside'}, 'value': 'inside',
         'isTopFrame': False, 'frameUrl': 'about:srcdoc', 'framePath': ['#inline-frame']},
        {'type': 'fill', 'selector': {'type': 'css', 'value': '#search'}, 'value': 'sample'},
        {'type': 'click', 'selector': {'type': 'css', 'value': '#go'}},
        {'type': 'api_capture', 'urlPattern': '/items'},
        {'type': 'click', 'selector': {'type': 'css', 'value': '#open'}},
        {'type': 'new_tab', 'url': url + 'frame'},
        {'type': 'fill', 'selector': {'type': 'css', 'value': '#frame-input'}, 'value': 'popup'},
    ]
    script = export_script(steps, 'playwright-python')
    # Only substitute the browser launcher to run in a headless test environment.
    script = script.replace('headless=False', f'headless=True, executable_path={CHROMIUM!r}')
    output = []
    exec(compile(script, 'exported.py', 'exec'), {'__name__': '__main__', 'print': output.append})
    assert output == ['共拦截 1 条 API 响应'], output
    print('PASS: exported Playwright Python replay against local fixture')

    new_tab_capture_steps = [
        {'type': 'goto', 'url': url},
        {'type': 'new_tab', 'url': url + 'early'},
        {'type': 'api_capture', 'urlPattern': '/api/initial'},
    ]
    nt_script = export_script(new_tab_capture_steps, 'playwright-python')
    nt_script = nt_script.replace('headless=False', f'headless=True, executable_path={CHROMIUM!r}')
    nt_output = []
    exec(compile(nt_script, 'new_tab_capture.py', 'exec'), {'__name__': '__main__', 'print': nt_output.append})
    assert nt_output == ['共拦截 1 条 API 响应'], nt_output
    print('PASS: new_tab followed by api_capture intercepts response on the new tab')

    repeated = [steps[0], steps[3], steps[4], steps[3], steps[4]]
    meta = {'pagination': {'enabled': True, 'mode': 'next_button', 'listenApiPattern': '/items',
                           'maxPages': 1, 'outputFormat': 'console'}}
    code = export_script(repeated, 'playwright-python', meta)
    code = code.replace('headless=False', f'headless=True, executable_path={CHROMIUM!r}')
    with tempfile.TemporaryDirectory() as folder:
        subprocess.run([sys.executable, '-X', 'utf8', '-c', code], cwd=folder,
                       stdout=subprocess.PIPE, check=True, timeout=20)
        responses = json.loads((Path(folder) / 'crawled_api_responses.json').read_text(encoding='utf-8'))
        assert [response['data'] for response in responses] == [{'items': [1, 2]}] * 2, responses
    print('PASS: overlapping listeners save each distinct API response exactly once')

    meta = {'pagination': {'enabled': True, 'mode': 'infinite_scroll',
                           'itemSelector': {'type': 'css', 'value': '.item'},
                           'maxPages': 5, 'waitAfterPageMs': 150, 'outputFormat': 'json'}}
    code = export_script([{'type': 'goto', 'url': url + 'scroll'}], 'playwright-python', meta)
    code = code.replace('headless=False', f'headless=True, executable_path={CHROMIUM!r}')
    with tempfile.TemporaryDirectory() as folder:
        subprocess.run([sys.executable, '-X', 'utf8', '-c', code], cwd=folder,
                       stdout=subprocess.PIPE, check=True, timeout=20)
        rows = json.loads((Path(folder) / 'crawled_data.json').read_text(encoding='utf-8'))
        assert [row['text'] for row in rows] == ['First', 'Second', 'Third'], rows
    print('PASS: fixed-height virtual list replay captures each visible batch once')


if __name__ == '__main__':
    with ThreadingHTTPServer(('127.0.0.1', 0), Fixture) as server:
        server.release_response = Event()
        Thread(target=server.serve_forever, daemon=True).start()
        base_url = f'http://127.0.0.1:{server.server_port}/'
        try:
            check_extension(base_url)
            check_defect_regressions(base_url, server.release_response)
            check_replay(base_url)
            check_requests_replay(base_url)
        finally:
            server.shutdown()
