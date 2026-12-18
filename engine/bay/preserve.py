"""Keeps the inputs and the costly results of the San Francisco work in the owner's private cloud backup (#1867).

    python3 engine/bay/preserve.py save [SET ...]        # copy what is new or changed, then check every file by its hash
    python3 engine/bay/preserve.py status [SET ...]      # what is not saved yet; changes nothing
    python3 engine/bay/preserve.py restore SET [FOLDER]  # bring a set, or one folder of it, back; local files are kept

Only the standard library and rclone. The remote is $VW_BACKUP_REMOTE or the line in ~/.village/backup-remote. A machine
with neither has no backup access. Nothing is ever deleted from the backup: a file that changed is moved to
sf-city/replaced/<time>/<set>/ first. Add a line to SETS when a step starts writing somewhere new."""
import argparse
import datetime
import fcntl
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

HOME = Path.home()
BAY = Path(os.environ.get('VILLAGE_BAY_ROOT', HOME / '.village/engine/bay'))
MAPILLARY = 'Mapillary contributors, CC BY-SA 4.0. Credit them, and keep every copy private.'
# Never uploaded, whatever the set.
SECRETS = ['keys/**', '*.token', '.env*', '.netrc', 'rclone.conf']
JUNK = ['__pycache__/**', '*.part', '*.lock', 'node_modules/**']

# local folder, its folder under sf-city/, what it is, its licence. `only` keeps just those paths, `skip` leaves some out.
# `cities` leaves out built copies of the game, wherever agents put them: they can be made again. The scripts and results
# beside them cannot. `most` is the GB a set that agents write to may reach. Beyond it nothing is copied until someone has looked: on its first
# day recon-work went from 1.3 to 68 GB, nearly all of it built cities that can be made again.
SETS = {
    'recon': dict(local=BAY / 'recon-1867', remote='recon-1867', skip=['/venv/**', '/venv-torch/**'], most=60, licence=MAPILLARY,
                  what='Street reconstruction by area: full-size photographs, every lidar return, solved cameras, fronts, parses, labels'),
    'colab': dict(local=BAY / 'colab-1867', remote='colab-1867', licence=MAPILLARY,
                  what='Colab benchmark bundles, inputs and outputs'),
    'panoramas': dict(local=BAY / 'prestage-1867/dense-360', remote='mapillary-dense', licence=MAPILLARY,
                      what='29,177 solved panoramas 22 m apart across the city, as 2048 px copies'),
    'planar': dict(local=BAY / 'prestage-1867/planar-fallback', remote='mapillary-planar-fallback', licence=MAPILLARY,
                   only=['/*.tar', '/*.manifest.json', '/*.sha256'],
                   what='Solved flat photographs where no panorama exists, one tar a square'),
    'coverage': dict(local=BAY / 'prestage-1867/coverage-z14', remote='mapillary-coverage', licence=MAPILLARY,
                     what='Where Mapillary has photographs, as its map tiles'),
    'fetchers': dict(local=BAY / 'prestage-1867', remote='mapillary-tools', only=['/*.py', '/*.log', '/*.json', '/*.md'],
                     licence='ours', what='The programs that fetched the photographs, and their logs'),
    'inputs': dict(local=BAY / 'sf-450-city/inputs', remote='inputs', licence='see .agents/skills/bay-sources',
                   what='Lidar grids, elevation, aerial photographs, city records and streets for all 155 squares'),
    'models': dict(local=HOME / '.cache/huggingface/hub', remote='models', only=['/models--*/snapshots/**'], links=True,
                   licence="each model's own", what='Open model weights as used, by revision. Load one from its snapshot folder'),
    'recon-work': dict(local=HOME / '.cache/vw-1867', remote='recon-1867-work', cities=True, most=20,
                       licence=MAPILLARY,
                       what='Scripts, notes and measurements behind the reconstruction, with the game photographed from real cameras'),
    'recon-judging': dict(local=HOME / '.cache/vw-1867-judging', remote='recon-1867-judging', cities=True, most=5,
                          licence=MAPILLARY,
                          what='Blind judging sittings of the reconstructed street: the pictures shown, the grades and the entrance audit'),
    'recon-trained': dict(local=HOME / '.cache/vw-1867-staging/trainhere', remote='recon-1867-trained', most=5,
                          skip=['/hf/**', '/store/**'], licence=MAPILLARY,
                          what='Heads trained on this PC, their saved training states and the reading checks against Colab'),
    'recon-curve': dict(local=HOME / '.cache/vw-1867-staging/carry', remote='recon-1867-curve', most=15, licence=MAPILLARY,
                        skip=['/curve/store/**', '/curve/resumetest/**'],
                        what='The carry-over and label-curve runs: reader features by wall, checkpoints and trained weights'),
}


