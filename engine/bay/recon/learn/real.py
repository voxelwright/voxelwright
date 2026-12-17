"""Sheets of real walls, cut from the photographs themselves, optionally with the answer a person gave (labels.py).

The strip, `seen` and `ray` are made as synth.py makes them, so a model cannot tell the two apart by how they were cut.
Cameras are those unroll.py settled for the front (ROOT/unrolled/ID/unrolled.json), or those in `--settled FOLDER/ID.json`.

A label is written along the outline its strips had. When the front was measured again since, `carry` moves the label to
today's outline, corner by corner. `--as-written` leaves it: look at both over a photograph before believing either.

    real.py settle ID FOLDER                 # cameras settled on today's outline, when unrolled.json has an older one
    real.py cut OUT ID-MASS ... [--settled FOLDER] [--as-written] [--labels FOLDER]
    real.py cut OUT ID-MASS ... --unlabelled  # inputs only, with the drive and time of each view
    real.py blank OUT [ID ...]               # walls nobody has read, for a model to teach itself on: no answers in them
    real.py relief SHEET ...                 # how much of each sheet the survey reached
"""
import argparse
import json
import pathlib
import sys

import cv2
import numpy as np

HERE = pathlib.Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent)]
import fronts  # noqa: E402
import labels  # noqa: E402
import unroll  # noqa: E402
import world  # noqa: E402
from sheets import ANSWER, KINDS, PX, save, wrong  # noqa: E402

CELL = .1
PARTY = 44              # cells: a party wall is 4 m, and may show the house next door
LEAST = .05             # a view that reaches less of the wall than this is left out
OUT, IN = 2.2, 2.2      # metres either side of the wall line where a return is taken for the wall's


class Wall(unroll.Strip):
    """A strip of a label's own size, PX pixels a cell. Its last column may lie a few centimetres past the wall's end."""

    def __init__(self, spec, mass, h, w):
        super().__init__(spec, mass, 0)
        self.h, self.w = h * PX, w * PX
        self.a = (np.arange(self.w) + .5) * CELL / PX
        self.y = self.y1 - (np.arange(self.h) + .5) * CELL / PX
        self.face = np.clip(np.searchsorted(self.start, self.a, side='right') - 1, 0, len(self.length) - 1)
        self.xz = self.p[self.face] + (self.a - self.start[self.face])[:, None] * self.t[self.face]


def carry(label, old, new):
    """A label whose shapes lie along an outline with corners `old`, moved to one with corners `new`."""
    if len(old) != len(new):
        raise ValueError('the outline has another number of corners: read the wall again')
    # A shape read past the wall's end keeps its size there: pressed onto the end it would be empty.
    to = lambda a: float(np.interp(a, old, new) + a - np.clip(a, old[0], old[-1]))
    moved = json.loads(json.dumps(label))
    for s in moved['shapes']:
        if 'box' in s:
            s['box'][0], s['box'][2] = to(s['box'][0]), to(s['box'][2])
        else:
            s['poly'] = [[to(a), y] for a, y in s['poly']]
    return moved


def wall_returns(wall, points, code):
    """LAS buildings (6), plus unclassified returns (1) supported by a vertical surface.
    This survey leaves buildings, wires and trees together in class 1. Keep neighbours
    beyond a strip's edges so a narrow strip can borrow evidence from the next storey."""
    lo, hi = wall.p.min(0) - IN - .5, wall.p.max(0) + OUT + .5
    near = ((points[:, 0] > lo[0]) & (points[:, 0] < hi[0]) & (points[:, 2] > lo[1]) & (points[:, 2] < hi[1])
            & (points[:, 1] > wall.y0 - 2) & (points[:, 1] < wall.y1 + 2))
    q, c = points[near], code[near]
    keep = c == 6
    keep[c == 1] = fronts.sheet(q[c == 1])
    return q[keep]


def survey(wall, h, w, points):
    """Relief: the middle of the returns in each cell, metres out of the wall line of the face they lie nearest."""
    q = points[(points[:, 1] > wall.y0) & (points[:, 1] < wall.y1)]
    lo, hi = wall.p.min(0) - OUT, wall.p.max(0) + OUT
    q = q[(q[:, [0, 2]] > lo).all(1) & (q[:, [0, 2]] < hi).all(1)]
    best, at, off = np.full(len(q), np.inf), np.zeros(len(q)), np.zeros(len(q))
    for k in range(len(wall.length)):
        v = q[:, [0, 2]] - wall.p[k]
        s, d = v @ wall.t[k], v @ wall.n[k]
        on = (s >= 0) & (s < wall.length[k]) & (d < OUT) & (d > -IN) & (abs(d) < best)
        best[on], at[on], off[on] = abs(d)[on], wall.start[k] + s[on], d[on]
    on = np.isfinite(best)
    c, r = (at[on] / CELL).astype(int), ((wall.y1 - q[on, 1]) / CELL).astype(int)
    out = np.full((h, w), np.nan, np.float16)
    ok = (r >= 0) & (r < h) & (c < w)
    cells, off = r[ok] * w + c[ok], off[on][ok]
    order = np.lexsort((off, cells))
    cells, off = cells[order], off[order]
    first = np.flatnonzero(np.r_[True, np.diff(cells) > 0]) if len(cells) else np.empty(0, int)
    last = np.r_[first[1:], len(cells)]
    for a, b in zip(first, last):
        out.flat[cells[a]] = np.median(off[a:b])
    return out


