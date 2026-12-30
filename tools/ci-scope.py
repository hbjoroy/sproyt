#!/usr/bin/env python3
"""Choose CI checks from a complete, known change range."""
import argparse
import html
import json
import os
from pathlib import Path
import re
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import delivery


ROOT = Path(__file__).resolve().parent.parent
SUITES = json.loads((ROOT / 'tools/browser-suites.json').read_text(encoding='utf-8'))
# Measured seconds per spec. They only balance the jobs, never select tests.
TIMINGS = json.loads((ROOT / 'tools/browser-timings.json').read_text(encoding='utf-8'))
FULL_JOBS = {'chromium': 8, 'webkit': 4}
POLICY = {'.github/workflows/ci.yml', 'tools/ci-scope.py', 'tools/test-ci-scope.py',
          'tools/browser-suites.json', 'tools/browser-timings.json', 'tools/run-browser-shard.py',
          'tools/test-browser-shards.py', 'tools/summarize-browser-tests.py'}
EXECUTION = {'frontend/playwright.config.ts', 'frontend/tests/global-setup.ts',
             'frontend/scripts/test-e2e.mjs'}
IDENTITY = {'deploy/authentik/kustomization.yaml',
            'deploy/authentik/sproyt-email-recovery.yaml',
            'deploy/authentik/sproyt-invitation-canary.yaml',
            'deploy/authentik/sproyt-invitation-canary-v2.yaml',
            'deploy/authentik/sproyt-invitation-production.yaml',
            'deploy/authentik/z-sproyt-signup-recovery-v2.yaml',
            'tools/test-enrollment-continuation.py',
            'tools/test-invitation-canary.py', 'tools/test-invitation-production.py',
            'tools/test-invitation-canary-v2.py', 'tools/requirements-authentik-tests.txt',
            'tools/test-signup-recovery.py', 'tools/issue-signup-recovery-grant.py',
            'tools/verify-signup-recovery-runtime.py'}
OIDC_TOOLS = {'tools/verify-oidc-provider.sh', 'tools/test-oidc-provider-verifier.sh',
              'tools/fixtures/authentik-discovery.json'}
OPERATOR_SQL = {'tools/account-privacy-preview.sql', 'tools/account-privacy-erase.sql', 'tools/capacity-postgres-budget.sql',
                'tools/test-operator-sql.sh', 'helm/sproyt/files/capacity-admission.sql',
                'tools/test-privacy-restore.sh', 'tools/privacy-restore-journal.sql',
                'tools/privacy-restore-manifest.sql', 'tools/privacy-restore-revoke-native.sql',
                'tools/replay-privacy-restore.py', 'tools/seed-privacy-restore.sql', 'tools/verify-privacy-restore.sql'}
OPERATIONS_TOOLS = {'tools/verify-capacity-resources.py', 'tools/test-capacity-admission.sh', 'helm/sproyt/files/capacity-admission.sh',
                    'helm/sproyt/templates/capacity-admission.yaml', 'tools/verify-production-rollout.sh', 'tools/test-production-rollout-verifier.sh',
                    'tools/publish-production-release-news.sh',
                    'tools/mcp-load.mjs', 'tools/test-mcp-load.mjs',
                    'tools/capacity-core.mjs', 'tools/capacity-runtime.mjs', 'tools/capacity-probe.mjs',
                    'tools/capacity-sample.ps1', 'tools/test-capacity-probe.mjs'}
# Heart-only delivery contracts have their own rendered topology/budget checks.
# Shared values/helpers and other chart paths retain the full application gate.
HEART_DELIVERY = {'helm/sproyt/templates/heart.yaml', 'helm/sproyt/templates/heart-migration-job.yaml',
                  'helm/sproyt/templates/heart-definition-job.yaml', 'tools/verify-heart-rollout-budget.py',
                  'tools/test-heart-rollout-budget.py', 'tools/requirements-heart-rollout-tests.txt',
                  'tools/heart-rollout-probe.mjs'}
CODEC_TOOLS = {'tools/build-media-runtime.sh', 'tools/verify-media-runtime.sh',
               'tools/media-fixtures/preview.gif', 'tools/media-fixtures/preview.avif'}
