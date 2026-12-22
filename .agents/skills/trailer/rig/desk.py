"""The sound desk: a production's sound.py places the game's own recordings under its song, by the film's clock.

    from desk import Desk
    s = Desk(dir)                                  # reads film.json and the game's recordings
    s.bed('beds/wind', 0, 4.2, [(0, -9), (4.2, -4)])
    s.engine(0.2, 4.2, [(0.2, 2900), (4.2, 4900)], [(0.2, -20), (3.4, 4), (4.2, -3)])
    s.hit(s.at('cafe', 1.2), 'world_car_door_0', 6)  # 1.2 s into that take, wherever the edit has it
    s.duck(47.18, 3); s.hush(45.42, 46.2); s.trim(hill=-3)
    s.master(listen={'door': 8.30})

Levels are dB: a hit against -18 dBFS (its loudest 50 ms), a bed or an engine against a mean of -24 dBFS. Recordings only.
"""
import json, re, subprocess, sys
from pathlib import Path
import numpy as np
from scipy.signal import butter, fftconvolve, sosfilt, stft

SR = 48000
SOUNDS = Path(__file__).resolve().parents[4] / 'engine/page/sound/ai'
db = lambda x: 10 ** (np.asarray(x, float) / 20)
rms = lambda x: 10 * np.log10((np.asarray(x) ** 2).mean() + 1e-12)


def ffmpeg(*args, data=None):
    return subprocess.run(['ffmpeg', '-v', 'error', *map(str, args)], input=data, stdout=subprocess.PIPE, check=True).stdout


def read(path):
    return np.frombuffer(ffmpeg('-i', path, '-f', 'f32le', '-ac', 2, '-ar', SR, '-'), np.float32).reshape(-1, 2).astype(float)


def passes(x, kind, hz): return sosfilt(butter(2, hz, kind, fs=SR, output='sos'), x, axis=0)
def curve(points, n, t0): p = np.array(points, float); return np.interp(np.arange(n) / SR + t0, p[:, 0], p[:, 1])
def over(value, n, t0): return curve(value, n, t0) if isinstance(value, list) else np.full(n, float(value))


def loudest(x, window=0.05):
    m, k = (x ** 2).mean(1), int(window * SR)
    if len(m) <= k: return 10 * np.log10(m.mean() + 1e-12)
    c = np.cumsum(np.r_[0, m]); return 10 * np.log10(((c[k:] - c[:-k]) / k).max() + 1e-12)


def panned(x, pan):
    """Left -1 to right 1; a recording's own width narrows as it goes to a side."""
    mid, side, a = x.mean(1), (x[:, 0] - x[:, 1]) / 2 * (1 - np.abs(pan)), (np.asarray(pan) + 1) * np.pi / 4
    return np.stack([mid * np.cos(a) * 1.414 + side, mid * np.sin(a) * 1.414 - side], 1)


