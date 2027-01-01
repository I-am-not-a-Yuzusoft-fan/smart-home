"""Synthetic conversation through the built UI. Never contact an external model."""

import datetime
import json
import re
import time

from playwright.sync_api import expect
from check_agent import chat_window, open_chat


def yield_recovery(page):
    page.set_viewport_size({"width": 390, "height": 844})
    with page.expect_response("**/api/agent") as first:
        chat = open_chat(page, "Dot")
    received = first.value.json()
    box = chat.get_by_label("Dot 指令")
    card = chat.get_by_label("Dot 方案确认")
    offer = chat.get_by_label("定时任务让位", exact=True)
    calls, changes = [], []

    def traffic(req):
        if req.url.endswith(("/api/agent/infer", "/api/butler/parse")):
            calls.append(req.post_data_json)
        if req.url.endswith("/api/agent/dot/switch"):
            changes.append(req.post_data_json)

    page.on("request", traffic)

    def click(title):
        chat.get_by_role("button", name=title, exact=True).click()

    def ask(text):
        box.fill(text)
        click("发送指令")

    chat.get_by_role("switch", name="全程 AI").click()
    click("开启全程 AI")
    ask("记住 备用钥匙在旧位置")
    card.get_by_label("补充修改要求").fill("备用钥匙在玄关蓝色抽屉")
    click("修改方案")
    expect(card).to_contain_text("备用钥匙在玄关蓝色抽屉")
    expect(card).not_to_contain_text("旧位置")
    click("确认保存")
    expect(chat.get_by_text("已保存 记忆")).to_be_visible()
    click("智能助手")
    agent = chat.get_by_label("输入管家指令")
    agent.fill("我让 Dot 记住的备用钥匙放在哪里")
    click("发送指令")
    expect(chat.get_by_text("私人记忆 · 备用钥匙在玄关蓝色抽屉")).to_be_visible()
    agent.fill("记住 阅读眼镜放在桃木柜里")
    click("发送指令")
    expect(chat.get_by_label("私人记忆确认")).to_be_visible()
    click("确认保存")
    expect(chat.get_by_text("已保存。智能助手和 Dot")).to_be_visible()
    with page.expect_response("**/api/agent") as refreshed:
        click("Dot")
    received = refreshed.value.json()
    ask("阅读眼镜放在哪儿了")
    expect(chat.get_by_text("私人记忆 · 阅读眼镜放在桃木柜里")).to_be_visible()
    assert not calls and not changes
    second = datetime.datetime.fromisoformat(received["now"].replace("Z", "+00:00")).second
    ask(f"{1 if second < 38 else 2}分钟后打开米家智能台灯")
    expect(card).to_contain_text("米家智能台灯")
    click("授权真机并发布")
    expect(card).to_have_count(0)
    expect(offer).to_be_visible(timeout=105000)
    assert not changes
    click("智能助手")
    agent.fill("刚才的定时任务为什么没亮")
    click("发送指令")
    expect(chat.get_by_text("可在 Dot 核对是否还能补执行")).to_be_visible()
    click("Dot")
    for question in ("为什么没有打开", "刚才的定时任务没有打开米家台灯", "米家台灯为什么没有打开", "米家台灯打开了吗"):
        ask(question)
        expect(box).to_be_enabled()
        expect(chat.get_by_role("log").get_by_text("没有下发指令").last).to_be_visible()
    assert len(calls) == 1 and not changes
    ask("换个说法解释一下")
    expect(chat.get_by_text("这项设计可以避免")).to_be_visible()
    assert "手动接管" in str(calls[-1]["history"])
    assert "桃木柜" not in str(calls) and "蓝色抽屉" not in str(calls)
    assert not page.evaluate("() => /桃木柜|蓝色抽屉/.test(JSON.stringify(sessionStorage))")
    assert "manual_yield" not in str(calls[-1]) and "retryBefore" not in str(calls[-1])
    click("核对并开启")
    expect(card).to_contain_text("手动接管")
    expect(card.get_by_label("补充修改要求")).to_have_count(0)
    assert len(changes) == 1 and "token" not in changes[0]
    click("拒绝")
    expect(card).to_have_count(0)
    expect(offer).to_have_count(0)
    assert len(changes) == 1
    click("定时任务")
    click("核对补执行")
    expect(card).to_contain_text("手动接管")
    assert len(changes) == 2
    assert card.evaluate("(el) => el.scrollWidth <= el.clientWidth + 1")
    page.screenshot(path=".cache/dot-recovery-mobile.png")
    with page.expect_response("**/api/agent/dot/switch") as confirmed:
        click("确认强制开启真机")
    assert confirmed.value.ok, confirmed.value.status
    proof = confirmed.value.json()
    assert proof["verified"] == "device" and proof["observation"]["capabilityKey"] == "on"
    assert proof["observation"]["value"] is True
    expect(chat.get_by_text("已按你的确认补执行")).to_be_visible()
    assert len(changes) == 3 and changes[-1].get("token")
    assert changes[0]["retry"] == changes[-1]["retry"]
    ask("米家台灯打开了吗")
    expect(chat.get_by_text("你确认后已补执行")).to_be_visible()
    print("Manual yield, four questions, follow-up chat, decline, explicit retry and verified receipt passed")


