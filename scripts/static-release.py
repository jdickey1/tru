#!/usr/bin/env python3
"""Explicit static code releases for texasrepublicansunited.com."""
import fcntl, grp, hashlib, json, os, shutil, subprocess, sys, time, urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASE = Path('/var/www/tru')
SITE_URL = 'https://texasrepublicansunited.com'
VALID_COMMANDS = {'stamp', 'prod', 'prod-swap', 'prod-rollback'}


def run(*args):
    return subprocess.check_output(args, cwd=ROOT, text=True).strip()


def reject_symlinks(directory):
    for p in directory.rglob('*'):
        if p.is_symlink():
            raise RuntimeError('Unexpected symlink in static tree: ' + str(p.relative_to(directory)))


def stamp(directory, sha):
    reject_symlinks(directory)
    files = {
        str(p.relative_to(directory)): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in sorted(directory.rglob('*'))
        if p.is_file() and p.name != 'release.json'
    }
    (directory / 'release.json').write_text(json.dumps({'sha': sha, 'files': files}, sort_keys=True) + '\n')


def verify(directory, sha=None):
    root_resolved = directory.resolve()
    manifest = json.loads((directory / 'release.json').read_text())
    if sha and manifest['sha'] != sha:
        raise RuntimeError('Built release SHA does not match reviewed merged SHA')
    actual_files = set()
    for p in sorted(directory.rglob('*')):
        if p.is_symlink():
            raise RuntimeError('Unexpected symlink in static release: ' + str(p.relative_to(directory)))
        if p.is_file() and p.name != 'release.json':
            actual_files.add(str(p.relative_to(directory)))
    expected_files = set(manifest['files'].keys())
    if actual_files != expected_files:
        extra = sorted(actual_files - expected_files)
        missing = sorted(expected_files - actual_files)
        raise RuntimeError(f'Release manifest mismatch (extra={extra}, missing={missing})')
    for file, digest in manifest['files'].items():
        p = directory / file
        if p.is_symlink() or not p.resolve().is_relative_to(root_resolved) or hashlib.sha256(p.read_bytes()).hexdigest() != digest:
            raise RuntimeError('Release checksum failed: ' + file)
    if not (directory / 'index.html').is_file():
        raise RuntimeError('Release lacks homepage')
    return manifest['sha']


def swap(base, target):
    pending = base / 'current.pending'
    pending.unlink(missing_ok=True)
    pending.symlink_to(target)
    pending.replace(base / 'current')


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in VALID_COMMANDS:
        raise RuntimeError('Usage: static-release.py stamp|prod|prod-swap|prod-rollback')
    command = sys.argv[1]
    if command == 'stamp':
        dirty = run('git', 'status', '--porcelain', '--untracked-files=all')
        stamp(ROOT / 'dist', run('git', 'rev-parse', 'HEAD') + ('-dirty' if dirty else ''))
        return

    fresh = command != 'prod-rollback'
    sha = None
    if fresh:
        if run('git', 'status', '--porcelain', '--untracked-files=all'):
            raise RuntimeError('Deploy requires a clean committed checkout')
        run('git', 'fetch', 'origin', 'main')
        sha = os.environ.get('RELEASE_SHA', '')
        if len(sha) != 40 or sha != run('git', 'rev-parse', 'HEAD') or sha != run('git', 'rev-parse', 'origin/main'):
            raise RuntimeError('Set RELEASE_SHA to the reviewed merged origin/main SHA; checkout must match')

    if not (BASE / 'releases').is_dir():
        raise RuntimeError('Operator must provision /var/www/tru/releases as tru:www-data (mode 2750) first')
    current_path = BASE / 'current'
    if current_path.exists() and not current_path.is_symlink():
        raise RuntimeError(f'{current_path} exists and is not a symlink; stage bootstrap under releases/ and symlink current')

    with (BASE / '.deploy.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        releases = (BASE / 'releases').resolve()
        verified = BASE / '.verified'
        verified.mkdir(mode=0o700, exist_ok=True)
        old = current_path.resolve() if current_path.is_symlink() else None

        def eligible(path):
            marker = verified / path.name
            try:
                return not path.is_symlink() and marker.is_file() and marker.read_text() == verify(path)
            except (OSError, ValueError, KeyError, RuntimeError):
                return False

        target = None
        try:
            if not fresh:
                candidates = [p for p in releases.iterdir() if p.is_dir() and not p.is_symlink() and p != old and eligible(p)]
                if not candidates:
                    raise RuntimeError('No previous verified release')
                target = max(candidates, key=lambda p: (verified / p.name).stat().st_mtime_ns)
                release_sha = verify(target)
            else:
                if command == 'prod':
                    subprocess.run(['./deploy.sh', 'build'], cwd=ROOT, check=True)
                release_sha = verify(ROOT / 'dist', sha)
                target = releases / f'{time.time_ns()}-{sha[:12]}'
                shutil.copytree(ROOT / 'dist', target, symlinks=True)
                group = grp.getgrnam('www-data').gr_gid
                for p in [target, *target.rglob('*')]:
                    if p.is_symlink():
                        raise RuntimeError('Unexpected symlink in static release')
                    if p.stat().st_gid != group:
                        os.chown(p, -1, group)
                    if p.stat().st_gid != group:
                        raise RuntimeError('Release group must be www-data (provision releases/ with setgid 2750)')
                    p.chmod(0o750 if p.is_dir() else 0o640)
                verify(target, sha)
            swap(BASE, target)
            with urllib.request.urlopen(f'{SITE_URL}/release.json?verify={time.time_ns()}', timeout=15) as response:
                if json.load(response)['sha'] != release_sha:
                    raise RuntimeError('Public release SHA mismatch')
            with urllib.request.urlopen(f'{SITE_URL}/', timeout=15) as response:
                if response.read() != (target / 'index.html').read_bytes():
                    raise RuntimeError('Public homepage body mismatch')
            if fresh:
                (verified / target.name).write_text(release_sha)
        except BaseException:
            if target and current_path.is_symlink() and current_path.resolve() == target:
                if old:
                    swap(BASE, old)
                else:
                    current_path.unlink()
            if target and fresh:
                (verified / target.name).unlink(missing_ok=True)
                if target.exists():
                    shutil.rmtree(target)
            raise
        previous = old if old and old != target and eligible(old) else None
        if previous is None:
            candidates = [p for p in releases.iterdir() if p.is_dir() and not p.is_symlink() and p != target and eligible(p)]
            previous = max(candidates, key=lambda p: (verified / p.name).stat().st_mtime_ns, default=None)
        for p in releases.iterdir():
            if p.is_symlink():
                p.unlink()
            elif p.is_dir() and p not in (target, previous):
                shutil.rmtree(p)
                (verified / p.name).unlink(missing_ok=True)
        print('Verified static release ' + release_sha)


if __name__ == '__main__':
    main()
