"""Draws the game at photograph cameras on a Colab GPU and brings the pictures home. Nothing is drawn on this PC.

    python colab_draw.py DIST SHOTS OUT [--hour 14] [--gpu L4,A100] [--against DIR]
    python colab_draw.py DIST SHOTS OUT --repeat [--old-waits]

DIST is a build of the game, SHOTS a folder of photograph.mjs shot files, OUT gets a PNG and a JSON a shot. One command
starts a session, installs Chromium, sends the part of the build the pages ask for, draws each shot in a browser of its
own (colab_draw.mjs), fetches the pictures and stops the session, also when something failed. It ends with an error if
the GPU is a software one, if a file is missing, or if a shot gave no picture.

A build is 13 GB and a page asks for a small part. Which part is learned: the machine is told every path the whole build
has, says which of them a page asked for in vain, and gets those before that page is opened again. What was asked is
kept in NEEDS by where the camera stands, so the next run near there sends it all at once.

`--repeat` is the check that a picture can be trusted: each shot of SHOTS (one shaded and one sunlit view do) is drawn in
three fresh browsers and once more after another shot in the same page. It ends with an error if any two of the four
differ by a mean over .5 of 255, or in over .1% of their pixels by over 16. `--old-waits` draws them as photograph.mjs
did until December 17, 2026, which must fail.

Everything goes through the Colab command line. No port is opened, and no photograph or login file is sent."""
import argparse
import contextlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ENGINE = HERE.parents[1]
COLAB = os.environ.get('COLAB', str(Path.home() / '.local/bin/colab'))
NEEDS = Path.home() / '.cache/vw-1867-staging/colab-draw/needs.json'
CODE = ['bay/recon/photograph.mjs', 'bay/recon/colab_draw.mjs', 'player/serve.mjs', 'http-util.mjs', 'test/kit.mjs', 'test/sf-overlay.mjs', 'sf/page-html.mjs', 'build/page-paths.mjs']
PLAYWRIGHT = '1.65.0'           # what engine/package.json asks for, so Chromium is the same build as here
SQUARE = 200.                   # metres: cameras in one square share what they need
SESSIONS = 2                    # the most the account may have at once, over every lane
ROOT = '/content/vw'
ROUNDS = 12
# `colab new` asks a busy server four times: 30 s each when busy, 120 at most, with 10, 20 and 40 s between. Cut off sooner, its last
# request can still be granted, to nobody: on December 17, 2026 a limit of 170 s left an L4 running under no name.
NEW_LIMIT = 570
SHOT_LIMIT = 300                # seconds for one picture, its page's start included
PART = 150_000_000             # bytes of one upload: 245 MB went through, 525 MB never did

# The driver's files are on the machine but nothing tells the Vulkan loader. The usual libGLX_nvidia entry needs an X
# server's libraries, the EGL one does not. VK_DRIVER_FILES names only this driver, so Mesa's software one is never found.
ENV = 'export LD_LIBRARY_PATH=/usr/lib64-nvidia VK_DRIVER_FILES=/etc/vulkan/icd.d/nvidia_icd.json'
SETUP = f"""set -e
test -e /usr/lib64-nvidia/libEGL_nvidia.so.0 || {{ echo "no NVIDIA graphics driver on this machine"; exit 4; }}
mkdir -p /etc/vulkan/icd.d {ROOT}/engine {ROOT}/out
echo '{{"file_format_version":"1.0.1","ICD":{{"library_path":"/usr/lib64-nvidia/libEGL_nvidia.so.0","api_version":"1.3.0"}}}}' > /etc/vulkan/icd.d/nvidia_icd.json
# The machine also lists mirrors of R packages. One of them half updated (December 17, 2026) failed the browser's own install and lost a card.
grep -rlE 'r-project|r2u' /etc/apt/sources.list /etc/apt/sources.list.d 2>/dev/null | xargs -r rm -f
apt-get update -qq; apt-get install -y -qq zstd libvulkan1
cd {ROOT}/engine
echo '{{"type":"module"}}' > package.json
npm i --no-audit --no-fund playwright@{PLAYWRIGHT}
npx playwright install --with-deps --no-shell chromium
"""


# ---- what to send ----

def listing(dist):
    """Every file of a build, links followed, as the paths a page asks for."""
    dist = Path(dist)
    return sorted(str(Path(at, f).relative_to(dist)) for at, _, files in os.walk(dist, followlinks=True) for f in files)


def parts(pack, most=PART):
    """The archive cut into files beside it, each at most `most` bytes. A single upload of 525 MB is refused."""
    out = []
    with open(pack, 'rb') as f:
        while chunk := f.read(most):
            out.append(Path(f'{pack}.{len(out):03d}'))
            out[-1].write_bytes(chunk)
    return out