RECOVERY_TOOLS = {'tools/seed-media-recovery.sql', 'tools/verify-media-recovery.sql',
                  'tools/reset-agent-memory-after-restore.sql'}
BACKEND_PREFIXES = ('src/', 'crates/', 'migrations/')
# Exact, reviewed additions only. A move is seen as D+A by --no-renames.
PROFILE_ADDITIONS = {'src/imagegen/profiles.rs', 'crates/sproyt-image-profiles/src/lib.rs'}
BACKEND_FILES = {
    'src/account_data.rs', 'src/agent.rs', 'src/auth.rs', 'src/chat.rs', 'src/chatbot.rs', 'src/config.rs', 'src/enrollment.rs',
    'src/github.rs', 'src/imagegen.rs', 'src/imagegen_prompt.rs', 'src/integration.rs', 'src/main.rs',
    'src/media_store.rs', 'src/native_sessions.rs', 'src/notification.rs',
    'src/operations.rs', 'src/process.rs', 'src/process_pilot.rs', 'src/protocol.rs', 'src/release_news.rs', 'src/server.rs',
    'src/work_items.rs', 'src/ws.rs',
}
BACKEND_DIRECTORIES = (
    'src/auth/', 'src/chatbot/', 'src/db/', 'src/domain/', 'src/imagegen/', 'src/main_tests/',
    'src/media_store/', 'src/native_sessions/', 'src/operations/', 'src/web/', 'src/work_items/',
    'crates/sproyt-client-core/', 'crates/sproyt-protocol/', 'migrations/',
)
# Prompt interpretation does not own persistence. Keep repository coverage for its callers.
RUST_ONLY = {'src/imagegen_prompt.rs'}
BOOTSTRAP = {'src/config.rs', 'src/main.rs', 'src/server.rs'}
AUTH_SOURCES = BOOTSTRAP | {
    'src/agent.rs', 'src/auth.rs', 'src/chatbot/channel_access.rs', 'src/domain/onboarding.rs',
    'src/domain/policy.rs', 'src/enrollment.rs', 'src/native_sessions.rs', 'src/web/account.rs',
    'src/web/account_export.rs', 'src/web/agents.rs', 'src/web/auth.rs', 'src/web/browser.rs', 'src/web/enrollment.rs',
    'src/web/http.rs', 'src/web/mcp.rs', 'src/web/native.rs', 'src/web/native_chat.rs',
    'src/web/socket.rs', 'src/web/stream.rs', 'src/ws.rs',
}
AUTH_PREFIXES = ('src/auth/', 'src/native_sessions/', 'src/web/native/')
CODEC_SOURCES = BOOTSTRAP | {
    'src/chatbot/agent_images.rs', 'src/chatbot/vision.rs', 'src/media_store.rs',
    'src/web/media.rs', 'src/web/media_uploads.rs', 'src/web/native/media_uploads.rs',
}
OPERATIONS_SOURCES = BOOTSTRAP | {
    'src/auth.rs', 'src/main_tests/mcp.rs', 'src/operations.rs', 'src/release_news.rs', 'src/web/auth.rs',
    'src/web/browser.rs', 'src/web/mcp.rs', 'src/web/system.rs',
}
CHECK_FLAGS = ('backend', 'postgres', 'recovery', 'codec', 'auth', 'operations')
# Bound only reviewed paths. Shared shells and state retain full regression.
FEATURES = [
    ({'frontend/src/direct-conversation.ts', 'frontend/src/direct-activity.ts',
      'frontend/src/ui/react/direct-message-picker.tsx', 'frontend/src/ui/react/new-direct-message.tsx'},
     {'ui-react-direct-message-picker.spec.ts', 'ui-react-product-navigation.spec.ts',
      'ui-react-profile-favorites.spec.ts', 'ui-react-composer-owner.spec.ts'}),
    ({'frontend/src/ui/react/markdown-content.tsx'},
     {'ui-react-markdown.spec.ts', 'ui-react-media.spec.ts', 'ui-react-layout-refinement.spec.ts'}),
    ({'frontend/src/ui/react/preview-reactions.tsx'},
     {'ui-react-reactions.spec.ts', 'ui-react-badge.spec.ts', 'ui-react-thread-discovery.spec.ts'}),
    ({'frontend/src/agent-place-lookup.ts'}, {'ui-react-place-lookup.spec.ts', 'ui-react-agent-location.spec.ts'}),
    ({'frontend/src/ui/react/device-setup-reminders.tsx', 'frontend/src/ui/react/device-setup-notice.tsx'},
     {'ui-react-device-setup-notice.spec.ts', 'ui-react-device-setup-integration.spec.ts', 'ui-react-notifications.spec.ts'}),
    ({'frontend/src/ui/react/thread-directory.tsx', 'frontend/src/ui/thread-directory.css'},
     {'ui-react-thread-directory.spec.ts', 'ui-react-thread-discovery.spec.ts', 'ui-react-reading.spec.ts'}),
    ({'frontend/src/ui/react/invitation-card.tsx'}, {'ui-react-invitations.spec.ts'}),
    ({'frontend/src/ui/react/work-item-supplements.tsx'},
     {'ui-react-work-item-supplements.spec.ts', 'ui-react-work-item-information.spec.ts'}),
]


