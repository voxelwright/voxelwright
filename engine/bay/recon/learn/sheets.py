"""A sheet: one wall of a building laid flat, as a model reads it and as it must answer. The contract between whatever
makes training data, whatever is trained, and whatever builds the answer.

The wall is a strip along one mass's front line (build.py's `masses`): distance along the line across, height up, row 0
at the top. Sides of bays and turrets are part of the strip. A sheet is an .npz
named by its id: H by W cells of 10 cm, and PX pixels a cell in the pictures.

What is read:
    rgb     uint8   V, H*PX, W*PX, 3   each view of the wall, unrolled from its own photograph, sRGB as taken
    seen    bool    V, H*PX, W*PX      False where the view does not reach the wall (off the picture, behind a corner).
                                       A tree or a car in front is NOT marked: telling is the model's work
    ray     float16 V, H, W, 3         unit direction from the cell to the camera: along the wall, up, out of the wall
    relief  float16 H, W               lidar, metres out of the wall line (in is negative), NaN where nothing returned
    turn    int16   W                  which face of the strip a column is on
On disk `rgb` may be one JPEG a view instead, `jpg0`, `jpg1`, ... (quality 95, 4:4:4: a seventh of the size, 1.3 of 255 off).
`load` gives the same sheet either way; write with `save`.
What is answered, and what training data knows exactly:
    kind    uint8   H, W               KINDS below
    out     int8    H, W               how many cells the surface stands out of (+) or is set into (-) the wall line
    colour  float16 H, W, 3            its own colour, linear RGB 0..1, with no light or shade in it
    sure    float16 H, W               0..1. Training data holds 1, or 0 where the answer is unknown and must not count
    shown   bool    H, W               at least one view really shows this cell. False means the answer is inferred
Made-up sheets also hold what things.py asks for; a labelled sheet gets the first two from `things.read`:
    things  things.ROW  N              the windows, doors, signs ... of the wall, and which group each belongs to
    of      int16   H, W               the thing each cell is of, -1 for the cell layer
    hides   uint8   V, H, W            what a view shows where a cell should be: front.HIDES, 0 the cell itself
`out` and `colour` of `not the building` mean nothing. An `opening` has the depth of the first thing behind it, glass the
colour of what is close behind it (a blind, a curtain), else dark.

    sheets.py FILE.npz ...             # checks files against this page
"""
import pathlib
import sys

import numpy as np

PX = 8          # pixels a cell: 1.25 cm. A panorama 10 m away holds about 0.8 cm a pixel
KINDS = ['unknown', 'wall', 'trim', 'glass', 'frame', 'door', 'opening', 'awning', 'sign', 'metalwork', 'shutter', 'not the building']
# trim: casings, sills, cornices, bands, brackets, panels that stand off the wall. frame: sashes, bars and mullions in
# or round glass. door: a solid leaf; its lights are glass. opening: nothing there, as in an entry or an open gate.
# awning: cloth or a fixed canopy. sign: a board or letters. metalwork: fire escapes, railings, grilles, gates.
# shutter: garage doors and roll-down shutters. not the building: sky over the parapet, the house next door.
READ, ANSWER = ('rgb', 'seen', 'ray', 'relief', 'turn'), ('kind', 'out', 'colour', 'sure', 'shown')


def load(path):
    """A sheet from disk, its pictures opened."""
    with np.load(path) as f:
        s = dict(f)
    if 'jpg0' in s:
        import cv2
        s['rgb'] = np.stack([cv2.imdecode(s.pop(f'jpg{v}'), 1)[..., ::-1] for v in range(sum(k.startswith('jpg') for k in s))])
    return s


def save(path, s):
    import cv2
    how = [cv2.IMWRITE_JPEG_QUALITY, 95, cv2.IMWRITE_JPEG_SAMPLING_FACTOR, cv2.IMWRITE_JPEG_SAMPLING_FACTOR_444]
    jpg = {f'jpg{v}': cv2.imencode('.jpg', np.ascontiguousarray(p[..., ::-1]), how)[1] for v, p in enumerate(s.get('rgb', ()))}
    np.savez_compressed(path, **{k: q for k, q in s.items() if k != 'rgb'}, **jpg)


