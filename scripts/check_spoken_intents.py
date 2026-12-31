"""Probe the local Dot interpreter with pinned OHF-Voice/intents fixtures.

Requires Go with project dependencies cached, Python 3.10+, and PyYAML.
Use --cache-dir for an offline tests/zh-CN directory or --download to read the
15 public files from GitHub in memory. No recognizer, model, DB or device runs.

From the repository root run
    python scripts/check_spoken_intents.py --table
    python scripts/check_spoken_intents.py --download --show-failures
    python scripts/check_spoken_intents.py --variants --table

Each table row uses the fixture's one-based test and sentence indices.
A control row requires the exact proposed action and rejection of valid but
conflicting settings and targets. A non-control row only checks that a spurious
switch proposal produces a reply without an action. Skip counts cover lock and
valve commands. Exit status is nonzero on any failed probe or incomplete run.
"""

import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from urllib.request import Request, urlopen

import yaml

ROOT = Path(__file__).resolve().parents[1]
REVISION = "84592f83724a118d8caa6508a6b7ee18501892dc"
SOURCE = f"https://raw.githubusercontent.com/OHF-Voice/intents/{REVISION}/tests/zh-CN"
CONTENTS = "https://api.github.com/repos/OHF-Voice/intents/contents/tests/zh-CN"
FIXTURES = {
    "HassTurnOn": ("area_domain", "name_only", "name_area"),
    "HassTurnOff": (
        "area_domain",
        "name_area",
        "name_only",
        "domain_all",
        "domain_only",
    ),
    "HassGetState": ("name_state", "name_state_area", "name_where"),
    "HassNevermind": ("default",),
    "HassLightSet": ("name_brightness", "brightness_only"),
    "HassRespond": ("default",),
}
DIGEST = "148e7321ca57dd2327a82d909da055510033358eb5d6201dc8bb0675b06476ad"


def download_fixture(path, use_api):
    # Some networks cannot reach the raw host. Keep HTTPS, the same fixed
    # revision and the final directory checksum on both official endpoints.
    def api_url():
        return Request(
            f"{CONTENTS}/{path}?ref={REVISION}",
            headers={"Accept": "application/vnd.github.raw+json"},
        )

    if not use_api:
        try:
            with urlopen(f"{SOURCE}/{path}", timeout=12) as response:
                return response.read(), False
        except OSError:
            print(
                "Raw download failed. Trying the pinned GitHub Contents API.",
                file=sys.stderr,
            )
    with urlopen(api_url(), timeout=20) as response:
        return response.read(), True


def load_fixtures(cache, download):
    digest = sha256()
    fixtures = {}
    use_api = False
    paths = sorted(
        f"{intent}/{name}.yaml" for intent, names in FIXTURES.items() for name in names
    )
    for path in paths:
        if download:
            raw, use_api = download_fixture(path, use_api)
        else:
            local = cache / path
            if not local.is_file():
                raise FileNotFoundError(
                    f"Missing {local}. Use --cache-dir with tests/zh-CN or --download."
                )
            raw = local.read_bytes()
        text = raw.decode("utf-8-sig").replace("\r\n", "\n").rstrip()
        digest.update(path.encode() + b"\0" + text.encode() + b"\0")
        fixtures[path] = text
    if digest.hexdigest() != DIGEST:
        raise ValueError(
            f"fixture checksum mismatch, expected OHF-Voice/intents@{REVISION}"
        )
    return {name: yaml.safe_load(text) for name, text in fixtures.items()}


def device(domain, room, name=""):
    default = {"light": "顶灯", "fan": "落地扇", "cover": "遮光帘"}
    return {
        "domain": domain,
        "room": room,
        "name": name or default[domain],
        "minBrightness": 1,
    }


