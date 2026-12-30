#!/usr/bin/env python3
"""Run one reviewed CI matrix entry without shell interpolation or implicit all-tests."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess

ROOT = Path(__file__).resolve().parent.parent
FRONTEND = ROOT / 'frontend'
TRACED_FAILURES = 10


def command(project, files):
    if project not in ('chromium', 'webkit-iphone'):
        raise ValueError('unsupported browser project')
    if not isinstance(files, list) or any(not isinstance(f, str) for f in files):
        raise ValueError('files must be a list of spec names')
    if not files:
        raise ValueError('an empty suite must not silently run all tests')
    filters = []
    for file in files:
        if not re.fullmatch(r'(?:[a-z0-9-]+/)*[a-z0-9.-]+\.spec\.ts', file) or not (FRONTEND / 'tests' / file).is_file():
            raise ValueError(f'invalid or missing spec: {file}')
        filters.append(r'(^|[/\\])tests[/\\]' + re.escape(file).replace('/', r'[/\\]') + '$')
    return ['node', 'frontend/scripts/test-e2e.mjs', '--project=' + project, *filters]


def trace_failures(args, frontend=FRONTEND, run=subprocess.call):
    """Repeat failed tests with a trace as evidence. The shard stays failed."""
    last_run = frontend / 'test-results/.last-run.json'
    failed = json.loads(last_run.read_text(encoding='utf-8')).get('failedTests', []) if last_run.is_file() else []
    if not failed:
        print('No failed test to trace: setup or the runner itself failed.', flush=True)
        return
    # Separate folders keep the first run's report, screenshots and timings.
    traced = frontend / 'test-results-trace'
    shutil.rmtree(traced, ignore_errors=True)
    traced.mkdir()
    (traced / '.last-run.json').write_text(
        json.dumps({'status': 'failed', 'failedTests': failed[:TRACED_FAILURES]}), encoding='utf-8')
    print(f'Tracing {min(len(failed), TRACED_FAILURES)} of {len(failed)} failed tests. '
          'The shard stays failed whatever this run shows.', flush=True)
    run([*args, '--last-failed', '--trace=on', '--output=test-results-trace'], cwd=ROOT, env={
        **os.environ, 'PLAYWRIGHT_JSON_OUTPUT_FILE': str(traced / 'results.json'),
        'PLAYWRIGHT_HTML_OUTPUT_DIR': str(frontend / 'playwright-report-trace')})


if __name__ == '__main__':
    args = command(os.environ['CI_BROWSER_PROJECT'], json.loads(os.environ['CI_BROWSER_FILES']))
    print('Running', os.environ.get('CI_BROWSER_SHARD', ''), ' '.join(args), flush=True)
    status = subprocess.call(args, cwd=ROOT)
    if status:
        trace_failures(args)
    raise SystemExit(status)
