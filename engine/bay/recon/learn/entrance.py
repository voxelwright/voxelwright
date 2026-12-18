"""An entrance as one thing with parts, drawn into a finished ground sheet. Numbers go in and cells come out: nothing here
knows which building has what. The numbers are set by hand for now, so a street drawn with them is a ceiling for a test
and never a result of the pipeline (#1867).

A form, in metres along the strip and metres over its foot, as in labels.py:
    outer: [a0, a1]          the whole recess, with its cheeks
    leaf: [a0, a1]           the leaf or the pair of leaves. `open`: true instead when nothing closes the way
    lights: [[a0, y0, a1, y1], ...]   its glass: one a leaf, so a pair is told by its two lights
    head, top                where the leaf ends and where the recess ends
    depth                    how far the leaf stands behind the wall line
    arch                     rise of a round head, 0 for a flat one
    panel, transom: [y0, y1] a solid band and a pane over the leaf
    frame                    cells of frame on either side of the leaf and over it
    cheeks: {left, right}    'slant' or 'straight', `glass`: the height its pane starts at,
                             one for both or {left, right}, null for a wall
    gate                     the fitted grille stays in front, and the leaf behind it is joinery no walk is cut through
    wide                     the pane over the leaf spans the whole recess
    colour, frame_colour, light_colour   the leaf's, the frame's and the leaf's glass's paint. Everything else keeps the paint measured on this wall

The foot is not a number: every part runs to the sheet's foot, and the installed pavement covers what is under it.

    street.py ... --dist DIST --entrances FORMS.json [--foot-only]"""
import json
import tempfile
from pathlib import Path

import numpy as np
from scipy.ndimage import label

import answer_cells as ac
import cells
import labels
import leaves
import pavement
from sheets import KINDS

WALL, TRIM, GLASS, FRAME, DOOR, OPENING, OFF = map(
    KINDS.index, ('wall', 'trim', 'glass', 'frame', 'door', 'opening', 'not the building'))
RECESS = -3             # cells: shallower than this a leaf is in the wall, and the reader asks for no approach either
WALK = 6                # cells: the width of an approach
HIGH = 19               # cells over the pavement in which a leaf's foot is looked for
RAIL = 3                # cells: the least solid foot under a light, or the pavement would swallow it
KNEE = 9                # cells over the pavement up to which what stands before a leaf is in the way and not a part of it
STRAY = 10              # cells beside the recess in which the reader's own door may have run over
DIM = .38               # OKLab lightness leaves.py gives the darkest leaf; the same here, so both hold one paint
KEYS = {'id', 'outer', 'leaf', 'open', 'lights', 'head', 'top', 'depth', 'arch', 'panel', 'transom', 'frame', 'cheeks',
        'gate', 'colour', 'frame_colour', 'light_colour', 'wide', 'note'}


def cut(a, b):
    """A span in metres as cells, never empty."""
    a, b = int(np.floor(a * 10 + .5)), int(np.floor(b * 10 + .5))
    return a, max(b, a + 1)


def wrong(form):
    """What is wrong with the numbers, as a list."""
    out = [f'unknown key {k}' for k in form.keys() - KEYS]
    if 'outer' not in form or form['outer'][0] >= form['outer'][1]:
        return out + ['no outer span']
    if form.get('open'):
        return out
    for k in ('leaf', 'head', 'top', 'depth', 'colour'):
        if k not in form:
            out.append(f'no {k}')
    if out:
        return out
    (a, b), (c, d) = form['outer'], form['leaf']
    if not a - 1e-9 <= c < d <= b + 1e-9:
        out.append('the leaf leaves the recess')
    if not 0 < form['head'] <= form['top'] or not 0 <= form['depth'] <= 3 or not 0 <= form.get('arch', 0) < form['top']:
        out.append('heights or depth out of range')
    for x0, y0, x1, y1 in form.get('lights', []):
        if not (c <= x0 < x1 <= d and y0 < y1 <= form['head']):
            out.append('a light leaves its leaf')
    return out