def backup_remote():
    name = os.environ.get('VW_BACKUP_REMOTE')
    if not name:
        try:
            name = (HOME / '.village/backup-remote').read_text().strip()
        except FileNotFoundError:
            name = None
    if not name:
        sys.exit('No backup remote on this machine (set VW_BACKUP_REMOTE or ~/.village/backup-remote). Nothing done.')
    return (name if name.endswith((':', '/')) else name + '/') + 'sf-city'


def rclone(*args, ok=(0,), quiet=True):
    done = subprocess.run(['rclone', *map(str, args)], stdout=subprocess.PIPE, text=True,
                          stderr=subprocess.PIPE if quiet else None)
    if done.returncode not in ok:
        raise RuntimeError(f'rclone {args[0]} ended with {done.returncode}: {(done.stderr or "").strip()[-600:]}')
    return done


def cities(folder):
    """Built copies of the game under a folder, as rclone patterns. engine/sf/build.mjs gives each one sf/current.json."""
    found = []
    for at, folders, _ in os.walk(folder):
        if os.path.lexists(os.path.join(at, 'sf', 'current.json')):
            folders.clear()
            found.append('/' + re.sub(r'([][*?{}\\])', r'\\\1', os.path.relpath(at, folder)) + '/**')
    return found


def rules(s):
    """rclone takes the first rule that fits a path, so secrets come first."""
    out = [f'- {p}' for p in SECRETS + JUNK + s.get('skip', []) + (cities(s['local']) if s.get('cities') else [])]
    if 'only' in s:
        out += [f'+ {p}' for p in s['only']] + ['- **']
    return [a for r in out for a in ('--filter', r)] + (['--copy-links'] if s.get('links') else [])


def unsaved(s, root):
    """Files whose bytes are not in the backup, and how many are. Compares hashes, not dates or sizes."""
    # A folder that is not in the backup yet makes rclone end with 3: then everything here is unsaved.
    done = rclone('check', s['local'], f"{root}/{s['remote']}", '--one-way', '--combined', '-', '--checkers', 16, *rules(s),
                  ok=(0, 1, 3))
    rows = [line.split(' ', 1) for line in done.stdout.splitlines() if line[1:2] == ' ']
    missing = [path for mark, path in rows if mark != '=']
    if done.returncode and not missing:
        here = rclone('lsf', s['local'], '-R', '--files-only', *rules(s)).stdout.splitlines()
        if not here or done.returncode != 3:
            raise RuntimeError(f"rclone could not compare {s['remote']}: {(done.stderr or '').strip()[-600:]}")
        missing = here
    return missing, len(rows) - len([r for r in rows if r[0] != '='])


def catalogue(root, name, entry):
    """sf-city/CATALOG.json says what each folder is, so that it can be found without this machine."""
    got = rclone('cat', f'{root}/CATALOG.json', ok=(0, 3, 4))
    book = json.loads(got.stdout) if got.returncode == 0 and got.stdout.strip() else {'version': 1, 'sets': {}}
    book['sets'][name] = entry
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / 'CATALOG.json'
        path.write_text(json.dumps(book, indent=1, sort_keys=True) + '\n')
        rclone('copyto', path, f'{root}/CATALOG.json')