def settle(name):
    """Cameras moved until the views agree on today's outline, from the views unroll.py already picked."""
    spec = json.loads((world.ROOT / f'fronts/{name}.json').read_text())
    ids = json.loads((world.ROOT / f'unrolled/{name}/unrolled.json').read_text())['views']
    strips = [unroll.Strip(spec, k, 0) for k, m in enumerate(spec['masses']) if not m.get('slab')]
    panos = [cv2.imread(str(world.ROOT / f'orig/{i}.jpg')) for i in ids]
    now, report = unroll.agree(strips, unroll.cameras(), ids, panos)
    return {'views': ids, 'disagreement': report, 'cameras': {i: {'centre': c.tolist(), 'R': R.tolist()} for i, (c, R) in zip(ids, now)}}


def beside_labelled(name, index, labelled):
    """Whether a front touches one that has labels: its party walls may show that one."""
    at = {f['id']: f for f in index['fronts']}
    a = at[name]
    return any(at[q]['side'] == a['side'] and at[q]['street'][0] < a['street'][1] + 4 and at[q]['street'][1] > a['street'][0] - 4 for q in labelled if q != name)


def trim(s, n):
    """A sheet without the `n` columns at either end."""
    part = {'rgb': lambda q: q[:, :, n * PX:-n * PX], 'seen': lambda q: q[:, :, n * PX:-n * PX], 'ray': lambda q: q[:, :, n:-n], 'turn': lambda q: q[n:-n]}
    return {k: part.get(k, lambda q: q[:, n:-n])(q) for k, q in s.items()}


def sheet(name, mass, label, meta, panos, lidar):
    """One wall as sheets.py wants it."""
    spec = json.loads((world.ROOT / f'fronts/{name}.json').read_text())
    if spec['masses'][mass].get('slab'):
        raise ValueError(f'{name}-{mass}: a slab is not a wall')
    if label is None:
        strip = unroll.Strip(spec, mass, 0)
        s = {}
        h, w = round((strip.y1 - strip.y0) / CELL), round(strip.start[-1] / CELL)
    else:
        s = labels.answer(label)
        h, w = s['kind'].shape
    g = Wall(spec, mass, h, w)
    if label is not None and (abs(g.start[-1] - label['length']) > .05 or abs(g.y1 - label['y'][1]) > .01):
        raise ValueError(f'{name}-{mass}: the label is for a wall {label["length"]} long under {label["y"][1]}, this one is {g.start[-1]:.3f} under {g.y1}')
    mid = np.arange(w) * PX + PX // 2
    rgb, seen, ray, ids = [], [], [], []
    for i in meta['views']:
        c, R = (np.array(meta['cameras'][i][k]) for k in ('centre', 'R'))
        sine, dist = g.seen(c)
        on = (sine >= unroll.SLANT) & (dist < unroll.FAR) & (g.a <= g.start[-1])
        if on.mean() < LEAST:
            continue
        if i not in panos:
            panos[i] = cv2.imread(str(world.ROOT / f'orig/{i}.jpg'))
        cut = g.cut(panos[i], c, R)[..., ::-1].copy()
        cut[:, ~on] = 0
        to = np.stack(np.broadcast_arrays(c[0] - g.xz[mid, 0], c[1] - (g.y1 - (np.arange(h)[:, None] + .5) * CELL), c[2] - g.xz[mid, 1]), -1)
        t, n = g.t[g.face[mid]], g.n[g.face[mid]]
        q = np.stack([to[..., 0] * t[:, 0] + to[..., 2] * t[:, 1], to[..., 1], to[..., 0] * n[:, 0] + to[..., 2] * n[:, 1]], -1)
        rgb.append(cut)
        seen.append(np.repeat(on[None], h * PX, 0))
        ray.append((q / np.linalg.norm(q, axis=-1, keepdims=True)).astype(np.float16))
        ids.append(i)
    if not ids:
        raise ValueError(f'{name}-{mass}: no view reaches the wall')
    points = wall_returns(g, *lidar)
    return {'rgb': np.stack(rgb), 'seen': np.stack(seen), 'ray': np.stack(ray), 'relief': survey(g, h, w, points),
            'turn': g.face[mid].astype(np.int16), **s}, ids


def reached(s):
    """The share of cells with a return: of all, of known ones, and of those the answer puts more than a cell off the wall line."""
    got, sure = np.isfinite(s['relief']), s['sure'] > 0
    off = sure & (abs(s['out'].astype(int)) > 1)
    return got.mean(), got[sure].mean(), got[off].mean() if off.any() else float('nan'), int((got & off).sum())


