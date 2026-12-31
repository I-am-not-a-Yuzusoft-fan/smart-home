"""Exercise the latest Agent via two non-demo Linux services on local loopback.

Use only locally built images and disposable households. No remote endpoint,
credentials, mounts or device connections are accepted as command arguments.
"""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime
from http.client import HTTPConnection, HTTPException
import json
from pathlib import Path
import re
import secrets
from threading import Barrier
import time
from uuid import UUID, uuid4

from check_release import create, expect
from micro_lab import Lab, PG_IMAGE, docker, require, require_local


ROUTES = ("tick", "dashboard", "insights")


class LocalGroup(Lab):
    def run(self, options, variables, image):
        # Cover the database too. Docker's default would pull a missing image.
        if "--pull" not in options:
            options = ["--pull", "never", *options]
        return super().run(options, variables, image)


@dataclass
class Person:
    user: dict
    cookie: str
    number: int
    items: dict
    lamp: str
    note: str
    minute: int
    due: int

    def headers(self, build):
        return {"Cookie": self.cookie, "X-Requested-With": "fetch", "X-App-Build": build,
                "X-Agent-User": self.user["id"], "X-Agent-Home": self.user["householdId"],
                "X-Agent-Access": self.user["accessRevision"],
                "X-Agent-Revision": str(self.user["agentRevision"])}

    def matches(self, route, data):
        # These markers differ for all 12 accounts, even within the same home.
        if route == "tick":
            return data == {"poll": True, "revision": self.number + 1, "due": self.due}
        if route == "skills":
            tools = {key for skill in data["agent"] for key in skill["tools"]}
            return (data["revision"] == self.number + 1 and "check_home" in tools
                    and ("edit" in tools) == (self.user["role"] == "admin") and not data["dot"])
        if route == "checkup":
            return (data["revision"] == self.number + 1 and "只读" in data["text"]
                    and data["checked"] == sum(key == "lamp" for _, key in self.items.values())
                    and not any(x in data["text"] for x in (self.user["id"], self.lamp, "binding")))
        if route == "insights":
            return (data["commandsOn"] == self.number and data["commandsOff"] == 0
                    and data["commandsPartial"] is False and isinstance(data["readings"], list)
                    and any(r["key"] == "on" for r in data["readings"])
                    and "items" not in data and "memo" not in data)
        rows = data["items"]
        if (data["revision"] != self.number + 1 or len(rows) != len(self.items)
                or {r["id"] for r in rows} != self.items.keys()):
            return False
        for row in rows:
            index, key = self.items[row["id"]]
            saved = index < self.number
            if (row["typeKey"] != key or row["name"] != f"同名物品{index}"
                    or row["memo"]["note"] != (self.note if saved else "")
                    or row["memo"]["minute"] != (self.minute if saved else None)
                    or row["due"] != (index < self.due)
                    or row["x"] != 200 + index % 5 * 500 or row["y"] != 200 + index // 5 * 500):
                return False
            if key == "lamp":
                habit = row["habit"]
                if habit["days"] != 3 or habit["minute"] != (self.number + 14) * 30 or habit["target"] is not False:
                    return False
            elif row["kind"] != "furniture" or "habit" in row:
                return False
        return True


def seed(lab, pair, homes, members, item_count):
    people = []
    for home in range(homes):
        admin, items = None, {}
        for role_index in range(members):
            number = len(people) + 1
            app, other = pair[number % 2], pair[1 - number % 2]
            name, password = f"lab_agent_{number}", secrets.token_hex(16)
            role = "member" if role_index else "admin"
            _, registered, registration = create(app, lab, name, role=role, password=password)
            if role_index:
                expect(other, 200, "/api/household/bind", {"inviteToken": admin["inviteToken"]}, registration)
            user, cookie = expect(other, 200, "/api/auth/login", {"username": name, "password": password})
            require(cookie and user["id"] == registered["id"] and user["role"] == role, "Login identity")
            if role_index == 0:
                admin = user
                for index in range(item_count):
                    key = "lamp" if index % 2 == 0 else "sofa"
                    item, _ = expect(app, 201, "/api/items", {
                        "typeKey": key, "name": f"同名物品{index}",
                        "x": 200 + index % 5 * 500, "y": 200 + index // 5 * 500}, cookie)
                    items[item["id"]] = (index, key)
            require(user["householdId"] == admin["householdId"], "Registration scope")
            user["agentRevision"] = 0
            profile, _ = expect(app, 200, "/api/agent/tools", {
                "enabled": True, "inventory": True, "memory": True, "reminders": True, "learn": True
            }, cookie, method="PUT", agent=user)
            require(profile["revision"] == 1 and len(profile["items"]) == item_count, "Opt-in scope")
            user["agentRevision"] = profile["revision"]
            now = datetime.fromisoformat(profile["now"].replace("Z", "+00:00"))
            # At 23:xx choose a past, already elapsed window to avoid a midnight
            # boundary in a run. Revisions and notes still distinguish profiles.
            minute = 720 if now.hour == 23 else now.hour * 60 + now.minute
            note = "private-" + secrets.token_hex(12)
            for item_id in list(items)[:number]:
                dashboard, _ = expect(other, 200, "/api/agent/memory/" + item_id,
                                      {"minute": minute, "note": note}, cookie, method="PUT", agent=user)
                user["agentRevision"] = dashboard["revision"]
            require(user["agentRevision"] == number + 1, "Unexpected profile revision")
            people.append(Person(user, cookie, number, items, next(iter(items)), note, minute,
                                 0 if now.hour == 23 else number))
    require(len({p.user["householdId"] for p in people}) == homes, "Missing household")
    require(len({p.user["id"] for p in people}) == len(people), "Missing account")
    # Only this fresh database is touched. Provision history as synthetic data
    # instead of sending device commands or waiting three days. SQL literals
    # below use validated UUIDs and local integer counters, never user text.
    rows = ",".join(f"('{UUID(p.user['id'])}'::uuid,'{UUID(p.lamp)}'::uuid,{p.number})" for p in people)
    lab.sql(f"""
        BEGIN;
        CREATE TEMP TABLE fixture AS SELECT * FROM (VALUES {rows}) x(actor,lamp,n);
        UPDATE agent_profile SET learn_from=now()-interval '7 days';
        INSERT INTO command_log(request_id,household_id,item_id,created_by,capability_key,status,target,source,created_at)
          SELECT gen_random_uuid(),h.id,i.id,f.actor,'on','ok','false','manual',
             (date_trunc('day',timezone(h.time_zone,now())) - d * interval '1 day'
              + (f.n+14)*interval '30 minutes') AT TIME ZONE h.time_zone
          FROM fixture f JOIN app_user u ON u.id=f.actor JOIN household h ON h.id=u.household_id
          JOIN item i ON i.household_id=h.id AND i.type_key='lamp' CROSS JOIN generate_series(2,4) d;
        INSERT INTO command_log(request_id,household_id,item_id,created_by,capability_key,status,target,source,created_at)
          SELECT gen_random_uuid(),u.household_id,f.lamp,f.actor,'on','ok','true','manual',now()-s*interval '1 second'
          FROM fixture f JOIN app_user u ON u.id=f.actor CROSS JOIN LATERAL generate_series(1,f.n) s;
        COMMIT;""")
    return people

@dataclass
class Sample:
    replica: int
    cycle: int
    offset: int
    route: str
    status: int
    elapsed: float
    no_store: bool
    matches: bool
    valid_json: bool


def measure(conn, headers, person, replica, cycle, offset, routes):
    route = routes[(person.number + offset + cycle) % len(routes)]
    path = {"tick": "/api/agent/tick", "dashboard": "/api/agent",
            "skills": "/api/agent/skills", "checkup": "/api/agent/checkup",
            "insights": "/api/agent/insights/" + person.lamp}[route]
    start = time.perf_counter()
    try:
        conn.request("GET", path, headers=headers)
        res = conn.getresponse()
        raw = res.read(1048577)
        elapsed = (time.perf_counter() - start) * 1000
        no_store = res.getheader("Cache-Control", "") == "no-store"
    except (HTTPException, OSError):
        conn.close()
        return Sample(replica, cycle, offset, route, 0, (time.perf_counter() - start) * 1000, False, False, False)
    matches = valid_json = False
    try:
        parsed = json.loads(raw)
        valid_json = (len(raw) <= 1048576 and isinstance(parsed, dict)
                      and "application/json" in res.getheader("Content-Type", ""))
        notes = re.findall(rb"private-[a-f0-9]{24}", raw)
        expected = [person.note.encode()] * person.number if route == "dashboard" else []
        matches = valid_json and notes == expected and person.matches(route, parsed)
    except (KeyError, ValueError, TypeError, AttributeError):
        pass
    return Sample(replica, cycle, offset, route, res.status, elapsed, no_store, matches, valid_json)


def summarize(samples, replica_count):
    successful = sorted(s.elapsed for s in samples if s.status == 200 and s.no_store and s.matches)
    def pct(p):
        return round(successful[(len(successful)*p + 99)//100 - 1], 3) if successful else None
    return {
        "attempts": len(samples), "successful": len(successful),
        "status": dict(sorted(Counter(s.status for s in samples).items())),
        "byReplica": [sum(s.replica == index for s in samples) for index in range(replica_count)],
        "transportErrors": sum(not s.status for s in samples),
        "missingNoStore": sum(bool(s.status) and not s.no_store for s in samples),
        "invalidJson": sum(s.status == 200 and not s.valid_json for s in samples),
        "isolationOrContentMismatch": sum(s.status == 200 and not s.matches for s in samples),
        "successMs": {"p50": pct(50), "p95": pct(95), "p99": pct(99), "max": pct(100)},
    }


def load(pair, people, build, cycles, routes=ROUTES):
    stamps = []
    workers = len(people) * 2
    barrier = Barrier(workers, action=lambda: stamps.append(time.perf_counter()), timeout=40)

    # Single-instance runs still have two independent connections per user.
    # Account by the actual target container, not by the tab's position.
    targets = list(dict.fromkeys(app.id for app in pair))

    def tab(person, slot):
        target = pair[slot]
        replica = targets.index(target.id)
        conn = HTTPConnection("127.0.0.1", target.port, timeout=8)
        headers = person.headers(build)
        samples = []
        try:
            barrier.wait()
            for cycle in range(cycles + 1):
                for offset in range(len(routes)):
                    samples.append(measure(conn, headers, person, replica, cycle, offset, routes))
                if cycle == 0:
                    barrier.wait()
            barrier.wait()
            return samples
        finally:
            conn.close()

    with ThreadPoolExecutor(max_workers=workers) as executor:
        jobs = [executor.submit(tab, person, slot) for person in people for slot in range(2)]
        samples = [s for job in jobs for s in job.result()]

    def phase(rows, duration):
        result = summarize(rows, len(targets))
        result["elapsedMs"] = round(duration * 1000, 3)
        result["successfulPerSecond"] = round(result["successful"] / duration, 2)
        result["routes"] = {r: summarize([s for s in rows if s.route == r], len(targets)) for r in routes}
        result["eachRouteP95Within250ms"] = all(
            m["successful"] and m["successMs"]["p95"] <= 250 for m in result["routes"].values())
        return result

    cold = [s for s in samples if s.cycle == 0]
    return {"coldFirstPerTabAndRoute": phase(cold, stamps[1] - stamps[0]),
            "firstRequestSubset": summarize([s for s in cold if s.offset == 0], len(targets)),
            "warm": phase([s for s in samples if s.cycle], stamps[2] - stamps[1])}


def verify_denials(pair, people, members):
    cross_home = mixed_identity = restricted = restored = 0
    for index, p in enumerate(people):
        foreign = people[(index + members) % len(people)]
        neighbour = people[index - index % members + (index + 1) % members]
        for app in pair:
            target = foreign.lamp if len(people) > members else str(uuid4())
            expect(app, 404, "/api/agent/insights/" + target, cookie=p.cookie, agent=p.user)
            if len(people) > members:
                cross_home += 1
            expect(app, 403, "/api/agent/tick", cookie=p.cookie, agent=neighbour.user)
            mixed_identity += 1
    for base in range(0, len(people), members):
        admin, member = people[base:base + 2]
        path = "/api/household/members/" + member.user["id"] + "/policy"
        expect(pair[0], 200, path, {"restricted": True, "grants": []}, admin.cookie, method="PUT")
        for app in pair:
            current, _ = expect(app, 200, "/api/auth/me", cookie=member.cookie)
            require(current["policy"]["restricted"], "Missing membership restriction")
            for identity in (member.user, current):
                for endpoint in ("/api/agent", "/api/agent/tick", "/api/agent/insights/" + member.lamp):
                    expect(app, 403, endpoint, cookie=member.cookie, agent=identity)
                    restricted += 1
                expect(app, 403, "/api/agent/memory/" + member.lamp, {"note": "blocked"},
                       member.cookie, method="PUT", agent=identity)
                restricted += 1
        expect(pair[1], 200, path, {"restricted": False, "grants": []}, admin.cookie, method="PUT")
        for app in pair:
            expect(app, 403, "/api/agent", cookie=member.cookie, agent=member.user)
            current, _ = expect(app, 200, "/api/auth/me", cookie=member.cookie)
            blank, _ = expect(app, 200, "/api/agent", cookie=member.cookie, agent=current)
            require(not blank["tools"]["enabled"] and not blank["items"], "Revoked profile returned")
            other, _ = expect(app, 200, "/api/agent", cookie=admin.cookie, agent=admin.user)
            require(admin.matches("dashboard", other), "Revocation affected a different account")
            restored += 1
    return {"crossHomeDenied": cross_home, "wrongAccountDenied": mixed_identity,
            "restrictedReadsAndWritesDenied": restricted, "oldGrantDeniedAndEmptyProfile": restored}

def restart_burst(pair, people, build):
    """Keep the DB and test cookies but discard both application processes."""
    def restart(app):
        docker("restart", "-t", "5", app.id)
        addr, port = docker("port", app.id, "8080/tcp").rsplit(":", 1)
        require(addr == "127.0.0.1", "Unexpected service binding after restart")
        app.port = int(port)
        app.wait(True)

    started = time.perf_counter()
    replicas = list({a.id: a for a in pair}.values())
    with ThreadPoolExecutor(max_workers=len(replicas)) as workers:
        list(workers.map(restart, replicas))
    ready = time.perf_counter()
    # First business requests hit freshly started processes. No login or
    # preparatory Agent read on either replica between readiness and load.
    measured = load(pair, people, build, cycles=1)
    elapsed = time.perf_counter() - started
    return {"bothReadyMs": round(1000 * (ready - started), 3),
            "throughWarmMs": round(1000 * elapsed, 3), "load": measured}


def check(args, result):
    homes, members, items, cycles = (2, 2, 4, 1) if args.smoke else (3, 4, 20, 21)
    if args.homes is not None:
        homes = args.homes
    result.update(mode="smoke" if args.smoke else "full", homes=homes, usersPerHome=members,
                  tabsPerUser=2, workers=homes*members*2, itemsPerHome=items, warmCycles=cycles)
    result["stage"] = "local-images"
    require_local()
    require(re.fullmatch("smart-home-local:[a-z0-9.-]+", args.image), "Only local test tags are allowed")
    image_id = docker("image", "inspect", "--format", "{{.Id}}", args.image)
    require(re.fullmatch("sha256:[0-9a-f]{64}", image_id), "Missing local image")
    docker("image", "inspect", "--format", "{{.Id}}", PG_IMAGE)
    result["stage"] = "initialize"
    with LocalGroup() as lab:
        if args.single:
            lab.prepare("latest", image=args.image)
            replicas = [lab.start("latest", image=args.image)]
            lab.activate("paused")
            lab.activate("latest")
            replicas[0].wait(True)
        else:
            replicas = lab.pair("latest", image=args.image)
        # Keep two independent HTTP clients per account even on a single service.
        pair = [replicas[0], replicas[-1]]
        result["container"] = {"image": image_id, "dbImage": PG_IMAGE, "replicas": len(replicas), "cpuPerApp": 1,
                               "mibPerApp": 512, "poolPerApp": 10, "startupReadyMs": [a.ready_ms for a in replicas]}
        builds = set()
        for app in pair:
            require(docker("inspect", "--format", "{{.Image}}", app.id) == image_id, "Image changed")
            cfg, _ = expect(app, 200, "/api/public/config")
            require(cfg["channel"] == "latest" and cfg["agentEnabled"] and not cfg["demo"]
                    and cfg["registrationCodeRequired"] and cfg["buildId"], "Unexpected deployment flags")
            builds.add(cfg["buildId"])
        require(len(builds) == 1 and lab.sql("SELECT count(*) FROM app_user") == "0", "Unexpected fixture")
        result["stage"] = "register-login-and-opt-in"
        people = seed(lab, pair, homes, members, items)
        result["logins"] = len(people)
        result["stage"] = "read"
        build = builds.pop()
        measured = load(pair, people, build, cycles)
        result["load"] = measured
        if args.skills:
            result["stage"] = "skill-discovery-and-checkup"
            result["skills"] = load(pair, people, build, cycles, routes=("skills", "checkup"))
            require(all(m["attempts"] == m["successful"] for m in result["skills"].values()),
                    "Skill metadata or checkup mismatch")
        if args.restart_bursts:
            result["stage"] = "restart-bursts"
            result["restartBursts"] = []
            for _ in range(5):
                burst = restart_burst(pair, people, build)
                result["restartBursts"].append(burst)
                require(all(m["attempts"] == m["successful"] for m in burst["load"].values()),
                        "Recovery burst failed")
        result["stage"] = "cross-replica-denials"
        result["checks"] = verify_denials(pair, people, members)
        require(lab.sql("SELECT count(*) FROM command_log WHERE status<>'ok' OR source<>'manual'") == "0",
                "Unexpected command in a read-only run")
        for app in pair:
            app.wait(True)
        result["stage"] = "cleanup"
    result["passed"] = all(m["attempts"] == m["successful"] for m in measured.values())
    result["stage"] = "finished"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", default="smart-home-local:latest")
    parser.add_argument("--skills", action="store_true",
                        help="Additionally load the built-in skill catalog and read-only home check")
    parser.add_argument("--single", action="store_true", help="One application process serving both tabs per person")
    parser.add_argument("--output", default="-", help="Local JSON path or '-' for stdout")
    parser.add_argument("--homes", type=int, choices=range(1, 4),
                        help="Full case with 4 people and 20 items per home (default 3 homes)")
    parser.add_argument("--smoke", action="store_true", help="2 homes, 2 users per home, 48 reads only")
    parser.add_argument("--restart-bursts", action="store_true",
                        help="Five concurrent two-process restarts followed by returning users")
    args = parser.parse_args()
    if args.smoke and args.homes is not None:
        parser.error("--smoke is a fixed two-home scenario")
    if args.restart_bursts and (args.smoke or args.homes in (1, 2)):
        parser.error("--restart-bursts requires the full three-home scenario")
    if args.output != "-":
        path = Path(args.output)
        require(path.suffix.lower() == ".json" and not path.as_posix().startswith("//"), "Expected local JSON path")
    result = {"passed": False, "channel": "latest", "measuredAtUTC": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    try:
        check(args, result)
    except Exception as exc:
        # Never echo SQL, request/response bodies, cookies or Docker stderr.
        trace = exc.__traceback__
        while trace:
            if trace.tb_frame.f_code.co_filename == __file__:
                result["line"] = trace.tb_lineno
            trace = trace.tb_next
        result["exception"] = type(exc).__name__
        if re.fullmatch(r"latest .{1,50} expected [0-9]+ received [0-9]+", str(exc)):
            result["httpFailure"] = str(exc)
    report = json.dumps(result, ensure_ascii=False, indent=2)
    if args.output == "-":
        print(report)
    else:
        path.write_text(report + "\n", encoding="utf-8")
        print(result["stage"], result["passed"], result.get("line", ""), flush=True)
    return 0 if result["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
