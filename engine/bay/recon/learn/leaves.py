"""Close the back of an entry that the answer left open: a door made by build.door, marked guessed.

The net answers many entries with `opening`, which has no cell at the leaf, so the street showed a black hole. Every
surveyed approach gets one whole leaf on its own plane, as wide as the recess is open there; where joinery already fills
the way it keeps its cells and only the slots round it are filled. Painted or glazed comes from the net's cells at that
entry, then the photographs at that depth (`behind`), then the sort of entry. A leaf does not run on past a street
corner. Nothing here reads a photograph but `behind`."""
import json

import numpy as np

import answer_cells as ac
import build
import cells
import pavement
from sheets import KINDS, PX
import world

OPEN = {    # ways through that the photographs plainly show: no leaf
    'E03-0': 'an open garage, motorcycles and a ceiling lamp inside',
    'E04-0': 'an open garage beside the front stairs',
}
ROWS, REACH = 48, 12            # `behind`: rows from the foot, columns either side of the approach's middle three metres
WIDE, DOOR_WIDE = 30, 16        # cells: how much of a recess is closed, and the widest pair of leaves in it
HIGH, TALL = 21, 28             # cells over the pavement: the least head, the highest
SHALLOW = 4                     # cells: a leaf this deep or less is in the wall, and no corner bounds it
LEAST = 4                       # cells: the narrowest way a leaf is asked for
DOOR, SILL = 19, 2              # cells: the leaf the check asks for, and the step that may stand before its foot
LIGHTER = .06                   # OKLab lightness by which joinery stands out from the lining (a charcoal door is .09 over it)
JOINERY = ac.MATERIAL['door'], ac.MATERIAL['glass'], ac.MATERIAL['shutter']


def floor(front, approaches, dist, overlay, sea_cells):
    """The front's columns round its approaches, and the first free row over the pavement in each (survey rows)."""
    mass = next(m for m in front['masses'] if not m.get('slab'))
    f = build.Front(mass['front'], front['origin'], front['along'], max(2.5, -.1 * approaches[:, 2].min() + 1.))
    col = cells.index(f.along)
    near = np.zeros(len(col), bool)
    for left, right, depth in approaches:
        start, stop = window(left, right)
        near |= (col >= start - WIDE) & (col < stop + WIDE) & (f.d < 0) & (f.d >= depth / 10 - .45)
    free = np.zeros(len(col), int)
    free[near] = pavement.probe(dist, f.xz[near], overlay)[:, 1] + sea_cells
    return f, free


def faced(f, left, right):
    """The face an approach stands on, and every column of `f` seen from that face's line, as build.door measures a door:
    (face, column of the sheet, metres out of the line). Near a corner the nearest face of a column is another one."""
    col = cells.index(f.along)
    face = int(np.bincount(f.face[(col >= left) & (col < right) & (f.d < 0)], minlength=1).argmax())
    u, v = f.p[face], f.p[face + 1]
    t = (v - u) / np.linalg.norm(v - u)
    at = (f.xz + .5) / 10 - u
    return face, cells.index(at @ t + f.start[face]), at @ np.array([-t[1], t[0]])


def window(left, right):
    """The columns `behind` holds for one approach."""
    start = (left + right) // 2 - REACH - 3
    return start, start + 2 * REACH + 6


def corners(front):
    """The faces of a front that meet at a street corner: [(return, the face it turns from)]. A front's line starts and ends
    with a return; where no neighbouring front begins at that end, the return is on a street and not a party wall."""
    folder = world.ROOT / 'fronts'

    def ends(f):
        _, along, out = pavement.frame(f)
        line = next(m for m in f['masses'] if not m.get('slab'))['front']
        return [np.asarray(f['origin']) + along * line[i][0] + out * line[i][1] for i in (1, -2)], len(line) - 1

    mine, faces = ends(front)
    if faces < 3:       # a flat wall has no returns
        return []
    others = [p for row in json.loads((folder / 'index.json').read_text())['fronts'] if row['id'] != front['id']
              for p in ends(json.loads((folder / row['file']).read_text()))[0]]
    free = [all(np.linalg.norm(p - q) > 1.5 for q in others) for p in mine]
    return [pair for pair, ok in zip([(0, 1), (faces - 1, faces - 2)], free) if ok]


