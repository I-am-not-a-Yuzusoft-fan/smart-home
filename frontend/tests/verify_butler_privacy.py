"""Local Chrome check on the built UI. Playwright supplies all HTTP and WebSocket responses."""

import json
from pathlib import Path
from urllib.parse import unquote, urlsplit

from playwright.sync_api import sync_playwright


DIST = Path(__file__).resolve().parents[1] / 'dist'
ORIGIN = 'http://127.0.0.1:18982'


def verify(browser, width, height, restricted):
    context = browser.new_context(viewport={'width': width, 'height': height}, service_workers='block')
    context.set_default_timeout(7000)
    # Old versions may have left session consent in this tab. Never reuse it.
    context.add_init_script("sessionStorage.setItem('smarthome:butler-external-llm-consent-v3:u/h/member/1','true')")
    requests, unexpected, errors = [], [], []
    identity = dict(id='u', username='test', displayName='测试', role='member', householdId='h',
                    accessRevision='1', policy=dict(restricted=restricted, grants=[]))
    replies = {
        '/api/public/config': dict(demo=False, version='ui', channel='stable', registrationCodeRequired=True),
        '/api/auth/me': identity,
        '/api/plan': dict(version=1, corners=[], walls=[], rooms=[], openings=[], openWalls=0,
                          openWallIds=[], staleRooms=[], underlay=None),
        '/api/household/inbox': dict(people=[], events=[], paused=False),
        '/api/butler/model': dict(model='mock', personal=False, configured=True),
        '/api/butler/probe': dict(ok=True, model='mock', configured=True, milliseconds=1, detail='测试回执'),
    }

    def route(req):
        url = urlsplit(req.request.url)
        path = url.path
        if url.netloc != urlsplit(ORIGIN).netloc:
            unexpected.append(path)
            return req.abort()
        if path.startswith('/api/butler/'):
            requests.append((path, req.request.post_data_json))
        if path == '/api/butler/parse':
            body = req.request.post_data_json
            if body['allowExternalLLM']:
                return req.fulfill(json=dict(status='clarify', source='keyword-fallback', reply='请选灯',
                                             clarifyOptions=[dict(itemId='lamp', roomName='卧室', itemName='台灯')]))
            return req.fulfill(json=dict(status='answer', source='keyword-fallback', reply='本地回执'))
        if path == '/api/butler/probe':
            return req.fulfill(json=replies[path])
        if req.request.method != 'GET':
            unexpected.append(path)
            return req.abort()
        if path.startswith('/api/'):
            return req.fulfill(json=replies.get(path, []))
        asset = (DIST / (unquote(path).lstrip('/') or 'index.html')).resolve()
        if asset.is_relative_to(DIST) and asset.is_file():
            return req.fulfill(path=asset)
        return req.fulfill(status=404)

    context.route('**/*', route)
    context.route_web_socket('**/*', lambda ws: ws.send(json.dumps(dict(seq=1, type='snapshot', payload=dict(states=[])))))
    try:
        page = context.new_page()
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(ORIGIN)

        def button(name):
            return page.get_by_role('button', name=name, exact=True)

        button('打开智能管家').click()
        field = page.get_by_label('输入管家指令')
        field.wait_for()
        assert not requests
        if restricted:
            assert not button('模型设置').count() and not button('外发预览').count() and not button('测速').count()
        else:
            field.fill('请打开台灯')
            button('外发预览').click()
            consent = page.get_by_role('checkbox', name='仅允许本次外发提问和上述设备信息')
            assert not consent.is_checked() and button('确认外发').is_disabled()
            page.get_by_text('姓名、门牌号', exact=False).wait_for()
            assert page.get_by_label('外发预览', exact=True).evaluate('el => el.scrollWidth <= el.clientWidth')
            consent.check()
            button('返回编辑').click()
            assert field.input_value() == '请打开台灯' and not requests
            button('外发预览').click()
            assert not consent.is_checked()
            consent.check()
            button('确认外发').click()
            page.get_by_text('外部服务也可能已收到内容', exact=False).wait_for()
            button('卧室 · 台灯').click()
            page.get_by_text('本地回执', exact=True).wait_for()
            assert requests[-1][1]['clarifyItemId'] == 'lamp'
        field.fill('打开客厅主灯')
        field.press('Enter')
        page.get_by_text('本地回执', exact=True).nth(0 if restricted else 1).wait_for()
        assert [name for name, _ in requests] == ['/api/butler/parse'] * (1 if restricted else 3)
        assert [(b['allowExternalLLM'], b['forceFallback']) for _, b in requests] == (
            [(False, True)] if restricted else [(True, False), (False, True), (False, True)])
        if not restricted:
            button('模型设置').click()
            button('测速').wait_for()
            assert [name for name, _ in requests[3:]] == ['/api/butler/model']
            button('测速').click()
            page.get_by_text('测试回执', exact=False).wait_for()
            assert requests[4:] == [('/api/butler/probe', {})]
        assert not unexpected and not errors, (unexpected, errors)
        print(f'{width} x {height}, restricted={restricted}: passed')
    finally:
        context.close()


if __name__ == '__main__':
    assert (DIST / 'index.html').is_file(), 'Build the frontend first'
    with sync_playwright() as pw:
        chrome = pw.chromium.launch(channel='chrome', headless=True)
        try:
            for dimensions in ((1366, 768), (390, 844)):
                for limit in (False, True):
                    verify(chrome, *dimensions, limit)
        finally:
            chrome.close()
