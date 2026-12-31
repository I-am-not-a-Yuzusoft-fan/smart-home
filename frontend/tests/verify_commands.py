"""Browser checks for control conflicts. HTTP and WS are intercepted locally, with no device backend."""

import json
import re
from collections import Counter
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from verify_reconnect import DIST, LAMP, ORIGIN, STAMP, OfflineHome


class Controls(OfflineHome):
    def __init__(self, browser, admin=False):
        self.admin = admin
        self.counts = Counter()
        self.inflight = {}
        self.rows = {
            item: {key: dict(itemId=item, capabilityKey=key, value=value, source='manual', updatedAt=STAMP)
                   for key, value in [('on', False), ('brightness', 30)]}
            for item in ['a', 'b']
        }
        self.rows['c'] = {'locked': dict(itemId='c', capabilityKey='locked', value=True,
                                         source='manual', updatedAt=STAMP)}
        self.seq = 0
        super().__init__(browser)
        self.a = self.page.get_by_role('switch', name='书房 ' + LAMP + ' 开关', exact=True)
        self.b = self.page.get_by_role('switch', name='书房 另一盏灯 开关', exact=True)
        self.slider = self.page.get_by_role('slider', name=re.compile('亮度'))
        self.apply = self.button('应用亮度')
        self.page.get_by_role('button', name=re.compile(LAMP + ' .*查看详情')).click()
        expect(self.slider).to_have_attribute('aria-valuenow', '30')
        expect(self.page.get_by_role('heading', name='使用保护与最近活动')).to_be_visible()

    def button(self, name):
        return self.page.get_by_role('button', name=name, exact=True)

    def identity(self, route):
        self.me['role'] = 'admin' if self.admin else 'member'
        return super().identity(route)

    def serve(self, route):
        request = route.request
        url = urlsplit(request.url)
        if url.netloc != urlsplit(ORIGIN).netloc:
            return super().serve(route)
        if url.path == '/api/items' and request.method == 'GET':
            lamp = self.resources[url.path][0]
            lock = dict(lamp, id='c', typeKey='smart_lock', name='模拟门锁', x=320)
            return route.fulfill(json=[lamp, dict(lamp, id='b', name='另一盏灯', x=220), lock])
        if url.path == '/api/item-types' and request.method == 'GET':
            lamp = self.resources[url.path][0]
            brightness = dict(key='brightness', name='亮度', type='number', writable=True,
                              min=0, max=100, step=1, unit='%', history=True)
            lock = dict(lamp, key='smart_lock', name='门锁', capabilities=[
                dict(key='locked', name='门锁', type='bool', writable=True, history=True)])
            return route.fulfill(json=[dict(lamp, capabilities=lamp['capabilities'] + [brightness]), lock])
        match = re.fullmatch('/api/items/([abc])/(states|safety|commands)', url.path)
        if match:
            item, kind = match.groups()
            self.counts[item, kind] += 1
            if kind == 'states' and request.method == 'GET':
                return route.fulfill(json=list(self.rows[item].values()))
            if kind == 'safety' and request.method == 'GET':
                return route.fulfill(json={'holds': []})
            if kind == 'commands' and request.method == 'POST':
                self.commands.append((item, request.post_data_json))
                if item in self.inflight:
                    self.errors.append('duplicate command while busy')
                    return route.abort()
                self.inflight[item] = route
                return
        return super().serve(route)

    def frame(self, seq, value, kind='snapshot'):
        states = [dict(**row, ts=row['updatedAt']) for lamp in self.rows.values() for row in lamp.values()]
        self.sockets[-1].send(json.dumps(dict(seq=seq, type=kind, payload=dict(states=states))))

    def change(self, item, key, value, push=True):
        row = self.rows[item][key]
        micros = int(row['updatedAt'][-7:-1]) + 1
        row.update(value=value, updatedAt=f'{STAMP[:-7]}{micros:06}Z')
        if push:
            self.seq += 1
            self.sockets[-1].send(json.dumps(dict(seq=self.seq, type='state', payload=dict(**row, ts=row['updatedAt']))))

    def reply(self, item):
        route = self.inflight.pop(item)
        body = route.request.post_data_json
        self.change(item, body['capabilityKey'], body['value'])
        route.fulfill(status=202, json=dict(status='ok', requestId=body['requestId'], value=body['value']))

    def conflict(self, item, reason):
        self.inflight.pop(item).fulfill(status=409, json=dict(error=dict(code='CONFLICT', message=reason)))

    def close(self):
        for route in self.inflight.values():
            route.abort()
        super().close()


