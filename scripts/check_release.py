"""Exercise a real local two-channel release. Requires both micro_lab images."""
import concurrent.futures
import json
from pathlib import Path
import re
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


def stage(instance, cookie):
    preview, _ = expect(instance, 200, "/api/butler/parse", {"utterance": "打开客厅台灯"}, cookie)
    require(preview.get("confirmationToken") and preview.get("actions"), "Missing stable preview")
    return {"confirmationToken": preview["confirmationToken"],
            "actions": [{k: p[k] for k in ("itemId", "capabilityKey", "value")} for p in preview["actions"]]}


def verify_output(lab, sensitive):
    markers = {lab.session, lab.code, lab.runtime_password, lab.password, *sensitive}
    markers.update(value.split("=", 1)[1] for value in sensitive if "=" in value)
    for cid in lab.ids:
        if cid != lab.db:
            log = docker("logs", cid)
            require(not any(value and value in log for value in markers),
                    "Sensitive test value appeared in application output")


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
    # Compare every stored field in this small deterministic fixture, including
    # coordinates, ACLs, receipts and encrypted settings. No row leaves Postgres.
    tables = """household app_user household_access_event household_event plan_meta plan_underlay
                corner wall opening room_name item item_type capability_state state_history mode run run_step
                command_log control_guard control_device runtime_secret_config physical_binding_quarantine
                login_session action_preview guest_invite agent_profile agent_memo schema_migrations""".split()
    checks = [f"(SELECT md5(string_agg(digest,'' ORDER BY digest)) FROM "
              f"(SELECT md5(to_jsonb(t)::text) AS digest FROM {table} t) rows)" for table in tables]
    return lab.sql("SELECT jsonb_build_array(" + ",".join(checks) + ")::text", database)


def restored_acl(lab, database):
    return lab.sql("""SELECT md5(jsonb_agg(jsonb_build_array(id,household_id,role,access_revision,access_policy)
                                        ORDER BY id)::text) FROM app_user WHERE NOT panel""", database)


def restored_fixture(lab, app, cookie, lamp):
    # Leave real tickets outstanding at the backup boundary. Seed only the
    # crash-window states that the running simulator would finish immediately.
    expires = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 3600))
    invitation, _ = expect(app, 201, "/api/household/invites",
                           {"restricted": True, "expiresAt": expires, "grants": []}, cookie)
    params = {"minutes": 30, "control": False, "pair": True, "items": [lamp]}
    first, _ = expect(app, 201, "/api/household/panels", params, cookie)
    _, panel = expect(app, 201, "/api/auth/panel", {"code": first["code"]})
    second, _ = expect(app, 201, "/api/household/panels", params, cookie)
    pending = stage(app, cookie)
    request_id, run_id = uuid4(), uuid4()
    lab.sql(f"""BEGIN;
        INSERT INTO command_log(request_id,household_id,item_id,capability_key,target,status,source,
                                created_by,error_code,receipt_deadline)
        SELECT '{request_id}',household_id,item_id,'brightness','89','timeout','manual',created_by,
               'DEVICE_TIMEOUT',now()+interval '5 minutes'
        FROM command_log WHERE item_id='{lamp}' AND status='ok' ORDER BY id DESC LIMIT 1;
        INSERT INTO run(id,household_id,status,definition_snapshot,source)
        SELECT '{run_id}',household_id,'running','{{}}','manual' FROM item WHERE id='{lamp}';
        INSERT INTO run_step(run_id,node_id,path,status) VALUES ('{run_id}','delay','0','running');
        UPDATE agent_profile SET tools=jsonb_set(tools,'{{enabled}}','true'),learn_from=now(),
            pending_id=gen_random_uuid(),pending_digest=decode(repeat('ab',32),'hex'),
            pending_until=now()+interval '5 minutes';
        INSERT INTO agent_memo(owner_id,household_id,item_id,note)
        SELECT owner_id,household_id,'{lamp}','保留此备注' FROM agent_profile;
        COMMIT;""")
    require(lab.sql("""SELECT EXISTS(SELECT FROM action_preview WHERE expires_at>now())
                 AND EXISTS(SELECT FROM guest_invite WHERE panel AND expires_at>now())
                 AND EXISTS(SELECT FROM guest_invite WHERE NOT panel AND expires_at>now())
                 AND EXISTS(SELECT FROM app_user WHERE panel)
                 AND EXISTS(SELECT FROM command_log WHERE receipt_deadline>now())""") == "t",
            "Recovery fixture lacks live approvals or an unfinished command")
    return invitation["inviteToken"], first["code"], panel, second["code"], pending, str(request_id)