def fit(f, face, depth, turns):
    """The columns of a face's sheet on which a leaf `depth` cells back stays behind the other street face of a corner.
    There the other face's recess and its post start: a leaf run on to the front line stands free on the pavement. A leaf
    no deeper than SHALLOW is within the wall itself and nothing bounds it. `turns`: corners() of the front."""
    u, v = f.p[face], f.p[face + 1]
    t = (v - u) / np.linalg.norm(v - u)
    columns = np.arange(int(np.ceil(f.start[face] * 10 - .5)), int(np.floor(f.start[face + 1] * 10 + .5)))
    at = u + np.outer((columns + .5) / 10 - f.start[face], t) + np.array([-t[1], t[0]]) * depth / 10
    keep = np.ones(len(columns), bool)
    for k in {k for pair in turns if face in pair for k in pair} - {face} if -depth > SHALLOW else ():
        a, b = f.p[k], f.p[k + 1]
        length = np.linalg.norm(b - a)
        e = (b - a) / length
        along, out = (at - a) @ e, (at - a) @ np.array([-e[1], e[0]])
        keep &= ~((out > depth / 10 + .05) & (along > -1.5) & (along < length + 1.5))
    columns = columns[keep]
    return (int(columns.min()), int(columns.max()) + 1) if len(columns) else (0, 0)


def sort_of(answer, ground, left, right, depth):
    """Painted or glazed, from what stands at this entry: (painted, the leaf's colour or None, what said so).
    The net's own cells first, then the photographs, then the commoner sort of that kind of entry: a shop's door, between
    panes, is glazed; a house's is painted."""
    h, w = answer['kind'].shape
    rows = np.s_[max(h - ground - DOOR, 0):max(h - ground, 0)]
    near = abs(answer['out'][rows, left:right].astype(int) - depth) <= 4
    door = (answer['kind'][rows, left:right] == KINDS.index('door')) & near
    glass = (answer['kind'][rows, left:right] == KINDS.index('glass')) & near
    if door.size and door.mean() >= .25 and door.sum() > glass.sum():
        return True, np.median(answer['colour'][rows, left:right][door].astype(float), axis=0), "the net's door"
    start, _ = window(left, right)
    seen = answer['behind'][max(ground + 3, 0):ground + 19, max(left - start, 0):max(right - start, 0)] if 'behind' in answer else np.zeros((0, 3))
    seen = seen.reshape(-1, 3)
    seen = seen[np.isfinite(seen).all(1)]
    colour = np.median(seen, axis=0) if len(seen) >= 20 else None
    if glass.size and glass.mean() >= .25:
        return False, colour, "the net's glass"
    if colour is not None:
        lab = ac.oklab(colour)
        if lab[0] > .45 or np.hypot(*lab[1:]) > .07:
            return True, colour, 'the photographs'
    window_rows = np.s_[max(h - ground - 24, 0):max(h - ground - 8, 0)]      # over a shop window's bulkhead
    beside = (answer['kind'][window_rows, max(left - 25, 0):left], answer['kind'][window_rows, right:min(right + 25, w)])
    if any(q.size and (q == KINDS.index('glass')).mean() >= .25 for q in beside):
        return False, colour, 'guessed: a shop entry'
    return True, colour, 'guessed: a house entry'


def behind(sheet, hide, approaches):
    """For each approach the median colour (linear) the clear views show at its depth, NaN where none sees."""
    h, w = sheet['ray'].shape[1:3]
    out = np.full((len(approaches), ROWS, 2 * REACH + 6, 3), np.nan, np.float32)
    for n, (left, right, depth) in enumerate(np.asarray(approaches).tolist()):
        start, stop = window(left, right)
        r, c = np.indices((min(ROWS, h), stop - start))
        y, x = h - 1 - r, c + start
        on = (x >= 0) & (x < w)
        r, c, y, x = r[on], c[on], y[on], x[on]
        samples = []
        for rgb, seen, mask, rays in zip(sheet['rgb'], sheet['seen'], hide, sheet['ray']):
            du, dv, forward = rays[y, x].astype(float).T
            good = np.isfinite(forward) & (forward > .3)
            safe = np.where(good, forward, 1)
            u = np.rint((x + .5 - depth * np.where(good, du, 0) / safe) * PX - .5).astype(int)
            v = np.rint((y + .5 + depth * np.where(good, dv, 0) / safe) * PX - .5).astype(int)
            good &= (u >= 0) & (u < w * PX) & (v >= 0) & (v < h * PX)
            u, v = u.clip(0, w * PX - 1), v.clip(0, h * PX - 1)
            good &= seen[v, u] & ~mask[v, u]
            samples.append(np.where(good[:, None], (rgb[v, u] / 255.) ** 2.2, np.nan))
        samples = np.stack(samples)
        some = np.isfinite(samples[..., 0]).any(0)
        out[n, r[some], c[some]] = np.nanmedian(samples[:, some], axis=0)
    return out


