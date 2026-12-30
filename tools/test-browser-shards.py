"""Check selection, isolation and publication gates before using CI output."""
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parent.parent


def load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / 'tools' / f'{name}.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


runner = load('run-browser-shard')
selector = load('ci-scope')


class BrowserShardTests(unittest.TestCase):
    def test_every_matrix_entry_has_a_valid_exact_selection(self):
        for profile in ('none', 'layout', 'imagegen', 'related', 'full'):
            for row in selector.browser_matrix(profile)['include']:
                args = runner.command(row['project'], row['files'])
                self.assertIn('--project=' + row['project'], args)
                for file, pattern in zip(row['files'], args[3:], strict=True):
                    self.assertRegex('tests/' + file, pattern)
                    self.assertRegex('tests\\' + file, pattern)
                    self.assertIsNone(re.search(pattern, 'tests/prefix-' + file))
                    self.assertIsNone(re.search(pattern, 'tests/nested/' + file))

    def test_full_regression_runs_every_spec_exactly_once_per_engine(self):
        specs = sorted(p.name for p in (ROOT / 'frontend/tests').rglob('*.spec.ts'))
        for engine, expected in (('chromium', specs), ('webkit', sorted(selector.SUITES['webkit']))):
            rows = [r for r in selector.browser_matrix('full')['include'] if r['engine'] == engine]
            self.assertEqual(sorted(f for r in rows for f in r['files']), expected)
            self.assertTrue(all(r['files'] for r in rows))

    def test_nested_and_unmeasured_specs_are_still_scheduled(self):
        with tempfile.TemporaryDirectory() as folder:
            tests = Path(folder) / 'frontend/tests'
            (tests / 'nested').mkdir(parents=True)
            names = {f for suite in selector.SUITES.values() for f in suite} | {'new.spec.ts', 'nested/new.spec.ts'}
            for name in names:
                (tests / name).touch()
            with patch.object(selector, 'ROOT', Path(folder)), patch.object(runner, 'FRONTEND', Path(folder) / 'frontend'):
                rows = [r for r in selector.browser_matrix('full')['include'] if r['engine'] == 'chromium']
                self.assertEqual(sorted(f for r in rows for f in r['files']), sorted(names))
                pattern = runner.command('chromium', ['nested/new.spec.ts'])[3]
                self.assertRegex('tests/nested/new.spec.ts', pattern)
                self.assertRegex('tests\\nested\\new.spec.ts', pattern)

    def test_jobs_are_balanced_by_measured_time(self):
        jobs = selector.balanced(['a', 'b', 'c', 'd', 'new'], 2, {'a': 90, 'b': 40, 'c': 30, 'd': 20})
        self.assertEqual(jobs, [['a', 'd'], ['b', 'c', 'new']])
        for engine, project in (('chromium', 'chromium'), ('webkit', 'webkit-iphone')):
            measured = selector.TIMINGS[project]
            loads = [sum(measured.get(f, 0) for f in r['files'])
                     for r in selector.browser_matrix('full')['include'] if r['engine'] == engine]
            self.assertLess(max(loads), 1.5 * sum(loads) / len(loads), 'refresh tools/browser-timings.json')

    def test_only_failed_tests_are_repeated_with_a_trace(self):
        calls = []
        with tempfile.TemporaryDirectory() as folder:
            frontend = Path(folder)
            runner.trace_failures(['node'], frontend, lambda *a, **k: calls.append((a, k)))
            self.assertEqual(calls, [])
            (frontend / 'test-results').mkdir()
            first = frontend / 'test-results/.last-run.json'
            first.write_text(json.dumps({'status': 'failed', 'failedTests': [str(n) for n in range(30)]}))
            runner.trace_failures(['node'], frontend, lambda *a, **k: calls.append((a, k)))
            self.assertEqual(len(json.loads(first.read_text())['failedTests']), 30)
            repeated = json.loads((frontend / 'test-results-trace/.last-run.json').read_text())
            self.assertEqual(len(repeated['failedTests']), runner.TRACED_FAILURES)
        (args,), options = calls[0]
        self.assertEqual(args, ['node', '--last-failed', '--trace=on', '--output=test-results-trace'])
        self.assertIn('test-results-trace', options['env']['PLAYWRIGHT_JSON_OUTPUT_FILE'])
        self.assertIn('playwright-report-trace', options['env']['PLAYWRIGHT_HTML_OUTPUT_DIR'])

    def test_empty_related_missing_spec_and_injected_arguments_fail(self):
        for files in ([], ['missing.spec.ts'], ['../smoke.spec.ts'], ['--pass-with-no-tests'], 'smoke.spec.ts'):
            with self.assertRaises(ValueError):
                runner.command('chromium', files)
        for project in ('other', 'chromium; echo bad'):
            with self.assertRaises(ValueError):
                runner.command(project, ['smoke.spec.ts'])
        with self.assertRaises(ValueError):
            runner.command('webkit-iphone', [])

    def test_workflow_uses_isolated_jobs_and_fails_closed_at_publication(self):
        workflow = (ROOT / '.github/workflows/ci.yml').read_text(encoding='utf-8')
        browser = workflow.split('  browser:\n', 1)[1].split('  browser-gate:\n', 1)[0]
        self.assertIn('needs: [changes, browser-server]', browser)
        self.assertIn('fromJSON(needs.changes.outputs.browser_matrix)', browser)
        self.assertIn('SPROYT_E2E_SERVER_BINARY:', browser)
        self.assertNotIn('cargo build', browser)
        self.assertNotIn('run test:e2e', browser)
        install = browser.split('- name: Install only the requested engine', 1)[1].split('- name:', 1)[0]
        self.assertIn('timeout-minutes: 5', install)
        gate = workflow.split('  browser-gate:\n', 1)[1].split('  postgres-schema:\n', 1)[0]
        shell = gate.split('        run: |\n', 1)[1]
        script = '\n'.join(line[10:] for line in shell.splitlines() if line.startswith('          '))
        # Exercise the actual aggregate gate script, including failure/cancel cases.
        if sys.platform != 'win32':
            for selection, result, expected in [('none', 'skipped', 0), ('full', 'success', 0),
                    ('full', 'failure', 1), ('full', 'cancelled', 1), ('full', 'skipped', 1),
                    ('none', 'failure', 1), ('', 'skipped', 1)]:
                env = {**os.environ, 'CHANGES': 'success', 'QUALITY': 'success', 'SELECTION': selection, 'BROWSERS': result}
                code = subprocess.run(['bash', '-e', '-c', script], env=env).returncode
                self.assertEqual(code == 0, expected == 0, (selection, result))
            for prerequisite in ('CHANGES', 'QUALITY'):
                for failed in ('failure', 'cancelled', 'skipped'):
                    env = {**os.environ, 'CHANGES': 'success', 'QUALITY': 'success', 'SELECTION': 'full', 'BROWSERS': 'success', prerequisite: failed}
                    self.assertNotEqual(subprocess.run(['bash', '-e', '-c', script], env=env).returncode, 0)
        publish = workflow.split('  publish-image:\n', 1)[1].split('    runs-on:', 1)[0]
        for condition in ("needs.quality.result == 'success'", "needs.browser-gate.result == 'success'",
                          "needs.delivery-arm64.result == 'success'", "needs.security-audit.result == 'success'"):
            self.assertIn(condition, publish)
        self.assertIn('      - browser-gate\n', publish)
        self.assertNotIn('continue-on-error', browser)
        self.assertNotIn('branches: [main]', workflow.split('permissions:', 1)[0])
        heart_publish = workflow.split('  publish-heart-image:\n', 1)[1].split('    runs-on:', 1)[0]
        self.assertIn('needs: [quality, browser-gate, security-audit]', heart_publish)
        for condition in (
                'always() && !cancelled()',
                "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && inputs.publish_heart_image",
                "needs.quality.result == 'success' && needs.browser-gate.result == 'success'",
                "needs.security-audit.result == 'success'"):
            with self.subTest(heart_publication_condition=condition):
                self.assertIn(condition, heart_publish)


    def test_timings_refresh_from_a_report_and_from_a_job_log(self):
        spec = lambda file, project, *ms: {'file': file, 'title': 't', 'tests': [
            {'projectName': project, 'status': 'expected', 'results': [{'duration': value} for value in ms]}]}
        report = {'suites': [{'specs': [spec('a.spec.ts', 'chromium', 1500, 700)],
                              'suites': [{'specs': [spec('a.spec.ts', 'chromium', 900), spec('b.spec.ts', 'webkit-iphone', 20)]}]}]}
        script = ROOT / 'tools/summarize-browser-tests.py'
        with tempfile.TemporaryDirectory() as directory:
            tools = Path(directory) / 'tools'
            tools.mkdir()
            shutil.copy(script, tools)
            source = Path(directory) / 'results.json'
            source.write_text(json.dumps(report), encoding='utf-8')
            env = {key: value for key, value in os.environ.items() if key != 'GITHUB_STEP_SUMMARY'}
            shown = subprocess.run([sys.executable, '-B', str(script), str(source)], env=env, check=True, capture_output=True, text=True).stdout
            log = Path(directory) / 'job.txt'
            log.write_text(''.join(f'2026-01-01T00:00:00.0Z {line}\n' for line in shown.splitlines()), encoding='utf-8')
            for given in (source, log):
                with self.subTest(given=given.name):
                    subprocess.run([sys.executable, '-B', str(tools / script.name), '--update-timings', str(given)], check=True)
                    self.assertEqual(json.loads((tools / 'browser-timings.json').read_text()),
                                     {'chromium': {'a.spec.ts': 3}, 'webkit-iphone': {'b.spec.ts': 1}})
            log.write_text('no timings here\n', encoding='utf-8')
            self.assertNotEqual(subprocess.run([sys.executable, '-B', str(tools / script.name), '--update-timings', str(log)], capture_output=True).returncode, 0)

    def test_browser_server_builds_beside_quality_and_never_replaces_its_cache(self):
        workflow = (ROOT / '.github/workflows/ci.yml').read_text(encoding='utf-8')
        server = workflow.split('  browser-server:\n', 1)[1].split('  quality:\n', 1)[0]
        quality = workflow.split('  quality:\n', 1)[1].split('  browser:\n', 1)[0]
        browser = workflow.split('  browser:\n', 1)[1].split('  browser-gate:\n', 1)[0]
        gate = workflow.split('  browser-gate:\n', 1)[1].split('  postgres-schema:\n', 1)[0]
        self.assertIn('    needs: changes\n', server)
        self.assertIn("    if: needs.changes.outputs.browser != 'none'\n", server)
        self.assertIn('cargo build --bin sproyt --locked\n', server)
        self.assertLess(server.index('npm --prefix frontend run build'), server.index('cargo build'))
        self.assertNotIn('cargo build', quality)
        artifact = 'name: browser-server-${{ github.sha }}\n'
        self.assertIn(artifact, server)
        self.assertIn(artifact, browser)
        self.assertIn('shared-key: linux-checks\n', server)
        self.assertIn('save-if: false\n', server)
        self.assertIn('shared-key: linux-checks\n', quality)
        self.assertIn("save-if: ${{ github.ref == 'refs/heads/main' }}\n", quality)
        # Browsers may start first, but a failed quality job still closes the gate.
        self.assertIn('needs: [changes, quality, browser]', gate)

    def test_arm64_builds_beside_quality_but_only_publication_pushes(self):
        workflow = (ROOT / '.github/workflows/ci.yml').read_text(encoding='utf-8')
        arm64 = workflow.split('  delivery-arm64:\n', 1)[1].split('  publish-image:\n', 1)[0]
        self.assertIn('    needs: changes\n', arm64)
        self.assertIn('          push: false\n', arm64)
        self.assertNotIn('docker push', arm64)
        self.assertNotIn('environment:', arm64)
        publish = workflow.split('  publish-image:\n', 1)[1].split('    strategy:', 1)[0]
        for job in ('quality', 'browser-gate', 'delivery-arm64'):
            self.assertIn(f"needs.{job}.result == 'success'", publish)
            self.assertIn(f'      - {job}\n', publish)

    def test_database_job_publication_guards_require_success_or_explicit_scope_skip(self):
        workflow = (ROOT / '.github/workflows/ci.yml').read_text(encoding='utf-8')
        publish = workflow.split('  publish-image:\n', 1)[1].split('    runs-on:', 1)[0]
        condition, dependencies = publish.split('    needs:\n', 1)
        condition = ' '.join(condition.split())
        for job, flag in (('postgres-schema', 'postgres'), ('recovery-drill', 'recovery')):
            with self.subTest(job=job):
                self.assertIn(f'{flag}: ${{{{ steps.scope.outputs.{flag} }}}}', workflow)
                self.assertIn(f'      - {job}\n', dependencies)
                # Read the workflow's accepted results and skip flag from its actual gate.
                guard = re.search(rf"&& \(needs\.{job}\.result == '(\w+)' \|\| "
                                  rf"\(needs\.changes\.outputs\.{flag} == '(\w+)' && "
                                  rf"needs\.{job}\.result == '(\w+)'\)\)", condition)
                self.assertIsNotNone(guard)
                required_result, skip_flag, skip_result = guard.groups()
                for scope, outcome, permits in (
                        ('true', 'success', True), ('true', 'skipped', False),
                        ('true', 'failure', False), ('true', 'cancelled', False),
                        ('false', 'skipped', True), ('false', 'failure', False),
                        ('false', 'cancelled', False), ('', 'skipped', False),
                        ('unknown', 'skipped', False)):
                    with self.subTest(scope=scope, outcome=outcome):
                        allowed = outcome == required_result or (scope == skip_flag and outcome == skip_result)
                        self.assertEqual(allowed, permits)
                definition = workflow.split(f'  {job}:\n', 1)[1].split('    runs-on:', 1)[0]
                self.assertIn(f"if: needs.changes.outputs.{flag} == 'true'", definition)

    def test_quality_runs_whole_rust_and_independently_gates_specialized_contracts(self):
        workflow = (ROOT / '.github/workflows/ci.yml').read_text(encoding='utf-8')
        quality = workflow.split('  quality:\n', 1)[1].split('  browser:\n', 1)[0]
        for name, flag, command in (
                ('Check formatting', 'backend', 'cargo fmt --all --check'),
                ('Lint all targets and features', 'backend', 'cargo clippy --all-targets --all-features -- -D warnings'),
                ('Run Rust tests', 'backend', 'cargo test --all-targets --all-features --locked'),
                ('Verify isolated codec runtime and large-image preview', 'codec', 'bash tools/verify-media-runtime.sh'),
                ('Validate OIDC verifier contract', 'auth', 'bash tools/test-oidc-provider-verifier.sh'),
                ('Validate operational contracts', 'operations', 'node tools/test-mcp-load.mjs')):
            with self.subTest(name=name):
                step = quality.split(f'      - name: {name}\n', 1)[1].split('      - name:', 1)[0]
                self.assertIn(f"if: needs.changes.outputs.{flag} == 'true'\n", step)
                self.assertIn(command + '\n', step)
        rust = quality.split('      - name: Install pinned Rust toolchain\n', 1)[1].split('      - name:', 1)[0]
        self.assertIn("if: needs.changes.outputs.backend == 'true' || needs.changes.outputs.worker == 'true'", rust)
        node = quality.split('      - name: Install pinned Node.js\n', 1)[1].split('      - name:', 1)[0]
        self.assertIn("if: needs.changes.outputs.frontend == 'true' || needs.changes.outputs.operations == 'true'", node)


if __name__ == '__main__':
    unittest.main()