def quarantine_copy(lab, snapshot, acl, revision):
    args = {"database": "recovery", "group_id": lab.group, "source_db": "micro", "restore_db": "recovery"}
    for invalid in ({"group_id": lab.group + "-wrong"}, {"source_db": "recovery"}, {"restore_db": "wrong"}):
        try:
            lab.admin_script("recover_group.sql", **{**args, **invalid})
        except RuntimeError:
            require(fingerprint(lab, "recovery") == snapshot, "Refused restore changed the database")
        else:
            raise RuntimeError("Recovery accepted the wrong group or database")
    lab.admin_script("recover_group.sql", **args)
    require(restored_acl(lab, "recovery") == acl, "Recovery changed membership, limits or expiry")
    require(lab.sql(f"""SELECT EXISTS(SELECT FROM deployment_guard WHERE active_channel='paused')
          AND NOT EXISTS(SELECT FROM login_session) AND NOT EXISTS(SELECT FROM action_preview)
          AND NOT EXISTS(SELECT FROM guest_invite) AND NOT EXISTS(SELECT FROM app_user WHERE panel)
          AND NOT EXISTS(SELECT FROM run WHERE status='running')
          AND EXISTS(SELECT FROM run_step WHERE status='skipped' AND finished_at IS NOT NULL)
          AND NOT EXISTS(SELECT FROM command_log WHERE receipt_deadline IS NOT NULL)
          AND EXISTS(SELECT FROM agent_profile WHERE revision={revision+1})
          AND NOT EXISTS(SELECT FROM agent_profile WHERE tools->>'enabled' IS DISTINCT FROM 'false'
              OR learn_from IS NOT NULL OR pending_id IS NOT NULL OR pending_digest IS NOT NULL
              OR pending_until IS NOT NULL)
          AND EXISTS(SELECT FROM agent_memo WHERE note='保留此备注')""", "recovery") == "t",
            "Restore left live credentials, pending actions or missing notes")