class Desk:
    def __init__(self, folder):
        self.dir = Path(folder); self.plan = json.loads((self.dir / 'film.json').read_text())
        self.end = self.plan['frames'] / 60; self.n = round(self.end * SR)
        self.bus = {k: np.zeros((self.n, 2)) for k in ('fx', 'room', 'bed', 'solo')}
        self.shots = {}
        for s in self.plan['shots']: self.shots.setdefault(s['take'], (s['at'] / 60, s['from']))
        self.manifest = json.loads((SOUNDS / 'manifest.json').read_text())
        self.trims, self.ducks, self.hushes, self.kept = {}, [], [], {}
        self.rng = np.random.default_rng(5)

    def at(self, take, seconds):
        """The film's time of a moment in a take."""
        start, first = self.shots[take]; return start + seconds - first

    def raw(self, name):
        if name not in self.kept:
            path, stem = SOUNDS / f'{name}.mp3', name.split('/')[-1]
            if not path.exists():  # the shipped files carry a hash of what is in them: wind-5798b834202b293b.mp3
                path = next((p for p in path.parent.glob(f'{stem}-*.mp3') if re.fullmatch(r'[0-9a-f]{16}', p.stem[len(stem) + 1:])), None)
            if path is None:
                near = sorted(p.stem.rsplit('-', 1)[0] for p in (SOUNDS / name).parent.glob(f'{stem.rsplit("_", 1)[0]}*.mp3'))
                raise FileNotFoundError(f'no recording {name}; there is {", ".join(near[:12]) or "nothing like it"}')
            self.kept[name] = read(path)
        return self.kept[name]

    def _add(self, bus, t, x, gain=1.0):
        i = round(t * SR); a = max(0, -i); n = min(len(x) - a, self.n - max(i, 0))
        if n > 0: self.bus[bus][max(i, 0):max(i, 0) + n] += x[a:a + n] * gain

    def hit(self, t, name, gain=0, pan=0, rate=1, low=None, high=None, room=-14, seconds=None, fade=.06, onset=True, solo=False):
        """One recording, its first loud moment on time t. `rate` plays it slower (deeper) or faster; `low`/`high` are pass filters in Hz."""
        x = self.raw(f'sfx/{name}').copy(); e = np.abs(x).max(1)
        x = x[max(0, (int(np.argmax(e > e.max() * .18)) if onset else 0) - int(.004 * SR)):]
        if rate != 1:
            i = np.arange(int(len(x) / rate)) * rate; j = np.minimum(i.astype(int), len(x) - 2); f = (i - j)[:, None]; x = x[j] * (1 - f) + x[j + 1] * f
        if seconds: x = x[:int(seconds * SR)]
        if low: x = passes(x, 'low', low)
        if high: x = passes(x, 'high', high)
        x = x * db(-18 - loudest(x) + gain); k = min(len(x), int(.003 * SR)); x[:k] *= np.linspace(0, 1, k)[:, None]
        k = min(len(x) // 2, int(fade * SR)); x[-k:] *= np.linspace(1, 0, k)[:, None] ** 1.5
        x = panned(x, pan); self._add('solo' if solo else 'fx', t, x)
        if not solo: self._add('room', t, x, db(room))

    def bed(self, name, t0, t1, gain, rate=1, low=None, high=None, pan=0, room=None, offset=0, front=False):
        """A looped recording from t0 to t1. `gain`, `rate` and `pan` may be curves: [(time, value), …]. `front` treats it as a hit (a siren)."""
        x = self.raw(name); x = x * db(-24 - rms(x)); k = int(.25 * SR); f = np.linspace(0, 1, k)[:, None]
        loop = x[:-k].copy(); loop[:k] = loop[:k] * np.sqrt(f) + x[-k:] * np.sqrt(1 - f)
        n = int((t1 - t0) * SR); at = (np.cumsum(over(rate, n, t0)) + offset * SR) % (len(loop) - 1); i = at.astype(int); f = (at - i)[:, None]
        z = loop[i] * (1 - f) + loop[i + 1] * f
        if low: z = passes(z, 'low', low)
        if high: z = passes(z, 'high', high)
        z = panned(z, over(pan, n, t0)) * self._edges(db(over(gain, n, t0)), .02)[:, None]
        self._add('fx' if front else 'bed', t0, z)
        if room is not None: self._add('room', t0, z, db(room))

    def engine(self, t0, t1, rpm, gain, pan=0, doppler=1, load='on', bank='truck_v8', up=1.0, low=None, room=-12):
        """An engine recording played by its revs, its loops kept in phase. `doppler` is a pitch curve: 1.06 coming, .9 gone. `up` lifts the bank's revs."""
        b = self.manifest['engines'][bank]; x = self.raw(b['file'].removesuffix('.mp3')).mean(1); x = x * db(-24 - rms(x))
        points = [p for p in b['points'] if p['load'] == load]; revs = np.array([p['rpm'] for p in points], float) * up
        n = int((t1 - t0) * SR); w = over(rpm, n, t0) * over(doppler, n, t0); g = np.arange(0, t1 - t0 + 1, .05)
        phase = np.cumsum(w * (1 + .004 * np.interp(np.arange(n) / SR, g, self.rng.standard_normal(len(g)))) / 120 / SR)
        where, out = np.interp(np.log(w), np.log(revs), np.arange(len(revs))), np.zeros(n)
        for j, p in enumerate(points):
            share = np.clip(1 - np.abs(where - j), 0, 1); m = share > 0
            if not m.any(): continue
            s = (p['start'] + (phase[m] % p['cycles']) / p['cycles'] * p['length']) * SR; i = np.minimum(s.astype(int), len(x) - 2); f = s - i
            out[m] += (x[i] * (1 - f) + x[i + 1] * f) * np.sqrt(share[m])
        if low: out = passes(out, 'low', low)
        a = (over(pan, n, t0) + 1) * np.pi / 4
        z = np.stack([np.cos(a), np.sin(a)], 1) * (out * self._edges(db(over(gain, n, t0)), .012) * 1.2)[:, None]
        self._add('fx', t0, z); self._add('room', t0, z, db(room))

    @staticmethod
    def _edges(g, seconds):
        k = min(len(g) // 2, int(seconds * SR)); g[:k] *= np.linspace(0, 1, k); g[-k:] *= np.linspace(1, 0, k); return g

    def duck(self, t, by, release=.5): self.ducks.append((t, by, release))
    def hush(self, t0, t1, effects=-15, song=-5): self.hushes.append((t0, t1, effects, song))
    def trim(self, **shots): self.trims.update(shots)

    def _gain(self, points): return db(np.interp(np.arange(self.n) / SR, *zip(*points)))[:, None]

    def mix(self, effects=0):
        """Song and effects as one. The song steps back under each `duck`; a `hush` quiets everything but the `solo` hits."""
        k = int(1.5 * SR); t = np.arange(k) / SR; tail = self.rng.standard_normal((k, 2)) * np.exp(-t / .28)[:, None]; tail[:int(.018 * SR)] = 0
        tail = passes(passes(tail, 'low', 3800), 'high', 180); tail /= np.sqrt((tail ** 2).sum(0))
        wet = np.stack([fftconvolve(self.bus['room'][:, c], tail[:, c])[:self.n] for c in (0, 1)], 1)
        steps, spans = [], sorted(self.plan['shots'], key=lambda s: s['at'])
        for i, s in enumerate(spans):
            stop = spans[i + 1]['at'] / 60 if i + 1 < len(spans) else self.end; g = self.trims.get(s['take'], 0); steps += [(s['at'] / 60 + .01, g), (stop - .01, g)]
        fx = passes(self.bus['fx'] + wet + self.bus['bed'], 'high', 28) * self._gain(steps)
        song = np.zeros((self.n, 2)); own = self.plan.get('song')
        if own: x = read(self.dir / own['file'])[int(own.get('from', 0) * SR):][:self.n]; song[:len(x)] = x * db(own.get('gain', -4.6))
        for t, by, release in self.ducks:
            i = max(0, int((t - .01) * SR)); song[i:] *= db(-by * np.exp(-np.maximum(np.arange(self.n - i) / SR - .08, 0) / release))[:, None]
        for t0, t1, e, s in self.hushes:
            fx *= self._gain([(t0 - .22, 0), (t0, e), (t1, e), (t1 + .04, 0)]); song *= self._gain([(t0 - .02, 0), (t0 + .04, s), (t1, s), (t1 + .04, 0)])
        fx = (fx + self.bus['solo']) * db(effects); out = song + fx; k = int(.05 * SR); out[-k:] *= np.linspace(1, 0, k)[:, None]
        print('shot           from    song     fx   fx peak  (dBFS)')
        for i, s in enumerate(spans):
            a, b = s['at'] / 60, spans[i + 1]['at'] / 60 if i + 1 < len(spans) else self.end; c = slice(int(a * SR), int(b * SR))
            print(f"{s['take']:12}{a:7.2f}{rms(song[c]):8.1f}{rms(fx[c]):7.1f}{20 * np.log10(np.abs(fx[c]).max() + 1e-9):10.1f}")
        return out

    def master(self, listen=None, effects=0, loudness=-14.0):
        """Writes cut/master.wav at `loudness` LUFS with its peak under -1 dBTP, then checks each moment in `listen` stands out of what is before it."""
        x = self.mix(effects); out = self.dir / 'cut/master.wav'; out.parent.mkdir(exist_ok=True)
        level = lambda *source, data=None: float([l for l in subprocess.run(['ffmpeg', '-hide_banner', '-nostats', *map(str, source), '-af', 'ebur128', '-f', 'null', '-'], input=data, stderr=subprocess.PIPE, check=True).stderr.decode().splitlines() if l.strip().startswith('I:')][-1].split()[1])
        source = ('-f', 'f32le', '-ac', 2, '-ar', SR, '-i', '-'); gain = 0.0
        for _ in range(4):
            data = (x * db(gain)).astype(np.float32).tobytes()
            ffmpeg('-y', *source, '-af', 'aresample=192000,alimiter=limit=0.84:attack=4:release=90:level=false,aresample=48000', '-c:a', 'pcm_s24le', out, data=data)
            miss = loudness - level('-i', out)
            if abs(miss) < .2: break
            gain += miss
        print(f'master.wav: {level("-i", out):.1f} LUFS, gain {gain:+.1f} dB')
        if not listen: return
        heard = np.frombuffer(ffmpeg('-i', out, '-f', 'f32le', '-ac', 1, '-ar', SR, '-'), np.float32)
        quiet = [name for name, t in listen.items() if self._rise(heard, name, t) < 4]
        if quiet: sys.exit(f'lost under the rest: {", ".join(quiet)}')

    @staticmethod
    def _rise(x, name, t):
        """How far a moment stands out of the quieter of what is before it and after it, in its best band. After counts for a sound in a hush."""
        f, s, z = stft(x, SR, nperseg=2048, noverlap=1536); p, best = np.abs(z) ** 2, -99.0
        spans = [(s > t + a) & (s < t + b) for a, b in ((-.01, .18), (-.4, -.04), (.22, .36))]
        for low, high in ((60, 200), (200, 800), (800, 2500), (2500, 6000), (6000, 14000)):
            band = p[(f >= low) & (f < high)]; now, *rest = (band[:, m].sum(0) for m in spans)
            best = max(best, 10 * np.log10(now.max() / (min(r.mean() for r in rest if len(r)) + 1e-15)))
        print(f'  {name:18}{t:7.2f} s  stands out by {best:5.1f} dB'); return best
