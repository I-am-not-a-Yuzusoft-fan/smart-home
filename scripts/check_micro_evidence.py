"""Verify the published, local two-channel measurement bundle (no network)."""

import json
import math
import re
import sys
from pathlib import Path
from statistics import median

ROOT = Path(__file__).resolve().parents[1]
BUNDLE = ROOT / "docs" / "verification" / "measurements.json"
PROFILES = {"1": (1, 8), "2": (2, 16), "3": (3, 24), "over": (3, 48),
            "fault": (3, 24), "soak": (3, 24)}


def require(ok, description):
    if not ok:
        raise ValueError(description)


def check_latency(result, path, target=None):
    values = [result[p] for p in ("p50", "p95", "p99")]
    require(all(math.isfinite(v) and v >= 0 for v in values), f"{path} missing or invalid latency")
    require(values == sorted(values), f"{path} percentiles out of order")
    if target is not None:
        require(result["p95"] <= target, f"{path} P95 {result['p95']} ms exceeds {target} ms")


def check_profile(channel, name, image, result, *, baseline=False):
    path = f"{channel}/{name}"
    homes, workers = PROFILES[name]
    config, checks, load = result["config"], result["checks"], result["load"]
    ws, container = result["websocket"], result["container"]
    require(result["passed"] and not load["unexpected"], f"{path} unexpected response")
    require(checks["channel"] == channel and container["image"] == image, f"{path} image or channel drift")
    require((config["homes"], config["workers"]) == (homes, workers), f"{path} scale")
    require(config["failures"] == (name == "fault"), f"{path} fault mode")
    require(checks["simulatedLamps"] == 8 * homes, f"{path} device count")
    require(checks["sameIdAccepted"] == 20 * homes, f"{path} replay batch")
    require(checks["distinctReceipts"] == checks["brightnessTransitions"] == homes, f"{path} replay side effects")
    pairs = homes * (homes - 1)
    require(checks["crossHomeReadsDenied"] == 6 * pairs and
            checks["crossHomeWritesDenied"] == 2 * pairs, f"{path} missing cross-home denials")
    require(ws["connections"] == checks["revokedConnections"] == 2 * homes and
            checks["revokedCookieChecks"] == 4 * homes, f"{path} missing revocation checks")
    require(ws["frames"] > 0 and ws["invalidFrames"] == 0, f"{path} invalid or missing WS traffic")
    require(ws["crossReplicaMarkerMs"]["n"] == 2 * homes, f"{path} incomplete cross-instance observations")
    check_latency(ws["crossReplicaMarkerMs"], path + "/push")
    require(ws["crossReplicaMarkerMs"]["p99"] <= 3000, f"{path} cross-instance delivery >3s")

    n = load["requests"]
    require(n == sum(load["httpStatus"].values()) == sum(load["requestsPerHome"]) ==
            sum(load["requestsPerInstance"]), f"{path} load counts disagree")
    require(len(load["requestsPerHome"]) == homes and min(load["requestsPerHome"]) > 0 and
            len(load["requestsPerInstance"]) == 2 and min(load["requestsPerInstance"]) > 0,
            f"{path} inactive household or replica")
    require(n == load["success"] + load["expectedDeviceFailures"] + load["conflicts"],
            f"{path} incomplete outcome categories")
    reads, writes = load["successfulReadMs"], load["successfulWriteMs"]
    require(min(reads["n"], writes["n"]) > 0 and reads["n"] + writes["n"] == load["success"],
            f"{path} successful samples")
    require(reads["n"] == load["httpStatus"].get("200", 0) and
            writes["n"] == load["httpStatus"].get("202", 0) and
            load["conflicts"] == load["httpStatus"].get("409", 0) and
            load["expectedDeviceFailures"] == load["httpStatus"].get("503", 0), f"{path} HTTP breakdown")
    reasons = load["conflictReasons"]
    allowed = {"busyOrRebound", "queueFull", "waitExpired", "staleState", "superseded",
               "protected", "reusedID", "other"}
    require(set(reasons) <= allowed and sum(reasons.values()) == load["conflicts"] and
            all(isinstance(v, int) and v > 0 for v in reasons.values()), f"{path} conflict breakdown")
    require(load["conflictMs"]["n"] == load["conflicts"] and
            load["deviceFailureMs"]["n"] == load["expectedDeviceFailures"], f"{path} rejection samples")
    require(math.isclose(n / load["seconds"], load["requestsPerSecond"], rel_tol=1e-6) and
            math.isclose(load["success"] / load["seconds"], load["successPerSecond"], rel_tol=1e-6),
            f"{path} rate calculation")
    design = name in {"1", "2", "3", "soak"}
    check_latency(reads, path + "/read", 250 if design else None)
    check_latency(writes, path + "/write", 500 if design else None)
    if name == "soak":
        require(load["seconds"] >= 900 and abs(load["requestsPerSecond"] - 8) < .1,
                f"{path} duration or pace")
    else:
        require(n >= 1500 and n == config["requests"] and reads["n"] * 10 == n * 7,
                f"{path} sample size or read/write mix")
    if name == "fault":
        f = result["faultChecks"]
        require(f["attempts"] == f["replaysNoWrites"] == f["uniqueReceipts"] == 30 * homes and
                f["attempts"] == f["successfulChanges"] + f["failedNoWrites"] and
                f["failedNoWrites"] > 0 and load["expectedDeviceFailures"] > 0,
                f"{path} didn’t exercise device failures and replay")
    else:
        require(load["expectedDeviceFailures"] == 0, f"{path} non-injected failures")
    samples = container["samples"]
    require(len(container["startupReadyMs"]) == 2 and container["cpuPerApp"] == 1 and
            container["mibPerApp"] == 512 and samples, f"{path} resources")
    require(max(row["connections"] for row in samples) == container["maxAppConnections"] <= 20,
            f"{path} connection count")
    require(max(max(row["memoryMiB"]) for row in samples) == container["maxAppMiB"] <= 512,
            f"{path} memory sample")
    if not baseline:
        require(container["healthyAtEnd"] == 2 and container["restarts"] == 0, f"{path} replica health")
        for sample in samples:
            pools = sample["poolSizesDescending"]
            require(len(pools) == len(sample["memoryMiB"]) == len(sample["cpuPercent"]) == 2 and
                    10 >= pools[0] >= pools[1] >= 0 and sum(pools) == sample["connections"],
                    f"{path} replica pool sampling")
        require(max(s["poolSizesDescending"][0] for s in samples) == container["maxSinglePool"] <= 10,
                f"{path} peak replica pool")
        if name == "soak":
            require(samples[0]["second"] < 10 and samples[-1]["second"] >= 890, f"{path} short telemetry")
        audit = result["writeAudit"]
        accepted = writes["n"] + 3 * homes + (result.get("faultChecks") or {}).get("successfulChanges", 0)
        require(audit["accepted"] == audit["expectedAccepted"] == accepted and 0 < audit["historyChanges"] <= accepted and
                all(audit[k] == 0 for k in ("pending", "leased", "incorrectReceipt", "historyMismatch",
                                             "finalMismatch")), f"{path} incorrect write history")
    return n


