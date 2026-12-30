"""WebSocket cutover on a throwaway local Docker group. Requires websocket-client.

python -B scripts/check_stream_switch.py report.json [--blue-image smart-home-local:stable]
Each of three households shares one session across eight simulated tabs.
Explicit Cookie headers on loopback model the service protocol, not browser TLS.
"""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import json
from pathlib import Path
import re
import socket
import time
import traceback

from websocket import ABNF, WebSocket, WebSocketBadStatusException

from check_cutover_load import CHANNELS, audit, elapsed_ms, fixture
from check_release import expect, verify_output
from micro_lab import Lab, docker, require


TABS = 8
TIMEOUT = 8
NAMES = ("blue1", "blue2", "green1", "green2")


def handshake(app, cookie, expected):
    # Supply our own loopback socket so even inherited proxy variables cannot
    # divert a handshake. Do not follow redirects with the session cookie.
    ws = WebSocket()
    raw = socket.create_connection(("127.0.0.1", app.port), timeout=TIMEOUT)
    try:
        host = "127.0.0.1:" + str(app.port)
        ws.connect("ws://" + host + "/ws/state", socket=raw, redirect_limit=0,
                   origin="http://" + host, cookie=cookie, timeout=TIMEOUT)
        require(ws.getstatus() == expected == 101, "Unexpected successful upgrade")
        return ws
    except WebSocketBadStatusException as exc:
        raw.close()
        require(exc.status_code == expected != 101, "Wrong handshake rejection")
    except BaseException:
        raw.close()
        raise


class Tab:
    def __init__(self, app, home):
        self.app, self.home = app, home
        self.ws = None
        self.frames = Counter()
        self.values, self.versions = {}, {}

    def connect(self):
        # On channel changes reload the serving build and recheck membership.
        # Only a successful authenticated /me permits opening a fresh stream.
        config, _ = expect(self.app, 200, "/api/public/config")
        require(config["channel"] == self.app.channel and config["buildId"]
                and not config["demo"] and config["registrationCodeRequired"]
                and config["agentEnabled"] == (self.app.channel == "latest"), "Wrong release")
        user, _ = expect(self.app, 200, "/api/auth/me", cookie=self.home.cookie, build=config["buildId"])
        require((user["id"], user["householdId"], user["role"]) ==
                (self.home.owner, self.home.id, "admin"), "Session scope changed")
        self.ws = handshake(self.app, self.home.cookie, 101)
        self.receive()

    def receive(self, retiring=False):
        expected = {}
        for lamp in self.home.lamps:
            expected[lamp.id, "on"] = False
            expected[lamp.id, "color_temp"] = 4000
            expected[lamp.id, "brightness"] = lamp.accepted[-1]["value"]
        deadline = time.monotonic() + TIMEOUT
        while True:
            remaining = deadline - time.monotonic()
            require(remaining > 0, "Stream deadline exceeded")
            self.ws.settimeout(remaining)
            op, data = self.ws.recv_data()
            if self.frames["access_changed"]:
                require(op == ABNF.OPCODE_CLOSE and int.from_bytes(data[:2], "big") == 4403,
                        "Expected server close after access change")
                self.ws.shutdown()
                return
            require(op == ABNF.OPCODE_TEXT and len(data) <= 1 << 20, "Missing or oversized text frame")
            event = json.loads(data)
            kind, body = event["type"], event["payload"]
            require(event["v"] == 1 and event["seq"] == sum(self.frames.values())
                    and (self.frames or kind == "snapshot"), "Broken stream sequence or first frame")
            self.frames[kind] += 1
            if kind == "access_changed":
                require(retiring and body == {}, "Unexpected access change")
                continue
            require(kind in ("snapshot", "state"), "Unexpected event")
            rows = body["states"] if kind == "snapshot" else [body]
            if kind == "snapshot":
                require(len(rows) == len(expected)
                        and {(r["itemId"], r["capabilityKey"]) for r in rows} == expected.keys(),
                        "Incomplete, duplicate or foreign snapshot")
            for row in rows:
                key = row["itemId"], row["capabilityKey"]
                value, stamp = row["value"], datetime.fromisoformat(row["ts"].replace("Z", "+00:00"))
                require(key in expected and type(value) is type(expected[key])
                        and (value == expected[key] or value == self.values.get(key))
                        and stamp.tzinfo and stamp.year > 2000, "Foreign, missing or invalid state")
                if key in self.versions:
                    require(stamp >= self.versions[key] and
                            (stamp > self.versions[key] or self.values[key] == value), "State version regressed")
                self.values[key], self.versions[key] = value, stamp
            if not retiring and self.values == expected:
                return


def retire(pool, tabs, started):
    def observe(tab):
        tab.receive(retiring=True)
        return elapsed_ms(started)
    times = sorted(pool.map(observe, tabs))
    frames = sum((tab.frames for tab in tabs), Counter())
    require(len(times) == frames["access_changed"] == 3 * TABS, "Incomplete stream retirement")
    # Measured from the pause/logout request, including its own execution.
    return {"frames": frames, "closed4403": len(times), "allClosedMs": times[-1]}


