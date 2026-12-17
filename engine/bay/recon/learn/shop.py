"""Which parts of the ground-level answer can stand in front of a pane or a doorway?"""
import cv2
import numpy as np
from scipy.ndimage import distance_transform_edt, find_objects, label, maximum_filter, minimum_filter

import displays
from sheets import KINDS, PX

WALL, TRIM, GLASS, FRAME, DOOR, OPENING, SIGN, METAL, OFF = map(
    KINDS.index, ('wall', 'trim', 'glass', 'frame', 'door', 'opening', 'sign', 'metalwork', 'not the building'))
HEIGHT, WIDTH = 18, 6


def agreement(sheet, hide, depth, at):
    """Best pair of clear views of a patch at the proposed depth, and on the wall.

    Project a 35 cm patch from the cell centre back onto each unrolled
    photograph. Remove offset and gain separately per patch. A pair with
    nearly the same direction, no texture or a covered centre says nothing.
    """
    y, x = np.nonzero(at)
    scores = np.zeros((2, *depth.shape), np.float32)
    if not len(y):
        return scores
    dy, dx = np.indices((7, 7), dtype=np.float32).reshape(2, -1) - 3
    patches, slopes = [], []
    for rgb, seen, mask, rays in zip(sheet['rgb'], sheet['seen'], hide, sheet['ray']):
        ray = rays[y, x].astype(np.float32)
        du, dv, out = ray.T
        good = np.isfinite(ray).all(1) & (out > .3)
        slope = np.where(good, du / np.where(good, out, 1), 0)
        rise = np.where(good, dv / np.where(good, out, 1), 0)
        slopes.append(slope)
        grey = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
        clear = (seen & ~mask).astype(np.uint8)
        pair = []
        for d in (depth[y, x], 0):
            u = ((x + .5 - d * slope) * PX - .5).astype(np.float32)[:, None] + dx * (PX / 2)
            v = ((y + .5 + d * rise) * PX - .5).astype(np.float32)[:, None] + dy * (PX / 2)
            ok = cv2.remap(clear, u, v, cv2.INTER_NEAREST)
            on = good & (ok[:, 24] > 0) & (ok.sum(1) >= 40)
            p = cv2.remap(grey, u, v, cv2.INTER_LINEAR).astype(np.float32)
            p = (p - (p * ok).sum(1, keepdims=True) / np.maximum(ok.sum(1, keepdims=True), 1)) * ok
            length = np.linalg.norm(p, axis=1)
            p /= np.maximum(length, 1)[:, None]
            p[~on | (length < 7 * 4)] = 0
            pair.append(p)
        patches.append(np.stack(pair))
    for j, pair in enumerate(patches):
        for i in range(j):
            q = np.einsum('ijk,ijk->ij', pair, patches[i])
            q[:, np.abs(slopes[i] - slopes[j]) < .25] = 0
            scores[:, y, x] = np.maximum(scores[:, y, x], q)
    return scores


def pieces(mask):
    owner, _ = label(mask)
    for i, box in enumerate(find_objects(owner), 1):
        yield box, owner == i


def approaches(kind, depth, blind, unknown):
    """Continue a recessed door plane to the foot, through any projecting threshold."""
    if len(kind) < HEIGHT:
        return
    k, d = kind[-26:], depth[-26:]
    way = np.isin(k, [DOOR, OPENING]) & (d <= -3) & ~blind[-26:]
    # A glazed light can interrupt a leaf, both across and along it.
    core = (way | ((k == GLASS) & (d <= -3) & ~blind[-26:])).sum(0) >= HEIGHT // 2
    # A hidden threshold does not close a visible entrance. A whole
    # stretch marked for completion always stays closed.
    core &= ~(blind[-HEIGHT:-4].any(0) | unknown[-HEIGHT:].any(0))
    core &= maximum_filter(way.sum(0), size=WIDTH) >= HEIGHT // 2
    for x0, x1 in np.flatnonzero(np.diff(np.r_[False, core, False])).reshape(-1, 2):
        if x1 - x0 < WIDTH or not way[:, x0:x1].any():
            continue
        # Broad recesses can share a pier. Only continue the best
        # supported width into the threshold.
        votes = np.convolve(way[:, x0:x1].sum(0), np.ones(WIDTH), mode='valid')
        best = votes == votes.max()
        middle = (len(votes) - 1) / 2
        x0 += int(np.argmin(np.where(best, np.abs(np.arange(len(votes)) - middle), np.inf)))
        x1 = x0 + WIDTH
        plane = np.median(d[:, x0:x1][way[:, x0:x1]])
        foot = np.s_[-HEIGHT:, x0:x1]
        # Keep the leaf and its lights. A missing answer here would borrow
        # a flush wall again when folded, so carry the cut explicitly.
        k[foot][np.isin(k[foot], [0, OFF]) | blind[foot]] = WALL
        blind[foot] = False
        d[foot] = np.minimum(d[foot], round(plane))
        yield x0, x1, round(plane)


