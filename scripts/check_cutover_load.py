"""Local blue/green load and in-flight cutover checks. No existing service is used.

Run: python -B scripts/check_cutover_load.py path/to/report.json
Requires the two locally built smart-home-local images used by check_release.py.
"""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
import json
import math
from pathlib import Path
from threading import Barrier
import time
from uuid import UUID, uuid4

from check_release import create, expect, stage
from micro_lab import Lab, PG_IMAGE, docker, require


ROUNDS = 6
NAMES = ("blue1", "blue2", "green")
CHANNELS = ("stable", "paused", "latest", "paused", "stable")


def elapsed_ms(start_ns):
    # On Python 3.11 for Windows, monotonic() can round fast rejections to 0.
    return round((time.perf_counter_ns() - start_ns) / 1_000_000, 3)


@dataclass
class Lamp:
    id: str
    # Each lamp has one serial writer. Homes use disjoint brightness ranges
    # 1..33, 34..66 and 67..99. All operations expected to fail request 100.
    accepted: list = field(default_factory=list)
    rejected: list = field(default_factory=list)


@dataclass
class Home:
    number: int
    id: str
    owner: str
    cookie: str
    lamps: list

    def write(self, app, lane, expected, replay=None):
        lamp = self.lamps[lane]
        if replay is None:
            target = self.number * 33 + 1 + len(lamp.accepted) if expected == 202 else 100
            require(expected != 202 or target < (self.number + 1) * 33 + 1, "Ran out of test levels")
            payload = {"requestId": str(uuid4()), "capabilityKey": "brightness", "value": target}
        else:
            payload = replay
        path = "/api/items/" + lamp.id + "/commands"
        data, _ = expect(app, expected, path, payload, self.cookie)
        if expected == 202:
            require((data["requestId"], data["value"], data["status"]) ==
                    (payload["requestId"], payload["value"], "ok"), "Wrong command acknowledgement")
            if replay is None:
                lamp.accepted.append(payload)
        elif expected == 403:
            require(data["error"]["code"] == "FORBIDDEN", "Wrong admission rejection")
            if replay is None:
                lamp.rejected.append(payload)
        return payload

    def read(self, app, kind, expected):
        paths = ("/api/items", "/api/wall/snapshot", "/api/items/" + self.lamps[0].id + "/states")
        data, _ = expect(app, expected, paths[kind], cookie=self.cookie)
        if expected != 200:
            return
        ids = {lamp.id for lamp in self.lamps}
        if kind in (0, 1):
            items = data if kind == 0 else data["items"]
            require(len(items) == len(ids) and {i["id"] for i in items if i["typeKey"] == "lamp"} == ids,
                    "Inventory is incomplete or includes another household")
        if kind in (1, 2):
            rows = data["states"] if kind == 1 else data
            if kind == 2:
                ids = {self.lamps[0].id}
            levels = [row for row in rows if row["capabilityKey"] == "brightness"]
            require(all(row["itemId"] in ids for row in rows)
                    and len(levels) == len(ids) and {row["itemId"] for row in levels} == ids
                    and all(self.number * 33 < row["value"] <= (self.number + 1) * 33 for row in levels),
                    "Unexpected lamp identity or household brightness")


def fixture(lab, apps):
    homes = []
    for i in range(3):
        app = apps[i % 2]
        _, user, cookie = create(app, lab, f"cutover_{i}")
        home = Home(i, str(UUID(user["householdId"])), str(UUID(user["id"])), cookie, [])
        catalog, _ = expect(app, 200, "/api/item-types", cookie=cookie)
        require(any(t["key"] == "lamp" and t["driver"] == "simulator" for t in catalog),
                "Refusing to operate a non-simulated fixture")
        for lane, room in enumerate(("客厅", "卧室")):
            item, _ = expect(app, 201, "/api/items",
                             {"typeKey": "lamp", "name": room + "台灯", "x": 50 + lane * 50, "y": 50}, cookie)
            home.lamps.append(Lamp(str(UUID(item["id"]))))
        homes.append(home)
    require(len({h.id for h in homes}) == 3 and len({l.id for h in homes for l in h.lamps}) == 6,
            "Household or lamp identifiers overlap")
    # Matching names and room keys in all households. Only the first lamp
    # is needed by the local phrase parser used in stage().
    lab.sql("""INSERT INTO room_name(household_id,polygon_hash,name,kind)
                 SELECT DISTINCT household_id,'fixture','客厅','living' FROM item;
               UPDATE item SET room_hash='fixture' WHERE name='客厅台灯';""")
    for h in homes:
        for lane in (0, 1):
            h.write(apps[lane], lane, 202)
    return homes


