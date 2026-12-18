"""Trains the wall reader on whatever sheets there are, and says what each change to it is worth (#1867).

Backbone features are made once a sheet, for it as it is, for its mirror image and for two copies with changed light, film and
things pasted in front. A small net over them is then trained. Needs a GPU, torch and transformers for `features`, `run`,
`final` and `read`; sheets.py and probe.py beside it.

    train.py features STORE --made FOLDER --real FOLDER [--blank FOLDER] [--occluders FOLDER]
    train.py run STORE OUT IDEA[+IDEA...][:SEED] ...      # each labelled front read by a net that never saw it; answers, weights, scores
    train.py vote STORE OUT NAME RUN ...                  # runs already in OUT (base-0 base-1 ...) read each wall together, and its mirror image
    train.py final STORE OUT IDEA[:SEED]                  # trained on every labelled front, for walls nobody has read
    train_here.py STORE OUT IDEA ...                      # `run`, on a shared GPU: queued jobs of a few minutes, one after another
    train.py read WEIGHTS.pt STORE FOLDER OUT.npz         # answers for the sheets in FOLDER
    train.py bars ANSWERS.npz OUT.npz                     # the answers with the window bars the net could not place; no GPU
    train.py table OUT                                    # the scores of every run in OUT, as a table

`made` are synthetic sheets, `real` labelled ones, `blank` walls without an answer (real.py blank). IDEAS lists what can be
added to `base`. Made-up fronts of the seeds in HELD are never trained on by `run`, so depth can be judged where it is known.
Steps are set beforehand and the last weights are scored: nothing is chosen on a wall a run is scored on."""
import argparse
import json
import math
import pathlib
import sys
import time
from concurrent.futures import ThreadPoolExecutor

import cv2
import numpy as np

from sheets import KINDS, PX, agree, load, tidy

IDEAS = {
    'base': 'synthetic and labelled sheets by turns, pictures as they are',
    'stir': 'three crops in four from the copies with changed pictures, and features and whole views dropped more often',
    'long': 'three times the steps',
    'even': 'rare kinds count less than they did',
    'teach': 'the second half of the steps also on unlabelled walls: a running average of the net answers the clean view, the net must say the same of the changed one',
    'wide': 'every cell also looks along its whole row and column',
    'edge': 'a loss on whether two neighbouring cells are the same kind',
    'sub': 'kinds are told at twice the cell and averaged',
    'tell': 'trained with part of the answer given; answers in rounds, the surest cells first, so later cells follow earlier ones',
    'dry': 'the survey withheld',
    'made': 'synthetic sheets only: one net serves every labelled front, so a costly idea can be tried for a quarter of the time',
    'six': 'only the six squarest views of a wall and no mirror images: the control for `fine`',
    'fine': 'as `six`, and the backbone also reads the pictures at twice the size, four patches a cell (needs `features --fine`)',
    'tune': 'the last four blocks of the backbone are trained too, at a fiftieth of the rate (slow: features are made on the spot, so `features --pictures` is enough)',
    'near': 'what surrounds a cell may lie one cell off: the loss of each piece of wall is that of the shift that fits it best, so a bar whose place is in doubt is said once and not left out',
    'line': 'also answers, for every two neighbouring cells, whether a person sees a line between them (another kind, depth or plainly another colour)',
    'shift': 'the views are compared where a cell would show if it stood at each of DEPTHS',
    'align': 'with `shift`: every view is moved to the depth found there before the views are joined, so a bar set back from the wall is in one place in all',
}
HELD = range(2016, 2021)       # seeds of made-up fronts kept for scoring, whatever the batch they came in
STEPS, BATCH, VIEWS = 800, 4, 6
AFTER = 300             # steps of each fold after a start all folds share
CROP = 40, 56
DEPTHS = -20, -16, -12, -9, -7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 14     # cells out of the wall line
SURE = .9               # what the teacher must be to be believed
ROUNDS = 10
PARTY = 44              # cells: a party wall is 4 m, and may show the house next door
NEIGHBOUR = {'W02': 'W03', 'W03': 'W02'}
READ = 'seen', 'ray', 'relief'
ANSWER = 'kind', 'out', 'colour', 'sure', 'shown'


# what may be trained on: no torch here, so it can be tested anywhere ---------------------------------------------------
def front(name):
    return name.rsplit('-', 1)[0]


def seed(name):
    """Of a made-up wall, 002003-1 or with the name of its batch before it, v2-002003-1. None for a real one."""
    q = front(name).rsplit('-', 1)[-1]
    return int(q) if len(q) == 6 and q.isdigit() else None


def folds(real, made, together=(), always=()):
    """For each labelled front, or set of neighbours in `together`: the fronts tested, their walls, the labelled walls and the
    made-up ones that may be trained on. The fronts in `always` are trained on every time and never tested."""
    fronts = {front(n) for n in real} - set(always)
    sets = [tuple(f for f in g if f in fronts) for g in together]
    sets = [g for g in sets if g] + [(f,) for f in sorted(fronts - {f for g in sets for f in g})]
    for g in sets:
        yield g, [n for n in real if front(n) in g], [n for n in real if front(n) not in g], [n for n in made if seed(n) not in HELD]


def usable(name, width, test, touching=NEIGHBOUR):
    """Columns of a wall that may be used when the fronts `test` are read: not the ends of one whose party walls show them."""
    on = np.ones(width, bool)
    if any(touching.get(f) == front(name) for f in test):
        on[:PARTY] = on[-PARTY:] = False
    return on


