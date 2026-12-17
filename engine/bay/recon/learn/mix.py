"""The mixed answer of an upper storey (#1867): only the WINDOWS of the things net (place.py) go on today's cells answer (`bars`, then
`shapes.py`). Wall, signs, doors, metalwork, cornices and all other trim stay as the cells have them.

    mixed(today, cells, things, sure)     # today: kind, out, colour; cells: the Reader's, for depths and colours; things, sure: after choose

Where a placed window takes the place of the cells' ragged one, what is left of that one goes: glass and frame one cell round it, and
as far as `T.MOST` cells round it when most of that patch is under the placed windows. It takes the kind, wall or trim, the commoner
round it. A patch of glass mostly outside stays: no window is ever turned into a hole. A ring of trim lying wholly round a window
goes only when the window brings a casing of its own: the nets of #1867 bring none, so the cells' surrounds stay. Trim that runs on
past a window (a cornice, a band, a wall of trim) is never its casing. No net and no hand-written knowledge of buildings, numpy and
OpenCV only."""
import pathlib
import sys

import cv2
import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import place as Q  # noqa: E402
import things as T  # noqa: E402

K, W = T.K, T.W
KEPT = 'sign', 'door', 'metalwork', 'shutter', 'awning'     # the cells' own, never painted over
TAKEN = .5          # of a patch of the cells' glass and frame under the placed windows: then its rest is theirs too


def grown(things, shape, by):
    """The cells within `by` of any of the things' boxes."""
    on = np.zeros(shape, bool)
    for t in things:
        on[max(int(t['y0']) - by, 0):int(t['y1']) + by, max(int(t['x0']) - by, 0):int(t['x1']) + by] = True
    return on


def mixed(today, cells, things, sure):
    """kind, out and colour of the mixed answer, `of` (the placed window each cell is of, -1 for none) and `cleared` (cells of a
    ragged window that went to wall)."""
    kind = today['kind']
    keep = np.isin(kind, [K[k] for k in KEPT])
    things = things[np.argsort(-sure, kind='stable')] if len(things) else things
    windows = things[things['what'] == W['window']]
    # a window that lies mostly on a door or a shutter is that door misread
    hard = np.isin(kind, (K['door'], K['shutter']))
    windows = windows[[hard[t['y0']:t['y1'], t['x0']:t['x1']].mean() <= .5 for t in windows]] if len(windows) else windows
    windows = Q.stood(windows, cells)
    new = Q.drawn_on(windows, today, cells)
    got = {k: new[k].copy() for k in ('kind', 'out', 'colour', 'of')}
    for k in ('kind', 'out', 'colour'):
        got[k][keep] = today[k][keep]
    got['of'][keep] = -1
    placed = got['of'] >= 0

    old = np.isin(kind, (K['glass'], K['frame']))
    under, ring, near = grown(windows, kind.shape, 0), grown(windows, kind.shape, 1), grown(windows, kind.shape, T.MOST)
    gone = old & ring
    _, at = cv2.connectedComponents(old.astype(np.uint8), connectivity=4)
    size, share = np.bincount(at.ravel()), np.bincount(at.ravel(), under.ravel())
    gone |= old & near & (share >= TAKEN * size)[at]
    # casing: a piece of trim that lies wholly round windows that bring their own, and touched what they replace
    cased = windows[windows['cw'].any(1)] if len(windows) else windows
    _, trim = cv2.connectedComponents((kind == K['trim']).astype(np.uint8), connectivity=4)
    past = np.bincount(trim.ravel(), ~grown(cased, kind.shape, T.MOST).ravel()) > 0
    beside = cv2.dilate((old & (grown(cased, kind.shape, 0) | gone)).astype(np.uint8), np.ones((3, 3), np.uint8)) > 0
    touched = np.bincount(trim.ravel(), beside.ravel()) > 0
    gone |= (kind == K['trim']) & (~past & touched)[trim]
    gone &= ~placed & ~keep

    if gone.any():
        fill(got, today, gone)
    return got | {'cleared': gone}


def fill(got, today, gone):
    """Puts the surface round it where `gone` is: each piece takes wall or trim, whichever touches more of it (wall if neither does),
    in the colour and depth of that near it."""
    around = [today['kind'] == K[k] for k in ('wall', 'trim')]
    n, at = cv2.connectedComponents(gone.astype(np.uint8), connectivity=8)
    for i in range(1, n):
        piece = at == i
        near = lambda by: cv2.dilate(piece.astype(np.uint8), np.ones((2 * by + 1,) * 2, np.uint8)) > 0
        count = [int((on & ~gone & near(2)).sum()) for on in around]
        k = int(count[1] > count[0])
        on = around[k] & ~gone & near(3)
        if not on.any():
            on = around[k] if around[k].any() else ~gone
        got['kind'][piece] = K['trim' if k else 'wall']
        if on.any():
            got['out'][piece] = np.round(np.median(today['out'][on]))
            got['colour'][piece] = np.median(today['colour'][on].astype(np.float32), axis=0)