def glaze(k, d, colour, net, pane, near, covered, support):
    """Replace unsupported fragments inside the glazing with their nearest pane."""
    goods = np.zeros_like(pane)
    nearest = tuple(distance_transform_edt(~pane, return_distances=False, return_indices=True))
    for kind in (SIGN, DOOR, TRIM, WALL):
        for box, part in pieces((k == kind) & ~covered):
            y, x = box
            if not (part & near).any() or y.start == 0:
                continue
            # Don't mistake a jamb, a whole leaf or a field of wall
            # under a sill for an object suspended in the glazing.
            if kind != SIGN and (y.stop - y.start >= HEIGHT // 2 or near[part].mean() < .9):
                continue
            if kind in (TRIM, WALL) and not (pane[:y.start, x].any() and pane[y.stop:, x].any()):
                continue
            if kind == SIGN and x.stop - x.start >= 4 * (y.stop - y.start):
                continue  # a fascia spanning several panes, outside a single display
            confidence = (net['chance'][-len(k):, :, kind][part].mean() if 'chance' in net
                          else (net['kind'][-len(k):][part] == kind).mean())
            if part.sum() >= 10 and confidence >= .5 and (support[part] >= .45).mean() >= .15:
                # Multiple patches can touch a real sign. Keep the rows
                # that carry the vote instead of the entire joined pile.
                if kind in (WALL, TRIM):
                    goods |= part
                if kind != SIGN or y.stop - y.start < HEIGHT // 2 or 'chance' not in net:
                    continue
                votes = net['chance'][-len(k):, :, kind] * part
                weak = votes.sum(1) < .55 * part.sum(1)
                part = part & weak[:, None]
            k[part] = GLASS
            d[part] = d[nearest][part]
            colour[part] = colour[nearest][part]
    return goods


def refine(answer, net, sheet, hide, blind, views):
    """Resolve geometry before measuring paints. Return inferred cells and regions still to complete."""
    h, w = answer['kind'].shape
    start = max(h - 32, 0)
    k, d = answer['kind'][start:], answer['out'][start:]
    old, before = k.copy(), d.copy()
    covered = blind[start:]
    clear = (sheet['seen'][:, start * PX:] & ~hide[:, start * PX:]).reshape(len(views), len(k), PX, w, PX)
    visible = clear.sum((2, 4)) >= PX * PX // 2
    records = []
    unknown = np.zeros_like(covered)

    def close(box, why, screen=False):
        y, x = box
        covered[box] = unknown[box] = True
        blocked = [v for v, ok in zip(views, visible[:, y, x]) if ok.mean() < .5]
        records.append(dict(box=[x.start, start + y.start, x.stop, start + y.stop],
                            why=why, blocked=views if screen else blocked, masked=blocked))

    # A few holes in an obstruction are not a reading of a wall. Use the
    # contiguous core so a diagonal tree doesn't blank the whole shop.
    unseen = ~visible.any(0)
    hidden = maximum_filter(minimum_filter(unseen, size=WIDTH, mode='constant'), size=WIDTH, origin=-1)
    for box, part in pieces(hidden):
        if part.sum() >= WIDTH * HEIGHT and part[box].mean() >= .75:
            close(box, 'no clear view')
    pane = (k == GLASS) & ~covered
    near = maximum_filter(pane, size=9)
    at = np.zeros((h, w), bool)
    at[start:] = ((d > 0) | (k == METAL) | ((k != GLASS) & near)) & ~covered
    support, wall = agreement(sheet, hide, answer['out'], at)[:, start:]
    # A broad screen reaching the foot, with incompatible depths, hides
    # the shop even if the views clearly show the screen itself.
    for box, part in pieces(k == METAL):
        y, x = box
        if (y.stop >= len(k) - 2 and y.stop - y.start >= HEIGHT and x.stop - x.start >= WIDTH
                and part[box].mean() > .75 and (support[part] >= .6).mean() < .75
                and np.percentile(d[part], 10) < 0 and np.percentile(d[part], 90) >= 2):
            close((slice(y.start, len(k)), x), 'shop hidden by screen', screen=True)

    # A projection must explain the views better than a flush surface.
    for kind in np.unique(k[d > 0]):
        for _, part in pieces((d > 0) & ~covered & (k == kind)):
            if (support[part] >= np.maximum(.6, wall[part] + .05)).mean() < .2:
                d[part] = 0

    goods = np.zeros_like(pane)
    if pane.any():
        goods = glaze(k, d, answer['colour'][start:], net, pane, near, covered, support)
    was_blind = covered.copy()
    answer['approaches'] = np.array(list(approaches(k, d, covered, unknown)), np.int32).reshape(-1, 3)
    display = np.zeros((h, w), bool)
    display[start:] = displays.fit(k, d, answer['colour'][start:], covered,
                                   sheet.get('turn', np.zeros(w)), support, goods)
    if display.any():
        displays.continue_members(answer['kind'], display, blind)
        answer['display'] = display.astype(np.uint8)
    guessed = np.zeros((h, w), bool)
    guessed[start:] = (k != old) | (d != before) | (was_blind != covered)
    return guessed, records
