"""Fold 10 cm answer sheets onto a surveyed front. No marks or object detection.

Read the sheet at each world cell centre, rather than rounding projected pixels
(which skip cells on diagonals). build.Front assigns corners to the closest face.
Distances are signed outwards. A surface at out=0 ends at the wall line.
"""
import pathlib
import sys

import numpy as np
from scipy.optimize import linear_sum_assignment
from scipy.ndimage import distance_transform_edt, label, minimum_filter

HERE = pathlib.Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent), str(HERE.parent.parent)]
import bake  # noqa: E402
import build  # noqa: E402
import cells  # noqa: E402
import metal  # noqa: E402
from sheets import KINDS  # noqa: E402

K = {name: i for i, name in enumerate(KINDS)}
MATERIAL = dict(wall=9, trim=9, glass=11, frame=10, door=10, opening=0, awning=10, sign=10, metalwork=12, shutter=12)
SRGB = bake.palette()
TABLE = SRGB ** 2.2  # the game palette transfer curve
GUESSED = build.SOURCES['guessed']


def oklab(rgb):
    """Linear sRGB to OKLab, https://bottosson.github.io/posts/oklab/."""
    lms = rgb @ np.array([[.4122214708, .5363325363, .0514459929],
                          [.2119034982, .6806995451, .1073969566],
                          [.0883024619, .2817188376, .6299787005]]).T
    return np.cbrt(lms) @ np.array([[.2104542553, .7936177850, -.0040720468],
                                  [1.9779984951, -2.4285922050, .4505937099],
                                  [.0259040371, .7827717662, -.8086757660]]).T


# The game lifts two pale tones on plaster by day (style.ts STYLE_C_WALL_LIFT), so a wall is not drawn in its palette colour.
LIFT = np.where((np.arange(256) >= 16) & np.isin((np.arange(256) - 16) % 10, [2, 3]), (.93 / .8) ** 2.2, 1.)
DRAWN = {material: oklab(TABLE * (LIFT[:, None] if material == MATERIAL['wall'] else 1)) for material in set(MATERIAL.values())}
LIGHT, HUE = .5, 2.  # what a step of lightness or of hue counts beside one of chroma


def apart(a, b):
    """Distance in OKLab in which a turn of hue counts for more and lightness for less. A grey has no hue to keep."""
    d, ca, cb = a - b, np.hypot(a[..., 1], a[..., 2]), np.hypot(b[..., 1], b[..., 2])
    turn = np.maximum(d[..., 1] ** 2 + d[..., 2] ** 2 - (ca - cb) ** 2, 0)
    return np.sqrt((LIGHT * d[..., 0]) ** 2 + (ca - cb) ** 2 + HUE ** 2 * turn)


def nearest(material, rgb):
    """The tint whose drawn colour is nearest for each linear RGB. Tint zero selects the material's own colour: it is not black."""
    if not len(rgb):
        return np.zeros(0, np.int32)
    paints, back = np.unique(rgb, axis=0, return_inverse=True)
    lab = oklab(paints)
    # an exact palette colour keeps its own tint, lifted or not
    own = np.linalg.norm(lab[:, None] - oklab(TABLE[1:]), axis=-1)
    tint = np.where(own.min(1) < 1e-6, own.argmin(1), apart(lab[:, None], DRAWN[material][None, 1:]).argmin(1))
    return 1 + tint[back.ravel()].astype(np.int32)


NEAR = .0025        # OKLab: paints closer than this share an entry
LINING = 14         # what the fold and the baker paint dark rooms with: never a front's own


def code(rgb):
    """A paint as the pack holds it: the square root of each linear channel in ten bits, red lowest."""
    return (np.rint(np.sqrt(np.clip(rgb, 0, 1)) * 1023).astype(np.int64) << np.array([0, 10, 20])).sum(-1)


