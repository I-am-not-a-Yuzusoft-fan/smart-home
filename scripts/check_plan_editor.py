"""仅适用于隔离、可丢弃的演示数据。鼠标坐标以 1440×900 的初始演示户型为准。"""

import sys
import re
import traceback
from playwright.sync_api import sync_playwright, expect
from pathlib import Path

# 测试会实际增删布局。要求显式选择独立测试端口，不能指向日常开发站点。
if __name__ != "__main__":
    raise SystemExit("请单独运行浏览器回归脚本")
if len(sys.argv) < 2 or sys.argv[1] != "--disposable-demo":
    raise SystemExit(
        "只可连接指向独立演示数据库的 15174 端口。确认后传入 --disposable-demo。"
    )
url = "http://127.0.0.1:15174"
Path(".cache").mkdir(exist_ok=True)

errors, cases, writes = [], [], []


def btn(label):
    return page.get_by_role("button", name=label, exact=True).first


def txt(label):
    return page.get_by_text(label, exact=True).first


def label(name):
    return page.get_by_label(name, exact=True).first


def alert(message):
    # 顶栏还保留了供读屏器播报家庭告警的空白区域，不能仅凭 role 判定校验成功。
    return page.get_by_role("alert").filter(has_text=message)


def click(name):
    btn(name).click()
    page.wait_for_timeout(110)


def move(x, y, x2, y2, button="left"):
    page.mouse.move(x, y)
    page.mouse.down(button=button)
    page.mouse.move(x2, y2, steps=8)
    page.mouse.up(button=button)
    page.wait_for_timeout(210)


def data(path="plan"):
    return page.request.get(url + "/api/" + path).json()


def log(response):
    if response.request.method != "GET" and "/api/" in response.url:
        writes.append(
            (response.request.method, response.url.split("/api/")[-1], response.status)
        )


def reset():
    # 模拟响应丢失后，先恢复本页的撤销记录，再按原始快照重置。
    unknown = alert("保存结果未知")
    if unknown.is_visible():
        unknown.get_by_role("button", name="重新读取", exact=True).click()
        expect(unknown).to_have_count(0)
        expect(btn("重置")).to_be_enabled()
    if page.locator("[role=alertdialog]").count():
        page.keyboard.press("Escape")
    page.keyboard.press("Escape")
    if btn("重置").is_visible() and btn("重置").is_enabled():
        click("重置")
        click("确认重置")
        expect(btn("重置")).to_be_disabled()
    assert snapshot() == initial, "布局重置不完整"


def snapshot():
    current = data()
    return {
        key: sorted(current[key], key=lambda x: str(x.get("id") or x.get("hash")))
        for key in ["walls", "rooms", "openings"]
    } | {
        "underlay": current.get("underlay"),
        "items": sorted(data("items"), key=lambda x: x["id"]),
    }


def run(fn):
    if len(sys.argv) > 2 and fn.__name__ not in sys.argv[2:]:
        return
    count = len(writes)
    try:
        if cases:
            page.reload()
            txt("户型编辑").click()
        page.locator("[data-material]").first.wait_for()
        page.wait_for_timeout(400)
        expect(btn("撤销")).to_be_disabled()
        expect(btn("重做")).to_be_disabled()
        expect(btn("重置")).to_be_disabled()
        fn()
        reset()
        print("PASS", fn.__name__, len(writes) - count, flush=True)
    except Exception as e:
        print(
            "FAIL",
            fn.__name__,
            traceback.extract_tb(e.__traceback__)[1].lineno,
            str(e)[:140],
            writes[count:][-4:],
            alert(re.compile(r"\S")).all_inner_texts(),
            flush=True,
        )
        errors.append(fn.__name__)
        page.screenshot(path=".cache/plan-" + fn.__name__ + ".png")
        try:
            reset()
        except Exception as err:
            print("reset failed", str(err)[:100])
    cases.append(fn.__name__)