def check_edits(channel, image, edits):
    require(edits["channel"] == channel and edits["image"] == image and edits["homes"] == 3 and
            edits["people"] == edits["rounds"] == 6, f"{channel} conditional write fixture")
    require(edits["competingPairs"] == edits["explicitReconfirmations"] == edits["lateDraftsBlocked"] == 18
            and edits["consistentReplays"] == 36 and edits["scopeDenials"] == 6 and
            edits["historyChangesIncludingSetup"] == 42 and edits["unfinishedReceipts"] == edits["heldLeases"] == 0,
            f"{channel} stale overwrite or command replay")


def check_cutover(cutover, images):
    require(cutover["passed"] and cutover["isolationAndReceiptsVerified"] and cutover["homes"] == 3 and
            cutover["images"] == {"blue1": images["stable"], "blue2": images["stable"], "green": images["latest"]},
            "cutover image provenance or isolation")
    phases = cutover["phases"]
    require([p["channel"] for p in phases] == ["stable", "paused", "latest", "paused", "stable"],
            "cutover channel order")
    expected = {"stable": {"200": 36, "202": 72, "503": 54}, "paused": {"503": 162},
                "latest": {"200": 18, "202": 36, "503": 108}}
    for p in phases:
        statuses = expected[p["channel"]]
        require(p["load"]["http"] == statuses and p["newReceipts"] == p["newTransitions"] == statuses.get("202", 0),
                "unexpected writes or missing denials in cutover")
    require([t["from"] for t in cutover["cutovers"]] == ["stable", "latest"], "both drain directions")
    for t in cutover["cutovers"]:
        require(t["admittedCompleted202"] == t["awaitingAdmissionDenied403"] == t["previewsCleared"] ==
                t["pausedConfirmations503"] == 3 and t["pauseAndDrainMs"] >= t["pauseCommitMs"] > 0,
                "in-flight handling during pause")
    totals = cutover["totals"]
    require(totals["loadRequests"] == 810 and totals["loadHttp"] == {"200": 90, "202": 180, "503": 540}
            and totals["crossHousehold404"] == 30 and totals["receiptsIncludingSetupAndCutovers"] == 198
            and totals["confirmedTransitionsIncludingSetupAndCutovers"] == 192, "cutover totals")


