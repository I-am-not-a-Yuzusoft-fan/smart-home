"""Via TestAgentBrowser only. Two ephemeral local simulator households."""

import json
import os
import re
import sys
from pathlib import Path
from time import monotonic

from playwright.sync_api import expect, sync_playwright


def run(browser, fixture, task):
    origin = fixture["url"]
    if not re.fullmatch(r"http://127\.0\.0\.1:[0-9]+", origin):
        raise ValueError("only a loopback test fixture is supported")
    context = browser.new_context(base_url=origin, viewport={"width": 1366, "height": 840})
    context.add_cookies([fixture])
    page = context.new_page()
    page.set_default_timeout(5500)
    errors, writes, ticks = [], [], []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("request", lambda r: writes.append(r) if r.method not in ("GET", "HEAD") else None)
    page.on("request", lambda r: ticks.append(r) if r.url.endswith("/api/agent/tick") else None)
    page.route("**/*", lambda route: route.continue_() if route.request.url.startswith(origin + "/") else route.abort())
    try:
        with page.expect_response("**/api/agent/tick") as initial:
            page.goto(origin)
        assert initial.value.status == 200
        panel = page.get_by_role("dialog", name=re.compile("Agent 助手"))
        with page.expect_response("**/api/agent") as dashboard:
            page.get_by_role("button", name="Agent 助手").click()
        assert dashboard.value.status == 200
        panel.get_by_role("checkbox", name="启用 Agent 模式").check()
        print("initial tick requests", len(ticks))
        assert len(ticks) == 1, "An initial tick or opening the Agent panel triggered extra polls"
        task(page, panel, writes)
        assert not errors, errors
        print(task.__name__, "passed")
    except Exception:
        print("UI", page.locator("body").inner_text()[-800:])
        Path(".cache").mkdir(exist_ok=True)
        page.screenshot(path=".cache/agent-" + task.__name__ + ".png")
        raise
    finally:
        context.close()


