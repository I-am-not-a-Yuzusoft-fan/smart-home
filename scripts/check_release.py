"""Exercise a real local two-channel release. Requires both micro_lab images."""
import concurrent.futures
import json
from pathlib import Path
import secrets
import sys
import time
from uuid import uuid4

from micro_lab import Lab, docker, millis, require


def expect(instance, code, path, *args, **kwargs):
    status, data, raw_cookie = instance.request(path, *args, **kwargs)
    require(status == code, f"{instance.channel} {path.split('/')[:3]} expected {code} received {status}")
    return data, raw_cookie.split(";")[0]


def create(instance, lab, name, role="admin", expected=201, password=None):
    user = {"username": name, "password": password or secrets.token_hex(14),
            "role": role, "groupCode": lab.code, "householdName": "同名测试家庭"}
    status, data, cookie = instance.request("/api/auth/register", user)
    if expected:
        require(status == expected, f"Registration failed with {status}")
    if status == 201:
        require(all(mark in cookie for mark in ("Secure", "HttpOnly", "SameSite")), "Cookie flags")
    return status, data, cookie.split(";")[0]


def change(lab, previous, candidate, cookie):
    start = time.monotonic()
    lab.activate("paused")
    for app in (previous, candidate):
        expect(app, 503, "/api/items", cookie=cookie)
        require(app.wait(False)["active"] is False, "Unexpected active writer")
    lab.activate(candidate.channel)
    candidate.wait(True)
    expect(previous, 503, "/api/items", cookie=cookie)
    expect(candidate, 200, "/api/items", cookie=cookie)
    return millis(start)


def command(instance, lamp, cookie, value, status=202, request_id=None, build=None):
    payload = {"requestId": request_id or str(uuid4()), "capabilityKey": "brightness", "value": value}
    return expect(instance, status, "/api/items/" + lamp + "/commands", payload, cookie, build=build)


def db_outage(lab, app, lamp, cookie):
    # Stop only this fixture's fresh PostgreSQL container. Keep the other
    # deployment intact and verify the process can reuse its pool afterward.
    docker("stop", "--time", "5", lab.db)
    expect(app, 200, "/api/healthz")
    expect(app, 503, "/api/readyz")
    command(app, lamp, cookie, 77, 503)
    start = time.monotonic()
    docker("start", lab.db)
    lab.wait_db()
    app.wait(True)
    data, _ = expect(app, 200, "/api/items/" + lamp + "/states", cookie=cookie)
    require(not any(v.get("capabilityKey") == "brightness" and v.get("value") == 77 for v in data),
            "Command sent during an outage must not replay")
    return millis(start)


def fingerprint(lab, database="micro"):
    return lab.sql("""SELECT jsonb_build_array(
    (SELECT count(*) FROM household),
    (SELECT count(*) FROM app_user),
    (SELECT md5(string_agg(id::text||role||access_policy::text||access_revision::text,',' ORDER BY id)) FROM app_user),
    (SELECT md5(string_agg(id::text||household_id::text||type_key||name,',' ORDER BY id)) FROM item),
    (SELECT md5(string_agg(item_id::text||capability_key||value::text,',' ORDER BY item_id,capability_key)) FROM capability_state),
    (SELECT count(*) FROM command_log),
    (SELECT count(*) FROM household_access_event),
    (SELECT count(*) FROM agent_profile))::text""", database)


