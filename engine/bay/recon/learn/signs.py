"""Shop names as they are: the printed face of every sign on a street, measured on its wall and hung as a picture.

Lettering is too fine for 10 cm cells. The wall sheets (sheets.py) hold it at 1.25 cm a pixel in up to twelve views, so each
area the net calls `sign` becomes one flat board of cells in the sign's own colour, and a face in front of it that shows what
the views agree is printed there. A name is part of the building (release/v1-vision.md): it goes to OUT/names/names.json, a list
of its own in the form of an advertising placement (README, "Shop names"), and never into placements.json.

    hang(out, sheets, masks, read, mask, reserved, root)     # street.py's one call: boards into OUT/*.npz, the list, the pictures
    signs.py ANSWERS SHEETS MASKS OUT                        # the same over a copy of answers street.py has painted, for a look

How a face is made
    area     touching `sign` cells on one face of the wall, LEAST or more of them
    out      how far it stands out of the wall line: lidar where it has returns there, else where the views agree best
    outline  the straight edges in the views laid on each other, near the area. A ragged area only says where to look
    views    laid on the sign's own plane, moved onto the sharpest one by what is printed, evened in light
    picture  at each place the views that agree with the middle one, the sharp ones first: a blurred patch is not sharp, and a
             pole, a wire or a person stands somewhere else in every view
    refused  with a reason, and left a plain board, where the print of one half of the views is not that of the other half
Nothing is read, drawn or guessed here: a face holds only what its views show. The list names its views, not what it says."""
import argparse
import json
import math
import shutil
import sys
from pathlib import Path

import cv2
import numpy as np

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent)]
import blades  # noqa: E402
import placements  # noqa: E402
import real  # noqa: E402
from measured import linear, middle  # noqa: E402
from sheets import KINDS, PX  # noqa: E402

SIGN, GLASS, NOT = (KINDS.index(k) for k in ('sign', 'glass', 'not the building'))
CELL = .1
LEAST = 12              # cells, 0.12 m2. Below this a sign is a sticker
PARTY = 4.2             # metres: an end face shorter than this is a party wall's stub
FINE = 2                # pixels of a face for one of the sheet: 0.6 cm
ROOM = 6                # cells round an area in which its edges are looked for
SLIP = 1.2              # cells: how far a view may lie off on a sign. The cameras are good to a few centimetres, the plane less so.
                        # More, and a name slides onto its next letter
SURE = .75              # so alike that no other depth is tried, and what two or three views have to be
SAME = .66              # how alike the print of the two halves of the views has to be
PROUD = .012            # metres between a face and the foremost corner of the cells behind it
STEADY = .25            # a view whose print is less like the reference's than this shows something else, or was moved wrongly
STANDS = .12            # how much better the print must agree at another depth before it is believed over the survey's
PROUDER = .25           # metres. What agrees only further from the wall than this is an awning's edge, a blade, a van or a thing in the room
RIM = .5                # cells of its board that show beside a face at the least
HIDDEN = .15            # the share of a face that may be clear in no view
PRINTED = .2            # the share of a face, its rim left out, that has to have print on it. Plain wall with a seam has an eighth
DARK = 75               # a pane, sRGB: print on anything lighter is on a board
UNLIKE = 38             # and how far from the pane's colour print is
LOST = .08              # the share of a face's print a matte may miss, more and the face stays a rectangle
EDGE = 18               # grey levels across three pixels: print, faint print too
PANES = .6              # past this share of glass in the cells round a sign, it is print on a window
CRISP = .2              # what there is to see at 1 cm for what there is at 4 cm: below this a picture is a smear
KEPT = .95              # the share of a seated face that has its board and nothing in front; the rim all of it
WHOLE = .7              # the share of a face that has to be left of it: less is not the sign
SAMPLE = .025           # metres between the places a face is tried against the built cells
INSET = .03             # and the first and last of them this far in from its edges, as check_names.py has its corners


def areas(kind, turn):
    """Boxes (top, left, bottom, right) of touching sign cells on one face of the wall, and how many cells."""
    got = []
    for face in np.unique(turn):
        on = ((kind == SIGN) & (turn == face)).astype(np.uint8)
        _, _, rows, _ = cv2.connectedComponentsWithStats(on, connectivity=8)
        got += [(int(y), int(x), int(y + h), int(x + w), int(n), int(face)) for x, y, w, h, n in rows[1:] if n >= LEAST]
    return sorted(got)