def paint_near(answer, kinds, a, b, rows=slice(-30, None)):
    """The commonest paint of the cells of these kinds nearest the columns a to b, the first kind that is there."""
    kind, colour = answer['kind'][rows], answer['colour'][rows]
    column = np.arange(kind.shape[1])
    away = np.maximum(np.maximum(a - column, column - b + 1), 0)
    for k in kinds:
        y, x = np.nonzero((kind == k) & (away <= 2 * STRAY))
        if len(y) >= 4:
            near = np.argsort(away[x], kind='stable')[:60]
            paints, count = np.unique(colour[y[near], x[near]], axis=0, return_counts=True)
            return paints[count.argmax()]
    return None


def leaf_paint(form):
    return leaves.lit(labels.linear(form['colour']), DIM)


def recolour(answer, form):
    """The leaf the reader drew where the form has one takes the paint the form gives."""
    a, b = cut(*form['leaf'])
    region = np.s_[len(answer['kind']) - int(round(form['head'] * 10)):, a:b]
    answer['colour'][region][answer['kind'][region] == DOOR] = leaf_paint(form)


def foot(answer, form, ground):
    """Clear the way to the leaf the reader drew and carry it down to the foot. In the leaf's columns a cell standing
    before the leaf's own plane goes back to it; in every column the lowest leaf or opening goes on to the foot.
    Returns (columns changed over the pavement, cells changed there)."""
    if form.get('gate'):            # its grille stands at the pavement already (gates.foot)
        return 0, 0
    h = len(answer['kind'])
    before = {k: answer[k].copy() for k in ('kind', 'out')}
    a, b = cut(*form['outer'])
    l, r = cut(*form.get('leaf', form['outer']))

    def copy(to, row, c):
        for key in ('kind', 'out', 'colour'):
            answer[key][to, c] = answer[key][row, c]
        answer['guessed'][to, c] = True
        if 'display' in answer:
            answer['display'][to, c] = 0
    for c in range(a, b):
        kind, out = answer['kind'][::-1, c], answer['out'][::-1, c]         # from the foot up
        back = np.isin(kind, (DOOR, OPENING, GLASS)) & (out <= RECESS)
        upper = np.flatnonzero(back[ground + KNEE:ground + HIGH]) + ground + KNEE
        if l <= c < r and len(upper) >= 5:
            plane = int(np.median(out[upper]))
            for row in range(ground + KNEE):
                if out[row] >= plane + 2:
                    if kind[row] not in (DOOR, OPENING):
                        copy(h - 1 - row, h - 1 - upper[0], c)
                    answer['out'][h - 1 - row, c] = plane
                    answer['guessed'][h - 1 - row, c] = True
        way = np.flatnonzero(np.isin(answer['kind'][::-1, c][:ground + HIGH], (DOOR, OPENING)))
        if len(way) and way[0]:
            copy(np.s_[h - way[0]:], h - 1 - way[0], c)
    seen = np.s_[:h - ground]
    moved = (before['kind'][seen] != answer['kind'][seen]) | (before['out'][seen] != answer['out'][seen])
    return int(moved.any(0).sum()), int(moved.sum())


def stray(answer, form, others, ways):
    """The reader's door and its dark run on past the recess: there they become what stands next to them. `ways`: the
    reader's other approaches, whose doors are their own."""
    a, b = cut(*form['outer'])
    way = np.isin(answer['kind'][-30:], (DOOR, OPENING))
    owner, _ = label(way)
    mine = np.setdiff1d(np.unique(owner[:, a:b]), [0])
    taken = np.zeros(way.shape[1], bool)
    for other in others:
        taken[slice(*cut(*other['outer']))] = True
    for left, right, _ in ways:
        taken[left:right] = True
    out = 0
    for columns, step in ((range(a - 1, max(a - STRAY, 0) - 1, -1), -1), (range(b, min(b + STRAY, way.shape[1])), 1)):
        at = np.isin(owner, mine)
        for r in range(len(way)):
            row = r - len(way)
            run = []
            for c in columns:
                if taken[c] or not at[r, c]:
                    break
                run.append(c)
            end = run[-1] + step if run else -1
            # A jamb stays as wide as it is: what is beyond it comes up to the entrance.
            for _ in range(3):
                if 0 <= end < way.shape[1] and answer['kind'][row, end] in (FRAME, TRIM):
                    end += step
            if run and 0 <= end < way.shape[1] and not taken[end] and answer['kind'][row, end] not in (DOOR, OPENING, 0, OFF):
                for key in ('kind', 'out', 'colour'):
                    answer[key][row, run] = answer[key][row, end]
                if 'display' in answer:
                    answer['display'][row, run] = answer['display'][row, end]
                answer['guessed'][row, run] = True
                out += len(run)
    return out