def daypart_edits(page):
    """Residential afternoon with a draft correcting PM to the following AM."""
    page.set_viewport_size({"width": 390, "height": 844})
    with page.expect_response("**/api/agent") as first:
        chat = open_chat(page, "Dot")
    now = datetime.datetime.fromisoformat(first.value.json()["now"].replace("Z", "+00:00"))
    today = now.date()
    tomorrow = today + datetime.timedelta(days=1)
    box = chat.get_by_label("Dot 指令")
    card = chat.get_by_label("Dot 方案确认")
    calls, previews, writes = [], [], []

    def observe(req):
        if req.url.endswith("/api/agent/infer"):
            calls.append(req.post_data_json)
        if req.url.endswith("/api/agent/dot/routines") and req.method == "POST":
            previews.append(req.post_data_json)
        if req.url.endswith(("/commands", "/api/agent/dot/switch")):
            writes.append(req.url)

    page.on("request", observe)

    def click(label):
        chat.get_by_role("button", name=label, exact=True).click()

    def send(text, editing=False):
        field = card.get_by_label("补充修改要求") if editing else box
        field.fill(text)
        click("修改方案" if editing else "发送指令")

    def check(day, clock, count):
        expect(card).to_contain_text(str(day), timeout=25000)
        expect(card).to_contain_text(clock)
        expect(card).to_contain_text("阅读灯")
        expect(card.locator("li strong")).to_have_text("关闭")
        expect(card.get_by_label("补充修改要求")).to_be_empty()
        assert len(previews) == count and all(cmd["op"] == "preview" for cmd in previews)
        assert not writes
        assert previews[-1]["draft"]["actions"][0]["itemId"] == previews[0]["draft"]["actions"][0]["itemId"]

    chat.get_by_role("switch", name="全程 AI").click()
    click("开启全程 AI")
    send("三点20的时候关闭阅读灯")
    check(today, "15:20", 1)
    send("改成凌晨的三点", True)
    check(tomorrow, "03:20", 2)
    expect(chat.get_by_text(re.compile("草稿改到明天 03:20"))).to_be_visible()
    send("就是改成凌晨三点20关闭阅读灯", True)
    check(tomorrow, "03:20", 3)
    page.screenshot(path=".cache/dot-daypart.png")
    send("改为今天凌晨三点", True)
    expect(card).to_have_count(0)
    expect(chat.get_by_text(re.compile("已经过了"))).to_be_visible()
    send("就是改成明天凌晨三点20关闭阅读灯")
    check(tomorrow, "03:20", 4)
    send("凌晨三点整", True)
    check(tomorrow, "03:00", 5)
    click("拒绝")
    expect(card).to_have_count(0)
    send("就是改成凌晨三点20关闭阅读灯")
    check(tomorrow, "03:20", 6)
    assert not previews[-1].get("id")
    click("拒绝")
    expect(card).to_have_count(0)
    assert len(calls) == 1
    # Defend against an older provider returning unrelated navigation.
    page.route("**/api/agent/infer", lambda r: r.fulfill(json={
        "tool": "list_routines", "steps": 1,
    }), times=1)
    send("那个动作想调到凌晨再执行")
    expect(box).to_be_enabled()
    expect(chat.get_by_role("button", name="返回对话")).to_have_count(0)
    send("查看定时任务")
    expect(chat.get_by_role("button", name="返回对话")).to_be_visible()
    assert len(previews) == 6 and not writes
    print("Daypart correction, retained minutes, explicit date, full restatement and intentional navigation passed")