def release(dist):
    return json.loads((Path(dist) / 'sf/current.json').read_text())['release']


def square(shot):
    return f"{int(shot['centre'][0] // SQUARE)}_{int(shot['centre'][2] // SQUARE)}"


def shots_of(path):
    raw = json.loads(Path(path).read_text())
    return raw if isinstance(raw, list) else raw['shots']


def shell(path):
    """What is sent whatever the cameras look at: what every page loads, and folders so small that sending them whole
    (45 MB packed) is cheaper than a round each time a page picks another passer-by. Script names change with each
    build, so they are never learned."""
    top, _, rest = path.partition('/')
    return top in ('assets', 'bay', 'kit', 'characters') or path.startswith(('page/brands/', 'sf/eggs/', 'sf/kept/', 'sf/wheels/', 'sf/names/')) \
        or (top == 'sf' and '/' not in rest) or bool(re.fullmatch(r'sf/releases/[^/]+/(manifest\.json|(names|tiles/2)/[^/]+)', path))


def near(path, squares):
    """The city's fine tiles (250 m and 1 km, `levels` in the manifest) within two of any camera's square."""
    tile = re.fullmatch(r'sf/releases/[^/]+/tiles/([01])/(-?\d+)_(-?\d+)\.bay', path)
    if not tile:
        return False
    size = (250., 1000.)[int(tile[1])]
    return any(all(abs(int(t) - int(s) * SQUARE // size) <= 2 for t, s in zip(tile.groups()[1:], q.split('_'))) for q in squares)


def first(files, hash_, squares, needs):
    """The files to send before any page is opened. `needs` holds `*` in place of the release's hash."""
    known = {p.replace('*', hash_) for s in squares for p in needs.get(s, ())}
    return [f for f in files if shell(f) or f in known or near(f, squares)]


def learn(needs, hash_, squares, asked):
    for s in squares:
        needs[s] = sorted(set(needs.get(s, ())) | {p.replace(hash_, '*') for p in asked if not shell(p)})
    return needs


def settle(runs, todo):
    """One round's outcome: the shots to open again and the files to send first. Raises where sending would not help."""
    lost = [n for n in runs if not runs[n]['ok'] and not runs[n]['missing']]
    if lost:
        raise RuntimeError('; '.join(f"{n}: {runs[n]['error']}" for n in sorted(lost)))
    return [n for n in todo if n not in runs or not runs[n]['ok']], sorted({p for r in runs.values() for p in r['missing']})


# ---- the machine ----

def sessions(text):
    """{name or ?: id} of every session of the account, from `colab sessions`."""
    return {m[2]: m[1] for m in re.finditer(r'^\[(.+?)\] (\S+) \| Hardware', text, re.M)}


class Machine:
    def __init__(self, name, config, folder):
        self.name, self.config, self.folder, self.sent, self.mine = name, str(config), Path(folder), 0, False
        self.stage = self.folder / 'stage'

    def colab(self, *args, timeout=60, check=True):
        done = subprocess.run([COLAB, '--config', self.config, *map(str, args)], capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL)
        if check and done.returncode:
            raise RuntimeError(f"colab {args[0]} failed: {(done.stdout + done.stderr).strip()[-600:]}")
        return done.stdout + done.stderr

    def listed(self):
        return sessions(self.colab('sessions'))

    def start(self, gpus):
        before = self.listed()
        if len(before) >= SESSIONS:
            raise RuntimeError(f'{len(before)} sessions are running already, {SESSIONS} is the most')
        for gpu in gpus:
            try:
                said = self.colab('new', '-s', self.name, '--gpu', gpu, timeout=NEW_LIMIT, check=False)
            except subprocess.TimeoutExpired:
                said = f'no answer in {NEW_LIMIT} s'
            now = self.listed()
            self.mine = any(i == self.name for i in now.values())
            if self.mine:
                return gpu
            stray = set(now) - set(before)
            if stray:
                raise RuntimeError(f'{gpu}: {sorted(stray)} appeared but is not under this name. It may be this request come late: check it and stop it by hand')
            print(f"{gpu}: {' '.join(said.split())[-230:]}", flush=True)
        raise RuntimeError('no GPU was given')

    def stop(self):
        for _ in range(3):
            self.colab('stop', '-s', self.name, timeout=90, check=False)
            if self.name not in self.listed().values():
                return
        raise RuntimeError(f'SESSION {self.name} IS STILL RUNNING: stop it by hand')

    def again(self, *args, timeout):
        """A call that may be made twice, such as a transfer. The command line hangs now and then."""
        for _ in range(5):
            try:
                return self.colab(*args, timeout=timeout)
            except (subprocess.TimeoutExpired, RuntimeError) as e:
                last = e
                time.sleep(2)
        raise RuntimeError(f'colab {args[0]} failed five times: {last}')

    def python(self, code, wait=15):
        """Runs Python in the session and returns what it printed. The command line hangs now and then, whether or not
        the code ran, so a call is cut off and made again: `code` must be safe to run twice."""
        at, said = self.folder / 'exec.py', ''
        at.write_text(code + "\nprint('<<ran>>')")
        for _ in range(6):
            try:
                said = self.colab('exec', '-s', self.name, '--timeout', wait, '-f', at, timeout=wait + 10, check=False)
            except subprocess.TimeoutExpired:
                said = 'no answer'
            if '<<ran>>' in said:
                return said
            time.sleep(2)
        raise RuntimeError(f'the session does not answer: {said[-600:]}')

    def run(self, script, limit, label):
        """Runs a shell script detached and follows its log. A long `colab exec` can die with the job still going."""
        at = f'/content/job-{time.time_ns()}-{label}'
        self.python(f"import subprocess, pathlib\np = pathlib.Path('{at}.sh')\nif not p.exists():\n    p.write_text({script!r})\n"
                    f"    subprocess.Popen('bash {at}.sh > {at}.log 2>&1; echo $? > {at}.done', shell=True, start_new_session=True, stdin=subprocess.DEVNULL)")
        end = time.time() + limit
        while time.time() < end:
            said = self.python(f"import pathlib, time\np, log = pathlib.Path('{at}.done'), pathlib.Path('{at}.log')\nfor _ in range(40):\n    if p.exists() and p.read_text().strip(): break\n    time.sleep(.2)\n"
                               "print('<<' + (p.read_text().strip() if p.exists() else '') + '>>' + (log.read_text()[-3000:] if log.exists() else '') + '<<end>>')")
            code, log = re.search(r'<<(\d*)>>(.*)<<end>>', said, re.S).groups()
            if code:
                return int(code), log
        raise RuntimeError(f'{label} took more than {limit} s: {log[-500:]}')

    def must(self, script, limit, label):
        code, log = self.run(script, limit, label)
        if code:
            raise RuntimeError(f'{label} failed ({code}): {log[-1500:]}')
        return log

    def send(self, files, first='true', after='true', limit=300, label='unpack'):
        """Sends files of `stage` as one archive, links followed, and unpacks it between two commands. Returns what they said."""
        names, pack = self.folder / 'names', self.folder / 'send.tar.zst'
        names.write_text('\n'.join(map(str, files)) + '\n')
        subprocess.run(['tar', '-chf', pack, '-I', 'zstd -6 -T6', '-C', str(self.stage), '--verbatim-files-from', '-T', str(names)], check=True)
        self.sent += pack.stat().st_size
        there = []
        for part in parts(pack):
            there.append(f'/content/{part.name}')
            self.again('upload', '-s', self.name, part, there[-1], timeout=40 + part.stat().st_size / 1e6)
            part.unlink()
        there = ' '.join(there)
        return self.must(f'set -eo pipefail\n{first}\nmkdir -p {ROOT}\ncat {there} | zstd -dc | tar -x -C {ROOT}\nrm -f {there}\n{after}', limit, label)

    def fetch(self, pattern, to):
        self.must(f'cd {ROOT}/out && tar -cf /content/back.tar $(ls | grep -E "{pattern}")', 120, 'pack')
        back = self.folder / 'back.tar'
        self.again('download', '-s', self.name, '/content/back.tar', back, timeout=60)
        subprocess.run(['tar', '-xf', back, '-C', str(to)], check=True)


def draw(machine, dist, shots, out, hour, needs_at=NEEDS, env=''):
    files, hash_, began = listing(dist), release(dist), time.time()
    names = sorted(p.stem for p in Path(shots).glob('*.json'))
    if not names:
        raise RuntimeError(f'no shot files in {shots}')
    cameras = {n: shots_of(Path(shots) / f'{n}.json') for n in names}
    places, most = {n: sorted({square(s) for s in c}) for n, c in cameras.items()}, max(map(len, cameras.values()))
    needs = json.loads(Path(needs_at).read_text()) if Path(needs_at).exists() else {}
    clock = lambda what: print(f'{time.time() - began:6.0f} s  {what}', flush=True)

    # What is sent, as it will stand in ROOT there: links to this checkout, the shots and the build.
    machine.stage.mkdir()
    for name, to in (('engine', ENGINE), ('shots', shots), ('dist', dist)):
        (machine.stage / name).symlink_to(Path(to).resolve())
    (machine.stage / 'build.json').write_text(json.dumps(files))
    go = first(files, hash_, {s for p in places.values() for s in p}, needs)
    said = machine.send([f'engine/{f}' for f in CODE] + [f'shots/{n}.json' for n in names] + ['build.json'] + [f'dist/{f}' for f in go],
                        SETUP, f'{ENV}\ncd {ROOT}/engine/bay/recon\ntimeout 60 node colab_draw.mjs adapter', 480, 'setup')
    adapter = json.loads(re.findall(r'^\{"vendor".*\}$', said, re.M)[-1])
    clock(f"adapter {adapter['vendor']} {adapter['architecture']}, Chrome {adapter['chrome']}, {adapter['limits']}")
    clock(f'{len(go)} of {len(files)} files are there, {machine.sent / 1e6:.0f} MB packed')

    todo, runs, had = names, {}, set(go)
    for _ in range(ROUNDS):
        # Until one picture is drawn, every shot would miss the same files, so the first failure ends the round.
        loop = f"""{ENV}
cd {ROOT}/engine/bay/recon; rm -f {ROOT}/out/*.run; drawn={int(len(todo) < len(names))}
for n in {' '.join(todo)}; do
  {env} timeout {SHOT_LIMIT * most} node colab_draw.mjs shot {ROOT}/shots/$n.json {ROOT}/out {ROOT}/dist {ROOT}/build.json {hour} && drawn=1 || [ $drawn = 1 ] || break
done
true"""
        machine.must(loop, 60 + (SHOT_LIMIT * most + 10) * len(todo), 'draw')
        with tempfile.TemporaryDirectory(dir=machine.folder) as at:
            machine.fetch('[.]run$', at)
            now = {p.stem: json.loads(p.read_text()) for p in Path(at).glob('*.run')}
        for n, r in now.items():
            learn(needs, hash_, places[n], r['asked'])
        runs |= now
        try:
            todo, missing = settle(now, todo)
        except RuntimeError:
            # One bad shot must not cost the good ones: the machine is about to go.
            Path(out).mkdir(parents=True, exist_ok=True)
            with contextlib.suppress(RuntimeError, subprocess.SubprocessError):
                machine.fetch('[.](png|json|depth|bin)$', out)
            raise
        clock(f"{len(names) - len(todo)} of {len(names)} shots drawn" + (f', {len(missing)} files asked for in vain' if missing else ''))
        Path(needs_at).parent.mkdir(parents=True, exist_ok=True)
        Path(needs_at).write_text(json.dumps(needs, indent=0))
        if not todo:
            break
        if not set(missing) - had:
            raise RuntimeError(f'{todo} were not drawn and nothing new is missing')
        had |= set(missing)
        machine.send([f'dist/{f}' for f in missing])
        clock(f'they are there, {machine.sent / 1e6:.0f} MB packed in all')
    else:
        raise RuntimeError(f'{todo} still miss files after {ROUNDS} rounds')

    Path(out).mkdir(parents=True, exist_ok=True)
    machine.fetch('[.](png|json|depth|bin)$', out)
    want = [p for n in names for p in runs[n]['pictures']]
    gone = [p for p in want if not (Path(out) / f'{p}.png').exists()]
    if gone:
        raise RuntimeError(f'no picture came back for {gone}')
    moving = [p for p in want if moves(Path(out) / f'{p}.json')]
    if moving:
        clock(f'STILL MOVING, not to be scored: {", ".join(moving)}')
    clock(f"{len(want)} pictures in {out}, {machine.sent / 1e6:.0f} MB sent, {sum(runs[n]['seconds'] for n in names) / len(want):.1f} s a picture, its browser and page included")
    return adapter, runs, want


def moves(sidecar):
    """Whether a picture was kept although it never settled (`--keep-moving`)."""
    return bool(((json.loads(sidecar.read_text()).get('settled') or {}).get('agree') or {}).get('moving')) if sidecar.exists() else False


# ---- how far two pictures of one shot are apart ----

def apart(a, b):
    """Mean difference of 0 to 255 over every channel, and the share of pixels more than 16 off in any."""
    import numpy as np
    d = np.abs(a.astype(int) - b.astype(int))
    return float(d.mean()), float((d.max(2) > 16).mean())


def against(names, ours, theirs):
    import cv2
    for n in names:
        a, b = (cv2.imread(str(Path(d) / f'{n}.png')) for d in (ours, theirs))
        if a is None or b is None or a.shape != b.shape:
            print(f'{n}: nothing to compare with in {theirs}')
        else:
            print(f'{n}: mean {apart(a, b)[0]:.2f} of 255, {apart(a, b)[1]:.3%} of pixels over 16')


SAME = .5, .001                 # two pictures of one camera: the mean of 255, the share of pixels over 16 off


def repeats(shots, to):
    """Writes the shot files of `--repeat` into `to`. Returns the four picture names of each shot."""
    all_ = [s for p in sorted(Path(shots).glob('*.json')) for s in shots_of(p)]
    if len(all_) < 2:
        raise RuntimeError('--repeat needs two shots or more: each is also drawn after another')
    names = {}
    for i, s in enumerate(all_):
        # How fast a page loads must not show: one browser is made to look like a slow load, one like a fast one
        # (`loadAs` in photograph.mjs). Left to chance, three loads can be alike and hide the fault.
        order = {1: {}, 2: {'far_columns': 'made'}, 3: {'far_columns': 'skipped'}}
        files = {f"{s['name']}-fresh{k}": [s | order[k]] for k in order} | {f"{s['name']}-after": [all_[i - 1], s]}
        for name, group in files.items():
            (Path(to) / f'{name}.json').write_text(json.dumps([{**one, 'name': name + ('-before' if len(group) - 1 - k else '')} for k, one in enumerate(group)]))
        names[s['name']] = list(files)
    return names


def same(names, out, read=None):
    """Prints how far every two pictures of a shot are apart. Returns the pairs that are too far."""
    if read is None:
        import cv2
        read = lambda p: cv2.imread(str(p))
    bad = []
    for shot, four in names.items():
        pictures = {n: read(Path(out) / f'{n}.png') for n in four}
        for i, a in enumerate(four):
            for b in four[i + 1:]:
                mean, over = apart(pictures[a], pictures[b])
                far = mean > SAME[0] or over > SAME[1]
                print(f"{a} and {b.removeprefix(shot + '-')}: mean {mean:.3f} of 255, {over:.3%} of pixels over 16{'  TOO FAR' if far else ''}")
                if far:
                    bad.append((a, b))
    return bad


def main():
    p = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    p.add_argument('dist'), p.add_argument('shots'), p.add_argument('out')
    p.add_argument('--hour', type=float, default=14)
    p.add_argument('--gpu', default='L4,A100', help='asked for in this order. Not a T4: the bounced light never finished compiling there')
    p.add_argument('--name', default='vw1867-draw', help="the session's name, not one another lane uses")
    p.add_argument('--against', help='a folder of pictures of the same names to compare with')
    p.add_argument('--repeat', action='store_true', help='draw each shot four times and fail when two differ')
    p.add_argument('--keep-moving', action='store_true', help='to look at, not to score: keep a picture that never quite settles, marked in its sidecar')
    p.add_argument('--neutral', action='store_true', help='without the game\'s Style C, to hold the paints against a photograph')
    p.add_argument('--old-waits', action='store_true', help='the waits photograph.mjs had before, to see --repeat fail')
    a = p.parse_args()
    if not (Path(a.dist) / 'sf/index.html').exists():
        sys.exit(f'{a.dist} is not a build: no sf/index.html')
    if a.repeat and a.keep_moving:
        sys.exit('--repeat is the check on settling: it cannot keep pictures that move')
    # A plain kill must stop the session too.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit('stopped'))
    work = Path(tempfile.mkdtemp(prefix='colab-draw-', dir=Path.home() / '.cache'))
    machine, began = Machine(a.name, work / 'colab.json', work), time.time()
    names4 = None
    try:
        if a.repeat:
            (work / 'repeat').mkdir()
            names4, a.shots = repeats(a.shots, work / 'repeat'), work / 'repeat'
        print(f"got {machine.start(a.gpu.split(','))} after {time.time() - began:.0f} s", flush=True)
        _, _, names = draw(machine, a.dist, a.shots, a.out, a.hour, env=' '.join(['RECON_OLD_WAITS=1'] * a.old_waits + ['RECON_KEEP_MOVING=1'] * a.keep_moving + ['RECON_STYLE=default'] * a.neutral))
    finally:
        if machine.mine:
            machine.stop()
            print('session stopped', flush=True)
        shutil.rmtree(work, ignore_errors=True)
    if a.against:
        against(names, a.out, a.against)
    if names4 and (bad := same(names4, a.out)):
        sys.exit(f'{len(bad)} pairs of pictures of one camera are too far apart: they were not settled')


if __name__ == '__main__':
    main()
