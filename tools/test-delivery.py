"""Regression coverage for per-component source ranges and publication proofs."""
import importlib.util
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch
import delivery

spec = importlib.util.spec_from_file_location('scope', Path(__file__).with_name('ci-scope.py'))
ci = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ci)

SHA = 'a' * 40
DIGEST = 'sha256:' + 'b' * 64


def baseline():
    return dict(version=1, environment='sproyt-canary', gitops='e' * 40, inventory='f'*64, schema=87, parts={
        name: dict(revision=str(index) * 40, digest=DIGEST, contract=delivery.CONTRACT, schema=87, evidence='prior')
        for index, name in enumerate(('app', 'worker'), 2)})


def components(checks):
    return [row['component'] for row in checks['delivery_matrix']['include']]


class Selection(unittest.TestCase):
    def test_replay_both_real_codec_patches(self):
        for commit in ('8a672987a70ada2dd5ba5413e3a84ae1b7351d89',
                       '37e23c1fa34231215ae1aebadaeeacd9fea14508'):
            paths = subprocess.check_output(['git', 'diff', '--name-only', '--no-renames', commit+'^', commit],
                                            text=True).splitlines()
            self.assertEqual(paths, ['tools/build-media-runtime.sh'])
            checks = ci.delivery_scope(paths)
            self.assertEqual(components(checks), ['worker'])
            self.assertEqual(checks['browser'], 'none')
            self.assertTrue(all(checks[x] == 'false' for x in ('frontend','backend','postgres','operations')))
            self.assertEqual(checks['worker'], 'true')
            self.assertEqual(checks['codec'], 'true')

    def test_inputs(self):
        for path in (*ci.WORKER_INPUTS, 'media-worker/src/main.rs'):
            self.assertEqual(components(ci.delivery_scope([path])), ['worker'], path)
        for path in (*ci.APP_INPUTS, 'src/imagegen.rs', 'frontend/package-lock.json', 'helm/sproyt/definitions/foo'):
            self.assertEqual(components(ci.delivery_scope([path])), ['app'], path)
        for path in ('unclassified', 'src/auth.rs', 'vendor/sqlx-sqlite/Cargo.toml', '.dockerignore',
                     'tools/ci-scope.py', 'crates/sproyt-media/src/lib.rs'):
            checks = ci.delivery_scope([path])
            self.assertEqual(components(checks), ['app', 'worker'], path)
            self.assertEqual(checks['browser'], 'full')
        self.assertEqual(ci.delivery_scope([ci.CONSUMER])['postgres'], 'true')
        self.assertEqual(ci.delivery_scope([ci.CONSUMER])['browser'], 'none')
        self.assertTrue(ci.structural_risk([('D', 'media-worker/src/main.rs')]))
        self.assertEqual(components(ci.delivery_scope(['helm/sproyt/values.yaml'])), [])
        self.assertEqual(components(ci.delivery_scope([], True)), ['app', 'worker'])
        self.assertEqual(ci.delivery_scope(['src/media_store.rs'])['worker'], 'true')
        self.assertEqual(ci.delivery_scope(['media-worker/tests/queue.rs'])['worker'], 'true')

    def test_each_pin_has_its_own_range(self):
        with patch.object(ci, 'change_range', side_effect=[
            (['src/imagegen.rs', 'tools/build-media-runtime.sh'], False), ([], False)]) as diff:
            paths, full = ci.release_scope(baseline(), False)
        self.assertEqual([call.args[3] for call in diff.call_args_list], ['2'*40, '3'*40])
        self.assertEqual(components(ci.delivery_scope(paths, full)), ['app'])
        with patch.object(ci, 'change_range', side_effect=[([], False), (['src/imagegen.rs', 'media-worker/Cargo.lock'], False)]):
            paths, full = ci.release_scope(baseline(), False)
        self.assertEqual(components(ci.delivery_scope(paths, full)), ['worker'])
        with patch.object(ci, 'change_range', side_effect=[([], True), ([], False)]):
            paths, full = ci.release_scope(baseline(), False)
        self.assertEqual(components(ci.delivery_scope(paths, full)), ['app', 'worker'])

    def test_evidence(self):
        plan = dict(version=1, baseline=baseline(), revision=SHA, selected=['worker'])
        result = dict(image='oci.bjoroy.me/sproyt/media-worker:'+SHA, revision=SHA,
                      workflow_run='https://github.com/hbjoroy/sproyt/actions/runs/123',
                      scan='passed', sbom=DIGEST, image_id=DIGEST, registry_config=DIGEST,
                      digest='sha256:'+'c'*64)
        joined = delivery.assemble(plan, {'worker':result}, SHA, '123')
        for part in ('app',):
            self.assertEqual(joined['parts'][part], plan['baseline']['parts'][part])
        self.assertEqual(joined['parts']['worker']['digest'], result['digest'])
        for bad in ({}, {'app':result}, {'worker':result,'app':result},
                    *({'worker':dict(result, **{key:'bad'})} for key in result)):
            with self.assertRaises(ValueError):
                delivery.assemble(plan, bad, SHA, '123')
        for bad in (None, {**baseline(), 'gitops':'bad'}):
            with self.assertRaises(ValueError):
                delivery.assemble(dict(plan, baseline=bad), {'worker':result}, SHA, '123')


if __name__ == '__main__':
    unittest.main()