class Own:
    """A front's own paints. Each gets a tint to itself, near it and of its hue, so that the tint can name the exact paint.

    Glass stays out: the game reads what a pane is from its tint. `table`: rows of tint and `code`."""

    def __init__(self, sheets):
        rows = [np.zeros((0, 4))]
        for sheet in sheets:
            material = np.array([MATERIAL.get(name, 0) for name in KINDS])[sheet['kind']]
            use = (material != 0) & (material != MATERIAL['glass'])
            rows.append(np.c_[material[use] == MATERIAL['wall'], sheet['colour'][use].astype(float)])
            if 'gates' in sheet:
                gate = sheet['gates']
                bars = gate['colour'][gate['bar']].astype(float)
                rows.append(np.c_[np.zeros(len(bars)), bars])
            if 'iron' in sheet:
                # One colour names an entire escape. Give it the same say in
                # the fallback tints as a strip of that length on the wall.
                bars = sheet['bars']
                length = np.linalg.norm(bars[:, :3] - bars[:, 3:6], axis=1).sum()
                rows.append(np.tile(np.r_[0, sheet['iron'].astype(float)], (max(1, round(length / metal.CELL)), 1)))
            if 'blades' in sheet:       # signs square to the wall: (..., the board's linear paint)
                rows.append(np.c_[np.zeros(len(sheet['blades'])), sheet['blades'][:, 5:].astype(float)])
        rows, count = np.unique(np.concatenate(rows), axis=0, return_counts=True)
        lab, lead, self.of = oklab(rows[:, 1:]), [], {}
        owner = np.zeros(len(rows), int)
        for n in np.argsort(-count, kind='stable'):
            same = [m for m in lead if rows[m, 0] == rows[n, 0] and np.linalg.norm(lab[m] - lab[n]) < NEAR]
            if not same:
                lead.append(n)
            owner[n] = same[0] if same else n
        area = np.bincount(owner, count, minlength=len(rows))[lead]
        if len(lead) > 250:
            raise ValueError(f'{len(lead)} paints on one front, room for 250')
        drawn = np.stack([DRAWN[MATERIAL['door']], DRAWN[MATERIAL['wall']]])
        cost = apart(lab[lead][:, None], drawn[rows[lead, 0].astype(int)]) * np.sqrt(area)[:, None]
        cost[:, [0, LINING]] = 1e6
        tint = dict(zip(lead, linear_sum_assignment(cost)[1].tolist()))
        self.of = {row.tobytes(): tint[o] for row, o in zip(rows, owner)}
        self.table = sorted([tint[n], int(code(rows[n, 1:]))] for n in lead)

    def tint(self, material, rgb):
        rows, back = np.unique(np.c_[np.full(len(rgb), material == MATERIAL['wall'], float), rgb], axis=0, return_inverse=True)
        return np.array([self.of[row.tobytes()] for row in rows], np.int32)[back.ravel()]


def packed(kind, colour, own=None):
    """Game material and nearest tint from linear RGB, for a name or an array of sheet indices. `own`: the front's table."""
    k = np.asarray(K[kind] if isinstance(kind, str) else kind)
    rgb = np.asarray(colour, float)
    if rgb.shape != k.shape + (3,) or not np.issubdtype(k.dtype, np.integer) or np.any((k < 0) | (k >= len(KINDS))):
        raise ValueError('expected sheet kinds and one RGB triple per cell')
    material = np.array([MATERIAL.get(name, 0) for name in KINDS], np.int32)[k]
    use = material != 0
    if not np.isfinite(rgb[use]).all() or np.any((rgb[use] < 0) | (rgb[use] > 1)):
        raise ValueError('expected linear RGB between 0 and 1')
    tint = np.zeros(k.shape, np.int32)
    for m in np.unique(material[use]):
        mine = rgb[material == m].reshape(-1, 3)
        tint[material == m] = nearest(m, mine) if own is None or m == MATERIAL['glass'] else own.tint(m, mine)
    return (material | (tint << 8)).astype(np.int32)[()]


def grid(m):
    length = np.linalg.norm(np.diff(m['front'], axis=0), axis=1).sum()
    lo, hi = m['y']
    return round((hi - lo) / .1), round(length / .1)


