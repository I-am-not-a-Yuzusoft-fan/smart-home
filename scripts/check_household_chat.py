"""Isolated household fixture. Inspect actual requests and saved positions, not just chat labels."""

import json
import os
import re
import sys

from playwright.sync_api import expect, sync_playwright
from check_agent import chat_window, open_chat


def household_chat(page):
    def click(name):
        chat.get_by_role("button", name=name, exact=True).click()

    def positions():
        return {
            i["name"]: (i["x"], i["y"]) for i in page.request.get("/api/items").json()
        }

    def ask(text, status=200, dot=False, local=False):
        box = chat.get_by_label("Dot 指令" if dot else "输入管家指令")
        box.fill(text)
        path = "/api/agent/infer" if dot else "/api/butler/parse"
        with page.expect_response("**" + path) as req:
            click("发送指令")
        assert req.value.status == status, (
            text,
            req.value.status,
            req.value.text()[:140],
        )
        data = req.value.request.post_data_json
        if not dot:
            assert (data.get("direct") is True) != local
            if local:
                assert not data.get("history") and "canvas" not in data
        expect(box).to_be_enabled()
        return data

    def reopen():
        click("关闭管家对话框")
        expect(chat).to_have_count(0)
        open_chat(page, "智能助手")
        expect(toggle).to_be_checked()

    def edit(text, delta="**/api/agent/plan"):
        with page.expect_response(
            lambda r: (
                r.url.endswith(delta.removeprefix("**")) and r.request.method == "POST"
            )
        ) as write:
            data = ask(text)
        assert write.value.ok, write.value.text()
        expect(chat.get_by_role("button", name="撤回上一步")).to_be_enabled()
        return data

    def undo():
        with page.expect_response("**/api/plan/history") as operation:
            click("撤回上一步")
        assert operation.value.status == 204

    def storage():
        return page.evaluate("JSON.stringify(sessionStorage)")

    # Only the synthetic model status is extended. Network to remote origins
    # stays blocked. The second provider's parse is a separate browser fixture.
    def choices(route):
        res = route.fetch()
        body = res.json()
        for model in body["providers"]:
            if model["provider"] == "gemini":
                model["configured"] = True
        route.fulfill(response=res, json=body)

    def cross_provider(route):
        if route.request.post_data_json.get("expectedProvider") == "gemini":
            route.fulfill(
                json=dict(
                    source="gemini",
                    reply="换模型后还记得你的台灯。",
                    status="answer",
                    actions=[],
                )
            )
        else:
            route.fallback()

    page.route("**/api/butler/model", choices)
    page.route("**/api/butler/parse", cross_provider)
    commands = []
    sent = []
    feedback = []

    def observe_feedback(r):
        if r.url.endswith("/api/butler/parse") and r.post_data_json.get("toolFeedback"):
            feedback.append(r.post_data_json)

    page.on("request", observe_feedback)
    page.on(
        "request",
        lambda r: commands.append(r.url) if r.url.endswith("/commands") else None,
    )
    page.on(
        "request",
        lambda r: sent.append(r.url) if r.url.endswith("/api/butler/parse") else None,
    )
    chat = open_chat(page, "智能助手")
    field = chat.get_by_label("输入管家指令")
    toggle = chat.get_by_role("switch", name="全程 AI")
    picker = chat.get_by_label("画布物品")
    providers = chat.get_by_role("combobox", name="服务商")
    before = positions()
    assert before["米家智能台灯"] == (128, 200) and before["茶几"] == (115, 145)
    expect(toggle).not_to_be_checked()
    expect(chat.get_by_text("本地模式 · 不外发", exact=True)).to_be_visible()
    field.fill("测试外发预览，不要发送")
    click("外发预览")
    consent = chat.get_by_role("checkbox", name=re.compile("仅允许本次"))
    submit = chat.get_by_role("button", name="确认外发", exact=True)
    expect(consent).not_to_be_checked()
    expect(submit).to_be_disabled()
    consent.check()
    expect(submit).to_be_enabled()
    click("返回编辑")
    click("外发预览")
    expect(consent).not_to_be_checked()
    expect(submit).to_be_disabled()
    click("返回编辑")
    assert not sent and "测试外发预览" not in storage()
    ask("仅本地日程", local=True)
    toggle.click()
    click("开启全程 AI")
    expect(chat.get_by_text("仅本地日程", exact=True)).to_have_count(0)
    picker.select_option(label="客厅主灯 · 客厅")
    expect(chat.get_by_label("选中物品详情")).to_contain_text("客厅主灯")
    assert not ask("异常练习", 502)["history"]
    expect(chat.get_by_text(re.compile("模型请求失败"))).to_be_visible()
    reopen()
    d = ask("为什么没有移动")
    assert (
        d["history"][-1]["user"] == "异常练习"
        and "模型请求失败" in d["history"][-1]["assistant"]
    )
    assert "仅本地" not in json.dumps(d, ensure_ascii=False)
    providers.select_option("gemini")
    click("开启全程 AI")
    d = ask("换了模型也能接着聊吗")
    assert d["history"][-1]["user"] == "为什么没有移动" and "仅本地" not in json.dumps(
        d, ensure_ascii=False
    )
    expect(chat.get_by_text(re.compile("换模型后还记得"))).to_be_visible()
    providers.select_option("openai")
    click("开启全程 AI")
    page.reload()
    open_chat(page, "智能助手")
    expect(toggle).to_be_checked()
    expect(chat.get_by_text(re.compile("换模型后还记得"))).to_be_visible()
    toggle.click()
    expect(chat.get_by_text("仅本地日程", exact=True)).to_be_visible()
    expect(chat.get_by_text(re.compile("换模型后还记得"))).to_have_count(0)
    toggle.click()
    click("开启全程 AI")
    picker.select_option(label="客厅主灯 · 客厅")
    d = ask("把台灯挪到茶几上")
    assert "换模型后还记得" in d["history"][-1]["assistant"]
    expect(chat.get_by_text(re.compile("你想把哪盏灯"))).to_be_visible()
    assert positions() == before
    edit("米家智能台灯")
    moved = {**before, "米家智能台灯": before["茶几"]}
    assert positions() == moved
    expect(chat.get_by_label("选中物品详情")).to_contain_text("米家智能台灯")
    ask("把米家智能台灯移动到茶几上")
    expect(chat.get_by_text(re.compile("已在「茶几」"))).to_be_visible()
    undo()
    assert positions() == before
    picker.select_option(label="客厅主灯 · 客厅")
    edit("米家那盏挪到茶几上")
    assert positions() == moved
    edit("茶几往右移20厘米")
    assert positions() == {**before, "茶几": (135, 145), "米家智能台灯": (135, 145)}
    undo()
    assert positions() == moved
    undo()
    assert positions() == before
    ask("主灯移到茶几上")
    expect(chat.get_by_text(re.compile("不能摆上桌面"))).to_be_visible()
    ask("现在可以移动了吗")
    ask("先别动", 422)
    assert positions() == before
    print(
        "Session, feedback, provider switching, local isolation, corrections, follower/undo passed"
    )

    expect(chat.get_by_text("我会保持原位，等你给出新位置。")).to_be_visible()
    assert feedback[-1]["utterance"] == "先别动"
    edit("把书房台灯移到书桌左侧")
    study = positions()
    assert study["书房台灯"][0] < study["书桌"][0]
    reopen()
    follow = edit("再往左一点")
    assert follow["canvas"]["items"][follow["focusItem"] - 1]["name"] == "书房台灯"
    x, y = study["书房台灯"]
    assert positions() == {**study, "书房台灯": (x - 10, y)}
    edit("空气净化器坏了，转移到阳台")
    x, y = positions()["空气净化器"]
    assert 560 <= x <= 920 and 320 <= y <= 430
    edit("那就转移到书桌旁边")
    x, y = positions()["空气净化器"]
    assert 560 < x < 920 and 10 < y < 250
    edit("空气净化器转移到书桌右侧靠墙摆放")
    x, y = positions()["空气净化器"]
    assert x >= 775 and (x >= 890 or y >= 220)
    edit("书桌右侧")
    x, y = positions()["空气净化器"]
    assert 775 <= x <= 810 and 160 <= y <= 225
    assert positions()["米家智能台灯"] == before["米家智能台灯"]
    after = positions()
    n = len(feedback)
    ask("放张床到书房")
    expect(chat.get_by_text(re.compile("书房的书桌和门口需要留空"))).to_be_visible()
    assert len(feedback) == n + 1 and feedback[-1]["utterance"] == "放张床到书房"
    assert positions() == after
    d = edit("那就放到次卧", "**/api/items")
    assert "放不下" in d["history"][-1]["assistant"]
    expect(chat.get_by_label("选中物品详情")).to_contain_text("次卧床")
    with page.expect_response(
        lambda r: "/api/items/" in r.url and r.request.method == "PATCH"
    ) as rotation:
        d = ask("旋转180度")
    assert rotation.value.ok and rotation.value.json()["rotation"] == 180
    assert d["canvas"]["items"][d["focusItem"] - 1]["name"] == "次卧床"
    ask("然后移动到右下角的墙壁")
    expect(chat.get_by_text(re.compile("你想把次卧床移动"))).to_be_visible()
    with page.expect_response(
        lambda r: r.url.endswith("/api/agent/plan") and r.request.method == "POST"
    ) as move:
        field.fill("对")
        click("发送指令")
    assert move.value.ok
    expect(field).to_be_enabled()
    assert positions()["次卧床"] == (353, 723)
    after = positions()
    ask("对")
    assert positions() == after
    for _ in range(9):
        undo()
    assert positions() == before
    print(
        "Spatial continuity, failed placement explanation, grounded rotation, corner confirmation and undo passed"
    )

    count = len(sent)
    click("看画布")
    preview = chat.get_by_label("画布复核预览")
    expect(preview).to_be_visible()
    expect(preview.get_by_role("img")).to_be_visible()
    click("取消")
    assert len(sent) == count
    page.set_viewport_size({"width": 390, "height": 844})
    field.fill("请仔细看看画布里的米家智能台灯和茶几")
    click("发送指令")
    expect(preview).to_be_visible()
    click("重新截取")
    page.screenshot(path=".cache/check-chat-vision.png")
    image = preview.get_by_role("img").get_attribute("src").split(",")[-1]
    assert 500 < len(image) <= 145000 and len(sent) == count
    with page.expect_response("**/api/butler/parse") as res:
        click("确认发送画布")
    data = res.value.request.post_data_json
    assert data["canvasImageConsent"] and data["canvasImage"] == image and res.value.ok
    expect(chat.get_by_text(re.compile("已核对可见画布"))).to_be_visible()
    assert image not in storage() and positions() == before
    d = edit("移动到茶几上")
    assert not d.get("canvasImage") and image not in str(d)
    assert positions() == moved
    page.set_viewport_size({"width": 1366, "height": 860})
    undo()
    ask("删除客厅主灯")
    expect(chat.get_by_label("操作确认")).to_be_visible()
    reopen()
    expect(chat.get_by_label("操作确认")).to_have_count(0)
    assert positions() == before
    click("Dot")
    ask("超时练习", 502, dot=True)
    d = ask("接上前面的话", dot=True)
    assert "超时练习" in str(d.get("history")) and "仅本地" not in str(d)
    expect(chat.get_by_text(re.compile("Dot记得"))).to_be_visible()
    toggle.click()
    expect(chat.get_by_text(re.compile("Dot记得"))).to_have_count(0)
    toggle.click()
    click("开启全程 AI")
    expect(chat.get_by_text(re.compile("Dot记得"))).to_be_visible()
    click("智能助手")
    expect(chat.get_by_text(re.compile("Dot记得"))).to_have_count(0)
    click("清空对话与本页记录")
    assert not ask("这是一条新消息")["history"]
    assert not commands and positions() == before
    assert "confirmationToken" not in storage()
    print(
        "Canvas preview/cancel, one-shot vision, Dot continuity, expiry and clearing passed"
    )
    page.set_viewport_size({"width": 1366, "height": 860})
    with page.expect_response("**/api/butler/parse") as parsed:
        field.fill("放一个米家智能设备到画布上")
        click("发送指令")
    assert parsed.value.status == 200
    card = chat.get_by_label("等待设备绑定")
    expect(card).to_be_visible()
    expect(field).not_to_be_visible()
    page.screenshot(path=".cache/check-binding-card.png")
    expect(chat.get_by_role("button", name="Dot", exact=True)).to_be_disabled()
    count = len(sent)
    click("关闭管家对话框")
    expect(chat).to_have_count(0)
    chat_window(page)
    expect(card).to_be_visible()
    expect(field).not_to_be_visible()
    page.set_viewport_size({"width": 360, "height": 740})
    page.screenshot(path=".cache/check-binding-card-mobile.png")
    assert card.evaluate("el=>el.scrollWidth<=el.clientWidth+1")
    assert len(sent) == count and not commands
    click("取消绑定")
    page.set_viewport_size({"width": 1366, "height": 860})
    expect(field).to_be_visible()
    assert positions() == before
    field.fill("接入米家温湿度传感器")
    click("发送指令")
    expect(card).to_be_visible()
    click("打开设备绑定")
    qr = page.get_by_role("button", name="获取二维码", exact=True)
    expect(qr).to_be_visible()
    qr.click()
    devices = page.get_by_label("米家扫码设备")
    expect(devices).to_be_visible()
    devices.get_by_text("测试温湿度计", exact=True).click()
    page.screenshot(path=".cache/check-binding-picker.png")
    page.get_by_role("button", name=re.compile("放置新的.*温湿度")).click()
    page.get_by_label("从房间中心开始").select_option(label="次卧")
    page.get_by_label("名称", exact=True).last.fill("次卧温湿度计")
    page.get_by_role("button", name="使用这个位置", exact=True).click()
    assert positions() == before
    with page.expect_response("**/api/mijia/placements") as placed:
        page.get_by_role("button", name="确认关联并放置", exact=True).click()
    assert placed.value.status == 201, (placed.value.status, placed.value.text()[:130])
    bound = placed.value.json()
    assert bound["item"]["typeKey"] == "mijia_sensor_th" and not bound["probe"]["ok"]
    expect(card).to_have_count(0)
    expect(field).to_be_visible()
    expect(chat.get_by_text(re.compile("未接入实时读数"))).to_be_visible()
    assert positions()["次卧温湿度计"] == (230, 640)
    expect(chat.get_by_label("选中物品详情")).to_contain_text("次卧温湿度计")
    page.screenshot(path=".cache/check-binding-result.png")
    follow = ask("看看刚才那台是什么")
    assert follow["canvas"]["items"][follow["focusItem"] - 1]["name"] == "次卧温湿度计"
    edit("把它放到书桌上")
    assert positions()["次卧温湿度计"] == before["书桌"]
    assert "blt.3.fixture" not in storage() and not commands
    print(
        "Binding card, cancel, scanner, real placement endpoint, identity-only sensor and continuity passed"
    )

    # Drag from the actual material sidebar. The drop should prefill a position,
    # and dismissing the scan, even after recognition, must not create a tile.
    after = positions()
    click("关闭管家对话框")
    tile = page.locator('[data-material="mijia"]')
    if not tile.is_visible():
        page.get_by_role("button", name="切换左侧栏", exact=True).click()
    expect(tile).to_be_visible()
    tile.scroll_into_view_if_needed()
    start = tile.bounding_box()
    stage = page.locator(
        '[data-agent-canvas="editor"] .konvajs-content'
    ).first.bounding_box()
    page.mouse.move(start["x"] + start["width"] / 2, start["y"] + start["height"] / 2)
    page.mouse.down()
    page.mouse.move(
        stage["x"] + stage["width"] * 0.28,
        stage["y"] + stage["height"] * 0.70,
        steps=12,
    )
    page.mouse.up()
    expect(qr).to_be_visible()
    qr.click()
    expect(devices).to_be_visible()
    devices.get_by_text("测试温湿度计", exact=True).click()
    expect(
        page.get_by_text(re.compile("这台设备已关联「次卧温湿度计」"))
    ).to_be_visible()
    expect(
        page.get_by_role("button", name="确认关联并放置", exact=True)
    ).to_be_disabled()
    devices.get_by_text("不支持的设备", exact=True).click()
    expect(page.get_by_role("button", name=re.compile("^确认.*")).last).to_be_disabled()
    devices.get_by_text("备用温湿度计", exact=True).click()
    expect(
        page.get_by_role("button", name="调整名称或位置", exact=True)
    ).to_be_visible()
    page.set_viewport_size({"width": 390, "height": 844})
    page.screenshot(path=".cache/check-binding-mobile.png")
    dialog = page.get_by_role("dialog").last
    assert dialog.evaluate("el=>el.scrollWidth<=el.clientWidth+1")
    expect(dialog.get_by_text(re.compile("预定位置.*次卧"))).to_be_visible()
    expect(page.locator("[data-sonner-toast]")).to_have_count(0)
    with page.expect_response(
        lambda r: "/api/mijia/qr-sessions/" in r.url and r.request.method == "DELETE"
    ) as canceled:
        dialog.get_by_role("button", name="取消", exact=True).click()
    assert canceled.value.status == 204
    assert page.request.get(canceled.value.url).status == 404
    expect(devices).not_to_be_visible()
    assert after == positions() and not commands
    print(
        "Material drag, prefilled coordinates, mobile dialog, cancellation without extra items passed"
    )

    # Neither a control request for an unpaired lamp nor a repeated grant
    # may create a second item, dispatch the old command, or leak a QR device id.
    page.set_viewport_size({"width": 1366, "height": 860})
    open_chat(page, "智能助手")
    for index, prompt in enumerate(["打开米家智能台灯", "重新扫码绑定米家智能台灯"]):
        field.fill(prompt)
        click("发送指令")
        expect(card).to_be_visible()
        expect(card).to_contain_text("米家智能台灯")
        click("打开设备绑定")
        qr.click()
        expect(devices).to_be_visible()
        devices.get_by_text("模拟小台灯", exact=True).click()
        target = "更新同一设备的授权" if index else "绑定到"
        expect(
            page.get_by_text(target + "「米家智能台灯」", exact=True)
        ).to_be_visible()
        with page.expect_response("**/api/items/*/mijia/bind") as res:
            page.get_by_role("button", name="确认绑定并测试", exact=True).click()
        assert res.value.status == 200
        expect(card).to_have_count(0)
        expect(field).to_be_visible()
        assert res.value.json()["binding"]["deviceId"] not in storage()
        assert not commands and after == positions()
    print(
        "Unpaired lamp, confirmed pairing, reauthorization and no automatic actuation passed"
    )


if __name__ == "__main__":
    fixture = json.load(sys.stdin)
    origin = fixture["url"]
    assert re.fullmatch(r"http://127\.0\.0\.1:[0-9]+", origin)
    with sync_playwright() as p:
        browser = p.chromium.launch(
            channel=os.environ.get(
                "AGENT_BROWSER_CHANNEL", "msedge" if os.name == "nt" else None
            )
        )
        ctx = browser.new_context(
            base_url=origin, viewport={"width": 1366, "height": 860}
        )
        ctx.add_cookies([fixture])
        page = ctx.new_page()
        page.set_default_timeout(6500)
        page.route(
            "**/*",
            lambda r: (
                r.continue_() if r.request.url.startswith(origin + "/") else r.abort()
            ),
        )
        page.on("pageerror", lambda e: print("browser error", str(e)[:140]))
        page.goto(origin)
        try:
            household_chat(page)
        except Exception:
            page.screenshot(path=".cache/household-chat-failure.png")
            raise
        finally:
            browser.close()
