"""The shape of every building front along one street, from lidar returns. No photograph and no learned model.

A wall stacks returns of many heights on one thin line in plan. A tree, an awning, a fire escape or a wire does not:
that is the only test for "wall" here, and it needs no number about any building. Surveyed footprints say which
building is which and how far out to look. They never place a wall.

    fronts.py "VALENCIA ST" "20TH ST" "21ST ST" --survey 550.7_4178.5.zip     # writes ROOT/fronts

In each building's own plan frame, s runs along the street and d points out to it (as in build.py). One step-finding
pass over s gives straight runs, then bays get their returns (square or slanted), their lowest and highest storeys,
and a free corner may become an arc. A random half of the returns makes the shape and the other half measures it."""
import argparse
import json
import math
import zipfile
from pathlib import Path

import cv2
import numpy as np
from scipy.ndimage import grey_opening, maximum_filter1d, median_filter, percentile_filter
from scipy.spatial import cKDTree
from shapely import affinity
from shapely.geometry import LineString, Polygon, box
from shapely.ops import unary_union

import world

STEP, DEEP, TALL = .1, .02, .5       # metres: one column along s, one level of d, one bin of height
SEEN_THROUGH = .8                    # what a depth loses for each height seen behind it
JUMP = .45                           # metres of fully covered wall that a change of depth must explain
STANDS = .25                         # a run this far out from the main wall is a bay
BACK = 4.                            # metres a front's end walls are drawn back from it


def flat(p):
    """Which returns lie on a level surface: a roof, a canopy, the ground."""
    return cKDTree(p * [1, 5, 1]).query_ball_point(p * [1, 5, 1], .5, return_length=True) >= 8 if len(p) else np.zeros(0, bool)


def sheet(p, least=4, share=.3):
    """Which returns stand on a vertical sheet: many heights on one short line in plan, and little beside that line.

    Level surfaces go first, as a roof's edge would fill the plan beside its wall. A leaf has as many neighbours
    across any line as along it. A pole passes: it has no length, so the step finder drops it."""
    out = np.zeros(len(p), bool)
    if len(p) < least:
        return out
    up = np.flatnonzero(~flat(p))
    if len(up) < least:
        return out
    q = p[up]
    low = np.floor(q[:, 1] / TALL).astype(int)
    t = np.arange(12) * np.pi / 12
    turns = np.stack([np.cos(t), np.sin(t)])
    for i, j in enumerate(cKDTree(q[:, [0, 2]]).query_ball_point(q[:, [0, 2]], .45)):
        if len(j) < least:
            continue
        v = q[j][:, [0, 2]] - q[i, [0, 2]]
        on, across = abs(v @ turns) < .25, abs(v @ np.stack([-turns[1], turns[0]]))
        line, beside = on & (across < .05), (on & (across < .4)).sum(0)
        n = line.sum(0)
        for k in np.argsort(-n / beside)[:3]:
            if n[k] >= least and n[k] > share * beside[k] and len(set(low[j][line[:, k]].tolist())) >= least:
                out[up[i]] = True
                break
    return out


def turn(p, origin, along):
    """Distance along and out from a line through `origin`, of plan points."""
    v = np.asarray(p, float) - origin
    return v @ along, v @ np.array([-along[1], along[0]])


def heights(y):
    """How many half-metre height bins hold a return."""
    return len(np.unique(np.floor(np.asarray(y) / TALL)))


def steps(s, d, y, s0, s1, d0, d1):
    """Piecewise-constant depth along s: [[from, to, level]], changing only where the change explains enough wall."""
    n, m = int(np.ceil((s1 - s0) / STEP)), int(np.ceil((d1 - d0) / DEEP))
    k = np.floor((y - y.min()) / TALL).astype(int)
    seen = np.zeros((k.max() + 1, n, m), bool)
    i, j = ((s - s0) / STEP).astype(int), ((d - d0) / DEEP).astype(int)
    q = (i >= 0) & (i < n) & (j >= 0) & (j < m)
    seen[k[q], i[q], j[q]] = True
    seen = maximum_filter1d(maximum_filter1d(seen, 5, axis=1), 5, axis=2)
    score = seen.sum(0).astype(float)
    full = np.percentile(score.max(1), 75)
    full = np.maximum(percentile_filter(score.max(1), 75, 31, mode='nearest'), max(.35 * full, 4))      # a tree may thin the returns of one stretch
    # A wall lets nothing through. Heights seen from .45 to 1.6 m behind a depth, between the lowest and the highest
    # seen at it, speak for a railing or leaves there. A gable set back above the front does not.
    total = np.concatenate([np.zeros((1, n, m)), seen.cumsum(0)])
    least, most = seen.argmax(0), len(seen) - seen[::-1].argmax(0)
    through = np.zeros_like(score)
    at, col = np.indices((n, m))
    for o in range(int(.45 / DEEP), min(int(1.6 / DEEP), m), 5):
        a, c = at[:, o:], col[:, o:]
        through[:, o:] = np.maximum(through[:, o:], (total[most[:, o:], a, c - o] - total[least[:, o:], a, c - o]) * (score[:, o:] > 0))
    score -= np.where(through > .7 * score, SEEN_THROUGH * through, 0)     # a window shows a few heights of the room behind it
    score /= full[:, None]
    best, back = score[0].copy(), np.zeros((n, m), int)
    for c in range(1, n):
        top = best.argmax()
        stay = best >= best[top] - JUMP / STEP
        back[c] = np.where(stay, np.arange(m), top)
        best = np.where(stay, best, best[top] - JUMP / STEP) + score[c]
    path = np.empty(n, int)
    path[-1] = best.argmax()
    for c in range(n - 1, 0, -1):
        path[c - 1] = back[c][path[c]]
    cut = np.r_[0, np.flatnonzero(np.diff(path)) + 1, n]
    return [[s0 + a * STEP, min(s0 + b * STEP, s1), d0 + (path[a] + .5) * DEEP] for a, b in zip(cut[:-1], cut[1:])]


def split(runs, s, d):
    """Cuts a run where .7 m of it was never seen: two bays with a gap between them hide the wall in the gap."""
    out = []
    for a, b, v in runs:
        on = np.sort(s[(abs(d - v) < .1) & (s >= a) & (s <= b)])
        if len(on) > 3:
            for k in np.flatnonzero(np.diff(on) > .7):
                if on[k] - a > .8 and b - on[k + 1] > .8:
                    out += [[a, on[k], v], [on[k], on[k + 1], None]]
                    a = on[k + 1]
        out.append([a, b, v])
    return out


