#!/usr/bin/env python3
"""Join immutable component results into the one promotable CI artifact."""
import json
from pathlib import Path
import re
import sys

REPOSITORIES = {'app': 'sproyt', 'worker': 'media-worker'}
COMMIT = r'[0-9a-f]{40}'
DIGEST = r'sha256:[0-9a-f]{64}'
CONTRACT = {'api': 'sproyt/v1', 'queue': 'media-preview/v1', 'schema': 84}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def validate(value):
    require(value['version'] == 1 and value['environment'] == 'sproyt-canary'
            and re.fullmatch(COMMIT, value['gitops']), 'unverified GitOps baseline')
    require(set(value['parts']) == set(REPOSITORIES) and re.fullmatch('[0-9a-f]{64}', value['inventory']),
            'incomplete component inventory')
    for name, pin in value['parts'].items():
        require(re.fullmatch(COMMIT, pin['revision']) and pin['evidence'], f'{name}: missing source or evidence')
        require(re.fullmatch(DIGEST, pin['digest']), f'{name}: invalid digest')
        require(pin['contract'] == CONTRACT, f'{name}: incompatible contract')
    require(value['schema'] == CONTRACT['schema'], 'incompatible database')
    return value


def assemble(selection, results, sha, run):
    require(selection['version'] == 1 and selection['revision'] == sha and re.fullmatch(COMMIT, sha),
            'wrong input map or revision')
    selected = selection['selected']
    require(selected and set(selected) <= set(REPOSITORIES) and len(selected) == len(set(selected))
            and sorted(selected) == sorted(results), 'missing or unexpected components')
    base = selection['baseline']
    if base:
        validate(base)
    else:
        require(set(selected) == set(REPOSITORIES), 'no baseline for partial build')
    require(re.fullmatch(r'[1-9][0-9]*', run), 'missing workflow identity')
    evidence = f'https://github.com/hbjoroy/sproyt/actions/runs/{run}'
    parts = dict(base['parts']) if base else {}
    for name in selected:
        result = results[name]
        require(result['image'] == f"oci.bjoroy.me/sproyt/{REPOSITORIES[name]}:{sha}"
                and result['revision'] == sha and result['workflow_run'] == evidence
                and result['scan'] == 'passed' and re.fullmatch(DIGEST, result['sbom'])
                and re.fullmatch(DIGEST, result['image_id'])
                and result['image_id'] == result['registry_config']
                and re.fullmatch(DIGEST, result['digest']), f'{name}: mismatched registry evidence')
        parts[name] = {'digest': result['digest'], 'revision': sha, 'evidence': evidence,
                       'contract': CONTRACT}
    return {**selection, 'parts': parts, 'results': results, 'run': run}


if __name__ == '__main__':
    latest = max(int(file.name.split('_')[0]) for file in Path('migrations/postgres').glob('[0-9]*.sql'))
    require(latest == CONTRACT['schema'], 'review database compatibility before promotion')
    plan = json.loads(Path('selection.json').read_text())
    results = {p.stem: json.loads(p.read_text()) for p in Path('registry').glob('*.json')}
    release = assemble(plan, results, *sys.argv[1:])
    Path('release.json').write_text(json.dumps(release, indent=2) + '\n')
