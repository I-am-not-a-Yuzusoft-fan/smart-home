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
    chat.get_by_label("Agent 指令").fill("画个有茶几的客厅，5米乘4米，灯放在茶几上")
    with page.expect_response("**/api/agent/infer") as ai:
        click("发送指令")
    assert ai.value.ok and not ai.value.request.post_data_json["draft"]["walls"]
    expect(chat.get_by_text("小灯放在茶几上")).to_be_visible()
    expect(chat.get_by_text("房间名称 · 客厅")).to_be_visible()
    expect(page.locator("main[data-agent-canvas=preview]")).to_have_attribute("data-preview-count", "2")
    chat.get_by_label("修改成图的要求").fill("茶几右移30厘米")
    with page.expect_response("**/api/agent/infer") as moved:
        click("让 AI 调整")
    objects = moved.value.json()["draft"]["items"]
    assert [i["x"] for i in objects] == [240, 240]
    expect(chat.get_by_role("button", name="确认移动")).to_be_visible()
    expect(page.locator("main[data-agent-canvas=preview]")).to_have_attribute("data-move-count", "2")
    page.screenshot(path=".cache/chat-draft-move.png")
    assert not page.request.get("/api/items").json()
    click("确认移动")
    expect(chat.get_by_text(re.compile("茶几位置已调整"))).to_be_visible()
    expect(chat.get_by_text("小灯放在茶几上")).to_be_visible()
    page.screenshot(path=".cache/chat-room.png")
    assert not page.request.get("/api/plan").json()["walls"]
    click("取消")
    toggle.click()
    expect(toggle).not_to_be_checked()
    image = Path("frontend/public/underlays/samples/synthetic/one-bed-45.png")
    bundle = os.environ.get("AGENT_FIXTURE_DIR")
    files = [Path(bundle) / "绿版描图测试-白底线稿.png", Path(bundle) / "网页导入-25件物品.json"] if bundle else [image]
    chat.get_by_label("添加图纸或 JSON").set_input_files(files)
    expect(chat.get_by_role("button", name="确认导入")).to_be_visible()
    canvas = page.locator('main[data-agent-canvas=preview]')
    expect(canvas).to_be_visible()
    click("模型外发预览")
    expect(chat.get_by_label("附上这张户型缩略图")).not_to_be_checked()
    click("返回编辑")
    click("模型外发预览")
    chat.get_by_label("附上这张户型缩略图").check()
    response = submit()
    assert response.request.post_data_json["imageConsent"]
    expect(chat.get_by_text(re.compile("已经核对缩略图"))).to_be_visible()
    expect(canvas).to_be_visible()
    if bundle:
        chat.get_by_label("修改成图的要求").fill("调整桌子")
        click("模型外发预览")
        expect(chat.get_by_label("附上这张户型缩略图")).not_to_be_checked()
        second = submit()
        assert "image" not in second.request.post_data_json and second.json()["draft"]["items"][0]["x"] == 150
        click("确认移动")
        expect(chat.get_by_text(re.compile("桌子调整完毕"))).to_be_visible()
        expect(canvas).to_have_attribute("data-preview-count", "25")
    click("取消")
    expect(canvas).to_have_count(0)
    assert not page.request.get("/api/plan").json()["walls"] and not page.request.get("/api/items").json()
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
    chat.get_by_label("Agent 指令").fill("画一个20平方米的客厅，茶几上放台灯")
    click("发送指令")
    expect(chat.get_by_text("台灯放在茶几上")).to_be_visible()
    chat.get_by_label("修改成图的要求").fill("茶几向左移30厘米")
    click("预览移动")
    expect(chat.get_by_role("button", name="确认导入")).to_have_count(0)
    click("取消移动")
    expect(chat.get_by_text(re.compile("已取消本次移动"))).to_be_visible()
    with page.expect_response("**/api/agent/plan") as written:
        click("确认导入")
    assert written.value.ok
    page.reload()
    chat = open_chat(page, "Agent")
    chat.get_by_label("Agent 指令").fill("新建一个3米乘4米的书房，书桌上放台灯")
    click("发送指令")
    expect(chat.get_by_text("独立草稿 · 仅预览")).to_be_visible()
    expect(chat.get_by_role("button", name="确认导入")).to_have_count(0)
    with page.expect_download() as file:
        click("下载草稿 JSON")
    standalone = json.loads(file.value.path().read_text(encoding="utf8"))
    assert standalone["rooms"][0]["name"] == "书房" and len(standalone["items"]) == 2
    assert "token" not in standalone and standalone["walls"][0]["bx"] == 300
    click("取消")
    assert len(page.request.get("/api/items").json()) == 2
    assert any(r.get("name") == "客厅" for r in page.request.get("/api/plan").json()["rooms"])
    def positions():
        return [i["x"] for i in page.request.get("/api/items").json()]
    assert positions() == [250, 250]
    for commit in (False, True):
        chat.get_by_label("Agent 指令").fill("把茶几向右移动 60 厘米")
        click("发送指令")
        expect(chat.get_by_role("button", name="确认移动")).to_be_visible()
        expect(canvas).to_have_attribute("data-move-count", "2")
        assert positions() == [250, 250]
        page.screenshot(path=".cache/chat-move-mobile.png")
        if commit:
            with page.expect_response("**/api/agent/plan") as moved:
                click("确认移动")
            assert moved.value.ok and positions() == [310, 310]
        else:
            click("取消移动")
            expect(canvas).to_have_count(0)
            assert positions() == [250, 250]
    page.set_viewport_size({"width": 1366, "height": 860})
    page.reload()
    chat = open_chat(page, "Agent")
    toggle.click()
    chat.get_by_label("允许发送可见设备").check()
    click("开启全程 AI")
    chat.get_by_label("Agent 指令").fill("已有茶几向右挪20厘米")
    with page.expect_response("**/api/agent/infer") as move_task:
        click("发送指令")
    assert move_task.value.ok and move_task.value.json()["tool"] == "move"
    expect(canvas).to_have_attribute("data-move-count", "2")
    page.screenshot(path=".cache/chat-move.png")
    assert positions() == [310, 310]
    click("取消移动")
    print("direct chat, isolated history, vision, Dot reminder, drawing, download, move preview, cancellation, confirmation and existing plan protection passed")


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