def concurrent_draft(browser):
    home = Controls(browser)
    try:
        for _ in range(4):
            home.slider.press('ArrowRight')
        expect(home.slider).to_have_attribute('aria-valuenow', '34')
        assert not home.commands
        home.change('a', 'brightness', 60)
        expect(home.apply).to_be_disabled()
        home.slider.press('ArrowRight')
        expect(home.slider).to_have_attribute('aria-valuenow', '35')
        expect(home.apply).to_be_disabled()
        expect(home.page.get_by_text(re.compile('当前.*60%.*草稿.*35%'))).to_be_visible()
        home.button('核对后保留亮度草稿').click()
        assert not home.commands
        home.apply.click()
        home.await_count(home.commands, 1)
        item, body = home.commands[0]
        assert item == 'a' and body['value'] == 35 and body['expectedUpdatedAt'] == STAMP[:-2] + '7Z'
        with home.page.expect_response(lambda r: r.url.endswith('/a/safety') and r.ok):
            home.reply('a')
        expect(home.a).to_be_enabled()
        assert home.counts['a', 'safety'] == 2, home.counts
        print('Overlapping drafts, exact versions, explicit review and one final safety refresh passed')
    finally:
        home.close()


def in_flight(browser):
    home = Controls(browser)
    try:
        detail = home.page.get_by_role('switch', name=re.compile(LAMP + ' 开关 (开启|关闭)'))
        home.a.click()
        home.await_count(home.commands, 1)
        expect(home.a).to_be_disabled()
        expect(home.b).to_be_enabled()
        expect(detail).to_be_disabled()
        detail.evaluate('el => el.click()')
        home.page.clock.fast_forward(6000)
        expect(home.page.get_by_text(re.compile('等待时间较长')).first).to_be_visible()
        home.b.click()
        home.await_count(home.commands, 2)
        assert set(home.inflight) == {'a', 'b'}
        home.reply('b')
        expect(home.b).to_be_checked()
        expect(home.b).to_be_enabled()
        expect(home.a).to_be_disabled()
        home.reply('a')
        expect(detail).to_be_enabled()
        expect(detail).to_be_checked()
        detail.click()
        home.await_count(home.commands, 3)
        expect(home.a).to_be_disabled()
        home.a.evaluate('el => el.click()')
        home.reply('a')
        expect(home.a).to_be_enabled()
        expect(home.a).not_to_be_checked()
        assert [(item, body['value']) for item, body in home.commands] == [('a', True), ('b', True), ('a', False)]
        print('Same-device exclusion both directions, independent parallel switches and slow response passed')
    finally:
        home.close()