def check_suite(channel, v):
    require(re.fullmatch(r"[a-f0-9]{40}", v["commit"]) and
            re.fullmatch(r"sha256:[a-f0-9]{64}", v["image"]), f"{channel} image provenance")
    go, race, front = v["go"], v["race"], v["frontend"]
    expected_skips = {"TestAgentBrowser", "TestAgentMicroLoad"} if channel == "latest" else set()
    require(go["vetEmpty"] and go["topPassed"] > 0 and not go["failed"] and
            set(go["skipped"]) == expected_skips, f"{channel} Go suite")
    require(all(p["status"] == "pass" for p in go["packages"].values()), f"{channel} Go packages")
    require(race["passed"] == go["topPassed"] and race["raceReports"] == 0 and not race["failed"] and
            set(race["skipped"]) == expected_skips, f"{channel} race detector")
    require(front["passed"] == front["total"] > 0 and front["build"] and front["typecheck"],
            f"{channel} frontend suite")
    ui = v["browser"]
    require(len(ui["commands"]) >= 5, f"{channel} missing browser command coverage")
    require(len(ui["editor"]) == 26 and len(set(ui["editor"])) == 26 and
            len(ui["gl"]["clickToTexturesMs"]) == 5, f"{channel} browser evidence")
    require(ui["panels"]["childLampConfirmed"] and ui["panels"]["readOnlyGuest"] and
            ui["panels"]["refreshKeptRestricted"] and not ui["panels"]["pageErrors"],
            f"{channel} panel privacy")
    require(len(ui["local"]["peer_clear"]["ms"]) == 7 and
            max(ui["local"]["peer_clear"]["ms"]) <= 2000, f"{channel} logout propagation")
    require(set(v["profiles"]) == set(PROFILES), f"{channel} missing profiles")
    check_edits(channel, v["image"], v["conditionalWrites"])
    return sum(check_profile(channel, key, v["image"], run) for key, run in v["profiles"].items())


