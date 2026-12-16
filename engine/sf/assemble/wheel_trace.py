"""Trace a wheel's spokes off its reference crops (#1849), for `wheel_build.py`.

The parametric face in `wheel_build.py` holds at most two arms per sector, so a lattice wheel (the Hoshi: twenty rim ends that join
into ten) came out as five thin forks. This module follows every spoke from the rim inward instead:

1. Each wheel found in the side views is folded over its rotational symmetry. Folds that agree (either way round, since the far
   side is a mirror image) are averaged, which is what makes a 57 px wheel readable.
2. On each ring the spokes are ridges. A ridge is picked up at the rim and followed inward; a patch of brake disc between two spokes
   never reaches the rim, so it starts no spoke. Two ridges that meet become one stem.
3. The result is a list of arms, each a short line of `(radius, angle, half width)` stations in wheel radii, for one sector.

`agreement` draws a face back into the folded picture and correlates the two. `read_face` hands the traced face over only where it is
clean, agrees with the photograph and beats the parametric face. A chunky dark wheel (wide spokes, little contrast) traces as wobbling
noise, and a wheel that was located wrongly does too: both are refused, with the reason, and keep the parametric face.

Depth across the face is not visible in a side view. Nothing here claims to measure it.
"""
from __future__ import annotations

import math

import numpy as np
from scipy import ndimage

SECTOR = 180            # angular samples across one sector
MIN_FOLD_MATCH = 0.55   # a second wheel joins the average from this correlation
MIRROR = 0.80           # a sector this symmetric is made exactly symmetric
RIM_U, HUB_U = 0.88, 0.34  # rings followed, as shares of the rim radius
MAX_ARMS = 6            # rim ends in one sector
# Measured on eight wheels (December 15, 2026): the four that trace well agree at 0.77 to 0.95 and each arm has at most 4 corners; the
# four that do not reach 0.15 to 0.70, with arms of 5 to 20 corners or stubs at the rim.
MIN_AGREE, MIN_GAIN, MAX_CORNERS, MIN_REACH = 0.74, 0.03, 5, 0.22


def fold(polar_lum: np.ndarray, n: int, skip: np.ndarray | None = None) -> np.ndarray:
    """One sector, the median over the wheel's `n` sectors. `skip` marks the angles the caliper covers."""
    nr, na = polar_lum.shape
    per = na / n
    cols = np.arange(SECTOR) * per / SECTOR
    out = np.empty((n, nr, SECTOR), np.float32)
    for k in range(n):
        at = (cols + k * per) % na
        out[k] = ndimage.map_coordinates(polar_lum, [np.repeat(np.arange(nr)[:, None], SECTOR, 1), np.repeat(at[None], nr, 0)], order=1, mode="grid-wrap")
        if skip is not None:
            out[k][:, skip[np.round(at).astype(int) % na]] = np.nan
    med = np.nanmedian(out, axis=0)
    # A sector angle the caliper covers in every copy does not happen at n >= 5; keep the plain median there if it ever does.
    return np.where(np.isfinite(med), med, np.median(np.nan_to_num(out), axis=0)).astype(np.float32)


def _relief(sector: np.ndarray) -> np.ndarray:
    """Each ring with its slow part removed and its contrast evened."""
    slow = ndimage.gaussian_filter1d(sector, SECTOR * 0.16, axis=1, mode="wrap")
    hp = sector - slow
    return hp / np.maximum(hp.std(axis=1, keepdims=True), 0.012)


def _best_shift(a: np.ndarray, b: np.ndarray) -> tuple[float, int]:
    """The roll of `b` that matches `a` best, and the correlation there."""
    fa, fb = np.fft.rfft(a, axis=1), np.fft.rfft(b, axis=1)
    c = np.fft.irfft(fa * np.conj(fb), n=a.shape[1], axis=1).sum(0)
    c /= max(1e-9, math.sqrt(float((a * a).sum() * (b * b).sum())))
    k = int(np.argmax(c))
    return float(c[k]), k