def stir(rgb, seen, r, things=()):
    """The same views on another day: one light for all, then each its own exposure, tint, haze, shadow, blur, grain and JPEG,
    and in some of them a tree, a car or a person in front."""
    v, h, w = rgb.shape[:3]
    tint, power = np.exp(r.normal(0, .08, 3)), np.exp(r.normal(0, .2))
    out = np.empty_like(rgb)
    for i in range(v):
        p = rgb[i].copy()
        if things and r.random() < .4:
            for _ in range(int(r.integers(1, 3))):
                name, q = things[r.integers(len(things))]
                tall = {'tree': r.uniform(3, 8), 'car': r.uniform(1.3, 1.9), 'person': r.uniform(1.5, 1.9)}[name] * 10 * PX
                z = tall / q.shape[0]
                q = cv2.resize(q, None, fx=z, fy=z, interpolation=cv2.INTER_AREA if z < 1 else cv2.INTER_LINEAR)[:, ::r.choice([-1, 1])]
                y, x = h - q.shape[0] + int(r.uniform(-.6, .6) * PX * 10) - (int(r.uniform(0, 2) * 10 * PX) if name == 'tree' else 0), int(r.integers(-q.shape[1] // 2, w - q.shape[1] // 2))
                a, b = slice(max(y, 0), min(y + q.shape[0], h)), slice(max(x, 0), min(x + q.shape[1], w))
                if a.stop <= a.start or b.stop <= b.start:
                    continue
                q = q[a.start - y:a.stop - y, b.start - x:b.stop - x].astype(np.float32)
                k = q[..., 3:] / 255
                p[a, b] = p[a, b] * (1 - k) + q[..., 2::-1] * k
        f = (p.astype(np.float32) / 255) ** (2.2 * np.exp(r.normal(0, .12))) * (tint * np.exp(r.normal(0, .05, 3)) * power * np.exp(r.normal(0, .2))).astype(np.float32)
        if r.random() < .4:         # the shade of something over the street, with a soft edge
            t, c, s = r.uniform(0, np.pi), r.uniform(.2, .8), r.uniform(10, 120)
            d = ((np.arange(w) - c * w) * np.cos(t))[None] + ((np.arange(h) - c * h) * np.sin(t))[:, None]
            f *= (1 - r.uniform(.3, .65) / (1 + np.exp(np.clip(-d / s, -30, 30))))[..., None].astype(np.float32)
        if r.random() < .4:
            k = r.uniform(.03, .3)
            f = f * (1 - k) + k * r.uniform(.5, .9)
        g = f @ np.float32([.21, .72, .07])
        f = g[..., None] + (f - g[..., None]) * r.uniform(.6, 1.3)
        f = np.clip(f, 0, 1) ** (1 / 2.2)
        if r.random() < .6:
            f = cv2.GaussianBlur(f, (0, 0), r.uniform(.4, 2.2))
        f = f + cv2.resize(r.normal(0, r.uniform(0, .03), (h // 2, w // 2, 3)).astype(np.float32), (w, h))
        p = (np.clip(f, 0, 1) * 255).astype(np.uint8)
        p = cv2.imdecode(cv2.imencode('.jpg', p, [cv2.IMWRITE_JPEG_QUALITY, int(r.integers(35, 95))])[1], 1)
        out[i] = p * np.repeat(np.repeat(seen[i], PX, 0), PX, 1)[..., None]
    return out


def flipped(k):
    """Copies 1 and 3 of a sheet are mirror images; 2 and 3 have changed pictures."""
    return k % 2 == 1


def blend(answers):
    """One answer from several nets that each say how likely every kind is: the mean chance, and depth and colour by those
    that agree with the kind it gives."""
    chance = np.mean([a['chance'].astype(np.float32) for a in answers], 0)
    kind = chance.argmax(-1)
    by = np.stack([np.take_along_axis(a['chance'], kind[..., None], -1)[..., 0] for a in answers]).astype(np.float32) + 1e-3
    by /= by.sum(0)
    got = {'kind': kind.astype(np.uint8), 'out': np.round((by * [a['out'] for a in answers]).sum(0)).astype(np.int8),
           'colour': (by[..., None] * [a['colour'] for a in answers]).sum(0).astype(np.float16), 'chance': chance.astype(np.float16)}
    if 'line' in answers[0]:
        got['line'] = np.mean([a['line'].astype(np.float32) for a in answers], 0).astype(np.float16)
    return got


def bars(answer, least=.45, run=7):
    """The same answer with the bars the net is sure of but cannot place. A crossbar that may lie in any of three rows has a third of
    the chance in each, and glass wins all three. Here the chance of `frame` is meant over `run` cells along a line and added up over
    the cell and its two neighbours across it: where that passes `least`, a line one cell wide is drawn on the crest, through glass
    and where no frame is next to it. Both numbers were read on made-up walls, and hardly matter from .3 to .6 and from 5 to 11."""
    kind, glass, frame = answer['kind'].copy(), KINDS.index('glass'), KINDS.index('frame')
    through, have = answer['kind'] == glass, answer['kind'] == frame
    for axis in (0, 1):             # lines that run along, then lines that run up
        beside = lambda q: (np.roll(q, 1, axis), np.roll(q, -1, axis))
        p = np.apply_along_axis(lambda q: np.convolve(np.pad(q, run // 2, 'edge'), np.full(run, 1 / run), 'valid'), 1 - axis, answer['chance'][..., frame].astype(np.float32))
        before, after = beside(p)
        a, b = beside(have)
        c, d = beside(answer['kind'])
        crest = (p >= before) & (p > after) & (p + before + after > least)
        kind[crest & through & ~(have | a | b) & ((c == glass) | (d == glass))] = frame
    return {**answer, 'kind': kind}


def small(s):
    """A sheet's arrays at one a cell."""
    s = dict(s)
    if s['seen'].shape[1] != s['relief'].shape[0]:
        s['seen'] = s['seen'][:, PX // 2::PX, PX // 2::PX]
    return s


def squarest(s, n=6):
    """The views that face the most of a wall most squarely, in their old order."""
    return np.sort(np.argsort(-(s['ray'][..., 2].astype(np.float32) * s['seen']).mean((1, 2)), kind='stable')[:n])


def marks(mine, s):
    """What the round is judged by. `holes known` leaves out the cells whose truth nobody knows."""
    g, t = agree(mine, s), tidy(mine['kind'])
    k = np.where(s['sure'] > 0, mine['kind'], KINDS.index('wall'))
    return {'found': g['mean found'], 'corners': t['corners'], 'holes': t['holes'], 'holes known': tidy(k)['holes'], 'relief': g['relief within a cell'],
            'colour': g['colour off'], 'kinds': g['found']}


def summary(scores, fronts=None):
    """One line of a table: means over real walls (holes: the sum), of `fronts` if given, and over held made-up ones."""
    mean = lambda q: round(float(np.mean([x for x in q if x is not None])), 3) if any(x is not None for x in q) else None
    real, made = ([g for n, g in scores.items() if (seed(n) is not None) == q and (q or not fronts or front(n) in fronts)] for q in (False, True))
    row = {'found': mean([g['found'] for g in real]), 'corners': mean([g['corners'] for g in real]), 'holes': round(sum(g['holes'] for g in real), 1),
           'holes known': round(sum(g['holes known'] for g in real), 1), 'relief': mean([g['relief'] for g in real])}
    return row | {f'made {k}': mean([g[k] for g in made]) for k in ('found', 'corners', 'holes', 'relief')}


def table(out, fronts=None):
    rows = {}
    for p in sorted(pathlib.Path(out).glob('*.json')):
        rows[p.stem] = summary(json.loads(p.read_text()), fronts=fronts)
    if rows:
        keys = list(next(iter(rows.values())))
        print('run'.ljust(30), ' '.join(k.rjust(12) for k in keys))
        for n, r in rows.items():
            print(n.ljust(30), ' '.join(str(r[k]).rjust(12) for k in keys))


try:
    import torch
    import torch.nn.functional as F
    from torch import nn

    import probe as P
except ImportError:         # the machine that only tests and draws
    torch = None


if torch:
    GPU, DIM = 'cuda', P.DIM

    # features ----------------------------------------------------------------------------------------------------------
    def basis(store, files):
        net, r, some = P.Backbone(), np.random.default_rng(0), []
        for i in r.permutation(len(files))[:40]:
            s = small(load(files[i]))
            v = r.permutation(len(s['rgb']))[:2]
            f = net(s['rgb'][v], s['seen'][v])[torch.from_numpy(s['seen'][v])]
            some.append(f[torch.from_numpy(r.permutation(len(f))[:3000])].float())
        f = torch.cat(some).to(GPU).double()
        mean = f.mean(0)
        value, vector = torch.linalg.eigh((f - mean).T @ (f - mean) / len(f))
        to = vector[:, -DIM:].flip(1)
        store.mkdir(parents=True, exist_ok=True)
        torch.save({'mean': mean.float(), 'to': (to / value[-DIM:].mean().sqrt()).float()}, store / 'basis.pt')

    class Eye(P.Backbone):
        """The backbone for a batch of crops, four blocks of it open to training; or a whole wall at twice the size."""

        def __init__(self, to):
            super().__init__()
            self.net.requires_grad_(False)
            layers = self.net.layers if hasattr(self.net, 'layers') else self.net.encoder.layer
            self.to, self.low, self.top = to, layers[:8], layers[8:]
            self.top.float().requires_grad_(True)

        def kept(self):
            return {'to': self.to, 'top': {k: q.half().cpu() for k, q in self.top.state_dict().items()}}

        def crops(self, rgb, seen):
            b, v, h, w = seen.shape
            x, on = rgb.flatten(0, 1).permute(0, 3, 1, 2).float() / 255, seen.flatten(0, 1)[:, None].float()
            on = F.interpolate(on, x.shape[-2:])
            x = F.interpolate((x * on + self.mean * (1 - on) - self.mean) / self.std, scale_factor=14 / PX, mode='bilinear', align_corners=False)
            some = seen.flatten(1).view(b * v, -1).any(1)           # views that are only padding are not looked at
            first = lambda q: q[0] if isinstance(q, tuple) else q
            with torch.no_grad():
                low = self.net.embeddings(x[some].half())
                for layer in self.low:
                    low = first(layer(low))
            high = low
            for layer in self.top:
                high = first(layer(high))
            got = torch.cat([F.layer_norm(q[:, self.skip:].float(), (P.WIDE,)) for q in (low, high)], -1)
            got = (got - self.to['mean']) @ self.to['to']
            return torch.zeros(b * v, h * w, DIM, device=GPU).index_put((some.nonzero()[:, 0],), got).view(b, v, h, w, DIM)

    @torch.no_grad()
    def finer(net, rgb, seen, to, keep=DIM // 4):
        """Four patches a cell side by side, the first `keep` numbers of each. Tiles of 32 cells, their rims dropped."""
        v, h, w = seen.shape
        out = torch.zeros(v, h, w, 4 * keep, dtype=torch.half)
        x = torch.from_numpy(rgb).permute(0, 3, 1, 2)
        on = torch.from_numpy(np.ascontiguousarray(seen))[:, None].float()
        side, rim = 32, 4
        for y0 in range(0, h, side - 2 * rim):
            for x0 in range(0, w, side - 2 * rim):
                a, b = (slice(max(q - rim, 0), min(q + side - rim, n)) for q, n in ((y0, h), (x0, w)))
                i, j = slice(y0, min(y0 + side - 2 * rim, h)), slice(x0, min(x0 + side - 2 * rim, w))
                m = F.interpolate(on[:, :, a, b].to(GPU), scale_factor=float(PX))
                img = (x[:, :, a.start * PX:a.stop * PX, b.start * PX:b.stop * PX].to(GPU).float() / 255 * m + net.mean * (1 - m) - net.mean) / net.std
                img = F.interpolate(img, scale_factor=28 / PX, mode='bilinear', align_corners=False).half()
                hid = net.net(img, output_hidden_states=True).hidden_states
                got = torch.cat([F.layer_norm(hid[k][:, net.skip:].float(), (P.WIDE,)) for k in P.LAYERS], -1)
                got = ((got - to['mean']) @ to['to'][:, :keep]).view(v, 2 * (a.stop - a.start), 2 * (b.stop - b.start), keep)
                got = got.unflatten(1, (-1, 2)).unflatten(3, (-1, 2)).permute(0, 1, 3, 2, 4, 5).flatten(3)
                out[:, i, j] = got[:, i.start - a.start:i.stop - a.start, j.start - b.start:j.stop - b.start].half().cpu()
        return out.numpy()

    def features_fine(store, parts):
        net, to, t = P.Backbone(), torch.load(store / 'basis.pt', map_location=GPU), time.time()
        for part, folder in parts:
            for p in sorted(pathlib.Path(folder).glob('*.npz')):
                at = store / part / f'{p.stem}-0-fine.npy'
                if at.exists():
                    continue
                with np.load(store / part / f'{p.stem}.npz') as f:
                    s = {k: f[k] for k in ('seen', 'ray')}
                v = squarest(s)
                np.save(at, finer(net, np.load(store / part / f'{p.stem}-0-rgb.npy', mmap_mode='r')[v], s['seen'][v], to))
                print(f'{time.time() - t:.0f} s {p.stem} fine', flush=True)

    def pictures(store, parts):
        """All that `tune` needs: the sheets without their pictures, and the pictures as they are. No features."""
        if not (store / 'basis.pt').exists():
            basis(store, [p for part, folder in parts for p in sorted(pathlib.Path(folder).glob('*.npz')) if part != 'real'])
        for part, folder in parts:
            (store / part).mkdir(parents=True, exist_ok=True)
            for p in sorted(pathlib.Path(folder).glob('*.npz')):
                s = small(load(p))
                np.save(store / part / f'{p.stem}-0-rgb.npy', s.pop('rgb'))
                np.savez(store / part / f'{p.stem}.npz', **s)

    def features(store, parts, occluders=None, copies=(0, 1, 2, 3)):
        """STORE/PART/NAME.npz holds a sheet without its pictures; NAME-K.npy and NAME-K-rgb.npy the features and pictures of copy K."""
        files = [p for part, folder in parts for p in sorted(pathlib.Path(folder).glob('*.npz')) if part != 'real']
        if not (store / 'basis.pt').exists():
            basis(store, files)
        net, to = P.Backbone(), torch.load(store / 'basis.pt', map_location=GPU)
        things = [(p.name.split('-')[0], cv2.imread(str(p), cv2.IMREAD_UNCHANGED)) for p in sorted(pathlib.Path(occluders).glob('*.png'))] if occluders else []

        def ready(job):
            part, p, k = job
            s = small(load(p))
            rgb = s.pop('rgb')
            if k == 0:
                (store / part).mkdir(parents=True, exist_ok=True)
                np.savez(store / part / f'{p.stem}.npz', **s)
            if k > 1:
                rgb = stir(rgb, s['seen'], np.random.default_rng([k, *p.stem.encode()]), things)
            turn = -1 if flipped(k) else 1
            return np.ascontiguousarray(rgb[:, :, ::turn]), np.ascontiguousarray(s['seen'][:, :, ::turn])

        jobs = [(part, p, k) for k in copies for part, folder in parts for p in sorted(pathlib.Path(folder).glob('*.npz')) if not (store / part / f'{p.stem}-{k}.npy').exists()]
        t, hands = time.time(), ThreadPoolExecutor(8)
        ahead = [hands.submit(ready, j) for j in jobs[:8]]
        for n, (part, p, k) in enumerate(jobs):
            rgb, seen = ahead.pop(0).result()
            if n + 8 < len(jobs):
                ahead.append(hands.submit(ready, jobs[n + 8]))
            f = net(rgb, seen, to).numpy()
            np.save(store / part / f'{p.stem}-{k}-rgb.npy', rgb)
            np.save(store / part / f'{p.stem}-{k}.npy', f)          # last: its being there says the copy is whole
            if n % 10 == 0 or n + 1 == len(jobs):
                print(f'{time.time() - t:.0f} s, {n + 1} of {len(jobs)}: {part} {p.stem} copy {k}', flush=True)

    class Walls:
        """Walls of one part, read from disk as crops. The system keeps the files in memory by itself."""

        def __init__(self, store, part, names, test=(), ideas=()):
            self.s = []
            for n in names:
                with np.load(store / part / f'{n}.npz') as f:
                    s = {k: f[k] for k in READ + ANSWER if k in f}
                s['name'], s['use'] = n, usable(n, s['relief'].shape[1], test)
                for k in range(4):
                    if (store / part / f'{n}-{k}.npy').exists():
                        s[k] = tuple(np.load(store / part / f'{n}-{k}{q}.npy', mmap_mode='r') for q in ('', '-rgb'))
                if 'tune' in ideas:
                    rgb = np.load(store / part / f'{n}-0-rgb.npy', mmap_mode='r')
                    s |= {0: (None, rgb), 1: (None, rgb[:, :, ::-1])}
                if {'six', 'fine'} & set(ideas):
                    v = squarest(s)
                    f, rgb = (np.asarray(q)[v] for q in s[0])
                    if 'fine' in ideas:
                        f = np.concatenate([f, np.load(store / part / f'{n}-0-fine.npy')], -1)
                    s |= {'seen': s['seen'][v], 'ray': s['ray'][v], 0: (f, rgb)}
                    for k in (1, 2, 3):
                        s.pop(k, None)
                self.s.append(s)

        def part(self, s, k, rows, cols, ids):
            """A crop in the wall's own columns, out of copy k. Mirrored copies come mirrored."""
            w, turn = s['relief'].shape[1], flipped(k)
            c = slice(w - cols.stop, w - cols.start) if turn else cols
            f, rgb = s[k]
            b = {} if f is None else {'f': np.stack([f[i, rows, c] for i in ids])}
            b |= {'rgb': np.stack([rgb[i, rows.start * PX:rows.stop * PX, c.start * PX:c.stop * PX] for i in ids]),
                  'seen': s['seen'][ids][:, rows, cols] & s['use'][cols], 'ray': s['ray'][ids][:, rows, cols].copy(),
                  'relief': np.where(s['use'][cols], s['relief'][rows, cols], np.nan)}
            b |= {q: s[q][rows, cols] for q in ANSWER if q in s}
            if 'sure' in b:
                b['sure'] = b['sure'] * s['use'][cols]
            if turn:
                b = {q: a if q in ('f', 'rgb') else (a[:, :, ::-1] if q in ('seen', 'ray') else a[:, ::-1]) for q, a in b.items()}
                b['ray'] = b['ray'] * np.float16([-1, 1, 1])
            (ch, cw), h2, w2, v = CROP, rows.stop - rows.start, cols.stop - cols.start, len(ids)
            out = {}
            for q, a in b.items():          # a wall smaller than a crop is padded with cells nobody sees or asks about
                z, many = (PX if q == 'rgb' else 1), q in ('f', 'rgb', 'seen', 'ray')
                to = np.full(((VIEWS,) if many else ()) + (ch * z, cw * z) + a.shape[3 if many else 2:], np.nan if q == 'relief' else 0, a.dtype)
                to[(slice(v),) * many + (slice(h2 * z), slice(w2 * z))] = a
                out[q] = torch.from_numpy(to)
            return out

        def draw(self, r, stirred=0., pair=False):
            s = self.s[r.integers(len(self.s))]
            (ch, cw), (v, h, w) = CROP, s['ray'].shape[:3]
            for _ in range(20):
                y, x = int(r.integers(min(0, h - ch), max(0, h - ch) + 1)), int(r.integers(min(0, w - cw), max(0, w - cw) + 1))
                rows, cols = slice(max(y, 0), min(y + ch, h)), slice(max(x, 0), min(x + cw, w))
                if 'sure' not in s or (s['sure'][rows, cols] * s['use'][cols]).astype(np.float32).mean() > .15:
                    break
            some = s['seen'][:, rows, cols].mean((1, 2))
            least = 2 if stirred else 3
            ids = [int(i) for i in r.permutation(v) if some[i] > .02] or [0]
            turn = int(r.random() < .5 and (3 if pair else 1) in s)
            if pair:        # the same crop for the teacher, clean and from as many views as fit, and for the student
                few = ids[:int(r.integers(2, VIEWS + 1))]
                return self.part(s, turn, rows, cols, ids[:VIEWS]), self.part(s, 2 + turn, rows, cols, few)
            return self.part(s, turn + 2 * (r.random() < stirred and 2 + turn in s), rows, cols, ids[:int(r.integers(least, VIEWS + 1))])

    # the net -----------------------------------------------------------------------------------------------------------
    class Along(nn.Module):
        """Each cell looks along its row and its column."""

        def __init__(self, d, heads=4):
            super().__init__()
            self.heads, self.n, self.q, self.o = heads, nn.ModuleList(nn.GroupNorm(1, d) for _ in range(2)), nn.ModuleList(nn.Conv2d(d, 3 * d, 1) for _ in range(2)), nn.ModuleList(nn.Conv2d(d, d, 1) for _ in range(2))
            self.place = nn.ModuleList(P.Block(d) for _ in range(2))

        def forward(self, x):
            b, d, h, w = x.shape
            for i in range(2):
                q = self.q[i](self.n[i](x)).view(b, 3, self.heads, d // self.heads, h, w)
                q = q.permute(1, 0, 4, 2, 5, 3) if i == 0 else q.permute(1, 0, 5, 2, 4, 3)          # rows, then columns: 3, b, line, heads, cells, numbers
                y = F.scaled_dot_product_attention(*q.flatten(1, 2).contiguous()).unflatten(0, (b, -1))          # b, line, heads, cells, numbers
                y = y.permute(0, 2, 4, 1, 3) if i == 0 else y.permute(0, 2, 4, 3, 1)
                x = self.place[i](x + self.o[i](y.flatten(1, 2)))
            return x

    class Shift(nn.Module):
        """How well the views agree on a cell, for each depth it might stand at."""

        def __init__(self, d, c=24, groups=4):
            super().__init__()
            self.groups = groups
            self.see = nn.Sequential(nn.Conv2d(3, 32, 4, 2, 1), nn.GELU(), nn.Conv2d(32, 48, 4, 2, 1), nn.GELU(), nn.Conv2d(48, c, 3, padding=1))     # two a cell
            self.volume = nn.Sequential(nn.Conv3d(groups + 1, 16, 3, padding=1), nn.GELU(), nn.Conv3d(16, 16, 3, padding=1), nn.GELU(), nn.Conv3d(16, 1, 3, padding=1))
            self.tail = nn.Sequential(nn.Conv2d(2 * len(DEPTHS), d, 1), nn.GELU(), nn.Conv2d(d, d, 1))

        def forward(self, rgb, seen, ray):
            b, v, h, w = seen.shape
            x = rgb.flatten(0, 1).permute(0, 3, 1, 2).float() / 255
            on = seen.flatten(0, 1).float()[:, None]
            x = x - F.avg_pool2d(F.pad(x, (16, 16, 16, 16), mode='replicate'), 33, 1)         # each view's own light taken out
            g = F.normalize(self.see(x * 4).float(), dim=1)
            r = ray.flatten(0, 1).float()
            out = r[..., 2].clamp(min=.2)
            yy, xx = torch.meshgrid(torch.arange(h, device=g.device) + .5, torch.arange(w, device=g.device) + .5, indexing='ij')
            score = []
            for d in DEPTHS:        # a cell d out of the line shows on it moved away from the camera
                at = torch.stack([(xx - d * r[..., 0] / out) / w * 2 - 1, (yy + d * r[..., 1] / out) / h * 2 - 1], -1)
                a = F.grid_sample(g, at, align_corners=False)
                m = (F.grid_sample(on, at, mode='nearest', align_corners=False) * on * (r[..., 2] > .15)[:, None]).view(b, v, 1, h, w)
                a = a.view(b, v, -1, h, w) * m
                n = m.sum(1)
                total = a.sum(1)            # mean agreement of two different views, group by group
                pairs = (total ** 2 - (a ** 2).sum(1)).unflatten(1, (self.groups, -1)).sum(2) / (n * (n - 1)).clamp(min=1) * self.groups
                score.append(torch.cat([pairs * (n > 1), n / v], 1))
            score = torch.stack(score, 2)           # b, groups + 1, depths, h, w
            each = self.volume(score)[:, 0]
            return self.tail(torch.cat([each.softmax(1) * 8, score[:, :-1].mean(1)], 1)), each

    def moved(x, ray, depth):
        """Pictures (b v, c, h z, w z) as they would be if what stands `depth` (b, h, w) cells out of the line stood on it."""
        (n, _, hz, wz), (h, w) = x.shape, depth.shape[-2:]
        r, d = ray.flatten(0, 1).float(), depth.repeat_interleave(n // len(depth), 0)
        go = torch.stack([-d * r[..., 0], d * r[..., 1]], 1) / r[..., 2].clamp(min=.2)[:, None]        # cells along, cells down
        go = F.interpolate(go, (hz, wz), mode='nearest')
        yy, xx = torch.meshgrid((torch.arange(hz, device=x.device) + .5) / hz * 2 - 1, (torch.arange(wz, device=x.device) + .5) / wz * 2 - 1, indexing='ij')
        return F.grid_sample(x.float(), torch.stack([xx + go[:, 0] * 2 / w, yy + go[:, 1] * 2 / h], -1), align_corners=False)

    class Reader(nn.Module):
        def __init__(self, ideas, d=128):
            super().__init__()
            self.ideas, k = set(ideas), len(KINDS)
            self.f = nn.Sequential(nn.Dropout(.1), nn.Linear(DIM * (2 if 'fine' in ideas else 1), d))
            self.p = nn.Sequential(nn.Conv2d(3, 32, 4, 2, 1), nn.GroupNorm(4, 32), nn.GELU(), nn.Conv2d(32, 64, 4, 2, 1), nn.GroupNorm(4, 64), nn.GELU(), nn.Conv2d(64, d, 4, 2, 1))
            self.r = nn.Linear(4, d)
            self.view = nn.Sequential(P.Block(d), P.Block(d))
            self.key, self.val, self.ask, self.join = nn.Linear(d, d), nn.Linear(d, d), nn.Linear(d, d), nn.Linear(d, d)
            self.lidar = nn.Conv2d(3, d, 3, padding=1)
            self.one, self.down, self.two, self.deeper, self.three = P.Block(d), nn.Conv2d(d, d, 2, 2), nn.Sequential(P.Block(d), P.Block(d)), nn.Conv2d(d, d, 2, 2), nn.Sequential(P.Block(d), P.Block(d))
            self.last = nn.Sequential(P.Block(d), nn.GroupNorm(1, d))
            self.kind, self.out, self.colour = nn.Conv2d(d, 4 * k if 'sub' in ideas else k, 1), nn.Conv2d(d, 1, 1), nn.Conv2d(d, 3, 1)
            if 'line' in ideas:
                self.line = nn.Sequential(nn.Conv2d(d, d, 3, padding=1), nn.GELU(), nn.Conv2d(d, 2, 1))          # below a cell, to its right
            if 'wide' in ideas:
                self.along = nn.ModuleList([Along(d), Along(d)])
            if 'shift' in ideas:
                self.shift = Shift(d)
            if 'tell' in ideas:
                self.told = nn.Embedding(k, d)          # 0, unknown: not told
                self.more = nn.Sequential(P.Block(d), P.Block(d))

        def look(self, f, rgb, seen, ray, relief):
            """Everything the views say, one vector a cell; and the agreement at each depth."""
            b, v, h, w = seen.shape
            each = None
            if 'shift' in self.ideas:
                more, each = self.shift(rgb, seen, ray)
            if 'align' in self.ideas:
                depth = (each.detach().float().softmax(1) * torch.tensor(DEPTHS, device=f.device, dtype=torch.float)[:, None, None]).sum(1)
                rgb = moved(rgb.flatten(0, 1).permute(0, 3, 1, 2).float(), ray, depth).permute(0, 2, 3, 1).unflatten(0, (b, v))
                f = moved(f.flatten(0, 1).permute(0, 3, 1, 2), ray, depth).permute(0, 2, 3, 1).unflatten(0, (b, v))
                seen = (moved(seen.flatten(0, 1)[:, None].float(), ray, depth)[:, 0] > .5).unflatten(0, (b, v))
            on = seen.float()
            x = self.r(torch.cat([ray.float(), on[..., None]], -1)) + self.f(f.float())
            x = x.flatten(0, 1).permute(0, 3, 1, 2) + self.p(rgb.flatten(0, 1).permute(0, 3, 1, 2).float() / 127.5 - 1)
            x = self.view(x * on.flatten(0, 1)[:, None]).permute(0, 2, 3, 1).reshape(b, v, h, w, -1)
            ask = self.ask((x * on[..., None]).sum(1) / on.sum(1).clamp(min=1)[..., None])
            q, k, u = (y.unflatten(-1, (4, -1)) for y in (ask, self.key(x), self.val(x)))
            weight = (q[:, None] * k).sum(-1) / math.sqrt(q.shape[-1])
            weight = weight.masked_fill(~seen[..., None], -1e4).float().softmax(1) * on[..., None]
            y = (ask + self.join((weight[..., None] * u).sum(1).flatten(-2))).permute(0, 3, 1, 2)
            got = torch.isfinite(relief) & ('dry' not in self.ideas)
            y = y + self.lidar(torch.stack([torch.where(got, relief, 0).float().clamp(-2, 2), got.float(), (on.sum(1) > 0).float()], 1))
            return y if each is None else y + more, each

        def say(self, y, told=None):
            h, w = y.shape[-2:]
            if 'tell' in self.ideas:
                y = self.more(y + self.told(torch.zeros_like(y[:, 0], dtype=torch.long) if told is None else told).permute(0, 3, 1, 2))
            y = self.one(y)
            z = F.pad(y, (0, -w % 4, 0, -h % 4))
            low = self.two(self.down(z))
            deep = self.deeper(low)
            if 'wide' in self.ideas:
                low = self.along[0](low)
                deep = self.along[1](deep)
            low = low + F.interpolate(self.three(deep), scale_factor=2., mode='bilinear')
            y = self.last(y + F.interpolate(low, scale_factor=2., mode='bilinear')[..., :h, :w])
            kind = self.kind(y).float()
            if 'sub' in self.ideas:
                kind = kind.unflatten(1, (4, -1)).log_softmax(2).logsumexp(1) - math.log(4)
            return kind, self.out(y)[:, 0].float() * 4, self.colour(y).sigmoid().float(), self.line(y).float() if 'line' in self.ideas else None

        def forward(self, b, told=None):
            y, each = self.look(*(b[q] for q in ('f', 'rgb', 'seen', 'ray', 'relief')))
            return *self.say(y, told), each

    def oklab(rgb):
        """Linear RGB as OKLab."""
        lms = rgb.clamp(min=0) @ torch.tensor([[.4122214708, .5363325363, .0514459929], [.2119034982, .6806995451, .1073969566], [.0883024619, .2817188376, .6299787005]], device=rgb.device).T
        return lms ** (1 / 3) @ torch.tensor([[.2104542553, .7936177850, -.0040720468], [1.9779984951, -2.4285922050, .4505937099], [.0259040371, .7827717662, -.8086757660]], device=rgb.device).T

    # training ----------------------------------------------------------------------------------------------------------
    class Pause(Exception):
        """A training stopped by the clock, its state on disk. The same command goes on with it."""

    class Keep:
        """Where a run that may be stopped keeps its state, and when it must stop: at a time, or (for the test) after so many
        steps of one net."""

        def __init__(self, folder, seconds=None, steps=None):
            self.folder, self.stop, self.steps = pathlib.Path(folder), time.time() + seconds if seconds else math.inf, steps
            self.folder.mkdir(parents=True, exist_ok=True)

        def due(self, done):
            return time.time() > self.stop or (self.steps is not None and done >= self.steps)

    def tell(b, r):
        """Part of the answer, as the rounds of `answer` would have it: none of it half the time, some of it wrong."""
        kind = b['kind'].long()
        n, h, w = kind.shape
        share = torch.rand(n, 1, 1, device=GPU) * (torch.rand(n, 1, 1, device=GPU) < .6)
        fine, rough = torch.rand(n, h, w, device=GPU), F.interpolate(torch.rand(n, 1, h // 4, w // 4, device=GPU), (h, w), mode='nearest')[:, 0]
        on = (torch.where(torch.rand(n, 1, 1, device=GPU) < .5, fine, rough) < share) & (b['sure'] > 0)
        near = torch.roll(kind, (int(r.integers(-2, 3)), int(r.integers(-2, 3))), (1, 2))          # mistakes are mostly lines in the wrong place
        wrong = torch.rand(n, h, w, device=GPU) < .1
        return torch.where(on, torch.where(wrong, near, kind), 0), on & ~wrong

    def shifted(kind, target, weight, ask, side=8):
        """Cross entropy where each piece of the wall, `side` cells wide, is compared with the truth as it is and moved by one cell
        along or up, and the best fit counts. Pieces overlap, so a bar stays one bar from piece to piece."""
        each, count = [], []
        for dy, dx in ((0, 0), (0, 1), (0, -1), (1, 0), (-1, 0)):
            q, k = (torch.roll(a, (dy, dx), (1, 2)) for a in (target, ask))
            k = k * (weight[q] > 0)
            e = F.cross_entropy(kind, q, weight=weight, reduction='none') * k
            e, n = (F.avg_pool2d(F.pad(a[:, None], (side // 2,) * 4), side, side // 2) for a in (e, weight[q] * k))
            each.append(e / n.clamp(min=1e-6) + (.02 if dy or dx else 0) + (n < 1e-6) * 1e3)           # as it is, unless moving it helps
            count.append(n)
        each, count = torch.stack(each), torch.stack(count)
        best = each.argmin(0, keepdim=True)
        e, n = each.gather(0, best)[0], count.gather(0, best)[0]
        return torch.where(n > 1e-6, e * n, 0).sum() / n.sum().clamp(min=1e-6)

    def loss(got, b, weight, ideas, given=None):
        kind, out, colour, line, each = got
        target = b['kind'].long()
        sure = b['sure'].float() * torch.where(b['shown'], 1., .3)
        ask = sure if given is None else sure * ~given
        e = shifted(kind, target, weight, ask) if 'near' in ideas else (F.cross_entropy(kind, target, weight=weight, reduction='none') * ask).sum() / (ask * weight[target]).sum().clamp(min=1)
        real = sure
        off = b['out'].float().clamp(-P.FAR, P.FAR)
        m = real.sum().clamp(min=1)
        e = e + .3 * (F.smooth_l1_loss(out, off, reduction='none') * real * torch.where(off.abs() > 1, 3., 1.)).sum() / m
        e = e + 2 * ((colour - b['colour'].float().permute(0, 3, 1, 2).clamp(min=1e-4) ** (1 / 2.2)).abs().mean(1) * real * (target != P.NOT)).sum() / m
        if 'edge' in ideas:
            p = kind.softmax(1)
            for a, c in (((slice(None), slice(1, None)), (slice(None), slice(None, -1))), ((slice(None), slice(None), slice(1, None)), (slice(None), slice(None), slice(None, -1)))):
                same = (p[(a[0], slice(None), *a[1:])] * p[(c[0], slice(None), *c[1:])]).sum(1).clamp(1e-4, 1 - 1e-4)
                k, q = sure[a] * sure[c], (target[a] == target[c]).float()
                bce = -(q * same.log() + (1 - q) * (1 - same).log())
                for half in (q, 1 - q):         # lines and flat parts count alike
                    e = e + .25 * (bce * k * half).sum() / (k * half).sum().clamp(min=1)
        if line is not None:
            lab, off = oklab(b['colour'].float()), (target == P.NOT) | (target == 0)
            for i, (a, c) in enumerate(((np.s_[:, :-1], np.s_[:, 1:]), (np.s_[:, :, :-1], np.s_[:, :, 1:]))):        # as `lines` of the shapes step tells them
                differ = (b['out'][a] != b['out'][c]) | ((lab[a] - lab[c]).norm(dim=-1) > .05)
                true = ((target[a] != target[c]) | differ & ~(off[a] & off[c])).float()
                k = sure[a] * sure[c] * (1 + 2 * true)
                e = e + .3 * (F.binary_cross_entropy_with_logits(line[:, i][a], true, reduction='none') * k).sum() / k.sum().clamp(min=1)
        if each is not None:
            true = (b['out'].float()[..., None] - torch.tensor(DEPTHS, device=GPU, dtype=torch.float)).abs().argmin(-1)
            k = sure * (target != P.NOT) * torch.where(b['out'].abs() > 1, 3., 1.)
            e = e + .2 * (F.cross_entropy(each.float(), true, reduction='none') * k).sum() / k.sum().clamp(min=1)
        return e

    def train(parts, blank, ideas, seed, steps, eye=None, start=None, keep=None, at=None):
        """`parts` take turns in a batch. Returns the net and the running average of its weights. With `start`, the nets a run
        before this one ended with, it goes on from there at half the rate; `eye` carries its own blocks on. With `keep`, the
        whole state goes to its file `at` when the time is up, and a later call with the same arguments goes on from it."""
        torch.manual_seed(seed)
        net = Reader(ideas).to(GPU)
        mean = Reader(ideas).to(GPU).eval().requires_grad_(False)
        mean.load_state_dict(net.state_dict())
        if start:
            net.load_state_dict(start[0], strict=False)         # an answer the start did not give begins fresh
            mean.load_state_dict(net.state_dict())
        quick, steady = torch.compile(net), torch.compile(mean)       # twice as fast on an L4; crops are all of one size
        groups, rates = [{'params': list(net.parameters())}], [1e-3]
        if eye:
            groups, rates = groups + [{'params': [p for p in eye.net.parameters() if p.requires_grad]}], rates + [2e-5]
        rates = [q / 2 for q in rates] if start else rates
        opt = torch.optim.AdamW(groups, 1e-3, weight_decay=.05, fused=True)
        plan = torch.optim.lr_scheduler.OneCycleLR(opt, rates, steps, pct_start=.1)
        share = sum(np.bincount(s['kind'][(s['sure'] > 0) & s['use']].ravel(), minlength=len(KINDS)) / len(p.s) for p in parts for s in p.s)
        share = share / share.sum()
        weight = torch.tensor(np.where(share > 0, np.clip(share, 1e-3, 1) ** (-.25 if 'even' in ideas else -.5), 0), dtype=torch.float32, device=GPU)
        weight = weight / weight[weight > 0].min()
        stirred = .75 if 'stir' in ideas else 0.

        def draw(n):
            q = np.random.default_rng([7, seed, n])
            crops = [parts[(i + n) % len(parts)].draw(q, stirred) for i in range(BATCH)]
            b = {k: torch.stack([c[k] for c in crops]).pin_memory() for k in crops[0]}
            if blank is None or n < steps // 2:
                return b, None
            pairs = [blank.draw(q, 1., pair=True) for _ in range(BATCH)]
            return b, [{k: torch.stack([c[i][k] for c in pairs]).pin_memory() for k in pairs[0][i]} for i in (0, 1)]

        scale = torch.amp.GradScaler(GPU, enabled=P.HALF == torch.float16)
        hands, ahead, curve, r = ThreadPoolExecutor(4), [], [], np.random.default_rng(seed)
        up = lambda b: {k: q.to(GPU, non_blocking=True) for k, q in b.items()}
        begin, at = 0, keep and keep.folder / f'{at}.ckpt'
        if at and at.exists():          # after every net is built: building draws numbers too
            s = torch.load(at, map_location='cpu', weights_only=False)
            net.load_state_dict(s['net'])
            mean.load_state_dict(s['mean'])
            opt.load_state_dict(s['opt'])
            plan.load_state_dict(s['plan'])
            if s['scale']:
                scale.load_state_dict(s['scale'])
            if eye:
                eye.top.load_state_dict(s['top'])
            torch.set_rng_state(s['torch'])
            torch.cuda.set_rng_state(s['cuda'])
            r.bit_generator.state, curve, begin = s['numpy'], s['curve'], s['step']
            print(f'goes on at step {begin} of {steps}', flush=True)
        for n in range(begin, steps):
            while len(ahead) < 8 and n + len(ahead) < steps:
                ahead.append(hands.submit(draw, n + len(ahead)))
            b, free = ahead.pop(0).result()
            b = up(b)
            light = torch.exp(torch.randn(BATCH, VIEWS, 1, 1, 3, device=GPU) * .05 + torch.randn(BATCH, VIEWS, 1, 1, 1, device=GPU) * .15)
            b['rgb'] = (b['rgb'].float() * light).clamp(0, 255)
            if stirred:
                b['f'] = b['f'].float() * (1 + .1 * torch.randn_like(b['f'][..., :1].float())) + .1 * torch.randn_like(b['f'].float())
            told, given = tell(b, r) if 'tell' in ideas else (None, None)
            with torch.autocast(GPU, P.HALF):
                if eye:
                    b['f'] = eye.crops(b['rgb'], b['seen'])
                got = quick(b, told)
            e = loss(got, b, weight, ideas, given)
            if free:
                clean, changed = map(up, free)
                with torch.no_grad(), torch.autocast(GPU, P.HALF):
                    k, o, c, *_ = steady(clean)
                top, kind = k.softmax(1).max(1)
                clean['sure'] = ((top > SURE) & (clean['seen'].any(1))).float()
                clean |= {'kind': kind, 'out': o, 'colour': (c ** 2.2).permute(0, 2, 3, 1), 'shown': torch.ones_like(kind, dtype=torch.bool)}
                told, given = tell(clean, r) if 'tell' in ideas else (None, None)
                with torch.autocast(GPU, P.HALF):
                    got = quick(changed, told)
                e = e + min(1, (n - steps // 2) / (steps / 8)) * loss(got, clean, weight, set(ideas) - {'shift', 'line'}, given)
            opt.zero_grad(set_to_none=True)
            scale.scale(e).backward()
            scale.unscale_(opt)
            nn.utils.clip_grad_norm_(net.parameters(), 1.)
            scale.step(opt)
            scale.update()
            plan.step()
            with torch.no_grad():
                torch._foreach_lerp_(list(mean.parameters()), list(net.parameters()), max(.01, 1 / (n + 1)))
            if n % 20 == 0:
                curve.append(float(e.detach()))
            if n % 100 == 99:
                print(f'step {n + 1} of {steps}', flush=True)
            if at and n + 1 < steps and keep.due(n + 1 - begin):
                torch.save({'step': n + 1, 'net': net.state_dict(), 'mean': mean.state_dict(), 'opt': opt.state_dict(), 'plan': plan.state_dict(), 'scale': scale.state_dict(),
                            'top': eye and eye.top.state_dict(), 'torch': torch.get_rng_state(), 'cuda': torch.cuda.get_rng_state(), 'numpy': r.bit_generator.state,
                            'curve': curve}, at.with_suffix('.part'))
                at.with_suffix('.part').replace(at)
                hands.shutdown(cancel_futures=True)
                print(f'paused at step {n + 1} of {steps}', flush=True)
                raise Pause
        hands.shutdown()
        if at:
            at.unlink(missing_ok=True)
        return net.eval(), mean, curve

    @torch.no_grad()
    def answer(net, s):
        """A whole wall from all its views. With `tell`, in rounds: each keeps the surest cells, and the rest are asked again."""
        f, rgb = s[0]
        b = {'f': f, 'rgb': rgb} | {k: s[k] for k in READ}
        b = {k: torch.from_numpy(np.array(q)).to(GPU)[None] for k, q in b.items()}
        with torch.autocast(GPU, P.HALF):
            y, _ = net.look(*(b[q] for q in ('f', 'rgb', 'seen', 'ray', 'relief')))
            k, o, c, line = net.say(y)
            k[:, 0] = -1e4
            if 'tell' in net.ideas:
                told = torch.zeros_like(k[:, 0], dtype=torch.long)
                for n in range(1, ROUNDS + 1):
                    top, kind = k.softmax(1).max(1)
                    top = torch.where(told > 0, 2., top)
                    keep = int(top.numel() * (1 - math.cos(math.pi / 2 * n / ROUNDS)) if n < ROUNDS else top.numel())
                    line = top.flatten().kthvalue(top.numel() - keep + 1).values if keep else 3.
                    told = torch.where((top >= line) & (told == 0), kind, told)
                    k, o, c, line = net.say(y, told)
                    k[:, 0] = -1e4
                kind = told
            else:
                kind = k.argmax(1)
        got = {'kind': kind[0].cpu().numpy().astype(np.uint8), 'out': o[0].round().clamp(-100, 100).cpu().numpy().astype(np.int8),
               'colour': (c[0].permute(1, 2, 0) ** 2.2).cpu().numpy().astype(np.float16), 'chance': k[0].softmax(0).permute(1, 2, 0).cpu().numpy().astype(np.float16)}
        return got if line is None else got | {'line': line[0].sigmoid().cpu().numpy().astype(np.float16)}

    @torch.no_grad()
    def voted(nets, s):
        """The mean of what several nets say of a wall and of its mirror image."""
        total = None
        for k in (0, 1):
            if k not in s:
                continue
            q = {'f': s[k][0], 'rgb': s[k][1]} | {n: s[n] for n in READ}
            if flipped(k):
                q |= {'seen': s['seen'][:, :, ::-1], 'ray': s['ray'][:, :, ::-1] * np.float16([-1, 1, 1]), 'relief': s['relief'][:, ::-1]}
            b = {n: torch.from_numpy(np.array(a)).to(GPU)[None] for n, a in q.items()}
            for net in nets:
                with torch.autocast(GPU, P.HALF):
                    kind, out, colour, *_ = net(b)
                got = [kind[0].softmax(0), out[0], colour[0]]
                got = [a.flip(-1) if flipped(k) else a for a in got]
                total = got if total is None else [a + c for a, c in zip(total, got)]
        n = len(nets) * sum(k in s for k in (0, 1))
        total[0][0] = 0
        return {'kind': total[0].argmax(0).cpu().numpy().astype(np.uint8), 'out': (total[1] / n).round().clamp(-100, 100).cpu().numpy().astype(np.int8),
                'colour': ((total[2] / n).permute(1, 2, 0) ** 2.2).cpu().numpy().astype(np.float16)}

    def vote(store, out, title, runs):
        # the file of a run's fold says which fronts it left out
        made, scores, found = [n for n in names(store, 'made') if seed(n) in HELD and n[0].isdigit()], {}, {}
        for p in sorted(out.glob(f'{runs[0]}-*.pt')):
            nets = []
            for q in runs:
                kept = torch.load(out / p.name.replace(runs[0], q, 1), map_location=GPU)
                nets.append(Reader(kept['ideas']).to(GPU).eval())
                nets[-1].load_state_dict(kept['net'])
                test = kept.get('test') or [n for n in names(store, 'real') if front(n) == p.stem.rsplit('-', 1)[-1]]
            for n in [n for n in test + made if n not in found]:
                s = Walls(store, 'made' if n in made else 'real', [n]).s[0]
                found[n] = voted(nets, s)
                scores[n] = marks(found[n], s)
        np.savez_compressed(out / f'{title}.npz', **{f'{n}/{k}': a for n, m in found.items() for k, a in m.items()})
        (out / f'{title}.json').write_text(json.dumps(scores))
        print('ROW', title, summary(scores), flush=True)

    def names(store, part):
        return sorted(p.stem for p in (store / part).glob('*.npz'))

    def setting(job):
        arm, _, seed = job.partition(':')
        ideas = arm.split('+')
        if set(ideas) - set(IDEAS):
            sys.exit(f'no idea called {", ".join(set(ideas) - set(IDEAS))}. There are {", ".join(IDEAS)}')
        if 'align' in ideas and 'shift' not in ideas:
            sys.exit('align uses the depth that shift finds: ask for shift+align')
        return ideas, int(seed or 0), STEPS * (3 if 'long' in ideas else 1)

    def run(store, out, jobs, together=(), always=(), begun=None, lengths=(STEPS, AFTER), only=(), keep=None):
        """With `always`, one net first learns from the made-up sheets and the labelled walls of those fronts, which no fold reads,
        and every fold goes on from it for a few steps more: a third of the time of starting each fold anew. `only` names the folds
        to run, each by its first front. With `keep`, what is already in OUT is not made again."""
        real, made, blank = (names(store, q) for q in ('real', 'made', 'blank'))
        out.mkdir(parents=True, exist_ok=True)
        for job in jobs:
            ideas, dice, steps = setting(job)
            steps = steps * lengths[0] // STEPS
            begin = out / f'{begun}-{dice}-start.pt' if begun else None          # every seed from the start of its own seed
            if keep and not begin and (out / f'{job.replace(":", "-")}-start.pt').exists():
                begin = out / f'{job.replace(":", "-")}-start.pt'
            held = [n for n in made if seed(n) in HELD and n[0].isdigit()]         # those of the first batch, so rows stay comparable
            walls = {s['name']: s for s in Walls(store, 'real', real, ideas=ideas).s + Walls(store, 'made', held, ideas=ideas).s}
            title, t, scores, found, start, shared = job.replace(':', '-'), time.time(), ({}, {}), ({}, {}), None, None
            fresh = lambda: Eye(torch.load(store / 'basis.pt', map_location=GPU)) if 'tune' in ideas else None
            if keep:        # folds an earlier job of this run finished
                for q, end in enumerate(('', '-mean')):
                    if (out / f'{title}{end}.json').exists():
                        scores[q].update(json.loads((out / f'{title}{end}.json').read_text()))
                        with np.load(out / f'{title}{end}.npz') as f:
                            for key in f.files:
                                n, k = key.rsplit('/', 1)
                                found[q].setdefault(n, {})[k] = f[key]
            if begin:
                before = torch.load(begin, map_location=GPU)
                start, shared = tuple({k: q.float() if q.is_floating_point() else q for k, q in before[w].items()} for w in ('net', 'mean')), before.get('top', before.get('eye', {}).get('top'))
            elif always:
                eye = fresh()
                parts = [Walls(store, 'made', [n for n in made if seed(n) not in HELD], ideas=ideas), Walls(store, 'real', [n for n in real if front(n) in always], ideas=ideas)]
                net, mean, curve = train(parts, None, ideas, dice, steps, eye, keep=keep, at=f'{title}-start')
                start, shared = (net.state_dict(), mean.state_dict()), eye and {k: q.clone() for k, q in eye.top.state_dict().items()}
                torch.save({'ideas': ideas, 'test': [], 'net': start[0], 'mean': start[1]} | ({'eye': eye.kept()} if eye else {}) | ({'top': shared} if eye and keep else {}), out / f'{title}-start.pt')
                # `top` whole: `kept` halves it, and a later job must go on from what a run in one piece would
                print(job, f'start {time.time() - t:.0f} s, loss', [round(float(np.mean(q)), 2) for q in np.array_split(curve, 6)], flush=True)
            for n, (f, test, others, synth) in enumerate([(('all',), real, [], [n for n in made if seed(n) not in HELD])] if 'made' in ideas else folds(real, made, together=together, always=always)):
                if only and f[0] not in only or keep and all(q in scores[0] for q in test):
                    continue
                if keep and time.time() > keep.stop - 60:      # not worth building a net for
                    raise Pause
                parts = [Walls(store, 'made', synth, ideas=ideas)] + ([Walls(store, 'real', others, f, ideas=ideas)] if others else [])
                eye = fresh()
                if shared:
                    eye.top.load_state_dict(shared)
                net, mean, curve = train(parts, Walls(store, 'blank', blank) if 'teach' in ideas else None, ideas, dice, lengths[1] if start else steps, eye, start, keep, f'{title}-{f[0]}')
                took = time.time() - t
                todo = test + (held if n == 0 else [])         # one net is enough for the made-up ones
                if eye:
                    eye.net.half().eval()
                    for n in todo:          # each net has an eye of its own
                        walls[n][0] = eye(walls[n][0][1], walls[n]['seen'], eye.to).numpy(), walls[n][0][1]
                for q, m in enumerate((net, mean)):
                    for n in todo:
                        found[q][n] = answer(m, walls[n])
                        scores[q][n] = marks(found[q][n], walls[n])
                torch.save({'ideas': ideas, 'test': test, 'net': {k: q.half() for k, q in net.state_dict().items()}, 'mean': {k: q.half() for k, q in mean.state_dict().items()}} | ({'eye': eye.kept()} if eye else {}), out / f'{title}-{f[0]}.pt')
                for q, end in enumerate(('', '-mean')):         # after every fold, so a run cut short still says what it found
                    np.savez_compressed(out / f'{title}{end}.npz', **{f'{n}/{k}': a for n, m in found[q].items() for k, a in m.items()})
                    (out / f'{title}{end}.json').write_text(json.dumps(scores[q]))
                print(job, *f, f'{took:.0f} s, {torch.cuda.max_memory_allocated() / 1e9:.1f} GB, loss', [round(float(np.mean(curve[i:i + max(len(curve) // 6, 1)])), 2) for i in range(0, len(curve), max(len(curve) // 6, 1))], flush=True)
            for q, end in enumerate(('', '-mean')):
                print(f'ROW {title}{end} {time.time() - t:.0f} s', summary(scores[q]), flush=True)

    def final(store, out, job):
        ideas, dice, steps = setting(job)
        if 'fine' in ideas:
            sys.exit('fine can only be compared with `run` so far: `read` does not make its features')
        parts = [Walls(store, q, names(store, q), ideas=ideas) for q in ('made', 'real')]
        eye = Eye(torch.load(store / 'basis.pt', map_location=GPU)) if 'tune' in ideas else None
        net, mean, _ = train(parts, Walls(store, 'blank', names(store, 'blank')) if 'teach' in ideas else None, ideas, dice, steps, eye)
        out.mkdir(parents=True, exist_ok=True)
        torch.save({'ideas': ideas, 'net': net.state_dict(), 'mean': mean.state_dict()} | ({'eye': eye.kept()} if eye else {}), out / f'final-{job.replace(":", "-")}.pt')

    def read(weights, store, folder, out, which='mean'):
        kept = torch.load(weights, map_location=GPU)
        net, eye, to, found = Reader(kept['ideas']).to(GPU).eval(), P.Backbone(), torch.load(store / 'basis.pt', map_location=GPU), {}
        net.load_state_dict(kept[which])
        if 'eye' in kept:
            (eye.net.layers if hasattr(eye.net, 'layers') else eye.net.encoder.layer)[8:].load_state_dict(kept['eye']['top'])
            to = {k: q.to(GPU) for k, q in kept['eye']['to'].items()}
        for p in sorted(pathlib.Path(folder).glob('*.npz')):
            s = small(load(p))
            s[0] = eye(s['rgb'], s['seen'], to).numpy(), s['rgb']
            found |= {f'{p.stem}/{k}': a for k, a in answer(net, s).items()}
        np.savez_compressed(out, **found)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='what', required=True)
    q = sub.add_parser('features')
    q.add_argument('store', type=pathlib.Path)
    for part in ('made', 'real', 'blank', 'occluders'):
        q.add_argument(f'--{part}')
    q.add_argument('--copies', type=int, nargs='+', default=[0, 1, 2, 3])
    q.add_argument('--pictures', action='store_true', help='no features, only what the idea `tune` reads')
    q.add_argument('--fine', action='store_true', help='only adds the features at twice the size, for the idea `fine`')
    q = sub.add_parser('run')
    q.add_argument('store', type=pathlib.Path)
    q.add_argument('out', type=pathlib.Path)
    q.add_argument('--together', nargs='+', default=[], help='neighbours that show in one another\'s party walls, as E01,E02: left out of training together')
    q.add_argument('--always', default='', help='fronts trained on in every fold and never read, as eighth-E09,jones-E01: all folds then share one start')
    q.add_argument('--steps', type=int, nargs=2, default=[STEPS, AFTER], help='of a net begun anew (or of the shared start), and of a fold that goes on from a start')
    q.add_argument('--begun', help='with --always: go on from the start an earlier run in OUT made, named by its ideas, as tune')
    q.add_argument('--only', nargs='+', default=[], help='only these folds, each by its first front')
    q.add_argument('--keep', help='a folder for the state of the run: it can be stopped by --minutes and the same command goes on')
    q.add_argument('--minutes', type=float, help='with --keep: stop after this long, leaving `paused` in the folder')
    q.add_argument('jobs', nargs='+', help='; '.join(f'{k}: {v}' for k, v in IDEAS.items()))
    q = sub.add_parser('vote')
    q.add_argument('store', type=pathlib.Path)
    q.add_argument('out', type=pathlib.Path)
    q.add_argument('title')
    q.add_argument('runs', nargs='+')
    q = sub.add_parser('final')
    q.add_argument('store', type=pathlib.Path)
    q.add_argument('out', type=pathlib.Path)
    q.add_argument('job')
    q = sub.add_parser('read')
    q.add_argument('weights')
    q.add_argument('store', type=pathlib.Path)
    q.add_argument('folder')
    q.add_argument('out')
    q = sub.add_parser('bars')
    q.add_argument('answers', type=pathlib.Path)
    q.add_argument('out', type=pathlib.Path)
    q = sub.add_parser('table')
    q.add_argument('out')
    q.add_argument('--fronts', nargs='+', help='only these real fronts')
    a = ap.parse_args()
    if a.what == 'table':
        table(a.out, a.fronts)
    elif a.what == 'bars':
        with np.load(a.answers) as f:
            found = dict(f)
        for n in {k.rsplit('/', 1)[0] for k in found if k.endswith('/chance')}:
            found[f'{n}/kind'] = bars({k: found[f'{n}/{k}'] for k in ('kind', 'chance')})['kind']
        np.savez_compressed(a.out, **found)
    elif not torch:
        sys.exit('this needs torch: run it on a machine with a GPU')
    elif a.what == 'features':
        parts = [(q, getattr(a, q)) for q in ('real', 'made', 'blank') if getattr(a, q)]
        features_fine(a.store, parts) if a.fine else pictures(a.store, parts) if a.pictures else features(a.store, parts, a.occluders, a.copies)
    elif a.what == 'run':
        keep = Keep(a.keep, a.minutes and a.minutes * 60) if a.keep else None
        if keep:
            (keep.folder / 'paused').unlink(missing_ok=True)
        try:
            run(a.store, a.out, a.jobs, [g.split(',') for g in a.together], [f for f in a.always.split(',') if f], a.begun, a.steps, a.only, keep)
        except Pause:
            (keep.folder / 'paused').touch()
    elif a.what == 'vote':
        vote(a.store, a.out, a.title, a.runs)
    elif a.what == 'final':
        final(a.store, a.out, a.job)
    else:
        read(a.weights, a.store, a.folder, a.out)


if __name__ == '__main__':
    main()