def serve(pool, active, homes, tabs, phase):
    started = time.perf_counter_ns()
    tabs.extend(Tab(active[i % 2], home) for home in homes for i in range(TABS))
    list(pool.map(Tab.connect, tabs))
    phase.update({"sessionChecks": len(tabs), "initialSnapshots": len(tabs),
                  "allConnectedMs": elapsed_ms(started),
                  "tabsByReplica": [sum(t.app is app for t in tabs) for app in active], "waves": []})
    # Both replicas write. Every tab must see each marker before the next
    # write. Time includes all three HTTP acknowledgements and socket reads.
    for lane, writer in enumerate(active):
        started = time.perf_counter_ns()
        list(pool.map(lambda h, app=writer, idx=lane: h.write(app, idx, 202), homes))
        list(pool.map(Tab.receive, tabs))
        phase["waves"].append({"writer": lane + 1, "writes": len(homes), "deliveries": len(tabs),
                               "crossReplica": sum(t.app is not writer for t in tabs),
                               "allObservedMs": elapsed_ms(started)})


def exercise(report, blue, green):
    with Lab() as lab, ThreadPoolExecutor(max_workers=3 * TABS) as pool:
        lab.prepare("stable", image=blue, parallel=2)
        lab.prepare("latest", image=green)
        apps = [*lab.pair("stable", image=blue), lab.start("latest", image=green), lab.start("latest", image=green)]
        images = {name: docker("inspect", "--format", "{{.Image}}", app.id)
                  for name, app in zip(NAMES, apps, strict=True)}
        images["database"] = docker("inspect", "--format", "{{.Image}}", lab.db)
        require(all(re.fullmatch("sha256:[a-f0-9]{64}", v) for v in images.values()) and
                images["blue1"] == images["blue2"] != images["green1"] == images["green2"], "Image pairing")
        report.update({"images": images, "homes": 3, "tabsPerHome": TABS, "phases": []})
        homes = fixture(lab, apps)
        tabs = []
        try:
            for n, channel in enumerate(CHANNELS, 1):
                phase = {"activation": n, "channel": channel, "inactive503": 0, "anonymous401": 0}
                report["phases"].append(phase)
                if n > 1:
                    started = time.perf_counter_ns()
                    lab.activate(channel)
                    if channel == "paused":
                        phase["retired"] = retire(pool, tabs, started)
                        tabs.clear()
                active = []
                for app in apps:
                    app.wait(app.channel == channel)
                    if app.channel == channel:
                        active.append(app)
                        handshake(app, "", 401)
                        phase["anonymous401"] += 1
                    else:
                        for home in homes:
                            handshake(app, home.cookie, 503)
                            phase["inactive503"] += 1
                require(len(active) == (0 if channel == "paused" else 2), "Wrong active pair")
                audit(lab, homes, channel, n)
                if active:
                    serve(pool, active, homes, tabs, phase)
                    audit(lab, homes, channel, n)

            # Close the final blue subscriptions through real session revocation.
            started = time.perf_counter_ns()
            for home in homes:
                expect(active[home.number % 2], 204, "/api/auth/logout", {}, home.cookie)
            report["logout"] = retire(pool, tabs, started)
            for app in active:
                for home in homes:
                    handshake(app, home.cookie, 401)
            report["logout"]["revoked401"] = len(active) * len(homes)
            audit(lab, homes, channel, n)
            verify_output(lab, [h.cookie for h in homes])
        finally:
            for tab in tabs:
                if tab.ws:
                    tab.ws.shutdown()
        phases = report["phases"]
        waves = [wave for p in phases for wave in p.get("waves", [])]
        report["totals"] = {
            "peakConnections": max(p.get("sessionChecks", 0) for p in phases),
            "initialSnapshots": sum(p.get("initialSnapshots", 0) for p in phases),
            "reconnected": sum(p.get("sessionChecks", 0) for p in phases[1:]),
            "paused4403": sum(p.get("retired", {}).get("closed4403", 0) for p in phases),
            "inactive503": sum(p["inactive503"] for p in phases),
            "anonymous401": sum(p["anonymous401"] for p in phases),
            "deliveries": sum(wave["deliveries"] for wave in waves),
            "crossReplica": sum(wave["crossReplica"] for wave in waves),
        }
        require(report["totals"] == {"peakConnections": 24, "initialSnapshots": 72, "reconnected": 48,
                                     "paused4403": 48, "inactive503": 42, "anonymous401": 6,
                                     "deliveries": 144, "crossReplica": 72}, "Incomplete stream exercise")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--blue-image", default="smart-home-local:stable")
    parser.add_argument("--green-image", default="smart-home-local:latest")
    args = parser.parse_args()
    report = {"passed": False}
    try:
        exercise(report, args.blue_image, args.green_image)
        report["passed"] = True
    except Exception as exc:
        # Handshake and Docker exceptions can contain addresses and headers.
        report["failureType"] = type(exc).__name__
        report["failureLines"] = [f.lineno for f in traceback.extract_tb(exc.__traceback__)
                                  if Path(f.filename).name == Path(__file__).name]
    args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf8")
    print(json.dumps(report["totals"] if report["passed"] else
                     {k: report[k] for k in ("passed", "failureType", "failureLines")}))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