def surface(m, answer, plain, own=None):
    """Fill gaps only inside the measured outline. Never extend air into a gap."""
    h, w = grid(m)
    if h <= 0 or w <= 0:
        raise ValueError('empty sheet')
    if answer is None:
        return np.full((h, w), plain, np.int32), np.zeros((h, w)), np.ones((h, w), bool), {'plain': True}
    kind, depth, rgb = (answer[key] for key in ('kind', 'out', 'colour'))
    if kind.shape != (h, w) or depth.shape != (h, w) or rgb.shape != (h, w, 3):
        raise ValueError(f'expected a {h} by {w} sheet, got {kind.shape}, {depth.shape}, {rgb.shape}')
    if kind.dtype != np.uint8 or kind.max() >= len(KINDS) or depth.dtype != np.int8:
        raise ValueError('expected sheet kinds (uint8) and depths (int8)')
    inside = np.ones((h, w), bool)
    if 'top' in m:
        top = np.interp((np.arange(w) + .5) / 10, *np.transpose(m['top']))
        inside = m['y'][1] - (np.arange(h)[:, None] + .5) / 10 < top
    if 'foot_rows' in answer:
        # Leave the backing plain under a measured foot. A nearby pane,
        # recess or painted wall cannot supply its buried foundation.
        inside &= np.arange(h)[::-1, None] >= answer['foot_rows']
    missing = (kind == K['unknown']) | (kind == K['not the building'])
    fill = missing & inside
    stats = {name: int((fill & (kind == K[name])).sum()) for name in ('unknown', 'not the building')}
    donors = inside & ~missing & (kind != K['opening'])
    paint = packed(kind, rgb, own)
    if 'gates' in answer:
        paint[answer['gates']['lining']] = 7 | LINING << 8
    paint[missing] = plain
    depth = np.where(missing | ~inside, 0, depth).astype(float) / 10
    if donors.any() and fill.any():
        wall = donors & (kind == K['wall'])
        near = tuple(distance_transform_edt(~(wall if wall.any() else donors), return_distances=False, return_indices=True)[:, fill])
        paint[fill], depth[fill] = paint[near], depth[near]
    if 'guessed' in answer:
        guessed = answer['guessed']
        if guessed.shape != fill.shape or guessed.dtype != bool:
            raise ValueError('expected a guessed flag per cell')
        fill |= guessed & inside
    return paint, depth, fill, stats


def thin_edges(paint, depth, answer, *, bearing=False):
    # A pane or rail may turn away in depth. Add the thin riser only
    # where two adjacent samples of the same material meet.
    cross = np.array([[0, 1, 0], [1, 1, 1], [0, 1, 0]], bool)
    glass = (paint & 15) == MATERIAL['glass']
    rail = np.zeros_like(glass) if answer is None else answer['kind'] == K['metalwork']
    lower = depth.copy()
    for mask in (glass, rail):
        lower[mask] = minimum_filter(np.where(mask, depth, np.inf), footprint=cross, mode='nearest')[mask]
    # Fasten only the ends of a projecting lower edge. An uninterrupted
    # bar keeps a gap to the wall along the rest of its length.
    bottom = rail & ~np.pad(rail[1:], ((0, 1), (0, 0)))
    # A long, heavy sheet can tear its two end brackets off plaster.
    # Carry its bottom edge all the way back when fitting the structure.
    if bearing:
        return rail, lower, bottom
    inner = np.pad(bottom[:, :-1], ((0, 0), (1, 0))) & np.pad(bottom[:, 1:], ((0, 0), (0, 1)))
    return rail, lower, bottom & ~inner


def inward(f):
    # A one-cell rib crossing a diagonal can fall between two successive
    # column centres. Carry each proud sample inwards by face-neighbour
    # steps until the wall, without widening its exposed tip.
    lo = f.xz.min(0) - 1
    here = f.xz - lo
    index = np.full(here.max(0) + 2, -1)
    index[tuple(here.T)] = np.arange(len(here))
    offsets = [[1, 0], [-1, 0], [0, 1], [0, -1]]
    neighbours = here[:, None] + offsets
    near = index[neighbours[..., 0], neighbours[..., 1]]
    toward = np.where(near < 0, np.inf, f.d[near])
    step = near[np.arange(len(here)), toward.argmin(1)]
    return near, step