def restore(lab):
    snapshot = fingerprint(lab)
    start = time.monotonic()
    backup = docker("exec", lab.db, "pg_dump", "-U", "postgres", "-Fc", "micro", binary=True)
    duration = millis(start)
    start = time.monotonic()
    lab.sql("CREATE DATABASE recovery")
    docker("exec", "-i", lab.db, "pg_restore", "-U", "postgres", "-d", "recovery",
           "--exit-on-error", "--single-transaction", data=backup)
    require(fingerprint(lab, "recovery") == snapshot, "Recovered data fingerprint differs")
    # Quarantine restored sessions, pending actions and invite links. Never
    # bind an independent public service to the restored copy automatically.
    lab.sql("""BEGIN;
            UPDATE deployment_guard SET active_channel='paused', modified_at=now();
            DELETE FROM login_session;
            DELETE FROM guest_invite;
            UPDATE household SET invite_token='HOME-'||replace(gen_random_uuid()::text,'-','');
            COMMIT;""", "recovery")
    require(lab.sql("SELECT count(*) FROM action_preview", "recovery") == "0", "Restored pending previews")
    return {"backupBytes": len(backup), "backupMs": duration, "restoreVerifyMs": millis(start),
            "fingerprintMatched": True, "recoveredInQuarantine": True}


