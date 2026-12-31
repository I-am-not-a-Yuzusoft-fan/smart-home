"""End-to-end check for optional Supabase wake-up, on an internal-only Docker network.
Requires the pinned local Supabase DB image and SMART_HOME_LAB_LATEST_IMAGE.
No production endpoints, published ports, credentials, bind mounts or paid APIs.
"""

import json
import os
import secrets
import time
from pathlib import Path

from check_release import create, expect
from micro_lab import Lab, docker, require, require_local

PG = "supabase/postgres:17.6.1.136@sha256:f371b5f3f2ac0a05703f33d6e6134515fb2498cab708fb948a0aeb7481467c00"


class WakeLab(Lab):
    def __enter__(self):
        require_local()
        self.wake = secrets.token_hex(32)
        try:
            self.network = docker(
                "network",
                "create",
                "--internal",
                "--label",
                "smart-home.lab=" + self.group,
                self.group,
            )
            self.db = self.run(
                ["--network-alias", "pg", "--shm-size", "128m"],
                {
                    "POSTGRES_DB": "postgres",
                    "POSTGRES_PASSWORD": self.password,
                    "JWT_SECRET": secrets.token_hex(40),
                },
                PG,
            )
            for n in range(130):
                try:
                    docker(
                        "exec",
                        self.db,
                        "pg_isready",
                        "-h",
                        "127.0.0.1",
                        "-U",
                        "postgres",
                        "-d",
                        "postgres",
                    )
                    self.sql("select 1")
                    return self
                except RuntimeError:
                    if docker("inspect", "-f", "{{.State.Running}}", self.db) != "true":
                        break
                    time.sleep(0.25)
            raise RuntimeError("DB not ready")
        except BaseException:
            self.__exit__(None, None, None)
            raise

    def sql(self, sql, database="postgres"):
        return docker(
            "exec",
            "-i",
            "--env",
            "PGPASSWORD",
            self.db,
            "psql",
            "-U",
            "postgres",
            "-XAtq",
            "-v",
            "ON_ERROR_STOP=1",
            "-d",
            "postgres",
            data=sql.encode(),
            env={**os.environ, "PGPASSWORD": self.password},
        )

    def run(self, options, variables, image):
        if "DATABASE_URL" in variables:
            # Tests use curl from the database image on an isolated Docker network.
            if "--publish" in options:
                start = options.index("--publish")
                options = options[:start] + options[start + 2 :]
            variables["DATABASE_URL"] = variables["DATABASE_URL"].replace(
                "/micro?", "/postgres?"
            )
            variables["MIJIA_TRANSPORT"] = "disabled"
            if variables["MIGRATE_ONLY"] == "false":
                variables["DOT_WAKE_SECRET"] = self.wake
                options = ["--network-alias", "green", *options]
        return super().run(options, variables, image)

    def admin_script(self, file, database="postgres", **names):
        names.update(target_db="postgres")
        params = []
        for k, v in names.items():
            params += ["-v", k + "=" + v]
        return docker(
            "exec",
            "-i",
            "--env",
            "PGPASSWORD",
            self.db,
            "psql",
            "-U",
            "postgres",
            "-XAtq",
            "-v",
            "ON_ERROR_STOP=1",
            "-d",
            "postgres",
            *params,
            data=Path(__file__).with_name(file).read_bytes(),
            env={**os.environ, "PGPASSWORD": self.password},
        )

    def install(self):
        return self.admin_script(
            "install_dot_wake.sql",
            service_url="https://local-green-111111111111.asia-east1.run.app",
            runtime_role="local_app",
            group_id=self.group,
        )


class LocalClient:
    channel = "latest"

    def __init__(self, lab):
        self.lab = lab
        self.id = lab.start("latest", wait=False)
        for n in range(60):
            try:
                status, result, _ = self.request("/api/readyz")
                if status == 200 and result.get("active"):
                    return
            except RuntimeError:
                pass
            if docker("inspect", "-f", "{{.State.Running}}", self.id) != "true":
                break
            time.sleep(0.2)
        raise RuntimeError("No ready application")

    def request(self, path, payload=None, cookie="", method=None, agent=None):
        headers = {"Content-Type": "application/json", "X-Requested-With": "fetch"}
        if agent:
            headers.update(
                {
                    "X-Agent-User": agent["id"],
                    "X-Agent-Home": agent["householdId"],
                    "X-Agent-Access": agent["accessRevision"],
                    "X-Agent-Revision": str(agent.get("agentRevision", 0)),
                }
            )
        if cookie:
            headers["Cookie"] = cookie
        options = ["header=" + json.dumps(f"{k}: {v}") for k, v in headers.items()]
        if payload is not None:
            options.append("data=" + json.dumps(json.dumps(payload)))
        raw = docker(
            "exec",
            "-i",
            self.lab.db,
            "curl",
            "-i",
            "-sS",
            "--max-time",
            "6",
            "-X",
            method or ("POST" if payload else "GET"),
            "--config",
            "-",
            "http://green:8080" + path,
            data=("\n".join(options) + "\n").encode(),
        )
        header, _, body = raw.replace("\r", "").partition("\n\n")
        code = int(header.split()[1])
        cookies = next(
            (
                s.partition(": ")[2]
                for s in header.splitlines()
                if s.lower().startswith("set-cookie:")
            ),
            "",
        )
        return code, json.loads(body) if body.startswith(("{", "[")) else {}, cookies


