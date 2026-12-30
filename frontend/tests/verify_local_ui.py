"""Opt-in smoke test. Requires a seeded demo, built frontend, Playwright and local Chrome."""

import argparse
import gzip
import json
import math
import platform
import re
import time
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright


def startup_assets():
    dist = Path(__file__).resolve().parents[1] / 'dist'
    entries = re.findall(r'(?:href|src)="/(assets/[^"]+\.(?:js|css))"', (dist / 'index.html').read_text(encoding='utf-8'))
    assert entries, 'Build the frontend first'
    files = [(dist / entry).read_bytes() for entry in dict.fromkeys(entries)]
    return {
        'files': len(files),
        'bytes': sum(map(len, files)),
        'gzip6_bytes': sum(len(gzip.compress(body, compresslevel=6, mtime=0)) for body in files),
    }


def elapsed(start):
    return round((time.perf_counter() - start) * 1000, 1)


def summarize(values):
    ranked = sorted(values)
    return {'ms': values, 'p50': ranked[math.ceil(.50 * len(ranked)) - 1], 'max': max(values)}


def check(browser, origin, detailed):
    context = browser.new_context(viewport={'width': 1366, 'height': 768}, device_scale_factor=1,
                                  locale='zh-CN', timezone_id='Asia/Tokyo', service_workers='block')
    blocked = []
    fail_identity = False
    switch_build = False

    def route(request):
        obj = request.request
        url = urlsplit(obj.url)
        if url.netloc != urlsplit(origin).netloc:
            request.abort()
        elif switch_build and url.path == '/api/public/config':
            request.fulfill(status=200, json={'demo': True, 'channel': 'latest', 'buildId': 'ui-test-switched',
                                              'version': 'ui-test-new', 'registrationCodeRequired': False})
        elif fail_identity and url.path == '/api/auth/me':
            request.fulfill(status=503, json={'error': {'code': 'UNAVAILABLE', 'message': '模拟不可用'}})
        elif obj.method in ('GET', 'HEAD') or url.path in ('/api/auth/login', '/api/auth/logout'):
            request.continue_()
        else:
            blocked.append((obj.method, url.path))
            request.abort()

    context.route('**/*', route)
    try:
        response = context.request.get(origin + '/api/public/config', max_redirects=0)
        assert response.ok and response.json().get('demo') is True, 'Only local demo mode is supported'
        context.set_default_timeout(15_000)
        first = context.new_page()
        errors = []
        first.on('pageerror', lambda error: errors.append(str(error)[:160]))
        start = time.perf_counter()
        first.goto(origin, wait_until='commit')
        account = first.get_by_role('button', name='管理员 (zhang)')
        account.wait_for()
        login_ms = elapsed(start)
        scripts = first.evaluate('performance.getEntriesByType("resource").map(r => new URL(r.name).pathname)')
        assert not any('PlanPage-' in file or 'Canvas3D-' in file for file in scripts)
        account.click()
        start = time.perf_counter()
        first.get_by_role('button', name='进入智能家居工作台').click()
        first.get_by_text('实时同步', exact=True).first.wait_for()
        sync_ms = elapsed(start)
        assert first.evaluate('document.documentElement.scrollWidth <= innerWidth')
        switch = first.get_by_role('switch', name='客厅 客厅主灯 开关')
        switch.wait_for()
        target = switch.bounding_box()
        assert target and min(target['width'], target['height']) >= 44
        if detailed:
            first.get_by_role('button', name='预览并执行 离家').click()
            first.get_by_role('button', name='仅我出门，不联动').click()
            first.get_by_role('button', name='家庭消息与作息').click()
            first.get_by_text('向家人报平安', exact=True).wait_for()
            first.get_by_role('button', name='安静时段').click()
            first.get_by_text('启用每日安静时段', exact=True).wait_for()
            first.keyboard.press('Escape')
            first.get_by_role('button', name='户型编辑').click()
            first.locator('[data-material="lamp"]').press('Enter')
            first.get_by_role('dialog', name='放置床头灯').wait_for()
            first.get_by_role('button', name='取消', exact=True).click()
            first.get_by_role('button', name='运行控制').click()
            first.set_viewport_size({'width': 390, 'height': 844})
            first.get_by_role('button', name='切换左侧栏').click()
            switch.wait_for()
            assert first.evaluate('document.documentElement.scrollWidth <= innerWidth')
            first.get_by_role('button', name=re.compile('客厅 客厅主灯 .*查看详情')).click()
            first.get_by_text('使用保护与最近活动', exact=True).wait_for()
            assert first.evaluate('document.documentElement.scrollWidth <= innerWidth')
            switch_build = True
            first.evaluate("window.dispatchEvent(new Event('online'))")
            first.get_by_text('服务版本已切换', exact=True).wait_for()
            assert not first.get_by_role('switch').count()
            assert not first.get_by_text('默认示例家庭', exact=True).count()
            switch_build = False
            first.get_by_role('button', name='重新载入并核对').click()
            first.get_by_text('实时同步', exact=True).first.wait_for()
        peer = context.new_page()
        peer.goto(origin, wait_until='commit')
        peer.get_by_text('实时同步', exact=True).first.wait_for()
        peer.get_by_role('button', name='用户菜单').click()
        start = time.perf_counter()
        peer.get_by_role('button', name='切换账号 / 退出登录').click()
        first.get_by_text('欢迎登录', exact=True).wait_for()
        clear_ms = elapsed(start)
        assert not first.get_by_text('默认示例家庭', exact=True).count()
        assert not first.get_by_role('switch').count()
        if detailed:
            fail_identity = True
            first.reload(wait_until='commit')
            first.get_by_role('button', name='重新连接', exact=True).wait_for()
            assert not first.get_by_text('默认示例家庭', exact=True).count()
            fail_identity = False
            first.get_by_role('button', name='重新连接', exact=True).click()
            first.get_by_text('欢迎登录', exact=True).wait_for()
        assert not errors, errors
        assert not blocked, blocked
        return login_ms, sync_ms, clear_ms
    finally:
        context.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--samples', type=int, default=3, choices=range(1, 11))
    args = parser.parse_args()
    assert 1 <= args.port <= 65535
    with sync_playwright() as runtime:
        browser = runtime.chromium.launch(channel='chrome', headless=True,
                                          args=['--disable-background-networking', '--disable-component-update'])
        try:
            origin = f'http://127.0.0.1:{args.port}'
            readings = [check(browser, origin, i == 0) for i in range(args.samples)]
            result = dict(os=platform.system() + ' ' + platform.release(), chrome=browser.version,
                          startup_assets=startup_assets(), samples=args.samples)
            for i, key in enumerate(('login_visible', 'login_to_sync', 'peer_clear')):
                result[key] = summarize([row[i] for row in readings])
            print(json.dumps(result, ensure_ascii=False, indent=2))
        finally:
            browser.close()


if __name__ == '__main__':
    main()
