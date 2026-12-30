#!/usr/bin/env python3
"""Retain test counts and the slowest contracts, including successful runs.

`--update-timings FILES...` instead refreshes tools/browser-timings.json from one
complete, green run: its results.json files, or the logs of its browser jobs.
"""
from collections import defaultdict
import json
import os
from pathlib import Path
import re
import sys


def cases(suites):
    for suite in suites:
        yield from cases(suite.get('suites', []))
        for spec in suite.get('specs', []):
            for test in spec.get('tests', []):
                yield (sum(r.get('duration', 0) for r in test.get('results', [])),
                       spec.get('file', ''), spec['title'], test.get('status', 'unknown'))


LOGGED = 'Browser seconds per file: '


def measured(path):
    """Raw seconds per project and file, from a report or from a job log."""
    text = Path(path).read_text(encoding='utf-8')
    if text.lstrip().startswith('{'):
        return seconds_per_file(json.loads(text))
    lines = re.findall(re.escape(LOGGED) + r'(\{.*\})', text)
    if len(lines) != 1:
        raise SystemExit(f'{path}: expected one line with "{LOGGED.strip()}", found {len(lines)}')
    return json.loads(lines[0])


def seconds_per_file(report):
    seconds = defaultdict(lambda: defaultdict(float))
    def visit(suites):
        for suite in suites:
            visit(suite.get('suites', []))
            for spec in suite.get('specs', []):
                for test in spec.get('tests', []):
                    seconds[test['projectName']][spec['file']] += sum(r.get('duration', 0) for r in test['results']) / 1000
    visit(report.get('suites', []))
    return {project: {file: round(value, 1) for file, value in files.items()} for project, files in seconds.items()}


def timings(parts):
    seconds = defaultdict(lambda: defaultdict(float))
    for part in parts:
        for project, files in part.items():
            for file, value in files.items():
                seconds[project][file] += value
    return {project: {file: max(1, round(value)) for file, value in sorted(files.items())}
            for project, files in sorted(seconds.items())}


if __name__ == '__main__':
    if sys.argv[1] == '--update-timings':
        target = Path(__file__).resolve().parent / 'browser-timings.json'
        target.write_text(json.dumps(timings(map(measured, sys.argv[2:])), indent=2) + '\n', encoding='utf-8')
        raise SystemExit(0)
    report = Path(sys.argv[1])
    if not report.is_file():
        print('No browser report: setup or runner failed before reporting.')
        raise SystemExit(0)  # Never masks the failed test step.
    data = json.loads(report.read_text(encoding='utf-8'))
    rows = sorted(cases(data.get('suites', [])), reverse=True)
    stats = data.get('stats', {})
    lines = [f"### Browser timing — {os.environ.get('CI_BROWSER_PROJECT', '')} {os.environ.get('CI_BROWSER_SHARD', '')}", '',
             f"Passed: {stats.get('expected', 0)}; failed: {stats.get('unexpected', 0)}; skipped: {stats.get('skipped', 0)}.", '',
             '| Seconds | Contract | Status |', '| ---: | --- | --- |']
    for duration, file, title, status in rows[:10]:
        # Test labels are untrusted display data, never workflow commands.
        label = f'{file}: {title}'.replace('|', '/').replace('\n', ' ').replace('<', '&lt;')
        lines.append(f'| {duration / 1000:.1f} | {label} | {status} |')
    text = '\n'.join(lines) + '\n'
    print(LOGGED + json.dumps(seconds_per_file(data), sort_keys=True))
    if os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as output:
            output.write(text)
    else:
        print(text)