def texture_retry():
    attempts = {}

    def disconnect(route):
        path = route.request.url.split("?")[0]
        attempts[path] = attempts.get(path, 0) + 1
        if attempts[path] <= (1 if path.endswith("/plan") else 2):
            route.abort()
        else:
            route.continue_()

    page.route("**/textures/*", disconnect)
    page.route("**/api/plan", disconnect)
    try:
        page.reload()
        txt("户型编辑").click()
        page.wait_for_function("""() => ['wood_living','wood_bedroom','tile_wet','stone_balcony'].every(
            name=>window.drawn.has('/textures/'+name+'.jpg'))""")
        assert len(attempts) >= 5 and all(n >= 2 for n in attempts.values())
    finally:
        page.unroute("**/textures/*", disconnect)
        page.unroute("**/api/plan", disconnect)


def views():
    for name in [
        "切换左侧栏",
        "切换右侧面板",
        "切换左侧栏",
        "切换右侧面板",
        "切换网格吸附",
        "切换网格吸附",
        "切换尺寸标注",
        "切换尺寸标注",
        "写实贴图",
        "简洁蓝图",
        "放大画布",
        "缩小画布",
        "适配全览",
    ]:
        click(name)
    page.mouse.move(600, 460)
    page.mouse.wheel(0, 800)
    move(440, 300, 470, 330, "middle")
    page.locator("[title=点击回到全览]").click()
    with page.expect_download() as dl:
        click("导出 PNG")
    assert dl.value.path().read_bytes().startswith(b"\x89PNG")
    txt("运行控制").click()
    move(420, 750, 615, 751)
    txt("户型编辑").click()
    assert not btn("撤销").is_enabled()


def cad_items():
    click("框选")
    move(368, 340, 525, 457)
    expect(txt("已选 5")).to_be_visible()
    page.keyboard.press("r")
    page.wait_for_timeout(300)
    rotated = snapshot()
    assert (
        sum(
            a["rotation"] != b["rotation"]
            for a, b in zip(initial["items"], rotated["items"])
        )
        == 5
    )
    page.keyboard.press("Control+c")
    page.keyboard.press("Control+v")
    page.mouse.move(465, 702, steps=5)
    page.keyboard.down("Alt")
    page.mouse.click(465, 702)
    page.keyboard.up("Alt")
    page.wait_for_timeout(300)
    copied = snapshot()
    assert len(copied["items"]) == 29
    page.keyboard.press("m")
    page.mouse.click(500, 699)
    page.wait_for_timeout(320)
    assert len(data("items")) == 29 and snapshot() != copied
    page.keyboard.press("Delete")
    click("取消")
    page.keyboard.press("Delete")
    click("确认删除选区")
    assert snapshot() == rotated
    click("撤销")
    assert len(data("items")) == 29
    click("撤销")
    assert snapshot() == copied
    click("撤销")
    assert snapshot() == rotated
    click("撤销")
    assert snapshot() == initial


def cad_overlap():
    move(430, 731, 690, 731)
    click("关闭")
    move(495, 731, 555, 731)
    click("关闭")
    assert data()["openWalls"] == 2
    page.get_by_title("点击闪烁标红未围合墙，红圈提示断点").click()
    marks = page.get_by_role("button", name=re.compile("^未围合墙 "))
    expect(marks).to_have_count(2)
    marks.first.click()
    assert float(label("长度（米）").input_value()) < 1.1
    expect(marks).to_have_count(0)
    click("删除")
    assert data()["openWalls"] == 1
    click("撤销")
    assert data()["openWalls"] == 2


