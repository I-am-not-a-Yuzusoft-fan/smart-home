"""Use only a new, seeded local test instance with simulated lamps."""
import argparse
import json
import re
import time
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright


def inspect(browser, origin):
    failures = []
    guarded = []
    contexts = []

    def page(width, height):
        context = browser.new_context(locale='zh-CN', viewport={'width': width, 'height': height},
                                      service_workers='block', timezone_id='Asia/Shanghai')
        contexts.append(context)
        context.set_default_timeout(8000)

        def route(r):
            request = r.request
            path = urlsplit(request.url)
            if path.netloc != urlsplit(origin).netloc:
                r.abort()
            elif request.method in ('GET', 'HEAD') or path.path in (
                '/api/auth/login', '/api/auth/logout', '/api/household/panels', '/api/auth/panel', '/api/panel',
            ) or (request.method == 'DELETE' and re.fullmatch(r'/api/household/members/[a-f0-9-]{36}', path.path)):
                r.continue_()
            else:
                guarded.append((request.method, path.path[:24]))
                r.abort()
        context.route('**/*', route)
        conf = context.request.get(origin + '/api/public/config', max_redirects=0)
        assert conf.ok and conf.json().get('demo') is True
        result = context.new_page()
        result.on('pageerror', lambda error: failures.append(str(error)[:100]))
        result.goto(origin, wait_until='commit')
        return result

    def button(tab, name):
        tab.get_by_role('button', name=name, exact=True).click()

    def setup(tab):
        button(tab, '用户菜单')
        tab.get_by_text('家庭成员与访问', exact=True).first.click()
        button(tab, '儿童与来客屏')
        tab.get_by_role('checkbox', name=re.compile('客厅主灯')).check()
        assert tab.evaluate('document.documentElement.scrollWidth <= innerWidth')

    def hidden(tab):
        assert tab.evaluate('document.documentElement.scrollWidth <= innerWidth')
        assert not tab.get_by_role('button', name='用户菜单').count()
        assert not tab.get_by_text('客厅主灯').count()
        assert not tab.get_by_text('默认示例家庭').count()

    try:
        admin = page(1366, 768)
        button(admin, '管理员 (zhang)')
        button(admin, '进入智能家居工作台')
        admin.get_by_text('实时同步', exact=True).first.wait_for()
        setup(admin)
        button(admin, '另一台只读来客屏')
        button(admin, '生成一次性配对码')
        code = admin.get_by_role('dialog').get_by_role('status').inner_text()
        assert len(code.replace(' ', '')) == 16
        guest = page(390, 844)
        guest.get_by_text('配对来客屏', exact=True).click()
        guest.get_by_label('一次性配对码').fill(code)
        button(guest, '配对并查看灯光')
        guest.get_by_text('仅可查看', exact=True).wait_for()
        hidden(guest)
        assert not guest.get_by_role('button', name=re.compile('号灯')).count()
        button(admin, '返回成员列表')
        # Remove only the newly issued screen, never a real household member.
        panel_name = guest.get_by_role('heading', level=1).inner_text()
        assert panel_name.startswith('只读屏 ')
        button(admin, '移除 ' + panel_name)
        start = time.perf_counter()
        button(admin, '确认操作')
        guest.get_by_text('欢迎登录', exact=True).wait_for()
        revoke_ms = round((time.perf_counter() - start) * 1000, 1)
        assert not guest.get_by_text('1 号灯', exact=True).count()
        admin.reload(wait_until='commit')
        admin.get_by_text('实时同步', exact=True).first.wait_for()
        peer = admin.context.new_page()
        peer.goto(origin, wait_until='commit')
        peer.get_by_text('实时同步', exact=True).first.wait_for()
        admin.bring_to_front()
        setup(admin)
        start = time.perf_counter()
        button(admin, '确认锁定并退出成人账号')
        admin.get_by_text('1 号灯', exact=True).wait_for()
        peer.get_by_text('欢迎登录', exact=True).wait_for()
        lock_ms = round((time.perf_counter() - start) * 1000, 1)
        hidden(admin)
        hidden(peer)
        admin.reload(wait_until='commit')
        admin.get_by_text('1 号灯', exact=True).wait_for()
        hidden(admin)
        admin.set_viewport_size({'width': 390, 'height': 844})
        switch = admin.get_by_role('button', name=re.compile('号灯'))
        switch.wait_for()
        target = '已关' if '关闭' in switch.inner_text() else '已开'
        switch.click()
        admin.get_by_text(target, exact=True).wait_for()
        hidden(admin)
        button(admin, '退出共享屏')
        admin.get_by_text('欢迎登录', exact=True).wait_for()
        assert not guarded and not failures, (guarded, failures)
        return {'readOnlyGuest': True, 'revocationToLoginMs': revoke_ms, 'lockAndClearPeerMs': lock_ms,
                'refreshKeptRestricted': True, 'childLampConfirmed': True, 'pageErrors': 0}
    finally:
        for context in contexts:
            context.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', required=True, type=int)
    args = parser.parse_args()
    assert 1 <= args.port <= 65535
    with sync_playwright() as runtime:
        browser = runtime.chromium.launch(channel='chrome', headless=True,
                                          args=['--disable-background-networking', '--disable-component-update'])
        try:
            print(json.dumps(inspect(browser, f'http://127.0.0.1:{args.port}')))
        finally:
            browser.close()