def too_big(s):
    """Why a set has outgrown its limit, with its largest folders, or None."""
    if 'most' not in s:
        return None
    sizes = {}
    for f in json.loads(rclone('lsjson', s['local'], '-R', '--files-only', '--no-modtime', '--no-mimetype', *rules(s)).stdout):
        top = f['Path'].split('/')[0]
        sizes[top] = sizes.get(top, 0) + f['Size'] / 1e9
    if sum(sizes.values()) <= s['most']:
        return None
    large = ', '.join(f'{k} {v:.1f} GB' for k, v in sorted(sizes.items(), key=lambda kv: -kv[1])[:4])
    return f"{sum(sizes.values()):.1f} GB is over its {s['most']} GB limit ({large}). Skip what can be made again, or raise `most`"


def save(name, s, root):
    why = too_big(s)
    if why:
        print(f'{name}: NOT SAVED, {why}', flush=True)
        return False
    now = datetime.datetime.now(datetime.timezone.utc)
    for _ in range(2):      # twice, because a lane may write a file while it is being copied
        rclone('copy', s['local'], f"{root}/{s['remote']}", '--checksum', '--transfers', 8, '--checkers', 16,
               '--stats', '1m', '--stats-one-line', '--stats-log-level', 'NOTICE',
               '--backup-dir', f"{root}/replaced/{now:%Y%m%dT%H%M%SZ}/{s['remote']}", *rules(s), ok=range(0, 10), quiet=False)
        missing, held = unsaved(s, root)
        if not missing:
            break
    if missing:
        print(f'{name}: NOT SAVED, {len(missing)} of {len(missing) + held} files are missing or changed, such as {missing[:3]}', flush=True)
        return False
    # Counted there, not here: some sets keep only their lists on this disk once the photographs are saved.
    size = json.loads(rclone('size', f"{root}/{s['remote']}", '--json').stdout)
    catalogue(root, name, dict(folder=s['remote'], what=s['what'], licence=s['licence'], files=size['count'], bytes=size['bytes'],
                               checked=now.isoformat(timespec='seconds'), local=str(s['local']).replace(str(HOME), '~')))
    print(f"{name}: saved, {held} files here match by hash. The backup holds {size['count']}, {size['bytes'] / 1e9:.2f} GB", flush=True)
    return True


def main(argv=None, sets=SETS):
    cli = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    cli.add_argument('do', choices=['save', 'status', 'restore'])
    cli.add_argument('names', nargs='*', metavar='SET', help=', '.join(sets))
    cli.add_argument('--wait', action='store_true', help='wait for a save that is already running, instead of giving up')
    args = cli.parse_args(argv)
    names = args.names[:1] if args.do == 'restore' else args.names or list(sets)
    if not names or set(names) - set(sets) or (args.do == 'restore' and len(args.names) > 2):
        cli.error(f"choose from: {', '.join(sets)}")
    root = backup_remote()

    if args.do == 'restore':
        s, folder = sets[names[0]], '/'.join(args.names[1:]).strip('/')
        if '..' in Path(folder).parts:
            cli.error('FOLDER is inside the set')
        source, target = f"{root}/{s['remote']}/{folder}".rstrip('/'), s['local'] / folder
        rclone('copy', source, target, '--ignore-existing', '--transfers', 8, quiet=False)
        rclone('check', source, target, '--one-way', quiet=False)
        print(f'{target}: restored, every hash checked')
        return 0

    here = [n for n in names if sets[n]['local'].is_dir()]
    for n in names:
        if n not in here:
            print(f'{n}: not on this machine')
    bad = 0 if here or not args.names else 1
    if args.do == 'status':
        for n in here:
            missing, held = unsaved(sets[n], root)
            bad += bool(missing)
            print(f'{n}: {held} files saved, {len(missing)} not' + (f', such as {missing[:3]}' if missing else ''), flush=True)
        return int(bad > 0)
    with open(Path(tempfile.gettempdir()) / f'vw-preserve-{os.getuid()}.lock', 'w') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | (0 if args.wait else fcntl.LOCK_NB))
        except BlockingIOError:
            sys.exit('Another save is running. Nothing done.')
        for n in here:
            try:
                bad += not save(n, sets[n], root)
            except RuntimeError as e:
                bad += 1
                print(f'{n}: NOT SAVED, {e}', flush=True)
    return int(bad > 0)


if __name__ == '__main__':
    sys.exit(main())