def cad_walls():
    for segment in [(415, 685, 415, 765), (415, 765, 515, 765), (515, 765, 515, 685)]:
        move(*segment)
        click("关闭")
    current = data()
    open_ids = set(current["openWallIds"])
    assert len(open_ids) == current["openWalls"] == 3
    assert not open_ids.intersection(w["id"] for w in initial["walls"])
    beacon = page.get_by_title("点击闪烁标红未围合墙，红圈提示断点")
    expect(beacon).to_contain_text("3 面墙没围上")
    beacon.click()
    # 最上层仅有红色定位提示，对比一个周期内的真实像素和透明度。
    samples = page.evaluate("""async () => {
        const out=[]
        for(let i=0;i<10;i++){
            await new Promise(r=>setTimeout(r,125))
            const c=Array.from(document.querySelectorAll('.konvajs-content canvas')).at(-1)
            const p=c.getContext('2d').getImageData(0,0,c.width,c.height).data
            let max=0
            for(let k=0;k<p.length;k+=4) if(p[k]>200 && p[k+1]<70 && p[k+2]<100) max=Math.max(max,p[k+3])
            out.push(max)
        }
        return out
    }""")
    assert max(samples) > 210 and min(samples) < 105, samples
    expect(beacon).to_have_attribute("aria-pressed", "false", timeout=5500)
    beacon.click()
    expect(beacon).to_have_attribute("aria-pressed", "true")
    beacon.click()
    expect(beacon).to_have_attribute("aria-pressed", "false")
    move(515, 685, 415, 685)
    click("关闭")
    assert data()["openWallIds"] == []
    expect(beacon).to_have_count(0)
    page.keyboard.press("p")
    for pt in [(382, 661), (562, 654), (596, 774), (380, 784)]:
        page.mouse.click(*pt)
        page.wait_for_timeout(50)
    page.keyboard.press("Enter")
    expect(txt("已选 4")).to_be_visible()
    before = snapshot()
    click("旋转")
    assert snapshot() != before and data()["openWalls"] == 0
    click("复制")
    page.mouse.click(847, 738)
    page.wait_for_timeout(300)
    assert len(data()["walls"]) == len(before["walls"]) + 4
    click("撤销")
    click("撤销")
    assert snapshot() == before


def cad_device():
    page.mouse.click(490, 433)
    expect(txt("已选 1")).to_be_visible()
    click("复制")
    page.mouse.click(710, 410)
    page.wait_for_timeout(350)
    clone = next(i for i in data("items") if i["name"] == "客厅主灯 副本")
    assert clone["roomName"] == "主卧"
    assert not clone.get("attrs")
    assert clone["id"] not in [i["id"] for i in initial["items"]]
    page.keyboard.press("Shift+r")
    page.wait_for_timeout(320)
    assert next(i["rotation"] for i in data("items") if i["id"] == clone["id"]) == 270
    label("旋转角度").fill("45")
    page.keyboard.press("Enter")
    page.wait_for_timeout(320)
    assert next(i["rotation"] for i in data("items") if i["id"] == clone["id"]) == 315
    click("撤销")
    click("撤销")
    click("撤销")
    assert snapshot() == initial


def cad_rollback():
    # 混合选区先插入墙，再让物品越界，确认整个事务回滚且没有临时端点。
    plan = data()
    left = min(initial["items"], key=lambda i: i["x"])
    right = max(initial["walls"], key=lambda w: min(w["ax"], w["bx"]))
    request = {
        "version": plan["version"],
        "action": "copy",
        "wallIds": [right["id"]],
        "itemIds": [left["id"]],
        "x": -100,
        "y": 200,
        "degrees": 0,
    }

    def submit(**changes):
        return page.request.post(
            url + "/api/plan/selection",
            headers={"X-Requested-With": "fetch"},
            data={**request, **changes},
        )

    assert submit().status == 400
    assert submit(version=plan["version"] - 1).status == 409
    assert submit(action="move", x=-5000).status == 400
    assert submit(wallIds=[right["id"]] * 2).status == 400
    assert data()["version"] == plan["version"]
    assert sorted(c["id"] for c in data()["corners"]) == sorted(
        c["id"] for c in plan["corners"]
    )
    assert snapshot() == initial


