"""The real wall colours of the city's buildings, measured from the street panoramas already on disk (#2580).

`facade_evidence.py` measures one building at a time and fetches its photographs. Here the work goes photo by photo:
each panorama of `prestage-1867/dense-360` is cut into a few perspective faces aimed at the walls it sees well (front
on, within REACH, nearest wall wins), the faces are labelled by the same segmenter (UperNet ConvNeXt, ADE20K) in
batches at half precision on the GPU, and every labelled pixel is given to the building whose wall it lies on. One
panorama gives each building it sees one view: the colour of its upper wall (BODY_FROM above the street to the eave),
of its ground storey, and of a second colour on frames, sills and cornice where one stands out. Colours are albedo, as
in facade_evidence: each face is exposed so its bright things sit at WHITE and white-balanced on its road and pavement.

Two stages, so the GPU part resumes square by square and the trust test can be tuned without it:

    measure   one square's panoramas -> views/<square>.jsonl.gz (one line per building and panorama)
    combine   every square's views -> the consensus per building -> <square>.jsonl and colours.jsonl

Each output line: key [low_x, low_z, width, depth] in cells as the tile rows give them, body {lab, views, spread,
trust 0-2}, street and trim (Lab or null). Photos, faces and crops stay under ~/.village/engine/bay/facade-colours.

    PY=~/.village/engine/bay/recon-1867/venv-torch/bin/python
    PYTHONPATH=~/.village/engine/bay/facade-colours/pydeps $PY engine/bay/facade_colours.py measure --square 550.7_4178.5
    node engine/heavy.mjs submit gpu --label 2580-colours --ram 3500 --vram 6000 -- $PY engine/bay/facade_colours.py run --budget 1080
"""

import argparse
import gzip
import json
import math
import os
import random
import struct
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

os.environ.setdefault("HF_HUB_OFFLINE", "1")

from facade_evidence import (  # noqa: E402
    AWNING,
    DOOR,
    FACE_H,
    FACE_W,
    FOCAL,
    GAIN,
    GLASS,
    LUMA,
    SEGMENTER,
    SIGN,
    SKY,
    WALL,
    WHITE,
    axes,
    consensus,
    encoded,
    lab,
    linear,
)
from facade_paint import edges, eave_of  # noqa: E402
from frontage import rotation  # noqa: E402

BAY = Path.home() / ".village/engine/bay"
PHOTOS = BAY / "prestage-1867/dense-360"
HOME = BAY / "facade-colours"
DIST = Path(__file__).resolve().parents[1] / "dist-sf"

TILE = 2500  # cells a level-0 tile
REACH = 25.0  # metres: a wall further than this from the camera is not measured
NEAREST = 2.5  # metres: nearer than this a wall fills the face with a few bricks
EYE = 25  # cells above the ground under the camera (car roof)
INCIDENCE = 0.45  # cosine between the ray and the wall's normal: about 63 degrees off square at most
INSET = 0.8  # metres: pixels this near a wall's end may be the neighbour's
BODY_FROM = 32  # cells above the street: the upper wall starts here
STREET = (3, 29)  # cells above the street: the ground storey's wall
HEADINGS = 24  # faces are cut on 15 degree steps
HALF_SEEN = math.radians(38)  # a face counts a wall point this far off its axis as seen
MAX_FACES = 3
MIN_PIXELS = 150  # clean wall pixels a zone needs in one view
FULL_WEIGHT = 1500  # pixels at which a view's vote is full
TRIM_SHARE = 0.03  # share of the upper facade a second colour must hold to be trim
TRIM_APART = 14.0  # CIELAB distance from the body that makes a pixel trim, not body
ROAD = (6, 11)  # ADE20K road, sidewalk: near grey, the white balance
LEAVES = (4, 17)  # ADE20K tree, plant
LEAF_GAP = 11  # px: wall this near leaves is not read
VEG = 0.4  # a view whose building is more than this share leaves saw it through a tree
ERODE = 5  # px: a building's pixels are shrunk by this square so a pose slip does not take its neighbour's


# ── The built city: outlines, walls, ground and roofs from the level-0 tiles


def square_box(square):
    """A photo square's nominal kilometre [x0, z0, x1, z1] in cells: its name is its south-west corner in UTM km."""
    e, n = (float(v) for v in square.split("_"))
    return ((e * 1000 - 500000) * 10, (4250000 - n * 1000 - 1000) * 10, (e * 1000 + 1000 - 500000) * 10, (4250000 - n * 1000) * 10)


def city_manifest(dist=DIST):
    pointer = json.loads((dist / "sf/current.json").read_text())
    manifest = dist / "sf" / pointer["manifest"]
    level = next(v for v in json.loads(manifest.read_text())["levels"] if v["level"] == 0)
    return manifest.parent, level["tiles"]


def read_tile(data):
    """A raw BAY1 tile's header, ground (1 m), roof tops (0.5 m), building rows and vertices."""
    h = struct.unpack_from("<16i", data)
    if h[0] != 0x31594142:
        raise ValueError("expected a raw BAY1 tile")
    gw, tw = h[5], h[9]
    ground = np.frombuffer(data, "<i2", gw * gw, 64).reshape(gw, gw)
    top = np.frombuffer(data, "<i2", tw * tw, 64 + 2 * gw * gw).reshape(tw, tw)
    at = 64 + 2 * gw * gw + (4 + 2 * (h[15] & 1)) * tw * tw
    rows = np.frombuffer(data, "<i4", 6 * h[12], at).reshape(-1, 6)
    verts = np.frombuffer(data, "<i4", 3 * h[13], at + 24 * h[12]).reshape(-1, 3)
    return h, ground, top, rows, verts


def outline_key(verts):
    """The brief's key: [low_x, low_z, width, depth] in cells, the outline's bounds as the tile rows give them."""
    v = np.asarray(verts)[:, :2]
    lo, hi = v.min(0), v.max(0)
    return [int(lo[0]), int(lo[1]), int(hi[0] - lo[0]), int(hi[1] - lo[1])]