def wrong(s, read=True, answer=True):
    """What breaks the contract, as a list of sentences. Empty when the sheet is good."""
    out = [f'no {k}' for k in (READ if read else ()) + (ANSWER if answer else ()) if k not in s]
    if out:
        return out
    h, w = s['kind'].shape if answer else s['relief'].shape
    v = len(s['rgb']) if read else 0
    want = {'rgb': ('uint8', (v, h * PX, w * PX, 3)), 'seen': ('bool', (v, h * PX, w * PX)), 'ray': ('float16', (v, h, w, 3)),
            'relief': ('float16', (h, w)), 'turn': ('int16', (w,)), 'kind': ('uint8', (h, w)), 'out': ('int8', (h, w)),
            'colour': ('float16', (h, w, 3)), 'sure': ('float16', (h, w)), 'shown': ('bool', (h, w))}
    for k in (READ if read else ()) + (ANSWER if answer else ()):
        if (str(s[k].dtype), s[k].shape) != want[k]:
            out.append(f'{k} is {s[k].dtype} {s[k].shape}, not {want[k][0]} {want[k][1]}')
    if out:
        return out
    if read:
        long = np.linalg.norm(s['ray'].astype(float), axis=-1)
        if v and not np.allclose(long[np.isfinite(long)], 1, atol=.02):
            out.append('a ray is not a unit direction')
        if v and not s['seen'].any():
            out.append('no view sees the wall')
    if answer:
        if s['kind'].max() >= len(KINDS):
            out.append('a kind nobody named')
        if not (np.isfinite(s['colour']).all() and s['colour'].min() >= 0 and s['colour'].max() <= 1):
            out.append('a colour outside 0..1')
        if ((s['sure'] > 0) & (s['kind'] == 0)).any():
            out.append('sure of an unknown kind')
    return out


def beside(on):
    """The cells that are on, and the eight round each."""
    p = np.pad(on, 1)
    return np.any([p[1 + i:p.shape[0] - 1 + i, 1 + j:p.shape[1] - 1 + j] for i in (-1, 0, 1) for j in (-1, 0, 1)], axis=0)


def oklab(rgb):
    """Linear RGB as OKLab, where a distance means about the same to the eye everywhere: .02 is just seen side by side."""
    lms = np.asarray(rgb, float) @ np.array([[.4122214708, .5363325363, .0514459929], [.2119034982, .6806995451, .1073969566], [.0883024619, .2817188376, .6299787005]]).T
    return np.cbrt(lms) @ np.array([[.2104542553, .7936177850, -.0040720468], [1.9779984951, -2.4285922050, .4505937099], [.0259040371, .7827717662, -.8086757660]]).T


def tidy(kind, colour=None):
    """What a person sees at once and `agree` forgives, measured without knowing the truth. `holes`: square metres said to be
    `not the building` with building above and below in the same column. `corners`: how many times the outline of the
    glass turns, for each four that a plain pane needs. With `colour`, `speckle`: of all pairs of neighbouring cells of one
    kind, the share whose colours can be told apart. A part painted in one colour has none inside it."""
    off = kind == KINDS.index('not the building')
    on = ~off & (kind > 0)
    holes = off & np.logical_or.accumulate(on, 0) & np.logical_or.accumulate(on[::-1], 0)[::-1]
    g = np.pad(kind == KINDS.index('glass'), 1).astype(np.uint8)
    import cv2
    panes = cv2.connectedComponents(g, connectivity=4)[0] - 1
    four = g[1:, 1:] + g[1:, :-1] + g[:-1, 1:] + g[:-1, :-1]
    got = {'holes': round(float(holes.sum()) / 100, 2), 'corners': round(float((four % 2).sum()) / 4 / panes, 2) if panes else None}
    if colour is not None:
        lab, differ, pairs = oklab(colour), 0, 0
        for a, b in ((np.s_[1:], np.s_[:-1]), (np.s_[:, 1:], np.s_[:, :-1])):
            same = (kind[a] == kind[b]) & on[a]
            differ += (np.linalg.norm(lab[a] - lab[b], axis=-1) > .02)[same].sum()
            pairs += same.sum()
        got['speckle'] = round(float(differ / max(pairs, 1)), 3)
    return got