def balanced(files, count, seconds):
    """Split whole spec files into `count` jobs of similar measured time."""
    # A new spec has no measurement yet, so it counts as an average one.
    typical = sum(seconds.values()) / len(seconds) if seconds else 1
    jobs = [[0, []] for _ in range(count)]
    for file in sorted(files, key=lambda f: (-seconds.get(f, typical), f)):
        job = min(jobs, key=lambda j: (j[0], len(j[1])))
        job[0] += seconds.get(file, typical)
        job[1].append(file)
    return [sorted(job[1]) for job in jobs]


def browser_matrix(browser, extra=()):
    if browser == 'none':
        return {'include': []}
    tests = ROOT / 'frontend/tests'
    available = {p.relative_to(tests).as_posix() for p in tests.rglob('*.spec.ts')}
    required = set().union(*map(set, SUITES.values()))
    if required - available:
        raise ValueError(f'Browser suite references missing tests: {sorted(required - available)}')
    selected = set(SUITES.get(browser, SUITES['smoke'])) | set(extra)
    if selected - available:
        raise ValueError(f'Changed browser tests are missing: {sorted(selected - available)}')
    rows = []
    for project, engine in [('chromium', 'chromium'), ('webkit-iphone', 'webkit')]:
        wanted = available if browser == 'full' else selected
        files = wanted if engine == 'chromium' else wanted & set(SUITES['webkit'])
        if not files:
            continue
        # Isolate databases per job instead of racing several workers on one DB.
        count = FULL_JOBS[engine] if browser == 'full' else (2 if len(files) >= 5 else 1)
        for index, part in enumerate(balanced(files, count, TIMINGS[project]), 1):
            rows.append({'project': project, 'engine': engine, 'shard': f'{index}/{count}',
                         'index': index, 'files': part})
    return {'include': rows}


def result(browser, reason, extra=(), *, frontend=True, **checks):
    return {'browser': browser, 'frontend': str(frontend).lower(),
            **{key: str(checks.get(key, False)).lower() for key in CHECK_FLAGS}, 'reason': reason,
            'browser_matrix': browser_matrix(browser, extra)}


def full_checks(reason):
    return result('full', reason, **{key: True for key in CHECK_FLAGS if key != 'recovery'})


def scope(paths, force_full=False):
    selected = application_scope(paths, force_full)
    # Recovery has its own risk decision, including when application scope is broad.
    selected['recovery'] = str(bool(set(paths) & RECOVERY_TOOLS)).lower()
    return selected


