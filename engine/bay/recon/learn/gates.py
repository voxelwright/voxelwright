"""Ground-floor ironwork. Fit one pierced layer in front of the answer the gate hid."""
from typing import NamedTuple

import cv2
import numpy as np

import measured
import shop
from sheets import KINDS, PX

METAL, DOOR, FRAME, GLASS, WALL, SHUTTER, OPENING = map(
    KINDS.index, ('metalwork', 'door', 'frame', 'glass', 'wall', 'shutter', 'opening'))
ROWS, AREA, WIDTH = 35, 60, 6
# A second sheet, at the same resolution. Only bars occupy the outer plane.
LAYER = [('bar', '?'), ('out', 'i1'), ('colour', 'f2', 3), ('lining', '?')]


class Reading(NamedTuple):
    up: float
    across: float
    pair: float
    pitch: float
    diagonal: float
    slope: float
    view: int
    colour: np.ndarray | None
    contrast: float


def panels(net, mass):
    """Street-facing metalwork. Ignore the survey returns down party walls,
    which often show the next shop again. Keep short steps within a gate.
    """
    line = np.array(mass['front'])
    steps = np.linalg.norm(np.diff(line, axis=0), axis=1)
    kind = net['kind']
    segment = np.searchsorted(steps.cumsum(), (np.arange(kind.shape[1]) + .5) / 10).clip(max=len(steps)-1)
    facing = (np.diff(line[:, 0]) / steps >= .7)[segment]
    first = max(0, len(kind) - ROWS)
    mask = (kind[first:] == METAL) & facing
    # A one- or two-cell jog in a surveyed frontage does not split a grille.
    mask |= (kind[first:] == METAL) & (steps[segment] <= .21)
    for _, part in shop.pieces(mask):
        if part.sum() < AREA:
            continue
        height = part.sum(0)
        core = np.flatnonzero(height >= max(4, .45 * height.max()))
        if not len(core):
            continue
        left, right = core[0], core[-1] + 1
        # Two gates may run together at a jamb. Look for a trough in the
        # net's vote between two full-height runs, even if metal still wins.
        cuts = []
        if 'chance' in net:
            chance = net['chance'][first:]
            vote = (chance[..., METAL] * part).sum(0, dtype=float)
            weak = vote < .55 * np.minimum(np.maximum.accumulate(vote), np.maximum.accumulate(vote[::-1])[::-1])
            for i, j in np.flatnonzero(np.diff(np.r_[False, weak, False])).reshape(-1, 2):
                pier = chance[:, i:j][part[:, i:j]]
                if (i - left >= WIDTH and right - j >= WIDTH and len(pier)
                        and pier[:, [WALL, shop.TRIM]].sum() > pier[:, [GLASS, FRAME]].sum()):
                    cuts.extend([i, j])
        for l, r in np.array([left, *cuts, right]).reshape(-1, 2):
            band = part[:, l:r]
            top = np.flatnonzero(band.sum(1) >= .45 * (r-l))
            if (r-l >= WIDTH and len(top) >= WIDTH and band.sum() >= AREA
                    and top[-1] >= len(mask) - 28):  # the escape pass owns anything wholly above 2.8 m
                # Keep a crown over an entry when both shoulders drop.
                edge = np.argmax(band, axis=0)
                third = max(1, len(edge)//3)
                centre = np.median(edge[third:-third])
                shoulder = min(np.median(edge[:third]), np.median(edge[-third:]))
                start = int(centre) if shoulder >= centre + 2 else top[0]
                yield np.s_[first+start:first+top[-1]+1, l:r]


def spectrum(rgb, clear):
    """Strongest repeated lines at bar pitches of 7.5 to 35 cm.
    A diamond has two peaks at opposite slopes and about the same pitch.
    High-pass before masking so a mask edge is never read as a bar.
    """
    grey = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32)
    detail = grey - cv2.GaussianBlur(grey, (0, 0), 3)
    signal = np.clip(detail, -30, 30) * clear
    h, w = grey.shape
    y, x = np.fft.fftfreq(h)[:, None], np.fft.rfftfreq(w)[None, :]
    power = abs(np.fft.rfft2(signal)) / np.sqrt((signal**2).sum() + 1)
    # A narrow bright stripe can have a stronger second harmonic than
    # fundamental after high-pass filtering. Check the longer repeat
    # on a less filtered copy before using the pitch to space the bars.
    broad = abs(np.fft.rfft2((grey - cv2.GaussianBlur(grey, (0, 0), 7)) * clear))

    def peak(u, v, low, high):
        use = (u >= 1/28) & (u <= 1/6) & (v >= low*u) & (v <= high*u)
        scores = np.where(use, power, 0)
        i, j = np.unravel_index(scores.argmax(), scores.shape)
        period = w / max(j, 1)
        if period <= 14 and scores[i, j] > 0:
            half = use & (abs(x - x[0, j]/2) <= .51/w) & (abs(y - y[i, 0]/2) <= .51/h)
            if broad[half].max(initial=0) >= .7 * broad[i, j]:
                period *= 2
        return scores[i, j], period, y[i, 0] * w/max(j, 1), w/max(j, 1)

    upright = peak(x, y, -.15, .15)
    across = peak(abs(y), x, 0, .15)
    a, b = peak(x, y, .25, .95), peak(x, -y, .25, .95)
    pair = min(a[0], b[0]) if abs(np.log(a[3]/b[3])) < .25 else 0
    diagonal = (a[1]+b[1])/2 if abs(np.log(a[1]/b[1])) < .25 else (a[3]+b[3])/2
    # Find which sign of narrow ridge repeats at the dominant pitch.
    # A dark bar in front of a pale sill should sample the bar.
    middle, left, right = grey[:, 3:-3], grey[:, :-6], grey[:, 6:]
    ridge = np.zeros_like(grey)
    ridge[:, 3:-3] = middle - np.clip(middle, np.minimum(left, right), np.maximum(left, right))
    ridge *= cv2.erode(clear.astype(np.uint8), np.ones((7, 7), np.uint8))
    wave = np.clip(ridge, -35, 35)
    peaks = abs(np.fft.rfft2(wave)) * ((x >= 1/28) & (x <= 1/6) & (abs(y) < .8*x))
    at = np.unravel_index(peaks.argmax(), peaks.shape)
    bright = abs(np.fft.rfft2(np.maximum(wave, 0))[at])
    dark = abs(np.fft.rfft2(np.minimum(wave, 0))[at])
    return (upright[0], across[0], pair, upright[1], diagonal,
            (abs(a[2])+abs(b[2]))/2, ridge if bright >= dark else -ridge)