def draft_edits(page):
    page.set_viewport_size({"width": 390, "height": 844})
    with page.expect_response("**/api/agent") as first:
        chat = open_chat(page, "Dot")
    snapshot = first.value.json()
    today = datetime.datetime.fromisoformat(snapshot["now"].replace("Z", "+00:00")).date()
    tomorrow = today + datetime.timedelta(days=1)
    box = chat.get_by_label("Dot 指令")
    card = chat.get_by_label("Dot 方案确认")
    calls, changes, requests = [], [], []

    def traffic(req):
        if req.url.endswith(("/api/agent/infer", "/api/butler/parse")):
            calls.append(req.post_data_json)
        if req.url.endswith(("/api/agent/dot/switch", "/commands")):
            changes.append(req.url)
        if req.method == "POST" and req.url.endswith("/api/agent/dot/routines"):
            requests.append(req.post_data_json)

    page.on("request", traffic)

    def click(title):
        chat.get_by_role("button", name=title, exact=True).click()

    def ask(text):
        box.fill(text)
        click("发送指令")

    def revise(text):
        card.get_by_label("补充修改要求").fill(text)
        expect(card.get_by_role("button", name="确认发布")).to_be_disabled()
        click("修改方案")

    def check(date, at, on=True):
        expect(card).to_contain_text(str(date), timeout=26000)
        expect(card).to_contain_text(at)
        expect(card).to_contain_text("阅读灯")
        expect(card.locator("li strong")).to_have_text("开启" if on else "关闭")
        assert not changes
        return requests[-1]["draft"]

    chat.get_by_role("switch", name="全程 AI").click()
    click("开启全程 AI")
    ask("明天21:55开启阅读灯，仅一次")
    initial = check(tomorrow, "21:55")
    revise("改成今天")
    corrected = check(today, "21:55")
    assert corrected == {**initial, "date": str(today)}
    revise("提前十分钟")
    amended = check(today, "21:45")
    assert "明天" not in amended["title"] and "21:55" not in amended["title"]
    expect(card).not_to_contain_text("21:55")
    assert len(calls) == 1 and all(r["op"] == "preview" for r in requests)
    assert len(requests) == 3 and not changes
    expect(card.get_by_label("补充修改要求")).to_be_empty()
    assert card.evaluate("(el) => el.scrollWidth <= el.clientWidth + 1")
    page.screenshot(path=".cache/dot-draft-revision.png")
    click("确认发布")
    expect(chat.get_by_text(re.compile("已发布 ·"))).to_be_visible()
    assert requests[-1]["op"] == "publish" and requests[-1]["draft"] == amended
    ask("现在几点")
    expect(chat.get_by_text(re.compile("家里现在是"))).to_be_visible()
    ask("22:05分关闭它")
    follow = check(today, "22:05", False)
    assert not requests[-1].get("id") and follow["actions"][0]["itemId"] == amended["actions"][0]["itemId"]
    assert len(calls) == 1
    click("拒绝")
    expect(card).to_have_count(0)
    ask("你还记得我刚才安排几点开启阅读灯吗？只回答开灯时刻。")
    expect(chat.get_by_role("log", name="Dot 对话记录").locator(":scope > div").last).to_contain_text("21:45", timeout=26000)
    expect(box).to_be_enabled(timeout=26000)
    assert len(calls) == 2 and "21:45" in json.dumps(calls[-1]["history"], ensure_ascii=False)
    assert not any("token" in turn or amended["actions"][0]["itemId"] in turn for turn in calls[-1]["history"])
    ask("22:12分关闭它")
    expect(chat.get_by_text(re.compile("只要补充房间"))).to_be_visible()
    ask("阅读灯")
    check(today, "22:12", False)
    revise("改为今天的01:15")
    expect(card).to_have_count(0)
    expect(chat.get_by_text(re.compile("01:15 已经过了"))).to_be_visible()
    ask("现在几点")
    expect(chat.get_by_text(re.compile("家里现在是")).last).to_be_visible()
    expect(box).to_be_enabled()
    ask("那就下午四点")
    check(today, "16:00", False)
    assert len(calls) == 2
    revise("调整一下时间")
    expect(chat.get_by_role("log", name="Dot 对话记录").locator(":scope > div").last).to_contain_text(re.compile("几点|时间|时刻|几时"), timeout=26000)
    expect(box).to_be_enabled(timeout=26000)
    ask("明天晚上八点半")
    check(tomorrow, "20:30", False)
    revise("改成明天5点15分")
    check(tomorrow, "05:15", False)
    revise("换到今天")
    expect(chat.get_by_text(re.compile("你指的是今天 17:15"))).to_be_visible()
    ask("对")
    check(today, "17:15", False)
    click("拒绝")
    expect(card).to_have_count(0)
    assert len(calls) == 3 and len([r for r in requests if r["op"] == "publish"]) == 1
    # The model disagreed with the household clock. Only an explicit
    # clarification tied to the independently parsed request can be resumed.
    page.route("**/api/agent/infer", lambda r: r.fulfill(json={
        "tool": "reply", "steps": 1, "text": "请核对", "plannedAt": snapshot["now"],
        "clockChoice": {"date": str(today), "minute": 1150, "clock": "19:10"},
    }), times=1)
    ask("今天19:10打开阅读灯")
    expect(chat.get_by_text(re.compile("模型提议的时间"))).to_be_visible()
    expect(card).to_have_count(0)
    ask("对")
    check(today, "19:10")
    def offline(route):
        route.abort()

    page.route("**/api/agent", offline)
    revise("改到明天")
    expect(chat.get_by_text(re.compile("仍保留这份草稿"))).to_be_visible(timeout=12000)
    expect(card).to_have_count(0)
    page.unroute("**/api/agent", offline)
    ask("明天")
    check(tomorrow, "19:10")
    click("拒绝")
    expect(card).to_have_count(0)
    assert len(calls) == 4 and len([r for r in requests if r["op"] == "publish"]) == 1
    assert not changes
    print("Draft revision, independent follow-up, reference, recall, scoped yes, clock conflict and interrupted refresh passed")


