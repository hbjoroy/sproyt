"""Exercise the same strict inventory checks before and after a promotion."""
import hashlib
import unittest

from verify_components import verify

HEAD = 'a'*40
CHART = 'b'*40


class LiveInventory(unittest.TestCase):
    def setUp(self):
        self.ns = 'sproyt'
        self.state = dict(version=1, environment=self.ns, gitops=HEAD,
                          catalog=hashlib.sha256(b'{}').hexdigest(), parts={
            'chart':dict(revision=CHART), 'migration':dict(schema=86, digest='m'),
            'app':dict(revision='r', digest='a', contract={'schema':86}),
            'worker':dict(digest='w', contract={'schema':86}), 'heart':dict(digest='h')})
        self.public = {'revision':'r', 'image_profiles':dict(mounted=True,reader='imagegen-profile/v1',version='v')}
        self.resources = {}
        self.deployments, self.pods = [], []
        for role, suffix, image in [('sproyt','','sproyt@a'),('sproyt-media-worker','-media-worker','media-worker@w'),
                                    ('heart','-heart','heart@h')]:
            full = 'oci.bjoroy.me/sproyt/'+image
            self.deployments.append(dict(metadata=dict(name='sproyt-sproyt'+suffix,generation=1),
                spec=dict(replicas=1, strategy={'type':'Recreate'}, template=dict(spec=dict(containers=[dict(image=full)]))),
                status=dict(observedGeneration=1,updatedReplicas=1,availableReplicas=1)))
            self.pods.append(dict(metadata=dict(name=role,labels={'app.kubernetes.io/name':role}),
                             status=dict(containerStatuses=[dict(imageID=full, ready=True)])))
        self.resources['pods',] = dict(items=self.pods)
        self.resources['deployments',] = dict(items=self.deployments)
        self.resources['jobs',] = dict(items=[])
        self.resources['configmap','sproyt-image-profiles'] = dict(data={'profiles.json':'{}'})
        self.resources['application',self.ns] = dict(status=dict(health=dict(status='Healthy'),
            sync=dict(status='Synced',revisions=[HEAD,HEAD,CHART]),
            operationState=dict(phase='Succeeded',syncResult=dict(resources=[
                dict(kind='Job',name='sproyt-sproyt-migrate-1',hookPhase='Succeeded')]))))
        self.resources['application',self.ns+'-image-profiles'] = dict(status=dict(
            health=dict(status='Healthy'),sync=dict(status='Synced',revision=HEAD)))

    def check(self, schema=86, reader='v'):
        verify(self.state,self.public,self.ns,HEAD,CHART,lambda ns,*key:self.resources[key],
               lambda pod:self.public,lambda catalog:reader,lambda:schema)

    def test_observed_digests_including_unchanged_images(self):
        self.check()
        for pod in self.pods:
            item, = pod['status']['containerStatuses']
            expected, item['imageID'] = item['imageID'], 'other'
            with self.assertRaises(ValueError):
                self.check()
            item['imageID'] = expected
        self.deployments[1]['spec']['strategy']['type'] = 'RollingUpdate'
        with self.assertRaises(ValueError):
            self.check()

    def test_schema_catalog_and_revision(self):
        with self.assertRaises(ValueError):
            self.check(schema=85)
        with self.assertRaises(ValueError):
            self.check(reader='wrong')
        self.resources['application',self.ns]['status']['sync']['revisions'][1] = 'other'
        with self.assertRaises(ValueError):
            self.check()


if __name__ == '__main__':
    unittest.main()