def laid(sheet, hide, v, box, out, fine=FINE):
    """One view of the rectangle `box` (cells, may be fractions) that stands `out` metres out of the wall line: the picture,
    FINE pixels a sheet pixel, and where it really shows the place."""
    t, l, b, r = box
    k = PX * fine
    h, w = round((b - t) * k), round((r - l) * k)
    x, y = np.meshgrid(l + (np.arange(w) + .5) / k, t + (np.arange(h) + .5) / k)
    x, y = x.astype(np.float32), y.astype(np.float32)
    ray = cv2.remap(sheet['ray'][v].astype(np.float32), x - .5, y - .5, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    front = np.where(ray[..., 2] > .15, ray[..., 2], np.nan)
    u = ((x - out / CELL * ray[..., 0] / front) * PX - .5).astype(np.float32)
    s = ((y + out / CELL * ray[..., 1] / front) * PX - .5).astype(np.float32)
    good = np.isfinite(u) & np.isfinite(s)
    u, s = np.where(good, u, -9), np.where(good, s, -9)
    clear = (sheet['seen'][v] & ~hide[v]).astype(np.uint8)
    img = cv2.remap(sheet['rgb'][v], u, s, cv2.INTER_CUBIC, borderMode=cv2.BORDER_CONSTANT)
    return img, cv2.remap(clear, u, s, cv2.INTER_NEAREST, borderMode=cv2.BORDER_CONSTANT) > 0


def print_of(img):
    """What is printed, with the light taken out: the fine part of the brightness."""
    g = cv2.cvtColor(img, cv2.COLOR_RGB2GRAY).astype(np.float32) if img.ndim == 3 else img.astype(np.float32)
    return cv2.GaussianBlur(g, (0, 0), 1.2) - cv2.GaussianBlur(g, (0, 0), 14)


def alike(a, b, on):
    """Correlation of two prints where both are seen."""
    if on.sum() < 200:
        return -1.
    a, b = a[on] - a[on].mean(), b[on] - b[on].mean()
    return float((a * b).sum() / max(np.sqrt((a * a).sum() * (b * b).sum()), 1e-6))


def onto(img, clear, ref, seen, core):
    """Moves a view onto the reference by what is printed inside `core` (pixels: top, left, bottom, right), not by the wall round
    it, which stands at another depth: whole pixels by search, then a small affine move, or only a shift where the core is small."""
    far = int(SLIP * PX * FINE)
    t, l, b_, r = core
    a, b = print_of(img), print_of(ref)
    a, b = np.where(clear, a, 0), np.where(seen, b, 0)
    h, w = b.shape
    score = cv2.matchTemplate(cv2.copyMakeBorder(a, far, far, far, far, cv2.BORDER_CONSTANT)[t:b_ + 2 * far, l:r + 2 * far], b[t:b_, l:r], cv2.TM_CCORR_NORMED)
    if not np.isfinite(score).all():
        return None
    _, _, _, (dx, dy) = cv2.minMaxLoc(score)
    M = np.float32([[1, 0, dx - far], [0, 1, dy - far]])
    on = np.zeros((h, w), np.uint8)
    on[t:b_, l:r] = seen[t:b_, l:r]
    small = min(b_ - t, r - l) < 8 * PX * FINE
    try:
        _, fine = cv2.findTransformECC(b, a, M.copy(), cv2.MOTION_TRANSLATION if small else cv2.MOTION_AFFINE, (3, 40, 1e-4), on, 5)
        corners = np.float64([[l, t, 1], [r, t, 1], [r, b_, 1], [l, b_, 1]])
        if np.abs(corners @ (fine - M).T).max() < PX * FINE * .8:
            M = fine
    except cv2.error:
        pass
    flag = cv2.WARP_INVERSE_MAP
    return (cv2.warpAffine(img, M, (w, h), flags=cv2.INTER_CUBIC | flag, borderMode=cv2.BORDER_REPLICATE),
            cv2.warpAffine(clear.astype(np.uint8), M, (w, h), flags=cv2.INTER_NEAREST | flag) > 0, M)


def sharpness(img, clear):
    g = cv2.GaussianBlur(cv2.cvtColor(img, cv2.COLOR_RGB2GRAY).astype(np.float32), (0, 0), 1.)
    e = np.hypot(cv2.Sobel(g, cv2.CV_32F, 1, 0), cv2.Sobel(g, cv2.CV_32F, 0, 1))
    return float(np.sqrt((e[clear] ** 2).mean()) / (g[clear].mean() + 8)) if clear.any() else 0.


def even(img, ref, on):
    """The view in the light of the reference: one gain and one lift a channel, fitted to what both show."""
    got = np.empty(img.shape, np.float32)
    for c in range(3):
        a, b = img[..., c][on].astype(np.float32), ref[..., c][on].astype(np.float32)
        qa, qb = np.percentile(a, [15, 50, 85]), np.percentile(b, [15, 50, 85])
        gain = np.clip((qb[2] - qb[0] + 4) / (qa[2] - qa[0] + 4), .4, 2.5)
        got[..., c] = (img[..., c] - qa[1]) * gain + qb[1]
    return got


def stack(sheet, hide, box, out, area, lay=None):
    """The views of a rectangle on its own plane, moved onto the sharpest: (view, picture, clear, sharpness, the move), the sharpest first."""
    got = []
    k = PX * FINE
    core = (round(max(area[0] - box[0] - 1.5, 0) * k), round(max(area[1] - box[1] - 1.5, 0) * k),
            round((min(area[2] + 1.5, box[2]) - box[0]) * k), round((min(area[3] + 1.5, box[3]) - box[1]) * k))
    on = np.s_[core[0]:core[2], core[1]:core[3]]
    for v in range(len(sheet['rgb'])):
        img, clear = (lay or laid)(sheet, hide, v, box, out)
        if clear[on].mean() > .5:
            got.append((v, img, clear, sharpness(img[on], clear[on])))
    got.sort(key=lambda g: -g[3] * g[2][on].mean())
    if not got:
        return []
    # the reference is the sharp view the others agree with, not merely the sharpest: that may show a pole
    best = None
    for first in got[:3]:
        moved = [(*first, np.eye(2, 3, dtype=np.float32))]
        for v, img, clear, s in got:
            if v == first[0]:
                continue
            new = onto(img, clear, first[1], first[2], core)
            both = new and new[1][on] & first[2][on]
            if new and both.mean() > .35 and alike(print_of(new[0])[on], print_of(first[1])[on], both) > STEADY:
                moved.append((v, *new[:2], s, new[2]))
        score = sorted((alike(print_of(m[1])[on], print_of(first[1])[on], m[2][on] & first[2][on]) for m in moved[1:]), reverse=True)
        score = float(np.mean(score[:5])) if score else 0.
        if best is None or score > best[0]:
            best = score, first, moved
    _, first, moved = best
    ref, inside = first[1], np.zeros(first[2].shape, bool)
    inside[on] = True
    inside |= not (inside & first[2]).any()
    return [(v, img.astype(np.float32) if v == first[0] else even(img, ref, clear & first[2] & inside), clear, s, M) for v, img, clear, s, M in moved]


def compose(views, top=9):
    """One picture of several laid on each other, as the docstring says, and how many views hold each place."""
    views = views[:1] + sorted(views[1:], key=lambda g: -g[3])[:top - 1]
    img, clear = np.stack([g[1] for g in views]), np.stack([g[2] for g in views])
    crisp = np.array([g[3] for g in views])
    w = np.where(clear, (crisp / crisp.max())[:, None, None] ** 2 + 1e-3, 1e-9)
    mid = np.stack([middle(img[..., c], w) for c in range(3)], -1)
    soft = lambda q, s: cv2.GaussianBlur(q, (0, 0), s)
    edge, off = [], []
    for p in img:
        g = p.mean(-1)
        e = soft(g, .8)
        edge.append(soft(np.hypot(cv2.Sobel(e, cv2.CV_32F, 1, 0), cv2.Sobel(e, cv2.CV_32F, 0, 1)), 6))
        off.append(soft(np.abs(soft(p, 2.) - soft(mid.astype(np.float32), 2.)).mean(-1), 3))
    edge, off = np.stack(edge), np.stack(off)
    weight = np.where(clear, 1, 1e-6) * np.exp(-(off / 14) ** 2) * (edge / (edge.max(0) + 1e-3) + .05) ** 3 * (crisp / crisp.max())[:, None, None] ** 2
    weight = weight + 1e-9 * w
    return np.clip((img * weight[..., None]).sum(0) / weight.sum(0)[..., None], 0, 255).astype(np.uint8), (clear & (off < 14)).sum(0)


def halves(views):
    """How alike the print is that each half of the views gives by itself."""
    if len(views) < 2:
        return 0.
    order = views[:1] + sorted(views[1:], key=lambda g: -g[3])
    (a, m), (b, n) = compose(order[0:8:2]), compose(order[1:8:2])
    return alike(print_of(a), print_of(b), (m > 0) & (n > 0))


def stands(sheet, hide, box, relief, said):
    """How far out of the wall line it may stand, in metres: as the survey or the net has it, who says so, and where the views
    agree best when nothing but depth is tried."""
    t, l, b, r = (int(q) for q in box)
    back = relief[t:b, l:r]
    back = back[np.isfinite(back)]
    if len(back) >= 5 and np.median(np.abs(back - np.median(back))) < .08 and abs(np.median(back)) < .5:
        wall, by = float(np.median(back)), 'lidar'
    else:
        wall, by = said, 'net'
    best = -1., wall
    for out in np.arange(-.4, 1.61, .1):
        imgs = [laid(sheet, hide, v, box, out, 1) for v in range(len(sheet['rgb']))]
        imgs = sorted(((i, c, sharpness(i, c)) for i, c in imgs if c.mean() > .5), key=lambda g: -g[2])[:6]
        prints = [print_of(i) for i, _, _ in imgs]
        pair = [alike(prints[i], prints[j], imgs[i][1] & imgs[j][1]) for i in range(len(imgs)) for j in range(i)]
        if pair:
            best = max(best, (float(np.mean(pair)), round(float(out), 2)))
    return wall, by, best[1]


def outline(img, area, box):
    """The sign's rectangle in cells (top, left, bottom, right) and how much of it is straight edges: 1 all four sides.

    Each side goes where a straight edge runs its whole length and little print crosses it, so that no letter is cut."""
    k = PX * FINE
    g = cv2.GaussianBlur(cv2.cvtColor(img, cv2.COLOR_RGB2GRAY).astype(np.float32), (0, 0), 1.2)
    gx, gy = np.abs(cv2.Sobel(g, cv2.CV_32F, 1, 0)), np.abs(cv2.Sobel(g, cv2.CV_32F, 0, 1))
    t, l, b, r = ((area[i] - box[i % 2]) * k for i in range(4))
    got, sure = [], 0
    for at, upright, (lo, hi), outward in ((t, False, (l, r), -1), (l, True, (t, b), -1), (b, False, (l, r), 1), (r, True, (t, b), 1)):
        edge, cross = (gx, gy) if upright else (gy.T, gx.T)
        edge, cross = edge[max(int(lo), 0):max(int(hi), 8)], cross[max(int(lo), 0):max(int(hi), 8)]
        parts = np.array_split(edge / (edge.max(1, keepdims=True) + 12), 8)
        line = np.sort([q.mean(0) for q in parts], 0)[:4].mean(0)
        line = cv2.dilate(line.reshape(1, -1), np.ones((1, 3)))[0]
        cross = cv2.GaussianBlur(cross.mean(0).reshape(1, -1), (0, 0), 1.5)[0]
        cross = cross / (cross[max(int(min(at, at - outward * 4 * k)), 0):int(max(at, at - outward * 4 * k)) + 1].mean() + 2)
        p = np.arange(len(line))
        past = (p - at) * outward / k             # cells further out than the area
        ok = (past <= ROOM - .25) & (past >= -min(2.5, .3 * (hi - lo) / k + 1))
        score = np.where(ok, 1.2 * line - .6 * np.minimum(cross, 1.5) - np.where(past > 0, .06 * past, -.2 * past), -9)
        best = int(score.argmax())
        sure += line[best] > .3
        got.append(best + .5)
    t, l, b, r = got
    return (t / k + box[0], l / k + box[1], b / k + box[0], r / k + box[1]), sure / 4


def printed(img):
    """The share of a picture that has print on it, its rim left out."""
    h, w = img.shape[:2]
    return float((np.abs(print_of(img))[h // 10:h - h // 10, w // 20:w - w // 20] > 10).mean())


def ground(img):
    """The colour of the board itself, sRGB: the commonest one, so that print does not count."""
    q = img.reshape(-1, 3)
    bins = (q // 24).astype(int) @ np.array([1, 16, 256])
    n = np.bincount(bins)
    return np.median(q[bins == n.argmax()], 0)


def srgb(c):
    return np.where(c <= .0031308, 12.92 * c, 1.055 * np.maximum(c, 1e-9) ** (1 / 2.4) - .055)


def light(sheet, hide, v, answer, area):
    """What turns a view's linear colours into the cells' paints: one gain a channel, from the wall and trim round the sign.
    The whole wall where too little of that is seen."""
    kind = answer['kind']
    use = np.isin(kind, [KINDS.index(k) for k in ('wall', 'trim', 'frame', 'door', 'shutter')])
    clear = (sheet['seen'][v] & ~hide[v]).reshape(len(kind), PX, -1, PX).mean((1, 3)) > .8
    near = np.zeros(kind.shape, bool)
    near[max(area[0] - 15, 0):area[2] + 15, max(area[1] - 25, 0):area[3] + 25] = True
    on = use & clear & near
    if on.sum() < 60:
        on = use & clear
    if on.sum() < 20:
        return np.ones(3)
    seen = np.median(sheet['rgb'][v].reshape(len(kind), PX, -1, PX, 3).transpose(0, 2, 1, 3, 4)[on].reshape(-1, PX * PX, 3), 1)
    ratio = np.log(np.maximum(answer['colour'][on].astype(float), .002)) - np.log(np.maximum(linear(seen.astype(np.uint8)), 1e-3))
    gain = np.median(ratio, 0)
    return np.exp(np.clip(np.clip(gain, gain.mean() - .3, gain.mean() + .3), -1.5, 2.5))


def lit(img, gain):
    """The picture as paint, sRGB, and the colour of its board, linear."""
    bright = np.percentile(linear(img) * gain, 99)
    gain = gain * min(1, .85 / max(bright, 1e-3))
    got = np.clip(linear(img) * gain, 0, 1)
    return (srgb(got) * 255 + .5).astype(np.uint8), np.clip(linear(ground(img).astype(np.uint8)) * gain, .004, .95)


def letters(img):
    """How solid each pixel is where a face is letters straight on glass: the print that is lighter than what is
    round it. None where it does not fall into letters and nothing."""
    g = img.max(-1).astype(np.float32)          # a blue or a red is as much a letter as a white
    off = cv2.GaussianBlur(g, (0, 0), .8) - cv2.medianBlur(g.astype(np.uint8), min(2 * (min(g.shape) // 3) + 1, 255)).astype(np.float32)
    if abs(np.percentile(off, 2)) > np.percentile(off, 98):
        return None             # dark letters need a light board behind them
    top = np.percentile(off, 98.5)
    if top < 25:
        return None
    on = (off > .45 * top).astype(np.uint8)
    n, of, rows, _ = cv2.connectedComponentsWithStats(on, connectivity=8)
    tall = np.array([rows[i][3] for i in range(n)])
    tall[0] = 0
    keep = np.isin(of, np.flatnonzero((tall >= .35 * np.percentile(tall[1:], 90)) & (rows[:, 4] > 12))) if n > 1 else on > 0
    if not .03 < keep.mean() < .5:
        return None
    # what is left beside the letters has to be pane: dark, and with hardly anything to see on it
    rest, fine = cv2.dilate(keep.astype(np.uint8), np.ones((7, 7))) == 0, np.abs(print_of(img))
    if rest.sum() < .2 * rest.size or fine[rest].mean() > .22 * fine[keep].mean():
        return None
    if ((img.max(-1).astype(int) - img.min(-1))[rest] > 60).mean() > .01:
        return None             # something coloured would be left out: half a sign is not the sign
    return cv2.GaussianBlur(np.clip((off / top - .25) / .4, 0, 1) * cv2.dilate(keep.astype(np.uint8), np.ones((3, 3))), (0, 0), .6)


def only_print(img, inner):
    """Of print on a dark pane, only the print: (how solid each pixel is, its box in `img`), of the pieces that lie mostly in
    `inner` (top, left, bottom, right: the face its edges gave), whole. None where what is round it is no dark pane, a str why
    not where the print runs out of `img`."""
    from scipy.ndimage import binary_fill_holes
    t, l, b, r = (max(q, 0) for q in inner)
    part = img[t:b, l:r].astype(float)
    edge = max(min(part.shape[:2]) // 12, 2)
    rim = np.concatenate([part[:edge].reshape(-1, 3), part[-edge:].reshape(-1, 3), part[:, :edge].reshape(-1, 3), part[:, -edge:].reshape(-1, 3)])
    pane = np.median(rim, 0)
    if pane.mean() > DARK or (np.abs(rim - pane).max(1) < UNLIKE).mean() < .6:
        return None
    on = (np.abs(cv2.GaussianBlur(img, (0, 0), 1.).astype(float) - pane).max(2) > UNLIKE).astype(np.uint8)
    on = binary_fill_holes(cv2.morphologyEx(on, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))).astype(np.uint8)
    n, of, rows, _ = cv2.connectedComponentsWithStats(on, connectivity=8)
    mine = np.zeros(on.shape, bool)
    mine[t:b, l:r] = True
    keep = [i for i in range(1, n) if rows[i, 4] >= 60 and mine[of == i].mean() > .5]
    if not keep:
        return None
    solid = np.isin(of, keep)
    ys, xs = np.nonzero(solid)
    y0, x0, y1, x1 = ys.min(), xs.min(), ys.max() + 1, xs.max() + 1
    if y0 < 1 or x0 < 1 or y1 > on.shape[0] - 1 or x1 > on.shape[1] - 1:
        return 'its print runs further than can be followed'
    # nothing printed inside the face may be left behind
    printed_ = np.zeros(on.shape, bool)
    edges = cv2.morphologyEx(cv2.GaussianBlur(cv2.cvtColor(img, cv2.COLOR_RGB2GRAY), (0, 0), .8), cv2.MORPH_GRADIENT, np.ones((3, 3), np.uint8))
    printed_[t:b, l:r] = edges[t:b, l:r] > EDGE
    if not .05 < solid[y0:y1, x0:x1].mean() < .92 or (printed_ & ~cv2.dilate(solid.astype(np.uint8), np.ones((5, 5))).astype(bool)).sum() > LOST * printed_.sum():
        return None
    return cv2.GaussianBlur(solid.astype(np.float32), (0, 0), .7)[y0:y1, x0:x1], (int(y0), int(x0), int(y1), int(x1))


def beside(kind, box):
    """The kinds of the cells right round a box."""
    t, l, b, r = box
    ring = np.zeros(kind.shape, bool)
    ring[max(t - 1, 0):b + 1, max(l - 1, 0):r + 1] = True
    ring[t:b, l:r] = False
    return kind[ring & (kind != SIGN)]


def panes(answer, box):
    """The colour of the panes round a box of cells, linear, or None where there is hardly any."""
    t, l, b, r = box
    ring = np.zeros(answer['kind'].shape, bool)
    ring[max(t - 3, 0):b + 3, max(l - 3, 0):r + 3] = True
    ring[t:b, l:r] = False
    ring &= answer['kind'] == GLASS
    return np.median(answer['colour'][ring].astype(float), 0) if ring.sum() >= 4 else None


def joined(rows):
    """Areas of one face that stand in one row with a crack between them are one sign: a post in front of it, or a bad seam."""
    rows = list(rows)
    again = True
    while again:
        again = False
        for i, a in enumerate(rows):
            for j, b in enumerate(rows[i + 1:], i + 1):
                both = min(a[2], b[2]) - max(a[0], b[0])
                if a[5] == b[5] and both > .7 * max(a[2] - a[0], b[2] - b[0]) and max(a[1], b[1]) - min(a[3], b[3]) <= 3:
                    rows[i] = (min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3]), a[4] + b[4], a[5])
                    del rows[j]
                    again = True
                    break
            if again:
                break
    return rows


def fill(answer, on):
    """Cells that are no sign after all take what is nearest them."""
    from scipy.ndimage import distance_transform_edt
    good = ~on & ~np.isin(answer['kind'], [SIGN, 0, NOT, KINDS.index('opening')])
    if on.any() and good.any():
        near = tuple(distance_transform_edt(~good, return_distances=False, return_indices=True)[:, on])
        for key in ('kind', 'out', 'colour'):
            answer[key][on] = answer[key][near]


def crop(img, high, low, top, left, right, a0, a1):
    """The part of a picture that spans `low`..`high` by `left`..`right` metres which lies under `top` and between `a0` and `a1`."""
    h, w = img.shape[:2]
    y, x0, x1 = round((high - top) / (high - low) * h), round((a0 - left) / (right - left) * w), round((a1 - left) / (right - left) * w)
    return img[max(y, 0):, max(x0, 0):max(x1, 1)] if y < h - 8 else img


def board(answer, box, out, paint):
    """One flat board of one colour. `display`, what a shop window has behind it, stays: shop_support.py props the front up by it."""
    t, l, b, r = box
    answer['kind'][t:b, l:r], answer['out'][t:b, l:r], answer['colour'][t:b, l:r] = SIGN, out, paint


def face_at(wall, rect, face, out):
    """The list's `face` for a rectangle of the strip, in metres along and NAVD88 up, that stands `out` metres out of the wall line."""
    low, high, a0, a1 = rect
    xz = wall.p[face] + ((a0 + a1) / 2 - wall.start[face]) * wall.t[face] + out * wall.n[face]
    n = wall.n[face]
    return {'centre': [round(float(q), 3) for q in (xz[0], (low + high) / 2, xz[1])], 'turn': round(math.degrees(math.atan2(n[0], -n[1])) % 360, 2),
            'tilt': 0., 'size': [round(a1 - a0, 3), round(high - low, 3)]}


def one(sheet, hide, answer, relief, wall, area):
    """One sign: {'why': ...}, or its rectangle, picture, depth and views."""
    t, l, b, r, n, face = area
    kind = answer['kind']
    h, w = kind.shape
    ends = 0, len(wall.length) - 1
    main = max(range(1, ends[1]), key=lambda f: wall.length[f], default=0)
    if face in ends and abs(wall.n[face] @ wall.n[main]) < .5 and wall.length[face] < PARTY:
        return {'why': 'on the party wall: what is seen there hangs next door'}
    c0, c1 = span(wall, face)
    if c1 - c0 < 3:
        return {'why': 'on a return under 30 cm wide'}
    box = max(t - ROOM, 0), max(l - ROOM, c0), min(b + ROOM, h), min(r + ROOM, c1, w)
    mine = kind[t:b, l:r] == SIGN
    tight = max(t - 2, 0), max(l - 2, c0), min(b + 2, h), min(r + 2, c1, w)
    wall_at, by, best = stands(sheet, hide, tight, relief, float(np.median(answer['out'][t:b, l:r][mine])) / 10)
    here = face_of(sheet, hide, box, (t, l, b, r), wall_at)
    if abs(best - wall_at) > .07 and here.get('same', 0) < SURE:
        there = face_of(sheet, hide, box, (t, l, b, r), best)
        if there.get('same', 0) > max(here.get('same', 0) + STANDS, SAME):
            if abs(best - wall_at) > PROUDER:
                return {'why': f'what the views agree on stands {abs(best - wall_at):.1f} m {"in front of" if best > wall_at else "behind"} the wall'}
            here, wall_at, by = there, best, 'views'
    if by != 'lidar' and 'why' not in here:         # a wrong depth moves every view by its own angle: that says the right one
        more = round(float(np.clip(here['deeper'], -PROUDER, PROUDER)), 2)
        there = face_of(sheet, hide, box, (t, l, b, r), wall_at + more) if abs(more) > .03 else here
        if 'why' not in there and there['error'] < .8 * here['error']:
            here, wall_at, by = there, wall_at + more, 'views'
    return here | {'out': wall_at, 'by': by}


def deeper(sheet, views, put, at):
    """How much further out of the wall a sign stands than it was laid, in metres, from where each view (`put`, in cells) has it:
    a view at an angle shows what stands d further out moved by d times the slope of its ray."""
    ray = np.float64([sheet['ray'][v][min(int(at[0]), sheet['ray'].shape[1] - 1), min(int(at[1]), sheet['ray'].shape[2] - 1)] for v in views])
    slope = np.c_[-ray[:, 0], ray[:, 1]] / np.maximum(ray[:, 2:], .15)
    slope, put = slope - np.median(slope, 0), put - np.median(put, 0)
    each = (slope * put).sum(1) * CELL
    return float(each.sum() / max((slope ** 2).sum(), 1e-3))


def face_of(sheet, hide, box, area, out):
    """The face of an area that stands `out` metres out of the wall line, or why there is none."""
    views = stack(sheet, hide, box, out, area)
    if len(views) < 2:
        return {'why': 'only one view shows it, so nothing confirms it' if views else 'no view shows it'}
    wide, _ = compose(views)
    rect, sure = outline(wide, area, box)
    k = PX * FINE
    y0, x0, y1, x1 = (int(round((rect[i] - box[i % 2]) * k)) for i in range(4))
    if min(y1 - y0, x1 - x0) < 1.2 * k:
        return {'why': 'too narrow for its edges to be told'}
    cut = [(v, p[y0:y1, x0:x1], c[y0:y1, x0:x1], M) for v, p, c, _, M in views]
    cut = [(v, p, c, sharpness(np.clip(p, 0, 255).astype(np.uint8), c), M) for v, p, c, M in cut if c.mean() > .4]
    if len(cut) < 2:
        return {'why': 'only one view shows it whole, so nothing confirms it'}
    same = halves(cut)
    if same < (SAME if len(cut) > 3 else SURE):
        return {'why': f'the views do not agree on what is printed ({same:.2f})', 'same': same}
    img, _ = compose(cut)
    g = cv2.cvtColor(img, cv2.COLOR_RGB2GRAY).astype(np.float32)
    band = [cv2.GaussianBlur(g, (0, 0), q) for q in (1., 2., 4., 8.)]
    crisp = float((band[0] - band[1]).std() / ((band[2] - band[3]).std() + .5))
    if print_of(img).std() < 4:
        return {'why': 'nothing is printed on it that the views can show'}
    if crisp < CRISP:
        return {'why': f'every view of it is a smear ({crisp:.2f})', 'same': same}
    hidden = 1 - np.any([c for _, _, c, *_ in cut], 0).mean()
    if hidden > HIDDEN:
        return {'why': f'{hidden:.0%} of it is hidden in every view'}
    # every view puts the corners somewhere: the middle of them is the place, the widest pair the error
    at = np.float64([[x0, y0, 1], [x1, y0, 1], [x1, y1, 1], [x0, y1, 1]])
    put = np.stack([at @ np.float64(M).T for *_, M in cut])
    move = np.median(put.mean(1) - at[:, :2].mean(0), 0) / k
    error = np.linalg.norm(put[:, None] - put[None], axis=-1).max() / k * 10
    ring = beside(sheet['kinds'], area)
    glass = (ring == GLASS).mean() if len(ring) else 0
    # on a window only the print is the sign's, where it can be had whole
    pane = only_print(wide, (y0, x0, y1, x1)) if glass > PANES and letters(img) is None else None
    alpha = None
    if isinstance(pane, tuple):
        alpha, (y0, x0, y1, x1) = pane
        img, rect = wide[y0:y1, x0:x1], (box[0] + y0 / k, box[1] + x0 / k, box[0] + y1 / k, box[1] + x1 / k)
    t_, l_, b_, r_ = rect
    return {'rect': (rect[0] + move[1], rect[1] + move[0], rect[2] + move[1], rect[3] + move[0]), 'img': img, 'same': same, 'sure': sure,
            'crisp': crisp, 'hidden': hidden, 'error': error, 'glass': glass, 'alpha': alpha, 'light': views[0][0],
            'deeper': deeper(sheet, [v for v, *_ in cut], put.mean(1) / k, ((t_ + b_) / 2, (l_ + r_) / 2)), 'views': [v for v, *_ in cut], 'sharpest': max(cut, key=lambda g: g[3] * g[2].mean())[0]}


def span(wall, face):
    """The columns of a face."""
    return int(np.ceil(wall.start[face] * 10 - .01)), int(wall.start[face + 1] * 10 + .01)


def front(name, mass, answer, sheet, hide, views, relief, spec, cameras, meta, folder, host, review=None):
    """Hangs the signs of one wall. Changes `answer`. Returns (hung, refused). `review`: what the private review says of it."""
    review = review or {}
    h, w = answer['kind'].shape
    wall = real.Wall(spec, mass, h, w)
    top = math.floor(wall.y1 * 10 + 1e-6)       # the game's rows hang from here, the survey's from y1
    hung, refused = [], []
    taken = np.zeros((h, w), bool)
    ends = spec['masses'][mass].get('top')          # a stepped or sloping roof line, (along, height): the solid has no cells over it
    over = np.interp((np.arange(w) + .5) / 10, *np.transpose(ends)) if ends else np.full(w, np.inf)
    rows = joined(areas(answer['kind'], sheet['turn']))
    for area in sorted(rows, key=lambda q: -q[4]):
        t, l, b, r, n, face = area
        mine = np.zeros((h, w), bool)
        mine[t:b, l:r] = answer['kind'][t:b, l:r] == SIGN
        if (taken & mine).sum() > .5 * mine.sum():
            fill(answer, mine & ~taken)
            continue
        held = next((q['why'] for q in review.get('hold', []) if min(b, q['cells'][2]) > max(t, q['cells'][0])
                     and min(r, q['cells'][3]) > max(l, q['cells'][1])), None)
        if held:
            refused.append({'wall': f'{name}-{mass}', 'cells': [t, l, b, r], 'why': held})
            continue
        got = one(sheet | {'kinds': answer['kind']}, hide, answer, relief, wall, area)
        if 'why' not in got:
            y0, y1 = wall.y1 - got['rect'][2] * CELL, wall.y1 - got['rect'][0] * CELL
            a0, a1 = got['rect'][1] * CELL, got['rect'][3] * CELL
            # the board is never smaller than the face: rows are exact, columns stand askew on the grid, so RIM more at the sides
            c0, c1 = max(math.floor(a0 * 10 - RIM), span(wall, face)[0]), min(math.ceil(a1 * 10 + RIM), span(wall, face)[1])
            a0, a1 = max(a0, c0 / 10 + RIM * CELL), min(a1, c1 / 10 - RIM * CELL)
            roof = math.floor(over[c0:c1].min() * 10) / 10 if np.isfinite(over[c0:c1]).all() else y1
            high = min(y1, roof, top / 10)
            span_ = wall.y1 - got['rect'][0] * CELL, y0, high, got['rect'][1] * CELL, got['rect'][3] * CELL, a0, a1
            got['img'] = crop(got['img'], *span_)
            if got['alpha'] is not None:
                got['alpha'] = crop(got['alpha'], *span_)
            y1, whole = high, y1 - y0
            box = max(math.floor(top - y1 * 10 + 1e-6), 0), c0, min(math.ceil(top - y0 * 10 - 1e-6), h), c1
            if y1 - y0 < WHOLE * whole:
                got = {'why': 'most of it stands over the roof line'}
            elif taken[box[0]:box[2], box[1]:box[3]].any():
                got = {'why': 'it runs into another sign'}
            elif 'approaches' in answer and any(box[1] < q[1] and box[3] > q[0] and box[2] > h - 22 for q in np.asarray(answer['approaches']).tolist()):
                got = {'why': 'it would close an entry'}
        if 'why' in got:
            refused.append({'wall': f'{name}-{mass}', 'cells': [t, l, b, r], 'why': got['why']})
            continue
        img, paint = lit(got['img'], light(sheet, hide, got['light'], answer, area))
        if printed(img) < PRINTED:
            refused.append({'wall': f'{name}-{mass}', 'cells': [t, l, b, r], 'why': 'next to nothing is printed on it'})
            continue
        window = got['glass'] > PANES           # a board there takes the pane's colour: its own would frame the print
        pane = got['alpha']
        if pane is None and window:
            pane = letters(got['img'])
        on_glass = pane is not None
        bare = on_glass and got['alpha'] is None            # light letters straight on glass need no board at all
        ident = f'{name}-{mass}-{t}-{l}'.lower()
        n_ = np.abs(wall.n[face]).sum()
        if bare:
            fill(answer, mine)
            part = answer['out'][box[0]:box[2], box[1]:box[3]][answer['kind'][box[0]:box[2], box[1]:box[3]] == GLASS]
            out = int(part.max()) if len(part) else int(round(got['out'] * 10))
        if on_glass:
            solid = np.round(pane * 255).astype(np.uint8)
            core = (pane > .8).astype(np.uint8)
            from scipy.ndimage import distance_transform_edt
            near = tuple(distance_transform_edt(core == 0, return_distances=False, return_indices=True))
            if got['alpha'] is None:
                img = img[near]     # no glass in the rim of a letter
            file = f'{ident}.png'
            cv2.imwrite(str(folder / file), np.dstack([img[..., ::-1], solid]))
        else:
            file = f'{ident}.jpg'
            cv2.imwrite(str(folder / file), img[..., ::-1], [cv2.IMWRITE_JPEG_QUALITY, 93])
        if not bare:
            out = int(round(got['out'] * 10))
            colour = panes(answer, box) if window else None
            fill(answer, mine)
            board(answer, box, out, paint if colour is None else colour)
        taken[box[0]:box[2], box[1]:box[3]] = True
        face_ = face_at(wall, (y0, y1, a0, a1), face, out * CELL + CELL / 2 * n_ + PROUD)
        seen = [views[v] for v in got['views']]
        best = views[got['sharpest']]
        evidence = []
        for i in sorted(seen, key=lambda i: i != best):
            cam = placements.Photo(i, cameras[i], (meta[i]['height'], meta[i]['width']))
            evidence.append({'image': i, 'taken': meta[i]['captured_at'], 'corners': np.round(cam.pixel(placements.corners(face_)), 1).tolist()})
        hung.append({'id': ident, 'kind': 'name', 'mount': 'facade', 'host': host, 'face': face_, 'frame': {'border': 0., 'deep': 0., 'posts': []},
                     'light': 'none', 'source': 'seen', 'evidence': evidence, 'error_cm': round(float(got['error']), 1), 'state': 'standing',
                     'picture': file, **({'cut': True} if on_glass else {}),
                     'wall': f'{name}-{mass}', 'cells': list(box), 'area': [t, l, b, r], 'out': out, 'out_by': got['by'],
                     'agree': round(got['same'], 2), 'edges': got['sure'], 'crisp': round(got['crisp'], 2), 'hidden': round(float(got['hidden']), 2)})
    boards = []
    for entry in review.get('blades', []):
        records, plank, why = blades.hang(sheet, hide, answer, wall, f'{name}-{mass}', entry, views, cameras, meta, folder, host, mass, spec)
        if why:
            column = int(entry['at'])
            refused.append({'wall': f'{name}-{mass}', 'cells': [int(entry['rows'][0]), column, int(entry['rows'][1]), column + 1],
                            'why': f'square to the wall: {why}'})
        else:
            hung += records
            boards.append(plank)
    if boards:
        answer['blades'] = np.asarray(boards, np.float32)
    return hung, refused


def clean(bad):
    """The part (top, left, bottom, right) of a grid of samples whose rim is clean and whose inside is all but:
    the line along the worst side goes, until none is bad. None when nothing is left."""
    t, l, b, r = 0, 0, *bad.shape
    while b - t > 1 and r - l > 1:
        part = bad[t:b, l:r]
        rim = [part[0].mean(), part[:, 0].mean(), part[-1].mean(), part[:, -1].mean()]
        if not any(rim) and part.mean() <= 1 - KEPT:
            return t, l, b, r
        side = int(np.argmax(rim)) if any(rim) else int(np.argmax([part[:len(part) // 2].mean(), part[:, :part.shape[1] // 2].mean(),
                                                                   part[len(part) // 2:].mean(), part[:, part.shape[1] // 2:].mean()]))
        t, l, b, r = t + (side == 0), l + (side == 1), b - (side == 2), r - (side == 3)


def cut_to(face, share):
    """The part `share` (left, top, right, bottom: shares of the width and height) of a face."""
    c = placements.corners(face)
    across, down = c[1] - c[0], c[3] - c[0]
    x0, y0, x1, y1 = share
    centre = c[0] + (x0 + x1) / 2 * across + (y0 + y1) / 2 * down
    return face | {'centre': [round(float(q), 3) for q in centre],
                   'size': [round(face['size'][0] * (x1 - x0), 3), round(face['size'][1] * (y1 - y0), 3)]}


def seat(out, game, root):
    """Every face ends where its board ends or where something stands in front of it, as the finished cells have it: the
    pavement takes a board's foot, and a neighbour or a sloping roof an end column. Read from the pack, after the cells are
    built. A face that would keep less than WHOLE of itself is refused and leaves its plain board. Rewrites OUT's list and GAME's."""
    import check_names
    folder, packed_folder = out / 'names', game / 'dist/sf/names'
    told = json.loads((folder / 'names.json').read_text())
    entries = {Path(e['file']).stem: e for e in json.loads((game / 'audit.json').read_text())}
    names = []
    for n in told['names']:
        solid = check_names.packed(game, entries[n['wall'].rsplit('-', 1)[0]])
        picture = cv2.imread(str(folder / n['picture']), cv2.IMREAD_UNCHANGED)
        wide, tall = n['face']['size']
        # samples every SAMPLE metres, the first and last INSET in from the edges, where check_names.py looks too
        u, v = (np.linspace(INSET / q, 1 - INSET / q, max(int(q / SAMPLE) + 1, 2)) for q in (wide, tall))
        c = placements.corners(n['face'])
        at = c[0] + u[None, :, None] * (c[1] - c[0]) + v[:, None, None] * (c[3] - c[0])
        turn = math.radians(n['face']['turn'])
        ahead = np.float64([math.sin(turn), 0, -math.cos(turn)])
        step = lambda far: np.arange(.01, far, .01)[None, None, :, None] * ahead
        bad = ~solid(at[:, :, None] - step(check_names.NEAR + .005)).any(2) | solid(at[:, :, None] + step(check_names.BEFORE)).any(2)
        if n.get('cut'):        # letters straight on glass need their board only where they are
            alpha = picture[..., 3]
            bad &= alpha[np.ix_((v * alpha.shape[0]).astype(int), (u * alpha.shape[1]).astype(int))] > 127
        got = clean(bad)
        if got is None:
            share = (0, 0, 0, 0)
        else:
            t, l, b, r = got
            share = (u[l] - INSET / wide if l else 0, v[t] - INSET / tall if t else 0,
                     u[r - 1] + INSET / wide if r < len(u) else 1, v[b - 1] + INSET / tall if b < len(v) else 1)
        if share == (0, 0, 1, 1):
            names.append(n)
            continue
        if (share[2] - share[0]) * (share[3] - share[1]) < WHOLE:
            told['refused'].append({'wall': n['wall'], 'cells': n['area'],
                                    'why': 'too much of it is under the pavement, behind a neighbour or off its board'})
            (folder / n['picture']).unlink()
            continue
        face = cut_to(n['face'], share)
        h, w = picture.shape[:2]
        cv2.imwrite(str(folder / n['picture']), picture[round(share[1] * h):round(share[3] * h), round(share[0] * w):round(share[2] * w)],
                    [cv2.IMWRITE_JPEG_QUALITY, 93])
        cameras = json.loads((root / f"unrolled/{n['wall'].rsplit('-', 1)[0]}/unrolled.json").read_text())['cameras']
        meta = {m['id']: m for m in json.loads((root / 'images.json').read_text())}
        for e in n['evidence']:
            i = e['image']
            cam = placements.Photo(i, cameras[i], (meta[i]['height'], meta[i]['width']))
            e['corners'] = np.round(cam.pixel(placements.corners(face)), 1).tolist()
        names.append(n | {'face': face, 'seated': [round(float(q), 3) for q in share]})
    for stale in packed_folder.glob('*.[jp][pn]g'):
        stale.unlink()
    for n in names:
        shutil.copy(folder / n['picture'], packed_folder / n['picture'])
    (packed_folder / 'names.json').write_text(json.dumps({'version': 1, 'names': names}))
    (folder / 'names.json').write_text(json.dumps(told | {'names': names}, indent=1) + '\n')
    print(sum('seated' in n for n in names), 'faces cut back to their boards,', len(told['names']) - len(names), 'refused for it')


def reviewed(root):
    """The area's private review, `signs.json`, kept beside its photographs and never in git: `blades`, the signs square to the
    wall a person or a vision model picked from blades.py's proposals, and `hold`, faces kept out with the reason."""
    path = root / 'signs.json'
    got = json.loads(path.read_text()) if path.is_file() else {}
    return {'blades': got.get('blades', []), 'hold': got.get('hold', [])}


def hang(out, sheets, masks, read, mask, reserved, root):
    """Every painted answer of `out` in turn. Returns the list. `read`, `mask`: street.py's, which refuse a reserved photograph."""
    folder = out / 'names'
    folder.mkdir(exist_ok=True)
    index = {row['id']: row['file'] for row in json.loads((root / 'fronts/index.json').read_text())['fronts']}
    meta = {m['id']: m for m in json.loads((root / 'images.json').read_text())}
    names, refused = [], []
    review = reviewed(root)
    for path in sorted(out.glob('*-*.npz')):
        with np.load(path) as z:
            answer = {k: z[k] for k in z}
        mine = {what: [q for q in rows if q['wall'] == path.stem] for what, rows in review.items()}
        if not (answer['kind'] == SIGN).any() and not mine['blades']:
            continue
        name, mass = path.stem.rsplit('-', 1)
        views, sheet = read(sheets / path.name, reserved)
        hide, _ = mask(masks / path.name, sheet['rgb'])
        with np.load(sheets / path.name) as z:
            relief = z['relief'].astype(float)
        spec = json.loads((root / 'fronts' / index[name]).read_text())
        cameras = json.loads((root / f'unrolled/{name}/unrolled.json').read_text())['cameras']
        a, b = front(name, int(mass), answer, sheet, hide, views, relief, spec, cameras, meta, folder, spec['footprint'], mine)
        names += a
        refused += b
        np.savez_compressed(path, **answer)
    if held := {e['image'] for n in names for e in n['evidence']} & set(reserved):
        raise ValueError(f'reserved photographs in the list: {sorted(held)}')
    (folder / 'names.json').write_text(json.dumps({'version': 1, 'names': names, 'refused': refused}, indent=1) + '\n')
    print(len(names), 'names hung,', sum(bool(n.get('cut')) for n in names), 'of them letters on glass,', len(refused), 'signs left plain')
    for q in refused:
        print(' plain', q['wall'], *q['cells'], q['why'])
    return names


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    for a in ('answers', 'sheets', 'masks', 'out'):
        parser.add_argument(a, type=Path)
    args = parser.parse_args()
    import os
    import more_masks
    import street
    root = Path(os.environ['VW_RECON'])
    args.out.mkdir(parents=True)
    for p in args.answers.glob('*-*.npz'):
        shutil.copy(p, args.out / p.name)
    hang(args.out, args.sheets, args.masks, street.read, street.masks, more_masks.excluded(root), root)


if __name__ == '__main__':
    main()
