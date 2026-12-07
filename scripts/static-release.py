#!/usr/bin/env python3
"""Explicit static code releases for texasrepublicansunited.com."""
import fcntl, grp, hashlib, json, os, shutil, subprocess, sys, time, urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASE = Path('/var/www/tru')
SITE_URL = 'https://texasrepublicansunited.com'


def run(*args):
    return subprocess.check_output(args, cwd=ROOT, text=True).strip()


def stamp(directory, sha):
    files = {
        str(p.relative_to(directory)): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in sorted(directory.rglob('*'))
        if p.is_file() and p.name != 'release.json'
    }
    (directory / 'release.json').write_text(json.dumps({'sha': sha, 'files': files}, sort_keys=True) + '\n')


def verify(directory, sha=None):
    manifest = json.loads((directory / 'release.json').read_text())
    if sha and manifest['sha'] != sha:
        raise RuntimeError('Built release SHA does not match reviewed merged SHA')
    for file, digest in manifest['files'].items():
        p = directory / file
        if p.is_symlink() or not p.resolve().is_relative_to(directory.resolve()) or hashlib.sha256(p.read_bytes()).hexdigest() != digest:
            raise RuntimeError('Release checksum failed: ' + file)
    if not (directory / 'index.html').is_file():
        raise RuntimeError('Release lacks homepage')
    return manifest['sha']


def swap(base, target):
    pending = base / 'current.pending'
    if pending.is_symlink():
        pending.unlink()
    pending.symlink_to(target)
    pending.replace(base / 'current')


def main():
    command = sys.argv[1]
    if command == 'stamp':
        dirty = run('git', 'status', '--porcelain', '--untracked-files=all')
        stamp(ROOT / 'dist', run('git', 'rev-parse', 'HEAD') + ('-dirty' if dirty else ''))
        return
    if run('git', 'status', '--porcelain', '--untracked-files=all'):
        raise RuntimeError('Deploy requires a clean committed checkout')
    run('git', 'fetch', 'origin', 'main')
    sha = os.environ.get('RELEASE_SHA', '')
    if len(sha) != 40 or sha != run('git', 'rev-parse', 'HEAD') or sha != run('git', 'rev-parse', 'origin/main'):
        raise RuntimeError('Set RELEASE_SHA to the reviewed merged origin/main SHA; checkout must match')
    if not (BASE / 'releases').is_dir():
        raise RuntimeError('Operator must provision /var/www/tru/releases as tru:www-data first')
    with (BASE / '.deploy.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        releases = (BASE / 'releases').resolve()
        verified = BASE / '.verified'
        verified.mkdir(mode=0o700, exist_ok=True)
        old = (BASE / 'current').resolve() if (BASE / 'current').is_symlink() else None

        def eligible(path):
            marker = verified / path.name
            try:
                return not path.is_symlink() and marker.is_file() and marker.read_text() == verify(path)
            except (OSError, ValueError, KeyError, RuntimeError):
                return False

        target = None
        fresh = command != 'prod-rollback'
        try:
            if not fresh:
                candidates = [p for p in releases.iterdir() if p.is_dir() and p != old and eligible(p)]
                if not candidates:
                    raise RuntimeError('No previous verified release')
                target = max(candidates, key=lambda p: (verified / p.name).stat().st_mtime_ns)
                release_sha = verify(target)
            else:
                if command == 'prod':
                    subprocess.run(['./deploy.sh', 'build'], cwd=ROOT, check=True)
                release_sha = verify(ROOT / 'dist', sha)
                target = releases / f'{time.time_ns()}-{sha[:12]}'
                shutil.copytree(ROOT / 'dist', target)
                group = grp.getgrnam('www-data').gr_gid
                for p in [target, *target.rglob('*')]:
                    if p.is_symlink():
                        raise RuntimeError('Unexpected symlink in static release')
                    os.chown(p, -1, group)
                    p.chmod(0o750 if p.is_dir() else 0o640)
                verify(target, sha)
            swap(BASE, target)
            with urllib.request.urlopen(f'{SITE_URL}/release.json?verify={time.time_ns()}', timeout=15) as response:
                if json.load(response)['sha'] != release_sha:
                    raise RuntimeError('Public release SHA mismatch')
            with urllib.request.urlopen(f'{SITE_URL}/', timeout=15) as response:
                if response.status != 200:
                    raise RuntimeError('Public homepage failed')
            (verified / target.name).write_text(release_sha)
        except BaseException:
            if target and (BASE / 'current').is_symlink() and (BASE / 'current').resolve() == target:
                if old:
                    swap(BASE, old)
                else:
                    (BASE / 'current').unlink()
            if target:
                (verified / target.name).unlink(missing_ok=True)
                if fresh and target.exists():
                    shutil.rmtree(target)
            raise
        previous = old if old and old != target and eligible(old) else None
        if previous is None:
            candidates = [p for p in releases.iterdir() if p.is_dir() and p != target and eligible(p)]
            previous = max(candidates, key=lambda p: (verified / p.name).stat().st_mtime_ns, default=None)
        for p in releases.iterdir():
            if p.is_dir() and p not in (target, previous):
                shutil.rmtree(p)
                (verified / p.name).unlink(missing_ok=True)
        print('Verified static release ' + release_sha)


if __name__ == '__main__':
    main()