def cad_zoom():
    scale = page.locator("[title=点击回到全览]")
    before = scale.inner_text()
    page.keyboard.press("z")
    move(370, 338, 565, 495)
    assert int(scale.inner_text()[:-1]) > int(before[:-1])
    page.keyboard.press("f")
    expect(scale).to_have_text(before)
    page.keyboard.press("b")
    move(525, 457, 368, 340)
    expect(btn("聚焦")).to_be_enabled()
    click("聚焦")
    assert scale.inner_text() != before
    page.keyboard.press("Escape")
    click("适配全览")
    click("多边形框选")
    page.mouse.click(385, 362)
    page.keyboard.press("Backspace")
    page.keyboard.press("Escape")
    assert not btn("撤销").is_enabled()
    page.keyboard.press("p")
    for pt in [(373, 344), (533, 341), (525, 462), (377, 466)]:
        page.mouse.click(*pt)
    page.keyboard.press("f")
    assert scale.inner_text() != before
    expect(btn("移动")).to_be_enabled()
    page.keyboard.press("Escape")
    click("适配全览")
    label("旋转角度").fill("45")
    page.keyboard.press("Control+a")
    assert label("旋转角度").input_value() == "45"
    page.keyboard.press("Escape")
    page.keyboard.press("Control+a")
    expect(txt("已选 42")).to_be_visible()
    page.keyboard.press("Control+d")
    page.keyboard.down("Alt")
    page.mouse.click(688, 698)
    page.keyboard.up("Alt")
    page.wait_for_timeout(420)
    assert [len(data()[k]) for k in ("walls", "openings")] == [36, 24]
    assert len(data("items")) == 48
    click("撤销")
    assert snapshot() == initial


def walls():
    move(435, 743, 693, 743)
    assert len(data()["walls"]) == len(initial["walls"]) + 1
    label("长度（米）").fill("4.20")
    label("厚度（厘米）").fill("15")
    click("应用")
    assert any(
        w["thickness"] == 15 and abs(abs(w["bx"] - w["ax"]) - 420) < 1
        for w in data()["walls"]
    )
    click("+ 门")
    assert len(data()["openings"]) == len(initial["openings"]) + 1
    click("删")
    assert len(data()["openings"]) == len(initial["openings"])
    click("+ 窗")
    click("删除")
    click("取消")
    assert len(data()["openings"]) == len(initial["openings"]) + 1
    click("删除")
    click("确认删除")
    assert len(data()["openings"]) == len(initial["openings"])
    click("撤销")
    assert len(data()["openings"]) == len(initial["openings"]) + 1
    click("重做")
    assert len(data()["walls"]) == len(initial["walls"])


def invalid_walls():
    move(460, 160, 690, 160)
    assert not btn("撤销").is_enabled()
    click("忽略")
    move(430, 744, 697, 744)
    for prop, value, message in [
        ("厚度（厘米）", "abc", "请填写有效的墙体数值"),
        ("长度（米）", "-2", "墙长不能小于"),
        ("起点 X", "5001", "墙体端点必须在"),
        ("弧度（度）", "181", "弧度必须在"),
    ]:
        before = len(writes)
        label(prop).fill(value)
        click("应用")
        expect(alert(message)).to_be_visible()
        assert len(writes) == before, (prop, value, writes[-1:])
        click("忽略")
        click("关闭")
        page.mouse.click(550, 744)


def arcs():
    click("画弧")
    move(420, 746, 690, 746)
    page.mouse.move(550, 704, steps=4)
    page.mouse.click(550, 704)
    page.wait_for_timeout(200)
    assert any(
        abs(w.get("arcExtent", 0)) > 0
        for w in data()["walls"]
        if w["id"] not in [row["id"] for row in initial["walls"]]
    )
    assert data()["openWalls"] == len(data()["openWallIds"]) == 1
    click("撤销")
    assert snapshot() == initial
    click("重做")
    click("重置")
    click("取消")
    assert btn("重置").is_enabled()


def room():
    page.mouse.click(531, 484)
    field = page.get_by_placeholder("如：主卧")
    field.fill("  ")
    assert btn("保存").is_disabled()
    field.fill("新书房")
    label("用途").select_option("study")
    click("保存")
    assert any(r.get("name") == "新书房" for r in data()["rooms"])
    click("清除名字")
    assert not any(r.get("name") == "新书房" for r in data()["rooms"])
    click("撤销")
    assert any(r.get("name") == "新书房" for r in data()["rooms"])


