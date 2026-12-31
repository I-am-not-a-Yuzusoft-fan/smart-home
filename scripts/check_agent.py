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
            permissions(page)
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


def chat_window(page):
    win = page.get_by_role("dialog", name="智能管家对话")
    if not win.is_visible():
        page.get_by_role("button", name="打开智能管家").click()
    return win


def permissions(page):
    chat_window(page).get_by_role("button", name="工具权限", exact=True).click()


def open_chat(page, mode):
    win = chat_window(page)
    win.get_by_role("button", name=mode, exact=True).click()
    expect(win.get_by_label(mode + " 指令")).to_be_visible()
    expect(win.get_by_role("button", name="保存授权")).to_have_count(0)
    return win


def enter_chat(page, panel, mode):
    expect(panel.get_by_text("授权已更新。")).to_be_visible()
    expect(panel.locator('input[type="file"]')).to_have_count(0)
    expect(panel.get_by_role("button", name="今日提醒")).to_have_count(0)
    page.screenshot(path=".cache/dot-permissions.png")
    page.keyboard.press("Escape")
    expect(panel).to_have_count(0)
    return open_chat(page, mode)


def trace(page, panel, writes):
    def button(name):
        return panel.get_by_role("button", name=name, exact=True)

    panel.get_by_role("checkbox", name=re.compile("^读取物品与状态")).check()
    panel.get_by_role("checkbox", name=re.compile("识图建户")).check()
    panel.get_by_role("checkbox", name=re.compile("导入房间与物品")).check()
    button("保存授权").click()
    panel = enter_chat(page, panel, "Agent")
    page.screenshot(path=".cache/dot-agent-chat.png")
    button("精细描图").click()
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
        strokes = panel.locator('svg[aria-label="自动描图预览"] g > line:first-child')
        expect(strokes).to_have_count(walls)
        # Read a single mounted SVG. Switching samples can replace the entire
        # drawing between the visibility assertion and a non-waiting evaluate_all.
        lines = strokes.first.evaluate(
            """line => Array.from(line.ownerSVGElement.querySelectorAll('g > line:first-child'),
               el => ['x1','y1','x2','y2'].map(k => Number(el.getAttribute(k))))"""
        )
        assert len(lines) == walls, (name, len(lines), walls)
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
    expect(panel.get_by_text(re.compile("户型已绘制"))).to_be_visible()
    page.keyboard.press("Escape")
    expect(panel).to_have_count(0)
    assert page.request.get("/api/plan").json()["walls"]
    with page.expect_response("**/api/plan/history") as response:
        page.keyboard.press("Control+z")
    assert response.value.status == 204
    assert not page.request.get("/api/plan").json()["walls"]
    page.reload()
    panel = open_chat(page, "Agent")
    package = os.environ.get("AGENT_FIXTURE_DIR")
    if package:
        directory = Path(package)
        fixtures = [
            ([directory / "绿版描图测试-白底线稿.png", directory / "网页导入-25件物品.json"], ""),
            ([directory / "绿版描图测试-白底线稿.png", directory / "绿版线稿专用-平移40厘米-25件.json"], ""),
            ([directory / "绿版描图测试-白底线稿.png", directory / "home.json"], "按图纸核对物品"),
            ([directory / "home.json"], "导入户型和家具"),
        ]
    else:
        fixtures = [([root / "one-bed-45.png"], "")]
    # No calibration or furniture clicks. Cancelling must leave the server empty.
    preview = page.get_by_role("dialog", name="智能管家对话").locator("[data-agent-review]")
    canvas = page.locator("main[data-agent-canvas=preview]")
    page.set_viewport_size({"width": 390, "height": 844})
    with page.expect_file_chooser() as picker:
        button("一键导入户型与家具").click()
    picker.value.set_files(fixtures[0][0][0])
    expect(preview.get_by_role("button", name="确认导入")).to_be_visible()
    expect(canvas.get_by_text("导入预览 · 未保存")).to_be_visible()
    expect(canvas.locator(".konvajs-content canvas").first).to_be_visible()
    if package:
        with page.expect_response("**/api/agent/plan/preview") as resp:
            preview.get_by_label("补充家具 JSON").set_input_files(fixtures[0][0][1])
        assert len(resp.value.json()["layout"]["objects"]) == 25
        expect(preview.get_by_text(re.compile("新增 25 件物品"))).to_be_visible()
    box = preview.get_by_role("button", name="确认导入").bounding_box()
    assert box["x"] > 0 and box["x"] + box["width"] <= 390 and box["y"] + box["height"] <= 844
    page.screenshot(path=".cache/dot-mobile.png")
    assert canvas.bounding_box()["y"] + canvas.bounding_box()["height"] <= page.locator("[data-review-docked]").bounding_box()["y"] + 2
    initial = canvas.get_by_test_id("meter").bounding_box()["width"]
    canvas.get_by_role("button", name="放大预览").click()
    assert canvas.get_by_test_id("meter").bounding_box()["width"] > initial
    canvas.get_by_role("button", name="全览").click()
    with page.expect_response("**/api/agent/preview") as cancelled:
        preview.get_by_role("button", name="取消").click()
    assert cancelled.value.status == 200
    expect(canvas).to_have_count(0)
    assert not page.request.get("/api/plan").json()["walls"] and not page.request.get("/api/items").json()
    page.set_viewport_size({"width": 1366, "height": 840})
    page.reload()
    panel = open_chat(page, "Agent")
    for case, (paths, prompt) in enumerate(fixtures):
        start = monotonic()
        panel.get_by_label("Agent 指令").fill(prompt)
        with page.expect_response("**/api/agent/plan/preview") as response:
            panel.get_by_label("添加图纸或 JSON").set_input_files(paths)
        assert response.value.status == 200, response.value.json()
        summary = response.value.json()
        print("automatic", summary["area"], summary["rooms"], summary["doors"], summary["windows"])
        if package:
            objects = summary["layout"]["objects"]
            assert len(objects) == 25 and sum("wall" in x for x in objects) == 5
            assert summary["rooms"] == 6 and summary["doors"] + summary["windows"] == 12
            assert abs(summary["area"] - 49.32) < .05
            assert all(x["roomName"] and "attrs" not in x for x in objects)
            assert {r["name"] for r in summary["layout"]["names"]} == {"客厅", "书房", "主卧", "卫生间", "厨房", "阳台"}
        confirm = preview.get_by_role("button", name="确认导入", exact=True)
        expect(confirm).to_be_visible()
        print("select to preview", round((monotonic()-start)*1000), "ms")
        if not case:
            page.screenshot(path=".cache/dot-automatic.png")
        if not package:
            # The only required click is confirmation. Exercise optional correction too.
            span = preview.get_by_label("外墙总宽")
            span.fill("670" if span.input_value() == "660" else "660")
            preview.get_by_role("button", name="重新生成").click()
            expect(confirm).to_be_visible()
        expect(canvas).to_have_attribute("data-preview-opacity", "0.82")
        expect(canvas).to_have_attribute("data-preview-count", "25" if package else "0")
        if package:
            expect(canvas.get_by_text("9.8 米", exact=True)).to_be_visible()
            expect(canvas.get_by_text("5.4 米", exact=True)).to_be_visible()
        assert canvas.bounding_box()["width"] <= page.locator("[data-review-docked]").bounding_box()["x"] + 2
        assert page.locator("[role=dialog]").count() == 1
        canvas.get_by_role("button", name="缩小预览").click()
        canvas.get_by_role("button", name="全览").click()
        assert not page.request.get("/api/items").json()
        page.screenshot(path=".cache/dot-import.png")
        assert not page.request.get("/api/plan").json()["walls"]
        confirm.click()
        expect(canvas).to_have_count(0)
        expect(panel.get_by_text(re.compile("已导入 .* 件物品")).last).to_be_visible()
        page.keyboard.press("Escape")
        expect(panel).to_have_count(0)
        committed = page.request.get("/api/plan").json()
        assert committed["walls"]
        if package:
            actual = page.request.get("/api/items").json()
            assert len(actual) == 25 and sum(bool(i.get("wallId")) for i in actual) == 5
            for i in actual:
                p = next(p for p in objects if p["name"] == i["name"])
                assert abs(i["x"] - p["x"]) < .1 and abs(i["y"] - p["y"]) < .1
                assert i["roomHash"] == p["roomHash"] and "binding" not in (i.get("attrs") or {})
            def locations(walls, holes):
                points = []
                for h in holes:
                    w = next(w for w in walls if w.get("id", w.get("key")) == h.get("wallId", h.get("wall")))
                    dx, dy = w["bx"] - w["ax"], w["by"] - w["ay"]
                    t = (h["offset"] + h["width"]/2) / (abs(dx)+abs(dy))
                    points.append((h["kind"], w["ax"] + t*dx, w["ay"] + t*dy, h["width"]))
                return points
            source = json.loads((directory / "home.json").read_text(encoding="utf-8-sig"))
            original = locations(source["walls"], source["openings"])
            for kind, x, y, width in locations(committed["walls"], committed["openings"]):
                assert any(kind == k and max(abs(x-a), abs(y-b), abs(width-c)) <= 3 for k,a,b,c in original)
        with page.expect_response("**/api/plan/history") as response:
            page.keyboard.press("Control+z")
        assert response.value.status == 204
        assert not page.request.get("/api/plan").json()["walls"]
        assert not page.request.get("/api/items").json()
        page.reload()
        panel = open_chat(page, "Agent")
    print("chat import and undo", len(fixtures), "passed")
    if not package:
        # The original green channel's recommendations and the new attachment
        # path must agree. Suggestions may be inspected without applying them.
        panel.get_by_label("Agent 指令").fill("请帮我智能布置户型")
        with page.expect_file_chooser() as picker:
            panel.get_by_role("button", name="发送指令").click()
        picker.value.set_files(fixtures[0][0])
        expect(preview.get_by_text(re.compile("预览含系统推荐"))).to_be_visible()
        expect(canvas).to_be_visible()
        assert int(canvas.get_attribute("data-preview-count")) > 0
        panel.get_by_role("button", name="Dot", exact=True).click()
        expect(canvas).to_have_count(0)
        assert not page.request.get("/api/plan").json()["walls"] and not page.request.get("/api/items").json()
        panel.get_by_role("button", name="Agent", exact=True).click()
        expect(panel.get_by_label("Agent 指令")).to_be_visible()
        print("suggested layout discarded on mode change")

    # A response can be lost after COMMIT. The UI should reconcile via GET,
    # show an unknown result and never automatically send a second mutation.
    writes.clear()
    panel.get_by_label("添加图纸或 JSON").set_input_files(fixtures[-1][0])
    def lost_ack(route):
        response = route.fetch()
        assert response.status == 200
        route.abort("failed")
    page.route("**/api/agent/plan", lost_ack, times=1)
    with page.expect_response("**/api/plan") as refreshed:
        preview.get_by_role("button", name="确认导入").click()
    assert refreshed.value.json()["walls"]
    expect(panel.get_by_text(re.compile("^无法确认结果"))).to_be_visible()
    assert len([r for r in writes if r.url.endswith("/api/agent/plan")]) == 1
    print("lost import response reconciled, no retry")