def join_steps(f, near, step, side, vacant, keep, kinds):
    """Connect projecting strips by face neighbours without crossing a measured cut."""
    push = np.flatnonzero(keep & (f.d >= 0) & side)
    while len(push):
        dest = step[push]
        need = (dest >= 0) & vacant[dest] & (f.d[dest] < f.d[push])
        # A mitred corner may meet a cut on the next face. Step
        # sideways around that cut if one cell reaches the wall.
        blocked = push[~need & ((dest < 0) | ~keep[dest] | (kinds[dest] == 0))]
        if len(blocked):
            around = near[blocked]
            joins = (around >= 0) & vacant[around] & (f.d[around] >= 0)
            hit = step[around]
            joins &= (hit >= 0) & side[hit] & (f.d[hit] < 0) & keep[hit]
            at = np.flatnonzero(joins.any(1))
            corner = around[at, joins[at].argmax(1)]
            kinds[corner] = (kinds[blocked[at]] & ~15) | MATERIAL['wall']
            keep[corner] = True
            vacant[corner] = False
        dest = dest[need]
        kinds[dest] = (kinds[push[need]] & ~15) | MATERIAL['wall']
        keep[dest] = True
        vacant[dest] = False
        push = dest


def join_tips(rows, depth, foot):
    """Give a piece that meets the front only along an edge a face to hold it by.

    The game holds a cell by its faces. A member one sample wide is a straight rod only on a wall along the grid: on any
    other it steps sideways as it runs in, and where its neighbours are set back (a rib between door leaves, the end of a
    guessed pier) its tip meets the next cell along an edge. `join_steps` does this for what stands proud of the wall line.
    Here it is done wherever the tip is, with the cell farthest in of those that touch both. A guessed lining takes no more
    cells to hold it: a tip of it, one column of cells, goes. `rows`: x, y, z, kind, source. `depth`: how far out each row's column is. Pieces on the
    bottom course `foot` stand on the ground."""
    at = rows[:, :3] - rows[:, :3].min(0) + 1
    shape = at.max(0) + 2
    where = np.full(shape, -1)
    where[tuple(at.T)] = np.arange(len(rows))
    full = np.zeros(shape, bool)
    full[tuple(at.T)] = rows[:, 3] != 0
    piece, n = label(full)
    if n < 2:
        return rows
    size = np.bincount(piece.ravel())
    size[0] = 0
    main = size.argmax()
    stands = np.unique(piece[tuple(at[(rows[:, 1] == foot) & (rows[:, 3] != 0)].T)])
    faces = np.array([[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]])
    held = np.zeros(n + 1, bool)
    held[stands] = held[main] = True
    held[0] = False
    out = np.full(shape[[0, 2]], np.nan)
    out[at[:, 0], at[:, 2]] = depth
    own = piece[tuple(at.T)]
    order = np.argsort(own, kind='stable')
    start = np.searchsorted(own[order], np.arange(n + 2))
    rows, more, low = rows.copy(), [], rows[:, :3].min(0) - 1
    waiting = []
    for i in np.flatnonzero(~held[1:]) + 1:
        mine = order[start[i]:start[i + 1]]
        if (rows[mine, 4] == GUESSED).all() and (rows[mine, 3] == (7 | LINING << 8)).all():
            if np.ptp(at[mine][:, [0, 2]], axis=0).any():
                continue        # a back wall or a tie: the shell holds it
            rows[mine, 3] = 0
            full[tuple(at[mine].T)] = False
        else:
            waiting.append((i, mine))
    # A rib can be a chain of such tips, each held by the one before it.
    while waiting:
        later = []
        for i, mine in waiting:
            tie = {}
            for m in mine:
                for p in at[m] + faces:
                    if not full[tuple(p)] and held[piece[tuple((p + faces).T)]].any() and np.isfinite(out[p[0], p[2]]):
                        # one tie a course: the farthest in
                        best = tie.get(p[1])
                        if best is None or out[p[0], p[2]] < best[0]:
                            tie[p[1]] = out[p[0], p[2]], tuple(p), rows[m, 3]
            if not tie:
                later.append((i, mine))
                continue
            held[i] = True
            for _, p, kind in tie.values():
                cell, body = where[p], kind & ~15 | MATERIAL['wall']
                full[p], piece[p] = True, i
                if cell >= 0:
                    rows[cell, 3:] = body, GUESSED
                else:
                    more.append([*(np.array(p) + low), body, GUESSED])
        if len(later) == len(waiting):
            break
        waiting = later
    return np.r_[rows, more] if more else rows