def furniture():
    sofa = next(i for i in initial["items"] if i["typeKey"] == "sofa")
    page.mouse.click(421, 365)
    page.locator("#insp-name").fill("   ")
    click("保存属性")
    expect(alert("名称不能为空")).to_be_visible()
    page.locator("#insp-name").fill("新沙发")
    for deg in ["90°", "180°", "270°", "0°", "90°"]:
        click(deg)
        expect(page.locator("#insp-rot")).to_have_value(deg[:-1])
    # 演示沙发旋转时会自动贴墙，与客厅空调碰撞。先证实拦截，再挪到空白处。
    before = len(writes)
    click("保存属性")
    expect(alert("与「客厅空调」重叠")).to_be_visible()
    assert len(writes) == before and snapshot() == initial
    page.locator("#insp-y").fill("680")
    click("保存属性")
    expect(alert("与「客厅空调」重叠")).to_have_count(0)
    saved = next(r for r in data("items") if r["id"] == sofa["id"])
    assert saved["name"] == "新沙发" and saved["rotation"] == 90 and saved["y"] == 680
    click("删除")
    click("取消")
    click("删除")
    click("确认删除")
    assert len(data("items")) == len(initial["items"]) - 1
    click("撤销")
    restored = data("items")
    assert len(restored) == len(initial["items"]) and saved in restored


def empty_coordinate():
    page.mouse.click(421, 365)
    page.locator("#insp-x").fill("")
    before = len(writes)
    click("保存属性")
    expect(alert("坐标与旋转必须是数字")).to_be_visible()
    assert len(writes) == before and snapshot() == initial, "空坐标被当成了零"


def underlay():
    click("底图")
    panel = page.locator("section[aria-label=底图]")
    file = panel.locator("input[type=file]")
    file.set_input_files(
        {"name": "bad.png", "mimeType": "image/png", "buffer": b"not a png"}
    )
    bad_file = alert(re.compile("只支持 PNG|图片内容损坏"))
    expect(bad_file).to_be_visible()
    assert btn("撤销").is_disabled()
    file.set_input_files(
        {
            "name": "tiny.png",
            "mimeType": "image/png",
            "buffer": page.screenshot(
                clip={"x": 421, "y": 430, "width": 160, "height": 130}
            ),
        }
    )
    label("显示底图").wait_for()
    expect(bad_file).to_have_count(0)
    label("显示底图").click()
    page.wait_for_timeout(250)
    assert not data()["underlay"]["visible"]
    label("显示底图").click()
    panel.locator("input[type=range]").press("End")
    page.wait_for_timeout(250)
    assert data()["underlay"]["opacity"] == 1
    panel.get_by_text("旋转 90°", exact=False).click()
    page.wait_for_timeout(250)
    assert data()["underlay"]["rotationDeg"] == 90
    click("两点定标")
    click("退出定标")
    click("两点定标")
    page.mouse.click(580, 722)
    page.mouse.click(720, 722)
    panel.locator("input[type=number]").fill("380")
    click("应用定标")
    click("删除底图")
    assert not data().get("underlay")
    click("撤销")
    assert data()["underlay"]["rotationDeg"] == 90
    click("关闭")


def spatial_texture_retry():
    attempts = []

    def unavailable(route):
        attempts.append(route.request.url)
        route.abort()

    page.route("**/textures/wall_plaster.jpg", unavailable)
    warning = alert("部分贴图未加载")
    try:
        txt("3D").click()
        expect(warning).to_be_visible()
        assert len(attempts) == 3
    finally:
        page.unroute("**/textures/wall_plaster.jpg", unavailable)
    with page.expect_response(lambda r: r.url.endswith("/textures/wall_plaster.jpg") and r.ok):
        warning.get_by_role("button", name="重新读取", exact=True).click()
    page.wait_for_function("() => window.drawn.has('/textures/wall_plaster.jpg')")
    expect(warning).to_have_count(0)
    txt("2D").click()