def level(d, y, guess, reach=.3):
    """The depth of the wall's face near a guess: the outermost depth that many heights share.

    Glass stands behind the face and belts stand before it, each at fewer heights."""
    q = abs(d - guess) < reach
    if q.sum() < 4:
        return guess
    at = np.arange(guess - reach, guess + reach, .01)
    tall = np.array([heights(y[q][abs(d[q] - a) < .03]) if (abs(d[q] - a) < .03).any() else 0 for a in at])
    many = np.array([(abs(d[q] - a) < .03).sum() for a in at])
    good = tall / tall.max() * many / max(many.max(), 1)
    strong = np.flatnonzero(good >= .7 * good.max())
    group = strong[at[strong] > at[strong[-1]] - .08]
    peak = at[group[good[group].argmax()]]
    return float(np.median(d[q][abs(d[q] - peak) < .08]))


def solid_face(p, pivot, along, width, run, low):
    """Whether a run has open air before it. Leaves go on past any line drawn through them."""
    s, d = turn(p[:, [0, 2]], pivot, along)
    q = (s + width / 2 > run[0]) & (s + width / 2 < run[1]) & (abs(d - run[2]) < .7) & (p[:, 1] > low)
    d = d[q][~flat(p[q])] - run[2]
    return (abs(d) < .1).sum() > ((d > .15) & (d < .65)).sum()


def far(p, line):
    """Distance of plan points from a polyline, and the distance along it of the nearest point."""
    p, line = np.asarray(p, float), np.asarray(line, float)
    best, at, start = np.full(len(p), np.inf), np.zeros(len(p)), 0.
    for a, b in zip(line[:-1], line[1:]):
        size = np.linalg.norm(b - a)
        if size < 1e-9:
            continue
        t = np.clip((p - a) @ (b - a) / size, 0, size)
        e = np.linalg.norm(p - a - np.outer(t, (b - a) / size), axis=1)
        near = e < best
        best[near], at[near], start = e[near], start + t[near], start + size
    return best, at


def corner(s, d, left, right):
    """Where one run ends and the next begins: a square return, or a slant if the returns say so."""
    (a0, a1, u), (b0, b1, v) = left, right
    deep = abs(u - v)
    lo, hi = max(a0, a1 - .5 - deep), min(b1, a1 + .5 + deep)
    q = (s > lo - .05) & (s < hi + .05) & (d > min(u, v) - .12) & (d < max(u, v) + .12)
    p = np.c_[s[q], d[q]]
    if len(p) < 4:
        return a1, a1, 'assumed', int(q.sum())
    tries, at = [], np.arange(lo, hi + 1e-6, .05)
    for a in at:
        for b in at[(at >= a - 1e-9) & (at <= a + 1.3 * deep + .05)]:
            e = np.minimum(far(p, [[lo - .3, u], [a, u], [b, v], [hi + .3, v]])[0], .25)
            tries.append((e.mean(), b - a, a, b))
    square = min(t for t in tries if t[1] < .06)
    slant = min(tries)
    middle = p[np.minimum(abs(p[:, 1] - u), abs(p[:, 1] - v)) > .1, 0]
    spread = np.ptp(np.percentile(middle, [10, 90])) if len(middle) > 3 else 0      # a square return is seen at one s
    pick = slant if slant[1] >= .2 and slant[0] < .92 * square[0] and spread > .25 else square
    a, b = pick[2:]
    if pick is square:
        # nudged to where returns on one face stop and those on the other begin: window reveals pull the mean error off it
        a = b = (a + b) / 2
        at = at[abs(at - a) <= .25]
        on = [np.sort(p[abs(p[:, 1] - k) < .06, 0]) for k in (u, v)]
        wrong = np.array([(on[0] > k).sum() + (on[1] < k).sum() for k in at])
        a = b = float(np.mean(at[wrong == wrong.min()])) if len(on[0]) > 2 and len(on[1]) > 2 else a
    return float(a), float(b), 'measured' if len(middle) >= 4 else 'assumed', len(middle)


def arc(p, seed=1):
    """A circle through plan points, if one explains most of a quarter turn of them: centre, radius, start, end, returns."""
    if len(p) < 12:
        return None
    rng, best = np.random.default_rng(seed), None
    for _ in range(3000):
        a, b, c = p[rng.choice(len(p), 3, replace=False)]
        m = 2 * np.array([b - a, c - a])
        if abs(np.linalg.det(m)) < .05:
            continue
        o = np.linalg.solve(m, [b @ b - a @ a, c @ c - a @ a])
        r = np.linalg.norm(a - o)
        if not .7 < r < 4:
            continue
        on = abs(np.linalg.norm(p - o, axis=1) - r) < .05
        cells = np.unique((np.arctan2(*(p[on] - o).T[::-1]) * r / .15).astype(int))
        if best is None or len(cells) > best[0]:
            best = len(cells), o, r, on
    if best is None:
        return None
    _, o, r, on = best
    for _ in range(5):
        q = p[on]
        x = np.linalg.lstsq(np.c_[2 * q, np.ones(len(q))], (q ** 2).sum(1), rcond=None)[0]
        o, r = x[:2], math.sqrt(max(x[2] + x[:2] @ x[:2], 0))
        on = abs(np.linalg.norm(p - o, axis=1) - r) < .06
        if on.sum() < 12:
            return None
    t = np.sort(np.unwrap(np.sort(np.arctan2(p[on, 1] - o[1], p[on, 0] - o[0]))))
    gap = np.r_[np.diff(t), t[0] + 2 * np.pi - t[-1]]
    k = gap.argmax()
    start, end = (t[0], t[-1]) if k == len(t) - 1 else (t[k + 1] - 2 * np.pi, t[k])
    filled = len(np.unique(((t - t[0]) * r / .2).astype(int))) * .2 / max((end - start) * r, .2)
    if end - start < np.radians(70) or filled < .6 or on.sum() < 20:
        return None
    return {'centre': o.tolist(), 'radius': float(r), 'from': float(start), 'to': float(end), 'returns': int(on.sum())}


def out_of(p, line):
    """Signed distance outwards from a polyline walked with the street on its right, and distance along it."""
    line = np.asarray(line, float)
    e, at = far(p, line)
    size = np.r_[0, np.cumsum(np.linalg.norm(np.diff(line, axis=0), axis=1))]
    k = np.clip(np.searchsorted(size, at, side='right') - 1, 0, len(line) - 2)
    t = line[k + 1] - line[k]
    v = np.asarray(p, float) - line[k]
    # in (s, d) the street is towards +d when s grows, so out is the left normal there
    side = t[:, 0] * v[:, 1] - t[:, 1] * v[:, 0]
    return np.where(side >= 0, e, -e), at


