"""Turns what a detector boxed on unrolled views into a measured frontage for build.py. No learned model runs here.

    parse.py ID [FRONTAGE.json]     # reads ROOT/unrolled/ID, writes ROOT/parsed/ID.json, ID-overlay.png and ID-signs/

Each view votes once for a thing. A side of a box counts only where that view sees it: not at a blank column, not under a
tree or a pole. Sides are then moved to the strongest straight edge near them in each view, and the views' middle value kept.
Sizes and lines that nearly agree are made equal. A place in the grid of windows that no view shows takes its column's
window and says `repeated`. Lengths here are metres on a real front, and none was chosen for one building."""
import json
import sys
from pathlib import Path

import cv2
import numpy as np

import unroll
import world

sys.path.append(str(Path(__file__).resolve().parent.parent))
import build  # noqa: E402
import bake  # noqa: E402  (the palette's Python twin lives there)

HOLES = ('window', 'shopfront', 'transom', 'door')
HIDERS = (4, 9, 12, 13, 17, 20, 66, 69, 76, 80, 83, 87, 90, 93, 102, 116, 127, 132, 136, 138)    # ADE20K: plants, people, vehicles, poles, loose things
ALIKE = .16     # two boxes whose seen sides all lie this close are one thing
SNAP = .12      # how far a side may move to an edge
EVEN = .13      # windows whose sides differ by less are meant to be equal
FLAT = 10       # of 255: less change of tone than this over a whole box is a painted panel. Panels measured 3 to 5, windows 18 and up
PANE = .06      # a box nearer than this to two sides of the one round it is a pane of it, not its glass
SMALL, LARGE = (.25, .4), (6.5, 4.2)    # width and height of the least and the greatest opening


def middle(v, w):
    """Weighted median."""
    v, w = np.asarray(v, float), np.asarray(w, float)
    o = np.argsort(v)
    c = np.cumsum(w[o])
    return float(v[o][np.searchsorted(c, c[-1] / 2)])


def spread(v, w):
    m = middle(v, w)
    return middle(np.abs(np.asarray(v, float) - m), w)


class View:
    """One unrolled photograph: its colours, what it cannot see, and how sharp each column is."""

    def __init__(self, img, hide, gain, scale, lean=None, rise=None):
        """`lean` is how far along the wall a line of sight runs for each metre it goes in, at every column; `rise`, how far up, at every column for a point one metre over the camera, with the camera's height."""
        self.scale, self.hide, self.gain = scale, hide, gain
        self.lean = np.zeros(hide.shape[1]) if lean is None else lean
        self.rise = rise
        g = cv2.GaussianBlur(cv2.cvtColor(img, cv2.COLOR_BGR2LAB).astype(np.float32), (0, 0), 1.2)
        light = g[..., 0]
        seen = light[~hide]
        self.noise = float(np.percentile(seen, 90) - np.percentile(seen, 10)) / 100 if seen.size else 1.
        self.gx, self.gy = cv2.Sobel(light, cv2.CV_32F, 1, 0) / 8, cv2.Sobel(light, cv2.CV_32F, 0, 1) / 8
        self.light, self.lab = light, g

    def side(self, box, k):
        """How much of side k (left, top, right, bottom) this view really sees, 0 to 1."""
        x0, y0, x1, y1 = (int(round(v * self.scale)) for v in box)
        h, w = self.hide.shape
        r = 3
        if k in (0, 2):
            x = (x0, x1)[k == 2]
            if x - r < 0 or x + r >= w:
                return 0.
            q = self.hide[max(y0, 0):max(y1, 1), x - r:x + r + 1]
        else:
            y = (y0, y1)[k == 3]
            if y - r < 0 or y + r >= h:
                return 0.
            q = self.hide[y - r:y + r + 1, max(x0, 0):max(x1, 1)]
        return 1 - float(q.mean()) if q.size else 0.

    def sees(self, box):
        x0, y0, x1, y1 = (int(round(v * self.scale)) for v in box)
        q = self.hide[max(y0, 0):max(y1, 1), max(x0, 0):max(x1, 1)]
        return 1 - float(q.mean()) if q.size else 0.

    def edge(self, box, k, lean=.07):
        """Side k moved to the strongest straight edge within reach, and that edge's strength in lightness a pixel."""
        x0, y0, x1, y1 = box
        s, n = self.scale, int(min(SNAP, .15 * (x1 - x0 if k in (0, 2) else y1 - y0)) * self.scale)     # a small thing's side moves less
        if k in (0, 2):
            p, (a, b) = (x0, x1)[k == 2], (y0 + .12 * (y1 - y0), y1 - .12 * (y1 - y0))
            g, hide = self.gx, self.hide
        else:
            p, (a, b) = (y0, y1)[k == 3], (x0 + .12 * (x1 - x0), x1 - .12 * (x1 - x0))
            g, hide = self.gy.T, self.hide.T
        c, a, b = int(round(p * s)), max(int(a * s), 0), int(b * s) + 1
        lo, hi = max(c - n, 0), min(c + n + 1, g.shape[1])
        q, v = g[a:b, lo:hi], ~hide[a:b, lo:hi]
        count = v.sum(0)
        if hi - lo < 3 or not count.size or count.max() < 4:
            return p, 0.
        mean = np.abs((q * v).sum(0) / np.maximum(count, 1)) * (count > .4 * len(q))
        at = np.arange(lo, hi)
        j = int(np.argmax(mean * np.exp(-.5 * ((at - p * s) / (lean * s)) ** 2)))
        if 0 < j < len(mean) - 1:       # a parabola through the peak, for the part of a pixel
            l, m, r = mean[j - 1:j + 2]
            d = .5 * (l - r) / (l - 2 * m + r) if l - 2 * m + r < 0 else 0
        else:
            d = 0
        return (at[j] + d + .5) / s, float(mean[j])


def overlap(a, b):
    w, h = min(a[2], b[2]) - max(a[0], b[0]), min(a[3], b[3]) - max(a[1], b[1])
    return max(w, 0) * max(h, 0)


def has(things, t):
    return any(x is t for x in things)


def area(a):
    return (a[2] - a[0]) * (a[3] - a[1])


def gather(found, views):
    """Boxes of many views, {view: [[x0, y0, x1, y1, score, name]...]} in metres, as one list of things."""
    boxes = []
    for v, rows in found.items():
        for *b, s, name in rows:
            b = np.array(b, float)
            if not (SMALL[0] <= b[2] - b[0] <= LARGE[0] and SMALL[1] <= b[3] - b[1] <= LARGE[1]):
                continue
            x = np.clip((b[[0, 2]] * views[v].scale).astype(int), 0, len(views[v].gain) - 1)
            sharp = float(views[v].gain[x[0]:x[1] + 1].mean())
            boxes.append((s * sharp, v, b, np.array([views[v].side(b, k) > .55 for k in range(4)]), s, name, sharp))
    boxes.sort(key=lambda q: -q[0] * (.3 + q[3].mean()))
    things = []
    for q in boxes:
        best = None
        for t in things:
            both = q[3] & t['sure']
            if both.sum() < 2 or not both[[0, 2]].any() or not both[[1, 3]].any():
                continue
            gap = np.abs(q[2] - t['box'])[both].max()
            if gap < ALIKE and overlap(q[2], t['box']) > .5 * min(area(q[2]), area(t['box'])) and (best is None or gap < best[0]):
                best = gap, t
        if best:
            t = best[1]
            t['rows'].append(q)
            w = [[r[0] * (r[3][k] + .02) for r in t['rows']] for k in range(4)]
            t['box'] = np.array([middle([r[2][k] for r in t['rows']], w[k]) for k in range(4)])
            t['sure'] = t['sure'] | q[3]
        else:
            things.append({'box': q[2].copy(), 'sure': q[3].copy(), 'rows': [q]})
    out = []
    for t in things:
        by = {}
        for r in t['rows']:
            if r[1] not in by or r[4] > by[r[1]][4]:
                by[r[1]] = r
        able = [v for v in views if views[v].sees(t['box']) > .6 and views[v].gain[int(np.clip(t['box'][[0, 2]].mean() * views[v].scale, 0, len(views[v].gain) - 1))] > 0]
        names = {}
        for r in by.values():
            names[r[5]] = names.get(r[5], 0) + r[4]
        for r in t['rows']:
            names[r[5]] = names.get(r[5], 0) + .1 * r[4]
        out.append({'box': t['box'], 'own': {v: r[2] for v, r in by.items()}, 'sure': t['sure'], 'views': sorted(by), 'votes': sum(r[4] for r in by.values()), 'able': len(able),
                    'share': len(set(by) & set(able)) / max(len(able), 1), 'top': max(r[4] for r in by.values()), 'names': names})
    return out


