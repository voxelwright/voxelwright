"""The colour of each shape of a wall, measured in its photographs: no net.

For a shape and a view: the middle value of the pixels its cells show in that view, the cells stood at their own depth first, so
that a pane set back is not read off its casing. Every view has its own light and film, one gain a channel, found from the
shapes that several views share; a shape's colour is then the middle of what its views say, so a tree or a car in
front of it in fewer than half of them does not count, and print on a sign loses to the board. All walls of one front are
solved together: the same views see them.

That leaves one gain a channel for the whole front. `balance` estimates the colour of the light from the bright end of
each view's range of paints. The net sets the overall exposure, and supplies the full gain when no view has enough paints.

A photograph knows a paint's hue and not how light it is: a cornice in its own shadow or behind a tree reads black. A net that
is unsure answers the middle of all colours, grey, but about as light as it should be. With `net`, `repaint` takes hue and
strength from the photographs and LIGHT of the lightness (in log) from the net."""
import numpy as np

import shapes
from sheets import KINDS, PX, oklab

LIGHT = .75
CHROMA = 1.3            # haze and flare in a photograph pull every paint towards grey; on 30 walls this one factor brought 63 of 135 hues to 73 at .002 of error
# Two pieces of wall the photographs show this near each other, in views that agree this well (log colour), are one paint: the
# lightness that sets them apart came from the net. On 30 labelled walls the joins this makes were right at every seam (131 cells)
CLOSE, AGREE = .025, .15
Y = np.array([.2126, .7152, .0722])

STEP = 2                # pixels between samples
FAINT = 4 / 255 / 12.92 # below this a pixel says nothing about colour


def linear(rgb):
    c = np.arange(256) / 255
    return np.where(c <= .04045, c / 12.92, ((c + .055) / 1.055) ** 2.4)[rgb]