def audit(lab, homes, channel, activation):
    # Read back all receipts, states and history, including exact timestamps.
    # Identifiers are compared in memory only. The report contains counts.
    actual = json.loads(lab.sql("""SELECT json_build_object(
      'period',(SELECT json_build_array(active_channel,activation) FROM deployment_guard),
      'busy',(SELECT count(*) FROM control_device WHERE lease_owner IS NOT NULL),
      'previews',(SELECT count(*) FROM action_preview),
      'receipts',ARRAY(SELECT json_build_array(request_id,household_id,created_by,item_id,capability_key,
                         target,status,applied_value,completed_at IS NOT NULL,receipt_deadline IS NULL)
                         FROM command_log ORDER BY request_id),
      'history',ARRAY(SELECT json_build_array(item_id,capability_key,value) FROM state_history ORDER BY item_id,id),
      'state',ARRAY(SELECT json_build_array(item_id,capability_key,value) FROM capability_state ORDER BY item_id,capability_key),
      'versions',ARRAY(SELECT updated_at::text FROM capability_state ORDER BY item_id,capability_key))"""))
    receipts, history, states = [], [], []
    for h in homes:
        for lamp in h.lamps:
            for status, rows in (("ok", lamp.accepted), ("rejected", lamp.rejected)):
                for row in rows:
                    value = row["value"]
                    receipts.append([row["requestId"], h.id, h.owner, lamp.id, "brightness",
                                     value, status, value if status == "ok" else None, True, True])
                    if status == "ok":
                        history.append([lamp.id, "brightness", value])
            # Lamp defaults from the production catalog. Neither staging nor
            # replaying an old approval may turn it on or touch color settings.
            states.extend([[lamp.id, "brightness", lamp.accepted[-1]["value"]],
                           [lamp.id, "on", False], [lamp.id, "color_temp", 4000]])
    require(actual["period"] == [channel, activation] and actual["busy"] == actual["previews"] == 0,
            "Unexpected activation, pending approvals or undrained leases")
    require(actual["receipts"] == sorted(receipts), "Missing, duplicate or misattributed receipt")
    require(actual["history"] == sorted(history, key=lambda r: r[0]), "History does not match acknowledged changes")
    require(actual["state"] == sorted(states), "A rejected write changed state or a confirmed write was lost")
    return actual


def phase_load(apps, homes, active):
    # Nine workers rendezvous before every round. Both writers per home use
    # different lamps. Each worker contacts all three replicas once per round.
    gate = Barrier(len(homes) * 3, timeout=15)

    def worker(home, lane):
        observed = []
        try:
            for n in range(ROUNDS):
                gate.wait()
                for offset in range(3):
                    index = (home.number + lane + n + offset) % 3
                    app = apps[index]
                    code = (200 if lane == 2 else 202) if app.channel == active else 503
                    start = time.perf_counter_ns()
                    if lane == 2:
                        home.read(app, (index + n) % 3, code)
                    else:
                        home.write(app, lane, code)
                    observed.append((index, home.number, code, elapsed_ms(start)))
        except Exception:
            gate.abort()
            raise
        return observed

    start = time.perf_counter_ns()
    with ThreadPoolExecutor(max_workers=9) as pool:
        jobs = [pool.submit(worker, h, lane) for h in homes for lane in range(3)]
        rows = [entry for job in jobs for entry in job.result()]
    elapsed = elapsed_ms(start)
    http = Counter(row[2] for row in rows)
    serving = sum(app.channel == active for app in apps)
    unit = len(homes) * ROUNDS
    require(http == Counter({200: serving * unit, 202: serving * unit * 2, 503: (3 - serving) * unit * 3}),
            "Phase status totals differ from channel ownership")
    latencies = {}
    for code in http:
        times = sorted(ms for _, _, status, ms in rows if status == code)
        latencies[code] = {f"p{p}": times[math.ceil(p * len(times) / 100) - 1] for p in (50, 95, 99)}
    return {"requests": len(rows), "elapsedMs": elapsed, "http": http, "latencyMsByStatus": latencies,
            "byReplica": {name: Counter(r[2] for r in rows if r[0] == i) for i, name in enumerate(NAMES)},
            "byHome": [Counter(r[2] for r in rows if r[1] == i) for i in range(3)]}