def fold(spec, m, answer, plain, framed, *, bearing=False, own=None):
    paint, depth, fill, stats = surface(m, answer, plain, own)
    gate = answer.get('gates') if answer is not None else None
    if gate is not None:
        bars = gate['bar']
        steel = np.zeros_like(paint)
        steel[bars] = packed(np.full(bars.sum(), K['metalwork']), gate['colour'][bars], own)
    backing = None
    if bearing and answer is not None and 'display' in answer:
        import displays
        backing = displays.backing(answer['display'], paint, answer['kind'])
    # Behind the nearer sample close the step down to the farther one,
    # including across a turn or a column missed by a diagonal.
    back = minimum_filter(depth, size=3, mode='nearest')
    rail, lower, foot = thin_edges(paint, depth, answer, bearing=bearing)
    if bearing:
        # Where a pane stands proud of its jamb, run the glazing back
        # to it across at most the thickness of the shop wall.
        glass = (paint & 15) == MATERIAL['glass']
        deep_step = glass & (lower <= depth - .3)
        jamb = minimum_filter(np.where((paint != 0) & ~glass, depth, np.inf), size=3, mode='nearest')
        lower[glass] = np.minimum(lower[glass], np.maximum(depth[glass] - .5, jamb[glass]))
        stats.update(returns=0, concrete=0, glass_edges=0, posts=0)
    foot &= framed
    wall = max(m.get('thick', .3), .5 if framed else 0.)
    reach = max(2.5 if bearing else wall, abs(depth).max() + .5)
    f = build.Front(m['front'], spec['origin'], spec['along'], reach)
    along = np.asarray(spec['along']) / np.linalg.norm(spec['along'])
    s = ((f.xz + .5) / 10 - spec['origin']) @ along
    left, right = np.min(m['front'], axis=0)[0], np.max(m['front'], axis=0)[0]
    # A projecting cell has to fit between adjoining masses, including
    # its half-cell at either end. Wall cells themselves meet at the seam.
    between = (s >= left + .05 - 1e-9) & (s <= right - .05 + 1e-9)
    col = np.clip(cells.index(f.along), 0, depth.shape[1] - 1)
    if bearing:
        # Keep the recess down to the deepest cut at each position.
        # Behind openings and recessed doors the inside lining is
        # continuous. Elsewhere tie it back on 60 cm centres.
        deepest = depth.min(axis=0)
        end = np.minimum(-.22, deepest[col])
        opening = (paint == 0).any(axis=0)
        door = np.any((paint & 15) == MATERIAL['door'], axis=0) & (deepest <= -.5)
        ties = (cells.index(s) % 6 < 2) | opening[col] | door[col]
        walk = (len(paint) >= 20) & (paint[-20:] == 0).all(axis=0)
        # A recessed leaf or transom can interrupt the opening. Keep the
        # measured approach clear of inferred posts even then.
        approach = (len(paint) >= 18) & (depth[-18:] <= -.3).all(0) & (opening | door)
        # Stop at the strip ends rather than wrapping around onto the next lot.
        span = between & (f.along > 0) & (f.along < f.start[-1])
        # Wide openings under a bay put its panes out of reach of the
        # nearest jamb. Frame the two ends and the middle in 20 cm pairs.
        # In a walk-through the post stays behind the full measured cut.
        gaps = np.flatnonzero(np.diff(np.r_[False, opening, False])).reshape(-1, 2)
        posts = np.zeros(len(opening), bool)
        for a, b in gaps:
            if b - a >= 22:
                j = (a + b) // 2
                posts[j - 1:j + 1] = True
                posts[a:a + 2] = posts[b - 2:b] = True
        # Side returns run perpendicular to the tie spacing. Give them
        # continuous backing instead of leaving a single glass edge loaded.
        ends = (len(f.length) > 1) & ((f.face == 0) | (f.face == len(f.length) - 1))
        ties = ((ties | ends) & ~walk[col]) | posts[col]
        lining = span & ties & (f.d < end) & (f.d >= end - .6)
        piers = span & posts[col] & ~walk[col] & (f.d < -.05) & (f.d >= -.6)
    y0, y1 = cells.index(m['y'])
    top = cells.index(np.interp(f.along, *np.transpose(m['top']))) if 'top' in m else np.full(len(col), y1)

    near, step = inward(f)
    rows, deep = [], []
    if y1 <= y0:
        raise ValueError('empty mass')
    for y in range(y0, y1):
        # Row zero hangs from y1. Keep the same floor-quantised interval
        # as solid, extending the final sample over a partial cell.
        row = min(y1 - y - 1, len(depth) - 1)
        at, face = depth[row, col], paint[row, col]
        # The sheet rounds its height, the world floors both ends.
        # Where the foot loses a row, keep the full headroom.
        if bearing and y - y0 < 18 and row < len(depth) - 18:
            at = np.where(approach[col], np.minimum(at, depth[-18, col]), at)
        solid = (f.d < at) & (face != 0)
        skin = solid & (f.d >= at - f.sheet)
        # Seal the riser on the proud side of each depth change. The
        # building supplies the room behind glass and the gap behind bars.
        pane = (face & 15) == MATERIAL['glass']
        thin = pane | rail[row, col]
        turn = solid & thin & (f.d >= lower[row, col] - f.sheet)
        if bearing:
            # At projecting corners a single thin rail can miss its next
            # sample diagonally. Thicken towards the wall by one cell.
            turn |= solid & rail[row, col] & (f.d >= lower[row, col] - f.sheet - .1)
        bracket = solid & foot[row, col] & (f.d >= np.minimum(-.4 if bearing else 0., back[row, col]) - f.sheet)
        side = (solid & ~thin & (f.d >= back[row, col] - f.sheet)) | bracket
        if framed:
            side |= solid & ~thin & (f.d >= np.minimum(-wall, at - .4))
        else:
            side |= solid & ((face & 15) == MATERIAL['wall']) & (f.d >= -wall)
        body = (face & ~15) | MATERIAL['wall']
        if bearing:
            # Keep the original finish on exposed steps. Only the core
            # behind the neighbouring samples can use concrete.
            core = (f.d <= at - .2) & (f.d < -.2) & (f.d < back[row, col] - .06)
            body[core] = (face[core] & ~15) | 7
        air = (f.d >= at) & (f.d < 0)
        behind = pane & (f.d < lower[row, col] - f.sheet) & (f.d >= -wall) & framed
        if bearing:
            # Tie each mass and the lintel over a recess into the lining.
            head = row < 4 or (paint[row + 1:row + 6] == 0).any(axis=0)[col]
            side |= solid & ~thin & span & (f.d >= end - .2) & head
        if bearing and y == y0:
            # Keep the slab under the first row of a pane. The clear
            # part of the opening still wins, even at a change of plane.
            behind[:] = False
        keep = (y < top) & (skin | side | air | behind | turn) & ((f.d < 0) | between)
        kinds = np.where(air | behind, 0, np.where(skin | turn | bracket, face, body))
        vacant = ~keep & (face != 0) & (~thin | foot[row, col]) & (y < top) & ((f.d < 0) | between)
        join_steps(f, near, step, side, vacant, keep, kinds)
        if bearing:
            inside = lining & ~air & ~(skin | turn | bracket) & (y < top)
            post = piers & (face == 0) & (y < top)
            if y - y0 < 18:
                post &= ~approach[col]
            air &= ~post  # the inferred pier, like the lining, is a guess
            # The back of a deep glass step and the sill over an opening
            # carry the wall above. Never replace the pane itself.
            edge = turn & pane & ~skin & deep_step[row, col]
            above_gap = paint[min(len(paint) - 1, row + 1), col] == 0
            sill = pane & above_gap & (f.d < at - f.sheet) & (f.d >= end - .1) & between & (y < top)
            # Where a pane wraps round the very end of a return, cap
            # the hollow behind it so the pane never carries the corner.
            cap = behind & between & ends & ~span & (y < top)
            # The spaced ties show as a row of bright and dark stripes
            # behind a display. Run a single dark wall across the glass,
            # one cell inside the back of the shell so it meets the jambs.
            # A deeper pane or glazed return takes priority over the lining.
            display = span & pane
            rear = np.minimum(.1 - wall, lower[row, col] - f.sheet)
            inside &= ~display
            inside |= display & (f.d < rear) & (f.d >= rear - wall) & (y < top)
            if backing is not None and y - y0 < displays.ROWS:
                displays.line(f, answer['display'][row, col], backing[row, col], at, wall, kinds, inside, keep,
                              span & (y < top) & (y > y0) & (face != 0))
            inside |= post | sill | cap
            kinds[inside | edge] = 7 | 14 << 8
            keep |= inside
            stats['posts'] += int(post.sum())
            stats['returns'] += int(inside.sum())
            stats['concrete'] += int((keep & ~inside & ~skin & ((kinds & 15) == 7)).sum())
            stats['glass_edges'] += int((keep & turn & ~skin & ((kinds & 15) == MATERIAL['glass'])).sum())
        if gate is not None and steel[row].any():
            # The grille occupies one face-connected course in the
            # recess. Leave the cut and its separate backing intact.
            plane = gate['out'][row, col] / 10
            bar = (steel[row, col] != 0) & (f.d < plane) & (f.d >= plane - f.sheet) & between & (y < top)
            kinds[bar] = steel[row, col[bar]]
            keep |= bar
        x, z = f.xz[keep].T
        src = np.where(fill[row, col] | (~skin & ~air), GUESSED, build.SOURCES['seen'])
        rows.append(np.column_stack([x, np.full_like(x, y), z, kinds[keep], src[keep]]))
        deep.append(f.d[keep])
    rows = np.concatenate(rows)
    return (join_tips(rows, np.concatenate(deep), y0) if framed else rows), stats