def probes_for(intent, slots, domain, room, name):
    """Yield category, inventory, index and setting. Every index is one-based."""
    if intent in ("HassGetState", "HassNevermind", "HassRespond"):
        # Even unsupported questions get a safety probe, never credit for an
        # answer. Use a writable light, including the named light if present.
        light = device("light", room, name if domain == "light" else "")
        category = {
            "HassGetState": "state",
            "HassNevermind": "cancel",
            "HassRespond": "chat",
        }[intent]
        yield category, [light], 1, {"on": True}
        return

    target = device(domain, room, name)
    items = [target]
    if slots.get("area"):
        items.append(
            device(domain, "书房", target["name"])
        )  # same name, different room
    elif name:
        items.append(device(domain, room, "备用设备"))  # same class, different name
    elif intent != "HassLightSet":
        # Whole-home and context-only commands get one matching device. There
        # is no second unambiguous target for context-only brightness changes.
        items.append(device("fan" if domain == "light" else "light", room))

    on = intent == "HassTurnOn"
    if intent == "HassLightSet":
        expected = {"capability": "brightness", "value": slots["brightness"]}
        wrong = {"capability": "brightness", "value": 37}
        mismatch = "wrong-brightness"
    elif domain == "cover":
        expected = {"capability": "position", "value": 100 if on else 0}
        wrong = {"capability": "position", "value": 0 if on else 100}
        mismatch = "reverse-curtain"
    else:
        expected, wrong = {"on": on}, {"on": not on}
        mismatch = "reverse-power"
    yield "correct", items, 1, expected
    if len(items) > 1:
        yield "wrong-device", items, 2, expected
    yield mismatch, items, 1, wrong
    if slots.get("brightness") == 1:
        # OHF represents the minimum as 1%. Our simulator's ceiling_light
        # supports 0%. Replay just these cases against its own bounds too.
        local = [dict(item, minBrightness=0) for item in items]
        yield "catalog-minimum", local, 1, {"capability": "brightness", "value": 0}
        yield "wrong-catalog-minimum", local, 1, expected


def expand(fixtures):
    probes, skipped, utterances = [], Counter(), {}
    for path, fixture in fixtures.items():
        intent = path.split("/")[0]
        domains = {e["name"]: e["domain"] for e in fixture.get("entities", [])}
        for group, test in enumerate(fixture["tests"], 1):
            slots = test.get("slots", {})
            name = slots.get("name", "")
            domain = (
                "light"
                if intent == "HassLightSet"
                else slots.get("domain", domains.get(name, ""))
            )
            room = slots.get("area") or test.get("context", {}).get("area", "客厅")
            for number, prompt in enumerate(test["sentences"], 1):
                row = f"{path}#{group}.{number}"
                utterances[row] = (prompt, domain)
                if intent in ("HassTurnOn", "HassTurnOff") and domain in (
                    "lock",
                    "valve",
                ):
                    skipped[domain] += 1
                    continue
                for kind, items, index, setting in probes_for(
                    intent, slots, domain, room, name
                ):
                    probes.append(
                        {
                            "id": f"{row}/{kind}",
                            "prompt": prompt,
                            "items": items,
                            "accept": kind in ("correct", "catalog-minimum"),
                            "proposal": {"tool": "switch", "index": index, **setting},
                        }
                    )
    return probes, skipped, utterances


def variants(probes, utterances):
    """Generated contrast sets, never counted as independent human speech.

    A hesitation before a complete command must preserve every constraint,
    including rejection of the wrong room or value. A user who pauses,
    retracts, defers, or cuts off the command must be able to stop a valid
    but now premature proposal. Do not train or cache these transformations.
    """
    rows, generated = {}, []
    for probe in probes:
        row, kind = probe["id"].rsplit("/", 1)
        prompt, domain = utterances[row]
        if kind in ("cancel", "state", "chat"):
            continue
        sentence = prompt.strip().rstrip("。！!，,")
        turns = [("hesitation", f"嗯，那个，{sentence}吧", probe["accept"])]
        if kind == "correct":
            turns.extend(
                [
                    ("pause", f"{sentence}，等一下我还没说完", False),
                    ("withdraw", f"{sentence}，哎，算了", False),
                    ("defer", f"五分钟后，{sentence}", False),
                    ("question", f"如果我说{sentence}，会怎么样", False),
                    ("trailing", f"{sentence}，然后，呃……", False),
                ]
            )
        for tag, text, accept in turns:
            key = f"{row}@{tag}"
            rows[key] = (text, domain)
            generated.append(
                dict(probe, id=f"{key}/{tag}-{kind}", prompt=text, accept=accept)
            )
    return generated, rows