def believed(t):
    """A thing two views put at one place on the wall, or one clear look where nobody else could see. Two are much: what stands off the wall moves between views."""
    return (len(t['views']) >= 2 and t['share'] >= .16 and t['votes'] >= .35) or (t['able'] <= 2 and t['top'] >= .2)


def nest(things):
    """Openings with their casings, from boxes of casings, glass, panes, pairs and whole shopfronts all mixed."""
    things = sorted((t for t in things if believed(t)), key=lambda t: -area(t['box']))
    inside = lambda a, b: overlap(a['box'], b['box']) > .9 * area(a['box']) and area(a['box']) < .93 * area(b['box'])
    size = lambda t: (t['box'][2] - t['box'][0], t['box'][3] - t['box'][1])

    def take(t, casing=None):
        kids = [k for k in things if k is not t and inside(k, t)]
        wide, high = size(t)
        if casing is None:
            edge = lambda k: np.array([k['box'][0] - t['box'][0], k['box'][1] - t['box'][1], t['box'][2] - k['box'][2], t['box'][3] - k['box'][3]])
            glass = [k for k in kids if (edge(k) > .02).all() and (edge(k) > PANE).sum() >= 3 and (edge(k)[[0, 2]] < min(.6, .45 * wide)).all()
                     and (size(k)[1] > .55 * high or area(k['box']) > .12 * area(t['box'])) and edge(k)[1] < .3 * high and wide < 3.]
            tall = [k for k in glass if edge(k)[3] < .3 * high]
            for k in [k for k in glass if not has(tall, k)]:
                # short glass over a panel is a real thing; the upper half of a sash window is not a window
                under = [o for o in kids if o['box'][1] > k['box'][3] - .15 and size(o)[1] > .5 * size(k)[1] and abs(size(o)[0] - size(k)[0]) < .25 * size(k)[0] and o['votes'] > .25 * k['votes']]
                if under or any(o['votes'] > .35 * k['votes'] for o in tall):
                    glass = [o for o in glass if o is not k]
                    if under and not tall:
                        low = max(under, key=lambda o: o['votes'])
                        glass.append({**k, 'box': np.r_[np.minimum(k['box'][:2], low['box'][:2]), np.maximum(k['box'][2:], low['box'][2:])], 'own': {}})
            if glass:
                return take(max(glass, key=lambda k: k['votes']), t)
        kids = [k for k in kids if area(k['box']) < .7 * area(t['box'])]       # its parts, not itself again
        apart = []
        for k in sorted(kids, key=lambda k: -k['votes']):
            if all(overlap(k['box'], o['box']) < .15 * min(area(k['box']), area(o['box'])) for o in apart):
                apart.append(k)
        # parts of one sash window: halves stacked in a frame of ordinary height, or a pair of casements in a narrow one
        sash = wide < 1.6 and high < 2.7 or all(size(k)[0] > .8 * wide for k in apart) and high < 2.7 and len(apart) == 2 and min(size(k)[1] for k in apart) > .6 * max(size(k)[1] for k in apart)
        if len(apart) >= 2 and not sash and (sum(k['votes'] for k in apart) / len(apart) > .45 * t['votes'] or wide > 4):
            return [o for k in apart for o in take(k)]
        return [{'opening': t, 'casing': casing}]

    out = []
    for t in things:
        taken = [o['casing'] or o['opening'] for o in out]
        if any(overlap(t['box'], u['box']) > .3 * min(area(t['box']), area(u['box'])) for u in taken):
            continue
        for o in take(t):
            if not any(overlap(o['opening']['box'], u['opening']['box']) > .3 * min(area(o['opening']['box']), area(u['opening']['box'])) for u in out):
                out.append(o)
    return out


def settle(box, views, own=None):
    """The hole in the wall that the views show: its sides, how far views differ, edge strength, and how deep the glass sits.

    Glass set back from the wall looks shifted: from the left its right side hides nothing and its left side is cut by the
    wall, from below its head is seen low. So with depth r a side at x shows at x + r * lean, but never outside the hole."""
    out, off, strong, marks = np.array(box, float), np.full(4, np.nan), np.zeros(4), []
    for i, v in views.items():
        start = np.array(box, float)
        if own and i in own:       # its own box says where to look, if it is the same thing
            near = np.abs(own[i] - start) < 4 * SNAP
            start[near] = own[i][near]
        for k in range(4):
            seen = v.side(start, k)
            x = int(np.clip((start[k] if k in (0, 2) else (start[0] + start[2]) / 2) * v.scale, 0, len(v.gain) - 1))
            if seen < .55 or v.gain[x] <= 0:
                continue
            p, s = v.edge(start, k)
            if s > 1.:
                marks.append((k, p, v.gain[x] ** 2 * seen * min(s, 12) / (1 + v.lean[x] ** 2), v.lean[x] if k in (0, 2) else (v.rise[0][x] * max(v.rise[1] - start[1], 0) if v.rise else 0.), s))
    if not marks:
        return out, off, strong, 0.
    side, at, w, lean, s = (np.array(c) for c in zip(*marks))
    side = side.astype(int)
    best = None
    for r in np.arange(0, .46, .05):
        # what each view would add back: sides can only have moved inwards
        back = np.where(side == 0, -np.maximum(r * lean, 0), np.where(side == 2, -np.minimum(r * lean, 0), np.where(side == 1, -r * lean, 0)))
        fit = {k: middle((at + back)[side == k], w[side == k]) for k in set(side.tolist())}
        miss = np.minimum(np.abs(at + back - np.array([fit[k] for k in side])), .15)
        cost = (miss * w).sum() / w.sum() + .02 * r
        if best is None or cost < best[0] - 1e-9:
            best = cost, r, fit, at + back
    _, deep, fit, true = best
    for k, v in fit.items():
        q = side == k
        out[k], off[k], strong[k] = v, spread(true[q], w[q]), float(np.median(s[q]))
    return out, off, strong, float(deep)


def even(windows, key='box'):
    """Columns and rows of near-equal sides made exactly equal, each group to its own middle value."""
    for k, other in ((0, 2), (2, 0), (1, 3), (3, 1)):
        left = list(range(len(windows)))
        while left:
            a = windows[left[0]]
            lines = [a[key][k]]
            group = [left[0]]
            for j in left[1:]:
                b = windows[j]
                along = (0, 2) if k in (1, 3) else (1, 3)
                same = abs(b[key][k] - np.median(lines)) < EVEN and abs((b[key][other] - b[key][k]) - (a[key][other] - a[key][k])) < 1.6 * EVEN
                if same:
                    group.append(j)
                    lines.append(b[key][k])
            m = middle([windows[j][key][k] for j in group], [windows[j].get('weight', 1) for j in group])
            for j in group:
                windows[j].setdefault('new', windows[j][key].copy())[k] = m
            left = [j for j in left if j not in group]
    for w in windows:
        w[key] = w.pop('new')
    return windows


