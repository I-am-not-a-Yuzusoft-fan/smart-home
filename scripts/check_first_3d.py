"""用演示户型验证首次进入 3D 后的真实 WebGL 贴图上传。依赖 Python Playwright 和 Chrome。"""

from playwright.sync_api import sync_playwright


def check_first_3d():
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="chrome", headless=True)
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        page.add_init_script("""
          window.uploadedTextures = new Set()
          const proto = WebGL2RenderingContext.prototype
          for (const name of ['texImage2D', 'texSubImage2D']) {
            const upload = proto[name]
            proto[name] = function (...args) {
              const result = upload.apply(this, args)
              const src = args.at(-1)?.src
              if (src) window.uploadedTextures.add(new URL(src).pathname)
              return result
            }
          }
        """)
        page.goto("http://localhost:5173")
        page.locator('input[autocomplete="username"]').fill("zhang")
        password = page.locator('input[autocomplete="current-password"]')
        password.fill("demo1234")
        password.press("Enter")
        page.get_by_text("3D", exact=True).first.click()
        page.wait_for_function("""
          () => window.uploadedTextures.has('/textures/wall_plaster.jpg')
             && window.uploadedTextures.has('/textures/wood_living.jpg')
        """, timeout=15000)
        print(page.evaluate("Array.from(window.uploadedTextures)"))
        browser.close()


if __name__ == "__main__":
    check_first_3d()