def patchiness(kind, out, colour, same=.03, cover=.95):
    """Paints a wall needs, per 100 m2 of its wall and trim. A paint is a colour (OKLab, lightness counting half) that the touching
    shapes of one kind share within `same`; the paints counted are the fewest that cover `cover` of the area. A front that is one wall
    painted in patches of near colours (shade, a tree's green, a lamp's glow) has many, a plainly painted one has two or three."""
    import shapes
    s = {'kind': kind, 'out': out, 'colour': colour}
    o, m = shapes.pieces(s)
    size, first = np.bincount(o.ravel(), minlength=m), np.unique(o, return_index=True)[1]
    k, lab = kind.ravel()[first], oklab(np.asarray(colour).reshape(-1, 3)[first])
    paints = area = 0
    for name in ('wall', 'trim'):
        use = k == KINDS.index(name)
        if use.any():
            a = np.bincount(shapes.alike(lab[use], k[use], size[use], same), size[use].astype(float))
            a = np.sort(a[a > 0])[::-1]
            area += a.sum()
            paints += int(np.searchsorted(np.cumsum(a), cover * a.sum()) + 1)
    return round(paints / max(area / 100, 1e-9) * 100, 2) if area else 0.


def lines(s):
    """Where a person sees a line between two cells, one above the other and side by side: another kind, another depth, or
    plainly another colour."""
    lab, off, got = oklab(s['colour']), np.isin(s['kind'], (0, KINDS.index('not the building'))), []
    for a, b in ((np.s_[:-1], np.s_[1:]), (np.s_[:, :-1], np.s_[:, 1:])):
        differ = (s['out'][a] != s['out'][b]) | (np.linalg.norm(lab[a] - lab[b], axis=-1) > .05)
        got.append((s['kind'][a] != s['kind'][b]) | differ & ~(off[a] & off[b]))
    return got


def drawn(mine, truth):
    """How well the lines of an answer are the lines of the truth, where it is known: F1. A line may lie one cell off, but not
    run the other way: the steps of a ragged edge, blotches and speckle are lines that are not there, a lost divider is one
    that is missing."""
    known, hit, all_ = truth['sure'] > 0, np.zeros(2), np.zeros(2)
    for axis, m, t in zip((0, 1), lines(mine), lines(truth)):
        on = known[:-1] & known[1:] if axis == 0 else known[:, :-1] & known[:, 1:]
        for i, (x, y) in enumerate(((m, t), (t, m))):
            y = np.pad(y, 1)
            near = y[1:-1, 1:-1] | (y[:-2, 1:-1] | y[2:, 1:-1] if axis == 0 else y[1:-1, :-2] | y[1:-1, 2:])
            hit[i] += (x & on & near).sum()
            all_[i] += (x & on).sum()
    right, whole = hit / np.maximum(all_, 1)
    return round(float(2 * right * whole / max(right + whole, 1e-9)), 3)


