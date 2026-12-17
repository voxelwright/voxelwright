"""The colour of each shape, measured in photographs and shared across a front.

For a shape and a view: the middle value of the pixels its cells show in that view, the cells stood at their own depth first, so
that a pane set back is not read off its casing. Every view has its own light and film, one gain a channel, found from the
shapes that several views share; a shape's colour is then the middle of what its views say, so a tree or a car in
front of it in fewer than half of them does not count, and print on a sign loses to the board. All walls of one front are
solved together: the same views see them.

That leaves one gain a channel for the whole front. `balance` estimates the colour of the light from the bright end of
each view's range of paints. The net sets the overall exposure, and supplies the full gain when no view has enough paints.

A photograph knows a paint's hue and not how light it is: a cornice in its own shadow or behind a tree reads black. A net that
is unsure answers the middle of all colours, grey, but about as light as it should be. With `net`, `repaint` takes hue and
strength from the photographs and LIGHT of the lightness (in log) from the net. For the street, `front` then pools
those readings across all the walls, keeping a separate paint where the evidence differs."""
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


def paint_kinds(kinds):
    return ~np.isin(kinds, [KINDS.index(k) for k in ('unknown', 'glass', 'opening', 'not the building')])


def paints(kinds, size):
    """Pieces big enough to read, excluding reflections, openings and unknown surfaces."""
    return (size >= 4) & paint_kinds(kinds)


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
    lab, _, _ = swatches(s, owner, solved, gain, net, neutral, same, chroma, close)
    return painted(s, owner, lab)


def painted(s, owner, lab):
    return {'kind': s['kind'], 'out': s['out'], 'colour': shapes.linear(lab)[owner].astype(np.float16)}


def swatches(s, owner, solved, gain, net, neutral, same=shapes.COST['same'], chroma=CHROMA, close=CLOSE):
    """One row per shape, before the other walls have a say."""
    prior = None
    n = len(solved)
    size, first = np.bincount(owner.ravel(), minlength=n), np.unique(owner, return_index=True)[1]
    kinds, c = s['kind'].ravel()[first], np.exp(solved[:, :3] + gain)
    if net is not None:
        order = np.argsort(owner.ravel(), kind='stable')
        lab = oklab(net['colour']).reshape(-1, 3)
        prior = np.array([np.median(lab[q], 0) for q in np.split(order, np.cumsum(size)[:-1])])
        light = shapes.linear(prior) @ Y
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
    return lab, prior, kinds


def support(table, size):
    """A large area is useful, but neighbouring pixels are correlated. Count views
    up to three and prefer those agreeing on chromaticity, independent of shade."""
    if not table:
        return np.zeros(len(size)), np.zeros(len(size), int)
    x, w = map(np.array, zip(*table.values()))
    lab = oklab(np.exp(x))
    ab = lab[:, :, 1:] / lab[:, :, :1]
    count = (w > 0).sum(0)
    seen = count > 0
    clear = np.where(w[:, seen, None] > 0, ab[:, seen], np.nan)
    distance = np.linalg.norm(clear - np.nanmedian(clear, axis=0), axis=2)
    weight = np.zeros(len(size))
    weight[seen] = size[seen] ** .25 * np.minimum(count[seen], 3) / (1 + np.nanmedian(distance, axis=0) / .02)
    return weight, count


def groups(features, radius, weight, density=False):
    """Start with the best supported reading. Each reading beyond the reach of
    earlier ones adds a paint. Give each shape its nearest paint, without chaining."""
    from scipy.spatial.distance import cdist
    distance = cdist(features, features, 'sqeuclidean')
    order = np.exp(-distance / radius ** 2) @ weight if density else weight
    group = np.zeros(len(weight), int)
    nearest = np.full(len(weight), np.inf)
    for i in np.argsort(-order, kind='stable'):
        if nearest[i] < radius ** 2:
            continue
        nearer = distance[i] < nearest
        group[nearer] = i
        nearest[nearer] = distance[i, nearer]
    return group


def pooled(x, group, weight):
    """Weighted group means in the original order."""
    mass = np.bincount(group, weight)[group]
    return np.stack([np.bincount(group, weight * channel)[group] / mass for channel in x.T], axis=1)


