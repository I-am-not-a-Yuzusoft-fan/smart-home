"""Loopback end-to-end checks with an in-process model transport. No live keys."""
import json
import os
import re
import sys
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from check_agent import open_chat


def run(page):
    def click(label):
        chat.get_by_role("button", name=label, exact=True).click()

    def submit():
        with page.expect_response("**/api/agent/infer") as response:
            click("确认外发")
        assert response.value.status == 200, response.value.status
        return response.value

    page.get_by_role("button", name="Agent 助手").click()
    bot = page.get_by_role("dialog", name=re.compile("Agent 助手"))
    bot.get_by_role("button", name="模型设置").click()
    expect(bot.get_by_text(re.compile("正在使用 OpenAI"))).to_be_visible()
    for name, model in (("openai", "gpt-4.1-mini"), ("gemini", "gemini-3.1-flash-lite"), ("deepseek", "deepseek-flash")):
        bot.get_by_label("供应商").select_option(name)
        expect(bot.get_by_role("combobox", name="模型", exact=True)).to_have_value(model)
    page.keyboard.press("Escape")
    chat = open_chat(page, "Agent")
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
    print("model selection, opt-in vision, revision, preview, cancellation, personal reminder and reload passed")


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
