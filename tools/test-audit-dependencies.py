#!/usr/bin/env python3
"""Cheap simulated process checks for the release audit boundary."""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

spec = importlib.util.spec_from_file_location(
    "audit_dependencies", Path(__file__).with_name("audit-dependencies.py")
)
audit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)
REVISION = "b" * 40 + " 2026-11-30T12:34:56+00:00"


class AuditBoundaryTests(unittest.TestCase):
    def exercise(self, stdout="", stderr="", status=0, revision_status=0):
        calls = []
        with tempfile.TemporaryDirectory(prefix="sproyt-audit-wrapper-") as temporary:
            directory = Path(temporary)
            def process(command, **kwargs):
                calls.append(command)
                if command[0] == "cargo":
                    self.assertEqual(kwargs["env"]["CARGO_TERM_COLOR"], "never")
                    return subprocess.CompletedProcess(command, status, stdout, stderr)
                self.assertEqual(len(calls), 2, "revision must be read after audit")
                self.assertEqual(command[0], "git")
                return subprocess.CompletedProcess(command, revision_status, REVISION + "\n", "")
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                result = audit.run_audit(directory / "db", directory / "evidence", runner=process)
            evidence = json.loads((directory / "evidence/audit-evidence.json").read_text())
            self.assertEqual((directory / "evidence/audit.stdout.log").read_text(), stdout)
            self.assertEqual((directory / "evidence/audit.stderr.log").read_text(), stderr)
            self.assertEqual(
                (directory / "evidence/advisory-revision.txt").read_text().strip(),
                REVISION if revision_status == 0 else "unavailable",
            )
            return result, evidence, calls

    def test_success_retains_allowed_unmaintained_warnings(self):
        result, evidence, _ = self.exercise(stderr="warning: chrono is unmaintained\nwarning: chrono-tz is unmaintained\n")
        self.assertEqual(result, 0)
        self.assertEqual(evidence["status"], "passed")

    def test_index_and_lookup_diagnostics_fail_even_when_audit_returns_zero(self):
        diagnostics = [
            "warning: couldn't update crates.io index: network unavailable",
            "warning: couldn't open crates.io index: cache unavailable",
            "error: couldn't check if the package is yanked: No such crate in crates.io index",
            "error: couldn't check if the package is yanked: No such version in crates.io index",
            "Failed to download crates.io index. Data may be missing or stale",
            "unable to open registry index",
            "\x1b[33mwarning:\x1b[0m couldn't update crates.io index: offline",
            "\x1b[31merror:\x1b[0m couldn't check if the package is yanked: not found",
        ]
        for diagnostic in diagnostics:
            for stream in ["stdout", "stderr"]:
                with self.subTest(diagnostic=diagnostic, stream=stream):
                    result, evidence, _ = self.exercise(**{stream: diagnostic + "\n"})
                    self.assertEqual(result, 1)
                    self.assertTrue(evidence["audit_errors"])

    def test_original_nonzero_exit_is_preserved_with_index_errors(self):
        result, evidence, _ = self.exercise(stderr="error: couldn't open crates.io index\n", status=17)
        self.assertEqual(result, 17)
        self.assertEqual(evidence["audit_exit_code"], 17)

    def test_original_nonzero_exit_is_preserved_without_index_errors(self):
        result, _, _ = self.exercise(status=23)
        self.assertEqual(result, 23)

    def test_revision_is_recorded_after_a_failed_audit(self):
        _, evidence, calls = self.exercise(status=7)
        self.assertEqual([call[0] for call in calls], ["cargo", "git"])
        self.assertEqual(evidence["advisory_revision"], REVISION)

    def test_missing_revision_fails_a_successful_audit(self):
        result, evidence, _ = self.exercise(revision_status=128)
        self.assertEqual(result, 1)
        self.assertIsNone(evidence["advisory_revision"])

    def test_missing_revision_does_not_replace_an_audit_failure(self):
        result, _, _ = self.exercise(status=19, revision_status=128)
        self.assertEqual(result, 19)

    def test_only_existing_exception_and_online_checks_are_used(self):
        _, _, calls = self.exercise()
        self.assertEqual(calls[0][:3], ["cargo", "audit", "--db"])
        self.assertEqual(calls[0][4:], ["--ignore", "RUSTSEC-2023-0071"])
        self.assertNotIn("--no-fetch", calls[0])
        self.assertNotIn("--no-yanked", calls[0])


if __name__ == "__main__":
    unittest.main()
