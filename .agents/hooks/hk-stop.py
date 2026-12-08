#!/usr/bin/env python3
"""Agent Stop hook: run hk pre-commit fixes on dirty files and re-prompt on unfixable errors."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
MAX_OUTPUT_CHARS = 4000
HK_ARGS = ("-n", "-q", "fix", "--no-stage")


def read_hook_input() -> dict[str, object]:
    raw = sys.stdin.read().strip()
    if not raw:
        return {}
    try:
        parsed: object = json.loads(raw)
    except json.JSONDecodeError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def should_skip(data: dict[str, object]) -> bool:
    termination_reason = data.get("terminationReason")
    if termination_reason is not None and termination_reason != "NO_TOOL_CALL":
        return True
    status = data.get("status")
    return status is not None and status != "completed"


def resolve_repo_root(data: dict[str, object]) -> Path:
    workspace_roots = data.get("workspace_roots")
    hook_cwd = data.get("cwd") or (workspace_roots[0] if isinstance(workspace_roots, list) and workspace_roots else "")
    if hook_cwd and Path(str(hook_cwd)).is_dir():
        proc = subprocess.run(
            ["git", "-C", str(hook_cwd), "rev-parse", "--show-toplevel"], capture_output=True, text=True, check=False
        )
        if proc.returncode == 0 and proc.stdout.strip():
            return Path(proc.stdout.strip())
    return Path(__file__).resolve().parents[2]


def build_hk_command(path: str) -> list[str] | None:
    if mise := shutil.which("mise", path=path):
        return [mise, "exec", "--", "hk", *HK_ARGS]
    if hk := shutil.which("hk", path=path):
        return [hk, *HK_ARGS]
    return None


def format_response(data: dict[str, object], reason: str) -> dict[str, str]:
    if "terminationReason" in data or "continuationActive" in data:
        return {"decision": "continue", "reason": reason}
    if "loop_count" in data or "workspace_roots" in data:
        return {"followup_message": reason}
    return {"decision": "block", "reason": reason}


def run(data: dict[str, object]) -> dict[str, str]:
    if should_skip(data):
        return {}

    repo_root = resolve_repo_root(data)
    git_status = subprocess.run(
        ["git", "status", "--porcelain"], cwd=repo_root, capture_output=True, text=True, check=False
    )
    if not git_status.stdout.strip():
        return {}

    home = Path.home()
    env = {
        **os.environ,
        "NO_COLOR": "1",
        "PATH": os.pathsep.join(
            [str(home / ".local/bin"), str(home / ".local/share/mise/shims"), os.environ.get("PATH", "")]
        ),
    }
    cmd = build_hk_command(env["PATH"])
    if cmd is None:
        return {}

    result = subprocess.run(
        cmd,
        cwd=repo_root,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        check=False,
    )

    loop_count = data.get("loop_count")
    continuation_active = bool(
        data.get("continuationActive")
        or data.get("stop_hook_active")
        or (isinstance(loop_count, int) and not isinstance(loop_count, bool) and loop_count > 0)
    )
    if result.returncode == 0 or continuation_active:
        return {}

    text = ANSI_RE.sub("", result.stdout or "").strip()
    if len(text) > MAX_OUTPUT_CHARS:
        text = "...(truncated)...\n" + text[-MAX_OUTPUT_CHARS:]

    reason = (
        "Pre-commit checks (`hk fix --no-stage`) failed on modified files. "
        "Fix the remaining errors and re-run `hk fix --no-stage` to verify:"
    )
    if text:
        reason = f"{reason}\n\n{text}"

    return format_response(data, reason)


def main() -> int:
    sys.stdout.write(f"{json.dumps(run(read_hook_input()))}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
