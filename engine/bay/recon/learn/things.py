"""A wall said as whole things: windows, doors, signs, with a cell layer for the rest. What a net is to propose, and what it is taught from.

A sheet's answer (sheets.py) is cells. Here the same answer is a list of THINGS, each one row of whole numbers, and a CELL LAYER that is
seen only where no thing is. A thing covers its place altogether: what it says wrongly stays wrong, the layer cannot mend it.
So `lost` measures the form itself.

A thing, in cells, rows from the top. What it lacks is 0, and a place that is not there is NONE:
    what        WHATS: a group draws nothing, it holds what touches (a shopfront, an entry, a row of sashes)
    on          the row of the thing it is part of
    y0 x0 y1 x1 its box, without its casing
    fill, out   the kind inside its bars, and that kind's depth. Fill 0 is open: what lies behind is seen between the bars (a ladder)
    lean        how much further out its top row is than its bottom one (an awning)
    arch, foot  rows over which its head, its foot, is rounded: half an ellipse
    slant       how far its top row lies to the right of its bottom one, where the box is (a stair)
    bar, rout   the kind and depth of its rim and bars: a sash is `frame`, the stiles of a glazed door are `door`
    rim         l t r b, how wide the rim is at each side
    split       the row where a level bar cuts it into an upper and a lower part with bars of their own: a sash line, a transom
    ux uy lx ly where the bars stand in the upper and in the lower part, up to BARS each way. Two side by side are one broad bar
    case        the kind of the ring round it, `cw` its width at each side, l t r b, `cout` its depth, `square` whether it fills its corners
    source      where each of its DEPTHS came from: SOURCES. Outline and kind never depend on a depth, so `stand` can set them later
All places inside a thing count from its box's corner. Nothing here says what is common or allowed: every number is read off the wall.

Painted in this order: every casing, then the insides in the order of the rows. `read` sorts them by WHATS, so what hides comes last:
lights over the door they are in, a grille over the window behind it, letters over the glass.

    paint(things, layer)        kind, out and `of`, the row each cell is of (NONE: the cell layer)
    read(kind, out, sure, of, drawn)      the things of a known answer, and the layer. `of` and `drawn` where the maker of the wall knows
                                which cell is of which thing (synth.py); without them, and for what is of none, things are found by what touches
    things.py SHEET.npz ... [--look DIR]  # what the form loses of known walls, and pictures of it"""
import argparse
import pathlib
import sys

import cv2
import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from sheets import KINDS, PX, beside, load, parts  # noqa: E402

K = {k: i for i, k in enumerate(KINDS)}
WHATS = ['group', 'opening', 'shutter', 'door', 'window', 'awning', 'grille', 'sign']
W = {k: i for i, k in enumerate(WHATS)}
FILL = {'opening': 'opening', 'shutter': 'shutter', 'door': 'door', 'window': 'glass', 'awning': 'awning', 'grille': 'metalwork', 'sign': 'sign'}
RIM = K['frame']
CASES = K['trim'], K['opening'], RIM      # what a casing may be made of, the likeliest first
NONE, BARS = -1, 16
ROW = np.dtype([(k, np.int16) for k in ('what', 'on', 'y0', 'x0', 'y1', 'x1', 'fill', 'out', 'lean', 'arch', 'foot', 'slant', 'bar')] + [('rim', np.int16, 4), ('rout', np.int16), ('split', np.int16)]
               + [(k, np.int16, BARS) for k in ('ux', 'uy', 'lx', 'ly')] + [('case', np.int16), ('cw', np.int16, 4), ('cout', np.int16), ('square', np.int16), ('source', np.int16, 4)])
DEPTHS = 'out', 'lean', 'rout', 'cout'      # all a thing says of depth, and nothing else does. `source` holds where each came from
SOURCES = ['not said', 'read', 'measured', 'guessed']
PRICE = 4.          # cells a further thing must save
JOINED = 4          # cells two panes run together count for
MOST, TRUE = 4, .75      # how wide a casing is looked for, and how much of a side must be of one kind to be one


# things to cells ------------------------------------------------------------------------------------------------------
def outline(h, w, arch=0, foot=0):
    """Which cells of a box a thing with a rounded head or foot covers."""
    on = np.ones((h, w), bool)
    for rise, rows in ((arch, slice(None)), (foot, slice(None, None, -1))):
        if rise > 0:
            rise = min(rise, h)
            up = (rise - np.arange(rise) - .5) / rise
            half = w / 2 * np.sqrt(1 - up ** 2)
            on[rows][:rise] &= np.abs(np.arange(w) + .5 - w / 2) <= half[:, None]
    return on