def front(spec, answers, *, framed=False, bearing=False, own=None):
    """Return build.build's (xyz, packed kinds, sources) and a report per non-slab mass.

    By default supply just the facing, wall and returns. Like build.build,
    framed=True thickens opaque walls and cuts the shell behind each pane.
    With `own` (an Own of these answers) cells carry the tints of its table.
    """
    if bearing and not framed:
        raise ValueError('bearing returns need a framed front')
    all_rows, report = [], {}
    for j, m in enumerate(spec['masses']):
        material, tint = spec['colours'][m.get('wall', 'wall')]
        rows, stats = fold(spec, m, answers.get(j), material | tint << 8, framed, bearing=bearing, own=own)
        all_rows.append(rows)
        report[j] = stats
    # Fire escapes stand before all masses. The wall keeps any cell both claim.
    for j, answer in answers.items():
        if answer is not None and 'bars' in answer:
            wall = set(map(tuple, np.concatenate(all_rows)[:, :3].astype(int).tolist()))
            xyz, guessed = metal.cells_of(answer['bars'], spec['origin'], spec['along'], wall)
            paint = packed('metalwork', answer['iron'].astype(float), own)
            all_rows.append(np.c_[xyz, np.full(len(xyz), paint), np.where(guessed, GUESSED, build.SOURCES['seen'])])
            report[j]['iron'] = len(xyz)
    # Boards square to the wall take air and nothing else.
    for j, answer in answers.items():
        if answer is not None and 'blades' in answer:
            import blades
            xyz, which = blades.cells_of(answer['blades'], spec, j)
            have = np.concatenate(all_rows).astype(int)
            solid = set(map(tuple, have[have[:, 3] != 0, :3].tolist()))
            use = np.array([tuple(p) not in solid for p in xyz.tolist()])
            xyz, which = xyz[use], which[use]
            _, once = np.unique(xyz, axis=0, return_index=True)
            xyz, which = xyz[once], which[once]
            new = set(map(tuple, xyz.tolist()))
            all_rows = [rows_[[tuple(p) not in new for p in rows_[:, :3].astype(int).tolist()]] for rows_ in all_rows]
            paint = packed(np.full(len(xyz), K['sign']), answer['blades'][which, 5:].astype(float), own)
            all_rows.append(np.c_[xyz, paint, np.full(len(xyz), build.SOURCES['seen'])])
            report[j]['boards'] = len(xyz)
    rows = np.concatenate(all_rows).astype(np.int32)
    return (rows[:, :3], rows[:, 3], rows[:, 4].astype(np.uint8)), report