def middles(x, of, n):
    """The median of x by group, and how many there are."""
    size = np.bincount(of, minlength=n)
    order = np.lexsort((x, of))
    first = np.r_[0, np.cumsum(size)[:-1]]
    got = np.full(n, np.nan)
    on = size > 0
    s = x[order]
    got[on] = (s[first[on] + (size[on] - 1) // 2] + s[first[on] + size[on] // 2]) / 2
    return got, size


def look(sheet, views, owner, out, hide=None):
    """{view: (log colour of each shape, weight)}. `owner`: the shape of each cell, `out`: its depth in cells. `hide`: per view, the pixels
    a tree, person, car, pole or wire covers (`street.py` makes it with the repository's UperNet masks): they say nothing about the wall."""
    h, w = owner.shape
    n = int(owner.max()) + 1
    rows, cols = np.arange(STEP // 2, h * PX, STEP), np.arange(STEP // 2, w * PX, STEP)
    y, x = np.meshgrid(rows, cols, indexing='ij')
    cy, cx = y // PX, x // PX
    # a shape's rim is its neighbour as often as itself: keep to cells with the same shape all round, where it has any
    p = np.pad(owner, 1, mode='edge')
    inner = np.all([p[1 + i:h + 1 + i, 1 + j:w + 1 + j] == owner for i, j in ((0, 1), (1, 0), (0, -1), (-1, 0))], axis=0)
    has = np.bincount(owner.ravel(), inner.ravel(), n) > 0
    use = (inner | ~has[owner])[cy, cx]
    y, x, cy, cx = y[use], x[use], cy[use], cx[use]
    of, deep = owner[cy, cx], out[cy, cx] * float(PX)
    got = {}
    for v, name in enumerate(views):
        ray = sheet['ray'][v][cy, cx].astype(float)
        front = np.where(ray[:, 2] > .15, ray[:, 2], np.nan)        # seen too much from the side says nothing
        # where the line from a cell `deep` out of the wall to the camera cuts the wall the picture was laid on
        u, t = x - deep * ray[:, 0] / front, y + deep * ray[:, 1] / front
        ok = np.isfinite(u) & (u >= 0) & (u < w * PX) & (t >= 0) & (t < h * PX)
        u, t, o = u[ok].astype(int), t[ok].astype(int), of[ok]
        good = sheet['seen'][v][t, u] & (True if hide is None else ~hide[v][t, u])
        u, t, o, f = u[good], t[good], o[good], front[ok][good]
        if not len(o):
            continue
        c = np.log(np.maximum(linear(sheet['rgb'][v][t, u]), FAINT))
        m = [middles(c[:, i], o, n) for i in range(3)]
        whole = np.bincount(of, minlength=n)
        share = m[0][1] / np.maximum(whole, 1)
        got[name] = np.stack([q[0] for q in m], 1), np.where(share > .3, np.bincount(o, f, n) / np.maximum(m[0][1], 1) * share, 0)
    return got, np.bincount(owner.ravel(), minlength=n)


def middle(x, w):
    """Weighted median down the first axis, nan where nothing has weight."""
    w = np.where(np.isfinite(x), w, 0)
    order = np.argsort(np.where(np.isfinite(x), x, np.inf), axis=0)
    x, w = np.take_along_axis(x, order, 0), np.take_along_axis(w, order, 0)
    c = w.cumsum(0)
    at = (c >= c[-1:] / 2).argmax(0)
    return np.where(c[-1] > 0, np.take_along_axis(x, at[None], 0)[0], np.nan)


def solve(tables, rounds=30):
    """For each wall, a row a shape: log linear colour, up to one gain a channel for all of them and nan where no view shows it,
    and how far its views are from agreeing, the middle distance of one from that colour (nan where fewer than two show it)."""
    names = sorted({v for t, _ in tables for v in t})
    sizes = [len(q) for _, q in tables]
    area = np.concatenate([q for _, q in tables]).astype(float)
    x, w, at = np.full((len(names), sum(sizes), 3), np.nan), np.zeros((len(names), sum(sizes))), 0
    for (t, _), n in zip(tables, sizes):
        for v, (c, q) in t.items():
            x[names.index(v), at:at + n], w[names.index(v), at:at + n] = c, q
        at += n
    gain, w3 = np.zeros((len(names), 1, 3)), np.repeat(w[..., None], 3, 2)
    for _ in range(rounds):
        colour = middle(x - gain, w3)
        new = middle((x - colour).transpose(1, 0, 2), (w3 * np.sqrt(area)[None, :, None]).transpose(1, 0, 2))[:, None]
        new = np.where(np.isfinite(new), new, 0)
        gain = new - np.median(new, 0)
    colour = middle(x - gain, w3)
    apart = middle(np.abs(x - gain - colour).mean(-1), w)
    apart[(w > 0).sum(0) < 2] = np.nan
    return np.split(np.c_[colour, apart], np.cumsum(sizes)[:-1])


def paints(kinds, size):
    """Pieces big enough to read, excluding reflections, openings and unknown surfaces."""
    return (size >= 4) & ~np.isin(kinds, [KINDS.index(k) for k in ('unknown', 'glass', 'opening', 'not the building')])


def anchor(solved, labels):
    """The gain of one labelled front: log colour the label gives less log colour measured, the middle over its shapes. Glass shows what it
    mirrors and an opening its shade, so neither counts. `labels`: (answer, owner) of each wall."""
    off, weight = [], []
    for c, (s, owner) in zip(solved, labels):
        size = np.bincount(owner.ravel(), minlength=len(c))
        first = np.unique(owner, return_index=True)[1]
        use = (s['sure'].ravel()[first] > 0) & paints(s['kind'].ravel()[first], size)
        off.append((np.log(np.maximum(s['colour'].reshape(-1, 3)[first].astype(float), .003)) - c[:, :3])[use])
        weight.append(np.sqrt(size[use]))
    off = np.concatenate(off)
    if not len(off):  # A front of only glass or openings has no reference paint.
        return np.full(3, np.nan)
    return middle(off, np.repeat(np.concatenate(weight)[:, None], 3, 1))


def net_gain(solved, answers, nets):
    """Align a front to the net's own paint, with no calibration on labelled walls."""
    return anchor(solved, [(dict(s, colour=net['colour'], sure=np.ones(owner.shape)), owner)
                           for (s, owner), net in zip(answers, nets)])


def halfway(solved, answers, nets, gain):
    """The gain halfway between what it was on other fronts and what would give this front the net's colours in the middle. Streets differ
    in light and nets in taste: on 24 labelled walls the half missed the right cast by a third less than either alone."""
    return (gain + net_gain(solved, answers, nets)) / 2


def balance(tables, solved, answers, nets):
    """A front's log gain and, for each wall, the near-neutral shapes' own a,b per unit of OKLab lightness.

    One vote per shape, so a large dark paint cannot set the white point. Take each channel's bright end separately
    (95th percentile, so at least 20 shapes). Express each white point in the shared solve before combining views.
    Remove exposure from both estimates in log space: only the net sets the exposure of the front.
    """
    gain = np.nan_to_num(net_gain(solved, answers, nets))
    samples, readable = {}, []
    for (table, size), c, (s, owner) in zip(tables, solved, answers):
        first = np.unique(owner, return_index=True)[1]
        use = paints(s['kind'].ravel()[first], size)
        readable.append(use)
        for name, (x, weight) in table.items():
            on = use & (weight > 0)
            samples.setdefault(name, []).append(np.c_[x[on], c[on, :3]])

    white, casts = {}, []
    for name, rows in samples.items():
        x, c = np.split(np.concatenate(rows), 2, axis=1)
        if len(x) < 20:
            continue
        high = np.quantile(x, .95, axis=0)
        white[name] = high - high.mean()
        offset = np.median(x - c, axis=0)
        casts.append(offset - offset.mean() - white[name])
    if casts:
        cast = np.median(casts, axis=0)
        gain = gain.mean() + cast - cast.mean()

    # Where most views independently see a neutral, keep their slight hue even if joining paints or lifting chroma
    # would tint it. Dividing by lightness keeps a dark but saturated colour from counting as grey.
    neutrals = []
    for (table, size), use in zip(tables, readable):
        seen, votes = np.zeros_like(size), np.zeros_like(size)
        total = np.zeros((len(size), 2))
        for name, (x, weight) in table.items():
            if name not in white:
                continue
            lab = oklab(np.exp(x - white[name]))
            ab = lab[:, 1:] / lab[:, :1]
            clear = use & (weight > 0)
            grey = clear & (np.linalg.norm(ab, axis=1) <= .02)
            seen += clear
            votes += grey
            total[grey] += ab[grey]
        sure = (seen >= 3) & (2 * votes > seen)
        total[~sure] = np.nan
        total[sure] /= votes[sure, None]
        neutrals.append(total)
    return gain, neutrals


def repaint(s, owner, solved, gain, net=None, same=shapes.COST['same'], chroma=CHROMA, close=CLOSE, neutral=None):
    """An answer made of shapes with the colours that were measured. `net`: the net's own answer for the wall, if it may be asked how
    light things are. A shape no view shows takes the commonest measured colour of its kind, else keeps the one it had."""
    n = len(solved)
    size, first = np.bincount(owner.ravel(), minlength=n), np.unique(owner, return_index=True)[1]
    kinds, c = s['kind'].ravel()[first], np.exp(solved[:, :3] + gain)
    if net is not None:
        order = np.argsort(owner.ravel(), kind='stable')
        lab = oklab(net['colour']).reshape(-1, 3)
        light = shapes.linear(np.array([np.median(lab[q], 0) for q in np.split(order, np.cumsum(size)[:-1])])) @ Y
        c = c * ((np.maximum(light, .003) / np.maximum(c @ Y, .003)) ** LIGHT)[:, None]
    seen = oklab(np.nan_to_num(np.exp(solved[:, :3] + gain)))
    seen[(kinds != KINDS.index('wall')) | ~(solved[:, 3] < AGREE)] = np.nan
    lab, blind = oklab(shapes.linear(oklab(np.nan_to_num(c)))), ~np.isfinite(c).all(1)
    for k in np.unique(kinds[blind]):
        know = (kinds == k) & ~blind
        lab[blind & (kinds == k)] = middle(lab[know], np.repeat(size[know][:, None], 3, 1).astype(float)) if know.any() else oklab(s['colour'].reshape(-1, 3)[first[blind & (kinds == k)]])
    group = shapes.alike(lab, kinds, size, same, seen, close)
    for g in np.unique(group):
        mine = group == g
        lab[mine] = middle(lab[mine], np.repeat(size[mine][:, None], 3, 1).astype(float))
    lab[~blind, 1:] *= chroma          # a shape no view shows took the commonest colour of its kind: that is already as measured
    if neutral is not None:
        keep = np.isfinite(neutral[:, 0])
        lab[keep, 1:] = neutral[keep] * lab[keep, :1]
    return {'kind': s['kind'], 'out': s['out'], 'colour': shapes.linear(lab)[owner].astype(np.float16)}