def check_release(r):
    require(r["passed"] and r["coldMigration"]["jobs"] == 6 and
            r["upgrade"]["pausedAgentMigration"] and r["upgrade"]["oldChecksumsPinned"] == 12 and r["upgrade"]["demoDenied"] == 2,
            "migration, previous version or demo")
    require(r["simultaneousRegistrations"] == [201, 201, 201, 409] and r["simultaneousInvite"] == [200, 400],
            "capacity or invitation")
    require(r["separateGroup"]["wrongCookieRejections"] == 2 and r["separateGroup"]["wrongDBRefused"] and
            r["runtimeNoDDLOrCutover"] and r["privateSettingAcrossGroupsAndRevisions"], "group isolation")
    require(all(r["rolledBack"].values()) and r["rolledBack"]["replayReceipts"] == 1 and
            all(r["panels"].values()), "release or revoked panel")
    rec = r["recovery"]
    require(rec["runtimeRegranted"] and rec["unsafeGrantsRefused"] == 3 and rec["wrongDatabaseCutoverBlocked"],
            "restore grant or channel changed the wrong database")
    require(rec["oldSessionsRefused"] == 3 and all(rec.values()) and
            0 < rec["restoreMs"] <= rec["restoreVerifyMs"] <= rec["restoreToReadWriteMs"] <= rec["exerciseMs"],
            "backup or quarantine")
    require(set(r["applicationOutputStreams"]) == {"stdout", "stderr"} and r["applicationOutputChecked"],
            "application output checks")


def check_streams(data, images):
    studies = data["streamSwitches"]
    require(len(studies) == 3, "expected three WebSocket cutovers")
    db_image = data["versions"]["stable"]["profiles"]["3"]["container"]["dbImage"].split("@")[-1]
    for item in studies:
        require(item["passed"] and item["homes"] == 3 and item["tabsPerHome"] == 8 and
                item["images"] == {"blue1": images["stable"], "blue2": images["stable"],
                                   "green1": images["latest"], "green2": images["latest"],
                                   "database": db_image}, "stream fixture or image")
        require(item["totals"] == {"peakConnections": 24, "initialSnapshots": 72, "reconnected": 48,
                                   "paused4403": 48, "inactive503": 42, "anonymous401": 6,
                                   "deliveries": 144, "crossReplica": 72}, "stream checks incomplete")
        phases = item["phases"]
        require([p["channel"] for p in phases] == ["stable", "paused", "latest", "paused", "stable"],
                "stream switch order")
        for i, p in enumerate(phases, 1):
            paused = p["channel"] == "paused"
            require(p["activation"] == i and p["inactive503"] == (12 if paused else 6) and
                    p["anonymous401"] == (0 if paused else 2), "stream handshake checks")
            if paused:
                continue
            require(p["initialSnapshots"] == p["sessionChecks"] == 24 and p["tabsByReplica"] == [12, 12] and
                    p["allConnectedMs"] > 0 and [w["writer"] for w in p["waves"]] == [1, 2],
                    "missing stream connections or writers")
            for w in p["waves"]:
                require(w["writes"] == 3 and w["deliveries"] == 24 and w["crossReplica"] == 12 and
                        0 < w["allObservedMs"] <= 3000, "incomplete or delayed brightness update")
        for retired in (phases[1]["retired"], phases[3]["retired"], item["logout"]):
            require(retired["closed4403"] == retired["frames"]["access_changed"] == 24 and
                    0 < retired["allClosedMs"] <= 3000, "existing sessions did not close promptly")
        require(item["logout"]["revoked401"] == 6, "revoked session reconnected")