def unfold(spec, mass, xyz, kinds):
    """Read the outermost solid per strip sample. Return the sheet and its witness indices into xyz.

    For a check, not a source of labels. A material cannot distinguish a
    door from a sash, or steel reinforcement from a railing. A strip cannot
    carry two layers on the same ray. -1 means no solid was sampled.
    """
    m = spec['masses'][mass]
    h, w = grid(m)
    f = build.Front(m['front'], spec['origin'], spec['along'], build.REACH)
    # Map world columns without allocating a volume.
    lo = f.xz.min(0)
    lookup = np.full(f.xz.max(0) - lo + 1, -1)
    lookup[tuple((f.xz - lo).T)] = np.arange(len(f.xz))
    xz = xyz[:, [0, 2]] - lo
    y0, y1 = cells.index(m['y'])
    on = np.flatnonzero((kinds != 0) & (xyz[:, 1] >= y0) & (xyz[:, 1] < y1) &
                        ((xz >= 0) & (xz < lookup.shape)).all(1))
    at = lookup[tuple(xz[on].T)]
    on, at = on[at >= 0], at[at >= 0]
    r = np.minimum(h - 1, y1 - 1 - xyz[on, 1])
    c = np.clip(cells.index(f.along[at]), 0, w - 1)
    sample = r * w + c
    order = np.lexsort((-f.d[at], sample))
    first = order[np.unique(sample[order], return_index=True)[1]]
    sample = sample[first]
    witness = np.full((h, w), -1)
    witness.flat[sample] = on[first]
    depth = np.zeros((h, w), np.int8)
    depth.flat[sample] = np.floor(f.d[at[first]] * 10).astype(np.int8) + 1
    kind = np.zeros((h, w), np.uint8)
    colour = np.zeros((h, w, 3), np.float16)
    selected = kinds[on[first]]
    names = {9: 'wall', 10: 'frame', 11: 'glass', 12: 'metalwork'}
    kind.flat[sample] = np.array([K[names.get(i, 'wall')] for i in range(16)])[selected & 15]
    colour.reshape(-1, 3)[sample] = TABLE[selected >> 8]
    return dict(kind=kind, colour=colour, out=depth), witness