def parts(mine, truth):
    """What is lost of a wall's parts, counted: `agree` weighs cells, and a divider or a sign is a few of them. A part is the
    touching cells of one kind that are known. `panes`: the panes of the truth, how many of them are `missed` (less than half glass in the
    answer) and how many dividers are `joined` over, so that two panes became one. `signs` and `ways` (doors and openings):
    how many, and how many are lost (less than half of it has that kind in it or next to it). `false`: parts of the answer,
    walls aside, of which less than half lies in or next to the same kind."""
    import cv2
    on = truth['sure'] > 0
    a, b = (np.where(on, s['kind'], 0).astype(np.uint8) for s in (mine, truth))

    def pieces(k, name):
        n, of = cv2.connectedComponents((k == KINDS.index(name)).astype(np.uint8), connectivity=4)
        return [np.nonzero(of == i) for i in range(1, n)], of

    panes, of = pieces(b, 'glass')[0], pieces(a, 'glass')[1]
    home = [np.bincount(of[p]) for p in panes]
    found = [int(h[1:].argmax()) + 1 for h in home if 2 * h[1:].sum() >= h.sum()]
    got = {'panes': len(panes), 'missed': len(panes) - len(found), 'joined': len(found) - len(set(found))}
    near = {n: beside(a == KINDS.index(n)) for n in ('sign', 'door', 'opening')}
    for name, held in (('signs', ('sign',)), ('ways', ('door', 'opening'))):
        lost = [near[n][p].mean() < .5 for n in held for p in pieces(b, n)[0]]
        got |= {name: len(lost), f'{name} lost': int(sum(lost))}
    got['false'] = sum(int(beside(b == KINDS.index(n))[p].mean() < .5) for n in KINDS[2:-1] for p in pieces(a, n)[0] if len(p[0]) > 1)
    return got


def agree(mine, truth, shown=True):
    """How an answer compares with a known one, over the cells that are known (and, with `shown`, really seen).

    `found` forgives a line that is one cell off: for each kind, how much of the truth has the same kind in or next to
    it in the answer, and the other way round, as one number (F1). A kind only one of them has counts as 0. Two careful readers of one wall share only .22 of
    their window frames cell for cell, so `overlap` of a thin thing says little about who is right. `relief` is the depth of only those cells that one or the
    other puts more than a cell off the wall line: most of a wall is on it, so a blank wall gets `depth` nearly right."""
    on = (truth['sure'] > 0) & (truth['shown'] if shown else True)
    a, b = mine['kind'][on], truth['kind'][on]
    each = {}
    for k, name in enumerate(KINDS):
        both, either = ((a == k) & (b == k)).sum(), ((a == k) | (b == k)).sum()
        if (b == k).any():
            each[name] = round(float(both / either), 3)
    found = {}
    for name in KINDS[1:]:
        m, t = mine['kind'] == KINDS.index(name), truth['kind'] == KINDS.index(name)
        if not (m & on).any() and not (t & on).any():
            continue
        # weighed as F1: the share of mine that is true, and of the truth that is mine
        right, whole = (m & on & beside(t)).sum() / max((m & on).sum(), 1), (t & on & beside(m)).sum() / max((t & on).sum(), 1)
        found[name] = round(float(2 * right * whole / (right + whole)), 3) if right + whole else 0.
    off = np.abs(mine['out'][on].astype(int) - truth['out'][on])
    deep = np.maximum(np.abs(mine['out'][on].astype(int)), np.abs(truth['out'][on])) > 1      # either says it is off the line
    c = np.abs(mine['colour'][on].astype(float) ** (1 / 2.2) - truth['colour'][on].astype(float) ** (1 / 2.2)).mean(-1)
    return {'cells': int(on.sum()), 'same kind': round(float((a == b).mean()), 3), 'overlap': each,
            'mean overlap': round(float(np.mean(list(each.values()))), 3), 'found': found,
            'mean found': round(float(np.mean(list(found.values()))), 3), 'depth within a cell': round(float((off <= 1).mean()), 3),
            'relief within a cell': round(float((off[deep] <= 1).mean()), 3) if deep.any() else None,
            'colour off': round(float(np.median(c)), 3)}


if __name__ == '__main__':
    bad = 0
    for p in sys.argv[1:]:
        s = load(p)
        faults = wrong(s, read='rgb' in s, answer='kind' in s)
        bad += bool(faults)
        print(pathlib.Path(p).stem, '; '.join(faults) or 'good')
    sys.exit(bool(bad))