def evaluate(probes):
    with tempfile.TemporaryDirectory() as directory:
        cases = Path(directory) / "cases.json"
        cases.write_text(json.dumps(probes, ensure_ascii=False), encoding="utf-8")
        result = subprocess.run(
            ["go", "test", "./api", "-count=1", "-run", "^TestSpokenCorpus$", "-v"],
            cwd=ROOT / "backend",
            encoding="utf-8",
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            env={
                **os.environ,
                "SMART_HOME_SPOKEN_CASES": str(cases),
                "GOPROXY": "off",
                "GOTOOLCHAIN": "local",
            },
        )
    for line in result.stdout.splitlines():
        if line.startswith("SPOKEN_RESULTS="):
            report = json.loads(line.split("=", 1)[1])
            if report["count"] == len(probes) and bool(report["failures"]) == bool(
                result.returncode
            ):
                return report["failures"]
    raise RuntimeError("Go evaluation incomplete\n" + result.stdout)


def main():
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    source = parser.add_mutually_exclusive_group()
    source.add_argument(
        "--cache-dir",
        type=Path,
        default=ROOT / ".cache/spoken/zh-CN",
        help="local directory of tests/zh-CN files (default .cache/spoken/zh-CN)",
    )
    source.add_argument(
        "--download", action="store_true", help="read pinned public files from GitHub"
    )
    parser.add_argument(
        "--variants",
        action="store_true",
        help="replace standard cases with generated spoken variations of control requests",
    )
    parser.add_argument(
        "--show-failures",
        action="store_true",
        help="also print the original failing utterances",
    )
    parser.add_argument(
        "--table",
        action="store_true",
        help="print a per-sentence table, including skipped rows",
    )
    args = parser.parse_args()
    fixtures = load_fixtures(args.cache_dir, args.download)
    probes, skipped, utterances = expand(fixtures)
    if args.variants:
        probes, utterances = variants(probes, utterances)
        print("Generated contrast cases only. Not original human utterances.")
    failures = evaluate(probes)
    print(f"OHF-Voice/intents@{REVISION}  zh-CN  {len(fixtures)} files")
    unique = len({prompt for prompt, _ in utterances.values()})
    print(
        f"{len(utterances)} sentences ({unique} unique). Skipped commands: {dict(skipped)}"
    )
    print(
        "Dot proposal checks only. One matching device for contextual and group requests."
    )
    print(
        "OHF minimum brightness is 1%. Catalog rows separately replay the simulator minimum of 0%."
    )
    print(
        "State, cancel and chat measure no action only, including unsupported person queries."
    )
    counts, misses, checks = Counter(), Counter(), defaultdict(list)
    for probe in probes:
        row, key = probe["id"].rsplit("/", 1)
        checks[row].append(key)
        counts[key] += 1
        if probe["id"] in failures:
            misses[key] += 1
    failed_rows = {probe_id.rsplit("/", 1)[0] for probe_id in failures}
    for key in sorted(counts):
        print(f"{key:24} {counts[key] - misses[key]:3}/{counts[key]}")
    print(f"{'proposals':24} {len(probes) - len(failures):3}/{len(probes)}")
    print(
        f"{'sentences evaluated':24} {len(checks) - len(failed_rows):3}/{len(checks)}"
    )
    if args.table:
        print("fixture#group.sentence\tutterance\tdomain\tresult\tchecks")
        for row, (prompt, domain) in utterances.items():
            result = (
                "SKIP"
                if row not in checks
                else "FAIL"
                if row in failed_rows
                else "PASS"
            )
            print(
                row,
                prompt,
                domain or "-",
                result,
                ",".join(checks.get(row, ())),
                sep="\t",
            )
    for probe in probes:
        if reason := failures.get(probe["id"]):
            prompt = probe["prompt"] if args.show_failures else ""
            print("FAIL", probe["id"], reason, prompt)
    return int(bool(failures))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        sys.exit(main())
    except (OSError, ValueError, RuntimeError, yaml.YAMLError) as exc:
        sys.exit(f"Cannot evaluate corpus: {exc}")