def memory(page, panel, writes):
    def click(name):
        panel.get_by_role("button", name=name, exact=True).click()

    for tool in ["启用 Dot", "读取物品与状态", "私人记忆", "从我的操作学习", "每日提醒", "模拟灯光建议", "Dot 设备控制"]:
        panel.get_by_role("checkbox", name=re.compile("^" + tool)).check()
    click("保存授权")
    panel = enter_chat(page, panel, "Dot")
    panel.get_by_label("Dot 指令").fill("记住 备用钥匙在玄关")
    click("发送指令")
    click("确认保存")
    expect(panel.get_by_text(re.compile("已保存 记忆"))).to_be_visible()
    panel.get_by_label("Dot 指令").fill("明天 09:20 提醒我开窗")
    click("发送指令")
    click("确认保存")
    expect(panel.get_by_text(re.compile("已保存 .*09:20"))).to_be_visible()
    panel.get_by_label("Dot 指令").fill("打开阅读灯")
    click("发送指令")
    expect(panel.get_by_text("关闭 → 开启")).to_be_visible()
    page.screenshot(path=".cache/dot-switch-confirm.png")
    click("取消")
    click("AI 控制")
    expect(panel.get_by_label("输入管家指令")).to_be_visible()
    click("Dot")
    click("私人记忆")
    expect(panel.get_by_text("备用钥匙在玄关")).to_be_visible()
    click("返回对话")
    click("物品记忆")
    panel.get_by_label("搜索房间、物品或备注").fill("沙发在哪里")
    panel.get_by_role("button", name=re.compile("窗边沙发")).click()
    expect(panel.get_by_text(re.compile("X 345.5，Y 280"))).to_be_visible()
    panel.get_by_label("私人备注").fill("擦拭扶手")
    click("保存记忆")
    expect(panel.get_by_text("已保存，仅本人可见。")).to_be_visible()
    page.reload()
    panel = open_chat(page, "Dot")
    click("物品记忆")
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
    click("返回对话")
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
    page.keyboard.press("Escape")
    permissions(page)
    panel = page.get_by_role("dialog", name=re.compile("Agent 助手"))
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