def main():
    cv2.setNumThreads(2)
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='what', required=True)
    q = sub.add_parser('settle')
    q.add_argument('id')
    q.add_argument('folder', type=pathlib.Path)
    q = sub.add_parser('cut')
    q.add_argument('out', type=pathlib.Path)
    q.add_argument('walls', nargs='+')
    q.add_argument('--unlabelled', action='store_true')
    q.add_argument('--settled', type=pathlib.Path)
    q.add_argument('--as-written', action='store_true')
    q.add_argument('--labels', type=pathlib.Path, default=world.ROOT / 'labels')
    q = sub.add_parser('blank')
    q.add_argument('out', type=pathlib.Path)
    q.add_argument('ids', nargs='*')
    q = sub.add_parser('relief')
    q.add_argument('sheets', nargs='+')
    a = ap.parse_args()
    if a.what == 'settle':
        a.folder.mkdir(parents=True, exist_ok=True)
        got = settle(a.id)
        (a.folder / f'{a.id}.json').write_text(json.dumps(got))
        print(a.id, 'patches of two views lie', np.round(got['disagreement'], 3), 'm apart, before to after')
    elif a.what == 'cut':
        a.out.mkdir(parents=True, exist_ok=True)
        lidar, panos, before = world.lidar(), {}, None
        images = world.images() if a.unlabelled else None
        for q in a.walls:
            name, mass = q.split('-')
            panos = panos if name == before else {}
            before = name
            old = json.loads((world.ROOT / f'unrolled/{name}/unrolled.json').read_text())
            own = a.settled / f'{name}.json' if a.settled else None
            meta = json.loads(own.read_text()) if own and own.exists() else old
            label = None
            if not a.unlabelled:
                label = json.loads((a.labels / f'{q}.json').read_text())
                if not a.as_written:
                    front = unroll.Strip(json.loads((world.ROOT / f'fronts/{name}.json').read_text()), int(mass), 0)
                    label = carry(label, old['strips'][int(mass)]['start'], front.start)
            s, ids = sheet(name, int(mass), label, meta, panos, lidar)
            faults = wrong(s, answer=not a.unlabelled)
            if faults:
                sys.exit(f'{q}: {"; ".join(faults)}')
            if a.unlabelled:
                drives = [{k: images[i][k] for k in ('id', 'sequence', 'captured_at')} for i in ids]
                (a.out / f'{q}.drives.json').write_text(json.dumps(drives))
                save(a.out / f'{q}.npz', s)
            else:
                np.savez_compressed(a.out / f'{q}.npz', **s)
            (a.out / f'{q}.views').write_text(' '.join(ids))
            if a.unlabelled:
                print(q, s['relief'].shape, len(ids), 'views, relief in {:.2f} of cells'.format(np.isfinite(s['relief']).mean()), flush=True)
                continue
            print(q, s['kind'].shape, len(ids), 'views, relief in {:.2f} of cells, {:.2f} of known, {:.2f} of those off the wall ({} cells)'.format(*reached(s)), flush=True)
    elif a.what == 'blank':
        a.out.mkdir(parents=True, exist_ok=True)
        lidar, index = world.lidar(), json.loads((world.ROOT / 'fronts/index.json').read_text())
        known = {p.name[:3] for p in (world.ROOT / 'labels').glob('[EW][0-9][0-9]-*.json')}
        for name in a.ids or [f['id'] for f in index['fronts']]:
            if name in known:
                continue
            spec, panos = json.loads((world.ROOT / f'fronts/{name}.json').read_text()), {}
            meta = json.loads((world.ROOT / f'unrolled/{name}/unrolled.json').read_text())
            for mass, m in enumerate(spec['masses']):
                if m.get('slab'):
                    continue
                front = unroll.Strip(spec, mass, 0)
                s, ids = sheet(name, mass, {'kind': 'unknown', 'y': list(m['y']), 'length': float(front.start[-1]), 'shapes': []}, meta, panos, lidar)
                s = {k: q for k, q in s.items() if k not in ANSWER}
                if beside_labelled(name, index, known):
                    s = trim(s, PARTY)
                faults = wrong(s, answer=False)
                if faults:
                    sys.exit(f'{name}-{mass}: {"; ".join(faults)}')
                save(a.out / f'{name}-{mass}.npz', s)
                (a.out / f'{name}-{mass}.views').write_text(' '.join(ids))
                print(f'{name}-{mass}', s['relief'].shape, len(ids), 'views', flush=True)
    else:
        for p in a.sheets:
            with np.load(p) as f:
                if 'kind' not in f:
                    print(pathlib.Path(p).stem, '{:.3f} of cells'.format(np.isfinite(f['relief']).mean()))
                    continue
                s = {k: f[k] for k in ('relief', 'sure', 'out', 'kind')}
            print(pathlib.Path(p).stem, '{:.3f} of cells, {:.3f} of known, {:.3f} of those off the wall ({} cells)'.format(*reached(s)))
            for k, kind in enumerate(KINDS):
                on = s['kind'] == k
                if k and on.any():
                    print(f'    {kind}: {np.isfinite(s["relief"])[on].mean():.3f} of {on.sum()}')


if __name__ == '__main__':
    main()