def wait_condition(lab, expression):
    # Explicitly verify each lock barrier. A bounded wait fails closed if the
    # service never reaches it. Sleeping alone is not proof of arrival.
    lab.sql(f"""SET statement_timeout='3s';
        DO $$ BEGIN LOOP
           PERFORM pg_stat_clear_snapshot();
           EXIT WHEN ({expression});
           PERFORM pg_sleep(0.01);
        END LOOP; END $$;""")


def pause_under_load(lab, apps, homes, current, activation):
    active = [app for app in apps if app.channel == current]
    previews = [stage(active[i % len(active)], h.cookie) for i, h in enumerate(homes)]
    for h, preview in zip(homes, previews):
        require({a["itemId"] for a in preview["actions"]} == {h.lamps[0].id},
                "Preview selected a wrong lamp or another home")
    require(lab.sql("SELECT count(*) FROM action_preview WHERE expires_at>now()") == "3",
            "Expected three unconfirmed actions")
    # The lock pair exposes two different points in the real request path:
    # A: simulator has completed, the admitted receipt is waiting to save state.
    # B: waiting for device admission, before the final authorization and I/O.
    # PostgreSQL releases both locks only AFTER it observes a committed pause.
    first = ",".join("'" + h.lamps[0].id + "'" for h in homes)
    second = ",".join("'" + h.lamps[1].id + "'" for h in homes)
    hold = f"""BEGIN;
        SET LOCAL statement_timeout='10s';
        SET LOCAL application_name='cutover-barrier';
        SELECT item_id FROM capability_state WHERE item_id IN ({first}) AND capability_key='brightness' FOR UPDATE;
        SELECT item_id FROM control_device WHERE item_id IN ({second}) FOR UPDATE;
        SELECT pg_advisory_xact_lock(495, {activation});
        DO $$ BEGIN LOOP
            EXIT WHEN EXISTS(SELECT FROM deployment_guard WHERE active_channel='paused' AND activation={activation+1});
            PERFORM pg_sleep(0.01);
        END LOOP; END $$;
        COMMIT;"""
    with ThreadPoolExecutor(max_workers=7) as pool:
        blocker = pool.submit(lab.sql, hold)
        wait_condition(lab, f"""EXISTS (SELECT FROM pg_locks WHERE locktype='advisory'
            AND classid=495 AND objid={activation} AND granted)""")
        jobs = [pool.submit(h.write, active[(h.number + lane) % len(active)], lane, (202, 403)[lane])
                for h in homes for lane in (0, 1)]
        wait_condition(lab, f"""SELECT
          count(*) FILTER(WHERE a.query LIKE 'INSERT INTO capability_state%')=3
          AND count(*) FILTER(WHERE a.query LIKE 'INSERT INTO control_device%')=3
          AND (SELECT count(*) FROM command_log WHERE completed_at IS NULL AND item_id IN ({first}))=3
          AND NOT EXISTS(SELECT FROM command_log WHERE completed_at IS NULL AND item_id IN ({second}))
          FROM pg_stat_activity a JOIN pg_stat_activity b ON b.pid=ANY(pg_blocking_pids(a.pid))
          WHERE b.application_name='cutover-barrier' AND a.application_name='smart-home-{current}'""")
        require(not any(job.done() for job in jobs), "Request escaped its cutover barrier")
        for h in homes:
            h.read(active[h.number % len(active)], 1, 200)
        start = time.perf_counter_ns()
        lab.admin_script("switch_channel.sql", target_db="micro", group_id=lab.group, **{"from": current, "to": "paused"})
        paused_ms = elapsed_ms(start)
        blocker.result()
        for job in jobs:
            job.result()
        drained_ms = elapsed_ms(start)
    audit(lab, homes, "paused", activation + 1)
    for h, preview in zip(homes, previews):
        expect(active[0], 503, "/api/butler/execute", preview, h.cookie)
    return previews, {"from": current, "pauseCommitMs": paused_ms, "pauseAndDrainMs": drained_ms,
                      "admittedCompleted202": 3, "awaitingAdmissionDenied403": 3,
                      "previewsCleared": 3, "pausedConfirmations503": 3, "activeSnapshotReads": 3}