def long_conversation(page):
    """Long storage restore, transcript pagination and real request lengths."""
    chat = open_chat(page, "智能助手")

    def click(title):
        chat.get_by_role("button", name=title, exact=True).click()

    def send(dot, text):
        field = chat.get_by_label("Dot 指令" if dot else "输入管家指令")
        field.fill(text)
        path = "/api/agent/infer" if dot else "/api/butler/parse"
        with page.expect_response("**" + path) as res:
            click("发送指令")
        assert res.value.ok, res.value.status
        expect(field).to_be_enabled()
        return res.value.request.post_data_json

    toggle = chat.get_by_role("switch", name="全程 AI")
    toggle.click()
    click("开启全程 AI")
    send(False, "第一句")
    click("Dot")
    send(True, "第二句")
    # Populate only the two synthetic API logs that the app has just created.
    page.evaluate("""() => {
        const s=sessionStorage
        const turns = Array.from({length:1536},(_,i)=>String(i).padStart(4,'0'))
        const key=(suffix)=>Object.keys(s).find(k=>k.includes('"api"]') && k.endsWith(suffix))
        if(!key(':assistant') || !key(':dot')) throw Error('No test thread')
        s.setItem(key(':assistant'),JSON.stringify(turns.flatMap(n=>[
            {id:'u'+n,role:'user',text:'助手'+n,createdAt:1},
            {id:'a'+n,role:'assistant',text:'回应'+n,createdAt:2}
        ])))
        s.setItem(key(':dot'),JSON.stringify({
            messages:turns.flatMap(n=>[{user:true,text:'点点'+n},{text:'回答'+n}]),
            history:turns.map(n=>'用户 点点'+n+' 助手 回答'+n)
        }))
    }""")
    page.set_viewport_size({"width": 390, "height": 844})
    page.reload()
    for dot in (False, True):
        begin = time.perf_counter()
        chat = open_chat(page, "Dot" if dot else "智能助手")
        expect(toggle).to_be_checked()
        log = chat.get_by_role(
            "log", name="Dot 对话记录" if dot else "智能助手对话记录"
        )
        prefix = "点点" if dot else "助手"
        expect(log.get_by_text(prefix + "1535", exact=True)).to_be_visible()
        node_count = log.locator("*").count()
        landed = time.perf_counter()
        data = send(dot, "测试长窗口，接着聊。")
        duration = time.perf_counter() - landed
        print(
            f"{prefix} restore_ms={(landed - begin) * 1000:.0f} send_ms={duration * 1000:.0f} nodes={node_count} history={len(data['history'])}"
        )
        assert len(data["history"]) == 1536
        assert node_count < 1200
        more = log.get_by_role("button", name="显示更早的消息")
        more.scroll_into_view_if_needed()
        prior = log.locator(":scope > div").first
        current = prior.inner_text()
        top = prior.bounding_box()["y"]
        more.click()
        anchor = log.get_by_text(current.strip().splitlines()[-1], exact=True).last
        expect(anchor).to_be_visible()
        assert abs(anchor.bounding_box()["y"] - top) < 72
        assert log.locator("*").count() > node_count
        assert log.evaluate("el=>el.scrollWidth <= el.clientWidth+2")
    # Older clients only consented to four turns. Upgrading should preserve
    # the API log but keep it off the network until explicitly reconfirmed.
    page.evaluate("""() => {
        const s = sessionStorage
        const key = Object.keys(s).find(k=>k.endsWith(':mode') && k.startsWith('smarthome:butler-'))
        const grant = JSON.parse(s.getItem(key))
        if (grant.history !== 'session') throw Error('Missing mode')
        delete grant.history
        s.setItem(key, JSON.stringify(grant))
    }""")
    sent = []
    page.on(
        "request",
        lambda r: (
            sent.append(r.url)
            if r.url.endswith(("/api/agent/infer", "/api/butler/parse"))
            else None
        ),
    )
    page.reload()
    chat = chat_window(page)
    expect(chat.get_by_role("region", name="开启全程 AI")).to_be_visible()
    expect(toggle).not_to_be_checked()
    assert not sent
    click("开启全程 AI")
    expect(toggle).to_be_checked()
    click("智能助手")
    expect(chat.get_by_text("助手1535", exact=True)).to_be_visible()
    # Simulate the local, value-free signal emitted by a second tab after a
    # key change. No mock credentials are written or sent in this check.
    peer = page.context.new_page()
    try:
        peer.goto(page.url)
        peer.evaluate("localStorage.setItem('butler-keys-updated', String(Date.now()))")
        expect(toggle).not_to_be_checked()
        expect(chat.get_by_text("助手1535", exact=True)).to_have_count(0)
        assert not sent
        toggle.click()
        click("开启全程 AI")
        expect(chat.get_by_text("助手1535", exact=True)).to_be_visible()
    finally:
        peer.close()
    print(
        "Both session windows retained transcript and scroll position. Legacy consent and cross-tab revocation passed."
    )


