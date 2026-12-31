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
    # A key alone does not give all model versions image access.
    expect(models.locator("option:checked")).to_contain_text("识图")
    models.select_option("deepseek-v4-pro")
    expect(models.locator("option:checked")).not_to_contain_text("识图")
    models.select_option("deepseek-flash")
    expect(models.locator("option:checked")).to_contain_text("识图")
    toggle.click()
    expect(chat.get_by_text(re.compile("请先在右上角 Bot"))).to_be_visible()
    click("取消")
    providers.select_option("openai")
    models.select_option("gpt-4.1")
    toggle.click()
    expect(chat.get_by_role("button",name="Agent",exact=True)).to_have_count(0)
    expect(chat.get_by_role("button",name="AI 控制",exact=True)).to_have_count(0)
    expect(chat.get_by_role("button",name="智能助手",exact=True)).to_be_visible()
    expect(chat.get_by_role("checkbox")).to_have_count(0)
    page.screenshot(path=".cache/chat-consent.png")
    click("开启全程 AI")
    expect(toggle).to_be_checked()
    expect(chat.get_by_role("button", name="外发预览")).to_have_count(0)
    field=chat.get_by_label("输入管家指令")
    def send(message,status=200):
        field.fill(message)
        with page.expect_response("**/api/butler/parse") as res:
            click("发送指令")
        assert res.value.status==status, (message,res.value.status,res.value.text()[:250])
        data=res.value.request.post_data_json
        assert data["direct"] and data["shareDevices"] and data["fullEditor"]
        assert "canvas" in data and not data["forceFallback"]
        return data

    def skills():
        click("内置技能")
        dialog=page.get_by_role("dialog",name=re.compile("内置技能"))
        expect(dialog.get_by_role("button",name="离家检查",exact=True)).to_be_visible()
        return dialog
    # Discovery must not send an example or a checkup to the provider.
    actions=[]
    def capture(req):
        if req.method=="POST":
            actions.append(req.url)
    page.on("request",capture)
    page.set_viewport_size({"width":320,"height":568})
    menu=skills()
    page.screenshot(path=".cache/skills-phone.png")
    menu.get_by_role("button",name="调节设备",exact=True).click()
    expect(field).to_have_value(re.compile(r"^\$controls .*60%"))
    field.fill("")
    page.set_viewport_size({"width":1366,"height":860})
    with page.expect_response("**/api/agent/checkup") as read:
        skills().get_by_role("button",name="离家检查",exact=True).click()
    assert read.value.ok
    expect(chat.get_by_text(re.compile("全屋只读检查"))).to_be_visible()
    assert not actions
    page.remove_listener("request",capture)
    # Stop while the model response is still pending. A late, valid edit must not run.
    blocked=[]
    page.route("**/api/butler/parse",lambda pending:blocked.append(pending),times=1)
    field.fill("画一面墙")
    field.press("Shift+Enter")
    field.press_sequentially("长三米")
    expect(field).to_have_value("画一面墙\n长三米")
    with page.expect_request("**/api/butler/parse"):
        field.press("Enter")
    click("停止生成")
    expect(chat.get_by_text(re.compile("已停止等待"))).to_be_visible()
    assert blocked
    blocked[0].fulfill(json={"edit":{"op":"addWall","ax":0,"ay":0,"bx":300,"by":0,"thickness":15}})
    expect(chat.get_by_role("button",name="发送指令")).to_be_visible()
    assert not page.request.get("/api/plan").json()["walls"]
    assert not send("聊聊读书")["history"]
    assert send("继续上一条建议")["history"][0]["assistant"]=="读书时听轻音乐。"
    expect(chat.get_by_text("读书时可以搭配雨声。",exact=True)).to_be_visible()
    send("模拟不可用",502)
    expect(chat.get_by_text(re.compile("模型请求失败")).first).to_be_visible()
    models.select_option("gpt-4.1-mini")
    click("开启全程 AI")
    data=send("换个模型继续刚才的话题")
    assert data["expectedModel"]=="gpt-4.1-mini"
    assert data["history"][-1]["user"]=="模拟不可用" and "模型请求失败" in data["history"][-1]["assistant"]
    assert any("读书时听轻音乐" in t["assistant"] for t in data["history"])
    def positions():
        return sorted(i["x"] for i in page.request.get("/api/items").json())
    def plan():
        return page.request.get("/api/plan").json()
    def edit(message,path="**/api/agent/plan"):
        with page.expect_response(lambda r: r.request.method not in ("GET","HEAD") and re.fullmatch(path.replace("**",".*"),r.url)) as write:
            task=send(message)
        assert write.value.ok, write.value.text()
        assert write.value.request.headers.get("x-agent-editor")=="1"
        expect(chat.get_by_role("button",name="撤回上一步")).to_be_enabled()
        expect(chat.get_by_role("button",name=re.compile("^确认(移动|导入)"))).to_have_count(0)
        return task
    def undo(message="撤回上一步"):
        field.fill(message)
        with page.expect_response("**/api/plan/history") as write:
            click("发送指令")
        assert write.value.status==204,write.value.text()
        assert write.value.request.headers.get("x-agent-undo")=="1"
        expect(chat.get_by_role("button", name="发送指令")).to_be_disabled()
    def review(message,confirm,path=None):
        send(message)
        expect(chat.get_by_label("操作确认")).to_be_visible()
        if path:
            with page.expect_response(lambda r:r.request.method=="DELETE" and path in r.url) as res:
                click(confirm)
            assert res.value.ok, res.value.text()
            h=res.value.request.headers
            assert h["x-agent-confirm"]==h["x-plan-revision"]
            expect(chat.get_by_role("button",name="撤回上一步")).to_be_enabled()
        else:
            click("拒绝")
            expect(chat.get_by_label("操作确认")).to_have_count(0)
    # A floating panel must be draggable without moving or resizing the actual editor.
    stage=page.locator('main[data-agent-canvas=editor] .konvajs-content')
    initial=stage.bounding_box()
    box=chat.bounding_box()
    handle=chat.locator("[data-chat-handle]").bounding_box()
    x,y=handle["x"]+42,handle["y"]+15
    step=-120 if box["x"]>150 else 120
    page.mouse.move(x,y)
    page.mouse.down()
    page.mouse.move(x+step,y,steps=5)
    page.mouse.up()
    assert abs(chat.bounding_box()["x"]-box["x"])>80
    assert stage.bounding_box()["width"]==initial["width"]
    page.mouse.dblclick(x+step,y)
    assert abs(chat.bounding_box()["x"]-box["x"])<4
    click("收起对话")
    expect(field).not_to_be_visible()
    click("展开对话")
    expect(toggle).to_be_checked()
    edit("画个有茶几的客厅，5米乘4米，灯放在茶几上")
    assert positions()==[210,210] and len(plan()["walls"])==4
    chat.get_by_label("画布物品").select_option(label="茶几 · 客厅")
    expect(chat.get_by_label("选中物品详情")).to_contain_text("茶几")
    task=edit("把它往右移动20厘米")
    assert [i["name"] for i in task["canvas"]["items"] if i.get("selected")]==["茶几"]
    assert all("id" not in i and "attrs" not in i for i in task["canvas"]["items"])
    assert positions()==[230,230]
    page.screenshot(path=".cache/merged-room.png")
    undo("这个画的不对")
    assert positions()==[210,210]
    review("打开小灯","确认控制")
    send("打开小灯")
    with page.expect_response(lambda r: r.url.endswith("/commands") and r.request.method=="POST") as result:
        click("确认控制")
    assert result.value.status==202,result.value.text()
    receipt=result.value.json()
    assert receipt["verified"]=="simulator" and receipt["value"] is True
    assert receipt["requestId"]==result.value.request.post_data_json["requestId"]
    expect(chat.get_by_text(re.compile("设备已执行.*仿真状态已核对"))).to_be_visible()
    assert positions()==[210,210]
    edit("把客厅改名为起居室","**/api/rooms/**")
    assert plan()["rooms"][0]["name"]=="起居室"
    undo()
    edit("把茶几转九十度","**/api/items/**")
    assert any(i["name"]=="茶几" and i["rotation"]==90 for i in page.request.get("/api/items").json())
    undo()
    edit("复制茶几到右边","**/api/plan/selection")
    assert positions()==[210,210,330]
    undo()
    edit("在屋外画一面墙","**/api/walls")
    assert len(plan()["walls"])==5
    undo()
    edit("加一张沙发","**/api/items")
    assert len(positions())==3
    review("删除第一件家具","确认删除","/api/items/")
    assert len(positions())==2
    undo()
    assert len(positions())==3
    undo()
    assert len(positions())==2
    edit("把第一面墙加厚到18厘米","**/api/walls/**")
    assert any(w["thickness"]==18 for w in plan()["walls"])
    undo()
    edit("在第一面墙开窗","**/api/openings")
    assert len(plan()["openings"])==1
    edit("窗宽改为90厘米","**/api/openings/**")
    assert plan()["openings"][0]["width"]==90
    undo()
    review("删除刚才的窗户","确认删除","/api/openings/")
    assert not plan()["openings"]
    undo()
    assert len(plan()["openings"])==1
    send("删除整个客厅")
    check=chat.get_by_label("操作确认")
    expect(check).to_contain_text("4 面独立墙")
    expect(check).to_contain_text("1 处门窗")
    assert len(plan()["walls"])==4
    click("拒绝")
    assert len(plan()["walls"])==4
    send("删除整个客厅")
    with page.expect_response("**/api/plan/selection") as drop:
        click("确认删除")
    assert drop.value.ok and len(drop.value.request.post_data_json["wallIds"])==4
    assert not plan()["walls"] and not plan()["staleRooms"] and not plan()["rooms"]
    assert len(positions())==2
    expect(chat.get_by_role("button",name="撤回上一步")).to_be_enabled()
    undo()
    assert plan()["rooms"][0]["name"]=="客厅" and len(plan()["openings"])==1
    send("删除第一面墙")
    check=chat.get_by_label("操作确认")
    check.get_by_label("补充修改要求").fill("只删窗户")
    expect(check.get_by_role("button",name="确认删除")).to_be_disabled()
    click("修改方案")
    expect(check).to_contain_text("偏移")
    assert len(plan()["walls"])==4 and len(plan()["openings"])==1
    click("拒绝")
    review("删除第一面墙","确认删除")
    assert len(plan()["walls"])==4
    send("删除第一面墙")
    expect(chat.get_by_label("操作确认")).to_contain_text("门窗")
    page.screenshot(path=".cache/merged-confirm.png")
    with page.expect_response(lambda r:r.request.method=="DELETE" and "/api/walls/" in r.url) as deleted:
        click("确认删除")
    assert deleted.value.ok and len(plan()["walls"])==3 and not plan()["openings"]
    undo()
    assert len(plan()["walls"])==4 and len(plan()["openings"])==1
    undo()
    undo()
    assert not plan()["walls"] and not positions()
    if os.environ.get("RUN_OPS_EXPORT") == "1":
        # Use only the demonstration pair from the pinned operations tree.
        # No network, user files, keys or real scan endpoints are involved.
        from subprocess import check_output

        source = (
            "92d6af38de73232468e89dd40c11f65c9efec41e:ops/cloud-deploy/demo-export/"
        )

        def check_export(png):
            files = [
                dict(
                    name=name,
                    mimeType=mime,
                    buffer=check_output(["git", "show", source + name]),
                )
                for name, mime in [
                    (png, "image/png"),
                    ("demo-items.json", "application/json"),
                ]
            ]
            original = json.loads(files[1]["buffer"])["items"]
            assert len(original) == 25
            requests = []

            def outbound(request):
                if request.url.endswith(
                    ("/api/butler/parse", "/api/agent/infer", "/commands")
                ):
                    requests.append(request.url)

            page.on("request", outbound)
            with page.expect_file_chooser() as chooser:
                click("一键导入户型与家具")
            chooser.value.set_files(files)
            card = chat.get_by_label("等待设备绑定")
            expect(card).to_be_visible(timeout=30000)
            expect(card).to_contain_text("米家智能台灯")
            inventory = page.request.get("/api/items").json()
            restored = plan()
            assert not requests
            assert (
                len(restored["walls"]),
                len(restored["rooms"]),
                len(restored["openings"]),
            ) == (10, 6, 12), (
                len(restored["walls"]),
                len(restored["rooms"]),
                len(restored["openings"]),
            )
            assert (
                sorted(o["kind"] for o in restored["openings"])
                == ["door"] * 6 + ["window"] * 6
            )
            expected = {
                i["name"]: i["typeKey"]
                for i in original
                if i["typeKey"] != "mijia_desk_lamp"
            }
            assert (
                len(inventory) == 24
                and {i["name"]: i["typeKey"] for i in inventory} == expected
            )
            xs = [w[k] for w in restored["walls"] for k in ("ax", "bx")]
            ys = [w[k] for w in restored["walls"] for k in ("ay", "by")]
            span = (max(xs) - min(xs), max(ys) - min(ys))
            labels = sorted(r.get("name", "") for r in restored["rooms"])
            anchored = sum(bool(row.get("wallId")) for row in inventory)
            print(
                "Operations import", png, span, labels, "anchored", anchored, flush=True
            )
            page.screenshot(path=".cache/legacy-imported.png")
            click("收起对话")
            expect(card).not_to_be_visible()
            page.screenshot(path=f".cache/legacy-{png}")
            click("展开对话")
            expect(card).to_be_visible()
            assert span == (980, 540), span
            assert set(labels) == {"书房", "主卧", "客厅", "阳台", "厨房", "卫生间"}, (
                labels
            )
            assert anchored >= 5
            expected_rooms = {
                i["name"]: i["roomName"] for i in original if i.get("roomName")
            }
            assert all(
                i.get("roomName") == expected_rooms[i["name"]]
                for i in inventory
                if i["name"] in expected_rooms
            )
            click("跳过待绑定设备")
            expect(field).to_be_visible()
            undo()
            assert not plan()["walls"] and not positions() and not requests
            page.remove_listener("request", outbound)
            print(
                "Operations demo restored 10 walls, 6 rooms, 12 openings and 24 items; one manual scan deferred, undo passed"
            )

        for png in ("demo-floorplan-clean.png", "demo-floorplan.png"):
            check_export(png)
    def pick_sample():
        click("更多工具")
        with page.expect_file_chooser() as chooser:
            click("模型识图")
        chooser.value.set_files(Path("frontend/public/underlays/samples/synthetic/one-bed-45.png"))
        expect(chat.get_by_label("模型识图授权")).to_be_visible()
        expect(chat.get_by_role("button", name="物品记忆", exact=True)).not_to_be_visible()
    pick_sample()
    with page.expect_response("**/api/agent/plan") as committed:
        response=submit()
    assert response.json()["steps"]==1 and len(response.json()["draft"]["walls"])==8
    assert committed.value.ok and len(plan()["walls"])==7
    assert "original" not in response.request.post_data_json and "one-bed" not in response.request.post_data
    assert len(plan()["rooms"])==4 and len(plan()["openings"])==9
    expect(chat.get_by_text(re.compile("原图墙线已校正"))).to_be_visible()
    undo()
    assert not positions() and not plan()["walls"]
    print("offline image replay 1 step, 8 -> 7 walls, 4 rooms and 9 openings, undo passed")
    field.fill("简化为一个客厅，放置桌子和灯")
    pick_sample()
    assert not positions()
    with page.expect_response("**/api/agent/plan") as vision:
        response=submit()
    assert response.request.post_data_json["imageConsent"] and vision.value.ok
    assert positions()==[210,210]
    expect(chat.get_by_role("button",name="撤回上一步")).to_be_enabled()
    click("Dot")
    def dot_send(prompt):
        chat.get_by_label("Dot 指令").fill(prompt)
        click("发送指令")
    def stored():
        return page.request.get("/api/agent",headers=agent_headers).json().get("routines",[])
    with page.expect_response("**/api/agent/checkup") as report:
        dot_send("离家检查")
    assert report.value.ok
    expect(chat.get_by_text(re.compile("全屋只读检查"))).to_be_visible()
    menu=skills()
    menu.get_by_role("button",name="定时流程",exact=True).click()
    expect(chat.get_by_label("Dot 指令")).to_have_value(re.compile(r"^\$routines "))
    with page.expect_request("**/api/agent/infer") as first:
        dot_send("测试停止请求")
    assert "全屋只读检查" not in first.value.post_data
    click("停止生成")
    expect(chat.get_by_label("Dot 指令")).to_be_enabled()
    expect(chat.get_by_label("Dot 指令")).to_have_value("测试停止请求")
    dot_send("我喜欢暖光，能给点光线建议吗？")
    expect(chat.get_by_text(re.compile("阅读偏好是暖光"))).to_be_visible()
    click("智能助手")
    click("Dot")
    expect(chat.get_by_text(re.compile("阅读偏好是暖光"))).to_be_visible()
    dot_send("再说明一下上个问题")
    expect(chat.get_by_text(re.compile("足够的照度"))).to_be_visible()
    expect(chat.get_by_text("过期回复不应展示")).to_have_count(0)
    dot_send("把小灯亮度改成65%")
    card=chat.get_by_label("Dot 方案确认")
    expect(card).to_contain_text("65%")
    with page.expect_response("**/api/agent/dot/switch") as adjusted:
        click("确认执行")
    assert adjusted.value.ok,adjusted.value.text()
    expect(chat.get_by_text(re.compile("已执行.*65%"))).to_be_visible()
    dot_send("帮我配置一套5回家流程")
    expect(card).to_contain_text("17:00")
    assert not stored()
    def reachable(button, width, height):
        button.scroll_into_view_if_needed()
        button.click(trial=True,timeout=2500)
        b=button.bounding_box()
        assert b["x"]>=-1 and b["x"]+b["width"]<=width+1 and b["y"]>=-1 and b["y"]+b["height"]<=height+1,(width,height,b)
    for width,height in [(320,568),(390,844),(768,1024),(844,390),(568,320),(1366,860)]:
        page.set_viewport_size({"width":width,"height":height})
        expect(card).to_be_visible()
        reachable(card.get_by_role("button",name="确认发布",exact=True),width,height)
        reachable(card.get_by_role("button",name="拒绝",exact=True),width,height)
        page.screenshot(path=f".cache/routine-{width}x{height}.png")
    card.get_by_label("补充修改要求").fill("改成工作日六点")
    expect(card.get_by_role("button",name="确认发布")).to_be_disabled()
    click("修改方案")
    expect(card).to_contain_text("18:00")
    expect(card).to_contain_text("工作日")
    assert not stored()
    page.screenshot(path=".cache/dot-publish.png")
    click("确认发布")
    expect(chat.get_by_text(re.compile("已发布 · 回家流程"))).to_be_visible()
    assert stored()[0]["actions"][0]["minute"]==1080
    scenes = page.get_by_label("我的 Dot 定时任务", exact=True)
    expect(scenes).to_contain_text("回家流程")
    expect(scenes).to_contain_text("18:00")
    publication = stored()
    assert len(publication) == 1
    # Return to the same thread after an unrelated mode switch. A bogus
    # model ACK or a wrong action does not become a replacement ticket.
    click("智能助手")
    click("Dot")
    dot_send("把刚才的改到晚上九点")
    expect(chat.get_by_text(re.compile("改变了你没有指定"))).to_be_visible()
    expect(card).to_have_count(0)
    expect(chat.get_by_text(re.compile("模型虚构"))).to_have_count(0)
    assert stored() == publication
    dot_send("把刚才的改到，呃……")
    expect(chat.get_by_text(re.compile("回家流程要改到几点"))).to_be_visible()
    expect(card).to_have_count(0)
    assert stored() == publication
    click("智能助手")
    click("Dot")
    with page.expect_request("**/api/agent/infer") as editing:
        dot_send("嗯，那就晚上八点吧")
    assert editing.value.post_data_json["prompt"] == "嗯，那就晚上八点吧"
    assert editing.value.post_data_json["editingRoutineId"] == publication[0]["id"]
    expect(card).to_contain_text("替换原任务")
    expect(card).to_contain_text("20:00")
    expect(card).to_contain_text("工作日")
    expect(card).to_contain_text("回家流程")
    assert stored() == publication
    with page.expect_response("**/api/agent/dot/routines") as revised:
        click("确认发布")
    assert revised.value.ok
    expect(scenes).to_contain_text("20:00")
    row = stored()
    assert len(row) == 1 and row[0]["id"] != publication[0]["id"]
    assert revised.value.json()["publishedRoutineId"] == row[0]["id"]
    assert row[0]["actions"] == [{**publication[0]["actions"][0], "minute": 1200}]
    assert row[0]["repeat"] == "weekdays"

    # A natural-language lifecycle command targets a receipt (or one exact
    # title). It still needs a human decision and an actual server response.
    # Exercise a change of mind during a destructive review on a phone.
    dot_send("删除刚才的任务")
    expect(card).to_contain_text("删除这条任务")
    expect(card).to_contain_text("20:00")
    assert stored() == row
    page.set_viewport_size({"width": 320, "height": 568})
    reachable(card.get_by_role("button", name="确认删除", exact=True), 320, 568)

    def model_fits(select):
        return select.evaluate("""el => {
            const style = getComputedStyle(el)
            const c = document.createElement('canvas').getContext('2d')
            c.font = [style.fontWeight, style.fontSize, style.fontFamily].join(' ')
            const label = el.selectedOptions[0].text
            return c.measureText(label).width + parseFloat(style.paddingLeft) + 20 <= el.clientWidth
        }""")

    assert model_fits(models), "Selected model label cropped on small phone"
    assert model_fits(providers), "Provider label cropped on small phone"
    card.get_by_label("补充修改要求").fill("改为暂停")
    expect(card.get_by_role("button", name="确认删除")).to_be_disabled()
    click("修改方案")
    expect(card).to_contain_text("暂停这条任务")
    assert stored() == row
    reachable(card.get_by_role("button", name="确认暂停", exact=True), 320, 568)
    page.screenshot(path=".cache/dot-manage-mobile.png")
    page.set_viewport_size({"width": 1366, "height": 860})
    with page.expect_response("**/api/agent/dot/routines") as stopped:
        click("确认暂停")
    assert stopped.value.ok
    assert stopped.value.request.post_data_json["op"] == "pause"
    assert stopped.value.request.post_data_json["id"] == row[0]["id"]
    expect(scenes).to_contain_text("已暂停")
    assert stored()[0]["paused"]
    dot_send("恢复刚才的任务")
    expect(card).to_contain_text("重新启用")
    click("拒绝")
    assert stored()[0]["paused"]
    dot_send("恢复刚才的任务")
    expect(card).to_contain_text("重新启用")
    with page.expect_response("**/api/agent/dot/routines") as restarted:
        click("确认发布")
    assert restarted.value.ok
    expect(scenes).to_contain_text("已发布")
    after_resume = stored()
    assert len(after_resume) == 1 and not after_resume[0]["paused"]
    assert after_resume[0]["actions"] == row[0]["actions"]
    assert after_resume[0]["id"] != row[0]["id"]
    dot_send("先暂停刚才的任务")
    expect(card).to_contain_text("暂停这条任务")
    click("拒绝")
    assert stored() == after_resume
    print(
        "Dot lifecycle: withdraw, delete-to-pause, decline, restore and receipt renewal passed"
    )

    def task_button(label):
        scenes.get_by_role("button", name=label, exact=True).click()
        expect(chat).to_be_visible()

    task_button("暂停任务")
    expect(scenes).to_contain_text("已暂停")
    assert stored()[0]["paused"]
    task_button("核对并恢复")
    task_button("拒绝")
    expect(scenes).to_contain_text("已暂停")
    assert stored()[0]["paused"]
    task_button("核对并恢复")
    task_button("确认恢复")
    expect(scenes).to_contain_text("已发布")
    assert not stored()[0]["paused"]
    click("定时任务")
    click("暂停任务")
    expect(chat.get_by_text("已暂停", exact=True)).to_be_visible()
    assert stored()[0]["paused"]
    expect(scenes).to_contain_text("已暂停")
    click("核对并恢复")
    expect(card).to_contain_text("20:00")
    click("拒绝")
    click("定时任务")
    click("删除任务")
    click("确认删除")
    expect(chat.get_by_text("0 / 16 个任务")).to_be_visible()
    assert not stored()
    click("返回对话")
    dot_send("把刚才的改到晚上八点")
    expect(chat.get_by_text(re.compile("你想修改哪条定时任务"))).to_be_visible()
    expect(card).to_have_count(0)
    assert not stored()
    dot_send("每天9:05关厨房的灯")
    expect(
        chat.get_by_text(
            re.compile("指定的房间|找不到|没有找到|没有.*厨房|未找到|不符|匹配")
        )
    ).to_be_visible()
    expect(card).to_have_count(0)
    assert not stored()
    toggle.click()
    dot_send("帮我每天9:00关灯")
    expect(card).to_contain_text("09:00")
    expect(card).to_contain_text("关闭")
    click("拒绝")
    assert not stored()
    dot_send("帮我每天9:00关灯")
    expect(card).to_contain_text("09:00")
    click("确认发布")
    expect(card).to_have_count(0)
    local_jobs = stored()
    assert len(local_jobs) == 1
    dot_send("帮我删掉刚才的任务")
    expect(card).to_contain_text("删除这条任务")
    assert stored() == local_jobs
    with page.expect_response("**/api/agent/dot/routines") as removed:
        click("确认删除")
    assert removed.value.ok and removed.value.request.post_data_json["op"] == "remove"
    assert removed.value.request.post_data_json["id"] == local_jobs[0]["id"]
    expect(card).to_have_count(0)
    assert not stored()
    print("Dot local receipt and confirmed chat deletion passed")
    click("智能助手")
    toggle.click()
    click("开启全程 AI")
    undo("这次画错了")
    toggle.click()
    expect(toggle).not_to_be_checked()
    field.fill("打开客厅主灯")
    with page.expect_response("**/api/butler/parse") as local:
        click("发送指令")
    assert local.value.request.post_data_json["forceFallback"] and "canvas" not in local.value.request.post_data_json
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
    chat = open_chat(page, "智能助手")
    expect(toggle).not_to_be_checked()
    field.fill("这个画得不对")
    click("发送指令")
    expect(chat.get_by_text(re.compile("本页没有可撤回")).last).to_be_visible()
    b=field.bounding_box()
    assert b["y"]+b["height"]<844
    assert chat.bounding_box()["y"]>=0,chat.bounding_box()
    click("收起对话")
    assert chat.bounding_box()["height"]<90,chat.bounding_box()
    click("展开对话")
    expect(field).to_be_visible()
    page.screenshot(path=".cache/merged-mobile.png")
    for width,height in [(320,568),(568,320),(844,390),(768,1024)]:
        page.set_viewport_size({"width":width,"height":height})
        expect(field).to_be_visible()
        reachable(field,width,height)
        reachable(chat.get_by_role("combobox",name="服务商"),width,height)
        reachable(chat.get_by_role("combobox",name="模型版本"),width,height)
        page.screenshot(path=f".cache/assistant-{width}x{height}.png")
    print("unified chat, manual control, scoped editor, drag, vision, window and wall deletion, chained undo, mobile and Dot passed")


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