def inside(t):
    """Where a thing's own box is rim or bar."""
    h, w = t['y1'] - t['y0'], t['x1'] - t['x0']
    on = np.zeros((h, w), bool)
    l, top, r, b = (int(v) for v in t['rim'])
    on[:, :l] = on[:top] = on[:, w - r:] = on[h - b:] = True
    if (t['arch'] and top or t['foot'] and b) and h > top + b and w > l + r:      # a rim follows its arch
        on[top:h - b, l:w - r] |= ~outline(h - top - b, w - l - r, max(t['arch'] - top, 0) if top else 0, max(t['foot'] - b, 0) if b else 0)
    s = int(t['split'])
    for rows, xs, ys in ((slice(0, s if s != NONE else h), t['ux'], t['uy']), (slice(s, h), t['lx'], t['ly'])):
        if s == NONE and rows.start:
            break
        on[rows][:, xs[xs != NONE]] = True
        on[ys[ys != NONE]] = True
    if s != NONE:
        on[s] = True
    return on


def ring(t):
    """The casing's cells: their place on the wall, and which of them are on."""
    l, top, r, b = (int(v) for v in t['cw'])
    h, w = t['y1'] - t['y0'], t['x1'] - t['x0']
    on = outline(h + top + b, w + l + r, t['arch'] + top if t['arch'] else 0, t['foot'] + b if t['foot'] else 0)
    on[top:top + h, l:l + w] &= ~outline(h, w, t['arch'], t['foot'])
    if not t['square']:
        for a, c in ((np.s_[:top], np.s_[:l]), (np.s_[:top], np.s_[l + w:]), (np.s_[top + h:], np.s_[:l]), (np.s_[top + h:], np.s_[l + w:])):
            on[a, c] = False
    return t['y0'] - top, t['x0'] - l, on


def paint(things, layer):
    """The answer that things and a cell layer make."""
    kind, out = layer['kind'].copy(), layer['out'].copy()
    of = np.full(kind.shape, NONE, np.int16)
    H, WIDE = kind.shape

    def put(y, x, on, n, k, d):
        a, b = slice(max(-y, 0), max(min(H - y, on.shape[0]), 0)), slice(max(-x, 0), max(min(WIDE - x, on.shape[1]), 0))
        at, on = np.s_[y + a.start:y + a.stop, x + b.start:x + b.stop], on[a, b]
        kind[at] = np.where(on, np.broadcast_to(k, (len(range(*a.indices(10 ** 6))), on.shape[1])) if np.ndim(k) == 0 else k[a, b], kind[at])
        out[at] = np.where(on, d if np.ndim(d) == 0 else d[a, b], out[at])
        of[at] = np.where(on, n, of[at])
    for n, t in enumerate(things):
        if t['what'] != W['group'] and t['cw'].any():
            put(*ring(t), n, t['case'], t['cout'])
    for n, t in enumerate(things):
        if t['what'] == W['group']:
            continue
        h, w = t['y1'] - t['y0'], t['x1'] - t['x0']
        bar = inside(t)
        deep = t['out'] + np.round(t['lean'] * (1 - np.arange(h) / max(h - 1, 1))).astype(int)[:, None]
        on, k, deep = outline(h, w, t['arch'], t['foot']), np.where(bar, t['bar'], t['fill']), np.where(bar, t['rout'], deep)
        on &= bar | (t['fill'] > 0)
        s = int(t['slant'])
        if s:
            go = lean(h, s)
            on, k, deep = (shear(q, go) for q in (on, k, deep))
        put(int(t['y0']), int(t['x0']) + min(s, 0), on, n, k, deep)
    return {'kind': kind.astype(np.uint8), 'out': out.astype(np.int8), 'of': of}


def lean(h, s):
    """How far each row of a slanted thing is moved, none of them to the left of 0."""
    return np.round(s * (1 - np.arange(h) / max(h - 1, 1))).astype(int) - min(s, 0)


def shear(q, go):
    """Moves each row to the right, into a box that holds them all."""
    out = np.zeros((len(q), q.shape[1] + go.max()), q.dtype)
    for i, g in enumerate(go):
        out[i, g:g + q.shape[1]] = q[i]
    return out