def read(sheet, hide, box):
    """The sharpest unmasked readings and paint on the ridges alone."""
    y, x = box
    crop = np.s_[:, y.start*PX:y.stop*PX, x.start*PX:x.stop*PX]
    clear = sheet['seen'][crop] & ~hide[crop]
    readings = []
    for i, (rgb, ok) in enumerate(zip(sheet['rgb'][crop], clear)):
        if ok.mean() < .35:
            continue
        up, across, pair, pitch, diagonal, slope, ridge = spectrum(rgb, ok)
        contrast = np.percentile(ridge[ok], 96)
        peaks = ok & (ridge >= max(contrast, 1))
        colour = np.median(measured.linear(rgb[peaks]), 0) if peaks.any() else None
        readings.append(Reading(up, across, pair, pitch, diagonal, slope, i, colour, contrast))
    return readings


def pattern(readings):
    if not readings:
        return 'unknown', 0, 0
    best = max(readings, key=lambda q: q.up)
    cross = max(readings, key=lambda q: q.pair)
    if cross.pair >= 9 and cross.pair > .3 * best.up and cross.colour is not None:
        return 'lattice', cross.diagonal, cross.slope
    if max(q.across for q in readings) > max(12, 1.7 * best.up):
        return 'shutter', 0, 0
    # Flat doors have small light and dark ridges from camera noise.
    # Require a periodic peak at least six times the RMS Fourier amplitude.
    if best.up < 6 or all(q.colour is None or q.contrast < 1 for q in readings):
        return 'solid', 0, 0
    if any(min(q.up, q.across) > 28 for q in readings):
        return 'mesh', best.pitch, 0
    return 'upright', best.pitch, 0


