"""Run with Playwright Python and Chromium installed, from any working directory."""

import json
import os
import subprocess
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
CHROMIUM = os.environ.get('TEST_CHROMIUM_PATH')


class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        if self.path == '/':
            self.send_header('Content-Type', 'text/html')
            body = b'''<script>
                window.addEventListener('message', ({data}) => {
                    if (data.type === 'SET_NET_CAPTURE') window.ignoreStatic = data.ignoreStaticNetwork;
                });
            </script><input id="search"><button id="go" onclick="fetch('/items')">Go</button>'''
        else:
            self.send_header('Content-Type', 'application/json')
            body = b'{"items":[1,2]}'
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def check_extension(url):
    with sync_playwright() as pw, tempfile.TemporaryDirectory() as profile:
        context = pw.chromium.launch_persistent_context(
            profile, channel='chromium', executable_path=CHROMIUM, headless=True,
            args=[f'--disable-extensions-except={ROOT}', f'--load-extension={ROOT}'],
        )
        try:
            context.set_default_timeout(5000)
            worker = context.service_workers[0] if context.service_workers else context.wait_for_event('serviceworker')
            panel = context.pages[0]
            panel.goto(worker.url.split('/src/')[0] + '/src/sidepanel/sidepanel.html')
            other = context.new_page()
            other.goto(url)
            target = context.new_page()
            target.goto(url)
            target.bring_to_front()
            panel.locator('#startBtn').click()
            expect(target.locator('.ar-hud')).to_be_visible()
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
            ignore = panel.locator('#optIgnoreStaticNetwork')
            expect(ignore).to_be_checked()
            target.evaluate("fetch('/ignored.js').then(r => r.text())")
            ignore.uncheck()
            target.wait_for_function('window.ignoreStatic === false')
            target.evaluate("fetch('/visible.js').then(r => r.text())")
            expect(panel.locator('#netBadge')).to_have_text('2 API')
            target.evaluate("""() => new Promise(resolve => {
                const xhr = new XMLHttpRequest();
                xhr.open('GET', '/visible.css');
                xhr.onload = () => resolve();
                xhr.send();
            })""")
            expect(panel.locator('#netBadge')).to_have_text('3 API')
            panel.locator('#tabNetwork').click()
            expect(panel.locator('.net-path')).to_have_text(['/visible.css', '/visible.js', '/items'])
            ignore.check()
            target.wait_for_function('window.ignoreStatic === true')
            target.evaluate("fetch('/ignored-again.js').then(r => r.text())")
            target.evaluate("fetch('/items?sort=desc').then(r => r.text())")
            expect(panel.locator('#netBadge')).to_have_text('4 API')
            print('PASS: live static filtering for Fetch and XHR')

            panel.locator('.net-card-header').first.click()
            panel.locator('[data-act="bind-pg"]').click()
            panel.locator('#tabExport').click()
            panel.locator('#exportFormatSelect').select_option('python-requests')
            expect(panel.locator('#codePreview')).to_contain_text('"sort": "desc"')
            print('PASS: binding a specific request with a repeated path')

            target.close()
            expect(panel.locator('#resumeBtn')).to_be_visible()
            other.reload()
            other.locator('#go').click()
            expect(other.locator('.ar-hud')).to_have_count(0)
            state = panel.evaluate("async () => (await chrome.runtime.sendMessage({type: 'GET_STATE'})).state")
            assert state['status'] == 'paused' and state['activeTabId'] is None
            assert state['networkCount'] == 4 and state['stepCount'] == 2
            other.bring_to_front()
            panel.locator('#resumeBtn').click()
            expect(other.locator('.ar-hud')).to_be_visible()
            other.locator('#go').click()
            expect(panel.locator('#stepBadge')).to_contain_text('3')
            print('PASS: target closure, unrelated tab and explicit resume')
        finally:
            context.close()


def check_replay(url):
    steps = [
        {'type': 'goto', 'url': url},
        {'type': 'fill', 'selector': {'type': 'css', 'value': '#search'}, 'value': 'sample'},
        {'type': 'click', 'selector': {'type': 'css', 'value': '#go'}},
        {'type': 'api_capture', 'urlPattern': '/items'},
    ]
    script = subprocess.check_output([
        'node', '-e', "const {exportSteps} = require('./src/shared/exporters'); "
        "process.stdout.write(exportSteps(JSON.parse(process.argv[1]), 'playwright-python'))", json.dumps(steps)
    ], cwd=ROOT, encoding='utf-8')
    # Only substitute the browser launcher to run in a headless test environment.
    script = script.replace('headless=False', f'headless=True, executable_path={CHROMIUM!r}')
    output = []
    exec(compile(script, 'exported.py', 'exec'), {'__name__': '__main__', 'print': output.append})
    assert output == ['共拦截 1 条 API 响应'], output
    print('PASS: exported Playwright Python replay against local fixture')


if __name__ == '__main__':
    with ThreadingHTTPServer(('127.0.0.1', 0), Fixture) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        base_url = f'http://127.0.0.1:{server.server_port}/'
        try:
            check_extension(base_url)
            check_replay(base_url)
        finally:
            server.shutdown()