def broad_paint(lab, kinds, size, count):
    """If the same wall paint is clear in three views over a substantial part
    of this sheet, a crowd of small shapes elsewhere should not turn it grey."""
    _, group = np.unique(lab, axis=0, return_inverse=True)
    wall = kinds == KINDS.index('wall')
    area = np.bincount(group, size * wall * (count >= 3))[group]
    return wall & (area >= .15 * size.sum()) & (np.linalg.norm(lab[:, 1:], axis=1) > CHROMA * .02)


def palette(lab, prior, kinds, depth, size, weight, photo, neutral, broad):
    """Share chroma across shapes and walls. Depth helps distinguish two paints
    with similar hues on different planes. A small vivid patch can start a paint
    even on a large, otherwise neutral front."""
    if not weight.any():
        return
    glass = kinds == KINDS.index('glass')
    lab[glass, 1:] = LIGHT * prior[glass, 1:] + (1 - LIGHT) * lab[glass, 1:]  # reflections
    use = paint_kinds(kinds) & (kinds != KINDS.index('metalwork'))
    if not use.any():
        return
    # Keep the individual reading alongside the same-kind joins. A small shape
    # can otherwise lose its colour to a much larger one before pooling.
    ab = lab[:, 1:].copy()
    read = (weight > 0) & ~neutral
    ab[read] = (ab[read] + CHROMA * photo[read, 1:] * lab[read, :1] / photo[read, :1]) / 2
    # Compare at a common lightness, limiting amplification in deep shadow.
    # A 10 cm step in depth counts like .01 in a,b. The net can separate
    # colours that look alike in a photograph taken in poor light.
    scaled = ab * .65 / np.maximum(lab[:, :1], .25)
    features = np.c_[scaled, prior[:, 1:], .01 * depth]
    # Unseen shapes carry a weak vote from the same-kind fallback.
    w = np.where(weight > 0, weight, size ** .25 * .1)[use]
    group = groups(features[use], .075, w, density=True)
    strong = np.linalg.norm(pooled(scaled[use], group, w), axis=1) >= .03
    # On weak readings keep just a hint of the net's hue. Never promote a shape
    # with a majority of neutral views into a saturated group.
    hint = prior[use, 1:]
    hint = hint * (.015 / np.maximum(.015, np.linalg.norm(hint, axis=1)))[:, None]
    colour = np.where(strong[:, None], 1.1 * pooled(ab[use], group, w), hint)
    # Keep a well supported wall's own hue if pooling would wash it out or
    # turn it by over 30 degrees (e.g. many pink frames on brown brick).
    wall = lab[use, 1:] / CHROMA
    turn = (colour * wall).sum(1) < np.cos(np.pi / 6) * np.linalg.norm(wall, axis=1) * np.linalg.norm(colour, axis=1)
    keep = broad[use] & (~strong | turn)
    colour[keep] = wall[keep]
    lab[use & ~neutral, 1:] = colour[~neutral[use]]

    # Collapse the near-identical greys so every slight variation doesn't
    # consume a separate tint in the game's table.
    pale = use & (np.linalg.norm(lab[:, 1:], axis=1) < .02)
    if pale.any():
        group = groups(lab[pale] * [.25, 1, 1], .01, size[pale])
        lab[pale] = pooled(lab[pale], group, size[pale])


def front(tables, solved, answers, nets):
    """Paint all walls together. Keep the independent neutral votes for the final street check."""
    gain, neutrals = balance(tables, solved, answers, nets)
    rows = []
    for (table, size), c, (s, owner), net, neutral in zip(tables, solved, answers, nets, neutrals):
        lab, prior, kinds = swatches(s, owner, c, gain, net, neutral)
        depth = s['out'].ravel()[np.unique(owner, return_index=True)[1]]
        weight, count = support(table, size)
        lab = oklab(shapes.linear(lab))  # compare only colours that can be drawn
        photo = oklab(np.exp(c[:, :3] + gain))
        rows.append((lab, prior, kinds, depth, size, weight, photo, np.isfinite(neutral[:, 0]), broad_paint(lab, kinds, size, count)))
    lab, *evidence = map(np.concatenate, zip(*rows))
    palette(lab, *evidence)
    walls = np.split(lab, np.cumsum([len(c) for c in solved])[:-1])
    return [painted(s, owner, wall) for (s, owner), wall in zip(answers, walls)], neutrals
