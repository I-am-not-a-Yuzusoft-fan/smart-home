"""Browser contract for interrupted sessions. All network and WS traffic is served by Playwright."""

import json
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import unquote, urlsplit

from playwright.sync_api import expect, sync_playwright


DIST = Path(__file__).resolve().parents[1] / 'dist'
ORIGIN = 'http://127.0.0.1:18984'
LAMP = '验收阅读灯'
HOUSE = '验收家庭'
STAMP = '2026-11-24T05:25:45.123456Z'


class OfflineHome:
    def __init__(self, browser, guest=False):
        self.context = browser.new_context(locale='zh-CN', service_workers='block',
                                           viewport=dict(width=683, height=384) if guest else dict(width=1366, height=768),
                                           device_scale_factor=2 if guest else 1)
        self.context.set_default_timeout(8000)
        self.sockets = []
        self.errors = []
        self.commands = []
        self.events = []
        self.pending = []
        self.hold_identity = False
        self.expired = False
        self.me = dict(id='u', role='member', username='test', displayName='测试', householdId='h',
                       householdName=HOUSE, accessRevision='1', policy=dict(restricted=False, grants=[]))
        if guest:
            self.me['policy'] = dict(restricted=True, grants=[dict(itemId='a', roomHash='room', control=True)],
                                     expiresAt=(datetime.now(timezone.utc) + timedelta(minutes=3)).isoformat())
        lamp = dict(id='a', typeKey='lamp', kind='device', name=LAMP, roomName='书房', roomHash='room', x=120, y=80, rotation=0)
        kind = dict(key='lamp', kind='device', name='床头灯', builtin=True, driver='simulator', mount='floor',
                    defaultWidth=25, defaultDepth=25, capabilitiesVersion=1,
                    capabilities=[dict(key='on', name='开关', type='bool', writable=True, history=True)])
        self.resources = {
            '/api/public/config': dict(demo=False, version='test', channel='stable', registrationCodeRequired=True),
            '/api/plan': dict(version=1, rooms=[], corners=[], walls=[], openings=[], openWalls=0,
                              openWallIds=[], staleRooms=[], underlay=None),
            '/api/items': [lamp], '/api/item-types': [kind], '/api/modes': [],
            '/api/household/inbox': dict(people=[], events=[], paused=False),
        }
        self.context.route('**/*', self.serve)
        self.context.route_web_socket('**/*', self.open_ws)
        self.page = self.context.new_page()
        self.page.on('pageerror', lambda error: self.errors.append(str(error)))
        self.page.clock.install()
        self.page.goto(ORIGIN)
        self.switch = self.page.get_by_role('switch', name='书房 ' + LAMP + ' 开关')
        self.await_count(self.sockets, 1)
        self.frame(0, False, 'snapshot')
        expect(self.switch).to_be_enabled()
        expect(self.switch).not_to_be_checked()
        self.page.evaluate("""() => {
          sessionStorage.setItem('smarthome:butler-chat-v3:u/h/member/1', 'private-test')
          sessionStorage.setItem('smarthome:lastRunId:test', 'private-test')
        }""")

    def serve(self, route):
        url = urlsplit(route.request.url)
        path = url.path
        if url.netloc != urlsplit(ORIGIN).netloc:
            self.errors.append(path)
            return route.abort()
        if path == '/api/auth/me':
            self.events.append('me')
            if self.hold_identity:
                self.pending.append(route)
                return
            return self.identity(route)
        if path == '/api/items/a/commands':
            self.commands.append(route.request.post_data_json)
            return route.fulfill(status=503, json=dict(error=dict(code='DEVICE_TIMEOUT', message='测试超时')))
        if route.request.method != 'GET':
            self.errors.append(path)
            return route.abort()
        if path.startswith('/api/'):
            return route.fulfill(json=self.resources.get(path, []))
        asset = (DIST / (unquote(path).lstrip('/') or 'index.html')).resolve()
        if asset.is_relative_to(DIST) and asset.is_file():
            return route.fulfill(path=asset)
        return route.fulfill(status=404)

    def identity(self, route):
        if self.expired:
            return route.fulfill(status=401, json=dict(error=dict(code='UNAUTHENTICATED', message='会话过期')))
        route.fulfill(json=self.me)

    def release(self):
        self.hold_identity = False
        for route in self.pending:
            self.identity(route)
        self.pending.clear()

    def open_ws(self, ws):
        assert urlsplit(ws.url).path == '/ws/state'
        self.events.append('ws')
        self.sockets.append(ws)

    def frame(self, seq, value, kind='state'):
        state = dict(itemId='a', capabilityKey='on', value=value, source='manual', ts=STAMP)
        payload = dict(states=[state]) if kind == 'snapshot' else state
        self.sockets[-1].send(json.dumps(dict(seq=seq, type=kind, payload=payload)))

    def await_count(self, entries, count):
        deadline = time.monotonic() + 7
        while len(entries) < count and time.monotonic() < deadline:
            self.page.wait_for_timeout(40)
        assert len(entries) == count, (count, len(entries), self.events, self.errors)

    def check_login(self):
        self.page.get_by_text('欢迎登录', exact=True).wait_for()
        assert self.switch.count() == 0
        assert HOUSE not in self.page.locator('body').text_content() and LAMP not in self.page.locator('body').text_content()
        assert self.page.evaluate("!Object.values(sessionStorage).includes('private-test')")
        before = len(self.sockets)
        self.page.clock.fast_forward(25_000)
        self.page.wait_for_timeout(100)
        assert len(self.sockets) == before, self.events

    def close(self):
        for route in self.pending:
            route.abort()
        self.context.close()
        assert not self.errors, self.errors