def check_replays(lab, apps, homes, channel, activation, previews):
    active = [app for app in apps if app.channel == channel]
    before = audit(lab, homes, channel, activation)
    for i, h in enumerate(homes):
        app = active[i % len(active)]
        # The original receipt value differs from the most recent value.
        # The latest accepted and rejected commands both crossed the pause.
        h.write(app, 0, 202, h.lamps[0].accepted[0])
        h.write(app, 0, 202, h.lamps[0].accepted[-1])
        h.write(app, 1, 403, h.lamps[1].rejected[-1])
        expect(app, 409, "/api/butler/execute", previews[i], h.cookie)
    after = audit(lab, homes, channel, activation)
    require(before == after, "Replays must not move even a state timestamp")
    return {"priorReceipts202": 6, "priorDenials403": 3, "oldApprovals409": 3, "noMutation": True}


def check_other_homes(apps, homes, channel):
    denied = 0
    for app in apps:
        if app.channel != channel:
            continue
        for h in homes:
            other = homes[(h.number + 1) % len(homes)]
            path = "/api/items/" + other.lamps[0].id
            expect(app, 404, path + "/states", cookie=h.cookie)
            expect(app, 404, path + "/commands",
                   {"requestId": str(uuid4()), "capabilityKey": "brightness", "value": 100}, h.cookie)
            denied += 2
    return denied


def exercise(report):
    with Lab() as lab:
        lab.prepare("stable", parallel=2)
        lab.prepare("latest")
        apps = [*lab.pair("stable"), lab.start("latest")]
        images = {name: docker("inspect", "--format", "{{.Image}}", app.id) for name, app in zip(NAMES, apps)}
        require(images["blue1"] == images["blue2"] != images["green"], "Unexpected image pairing")
        for app in apps:
            config, _ = expect(app, 200, "/api/public/config")
            require(not config["demo"] and config["registrationCodeRequired"]
                    and config["agentEnabled"] == (app.channel == "latest"), "Unexpected deployment flags")
        report.update({"images": images, "databaseImage": PG_IMAGE, "homes": 3, "lampsPerHome": 2,
                       "workersPerHome": 3, "roundsPerPhase": ROUNDS, "phases": [], "cutovers": []})
        homes = fixture(lab, apps)
        previews = None
        for number, channel in enumerate(CHANNELS, 1):
            phase = {"activation": number, "channel": channel}
            report["phases"].append(phase)
            if number > 1 and channel != "paused":
                start = time.perf_counter_ns()
                lab.admin_script("switch_channel.sql", target_db="micro", group_id=lab.group, **{"from": "paused", "to": channel})
                phase["activateMs"] = elapsed_ms(start)
            for app in apps:
                app.wait(app.channel == channel)
            before = audit(lab, homes, channel, number)
            if number > 1 and channel != "paused":
                phase["replay"] = check_replays(lab, apps, homes, channel, number, previews)
            phase["crossHousehold404"] = check_other_homes(apps, homes, channel)
            phase["load"] = phase_load(apps, homes, channel)
            after = audit(lab, homes, channel, number)
            if channel == "paused":
                require(after == before, "Paused requests changed state or receipts")
            phase["newReceipts"] = len(after["receipts"]) - len(before["receipts"])
            phase["newTransitions"] = len(after["history"]) - len(before["history"])
            require(phase["newReceipts"] == phase["newTransitions"] == phase["load"]["http"][202],
                    "Successful writes differ from state changes")
            if number in (1, 3):
                previews, transition = pause_under_load(lab, apps, homes, channel, number)
                report["cutovers"].append(transition)
        report["totals"] = {"loadRequests": sum(p["load"]["requests"] for p in report["phases"]),
                            "loadHttp": sum((p["load"]["http"] for p in report["phases"]), Counter()),
                            "crossHousehold404": sum(p["crossHousehold404"] for p in report["phases"]),
                            "initializationWrites": len(homes) * 2,
                            "receiptsIncludingSetupAndCutovers": len(after["receipts"]),
                            "confirmedTransitionsIncludingSetupAndCutovers": len(after["history"])}
        report["isolationAndReceiptsVerified"] = True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    report = {"passed": False}
    try:
        exercise(report)
        report["passed"] = True
    except Exception as exc:
        # Never persist payloads, database text, usernames or credentials.
        report["failureType"] = type(exc).__name__
        raise
    finally:
        args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf8")
    print(json.dumps(report["totals"]))


if __name__ == "__main__":
    main()