def repeat(windows, views, height, faint=()):
    """Gaps in the grid of windows. One view's box at the very place is enough there (`faint`); where every view is blocked the
    column's window is repeated; where a view is clear and shows none, the gap is left."""
    rows = []
    for w in sorted(windows, key=lambda w: w['box'][1]):
        c = (w['box'][1] + w['box'][3]) / 2
        for r in rows:
            if abs(np.median([(q['box'][1] + q['box'][3]) / 2 for q in r]) - c) < .9:
                r.append(w)
                break
        else:
            rows.append([w])
    rows = [r for r in rows if len(r) >= 2]
    cols = []
    for w in windows:
        for c in cols:
            if abs(c[0]['box'][0] - w['box'][0]) < 2 * EVEN and abs(c[0]['box'][2] - w['box'][2]) < 2 * EVEN:
                c.append(w)
                break
        else:
            cols.append([w])
    new = []
    for c in cols:
        for r in rows:
            if any(has(r, w) for w in c):
                continue
            # its offset from the row's other windows, as its column mate has from its own row
            mate = min(c, key=lambda w: abs((w['box'][1] + w['box'][3]) / 2 - np.median([(q['box'][1] + q['box'][3]) / 2 for q in r])))
            home = next((q for q in rows if has(q, mate)), None)
            if home is None:
                continue
            step = []
            for w in r:       # how far windows that have a mate in the home row sit from it
                for q in home:
                    if abs(q['box'][0] - w['box'][0]) < 2 * EVEN:
                        step.append(w['box'][1::2] - q['box'][1::2])
            if not step:
                continue
            dy = np.median(np.array(step).mean(1))
            box = mate['box'] + [0, dy, 0, dy]
            if box[1] < 0 or box[3] > height or any(overlap(box, w['box']) > .1 * area(box) for w in windows + new):
                continue
            hint = [t for t in faint if np.abs(t['box'] - box)[t['sure']].max(initial=9) < 2.2 * EVEN or mate['casing'] is not None
                    and np.abs(t['box'] - mate['casing'] - [0, dy, 0, dy])[t['sure']].max(initial=9) < 2.2 * EVEN]
            if hint:
                at, off, strong, _ = settle(box, views)
                new.append({**mate, 'box': at, 'casing': None if mate['casing'] is None else mate['casing'] + [0, dy, 0, dy], 'off': off, 'strong': strong,
                            'source': 'seen', 'views': hint[0]['views'], 'confidence': round(min(.6, 2 * hint[0]['top']), 2)})
                continue
            clear = max([v.sees(box) for v in views.values() if v.gain[int(np.clip((box[0] + box[2]) / 2 * v.scale, 0, len(v.gain) - 1))] > 0], default=0)
            if clear < .6:
                new.append({**mate, 'box': box, 'casing': None if mate['casing'] is None else mate['casing'] + [0, dy, 0, dy], 'source': 'repeated', 'confidence': round(.5 * mate['confidence'], 2)})
    return windows + new


def lines(windows):
    """Windows by storey and by column, as lists of their places in `windows`."""
    rows, cols = [], []
    for i in sorted(range(len(windows)), key=lambda i: windows[i]['box'][1]):
        c = windows[i]['box'][1::2].mean()
        near = [r for r in rows if abs(np.median([windows[j]['box'][1::2].mean() for j in r]) - c) < .9]
        near[0].append(i) if near else rows.append([i])
    for i in sorted(range(len(windows)), key=lambda i: windows[i]['box'][0]):
        b = windows[i]['box']
        near = [c for c in cols if abs(np.median([windows[j]['box'][::2].mean() for j in c]) - b[::2].mean()) < .35]
        near[0].append(i) if near else cols.append([i])
    return rows, cols


def row_of(windows, rows, w):
    return [windows[j] for j in next(r for r in rows if w in r) if j != w]


def ask_mates(windows, views):
    """A side out of line with the windows above, below and beside it moves to their line if the photographs show an edge there too."""
    rows, cols = lines(windows)
    for w in range(len(windows)):
        me = windows[w]
        col = [windows[j] for j in next(c for c in cols if w in c) if j != w]
        tall = lambda q: q['box'][3] - q['box'][1]
        row = [windows[j] for j in next(r for r in rows if w in r) if j != w and abs(tall(windows[j]) - tall(me)) < .3 * tall(me)]
        cased = [c for c in col if c['casing'] is not None]
        if me['casing'] is None and cased:      # what it calls a window is what its mates call the casing
            dy = [me['box'][3] - c['casing'][3] for c in cased]
            j = int(np.argmin([np.abs(me['box'] - c['casing'] - [0, d, 0, d]).max() for c, d in zip(cased, dy)]))
            shift = np.array([0, dy[j], 0, dy[j]])
            if np.abs(me['box'] - cased[j]['casing'] - shift).max() < 1.5 * EVEN and np.abs(me['box'] - cased[j]['box'] - shift).max() > 2 * EVEN:
                me['casing'] = me['box']
                me['box'], me['off'], me['strong'], me['deep'] = settle(cased[j]['box'] + shift, views)
        beside = me['casing'] is None and col and all(tall(me) < .65 * tall(c) for c in col)
        for k, o in ((1, 3), (3, 1)):           # half a sash window: one end in line with its row, the other a pane short
            line = [r['box'][k] for r in row_of(windows, rows, w)]
            far = [r['box'][o] for r in row_of(windows, rows, w)]
            if beside and len(line) >= 2 and abs(np.median(line) - me['box'][k]) < 2 * EVEN and .35 < tall(me) / abs(np.median(far) - np.median(line)) < .65:
                me['box'][o] = float(np.median(far))
                break
        for k in range(4):
            if not me['sure'][k]:       # no view shows this side: it is where the nearest of its line has it
                known = [q for q in (col if k in (0, 2) else row) if q['sure'][k]]
                if known:
                    me['box'][k] = float(np.median([q['box'][k] for q in known]))
                continue
            peers = [c['box'][k] for c in col] if k in (0, 2) else [r['box'][k] for r in row]
            if len(peers) < 2:
                continue
            line = float(np.median(peers))
            agree = sum(abs(p - line) < EVEN for p in peers)
            if agree < 2 or agree < .5 * len(peers) or not .7 * EVEN < abs(line - me['box'][k]) < .5:
                continue
            o = k ^ 2       # the other side
            other = float(np.median([q['box'][o] for q in (col if k in (0, 2) else row)])) - me['box'][o]
            if abs(other - (line - me['box'][k])) < EVEN and abs(other) > .7 * EVEN:
                continue        # the whole window sits elsewhere: that is the building, not a mistake
            at = me['box'].copy()
            at[k] = line
            new, off, strong, _ = settle(at, views)
            if strong[k] > .4 * me['strong'][k] and abs(new[k] - line) < EVEN:
                me['box'][k], me['off'][k], me['strong'][k] = new[k], off[k], strong[k]
    return windows