def reconnect(browser):
    home = OfflineHome(browser)
    page, switch = home.page, home.switch
    try:
        home.frame(1, True)
        expect(switch).to_be_checked()
        home.frame(1, False)
        home.frame(0, False)
        home.frame(0, False, 'snapshot')
        page.wait_for_timeout(160)
        assert switch.is_checked(), 'an older message replaced newer confirmed state'
        assert home.events == ['me', 'ws'], home.events
        home.frame(2, False)
        expect(switch).not_to_be_checked()

        # A genuine missing increment must cause one fresh connection, not a retry per frame.
        home.hold_identity = True
        home.frame(4, True)
        expect(switch).to_have_count(0)
        home.await_count(home.pending, 1)
        assert len(home.sockets) == 1
        home.release()
        home.await_count(home.sockets, 2)
        assert home.events == ['me', 'ws', 'me', 'ws'], home.events
        expect(switch).to_have_count(0)
        home.frame(0, True, 'snapshot')
        expect(switch).to_be_checked()
        expect(switch).to_be_enabled()
        page.clock.fast_forward(2_500)
        assert len(home.sockets) == 2

        # The server does not acknowledge a keyboard action. Never retry it upon reconnect.
        switch.focus()
        page.keyboard.press('Space')
        home.await_count(home.commands, 1)
        assert home.commands[0]['value'] is False and home.commands[0]['expectedUpdatedAt'] == STAMP
        home.sockets[-1].close(code=1012, reason='restart')
        expect(switch).to_be_disabled()
        switch.evaluate('el => el.click()')
        home.await_count(home.sockets, 3)
        expect(switch).to_be_disabled()
        home.frame(0, False, 'snapshot')
        expect(switch).to_be_enabled()
        expect(switch).not_to_be_checked()
        page.clock.fast_forward(2_500)
        assert len(home.commands) == 1
        assert home.events == ['me', 'ws'] * 3, home.events

        # New handshake with a now-expired cookie must not keep the previous household on screen.
        home.expired = True
        home.sockets[-1].close(code=1012, reason='restart')
        home.check_login()
        assert len(home.sockets) == 3 and len(home.commands) == 1, home.events
        print('gap, stale/duplicate frames, single reconnect, no replay and expired handshake: passed')
    finally:
        home.close()


def revoked(browser):
    home = OfflineHome(browser)
    try:
        home.expired = True
        home.frame(1, False, 'access_changed')
        home.check_login()
        assert home.events == ['me', 'ws', 'me'] and not home.commands, home.events
        print('access_changed clears the household without opening another socket: passed')
    finally:
        home.close()


