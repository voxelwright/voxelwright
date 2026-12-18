"""Many depth pictures to one volume (volume.py). No strip and no wall line: the front's outline only says which box to look in.

    fusion.py ID [RUN]      # writes OUT/RUN/ID.npz

RUN says which depth goes in:
    stereo    exp1's pairs and cameras, so the same depth as the flattened route
    pano      new pairs of the 2023 drive alone (pairs.py pano), longer baselines and the ground floor apart
    all       the same with pairs of other days' photographs (pairs.py more)
    mvs       patch matching over all photographs alone (mvs.py); all+mvs puts everything in

Every depth sample is looked up in every other depth picture. Those that put something at the same place move the point
to their common middle; those that see further through the place count against it. A thing is kept for how many cameras
see it, whatever its size, so a sign's edge counts as much as a wall."""
import json
import sys

import cv2
import numpy as np

import volume
import cut
import fuse
import split
import world

NEAR, PAST = .08, .25       # metres: the same thing, and surely seen through
TWICE = .1     # metres the left and the right answer of a pair may differ by
EDGE = 4.       # pixels of shift nearer to the matcher's far limit than this are no answer
BEFORE, BEHIND = 3., 3.     # metres out of and into the main line


class Picture:
    """A depth picture: `z` along the forward axis, NaN where nothing is known. `who` are the cameras behind it."""

    def __init__(self, who, centre, axes, f, cx, cy, z, rgb, sharp, now=True):
        self.now = now      # taken on the day whose looks we want
        self.who, self.c, self.axes, self.f, self.cx, self.cy = who, np.asarray(centre, float), np.asarray(axes, float), f, cx, cy
        self.z, self.rgb, self.sharp = z.astype(np.float32), rgb, sharp      # sharp: metres a pixel of shift is worth at 1 m, inverted
        full = np.where(np.isfinite(self.z), self.z, np.inf).astype(np.float32)
        self.close = cv2.erode(full, np.ones((3, 3), np.uint8))      # what is nearest round a pixel, so an edge is not carved

    def points(self, step=1):
        v, u = np.mgrid[:self.z.shape[0]:step, :self.z.shape[1]:step]
        z = self.z[::step, ::step]
        q = np.isfinite(z)
        u, v, z = u[q], v[q], z[q].astype(float)
        ray = np.stack([(u + .5 - self.cx) / self.f, (v + .5 - self.cy) / self.f, np.ones(len(u))], -1) @ self.axes
        return self.c + ray * z[:, None], None if self.rgb is None else self.rgb[v, u]

    def look(self, X):
        """Depth of points here, and the pixel they fall on, -1 outside."""
        q = (X - self.c) @ self.axes.T
        z = q[:, 2]
        with np.errstate(divide='ignore', invalid='ignore'):
            u, v = np.floor(self.f * q[:, 0] / z + self.cx), np.floor(self.f * q[:, 1] / z + self.cy)
        on = (z > .5) & (u >= 0) & (v >= 0) & (u < self.z.shape[1]) & (v < self.z.shape[0])
        return z, np.where(on, np.where(on, v, 0) * self.z.shape[1] + np.where(on, u, 0), -1).astype(np.int64)


def turned(p, side, d, other, A, B, good, rgb, o, level=False):
    """One way round of a matched pair as a depth picture at every second pixel. A and B are the small moves of its two cameras."""
    mine, yours = p[side], p['R' if side == 'L' else 'L']
    turn, axes = np.array(mine['axes']) @ world.rotation(A[3:]), np.array(yours['axes']) @ world.rotation(B[3:])
    x = np.arange(d.shape[1])
    to = x + (-d if side == 'L' else d)
    at = np.rint(np.clip(to, 0, d.shape[1] - 1)).astype(int)
    back = np.take_along_axis(other, at, 1)
    allow = fuse.SAME
    if level:       # with a long baseline a pixel is little depth: the two answers may differ by what TWICE metres come to
        fb = mine['f'] * p['base']
        allow = np.maximum(fuse.SAME, TWICE * (np.maximum(d, 0) + fb / p['zero']) ** 2 / fb)
    good = good & (abs(back - d) < allow) & (to >= 0) & (to < d.shape[1])
    if level:
        d = (d + back) / 2
        to = x + (-d if side == 'L' else d)
    ray = fuse.rays({**mine, 'axes': turn}, 2)
    u = (to[::2, ::2] + .5 - yours['cx']) / yours['f']
    across = np.cross(u[..., None] * axes[0] + axes[2], axes[1])
    c, e = np.array(mine['centre']) + A[:3], np.array(yours['centre']) + B[:3]
    with np.errstate(divide='ignore', invalid='ignore'):
        z = (across @ (e - c)) / (across * ray).sum(-1)
    # the matcher cannot answer less than no shift, which lies behind the wall: sky piles up there
    z = np.where(good[::2, ::2] & (d[::2, ::2] > EDGE) & (z > 1) & (z < 60), z, np.nan)
    return Picture((mine['view'], yours['view']), o + c, turn, mine['f'] / 2, mine['cx'] / 2 + .25, mine['cy'] / 2 + .25, z, rgb, mine['f'] * p['base'])