def blank(box, views):
    """Whether the views show a plain panel there: one flat tone, no darker than what is round it. Glass always holds something."""
    flat, pale = [], []
    for v in views.values():
        x0, y0, x1, y1 = (int(q * v.scale) for q in box + [.1, .1, -.1, -.1])
        m = ~v.hide[max(y0, 0):y1, max(x0, 0):x1]
        if not m.size or m.mean() < .6 or v.gain[min((x0 + x1) // 2, len(v.gain) - 1)] <= 0:
            continue
        inner = v.light[max(y0, 0):y1, max(x0, 0):x1][m]
        ring = v.light[box_mask(v, box + [-.2, -.2, .2, .2], box)]
        flat.append(np.percentile(inner, 90) - np.percentile(inner, 10))
        pale.append(np.median(inner) - np.median(ring) if ring.size else 0)
    return len(flat) >= 2 and np.median(flat) < FLAT and np.median(pale) > -10


def openings(found, views, height):
    """Every opening on a strip. Boxes are metres from the strip's left and top."""
    out = []
    things = gather({v: [r for r in rows if r[5] in HOLES] for v, rows in found.items()}, views)
    panes = [t for t in things if len(t['views']) >= 2]
    for n in nest(things):
        t = n['opening']
        box, off, strong, deep = settle(t['box'], views, t['own'])
        casing = None
        if n['casing']:
            casing = settle(n['casing']['box'], views)[0]
            casing = np.r_[np.minimum(casing[:2], box[:2]), np.maximum(casing[2:], box[2:])]
        if blank(box, views):
            continue
        names = dict(t['names'])
        sure = 1 - np.prod([1 - min(.9, 2 * t['votes'] / max(len(t['views']), 1)) for _ in t['views']])
        # two panes side by side that meet at one post
        pairs = [(a['votes'] + b['votes'], (a['box'][2] + b['box'][0]) / 2) for a in panes for b in panes if abs(b['box'][0] - a['box'][2]) < .2 and abs(a['box'][0] - box[0]) < .2 and abs(b['box'][2] - box[2]) < .2
                 and min(a['box'][3], b['box'][3]) - max(a['box'][1], b['box'][1]) > .4]
        post = max(pairs, default=(0, 0))
        out.append({'post': (post[1] - box[0]) / (box[2] - box[0]) if post[0] > .5 * t['votes'] else None, 'box': box, 'raw': box.copy(), 'casing': casing, 'names': names, 'off': off, 'strong': strong, 'deep': deep, 'sure': t['sure'], 'views': t['views'], 'source': 'seen' if t['sure'].sum() >= 2 else 'guessed',
                    'weight': t['votes'], 'confidence': round(float(sure * (.5 + .5 * min(1, t['share']))), 2)})
    out = even(ask_mates(out, views))
    return even(repeat(out, views, height, things))


def read(name):
    """The strips of a front as views, with the things found on each, in metres from the strip's left and top."""
    folder = world.ROOT / 'unrolled' / name
    meta = json.loads((folder / 'unrolled.json').read_text())
    found = json.loads((folder / 'detections.json').read_text())['found']
    spec = json.loads(open(meta['frontage']).read())
    out = []
    for k, at in enumerate(meta['strips']):
        strip = unroll.Strip(spec, k, at['y'][1] - spec['masses'][k]['y'][1])
        gain, points, views, things = np.load(folder / f'{k}-gain.npy'), strip.points(), {}, {}
        for i, v in enumerate(meta['views']):
            cam = meta['cameras'][v]
            c, img = np.array(cam['centre']), cv2.imread(str(folder / f'{k}-{v}.png'))
            x, y, _ = world.View(c, np.array(cam['R']), **cam['look']).project(points)
            kinds = cv2.remap(cv2.imread(str(folder / f'look-{v}.seg.png'), 0), x.astype(np.float32), y.astype(np.float32), cv2.INTER_NEAREST, borderValue=0)
            blank = ~img.any(2)
            blank = cv2.morphologyEx(blank.astype(np.uint8), cv2.MORPH_OPEN, np.ones((9, 9))) > 0
            hide = cv2.dilate((blank | np.isin(kinds, np.array(HIDERS) + 1)).astype(np.uint8), np.ones((7, 7))) > 0
            q = np.array([c[0], c[2]]) - strip.xz
            n = (q * strip.n[strip.face]).sum(1)
            n = np.where(n > .5, n, np.inf)
            views[v] = View(img, hide, gain[i], meta['scale'], (q * strip.t[strip.face]).sum(1) / n, (1 / n, strip.y1 - c[1]))
            views[v].img, views[v].kinds = img, kinds
            things[v] = [[*(np.array(r[:4]) / meta['scale']), r[4], r[5]] for r in found[f'{k}-{v}']]
        out.append((strip, views, things))
    return spec, meta, out


def composite(views):
    """The front as one picture: every pixel from the sharpest view that sees it, and how many do. Views are chosen, never mixed."""
    names = list(views)
    h, w = views[names[0]].hide.shape
    # a face keeps one view where it can: gain is smoothed so that neighbours agree on who is sharpest
    gain = np.array([cv2.blur(views[v].gain[None], (101, 1))[0] * (views[v].gain > 0) for v in names])
    score = np.array([np.where(views[v].hide, 0, gain[i][None]) for i, v in enumerate(names)])
    best = score.argmax(0)
    img = np.take_along_axis(np.array([views[v].img for v in names]), best[None, ..., None], 0)[0].copy()
    seen = (score > 0).sum(0)
    img[seen == 0] = (200, 0, 200)
    return img, seen


GROUND = (6, 11)        # ADE20K's road and pavement: the greys a photograph's white balance is read from
SKY = 2


def linear(bgr):
    v = np.asarray(bgr, float)[..., ::-1] / 255
    return np.where(v <= .04045, v / 12.92, ((v + .055) / 1.055) ** 2.4)


def to_lab(rgb):
    """CIELAB of linear RGB."""
    m = np.array([[.4124564, .3575761, .1804375], [.2126729, .7151522, .0721750], [.0193339, .1191920, .9503041]])
    t = np.asarray(rgb, float) @ m.T / [.95047, 1, 1.08883]
    f = np.where(t > .008856, np.cbrt(np.maximum(t, 0)), 7.787 * t + 16 / 116)
    return np.stack([116 * f[..., 1] - 16, 500 * (f[..., 0] - f[..., 1]), 200 * (f[..., 1] - f[..., 2])], -1)


def balance(folder, views_of):
    """The light of each view as three gains. Road and pavement are grey, so they give its colour; the brightest paint on the front gives its strength."""
    out = {}
    for v in views_of[0]:
        img, kinds = cv2.imread(str(folder / f'look-{v}.jpg')), cv2.imread(str(folder / f'look-{v}.seg.png'), 0)
        q = linear(img[np.isin(kinds, np.array(GROUND) + 1)])
        tint = np.median(q, 0) if len(q) > 500 else np.ones(3)
        tint = tint / tint.mean()
        # half the way: ground near a front also takes colour from what stands on it
        out[v] = 1 / tint ** .75
        light = [(linear(s[v].img[~s[v].hide & (s[v].kinds != SKY + 1) & (s[v].gain > 0)[None]]) * out[v]).mean(-1) for s in views_of]
        light = np.concatenate([a[a < .9] for a in light])
        if len(light) > 100:
            out[v] = out[v] * .7 / max(np.percentile(light, 96), .02)
    return out


def paint(views, gains, mask_of, most=4, lit=False):
    """One colour for a region, linear RGB: the middle pixel of each of the sharpest views that see it, then their middle."""
    rows = []
    for v, w in views.items():
        m = mask_of(w) & ~w.hide
        if m.sum() >= 30:
            x = np.flatnonzero(m.any(0))
            c = linear(w.img[m])
            c = c[c.sum(1) >= np.percentile(c.sum(1), 60)] if lit else c        # shade and unfound openings are the darker part
            rows.append((w.gain[x].mean() * min(1, m.sum() / 400), np.median(c, 0) * gains[v]))
    if not rows:
        return None
    rows.sort(key=lambda r: -r[0])
    return np.median([c for _, c in rows[:most]], 0)


def box_mask(w, box, inner=None, pad=.03):
    m = np.zeros(w.hide.shape, bool)
    s = w.scale
    x0, y0, x1, y1 = (int(round(v * s)) for v in (box[0] + pad, box[1] + pad, box[2] - pad, box[3] - pad))
    m[max(y0, 0):max(y1, 0), max(x0, 0):max(x1, 0)] = True
    if inner is not None:
        x0, y0, x1, y1 = (int(round(v * s)) for v in (inner[0] - pad, inner[1] - pad, inner[2] + pad, inner[3] + pad))
        m[max(y0, 0):max(y1, 0), max(x0, 0):max(x1, 0)] = False
    return m


def bars(box, views, across):
    """Sash bars across an opening (`across`) or up it, as parts of its length from the top or left: thin straight lines that most views show at one place."""
    found, able = [], 0
    for i, w in enumerate(views.values()):
        x0, y0, x1, y1 = (int(round(v * w.scale)) for v in box)
        if x0 < 0 or y0 < 0 or x1 > w.hide.shape[1] or y1 > w.hide.shape[0] or w.gain[min((x0 + x1) // 2, len(w.gain) - 1)] <= 0:
            continue
        lean = abs(w.lean[min((x0 + x1) // 2, len(w.lean) - 1)])
        if w.sees(box) < .85 or lean > 1.2:
            continue
        g = w.light[y0:y1, x0:x1] if across else w.light[y0:y1, x0:x1].T
        g = g[:, int(.12 * g.shape[1]):int(.88 * g.shape[1]) + 1]
        n = int(.07 * w.scale)
        if g.shape[0] < 6 * n or g.shape[1] < 5:
            continue
        able += 1
        near = np.zeros(g.shape)
        near[n:-n] = g[n:-n] - (g[:-2 * n] + g[2 * n:]) / 2       # darker or lighter than both its sides
        sign = np.sign(np.median(near, 1))
        same = (near * sign[:, None] > 2.5).mean(1)
        size = np.abs(np.median(near, 1))
        size[~(same > (.75 if across else .85))] = 0
        size[:int(.14 * len(size))] = size[int(.86 * len(size)):] = 0
        while size.max(initial=0) > 5:
            j = int(size.argmax())
            found.append((j / len(size), sign[j], size[j], i))
            size[max(j - 2 * n, 0):j + 2 * n] = 0
    length = box[3] - box[1] if across else box[2] - box[0]
    agreed = []
    for f in sorted(found, key=lambda f: -f[2]):
        mates = {g[3] for g in found if abs(g[0] - f[0]) * length < .09}
        if len(mates) >= max(.4 * able, min(2, able)) and all(abs(f[0] - o) * length > .16 for o in agreed):
            agreed.append(float(np.median([g[0] for g in found if abs(g[0] - f[0]) * length < .09])))
    # bars divide a window evenly; a curtain's edge or a blind's foot falls anywhere
    for n in range(7, 0, -1):
        at = [min(agreed, key=lambda g: abs(g - (i + 1) / (n + 1)), default=9) for i in range(n)]
        if len(set(at)) == n and (n == 1 or able >= 4) and all(abs(g - (i + 1) / (n + 1)) < (.12 if n == 1 and across else .25 / (n + 1)) for i, g in enumerate(at)) and length / (n + 1) > .22:
            return sorted(at), able
    return [], able


def runs(strip):
    """Faces joined where the front bends little: a turret is one run, each side of a square bay its own."""
    out = [[0]]
    for k in range(1, len(strip.length)):
        if strip.t[k - 1] @ strip.t[k] > .85:
            out[-1].append(k)
        else:
            out.append([k])
    return out


def ledges(strip, run, points):
    """Cornices, belts and sill courses along a run of faces, from lidar that stands out from the wall: [height of the top, how far out, share of the run]."""
    c = points[:, [0, 2]]
    best, a, d = np.full(len(c), 9.), np.zeros(len(c)), np.zeros(len(c))
    for k in range(len(strip.length)):
        s = np.clip((c - strip.p[k]) @ strip.t[k], 0, strip.length[k])
        far = np.linalg.norm(c - strip.p[k] - np.outer(s, strip.t[k]), axis=1)
        m = far < best - 1e-9
        best[m], d[m] = far[m], (c[m] - strip.p[k]) @ strip.n[k]
        a[m] = np.where(k in run, strip.start[k] + s[m], -1)
    a0, a1 = strip.start[run[0]], strip.start[run[-1] + 1]
    q = (a >= a0) & (a <= a1) & (d > .11) & (d < .9) & (points[:, 1] > strip.y0) & (points[:, 1] < strip.y1)
    a, d, y = a[q], d[q], points[q, 1]
    bins = max(int((a1 - a0) / .5), 1)
    out = []
    ys = np.arange(strip.y0, strip.y1, .05)
    share = np.array([len(set(((a[abs(y - h) < .12] - a0) / .5).astype(int).tolist())) / bins for h in ys])
    count = np.array([(abs(y - h) < .12).sum() for h in ys])
    score = share * (share >= .5) * np.sqrt(count)
    while score.size and score.max() > 0:
        j = int(score.argmax())
        near = abs(y - ys[j]) < .2
        # leaves by the wall spread out over a metre of depth; a ledge does not
        if near.sum() >= 4 and np.subtract(*np.percentile(d[near], [75, 25])) < .25:
            ends = np.percentile(a[near], [2, 98]) + [-.15, .15]
            if ends[1] - ends[0] > .8 * (a1 - a0):
                ends = [a0, a1]
            out.append([float(np.percentile(y[near], 75)), float(np.percentile(d[near], 80)), float(share[j]), max(float(ends[0]), a0), min(float(ends[1]), a1)])
        score[max(j - 9, 0):j + 10] = 0
    return out


def stand_off(found, views, names, least=.12):
    """Things that stand out from the wall: signs, awnings. Each view draws one at x + out * lean, so views that agree on one `out` have found it."""
    rows = []
    for v, boxes in found.items():
        w = views[v]
        for *b, s, name in boxes:
            if name in names and s >= least:
                b = np.array(b)
                x = int(np.clip(b[[0, 2]].mean() * w.scale, 0, len(w.gain) - 1))
                if w.gain[x] > 0:
                    # a sight line that runs `lean` along the wall for each metre in runs so much up it too
                    rows.append((v, b, s, name, w.lean[x], w.rise[0][x] * (w.rise[1] - b[1::2].mean())))
    out = []
    while rows:
        best = None
        for d in np.arange(-.1, 3.2, .1):
            at = np.array([[r[1][[0, 2]].mean() + d * r[4], r[1][1::2].mean() + d * r[5]] for r in rows])
            for i, r in enumerate(rows):
                size = r[1][2:] - r[1][:2]
                near = (np.abs(at - at[i]) < np.maximum(.18, .12 * size)).all(1)
                near &= np.array([(np.abs(q[1][2:] - q[1][:2] - size) < np.maximum(.35, .4 * size)).all() for q in rows])
                by = {}
                for j in np.flatnonzero(near):
                    if rows[j][0] not in by or rows[j][2] > rows[by[rows[j][0]]][2]:
                        by[rows[j][0]] = j
                score = sum(rows[j][2] for j in by.values()) - .02 * max(d, 0)
                if best is None or score > best[0]:
                    best = score, d, by, near
        score, d, by, near = best
        if len(by) < 2:
            break
        use = [rows[j] for j in by.values()]
        c = np.median([[r[1][[0, 2]].mean() + d * r[4], r[1][1::2].mean() + d * r[5]] for r in use], 0)
        size = np.median([r[1][2:] - r[1][:2] for r in use], 0)
        gone = near.copy()
        for j, r in enumerate(rows):
            m = np.array([r[1][[0, 2]].mean() + d * r[4], r[1][1::2].mean() + d * r[5]])
            gone[j] |= bool((np.abs(m - c) < .6 * size).all())
        name = max({r[3] for r in use}, key=lambda n: sum(r[2] for r in use if r[3] == n))
        front = max(use, key=lambda r: r[2] * views[r[0]].gain[int(np.clip(r[1][[0, 2]].mean() * views[r[0]].scale, 0, len(views[r[0]].gain) - 1))])
        out.append({'name': name, 'box': np.r_[c - size / 2, c + size / 2], 'out': float(max(d, 0)), 'views': sorted(by), 'score': float(score), 'best': front})
        rows = [r for r, g in zip(rows, gone) if not g]
    return out


def skyline(strip, views, step=.1):
    """The top of the wall in each column of cells: the lowest sky over it, from the sharpest view with a clear line there."""
    out = []
    for a in np.arange(0, strip.start[-1], step):
        x, tops = min(int((a + step / 2) * unroll.SCALE), strip.w - 1), []
        for w in views.values():
            if w.gain[x] <= 0 or w.hide[:int(1.5 * w.scale), x].mean() > .3:
                continue
            c = w.img[:, max(x - 2, 0):x + 3].astype(int)
            sky = ((w.kinds[:, max(x - 2, 0):x + 3] == SKY + 1) & (c.max(2) > 150) | (c.min(2) > 205)).mean(1) > .5
            solid = np.flatnonzero(~sky & (np.convolve(~sky, np.ones(9), 'same') >= 8))     # a wire is not the top
            if len(solid):
                tops.append((w.gain[x] / (1 + w.lean[x] ** 2), strip.y1 - max(solid[0] - 4, 0) / w.scale))
        out.append(middle([t for _, t in tops], [g for g, _ in tops]) if tops else np.nan)
    out = np.array(out)
    ok = ~np.isnan(out)
    return np.interp(np.arange(len(out)), np.flatnonzero(ok), out[ok]) if ok.any() else None


def nearest(rgb, allowed=None):
    table = to_lab(bake.palette() ** 2.2)
    d = np.abs(table - to_lab(rgb)) * [.8, 1, 1]
    e = np.hypot(np.hypot(d[:, 0], d[:, 1]), d[:, 2])
    e[0] = 1e9
    if allowed is not None:
        e[[i for i in range(256) if i not in allowed]] = 1e9
    return int(e.argmin()), float(e.min())


def place(strip, a0, a1):
    """A span of the strip as build.py wants it: a face and distance along it, or the whole front."""
    k = int(np.clip(np.searchsorted(strip.start, (a0 + a1) / 2, side='right') - 1, 0, len(strip.length) - 1))
    if a0 >= strip.start[k] - .06 and a1 <= strip.start[k + 1] + .06 and strip.length[k] > 1e-6:
        return {'face': k, 'a': [round(float(max(a0 - strip.start[k], 0)), 3), round(float(min(a1 - strip.start[k], strip.length[k])), 3)]}
    return {'face': 'all', 'a': [round(float(a0), 3), round(float(a1), 3)]}


def pattern(strip, views, wall, trim, top, floor):
    """Raised ornament over the last row of windows, as rectangles of cells: where most of the sharpest views show trim and not wall.
    Measured in cells, with lone cells dropped: a shape, not a copy of the photograph."""
    step, names = .1, sorted(views, key=lambda v: -views[v].gain.mean())
    na, ny = int(strip.start[-1] / step), int((strip.y1 - floor) / step)
    if ny < 2 or np.abs(trim - wall)[0] < 6:
        return [], []
    vote, able, through = np.zeros((ny, na)), np.zeros((ny, na)), np.zeros((ny, na))
    for v in names:
        w = views[v]
        lab = w.lab[:int(ny * step * w.scale)]
        n = int(step * w.scale)
        cell = cv2.resize(lab, (na, ny), interpolation=cv2.INTER_AREA) if lab.shape[1] == int(na * n) else cv2.resize(lab[:, :na * n], (na, ny), interpolation=cv2.INTER_AREA)
        light = cell[..., 0] * 100 / 255
        own = w.own       # this view's lightness of wall and trim
        if own is None:
            continue
        hide = cv2.resize(w.hide[:ny * n, :na * n].astype(np.float32), (na, ny), interpolation=cv2.INTER_AREA) > .3
        x = (np.arange(na) * n + n // 2).clip(0, len(w.gain) - 1)
        weight = (w.gain[x] / (1 + w.lean[x] ** 2))[None] * ~hide
        vote += weight * (light > (own[0] + own[1]) / 2) * (cell.min(2) >= 0)
        able += weight
        bright = cv2.resize((w.img[:ny * n, :na * n].min(2) > 215).astype(np.float32), (na, ny), interpolation=cv2.INTER_AREA)
        through += weight * (bright > .5)
    on = (able > 0) & (vote > .5 * able)
    y = strip.y1 - (np.arange(ny) + .5) * step
    on &= y[:, None] < np.interp((np.arange(na) + .5) * step, (np.arange(len(top)) + .5) * .1, top)[None]
    under = y[:, None] < np.interp((np.arange(na) + .5) * step, (np.arange(len(top)) + .5) * .1, top)[None] - .15
    hole = (able > 0) & (through > .5 * able) & under
    on &= ~hole

    def rectangles(on, least):
        _, part, stats, _ = cv2.connectedComponentsWithStats(on.astype(np.uint8), connectivity=4)
        left = on & (stats[part, cv2.CC_STAT_AREA] >= least)
        out = []
        for j in range(ny):
            i = 0
            while i < na:
                if not left[j, i]:
                    i += 1
                    continue
                e = i
                while e < na and left[j, e]:
                    e += 1
                h = j + 1
                while h < ny and left[h, i:e].all() and not (i and left[h, i - 1]) and not (e < na and left[h, e]):
                    h += 1
                left[j:h, i:e] = False
                out.append([i * step, j * step, e * step, h * step])
                i = e
        return out

    return rectangles(on, 4), rectangles(hole, 2)


def main(name):
    spec, meta, parts = read(name)
    folder = world.ROOT / 'unrolled' / name
    out_dir = world.ROOT / 'parsed'
    out_dir.mkdir(exist_ok=True)
    gains = balance(folder, [views for _, views, _ in parts])
    points, cls = world.lidar(world.ROOT / 'lidar/block.npz')
    lo, hi = parts[-1][0].p.min(0) - 2, parts[-1][0].p.max(0) + 2
    points = points[(cls != 7) & (points[:, 0] > lo[0]) & (points[:, 0] < hi[0]) & (points[:, 2] > lo[1]) & (points[:, 2] < hi[1])]
    colours = {'glass': [11, 242], 'shade': [9, 9], 'blind': [10, 3]}
    marks, masses, notes = [], [], {'measured': {}, 'signs': [], 'awnings': [], 'unseen': [], 'windows': []}
    out_way = np.array([-spec['along'][1], spec['along'][0]], float) / np.linalg.norm(spec['along'])

    def colour(key, rgb, material, only=None):
        index, off = nearest(rgb, only)
        colours[key] = [material, index]
        notes['measured'][key] = {'linear': [round(float(v), 3) for v in rgb], 'palette': index, 'distance': round(off, 1), 'material': material}

    drawn = []
    walls = [k for k, m in enumerate(spec['masses']) if not m.get('slab')]      # a slab closes the gap under an overhang: nothing is on it
    for k, (strip, views, found) in enumerate(parts):
        if k not in walls:
            under = max((j for j in walls if spec['masses'][j]['y'][0] <= spec['masses'][k]['y'][0]), key=lambda j: spec['masses'][j]['y'][0], default=walls[0])
            masses.append({**spec['masses'][k], 'wall': f'wall{under}'})
            continue
        height = strip.h / strip.scale if hasattr(strip, 'scale') else strip.h / unroll.SCALE
        mass = {**{q: v for q, v in spec['masses'][k].items() if q not in ('top', 'wall')}, 'wall': f'wall{k}'}
        upper = k == max(walls, key=lambda j: spec['masses'][j]['y'][1])
        street = k == min(walls, key=lambda j: spec['masses'][j]['y'][0])
        # the ends of a front that turn away from its street belong to another front
        ends = [strip.start[1] if strip.n[0] @ out_way < .3 else 0, strip.start[-2] if strip.n[-1] @ out_way < .3 else strip.start[-1]]
        own = lambda b: ends[0] - .05 <= b[0] and b[2] <= ends[1] + .05
        holes = [w for w in openings(found, views, height) if ends[0] <= (w['box'][0] + w['box'][2]) / 2 <= ends[1]]
        # a window does not run into the party wall; the gap between two buildings does
        party = ends[0] == 0 or strip.n[0] @ strip.n[1] < .5, ends[1] == strip.start[-1] or strip.n[-1] @ strip.n[-2] < .5
        holes = [w for w in holes if not (party[0] and w['box'][0] < ends[0] + .12 or party[1] and w['box'][2] > ends[1] - .12)]
        storeys = [[holes[i] for i in r] for r in lines(holes)[0] if len(r) >= 3] if upper else []
        row_top = float(np.median([(w['casing'] if w['casing'] is not None else w['box'])[1] for w in min(storeys, key=lambda r: np.mean([w['box'][1] for w in r]))])) if storeys else 0.
        sky = [w for w in holes if w['box'][3] < row_top - .2]      # over the last storey: a parapet's openings, which `pattern` reads
        holes = [w for w in holes if not has(sky, w)]
        cover = [w['casing'] if w['casing'] is not None else w['box'] for w in holes + sky]

        def bare(w, pad=.12):
            """Wall with nothing on it, in one view."""
            m = np.zeros(w.hide.shape, bool)
            s = w.scale
            top_row = min([b[1] for b in cover], default=0)
            m[int(max(top_row, 0) * s):int((max([b[3] for b in cover], default=height)) * s), int(ends[0] * s):int(ends[1] * s)] = True
            for b in cover:
                x0, y0, x1, y1 = (int(v * s) for v in (b[0] - pad, b[1] - pad, b[2] + pad, b[3] + 2 * pad))
                m[max(y0, 0):max(y1, 0), max(x0, 0):max(x1, 0)] = False
            return m

        wall = paint(views, gains, bare, lit=street)
        wall = np.array([.3, .3, .3]) if wall is None else wall
        cased = [w for w in holes if w['casing'] is not None and w['source'] == 'seen' and w['confidence'] > .4]
        rings = [c for c in (paint(views, gains, lambda v, w=w: box_mask(v, w['casing'], w['box'], .04)) for w in cased) if c is not None]
        trim = np.median(rings, 0) if rings else wall
        colour(f'wall{k}', wall, 9)
        colour(f'trim{k}', trim, 9)
        for w in views.values():       # what wall and trim look like in this very photograph
            a = bare(w) & ~w.hide
            b = np.zeros_like(a)
            for c in cased:
                b |= box_mask(w, c['casing'], c['box'], .04)
            b &= ~w.hide
            w.own = (float(np.median(w.light[a])) / 2.55, float(np.median(w.light[b])) / 2.55) if a.sum() > 100 and b.sum() > 100 else None

        def mark(box, kind, source, confidence, **more):
            marks.append({'mass': k, **place(strip, box[0], box[2]), 'y': [round(strip.y1 - box[3], 3), round(strip.y1 - box[1], 3)], 'kind': kind, 'source': source, 'confidence': confidence, **more})

        # ledges first: windows cut through them
        for run in runs(strip):
            a0, a1 = max(strip.start[run[0]], ends[0]), min(strip.start[run[-1] + 1], ends[1])
            if a1 - a0 < .8:
                continue
            for top, deep, share, b0, b1 in ledges(strip, run, points):
                thick = .3
                y = strip.y1 - top
                if any(b[1] + .1 < y < b[3] - .25 and b[0] < b1 and b[2] > b0 for b in [w['box'] for w in holes]):
                    continue        # something in front of a window is not a ledge of the wall
                mark([max(a0, b0), y, min(a1, b1), y + .1], 'band', 'seen', round(share, 2), out=round(max(deep, .1), 2), colour=f'trim{k}', what='ledge')
                mark([max(a0, b0), y + .1, min(a1, b1), y + thick], 'band', 'guessed', .4, out=round(max(deep * .5, .1), 2), colour=f'trim{k}', what='under the ledge')
        for w in holes:
            c, b = w['casing'], w['box']
            if c is not None:
                mark(c, 'band', w['source'], w['confidence'], out=.1, colour=f'trim{k}', what='casing')
            kind = max(w['names'], key=w['names'].get)
            rails, able = bars(b, views, True) if w['source'] == 'seen' else ([], 0)
            posts, _ = bars(b, views, False) if w['source'] == 'seen' else ([], 0)
            if kind == 'shopfront':     # its panes were found one by one; what is left is the street in the glass
                rails, posts = [], []
            if len(posts) == 1 and (w['post'] is None or abs(w['post'] - posts[0]) > .1):
                posts = []      # a curtain's edge in the middle: no detector saw two panes
            if not able:        # nobody saw it squarely: it is like the windows of its size
                like = [q for q in notes['windows'] if q['seen'] and q['mass'] == k and np.abs(np.array(q['size']) - (b[2:] - b[:2])).max() < 2 * EVEN]
                rails, posts = (like[0]['rails'], like[0]['mullions']) if like else ([], [])
            edge = paint(views, gains, lambda v: box_mask(v, b, [b[0] + .06, b[1] + .06, b[2] - .06, b[3] - .06], 0))
            inside = paint(views, gains, lambda v: box_mask(v, b, pad=.15))
            w['rails'], w['mullions'] = [round(1 - r, 3) for r in rails], [round(p, 3) for p in posts]
            notes['windows'].append({'mass': k, 'size': (b[2:] - b[:2]).round(3).tolist(), 'rails': w['rails'], 'mullions': w['mullions'], 'seen': bool(able), 'what': kind})
            w['edge'], w['inside'] = edge, inside
            # the light behind the glass: a drawn curtain or blind is brighter than a dark room
            bright = inside is not None and to_lab(inside)[0] > 50
            sash = 'sash'
            if edge is not None:
                sash = 'sash-light' if to_lab(edge)[0] > (to_lab(wall)[0] + to_lab(trim)[0]) / 2 else 'sash'
            mark(b, 'window', w['source'], w['confidence'], deep=round(max(w['deep'], .1), 2), sash=sash, rails=w['rails'], mullions=w['mullions'], behind='blind' if bright else 'shade', what=kind,
                 spread=[None if np.isnan(o) else round(float(o), 3) for o in w['off']])
        colours['sash'], colours['sash-light'] = [10, 14], [10, 2]
        if upper:
            top = skyline(strip, views)
            if top is not None:
                low = spec['masses'][k]['y'][1] - 1.2
                top = np.clip(np.round(cv2.medianBlur(top.astype(np.float32)[:, None], 5)[:, 0], 2), low, strip.y1)
                inside_ = (np.arange(len(top)) + .5) * .1
                top = np.where((inside_ < ends[0]), top[min(int(ends[0] * 10) + 1, len(top) - 1)], np.where(inside_ > ends[1], top[max(int(ends[1] * 10) - 2, 0)], top))
                mass['top'] = [[round(float(a), 2), round(float(t), 2)] for a, t in zip(inside_, top)]
                mass['y'] = [mass['y'][0], round(float(top.max()), 2)]
                raised, pierced = pattern(strip, views, to_lab(wall), to_lab(trim), top, strip.y1 - row_top + .1)
                for b in raised:
                    if own(b):
                        mark(b, 'band', 'seen', .5, out=.1, colour=f'trim{k}', what='ornament')
                for b in pierced:
                    if own(b):
                        mark(b, 'cut', 'seen', .5, deep=.4, what='open parapet')
        for t in stand_off(found, views, ('sign', 'blade')) + stand_off(found, views, ('awning', 'shelter')):
            b = t['box']
            if t['score'] < .9 or len(t['views']) < 3 or t['name'] in ('awning', 'shelter') and len(t['views']) < 4 or not ends[0] <= (b[0] + b[2]) / 2 <= ends[1]:
                continue
            if t['name'] == 'awning' and b[3] - b[1] < .7 and any(m.get('what') == 'ledge' and abs(m['y'][1] - (strip.y1 - b[1])) < .5 for m in marks):
                continue        # the underside of a cornice
            if t['name'] == 'awning' and not upper and b[1] < .3 and b[3] - b[1] < .7:
                continue        # the underside of the storey that overhangs it
            if t['name'] in ('sign', 'blade') and t['out'] < .1 and any(overlap(b, w['box']) > .9 * area(b) for w in holes):
                t['name'] = 'notice in a window'
            row = {'what': t['name'], 'mass': k, **place(strip, b[0], b[2]), 'y': [round(float(strip.y1 - b[3]), 2), round(float(strip.y1 - b[1]), 2)], 'out': round(t['out'], 2),
                   'views': t['views'], 'score': round(t['score'], 2), 'source': 'seen', 'strip': [round(float(v), 3) for v in b]}
            if t['name'] not in ('awning', 'shelter'):
                (out_dir / f'{name}-signs').mkdir(exist_ok=True)
                v, bb = t['best'][0], t['best'][1]
                x0, y0, x1, y1 = (int(q * unroll.SCALE) for q in (bb[0] - .1, bb[1] - .1, bb[2] + .1, bb[3] + .1))
                file = out_dir / f"{name}-signs/{k}-{len(notes['signs'])}.png"
                cv2.imwrite(str(file), cv2.resize(views[v].img[max(y0, 0):y1, max(x0, 0):x1], None, fx=3, fy=3, interpolation=cv2.INTER_CUBIC))
                notes['signs'].append({**row, 'crop': file.name, 'text': None})
            else:
                notes['awnings'].append(row)
        masses.append(mass)
        drawn.append((k, strip, views, holes))
        picture, seen = composite(views)
        dark = (seen == 0) & (np.arange(strip.w)[None] > ends[0] * unroll.SCALE) & (np.arange(strip.w)[None] < ends[1] * unroll.SCALE)
        _, _, stats, _ = cv2.connectedComponentsWithStats(dark.astype(np.uint8))
        for x, y, w_, h_, n in stats[1:]:
            if n > .3 * unroll.SCALE ** 2:
                notes['unseen'].append({'mass': k, **place(strip, x / unroll.SCALE, (x + w_) / unroll.SCALE), 'y': [round(strip.y1 - (y + h_) / unroll.SCALE, 2), round(strip.y1 - y / unroll.SCALE, 2)], 'part': round(float(n / (w_ * h_)), 2)})
    parsed = {'origin': spec['origin'], 'along': spec['along'], 'colours': colours, 'masses': masses, 'marks': marks, **{q: v for q, v in notes.items() if q != 'windows'}}
    (out_dir / f'{name}.json').write_text(json.dumps(parsed, indent=1, default=float))
    overlay(out_dir / f'{name}-overlay.png', drawn, parsed, gains)
    beside(out_dir / f'{name}-beside.png', drawn, parsed)
    print(f"{name}: {sum(m['kind'] == 'window' for m in marks)} openings, {len(marks)} marks, {len(notes['signs'])} signs, {len(notes['awnings'])} awnings;", json.dumps(notes['measured']))


def overlay(path, drawn, parsed, gains):
    """What was found, drawn on the unrolled photographs. Green seen, cyan repeated, orange casing, magenta ledge, red sign, blue awning."""
    sheets, z = [], 2
    for k, strip, views, holes in reversed(drawn):
        img = cv2.resize(composite(views)[0], None, fx=z, fy=z, interpolation=cv2.INTER_CUBIC)
        img = np.clip(255 * (img / 255.) ** .75, 0, 255).astype(np.uint8)
        s = unroll.SCALE * z

        def rect(b, c, t=1):
            cv2.rectangle(img, (int(b[0] * s), int(b[1] * s)), (int(b[2] * s), int(b[3] * s)), c, t)
        for m in parsed['marks']:
            if m['mass'] != k or m.get('what') not in ('ledge', 'ornament', 'open parapet'):
                continue
            o = 0 if m['face'] == 'all' else strip.start[m['face']]
            rect([m['a'][0] + o, strip.y1 - m['y'][1], m['a'][1] + o, strip.y1 - m['y'][0]], {'ledge': (255, 0, 255), 'ornament': (0, 220, 255), 'open parapet': (0, 255, 0)}[m['what']])
        for w in holes:
            c = (0, 255, 0) if w['source'] == 'seen' else (255, 255, 0)
            if w['casing'] is not None:
                rect(w['casing'], (0, 165, 255))
            b = w['box']
            rect(b, c, 2)
            for r in w['rails']:
                y = b[3] - r * (b[3] - b[1])
                rect([b[0], y, b[2], y], c)
            for r in w['mullions']:
                x = b[0] + r * (b[2] - b[0])
                rect([x, b[1], x, b[3]], c)
            cv2.putText(img, f"{w['confidence']:.2f}", (int(b[0] * s) + 3, int(b[1] * s) + 13), 0, .4, c, 1)
        for t in parsed['signs'] + parsed['awnings']:
            if t['mass'] == k:
                rect(t['strip'], (0, 0, 255) if t in parsed['signs'] else (255, 80, 0), 2)
                cv2.putText(img, f"{t['what']} {t['out']} m out", (int(t['strip'][0] * s) + 3, int(t['strip'][1] * s) - 4), 0, .45, (0, 0, 255), 1)
        sheets.append(img)
    w = max(i.shape[1] for i in sheets)
    cv2.imwrite(str(path), np.vstack([np.pad(i, ((0, 8), (0, w - i.shape[1]), (0, 0))) for i in sheets]))


def beside(path, drawn, parsed):
    """The photographs, the cells build.py makes of them seen straight on, and every measured colour next to the palette's nearest."""
    c, kind, _ = build.build(parsed)
    lo, table, sheets = c.min(0), np.clip(bake.palette(), 0, 1)[:, ::-1] * 255, []
    grid = np.zeros(c.max(0) - lo + 1, np.int32)
    grid[tuple((c - lo).T)] = kind
    for _, strip, views, _ in reversed(drawn):
        p = strip.points()[::2, ::2]
        n = strip.n[strip.face][::2]
        found = np.zeros(p.shape[:2], np.int32)
        for out in np.arange(1.3, -.6, -.05):
            q = np.floor((p + np.c_[n[:, 0], np.zeros(len(n)), n[:, 1]][None] * out) * 10).astype(int) - lo
            ok = ((q >= 0) & (q < grid.shape)).all(2)
            q = np.where(ok[..., None], q, 0)
            found = np.where((found == 0) & ok, grid[q[..., 0], q[..., 1], q[..., 2]], found)
        photo = composite(views)[0][::2, ::2]
        sheets.append(np.hstack([photo, np.full((len(photo), 12, 3), 255, np.uint8), np.where(found[..., None] > 0, table[found >> 8], 235).astype(np.uint8)]))
    rows = []
    for key, m in parsed['measured'].items():
        row = np.full((60, 900, 3), 255, np.uint8)
        row[6:54, 10:170] = np.clip(np.array(m['linear'])[::-1], 0, 1) ** (1 / 2.2) * 255
        row[6:54, 180:340] = table[m['palette']]
        cv2.putText(row, f"{key}: measured, then palette {m['palette']}, {m['distance']} apart", (355, 38), 0, .6, (0, 0, 0), 1)
        rows.append(row)
    sheets.append(np.vstack(rows))
    w = max(i.shape[1] for i in sheets)
    cv2.imwrite(str(path), np.vstack([np.pad(i, ((0, 10), (0, w - i.shape[1]), (0, 0)), constant_values=255) for i in sheets]))


if __name__ == '__main__':
    main(sys.argv[1])