# cells to things ------------------------------------------------------------------------------------------------------
def blank(what, box, fill, bar=RIM):
    t = np.zeros((), ROW)
    t['bar'] = bar
    t['what'], t['on'], t['fill'], t['split'] = W[what], NONE, fill, NONE
    t['y0'], t['x0'], t['y1'], t['x1'] = box
    for k in ('ux', 'uy', 'lx', 'ly'):
        t[k] = NONE
    return t


def stand(t, source, **deep):
    """Sets some of a thing's DEPTHS and says where they came from."""
    for k, v in deep.items():
        t[k], t['source'][DEPTHS.index(k)] = np.round(v), SOURCES.index(source)


def tight(mine, box):
    y0, x0, y1, x1 = box
    q = mine[y0:y1, x0:x1]
    r, c = np.flatnonzero(q.any(1)), np.flatnonzero(q.any(0))
    return (y0 + r[0], x0 + c[0], y0 + r[-1] + 1, x0 + c[-1] + 1) if len(r) else None


def share(bar, known, axis):
    n = known.sum(axis)
    return np.where(n > 0, (bar & known).sum(axis) / np.maximum(n, 1), 0)


def bars(bar, known):
    """Upright and level bars of one part, the places where most of what is known is bar."""
    xs = share(bar, known, 0) > .5
    ys = share(bar[:, ~xs], known[:, ~xs], 1) > .5 if (~xs).any() else np.zeros(len(bar), bool)
    xs = share(bar[~ys], known[~ys], 0) > .5 if (~ys).any() else xs
    wrong = ((xs | ys[:, None]) != bar) & known
    return xs, ys, int(wrong.sum())


def window(kind, free, box, what='window', bars_of=RIM, fill=K['glass']):
    """The one thing of rim, bars and what is between them that says this box best, and how many cells it says wrongly."""
    y0, x0, y1, x1 = box
    k, known = kind[y0:y1, x0:x1], ~free[y0:y1, x0:x1]
    bar = k == bars_of
    mine = bar | (k == fill) | (fill == 0)
    t = blank(what, box, fill, bars_of)
    cut, off = heads(t, mine, known)
    h, w = k.shape
    known = known & cut
    fine = known & mine
    xs, ys, wrong = bars(bar, fine)
    best = (wrong + .5 * (xs.sum() + ys.sum()), NONE, ((xs, ys), (np.zeros(w, bool), np.zeros(0, bool))))
    if best[0] > 2:
        for s in np.flatnonzero(share(bar, fine, 1) > .6):
            if 0 < s < h - 1:
                up, low = bars(bar[:s], fine[:s]), bars(bar[s + 1:], fine[s + 1:])
                cost = up[2] + low[2] + (~bar[s] & fine[s]).sum() + .5 * (sum(q.sum() for q in up[:2] + low[:2])) + 1
                if cost < best[0]:
                    best = (cost, int(s), (up[:2], low[:2]))
    _, s, ((ux, uy), (lx, ly)) = best
    # the rim is what of the bars lies against the edge in both parts
    if s == NONE:
        l, r, top, b = edge(ux), edge(ux[::-1]), edge(uy), edge(uy[::-1])
    else:
        l, r, top, b = min(edge(ux), edge(lx)), min(edge(ux[::-1]), edge(lx[::-1])), edge(uy), edge(ly[::-1])
    t['rim'], t['split'] = (l, top, r, b), s
    many = False
    for name, q, lo, hi, shift in (('ux', ux, l, w - r, 0), ('uy', uy, top, h - b, 0), ('lx', lx, l, w - r, 0), ('ly', ly, 0, h - b, s + 1)):
        at = np.flatnonzero(q) + shift
        at = at[(at >= lo) & (at < hi)]
        many |= len(at) > BARS
        t[name][:min(len(at), BARS)] = at[:BARS]
    on = inside(t)
    wrong = off + int(((on != bar) & fine).sum()) + (10 ** 4 if many else 0)
    if wrong and fill == K['glass']:      # a bar is few cells, but without it two panes are one
        seen, said = ((q & (outline(h, w, t['arch'], t['foot']))).astype(np.uint8) for q in ((k == fill) | ~known, ~on))
        wrong += JOINED * max(0, cv2.connectedComponents(seen, connectivity=4)[0] - cv2.connectedComponents(said, connectivity=4)[0])
    return t, wrong