def restore(lab, source, admin, cookie, guest, lamp, passwords, sensitive):
    guest_before, _ = expect(source, 200, "/api/auth/me", cookie=guest)
    old_temp, paired, screen, old_pair, preview, request_id = restored_fixture(lab, source, cookie, lamp)
    sensitive.extend([old_temp, paired, screen, old_pair, preview["confirmationToken"]])
    acl = restored_acl(lab, "micro")
    revision = int(lab.sql("SELECT revision FROM agent_profile"))
    snapshot = fingerprint(lab)
    start = time.monotonic()
    backup = docker("exec", lab.db, "pg_dump", "-U", "postgres", "-Fc", "micro", binary=True)
    duration = millis(start)
    # Never run both copies as active writers. This is a local, simulated
    # fixture with no post-backup membership changes or physical transports.
    lab.activate("paused")
    source.wait(False)
    start = time.monotonic()
    lab.sql("CREATE DATABASE recovery")
    docker("exec", "-i", lab.db, "pg_restore", "-U", "postgres", "-d", "recovery",
           "--exit-on-error", "--single-transaction", "--no-owner", "--no-privileges", data=backup)
    restore_ms = millis(start)
    require(fingerprint(lab, "recovery") == snapshot, "Recovered data fingerprint differs")
    quarantine_copy(lab, snapshot, acl, revision)
    # No privileges travel from the backup to the restored service. The grant
    # must fail closed on an incorrect database, group or privileged login.
    names = {"database": "recovery", "group_id": lab.group,
             "target_db": "recovery", "runtime_role": "local_app"}
    for invalid in ({"group_id": lab.group + "-other"}, {"target_db": "micro"}, {"runtime_role": "postgres"}):
        try:
            lab.admin_script("grant_runtime.sql", **{**names, **invalid})
        except RuntimeError:
            require(lab.sql("SELECT NOT has_table_privilege('local_app','app_user','select')", "recovery") == "t",
                    "Recovery granted access before validation")
        else:
            raise RuntimeError("Runtime grant did not check its deployment scope")
    lab.grant_runtime("recovery")
    verified_ms = millis(start)
    restored = lab.start("stable", database="recovery")
    restored.wait(False)
    expect(restored, 503, "/api/items", cookie=cookie)
    expect(source, 503, "/api/items", cookie=cookie)
    # Both copies share a group and are paused. The group alone cannot
    # prevent a mistaken activation against the source connection.
    try:
        lab.admin_script("switch_channel.sql", database="micro", group_id=lab.group, target_db="recovery",
                         **{"from": "paused", "to": "stable"})
    except RuntimeError:
        source.wait(False)
        restored.wait(False)
    else:
        raise RuntimeError("Cutover accepted the wrong database within this group")
    # The SQL script never opens service. Here only the private test copy is
    # activated, after checking the fixture's ACL against the known snapshot.
    lab.activate("stable", database="recovery")
    restored.wait(True)
    for old in (cookie, guest, screen):
        expect(restored, 401, "/api/auth/me", cookie=old)
    expect(restored, 400, "/api/auth/panel", {"code": old_pair})

    def login(before):
        user = before["username"]
        data, session = expect(restored, 200, "/api/auth/login", {"username": user, "password": passwords[user]})
        require(session and all(data[key] == before[key] for key in ("id", "householdId", "role", "policy", "accessRevision")),
                "Restored sign-in did not preserve identity or policy")
        sensitive.append(session)
        return data, session

    owner, fresh = login(admin)
    new_invite = owner["inviteToken"]
    sensitive.append(new_invite)
    require(new_invite != admin["inviteToken"] and re.fullmatch(r"HOME-(?:[A-F0-9]{4}-){2}[A-F0-9]{4}", new_invite),
            "Restored long-lived invitation was not rotated in application format")
    check_model_setting(restored, fresh)
    path = "/api/items/" + lamp + "/states"
    before = lab.sql("SELECT count(*) FROM command_log", "recovery")
    expect(restored, 409, "/api/butler/execute", preview, fresh)
    command(restored, lamp, fresh, 89, 503, request_id=request_id)
    require(lab.sql("SELECT count(*) FROM command_log", "recovery") == before,
            "An old approval or an unknown receipt dispatched again")
    values, _ = expect(restored, 200, path, cookie=fresh)
    require(any(v["capabilityKey"] == "brightness" and v["value"] == 60 for v in values), "Lost lamp state")
    command(restored, lamp, fresh, 65)
    values, _ = expect(restored, 200, path, cookie=fresh)
    require(any(v["capabilityKey"] == "brightness" and v["value"] == 65 for v in values), "Recovered write not visible")
    business_ms = millis(start)
    _, _, unbound = create(restored, lab, "recovery_member", "member")
    sensitive.append(unbound)
    for invalid in (admin["inviteToken"], old_temp):
        expect(restored, 400, "/api/household/bind", {"inviteToken": invalid}, unbound)
    joined, _ = expect(restored, 200, "/api/household/bind", {"inviteToken": new_invite}, unbound)
    require(joined["householdId"] == owner["householdId"], "New code joined the wrong household")
    expect(restored, 200, path, cookie=unbound)
    visitor, restricted = login(guest_before)
    expect(restored, 403, path, cookie=restricted)
    command(restored, lamp, restricted, 66, 403)
    member = "/api/household/members/" + visitor["id"]
    read_only = {**visitor["policy"], "grants": [{"itemId": lamp, "control": False}]}
    expect(restored, 200, member + "/policy", read_only, fresh, method="PUT")
    expect(restored, 200, path, cookie=restricted)
    command(restored, lamp, restricted, 66, 403)
    expect(restored, 204, member, cookie=fresh, method="DELETE")
    expect(restored, 401, path, cookie=restricted)
    expect(source, 503, "/api/items", cookie=cookie)
    lab.activate("paused", database="recovery")
    restored.wait(False)
    return {"backupBytes": len(backup), "backupMs": duration, "restoreMs": restore_ms,
            "restoreVerifyMs": verified_ms, "restoreToReadWriteMs": business_ms, "exerciseMs": millis(start),
            "fingerprintMatched": True, "recoveredInQuarantine": True, "groupAndDatabaseGuards": True,
            "oldSessionsRefused": 3, "oldInvitesAndPairingRefused": True, "replacementInviteUsed": True,
            "runtimeRegranted": True, "unsafeGrantsRefused": 3, "wrongDatabaseCutoverBlocked": True,
            "aclPreserved": True, "readOnlyThenRevoked": True, "modelSettingReadable": True,
            "agentApprovalsCleared": True, "agentNotePreserved": True, "runningSceneCancelled": True,
            "oldPreviewAndReceiptNotReplayed": True, "readWriteVerified": True, "endedPaused": True}