def init(lab):
    lab.sql(
        "create extension if not exists pg_cron;create extension if not exists pg_net;"
    )
    lab.sql(f"select vault.create_secret('{lab.wake}','smart_home_dot_wake')")
    lab.prepare("latest")
    try:
        lab.admin_script(
            "install_dot_wake.sql",
            service_url="https://invalid.example",
            runtime_role="local_app",
            group_id=lab.group,
        )
    except RuntimeError:
        pass
    else:
        raise RuntimeError("installer accepted a non-service origin")
    require(
        lab.sql("select count(*) from cron.job where jobname='smart-home-dot-wake-v1'")
        == "0",
        "failed installation modified cron",
    )
    first = lab.install()
    require(first.isdigit(), "Missing cron job")
    require(first == lab.install(), "cron registration not idempotent")
    # The installer only accepts HTTPS run.app origins. No outbound route is
    # possible here. Substitute the test-only hostname on this private network.
    lab.sql("""select cron.alter_job(jobid,command:=replace(command,'https://local-green-111111111111.asia-east1.run.app','http://green:8080'))
   from cron.job where jobname='smart-home-dot-wake-v1'""")
    lab.activate("paused")
    lab.activate("latest")
    return LocalClient(lab)


def exercise(lab, app):
    _, user, cookie = create(app, lab, "green_tester")
    item, _ = expect(
        app,
        201,
        "/api/items",
        {"typeKey": "lamp", "name": "Wake test", "x": 50, "y": 50},
        cookie,
    )
    user["agentRevision"] = 0
    actor = dict(agent=user, cookie=cookie)
    grant = dict(enabled=True, inventory=True, dot=True, control=True)
    data, _ = expect(app, 200, "/api/agent/tools", grant, method="PUT", **actor)
    user["agentRevision"] = data["revision"]
    remaining = 60 - int(
        lab.sql("select floor(extract(second from clock_timestamp()))::int")
    )
    if remaining < 12:
        time.sleep(remaining + 0.5)
    minute = int(
        lab.sql(
            "select (extract(hour from at_home)*60+extract(minute from at_home))::int from (select (clock_timestamp()+interval '1 minute') at time zone time_zone as at_home from household where id=(select household_id from agent_profile limit 1)) a"
        )
    )
    draft = dict(
        title="Test wake",
        repeat="daily",
        actions=[dict(itemId=item["id"], minute=minute, on=True)],
    )
    path = "/api/agent/dot/routines"
    ticket, _ = expect(app, 200, path, dict(op="preview", draft=draft), **actor)
    expect(
        app, 200, path, dict(op="publish", draft=draft, token=ticket["token"]), **actor
    )
    print("Published a simulated lamp action for the next minute.", flush=True)
    check = """select command from cron.job where jobname='smart-home-dot-wake-v1'"""
    sql = lab.sql(check)
    require(
        sql.count("http://green:8080") == 1 and lab.wake not in sql, "wrong invocation"
    )
    require(not lab.sql(sql), "early wake")
    prior = int(lab.sql("select count(*) from cron.job_run_details"))
    docker("pause", app.id)
    cutoff = time.monotonic() + 75
    try:
        while time.monotonic() < cutoff:
            if (
                int(
                    lab.sql(
                        "select count(*) from cron.job_run_details where end_time is not null"
                    )
                )
                > prior
            ):
                break
            time.sleep(0.35)
        result = lab.sql(
            "select status,return_message from cron.job_run_details order by runid desc limit 1"
        )
        require(
            result.startswith("succeeded|1 row"), "cron did not enqueue one request"
        )
    finally:
        docker("unpause", app.id)
    for _ in range(24):
        response = lab.sql(
            "select coalesce(status_code::text,'failure') from net._http_response order by id desc limit 1"
        )
        if response:
            break
        time.sleep(0.4)

    require(response == "204", "unexpected HTTP response")
    # Also deliver a duplicate while the same minute is still current.
    require(lab.sql(sql).isdigit(), "repeat was not enqueued")
    for _ in range(24):
        if (
            lab.sql("select count(*) from net._http_response where status_code=204")
            == "2"
        ):
            break
        time.sleep(0.3)
    else:
        raise RuntimeError("duplicate delivery failed")
    require(
        lab.sql(
            "select count(*) from command_log where source='automation' and status='ok'"
        )
        == "1",
        "duplicate or missing command",
    )
    lab.activate("paused")
    require(not lab.sql(sql), "maintenance was not silent")
    lab.activate("stable")
    require(not lab.sql(sql), "blue was not silent")
    lab.activate("paused")
    lab.activate("latest")
    require(not lab.sql(sql), "reenabled a pre-switch job")
    lab.sql("select cron.unschedule('smart-home-dot-wake-v1')")
    print(
        "PASS: two HTTP 204 replies, one command, no early/paused/blue/retired job wake."
    )


if __name__ == "__main__":
    require(
        os.environ.get("SMART_HOME_LAB_LATEST_IMAGE"),
        "Choose a locally built latest image",
    )
    with WakeLab() as lab:
        app = init(lab)
        exercise(lab, app)
