#!/usr/bin/env python3
import importlib.util
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('static_release', ROOT / 'scripts' / 'static-release.py')
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


class FakeResp:
    def __init__(self, body, status=200):
        self._body = body if isinstance(body, bytes) else body.encode('utf-8')
        self.status = status
    def read(self): return self._body
    def __enter__(self): return self
    def __exit__(self, *a): return False


def make_fake_open(base):
    def fake_open(url, timeout=15):
        if 'release.json' in url:
            return FakeResp((base / 'current' / 'release.json').read_bytes())
        return FakeResp((base / 'current' / 'index.html').read_bytes())
    return fake_open


class TruStaticReleaseTest(unittest.TestCase):
    def test_verify_rejects_unlisted_file_tamper_and_symlink(self):
        sha = 'a' * 40
        with tempfile.TemporaryDirectory() as tmp:
            dist = Path(tmp) / 'dist'
            dist.mkdir()
            (dist / 'index.html').write_text('<h1>TRU</h1>', encoding='utf-8')
            MOD.stamp(dist, sha)
            self.assertEqual(MOD.verify(dist, sha), sha)

            extra = dist / 'extra.txt'
            extra.write_text('x', encoding='utf-8')
            with self.assertRaisesRegex(RuntimeError, 'manifest mismatch'):
                MOD.verify(dist, sha)
            extra.unlink()

            sym = dist / 'link.txt'
            sym.symlink_to(dist / 'index.html')
            with self.assertRaisesRegex(RuntimeError, 'symlink'):
                MOD.verify(dist, sha)
            sym.unlink()

            (dist / 'index.html').write_text('<h1>Tampered</h1>', encoding='utf-8')
            with self.assertRaisesRegex(RuntimeError, 'checksum'):
                MOD.verify(dist, sha)

    def test_swap_pruning_rollback_and_failure_recovery(self):
        sha1, sha2, sha3 = 'a' * 40, 'b' * 40, 'c' * 40
        gid = os.getgid()
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / 'www'
            (base / 'releases').mkdir(parents=True)
            dist = Path(tmp) / 'dist'
            dist.mkdir()
            fake_open = make_fake_open(base)

            def deploy(sha, html):
                (dist / 'index.html').write_text(html, encoding='utf-8')
                MOD.stamp(dist, sha)
                with (
                    mock.patch.object(MOD, 'BASE', base),
                    mock.patch.object(MOD, 'ROOT', Path(tmp)),
                    mock.patch.object(MOD, 'run', side_effect=lambda *a: '' if a[1] == 'status' else sha),
                    mock.patch.object(MOD.grp, 'getgrnam', return_value=mock.Mock(gr_gid=gid)),
                    mock.patch.object(MOD.urllib.request, 'urlopen', side_effect=fake_open),
                    mock.patch.dict(os.environ, {'RELEASE_SHA': sha}),
                    mock.patch.object(MOD.sys, 'argv', ['static-release.py', 'prod-swap']),
                ):
                    MOD.main()
                return (base / 'current').resolve()

            r1 = deploy(sha1, '<h1>TRU v1</h1>')
            r2 = deploy(sha2, '<h1>TRU v2</h1>')
            r3 = deploy(sha3, '<h1>TRU v3</h1>')
            self.assertEqual(sorted(p.name for p in (base / 'releases').iterdir()), sorted([r2.name, r3.name]))
            self.assertFalse(r1.exists())

            # Transient rollback probe failure must keep r2 eligible and not require git/RELEASE_SHA
            with (
                mock.patch.object(MOD, 'BASE', base),
                mock.patch.object(MOD, 'run', side_effect=AssertionError('rollback must not call git')),
                mock.patch.object(MOD.urllib.request, 'urlopen', side_effect=OSError('blip')),
                mock.patch.dict(os.environ, {}, clear=True),
                mock.patch.object(MOD.sys, 'argv', ['static-release.py', 'prod-rollback']),
            ):
                with self.assertRaises(OSError):
                    MOD.main()
            self.assertEqual((base / 'current').resolve(), r3)
            self.assertTrue((base / '.verified' / r2.name).is_file())

            # Retry offline rollback succeeds
            with (
                mock.patch.object(MOD, 'BASE', base),
                mock.patch.object(MOD, 'run', side_effect=AssertionError('rollback must not call git')),
                mock.patch.object(MOD.urllib.request, 'urlopen', side_effect=fake_open),
                mock.patch.dict(os.environ, {}, clear=True),
                mock.patch.object(MOD.sys, 'argv', ['static-release.py', 'prod-rollback']),
            ):
                MOD.main()
            self.assertEqual((base / 'current').resolve(), r2)


if __name__ == '__main__':
    unittest.main()