def round_head(a, b, top, rise):
    """The head of every column, in rows: an ellipse of this rise."""
    u = (np.arange(a, b) + .5 - (a + b) / 2) / ((b - a) / 2)
    return np.floor(top * 10 - rise * 10 * (1 - np.sqrt(np.maximum(1 - u ** 2, 0))) + .5).astype(int)


def slope(n, depth, how):
    """Depth of each column of a cheek of n columns, from the street in. A wall sheet has one depth a cell, so a slant is
    stairs, and a straight cheek is no column at all: what columns there are stand back beside the leaf."""
    if how == 'straight':
        return np.full(n, -depth)
    return -np.rint(depth * (np.arange(n) + .5) / n).astype(int)


def draw(answer, form, ground, highest=0):
    """The whole entrance, over what the reader had there. `highest`: the row of the highest pavement in the recess. A leaf
    ends no lower than a person's door over it, or leaves.close would take the form for a way with no leaf and draw its own."""
    old = {k: answer[k].copy() for k in ('kind', 'colour', 'out')}
    h = len(answer['kind'])
    a, b = cut(*form['outer'])
    l, r = cut(*form['leaf'])
    depth, frame = int(round(form['depth'] * 10)), form.get('frame', 0)
    head, gate = int(round(form['head'] * 10)), form.get('gate', False)
    if not gate and -depth <= RECESS and 'panel' not in form and 'transom' not in form:
        head = max(head, highest + leaves.DOOR)
    tops = round_head(a, b, max(form['top'], head / 10), form.get('arch', 0))
    glass = paint_near(old, (GLASS,), a, b)
    glass = labels.linear('#3d4a50') if glass is None else glass
    light = labels.linear(form['light_colour']) if 'light_colour' in form else glass
    sash = labels.linear(form['frame_colour']) if 'frame_colour' in form else paint_near(old, (FRAME, TRIM, WALL), a, b)
    leaf, cheeks = leaf_paint(form), form.get('cheeks', {})

    def put(c, y0, y1, kind, colour, out):
        y1 = min(y1, tops[c - a])
        if y1 > y0:
            rows = np.s_[h - y1:h - y0, c]
            answer['kind'][rows], answer['colour'][rows], answer['out'][rows] = kind, colour, out

    def beside(row, c):
        """The face of the wall in this row: the nearest over the head, or beside the recess, that is not set back."""
        steps = [(row - k, c) for k in range(1, 7)] if not form.get('arch') else []
        near = range(1, 2 * STRAY)
        steps += [(row, q) for k in near for q in ((a - k, b - 1 + k) if c < (a + b) / 2 else (b - 1 + k, a - k))]
        for y, x in steps:
            if 0 <= y and 0 <= x < answer['kind'].shape[1] and old['out'][y, x] > RECESS and old['kind'][y, x] in (WALL, TRIM, FRAME):
                return y, x
        return None

    for c in range(a, b):       # what the reader dug out over this head closes again, flush
        y = tops[c - a]
        while y < h and old['out'][h - 1 - y, c] <= RECESS and old['kind'][h - 1 - y, c] in (DOOR, OPENING):
            y += 1
        for row in range(h - max(y, tops.max()), h - tops[c - a]):
            if at := beside(row, c):
                answer['kind'][row, c], answer['colour'][row, c], answer['out'][row, c] = WALL, old['colour'][at], old['out'][at]
    for side, columns in (('left', range(a, l)), ('right', range(b - 1, r - 1, -1))):
        pane = cheeks.get('glass')
        pane = pane.get(side) if isinstance(pane, dict) else pane
        wall = paint_near(old, (WALL, TRIM), *((a - STRAY, a) if side == 'left' else (b, b + STRAY)), slice(-16, None))
        for c, out in zip(columns, slope(len(columns), depth, cheeks.get(side, 'straight'))):
            put(c, 0, h, WALL, wall, out)
            if pane is not None:        # the pane ends at the leaf's head, and the frame over the leaf runs on across it
                rail = min(head, tops[c - a] - 1)
                put(c, int(round(pane * 10)), rail, GLASS, glass, out)
                put(c, rail, h, FRAME, sash, out)
    wood = FRAME if gate else DOOR
    for c in range(l, r):
        edge = c < l + frame or c >= r - frame
        put(c, 0, h, FRAME, sash, -depth)
        if not edge:
            put(c, 0, head, wood, leaf, -depth)
        if 'panel' in form:
            put(c, *cut(*form['panel']), FRAME, sash, -depth)
        if 'transom' in form and not (c < l + 1 or c >= r - 1):
            put(c, *cut(*form['transom']), GLASS, glass, -depth)
    for x0, y0, x1, y1 in form.get('lights', []):
        for c in range(*cut(x0, x1)):
            put(c, max(int(round(y0 * 10)), ground + RAIL), min(int(round(y1 * 10)), head - 1), GLASS, light, -depth)
    if form.get('wide'):            # one pane over the leaf and its sides, in one frame
        for c in range(a, b):
            put(c, head, h, FRAME, sash, -depth)
            if a < c < b - 1:
                put(c, head + 1, tops.max() - 1, GLASS, glass, -depth)
    spot = np.zeros(answer['kind'].shape, bool)
    for c in range(a, b):
        spot[h - tops[c - a]:, c] = True
    answer['guessed'][-max(tops.max(), 1):, a:b] = True
    if 'display' in answer:
        answer['display'][spot] = 0
    if 'gates' in answer:
        g = answer['gates']
        g['lining'][:, a:b] = False
        if not gate:
            g['bar'][:, a:b] = False
        elif form.get('arch') and g['bar'][:, a:b].any():      # the grille follows the arch, with a bar round it
            iron = g['bar'][:, a:b]
            plane, paint = int(np.median(g['out'][:, a:b][iron])), np.median(g['colour'][:, a:b][iron].astype(float), axis=0)
            for c in range(a, b):
                top = h - tops[c - a]
                ends = [h - tops[k - a] for k in (c - 1, c, c + 1) if a <= k < b]
                g['bar'][:top, c] = False
                g['bar'][top:max(ends) + 1, c] = True
            g['out'][:, a:b], g['colour'][:, a:b] = plane, paint
    middle = (l + r - WALK) // 2
    return (middle, middle + WALK, -depth) if not gate and -depth <= RECESS else None