def stereo(name, run='stereo'):
    """exp1's WAFT-Stereo pairs as depth pictures, with exp1's settled cameras: the same depth the flattened route had."""
    folder = cut.PACK / name
    index = json.loads((folder / 'index.json').read_text())
    ids = volume.allowed(index['views'])
    move, o = np.load(split.OUT / f'stacks/move-{run}-{name}.npy'), np.array(index['origin'])
    got = []
    for p in index['pair']:
        files = [split.OUT / 'out' / run / name / f"{p['name']}-{s}.npz" for s in 'LR']
        if not files[1].exists():
            continue
        L, R = (np.load(f)['shift'] for f in files)
        A, B = (move[ids.index(p[s]['view'])] for s in 'LR')
        for side, d, other, a, b in (('L', L, R, A, B), ('R', R, L, B, A)):
            rgb = volume.photograph(folder / 'pair' / f"{p['name']}-{side}.jpg")[::2, ::2, ::-1]
            got.append(turned(p, side, d, other, a, b, np.ones(d.shape, bool), rgb, o))
    return got


def masked(path, shape):
    """Where gpu_masks.py saw a tree, a person, a car or the sky in a picture, grown a little: depth there is not the building's."""
    f = volume.BIG / 'masks' / path
    if not f.exists():
        return np.zeros(shape, bool)
    return cv2.dilate(cv2.imread(str(f), 0), np.ones((9, 9), np.uint8)) > 0


def shifts(path):
    """A stereo answer: as gpu_stereo.py wrote it, or as kept, in 1/32 pixel from -16 (a third of the size)."""
    with np.load(path) as f:
        v = f['shift']
    return v.astype(np.float32) / 32 - 16 if v.dtype == np.uint16 else v