def rejected_write(browser):
    home = Controls(browser)
    try:
        home.slider.press('ArrowRight')
        home.apply.click()
        home.await_count(home.commands, 1)
        home.change('a', 'brightness', 65, push=False)
        home.conflict('a', '设备状态已变化，请刷新并重新确认')
        expect(home.page.get_by_text(re.compile('操作冲突.*当前.*65%.*草稿.*31%'))).to_be_visible()
        expect(home.a).to_be_disabled()
        expect(home.b).to_be_enabled()
        expect(home.apply).to_be_disabled()
        home.page.clock.fast_forward(5000)
        home.button('核对后保留亮度草稿').click()
        expect(home.a).to_be_enabled()
        assert len(home.commands) == 1
        home.apply.click()
        home.await_count(home.commands, 2)
        old, new = (entry[1] for entry in home.commands)
        assert old['requestId'] != new['requestId']
        assert old['expectedUpdatedAt'] == STAMP and new['expectedUpdatedAt'] == home.rows['a']['brightness']['updatedAt']
        home.reply('a')
        expect(home.a).to_be_enabled()
        home.a.click()
        home.await_count(home.commands, 3)
        home.change('a', 'on', True, push=False)
        home.conflict('a', '设备正在使用，保护期内禁止变更')
        expect(home.a).to_be_checked()
        expect(home.a).to_be_disabled()
        expect(home.page.get_by_role('alert').filter(has_text='保护期内禁止变更')).to_be_visible()
        home.button('取消本次操作').click()
        expect(home.a).to_be_enabled()
        assert len(home.commands) == 3
        print('409 from details and quick switch read fresh state, prevent silent replay and preserve protection reason')
    finally:
        home.close()


def stale_readback(browser):
    home = Controls(browser)
    try:
        home.slider.press('ArrowRight')
        home.apply.click()
        home.await_count(home.commands, 1)
        home.change('a', 'brightness', 'unavailable', push=False)
        home.rows['a']['brightness']['source'] = 'timeout'
        home.conflict('a', '设备状态已变化，请刷新并重新确认')
        expect(home.button('仅读取最新状态')).to_be_visible()
        expect(home.button('核对后保留亮度草稿')).to_have_count(0)
        home.change('a', 'brightness', 55, push=False)
        home.rows['a']['brightness']['source'] = 'manual'
        home.button('仅读取最新状态').click()
        expect(home.page.get_by_text(re.compile('操作冲突.*当前.*55%.*草稿.*31%'))).to_be_visible()
        assert len(home.commands) == 1
        home.button('放弃亮度草稿').click()
        expect(home.slider).to_have_attribute('aria-valuenow', '55')
        expect(home.apply).to_be_disabled()
        home.a.click()
        home.await_count(home.commands, 2)
        home.expired = True
        home.sockets[-1].send(json.dumps(dict(seq=1, type='access_changed', payload={})))
        home.check_login()
        assert len(home.commands) == 2
        print('Unknown conflict readback, GET-only recovery, discard and revocation during write passed')
    finally:
        home.close()


def lock_permissions(browser):
    for admin in (False, True):
        home = Controls(browser, admin=admin)
        try:
            home.page.get_by_role('button', name=re.compile('模拟门锁 .*查看详情')).click()
            expect(home.page.get_by_role('heading', name='模拟门锁', exact=True)).to_be_visible()
            toggle = home.page.get_by_role('switch', name=re.compile('模拟门锁'))
            if not admin:
                expect(toggle).to_have_count(0)
                assert not home.commands
                continue
            expect(toggle).to_have_count(1)
            toggle.click()
            home.button('取消').click()
            assert not home.commands
            toggle.click()
            home.change('c', 'locked', False)
            home.button('确认下发').click()
            expect(home.page.get_by_role('alert').filter(has_text='确认时限已变化')).to_be_visible()
            assert not home.commands
            toggle.click()
            home.button('确认下发').click()
            home.await_count(home.commands, 1)
            item, body = home.commands[0]
            assert item == 'c' and body['value'] is True
            assert body['expectedUpdatedAt'] == home.rows['c']['locked']['updatedAt']
            assert home.inflight['c'].request.headers['x-confirm-device'] == 'c'
            home.reply('c')
            expect(toggle).to_be_checked()
        finally:
            home.close()
    print('Simulated lock remains admin only, with cancel, invalidated confirmation and device-bound header')


if __name__ == '__main__':
    assert (DIST / 'index.html').is_file(), 'Build the frontend first'
    with sync_playwright() as pw:
        chrome = pw.chromium.launch(channel='chrome', headless=True)
        try:
            concurrent_draft(chrome)
            in_flight(chrome)
            rejected_write(chrome)
            stale_readback(chrome)
            lock_permissions(chrome)
        finally:
            chrome.close()
