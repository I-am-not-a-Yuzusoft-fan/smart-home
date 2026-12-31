"""Loopback end-to-end checks with an in-process model transport. No live keys."""
import json
import os
import re
import sys
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from check_agent import open_chat, chat_window


def run(page):
    def click(label):
        chat.get_by_role("button", name=label, exact=True).click()

    def submit():
        with page.expect_response("**/api/agent/infer") as response:
            click("确认外发")
        assert response.value.status == 200, response.value.status
        return response.value

    page.get_by_role("button", name="模型密钥", exact=True).click()
    bot = page.get_by_role("dialog", name="模型密钥")
    expect(bot.locator('input[type="password"]')).to_have_count(3)
    expect(bot.get_by_role("combobox")).to_have_count(0)
    expect(bot.get_by_role("checkbox")).to_have_count(0)
    expect(bot.get_by_text("使用服务端配置")).to_be_visible()
    page.screenshot(path=".cache/chat-keys.png")
    page.keyboard.press("Escape")
    chat = chat_window(page)
    providers = chat.get_by_role("combobox", name="服务商")
    models = chat.get_by_role("combobox", name="模型版本")
    toggle = chat.get_by_role("switch", name="全程 AI")
    expect(toggle).not_to_be_checked()
    for name, model in (("openai", "gpt-4.1-mini"), ("gemini", "gemini-3.1-flash-lite"), ("deepseek", "deepseek-flash")):
        providers.select_option(name)
        expect(models).to_have_value(model)
    toggle.click()
    expect(chat.get_by_text(re.compile("请先在右上角 Bot"))).to_be_visible()
    click("取消")
    providers.select_option("openai")
    models.select_option("gpt-4.1")
    toggle.click()
    expect(chat.get_by_label("允许发送可见设备")).not_to_be_checked()
    page.screenshot(path=".cache/chat-consent.png")
    click("开启全程 AI")
    expect(toggle).to_be_checked()
    expect(chat.get_by_role("button", name="外发预览")).to_have_count(0)
    def send_direct(message, status=200, model="gpt-4.1"):
        chat.get_by_label("输入管家指令").fill(message)
        with page.expect_response("**/api/butler/parse") as response:
            click("发送指令")
        payload = response.value.request.post_data_json
        assert response.value.status == status and payload["direct"] and not payload["forceFallback"]
        assert not payload["shareDevices"] and payload["expectedModel"] == model
        return payload["history"]
    assert not send_direct("打开客厅主灯")
    assert send_direct("继续上一条建议")[0]["assistant"] == "读书时听轻音乐。"
    expect(chat.get_by_text("读书时可以搭配雨声。", exact=True)).to_be_visible()
    page.screenshot(path=".cache/chat-full.png")
    send_direct("模拟不可用", 502)
    expect(chat.get_by_text(re.compile("模型请求失败"))).to_be_visible()
    expect(chat.get_by_text(re.compile("本次自动回退"))).to_have_count(0)
    models.select_option("gpt-4.1-mini")
    click("开启全程 AI")
    assert not send_direct("新会话", model="gpt-4.1-mini")
    for mode in ("Dot", "Agent"):
        chat = open_chat(page, mode)
        expect(toggle).to_be_checked()
        chat.get_by_label(mode + " 指令").fill("讨论一下阅读方案")
        with page.expect_response("**/api/agent/infer") as response:
            click("发送指令")
        task = response.value.request.post_data_json
        assert response.value.ok and task["model"] == "gpt-4.1-mini" and not task["memory"] and not task["inventory"]
        assert task["mode"] == mode.lower() and not task["history"]
        expect(chat.get_by_text(re.compile("已收到问题"))).to_be_visible()
    def positions():
        return sorted(i["x"] for i in page.request.get("/api/items").json())

    def edit(message):
        chat.get_by_label("Agent 指令").fill(message)
        with page.expect_response("**/api/agent/plan") as write:
            click("发送指令")
        assert write.value.ok, write.value.text()
        expect(chat.get_by_role("button", name="撤回上一步")).to_be_enabled()
        expect(chat.get_by_label("Agent 指令")).to_be_enabled()
        expect(chat.get_by_role("button", name=re.compile("^确认(移动|导入)"))).to_have_count(0)
        expect(page.locator("[data-agent-review],[data-preview-count],[data-move-count]")).to_have_count(0)

    def undo(message):
        chat.get_by_label("Agent 指令").fill(message)
        with page.expect_response("**/api/plan/history") as write:
            click("发送指令")
        assert write.value.status == 204, write.value.text()
        assert write.value.request.headers.get("x-agent-undo") == "1"
        expect(chat.get_by_label("Agent 指令")).to_be_enabled()

    with page.expect_response("**/api/agent/infer") as ai:
        edit("画个有茶几的客厅，5米乘4米，灯放在茶几上")
    assert ai.value.ok and not ai.value.request.post_data_json["draft"]["walls"]
    assert "canvas" not in ai.value.request.post_data_json and positions() == [210, 210]
    assert len(page.request.get("/api/plan").json()["walls"]) == 4
    canvas = page.locator("main[data-agent-canvas=editor]")
    expect(canvas).to_be_visible()
    stage = canvas.locator(".konvajs-content")
    box = stage.bounding_box()
    scale = min((box["width"]-240)/500, (box["height"]-240)/400)
    # Click the overlapping lamp in the real Konva stage. The selector can reach the table behind it.
    page.mouse.click(box["x"]+box["width"]/2-40*scale, box["y"]+box["height"]/2-20*scale)
    expect(chat.get_by_label("选中物品详情")).to_contain_text("客厅")
    chat.get_by_label("画布物品").select_option(label="茶几 · 客厅")
    expect(chat.get_by_label("选中物品详情")).to_contain_text("茶几")
    page.screenshot(path=".cache/chat-room.png")
    toggle.click()
    toggle.click()
    expect(chat.get_by_label("共享当前编辑户型")).not_to_be_checked()
    chat.get_by_label("共享当前编辑户型").check()
    click("开启全程 AI")
    with page.expect_response("**/api/agent/infer") as moved:
        edit("已有茶几向右挪20厘米")
    task = moved.value.request.post_data_json
    assert not task["inventory"] and "draft" not in task
    view = task["canvas"]
    assert len(view["walls"]) == 4 and view["rooms"][0]["name"] == "客厅"
    assert [i["name"] for i in view["items"] if i.get("selected")] == ["茶几"]
    assert all("id" not in i and "attrs" not in i for i in view["items"])
    assert positions() == [230, 230]
    page.screenshot(path=".cache/chat-move.png")
    undo("这个画的不对")
    assert positions() == [210, 210]
    undo("撤回上一步")
    assert not page.request.get("/api/plan").json()["walls"] and not positions()
    toggle.click()
    expect(toggle).not_to_be_checked()
    image = Path("frontend/public/underlays/samples/synthetic/one-bed-45.png")
    chat.get_by_label("选择模型识图文件").set_input_files(image)
    expect(chat.get_by_label("附上这张户型缩略图")).not_to_be_checked()
    click("返回编辑")
    assert not positions()
    chat.get_by_label("选择模型识图文件").set_input_files(image)
    chat.get_by_label("附上这张户型缩略图").check()
    with page.expect_response("**/api/agent/plan") as vision:
        response = submit()
    assert response.request.post_data_json["imageConsent"] and vision.value.ok
    expect(chat.get_by_label("Agent 指令")).to_be_enabled()
    assert positions() == [210, 210]
    undo("这次画错了")
    assert not positions()
    page.set_viewport_size({"width": 390, "height": 844})
    click("Dot")
    chat.get_by_label("Dot 指令").fill("出门前记得带钥匙，每天八点半叫我")
    click("模型外发预览")
    send = chat.get_by_role("button", name="确认外发")
    expect(send).to_be_enabled()
    bounds = send.bounding_box()
    assert bounds["x"] >= 0 and bounds["width"] + bounds["x"] <= 390 and bounds["height"] + bounds["y"] <= 844
    response = submit()
    assert not response.request.post_data_json["memory"]
    expect(chat.get_by_text("每天 08:30 · 带上钥匙")).to_be_visible()
    current = page.request.get("/api/agent", headers=agent_headers)
    assert current.ok and not current.json().get("entries")
    click("确认保存")
    expect(chat.get_by_text(re.compile("已保存 每天 08:30"))).to_be_visible()
    page.reload()
    chat = open_chat(page, "Dot")
    click("私人记忆")
    expect(chat.get_by_text(re.compile("带上钥匙")).first).to_be_visible()
    page.reload()
    chat = open_chat(page, "Agent")
    expect(toggle).not_to_be_checked()
    edit("画一个20平方米的客厅，茶几上放台灯")
    before = positions()
    assert len(before)==2
    chat.get_by_label("画布物品").select_option(label="茶几 · 客厅")
    edit("把它往右移动30厘米")
    assert positions()==[x+30 for x in before]
    bounds = chat.get_by_label("Agent 指令").bounding_box()
    assert bounds["y"] + bounds["height"] <= 844
    page.screenshot(path=".cache/chat-mobile-edit.png")
    undo("移错了")
    assert positions()==before
    chat.get_by_label("Agent 指令").fill("新建一个3米乘4米的书房，书桌上放台灯")
    click("发送指令")
    expect(chat.get_by_text(re.compile("已有户型不会被替换"))).to_be_visible()
    assert positions()==before
    # Reload never reuses the previous page's undo authority.
    page.reload()
    chat=open_chat(page, "Agent")
    chat.get_by_label("Agent 指令").fill("这个画得不对")
    click("发送指令")
    expect(chat.get_by_text(re.compile("本页没有可撤回"))).to_be_visible()
    assert positions()==before
    print("direct model, live geometry consent, real canvas hit, local and model moves, chained undo, Dot and existing plan protection passed")


if __name__ == "__main__":
    fixture = json.load(sys.stdin)
    origin = fixture["url"]
    assert re.fullmatch(r"http://127\.0\.0\.1:[0-9]+", origin)
    agent_headers = {}
    with sync_playwright() as p:
        browser = p.chromium.launch(channel=os.environ.get("AGENT_BROWSER_CHANNEL", "msedge" if os.name == "nt" else None))
        ctx = browser.new_context(base_url=origin, viewport={"width": 1366, "height": 860})
        ctx.add_cookies([fixture])
        page = ctx.new_page()
        page.set_default_timeout(6000)
        page.route("**/*", lambda r: r.continue_() if r.request.url.startswith(origin + "/") else r.abort())
        page.on("request", lambda req: agent_headers.update({k: v for k, v in req.headers.items() if k.startswith("x-agent-")}) if req.url.endswith("/api/agent") else None)
        page.goto(origin)
        try:
            run(page)
        except Exception:
            page.screenshot(path=".cache/inference-failure.png")
            raise
        finally:
            browser.close()
