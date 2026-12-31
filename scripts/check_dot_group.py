"""Concurrent Dot and atomic scene checks. Disposable local lab databases only."""

from concurrent.futures import ThreadPoolExecutor
from collections import Counter
import json
import math
from pathlib import Path
import secrets
import sys
from threading import Barrier
import time
from uuid import uuid4

from check_agent_group import LocalGroup
from check_release import create, expect
from micro_lab import require, require_local


def scene(version):
    return dict(version=version, automatic=True, walls=[
        dict(ax=x, ay=y, bx=a, by=b, thickness=10) for x, y, a, b in
        [(0, 0, 980, 0), (0, 600, 980, 600), (0, 0, 0, 600), (980, 0, 980, 600)]],
        items=[dict(name=f"device-{i}", typeKey="lamp" if i == 0 else "desk",
                    x=80+185*(i % 5), y=60+120*(i // 5), roomName="study") for i in range(25)])


def race(app, requests, path):
    start = Barrier(len(requests))

    def worker(spec):
        actor, body = spec
        start.wait(timeout=15)
        before = time.monotonic()
        status, _, _ = app.request(path, body, **actor)
        return status, round((time.monotonic()-before)*1000, 2)

    with ThreadPoolExecutor(max_workers=len(requests)) as pool:
        outputs = list(pool.map(worker, requests))
    codes = Counter(code for code, _ in outputs)
    times = sorted(elapsed for _, elapsed in outputs)
    return dict(status=dict(codes), p95=times[math.ceil(.95*len(times))-1], max=times[-1])


def run(report):
    require_local()
    with LocalGroup() as lab:
        green = lab.start("latest")
        lab.activate("paused")
        lab.activate("latest")
        green.wait(True)
        report["channel"] = lab.sql("SELECT active_channel FROM deployment_guard WHERE singleton")
        report["stage"] = "register"
        people = []
        plans = []
        for i in range(12):
            admin = i % 4 == 0
            name, password = "test_dot_" + str(i), secrets.token_hex(20)
            _, _, cookie = create(green, lab, name, "admin" if admin else "member", password=password)
            if not admin:
                expect(green, 200, "/api/household/bind", {"inviteToken": invite}, cookie)
            user, cookie = expect(green, 200, "/api/auth/login", {"username": name, "password": password})
            actor = dict(agent=user, cookie=cookie, page={"id": str(uuid4())})
            user["agentRevision"] = 0
            grant = dict(enabled=True, dot=True, memory=True, reminders=True, inventory=True, control=True)
            if admin:
                invite = user["inviteToken"]
                grant.update(trace=True, **{"import": True})
            dashboard, _ = expect(green, 200, "/api/agent/tools", grant, method="PUT", **actor)
            user["agentRevision"] = dashboard["revision"]
            people.append(actor)
            if admin:
                plan, _ = expect(green, 200, "/api/plan", **actor)
                require(actor["page"]["revision"], "Missing production layout revision")
                draft = scene(plan["version"])
                proposal, _ = expect(green, 200, "/api/agent/plan/preview", draft, **actor)
                require(len(proposal["layout"]["objects"]) == 25, "Incomplete preview")
                draft["token"] = proposal["token"]
                plans.extend([(actor, draft)] * 2)
        require(lab.sql("SELECT count(*) FROM item") == "0", "Preview wrote to the inventory")
        report["stage"] = "double-import"
        report["scene"] = race(green, plans, "/api/agent/plan")
        require(report["scene"]["status"] == {200: 3, 409: 3}, "Stale scene applied")
        require(lab.sql("SELECT count(*) FROM item") == "75", "Partial import")
        report["stage"] = "shared-profile-revision"
        changes = [(actor, {"op": "add", "text": f"private-{i:02}-{n}", "minute": 0})
                   for i, actor in enumerate(people) for n in range(2)]
        report["journal"] = race(green, changes, "/api/agent/dot")
        require(report["journal"]["status"] == {200: 12, 409: 12}, "Lost journal update")
        report["stage"] = "privacy"
        requests = []
        for i, actor in enumerate(people):
            data, _ = expect(green, 200, "/api/agent", **actor)
            actor["agent"]["agentRevision"] = data["revision"]
            require(len(data["entries"]) == 1 and data["entries"][0]["text"].startswith(f"private-{i:02}-"),
                    "Journal crossed a profile boundary")
            require(len(data["items"]) == 25, "Inventory mismatch")
            if i % 4 == 0:
                lamp = next(row for row in data["items"] if row["typeKey"] == "lamp")
                requests.append((actor, {"itemId": lamp["id"], "on": not lamp["on"]}))
        for i, (actor, body) in enumerate(requests):
            expect(green, 404, "/api/agent/dot/switch", requests[(i+1) % 3][1], **actor)
            proposal, _ = expect(green, 200, "/api/agent/dot/switch", body, **actor)
            body["token"] = proposal["token"]
        report["stage"] = "double-confirm"
        report["switch"] = race(green, requests*2, "/api/agent/dot/switch")
        require(report["switch"]["status"].get(200) == 3 and
                set(report["switch"]["status"]) <= {200, 400, 409}, "Confirmation was replayable")
        require(lab.sql("SELECT count(*) FROM command_log WHERE status='ok'") == "3", "Duplicate command")
        # Real channel pause invalidates a previously approved action, and the
        # same account must opt back in to see the private journal again.
        report["stage"] = "pause-with-preview"
        actor, last = requests[0]
        action = {"itemId": last["itemId"], "on": not last["on"]}
        proposal, _ = expect(green, 200, "/api/agent/dot/switch", action, **actor)
        action["token"] = proposal["token"]
        lab.activate("paused")
        green.wait(False)
        expect(green, 503, "/api/agent/dot/switch", action, **actor)
        lab.activate("latest")
        green.wait(True)
        paused, _ = expect(green, 200, "/api/agent", **actor)
        require(not paused["tools"]["enabled"] and not paused.get("entries"), "Journal visible during pause")
        actor["agent"]["agentRevision"] = paused["revision"]
        expect(green, 403, "/api/agent/dot/switch", action, **actor)
        resumed, _ = expect(green, 200, "/api/agent/tools", {**paused["tools"], "enabled": True},
                            method="PUT", **actor)
        actor["agent"]["agentRevision"] = resumed["revision"]
        require(len(resumed["entries"]) == 1, "Journal lost across pause")
        expect(green, 409, "/api/agent/dot/switch", action, **actor)
        require(lab.sql("SELECT count(*) FROM command_log") == "3", "Stale action on resume")
        report["pausedApprovalRejected"] = True
        report["stage"] = "done"
        report["passed"] = True


if __name__ == "__main__":
    result = {"passed": False}
    try:
        run(result)
    finally:
        Path(sys.argv[1]).write_text(json.dumps(result, indent=2), encoding="utf8")
        print(json.dumps(result))