def apply(answer, forms, grounds, foot_only):
    """Every entrance of one sheet, in place. `grounds`: pavements() of the same forms."""
    report = []
    ways = np.asarray(answer.get('approaches', np.zeros((0, 3), np.int32))).reshape(-1, 3)
    behind = answer.get('behind')
    if behind is None or len(behind) != len(ways):
        behind = np.full((len(ways), leaves.ROWS, 2 * leaves.REACH + 6, 3), np.nan, np.float32)
    paints = np.full((len(ways), 3), np.nan, np.float32)
    drawn = np.zeros(len(ways), bool)              # the approaches whose leaf is set by hand: leaves.close leaves those be
    for form, (ground, highest) in zip(forms, grounds):
        if faults := wrong(form):
            raise ValueError(f"{form.get('id')}: {'; '.join(faults)}")
        a, b = cut(*form['outer'])
        mine = (ways[:, 0] < b) & (ways[:, 1] > a)
        before = {k: answer[k].copy() for k in ('kind', 'out')}
        said = dict(id=form['id'], ground=ground)
        if not form.get('open'):
            recolour(answer, form)
            paints[mine] = leaf_paint(form)
        said['foot'] = foot(answer, form, ground)         # columns, cells over the pavement
        if not foot_only and not form.get('open'):
            said['stray'] = stray(answer, form, [f for f in forms if f is not form], ways[~mine])
            way = draw(answer, form, ground, highest)
            keep, first = ~mine, np.flatnonzero(mine)
            if way and len(first):          # in its own place: leaves.OPEN names approaches by their number
                ways[first[0]], keep[first[0]], drawn[first[0]] = way, True, True
            elif way:
                ways, keep = np.vstack([ways, [way]]).astype(np.int32), np.r_[keep, True]
                behind = np.concatenate([behind, np.full((1, *behind.shape[1:]), np.nan, np.float32)])
                paints = np.vstack([paints, leaf_paint(form)]).astype(np.float32)
                drawn = np.r_[drawn, True]
            ways, behind, paints, drawn = ways[keep], behind[keep], paints[keep], drawn[keep]
        said['cells'] = int(((before['kind'] != answer['kind']) | (before['out'] != answer['out'])).sum())
        report.append(said)
    if len(ways) or 'approaches' in answer:
        answer.update(approaches=ways.astype(np.int32), behind=behind, leaf_paint=paints, leaf_set=drawn)
    return report