def trace(page, panel, writes):
    def button(name):
        return panel.get_by_role("button", name=name, exact=True)

    panel.get_by_role("checkbox", name=re.compile("读取物品与状态")).check()
    panel.get_by_role("checkbox", name=re.compile("识图建户")).check()
    button("保存授权").click()
    button("识图建户").click()
    selector = panel.get_by_label("体验示例")
    root = Path("frontend/public/underlays/samples/synthetic")
    plans = json.loads((root / "index.json").read_text(encoding="utf-8"))["plans"]
    # The worker must read the pixels. Filenames and labels are not passed in.
    samples = [
        ("one-bed-45", 7, 4, 5, 660, 700),
        ("two-bed-78", 8, 4, 6, 960, 820),
        ("three-bed-110", 10, 6, 9, 1140, 960),
        ("l-shape-88", 9, 4, 6, 900, 820),
        ("duplex-96", 12, 4, 13, 1400, 700),
        ("office-180", 9, 5, 5, 1400, 900),
    ]
    for name, walls, doors, windows, width, height in samples:
        start = monotonic()
        selector.select_option(value="/underlays/samples/synthetic/" + name + ".png")
        expect(panel.get_by_text(f"{walls} 面墙 · {doors} 扇门 · {windows} 扇窗")).to_be_visible()
        elapsed = int((monotonic() - start) * 1000)
        k = next(p["cm_per_px"] for p in plans if p["file"] == name + ".png")
        lines = panel.locator('svg[aria-label="自动描图预览"] g > line:first-child').evaluate_all(
            "(els) => els.map(e => ['x1','y1','x2','y2'].map(k => Number(e.getAttribute(k))))"
        )
        w, h = (round((max(line[i+2] for line in lines) - min(line[i] for line in lines)) * k) for i in [0, 1])
        assert abs(w-width) <= 1 and abs(h-height) <= 1, (name, w, h)
        if name == "l-shape-88":
            expect(panel.get_by_text(re.compile("悬空端点"))).to_be_visible()
            expect(panel.locator('svg [data-review="loose"]').first).to_be_visible()
            panel.get_by_role("button", name=re.compile("端点未连接")).first.click()
            expect(panel.get_by_label("选择墙体")).to_have_value("5")
            panel.get_by_label("选择墙体").select_option(index=5)
            panel.get_by_label("起点 Y").fill(str(round(lines[1][1] * k)))
            expect(panel.locator('svg [data-review="loose"]')).to_have_count(0)
        if name == "duplex-96":
            panel.get_by_role("button", name=re.compile("仅保留第 1 组")).click()
            expect(panel.get_by_text(re.compile("多组独立墙体"))).to_have_count(0)
        with page.expect_response("**/api/agent/plan/preview") as response:
            button("发送几何数据校验").click()
        assert response.value.status == 200, (name, response.value.json())
        preview = response.value.json()
        expect(panel.get_by_text(f"新增 {preview['segments']} 段墙体、{preview['doors']} 扇门、{preview['windows']} 扇窗。墙体按交点切分。")).to_be_visible()
        expect(panel.get_by_text(re.compile("修改已有对象 0，删除 0"))).to_be_visible()
        if name != "duplex-96":
            assert preview["doors"] == doors and preview["windows"] == windows
        print(name, walls, doors, windows, w, h, preview["rooms"], preview["area"], elapsed, "ms")
        with page.expect_response("**/api/agent/preview") as cancelled:
            button("取消").click()
        assert cancelled.value.status == 200 and cancelled.value.request.method == "DELETE"
        assert not page.request.get("/api/plan").json()["walls"]

    # Upload the actual PNG from disk, choose two reference points and calibrate.
    p = plans[0]
    writes.clear()
    panel.get_by_label("选择户型图片").set_input_files(
        {"name": "not-an-image.png", "mimeType": "image/png", "buffer": b"simulated plain text"}
    )
    expect(panel.get_by_text("请选用清晰的 PNG 或 JPEG 户型图。")).to_be_visible()
    panel.get_by_label("选择户型图片").set_input_files(root / p["file"])
    image = panel.get_by_role("img", name="点击图上两点校准")
    box = image.bounding_box()
    for pt in ["p1_px", "p2_px"]:
        x, y = p["calibration"][pt]
        image.click(position={"x": x * box["width"] / p["width_px"], "y": y * box["height"] / p["height_px"]})
    panel.get_by_label("实际距离（厘米）").fill(str(p["calibration"]["length_cm"]))
    # The source is retained only for undo. Covering the drawing must remove
    # its ink both from the actual canvas pixels and the worker's candidates.
    canvas = panel.locator("canvas")

    def dark_pixels():
        return canvas.evaluate("""el => {
            const data = el.getContext('2d').getImageData(0, 0, el.width, el.height).data;
            let n = 0;
            for (let i = 0; i < data.length; i += 4) if (data[i] < 100 && data[i+3] > 0) n++;
            return n;
        }""")

    def mask(x1, y1, x2, y2):
        button("遮盖地址或无关区域").click()
        select = panel.get_by_role("img", name="点选遮盖区的两个对角")
        bbox = select.bounding_box()
        for x, y in [(x1, y1), (x2, y2)]:
            select.click(position={"x": x * bbox["width"], "y": y * bbox["height"]})
        expect(image).to_be_visible()

    before = dark_pixels()
    assert before > 2000
    button("遮盖地址或无关区域").click()
    select = panel.get_by_role("img", name="点选遮盖区的两个对角")
    for key in ["End", "Enter", "Home", "Enter"]:
        select.press(key)
    expect(image).to_be_visible()
    blank = dark_pixels()
    assert blank == 0, (blank, before)
    button("开始自动描图").click()
    expect(panel.get_by_text("0 面墙 · 0 扇门 · 0 扇窗")).to_be_visible()
    expect(button("发送几何数据校验")).to_have_count(0)
    assert dark_pixels() == blank
    button("重新定标或遮盖").click()
    button("撤销上次遮盖").click()
    expect(panel.get_by_text("已遮盖 0 / 16 处")).to_be_visible()
    assert dark_pixels() == before
    # Obscure the small caption in the lower-right margin, leaving the
    # drawing intact. Test pointer selection separately from the keyboard.
    mask(0.75, 0.94, 0.995, 0.995)
    expect(panel.get_by_text(re.compile("识别与叠图仅使用遮盖版"))).to_be_visible()
    masked = dark_pixels()
    assert 0 < masked < before, (masked, before)
    button("开始自动描图").click()
    expect(panel.get_by_text("7 面墙 · 4 扇门 · 5 扇窗")).to_be_visible()
    assert dark_pixels() == masked
    print("masked canvas", before, blank, masked, "dark pixels, zero candidates under full mask")
    panel.get_by_label("厚度").fill("0")
    expect(panel.get_by_text(re.compile("厚度超出范围"))).to_be_visible()
    panel.get_by_label("厚度").fill("20")
    expect(button("发送几何数据校验")).to_be_enabled()
    page.screenshot(path=".cache/agent-trace-desktop.png")
    page.set_viewport_size({"width": 390, "height": 844})
    # A foreground session recheck for the same account should keep this draft.
    with page.expect_response("**/api/auth/me"), page.expect_response("**/api/agent/tick") as resumed:
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
    assert resumed.value.status == 200
    expect(panel.get_by_role("img", name="自动描图预览")).to_be_visible()
    page.screenshot(path=".cache/agent-trace-mobile.png")
    assert panel.evaluate("(el) => el.scrollWidth <= el.clientWidth")
    page.set_viewport_size({"width": 1366, "height": 840})
    assert not writes, "A file selection or local correction sent a write request"
    button("发送几何数据校验").click()
    expect(button("确认绘制到空户型")).to_be_enabled()
    assert set(writes[-1].post_data_json.keys()) == {"walls", "version"}
    assert all(set(w.keys()) == {"ax", "ay", "bx", "by", "thickness", "openings"}
               and all(set(o.keys()) == {"kind", "width", "offset"} for o in w["openings"])
               for w in writes[-1].post_data_json["walls"])
    assert not page.request.get("/api/plan").json()["walls"]
    button("确认绘制到空户型").click()
    expect(panel).to_have_count(0)
    assert page.request.get("/api/plan").json()["walls"]
    with page.expect_response("**/api/plan/history") as response:
        page.keyboard.press("Control+z")
    assert response.value.status == 204
    assert not page.request.get("/api/plan").json()["walls"]


