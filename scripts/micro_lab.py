"""Local Docker laboratory for isolated deployment tests. No cloud clients.

Use only freshly built smart-home-local:* images. No existing databases,
credentials or host directories are mounted. Results never include secrets.
"""
import concurrent.futures
from dataclasses import dataclass
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import time


PG_IMAGE = "postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325"


def millis(start):
    return round(1000 * (time.monotonic() - start), 1)


def require(value, message):
    if not value:
        raise RuntimeError(message)


def docker(*args, data=None, env=None, timeout=120, binary=False):
    # The CLI receives only environment variable names. Local throwaway
    # passwords are never interpolated into command lines.
    result = subprocess.run(["docker", *args], input=data, capture_output=True,
                            env=env, timeout=timeout, check=False)
    if args[0] == "logs":
        # A process can write secrets to either stream, including on panic.
        # Never include raw log text in a failing test's error message.
        require(result.returncode == 0, "Could not inspect container output")
        return (result.stdout + b"\n" + result.stderr).decode("utf8", errors="replace")
    if result.returncode:
        raise RuntimeError("Docker step failed (" + args[0] + "): " +
                           result.stderr.decode("utf8", errors="replace")[:320])
    if binary:
        return result.stdout
    return result.stdout.decode("utf8").strip()


def require_local():
    require(not os.environ.get("DOCKER_HOST"), "Clear DOCKER_HOST before local tests")
    host = docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}")
    require(host.startswith(("npipe://", "unix://")), "Only a local Docker engine is supported")
    require(docker("version", "--format", "{{.Server.Os}}") == "linux", "Linux containers required")


@dataclass
class Instance:
    id: str
    port: int
    channel: str
    ready_ms: float = 0

    def request(self, path, payload=None, cookie="", method=None, csrf=True, timeout=8, build=None, agent=None, page=None):
        conn = HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        headers = {"Content-Type": "application/json"}
        if page is not None and path in ("/api/plan", "/api/agent/plan", "/api/plan/history"):
            headers["X-Plan-Page"] = page["id"]
            if page.get("revision"):
                headers["X-Plan-Revision"] = page["revision"]
        if agent:
            headers.update({"X-Agent-User": agent["id"], "X-Agent-Home": agent["householdId"],
                            "X-Agent-Access": agent["accessRevision"], "X-Agent-Revision": str(agent.get("agentRevision", -1))})
        if build:
            headers["X-App-Build"] = build
        if csrf:
            headers["X-Requested-With"] = "fetch"
        if cookie:
            headers["Cookie"] = cookie
        data = json.dumps(payload).encode() if payload is not None else None
        try:
            conn.request(method or ("POST" if data else "GET"), path, body=data, headers=headers)
            res = conn.getresponse()
            if page is not None and path == "/api/plan" and res.status == 200:
                page["revision"] = res.getheader("X-Plan-Revision")
            body = res.read(1048576)
            content = json.loads(body) if body and "application/json" in res.getheader("Content-Type", "") else {}
            return res.status, content, res.getheader("Set-Cookie", "")
        finally:
            conn.close()

    def wait(self, active=None, timeout=60):
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            try:
                status, body, _ = self.request("/api/readyz", timeout=3)
                if status == 200 and body.get("ready") and (active is None or body["active"] == active):
                    require(body["channel"] == self.channel, "Wrong binary channel")
                    return body
            except (OSError, ValueError):
                pass
            time.sleep(.15)
        raise RuntimeError("Readiness timeout for " + self.channel)