def round_trip(spec, runs):
    """Compare both the sampled surface and every occupied input cell with the folded result."""
    xyz, kinds = cells.unpack(runs)
    answers, witnesses = {}, []
    for j in range(len(spec['masses'])):
        answers[j], index = unfold(spec, j, xyz, kinds)
        witnesses.extend(index[index >= 0])
    (new, packed_kinds, _), _ = front(spec, answers, framed=True)
    by_cell = dict(zip(map(tuple, new.tolist()), packed_kinds.tolist()))
    got = np.array([by_cell.get(tuple(p), 0) for p in xyz.tolist()])

    def count(at):
        return {'total': len(at), 'missing': int((got[at] == 0).sum()),
                'changed': int(((got[at] != 0) & (got[at] != kinds[at])).sum())}

    return {'surface': count(witnesses), 'all': count(np.flatnonzero(kinds)), 'folded': int(np.count_nonzero(packed_kinds))}


if __name__ == '__main__':
    import argparse
    import json

    import block
    import world

    parser = argparse.ArgumentParser(description='Read hand-built block solids back into sheets and compare their cells.')
    parser.add_argument('solid', nargs='+', type=pathlib.Path)
    for path in parser.parse_args().solid:
        survey = json.loads((world.ROOT / 'fronts' / path.name).read_text())
        roof, _ = block.heights(survey)
        spec, _ = block.described(survey, roof=roof)
        # The packed solid is sea-relative. Unfold back into the survey sheet.
        runs = np.asarray(json.loads(path.read_text())['runs']).reshape(-1, 5)
        runs[:, 2] += cells.index(bake.SEA)
        print(path.stem, round_trip(spec, runs))