def application_scope(paths, force_full=False):
    paths = {p for p in paths if not (p.endswith('.md') or p.startswith(('docs/', '.agents/skills/sproyt-ui/')))}
    if force_full:
        return full_checks('full regression requested, backend path changed structurally or baseline unavailable')
    if not paths:
        return result('none', 'documentation/skill only', frontend=False)
    if paths <= POLICY:
        return result('none', 'CI policy only; selector and workflow contracts apply', frontend=False)
    standalone_tools = IDENTITY | OIDC_TOOLS | CODEC_TOOLS | OPERATIONS_TOOLS | HEART_DELIVERY | OPERATOR_SQL
    auth_tools = bool(paths & (IDENTITY | OIDC_TOOLS))
    operations_tools = bool(paths & (OPERATIONS_TOOLS | OIDC_TOOLS | HEART_DELIVERY))
    codec_tools = bool(paths & CODEC_TOOLS)
    if paths <= POLICY | standalone_tools:
        return result('none', 'standalone provider, codec or operational contracts', frontend=False,
                      auth=auth_tools, codec=codec_tools, operations=operations_tools, postgres=bool(paths & OPERATOR_SQL))
    if paths & IDENTITY:
        return full_checks('identity provider changes mixed with application or other runtime changes')

    def native_probe(path):
        return path.startswith(('native/probes/', 'native/session-client/')) or path == '.github/workflows/native-probe.yml'
    selector_tests = {'tools/ci-scope.py', 'tools/test-ci-scope.py'}
    if any(native_probe(p) for p in paths) and all(native_probe(p) or p in selector_tests for p in paths):
        return result('none', 'dedicated native interoperability workflow', frontend=False)

    known = BACKEND_PREFIXES + ('frontend/', 'assets/', 'packages/sproyt-ui/')
    if any((not p.startswith(known) and p not in POLICY | standalone_tools | RECOVERY_TOOLS)
           or p.endswith(('Cargo.toml', 'Cargo.lock')) for p in paths):
        return full_checks('build, dependencies, configuration or unclassified changes')

    backend_paths = {p for p in paths if p.startswith(BACKEND_PREFIXES)}
    if any(not p.startswith(BACKEND_DIRECTORIES) and p not in (BACKEND_FILES | PROFILE_ADDITIONS) for p in backend_paths):
        return full_checks('unclassified backend source')

    application_auth = bool(paths & AUTH_SOURCES or any(p.startswith(AUTH_PREFIXES) for p in paths))
    checks = {
        'backend': bool(backend_paths),
        'postgres': bool(backend_paths - RUST_ONLY or paths & OPERATOR_SQL),
        'codec': codec_tools or bool(paths & CODEC_SOURCES) or any(p.startswith('src/media_store/') for p in paths),
        'auth': auth_tools or application_auth,
        'operations': operations_tools or bool(paths & OPERATIONS_SOURCES) or any(p.startswith('src/operations/') for p in paths),
    }
    if application_auth:
        return result('full', 'application identity, session or access contract', **checks)
    shared = any(p in {'src/chat.rs', 'src/protocol.rs'} or (p.startswith(('src/domain/', 'crates/')) and p not in PROFILE_ADDITIONS)
                 or (p.startswith('src/web/') and p != 'src/web/imagegen.rs')
                 or p.startswith('assets/') for p in paths)
    if shared or paths & (POLICY | EXECUTION):
        return result('full', 'shared contract or mixed CI policy', **checks)

    frontend = [p for p in paths if p.startswith(('frontend/', 'packages/sproyt-ui/'))]
    if not frontend:
        return result('none', 'selected backend or recovery contracts', frontend=bool(backend_paths), **checks)
    changed_specs = {p for p in frontend if re.fullmatch(r'frontend/tests/[^/]+\.spec\.ts', p)}
    changed_tests = {Path(p).name for p in changed_specs}
    if any(not (ROOT / p).is_file() for p in frontend):
        return result('full', 'removed frontend contract', **checks)
    runtime = {p for p in frontend if not p.endswith('.test.ts')} - changed_specs
    if not runtime:
        return result('related' if changed_tests else 'none',
                      'changed browser contracts plus core smoke', changed_tests, **checks)
    covered, related = set(), set(changed_tests)
    for sources, tests in FEATURES:
        if runtime & sources:
            covered |= sources
            related |= tests
    layout = {p for p in runtime - covered
              if p.endswith('.css') and p.startswith(('frontend/src/ui/', 'packages/sproyt-ui/src/'))}
    if runtime == layout:
        return result('layout', 'CSS layout and cross-browser interaction contracts', changed_tests, **checks)
    imagegen = runtime & {'frontend/src/imagegen.ts', 'frontend/src/ui/react/preview-imagegen.tsx'}
    if runtime == imagegen:
        return result('imagegen', 'imagegen, media drafts and composer contracts', changed_tests, **checks)
    if runtime <= covered | layout | imagegen:
        if layout:
            related.update(SUITES['layout'])
        if imagegen:
            related.update(SUITES['imagegen'])
        return result('related', 'bounded feature contracts plus core smoke', sorted(related), **checks)
    return result('full', 'shared or unclassified frontend logic', **checks)


