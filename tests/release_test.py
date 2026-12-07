#!/usr/bin/env python3
import importlib.util, json, os, tempfile, unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('static_release', ROOT / 'scripts' / 'static-release.py')
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


class TruStaticReleaseTest(unittest.TestCase):
    def test_swap_and_rollback(self):
        sha1, sha2 = 'a' * 40, 'b' * 40
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / 'www'
            (base / 'releases').mkdir(parents=True)
            dist = Path(tmp) / 'dist'
            dist.mkdir()
            (dist / 'index.html').write_text('<h1>TRU</h1>', encoding='utf-8')
            MOD.stamp(dist, sha1)

            class FakeResp:
                def __init__(self, body, status=200):
                    self._body, self.status = body.encode('utf-8'), status
                def read(self): return self._body
                def __enter__(self): return self
                def __exit__(self, *a): return False

            def fake_open(url, timeout=15):
                if 'release.json' in url:
                    return FakeResp((base / 'current' / 'release.json').read_text())
                return FakeResp('<h1>TRU</h1>', 200)

            with (
                mock.patch.object(MOD, 'BASE', base),
                mock.patch.object(MOD, 'ROOT', Path(tmp)),
                mock.patch.object(MOD, 'run', side_effect=lambda *a: '' if a[1] == 'status' else sha1),
                mock.patch.object(MOD.os, 'chown'),
                mock.patch.object(MOD.grp, 'getgrnam', return_value=mock.Mock(gr_gid=33)),
                mock.patch.object(MOD.urllib.request, 'urlopen', side_effect=fake_open),
                mock.patch.dict(os.environ, {'RELEASE_SHA': sha1}),
                mock.patch.object(MOD.sys, 'argv', ['static-release.py', 'prod-swap']),
            ):
                MOD.main()
            r1 = (base / 'current').resolve()

            (dist / 'index.html').write_text('<h1>TRU v2</h1>', encoding='utf-8')
            MOD.stamp(dist, sha2)
            with (
                mock.patch.object(MOD, 'BASE', base),
                mock.patch.object(MOD, 'ROOT', Path(tmp)),
                mock.patch.object(MOD, 'run', side_effect=lambda *a: '' if a[1] == 'status' else sha2),
                mock.patch.object(MOD.os, 'chown'),
                mock.patch.object(MOD.grp, 'getgrnam', return_value=mock.Mock(gr_gid=33)),
                mock.patch.object(MOD.urllib.request, 'urlopen', side_effect=fake_open),
                mock.patch.dict(os.environ, {'RELEASE_SHA': sha2}),
                mock.patch.object(MOD.sys, 'argv', ['static-release.py', 'prod-swap']),
            ):
                MOD.main()
            r2 = (base / 'current').resolve()
            self.assertNotEqual(r1, r2)

            with (
                mock.patch.object(MOD, 'BASE', base),
                mock.patch.object(MOD, 'ROOT', Path(tmp)),
                mock.patch.object(MOD, 'run', side_effect=lambda *a: '' if a[1] == 'status' else sha2),
                mock.patch.object(MOD.urllib.request, 'urlopen', side_effect=fake_open),
                mock.patch.dict(os.environ, {'RELEASE_SHA': sha2}),
                mock.patch.object(MOD.sys, 'argv', ['static-release.py', 'prod-rollback']),
            ):
                MOD.main()
            self.assertEqual((base / 'current').resolve(), r1)


if __name__ == '__main__':
    unittest.main()
