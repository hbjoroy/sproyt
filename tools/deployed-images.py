#!/usr/bin/env python3
"""Scan the GitOps pins, including separate migrators and profile validators."""
import json
from pathlib import Path
import re
import sys
import yaml


def images(root):
    targets = set()
    for env in ('sproyt', 'sproyt-canary'):
        folder = root / 'values' / env
        values = yaml.safe_load((folder/'values.yaml').read_text(encoding='utf-8'))
        profiles = yaml.safe_load((folder/'image-profiles.yaml').read_text(encoding='utf-8'))
        pins = [(values['image'], 'sproyt'), (values['migration']['image'], 'sproyt'),
                (values['mediaWorker']['image'], 'media-worker'), (values['heart']['image'], 'heart'),
                ({'digest': profiles['validatorDigest']}, 'sproyt')]
        for image, name in pins:
            repo = 'oci.bjoroy.me/sproyt/'+name
            if image.get('repository', repo) != repo or not re.fullmatch('sha256:[a-f0-9]{64}', image['digest']):
                raise ValueError('unexpected registry or mutable pin')
            targets.add(repo+'@'+image['digest'])
    return {'include': [{'image': ref} for ref in sorted(targets)]}


if __name__ == '__main__':
    print(json.dumps(images(Path(sys.argv[1])), separators=(',', ':')))