def tint(rgb, paints):
    """The frame material in the tint the game draws nearest to `rgb`, under the front's own paint table."""
    drawn = ac.DRAWN[ac.MATERIAL['frame']].copy()
    for t, code in paints:
        drawn[t] = ac.oklab((np.array([code >> s & 1023 for s in (0, 10, 20)]) / 1023) ** 2)
    far = ac.apart(ac.oklab(np.asarray(rgb, float)), drawn)
    far[[0, ac.LINING]] = np.inf
    return ac.MATERIAL['frame'] | int(far.argmin()) << 8


def lit(rgb, least):
    """The same hue at no less than OKLab lightness `least`."""
    rgb = np.clip(np.asarray(rgb, float), 1e-4, 1)
    light = float(ac.oklab(rgb)[0])
    return np.clip(rgb * max(1, least / light) ** 3, 0, 1)


def frame_paint(answer, rows, cols, depth):
    """The colour round the opening: of its frames, else its trim, else its wall."""
    h = len(answer['kind'])
    cut = np.s_[max(h - rows[1] - 4, 0):h - rows[0], max(cols[0] - 4, 0):cols[1] + 4]
    kind, out = answer['kind'][cut], answer['out'][cut]
    for name in ('frame', 'trim', 'wall'):
        at = (kind == KINDS.index(name)) & (out > depth + 2)
        if at.sum() >= 8:
            return np.median(answer['colour'][cut][at].astype(float), axis=0)
    return np.array([.3, .3, .3])


def span(answer, ground, left, right, depth):
    """The columns over which the recess is open at this depth, round the approach, and no wider than WIDE."""
    h, w = answer['kind'].shape
    band = np.s_[max(h - ground - HIGH, 0):max(h - ground, 0)]
    kind, out = answer['kind'][band], answer['out'][band]
    same = (np.isin(kind, (KINDS.index('opening'), KINDS.index('door'))) & (abs(out.astype(int) - depth) <= 3)).mean(0) >= .7 if len(kind) else np.zeros(w, bool)
    a, b = left, right
    while b - a < WIDE:
        more = [(a > 0 and same[a - 1], -1), (b < w and same[b], 1)]
        if not any(ok for ok, _ in more):
            break
        a -= bool(more[0][0])
        b += bool(more[1][0] and b - a < WIDE)
    return a, b


def head(answer, ground, left, right, depth, ceiling):
    """The head of the opening in cells from the foot of the sheet."""
    h = len(answer['kind'])
    recess = np.isin(answer['kind'][:, left:right], [KINDS.index(k) for k in ('opening', 'door', 'glass', 'frame')])
    recess = (recess & (answer['out'][:, left:right] <= -3)).mean(1) >= .5
    top = ground + HIGH
    while top < min(ground + TALL, h) and recess[h - 1 - top]:
        top += 1
    return max(min(top, ceiling), ground + HIGH)