def spatial():
    txt("3D").click()
    for name in [
        "顶视",
        "室内平视",
        "等轴鸟瞰",
        "完整墙高",
        "矮墙剖面",
        "智能避让",
        "常显标签",
        "隐藏标签",
    ]:
        click(name)
    toggle = page.get_by_role("button", name=re.compile("测试(白天|夜晚)"))
    old = toggle.inner_text()
    toggle.click()
    assert old != toggle.inner_text()
    toggle.click()
    click("自动光照")
    txt("2D").click()
    page.locator("main canvas").first.wait_for()


def existing_item():
    move(430, 365, 480, 580)
    assert snapshot() == initial, "开门通道应阻止重叠"
    move(435, 370, 466, 583)
    expect(btn("撤销")).to_be_enabled()
    assert any(i["typeKey"] == "sofa" and i["y"] > 300 for i in data("items"))
    click("撤销")
    move(430, 365, 480, 135)
    assert snapshot() == initial


def sample_retry():
    click("底图")
    panel = page.locator("section[aria-label=底图]")
    panel.locator("select").select_option(index=1)
    pattern = "**/synthetic/index.json"
    attempts = []

    def unavailable(route):
        attempts.append(route.request.url)
        route.abort()

    warning = alert(re.compile("Failed to fetch|示例定标数据加载失败|示例图加载失败"))
    page.route(pattern, unavailable)
    try:
        click("垫示例图")
        expect(warning).to_be_visible()
        assert len(attempts) == 1 and not data().get("underlay")
    finally:
        page.unroute(pattern, unavailable)
    with page.expect_response(lambda r: r.url.endswith("/synthetic/index.json") and r.ok):
        click("垫示例图")
    label("显示底图").wait_for()
    expect(warning).to_have_count(0)
    assert data().get("underlay")
    click("关闭")


def mobile():
    page.set_viewport_size({"width": 390, "height": 844})
    page.wait_for_timeout(430)
    page.screenshot(path=".cache/plan-narrow.png")
    for name in ["撤销", "重做", "重置", "切换左侧栏", "切换右侧面板", "导出 PNG"]:
        box = btn(name).bounding_box()
        assert box and 0 <= box["x"] and box["x"] + box["width"] <= 390, (name, box)
    page.set_viewport_size({"width": 1440, "height": 900})


def drag_preview(card, x, y):
    card.scroll_into_view_if_needed()
    box = card.bounding_box()
    page.mouse.move(box["x"] + 22, box["y"] + 12)
    page.mouse.down()
    page.mouse.move(x, y, steps=6)
    page.mouse.move(x + 1, y)
    status = page.locator("main [role=status]").first
    status.wait_for(timeout=1600)
    return status.inner_text()


def templates():
    # 原生拖影在系统光标层，普通页面截图检测不到。直接统计浏览器拖放事件。
    page.evaluate("""() => {
        window.nativeDrags = 0
        document.addEventListener('dragstart', () => window.nativeDrags++, true)
    }""")
    cards = page.locator("button[data-material]")
    assert cards.count() == 24
    for card in cards.all():
        title = card.get_attribute("title")
        match = re.search(r"「([^」]+)」$", title or "")
        assert match, title
        name = match.group(1)
        expect(card.get_by_text(name, exact=True)).to_be_visible()
        try:
            text = drag_preview(card, 465, 583)
            assert name in text and "cm" in text, (title, text)
            preview = page.locator("main [role=status]").first
            art = preview.locator("svg")
            assert art.inner_html() == card.locator("span > svg").inner_html(), title
            assert art.evaluate("""svg => {
                const style = getComputedStyle(svg.parentElement)
                return style.opacity > 0 && style.opacity < 1
                    && style.borderWidth === '0px'
                    && style.backgroundColor === 'rgba(0, 0, 0, 0)'
            }"""), title
            icon = art.bounding_box()
            caption = preview.get_by_text(name, exact=True).bounding_box()
            assert caption["x"] >= icon["x"] + icon["width"], title
        finally:
            page.keyboard.press("Escape")
            page.mouse.up()
        expect(page.locator("main [role=status]")).to_have_count(0)
        assert page.evaluate("window.nativeDrags") == 0, title
    assert not btn("撤销").is_enabled()


