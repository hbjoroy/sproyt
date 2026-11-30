#!/usr/bin/env python3
"""Run the release dependency audit and retain fail-closed evidence."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
INDEX = re.compile(r"\b(?:index|registry|yanked)\b", re.IGNORECASE)
FAILURE = re.compile(
    r"couldn['\u2019]t|could not|cannot|can't|failed|failure|error|unable|missing|stale|not found",
    re.IGNORECASE,
)


def audit_errors(output):
    # cargo-audit 0.22.2 can print lookup errors without failing its process.
    # Also reject index warnings, including failures which disable that check.
    lines = ANSI.sub("", output).splitlines()
    return [
        line for line in lines
        if re.match(r"^\s*error\s*:", line, re.IGNORECASE)
        or (INDEX.search(line) and FAILURE.search(line))
    ]


def run_audit(database, evidence_directory, runner=None):
    runner = runner or subprocess.run
    database = Path(database).resolve()
    evidence_directory = Path(evidence_directory)
    evidence_directory.mkdir(parents=True, exist_ok=True)
    command = [
        "cargo", "audit", "--db", str(database),
        "--ignore", "RUSTSEC-2023-0071",
    ]
    environment = dict(os.environ, CARGO_TERM_COLOR="never")
    try:
        audit = runner(
            command, capture_output=True, text=True, encoding="utf-8",
            errors="replace", check=False, env=environment,
        )
        stdout, stderr, audit_status = audit.stdout, audit.stderr, audit.returncode
    except OSError as error:
        stdout, stderr, audit_status = "", f"error: audit launch failed: {error}\n", 1
    (evidence_directory / "audit.stdout.log").write_text(stdout, encoding="utf-8")
    (evidence_directory / "audit.stderr.log").write_text(stderr, encoding="utf-8")
    sys.stdout.write(stdout)
    sys.stderr.write(stderr)

    # Audit may fetch again. Record the repository actually used, even on failure.
    revision = None
    try:
        recorded = runner(
            ["git", "-C", str(database), "log", "-1", "--format=%H %cI"],
            capture_output=True, text=True, encoding="utf-8",
            errors="replace", check=False,
        )
        if recorded.returncode == 0 and re.fullmatch(
            r"[0-9a-f]{40} \d{4}-\d\d-\d\dT\S+", recorded.stdout.strip()
        ):
            revision = recorded.stdout.strip()
    except OSError:
        pass
    (evidence_directory / "advisory-revision.txt").write_text(
        (revision or "unavailable") + "\n", encoding="utf-8"
    )
    if revision:
        print("Audited RustSec revision:", revision)
    else:
        print("error: cannot record the audited RustSec revision", file=sys.stderr)

    errors = audit_errors(stdout + "\n" + stderr)
    # The original audit failure takes precedence over wrapper validation.
    status = audit_status if audit_status else int(bool(errors) or revision is None)
    evidence = {
        "audit_exit_code": audit_status,
        "exit_code": status,
        "advisory_revision": revision,
        "audit_errors": errors,
        "status": "passed" if status == 0 else "failed",
    }
    (evidence_directory / "audit-evidence.json").write_text(
        json.dumps(evidence, indent=2) + "\n", encoding="utf-8"
    )
    if errors:
        print("error: audit diagnostics reported an incomplete or failed check", file=sys.stderr)
    return status


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    parser.add_argument("evidence_directory", type=Path)
    args = parser.parse_args()
    return run_audit(args.database, args.evidence_directory)


if __name__ == "__main__":
    raise SystemExit(main())