def continuity(page):
    chat = open_chat(page, "智能助手")
    sent = []
    headers = {}
    page.on(
        "request",
        lambda r: (
            headers.update(
                {
                    k: v
                    for k, v in r.headers.items()
                    if k in ("x-agent-user", "x-agent-home", "x-agent-access")
                }
            )
            if r.url.endswith("/api/agent/infer")
            else None
        ),
    )
    page.on(
        "request",
        lambda r: (
            sent.append(r.post_data_json)
            if r.url.endswith(("/api/agent/infer", "/api/butler/parse"))
            else None
        ),
    )

    def click(name):
        chat.get_by_role("button", name=name, exact=True).click()

    def visible(phrase, timeout=7000):
        expect(chat.get_by_text(re.compile(phrase)).last).to_be_visible(timeout=timeout)

    def ask(prompt, dot=False, external=True, review=False):
        box = chat.get_by_label("Dot 指令" if dot else "输入管家指令")
        box.fill(prompt)
        count = len(sent)
        if external:
            path = "/api/agent/infer" if dot else "/api/butler/parse"
            with page.expect_response("**" + path) as req:
                click("发送指令")
            assert req.value.ok, (prompt, req.value.status, req.value.text()[:110])
        else:
            click("发送指令")
        if not review:
            expect(box).to_be_enabled()
        if not external:
            assert len(sent) == count, prompt
        return sent[count] if external else None

    def dashboard():
        response = page.request.get("/api/agent", headers=headers)
        assert response.ok, response.status
        return response.json()

    def item(name):
        return next(
            i for i in page.request.get("/api/items").json() if i["name"] == name
        )

    toggle = chat.get_by_role("switch", name="全程 AI")
    toggle.click()
    click("开启全程 AI")
    ask("琥珀色是我的配色方案")
    for i in range(7):
        ask(f"配色讨论第{i + 1}条")
    click("关闭管家对话框")
    chat = open_chat(page, "智能助手")
    expect(toggle).to_be_checked()
    history = ask("继续聊配色")["history"]
    assert len(history) == 8 and "琥珀色" in history[0]["user"]
    assert all("替代" not in t["assistant"] for t in history)
    visible("之前聊的是琥珀色")
    print("Agent 8 original turns preserved with no invented cancellation")

    before = item("空气净化器")
    ask("把书房的空气净化器放在书桌上")
    visible("不能摆上桌面|不适合|不能放")
    assert item("空气净化器") == before
    ask("那就放在书桌的左侧")
    visible("已移动.*空气净化器")
    after = item("空气净化器")
    assert after["x"] < item("书桌")["x"] and after != before
    review = chat.get_by_label("操作确认")
    ask("开启")
    expect(review).to_contain_text("空气净化器")
    click("拒绝")
    expect(review).to_have_count(0)

    ask("书桌台灯目前的亮度是多少", external=False)
    visible("当前亮度为 50%")
    h = ask("调到一半")["history"]
    assert "50%" not in str(h) and "已核对" in str(h)
    visible("减半到 25%")
    ask("对", external=False)
    expect(review).to_contain_text("书房台灯")
    expect(review).to_contain_text("25")
    click("确认控制")
    expect(review).to_have_count(0)
    ask("书房台灯亮度是多少", external=False)
    visible("当前亮度为 25%")
    h = ask("十分钟后开启客厅主灯")["history"]
    assert "25%" not in str(h)
    expect(review).to_have_count(0)
    print(
        "Target, spatial correction, refusal, disambiguation and confirmed 50 to 25 passed"
    )

    click("Dot")
    ask("雾蓝色是我喜欢的颜色", True)
    for i in range(7):
        ask(f"再聊聊颜色第{i + 1}条", True)
    page.reload()
    chat = open_chat(page, "Dot")
    expect(chat.get_by_role("switch", name="全程 AI")).to_be_checked()
    payload = ask("继续说说那件事", True)
    assert len(payload["history"]) >= 8 and "雾蓝色" in payload["history"][0]
    assert "琥珀色" not in str(payload)
    visible("你提到了雾蓝色")
    ask("核对异常模拟", True)
    visible("这次没有更改，想查哪个房间")
    ask("现在几点", True, external=False)
    visible("家里现在是")
    data = dashboard()
    assert not data.get("routines") and all(
        not data["tools"].get(k)
        for k in ("schedule", "reminders", "memory", "control", "physical")
    )
    now = datetime.datetime.fromisoformat(data["now"].replace("Z", "+00:00"))
    delay = 1 if now.second < 38 else 2
    draft = ask(f"{delay}分钟后关闭客厅主灯", True, review=True)
    assert "核对异常模拟" in str(draft["history"]) and "家里现在是" in str(
        draft["history"]
    )
    card = chat.get_by_label("Dot 方案确认")
    expect(card).to_contain_text("客厅主灯")
    expect(card).to_contain_text("关闭")
    assert not dashboard().get("routines")
    click("确认发布")
    expect(card).to_have_count(0)
    visible("已发布 · 关闭客厅主灯")
    data = dashboard()
    assert len(data["routines"]) == 1 and data["routines"][0]["repeat"] == "once"
    task = data["routines"][0]
    assert not task["actions"][0]["on"] and not task["completed"]
    assert data["tools"]["schedule"]
    assert not any(
        data["tools"].get(k) for k in ("reminders", "memory", "control", "physical")
    )
    start = len(sent)
    ask("关闭后提醒我已经关闭", True, external=False)
    visible("我会在这个 Dot 窗口跟进")
    ask("还在跟进吗", True, external=False)
    visible("这个窗口正在跟进任务回执")
    ask("关闭了吗", True, external=False)
    visible("还没到执行时间")
    visible("已收到成功回执", timeout=105000)
    ask("关闭了吗", True, external=False)
    visible("已收到成功回执")
    assert len(sent) == start
    data = dashboard()
    completed = data["routines"][0]
    assert completed["completed"] == 1 and completed["id"] == task["id"]
    assert next(i for i in data["items"] if i["name"] == "客厅主灯")["on"] is False
    followup = ask("能说一下刚才任务的缘由吗", True)
    serialized = json.dumps(followup.get("history", []), ensure_ascii=False)
    assert task["id"] not in serialized and "已收到成功回执" not in serialized
    print(
        "Dot long conversation, repaired tool arguments, first publish, real deadline and one receipt passed"
    )
