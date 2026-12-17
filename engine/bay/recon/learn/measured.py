"""The colour of each shape of a wall, measured in its photographs: no net.

For a shape and a view: the middle value of the pixels its cells show in that view, the cells stood at their own depth first, so
that a pane set back is not read off its casing. Every view has its own light and film, one gain a channel, found from the
shapes that several views share; a shape's colour is then the middle of what its views say, so a tree or a car in
front of it in fewer than half of them does not count, and print on a sign loses to the board. All walls of one front are
solved together: the same views see them.

That leaves one gain a channel for the whole front, which no photograph can tell from its paint: `anchor` finds what it was on
OTHER fronts, whose labels are known, and `repaint` takes it as given.

A photograph knows a paint's hue and not how light it is: a cornice in its own shadow or behind a tree reads black. A net that
is unsure answers the middle of all colours, grey, but about as light as it should be. With `net`, `repaint` takes hue and
strength from the photographs and LIGHT of the lightness (in log) from the net."""
import numpy as np

import shapes
from sheets import KINDS, PX, oklab

LIGHT = .75
CHROMA = 1.3            # haze and flare in a photograph pull every paint towards grey; on 30 walls this one factor brought 63 of 135 hues to 73 at .002 of error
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
    a tree, person, car, pole or wire covers (`masks.py` makes it with the repository's own UperNet masks): they say nothing about the wall."""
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


def anchor(solved, labels):
    """The gain of one labelled front: log colour the label gives less log colour measured, the middle over its shapes. Glass shows what it
    mirrors and an opening its shade, so neither counts. `labels`: (answer, owner) of each wall."""
    off, weight = [], []
    for c, (s, owner) in zip(solved, labels):
        size = np.bincount(owner.ravel(), minlength=len(c))
        first = np.unique(owner, return_index=True)[1]
        use = (s['sure'].ravel()[first] > 0) & (size >= 4) & ~np.isin(s['kind'].ravel()[first], [KINDS.index(k) for k in ('unknown', 'glass', 'opening', 'not the building')])
        off.append((np.log(np.maximum(s['colour'].reshape(-1, 3)[first].astype(float), .003)) - c[:, :3])[use])
        weight.append(np.sqrt(size[use]))
    off = np.concatenate(off)
    return middle(off, np.repeat(np.concatenate(weight)[:, None], 3, 1))


def halfway(solved, answers, nets, gain):
    """The gain halfway between what it was on other fronts and what would give this front the net's colours in the middle. Streets differ
    in light and nets in taste: on 24 labelled walls the half missed the right cast by a third less than either alone."""
    return (gain + anchor(solved, [({**s, 'colour': net['colour'], 'sure': np.ones(owner.shape)}, owner) for (s, owner), net in zip(answers, nets)])) / 2


def repaint(s, owner, solved, gain, net=None, same=shapes.COST['same'], chroma=CHROMA):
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
    lab, blind = oklab(shapes.linear(oklab(np.nan_to_num(c)))), ~np.isfinite(c).all(1)
    for k in np.unique(kinds[blind]):
        know = (kinds == k) & ~blind
        lab[blind & (kinds == k)] = middle(lab[know], np.repeat(size[know][:, None], 3, 1).astype(float)) if know.any() else oklab(s['colour'].reshape(-1, 3)[first[blind & (kinds == k)]])
    group = shapes.alike(lab, kinds, size, same)
    for g in np.unique(group):
        mine = group == g
        lab[mine] = middle(lab[mine], np.repeat(size[mine][:, None], 3, 1).astype(float))
    lab[~blind, 1:] *= chroma          # a shape no view shows took the commonest colour of its kind: that is already as measured
    return {'kind': s['kind'], 'out': s['out'], 'colour': shapes.linear(lab)[owner].astype(np.float16)}


PAINTS = 3              # most paints one kind of one front may have
CAP = .12               # a shape further than this from every paint is said to be wrong by this much only


def paint_cost(lab, w, k, price):
    """Weighted k-means in OKLab (lightness counting half, as `shapes.alike`): (cost, centres, which). Cost is the mean distance of the
    cells to their paint, held at CAP, plus `price` for each paint after the first."""
    x = lab * [.5, 1, 1]
    c = [middle(x, np.repeat(w[:, None], 3, 1))]
    while len(c) < k:
        c.append(x[np.argmax(w * np.min([np.linalg.norm(x - q, axis=1) for q in c], 0))])
    c = np.array(c)
    for _ in range(12):
        at = np.linalg.norm(x[:, None] - c[None], axis=-1).argmin(1)
        c = np.array([middle(x[at == i], np.repeat(w[at == i][:, None], 3, 1)) if (at == i).any() else c[i] for i in range(k)])
    d = np.minimum(np.linalg.norm(x - c[at], axis=1), CAP)
    return float(np.average(d, weights=w)) + price * (k - 1), c / [.5, 1, 1], at


def onepaint(answers, price, kinds=('wall', 'trim')):
    """One front, one paint (two or three where the colours say so). Shapes of one kind of all the walls of a front, whose colours differ by
    light and by what a photograph got wrong, take the paints a mixture of up to PAINTS fits best, each extra paint costing `price`
    (OKLab, the mean distance saved a cell). Nothing here asks what a wall is, only whether the colours need two."""
    pieces = [shapes.pieces(a) for a in answers]
    got = [a['colour'].astype(float).copy() for a in answers]
    for name in kinds:
        k = KINDS.index(name)
        rows = []
        for i, (a, (o, n)) in enumerate(zip(answers, pieces)):
            first = np.unique(o, return_index=True)[1]
            size = np.bincount(o.ravel(), minlength=n)
            for j in np.nonzero(a['kind'].ravel()[first] == k)[0]:
                rows.append((i, j, size[j], oklab(a['colour'].reshape(-1, 3)[first[j]])))
        if len(rows) < 2:
            continue
        w, lab = np.array([r[2] for r in rows], float), np.array([r[3] for r in rows])
        best = min((paint_cost(lab, w, q, price) for q in range(1, min(PAINTS, len(rows)) + 1)), key=lambda r: r[0])
        for (i, j, _, _), at in zip(rows, best[2]):
            members = [m for m, a_ in enumerate(best[2]) if a_ == at]
            centre = middle(lab[members], np.repeat(w[members][:, None], 3, 1))
            got[i][pieces[i][0] == j] = shapes.linear(centre)
    return [{**a, 'colour': g.astype(np.float16)} for a, g in zip(answers, got)]