# Versioned image inputs. Unclassified files and changes to the selector
# invalidate both images. Values and the chart are promoted separately.
INPUTS_VERSION = 1
TARGETS = {
    'app': {'repository': 'sproyt', 'file': 'Dockerfile', 'target': 'runtime'},
    'worker': {'repository': 'media-worker', 'file': 'media-worker/Dockerfile', 'target': 'media-worker'},
}
BOTH = frozenset(TARGETS)
CONSUMER = 'crates/sproyt-media/src/preview.rs'
WORKER_INPUTS = {CONSUMER, 'tools/build-media-runtime.sh', 'media-worker/Dockerfile',
                 'media-worker/Cargo.toml', 'media-worker/Cargo.lock'}
APP_INPUTS = {'Cargo.toml', 'Cargo.lock', 'build.rs', 'Dockerfile', '.node-version'}
SELECTOR = POLICY | {'tools/delivery.py', 'tools/test-delivery.py', 'tools/deployed-images.py', 'tools/verify_components.py', 'tools/test-verify-components.py'}
SHARED_INPUTS = ('.cargo/', 'vendor/', 'crates/sproyt-media/')
APP_PREFIXES = ('frontend/', 'packages/sproyt-ui/', 'assets/', 'helm/sproyt/definitions/',
                'crates/sproyt-image-profiles/') + BACKEND_DIRECTORIES


def owners(path):
    if path in WORKER_INPUTS or path.startswith('media-worker/src/'):
        return {'worker'}
    if path in SELECTOR | AUTH_SOURCES or path.startswith(AUTH_PREFIXES + SHARED_INPUTS):
        return BOTH
    if path in APP_INPUTS | BACKEND_FILES | PROFILE_ADDITIONS or path.startswith(APP_PREFIXES):
        return {'app'}
    if (path.startswith(('docs/', 'helm/sproyt/', 'media-worker/tests/', '.agents/skills/sproyt-ui/'))
            or path in CODEC_TOOLS | OPERATIONS_TOOLS | HEART_DELIVERY | OPERATOR_SQL | RECOVERY_TOOLS
            or ('/' not in path and path.endswith('.md'))):
        return set()
    return BOTH


def delivery_scope(paths, force=False):
    paths = set(paths)
    shared = any(owners(path) == BOTH for path in paths)
    full = force or shared
    targets = BOTH if full else set().union(*(owners(path) for path in paths))
    worker_paths = {p for p in paths if owners(p) == {'worker'} or p.startswith('media-worker/tests/')}
    # Only the consumer feature contains the claim and publish implementation.
    # Its DB cross-check runs against the actual producer without shipping it.
    contracts = {'src/media_store.rs'} if CONSUMER in paths else set()
    checks = scope((paths - worker_paths) | contracts, full)
    if worker_paths:
        checks['codec'] = 'true'
        checks['reason'] = ('isolated media worker and codec' if paths == worker_paths and not full and not contracts
                            else checks['reason'] + ' plus media worker')
    # The producer is also a client of the preview queue. Run consumer
    # contracts on either side of that boundary without rebuilding its image.
    checks['worker'] = str(checks['codec'] == 'true' or any(p.startswith('migrations/') for p in paths)).lower()
    checks['delivery_matrix'] = {'include': [dict(component=k, **v) for k, v in TARGETS.items() if k in targets]}
    checks['deliver'] = str(bool(targets)).lower()
    return checks