def upgrade_previous(lab):
    # The first twelve SQL files are byte-for-byte the #95 schema. Model its
    # name-only ledger and the seed-after-0012 users without real family data.
    root = Path(__file__).resolve().parents[1] / "sql"
    scripts = sorted(p for p in root.glob("0*.sql") if int(p.name[:4]) <= 12)
    require(len(scripts) == 12, "Expected all migrations through #95")
    legacy = ["CREATE TABLE schema_migrations(filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());"]
    for path in scripts:
        legacy.extend((path.read_text(encoding="utf8"), f"INSERT INTO schema_migrations(filename) VALUES ('{path.name}');"))
    old_group, old_item = uuid4(), uuid4()
    legacy.extend(((root / "seed.sql").read_text(encoding="utf8"), f"""
        UPDATE app_user SET household_id=NULL WHERE username IN ('zhang','li');
        INSERT INTO household(id, name, invite_token) VALUES('{old_group}', '迁移样例','{uuid4()}');
        INSERT INTO app_user(username,display_name,role,household_id,password_hash)
          SELECT 'previous_admin','原家庭','admin','{old_group}',password_hash FROM app_user WHERE username='zhang';
        INSERT INTO item(id, household_id, type_key, name, x, y) VALUES ('{old_item}','{old_group}','lamp','迁移样例',24,32);
        INSERT INTO capability_state(item_id,capability_key,value,source,updated_at)
          VALUES('{old_item}','brightness','52','device',now());"""))
    lab.sql("\n".join(legacy))
    start = time.monotonic()
    isolated = lab.start("stable")
    elapsed = millis(start)
    checked = lab.sql("""SELECT count(*) FROM schema_migrations
      WHERE filename < '0013' AND length(checksum)=64""")
    require(checked == "12", "Existing migrations were not checksummed")
    # Only the disposable seed password, against the newly created local DB.
    for name in ["zhang", "li"]:
        expect(isolated, 403, "/api/auth/login", {"username": name, "password": "demo1234"})
    _, cookie = expect(isolated, 200, "/api/auth/login", {"username": "previous_admin", "password": "demo1234"})
    items, _ = expect(isolated, 200, "/api/items", cookie=cookie)
    require([x["id"] for x in items] == [str(old_item)], "Lost or foreign item after #95 upgrade")
    values, _ = expect(isolated, 200, f"/api/items/{old_item}/states", cookie=cookie)
    require(any(x["capabilityKey"] == "brightness" and x["value"] == 52 for x in values), "State changed on upgrade")
    return isolated, {"migrationAndStartMs": elapsed, "oldChecksumsPinned": int(checked), "demoDenied": 2,
                      "legacyAccount": True, "legacyItem": True, "legacyState": True}


def check_model_setting(app, cookie, configured=True):
    model, _ = expect(app, 200, "/api/butler/model", cookie=cookie)
    require(model["personal"] == configured and "apiKey" not in model, "Wrong or exposed private configuration")
    if configured:
        require(model["configured"] and model["model"] == "deepseek-v4-pro", "Personal setting not readable")