class Lab:
    """One deployment group. All resources are private to this fixture."""

    def __init__(self):
        self.group = "micro-" + secrets.token_hex(6)
        self.password = secrets.token_hex(24)
        self.runtime_password = secrets.token_hex(24)
        self.prepared = set()
        self.session = secrets.token_hex(32)
        self.code = secrets.token_hex(16)
        self.ids = []
        self.network = None
        self.db = None

    def __enter__(self):
        require_local()
        try:
            self.network = docker("network", "create", "--label",
                                  "smart-home.lab=" + self.group, self.group)
            self.db = self.run(["--network-alias", "pg", "--shm-size", "128m"],
                               {"POSTGRES_PASSWORD": self.password, "POSTGRES_DB": "micro"},
                               PG_IMAGE)
            self.wait_db()
            return self
        except BaseException:
            self.__exit__(None, None, None)
            raise

    def __exit__(self, *_):
        # Only remove IDs returned by successful docker runs in this process.
        if self.ids:
            docker("rm", "--force", "--volumes", *list(reversed(self.ids)))
        if self.network:
            docker("network", "rm", self.network)

    def run(self, options, variables, image):
        opts = ["run", "-d", "--pull", "never", "--network", self.group, "--label", "smart-home.lab=" + self.group]
        for name in variables:
            opts.extend(["--env", name])
        cid = docker(*opts, *options, image, env={**os.environ, **variables})
        require(re.fullmatch(r"[0-9a-f]{64}", cid), "Unexpected container handle")
        self.ids.append(cid)
        return cid

    def sql(self, sql, database="micro"):
        return docker("exec", "-i", self.db, "psql", "-U", "postgres", "-XAtq",
                      "-v", "ON_ERROR_STOP=1", "-d", database, data=sql.encode())

    def wait_db(self):
        until = time.monotonic() + 60
        while time.monotonic() < until:
            try:
                # TCP becomes ready only after the temporary init server exits.
                docker("exec", self.db, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", "micro")
                return
            except RuntimeError:
                time.sleep(.4)
        raise RuntimeError("PostgreSQL unavailable")

    def admin_script(self, file, database="micro", **names):
        options = []
        for key, value in names.items():
            options.extend(["-v", key + "=" + value])
        return docker("exec", "-i", self.db, "psql", "-U", "postgres", "-XAtq",
                       "-v", "ON_ERROR_STOP=1", "-d", database, *options,
                      data=Path(__file__).with_name(file).read_bytes())

    def prepare(self, channel, image=None, parallel=1):
        """Initialize with the owner, then serve with a non-owner login."""
        if channel in self.prepared:
            return
        if not self.prepared:
            self.sql(f"CREATE ROLE local_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD '{self.runtime_password}'")
        def migrate(_):
            job = self.start(channel, wait=False, image=image, migration=True)
            require(docker("wait", job, timeout=90) == "0", "Migration job failed")
        if parallel > 1:
            with concurrent.futures.ThreadPoolExecutor(max_workers=parallel) as executor:
                list(executor.map(migrate, range(parallel)))
        else:
            migrate(0)
        self.grant_runtime("micro")
        self.prepared.add(channel)

    def grant_runtime(self, database):
        self.admin_script("grant_runtime.sql", database=database, group_id=self.group,
                          target_db=database, runtime_role="local_app")
        require(self.sql("""SELECT NOT has_column_privilege('local_app','deployment_guard','active_channel','update')
              AND NOT has_column_privilege('local_app','deployment_guard','group_id','update')
              AND NOT has_schema_privilege('local_app','public','create')
              AND NOT has_table_privilege('local_app','schema_migrations','update')
              AND NOT has_table_privilege('local_app','physical_binding_quarantine','select')
              AND has_table_privilege('local_app','app_user','select')
              AND (to_regclass('public.agent_profile') IS NULL OR
                    (has_table_privilege('local_app',to_regclass('public.agent_profile'),'update')
                     AND has_table_privilege('local_app',to_regclass('public.agent_memo'),'delete')))""", database) == "t",
                "Invalid runtime permissions for this schema")

    def start(self, channel, group=None, failure_rate="0", wait=True, database="micro", image=None, migration=False):
        require(channel in ("stable", "latest"), "Unexpected channel")
        if database != "micro":
            require(database == "recovery" and not migration and channel in self.prepared,
                    "Recovery uses the restored schema and existing runtime login")
        tag = image or os.environ.get("SMART_HOME_LAB_" + channel.upper() + "_IMAGE") or "smart-home-local:" + channel
        require(re.fullmatch("smart-home-local:[a-z0-9.-]+", tag), "Use a locally built lab image")
        # Fail before docker run if a tag is absent. Never fetch a project image.
        docker("image", "inspect", "--format", "{{.Id}}", tag)
        if not migration and channel not in self.prepared:
            self.prepare(channel, image)
        login = "postgres:" + self.password if migration else "local_app:" + self.runtime_password
        env = {
          "DATABASE_URL": f"postgres://{login}@pg:5432/{database}?sslmode=disable",
          "SESSION_SECRET": self.session, "MICRO_GROUP": group or self.group,
          "HOUSEHOLD_REGISTRATION_CODE": self.code, "RELEASE_CHANNEL": channel,
          "DEMO_MODE": "false", "AUTO_MIGRATE": str(migration).lower(), "AUTO_SEED": "false",
          "MIGRATE_ONLY": str(migration).lower(),
          "MIJIA_TRANSPORT": "test", "SIMULATOR_DELAY": "15ms",
          "SIMULATOR_FAILURE_RATE": failure_rate, "DB_MAX_CONNS": "10",
          "AGENT_ENABLED": str(channel == "latest").lower(),
          "K_SERVICE": "local-simulation", "K_REVISION": channel + "-" + self.group,
        }
        start = time.monotonic()
        cid = self.run(["--publish", "127.0.0.1::8080",
                        "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
                        "--cpus=1", "--memory=512m"], env, tag)
        if not wait:
            return cid
        try:
            endpoint = docker("port", cid, "8080/tcp")
        except RuntimeError:
            state = docker("inspect", "-f", "{{.State.Status}} {{.State.ExitCode}}", cid)
            raise RuntimeError("No published loopback port. Process state " + state) from None
        require(endpoint.startswith("127.0.0.1:"), "Application port must be local")
        instance = Instance(cid, int(endpoint.split(":")[1]), channel)
        try:
            instance.wait()
        except RuntimeError:
            # Deliberately avoid dumping container logs containing sensitive settings.
            state = docker("inspect", "-f", "{{.State.Status}} {{.State.ExitCode}}", cid)
            raise RuntimeError("Application readiness failed. Process state " + state) from None
        instance.ready_ms = millis(start)
        return instance

    def pair(self, channel, **options):
        self.prepare(channel, options.get("image"), parallel=2)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            pair = list(pool.map(lambda _: self.start(channel, **options), range(2)))
        if channel == "latest":
            self.activate("paused")
            self.activate(channel)
        for server in pair:
            server.wait(True)
        return pair

    def activate(self, target, database="micro"):
        require(target in ("stable", "latest", "paused"), "Invalid activation")
        current = self.sql("SELECT active_channel FROM deployment_guard WHERE singleton", database)
        self.admin_script("switch_channel.sql", database=database, target_db=database,
                          group_id=self.group, **{"from": current, "to": target})

    def sample(self, pair):
        ids = [app.id for app in pair]
        raw = docker("stats", "--no-stream", "--format", "{{.MemUsage}}|{{.CPUPerc}}", *ids)
        def mib(raw):
            match = re.match(r"([0-9.]+)\s*([a-zA-Z]+)", raw)
            return round(float(match[1]) * {"B": 2**-20, "KiB": 2**-10, "MiB": 1, "GiB": 1024}[match[2]], 3)
        rows = [line.split("|") for line in raw.splitlines()]
        require(len(rows) == len(pair), "Incomplete resource sample")
        # Disposable network, one IP per replica. Keep only the counts, sorted
        # independently of Docker's stats output, without recording addresses.
        pools = json.loads(self.sql("""SELECT COALESCE(json_agg(n ORDER BY n DESC),'[]')
            FROM (SELECT count(*) n FROM pg_stat_activity WHERE application_name LIKE 'smart-home-%'
                  GROUP BY client_addr) clients"""))
        require(len(pools) <= len(pair), "Unexpected application clients")
        pools.extend([0] * (len(pair) - len(pools)))
        return {"memoryMiB": [mib(x[0]) for x in rows],
                "cpuPercent": [float(x[1].rstrip("%")) for x in rows],
                "connections": sum(pools), "poolSizesDescending": pools}


def audit_writes(lab, result):
    # This fixture only issues simulated brightness writes. The initial
    # catalog value is 0. History omits successful writes of the same value.
    # Compare the entire ordered series after all HTTP clients have stopped.
    check = json.loads(lab.sql("""WITH accepted AS (
        SELECT item_id, applied_value, completed_at, id,
               lag(applied_value,1,'0'::jsonb) OVER
                  (PARTITION BY item_id ORDER BY completed_at,id) AS previous
        FROM command_log WHERE status='ok'
      ), expected AS (
        SELECT item_id, jsonb_agg(applied_value ORDER BY completed_at,id) AS levels
        FROM accepted WHERE applied_value IS DISTINCT FROM previous GROUP BY item_id
      ), actual AS (
        SELECT item_id,jsonb_agg(value ORDER BY id) AS levels FROM state_history
        WHERE capability_key='brightness' GROUP BY item_id
      ) SELECT json_build_object(
        'accepted',(SELECT count(*) FROM accepted),
        'historyChanges',(SELECT count(*) FROM state_history),
        'pending',(SELECT count(*) FROM command_log WHERE completed_at IS NULL OR receipt_deadline IS NOT NULL),
        'leased',(SELECT count(*) FROM control_device WHERE lease_owner IS NOT NULL),
        'incorrectReceipt',(SELECT count(*) FROM command_log c LEFT JOIN item i ON i.id=c.item_id
          LEFT JOIN app_user u ON u.id=c.created_by WHERE c.household_id IS DISTINCT FROM i.household_id
          OR c.household_id IS DISTINCT FROM u.household_id OR c.capability_key IS DISTINCT FROM 'brightness'
          OR CASE WHEN c.status='ok' THEN c.applied_value IS DISTINCT FROM c.target ELSE c.applied_value IS NOT NULL END),
        'historyMismatch',(SELECT count(*) FROM expected e FULL JOIN actual a USING (item_id)
          WHERE e.levels IS DISTINCT FROM a.levels),
        'finalMismatch',(SELECT count(*) FROM item i LEFT JOIN expected e ON e.item_id=i.id
          LEFT JOIN capability_state s ON s.item_id=i.id AND s.capability_key='brightness'
          WHERE s.value IS DISTINCT FROM COALESCE(e.levels->-1,'0'::jsonb)))"""))
    # One successful replay batch and two cross-replica markers per home
    # outside the measured load, plus the optional fault verification series.
    expected = (result["load"]["successfulWriteMs"]["n"] + 3 * result["config"]["homes"]
                + (result.get("faultChecks") or {}).get("successfulChanges", 0))
    check["expectedAccepted"] = expected
    result["writeAudit"] = check
    if check["accepted"] != expected or not 0 < check["historyChanges"] <= expected:
        result["passed"] = False
        result["failure"] = "Successful request and receipt counts disagree"
    mismatches = [k for k in ("pending", "leased", "incorrectReceipt", "historyMismatch", "finalMismatch") if check[k]]
    if mismatches:
        result["passed"] = False
        result["failure"] = "Write audit: " + ", ".join(mismatches)
        # Numeric evidence only. Diagnose whether receipt-time ordering is
        # consistent with intent order, or whether a claim survived rejection.
        result["auditDetails"] = json.loads(lab.sql("""WITH s AS (
            SELECT item_id, applied_value, completed_at,
                   lag(completed_at) OVER w AS previous_at,
                   lag(applied_value,1,'0'::jsonb) OVER w AS previous_value, created_at, id
            FROM command_log WHERE status='ok'
            WINDOW w AS (PARTITION BY item_id ORDER BY created_at,id)
          ), expected AS (
            SELECT item_id, jsonb_agg(applied_value ORDER BY created_at,id) AS levels
            FROM s WHERE applied_value IS DISTINCT FROM previous_value GROUP BY item_id
          ), actual AS (
            SELECT item_id,jsonb_agg(value ORDER BY id) AS levels FROM state_history
            WHERE capability_key='brightness' GROUP BY item_id
          ) SELECT json_build_object(
            'completionInversions',(SELECT count(*) FROM s WHERE completed_at < previous_at),
            'completionTies',(SELECT count(*) FROM s WHERE completed_at = previous_at),
            'intentVsHistory',(SELECT count(*) FROM expected e FULL JOIN actual a USING(item_id)
              WHERE e.levels IS DISTINCT FROM a.levels),
            'stateVsHistory',(SELECT count(*) FROM actual a LEFT JOIN capability_state t
              ON a.item_id=t.item_id AND t.capability_key='brightness'
              WHERE t.value IS DISTINCT FROM a.levels->-1),
            'leasesStillValid',(SELECT count(*) FROM control_device WHERE lease_owner IS NOT NULL
              AND lease_until>clock_timestamp()),
            'timeoutRejections',(SELECT count(*) FROM command_log WHERE status='rejected'
              AND error LIKE '%等待超时%'),
            'mismatchedValue',(SELECT count(*) FROM command_log WHERE
              (status='ok' AND target IS DISTINCT FROM applied_value)
              OR (status<>'ok' AND applied_value IS NOT NULL)))"""))


def bench(args):
    binary = str(Path(args.bench).resolve(strict=True))
    with Lab() as lab:
        opts = {"failure_rate": "0.3" if args.failures else "0"}
        if args.image:
            opts["image"] = args.image
        pair = lab.pair(args.channel, **opts)
        image_id = docker("inspect", "--format", "{{.Image}}", pair[0].id)
        require(docker("inspect", "--format", "{{.Image}}", pair[1].id) == image_id, "Replica image drift")
        ports = ",".join(str(app.port) for app in pair)
        command = [binary, "--ports", ports, "--homes", str(args.homes), "--workers", str(args.workers)]
        if args.failures:
            command += ["--failures"]
        if args.duration:
            command += ["--duration", args.duration, "--rate", str(args.rate)]
        else:
            command += ["--requests", str(args.requests)]
        samples = []
        start = time.monotonic()
        with subprocess.Popen(command, env={**os.environ, "HOUSEHOLD_REGISTRATION_CODE": lab.code},
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE) as runner, \
                concurrent.futures.ThreadPoolExecutor(max_workers=1) as pump:
            # Read during execution, including on Windows with small pipe buffers.
            result_stream = pump.submit(runner.communicate)
            try:
                while not result_stream.done():
                    samples.append({"second": round(time.monotonic() - start, 1), **lab.sample(pair)})
                    concurrent.futures.wait([result_stream], timeout=6 if args.duration else .1)
                stdout, _ = result_stream.result()
            finally:
                if runner.poll() is None:
                    runner.kill()
        result = json.loads(stdout)
        require(bool(samples), "No telemetry")
        for app in pair:
            app.wait(True, timeout=5)
            require(docker("inspect", "--format", "{{.RestartCount}}", app.id) == "0", "Unexpected restart")
        result["container"] = {"image": image_id, "dbImage": PG_IMAGE, "cpuPerApp": 1, "mibPerApp": 512,
                               "healthyAtEnd": len(pair), "restarts": 0,
                               "maxSinglePool": max(s["poolSizesDescending"][0] for s in samples),
                               "startupReadyMs": [app.ready_ms for app in pair],
                               "maxAppConnections": max(s["connections"] for s in samples),
                               "maxAppMiB": max(max(s["memoryMiB"]) for s in samples),
                               "samples": samples}
        if runner.returncode == 0 and result["passed"]:
            audit_writes(lab, result)
        Path(args.output).write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(args.channel, args.homes, result["passed"], result.get("failure", ""), result["load"]["requests"],
              result["load"]["successfulReadMs"], result["load"]["successfulWriteMs"], flush=True)
        require(runner.returncode == 0 and result["passed"], "Benchmark did not pass")


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("channel", choices=["stable", "latest"])
    parser.add_argument("--homes", type=int, choices=(1, 2, 3), default=3)
    parser.add_argument("--workers", type=int, default=24)
    parser.add_argument("--requests", type=int, default=1500)
    parser.add_argument("--duration")
    parser.add_argument("--rate", type=int, default=8)
    parser.add_argument("--bench", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--image")
    parser.add_argument("--failures", action="store_true")
    bench(parser.parse_args())
