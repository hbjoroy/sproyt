"""Strict read-only checks for component promotion, called by verify-production-rollout.sh."""
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import time
import urllib.request
import sys


def require(condition, message):
    if not condition:
        raise ValueError(message)


def verify(state, public, ns, revision, chart, get, version, reader, db_schema):
    parts = state['parts']
    require(state['version'] == 1 and ns in ('sproyt', 'sproyt-canary') and state['environment'] == ns
            and state['gitops'] == revision and re.fullmatch('[a-f0-9]{40}', revision)
            and parts['chart']['revision'] == chart and public['revision'] == parts['app']['revision'],
            'unexpected GitOps, app, environment or chart')
    argo = os.environ.get('ARGOCD_NAMESPACE', 'argocd')
    for name, revisions in [(ns, [revision, revision, chart]), (ns+'-image-profiles', [revision])]:
        status = get(argo, 'application', name)['status']
        sync = status['sync']
        require(sync['status'] == 'Synced' and status['health']['status'] == 'Healthy'
                and sync.get('revisions', [sync.get('revision')]) == revisions, f'{name}: Argo drift')
        if name == ns:
            # Successful pre-sync Jobs disappear. Check Argo's last result
            # and the actual shared DB even when no Job object remains.
            operation = status['operationState']
            require(operation['phase'] == 'Succeeded' and any(
                resource['kind'] == 'Job' and resource['name'].startswith(ns+'-sproyt-migrate-')
                and resource.get('hookPhase') == 'Succeeded'
                for resource in operation['syncResult']['resources']), 'no successful migration hook')
    require(db_schema() == parts['migration']['schema'] == parts['app']['contract']['schema']
            == parts['worker']['contract']['schema'], 'unsupported or unverified schema')
    require(parts['app']['contract'] == parts['worker']['contract'], 'incompatible queue or API')
    for job in get(ns, 'jobs')['items']:
        if job['metadata']['name'].startswith(ns+'-sproyt-migrate-'):
            images = [c['image'] for c in job['spec']['template']['spec']['containers']]
            require(images == ['oci.bjoroy.me/sproyt/sproyt@'+parts['migration']['digest']], 'migration drift')
    catalog = get(ns, 'configmap', 'sproyt-image-profiles')['data']['profiles.json']
    require(hashlib.sha256(catalog.encode()).hexdigest() == state['catalog'], 'wrong profile catalog')
    require(public['image_profiles'] == {'mounted': True, 'reader': 'imagegen-profile/v1',
                                         'version': reader(catalog)}, 'profile reader mismatch')
    deployments = {d['metadata']['name']: d for d in get(ns, 'deployments')['items']}
    pods = get(ns, 'pods')['items']
    for name, suffix, repo, label in [('app', '', 'sproyt', 'sproyt'), ('heart', '-heart', 'heart', 'heart'),
                                       ('worker', '-media-worker', 'media-worker', 'sproyt-media-worker')]:
        identity = ns+'-sproyt'+suffix
        matched = [p for p in pods if p['metadata'].get('labels', {}).get('app.kubernetes.io/name') == label
                   and p['status'].get('phase') not in ('Succeeded', 'Failed')]
        if name == 'worker' and ns == 'sproyt-canary':
            require(identity not in deployments and not matched, 'another worker in canary')
            continue
        obj = deployments[identity]
        spec, status = obj['spec'], obj['status']
        count = spec['replicas']
        image = 'oci.bjoroy.me/sproyt/'+repo+'@'+parts[name]['digest']
        require([c['image'] for c in spec['template']['spec']['containers']] == [image]
                and status['observedGeneration'] == obj['metadata']['generation']
                and count == status['availableReplicas'] == status['updatedReplicas'] == len(matched)
                and count > 0, f'{name}: unexpected Deployment or pod count')
        if name == 'worker':
            require(count == 1 and spec['strategy']['type'] == 'Recreate', 'worker overlap')
        for pod in matched:
            containers = pod['status']['containerStatuses']
            require('deletionTimestamp' not in pod['metadata'] and len(containers) == 1
                    and containers[0]['ready'] and containers[0]['imageID'].removeprefix('docker-pullable://') == image,
                    f'{name}: running digest mismatch')
            if name == 'app':
                require(version(pod['metadata']['name']) == public, 'replicas disagree on version or profiles')


def schema():
    # A named operator service selects the shared database. No credentials on argv.
    service = os.environ.get('SPROYT_DB_SERVICE')
    database = os.environ['SPROYT_DB_NAME']
    probe = os.environ.get('SPROYT_SCHEMA_PROBE')
    require((service or probe) and database, 'missing database identity')
    query = """select current_database(), max(version) from _sqlx_migrations
               having bool_and(success) and bool_or(version=64) and bool_or(version=84)"""
    if probe:
        # An operator-supplied local adapter can run the same read-only SQL
        # in the database pod without forwarding credentials to the operator.
        result = subprocess.check_output([sys.executable, probe, database, query], text=True, timeout=25)
    else:
        result = subprocess.check_output(['psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-c', query],
            text=True, timeout=20, env=dict(os.environ, PGSERVICE=service, PGDATABASE=database,
                                         PGOPTIONS='-c default_transaction_read_only=on'))
    actual, number = result.strip().split('|')
    require(actual == database, 'wrong database')
    return int(number)


def main(path, ns, revision, chart):
    def kubectl(*args, data=None):
        return json.loads(subprocess.check_output(['kubectl', *args], timeout=30, input=data))

    def get(namespace, kind, *names):
        return kubectl('-n', namespace, 'get', kind, *names, '-o', 'json')

    def version(pod):
        # API server proxies cannot reach these pods through NetworkPolicy.
        # Use a loopback port and exit when the check ends.
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        proc = subprocess.Popen(['kubectl', '-n', ns, 'port-forward', '--address', '127.0.0.1',
                                 'pod/'+pod, f'{port}:9010'], stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        try:
            for _ in range(30):
                require(proc.poll() is None, 'pod port-forward exited')
                try:
                    with urllib.request.urlopen(f'http://127.0.0.1:{port}/versionz', timeout=5) as reply:
                        return json.load(reply)
                except OSError:
                    time.sleep(.25)
            raise TimeoutError('pod version check timed out')
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=8)

    def reader(catalog):
        return kubectl('-n', ns, 'exec', '-i', 'deployment/'+ns+'-sproyt', '-c', 'sproyt', '--',
                       '/app/sproyt', 'check-image-profiles', '-', data=catalog.encode())['version']

    verify(json.loads(Path(path).read_text(encoding='utf-8')), json.load(sys.stdin), ns, revision,
           chart, get, version, reader, schema)


if __name__ == '__main__':
    main(*sys.argv[1:])