def exercise(report):
    with Lab() as lab, Lab() as other:
        start = time.monotonic()
        lab.prepare("stable", parallel=6)
        report["coldMigration"] = {"jobs": 6, "elapsedMs": millis(start)}
        # New group: both compatible schemas and runtime grants before
        # opening either application revision. Upgrade: pause the old writer
        # across the first Agent migration and its additional privileges.
        lab.prepare("latest")
        blue, blue_two = lab.pair("stable")
        isolated, report["upgrade"] = upgrade_previous(other)
        other.activate("paused")
        isolated.wait(False)
        expect(isolated, 503, "/api/items")
        other.prepare("latest")
        isolated.wait(False)
        other.activate("stable")
        isolated.wait(True)
        report["upgrade"]["pausedAgentMigration"] = True
        report["stableColdStartMs"] = [blue.ready_ms, blue_two.ready_ms]
        report["runtimeNoDDLOrCutover"] = True
        require(lab.sql("SELECT count(*) FROM app_user") == "0", "Production seeded demo users")
        require(lab.sql("SELECT count(*) FROM item_type") == "24", "Missing templates")
        cfg, _ = expect(blue, 200, "/api/public/config")
        require(not cfg["agentEnabled"] and not cfg["demo"] and cfg["registrationCodeRequired"], "Unsafe production flags")
        expect(blue, 401, "/api/wall/snapshot")
        expect(blue, 403, "/api/auth/register", {"username": "wrong", "password": secrets.token_hex(12), "role": "admin"})
        passwords = {name: secrets.token_hex(14) for name in
                     ("local_0", "local_1", "local_2", "local_3", "visit_one", "visit_two")}
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            replies = list(pool.map(lambda i: create([blue, blue_two][i % 2], lab, f"local_{i}", expected=None,
                                                     password=passwords[f"local_{i}"]), range(4)))
        report["simultaneousRegistrations"] = sorted(x[0] for x in replies)
        require(report["simultaneousRegistrations"] == [201, 201, 201, 409], "Group limit race")
        homes = [(x[1], x[2]) for x in replies if x[0] == 201]
        admin, cookie = homes[0]
        _, _, foreign = create(isolated, other, admin["username"])
        # Save a disposable placeholder only. No probe or external request.
        api_key = secrets.token_hex(24)
        expect(blue, 200, "/api/butler/model", {"apiKey": api_key, "model": "deepseek-v4-pro"},
               cookie, method="PUT")
        check_model_setting(blue_two, cookie)
        check_model_setting(blue_two, homes[1][1], False)
        check_model_setting(isolated, foreign, False)
        expect(isolated, 401, "/api/items", cookie=cookie)
        expect(blue, 401, "/api/items", cookie=foreign)
        wrong = lab.start("stable", group=other.group, wait=False)
        require(docker("wait", wrong, timeout=30) != "0", "Foreign group was admitted")
        report["separateGroup"] = {"sharedUsername": True, "wrongCookieRejections": 2, "wrongDBRefused": True}
        _, _, guest1 = create(blue, lab, "visit_one", "member", password=passwords["visit_one"])
        _, _, guest2 = create(blue, lab, "visit_two", "member", password=passwords["visit_two"])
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
        expect(blue_two, 403, "/api/butler/model", cookie=guest)
        expect(blue, 403, "/api/butler/probe", {}, guest)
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
        panel_request = {"minutes": 30, "control": False, "pair": True, "items": [lamp]}
        issued, _ = expect(blue, 201, "/api/household/panels", panel_request, cookie)
        pairing = {"code": issued["code"]}
        expect(isolated, 400, "/api/auth/panel", pairing)
        _, shared = expect(blue_two, 201, "/api/auth/panel", pairing)
        expect(blue, 400, "/api/auth/panel", pairing)
        expect(blue_two, 403, "/api/wall/snapshot", cookie=shared)
        expect(blue, 403, "/api/items", cookie=shared)
        summary, _ = expect(blue, 200, "/api/panel", cookie=shared)
        require(len(summary["lamps"]) == 1 and not summary["lamps"][0]["control"]
                and lamp not in str(summary) and "客厅" not in str(summary), "Panel leaked home details")
        panel_user, _ = expect(blue_two, 200, "/api/auth/me", cookie=shared)
        require(panel_user["panel"] and panel_user["householdId"] == "panel" and not panel_user["policy"]["grants"],
                "Shared identity exposes the actual home")
        expect(blue_two, 404, "/api/agent", cookie=cookie)
        pending = stage(blue, cookie)
        request_id = str(uuid4())
        command(blue, lamp, cookie, 43, request_id=request_id)
        green = lab.start("latest")
        green.wait(False)
        report["images"] = {app.channel: docker("inspect", "--format", "{{.Image}}", app.id)
                            for app in (blue, green)}
        for app in (blue_two, isolated):
            require(docker("inspect", "--format", "{{.Image}}", app.id) == report["images"]["stable"],
                    "Version drift between stable replicas and the upgrade fixture")
        report["latestColdStartMs"] = green.ready_ms
        # Reproduce a missing 0024 on the isolated upgrade fixture while green is inactive.
        lab.sql("ALTER TABLE room_name RENAME COLUMN boundary_wall_ids TO missing_boundary_ids")
        try:
            expect(green, 503, "/api/readyz")
        finally:
            lab.sql("ALTER TABLE room_name RENAME COLUMN missing_boundary_ids TO boundary_wall_ids")
        require(green.wait(False)["active"] is False, "Inactive green was accidentally promoted")
        report["blockedMissingRoomMigration"] = True
        # The old blue image must keep serving if an incomplete green migration
        # is detected. Only the disposable group has its schema changed here.
        for damage, repair in (
                ("ALTER TABLE item_type RENAME COLUMN mijia_identity TO missing_identity",
                 "ALTER TABLE item_type RENAME COLUMN missing_identity TO mijia_identity"),
                ("ALTER INDEX mijia_link_owner RENAME TO missing_owner",
                 "ALTER INDEX missing_owner RENAME TO mijia_link_owner"),
                ("ALTER TABLE item DISABLE TRIGGER require_mijia_identity",
                 "ALTER TABLE item ENABLE TRIGGER require_mijia_identity"),
                ("ALTER TABLE item_type DISABLE TRIGGER keep_mijia_identity_template",
                 "ALTER TABLE item_type ENABLE TRIGGER keep_mijia_identity_template")):
            lab.sql(damage)
            try:
                expect(green, 503, "/api/readyz")
                require(blue.wait(True)["active"], "Existing blue failed during migration check")
            finally:
                lab.sql(repair)
        require(not green.wait(False)["active"], "Schema check must not promote green")
        report["blockedIncompleteMijiaMigration"] = True
        expect(green, 503, "/api/agent", cookie=cookie)
        expect(blue, 204, "/api/auth/logout", {}, homes[1][1])
        report["stableToLatestMs"] = change(lab, blue, green, cookie)
        expect(green, 401, "/api/items", cookie=homes[1][1])
        command(green, lamp, cookie, 43, request_id=request_id)
        require(lab.sql(f"SELECT count(*) FROM command_log WHERE request_id='{request_id}'") == "1",
                "Command repeated during promotion")
        expect(green, 403, "/api/plan", cookie=guest)
        check_model_setting(green, cookie)
        expect(green, 403, "/api/agent", cookie=shared)
        expect(green, 200, "/api/panel", cookie=shared)
        expect(green, 204, "/api/household/members/" + panel_user["id"], cookie=cookie, method="DELETE")
        expect(green, 401, "/api/panel", cookie=shared)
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
        start = time.monotonic()
        docker("restart", "-t", "5", green.id)
        green.port = int(docker("port", green.id, "8080/tcp").split(":")[1])
        green.wait(True)
        check_model_setting(green, cookie)
        report["latestProcessRestartMs"] = millis(start)
        require(expect(green, 200, "/api/agent", cookie=cookie, agent=admin)[0]["tools"]["enabled"],
                "Agent opt-in lost on restart")
        # No external devices or credentials in this lab. Persist the shape of
        # a green read-only scan using the actual runtime grants and ensure
        # the previous blue still reads it after rollback without fake states.
        sensor = str(uuid4())
        lab.sql(f"""BEGIN;
            SET LOCAL ROLE local_app;
            INSERT INTO item_type(key,kind,name,icons,default_width,default_depth,mount,capabilities,driver,mijia_identity)
            SELECT 'home:'||i.household_id||':mijia_sensor_th','device','米家温湿度传感器','sensor',
              t.default_width,t.default_depth,'floor','[]',NULL,true
              FROM item i CROSS JOIN item_type t WHERE i.id='{lamp}' AND t.key='sensor_th';
            INSERT INTO item(id,household_id,type_key,name,x,y,attrs)
            SELECT '{sensor}',household_id,'home:'||household_id||':mijia_sensor_th','测试温湿度计',40,88,
              jsonb_build_object('binding',jsonb_build_object('mode','identity','deviceId','blt.3.lab',
                'householdId',household_id::text,'model','miaomiaoce.sensor_ht.t2'))
              FROM item WHERE id='{lamp}';
            COMMIT;""")

        def check_sensor(app):
            own = expect(app, 200, "/api/items", cookie=cookie)[0]
            others = expect(app, 200, "/api/items", cookie=homes[2][1])[0]
            require(any(row["id"] == sensor and row["typeKey"] == "mijia_sensor_th" for row in own),
                    "Read-only device disappeared on version switch")
            require(all(row["id"] != sensor for row in others), "Read-only device crossed households")
            require(lab.sql(f"SELECT count(*) FROM capability_state WHERE item_id='{sensor}'") == "0",
                    "Unconnected sensor emitted readings")

        check_sensor(green)
        report["latestToStableMs"] = change(lab, green, blue, cookie)
        check_sensor(blue)
        report["readOnlySensorSurvivedRollback"] = True
        writes_before = lab.sql("SELECT count(*) FROM command_log")
        expect(blue_two, 409, "/api/butler/execute", pending, cookie)
        require(lab.sql("SELECT count(*) FROM command_log") == writes_before, "Invalid approval dispatched")
        expect(blue_two, 401, "/api/items", cookie=homes[1][1])
        expect(green, 503, "/api/agent", cookie=cookie)
        expect(blue, 404, "/api/agent", cookie=cookie)
        require(lab.sql("SELECT count(*) FROM agent_profile WHERE tools->>'enabled'='true'") == "0", "Agent still enabled")
        report["rolledBack"] = {"replayReceipts": 1, "oldPreviewRefused": True, "logoutPreserved": True,
                                "greenDisabled": True, "oldClientBlocked": True, "pauseBothRefused": True}
        expect(blue_two, 401, "/api/panel", cookie=shared)
        report["panels"] = {"pairOnce": True, "foreignGroupRejected": True, "onlyRedactedLamps": True,
                            "blockedAgent": True, "revocationSurvivedRollback": True}
        report["stableDBRecoveryMs"] = db_outage(lab, blue_two, lamp, cookie)
        command(blue_two, lamp, cookie, 60)
        start = time.monotonic()
        docker("restart", "-t", "5", blue.id)
        blue.port = int(docker("port", blue.id, "8080/tcp").split(":")[1])
        blue.wait(True)
        expect(blue, 200, "/api/items", cookie=cookie)
        report["processRestartMs"] = millis(start)
        check_model_setting(blue, cookie)
        report["privateSettingAcrossGroupsAndRevisions"] = True
        require(expect(isolated, 200, "/api/items", cookie=foreign)[0] == [], "Group data leaked")
        sensitive = [*passwords.values(), api_key, guest1, guest2, shared, foreign, issued["code"],
                     invitation["inviteToken"], pending["confirmationToken"]]
        for info, session in homes:
            sensitive.extend([info["inviteToken"], session])
        report["recovery"] = restore(lab, blue, admin, cookie, guest, lamp, passwords, sensitive)
        for group in (lab, other):
            verify_output(group, sensitive)
        report["applicationOutputChecked"] = True
        report["applicationOutputStreams"] = ["stdout", "stderr"]
        report["passed"] = True


if __name__ == "__main__":
    destination = Path(sys.argv[1])
    result = {"passed": False}
    try:
        exercise(result)
    finally:
        destination.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False))