def edge(q):
    """How many bars lie against the start, up to two thirds of it: a box all of bars has no inside."""
    n = int(np.argmin(q)) if not q.all() else len(q)
    return min(n, len(q) * 2 // 3) if len(q) > 2 else min(n, 1 if len(q) == 2 else 0)


def heads(t, mine, known):
    """Gives a thing the rounded head and foot that cover most of what is its and least of what is not."""
    h, w = mine.shape
    cut = outline(h, w)
    off = int((known & ~mine).sum())
    for name in ('arch', 'foot'):
        first = 0 if name == 'arch' else -1
        if w < 4 or h < 2 or not off or (mine | ~known)[first].mean() > .85:
            continue
        for rise in range(1, min(h, w) + 1):
            on = outline(h, w, *((rise, t['foot']) if name == 'arch' else (t['arch'], rise)))
            wrong = int((known & (on != mine)).sum())
            if wrong < off - 1:
                off, cut = wrong, on
                t[name] = rise
    return cut, off


def plain(what, kind, free, box):
    """The one door, sign, awning, ... that says this box best, and how many cells it says wrongly."""
    y0, x0, y1, x1 = box
    fill = K[FILL[what]]
    t = blank(what, box, fill)
    _, off = heads(t, kind[y0:y1, x0:x1] == fill, ~free[y0:y1, x0:x1])
    return t, off


def grille(kind, free, box):
    """Bars one can see through, or a sheet of them; upright or on a slant."""
    t, off = plain('grille', kind, free, box)
    if off <= 2:
        return t, off
    y0, x0, y1, x1 = box
    k, f = kind[y0:y1, x0:x1], free[y0:y1, x0:x1]
    h, best = y1 - y0, None
    rows, cols = np.nonzero((k == K['metalwork']) & ~f)
    run = np.polyfit(rows, cols, 1)[0] * (h - 1) if np.ptp(rows) > 3 else 0      # of a straight one 0, of a stair how far it goes
    for s in sorted({0, *(int(-round(run)) + i for i in (-2, -1, 0, 1, 2))} if abs(run) > 2 else {0}, key=abs):
        if s:
            go = lean(h, -s)
            q, g = shear(k.astype(int) + 1, go) - 1, shear(~f, go)
            q, g = np.maximum(q, 0), ~g
            b = tight((q == K['metalwork']) & ~g, (0, 0, *q.shape))
            move = x0 - go[-1] + b[1]
        else:
            q, g, b, move = k, f, (0, 0, h, x1 - x0), x0
        if b[0] or b[2] != h:
            continue
        o, wrong = window(q, g, b, 'grille', K['metalwork'], 0)
        wrong += .5 * (sum((o[n] != NONE).sum() for n in ('ux', 'uy', 'lx', 'ly')) > 0)
        if best is None or wrong < best[1]:
            o['y0'], o['y1'], o['x0'], o['x1'], o['slant'] = y0, y1, move, move + b[3] - b[1], s
            best = o, wrong
    return best if best and best[1] < off - 1 else (t, off)


def door(kind, free, glass, whole, box):
    """A leaf, or a leaf with its lights where that says the glass in it too."""
    t, off = plain('door', kind, free | glass, box)
    y0, x0, y1, x1 = box
    panes = pieces((glass & ~free)[y0:y1, x0:x1])
    if not panes or (whole[y0:y1, x0:x1] == RIM).sum() > 1:      # bars of another kind than the leaf are a window's, in the door
        return t, off
    q, wrong = window(np.where(glass, K['glass'], kind), free, box, 'door', K['door'])
    return (q, wrong) if wrong < off + PRICE * len(panes) else (t, off)


def cuts(mine, bar, free, box):
    """Where a box may be parted: along a bar, or where what is its own begins or ends. The bar stays with the part before it."""
    y0, x0, y1, x1 = box
    m, k, b = mine[y0:y1, x0:x1], ~free[y0:y1, x0:x1], bar[y0:y1, x0:x1]
    for axis, start, end in ((1, y0, y1), (0, x0, x1)):
        own, line = share(m, k, axis), share(b, k & m, axis)
        step = np.abs(np.diff(own)) > .08
        step |= ((np.diff(b.astype(np.int8), axis=1 - axis) != 0) & (k[1:] & k[:-1] if axis else k[:, 1:] & k[:, :-1])).sum(axis) >= 2      # a bar that stops half way
        for i in range(1, end - start):
            if step[i - 1] or line[i - 1] > .7 or line[i] > .7:
                yield axis, start + i


def cover(fit, mine, bar, free, box, deep=0):
    """The things that say what is in a box: one, or those of its two parts where that is worth PRICE."""
    box = tight(mine & ~free, box)
    if box is None:
        return [], 0.
    t, wrong = fit(box)
    if wrong <= PRICE or deep > 9:
        return [t], wrong
    best = None
    for axis, c in cuts(mine, bar, free, box):
        a, b = ((box[0], box[1], c, box[3]), (c, *box[1:])) if axis else ((*box[:3], c), (box[0], c, *box[2:]))
        a, b = tight(mine & ~free, a), tight(mine & ~free, b)
        cost = sum(fit(q)[1] for q in (a, b) if q)
        if best is None or cost < best[0]:
            best = cost, a, b
    if best is None:
        return [t], wrong
    got = [cover(fit, mine, bar, free, q, deep + 1) for q in best[1:] if q]
    total = sum(g[1] for g in got) + PRICE * (sum(len(g[0]) for g in got) - 1)
    return (sum((g[0] for g in got), []), sum(g[1] for g in got)) if total < wrong else ([t], wrong)


def casing(t, kind, out, taken):
    """Measures the ring of one kind round a thing: at each side as wide as that side is of it, at one depth."""
    h, w = kind.shape
    y0, x0, y1, x1 = (int(t[k]) for k in ('y0', 'x0', 'y1', 'x1'))
    got = []
    for side in range(4):
        runs = []
        for n in range(1, MOST + 1):
            at = [np.s_[y0 + t['arch']:y1, x0 - n:x0 - n + 1], np.s_[y0 - n:y0 - n + 1, x0:x1], np.s_[y0:y1, x1 + n - 1:x1 + n], np.s_[y1 + n - 1:y1 + n, x0:x1]][side]
            if min(y0 - n if side == 1 else 0, x0 - n if side == 0 else 0) < 0 or (side == 2 and x1 + n > w) or (side == 3 and y1 + n > h):
                break
            k, d, no = kind[at].ravel(), out[at].ravel(), taken[at].ravel()
            if not len(k):
                break
            runs.append([(np.mean((k == c) & ~no), np.median(d[k == c]) if (k == c).any() else 0) for c in CASES])
        got.append(runs)
    width = [[0] * 4 for _ in CASES]
    for c in range(len(CASES)):
        for side, runs in enumerate(got):
            for n, q in enumerate(runs):
                if q[c][0] < TRUE or abs(q[c][1] - runs[0][c][1]) > 1:
                    break
                width[c][side] = n + 1
            if width[c][side] == len(runs) == MOST:      # no end to it: the wall there is all of that kind, and where a casing would end is not said
                width[c][side] = 0
    c = int(np.argmax([sum(q) for q in width]))
    if not any(width[c]):
        return
    t['case'], t['cw'] = CASES[c], width[c]
    t['square'] = 1
    y, x, on = ring(t)
    a = kind[max(y, 0):y + on.shape[0], max(x, 0):x + on.shape[1]]
    on = on[max(-y, 0):, max(-x, 0):][:a.shape[0], :a.shape[1]]
    t['square'] = 0
    y, x, less = ring(t)
    less = less[max(-y, 0):, max(-x, 0):][:a.shape[0], :a.shape[1]]
    corner = on & ~less
    t['square'] = int(corner.any() and (a[corner] == t['case']).mean() > .5)
    at = (on if t['square'] else less) & (a == t['case'])
    if at.any():
        stand(t, 'read', cout=np.median(out[max(y, 0):y + a.shape[0], max(x, 0):x + a.shape[1]][at]))


def depths(t, kind, out):
    y0, x0, y1, x1 = (int(t[k]) for k in ('y0', 'x0', 'y1', 'x1'))
    k, d = kind[y0:y1, x0:x1], out[y0:y1, x0:x1].astype(float)
    on = k == t['fill']
    if on.any():
        stand(t, 'read', out=np.median(d[on]))
    q = k == t['bar']
    if t['slant']:
        q = np.zeros(1, bool)
        at = paint([t], {'kind': np.zeros(kind.shape, np.uint8), 'out': np.zeros(kind.shape, np.int8)})['of'] == 0
        stand(t, 'read', rout=np.median(out[at & (kind == t['bar'])]))
    elif q.any() and t['what'] != W['sign']:
        stand(t, 'read', rout=np.median(d[q]))
    if not on.any():
        return
    rows = np.flatnonzero(on.any(1))
    if len(rows) > 1:
        line = np.array([np.median(d[r][on[r]]) for r in rows])
        lean = np.polyfit(rows, line, 1)
        top, low = np.round(np.polyval(lean, [0, y1 - y0 - 1]))
        flat, sloped = np.abs(d[on] - t['out']).sum(), np.abs(d - np.polyval(lean, np.arange(y1 - y0))[:, None])[on].sum()
        if abs(top - low) >= 2 and sloped < .6 * flat:
            stand(t, 'read', out=low, lean=top - low)


def pieces(on, corners=False):
    n, of = cv2.connectedComponents(on.astype(np.uint8), connectivity=8 if corners else 4)
    return [of == i for i in range(1, n)]


def read(kind, out, sure=None, of=None, drawn=None):
    """The things of a known answer and the layer under them."""
    sure = np.ones(kind.shape, bool) if sure is None else sure > 0
    k = np.where(sure, kind, 0)
    order = {K['opening']: 1, K['shutter']: 2, K['door']: 3, K['glass']: 4, RIM: 4, K['awning']: 5, K['metalwork']: 6, K['sign']: 7}
    rank = np.zeros(kind.shape, int)
    for c, n in order.items():
        rank[k == c] = n
    # a post or rail of trim one cell wide between two panes is a bar of a window, not a casing
    g, p = k == K['glass'], np.pad(k == K['glass'], 1)
    post = (k == K['trim']) & (p[1:-1, :-2] & p[1:-1, 2:] | p[:-2, 1:-1] & p[2:, 1:-1])
    n, at = cv2.connectedComponents(post.astype(np.uint8), connectivity=4)
    post &= np.bincount(at.ravel())[at] >= 3
    rank[post] = W['window']
    got = []
    for what in WHATS[1:]:
        mine = rank == W[what]
        if of is None and what in ('window', 'door'):           # what a ladder or letters cross is still one
            regions = [q & mine for q in pieces(mine | (rank > W[what]) & (rank != W['awning'])) if (q & mine).any()]
        else:
            regions = pieces(mine, what == 'grille') if of is None else [mine & (of == i) for i in np.unique(of[mine]) if i != NONE] + pieces(mine & (of == NONE), what == 'grille')
        for at in regions:
            box = tight(at, (0, 0, *kind.shape))
            if what == 'window' and not (at & (k == K['glass'])).any():
                rank[at] = 0        # bars with nothing between them: the surround of a door, or a cell's matter
                continue
            # what lies before this kind of thing, or is not known, may hide any of it
            free = ~sure | (rank > W[what])
            own = np.where(at, k, 0)
            line = at & (post | (k == RIM))
            if what == 'window':
                def fit(b):
                    a = np.s_[b[0]:b[2], b[1]:b[3]]
                    return window(own, free, b, bars_of=K['trim'] if (own[a] == K['trim']).sum() > (own[a] == RIM).sum() else RIM)
            elif what == 'door':
                fit = lambda b: door(own, free & ~g, g & sure & (True if of is None else of == of[at][0]), k, b)
            elif what == 'grille':
                fit = lambda b: grille(own, free, b)
            else:
                fit = lambda b: plain(what, own, free, b)
            for t in cover(fit, at, line, free, box)[0]:
                if what == 'door' and t['fill'] == K['glass']:      # its lights are said
                    a = np.s_[t['y0']:t['y1'], t['x0']:t['x1']]
                    rank[a][g[a]] = W['door']
                    own = np.where(g, k, own)
                depths(t, own, out)
                got.append((t, NONE if of is None else int(of[at][0])))
    taken = np.isin(rank, (1, 2, 3, 4)) | ~sure
    for t, _ in got:
        if t['what'] in (W['window'], W['door'], W['shutter'], W['opening']):
            near = taken & ~(kind == K['opening']) if t['what'] in (W['window'], W['door']) else taken
            casing(t, k, out, near | ~sure)
    return gather(got, kind.shape, drawn), {'kind': kind.copy(), 'out': out.copy()}


def gather(got, shape, drawn):
    """Puts what belongs together into groups, and the rows in the order they are painted."""
    things, home = [t for t, _ in got], [n for _, n in got]
    solid = [i for i, t in enumerate(things) if t['what'] in (W['shutter'], W['door'], W['window'])]
    cell = np.full(shape, NONE)
    for i in solid:
        t = things[i]
        cell[t['y0']:t['y1'], t['x0']:t['x1']] = i
    root = list(range(len(things)))

    def top(i):
        while root[i] != i:
            i = root[i]
        return i
    groups = {}
    if drawn is None:
        for a, b in ((cell[:-1], cell[1:]), (cell[:, :-1], cell[:, 1:])):
            for i, j in np.unique(np.c_[a[(a != b) & (a >= 0) & (b >= 0)], b[(a != b) & (a >= 0) & (b >= 0)]], axis=0):
                root[top(i)] = top(j)
        for i in solid:
            groups.setdefault(top(i), []).append(i)
        # letters, a grille, an awning or a dark way in is of the group most of it lies on
        for i, t in enumerate(things):
            if i not in solid:
                q = cell[t['y0']:t['y1'], t['x0']:t['x1']]
                q = q[q >= 0]
                if len(q) * 2 >= (t['y1'] - t['y0']) * (t['x1'] - t['x0']):
                    groups[top(int(np.bincount(q).argmax()))].append(i)
    else:
        for i, n in enumerate(home):
            while n >= 0 and drawn[n][1] >= 0:      # the outermost piece that was hung as one
                n = drawn[n][1]
            groups.setdefault(n if n >= 0 else ('alone', i), []).append(i)
    rows, where = [], np.full(len(things), NONE)
    for g in (g for g in groups.values() if len(g) > 1):
        t = blank('group', (min(things[i]['y0'] for i in g), min(things[i]['x0'] for i in g), max(things[i]['y1'] for i in g), max(things[i]['x1'] for i in g)), 0)
        where[g] = len(rows)
        rows.append(t)
    for i in sorted(range(len(things)), key=lambda i: things[i]['what']):
        things[i]['on'] = where[i]
        rows.append(things[i])
    return np.array(rows, ROW) if rows else np.zeros(0, ROW)


# what is lost ---------------------------------------------------------------------------------------------------------
HELD = ('glass', 'frame', 'door', 'opening', 'sign', 'awning', 'metalwork', 'shutter', 'trim')
NAMED = [K[k] for k in HELD[:-1]]


def lost(s):
    """What the form loses of a known wall: `parts` with the things alone (the layer may say wall and trim, and nothing a thing
    should hold) and with the layer as it is (a made-up wall brings its own things), and for each kind its cells, how many a thing holds, and how many it holds rightly."""
    things, layer = (s['things'], {k: s[k] for k in ('kind', 'out')}) if 'things' in s else read(s['kind'], s['out'], s['sure'])
    whole = paint(things, layer)
    bare = paint(things, layer | {'kind': np.where(np.isin(layer['kind'], NAMED), K['wall'], layer['kind']).astype(np.uint8)})
    on = s['sure'] > 0
    held = {}
    for k in HELD:
        at = on & (s['kind'] == K[k])
        held[k] = (int(at.sum()), int((at & (whole['of'] != NONE)).sum()), int((at & (bare['of'] != NONE) & (whole['kind'] == s['kind'])).sum()))
    wrong = on & (whole['kind'] != s['kind'])
    ways = {}
    for k in ('door', 'opening'):           # `parts` counts the two as one
        near = beside(on & (bare['kind'] == K[k]))
        each = [near[q].mean() < .5 for q in pieces(on & (s['kind'] == K[k]))]
        ways[k] = int(sum(each)), len(each)
    return things, layer, whole, {'things': parts(bare, s), 'both': parts(whole, s), 'held': held, 'ways': ways, 'wrong': int(wrong.sum()), 'known': int(on.sum()),
                                  'depth': int((on & (whole['out'] != s['out']) & (whole['of'] != NONE)).sum()), 'of things': int((on & (whole['of'] != NONE)).sum())}


# pictures for people --------------------------------------------------------------------------------------------------
def look(s, things, whole, scale=8):
    """The photographs, the label, the label said with things (what it gets wrong in red), and the things: casing, box and bars of
    each in its own colour, groups as a white line. Dim where the label does not know."""
    from rows import INK, photograph
    h, w = s['kind'].shape
    big = lambda img: np.repeat(np.repeat(img, scale, 0), scale, 1)
    dim = lambda img: np.where((s['sure'] > 0)[..., None], img, img // 3)
    rows = [cv2.resize(photograph(s), (w * scale, h * scale), interpolation=cv2.INTER_AREA)] if 'rgb' in s else []
    wrong = (s['sure'] > 0) & (whole['kind'] != s['kind'])
    rows += [big(dim(INK[s['kind']])), big(np.where(wrong[..., None], np.uint8([255, 0, 0]), dim(INK[whole['kind']])))]
    hue = np.random.default_rng(4).permutation(180)
    ink = cv2.cvtColor(np.uint8([[(hue[n * 37 % 180], 190, 235) for n in range(180)]]), cv2.COLOR_HSV2RGB)[0]
    own = np.where((whole['of'] >= 0)[..., None], ink[whole['of'] % 180], INK[whole['kind']] // 2)
    bar = (whole['of'] >= 0) & (whole['kind'] == np.r_[things['bar'], 0][whole['of']]) & (things['fill'][whole['of']] != whole['kind'])
    own = np.where(bar[..., None], own // 2, own).astype(np.uint8)
    own = np.ascontiguousarray(big(own))
    for t in things[things['what'] == W['group']]:
        cv2.rectangle(own, (int(t['x0']) * scale, int(t['y0']) * scale), (int(t['x1']) * scale - 1, int(t['y1']) * scale - 1), (255, 255, 255), 2)
    gap = np.full((10, w * scale, 3), 255, np.uint8)
    return np.vstack([q for r in rows + [own] for q in (r, gap)])


def hidden(s, many=4):
    """The views of a made-up wall that show most of it, each over the same view with what hides the wall laid on: a tree green, a car red, a
    person yellow, a pole blue, the street grey, cloth pink, brown a building: a house in front, or this one's own bay or jamb. Black is out of the view."""
    ink = np.uint8([(0, 0, 0), (40, 190, 60), (225, 40, 40), (250, 225, 40), (50, 110, 250), (130, 130, 130), (250, 120, 200), (150, 95, 50), (0, 0, 0)])
    rows = []
    for v in np.argsort(-(s['hides'] < 8).mean((1, 2)), kind='stable')[:many]:
        img, what = s['rgb'][v], np.repeat(np.repeat(s['hides'][v], PX, 0), PX, 1)
        over = np.where((what > 0)[..., None], img // 3 + ink[what] // 3 * 2, img)
        rows += [img, np.where((what == 8)[..., None], 0, over).astype(np.uint8), np.full((6, img.shape[1], 3), 255, np.uint8)]
    return np.vstack(rows)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('sheets', nargs='+')
    ap.add_argument('--look', type=pathlib.Path)
    a = ap.parse_args()
    total, held = {}, {}
    print('lost/all for panes, signs, doors and openings; bars: cells of them said wrongly; layer: share of the known cells no thing holds')
    print(f'{"wall":14} {"things":>6} {"missed":>6} {"joined":>6} {"panes":>5} {"signs":>7} {"doors":>7} {"openings":>8} {"false":>5} {"bars":>8} {"layer":>5} {"wrong":>10}')
    for p in a.sheets:
        s = load(p) if a.look else dict(np.load(p))
        things, _, whole, l = lost(s)
        q, (bars, _, right), (d0, d1), (o0, o1) = l['things'], l['held']['frame'], l['ways']['door'], l['ways']['opening']
        print(f'{pathlib.Path(p).stem:14} {len(things):6} {q["missed"]:6} {q["joined"]:6} {q["panes"]:5} {q["signs lost"]:3}/{q["signs"]:3} {d0:3}/{d1:3} {o0:4}/{o1:3} {q["false"]:5} '
              f'{bars - right:3}/{bars:4} {1 - l["of things"] / max(l["known"], 1):5.2f} {l["wrong"]:4}/{l["known"]:5}')
        q |= {'things': len(things), 'doors': d1, 'doors lost': d0, 'openings': o1, 'openings lost': o0, 'cells wrong': l['wrong'], 'known': l['known'], 'of things': l['of things'], 'depth wrong': l['depth']}
        for k, v in q.items():
            total[k] = total.get(k, 0) + v
        for k, v in l['held'].items():
            held[k] = np.add(held.get(k, 0), v)
        if a.look:
            a.look.mkdir(parents=True, exist_ok=True)
            cv2.imwrite(str(a.look / f'{pathlib.Path(p).stem}.png'), look(s, things, whole)[..., ::-1])
            if 'hides' in s:
                cv2.imwrite(str(a.look / f'{pathlib.Path(p).stem}-views.png'), hidden(s)[..., ::-1])
    print(total)
    print('cells, held by a thing, held and right:', {k: (int(v[0]), round(float(v[1] / max(v[0], 1)), 3), round(float(v[2] / max(v[0], 1)), 3)) for k, v in held.items()})


if __name__ == '__main__':
    main()