def release_scope(baseline, force):
    # A change already delivered in one component is not a change in another.
    paths, broad = set(), force
    for component in TARGETS:
        changed, unsafe = change_range('workflow_dispatch', {}, '', baseline['parts'][component]['revision'], False)
        broad |= unsafe
        paths.update(p for p in changed if component in owners(p) or not owners(p))
    return sorted(paths), broad


def event_base(event_name, event, manual_base):
    if event_name == 'pull_request':
        return event.get('pull_request', {}).get('base', {}).get('sha', '')
    if event_name == 'push':
        return event.get('before', '')
    return manual_base if event_name == 'workflow_dispatch' else ''


def structural_risk(entries):
    if any(status in {'D', 'T'} for status, _ in entries):
        return True
    for status, path in entries:
        if status == 'M' or not path.startswith(BACKEND_PREFIXES) or path.endswith('.md'):
            continue
        if status != 'A' or path not in PROFILE_ADDITIONS:
            return True
    return False


def change_range(event_name, event, ref, manual_base, force_full):
    base = event_base(event_name, event, manual_base)
    if not re.fullmatch(r'[0-9a-f]{40}', base) or base == '0' * 40:
        return [], True
    try:
        # A release baseline must be an ancestor, covering every change since it.
        if subprocess.run(['git', 'merge-base', '--is-ancestor', base, 'HEAD'],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode:
            return [], True
        diff = subprocess.check_output(
            ['git', 'diff', '--name-status', '--no-renames', '-z', base, 'HEAD'])
        fields = diff.decode('utf-8').split('\0')
        if fields.pop() or len(fields) % 2:
            return [], True
        entries = list(zip(fields[::2], fields[1::2]))
        if any(status not in {'A', 'D', 'M', 'T'} or not path for status, path in entries):
            return [], True
        paths = [path for _, path in entries]
        return paths, force_full or ref.startswith('refs/tags/') or structural_risk(entries)
    except (OSError, subprocess.CalledProcessError, UnicodeError):
        return [], True


def recovery_reason(paths, event_name, force_recovery=False, base=''):
    if force_recovery:
        return 'explicit recovery-risk rehearsal requested'
    if event_name == 'schedule':
        return 'weekly recovery rehearsal'
    if set(paths) & RECOVERY_TOOLS:
        return 'backup/restore fixtures or post-restore cleanup changed'
    for path in paths:
        if path.startswith('migrations/') and path.endswith('.sql'):
            migration = ROOT / path
            if not migration.is_file():
                return 'migration removed; recovery compatibility must be checked'
            if re.search(r'^\s*--\s*ci-recovery:\s*required\b',
                         migration.read_text(encoding='utf-8'), re.MULTILINE):
                return 'migration declares a recovery risk'
    if '.github/workflows/ci.yml' in paths:
        # Only changes to the drill itself invalidate its evidence, not every CI edit.
        pattern = r'^  recovery-drill:\n.*?(?=^  [a-zA-Z][\w-]*:|\Z)'
        current = re.search(pattern, (ROOT / '.github/workflows/ci.yml').read_text(encoding='utf-8'),
                            re.MULTILINE | re.DOTALL)
        try:
            if not re.fullmatch(r'[0-9a-f]{40}', base):
                raise ValueError('no comparison revision for changed recovery workflow')
            previous = subprocess.check_output(['git', 'show', f'{base}:.github/workflows/ci.yml'],
                                               text=True, encoding='utf-8')
            before = re.search(pattern, previous, re.MULTILINE | re.DOTALL)
            if current is None or before is None or current.group() != before.group():
                return 'backup/restore job changed'
        except (OSError, subprocess.CalledProcessError, UnicodeError, ValueError):
            return 'changed recovery workflow could not be compared'
    return ''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--github-output')
    parser.add_argument('--summary')
    args = parser.parse_args()
    event_path = os.environ.get('GITHUB_EVENT_PATH')
    event = json.loads(Path(event_path).read_text(encoding='utf-8')) if event_path else {}
    event_name = os.environ.get('GITHUB_EVENT_NAME', '')
    force = os.environ.get('CI_FORCE_FULL', '').lower() == 'true'
    publishing = event_name == 'workflow_dispatch' and os.environ.get('CI_PUBLISH') == 'true'
    baseline = None
    if publishing and os.environ.get('CI_DELIVERY_BASELINE'):
        baseline = delivery.validate(json.loads(os.environ['CI_DELIVERY_BASELINE']))
        paths, full = release_scope(baseline, force)
    else:
        paths, full = change_range(event_name, event, os.environ.get('GITHUB_REF', ''),
                                   '' if publishing else os.environ.get('CI_BASE_REVISION', ''), force)
    selected = delivery_scope(paths, full)
    if baseline and not all(subprocess.run(['git', 'merge-base', '--is-ancestor',
            baseline['parts'][name]['revision'], 'HEAD'], stderr=subprocess.DEVNULL).returncode == 0
            for name in TARGETS):
        # History unavailable or rewritten. Build both for diagnosis, but these
        # results cannot be promoted against a stale or unrelated baseline.
        baseline = None
    if os.environ.get('CI_SELECTION_FILE'):
        plan = {'version': INPUTS_VERSION, 'baseline': baseline,
                'revision': os.environ['GITHUB_SHA'],
                'selected': [row['component'] for row in selected['delivery_matrix']['include']]}
        Path(os.environ['CI_SELECTION_FILE']).write_text(json.dumps(plan), encoding='utf-8')
    recovery = recovery_reason(paths, event_name,
                               os.environ.get('CI_FORCE_RECOVERY', '').lower() == 'true',
                               baseline['parts']['app']['revision'] if baseline else
                               event_base(event_name, event, os.environ.get('CI_BASE_REVISION', '')))
    selected['recovery'] = str(bool(recovery)).lower()
    selected['recovery_reason'] = recovery or 'no recovery trigger; review risk outside automatic path selection'
    print(json.dumps({**selected, 'changed_files': len(paths)}))
    if args.github_output:
        with open(args.github_output, 'a', encoding='utf-8') as output:
            for key in ('browser', 'frontend', 'worker', 'deliver', *CHECK_FLAGS):
                output.write(f'{key}={selected[key]}\n')
            output.write('delivery_matrix=' + json.dumps(selected['delivery_matrix'], separators=(',', ':')) + '\n')
            output.write('browser_matrix=' + json.dumps(selected['browser_matrix'], separators=(',', ':')) + '\n')
    if args.summary:
        with open(args.summary, 'a', encoding='utf-8') as summary:
            summary.write(f"### Selected release checks\n\nBrowser: **{selected['browser']}**; "
                          f"Rust: **{selected['backend']}**; PostgreSQL: **{selected['postgres']}**; "
                          f"backup/restore: **{selected['recovery']}**; codec: **{selected['codec']}**; "
                          f"auth: **{selected['auth']}**; operations: **{selected['operations']}**. "
                          f"{selected['reason']}. Browser jobs: **{len(selected['browser_matrix']['include'])}**.\n\n"
                          f"Recovery decision: {selected['recovery_reason']}.\n")
            built = {row['component'] for row in selected['delivery_matrix']['include']}
            for component in TARGETS:
                action = 'build' if component in built else 'no changed inputs'
                if baseline:
                    pin = baseline['parts'][component]
                    action += f" (base {pin['revision']}, {pin['digest']})"
                summary.write(f"- {component}: {action} (map v{INPUTS_VERSION})\n")
            summary.write("\n<details><summary>Changed inputs and selection rules</summary>\n\n")
            for path in sorted(paths)[:100]:
                rule = 'reviewed profile module' if path in PROFILE_ADDITIONS else delivery_scope([path])['reason']
                safe_path = html.escape(json.dumps(path, ensure_ascii=True))
                summary.write(f"- <code>{safe_path}</code> — {rule}\n")
            summary.write("\n</details>\n")


if __name__ == '__main__':
    main()
