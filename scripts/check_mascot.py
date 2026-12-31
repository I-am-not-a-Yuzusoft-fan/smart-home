"""检查管家拖动、弹窗和刷新，使用独立 Chrome 上下文，不提交设备指令。"""

import argparse
import re

from playwright.sync_api import expect, sync_playwright


def check(browser, url, renderer, width, height):
    page = browser.new_page(viewport={"width": width, "height": height})
    page.set_default_timeout(8000)
    # 移动端模拟家庭局域网 HTTP，保留 getRandomValues，禁用安全上下文专属接口。
    if width < 640:
        page.add_init_script("Object.defineProperty(Crypto.prototype, 'randomUUID', {value: undefined})")
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route(
        "**/api/**",
        lambda route: (
            route.continue_()
            if route.request.method == "GET"
            or route.request.url.endswith("/api/auth/login")
            else route.abort()
        ),
    )
    page.add_init_script(f"""localStorage.setItem('smarthome:theme-v1', JSON.stringify({{
        mascotVisible: true, mascotRenderer: '{renderer}'
    }}))""")
    page.goto(url, timeout=30000)
    page.locator("[autocomplete=username]").fill("zhang")
    password = page.locator("[autocomplete=current-password]")
    password.fill("demo1234")
    password.press("Enter")
    avatar = page.get_by_role("button", name=re.compile("^(打开|收起)智能管家$"))
    dialog = page.get_by_role("dialog", name="智能管家对话")
    field = dialog.get_by_placeholder(re.compile("说一句话"))
    avatar.wait_for()
    if renderer == "live2d":
        avatar.locator("canvas").wait_for(state="attached")
    initial = avatar.bounding_box()
    assert initial["x"] + initial["width"] == width - 16, initial
    if width >= 640:
        assert initial["y"] + initial["height"] == height - 16, initial

    def drag(x, y):
        avatar.hover()
        page.mouse.down()
        page.mouse.move(x, y, steps=10)
        page.mouse.up()
        return avatar.bounding_box()

    def check_dialog(expected):
        expect(dialog).to_be_visible()
        expect(field).to_be_focused()
        assert avatar.bounding_box() == expected
        page.wait_for_timeout(120)
        bounds = dialog.bounding_box()
        assert 0 <= bounds["x"] <= width - bounds["width"], bounds
        assert 0 <= bounds["y"] <= height - bounds["height"], bounds

    moved = drag(420 if width >= 640 else 102, 323 if width >= 640 else 130)
    assert moved["x"] != initial["x"] and moved["y"] != initial["y"]
    expect(dialog).to_have_count(0)
    avatar.click()
    check_dialog(moved)
    field.fill("未发送的草稿")
    moved_again = drag(width - 110, height - 170)
    assert moved_again != moved
    expect(dialog).to_be_visible()
    dialog.get_by_text("习惯建议", exact=True).click()
    dialog.get_by_role("button", name="关闭管家对话框").click()
    expect(dialog).to_have_count(0)
    assert avatar.bounding_box() == moved_again
    avatar.click()
    check_dialog(moved_again)
    expect(field).to_have_value("未发送的草稿")
    dialog.get_by_role("button", name=re.compile("模型密钥|工具权限")).click()
    if page.get_by_role("dialog", name=re.compile("Agent 助手")).is_visible():
        page.keyboard.press("Escape")
    page.keyboard.press("Escape")
    expect(dialog).to_have_count(0)
    avatar.click()
    check_dialog(moved_again)
    avatar.click()
    expect(dialog).to_have_count(0)
    assert avatar.bounding_box() == moved_again
    # 窗口过矮时，角色在屏幕中央也应能从对话框内正常关闭。
    original = {"width": width, "height": height}
    width, height = (640, 376) if width >= 640 else (320, 568)
    page.set_viewport_size({"width": width, "height": height})
    centered = drag(width // 2, height // 2)
    avatar.click()
    check_dialog(centered)
    dialog.get_by_role("button", name="关闭管家对话框").click()
    expect(dialog).to_have_count(0)
    assert avatar.bounding_box() == centered
    page.set_viewport_size(original)
    page.reload(timeout=30000)
    avatar.wait_for()
    assert avatar.bounding_box() == initial
    expect(dialog).to_have_count(0)
    assert not errors, errors
    print(
        "PASS",
        renderer,
        original["width"],
        "×",
        original["height"],
        "dragged and opened",
        moved,
        flush=True,
    )
    page.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--preview", action="store_true")
    args = parser.parse_args()
    target = "http://127.0.0.1:15174" if args.preview else "http://localhost:5173"
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="chrome", headless=True)
        for mode in ("live2d", "sprite"):
            for w, h in [(1440, 900), (390, 844)]:
                check(browser, target, mode, w, h)
        browser.close()
