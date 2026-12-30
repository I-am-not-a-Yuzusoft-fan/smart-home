"""Offline, built-UI regression for departure, keyboard selection and state labels."""

import json
import re
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import unquote, urlsplit

from playwright.sync_api import sync_playwright


DIST = Path(__file__).resolve().parents[1] / 'dist'
ORIGIN = 'http://127.0.0.1:18983'
STAMP = '2026-11-24T05:25:45.123456Z'


def verify(browser, width, height):
    context = browser.new_context(viewport=dict(width=width, height=height), locale='zh-CN',
                                  timezone_id='Asia/Shanghai', service_workers='block')
    context.set_default_timeout(8000)
    writes, problems = [], []
    cap = dict(key='on', name='开关', type='bool', writable=True, history=True)
    types = [dict(key='lamp', kind='device', name='床头灯', builtin=True, driver='simulator',
                  mount='floor', defaultWidth=25, defaultDepth=25, capabilitiesVersion=1, capabilities=[cap])]
    lamps = [dict(id=key, typeKey='lamp', kind='device', name='阅读灯', roomName=room, roomHash='r'+key,
                  x=x, y=180, rotation=0) for key, room, x in [('a', '书房', 160), ('b', '客厅', 300)]]
    live = [dict(itemId=i['id'], capabilityKey='on', value=True, ts=STAMP, source='manual') for i in lamps]
    actions = [dict(type='action', nodeId='off'+i['id'], itemId=i['id'], capability='on', value=False) for i in lamps]
    mode = dict(id='leave', name='离家', enabled=True, runMode='single', updatedAt=STAMP, createdAt=STAMP,
                definition=dict(version=1, defaults=dict(continueOnError=True), steps=actions))
    run = dict(id='run', modeId='leave', source='manual', status='ok', startedAt=STAMP, steps=[])
    types.append(dict(key='sensor_pir', kind='device', name='人体传感器', builtin=True, driver='simulator',
                      mount='floor', defaultWidth=8, defaultDepth=8, capabilitiesVersion=1,
                      capabilities=[dict(key='occupied', name='有人', type='bool', writable=False)]))
    sensor = dict(id='pir', typeKey='sensor_pir', kind='device', roomName='书房', roomHash='ra',
                  name='占用传感器', x=175, y=260, rotation=0)
    replies = {
        '/api/public/config': dict(demo=False, version='test', channel='stable', registrationCodeRequired=True),
        '/api/auth/me': dict(id='u', username='test', displayName='测试', role='admin', householdId='h'),
        '/api/plan': dict(version=1, rooms=[], corners=[], walls=[], openings=[], openWalls=0,
                          openWallIds=[], staleRooms=[], underlay=None),
        '/api/items': [*lamps, sensor], '/api/item-types': types, '/api/modes': [mode], '/api/modes/leave': mode,
        '/api/household/inbox': dict(people=[], events=[], paused=False),
        '/api/items/a/safety': dict(holds=[]), '/api/runs/run': run,
        '/api/items/a/states': [dict(itemId='a', capabilityKey='on', value=True, source='manual', updatedAt=STAMP)],
    }

    def route(req):
        url = urlsplit(req.request.url)
        path = url.path
        if url.netloc != urlsplit(ORIGIN).netloc:
            problems.append(path)
            return req.abort()
        if req.request.method != 'GET':
            body = req.request.post_data_json
            writes.append((path, body))
            if path == '/api/items/a/commands':
                return req.fulfill(status=503, json=dict(error=dict(code='DEVICE_TIMEOUT', message='测试超时')))
            if path == '/api/modes/leave/run':
                return req.fulfill(json=run)
            if path == '/api/items/a' and req.request.method == 'PATCH':
                return req.fulfill(json={**lamps[0], **body})
            problems.append(path)
            return req.abort()
        if path.startswith('/api/'):
            return req.fulfill(json=replies.get(path, []))
        asset = (DIST / (unquote(path).lstrip('/') or 'index.html')).resolve()
        if asset.is_relative_to(DIST) and asset.is_file():
            return req.fulfill(path=asset)
        return req.fulfill(status=404)

    sockets = []

    def websocket(ws):
        sockets.append(ws)
        ws.send(json.dumps(dict(seq=1, type='snapshot', payload=dict(states=live))))

    def occupancy(seq, present):
        update = dict(itemId='pir', capabilityKey='occupied', value=present,
                      ts=datetime.now(timezone.utc).isoformat(), source='device')
        sockets[-1].send(json.dumps(dict(seq=seq, type='state', payload=update)))

    context.route('**/*', route)
    context.route_web_socket('**/*', websocket)
    try:
        page = context.new_page()
        page.on('pageerror', lambda e: problems.append(str(e)))
        page.goto(ORIGIN)

        def button(name):
            return page.get_by_role('button', name=name, exact=True)

        if width < 1280:
            button('切换右侧面板').click()
        preview = button('预览并执行 离家')
        preview.click()
        assert page.get_by_role('radio', name='还不确定，先保留现状').is_checked()
        assert not page.get_by_role('checkbox').count()
        button('仅我出门，不联动').click()
        assert not writes
        preview.click()
        page.get_by_role('radio', name='还有人，只核对无人使用的灯').check()
        assert not page.get_by_role('checkbox', name='确认无人使用 客厅 · 阅读灯').is_checked()
        choice = page.get_by_role('checkbox', name='确认无人使用 书房 · 阅读灯')
        choice.check()
        occupancy(2, True)
        page.get_by_text('近期有占用提示', exact=False).wait_for()
        choice.wait_for(state='hidden')
        assert not writes
        page.get_by_role('radio', name='还有人，只核对无人使用的灯').check()
        assert choice.is_disabled() and not choice.is_checked()
        occupancy(3, False)
        page.get_by_text('近期有占用提示', exact=False).wait_for(state='hidden')
        choice.check()
        button('确认关闭 书房 · 阅读灯').click()
        button('仅读取最新状态').click()
        page.get_by_text('不能单凭回读', exact=False).wait_for()
        assert len(writes) == 1
        path, command = writes[0]
        assert path == '/api/items/a/commands' and command['expectedUpdatedAt'] == STAMP
        assert command['departureRoomHash'] == 'ra' and command['value'] is False and command['capabilityKey'] == 'on'
        button('结束核对，保留已执行的操作').click()
        preview.click()
        page.get_by_role('radio', name='已核实全家离开，照护需求已安排').check()
        button('核对完整场景').click()
        submit = button('确认全家离家并执行')
        page.get_by_role('checkbox', name=re.compile('书房.*关闭')).check()
        assert submit.is_disabled()
        page.get_by_role('checkbox', name=re.compile('客厅.*关闭')).check()
        assert page.get_by_role('alertdialog').evaluate('el => el.scrollWidth <= el.clientWidth')
        submit.click()
        page.get_by_text('已完成', exact=True).first.wait_for()
        assert len(writes) == 2 and writes[1][0] == '/api/modes/leave/run'
        assert writes[1][1]['confirmHousehold'] is True and writes[1][1]['expectedUpdatedAt'] == STAMP
        if width < 1280:
            button('切换左侧栏').click()
        row = page.get_by_role('button', name=re.compile('书房 阅读灯 开 更新于 .*13:25.*查看详情'))
        row.press('Enter')
        page.wait_for_function("document.activeElement.id === 'active-item-title'")
        page.get_by_text(re.compile('开 · 更新于 .*13:25')).wait_for()
        if width >= 1280:
            button('户型编辑').press('Enter')
            button('书房 阅读灯 选择并编辑').press('Enter')
            page.wait_for_function("document.activeElement.id === 'active-item-title'")
            page.keyboard.press('Delete')
            page.get_by_role('alertdialog', name='删除「阅读灯」？').wait_for()
            page.keyboard.press('Escape')
            assert len(writes) == 2
            page.get_by_label('X（cm）', exact=True).press('ArrowUp')
            page.get_by_role('spinbutton', name='旋转角度').press('ArrowUp')
            button('保存属性').press('Enter')
            page.get_by_text('已保存「阅读灯」属性').wait_for()
            assert len(writes) == 3 and writes[2][0] == '/api/items/a'
            assert writes[2][1]['x'] == 161 and writes[2][1]['rotation'] == 90
        assert not problems, problems
        print(f'{width} x {height}: passed')
    finally:
        context.close()


if __name__ == '__main__':
    assert (DIST / 'index.html').is_file(), 'Build the frontend first'
    with sync_playwright() as pw:
        chrome = pw.chromium.launch(channel='chrome', headless=True)
        try:
            for viewport in ((1366, 768), (390, 844)):
                verify(chrome, *viewport)
        finally:
            chrome.close()