def placement():
    sofa = page.locator("[data-material][title*=沙发]").first
    # 从素材区拖出再返回、失焦或在工具栏松手都不应落库。
    start = len(writes)
    for cancel in ["outside", "blur", "toolbar"]:
        drag_preview(sofa, 465, 583)
        if cancel == "outside":
            page.mouse.move(100, 360)
        elif cancel == "blur":
            page.evaluate("window.dispatchEvent(new Event('blur'))")
        else:
            box = btn("放大画布").bounding_box()
            page.mouse.move(box["x"] + 8, box["y"] + 8)
        page.mouse.up()
        expect(page.locator("main [role=status]")).to_have_count(0)
        assert len(writes) == start

    assert "超出绘图范围" in drag_preview(sofa, 490, 160)
    page.mouse.up()
    assert not btn("撤销").is_enabled()
    assert "松开放置" in drag_preview(sofa, 465, 583)
    page.mouse.up()
    expect(btn("撤销")).to_be_enabled()
    assert len(data("items")) == 25
    assert "重叠" in drag_preview(sofa, 465, 583)
    page.mouse.up()
    assert len(data("items")) == 25
    click("撤销")
    click("重做")
    assert len(data("items")) == 25
    reset()
    page.keyboard.press("Control+z")
    page.wait_for_timeout(270)
    assert len(data("items")) == 25
    page.keyboard.press("Control+Shift+z")
    page.wait_for_timeout(260)
    assert snapshot() == initial
    curtain = page.locator("[data-material][title*=窗帘]").first
    assert "请靠近墙面" in drag_preview(curtain, 720, 420)
    page.mouse.up()
    assert "已吸附" in drag_preview(curtain, 490, 630)
    page.mouse.up()
    expect(btn("撤销")).to_be_enabled()
    item = next(
        i
        for i in data("items")
        if not any(row["id"] == i["id"] for row in initial["items"])
    )
    assert item.get("wallId")


def lost_write():
    attempts = []

    def fail(route):
        if route.request.method != "POST":
            return route.continue_()
        attempts.append(route.fetch().status)
        route.abort()

    page.route("**/api/walls", fail)
    unknown = alert("保存结果未知")
    try:
        move(420, 745, 645, 745)
        expect(unknown).to_be_visible()
        expect(btn("撤销")).to_be_disabled()
    finally:
        page.unroute("**/api/walls", fail)
    with page.expect_response(lambda r: r.url.endswith("/api/plan") and r.ok):
        unknown.get_by_role("button", name="重新读取", exact=True).click()
    expect(unknown).to_have_count(0)
    expect(btn("撤销")).to_be_enabled()
    assert attempts == [201] and len(data()["walls"]) == len(initial["walls"]) + 1


def menu():
    # 对话框和工具栏按需加载。先确认面板已挂载，避免 Esc 早于键盘监听器。
    for name, content in [
        ("类型管理", page.get_by_role("dialog", name="类型管理")),
        ("查看操作日志", page.get_by_role("dialog", name="操作与命令日志")),
        ("外观与主题工坊", page.get_by_role("heading", name="外观与主题工坊")),
        ("用户菜单", btn("物品批量导入 / 导出")),
    ]:
        click(name)
        expect(content).to_be_visible()
        page.keyboard.press("Escape")
        expect(content).to_be_hidden()
    click("打开智能管家")
    click("收起智能管家")
    page.keyboard.press("?")
    page.get_by_role("dialog").first.wait_for()
    page.keyboard.press("Escape")
    page.wait_for_timeout(260)
    click("用户菜单")
    click("物品批量导入 / 导出")
    imports = page.get_by_role("dialog", name="物品批量导入与导出")
    expect(imports).to_be_visible()
    page.keyboard.press("Escape")
    expect(imports).to_be_hidden()
    filter_room = label("按房间筛选")
    filter_room.select_option(index=1)
    filter_room.select_option(index=0)
    label("按类别筛选").select_option("furniture")
    query = page.get_by_placeholder("按名称筛选…")
    query.fill("沙发")
    page.locator("aside").first.locator("button:not([draggable])").filter(
        has_text="沙发"
    ).first.click()
    page.locator("#insp-name").wait_for()
    query.fill("")
    label("按类别筛选").select_option("device")
    label("按类别筛选").select_option("")
    page.get_by_role("tab", name="场景模式").click()
    page.get_by_role("tab", name="设备详情").click()