def installed(root, dist, folder):
    """The pavement the game will have: the tiles the build seats under the fronts (block.py), written to `folder`."""
    rows = json.loads((root / 'fronts' / 'index.json').read_text())['fronts']
    fronts = [json.loads((root / 'fronts' / r['file']).read_text()) for r in rows]
    pointer = json.loads((dist / 'sf' / 'current.json').read_text())
    pavement.prepare(dist, (dist / 'sf' / pointer['manifest']).resolve().parent / 'tiles/0', folder, fronts)
    return folder


def pavements(front, forms, dist, overlay):
    """Rows of the sheet under the pavement of `overlay` (installed()) at every entrance, as (before it, the highest
    in the recess)."""
    spans = np.array([[*cut(*f['outer']), -5] for f in forms])
    spans[:, 2] = [-max(5, round(10 * f.get('depth', 0))) for f in forms]
    f, free = leaves.floor(front, spans, dist, overlay, int(cells.index(ac.bake.SEA)))
    base = int(cells.index(next(m for m in front['masses'] if not m.get('slab'))['y'][0]))
    col, out = cells.index(f.along), []
    known = (free - base > -10) & (free - base < 20)    # a column past the survey answers with the bottom of the world
    for form, (a, b, _) in zip(forms, spans):
        before = free[known & (col >= a) & (col < b) & (f.d < 0) & (f.d >= -.3)] - base
        if not len(before):
            raise ValueError(f"{front['id']}: no pavement before an entrance")
        l, r = cut(*form.get('leaf', form['outer']))
        inside = free[known & (col >= l) & (col < r) & (f.d < 0) & (f.d >= -form.get('depth', 0) - .45)] - base
        out.append((max(int(np.median(before)), 0), max(int(inside.max(initial=0)), 0)))
    return out


def street(folder, path, root, dist, foot_only):
    """Rewrite the finished ground sheets of `folder` that have forms, and say what was done."""
    everything = json.loads(path.read_text())
    with tempfile.TemporaryDirectory() as tmp:
        overlay = installed(root, dist, Path(tmp) / 'tiles')
        for name, forms in everything.items():
            front = json.loads((root / 'fronts' / f'{name}.json').read_text())
            file = folder / f'{name}-0.npz'
            with np.load(file) as z:
                answer = dict(z)
            answer['out'] = answer['out'].astype(np.int8)
            for said in apply(answer, forms, pavements(front, forms, dist, overlay), foot_only):
                print('entrance', name, said, flush=True)
            np.savez_compressed(file, **answer)
