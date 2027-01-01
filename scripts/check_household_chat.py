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
    provider_requests = []

    def withdrawn(text, dot=False, revising=False):
        count = len(provider_requests)
        box = chat.get_by_label(
            "补充修改要求" if revising else "Dot 指令" if dot else "输入管家指令"
        )
        box.fill(text)
        click("修改方案" if revising else "发送指令")
        expect(chat.get_by_text(text, exact=True).last).to_be_visible()
        expect(chat.get_by_text(re.compile("这条指令未执行")).last).to_be_visible()
        expect(chat.get_by_label("操作确认")).to_have_count(0)
        assert len(provider_requests) == count
        assert not commands and positions() == before

    def observe_feedback(r):
        if r.url.endswith(("/api/butler/parse", "/api/agent/infer")):
            provider_requests.append(r.url)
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
    ask("把台灯挪到茶几上")
    expect(chat.get_by_text(re.compile("你想把哪盏灯")).last).to_be_visible()
    assert positions() == before
    reopen()
    clarification = edit("就书房那个")
    goal = clarification["placementContext"]
    assert goal["surface"] == "tabletop" and goal["phase"] == "requested"
    assert positions() == {**before, "书房台灯": before["茶几"]}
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

    # A placement follows the object, not the table or the default selection.
    # Check actual geometry and unchanged neighbours, not model wording.
    request = "把书桌上的台灯放到左侧的地板上"
    refine = "书房里书桌左侧的地板"
    correction = "你没有记忆吗，说了是书房台灯"

    def grounded(data, phase):
        scene = data["canvas"]
        assert scene["items"][data["focusItem"] - 1]["name"] == "书房台灯"
        goal = data["placementContext"]
        assert goal["phase"] == phase and goal["surface"] == "floor"
        assert goal["relation"] == "left"
        assert scene["items"][goal["anchor"] - 1]["name"] == "书桌"
        assert not any(t["key"].startswith("mijia_") for t in scene["catalog"])
        assert any(x["name"] == "米家智能台灯" for x in scene["items"])

    picker.select_option(label="客厅主灯 · 客厅")
    n = len(feedback)
    d = edit(request)
    grounded(d, "requested")
    x, y = positions()["书房台灯"]
    assert 577 <= x <= 608 and 166 <= y <= 229
    after_floor = {**before, "书房台灯": (x, y)}
    assert positions() == after_floor
    reopen()
    d = ask(refine)
    grounded(d, "requested")
    assert positions() == after_floor
    d = ask(correction)
    grounded(d, "applied")
    assert positions() == after_floor
    assert not commands and len(feedback) == n
    expect(chat.get_by_label("选中物品详情")).to_contain_text("在地面上")
    expect(chat.get_by_text(re.compile("已在「书桌」左侧的地面"))).to_be_visible()
    page.screenshot(path=".cache/check-floor-memory.png")
    # A subsequent desk move cannot carry the lamp after a floor landing.
    edit("书桌向右移10厘米")
    assert positions() == {
        **after_floor,
        "书桌": (before["书桌"][0] + 10, before["书桌"][1]),
    }
    undo()
    undo()
    assert positions() == before

    # Reproduce an obstacle and prove that the failed task survives a refresh,
    # scene reindexing and unrelated turns beyond the four-message context.
    page.route(
        "**/api/agent/plan/preview",
        lambda route: route.fulfill(
            status=422,
            json={
                "error": {
                    "code": "VALIDATION_FAILED",
                    "message": "桌子左边的地面被占用。",
                }
            },
        ),
        times=1,
    )
    with page.expect_response("**/api/agent/plan/preview") as rejected:
        d = ask(request)
    assert rejected.value.status == 422
    grounded(d, "requested")
    expect(chat.get_by_text(re.compile("桌子左边的地面被占用"))).to_be_visible()
    assert len(feedback) == n + 1
    grounded(feedback[-1], "blocked")
    assert positions() == before
    page.reload()
    open_chat(page, "智能助手")
    expect(toggle).to_be_checked()
    for i in range(5):
        ask("继续讨论原来的摆放要求，先聊聊布局原则" + str(i))
    d = ask(correction)
    grounded(d, "blocked")
    assert positions() == before
    d = edit(refine)
    grounded(d, "requested")
    assert positions() == after_floor
    assert len(feedback) == n + 1 and not commands
    click("关闭管家对话框")
    expect(chat).to_have_count(0)
    with page.expect_response("**/api/plan/history") as restored:
        page.keyboard.press("Control+z")
    assert restored.value.status == 204
    assert positions() == before
    open_chat(page, "智能助手")
    expect(toggle).to_be_checked()
    d = ask("换到右侧")
    assert not d.get("placementContext")
    expect(chat.get_by_text(re.compile("参照位置已变化"))).to_be_visible()
    assert positions() == before and not commands
    print(
        "Furniture support, floor detachment, user corrections, blocked goal, reload and delayed continuation passed"
    )

    # The user stops mid-sentence. The model names the subject in a
    # visible question; the pending goal cannot write until a new request.
    picker.select_option(label="客厅主灯 · 客厅")
    ask("嗯，帮我把书房里那个净化空气的小家伙挪到，呃……")
    locate = chat.get_by_role("button", name="定位对话中的空气净化器")
    expect(locate).to_be_visible()
    expect(chat.get_by_label("选中物品详情")).to_contain_text("客厅主灯")
    assert positions() == before and not commands
    reopen()
    expect(locate).to_be_visible()
    expect(chat.get_by_text("要把空气净化器挪到哪里？", exact=True)).to_be_in_viewport(
        ratio=0.95
    )
    page.screenshot(path=".cache/check-discussion.png")
    d = edit("嗯，就书桌右边吧")
    assert d["canvas"]["items"][d["focusItem"] - 1]["name"] == "空气净化器"
    x, y = positions()["空气净化器"]
    assert 775 <= x <= 810 and 160 <= y <= 225
    assert positions() == {**before, "空气净化器": (x, y)} and not commands
    undo()
    assert positions() == before
    picker.select_option(label="客厅主灯 · 客厅")
    ask("麻烦把那个除灰的小家伙挪到……")
    expect(locate).to_be_visible()
    assert positions() == before
    reopen()
    d = edit("嗯，就阳台吧")
    assert d["canvas"]["items"][d["focusItem"] - 1]["name"] == "空气净化器"
    x, y = positions()["空气净化器"]
    assert 560 <= x <= 920 and 320 <= y <= 430
    assert positions() == {**before, "空气净化器": (x, y)} and not commands
    undo()
    assert positions() == before
    print("Unfinished speech, visible referent, reopen and room-only replies passed")

    edit("把书房台灯移到书桌左侧")
    expect(chat.get_by_label("选中物品详情")).to_contain_text("在「书桌」桌面上")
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
    withdrawn("还是算了吧", revising=True)
    withdrawn("打开米家智能台灯，哎，算了")
    expect(chat.get_by_label("等待设备绑定")).to_have_count(0)
    ask("删除客厅主灯")
    expect(chat.get_by_label("操作确认")).to_be_visible()
    reopen()
    expect(chat.get_by_label("操作确认")).to_have_count(0)
    assert positions() == before
    click("Dot")
    ask("超时练习", 502, dot=True)
    expect(chat.get_by_text(re.compile("返回了空回复"))).to_be_visible()
    d = ask("接上前面的话", dot=True)
    assert "超时练习" in str(d.get("history")) and "仅本地" not in str(d)
    expect(chat.get_by_text(re.compile("Dot记得"))).to_be_visible()
    withdrawn("每天七点帮我开灯，然后……当我没说", dot=True)
    toggle.click()
    expect(chat.get_by_text(re.compile("Dot记得"))).to_have_count(0)
    withdrawn("帮我打开客厅的灯，算了吧", dot=True)
    print(
        "Withdrawal at submit and revision did not contact a provider, bind or operate"
    )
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

    # A legacy household export may mix simulation and real device rows.
    # Scan hints cannot grant an identity or prevent ordinary furniture import.
    def import_json(rows):
        with page.expect_file_chooser() as chooser:
            click("一键导入户型与家具")
        chooser.value.set_files(
            {
                "name": "items.json",
                "mimeType": "application/json",
                "buffer": json.dumps(
                    {"version": 1, "items": rows}, ensure_ascii=False
                ).encode("utf-8"),
            }
        )

    light = {"name": "新阅读灯", "typeKey": "desk_lamp", "x": 240, "y": 630}
    scan = {
        "name": "旧温湿度计",
        "typeKey": "mijia_sensor_th",
        "x": 130,
        "y": 630,
        "attrs": {"binding": {"token": "fixture-do-not-keep"}},
    }
    old = {"name": "旧米家灯", "typeKey": "mijia_desk_lamp", "x": 380, "y": 650}
    count = len(provider_requests)
    with page.expect_response(
        lambda r: r.url.endswith("/api/agent/plan") and r.request.method == "POST"
    ) as attached:
        import_json([light, old, scan])
    assert attached.value.ok, attached.value.status
    assert "fixture-do-not-keep" not in attached.value.request.post_data
    expect(card).to_be_visible()
    assert positions() == {**before, "新阅读灯": (240, 630)}
    dropdown = card.get_by_label("选择待绑定的导入设备")
    expect(chat.get_by_text(re.compile("已追加 1 件物品"))).to_be_visible()
    expect(dropdown).to_be_visible()
    dropdown.select_option("1")
    page.set_viewport_size({"width": 320, "height": 568})
    assert card.evaluate("el=>el.scrollWidth<=el.clientWidth+1")
    expect(chat.get_by_text(re.compile("已追加 1 件物品"))).to_be_in_viewport(ratio=0.8)
    page.screenshot(path=".cache/check-import-card.png")
    click("打开设备绑定")
    qr = page.get_by_role("button", name="获取二维码", exact=True)
    expect(qr).to_be_visible()
    qr.click()
    devices = page.get_by_label("米家扫码设备")
    expect(devices).to_be_visible()
    devices.get_by_text("测试温湿度计", exact=True).click()
    dialog = page.get_by_role("dialog").last
    expect(dialog.get_by_text(re.compile(r"预定位置.*次卧.*130.*630"))).to_be_visible()
    with page.expect_response(
        lambda r: "/api/mijia/qr-sessions/" in r.url and r.request.method == "DELETE"
    ) as canceled:
        dialog.get_by_role("button", name="取消", exact=True).click()
    assert canceled.value.status == 204
    page.set_viewport_size({"width": 1366, "height": 860})
    expect(card).to_have_count(0)
    assert positions() == {**before, "新阅读灯": (240, 630)} and not commands
    undo()
    assert positions() == before
    import_json([old])
    expect(card).to_be_visible()
    expect(card.get_by_text("旧米家灯", exact=True)).to_be_visible()
    click("跳过待绑定设备")
    expect(field).to_be_visible()
    assert len(provider_requests) == count and positions() == before and not commands
    assert "fixture-do-not-keep" not in storage()
    print(
        "Legacy JSON, ordinary import, scan selection, suggested position, skip and undo passed"
    )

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
    expect(tile).to_have_count(1)
    expect(page.locator('[data-material="mijia_desk_lamp"]')).to_have_count(0)
    expect(page.locator('[data-material^="mijia_sensor"]')).to_have_count(0)
    expect(page.locator('[data-material="desk_lamp"]')).to_have_count(1)
    tile.scroll_into_view_if_needed()
    page.screenshot(path=".cache/check-materials.png")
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
        page.get_by_text(re.compile("这台设备已关联「书房 · 次卧温湿度计」"))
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
        expect(card).to_contain_text("客厅 · 米家智能台灯")
        click("打开设备绑定")
        qr.click()
        expect(devices).to_be_visible()
        devices.get_by_text("模拟小台灯", exact=True).click()
        target = "更新同一设备的授权" if index else "绑定到"
        expect(
            page.get_by_text(target + "「客厅 · 米家智能台灯」", exact=True)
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

    # The existing lamp keeps its grant. A fresh drag of the generic material
    # must resolve to a second, independently identified lamp at the drop point.
    click("关闭管家对话框")
    expect(chat).to_have_count(0)
    if not tile.is_visible():
        page.get_by_role("button", name="切换左侧栏", exact=True).click()
    expect(tile).to_be_visible()
    page.get_by_role("button", name="适配全览", exact=True).click()
    tile.scroll_into_view_if_needed()
    previous = page.request.get("/api/items").json()
    old_lamp = next(i for i in previous if i["name"] == "米家智能台灯")
    old_device = old_lamp["attrs"]["binding"]["deviceId"]
    chat_count = len(sent)
    writes = []

    def observe_placement(request):
        if request.method == "POST":
            for suffix in ("/api/items", "/api/mijia/placements", "/mijia/bind"):
                if request.url.endswith(suffix):
                    writes.append(suffix)

    page.on("request", observe_placement)
    start = tile.bounding_box()
    stage = page.locator(
        '[data-agent-canvas="editor"] .konvajs-content'
    ).first.bounding_box()
    page.mouse.move(start["x"] + start["width"] / 2, start["y"] + start["height"] / 2)
    page.mouse.down()
    page.mouse.move(
        stage["x"] + stage["width"] * 0.33,
        stage["y"] + stage["height"] * 0.68,
        steps=12,
    )
    page.mouse.up()
    expect(qr).to_be_visible()
    qr.click()
    devices.get_by_text("拖入测试台灯", exact=True).click()
    expect(dialog.get_by_text(re.compile("预定位置.*次卧"))).to_be_visible()
    dialog.get_by_role("button", name="调整名称或位置", exact=True).click()
    draft = page.get_by_role("dialog", name="放置米家智能台灯", exact=True)
    expect(draft).to_be_visible()
    point = tuple(
        float(draft.get_by_label(k).input_value()) for k in ("横向 X", "纵向 Y")
    )
    assert 0 < point[0] < 460 and 460 < point[1] < 820
    lamp_name = "次卧阅读灯"
    draft.get_by_label("名称", exact=True).fill(lamp_name)
    draft.get_by_role("button", name="使用这个位置", exact=True).click()
    expect(dialog.get_by_text(lamp_name, exact=True)).to_be_visible()
    assert not writes and positions() == after
    with page.expect_response("**/api/mijia/placements") as placed:
        dialog.get_by_role("button", name="确认绑定并测试", exact=True).click()
    assert placed.value.status == 201
    payload = placed.value.request.post_data_json
    assert set(payload) <= {"sessionId", "deviceId", "name", "x", "y", "rotation"}
    assert (payload["x"], payload["y"]) == point
    result = placed.value.json()
    lamp = result["item"]
    assert lamp["typeKey"] == "mijia_desk_lamp" and lamp["name"] == lamp_name
    assert lamp["id"] != old_lamp["id"] and (lamp["x"], lamp["y"]) == point
    assert result["binding"]["deviceId"] == payload["deviceId"] != old_device
    expect(dialog).not_to_be_visible()
    details = page.get_by_role("tabpanel", name="设备详情", exact=True)
    expect(details.locator("#active-item-title")).to_have_text(lamp_name)
    expect(details.get_by_text("米家智能台灯", exact=True)).to_be_visible()
    expect(details.get_by_text("已绑定", exact=True)).to_be_visible()
    expect(details.get_by_role("button", name="编辑绑定", exact=True)).to_be_visible()
    selected = page.get_by_role(
        "button", name=f"次卧 {lamp_name} 选择并编辑", exact=True
    )
    expect(selected).to_have_attribute("aria-pressed", "true")
    expect(tile).to_be_visible()
    expect(page.locator('[data-material^="mijia"]')).to_have_count(1)
    expect(page.locator('[data-material="desk_lamp"]')).to_have_count(1)
    saved = {i["id"]: i for i in page.request.get("/api/items").json()}
    assert set(saved) == {i["id"] for i in previous} | {lamp["id"]}
    assert saved[old_lamp["id"]]["attrs"]["binding"]["deviceId"] == old_device
    assert saved[lamp["id"]]["attrs"]["binding"]["deviceId"] == payload["deviceId"]
    assert positions() == {**after, lamp_name: point}
    assert (
        writes == ["/api/mijia/placements"] and not commands and len(sent) == chat_count
    )
    assert (
        payload["deviceId"] not in storage() and payload["sessionId"] not in storage()
    )
    page.screenshot(
        path=".cache/check-material-lamp.png",
        mask=[details.get_by_text(re.compile("设备尾号"))],
    )
    print(
        "Manual drag, one confirmed scan, separate bound lamp and unchanged material palette passed"
    )


if __name__ == "__main__":
    fixture = json.load(sys.stdin)
    flow = fixture.pop("flow", "household")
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
            if flow == "long":
                from check_conversation_context import long_conversation
                long_conversation(page)
            elif flow == "daypart":
                from check_conversation_context import daypart_edits
                daypart_edits(page)
            elif flow == "edits":
                from check_conversation_context import draft_edits
                draft_edits(page)
            elif flow == "yield":
                from check_conversation_context import yield_recovery
                yield_recovery(page)
            elif flow == "continuity":
                from check_conversation_context import continuity
                continuity(page)
            else:
                household_chat(page)
        except Exception:
            page.screenshot(path=".cache/household-chat-failure.png")
            raise
        finally:
            browser.close()