def pack(name, which, run):
    """WAFT-Stereo over the pairs of pairs.py (`pano` or `more`), whose cameras are already the settled ones."""
    import pairs
    folder = volume.BIG / f'pack-{which}' / name
    if not (folder / 'index.json').exists():
        return []
    index = json.loads((folder / 'index.json').read_text())
    ids, o = volume.allowed(index['views']), np.array(index['origin'])
    f = volume.OUT / f'moves/pack-{run}-{name}.json'      # what settle.py found to be left over for this set of pictures
    move = json.loads(f.read_text()) if f.exists() else {}
    cams, photos, got = pairs.panoramas() | pairs.more(), {}, []
    for p in index['pair']:
        files = [volume.BIG / f'out-{which}' / name / f"{p['name']}-{s}.npz" for s in 'LR']
        if not files[1].exists():
            continue
        L, R = map(shifts, files)
        A, B = (np.array(move.get(p[s]['view'], [0] * 6)) for s in 'LR')
        for side, d, other, a, b in (('L', L, R, A, B), ('R', R, L, B, A)):
            m = p[side]
            assert m['view'] in ids
            clear = cv2.imread(str(folder / 'pair' / f"{p['name']}-{side}.png"), 0) > 0
            clear &= ~masked(f"pack-{which}/{name}/pair/{p['name']}-{side}.png", clear.shape)
            c = cams[m['view']]
            if c.i not in photos:
                photos[c.i] = volume.photograph(c.path)
            rays = cut.pinhole(c.c, np.array(m['axes']), m['f'] / 2, m['w'] // 2, m['h'] // 2, m['cx'] / 2, m['cy'] / 2)
            rgb = c.cut(rays, m['f'] / 2, photos[c.i])[0][..., ::-1]       # the pair itself was cut at an exposure of its own
            q = turned(p, side, d, other, a, b, clear, rgb, o, True)
            q.now = c.day == pairs.NOW
            got.append(q)
    return got


def known(name, run):
    """Every depth picture a run may use. The E01 and W03 pairs of exp1 are in `stereo` only: the new pairs of the same drive replace them."""
    import mvs
    if run == 'stereo':
        return stereo(name)
    if run == 'more':
        return pack(name, 'more', 'all')
    if run == 'mvs':
        return mvs.load('all', name)
    got = pack(name, 'pano', 'pano' if run == 'pano' else 'all')
    if run != 'pano':
        got += pack(name, 'more', 'all')
    if run == 'all+mvs':
        got += mvs.load('all', name)
    return got


class Box:
    """The piece of the world a front is looked for in."""

    def __init__(self, wall, side=1.):
        self.wall, self.side = wall, side
        ends = np.array([wall.o + wall.along * s + wall.out * d for s in (-side, wall.width + side) for d in (-BEHIND, BEFORE)])
        lo, hi = ends.min(0), ends.max(0)
        lo[1], hi[1] = wall.o[1] - .3, wall.o[1] + wall.height + 1.5
        self.lo, self.hi = np.floor(lo * 10).astype(np.int32), np.ceil(hi * 10).astype(np.int32)
        self.shape = tuple(self.hi - self.lo)

    def inside(self, p):
        o = p - self.wall.o
        s, d = o @ self.wall.along, o @ self.wall.out
        return (s > -self.side) & (s < self.wall.width + self.side) & (d > -BEHIND) & (d < BEFORE) & (p[:, 1] >= self.lo[1] / 10) & (p[:, 1] < self.hi[1] / 10)

    def flat(self, p):
        return np.ravel_multi_index((np.floor(p * 10).astype(np.int64) - self.lo).T, self.shape)

    def cells(self, flat):
        return (np.stack(np.unravel_index(flat, self.shape), -1) + self.lo).astype(np.int32)


def bits(mask):
    return np.bitwise_count(mask).astype(np.uint8)


def agree(pictures, box, step=2, near=NEAR):
    """Every sample of every picture, moved to the middle of those that agree: place, colour, cameras for, cameras against."""
    ids = sorted({w for p in pictures for w in p.who})
    flag = [np.uint64(sum(1 << ids.index(w) for w in p.who)) for p in pictures]
    own = [np.uint64(1 << ids.index(p.who[0])) for p in pictures]
    out = []
    for i, p in enumerate(pictures):
        X, rgb = p.points(step)
        q = box.inside(X)
        X, rgb = X[q], rgb[q] if rgb is not None else np.full((q.sum(), 3), 0, np.uint8)
        w0 = (p.sharp / np.linalg.norm(X - p.c, axis=1) ** 2) ** 2       # a long baseline measures depth better
        total, weight = X * w0[:, None], w0.copy()
        yes, no = np.full(len(X), flag[i], np.uint64), np.zeros(len(X), np.uint64)
        for j, r in enumerate(pictures):
            if j == i:
                continue
            z, at = r.look(X)
            on = at >= 0
            there = np.where(on, r.z.ravel()[at], np.nan)
            with np.errstate(invalid='ignore'):
                same = abs(there - z) < near
                past = on & np.isfinite(there) & (r.close.ravel()[at] > z + PAST)
            w = np.where(same, (r.sharp / np.maximum(z, 1) ** 2) ** 2, 0)
            moved = X + (X - r.c) * (np.where(same, there, z) / np.where(on, z, 1) - 1)[:, None]
            total += np.where(same[:, None], moved, 0) * w[:, None]
            weight += w
            yes[same] |= flag[j]
            no[past] |= own[j]
        out.append((total / weight[:, None], rgb, yes, no & ~yes, np.full(len(X), p.now)))
    return [np.concatenate(v) for v in zip(*out)]


def emptied(pictures, box):
    """For every cell of the box, the cameras that look through it."""
    ids = sorted({w for p in pictures for w in p.who})
    at = np.arange(np.prod(box.shape))
    middle = (box.cells(at) + .5) / 10
    at = at[box.inside(middle)]
    middle, seen = middle[box.inside(middle)], np.zeros(len(at), np.uint64)
    for p in pictures:
        z, px = p.look(middle)
        on = px >= 0
        close = np.where(on, p.close.ravel()[px], -np.inf)
        seen[np.isfinite(close) & (close > z + .2)] |= np.uint64(1 << ids.index(p.who[0]))
    return at, bits(seen)


def build(wall, pictures, returns, least=3, keep=.3):
    """The volume of a front. `returns` is lidar that may be used: never the half that judges."""
    box = Box(wall)
    X, rgb, yes, no, now = agree(pictures, box)
    q = box.inside(X)
    X, rgb, yes, no, now = X[q], (rgb[q] / 255.) ** 2.2, bits(yes[q]), bits(no[q]), now[q]
    sure = yes / (yes + no * 1.) * np.minimum(1, (yes - 1) / 4)
    q = (yes >= least) & (sure >= keep)
    X, rgb, yes, no, now, sure = X[q], rgb[q], yes[q], no[q], now[q], sure[q]
    flat = box.flat(X)
    order = np.argsort(flat, kind='stable')
    at, first, n = np.unique(flat[order], return_index=True, return_counts=True)
    mean = lambda v: np.add.reduceat(v[order], first) / (n if v.ndim == 1 else n[:, None])
    place, conf = mean(X), mean(sure)
    total = [np.stack([np.bincount(np.repeat(np.arange(len(n)), n), (rgb[order] * w[order][:, None])[:, k], len(n)) for k in range(3)], -1) for w in (now, ~now)]
    with np.errstate(invalid='ignore', divide='ignore'):
        new, old = (t / np.add.reduceat(w[order].astype(float), first)[:, None] for t, w in zip(total, (now, ~now)))
    have = np.isfinite(new[:, 0]), np.isfinite(old[:, 0])
    if (have[0] & have[1]).sum() > 50:      # another day's light brought to this one's
        old = old * np.median(new[have[0] & have[1]], 0) / np.median(old[have[0] & have[1]], 0)
    colour = np.where(have[0][:, None], new, old)
    most, least_no = np.maximum.reduceat(yes[order], first), np.rint(mean(no.astype(float))).astype(np.uint8)
    q = n >= 2
    at, place, colour, conf, most, least_no = at[q], place[q], colour[q], conf[q], most[q], least_no[q]
    state = np.full(len(at), volume.STATE['seen'], np.uint8)
    r = returns[box.inside(returns)]
    rf = box.flat(r)
    both = np.isin(at, rf)
    conf[both] = np.maximum(conf[both], .9)
    new, one = np.unique(rf[~np.isin(rf, at)], return_index=True)
    rp = r[~np.isin(rf, at)][one]
    k = len(new)
    at, state = np.r_[at, new], np.r_[state, np.full(k, volume.STATE['lidar'], np.uint8)]
    place, colour, conf = np.r_[place, rp], np.r_[colour, np.full((k, 3), np.nan)], np.r_[conf, np.full(k, .8)]
    most, least_no = np.r_[most, np.zeros(k, np.uint8)], np.r_[least_no, np.zeros(k, np.uint8)]
    air, through = emptied(pictures, box)
    air = air[(through >= 2) & ~np.isin(air, at)]
    f = np.float32
    return {'cell': box.cells(at), 'colour': colour.astype(f), 'sure': conf.astype(f), 'state': state, 'kind': np.zeros(len(at), np.uint8),
            'views': most, 'against': least_no, 'at': place.astype(f), 'empty': box.cells(air), 'box': np.stack([box.lo, box.hi])}


if __name__ == '__main__':
    import time

    import measure as judge
    import names
    name, run = sys.argv[1], (sys.argv[2:] or ['stereo'])[0]
    since = time.time()
    wall = cut.Wall(name)
    pictures = known(name, run)
    print(name, len(pictures), 'depth pictures', round(time.time() - since), 's')
    v = build(wall, pictures, judge.near(wall, split.halves()[0])[0])
    v['kind'] = names.named(name, v)
    (volume.OUT / run).mkdir(parents=True, exist_ok=True)
    volume.save(volume.OUT / run / f'{name}.npz', v)
    print(name, run, len(v['cell']), 'cells', {k: int((v['state'] == i).sum()) for k, i in volume.STATE.items()}, len(v['empty']), 'empty', round(time.time() - since), 's')
