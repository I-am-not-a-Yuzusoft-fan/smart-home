"""Check the first WebGL texture upload in a local, explicitly seeded demo."""
import argparse
import json
from statistics import median
from time import perf_counter
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright


def check_first_3d(browser, origin):
    context = browser.new_context(viewport={"width": 1440, "height": 900},
                                  locale="zh-CN", service_workers="block")
    failures, errors = [], []

    def local_only(route):
        request = route.request
        url = urlsplit(request.url)
        if url.netloc != urlsplit(origin).netloc or url.scheme != "http":
            route.abort()
        elif request.method in ("GET", "HEAD") or url.path in ("/api/auth/login", "/api/auth/logout"):
            route.continue_()
        else:
            route.abort()

    context.route("**/*", local_only)
    try:
        config = context.request.get(origin + "/api/public/config", max_redirects=0)
        if not config.ok or config.json().get("demo") is not True:
            raise ValueError("This check is only for an isolated local demo")
        page = context.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)[:120]))

        def response(r):
            path = urlsplit(r.url).path
            if r.status >= 400 and path.startswith(("/assets/", "/textures/", "/models/")):
                failures.append((path, r.status))

        page.on("response", response)
        page.add_init_script("""
          window.uploadedTextures = new Set()
          const proto = WebGL2RenderingContext.prototype
          for (const name of ['texImage2D', 'texSubImage2D']) {
            const upload = proto[name]
            proto[name] = function (...args) {
              const result = upload.apply(this, args)
              const src = args.at(-1)?.src
              if (src) window.uploadedTextures.add(new URL(src, location.href).pathname)
              return result
            }
          }
        """)
        page.goto(origin)
        page.get_by_role("button", name="管理员 (zhang)").click()
        page.get_by_role("button", name="进入智能家居工作台").click()
        page.get_by_text("实时同步", exact=True).first.wait_for()
        button = page.get_by_text("3D", exact=True).first
        button.wait_for()
        loaded = page.evaluate("performance.getEntriesByType('resource').some(r => r.name.includes('/Canvas3D-'))")
        assert not loaded, "3D was downloaded before entering 3D"
        start = perf_counter()
        button.click()
        page.wait_for_function("""
          () => window.uploadedTextures.has('/textures/wall_plaster.jpg')
             && window.uploadedTextures.has('/textures/wood_living.jpg')
        """, timeout=30_000)
        elapsed_ms = round((perf_counter() - start) * 1000, 1)
        assert not failures and not errors, (failures, errors)
        page.get_by_role("button", name="用户菜单").click()
        page.get_by_role("button", name="切换账号 / 退出登录").click()
        page.get_by_text("欢迎登录", exact=True).wait_for()
        return elapsed_ms
    finally:
        context.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=5173)
    parser.add_argument("--samples", type=int, default=3, choices=range(1, 11))
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("invalid port")
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="chrome", headless=True,
                                     args=["--disable-background-networking", "--disable-component-update"])
        try:
            origin = f"http://127.0.0.1:{args.port}"
            ms = [check_first_3d(browser, origin) for _ in range(args.samples)]
            print(json.dumps({"clickToTexturesMs": ms, "medianMs": median(ms), "maxMs": max(ms)}))
        finally:
            browser.close()