def timeout_and_change(browser):
    home = OfflineHome(browser)
    page = home.page
    try:
        home.sockets[-1].close(code=1012, reason='restart')
        home.await_count(home.sockets, 2)
        expect(home.switch).to_be_disabled()
        page.clock.fast_forward(15_050)
        expect(home.switch).to_have_count(0)
        page.clock.fast_forward(3_000)
        home.await_count(home.sockets, 3)
        home.frame(0, True, 'snapshot')
        expect(home.switch).to_be_checked()
        assert home.events == ['me', 'ws'] * 3
        home.me.update(accessRevision='2', policy=dict(restricted=True, grants=[]))
        home.sockets[-1].close(code=4403, reason='policy changed')
        home.await_count(home.sockets, 4)
        home.sockets[-1].send(json.dumps(dict(seq=0, type='snapshot', payload=dict(states=[]))))
        page.get_by_role('button', name='我的权限').wait_for()
        expect(home.switch).to_have_count(0)
        assert LAMP not in page.locator('body').text_content()
        assert page.evaluate("!Object.values(sessionStorage).includes('private-test')")
        page.clock.fast_forward(3_000)
        assert home.events == ['me', 'ws'] * 4 and not home.commands, home.events
        print('15 s missing snapshot and role reduction after 4403: passed')
    finally:
        home.close()


def resume(browser):
    home = OfflineHome(browser)
    page = home.page
    try:
        # Add a real portal so masking just the main React root would fail this check.
        page.get_by_role('button', name='打开智能管家').click()
        page.get_by_label('输入管家指令').wait_for()
        home.hold_identity = True
        # A pre-freeze 200 may arrive after resuming. It cannot substitute for checking on return.
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        home.await_count(home.pending, 1)
        home.expired = True
        page.evaluate("""() => {
          window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
          window.checkedFrames = 0
          window.exposed = []
          function check() {
            const confidential = [...document.querySelectorAll('body > *')].filter(el =>
              el.textContent.includes('验收家庭') || el.textContent.includes('验收阅读灯') ||
              el.querySelector('[aria-label="输入管家指令"]'))
            if (confidential.length) {
              window.checkedFrames++
              if (confidential.some(el => {
                const style = getComputedStyle(el)
                return Number(style.opacity) > 0 && style.visibility !== 'hidden' && style.display !== 'none'
              })) window.exposed.push(window.checkedFrames)
            }
            requestAnimationFrame(check)
          }
          check()
        }""")
        cdp = home.context.new_cdp_session(page)
        cdp.send('Page.setWebLifecycleState', {'state': 'frozen'})
        cdp.send('Page.setWebLifecycleState', {'state': 'active'})
        page.evaluate("""() => {
          window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
          document.dispatchEvent(new Event('visibilitychange'))
        }""")
        home.await_count(home.pending, 2)
        old = home.pending.pop(0)
        old.fulfill(json=home.me)
        page.wait_for_timeout(350)
        assert len(home.pending) == 1, home.events
        assert not home.switch.is_visible()
        home.release()
        home.check_login()
        checked, exposed = page.evaluate('[checkedFrames, exposed]')
        assert checked > 2 and not exposed, (checked, exposed)
        assert not home.commands and len(home.sockets) == 1
        print(f'freeze and resume, held identity, denied access: {checked} frames checked, 0 exposed')
    finally:
        home.close()


def expiry(browser):
    home = OfflineHome(browser, guest=True)
    try:
        assert home.page.evaluate('innerWidth === 683 && devicePixelRatio === 2 && document.documentElement.scrollWidth <= innerWidth')
        home.switch.focus()
        expect(home.switch).to_be_focused()
        home.page.clock.fast_forward(181_000)
        home.check_login()
        assert len(home.sockets) == 1 and not home.commands
        print('683 x 384 CSS viewport at DPR 2, keyboard focus and guest expiry: passed')
    finally:
        home.close()


if __name__ == '__main__':
    assert (DIST / 'index.html').is_file(), 'Build the frontend first'
    with sync_playwright() as pw:
        chrome = pw.chromium.launch(channel='chrome', headless=True)
        try:
            for scenario in (reconnect, timeout_and_change, resume, revoked, expiry):
                scenario(chrome)
        finally:
            chrome.close()
