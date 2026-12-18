"""Fit level openings across shop glass, including the glass under applied skins."""
import numpy as np
from scipy.ndimage import binary_propagation, distance_transform_edt, find_objects, label, maximum_filter

from sheets import KINDS

WALL, TRIM, GLASS, FRAME, DOOR, OPENING, SIGN, OFF = map(
    KINDS.index, ('wall', 'trim', 'glass', 'frame', 'door', 'opening', 'sign', 'not the building'))


# Optional display sheet. Zero keeps the unmodified structural fold.
OPEN, BRACED, ORIGINAL, SHALLOW = 1, 2, 3, 4
ROWS = 35


def runs(mask):
    return np.flatnonzero(np.diff(np.r_[False, mask, False])).reshape(-1, 2)


def openings(pane, k, depth, turn):
    """A vertical vote survives lettering across a light. Do not cross a corner,
    an entrance, or a change from street glazing to a recessed light.
    """
    votes = pane.sum(0)
    leaf = np.isin(k, [DOOR, OPENING]).sum(0) >= 9
    cut = (depth[-18:] <= -3).all(0)
    inset = (pane & (depth <= -4)).sum(0) > votes / 2
    active = (votes >= 4) & ~leaf & ~cut
    # A divider (or a narrow obstruction) may have no glass of its own.
    for left, right in runs(~active):
        if left and right < len(active) and right - left <= 3 and not (cut | leaf)[left:right].any():
            active[left:right] = True
            inset[left:right] = inset[left-1]
    split = (turn[1:] != turn[:-1]) | (inset[1:] != inset[:-1])
    for left, right in runs(active):
        cuts = np.r_[left, left + 1 + np.flatnonzero(split[left:right-1]), right]
        for x0, x1 in zip(cuts, cuts[1:]):
            strip = pane[:, x0:x1]
            use = strip.sum(0) >= 4
            if use.sum() < 4:
                continue
            # A separate row of lights above the fascia should not pull
            # the display up across that fascia.
            lights = strip[:, use].mean(1) >= .5
            # A transom separates lights in the same frame.
            for a, b in runs(~lights):
                if a and b < len(lights) and b - a <= 2 and (k[a:b, x0:x1] == FRAME).mean() > .5:
                    lights[a:b] = True
            for y0, y1 in runs(lights):
                if y1 - y0 < 4:
                    continue
                # A wider transom can overhang this light. Count only
                # the columns of this opening when finding its sill.
                seen = strip[y0:y1].sum(0) >= 4
                if not seen.any():
                    continue
                while y1 < len(strip) and strip[y1, seen].mean() >= .5:
                    y1 += 1
                yield np.s_[y0:y1, x0:x1]


def fit(k, depth, colour, covered, turn, support, goods):
    """Return the samples that have a glazed backing, including thin overlays."""
    pane = (k == GLASS) & ~covered
    display = pane | goods
    # Glazed doors and their frames are thin joinery, not the room
    # wall. Keep their original paint and the entrance plane intact.
    near = maximum_filter(pane, size=13)
    display |= near & ~covered & np.isin(k, [DOOR, FRAME])
    owner, _ = label((k == SIGN) & ~covered)
    for i, box in enumerate(find_objects(owner), 1):
        sign = owner[box] == i
        if near[box][sign].mean() >= .5 and (support[box][sign] >= .45).mean() >= .15:
            display[box] |= sign
    for box in openings(pane, k, depth, turn):
        p, kind, d, rgb = pane[box], k[box], depth[box], colour[box]
        # Fit one plane. A return already recessed by 30 cm keeps
        # that clearance, including under lettering on the same pane.
        plane = min(-3 if (d[p] <= -3).any() else -1, round(np.median(d[p])))
        tint = np.median(rgb[p], axis=0)
        between = np.logical_or.accumulate(p, 1) & np.logical_or.accumulate(p[:, ::-1], 1)[:, ::-1]
        # Extend to the head and sill only in columns that clearly
        # belong to this pane. A narrow transom may overhang the sides.
        fill = np.isin(kind, [WALL, TRIM, OFF]) & (between | (p.mean(0) >= .7))
        fill &= ~covered[box] & ~goods[box]
        # Continue a mullion or transom that runs across most of
        # the display, but do not make one out of a few flecks.
        frame = (kind == FRAME) & ~covered[box]
        bar = (frame.mean(0) >= .5) | (frame.mean(1)[:, None] >= .5)
        extend = (p | fill) & bar
        if extend.any():
            kind[extend] = FRAME
            rgb[extend] = np.median(rgb[frame], axis=0)
        # A pane reaching below the common sill makes a step. End
        # short tails on the same course, using the adjacent plinth.
        rows, cols = box
        foot = rows.stop
        if foot < len(k) and foot - rows.start >= 8:
            plinth = (k[foot, cols] == WALL) & ~covered[foot, cols]
            if plinth.mean() >= .5:
                below = np.s_[foot:, cols]
                tail = np.logical_and.accumulate(pane[below], axis=0)
                tail &= p[-1] & (tail.sum(0) <= (foot - rows.start) // 2)
                k[below][tail] = WALL
                colour[below][tail] = np.median(colour[foot, cols][plinth], axis=0)
                depth[below][tail] = np.minimum(depth[below][tail], round(np.median(depth[foot, cols][plinth])))
                display[below][tail] = False
        # A sign needs agreement at its own depth, not a vote from the
        # glass nearby. The preceding shop check decided which ones stay.
        skin = (kind == FRAME) | ((kind == SIGN) & display[box]) | goods[box]
        skin &= ~covered[box] & (d >= plane) & ((d > -3) | (plane < -3))
        glass = (p | fill) & ~extend
        kind[glass], rgb[glass] = GLASS, tint
        d[glass] = plane
        d[skin] = plane + 1
        display[box] |= glass | skin
    return display


def continue_members(kind, display, covered):
    """Carry the same lining to the head of a light and across broad leaves.
    The vote for a display can stop in the middle of a member. Its thickness
    should change at a joint, not in the middle of a single piece of wood.
    """
    band = np.s_[-ROWS:]
    joint = np.isin(kind[band], [GLASS, DOOR, FRAME]) & ~covered[band]
    display[band] |= binary_propagation(display[band] & joint, mask=joint)


def backing(display, paint, kind):
    """The colour of the continuous pane under confirmed signs and goods."""
    if display.shape != paint.shape or display.dtype != np.uint8 or display.max() > SHALLOW:
        raise ValueError('expected one display flag per sample')
    pane = (display != 0) & ((paint & 15) == 11)
    if not pane.any():
        if display.any():
            raise ValueError('display without a pane')
        return None
    closest = distance_transform_edt(~pane, return_distances=False, return_indices=True)
    overlay = np.isin(kind, [SIGN, WALL, TRIM])
    return np.where(overlay, paint[tuple(closest)], 0)


def line(f, mode, glass, at, wall, kinds, inside, keep, span):
    """One skin, a pane in contact with it, clear air, then the usual dark lining."""
    use = span & ((mode == OPEN) | (mode == SHALLOW)) & (f.d < at - f.sheet)
    plane = at - .1 * (glass > 0)
    rear = plane - np.where(mode == SHALLOW, .4, .8)
    use &= (f.d >= rear - wall) & ((kinds & 15) != 11)
    inside[use] = f.d[use] < rear[use]
    kinds[use] = np.where(f.d[use] >= (plane - f.sheet)[use], glass[use], 0)
    keep[use] = True