def straighten(p, origin, along):
    """The wall direction near a first guess that stacks the most returns on the fewest depths."""
    v = p[:, [0, 2]] - origin
    guess, best = math.atan2(along[1], along[0]), None
    for turned in np.radians(np.arange(-2, 2.01, .05)):
        a = np.array([math.cos(guess + turned), math.sin(guess + turned)])
        h = np.bincount(((v @ np.array([-a[1], a[0]]) + 40) / .04).astype(int)).astype(float)
        score = (np.convolve(h, [.5, 1, .5]) ** 2).sum()
        if best is None or score > best[0]:
            best = score, a
    return best[1]


def stack(y, gap=1.3):
    """Lowest and highest return of the largest pile that has no gap in height wider than `gap`."""
    y = np.sort(y)
    cut = np.r_[0, np.flatnonzero(np.diff(y) > gap) + 1, len(y)]
    a, b = max(zip(cut[:-1], cut[1:]), key=lambda c: c[1] - c[0])
    few = min(2, (b - a - 1) // 2)
    return float(y[a + few]), float(y[b - 1 - few])


def side_wall(s, d, y, guess, main):
    """The end wall of a building with open air beside it: s of its face, and the returns that say so."""
    q = (abs(s - guess) < 1.5) & (d < main - 1.2) & (d > main - 9)
    if q.sum() < 8:
        return guess, 0
    at = np.arange(guess - 1.5, guess + 1.5, .02)
    tall = np.array([heights(y[q][abs(s[q] - a) < .06]) * (abs(s[q] - a) < .06).sum() if (abs(s[q] - a) < .06).any() else 0 for a in at])
    on = q & (abs(s - at[tall.argmax()]) < .08)
    return (float(np.median(s[on])), int(on.sum())) if heights(y[on]) >= 4 else (guess, 0)


def bend(c, main, end, f):
    """Points round a corner's arc, from the main wall to the side wall at `end`. `f` is 1 at the far end, -1 at the near one."""
    (os, od), r = c['centre'], c['radius']
    a = math.pi - math.asin(np.clip((main - od) / r, -1, 1))
    z = -math.acos(np.clip(f * (end - os) / r, -1, 1))
    t = np.linspace(a, z, max(4, int(math.ceil((a - z) / math.radians(12)))) + 1)
    return [[os + f * r * math.cos(v), od + r * math.sin(v)] for v in t]


def compose(runs, joins, main, ends, band, round_ends):
    """The front's polyline over one range of heights, and what each of its parts is."""
    keep = []
    for k, r in enumerate(runs):
        stands = r['kind'] != 'bay' or (r['low'] <= band[0] + .01 and r['high'] > band[0] + .01)
        keep.append(r['closed_at'] if r.get('closed', 1e9) <= band[0] + .01 else r['level'] if stands else main)
    line, part = [[ends[0], main - BACK], [ends[0], keep[0]]], ['end']
    for k, join in enumerate(joins):
        u, v = keep[k], keep[k + 1]
        part.append(k)
        if abs(u - v) < 1e-9:       # a bay that is not at this height leaves the wall running on
            part.pop()
            continue
        a, b = join['at'] if runs[k]['level'] == u and runs[k + 1]['level'] == v else [np.mean(join['at'])] * 2
        line += [[a, u], [b, v]]
        part.append('return')
    line.append([ends[1], keep[-1]])
    part.append(len(runs) - 1)
    line.append([ends[1], main - BACK])
    part.append('end')
    for right, c in round_ends:
        if c['low'] > band[0] + .01:
            continue
        curve = bend(c, main, ends[right], 1 if right else -1)
        if not right:
            line, part = [[-q[0], q[1]] for q in line[::-1]], part[::-1]
            curve = [[-q[0], q[1]] for q in curve]
        cut = curve[0][0]
        n = sum(q[0] < cut - .02 for q in line[1:-1]) + 1
        foot = [curve[-1][0], min(main - BACK, curve[-1][1] - .5)]
        line = line[:n] + curve + [foot]
        part = part[:n] + ['arc'] * (len(curve) - 1) + ['end']
        if not right:
            line, part = [[-q[0], q[1]] for q in line[::-1]], part[::-1]
    return [[round(float(a), 3), round(float(b), 3)] for a, b in line], part


def roofline(p, line, part, floor, low, step=.25):
    """Height of the wall's top along a front: the highest return at the wall that the roof just behind it can carry.

    Leaves hang higher. End walls take the height of the front beside them, as the returns there are the neighbour's."""
    size = np.r_[0, np.cumsum(np.linalg.norm(np.diff(np.asarray(line), axis=0), axis=1))]
    first, last = size[1 if part[0] == 'end' else 0], size[-2 if part[-1] == 'end' else -1]
    e, at = out_of(p[:, :2], line)
    q = (at > first + .05) & (at < last - .05) & (p[:, 2] > low) & (e > -2.5) & (e < .45)
    e, at, y = e[q], at[q], p[q, 2]
    a = np.append(np.arange(first, last, step), last)
    top = np.full(len(a), np.nan)
    for k, v in enumerate(a):
        near = abs(at - v) < .3
        roof, edge = y[near & (e < -.3)], np.sort(y[near & (e > -.35)])
        carry = (np.percentile(roof, 75) if len(roof) > 5 else floor) + 1.6
        edge = edge[edge < carry]
        if len(edge) > 2:
            top[k] = edge[-2]
    ok = ~np.isnan(top)
    if not ok.any():
        return [[0., round(floor, 2)], [round(float(size[-1]), 2), round(floor, 2)]]
    top = median_filter(np.interp(a, a[ok], top[ok]), 5, mode='nearest')
    # The neighbour can supply both edge and roof returns in a narrow strip.
    # Keep narrow peaks alongside a tall wing, but not a spike a storey
    # above even the highest stretch as wide as the sampled roof strip.
    supported = grey_opening(top, size=max(1, round((2.5 - .3) / step)), mode='nearest')
    top = np.where(top > supported.max() + 3.2, supported, top)
    thin = cv2.approxPolyDP(np.c_[a, top].astype(np.float32)[:, None], .1, False)[:, 0]
    thin = [[0., thin[0][1]], *thin[1:-1], [size[-1], thin[-1][1]]]
    return [[round(float(u), 2), round(float(v), 2)] for u, v in thin]


def fit(p, origin, along, s0, s1, d0, d1, ground, open_ends=(False, False), behind=None):
    """The front of one building from world points. `s0..s1` is its stretch of street, `d0..d1` how far out to look."""
    origin, along = np.asarray(origin, float), np.asarray(along, float) / np.linalg.norm(along)
    s, d = turn(p[:, [0, 2]], origin, along)
    roof = p[(s > s0 + .5) & (s < s1 - .5) & (d < d0 + 1) & (d > d0 - 4), 1]
    roof = float(np.median(roof[roof > ground + 2])) if (roof > ground + 2).sum() > 20 else ground + 8
    low = ground + float(np.clip(.35 * (roof - ground), 2, 4))
    q = (s > s0 - .5) & (s < s1 + .5) & (d > d0 - .5) & (d < d1 + .3) & (p[:, 1] > ground + .4)
    wall = p[q][sheet(p[q])]
    upper = wall[:, 1] > low
    if upper.sum() < 30:
        raise ValueError(f'{int(upper.sum())} wall returns: not enough to find a front')
    pivot = origin + along * (s0 + s1) / 2
    along = straighten(wall[upper], pivot, along)
    for _ in range(3):
        s, d = turn(wall[:, [0, 2]], pivot, along)
        s, y = s + (s1 - s0) / 2, wall[:, 1]
        width = s1 - s0
        u = upper & (s > -.2) & (s < width + .2)
        runs = [r for r in steps(s[u], d[u], y[u], 0, width, d[u].min(), d[u].max() + .1) if r[1] - r[0] >= .45]
        rows, value = [], []
        for k, (a, b, v) in enumerate(runs):
            on = u & (s > a + .1) & (s < b - .1)
            v = runs[k][2] = level(d[on], y[on], v)
            on &= abs(d - v) < .05
            rows.append(np.c_[s[on] - s[on].mean() if on.any() else s[on], d[on] - v])
        rows = np.vstack(rows)
        lean = (rows[:, 0] @ rows[:, 1]) / max(rows[:, 0] @ rows[:, 0], 1e-9)
        a = math.atan2(along[1], along[0]) + math.atan(lean)
        along = np.array([math.cos(a), math.sin(a)])
    merged = []
    runs = split(runs, s[u], d[u])
    walls = [v for _, _, v in runs if v is not None]
    for k, r in enumerate(runs):        # an unseen stretch is the nearest wall behind it, if there is one, and no change if not
        if r[2] is None:
            r[2] = max((v for v in walls if runs[k - 1][2] - 1.4 < v < runs[k - 1][2] - STANDS), default=runs[k - 1][2])
    for a, b, v in runs:
        if merged and abs(merged[-1][2] - v) < .07:
            merged[-1][1] = b
        else:
            merged.append([a, b, v])
    runs = merged
    deep = min(v for _, _, v in runs) + STANDS      # (a wall between two bays has their sides before it)
    runs = [r for r in runs if r[2] < deep or solid_face(p, pivot, along, width, r, low)] or runs
    # a short step halfway between its neighbours is a slanted side, which `corner` draws
    runs = [r for k, r in enumerate(runs) if not (0 < k < len(runs) - 1 and r[1] - r[0] < 1 and sorted((runs[k - 1][2], r[2], runs[k + 1][2]))[1] == r[2]
                                                  and min(abs(runs[k - 1][2] - r[2]), abs(runs[k + 1][2] - r[2])) > .15)]
    runs = [[0 if k == 0 else (a + runs[k - 1][1]) / 2, width if k == len(runs) - 1 else (b + runs[k + 1][0]) / 2, v] for k, (a, b, v) in enumerate(runs)]
    # the main wall is the innermost depth that a tenth of the front shares, unless that is a notch in a longer wall
    size = lambda v: sum(b - a for a, b, w in runs if abs(w - v) < .1)
    # (a bay stands at most 1.4 m out from it, so a light well does not turn the whole front into bays)
    spans = lambda v: sum(b - a for a, b, w in runs if v - .1 < w < v + 1.4)
    able = [v for _, _, v in runs if size(v) >= min(.1 * width, 1.)] or [v for _, _, v in runs]
    # nor does the passage beside a house: that is one deep run at one end of its front
    ending = lambda v: sum(abs(w - v) < .1 for _, _, w in runs) == 1 and len(runs) > 2 and size(v) < .35 * width and min(abs(runs[0][2] - v), abs(runs[-1][2] - v)) < .1
    able = [v for v in able if not ending(v)] or able
    main = min(v for v in able if spans(v) >= .8 * max(map(spans, able)))
    if sum(abs(w - main) < .1 for _, _, w in runs) == 1:
        main = max([main, *(v for _, _, v in runs if main < v < main + .7 and size(v) > 2 * size(main))], key=size)
    for r, beside in ((runs[0], runs[min(1, len(runs) - 1)]), (runs[-1], runs[max(len(runs) - 2, 0)])):      # the slanted side of a bay at the very end
        if r[1] - r[0] < 1.1 and main + .1 < r[2] < beside[2] - .15:
            r[2] = main
    for r in runs:
        r[2] = main if abs(r[2] - main) < .06 else r[2]
    out = [{'s': [a, b], 'level': v, 'kind': 'bay' if v > main + STANDS else 'wall' if v > main - STANDS else 'recess'} for a, b, v in runs]
    rest = wall[:, 1] > ground + .4
    for r in out:
        on = rest & (s > r['s'][0] + .05) & (s < r['s'][1] - .05) & (abs(d - r['level']) < .08)
        r['low'], r['high'] = stack(y[on]) if on.sum() > 3 else (low, roof)
        r['returns'] = int(on.sum())
        r['source'] = 'measured' if r['returns'] >= 8 else 'assumed'
        if r['kind'] == 'bay':      # a bay under the eaves reaches the roof, and one with a lid of its own stops there
            es, ed = turn(p[:, [0, 2]], pivot, along)
            lid = p[(es + width / 2 > r['s'][0] + .2) & (es + width / 2 < r['s'][1] - .2) & (ed > main + .15) & (ed < r['level'] - .05) & (p[:, 1] > r['high'] - 1), 1]
            r['high'] = float(np.percentile(lid, 90)) if len(lid) > 5 else roof
            over = np.sort(y[(s > r['s'][0] + .2) & (s < r['s'][1] - .2) & (abs(d - main) < .3) & (y > r['high'] - 1)])
            r['lid'] = r['high'] < roof - 1.5 or bool(len(over) > 12 and over[-3] > r['high'] + .6)      # the wall goes on up behind it
    for left, r, right in zip(out[:-2], out[1:-1], out[2:]):       # a notch between two bays may be closed above, as under a gable
        if left['kind'] == right['kind'] == 'bay' and r['kind'] != 'bay' and abs(left['level'] - right['level']) < .15:
            out_at = (left['level'] + right['level']) / 2
            on = rest & (s > r['s'][0] + .15) & (s < r['s'][1] - .15) & (abs(d - out_at) < .12) & (y > r['low'] + 2)
            if on.sum() > 8:
                a, b = stack(y[on], .9)
                if b > roof - 1 and a > low + 1.5 and b - a > 1.5:
                    r['closed'], r['closed_at'] = a, left['level']
    joins = []
    for left, right in zip(out[:-1], out[1:]):
        a, b, source, n = corner(s[u], d[u], (*left['s'], left['level']), (*right['s'], right['level']))
        joins.append({'at': [a, b], 'shape': 'slanted' if b - a > .05 else 'square', 'source': source, 'returns': n})
        left['s'][1], right['s'][0] = a, b
    ends, round_ends, sides = [0., width], [], []
    for k in (0, 1):
        n = 0
        if open_ends[k]:
            es, ed = turn(p[:, [0, 2]], pivot, along)
            es = es + width / 2
            q = (p[:, 1] > low) & (abs(es - ends[k]) < 6) & (ed > main - 9) & (ed < main + 3)
            near = p[q][sheet(p[q])]
            es, ed = turn(near[:, [0, 2]], pivot, along)
            es = es + width / 2
            ends[k], n = side_wall(es, ed, near[:, 1], ends[k] if behind is None else behind[k] - s0, main)
            c, q, f = None, (abs(es - ends[k]) < 5) & (ed > main - 5) & (abs(ed - main) > .1), 1 if k else -1
            for free in (q & (abs(es - ends[k]) > .1), q & ((abs(es - ends[k]) > .1) | (ed > main - 2.6)), q & (abs(es - ends[k]) < 2.6) & (ed > main - 2.6)):
                got = arc(np.c_[es, ed][free])
                if got:     # it must explain the corner much better than a square one does
                    v = np.c_[es, ed][(abs(es - ends[k]) < 2 * got['radius']) & (ed > main - 4)]
                    ways = [[ends[k], main]], bend(got, main, ends[k], f)
                    square, turned = (np.minimum(far(v, [[ends[k] - 9 * f, main], *way, [ends[k], main - 4]])[0], .25).mean() for way in ways)
                    if turned < .75 * square and (c is None or turned < c['error']):
                        c = {**got, 'error': float(turned)}
            if c:
                on = q & (abs(np.hypot(es - c['centre'][0], ed - c['centre'][1]) - c['radius']) < .06)
                c['low'], c['high'] = stack(near[on, 1])
                round_ends.append((k, c))
                # the stretch the arc covers is no longer a run of its own
                reach = math.sqrt(max(c['radius'] ** 2 - (main - c['centre'][1]) ** 2, 0))
                edge = c['centre'][0] + (-reach if k else reach)
                while len(out) > 1 and ((out[-1]['s'][0] > edge - .3) if k else (out[0]['s'][1] < edge + .3)):
                    out.pop(-k), joins.pop(-k)
                if out[-k]['kind'] == 'bay' and (out[-k]['s'][k] - edge) * (1 if k else -1) > 0:
                    out[-k] = {**out[-k], 'kind': 'wall', 'level': main}
        sides.append({'s': ends[k], 'returns': n, 'source': 'measured' if n else 'assumed'})
    origin = pivot - along * width / 2
    return {'origin': origin, 'along': along, 'width': width, 'ground': ground, 'roof': roof, 'low': low, 'main': main, 'runs': out,
            'joins': joins, 'ends': ends, 'sides': sides, 'arcs': round_ends}


def local(p, m):
    s, d = turn(p[:, [0, 2]], m['origin'], m['along'])
    return np.c_[s, d, p[:, 1]]


def shape(m, p):
    """Masses for build.py from a fitted front, with the evidence for each, from building-frame points."""
    q = (p[:, 0] > m['ends'][0] - .3) & (p[:, 0] < m['ends'][1] + .3) & (p[:, 2] > m['ground'] + .4)
    p = p[q]
    wall = p[sheet(p[:, [0, 2, 1]])]
    stands = [r for r in m['runs'] if r['kind'] == 'bay'] + [c for _, c in m['arcs']]
    marks = sorted({round(v, 2) for r in stands for v in (r['low'], *([r['high']] if r.get('lid') else []))})
    cuts = []
    marks = sorted([*marks, *(round(r['closed'], 2) for r in m['runs'] if 'closed' in r)])
    for v in marks:
        if v > m['ground'] + 1.5 and (not cuts or v - cuts[-1] > .6):
            cuts.append(v)
    for r in stands:
        r['top'] = r['high'] if r.get('lid') else None
        r['low'] = min([m['ground'], *cuts], key=lambda v: abs(v - r['low']))
        r['high'] = min([*cuts, 1e9], key=lambda v: abs(v - r['high'])) if r.get('lid') else 1e9
    for r in m['runs']:
        if 'closed' in r:
            r['closed'] = min(cuts, key=lambda v: abs(v - r['closed']))
    bands = list(zip([m['ground'], *cuts], [*cuts, None]))
    masses, parts = [], []
    for k, (y0, y1) in enumerate(bands):
        line, part = compose(m['runs'], m['joins'], m['main'], m['ends'], (y0, y1 or m['roof']), m['arcs'])
        mass = {'y': [round(y0, 2), round(y1 or m['roof'], 2)], 'front': line, 'wall': 'wall', 'thick': .3}
        if y1 is None:
            mass['top'] = roofline(p, line, part, m['roof'], m['ground'] + 2)
            mass['y'][1] = round(max(v for _, v in mass['top']), 2)
        else:
            top = [[a, v if v < y1 - 1 else mass['y'][1]] for a, v in roofline(p, line, part, m['roof'], m['ground'] + 2)]
            if min(v for _, v in top) < y1 - 1:        # a low wing ends inside this height range
                mass['top'] = top
        e, at = out_of(wall[:, :2], line)
        q = (abs(e) < .5) & (wall[:, 2] > y0) & (wall[:, 2] < mass['y'][1] - .3)
        size = np.r_[0, np.cumsum(np.linalg.norm(np.diff(np.asarray(line), axis=0), axis=1))]
        faces = []
        for f, name in enumerate(part):
            on = q & (at > size[f]) & (at < size[f + 1])
            near = on & (abs(e) < .12)
            n = int(near.sum())
            shares = n / max(on.sum(), 1)
            faces.append({'face': f, 'is': name if isinstance(name, str) else m['runs'][name]['kind'], 'returns': n,
                          'median': round(float(np.median(abs(e[near]))), 3) if n else None, 'on_face': round(float(shares), 2),
                          'confidence': 'high' if n >= 25 else 'medium' if n >= 8 else 'low', 'source': 'measured' if n >= 8 else 'assumed'})
        masses.append(mass)
        parts.append({'mass': k, 'is': 'ground floor' if k == 0 and len(bands) > 1 else 'front', 'faces': faces})
    return masses, parts


def measure(m, mass, test, learn, low):
    """Distances from held-out returns to one mass. Nothing here picks returns by how near the surface they are,
    beyond a fixed half metre either side of it.

    all:    every return beside the wall's height range, so leaves, wires, sills and window glass count
    wall:   those that stand on a vertical sheet, judged among the held-out returns alone
    relief: the same, after the window and belt depths that the fitting half saw in the returns nearest each one (45 cm)"""
    line, top = mass['front'], mass['y'][1] - .5
    y0 = max(low, mass['y'][0] + .1)
    test, learn = test[~flat(test[:, [0, 2, 1]])], learn[~flat(learn[:, [0, 2, 1]])]

    def near(p):
        p = p[(p[:, 2] > y0) & (p[:, 2] < top) & (p[:, 0] > m['ends'][0]) & (p[:, 0] < m['ends'][1]) & (p[:, 1] > m['main'] - .5)]
        e, at = out_of(p[:, :2], line)
        q = abs(e) < .5
        return p[q], e[q], at[q]

    p, e, at = near(test)
    stands = sheet(p[:, [0, 2, 1]])
    lp, le, lat = near(learn)
    keep = sheet(lp[:, [0, 2, 1]])
    lp, le, lat = lp[keep], le[keep], lat[keep]
    far_off, who = cKDTree(np.c_[lat, lp[:, 2]]).query(np.c_[at, p[:, 2]], k=3, distance_upper_bound=.45) if len(le) > 3 and len(p) else (np.full((len(p), 3), np.inf), None)
    depth = np.zeros(len(p))
    for k in np.flatnonzero(np.isfinite(far_off[:, 1])):
        depth[k] = np.median(le[who[k][np.isfinite(far_off[k])]])
    return abs(e), abs(e[stands]), abs(e - depth)[stands], np.floor(p[stands, 0] / .5), e[stands]


def heldout(m, masses, test, learn):
    """`measure` over every mass above the ground floor."""
    got = [measure(m, v, test, learn, m['low']) for v in (masses[1:] or masses)]
    say = lambda v: {'returns': len(v), 'median': round(float(np.median(v)), 3), 'p90': round(float(np.percentile(v, 90)), 3),
                     'within_12cm': round(float((v < .12).mean()), 2)} if len(v) else {'returns': 0}
    every, wall, relief, where, signed = (np.concatenate(v) for v in zip(*got))
    column = {c: float(np.median(wall[where == c])) for c in np.unique(where)}
    wide = {c: float(np.percentile(wall[where == c], 90)) for c in column}
    n = max(1, round((m['ends'][1] - m['ends'][0]) / .5))
    return {'signed': round(float(np.median(signed)), 3) if len(signed) else None, 'all': say(every), 'wall': say(wall), 'relief': say(relief), 'length_seen': round(min(len(column) / n, 1.), 2),
            'length_median_4cm': round(min(sum(v <= .04 for v in column.values()) / n, 1.), 2), 'length_p90_12cm': round(min(sum(v <= .12 for v in wide.values()) / n, 1.), 2)}


def street(files, name, start, end):
    """The centre line of a street from one cross street to another."""
    parts = {f['properties']['f_st']: f for f in files['streets'] if f['properties'].get('streetname') == name}
    line, at = [], start
    while at != end:
        g = parts[at]['geometry']
        line += [world.lonlat(*c[:2]) for c in (g['coordinates'][0] if g['type'].startswith('Multi') else g['coordinates'])]
        at = parts[at]['properties']['t_st']
    return np.array([line[0], line[-1]])


def frontages(files, centre):
    """Footprints that face the street: side, stretch along it, how far out, and what is beside them."""
    shapes = []
    for f in files['footprints']:
        for poly in f['geometry']['coordinates']:
            ring = np.array([world.lonlat(*c[:2]) for c in poly[0]])
            if np.hypot(*(ring - centre.mean(0)).T).min() < np.hypot(*(centre[1] - centre[0])):
                shapes.append((f['properties']['area_id'], Polygon(ring).buffer(0)))
    found = []
    for a, b in (centre, centre[::-1]):
        along = (b - a) / np.linalg.norm(b - a)
        out = np.array([-along[1], along[0]])
        flat = [(i, affinity.affine_transform(g, [*along, *out, -along @ a, -out @ a])) for i, g in shapes]
        at = np.arange(0, np.linalg.norm(b - a), .25)
        owner, edge = np.full(len(at), -1), np.full(len(at), -25.)
        for k, (_, g) in enumerate(flat):
            s0, d0, s1, d1 = g.bounds
            if d1 > 0 or d1 < -25 or s1 < 0 or s0 > at[-1]:
                continue
            for c in np.flatnonzero((at > s0) & (at < s1)):
                hit = g.intersection(LineString([(at[c], -60), (at[c], 0)]))
                if not hit.is_empty and hit.bounds[3] > edge[c]:
                    owner[c], edge[c] = k, hit.bounds[3]
        for k in sorted(set(owner.tolist()) - {-1}, key=lambda k: flat[k][1].bounds[0]):
            q = owner == k
            if q.sum() < 12:
                continue
            flat_plan = flat[k][1]
            s0, _, s1, _ = flat_plan.bounds
            rear = flat_plan.intersection(box(s0 - 1, edge[q].max() - 8, s1 + 1, edge[q].max() - 5)).bounds
            beside = [bool(((at > s0 - 4) & (at < s0 - .5) & (owner >= 0)).any()), bool(((at > s1 + .5) & (at < s1 + 4) & (owner >= 0)).any())]
            found.append({'side': 'E' if out[0] < 0 else 'W', 'footprint': flat[k][0], 'plan': flat[k][1], 'origin': a, 'along': along, 's': [s0, s1],
                          'd': [float(np.percentile(edge[q], 15)), float(edge[q].max())], 'open': [not v for v in beside], 'behind': [rear[0], rear[2]] if len(rear) == 4 and rear[0] == rear[0] else [s0, s1]})
    return found


def part_walls(found, p):
    """Moves a shared boundary to where the roof height steps, when it steps within a metre of the footprint's line."""
    for a, b in zip(found[:-1], found[1:]):
        if a['side'] != b['side'] or b['s'][0] - a['s'][1] > 1.5:
            continue
        if b['s'][0] - a['s'][1] > .4:     # open air between them: each keeps its own end
            a['wall'] = b['wall_before'] = 'gap'
            continue
        mid = (a['s'][1] + b['s'][0]) / 2
        s, d = turn(p[:, [0, 2]], a['origin'], a['along'])
        back = min(a['d'][0], b['d'][0])
        q = (abs(s - mid) < 1.6) & (d < back - 1.5) & (d > back - 6)
        col = np.floor((s[q] - mid + 1.6) / .1).astype(int)
        h = np.array([np.median(p[q, 1][col == c]) if (col == c).sum() > 3 else np.nan for c in range(32)])
        step = [(abs(np.nanmedian(h[c:c + 5]) - np.nanmedian(h[c - 5:c])), c) for c in range(6, 27) if np.isfinite(h[c - 5:c]).sum() > 2 and np.isfinite(h[c:c + 5]).sum() > 2]
        best = max(step, default=(0, 0))
        a['wall'] = b['wall_before'] = 'footprint'
        near_line = [c for v, c in step if v > .9 * best[0] and abs(c - 16) <= 6] if best[0] > .4 else []    # farther off it is an eave
        if near_line:
            mid = mid - 1.6 + np.mean(near_line) * .1
            a['wall'] = b['wall_before'] = 'roof step'
        a['s'][1] = b['s'][0] = mid


def lids(masses):
    """Slabs one cell thick that close the underside and the top of every bay, where two height ranges differ in plan."""
    out = []
    for low, up in zip(masses[:-1], masses[1:]):
        if low['front'] != up['front']:
            y = round(up['y'][0], 1)
            deep = max(abs(LineString(a['front']).hausdorff_distance(LineString(b['front']))) for a, b in ((low, up), (up, low)))
            for mass, span in ((low, [y - .1, y]), (up, [y, y + .1])):
                top = {'top': [[a, min(v, round(span[1], 1))] for a, v in mass['top']]} if 'top' in mass else {}
                out.append({**top, 'y': [round(v, 1) for v in span], 'front': mass['front'], 'wall': 'wall', 'thick': round(min(deep + .4, 1.9), 2), 'source': 'guessed', 'slab': True})
    return out


def solid(m, f, masses, p):
    """The whole plan outline, and the roof as a coarse height grid: what closes the building behind its front."""
    plan = affinity.affine_transform(f['plan'], _between(f, m))
    front = Polygon([*masses[-1]['front'], ]).buffer(0)
    body = plan.intersection(box(m['ends'][0], -200, m['ends'][1], m['main'] - BACK + .05))
    whole = unary_union([body, front.buffer(.01)])
    if whole.geom_type != 'Polygon':
        whole = max(whole.geoms, key=lambda g: g.area)
    ring = np.round(np.array(whole.simplify(.05).exterior.coords), 2)
    s0, d0, s1, d1 = whole.bounds
    n, k = int(np.ceil((s1 - s0) / .5)), int(np.ceil((d1 - d0) / .5))
    i, j = np.floor((p[:, 0] - s0) / .5).astype(int), np.floor((p[:, 1] - d0) / .5).astype(int)
    q = (i >= 0) & (i < n) & (j >= 0) & (j < k) & (p[:, 2] > m['ground'] + 2)
    cell = {}
    for c, y in zip((i[q] * k + j[q]).tolist(), p[q, 2].tolist()):
        cell.setdefault(c, []).append(y)
    grid = [[round(float(np.median(cell[a * k + b])), 2) if len(cell.get(a * k + b, ())) > 2 else None for b in range(k)] for a in range(n)]
    return {'outline': ring.tolist(), 'outline_source': 'front measured, sides and back from the footprint (assumed)',
            'roof': {'s0': round(s0, 2), 'd0': round(d0, 2), 'step': .5, 'y': grid}}


def _between(f, m):
    """shapely's affine from the street's frame to the building's."""
    u, v = np.array([f['along'], [-f['along'][1], f['along'][0]]]), np.array([m['along'], [-m['along'][1], m['along'][0]]])
    r, t = v @ u.T, v @ (np.asarray(f['origin']) - m['origin'])
    return [*r[0], *r[1], *t]


def picture(path, m, masses, p, plan=None):
    """Returns and lines in plan at 4 cm a pixel, drawn three times larger. Upper walls above, ground floor below."""
    s0, s1, d0, d1 = -1.5, m['width'] + 1.5, m['main'] - 5, m['main'] + 3.5
    px, up = .04, 3
    w, h = int((s1 - s0) / px), int((d1 - d0) / px)
    at = lambda v: np.c_[(np.asarray(v)[:, 0] - s0) / px, (d1 - np.asarray(v)[:, 1]) / px]
    views = []
    for mass in masses[::-1]:
        y0, y1 = mass['y']
        q = (p[:, 2] > max(y0, m['ground'] + .4)) & (p[:, 2] < y1 + 1)
        xy = at(p[q]).astype(int)
        ok = (xy[:, 0] >= 0) & (xy[:, 0] < w) & (xy[:, 1] >= 0) & (xy[:, 1] < h)
        n = np.zeros((h, w), np.float32)
        np.add.at(n, (xy[ok, 1], xy[ok, 0]), 1)
        im = cv2.resize(np.clip(n * 70, 0, 255).astype(np.uint8), None, fx=up, fy=up, interpolation=cv2.INTER_NEAREST)
        im = cv2.cvtColor(im, cv2.COLOR_GRAY2BGR)
        if plan is not None:
            cv2.polylines(im, [(at(np.array(plan.exterior.coords)) * up).astype(np.int32)], True, (110, 70, 0), 1)
        cv2.polylines(im, [(at(mass['front']) * up).astype(np.int32)], False, (60, 200, 60), 1, cv2.LINE_AA)
        for v in at(mass['front']):
            cv2.circle(im, tuple(int(c) for c in v * up), 4, (60, 60, 255), 1, cv2.LINE_AA)
        for k in range(int(math.ceil(s0)), int(s1) + 1):
            cv2.line(im, (int((k - s0) / px * up), 0), (int((k - s0) / px * up), 8), (255, 255, 255))
        cv2.putText(im, f'y {y0:.1f}..{y1:.1f}  ticks 1 m', (12, 26), 0, .6, (255, 255, 255), 1, cv2.LINE_AA)
        views.append(im)
    cv2.imwrite(str(path), np.vstack(views))


def plain(v):
    """Numpy values as JSON ones."""
    return v.item() if isinstance(v, np.generic) else v.tolist() if isinstance(v, np.ndarray) else str(v)


def block(files, p, name, start, end, out):
    """Every front on both sides of a street between two cross streets."""
    centre = street(files, name, start, end)
    mid, long = centre.mean(0), np.hypot(*(centre[1] - centre[0]))
    p = p[np.hypot(p[:, 0] - mid[0], p[:, 2] - mid[1]) < long / 2 + 45]
    half = np.random.default_rng(7).random(len(p)) < .5
    found = frontages(files, centre)
    part_walls(found, p[half])
    doors = [(f['properties']['address'], np.array(world.lonlat(*f['geometry']['coordinates'][:2]))) for f in files['addresses']
             if (f['properties'].get('address') or '').endswith(name)]
    index, count = [], {}
    for f in found:
        count[f['side']] = count.get(f['side'], 0) + 1
        i = f"{f['side']}{count[f['side']]:02d}"
        s, d = turn(p[:, [0, 2]], f['origin'], f['along'])
        q = (s > f['s'][0] - 7) & (s < f['s'][1] + 7) & (d > f['d'][0] - 45) & (d < f['d'][1] + 6)
        near, learn = p[q], half[q]
        kerb = (s[q] > f['s'][0]) & (s[q] < f['s'][1]) & (d[q] > f['d'][1] + .3) & (d[q] < f['d'][1] + 3)
        ground = float(np.percentile(near[kerb, 1], 10))
        row = {'id': i, 'footprint': f['footprint'], 'side': f['side'], 'street': [round(float(v), 2) for v in f['s']], 'ground': round(ground, 2),
               'address': sorted(a for a, xy in doors if f['plan'].buffer(.5).contains(_point(xy, f)))}
        try:
            find = lambda v: fit(v, f['origin'], f['along'], *f['s'], f['d'][0] - 2.2, f['d'][1] + .4, ground, f['open'], f['behind'])
            m = find(near)
        except ValueError as e:
            index.append({**row, 'error': str(e)})
            print(i, 'no front:', e)
            continue
        try:
            trial = find(near[learn])
        except ValueError as e:
            # A narrow front may have enough points only in the full survey.
            error = {'error': str(e)}
        else:
            a, b = local(near[learn], trial), local(near[~learn], trial)
            error = heldout(trial, shape(trial, a)[0], b, a)
            error['bays_in_trial'] = sum(r['kind'] == 'bay' for r in trial['runs'])
        a = local(near, m)
        masses, parts = shape(m, a)
        whole = solid(m, f, masses, a)
        bays = [{'s': [round(v, 2) for v in r['s']], 'width': round(r['s'][1] - r['s'][0], 2), 'deep': round(r['level'] - m['main'], 3), 'y': [round(r['low'], 2), None if r['top'] is None else round(r['top'], 2)],
                 'returns': r['returns'], 'source': r['source']} for r in m['runs'] if r['kind'] == 'bay']
        spec = {**row, 'origin': [round(float(v), 4) for v in m['origin']], 'along': [round(float(v), 6) for v in m['along']], 'width': round(m['width'], 2), 'main': round(m['main'], 3),
                'colours': {'wall': [9, 24]}, 'masses': masses + lids(masses), 'marks': [], 'parts': parts, 'bays': bays, 'joins': m['joins'], 'sides': m['sides'],
                'arcs': [{'end': k, **c} for k, c in m['arcs']], 'heldout': error, 'boundaries': [f.get('wall_before', 'open'), f.get('wall', 'open')], **whole}
        (out / f'{i}.json').write_text(json.dumps(spec, default=plain))
        picture(out / f'{i}.png', m, masses, a, affinity.affine_transform(f['plan'], _between(f, m)))
        index.append({**row, 'width': spec['width'], 'bays': len(bays), 'arcs': len(m['arcs']), 'heldout': error, 'file': f'{i}.json'})
        if 'error' in error:
            print(f"{i} fitted from all returns, no held-out score: {error['error']}", flush=True)
            continue
        w = error['wall']
        print(f"{i} {row['address'][:1]} {m['width']:5.1f} m  bays {[(float(v['width']), v['deep']) for v in bays]}/{error['bays_in_trial']} arcs {[round(c['radius'], 2) for _, c in m['arcs']]}  "
              f"signed {error['signed']} wall {w.get('median')}/{w.get('p90')} n{w['returns']}  relief {error['relief'].get('median')}/{error['relief'].get('p90')}  all {error['all'].get('median')}/{error['all'].get('p90')}  len seen {error['length_seen']} 4cm {error['length_median_4cm']} 12cm {error['length_p90_12cm']}", flush=True)
    (out / 'index.json').write_text(json.dumps({'street': name, 'from': start, 'to': end, 'fronts': index}, default=plain))
    return index


def _point(xy, f):
    from shapely.geometry import Point
    v = np.asarray(xy) - f['origin']
    return Point(v @ f['along'], v @ np.array([-f['along'][1], f['along'][0]]))


if __name__ == '__main__':
    ask = argparse.ArgumentParser()
    ask.add_argument('name'), ask.add_argument('start'), ask.add_argument('end'), ask.add_argument('--survey', required=True)
    ask.add_argument('--out', type=Path, default=world.ROOT / 'fronts')
    ask = ask.parse_args()
    with zipfile.ZipFile(ask.survey) as z:
        layers = {k: json.loads(z.read(f'{k}.geojson'))['features'] for k in ('footprints', 'streets', 'addresses')}
    points, code = world.lidar()
    ask.out.mkdir(parents=True, exist_ok=True)
    block(layers, points[code != 7], ask.name, ask.start, ask.end, ask.out)