def repeated_undo():
    item = next(i for i in initial["items"] if i["typeKey"] == "sofa")
    page.mouse.click(421, 365)
    for i in range(21):
        page.locator("#insp-name").fill("沙发测试" + str(i))
        click("保存属性")
    assert "20/20" in btn("撤销").inner_text()
    for i in range(20):
        click("撤销")
    expect(btn("撤销")).to_be_disabled()
    assert any(
        r["id"] == item["id"] and r["name"] == "沙发测试0" for r in data("items")
    )
    click("重做")
    page.keyboard.press("Control+y")
    page.wait_for_timeout(180)
    assert any(r["name"] == "沙发测试2" for r in data("items"))
    reset()
    assert snapshot() == initial


def item_limits():
    page.mouse.click(421, 365)
    for id, value in [
        ("x", ""),
        ("y", "-1"),
        ("rot", "-1"),
        ("x", "5001"),
        ("rot", "361"),
        ("rot", ""),
    ]:
        field = page.locator("#insp-" + id)
        old = field.input_value()
        count = len(writes)
        field.fill(value)
        click("保存属性")
        message = ("坐标与旋转必须是数字" if not value else
                   "旋转角度必须在" if id == "rot" else "坐标必须在")
        expect(alert(message)).to_be_visible()
        assert len(writes) == count, (id, value)
        field.fill(old)
    page.locator("#insp-x").fill("0")
    page.locator("#insp-y").fill("5000")
    page.locator("#insp-rot").fill("360")
    click("保存属性")
    assert any(i["x"] == 0 and i["y"] == 5000 for i in data("items"))


with sync_playwright() as p:
    b = p.chromium.launch(channel="chrome", headless=True)
    page = b.new_page(viewport={"width": 1440, "height": 900})
    page.set_default_timeout(6500)
    page.on("response", log)
    page.on("pageerror", lambda e: errors.append(str(e)[:120]))
    page.add_init_script("""window.drawn=new Set();
    for (const method of ["texImage2D", "texSubImage2D"]) {
        const gl=WebGL2RenderingContext.prototype, original=gl[method];
        gl[method]=function(...args) {
            const img=args.at(-1)
            if(img?.src) window.drawn.add(new URL(img.src).pathname)
            return original.apply(this,args)
        }
    }
    const proto=CanvasRenderingContext2D.prototype, make=proto.createPattern;
    proto.createPattern=function(img,...args) {
        if(img.src) window.drawn.add(new URL(img.src).pathname);
        return make.call(this,img,...args)
    }""")
    config = page.request.get(url + "/api/public/config", max_redirects=0)
    if not config.ok or config.json().get("demo") is not True:
        b.close()
        raise SystemExit("测试只允许连接独立的本机演示服务")
    page.goto(url, timeout=20000)
    page.locator("[autocomplete=username]").fill("zhang")
    page.locator("[autocomplete=current-password]").fill("demo1234")
    page.locator("[autocomplete=current-password]").press("Enter")
    txt("户型编辑").click()
    initial = snapshot()
    assert len(initial["items"]) == 24 and len(initial["rooms"]) == 6
    for test in [
        views,
        cad_walls,
        cad_overlap,
        cad_items,
        cad_device,
        cad_rollback,
        cad_zoom,
        walls,
        invalid_walls,
        arcs,
        room,
        furniture,
        empty_coordinate,
        underlay,
        spatial,
        spatial_texture_retry,
        templates,
        placement,
        lost_write,
        menu,
        repeated_undo,
        item_limits,
        existing_item,
        sample_retry,
        texture_retry,
        mobile,
    ]:
        run(test)
    b.close()
    if not cases:
        raise SystemExit("未选中测试用例")
    print("Results", len(cases), errors)
    sys.exit(int(bool(errors)))