def check_extended(channel, version, study):
    """The cancelled-commit reproducer has its own baseline and sample size."""
    old, new = study["before"], study["after"]
    require((new["image"], new["commit"]) == (version["image"], version["commit"]) and
            old["image"] != new["image"] and old["commit"] != new["commit"], "extended image provenance")
    require("TestAdjustmentCancelledDuringRetryCommit" in version["race"]["selected"],
            f"{channel} missing cancellation regression")
    for stage in (old, new):
        require(len(stage["runs"]) == 3, f"{channel} extended trial count")
        for result in stage["runs"]:
            config = result["config"]
            require(config == {"homes": 3, "workers": 48, "requests": 15000, "failures": False} and
                    result["load"]["requests"] == 15000 and result["load"]["successfulReadMs"]["n"] == 10500,
                    f"{channel} extended scale or mix")
            require(result["container"]["dbImage"] == version["profiles"]["over"]["container"]["dbImage"],
                    f"{channel} extended database image")
            if stage is new:
                check_profile(channel, "over", stage["image"], result)
                continue
            # These are failed historical samples, never counted as passing runs.
            load = result["load"]
            require(not result["passed"] and result["container"]["image"] == old["image"] and
                    result["checks"]["channel"] == channel and not load["unexpected"] and
                    load["success"] + load["conflicts"] == load["requests"] and
                    sum(load["conflictReasons"].values()) == load["conflicts"],
                    f"{channel} extended historical result")
            if result["failure"] == "marker write (HTTP 409)":
                require(channel == "latest" and "writeAudit" not in result and
                        result["checks"]["revokedCookieChecks"] == 0, "incomplete post-load marker")
            else:
                audit = result["writeAudit"]
                require(result["failure"] == "Write audit: leased" and audit["leased"] > 0 and
                        0 <= result["auditDetails"]["leasesStillValid"] <= audit["leased"] and
                        audit["accepted"] == audit["expectedAccepted"] == load["successfulWriteMs"]["n"] + 9 and
                        not any(audit[key] for key in ("pending", "incorrectReceipt", "historyMismatch",
                                                      "finalMismatch")), "historical lease evidence")
    print(f"{channel} held leases per extended trial:",
          [r.get("writeAudit", {}).get("leased", "marker 409") for r in old["runs"]], "->",
          [r["writeAudit"]["leased"] for r in new["runs"]])