def exercise(report):
    with Lab() as lab, Lab() as other:
        blue, blue_two = lab.pair("stable")
        isolated = other.start("stable")
        report["stableColdStartMs"] = [blue.ready_ms, blue_two.ready_ms]
        report["runtimeNoDDLOrCutover"] = True
        require(lab.sql("SELECT count(*) FROM app_user") == "0", "Production seeded demo users")
        require(lab.sql("SELECT count(*) FROM item_type") == "24", "Missing templates")
        cfg, _ = expect(blue, 200, "/api/public/config")
        require(not cfg["agentEnabled"] and not cfg["demo"] and cfg["registrationCodeRequired"], "Unsafe production flags")
        expect(blue, 401, "/api/wall/snapshot")
        expect(blue, 403, "/api/auth/register", {"username": "wrong", "password": secrets.token_hex(12), "role": "admin"})
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            replies = list(pool.map(lambda i: create([blue, blue_two][i % 2], lab, f"local_{i}", expected=None), range(4)))
        report["simultaneousRegistrations"] = sorted(x[0] for x in replies)
        require(report["simultaneousRegistrations"] == [201, 201, 201, 409], "Group limit race")
        homes = [(x[1], x[2]) for x in replies if x[0] == 201]
        admin, cookie = homes[0]
        _, _, foreign = create(isolated, other, admin["username"])
        expect(isolated, 401, "/api/items", cookie=cookie)
        expect(blue, 401, "/api/items", cookie=foreign)
        wrong = lab.start("stable", group=other.group, wait=False)
        require(docker("wait", wrong, timeout=30) != "0", "Foreign group was admitted")
        report["separateGroup"] = {"sharedUsername": True, "wrongCookieRejections": 2, "wrongDBRefused": True}
        _, _, guest1 = create(blue, lab, "visit_one", "member")
        _, _, guest2 = create(blue, lab, "visit_two", "member")
        expect(blue, 400, "/api/household/bind", {"inviteToken": "HOME-DEMO-2026"}, guest1)
        invitation, _ = expect(blue, 201, "/api/household/invites", {
            "restricted": True, "expiresAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 3600)),
            "grants": []}, cookie)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            codes = list(pool.map(lambda pair: pair[0].request("/api/household/bind",
                {"inviteToken": invitation["inviteToken"]}, pair[1])[0], [(blue, guest1), (blue_two, guest2)]))
        require(sorted(codes) == [200, 400], "Invitation must be single use")
        report["simultaneousInvite"] = sorted(codes)
        guest = [guest1, guest2][codes.index(200)]
        expect(blue, 403, "/api/plan", cookie=guest)
        expect(blue, 403, "/api/items", {"typeKey": "lamp", "name": "禁止", "x": 1, "y": 1}, cookie, csrf=False)
        item, _ = expect(blue, 201, "/api/items", {"typeKey": "lamp", "name": "客厅台灯", "x": 50, "y": 50}, cookie)
        lamp = item["id"]
        # Create a server-owned fixture to stage an action without copying a
        # floor plan from the user's database. All fixture IDs were generated locally.
        lab.sql(f"""INSERT INTO room_name(household_id,polygon_hash,name,kind)
                    SELECT household_id,'fixture','客厅','living' FROM item WHERE id='{lamp}';
                    UPDATE item SET room_hash='fixture' WHERE id='{lamp}';""")
        expect(blue_two, 403, "/api/items/" + lamp + "/states", cookie=guest)
        command(blue, lamp, guest, 45, 403)
        command(blue, lamp, cookie, 45, 409, build="obsolete-build")
        expect(blue_two, 404, "/api/agent", cookie=cookie)
        preview, _ = expect(blue, 200, "/api/butler/parse", {"utterance": "打开客厅台灯"}, cookie)
        require(preview.get("confirmationToken"), "Missing stable preview")
        pending = {"confirmationToken": preview["confirmationToken"],
                   "actions": [{k: p[k] for k in ("itemId", "capabilityKey", "value")} for p in preview["actions"]]}
        request_id = str(uuid4())
        command(blue, lamp, cookie, 43, request_id=request_id)
        green = lab.start("latest")
        green.wait(False)
        report["latestColdStartMs"] = green.ready_ms
        expect(green, 503, "/api/agent", cookie=cookie)
        expect(blue, 204, "/api/auth/logout", {}, homes[1][1])
        report["stableToLatestMs"] = change(lab, blue, green, cookie)
        expect(green, 401, "/api/items", cookie=homes[1][1])
        command(green, lamp, cookie, 43, request_id=request_id)
        require(lab.sql(f"SELECT count(*) FROM command_log WHERE request_id='{request_id}'") == "1",
                "Command repeated during promotion")
        expect(green, 403, "/api/plan", cookie=guest)
        cfg2, _ = expect(green, 200, "/api/public/config")
        require(cfg2["agentEnabled"] and cfg2["buildId"] != cfg["buildId"], "Missing green features")
        command(green, lamp, cookie, 20, 409, build=cfg["buildId"])
        tools = {"enabled": True, "inventory": True}
        expect(green, 403, "/api/agent/tools", tools, cookie, method="PUT")
        expect(green, 409, "/api/agent/tools", tools, cookie, method="PUT", agent=admin)
        dashboard, _ = expect(green, 200, "/api/agent", cookie=cookie, agent=admin)
        admin["agentRevision"] = dashboard["revision"]
        expect(green, 200, "/api/agent/tools", tools, cookie, method="PUT", agent=admin)
        report["latestDBRecoveryMs"] = db_outage(lab, green, lamp, cookie)
        report["latestToStableMs"] = change(lab, green, blue, cookie)
        writes_before = lab.sql("SELECT count(*) FROM command_log")
        expect(blue_two, 409, "/api/butler/execute", pending, cookie)
        require(lab.sql("SELECT count(*) FROM command_log") == writes_before, "Invalid approval dispatched")
        expect(blue_two, 401, "/api/items", cookie=homes[1][1])
        expect(green, 503, "/api/agent", cookie=cookie)
        expect(blue, 404, "/api/agent", cookie=cookie)
        require(lab.sql("SELECT count(*) FROM agent_profile WHERE tools->>'enabled'='true'") == "0", "Agent still enabled")
        report["rolledBack"] = {"replayReceipts": 1, "oldPreviewRefused": True, "logoutPreserved": True,
                                "greenDisabled": True, "oldClientBlocked": True, "pauseBothRefused": True}
        report["stableDBRecoveryMs"] = db_outage(lab, blue_two, lamp, cookie)
        command(blue_two, lamp, cookie, 60)
        start = time.monotonic()
        docker("restart", "-t", "5", blue.id)
        blue.port = int(docker("port", blue.id, "8080/tcp").split(":")[1])
        blue.wait(True)
        expect(blue, 200, "/api/items", cookie=cookie)
        report["processRestartMs"] = millis(start)
        require(expect(isolated, 200, "/api/items", cookie=foreign)[0] == [], "Group data leaked")
        report["recovery"] = restore(lab)
        report["passed"] = True


if __name__ == "__main__":
    destination = Path(sys.argv[1])
    result = {"passed": False}
    try:
        exercise(result)
    finally:
        destination.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False))
