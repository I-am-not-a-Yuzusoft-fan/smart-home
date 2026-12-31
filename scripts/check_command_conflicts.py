"""Two people editing the same lamp from two replicas in each of three homes.

Run with the local Docker images used by micro_lab.py. No account, request
identifier or state version leaves the disposable lab.
"""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from threading import Barrier
import time
from uuid import uuid4

from check_cutover_load import fixture
from check_release import create, expect
from micro_lab import Lab, docker, require


ROUNDS = 6


def join(lab, apps, home):
    _, _, guest = create(apps[1], lab, "member_{}".format(home.number), "member")
    grant = {"restricted": True, "expiresAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 3600)),
             "grants": [{"itemId": home.lamps[0].id, "control": True, "capabilities": ["brightness"]}]}
    invitation, _ = expect(apps[0], 201, "/api/household/invites", grant, home.cookie)
    user, _ = expect(apps[1], 200, "/api/household/bind", {"inviteToken": invitation["inviteToken"]}, guest)
    require(user["householdId"] == home.id, "Bound to another household")
    return guest


def state(app, path, cookie):
    rows, _ = expect(app, 200, path + "/states", cookie=cookie)
    row, = [r for r in rows if r["capabilityKey"] == "brightness"]
    return row["value"], row["updatedAt"]


def proposal(value, stamp):
    return {"requestId": str(uuid4()), "capabilityKey": "brightness",
            "value": value, "expectedUpdatedAt": stamp}


def send(app, path, cookie, payload, ready=None):
    if ready:
        ready.wait(timeout=5)
    code, result, _ = app.request(path + "/commands", payload, cookie)
    if code == 202:
        require(result["requestId"] == payload["requestId"] and result["status"] == "ok"
                and result["value"] == payload["value"], "Wrong acknowledgement")
    else:
        require(code == 409 and result["error"]["code"] == "CONFLICT", f"Unexpected command status {code}")
        require("状态已变化" in result["error"]["message"], "Competing draft did not receive a stale-state response")
    return code, result


def run(channel):
    with Lab() as lab, ThreadPoolExecutor(max_workers=6) as pool:
        apps = lab.pair(channel)
        homes = fixture(lab, apps)
        paths = ["/api/items/" + h.lamps[0].id for h in homes]
        people = [(h.cookie, join(lab, apps, h)) for h in homes]
        history = {lamp.id: [lamp.accepted[-1]["value"]] for h in homes for lamp in h.lamps}
        counts = Counter()
        for n in range(ROUNDS):
            ready = Barrier(len(homes) * 2)
            attempts = []
            for h, path, pair in zip(homes, paths, people):
                before = [state(app, path, cookie) for app, cookie in zip(apps, pair)]
                require(before[0] == before[1] and before[0][0] == history[h.lamps[0].id][-1],
                        "Replicas disagree before concurrent edit")
                first = h.number * 33 + 2 + 2 * n
                drafts = [proposal(first + index, before[index][1]) for index in range(2)]
                pending = [pool.submit(send, apps[(index+n) % 2], path, pair[index], drafts[index], ready)
                           for index in range(2)]
                attempts.append((drafts, pending))
            for h, path, pair, (drafts, pending) in zip(homes, paths, people, attempts):
                replies = [job.result(timeout=10) for job in pending]
                codes = [r[0] for r in replies]
                require(sorted(codes) == [202, 409], "Exactly one conditional write must succeed")
                counts["competingPairs"] += 1
                winner, loser = codes.index(202), codes.index(409)
                for index, reply in enumerate(replies):
                    replay = send(apps[1 - (index+n) % 2], path, pair[index], drafts[index])
                    require(replay == reply, "A retry returned a different decision")
                    counts["consistentReplays"] += 1
                value, stamp = state(apps[0], path, pair[loser])
                require(value == drafts[winner]["value"] and stamp != drafts[loser]["expectedUpdatedAt"],
                        "Stale edit overwrote a newer setting")
                levels = history[h.lamps[0].id]
                levels.append(value)
                # A separate decision after reading the new state. Never retry
                # the old intent automatically or silently replace its version.
                confirmed = proposal(drafts[loser]["value"], stamp)
                require(send(apps[1], path, pair[loser], confirmed)[0] == 202, "Fresh confirmation failed")
                levels.append(confirmed["value"])
                counts["explicitReconfirmations"] += 1
                delayed = proposal(value, stamp)
                require(send(apps[0], path, pair[winner], delayed)[0] == 409, "Old draft was accepted")
                counts["lateDraftsBlocked"] += 1
                require(state(apps[0], path, pair[winner])[0] == levels[-1], "Unexpected final brightness")

        for i, (h, path, pair) in enumerate(zip(homes, paths, people)):
            expect(apps[1], 403, path + "/commands", {"requestId": str(uuid4()), "capabilityKey": "on",
                                                     "value": True}, pair[1])
            expect(apps[0], 404, paths[(i+1) % 3] + "/commands", proposal(99, state(apps[0], path, pair[0])[1]),
                   pair[0])
            counts["scopeDenials"] += 2
        observed = json.loads(lab.sql("""SELECT json_build_object(
            'history',(SELECT jsonb_object_agg(item_id,levels) FROM
              (SELECT item_id,jsonb_agg(value ORDER BY id) levels FROM state_history GROUP BY item_id) r),
            'receipts',(SELECT count(*) FROM command_log WHERE status='ok' AND completed_at IS NOT NULL),
            'pending',(SELECT count(*) FROM command_log WHERE completed_at IS NULL),
            'busy',(SELECT count(*) FROM control_device WHERE lease_owner IS NOT NULL))"""))
        require(observed["history"] == history and observed["receipts"] == sum(map(len, history.values()))
                and observed["pending"] == observed["busy"] == 0, "Leaked lease or unexpected dispatch history")
        return {"channel": channel, "homes": len(homes), "people": 2 * len(homes), "rounds": ROUNDS,
                "image": docker("inspect", "--format", "{{.Image}}", apps[0].id),
                **counts, "historyChangesIncludingSetup": observed["receipts"],
                "unfinishedReceipts": observed["pending"], "heldLeases": observed["busy"]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("channel", choices=("stable", "latest"))
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    report = run(args.channel)
    args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report))