def combine(folds: list[np.ndarray], rim_share: float) -> tuple[np.ndarray, int, float]:
    """Average the folds that agree with the first, centre the sector on its mirror line: (sector, folds used, symmetry)."""
    nr = folds[0].shape[0]
    lo, hi = int(nr * rim_share * HUB_U), int(nr * rim_share * RIM_U)
    ref = _relief(folds[0])[lo:hi]
    kept = [folds[0]]
    for f in folds[1:]:
        options = []
        for g in (f, f[:, ::-1]):
            r, k = _best_shift(ref, _relief(g)[lo:hi])
            options.append((r, k, g))
        r, k, g = max(options, key=lambda o: o[0])
        if r >= MIN_FOLD_MATCH:
            kept.append(np.roll(g, k, axis=1))
    mean = np.mean(kept, axis=0)
    rel = _relief(mean)[lo:hi]
    r, k = _best_shift(rel, rel[:, ::-1])
    # rolled(x)[i] = x[-i - 1 + k]: the mirror line sits at (k - 1) / 2. Put it on column 0.
    half = (k - 1) / 2
    centred = ndimage.shift(mean, (0, -half), order=1, mode="grid-wrap")
    if r >= MIRROR:
        idx = (-np.arange(SECTOR)) % SECTOR
        centred = 0.5 * (centred + centred[:, idx])
    return centred.astype(np.float32), len(kept), r


def _peaks(row: np.ndarray, floor: float) -> list[tuple[float, float]]:
    """Local maxima of a periodic row over `floor`: (position with sub-sample fit, height)."""
    left, right = np.roll(row, 1), np.roll(row, -1)
    out = []
    for i in np.flatnonzero((row >= left) & (row > right) & (row > floor)):
        d = left[i] - 2 * row[i] + right[i]
        out.append((float(i + (0.5 * (left[i] - right[i]) / d if d < -1e-9 else 0.0)), float(row[i])))
    return out


def _gap(a: float, b: float) -> float:
    return (a - b + SECTOR / 2) % SECTOR - SECTOR / 2


