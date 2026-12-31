"""Local 3-home API pressure test, including long histories and account isolation.

Run from the repository root. The only mount is the test binary just built
from this checkout. Uses the existing disposable SQL lab and a local fake
model transport. Does not measure an external service or Cloud Run latency.
"""

import os
from pathlib import Path
import re
import subprocess

from micro_lab import Lab, PG_IMAGE, docker, require, require_local


def exercise():
    require_local()
    image = os.environ.get("SMART_HOME_LAB_LATEST_IMAGE", "smart-home-local:latest")
    require(
        re.fullmatch(r"smart-home-local:[a-z0-9.-]+", image), "Use a local green image"
    )
    for name in (image, PG_IMAGE):
        docker("image", "inspect", "--format", "{{.Id}}", name)
    arch = docker("info", "--format", "{{.Architecture}}")
    goarch = {
        "x86_64": "amd64",
        "aarch64": "arm64",
        "amd64": "amd64",
        "arm64": "arm64",
    }.get(arch)
    require(goarch, "Unsupported local Docker architecture")
    root = Path(__file__).resolve().parents[1]
    output = root / ".cache" / "chat-history-lab.test"
    require(
        output.resolve().is_relative_to(root) and not output.is_symlink(),
        "Unsafe output path",
    )
    output.parent.mkdir(exist_ok=True)
    subprocess.run(
        ["go", "test", "-c", "-trimpath", "-mod=readonly", "-o", str(output), "./api"],
        cwd=root / "backend",
        env={**os.environ, "GOOS": "linux", "GOARCH": goarch, "CGO_ENABLED": "0"},
        check=True,
    )
    with Lab() as lab:
        lab.prepare("latest", image=image)
        lab.activate("paused")
        lab.activate("latest")
        for long in ("0", "1"):
            # Pass the throwaway DB URL via the environment only. The shell
            # command and test selector are fixed, independent of user input.
            env = {
                "TEST_DATABASE_URL": f"postgres://local_app:{lab.runtime_password}@pg:5432/micro?sslmode=disable",
                "RUN_AGENT_LONG_HISTORY": long,
                "GOMAXPROCS": "1",
            }
            cid = docker(
                "run",
                "-d",
                "--pull",
                "never",
                "--network",
                lab.group,
                "--label",
                "smart-home.lab=" + lab.group,
                "--mount",
                f"type=bind,source={output},target=/chat.test,readonly",
                "--user",
                "65532:65532",
                "--cpus=1",
                "--memory=512m",
                "--memory-swap=512m",
                "--read-only",
                "--cap-drop=ALL",
                "--security-opt=no-new-privileges",
                "--env",
                "TEST_DATABASE_URL",
                "--env",
                "RUN_AGENT_LONG_HISTORY",
                "--env",
                "GOMAXPROCS",
                "--entrypoint",
                "/bin/sh",
                PG_IMAGE,
                "-c",
                "/chat.test -test.v -test.timeout=90s -test.run '^TestInferenceMicroIsolation$' && "
                "echo peak_bytes=$(cat /sys/fs/cgroup/memory.peak)",
                env={**os.environ, **env},
            )
            require(re.fullmatch("[0-9a-f]{64}", cid), "Unexpected local container ID")
            lab.ids.append(cid)
            status = docker("wait", cid, timeout=110)
            logs = docker("logs", cid)
            require(
                status == "0" and "--- PASS: TestInferenceMicroIsolation " in logs,
                f"Local pressure test failed (long={long}, exit={status})",
            )
            metrics = re.search(
                r"3 households, 12 accounts, 24 tasks with 20 ms fixture: peak [12], elapsed [0-9.msµ]+; body=\d+, p50=[0-9.msµ]+, p95=[0-9.msµ]+, max=[0-9.msµ]+",
                logs,
            )
            require(metrics, "Missing request metrics")
            print(f"long={long} {metrics[0]}")
            peak = re.search(r"peak_bytes=(\d+)", logs)
            print(
                "cgroup peak MiB",
                round(int(peak[1]) / (1 << 20), 2) if peak else "unavailable",
            )


if __name__ == "__main__":
    exercise()