def leaves(a, b, left, right):
    """Cut a recess into the door and the fixed lights beside it: [(from, to, door)]."""
    if b - a <= DOOR_WIDE + 3:
        return [(a, b, True)]
    start = int(np.clip((left + right - DOOR_WIDE) // 2, a, b - DOOR_WIDE))
    if start - a < 4:
        start = a
    stop = b if b - start - DOOR_WIDE < 4 else start + DOOR_WIDE
    return [p for p in ((a, start, False), (start, stop, True), (stop, b, False)) if p[1] > p[0]]


def draw(f, face, piece, depth, y0, top, ground, colours, solid):
    """build.door's cells for one piece, the leaf plane only: {(x, y, z): kind}."""
    a, b, door = piece
    tall = door and top - ground > HIGH + 2
    y1 = ground + HIGH + 1 if tall else top
    mark = dict(face=face, a=[a / 10 - f.start[face], b / 10 - f.start[face]], deep=-depth / 10, inset=True,
                fill='solid' if door and solid else 'glass', leaves=2 if door and b - a >= 15 else 1, leaf='leaf')
    if mark['fill'] == 'glass':
        mark['panel'] = (ground - y0 + 4) / 10
    if door:
        mark['handle'] = 'bar' if b - a < 10 else 'right'
    if tall:
        mark['transom'] = [y1 / 10, top / 10]
    drawn = {}

    def put(columns, ys, kind, why):
        for x, z in columns:
            for y in ys:
                drawn[x, y, z] = kind

    build.door(mark, f, range(y0, y1), put, colours, build.SOURCES['guessed'])
    at = {tuple(p): i for i, p in enumerate(f.xz.tolist())}
    u, v = f.p[face], f.p[face + 1]
    t = (v - u) / np.linalg.norm(v - u)
    sheet = .1 * abs(t).sum()

    def on_leaf(x, z):
        d = ((np.array([x, z]) + .5) / 10 - u) @ np.array([-t[1], t[0]])
        return (x, z) in at and depth / 10 - sheet - 1e-9 <= d < depth / 10 + 1e-9

    return {(x, y, z): kind for (x, y, z), kind in drawn.items() if kind and y0 <= y < top and on_leaf(x, z)}


def standing(world, f, d, columns, depth, y):
    """The first cell a walker meets at this height in one column of the sheet: (kind, on the leaf's plane, its cell)."""
    for i in columns:
        kind = world.get((int(f.xz[i, 0]), y, int(f.xz[i, 1])), 0)
        if kind:
            return kind, abs(d[i] - depth / 10) <= .35, (int(f.xz[i, 0]), y, int(f.xz[i, 1]))
    return 0, False, None


def spare(clear, keep):
    """The cuts [x, z, from, to] without the cells of `keep`: the air behind a pane must not take a leaf with it."""
    rows = {}
    for x, y, z in keep:
        rows.setdefault((x, z), []).append(y)
    out = []
    for x, z, low, high in clear:
        for y in sorted(y for y in rows.get((x, z), ()) if low <= y < high):
            if y > low:
                out.append([x, z, low, y])
            low = y + 1
        if low < high:
            out.append([x, z, low, high])
    return out


def lightness(kind, paints):
    """OKLab L of a cell as the game draws it: by the front's paint where its tint has one, else by the palette."""
    material, tint, table = kind & 15, kind >> 8, dict(paints)
    if material != ac.MATERIAL['glass'] and tint in table:
        return float(ac.oklab((np.array([table[tint] >> s & 1023 for s in (0, 10, 20)]) / 1023) ** 2)[0])
    return float(ac.oklab(ac.TABLE[tint])[0])


def framing(world, f, d, back, depth, free, paints, sash):
    """Paint changes to what already stands, never a cell added or taken: wall or lining met on the leaf's plane becomes joinery,
    and a leaf that would read as black gets the frame's paint on its two outer columns."""
    dark = lightness(7 | ac.LINING << 8, ()) + LIGHTER
    met = {}
    for c, order in back.items():
        if not order:
            continue
        foot = int(free[order].max())
        for y in range(foot, foot + DOOR + SILL):
            kind, on, key = standing(world, f, d, order, depth, y)
            if on:
                met[key] = c, kind
    board = [kind for _, kind in met.values() if kind & 15 == ac.MATERIAL['door']]
    black = board and np.mean([lightness(kind, paints) >= dark for kind in board]) < .15
    edge = min(back), max(back)
    return {key: sash for key, (c, kind) in met.items() if kind & 15 in (ac.MATERIAL['wall'], 7) or (black and c in edge)}


def mend(world, f, d, face, columns, own, depth, free, wooden=False):
    """Fill what still shows nothing or the lining between the step and the head of a leaf, across its opening, with the
    leaf's own nearest cell of that row. `columns`: {column of the sheet: its cells from the street in}; `own`: the
    approach's. `wooden`: fill only from the leaf's wood where it has any, which bears a load as glass does not.
    Returns the cells on the leaf's plane to set, and the head."""
    met = {c: {y: standing(world, f, d, order, depth, y)[:2] for y in range(int(free[order].max()) + SILL, int(free[order].max()) + TALL)}
           for c, order in columns.items() if order}
    leaf = {(c, y): kind for c, rows in met.items() for y, (kind, on) in rows.items() if on and kind & 15 in JOINERY}
    head = max((y + 1 for c, y in leaf if c in own), default=None)
    if head is None:
        return {}, None
    u, v = f.p[face], f.p[face + 1]
    t = (v - u) / np.linalg.norm(v - u)
    sheet = .1 * abs(t).sum()
    wood = {q: kind for q, kind in leaf.items() if wooden and kind & 15 == ac.MATERIAL['door']}
    out = {}
    for c, rows in met.items():
        for y, (kind, _) in rows.items():
            if y >= head or kind not in (0, 7 | ac.LINING << 8):
                continue
            near = min((q for q in (wood or leaf) if q[1] < head), key=lambda q: (abs(q[1] - y), abs(q[0] - c)))
            for i in columns[c]:
                if depth / 10 - sheet - 1e-9 <= d[i] < depth / 10 + 1e-9:
                    out[int(f.xz[i, 0]), y, int(f.xz[i, 1])] = (wood or leaf)[near]
    return out, head


def close(front, answer, supplied, clear, f, free, ceiling, paints, taken=(), slabs=()):
    """Add a leaf to every approach that has none. `free`: the first free row over the pavement, by column of `f`;
    `ceiling`: the row the upper floors start on; `taken`: cells of measured leaves and of the walk to them; `slabs`: columns (x, z) of those leaves. Returns the cells, the cuts and what was done, by approach."""
    xyz, kinds, sources = supplied
    mass = next(m for m in front['masses'] if not m.get('slab'))
    base = int(cells.index(mass['y'][0]))
    col = cells.index(f.along)
    edits, done, drawn = {}, {}, set()
    near = {tuple(p) for p in f.xz.tolist()}
    walked = {}
    for x, y, z in taken:
        walked[x, z] = max(y, walked.get((x, z), y))
    size = 1 << 21
    keys = np.array([x * size + z for x, z in near])
    mine = np.isin(xyz[:, 0].astype(np.int64) * size + xyz[:, 2], keys)
    world = dict(zip(map(tuple, xyz[mine].tolist()), kinds[mine].tolist()))

    surveyed = np.asarray(answer['approaches']).tolist()
    turns = corners(front)
    for n, (left, right, depth) in enumerate(surveyed):
        name = f"{front['id']}-{n}"
        if name in OPEN:
            continue
        face, col, d = faced(f, left, right)
        inside = (col >= left) & (col < right) & (d < 0) & (d >= depth / 10 - .45)
        if not inside.any():
            continue
        ground = int(np.median(free[inside])) - base
        low, high = fit(f, face, depth, turns)
        first, last = max(left, low), min(right, high)
        if last - first < LEAST:        # round a corner, behind its post: no leaf can stand here
            done[name] = dict(corner=True)
            continue
        walk = lambda c, lo: sorted(np.flatnonzero((col == c) & (d < 0) & (d >= lo)), key=lambda i: -d[i])
        back = {c: walk(c, depth / 10 - .45) for c in range(first, last)}

        def joined(c):
            if not back[c]:
                return True
            foot = int(free[back[c]].max())
            met = [standing(world, f, d, back[c], depth, y) for y in range(foot, foot + DOOR)]
            return all(on and kind & 15 in JOINERY for kind, on, _ in met)

        sash = tint(lit(frame_paint(answer, (ground, ground + HIGH), (left, right), depth), .5), paints)

        def open_front(columns, ys, kinds):
            """Take away what stands between the street and the leaf's plane in front of it: the dark lining, and for a
            new leaf the pieces of joinery it replaces."""
            for c in columns:
                for i in np.flatnonzero((col == c) & (d < 0) & (d >= depth / 10)):
                    x, z = int(f.xz[i, 0]), int(f.xz[i, 1])
                    for y in ys(i):
                        kind = world.get((x, y, z), 0)
                        # the lining right out to the face; a frame at the mouth is the recess's own
                        if kind and kinds(kind) and (d[i] < -.15 or kind & 15 == 7) and (x, y, z) not in taken:
                            edits[x, y, z] = world[x, y, z] = 0

        lining = lambda kind: kind == 7 | ac.LINING << 8
        a, b = span(answer, ground, first, last, depth)
        a, b = max(a, low), min(b, high)

        def whole(sheet_world):
            """Close what the opening still shows round or inside its leaf, and open the way to it."""
            columns = {c: walk(c, depth / 10 - .45) for c in range(a, b)}
            fix, head = mend(sheet_world, f, d, face, columns, back, depth, free)
            # nor in the walk to a measured leaf, which is cleared higher than `taken` reaches
            fix = {(x, y, z): kind for (x, y, z), kind in fix.items() if y > walked.get((x, z), y - 3) + 2}
            world.update(fix)
            edits.update(fix)
            drawn.update(fix)
            if head is not None:
                open_front(range(a, b), lambda i: range(int(free[i]), head), lining)

        if 'leaf_set' in answer and answer['leaf_set'][n]:      # set by hand: entrance.py
            # Its cells stay. What the build keeps across it for load keeps its place and takes the paint of its wood.
            columns = {c: walk(c, depth / 10 - .45) for c in range(a, b)}
            fix, _ = mend(world, f, d, face, columns, back, depth, free, wooden=True)    # while the lining is still lining
            painted = framing(world, f, d, back, depth, free, paints, sash)
            world.update(painted)
            edits |= painted
            for key, kind in fix.items():
                if world.get(key):
                    edits[key] = world[key] = world[key] & 15 | kind & ~15
            continue
        if all(joined(c) for c in back):     # what stands there fills the way: it keeps its own cells
            edits |= framing(world, f, d, back, depth, free, paints, sash)
            world.update({key: kind for key, kind in edits.items() if key in world})
            whole(world)
            continue
        # The head stands over the highest pavement under the entry, so that no column of a slope is left short.
        top = head(answer, int(free[inside].max()) - base, first, last, depth, ceiling - base)
        span_at = (col >= a) & (col < b) & (d < 0) & (d >= depth / 10 - .45)
        y0, lowest = base + ground, int(free[span_at].min()) if span_at.any() else base + ground
        y0, top = min(y0, lowest) - 1, base + top

        solid, shown, why = sort_of(answer, ground, first, last, depth)
        if 'leaf_paint' in answer and np.isfinite(answer['leaf_paint'][n]).all():      # set by hand: entrance.py
            shown = answer['leaf_paint'][n].astype(float)
        frame = lit(frame_paint(answer, (ground, top - base), (a, b), depth), .5)
        leaf = lit(shown if shown is not None else frame * .35, .38)
        if not solid and abs(float(ac.oklab(leaf)[0] - ac.oklab(frame)[0])) < .15:
            leaf = lit(frame, .5) * .35 if ac.oklab(frame)[0] > .65 else lit(leaf, float(ac.oklab(frame)[0]) + .18)
        sash = tint(frame, paints)
        colours = dict(sash=sash, wall=sash, leaf=tint(leaf, paints), glass=ac.MATERIAL['glass'] | 242 << 8,
                       handle=tint([.6, .45, .15], paints))
        new = {}
        for piece in leaves(a, b, first, last):     # one whole leaf: parts of an old one are drawn over, never patched
            new |= draw(f, face, piece, depth, y0, top, base + ground, colours, solid)
        open_front(range(a, b), lambda i: range(max(int(free[i]), y0), top), lambda kind: lining(kind) or kind & 15 in (*JOINERY, ac.MATERIAL['frame']))

        # The way in is clear up to the head of a person's door, as pavement.seat clears it before a measured one.
        for i in np.flatnonzero((col >= a) & (col < b) & (d < 0) & (d >= depth / 10)):
            x, z, y = int(f.xz[i, 0]), int(f.xz[i, 1]), int(free[i])
            if (x, z) in slabs:
                continue
            upto = min(y + 20, top)
            clear.append([x, z, y, upto])
            for up in range(y, upto):
                if world.get((x, up, z)):
                    edits[x, up, z] = world[x, up, z] = 0
        new = {key: kind for key, kind in new.items() if key not in taken}
        world.update(new)
        edits |= new
        drawn |= new.keys()
        painted = framing(world, f, d, back, depth, free, paints, sash)
        world.update(painted)
        edits |= painted
        whole(world)
        done[name] = dict(columns=[a, b], rows=[y0 - base, top - base], solid=solid, by=why, filled=len(new))

    if not edits:
        return supplied, clear, done
    xyz, kinds, sources = xyz.copy(), kinds.copy(), sources.copy()
    left = dict(edits)
    for i in np.flatnonzero(mine):
        key = tuple(xyz[i].tolist())
        if key in left:
            kinds[i], sources[i] = left.pop(key), build.SOURCES['guessed']
    left = {key: kind for key, kind in left.items() if kind}
    if left:
        xyz = np.vstack([xyz, np.array(list(left), np.int32)])
        kinds = np.r_[kinds, np.array(list(left.values()), np.int32)]
        sources = np.r_[sources, np.full(len(left), build.SOURCES['guessed'], np.uint8)]
    return (xyz, kinds, sources), spare(clear, drawn), done