class City:
    """Every building of the tiles over a box, once each, and a pack-like ground and roof mosaic for the box."""

    def __init__(self, box, dist=DIST):
        root, tiles = city_manifest(dist)
        i0, j0 = int(box[0] // TILE), int(box[1] // TILE)
        i1, j1 = int(box[2] // TILE), int(box[3] // TILE)
        n = max(i1 - i0, j1 - j0) + 1
        gx0, gz0 = i0 * TILE, j0 * TILE
        self.p = dict(gx0=gx0, gz0=gz0, gw=n * 250, tx0=gx0, tz0=gz0, tw=n * 500)
        self.p["ground"] = np.zeros((n * 250, n * 250), "i2")
        self.p["top"] = np.full((n * 500, n * 500), -32768, "i2")
        found = {}
        for i in range(i0, i0 + n):
            for j in range(j0, j0 + n):
                tile = tiles.get(f"{i}_{j}")
                if tile is None:
                    continue
                h, ground, top, rows, verts = read_tile((root / tile["path"]).read_bytes())
                gi, gj = (h[6] - gx0) // 10, (h[7] - gz0) // 10
                self.p["ground"][gj : gj + 250, gi : gi + 250] = ground[:250, :250]
                ti, tj = (h[10] + 80 - gx0) // 5, (h[11] + 80 - gz0) // 5
                self.p["top"][tj : tj + 500, ti : ti + 500] = top[16:516, 16:516]
                for row in rows:
                    own = verts[row[0] : row[0] + row[1]]
                    key = tuple(outline_key(own))
                    if key not in found:
                        found[key] = (own.copy(), tuple(int(v) for v in row[2:]))
        self.keys = list(found)
        self.buildings = [found[k] for k in self.keys]
        self.walls = self._walls()

    def _walls(self):
        """Every open-air wall: ends (cells), outward normal, base and eave (cells), length (m) and its building."""
        out = []
        for b, (verts, row) in enumerate(self.buildings):
            verts = verts.tolist()
            base = row[-1]
            rings, start = [], 0
            for i, (_, _, flags) in enumerate(verts):
                if flags & 4 or i + 1 == len(verts):
                    rings.append((start, i))
                    start = i + 1
            area = {}
            for k, (s, e) in enumerate(rings):
                ring = np.array([v[:2] for v in verts[s : e + 1]], "f8")
                x, z = ring[:, 0], ring[:, 1]
                a = 0.5 * float((x * np.roll(z, -1) - np.roll(x, -1) * z).sum())
                for i in range(s, e + 1):
                    area[i] = (a, k == 0)
            for i, (ax, az, bx, bz), flags in edges(verts):
                if not flags & 1:
                    continue
                dx, dz = bx - ax, bz - az
                length = math.hypot(dx, dz)
                if length < 18:
                    continue
                a, outer = area[i]
                # With the ring's signed area positive, what it encloses lies on the (-dz, dx) side of each edge.
                inside = 1.0 if (a > 0) == outer else -1.0
                nx, nz = -inside * -dz / length, -inside * dx / length
                t = (np.arange(math.ceil(length / 30)) + 0.5) / math.ceil(length / 30)
                eave = eave_of(self.p, flags, (base,), ax + dx * t, az + dz * t)
                if eave is None or eave - base < 25:
                    continue
                eave = min(float(np.max(eave)) if np.ndim(eave) else float(eave), base + 1500)
                out.append((ax, az, bx, bz, nx, nz, base, eave, length / 10, b, bool(flags & 2)))
        return np.array(out, "f8").reshape(-1, 11)

    def ground_at(self, x, z):
        i = int(round((x - self.p["gx0"]) / 10))
        j = int(round((z - self.p["gz0"]) / 10))
        if 0 <= i < self.p["gw"] and 0 <= j < self.p["gw"]:
            return int(self.p["ground"][j, i])
        return None


# ── Cameras and the walls each sees


def cameras(square):
    from paint_cameras import TO_UTM

    path = PHOTOS / square / "cameras.json"
    out = []
    for meta in json.loads(path.read_text()) if path.is_file() else []:
        if meta.get("camera_type") != "spherical" or not meta.get("computed_rotation"):
            continue
        e, n = TO_UTM.transform(*meta["computed_geometry"]["coordinates"])
        out.append(dict(id=str(meta["id"]), x=(e - 500000) * 10, z=(4250000 - n) * 10, rot=meta["computed_rotation"]))
    return out


def walls_seen(walls, x, z, eye):
    """The walls a camera at (x, z, eye) cells faces within REACH, each relative to it in metres (east, north, up):
    rows of ax, an, bx, bn, lo, hi, nx, nn, length, wall index."""
    if not len(walls):
        return np.zeros((0, 10))
    a = walls[:, 0:2] - (x, z)
    b = walls[:, 2:4] - (x, z)
    d = b - a
    t = np.clip(-(a * d).sum(1) / np.maximum((d * d).sum(1), 1e-9), 0, 1)
    near = np.hypot(*(a + d * t[:, None]).T)
    facing = (-(a + b) / 2 * walls[:, 4:6]).sum(1) > 0
    keep = np.nonzero((near < REACH * 10) & facing)[0]
    w = walls[keep]
    # The frame's z runs south; the camera's world runs north.
    rel = np.column_stack(
        (
            (w[:, 0] - x) / 10,
            (z - w[:, 1]) / 10,
            (w[:, 2] - x) / 10,
            (z - w[:, 3]) / 10,
            (w[:, 6] - eye) / 10,
            (w[:, 7] - eye) / 10,
            w[:, 4],
            -w[:, 5],
            w[:, 8],
            keep,
        )
    )
    return rel


def headings(rel, faces=MAX_FACES):
    """The face headings (of HEADINGS steps) that together see most of a camera's good wall points, best first."""
    pts, weight = [], []
    for ax, an, bx, bn, lo, hi, nx, nn, length, _ in rel:
        n = max(2, int(length))
        s = (np.arange(n) + 0.5) / n
        px, pn = ax + (bx - ax) * s, an + (bn - an) * s
        dist = np.hypot(px, pn)
        inc = -(px * nx + pn * nn) / np.maximum(dist, 1e-6)
        ok = (dist <= REACH) & (dist >= NEAREST) & (inc >= INCIDENCE)
        pts.append(np.arctan2(px[ok], pn[ok]))
        weight.append(np.full(ok.sum(), max(hi - lo, 0.0) * inc[ok].mean() if ok.any() else 0.0))
    if not pts:
        return []
    az, w = np.concatenate(pts), np.concatenate(weight)
    if not az.size or w.sum() <= 0:
        return []
    steps = np.arange(HEADINGS) * 2 * np.pi / HEADINGS
    off = np.abs((az[None, :] - steps[:, None] + np.pi) % (2 * np.pi) - np.pi) <= HALF_SEEN
    chosen, left = [], np.ones(az.size, bool)
    while len(chosen) < faces:
        gain = (off & left) @ w
        best = int(np.argmax(gain))
        if gain[best] <= 0.1 * w.sum():
            break
        chosen.append(best)
        left &= ~off[best]
    return chosen


# ── Faces: rays, the panorama pixel each ray reads, and which wall it meets first


def face_rays(heading):
    """World rays (east, north, up) through every face pixel, FACE_H x FACE_W x 3, as facade_evidence.cut casts them."""
    f, r, u = axes(heading)
    px, py = np.meshgrid(np.arange(FACE_W) - FACE_W / 2 + 0.5, np.arange(FACE_H) - FACE_H / 2 + 0.5)
    return (FOCAL * f + px[..., None] * r - py[..., None] * u).astype("f4")


def pano_pixel(cam, width, height, xp=np):
    """Equirectangular pixel (column, row; pixel centres at .0) of camera-frame rays, as facade_evidence.cut reads them."""
    uu = ((xp.arctan2(cam[..., 0], cam[..., 2]) / (2 * math.pi) + 0.5) % 1) * width - 0.5
    vv = (0.5 + xp.arctan2(cam[..., 1], xp.hypot(cam[..., 0], cam[..., 2])) / math.pi) * height - 0.5
    return uu, vv


def first_wall(rays, rel, torch):
    """For rays (P x 3, east north up) the first wall of `rel` each meets: (index into rel or -1, horizontal distance m,
    height above the wall's base m, distance from the wall's nearer end m, cosine to the wall's normal)."""
    P = rays.shape[0]
    dev = rays.device
    best = torch.full((P,), float("inf"), device=dev)
    idx = torch.full((P,), -1, dtype=torch.int64, device=dev)
    hgt = torch.zeros(P, device=dev)
    end = torch.zeros(P, device=dev)
    inc = torch.zeros(P, device=dev)
    if not len(rel):
        return idx, best, hgt, end, inc
    W = torch.as_tensor(np.asarray(rel, "f4"), device=dev)
    dx, dy, dz = rays[:, 0:1], rays[:, 1:2], rays[:, 2:3]
    flat = torch.hypot(dx, dy)
    for c0 in range(0, len(rel), 32):
        w = W[c0 : c0 + 32]
        ax, ay, bx, by, lo, hi, nx, ny, length = (w[:, k][None, :] for k in range(9))
        ux, uy = bx - ax, by - ay
        den = dx * uy - dy * ux
        den = torch.where(den.abs() < 1e-9, torch.full_like(den, 1e-9), den)
        t = (ax * uy - ay * ux) / den
        s = (ax * dy - ay * dx) / den
        up = t * dz
        hit = (t > 0) & (s >= 0) & (s <= 1) & (up >= lo) & (up <= hi)
        dist = torch.where(hit, t * flat, torch.full_like(t, float("inf")))
        d, k = dist.min(1)
        nearer = d < best
        best = torch.where(nearer, d, best)
        idx = torch.where(nearer, k + c0, idx)
        pick = lambda a: a.gather(1, k[:, None])[:, 0]  # noqa: E731
        hgt = torch.where(nearer, pick(up - lo), hgt)
        end = torch.where(nearer, pick(torch.minimum(s, 1 - s) * length), end)
        cos = (-(dx * nx + dy * ny) / flat.clamp_min(1e-9)).expand_as(t)
        inc = torch.where(nearer, pick(cos), inc)
    return idx, best, hgt, end, inc


class Segmenter:
    """UperNet ConvNeXt (facade_evidence.SEGMENTER) on the GPU at half precision, faces in batches."""

    MEAN = (0.485, 0.456, 0.406)
    STD = (0.229, 0.224, 0.225)

    def __init__(self, device):
        import torch
        from transformers import AutoModelForSemanticSegmentation

        self.torch = torch
        self.device = device
        dtype = torch.float16 if device.type == "cuda" else torch.float32
        self.dtype = dtype
        self.model = AutoModelForSemanticSegmentation.from_pretrained(SEGMENTER[0], revision=SEGMENTER[1]).eval().to(device, dtype)
        self.mean = torch.tensor(self.MEAN, device=device).view(1, 3, 1, 1)
        self.std = torch.tensor(self.STD, device=device).view(1, 3, 1, 1)

    def __call__(self, faces):
        """faces: B x 3 x H x W float in 0..255 on the device -> B x H x W uint8 labels."""
        torch = self.torch
        with torch.inference_mode():
            x = ((faces / 255 - self.mean) / self.std).to(self.dtype)
            logits = self.model(pixel_values=x).logits
            return logits.argmax(1).to(torch.uint8)


# ── One view of one building: albedo of its zones


LIN = linear(np.arange(256)).astype("f4")  # sRGB byte to linear light
# Rows of a level face below 30 degrees down: the car, rig or walker carrying the camera, never the street's paint.
RIG_ROW = int(FACE_H / 2 + FOCAL * math.tan(math.radians(30)))
# What lies in front of the light it is lit by: sky through leaves is the brightest thing in a face under a tree.
NOT_REFERENCE = (SKY, 4, 17)  # sky, tree, plant
SAMPLE = 4000  # pixels of a zone read for its colour


def face_balance(face, labels):
    """facade_evidence.view's exposure (bright things to WHITE) and white balance (road and pavement), both above
    RIG_ROW, and the exposure without trees and plants."""
    f, l = face[:RIG_ROW:2, ::2], labels[:RIG_ROW:2, ::2]
    lin = LIN[f]
    ys = lin[~np.isin(l, NOT_REFERENCE)] @ LUMA
    exposure = float(np.clip(WHITE / max(float(np.percentile(ys, 95)), 1e-3), *GAIN)) if ys.size >= 500 else 1.0
    ground = np.isin(l, ROAD) & (f.max(2) < 250)
    if ground.sum() >= 500:
        grey = np.median(lin[ground], 0)
        wb = np.clip(grey.mean() / np.maximum(grey, 1e-4), 0.9, 1.1).astype("f4")
    else:
        wb = np.ones(3, "f4")
    return exposure, wb


def thin(rgb):
    """At most SAMPLE pixels of a zone, evenly through it."""
    return rgb if len(rgb) <= SAMPLE else rgb[np.linspace(0, len(rgb) - 1, SAMPLE).astype(int)]


def dominant(L, near=10.0):
    """The densest colour of CIELAB pixels (bins of 4 lightness by 4 a* and b*, smoothed over their neighbours) and
    which pixels lie within `near` of it. A front split between two paints, or paint and its frames, gives the paint
    that covers most of it, where a median of each channel gives a colour between them that is on neither."""
    idx = np.floor((L - (0.0, -64.0, -64.0)) / 4.0).astype(int)
    idx = np.clip(idx, 0, (25, 31, 31))
    grid = np.zeros((26, 32, 32), "f4")
    np.add.at(grid, (idx[:, 0], idx[:, 1], idx[:, 2]), 1)
    from scipy.ndimage import uniform_filter

    grid = uniform_filter(grid, 3, mode="constant")
    k = np.unravel_index(int(np.argmax(grid)), grid.shape)
    centre = (np.array(k) + 0.5) * 4.0 + (0.0, -64.0, -64.0)
    return centre, np.linalg.norm(L - centre, axis=1) <= near


def zone_colour(rgb, exposure, wb):
    """facade_evidence.view_colour on pixels already known to be wall, its dominant paint rather than its median:
    (linear colour, pixels, clipped share, weight)."""
    if len(rgb) < MIN_PIXELS:
        return None
    count = len(rgb)
    rgb = thin(rgb)
    clip = rgb.max(1) >= 250
    lin = LIN[rgb] * wb
    lum = lin @ LUMA
    keep = ~clip & (lum > 0.01) & (lum >= 0.5 * np.median(lum))
    if keep.sum() < min(MIN_PIXELS, 0.1 * len(rgb)):
        return None
    lin = np.clip(lin[keep] * exposure, 0, 1)
    _, near = dominant(lab(lin))
    col = np.median(lin[near], 0) if near.sum() >= 0.2 * len(lin) else np.median(lin, 0)
    kept = int(round(keep.mean() * count))
    return col, kept, float(clip.mean()), float(min(1.0, kept / FULL_WEIGHT))


def trim_colour(rgb, body, exposure, wb):
    """A second colour on the upper facade: pixels far from the body's colour that are not glass, shade or blown out,
    when they hold TRIM_SHARE of it; their densest colour. (linear colour, pixels, share) or None."""
    if body is None or len(rgb) < MIN_PIXELS:
        return None
    count = len(rgb)
    rgb = thin(rgb)
    clip = rgb.max(1) >= 250
    lin = np.clip(LIN[rgb] * wb * exposure, 0, 1)
    L = lab(lin)
    ref = lab(body[0])
    far = np.linalg.norm(L - ref, axis=1) > TRIM_APART
    chroma_near = np.hypot(L[:, 1] - ref[1], L[:, 2] - ref[2]) < 8
    shade = (L[:, 0] < ref[0]) & chroma_near
    glass = L[:, 0] < min(ref[0] - 25, 35)
    cand = far & ~shade & ~glass & ~clip
    share = cand.sum() / len(rgb)
    if share < TRIM_SHARE or cand.sum() < 40:
        return None
    _, near = dominant(L[cand])
    if near.sum() < 30:
        return None
    return np.median(lin[cand][near], 0), int(round(near.sum() * count / len(rgb))), float(near.sum() / len(rgb))


# The sun, found in the panorama itself: the photographs' capture times are too often wrong (facade_evidence.SHADE).
SUN_BAND = (3, 80)  # degrees of elevation searched
SUN_RATIO = 8.0  # clipped sky in the sun's columns over the median column: a cloudy sky is clipped all round
SHADOW_REACH = 600  # cells marched towards the sun over the roof raster


def sun_of(small, rot):
    """The sun's direction (east, north, up) from a panorama pooled to its brightest pixel in 8 x 8 (H/8 x W/8 x 3),
    or None where no compact blown-out blob stands in the sky (overcast, or the sun behind something)."""
    h, w = small.shape[:2]
    elev = 90 - (np.arange(h) + 0.5) / h * 180
    band = (elev > SUN_BAND[0]) & (elev < SUN_BAND[1])
    clip = (small.min(2) >= 245) & band[:, None]
    col = clip.sum(0).astype("f4")
    smooth = np.convolve(np.r_[col[-4:], col, col[:4]], np.ones(9) / 9, "valid")
    peak = int(np.argmax(smooth))
    if smooth[peak] < 3 or smooth[peak] < SUN_RATIO * max(float(np.median(smooth)), 0.5):
        return None
    near = np.abs((np.arange(w) - peak + w // 2) % w - w // 2) <= 12
    rr, cc = np.nonzero(clip & near[None, :])
    off = (cc - peak + w // 2) % w - w // 2
    u, v = ((peak + np.median(off)) % w + 0.5) / w, (np.median(rr) + 0.5) / h
    lon, lat = (u - 0.5) * 2 * math.pi, (v - 0.5) * math.pi
    cam = np.array([math.sin(lon) * math.cos(lat), math.sin(lat), math.cos(lon) * math.cos(lat)])
    return rotation(np.asarray(rot)).T @ cam


def sunlit(p, wall, sun, points=6):
    """The share of a wall's upper half the sun reaches: none when the wall faces away from it, else the points whose
    march towards the sun over the roof raster clears every roof. `wall` is a row of City.walls (cells, frame)."""
    ax, az, bx, bz, nx, nz, base, eave = wall[:8]
    sx, sz, su = sun[0], -sun[1], sun[2]
    flat = math.hypot(sx, sz)
    if flat < 1e-6 or nx * sx + nz * sz <= 0.05 * flat or su <= 0:
        return 0.0
    t = (np.arange(points) + 0.5) / points
    x, z = ax + (bx - ax) * t + nx * 3, az + (bz - az) * t + nz * 3
    y = base + max(BODY_FROM, (eave - base) / 2)
    d = np.arange(10, SHADOW_REACH, 5.0)[:, None]
    i = ((x + sx / flat * d - p["tx0"]) / 5).astype(int)
    j = ((z + sz / flat * d - p["tz0"]) / 5).astype(int)
    inside = (i >= 0) & (j >= 0) & (i < p["tw"]) & (j < p["tw"])
    roof = np.where(inside, p["top"][j.clip(0, p["tw"] - 1), i.clip(0, p["tw"] - 1)], -32768)
    ray = y + d * su / flat
    return float((roof <= ray).all(0).mean())


def view_records(face, labels, wall_px, hgt_px, exposure, wb, wall_building, keys, pano, city=None, sun=None):
    """Every building in one face: its body, street and trim colours as one panorama sees them."""
    import cv2

    b_px = np.where(wall_px >= 0, wall_building[np.maximum(wall_px, 0)], -1)
    # A wall under a tree is in its shade, and leaves against it are often labelled wall.
    leaves = np.isin(labels, LEAVES)
    by_leaves = cv2.dilate(leaves.astype("u1"), np.ones((LEAF_GAP, LEAF_GAP), "u1")).astype(bool)
    out = {}
    for b in np.unique(b_px[b_px >= 0]):
        whole = (b_px == b).astype("u1")
        veg = float(leaves[whole.astype(bool)].mean())
        mask = cv2.erode(whole, np.ones((ERODE, ERODE), "u1")).astype(bool) & ~by_leaves
        if mask.sum() < MIN_PIXELS:
            continue
        lab_ = labels[mask]
        h = hgt_px[mask]
        rgb = face[mask]
        wall = np.isin(lab_, WALL)
        upper = h >= BODY_FROM
        body = zone_colour(rgb[wall & upper], exposure, wb)
        street = zone_colour(rgb[wall & (h >= STREET[0]) & (h < STREET[1])], exposure, wb)
        facade = np.isin(lab_, WALL + GLASS + DOOR) & upper
        trim = trim_colour(rgb[facade], body, exposure, wb)
        if body is None and street is None:
            continue
        front = np.isin(lab_, WALL + GLASS + DOOR).mean()
        hidden = np.isin(lab_, AWNING + SIGN).mean()
        lit = None
        if sun is not None and city is not None:
            main = np.bincount(wall_px[mask][wall_px[mask] >= 0]).argmax()
            lit = round(sunlit(city.p, city.walls[main], sun), 2)
        out[int(b)] = dict(pano=pano, pixels=int(mask.sum()), front=round(float(front), 3), signs=round(float(hidden), 3), body=body, street=street, trim=trim, sun=lit, veg=round(veg, 3))
    return out


def pack_colour(c):
    if c is None:
        return None
    return [round(float(v), 5) for v in c[0]] + [int(c[1]), round(float(c[2]), 3)] + ([round(float(c[3]), 3)] if len(c) > 3 else [])


def unpack_colour(c, trim=False):
    if c is None:
        return None
    if trim:
        return np.array(c[:3], "f4"), c[3], c[4]
    return np.array(c[:3], "f4"), c[3], c[4], c[5]


# ── The measuring loop


class Measurer:
    """Panoramas in, views out. `segmenter` labels a batch of faces (B x 3 x H x W, 0..255, on `device`)."""

    def __init__(self, city, device, segmenter, batch=8, faces=MAX_FACES, crops=None):
        import torch

        self.torch, self.city, self.device, self.segment = torch, city, device, segmenter
        self.batch, self.faces, self.crops = batch, faces, crops
        self.rays = [torch.as_tensor(face_rays(k * 2 * math.pi / HEADINGS), device=device).reshape(-1, 3) for k in range(HEADINGS)]
        self.wall_building = city.walls[:, 9].astype(np.int64) if len(city.walls) else np.zeros(0, np.int64)
        self.timing = dict(decode=0.0, geometry=0.0, cut=0.0, segment=0.0, collect=0.0)
        self.faces_cut = 0
        self.pending = []
        self.views = {}
        self.suns = {}

    def plan(self, cam):
        """The camera's eye, walls and face headings, or None when it sees no wall well."""
        g = self.city.ground_at(cam["x"], cam["z"])
        if g is None:
            return None
        eye = g + EYE
        rel = walls_seen(self.city.walls, cam["x"], cam["z"], eye)
        chosen = headings(rel, self.faces)
        if not chosen:
            return None
        return dict(cam=cam, eye=eye, rel=rel, headings=chosen)

    def add(self, plan, pano):
        """Cut a panorama's faces and find the first wall under every pixel; segment once a batch is full."""
        torch = self.torch
        t0 = time.perf_counter()
        img = torch.as_tensor(pano, device=self.device).permute(2, 0, 1)[None].float()
        H, W = pano.shape[:2]
        # One column of the other edge on each side, so a face across the seam reads both.
        img = torch.cat([img[..., -1:], img, img[..., :1]], 3)
        rot = torch.as_tensor(rotation(np.array(plan["cam"]["rot"])), dtype=torch.float32, device=self.device)
        small = torch.nn.functional.max_pool2d(img[..., 1:-1], 8)[0].permute(1, 2, 0).cpu().numpy()
        self.suns[plan["cam"]["id"]] = sun_of(small, plan["cam"]["rot"])
        for k in plan["headings"]:
            rays = self.rays[k]
            uu, vv = pano_pixel(rays @ rot.T, W, H, torch)
            grid = torch.stack([(uu + 1.5) / (W + 2) * 2 - 1, (vv + 0.5) / H * 2 - 1], -1).reshape(1, FACE_H, FACE_W, 2)
            face = torch.nn.functional.grid_sample(img, grid, mode="bilinear", padding_mode="border", align_corners=False)[0]
            idx, dist, hgt, end, inc = first_wall(rays, plan["rel"], torch)
            ok = (idx >= 0) & (dist <= REACH) & (dist >= NEAREST) & (end >= INSET) & (inc >= INCIDENCE)
            wall = torch.where(ok, torch.as_tensor(plan["rel"][:, 9], device=self.device, dtype=torch.int64)[idx.clamp_min(0)], torch.full_like(idx, -1))
            hcells = (hgt * 10).round().clamp(-32000, 32000).to(torch.int16)
            self.pending.append((plan["cam"]["id"], k, face, wall.reshape(FACE_H, FACE_W).to(torch.int32), hcells.reshape(FACE_H, FACE_W)))
            self.faces_cut += 1
        if self.device.type == "cuda":
            torch.cuda.synchronize()
        self.timing["cut"] += time.perf_counter() - t0
        if len(self.pending) >= self.batch:
            self.flush()

    def flush(self):
        if not self.pending:
            return
        torch = self.torch
        t0 = time.perf_counter()
        faces = torch.stack([p[2] for p in self.pending])
        labels = self.segment(faces)
        if self.device.type == "cuda":
            torch.cuda.synchronize()
        t1 = time.perf_counter()
        self.timing["segment"] += t1 - t0
        faces_np = faces.clamp(0, 255).round().to(torch.uint8).permute(0, 2, 3, 1).cpu().numpy()
        labels_np = labels.cpu().numpy()
        for n, (pano, k, _, wall, hcells) in enumerate(self.pending):
            face, lab_ = faces_np[n], labels_np[n]
            wall_np, h_np = wall.cpu().numpy(), hcells.cpu().numpy()
            exposure, wb = face_balance(face, lab_)
            for b, rec in view_records(face, lab_, wall_np, h_np, exposure, wb, self.wall_building, self.city.keys, pano, self.city, self.suns.get(pano)).items():
                rec.update(heading=k, exposure=round(exposure, 3), wb=[round(float(v), 3) for v in wb])
                old = self.views.get((pano, b))
                # One panorama is one view of a building: keep the face that saw most of it.
                if old is None or rec["pixels"] > old["pixels"]:
                    self.views[(pano, b)] = rec
                    if self.crops is not None:
                        self.crop(face, wall_np, b, exposure, wb, pano)
        self.pending = []
        self.timing["collect"] += time.perf_counter() - t1

    def crop(self, face, wall_np, b, exposure, wb, pano):
        """The face around a building, exposed and balanced as its colour was, the rest dimmed; for contact sheets."""
        from PIL import Image

        bmask = (wall_np >= 0) & (self.wall_building[np.maximum(wall_np, 0)] == b)
        rr, cc = np.nonzero(bmask)
        r0, r1, c0, c1 = rr.min(), rr.max() + 1, cc.min(), cc.max() + 1
        pad = 16
        r0, c0, r1, c1 = max(0, r0 - pad), max(0, c0 - pad), min(FACE_H, r1 + pad), min(FACE_W, c1 + pad)
        lin = linear(face[r0:r1, c0:c1]) * wb * exposure
        img = encoded(lin)
        img[~bmask[r0:r1, c0:c1]] *= 0.45
        im = Image.fromarray(img.astype("u1"))
        im.thumbnail((240, 300))
        key = "_".join(str(v) for v in self.city.keys[b])
        self.crops.mkdir(parents=True, exist_ok=True)
        im.save(self.crops / f"{key}~{pano}.jpg", quality=88)


def decode(path):
    import cv2

    img = cv2.imread(str(path), cv2.IMREAD_COLOR)
    return None if img is None else np.ascontiguousarray(img[:, :, ::-1])


def measure_square(square, out_dir=HOME, limit=None, crops=False, faces=MAX_FACES, batch=8, device=None, segmenter=None):
    """One square's views to views/<square>.jsonl.gz. Returns its timings."""
    import torch

    t_start = time.perf_counter()
    cams = cameras(square)
    if limit:
        random.Random(2580).shuffle(cams)
        cams = cams[:limit]
    out = out_dir / "views" / f"{square}.jsonl.gz"
    out.parent.mkdir(parents=True, exist_ok=True)
    if not cams:
        with gzip.open(out.with_suffix(".part"), "wt") as f:
            pass
        out.with_suffix(".part").replace(out)
        return dict(square=square, panoramas=0)
    xs, zs = [c["x"] for c in cams], [c["z"] for c in cams]
    box = (min(xs) - 400, min(zs) - 400, max(xs) + 400, max(zs) + 400)
    t0 = time.perf_counter()
    city = City(box)
    t_city = time.perf_counter() - t0
    device = device or torch.device("cuda" if torch.cuda.is_available() else "cpu")
    segmenter = segmenter or Segmenter(device)
    m = Measurer(city, device, segmenter, batch=batch, faces=faces, crops=(out_dir / "crops" / square) if crops else None)
    t0 = time.perf_counter()
    plans = [p for p in (m.plan(c) for c in cams) if p]
    m.timing["geometry"] += time.perf_counter() - t0
    from collections import deque

    with ThreadPoolExecutor(4) as pool:
        # A few photographs ahead, never the whole square: each is 6 MB once decoded.
        ahead = deque()
        todo = iter(plans)
        for plan in todo:
            ahead.append((plan, pool.submit(decode, PHOTOS / square / (plan["cam"]["id"] + ".jpg"))))
            if len(ahead) >= 8:
                break
        while ahead:
            plan, job = ahead.popleft()
            t0 = time.perf_counter()
            pano = job.result()
            m.timing["decode"] += time.perf_counter() - t0
            nxt = next(todo, None)
            if nxt is not None:
                ahead.append((nxt, pool.submit(decode, PHOTOS / square / (nxt["cam"]["id"] + ".jpg"))))
            if pano is not None:
                m.add(plan, pano)
        m.flush()
    tmp = out.with_suffix(".part")
    with gzip.open(tmp, "wt") as f:
        for (pano, b), rec in m.views.items():
            line = dict(key=city.keys[b], pano=pano, square=square, pixels=rec["pixels"], front=rec["front"], signs=rec["signs"],
                        heading=rec["heading"], exposure=rec["exposure"], wb=rec["wb"], sun=rec["sun"], veg=rec["veg"],
                        body=pack_colour(rec["body"]), street=pack_colour(rec["street"]), trim=pack_colour(rec["trim"]))
            f.write(json.dumps(line, separators=(",", ":")) + "\n")
    tmp.replace(out)
    wall = time.perf_counter() - t_start
    stats = dict(square=square, panoramas=len(cams), planned=len(plans), faces=m.faces_cut, views=len(m.views),
                 buildings=len({b for _, b in m.views}), seconds=round(wall, 1), city=round(t_city, 1),
                 per_second=round(len(plans) / max(wall - t_city, 1e-6), 2), timing={k: round(v, 1) for k, v in m.timing.items()})
    if device.type == "cuda":
        stats["vram_peak_mb"] = int(torch.cuda.max_memory_allocated() / 2**20)
    import resource

    stats["rss_peak_mb"] = int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024)
    (out_dir / "views" / f"{square}.stats.json").write_text(json.dumps(stats))
    return stats


def all_squares():
    return sorted(p.parent.name for p in PHOTOS.glob("*/cameras.json"))


def run(budget, out_dir=HOME, squares=None, **kw):
    """Measure squares not yet done until `budget` seconds have gone; the next job carries on where this one stopped."""
    import torch

    start = time.perf_counter()
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    segmenter = Segmenter(device)
    todo = [s for s in (squares or all_squares()) if not (out_dir / "views" / f"{s}.jsonl.gz").is_file()]
    # Largest first would overrun the budget at the end; keep each square's expected time from the last rate.
    rate = None
    for s in todo:
        n = len(json.loads((PHOTOS / s / "cameras.json").read_text()))
        spent = time.perf_counter() - start
        if rate and spent + n / rate * 1.2 > budget:
            print(f"  stop before {s} ({n} panoramas): {spent:.0f} s spent of {budget}", flush=True)
            continue
        stats = measure_square(s, out_dir, device=device, segmenter=segmenter, **kw)
        if stats.get("planned"):
            rate = stats["panoramas"] / max(stats["seconds"], 1)
        print(json.dumps(stats), flush=True)
    left = [s for s in (squares or all_squares()) if not (out_dir / "views" / f"{s}.jsonl.gz").is_file()]
    print(f"  {len(left)} squares left", flush=True)


# ── Consensus over every square's views


def trust_of(n, trusted, spread):
    """0: not trusted; 1: two views or more agree (facade_evidence's test); 2: three or more agree closely."""
    if not trusted:
        return 0
    return 2 if n >= 3 and spread <= 5.0 else 1


def spread_of(colours, colour):
    if colour is None:
        return None
    labs = lab(np.array([c[0] for c in colours if c is not None]))
    return float(np.median(np.linalg.norm(labs - lab(colour), axis=1))) if len(labs) else None


def agree_lab(colours):
    """consensus() on a zone's views: (Lab, views, agreeing, spread, trust) or None."""
    colours = [c for c in colours if c is not None]
    if not colours:
        return None
    colour, conf, n, trusted, shaded = consensus(colours)
    if colour is None:
        return None
    spread = spread_of(colours, colour)
    L = lab(colour)
    return dict(lab=[round(float(v), 1) for v in L], views=len(colours), agreeing=n, spread=round(spread, 1),
                trust=trust_of(n, trusted, spread), confidence=conf, shaded=shaded)


def shaded(view):
    return (view.get("sun") is not None and view["sun"] < 0.5) or view["exposure"] >= 0.95 * GAIN[1] or view.get("veg", 0) > VEG


def combine(out_dir=HOME):
    """Every square's views -> one record per building: <square>.jsonl by the building's centre, and colours.jsonl."""
    views = {}
    for path in sorted((out_dir / "views").glob("*.jsonl.gz")):
        with gzip.open(path, "rt") as f:
            for line in f:
                v = json.loads(line)
                views.setdefault(tuple(v["key"]), []).append(v)
    by_square = {}
    names = all_squares()
    boxes = {s: square_box(s) for s in names}
    for key, every in views.items():
        # A wall facing away from a sun that is out, or in a cast shadow, reads darker and bluer than its paint, and
        # a face at the exposure's ceiling was shot into the light. They count only where nothing better saw it.
        lit = [v for v in every if not shaded(v)]
        vs = lit or every
        body = agree_lab([unpack_colour(v["body"]) for v in vs])
        if body is None:
            continue
        if not lit:
            body["trust"] = 0
        body["lit"] = len(lit)
        street = agree_lab([unpack_colour(v["street"]) for v in vs])
        trims = [unpack_colour(v["trim"], trim=True) for v in vs if v["body"] is not None]
        found = [t for t in trims if t is not None]
        trim = None
        # Trim is the second colour where most views that saw the upper wall found one, and those agree.
        if len(found) >= 2 and len(found) >= 0.5 * len(trims):
            t = agree_lab([(c, n, 0.0, min(1.0, share * 10)) for c, n, share in found])
            if t and t["agreeing"] >= 2:
                trim = t
        rec = dict(key=list(key), body=body, street=street, trim=trim, panoramas=sorted({v["pano"] for v in every}))
        cx, cz = key[0] + key[2] / 2, key[1] + key[3] / 2
        square = next((s for s, b in boxes.items() if b[0] <= cx < b[2] and b[1] <= cz < b[3]), vs[0]["square"])
        by_square.setdefault(square, []).append(rec)
    total = 0
    with open(out_dir / "colours.part", "w") as all_out:
        for square, recs in sorted(by_square.items()):
            recs.sort(key=lambda r: r["key"])
            with open(out_dir / f"{square}.part", "w") as f:
                for r in recs:
                    line = json.dumps(r, separators=(",", ":"))
                    f.write(line + "\n")
                    all_out.write(line + "\n")
            (out_dir / f"{square}.part").replace(out_dir / f"{square}.jsonl")
            total += len(recs)
    (out_dir / "colours.part").replace(out_dir / "colours.jsonl")
    print(f"  {total} buildings in {len(by_square)} squares -> {out_dir / 'colours.jsonl'}")


# ── Proof: contact sheets and coverage


def swatch(draw, x, y, w, h, rec, label, font):
    from PIL import ImageDraw  # noqa: F401

    if rec is None:
        draw.rectangle([x, y, x + w, y + h], outline=(90, 90, 90))
        draw.line([x, y, x + w, y + h], fill=(90, 90, 90))
    else:
        rgb = tuple(int(v) for v in encoded(lab_to_linear(np.array(rec["lab"]))))
        draw.rectangle([x, y, x + w, y + h], fill=rgb, outline=(0, 0, 0))
    draw.text((x, y + h + 2), label, fill=(20, 20, 20), font=font)


def lab_to_linear(L):
    fy = (L[0] + 16) / 116
    fx, fz = fy + L[1] / 500, fy - L[2] / 200
    inv = lambda f: f**3 if f**3 > 0.008856 else (f - 16 / 116) / 7.787  # noqa: E731
    xyz = np.array([inv(fx) * 0.9505, inv(fy), inv(fz) * 1.089])
    m = np.array([[0.4124, 0.3576, 0.1805], [0.2126, 0.7152, 0.0722], [0.0193, 0.1192, 0.9505]])
    return np.clip(np.linalg.solve(m, xyz), 0, 1)


def sheet(squares, out_dir=HOME, count=40, seed=2580, per_page=15):
    """Contact sheets of `count` random trusted buildings of a square: two crops of the views that voted (exposed and
    balanced as their colours were, the rest of the face dimmed) beside the measured body, street and trim."""
    from PIL import Image, ImageDraw, ImageFont

    recs, have, views = [], {}, {}
    for square in squares:
        recs += [json.loads(line) for line in open(out_dir / f"{square}.jsonl")]
        for p in (out_dir / "crops" / square).glob("*.jpg"):
            k, pano = p.stem.split("~")
            have.setdefault(k, {})[pano] = p
        with gzip.open(out_dir / "views" / f"{square}.jsonl.gz", "rt") as f:
            for line in f:
                v = json.loads(line)
                views[("_".join(map(str, v["key"])), v["pano"])] = v
    square = "+".join(squares)
    pool = [r for r in recs if r["body"]["trust"] >= 1 and "_".join(map(str, r["key"])) in have]
    random.Random(seed).shuffle(pool)
    pool = pool[:count]
    font = ImageFont.load_default()
    pages = []
    for page in range(0, len(pool), per_page):
        chunk = pool[page : page + per_page]
        cols, cw, ch = 3, 640, 330
        img = Image.new("RGB", (cols * cw, math.ceil(len(chunk) / cols) * ch), (235, 235, 235))
        draw = ImageDraw.Draw(img)
        for n, r in enumerate(chunk):
            x, y = (n % cols) * cw + 8, (n // cols) * ch + 8
            k = "_".join(map(str, r["key"]))
            usable = [(views[(k, pano)], path) for pano, path in have[k].items() if (k, pano) in views and views[(k, pano)]["body"]]
            usable.sort(key=lambda vp: (shaded(vp[0]), -vp[0]["pixels"]))
            cx = x
            for v, path in usable[:2]:
                im = Image.open(path)
                im.thumbnail((200, 290))
                img.paste(im, (cx, y))
                draw.text((cx, y + im.size[1] + 1), ("shade " if shaded(v) else "") + f"x{v['exposure']:.1f}", fill=(0, 0, 0), font=font)
                cx += 205
            sx = x + 415
            draw.text((x, y + 304), f"#{page + n + 1} {k}", fill=(0, 0, 0), font=font)
            b = r["body"]
            swatch(draw, sx, y, 90, 80, b, f"body t{b['trust']}", font)
            swatch(draw, sx, y + 105, 90, 60, r["street"], "street", font)
            swatch(draw, sx, y + 190, 90, 60, r["trim"], "trim", font)
            draw.text((sx + 96, y), f"L{b['lab'][0]:.0f}\na{b['lab'][1]:.0f}\nb{b['lab'][2]:.0f}\nsd {b['spread']}\n{b['agreeing']}/{b['views']}\nlit {b.get('lit')}", fill=(0, 0, 0), font=font)
        path = out_dir / f"sheet-{square}-{page // per_page + 1}.png"
        img.save(path)
        pages.append(path)
    (out_dir / f"sheet-{square}.json").write_text(json.dumps([dict(n=i + 1, key=r["key"], body=r["body"]["lab"]) for i, r in enumerate(pool)]))
    return pages


def coverage(out_dir=HOME, dist=DIST):
    """Buildings measured and trusted per neighbourhood, its median saturation and eight commonest body colours."""
    from shapely.geometry import Point, shape
    from shapely.strtree import STRtree

    from paint_cameras import TO_UTM

    feats = json.loads((out_dir / "nhoods.geojson").read_text())["features"]
    names = [f["properties"]["nhood"] for f in feats]
    tree = STRtree([shape(f["geometry"]) for f in feats])
    from pyproj import Transformer

    back = Transformer.from_crs(TO_UTM.target_crs, TO_UTM.source_crs, always_xy=True)

    def where(x, z):
        lon, lat = back.transform(500000 + x / 10, 4250000 - z / 10)
        hit = tree.query(Point(lon, lat), predicate="within")
        return names[hit[0]] if len(hit) else None

    # Every building of the city, to say what share of each neighbourhood was measured.
    root, tiles = city_manifest(dist)
    every = {}
    for tile in tiles.values():
        _, _, _, rows, verts = read_tile((root / tile["path"]).read_bytes())
        for row in rows:
            k = tuple(outline_key(verts[row[0] : row[0] + row[1]]))
            every[k] = None
    for k in every:
        every[k] = where(k[0] + k[2] / 2, k[1] + k[3] / 2)
    stats = {n: dict(buildings=0, measured=0, trusted=0, labs=[]) for n in names}
    for k, n in every.items():
        if n:
            stats[n]["buildings"] += 1
    for line in open(out_dir / "colours.jsonl"):
        r = json.loads(line)
        n = every.get(tuple(r["key"]))
        if not n:
            continue
        stats[n]["measured"] += 1
        if r["body"]["trust"] >= 1:
            stats[n]["trusted"] += 1
            stats[n]["labs"].append(r["body"]["lab"])
    out = []
    for n in sorted(stats):
        s = stats[n]
        labs = np.array(s["labs"]).reshape(-1, 3)
        row = dict(nhood=n, buildings=s["buildings"], measured=s["measured"], trusted=s["trusted"])
        if len(labs):
            chroma = np.hypot(labs[:, 1], labs[:, 2])
            row["median_saturation"] = round(float(np.median(chroma / np.maximum(np.hypot(chroma, labs[:, 0]), 1e-6))), 3)
            row["median_chroma"] = round(float(np.median(chroma)), 1)
            row["common"] = common_colours(labs)
        out.append(row)
    (out_dir / "coverage.json").write_text(json.dumps(out, indent=1))
    return out


def common_colours(labs, k=8):
    """The eight commonest body colours: Lab cells of 8 lightness by 6 a* and b*, most buildings first, as their medians."""
    cells = np.floor(labs / (8.0, 6.0, 6.0)).astype(int)
    keys, inv, counts = np.unique(cells, axis=0, return_inverse=True, return_counts=True)
    order = np.argsort(-counts)[:k]
    return [dict(lab=[round(float(v), 1) for v in np.median(labs[inv.ravel() == i], 0)], n=int(counts[i])) for i in order]


def main():
    cli = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    cli.add_argument("action", choices=["measure", "run", "combine", "sheet", "coverage"])
    cli.add_argument("--square", nargs="*")
    cli.add_argument("--limit", type=int)
    cli.add_argument("--crops", action="store_true")
    cli.add_argument("--faces", type=int, default=MAX_FACES)
    cli.add_argument("--batch", type=int, default=8)
    cli.add_argument("--budget", type=float, default=1080)
    cli.add_argument("--out", type=Path, default=HOME)
    a = cli.parse_args()
    if a.action == "measure":
        for s in a.square:
            print(json.dumps(measure_square(s, a.out, limit=a.limit, crops=a.crops, faces=a.faces, batch=a.batch)), flush=True)
    elif a.action == "run":
        run(a.budget, a.out, a.square, faces=a.faces, batch=a.batch)
    elif a.action == "combine":
        combine(a.out)
    elif a.action == "sheet":
        for p in sheet(a.square, a.out):
            print(p)
    elif a.action == "coverage":
        for row in coverage(a.out):
            print(json.dumps({k: v for k, v in row.items() if k != "common"}))


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).parent))
    main()