def check_agent(data):
    a = data["agent"]
    group = a["deployment"]
    require(group["passed"] and group["mode"] == "full" and group["homes"] == 3 and group["workers"] == 24,
            "Agent scale")
    require(group["container"]["image"] == data["versions"]["latest"]["image"], "Agent image")
    for stage, n in (("coldFirstPerTabAndRoute", 72), ("warm", 1512)):
        r = group["load"][stage]
        require(r["attempts"] == r["successful"] == n and r["byReplica"] == [n // 2, n // 2] and
                not (r["missingNoStore"] or r["isolationOrContentMismatch"] or r["invalidJson"] or r["transportErrors"]),
                "Agent " + stage)
        for route, summary in r["routes"].items():
            check_latency(summary["successMs"], "Agent deployed " + route, 250)
    restarted = a["restartedDeployment"]
    trials = restarted["restartBursts"]
    require(restarted["passed"] and restarted["container"]["image"] == group["container"]["image"] and
            restarted["container"]["dbImage"] == group["container"]["dbImage"] and
            restarted["checks"] == group["checks"] and len(trials) == 5 and
            restarted["homes"] == 3 and restarted["workers"] == 24 and restarted["logins"] == 12,
            "Agent restart scenario")
    for case in [restarted] + trials:
        if case is not restarted:
            require(0 < case["bothReadyMs"] < case["throughWarmMs"], "Agent restart timestamps")
        warm = 1512 if case is restarted else 72
        for stage, n in (("coldFirstPerTabAndRoute", 72), ("firstRequestSubset", 24), ("warm", warm)):
            phase = case["load"][stage]
            require(phase["attempts"] == phase["successful"] == n and phase["byReplica"] == [n // 2] * 2 and
                    not (phase["missingNoStore"] or phase["isolationOrContentMismatch"] or
                         phase["invalidJson"] or phase["transportErrors"]),
                    f"Agent restart {stage} scope, privacy or error")
            check_latency(phase["successMs"], "Agent restart " + stage, 250)
            if stage != "firstRequestSubset":
                require(set(phase["routes"]) == {"tick", "dashboard", "insights"}, "restart routes")
                for name, route in phase["routes"].items():
                    require(route["successful"] == n // 3, "Agent route sample")
                    check_latency(route["successMs"], "Agent restart " + name, 250)
    c = group["checks"]
    require(c["crossHomeDenied"] == c["wrongAccountDenied"] == 24 and
            c["restrictedReadsAndWritesDenied"] == 48 and c["oldGrantDeniedAndEmptyProfile"] == 6,
            "Agent access lifecycle")
    require({"TestAgentBrowser", "TestAgentMicroLoad"} <= set(a["tested"]), "Agent opt-ins")
    require(set(a["stages"]) == set(a["inProcess"]) == {"cold", "warm", "ready", "mixed"},
            "missing reset, warm, readiness or mixed scenario")
    require(a["stages"]["mixed"]["controls"] == 3, "missing manual controls during concentrated Agent reads")
    for phase, size in (("original", 6), ("batched", 6), ("postCleanup", 3), ("combined", 1)):
        rows = a["comparison"][phase]
        require(len(rows) == size and all(row["mixed"]["controls"] == 3 for row in rows), "Agent trial counts")
        for row in rows:
            for stage in ("cold", "warm", "ready", "mixed"):
                expected = 720 if stage == "warm" else 72
                require(row[stage]["count"] == expected and row[stage]["invalid"] == 0 and
                        row[stage]["poolMax"] == 10 and row[stage]["slowestP99"] >= row[stage]["slowestP95"] > 0,
                        f"Agent invalid {phase} {stage} comparison")
    require(len(a["repeat"]) == 3 and len(a["tested"]) == 23 and
            all(name in a["web"] for name in ("trace passed", "memory passed")),
            "missing Agent regression results")
    for row in a["repeat"]:
        require(row["mixed"]["controls"] == 3, "Agent load repeat missing manual controls")
        for k in ("cold", "warm", "ready", "mixed"):
            require(row[k]["invalid"] == 0 and row[k]["count"] == (720 if k == "warm" else 72)
                    and row[k]["slowestP99"] >= row[k]["slowestP95"] > 0, "Agent invalid repeat")
    for stage, routes in a["inProcess"].items():
        stage_stats = a["stages"][stage]
        require(stage_stats["invalid"] == 0 and stage_stats["count"] == (720 if stage == "warm" else 72)
                and stage_stats["poolMax"] == 10 and set(routes) == {"dashboard", "tick", "insights"}
                and sum(row["n"] for row in routes.values()) == stage_stats["count"], f"Agent {stage} sample")
        for name, row in routes.items():
            check_latency(row, "in-process " + name)
            if row["p95"] > 250:
                print(f"WARNING: in-process {stage} {name} P95 {row['p95']} ms exceeds 250 ms")


def check_dashboard(data):
    """The offline view has no fetch or CDN. Verify its embedded summary."""
    page = BUNDLE.with_name("index.html").read_text(encoding="utf-8")
    match = re.search(r'<script type="application/json" id="metrics">(.+?)</script>', page, re.S)
    require(match, "missing embedded dashboard summary")
    dashboard = json.loads(match[1])
    for channel, version in data["versions"].items():
        view = dashboard["versions"][channel]
        require(view["commit"] == version["commit"][:8] and view["go"] == version["go"]["topPassed"]
                and view["ui"] == version["frontend"]["passed"] and view["race"] == version["race"]["passed"]
                and view["cases"] == len(version["browser"]["editor"])
                and view["review"] == version["conditionalWrites"]["competingPairs"], "dashboard version")
        for name, result in version["profiles"].items():
            l, v = result["load"], view["d"][name]
            require(v["n"] == l["requests"] and v["ok"] == l["success"] and
                    v["read"] == l["successfulReadMs"] and v["write"] == l["successfulWriteMs"]
                    and v["c"] == l["conflicts"] and v["f"] == l["expectedDeviceFailures"] and
                    v["err"] == l["unexpected"] and v["t"] == v["write"]["n"] + v["f"] + v["c"] and
                    v["mem"] == result["container"]["maxAppMiB"] and v["db"] == result["container"]["maxSinglePool"]
                    and v["push"] == result["websocket"]["crossReplicaMarkerMs"]["p99"] and
                    abs(v["good"] - l["successPerSecond"]) <= .051 and
                    abs(v["elapsed"] - l["seconds"]) <= .051 and v["mismatch"] == v["held"] == 0 and
                    v["hist"] == result["writeAudit"]["historyChanges"], "dashboard " + channel + name)
            old = data["baseline"][channel]["profiles"].get(name)
            if old:
                require(v["old"] == old["load"]["conflicts"] and
                        v["oldWrite"] == old["load"]["successfulWriteMs"]["p95"], "dashboard comparison")
        guard = dashboard["extended"][channel]
        study = data["extended"][channel]
        runs = list(version["profiles"].values())
        require(guard["denied"] == [sum(t["checks"][k] for t in runs)
                                    for k in ("crossHomeReadsDenied", "crossHomeWritesDenied")] and
                guard["revoked"] == sum(t["checks"]["revokedCookieChecks"] for t in runs) and
                guard["c"] == sum(t["load"]["conflicts"] for t in study["after"]["runs"]),
                f"{channel} dashboard access or conflict summary")
        for period, raw in study.items():
            require(guard[period] == [r.get("writeAudit", {}).get("leased") for r in raw["runs"]],
                    f"{channel} dashboard lease counts")
    agent, summary = data["agent"], dashboard["latest"]
    historical = agent["comparison"]
    require(all(math.isclose(median(r["cold"]["slowestP95"] for r in historical[key]), actual)
                for key, actual in zip(("original", "batched"), summary["cold"], strict=True)) and
            summary["previous"] == historical["combined"][0]["mixed"]["slowestP95"] and
            summary["release"] == [max(v["p95"] for v in agent["inProcess"][stage].values())
                                   for stage in ("cold", "mixed")] and
            summary["deployed"] == [agent["deployment"]["load"][stage]["successMs"]["p95"]
                                    for stage in ("coldFirstPerTabAndRoute", "warm")], "dashboard Agent latency")
    metrics = ["stableToLatestMs", "latestToStableMs", "processRestartMs", "latestProcessRestartMs", "restoreToReadWriteMs"]
    require(len(dashboard["releases"]) == len(metrics), "dashboard missing releases")
    for row, field in zip(dashboard["releases"], metrics, strict=True):
        require(row[1:] == sorted(r.get(field, r["recovery"].get(field)) for r in data["deployments"]),
                "dashboard " + field)


def check(data):
    require(data["schema"] == 1 and data["environment"]["scope"] == "local-simulation", "unexpected scope")
    require(set(data["versions"]) == {"stable", "latest"}, "expected both channels")
    for channel, version in data["versions"].items():
        print(f"{channel} measured HTTP requests: {check_suite(channel, version)}")
    require(len(data["deployments"]) >= 3, "incomplete deployment series")
    images = {k: v["image"] for k, v in data["versions"].items()}
    for release in data["deployments"]:
        require(release["images"] == images, "release image drift")
        check_release(release)
    check_cutover(data["cutover"], images)
    check_streams(data, images)
    for channel in images:
        baseline = data["baseline"][channel]
        require(set(baseline["profiles"]) == {"1", "2", "3", "over"} and
                baseline["image"] != images[channel], "missing comparison data")
        for name, run in baseline["profiles"].items():
            check_profile(channel, name, baseline["image"], run, baseline=True)
            current = data["versions"][channel]["profiles"][name]
            require(current["config"] == run["config"] and current["container"]["dbImage"] ==
                    run["container"]["dbImage"], "comparison changed scale or database")
        check_extended(channel, data["versions"][channel], data["extended"][channel])
    check_agent(data)
    print("Local evidence is internally consistent. This does not certify live Cloud Run or physical devices.")


if __name__ == "__main__":
    source = Path(sys.argv[1]) if len(sys.argv) > 1 else BUNDLE
    bundle = json.loads(source.read_text(encoding="utf-8"))
    if source.resolve() == BUNDLE.resolve():
        check_dashboard(bundle)
    check(bundle)