def memory(page, panel, writes):
    def click(name):
        panel.get_by_role("button", name=name, exact=True).click()

    for tool in ["读取物品与状态", "私人记忆", "从我的操作学习", "每日提醒", "模拟灯光建议"]:
        panel.get_by_role("checkbox", name=re.compile(tool)).check()
    click("保存授权")
    click("物品记忆")
    panel.get_by_label("搜索房间、物品或备注").fill("沙发在哪里")
    panel.get_by_role("button", name=re.compile("窗边沙发")).click()
    expect(panel.get_by_text(re.compile("X 345.5，Y 280"))).to_be_visible()
    panel.get_by_label("私人备注").fill("擦拭扶手")
    click("保存记忆")
    expect(panel.get_by_text("已保存，仅本人可见。")).to_be_visible()
    page.reload()
    page.get_by_role("button", name="Agent 助手").click()
    panel.get_by_role("button", name=re.compile("窗边沙发")).click()
    expect(panel.get_by_label("私人备注")).to_have_value("擦拭扶手")
    panel.get_by_label("搜索房间、物品或备注").fill("阅读灯过去半小时开了几次")
    expect(panel.get_by_role("button", name=re.compile("阅读灯"))).to_be_visible()
    expect(panel.get_by_text(re.compile("本人成功指令"))).to_be_visible()
    expect(panel.get_by_text(re.compile("住宅时间 · .* 至 .*Asia/Shanghai"))).to_be_visible()
    expect(panel.get_by_text(re.compile("本时段没有有效开关记录"))).to_be_visible()
    expect(panel.get_by_text(re.compile("关转开 0 次"))).to_have_count(0)
    expect(panel.get_by_text(re.compile("无温度读数"))).to_be_visible()
    page.screenshot(path=".cache/agent-inventory.png")
    house_time = re.search(r"\d\d:\d\d", panel.inner_text()).group()
    panel.get_by_label("每日提醒时间").fill(house_time)
    panel.get_by_label("模拟灯光建议").select_option("true")
    click("保存记忆")
    panel.get_by_role("button", name=re.compile("今日提醒 1")).click()
    start = monotonic()
    click("预览影响")
    expect(panel.get_by_text("关闭 → 开启")).to_be_visible()
    print("light preview", int((monotonic() - start) * 1000), "ms")
    assert not any(w.url.endswith("/confirm") for w in writes)
    with page.expect_response("**/api/agent/preview") as cancelled:
        click("取消")
    assert cancelled.value.status == 200 and cancelled.value.request.method == "DELETE"
    click("预览影响")
    start = monotonic()
    click("确认开启这盏灯")
    expect(panel.get_by_text("已处于建议状态，无需操作。")).to_be_visible()
    print("light confirmation", int((monotonic() - start) * 1000), "ms")
    assert sum(w.url.endswith("/confirm") for w in writes) == 1
    click("今天完成")
    expect(panel.get_by_text("今天已完成", exact=True)).to_be_visible()
    click("权限")
    page.set_viewport_size({"width": 390, "height": 844})
    page.screenshot(path=".cache/agent-permissions-mobile.png")
    assert panel.evaluate("(el) => el.scrollWidth <= el.clientWidth")
    click("停用并清除全部")
    click("确认清除全部")
    expect(panel.get_by_role("checkbox", name="启用 Agent 模式")).not_to_be_checked()


if __name__ == "__main__":
    fixtures = json.load(sys.stdin)
    with sync_playwright() as p:
        channel = os.environ.get("AGENT_BROWSER_CHANNEL", "msedge" if os.name == "nt" else None)
        browser = p.chromium.launch(channel=channel, headless=True)
        try:
            run(browser, fixtures[0], trace)
            run(browser, fixtures[1], memory)
        finally:
            browser.close()