def trace(sector: np.ndarray, rim_share: float, n: int) -> list[dict]:
    """The arms of one sector. Each is `{'path': [(r, theta, half width), ...]}`, from the rim inward, in wheel radii and radians."""
    nr = sector.shape[0]
    step = 2 * math.pi / n / SECTOR
    rel = _relief(sector)
    rows = np.arange(int(nr * rim_share * RIM_U), int(nr * rim_share * HUB_U) - 1, -1)
    radius = rows / (nr - 1)
    smooth = {}
    for q, r in zip(rows, radius):
        # The same blur in wheel radii on every ring.
        smooth[q] = ndimage.gaussian_filter1d(rel[max(0, q - 1):q + 2].mean(0), max(0.8, 0.010 / (r * step)), mode="wrap")
    # Rim ends: peaks that stand on most of the outer rings.
    outer = rows[:max(4, len(rows) // 6)]
    profile = np.mean([smooth[q] for q in outer], axis=0)
    # Spokes hardly vary in brightness at the rim; a weaker line is the rotor's edge or noise.
    seeds = [(p, h) for p, h in _peaks(profile, 0.25) if h >= 0.45 * profile.max()]
    if not seeds or len(seeds) > MAX_ARMS:
        return []
    tracks = [{"at": p, "slope": 0.0, "pts": [], "weight": 1, "lost": 0, "into": None} for p, _ in seeds]
    live = list(tracks)
    for q, r in zip(rows, radius):
        row = smooth[q]
        found = _peaks(row, -0.2)
        for t in live:
            guess = t["at"] + t["slope"]
            reach = 0.030 / (r * step)
            near = [(abs(_gap(p, guess)) - 0.6 * h, p) for p, h in found if abs(_gap(p, guess)) < reach]
            if near:
                p = t["at"] + _gap(min(near)[1], t["at"])
                move = p - t["at"]
                t["at"] += 0.7 * move + 0.3 * t["slope"]
                t["slope"] = 0.85 * t["slope"] + 0.15 * move
                t["lost"] = 0
            else:
                t["at"] += t["slope"]
                t["lost"] += 1
            i = int(round(t["at"])) % SECTOR
            level = 0.5 * (row[i] + np.percentile(row, 12))
            w = [next((k for k in range(1, SECTOR // 3) if row[(i + s * k) % SECTOR] < level), SECTOR // 3) for s in (-1, 1)]
            t["pts"].append((float(r), float(t["at"]), min(w) * step * r))
        live = [t for t in live if t["lost"] * (radius[0] - radius[1]) < 0.05]
        # Two ridges closer than a spoke's width are one stem from here in.
        live.sort(key=lambda t: t["at"] % SECTOR)
        for a, b in [(live[i], live[(i + 1) % len(live)]) for i in range(len(live))] if len(live) > 1 else []:
            if a["into"] is not None or b["into"] is not None or a is b:
                continue
            d = _gap(b["at"], a["at"])
            if abs(d) * step * r < 0.040:
                stem = {"at": a["at"] + d * b["weight"] / (a["weight"] + b["weight"]), "slope": 0.0, "pts": [], "weight": a["weight"] + b["weight"], "lost": 0, "into": None}
                # Each arm ends on the stem's first point; `b` may be a sector round from `a`.
                for t, at in ((a, stem["at"]), (b, b["at"] + _gap(stem["at"], b["at"]))):
                    t["into"] = stem
                    t["pts"].append((float(r), at, t["pts"][-1][2]))
                stem["pts"].append((float(r), stem["at"], 1.2 * max(a["pts"][-1][2], b["pts"][-1][2])))
                tracks.append(stem)
                live = [t for t in live if t["into"] is None] + [stem]
                break
    arms = []
    for t in tracks:
        pts = np.array(t["pts"])
        if len(pts) < 2:
            continue
        # A short stem still has to reach the hub; a short loose ridge is not a spoke.
        if t["into"] is None and t["weight"] == 1 and pts[0, 0] - pts[-1, 0] < 0.28 * rim_share:
            continue
        half = float(np.median(pts[:, 2]))
        line = _corners(pts, step)
        # The fillet where a spoke meets the rim bends its last few millimetres. Run the spoke's own line out instead.
        if t["weight"] == 1 and len(line) > 2 and line[0, 0] - line[1, 0] < 0.10 * rim_share:
            line = line[1:]
        arms.append({"path": [(float(a), float(b * step), half) for a, b in line], "stem": t["weight"] > 1, "open": t["into"] is None})
    return arms


def _corners(pts: np.ndarray, step: float, tol: float = 0.010) -> np.ndarray:
    """The track's corners (Douglas-Peucker on the wheel face): spokes are cut straight, so pixel wander goes."""
    xy = np.stack([pts[:, 0] * np.cos(pts[:, 1] * step), pts[:, 0] * np.sin(pts[:, 1] * step)], 1)
    keep = {0, len(pts) - 1}
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        if b - a < 2:
            continue
        d = xy[b] - xy[a]
        off = np.abs(d[0] * (xy[a:b + 1, 1] - xy[a, 1]) - d[1] * (xy[a:b + 1, 0] - xy[a, 0])) / max(1e-9, math.hypot(*d))
        k = a + int(np.argmax(off))
        if off[k - a] > tol:
            keep.add(k)
            stack += [(a, k), (k, b)]
    return pts[sorted(keep), :2]


def paint(arms: list[dict], n: int, nr: int) -> np.ndarray:
    """The arms drawn into an `(nr, SECTOR)` fold, 1 on a spoke."""
    ang = np.arange(SECTOR) * 2 * math.pi / n / SECTOR
    r = np.linspace(0, 1, nr)
    x, y = r[:, None] * np.cos(ang)[None], r[:, None] * np.sin(ang)[None]
    out = np.zeros((nr, SECTOR), np.float32)
    for arm in arms:
        for (r0, a0, w0), (r1, a1, w1) in zip(arm["path"], arm["path"][1:]):
            for k in (-1, 0, 1):
                turn = 2 * math.pi * k / n
                p = np.array([r0 * math.cos(a0 + turn), r0 * math.sin(a0 + turn)])
                q = np.array([r1 * math.cos(a1 + turn), r1 * math.sin(a1 + turn)])
                d = q - p
                t = np.clip(((x - p[0]) * d[0] + (y - p[1]) * d[1]) / max(1e-9, float(d @ d)), 0, 1)
                far = np.hypot(x - p[0] - t * d[0], y - p[1] - t * d[1])
                out = np.maximum(out, np.clip((w0 + (w1 - w0) * t - far) / 0.006 + 0.5, 0, 1))
    return out


def agreement(arms: list[dict], sector: np.ndarray, rim_share: float, n: int) -> float:
    """Correlation of the drawn arms with the photograph's own relief over the spoke band, -1 to 1. A phase is searched, since a
    parametric face is built round its own zero."""
    nr = sector.shape[0]
    lo, hi = int(nr * rim_share * 0.5), int(nr * rim_share * RIM_U)
    drawn = _relief(paint(arms, n, nr))[lo:hi]
    if not np.any(drawn):
        return 0.0
    return _best_shift(_relief(sector)[lo:hi], drawn)[0]


def rotor_edge(sector: np.ndarray, arms: list[dict], rim_share: float, n: int) -> float | None:
    """The brake disc's outer radius (wheel radii) as the windows between the spokes show it: the ring where they drop from disc to
    dark barrel. None when the windows show no such step."""
    nr = sector.shape[0]
    wide = [{"path": [(r, a, w + 0.016) for r, a, w in arm["path"]]} for arm in arms]
    window = paint(wide, n, nr) < 0.05
    # Past 0.78 of the rim the barrel's own lip catches the light.
    lo, hi = int(nr * rim_share * 0.42), int(nr * rim_share * 0.78)
    if any(window[q].sum() < 6 for q in range(lo, hi)):
        return None
    # The upper quartile: a disc shows in some windows and the caliper's shadow covers others.
    ring = np.array([np.percentile(sector[q][window[q]], 75) for q in range(lo, hi)])
    disc = float(np.percentile(ring, 80))
    lit = np.flatnonzero(ring >= 0.5 * disc)
    edge = int(lit[-1]) + 1
    # It has to end in the dark, with a few dark rings to show for it.
    if disc < 0.10 or edge > len(ring) - 3 or ring[edge + 1:].max() > 0.4 * disc:
        return None
    return float((lo + edge) / (nr - 1))


def read_face(polars: list[np.ndarray], rim_share: float, n: int, plain: list[dict], skip: np.ndarray | None = None) -> dict:
    """Trace the face from every wheel's polar luminance (best first). `plain` is the parametric face to beat. `arms` is empty when the trace
    is refused, and `why` says which test refused it."""
    sector, used, symmetry = combine([fold(p, n, skip if i == 0 else None) for i, p in enumerate(polars)], rim_share)
    arms = trace(sector, rim_share, n)
    got = agreement(arms, sector, rim_share, n) if arms else 0.0
    floor = agreement(plain, sector, rim_share, n)
    short = [a for a in arms if not a["stem"] and a["path"][0][0] - a["path"][-1][0] < MIN_REACH * rim_share]
    why = ("no spoke reaches the rim" if not arms else
           "an arm wanders" if max(len(a["path"]) for a in arms) > MAX_CORNERS else
           "an arm stops at the rim" if short else
           f"agrees with the picture at {got:.2f}, under {MIN_AGREE}" if got < MIN_AGREE else
           f"no better than the parametric face ({got:.2f} against {floor:.2f})" if got < floor + MIN_GAIN else None)
    report = {"used": why is None, "why": why or "the traced face matches the picture", "agreement": round(got, 3), "parametric": round(floor, 3),
              "wheels": used, "symmetry": round(symmetry, 3), "rim_ends": n * sum(not a["stem"] for a in arms)}
    return {"arms": arms if why is None else [], "rotor": rotor_edge(sector, arms, rim_share, n) if why is None else None, "report": report}