def bars(shape, form, pitch, slope, crown=0):
    """Quantise to connected 10 cm members. A real pitch of 1-2 cells
    would close up completely at the first coarser level.
    """
    h, w = shape
    iron = np.zeros(shape, bool)
    iron[[0, -1]] = iron[:, [0, -1]] = True
    if form == 'lattice':
        # A full diamond across 8-10 cells. Each row overlaps the next
        # by a cell, including where a diagonal crosses a cell corner.
        width = 2 * np.clip(round(pitch / PX * 1.6), 4, 5)
        rise = round(width / (2 * np.clip(slope, .5, .75)))
        row, col = np.indices(shape)
        x = np.rint(row * width / (2 * rise)).astype(int)
        for direction in (-1, 1):
            line = (col - direction*x) % width == 0
            iron |= line
            iron[1:] |= line[:-1]
        if w >= 32:
            iron[:, w//2] = True
    else:
        # One post every 40-50 cm leaves three or four clear cells.
        spacing = np.clip(round(3 * pitch / PX), 4, 5)
        iron[:, np.rint(np.linspace(0, w-1, max(2, round((w-1)/spacing)+1))).astype(int)] = True
        if form == 'mesh':
            iron[::5] = True
        elif h >= 18:
            iron[h//2] = True
    if crown:
        # Join steps across the arch, including the uprights at its feet.
        top = np.rint(crown * np.linspace(-1, 1, w)**2).astype(int)
        for i, j in enumerate(top):
            iron[:j, i] = False
            iron[j:max(top[max(0, i-1):i+2])+1, i] = True
    return iron


def paint(readings, light, reference):
    """Weighted median in linear colour, with the view's exposure
    estimated against the wall and trim already solved by measured.py.
    """
    colours, weights = [], []
    for q in readings:
        if q.colour is None:
            continue
        colours.append(q.colour / light[q.view])
        weights.append(max(q.up, q.pair, 1)**2 * max(1, q.contrast))
    rgb = measured.middle(np.array(colours), np.repeat(np.array(weights)[:, None], 3, 1))
    # As in measured.repaint, the net helps resolve exposure in shade.
    # Its lightness is less reliable here because it includes the gaps.
    rgb *= (max(reference @ measured.Y, .003) / max(rgb @ measured.Y, .003)) ** (measured.LIGHT / 2)
    return np.clip(rgb, .01, .85)


def exposure(answer, sheet, hide):
    h, w = answer['kind'].shape
    known = np.isin(answer['kind'], (WALL, shop.TRIM)) & ~answer['guessed']
    for rgb, seen, masked in zip(sheet['rgb'], sheet['seen'], hide):
        clear = known & (seen & ~masked).reshape(h, PX, w, PX).all((1, 3))
        if clear.sum() < 20:
            yield 1.
            continue
        c = measured.linear(cv2.resize(rgb, (w, h), interpolation=cv2.INTER_AREA)[clear])
        # Borrow only luminance. A coloured wall beside a neutral bar
        # otherwise tints the iron with the opposite hue.
        known_light = answer['colour'][clear].astype(float) @ measured.Y
        yield max(.03, np.median((c @ measured.Y) / np.maximum(known_light, .01)))


def clear_panels(net, mass, approaches):
    """A surveyed approach stays clear, even when iron spans both sides.
    Keep whole doors and shutters inside a ragged metalwork outline.
    """
    for y, x in panels(net, mass):
        fixed = np.zeros(x.stop-x.start, bool)
        for (_, cols), piece in shop.pieces(np.isin(net['kind'][y, x], (SHUTTER, DOOR))):
            if piece.sum() >= WIDTH**2:
                fixed[cols] = True
        for left, right, _ in approaches:
            if left < x.stop and right > x.start:
                fixed[max(0, left-x.start):right-x.start] = True
        for l, r in np.flatnonzero(np.diff(np.r_[False, ~fixed, False])).reshape(-1, 2):
            if r-l >= WIDTH:
                yield y, slice(x.start+l, x.start+r)


def fit(mass, net, answer, sheet, hide):
    """Keep the fold and its supports behind the grille. All reconstructed
    cells, including the entire hidden plane, are guesses. A shut entry
    has joinery behind it, never another walk cut through the gate.
    """
    light = None
    for box in clear_panels(net, mass, answer.get('approaches', [])):
        y, x = box
        reads = read(sheet, hide, box)
        form, pitch, slope = pattern(reads)
        if form in ('unknown', 'shutter', 'solid'):
            continue
        if light is None:
            light = list(exposure(answer, sheet, hide))
            answer['gates'] = np.zeros(answer['kind'].shape, LAYER)
        gate = answer['gates'][box]
        k, d, c = (answer[key][box] for key in ('kind', 'out', 'colour'))
        h, w = k.shape
        use = net['kind'][box] == METAL
        plane = int(np.clip(np.rint(np.median(net['out'][box][use])), -4, 2))
        edge = np.argmax(use, axis=0)
        third = w//3
        crown = min(np.median(edge[:third]), np.median(edge[-third:])) - np.median(edge[third:-third])
        gate['bar'] = bars(k.shape, form, pitch, slope, min(crown, w//4) if crown >= 2 else 0)
        gate['out'] = plane
        reference = np.median(net['colour'][box][use].astype(float), 0)
        gate['colour'] = paint(reads, light, reference)
        votes = net['chance'][box][use].mean(0, dtype=float) if 'chance' in net else np.zeros(len(KINDS))
        window = (votes[GLASS] > max(votes[DOOR], votes[OPENING]) or form == 'lattice'
                  or (votes[GLASS] > votes[WALL] / 3 and w > 26))
        entry = votes[DOOR] + votes[OPENING] > votes[GLASS] and h >= 16 and y.stop >= len(answer['kind']) - 10
        # A glazed shop can have an entry beside it. Use the run where
        # the net puts the back furthest in, with a stile on either side.
        inset = np.median(net['out'][box], axis=0)
        door = (inset <= min(-2, plane - 2)) if w > 26 else np.ones(w, bool)
        if entry and w <= 26 and votes[GLASS] <= max(votes[DOOR], votes[OPENING]):
            window = False
        k[:] = GLASS if window else OPENING
        d[:] = min(-2, plane - 3)
        c[:] = reference
        if entry and door.any():
            mid = int(np.median(np.flatnonzero(door)))
            l, r = max(0, mid-5), min(w, mid+6)
            k[:, l:r] = FRAME
            d[:, l:r] = max(-7, plane - 6)
            if h >= 16 and r-l >= 5:
                k[2:-5, l+1:r-1] = GLASS
        gate['lining'] = k == OPENING
        answer['guessed'][box] = True
        if 'display' in answer:
            answer['display'][box] = 0
        print('  gate', x.start, x.stop, form, 'pitch', round(pitch, 1), 'px, open', round(1-gate['bar'].mean(), 2))


def foot(spec, gate, dist, overlay):
    """The survey and the game put the pavement at different heights.
    When the foot is buried, fasten the uprights together again on the
    first level course above the walk. Never fill a shallow remnant.
    """
    import bake
    import build
    import cells
    import pavement

    mass = spec['masses'][0]
    f = build.Front(mass['front'], spec['origin'], spec['along'], 2.5)
    col = cells.index(f.along).clip(0, gate.shape[1]-1)
    high = cells.index(mass['y'][1]) - cells.index(bake.SEA)
    for (y, x), _ in shop.pieces(gate['bar']):
        plane = gate['out'][y.stop-1, col] / 10
        at = (col >= x.start) & (col < x.stop) & (f.d < plane) & (f.d >= plane - f.sheet)
        if not at.any():
            continue
        floor = pavement.probe(dist, f.xz[at], overlay)[:, 1]
        row = high - 1 - floor.max()
        if y.start + WIDTH <= row < y.stop - 1:
            gate['bar'][row, x] = True
