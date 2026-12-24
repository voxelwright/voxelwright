"""Straightened photographs of the census's street fronts, and how far a render from the same camera is off (#2580).

`house_census.py` says which solved panoramas stand before a front. This cuts the pictures. For each front it tries every
one of those cameras, rejects the ones that cannot show the wall and says why, and keeps up to two that see it from
different places. Each kept view is

    rectified   the photograph unrolled onto the front's own plane, straight on, with a mask of the wall it really shows
    context     an ordinary perspective picture from the camera's place, looking at the middle of the front, with its mask
    pose        that picture's camera as the page takes it (`?at=&look=&fov=`, metres and degrees), so that a render of the
                game can be laid over the context picture pixel for pixel

`score_photo_vs_render` compares such a pair on the CPU with fixed arithmetic, and `rank_weaknesses` puts the worst
fronts first. No model runs, nothing is fetched and no browser is started. `house_render_judge.mjs` takes the renders and
has them scored by the `score` command here.

    PY=~/.village/engine/bay/venv/bin/python
    $PY engine/bay/house_views.py --split clay_powell --out ~/.village/ws4/views/clay_powell
    $PY engine/bay/house_views.py score --views-manifest <views-manifest.json> --renders <folder of <view>.png> --out <scores.json>

A solved camera is often two metres off along the street, which on a narrow lot puts a wide strip of the next house into the
picture. `camera_slips` finds the error from the photographs themselves, by laying the ends of all the fronts round the
camera on the upright seams it sees, and the views are cut from the corrected place. A view whose own two ends still do not
show is `doubtful`, as is one with sky or a strip of something else inside the outline (`doubts` says which).

A camera's x and z are solved. Its height is not in the records on this disk: it is taken as EYE above the ground under
it, as the paint survey does. The crops and `views-manifest.json` are private photographs of real houses. They stay out
of git: the program refuses to write inside a repository.
"""

import argparse
import json
import math
import struct
import sys
import time
from collections import Counter
from functools import lru_cache
from pathlib import Path

import numpy as np
from PIL import Image

import house_census as hc

CREDIT = "Street photographs by Mapillary contributors, CC BY-SA 4.0 (mapillary.com)"
EYE = 2.5  # metres above the ground under the camera (facade_paint.project)
HEADROOM = 1.5  # metres of picture above the measured eave: the roofline and the sky behind it
FOOT = 0.5  # metres of picture below the lowest pavement in front of the wall
ON_PLANE = 0.3  # metres: walls this near one plane are the same plane
BAY = 2.0  # metres a bay window may stand out from the front's plane, or an entrance lie behind it
SAME_SURFACE = 0.3  # metres before the wall at which something still counts as the wall itself
AROUND = 30.0  # metres round a building in which others may stand in the way
LENS = (30.0, 100.0)  # degrees from top to bottom a context picture may have
WIDEST = 16 / 9  # the page narrows a wider window's lens (fov.ts), and the poses would no longer match

DEFAULTS = {
    "near_m": 2.5,
    "far_m": 25.0,
    "min_cos": 0.45,
    "min_visible": 0.55,
    "min_width_px": 160,
    "baseline_m": 4.0,
    "angle_deg": 15.0,
    "max_px": 768,
    "min_front_m": 3.0,
}
VIEWS = 2
SLIP = 2.0  # metres a solved camera may be off along the wall: how far a scorer may slide the pair together
# Sky where the outline has wall: the solve, the outline or the eave is off. On the 27 Clay and Powell views the shares
# part into 0.02 and under, and 0.05 and over, and most of the second kind are those whose drawn outline misses its building
# (a pale wall under a pale sky is the exception).
SKY_IN_WALL = 0.05
# How a camera's error is found, and when a view's sides are believed. Tried on the 17 Noe Valley and 27 Clay and Powell views,
# 23 of them with the error along the wall measured by eye: 14 of 14 come within 0.5 m in Noe Valley, where it was 2.2 m, and
# 6 of 9 within 0.7 m at Clay and Powell. The ends of the other three do not show, or have sky, and they are doubtful.
REACH = 5.0  # metres a solved camera may be off each way
STEP = 0.2  # metres between the places tried
DRIVE_S, DRIVE_M = 60.0, 80.0  # photographs this near in time and place share one error
SEAM_PX = 8  # columns a metre in the picture the seams are looked for in
SEAM_FULL = 12.0  # CIELAB step across a seam above which more says nothing
SEEN_END = 0.8  # standard deviations over the picture's median at which a seam stands at an end
FAINT_END = 0.65  # and at which one does if the other end is clear and the drive's error is settled. A strip got by at 0.6
SETTLED = 0.08  # how far the best place must beat every other for that
# A strip along an end is another house if a seam at least this strong, and stronger by this much than the end's own, cuts
# it off, and it differs from the wall beside it over this share of the height. The end rules were set on these views and on
# 40 of the other neighbourhoods', by eye.
STRIPS = ((1.5, 0.0, 0.75), (1.5, 0.8, 0.6))
WIDEST_STRIP = 5.0  # metres
MARGIN = 0.5  # metres left out of the mask at either end: what is left of the error, and the party wall itself
# Why a camera cannot be used, in the order the tests are made. A front, or a building, that has no view is given the
# reason of the camera that came furthest.
REASONS = ("no_pose", "out_of_range", "too_oblique", "missing_image", "occluded", "overexposed", "low_res")


# ── The page's camera. x east, y up, z south, metres. Yaw 0 looks north and 90 east; a positive pitch looks up.
def camera_axes(yaw_deg, pitch_deg):
    """Forward, right and up of the page's camera."""
    yaw, pitch = math.radians(yaw_deg), math.radians(pitch_deg)
    sy, cy, sp, cp = math.sin(yaw), math.cos(yaw), math.sin(pitch), math.cos(pitch)
    return np.array([sy * cp, sp, -cy * cp]), np.array([cy, 0.0, sy]), np.array([-sy * sp, cp, cy * sp])


def look_at(eye, target):
    """(yaw, pitch) in degrees that puts `target` in the middle of the picture."""
    dx, dy, dz = (float(b - a) for a, b in zip(eye, target))
    return math.degrees(math.atan2(dx, -dz)), math.degrees(math.atan2(dy, math.hypot(dx, dz)))


def pose_rays(pose):
    """A world direction through the middle of every pixel, height x width x 3."""
    w, h = pose["width"], pose["height"]
    forward, right, up = camera_axes(pose["yaw_deg"], pose["pitch_deg"])
    half = math.tan(math.radians(pose["fov_deg"]) / 2)
    px = (2 * (np.arange(w) + 0.5) / w - 1) * half * w / h
    py = (1 - 2 * (np.arange(h) + 0.5) / h) * half
    return forward + px[None, :, None] * right + py[:, None, None] * up


def project(pose, points):
    """The pixel (column, row) at which each world point is drawn. NaN behind the camera."""
    rel = np.asarray(points, float) - (pose["x_m"], pose["y_m"], pose["z_m"])
    forward, right, up = camera_axes(pose["yaw_deg"], pose["pitch_deg"])
    half, w, h = math.tan(math.radians(pose["fov_deg"]) / 2), pose["width"], pose["height"]
    depth = rel @ forward
    depth = np.where(depth > 1e-6, depth, np.nan)
    return np.stack((w / 2 + rel @ right / depth / half * h / 2 - 0.5, h / 2 - rel @ up / depth / half * h / 2 - 0.5), -1)


def engine_query(pose):
    """The pose as the page's address takes it. `bay/shot.mjs` takes `views` and gets the lens by `--query "&fov=..."`."""
    return "at={x_m},{y_m},{z_m}&look={yaw_deg},{pitch_deg}&fov={fov_deg}".format(**pose)


def slip_at(pose, front):
    """SLIP along the wall, in pixels at the middle of a context picture."""
    a, b = (project(pose, front_point(front, front["width"] / 2 + d, (front["low"] + front["high"]) / 2)) for d in (0, 0.01))
    return round(float(np.hypot(*(b - a))) * SLIP / 0.01)


def frame_front(eye, front, max_px):
    """The pose and picture size that hold the whole front, looking at its middle from the camera's own place."""
    yaw, pitch = look_at(eye, front_point(front, front["width"] / 2, (front["low"] + front["high"]) / 2))
    yaw, pitch = round(yaw, 2), round(pitch, 2)
    forward, right, up = camera_axes(yaw, pitch)
    corners = np.array([front_point(front, u, y) for u in (0, front["width"]) for y in (front["low"] - FOOT, front["high"] + HEADROOM)]) - eye
    depth = np.maximum(corners @ forward, 0.1)
    most = math.tan(math.radians(LENS[1]) / 2)
    wide, tall = (min(1.1 * float(np.max(np.abs(corners @ a) / depth)), most * WIDEST) for a in (right, up))
    tall = min(max(tall, math.tan(math.radians(LENS[0]) / 2), wide / WIDEST), most)
    aspect = min(WIDEST, max(1 / WIDEST, wide / tall))
    w, h = (max_px, round(max_px / aspect)) if aspect >= 1 else (round(max_px * aspect), max_px)
    if w / h > WIDEST:
        h += 1
    return {"x_m": eye[0], "y_m": eye[1], "z_m": eye[2], "yaw_deg": yaw, "pitch_deg": pitch,
            "fov_deg": round(math.degrees(2 * math.atan(tall)), 2), "width": w, "height": h}


# ── Panoramas. The solve turns east, north, up into the camera (x right, y down, z forward), and the middle column of the
# picture is the camera's back. `rotation` and the pixel rule are frontage.rotation and facade_evidence.cut, which this
# environment cannot import (they need laspy); test_house_views.py holds the copies to the originals.
def rotation(r):
    r = np.asarray(r, float)
    angle = np.linalg.norm(r)
    if angle == 0:
        return np.eye(3)
    x, y, z = r / angle
    cross = np.array([[0, -z, y], [z, 0, -x], [-y, x, 0]])
    return np.eye(3) + math.sin(angle) * cross + (1 - math.cos(angle)) * (cross @ cross)


def sample_panorama(pano, rot, directions):
    """The panorama's colour (float, bilinear) in each world direction (x east, y up, z south)."""
    d = np.asarray(directions, float)
    cam = np.stack((d[..., 0], -d[..., 2], d[..., 1]), -1).reshape(-1, 3) @ rot.T
    height, width = pano.shape[:2]
    u = ((np.arctan2(cam[:, 0], cam[:, 2]) / (2 * np.pi) + 0.5) % 1) * width - 0.5
    v = (0.5 + np.arctan2(cam[:, 1], np.hypot(cam[:, 0], cam[:, 2])) / np.pi) * height - 0.5
    u0, v0 = np.floor(u).astype(int), np.floor(v).astype(int)
    fu, fv = (u - u0)[:, None], (v - v0)[:, None]
    top, bottom, left, right = v0.clip(0, height - 1), (v0 + 1).clip(0, height - 1), u0 % width, (u0 + 1) % width
    p = lambda j, i: pano[j, i].astype("f4")
    out = (p(top, left) * (1 - fu) + p(top, right) * fu) * (1 - fv) + (p(bottom, left) * (1 - fu) + p(bottom, right) * fu) * fv
    return out.reshape(*d.shape[:-1], 3).astype("f4")


# ── Fronts
def front_plane(walls, eave, base, ground):
    """One census front as a flat rectangle to unroll the photograph onto, in metres.

    `walls` are `house_census.street_walls` rows of the front, in cells. The plane is the one that holds the most wall. Bay
    windows and entrances within BAY of it are drawn on it, so what stands out from it is shifted a little by parallax. A
    wall deeper than that belongs to another plane and does not widen the front. `u` runs right as seen from the street.
    `eave` and `base` are cells, `ground` gives the level in cells at (x, z) in cells, or None.
    """
    w = np.array(walls, float)
    mean = (w[:, 4:6] * w[:, 6:7]).sum(0)
    mean /= math.hypot(*mean)
    middle = (w[:, 0:2] + w[:, 2:4]) / 20
    best = None
    for k in range(len(w)):
        same = (w[:, 4:6] @ w[k, 4:6] > math.cos(math.radians(10))) & (np.abs((middle - middle[k]) @ w[k, 4:6]) <= ON_PLANE)
        held = (float(w[same, 6].sum()), float(w[k, 4:6] @ mean), -k)
        if best is None or held > best[0]:
            best = (held, same)
    own = w[best[1]]
    normal = (own[:, 4:6] * own[:, 6:7]).sum(0)
    normal /= math.hypot(*normal)
    offset = float((middle[best[1]] @ normal * own[:, 6]).sum() / own[:, 6].sum())
    right = np.array([normal[1], -normal[0]])
    held = np.abs(middle @ normal - offset) <= BAY
    along = np.concatenate((w[held, 0:2], w[held, 2:4])) / 10 @ right
    width = float(np.ptp(along))
    origin = right * along.min() + normal * offset
    steps = np.linspace(0, width, max(2, math.ceil(width)) + 1)
    levels = [ground(*((origin + right * u + normal) * 10)) for u in steps]
    foot = np.array([base if g is None else g for g in levels], float) / 10
    faces = np.column_stack((np.sort(np.stack((w[held, 0:2], w[held, 2:4]), 1) / 10 @ right - along.min(), 1), middle[held], w[held, 4:6]))
    return {"faces": faces, "origin": tuple(origin.tolist()), "right": tuple(right.tolist()), "normal": tuple(normal.tolist()), "width": width,
            "foot_u": steps, "foot_y": foot, "low": float(foot.min()), "high": eave / 10}


def front_point(front, u, y):
    """The world point `u` metres along the front at height `y`."""
    (ox, oz), (rx, rz) = front["origin"], front["right"]
    return np.stack(np.broadcast_arrays(ox + rx * np.asarray(u, float), np.asarray(y, float), oz + rz * np.asarray(u, float)), -1)


def stands(front, camera):
    """How a camera at (x, z) stands to a front: its distance to it, the cosine at which it sees its middle, and the
    direction it sees it from, in degrees from square on."""
    rel = np.asarray(camera, float) - front["origin"]
    u, out = float(rel @ front["right"]), float(rel @ front["normal"])
    across = u - front["width"] / 2
    return math.hypot(out, u - min(max(u, 0.0), front["width"])), out / max(math.hypot(across, out), 1e-9), math.degrees(math.atan2(across, out))


def horizon(front, eye, columns, occluders):
    """The height on the wall under which each of its columns is hidden by the walls between it and the camera.

    `occluders` rows are x0, z0, x1, z1, top in metres. The camera, the wall and what stands between are solid from the
    ground up, as facade_paint.unoccluded has them, but only buildings count here: a street tree is not a solid mass, so
    leaves are found in the photograph instead.
    """
    at = front_point(front, columns, 0)[:, ::2]
    out = np.full(len(columns), -np.inf)
    if not len(occluders):
        return out
    o = np.asarray(occluders, float)
    eye_at = np.array([eye[0], eye[2]])
    ray = (at - eye_at)[:, None, :]
    edge, start = (o[:, 2:4] - o[:, 0:2])[None], (o[:, 0:2] - eye_at)[None]
    cross = lambda a, b: a[..., 0] * b[..., 1] - a[..., 1] * b[..., 0]
    den = cross(ray, edge)
    with np.errstate(divide="ignore", invalid="ignore"):
        t, s = cross(start, edge) / den, cross(start, ray) / den
        between = (np.abs(den) > 1e-9) & (t > 1e-3) & (s >= 0) & (s <= 1) & ((1 - t) * np.hypot(*(at - eye_at).T)[:, None] > SAME_SURFACE)
        height = np.where(between, eye[1] + (o[:, 4][None] - eye[1]) / t, -np.inf)
    return np.maximum(out, height.max(1))


# ── One camera's picture of one front
SKY_RUN = 5  # pixels: a thinner thing against the sky is a wire


def shifted(a, n, axis):
    """`a` moved by n along an axis, with the edge value repeated."""
    return np.take(a, np.clip(np.arange(a.shape[axis]) - n, 0, a.shape[axis] - 1), axis)


def sky_like(rgb):
    """Blue sky (facade_paint's rule), or the pale grey of cloud. A wall in sun is as light, but warmer."""
    r, g, b = np.moveaxis(np.asarray(rgb, "f4"), -1, 0)
    return ((b > r * 1.28) & (b > g * 1.10) & (b > 120)) | ((np.minimum(r, g) >= 185) & (b >= r - 4) & (b >= g - 4))


def skyline(rgb):
    """Each column's first row that is not sky: 0 where there is none at the top. Wires against the sky do not end it."""
    solid = ~sky_like(rgb)
    first = solid.copy()
    for n in range(1, SKY_RUN):  # solid here and for the next SKY_RUN - 1 rows
        first &= shifted(solid, -n, 0)
    return np.where(first.any(0), first.argmax(0), len(solid))


def photo_losses(rgb):
    """Pixels that are not a readable wall: sky, leaves, blown out, black. Colour rules of facade_paint and facade_evidence.

    Sky counts only from the top of the picture down to the first solid thing, so a blue house is not sky.
    """
    r, g, b = np.moveaxis(np.asarray(rgb, "f4"), -1, 0)
    most = np.maximum(np.maximum(r, g), b)
    sky = np.arange(len(r))[:, None] < skyline(rgb)[None, :]
    leaves = (g > r * 1.16) & (g > b * 1.28) & ~sky
    return {"sky": sky, "leaves": leaves, "blown": (most >= 250) & ~sky & ~leaves, "dark": (most <= 30) & ~sky}


def unroll(front, eye, pano, rot, max_px):
    """The panorama on the front's plane at the source's own detail, no side over `max_px`: (picture, layout).

    The layout has what the picture's pixels are: metres along the front, heights, and how many source pixels wide each
    column is. A column drawn from less than a pixel of source holds no more detail for being drawn larger.
    """
    high, low = front["high"] + HEADROOM, front["low"] - FOOT
    detail = lambda u: pano.shape[1] / (2 * np.pi) * (off := (np.array([eye[0], eye[2]]) - front["origin"]) @ front["normal"]) / (
        ((front_point(front, u, 0)[:, ::2] - (eye[0], eye[2])) ** 2).sum(1))
    finest = float(detail(np.linspace(0, front["width"], 65)).max())
    scale = min(max_px / front["width"], max_px / (high - low), max(finest, 4.0))
    w, h = (max(1, min(max_px, int(v * scale))) for v in (front["width"], high - low))
    more = min(3, max(1, math.ceil(finest / scale)))  # samples a pixel where the source is finer than the picture
    u, y = (np.arange(w * more) + 0.5) / (w * more) * front["width"], high - (np.arange(h * more) + 0.5) / (h * more) * (high - low)
    fine = sample_panorama(pano, rot, front_point(front, u[None, :], y[:, None]) - eye)
    picture = fine.reshape(h, more, w, more, 3).mean((1, 3))
    u, y = u.reshape(w, more).mean(1), y.reshape(h, more).mean(1)
    return picture, {"u": u, "y": y, "source_px": detail(u) * front["width"] / w, "px_per_m": w / front["width"]}


def wall_masks(front, eye, layout, occluders):
    """(where the picture has wall, where the camera sees that wall past the other buildings), height x width."""
    u, y = layout["u"], layout["y"][:, None]
    wall = (y <= front["high"]) & (y >= np.interp(u, front["foot_u"], front["foot_y"])[None, :])
    return wall, wall & (y > horizon(front, eye, u, occluders)[None, :]) & ~turned_away(front, eye, u)[None, :]


def turned_away(front, eye, u):
    """The columns at either end where the only wall looks away from the camera, as the cut corner of a corner house does.

    The picture shows what stands behind it there: the street, or the next house.
    """
    f = front["faces"]
    towards = ((np.array([eye[0], eye[2]]) - f[:, 2:4]) * f[:, 4:6]).sum(1) > 0
    shown = ((u[:, None] >= f[:, 0] - 0.05) & (u[:, None] <= f[:, 1] + 0.05) & towards).any(1)
    return ~(np.logical_or.accumulate(shown) & np.logical_or.accumulate(shown[::-1])[::-1])


# ── Where the camera really stood. Houses in a row are told apart by upright seams from the pavement to the eave: another
# colour, another roof. A window's side is an upright edge too, but not over the whole height.
def wall_strip(front, eye, photo, beyond):
    """The photograph on the front's plane with `beyond` metres more at each side, from above the eave to a metre over the foot:
    (picture, u, y)."""
    u = np.arange(-beyond + 0.5 / SEAM_PX, front["width"] + beyond, 1 / SEAM_PX)
    y = np.arange(front["high"] + HEADROOM, front["low"] + 1, -1 / SEAM_PX)
    return sample_panorama(*photo, front_point(front, u[None, :], y[:, None]) - eye), u, y


def bands(picture):
    """The CIELAB colour of each column in level bands of three rows."""
    colour = lab(linear(picture))
    n = max(1, len(colour) // 3)
    return colour[: 3 * n].reshape(n, -1, colour.shape[1], 3).mean(1)


def seams(levels):
    """How strongly each column parts what is left of it from what is right of it over the whole height, in standard
    deviations over the picture's median."""
    half, wide = 3, levels.shape[1]
    total = np.cumsum(np.pad(levels, ((0, 0), (1, 0), (0, 0))), 1)
    i, out = np.arange(half, wide - half), np.zeros(wide)
    step = np.linalg.norm(2 * total[:, i] - total[:, i - half] - total[:, i + half], axis=-1) / half
    out[i] = np.minimum(step, SEAM_FULL).mean(0) / SEAM_FULL
    return (out - np.median(out)) / (out.std() + 1e-6)


def places():
    """Every error tried, as (metres east, metres south) of where the camera really stood from where it was solved."""
    way = np.linspace(-REACH, REACH, round(2 * REACH / STEP) + 1)
    return np.meshgrid(way, way)


def slip_evidence(fronts, eye, photo):
    """What one photograph says for each of `places`: (ends that lie on a seam, ends, walls that would stand in the sky, columns).

    A wall end drawn from the wrong place lies beside its seam. One front has many edges that would do, but the ends of
    all the fronts round the camera, on both sides of the street, only fall into place together.
    """
    east, south = places()
    on_seam, in_sky, ends, columns = np.zeros(east.shape), np.zeros(east.shape), 0, 0
    for front, measured in fronts:
        away, cos, _ = stands(front, (eye[0], eye[2]))
        if front["width"] < 3 or front["high"] - front["low"] < 3 or not DEFAULTS["near_m"] <= away <= DEFAULTS["far_m"] or cos < 0.4:
            continue
        picture, u, y = wall_strip(front, eye, photo, REACH + 2)
        found = seams(bands(picture[y < front["high"]]))
        top = y[0] - skyline(picture) / SEAM_PX
        (rx, rz), (nx, nz) = front["right"], front["normal"]
        rel = np.array([eye[0], eye[2]]) - front["origin"]
        across, out = float(rel @ front["right"]), float(rel @ front["normal"])
        nearer = out / np.maximum(out + east * nx + south * nz, 1.0)
        drawn = lambda e: across + (e - across - east * rx - south * rz) * nearer  # where the solved camera draws the wall at e
        clear = lambda e: abs(e - across) <= 1.7 * out + 3
        for e in filter(clear, (0, front["width"])):
            on_seam += np.max([np.interp(drawn(e) + d, u, found, 0, 0) for d in (-0.25, -0.125, 0, 0.125, 0.25)], 0).clip(0, 3)
            ends += 1
        for e in filter(clear, (np.arange(6) + 0.5) / 6 * front["width"] if measured else ()):
            in_sky += ((eye[1] + (front["high"] - eye[1]) * nearer - np.interp(drawn(e), u, top) - 0.7) / 2).clip(0, 1)
            columns += 1
    return on_seam, ends, in_sky, columns


def settle(own, others=()):
    """The error that fits a photograph (counted twice) and the others of its drive best: ((east, south), margin).

    The margin is by how much it beats every place more than 1.2 m from it. Without any evidence nothing is moved.
    """
    on_seam, ends, in_sky, columns = (2 * a + sum(o[k] for o in others) for k, a in enumerate(own))
    if not ends:
        return (0.0, 0.0), 0.0
    east, south = places()
    fit = np.pad(on_seam / ends - in_sky / max(columns, 1), 1, mode="edge")
    fit = sum(fit[1 + a : fit.shape[0] - 1 + a, 1 + b : fit.shape[1] - 1 + b] for a in (-1, 0, 1) for b in (-1, 0, 1)) / 9
    fit -= 0.15 * (east**2 + south**2) / REACH**2  # a small error is likelier than a large one
    best = int(fit.argmax())
    e, s = float(east.flat[best]), float(south.flat[best])
    return (round(e, 2), round(s, 2)), round(float(fit.max() - fit[np.hypot(east - e, south - s) > 1.2].max()), 3)


def camera_slips(poses, city, photos):
    """{photograph: (error, margin)} for the census poses given, each settled together with the others of its drive."""
    told = {}
    for pose in sorted({p["id"]: p for p in poses}.values(), key=lambda p: p["id"]):
        if (photo := photos(pose["square"], pose["id"])) is None:
            continue
        meta = photos.meta(pose["square"], pose["id"])
        eye = camera_place(pose, meta, city, 0)
        fronts = []
        for o in city.around([eye[0] * 10, eye[2] * 10] * 2).values():
            walls, eave = hc.street_walls(o["verts"]), eave_level(o)
            top = o["base"] + 3 * max(20, o["style"] & 255) if eave is None else eave
            fronts += [(front_plane([walls[i] for i in f["walls"]], top, o["base"], city.ground), eave is not None) for f in hc.fronts_of(walls)]
        told[pose["id"]] = eye, meta and meta.get("captured_at"), slip_evidence(fronts, eye, photo)
    near = lambda a, b: a[1] and b[1] and abs(a[1] - b[1]) <= DRIVE_S * 1000 and math.hypot(a[0][0] - b[0][0], a[0][2] - b[0][2]) <= DRIVE_M
    return {i: settle(a[2], [b[2] for j, b in told.items() if j != i and near(a, b)]) for i, a in told.items()}


def camera_place(pose, meta, city, base, slip=(0.0, 0.0)):
    """A census pose's camera in metres, moved by its `slip`. `base` is the level in cells where the ground is not known."""
    x, z = (hc.to_cells([meta["computed_geometry"]["coordinates"]])[0] / 10).tolist() if meta else (pose["x_m"], pose["z_m"])
    x, z = x + slip[0], z + slip[1]
    level = city.ground(x * 10, z * 10)
    return tuple(round(v, 2) for v in (x, (base if level is None else level) / 10 + EYE, z))


def sideways(front, eye, photo, margin):
    """Whether the front's own two ends are where the photograph has them: {left, right, strip, doubt}.

    `left` and `right` are the seams within half a metre of the ends. Both must show, one of them faintly if the drive's
    `margin` is clear.
    `strip` is the widest strip, in metres, that a stronger seam cuts off inside an end and that differs from the wall next
    to it nearly all the way up: another house.
    """
    picture, u, y = wall_strip(front, eye, photo, 5.0)
    levels, wide = bands(picture[y < front["high"]]), front["width"]
    found, strip = seams(levels), 0.0
    at = lambda e, reach: max(np.interp(e + d, u, found) for d in np.arange(-reach, reach + 0.01, 0.125))
    ends = at(0, 0.5), at(wide, 0.5)
    for end, inward in zip(ends, (u, wide - u)):
        for cut in np.arange(0.75, min(WIDEST_STRIP, 0.4 * wide), 0.125):
            seam = at(cut if inward is u else wide - cut, 0.125)
            if not (shares := [share for least, more, share in STRIPS if seam >= least and seam > end + more]):
                continue
            own, next_to = ((inward > a) & (inward < b) for a, b in ((0.15, cut - 0.1), (cut + 0.1, cut + 2.1)))
            apart_by = np.linalg.norm(np.median(levels[:, own], 1) - np.median(levels[:, next_to], 1), axis=-1)
            if (apart_by > SEAM_FULL).mean() >= min(shares):
                strip = max(strip, float(cut))
    shown = max(ends) >= SEEN_END and min(ends) >= (FAINT_END if margin >= SETTLED else SEEN_END)
    return {"left": round(float(ends[0]), 2), "right": round(float(ends[1]), 2), "strip_m": round(strip, 2),
            "doubt": "neighbour_strip" if strip else None if shown else "ends_not_seen"}


def try_camera(front, eye, load, occluders, config):
    """One candidate: (row for the manifest, pictures or None). `load` gives (panorama, rotation), or None without a photo."""
    away, cos, angle = stands(front, (eye[0], eye[2]))
    row = {"distance_m": round(away, 2), "facing_cos": round(cos, 3), "angle_deg": round(angle, 1)}
    if not config["near_m"] <= away <= config["far_m"]:
        return {**row, "reason": "out_of_range"}, None
    if cos < config["min_cos"]:
        return {**row, "reason": "too_oblique"}, None
    if (photo := load()) is None:
        return {**row, "reason": "missing_image"}, None
    picture, layout = unroll(front, eye, *photo, config["max_px"])
    wall, seen = wall_masks(front, eye, layout, occluders)
    area = max(1, int(wall.sum()))
    row["unblocked"] = round(int(seen.sum()) / area, 3)
    if seen.sum() < config["min_visible"] * area:
        return {**row, "reason": "occluded", "by": "building"}, None
    lost = photo_losses(picture)
    mask = seen & ~np.logical_or.reduce(list(lost.values()))
    row["lost"] = {k: round(int((v & seen).sum()) / area, 3) for k, v in lost.items()}
    row["visible"] = round(int(mask.sum()) / area, 3)
    if mask.sum() < config["min_visible"] * area:
        worst = max(row["lost"], key=row["lost"].get)
        return {**row, "reason": "overexposed" if worst == "blown" else "occluded", "by": worst}, None
    clear = mask.sum(0) >= 0.5 * np.maximum(wall.sum(0), 1)
    row["width_px"] = round(float(layout["source_px"][clear].sum()))
    row["px_per_m"] = round(layout["px_per_m"], 2)
    if row["width_px"] < config["min_width_px"]:
        return {**row, "reason": "low_res"}, None
    mask &= (layout["u"] >= MARGIN) & (layout["u"] <= front["width"] - MARGIN)
    row["score"] = round(row["visible"] * cos**2 / (1 + (away / 25) ** 2), 4)  # the weights of facade_evidence.choose
    return {**row, "reason": None}, {"rectified": picture, "mask": mask, "layout": layout, "photo": photo}


def apart(a, b, config):
    """Whether two rows (`eye`, `angle_deg`) see the front from places different enough to check each other."""
    return (math.hypot(a["eye"][0] - b["eye"][0], a["eye"][2] - b["eye"][2]) >= config["baseline_m"]
            or abs(a["angle_deg"] - b["angle_deg"]) >= config["angle_deg"])


def separate(a, b):
    """Whether two photographs are known to come from different drives (`house_census.passes`)."""
    return a.get("pass") is not None and b.get("pass") is not None and a["pass"] != b["pass"]


def choose_views(rows, config, held_out=False):
    """Up to VIEWS usable rows, each with its `role`. The best is first; the second is diverse, from another drive if one is.

    `doubtful` marks a view whose crop is not known to be all this building: `doubts` has `sky_in_wall` for sky where the
    outline has wall, and what `sideways` said of its ends. Such a view is taken only where no other camera serves.

    A second view of another drive is kept for `evaluation`, since only that one is an independent check. One of the same
    drive has the same light and the same errors, so both are for `fit`. Every view of the held-out block is evaluation.
    """
    doubts = lambda r: ["sky_in_wall"] * (r["lost"]["sky"] >= SKY_IN_WALL) + [r["sideways"]["doubt"]] * bool(r["sideways"]["doubt"])
    left = sorted((r for r in rows if r["reason"] is None), key=lambda r: (bool(doubts(r)), -r["score"], r["id"]))
    chosen = left[:1]
    while left and len(chosen) < VIEWS:
        others = [r for r in left if all(apart(r, c, config) for c in chosen)]
        if not others:
            break
        chosen.append(min(others, key=lambda r: (bool(doubts(r)), not all(separate(r, c) for c in chosen), -r["score"], r["id"])))
    out = []
    for i, r in enumerate(chosen):
        fresh = i > 0 and all(separate(r, c) for c in chosen[:i])
        out.append({**r, "doubtful": bool(doubts(r)), "doubts": doubts(r), "independent_pass": fresh, "role": "evaluation" if held_out or fresh else "fit"})
    return out


def context_view(front, eye, photo, rectified_mask, layout, max_px):
    """The perspective picture from the camera's place, where in it the visible wall is, and its pose."""
    pose = frame_front(eye, front, max_px)
    rays = pose_rays(pose)
    picture = sample_panorama(*photo, rays)
    normal, right = (np.array([front[k][0], 0.0, front[k][1]]) for k in ("normal", "right"))
    rel = front_point(front, 0, 0) - eye
    with np.errstate(divide="ignore", invalid="ignore"):
        t = (rel @ normal) / (rays @ normal)
    t = np.where(np.isfinite(t) & (t > 0), t, 0)
    h, w = rectified_mask.shape
    col = np.floor(((rays @ right) * t - rel @ right) / front["width"] * w)
    top, bottom = front["high"] + HEADROOM, front["low"] - FOOT
    row = np.floor((top - (eye[1] + rays[..., 1] * t)) / (top - bottom) * h)
    inside = (t > 0) & (col >= 0) & (col < w) & (row >= 0) & (row < h)
    mask = np.zeros(inside.shape, bool)
    mask[inside] = rectified_mask[row[inside].astype(int), col[inside].astype(int)]
    return picture, mask, pose


# ── Photo against render. Colour as facade_evidence has it (sRGB bytes to linear light to CIELAB, D65).
EDGE = 3.0  # L* a pixel step must change by to be an edge at all
EDGE_SHARE = 85  # percentile of the steps over the wall that an edge must also pass, so grain is not all edges
SLACK = 2  # pixels an edge may be off across itself
TRIM_APART = 14.0  # CIELAB distance from the wall's own colour that makes a pixel trim (facade_colours)
MIN_PIXELS = 400  # wall pixels under which nothing is said
# The edge overlap in the worse of the two directions, after the slide. Two photographs of one wall from two cameras reached
# 0.27 on Clay and Powell (twelve pairs, median 0.19). Two different buildings give 0.14 at the median and 0.19 at the 95th
# percentile (352 pairs), so one number near 0.19 says little. A render that matches as well as another photograph would
# is not wrong; one that matches like a stranger wholly is.
SAME_WALL, STRANGER = 0.27, 0.14
# What the other measures are divided by: 1 is a front that is plainly wrong in that way. No render has set these yet.
LIMITS = {"colour_delta_e": 40.0, "contrast_flatness": 2.0, "roofline_mismatch": 0.15}


def linear(srgb):
    c = np.asarray(srgb, "f4") / 255
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def lab(lin):
    m = np.array([[0.4124, 0.3576, 0.1805], [0.2126, 0.7152, 0.0722], [0.0193, 0.1192, 0.9505]], "f4")
    xyz = np.asarray(lin, "f4") @ m.T / np.array([0.9505, 1.0, 1.089], "f4")
    f = np.where(xyz > 0.008856, np.cbrt(xyz), 7.787 * xyz + 16 / 116)
    return np.stack([116 * f[..., 1] - 16, 500 * (f[..., 0] - f[..., 1]), 200 * (f[..., 1] - f[..., 2])], -1)


def edges_along(light, mask, axis):
    """Where lightness steps along `axis` (1: upright edges, 0: level ones), a pixel or two thick, on the wall."""
    smooth = light
    for k in (0, 1):
        smooth = (shifted(smooth, 1, k) + smooth + shifted(smooth, -1, k)) / 3
    step = np.abs(shifted(smooth, -1, axis) - shifted(smooth, 1, axis))
    ridge = (step >= shifted(step, 1, axis)) & (step >= shifted(step, -1, axis))
    return mask & ridge & (step >= max(EDGE, float(np.percentile(step[mask], EDGE_SHARE))))


def edge_iou(a, b, axis, slack=SLACK):
    """Intersection over union of two edge maps, an edge being met by one up to `slack` pixels to either side."""
    if not a.any() and not b.any():
        return 1.0
    wide = lambda e: np.logical_or.reduce([shifted(e, n, axis) for n in range(-slack, slack + 1)])
    met = (int((a & wide(b)).sum()) + int((b & wide(a)).sum())) / 2
    return met / (int(a.sum()) + int(b.sum()) - met)


def slide(a, b, mask, reach):
    """The (rows, columns) up to `reach` by which to move `b` so its light steps lie best on those of `a`."""
    if not reach:
        return 0, 0
    size, total = [2 * n for n in mask.shape], 0
    for axis in (0, 1):
        steps = []
        for light in (a, b):
            step = np.minimum(np.abs(shifted(light, -1, axis) - shifted(light, 1, axis)), 20) * mask  # one bold edge is not the wall
            steps.append(np.fft.rfft2(step - step[mask].mean() * mask, size))
        total = total + np.fft.irfft2(steps[0] * np.conj(steps[1]), size)
    way = sorted(range(-reach, reach + 1), key=abs)  # of equal places the least move
    near = total[np.ix_(np.array(way) % size[0], np.array(way) % size[1])]
    i, j = np.unravel_index(int(near.argmax()), near.shape)
    return way[i], way[j]


def contrast(light):
    """How many times lighter the wall's lights are than its darks (95th over 5th percentile of luminance)."""
    low, high = np.percentile(light, (5, 95))
    return float((high + 0.05) / (low + 0.05))


def score_photo_vs_render(photo, render, mask, name=None, slip_px=0):
    """How far a render is from the photograph of the same wall by the same camera. Same inputs, same numbers.

    photo, render   height x width x 3 sRGB bytes: two rectified pictures, or a context picture and the page's own render
                    at the context pose
    mask            height x width, where the photograph shows the wall

    slip_px         how far the render may first be slid to lie on the photograph. 0 trusts the camera, and a render that is
                    out of place is then wrong. Solved cameras are off by a metre or so, which drowns the edges of a
                    right building: for real photographs give the view's own `slip_px`. The slide is reported.

    The regions come from the photograph alone: the wall is what lies near its commonest colour, the trim is the rest
    (frames, cornices, glass, doors). Returns the measures, a `weakness` from 0 up, each category's share of it, and the
    `dominant` category. Says `abstained` where the mask holds too little wall. `roofline` is None without sky.
    """
    photo, render, mask = np.asarray(photo), np.asarray(render), np.asarray(mask, bool)
    if photo.shape != render.shape or photo.shape[:2] != mask.shape or photo.shape[2:] != (3,):
        raise ValueError(f"the pictures and the mask must cover the same pixels: {photo.shape}, {render.shape}, {mask.shape}")
    out = {"name": name, "pixels": int(mask.sum())}
    if mask.sum() < MIN_PIXELS:
        return {**out, "status": "abstained", "reason": "too_little_wall"}
    light = [linear(v) for v in (photo, render)]
    colours = [lab(v) for v in light]
    slid = slide(colours[0][..., 0], colours[1][..., 0], mask, min(slip_px, min(mask.shape) // 3))
    render, light[1], colours[1] = (shifted(shifted(v, slid[0], 0), slid[1], 1) for v in (render, light[1], colours[1]))
    maps = [[edges_along(c[..., 0], mask, axis) for c in colours] for axis in (1, 0)]
    upright, level = edge_iou(*maps[0], axis=1), edge_iou(*maps[1], axis=0)

    own = colours[0][mask]
    body = np.linalg.norm(colours[0] - np.median(own, 0), axis=-1) <= TRIM_APART
    apart_by = np.linalg.norm(colours[0] - colours[1], axis=-1)
    over = lambda region: round(float(np.median(apart_by[region])), 2) if region.sum() >= MIN_PIXELS / 4 else None
    wall_off, trim_off = over(mask & body), over(mask & ~body)
    colour_off = max(v for v in (wall_off, trim_off, 0.0) if v is not None)

    ratios = [contrast((v @ np.array([0.2126, 0.7152, 0.0722], "f4"))[mask]) for v in light]
    flatter = math.log2(ratios[1] / ratios[0])
    lines = [skyline(v) for v in (photo, render)]
    known = ((lines[0] > 0) | (lines[1] > 0)) & mask.any(0)
    roof = float(np.median(np.abs(lines[0] - lines[1])[known])) / len(mask) if known.sum() >= 0.2 * mask.any(0).sum() else None

    off = {"colour_delta_e": colour_off, "contrast_flatness": abs(flatter)}
    if roof is not None:
        off["roofline_mismatch"] = roof
    share = {k: round(min(1.0, v / LIMITS[k]), 4) for k, v in off.items()}
    share["geometry_edges"] = round(min(1.0, max(0.0, (SAME_WALL - min(upright, level)) / (SAME_WALL - STRANGER))), 4)
    weakness = math.sqrt(sum(v * v for v in share.values()) / len(share))
    worst = max(sorted(share), key=share.get)
    return {**out, "status": "scored", "slid_px": list(slid), "edge_iou_upright": round(upright, 4), "edge_iou_level": round(level, 4), "delta_e_wall": wall_off,
            "delta_e_trim": trim_off, "lightness_off": round(float(np.median((colours[1] - colours[0])[..., 0][mask])), 2),
            "contrast_photo": round(ratios[0], 3), "contrast_render": round(ratios[1], 3), "contrast_log2": round(flatter, 4),
            "roofline": None if roof is None else round(roof, 4), "shares": share, "weakness": round(weakness, 4),
            "dominant": worst if share[worst] > 0 else None}


def rank_weaknesses(scores):
    """The scores worst first, each with its `rank`. What could not be scored comes last, with rank None and its reason."""
    scored = sorted((s for s in scores if s["status"] == "scored"), key=lambda s: (-s["weakness"], str(s["name"])))
    rest = sorted((s for s in scores if s["status"] != "scored"), key=lambda s: str(s["name"]))
    return [{**s, "rank": i + 1} for i, s in enumerate(scored)] + [{**s, "rank": None} for s in rest]


def unroll_render(render, pose, plane, shape):
    """A render at a context pose, drawn on the front's own plane as the rectified crop is: (picture, where the render has it).

    `plane` is a manifest's row of the front and `shape` the crop's (height, width). Both crops of a view and the render are
    then the same wall, and level lines on it lie level in the picture however slanted the view was.
    """
    (h, w), (rh, rw) = shape, render.shape[:2]
    u = (np.arange(w) + 0.5) / w * plane["width_m"]
    y = plane["picture_high_m"] - (np.arange(h) + 0.5) / h * (plane["picture_high_m"] - plane["picture_low_m"])
    at = project(pose, front_point({"origin": plane["origin_m"], "right": plane["right"]}, u[None, :], y[:, None]))
    inside = (np.nan_to_num(at, nan=-9) >= -0.5).all(-1) & (np.nan_to_num(at, nan=1e9) <= (rw - 0.5, rh - 0.5)).all(-1)
    col, row = np.where(inside, at[..., 0], 0).clip(0, rw - 1), np.where(inside, at[..., 1], 0).clip(0, rh - 1)
    c0, r0 = np.floor(col).astype(int), np.floor(row).astype(int)
    c1, r1, fc, fr = np.minimum(c0 + 1, rw - 1), np.minimum(r0 + 1, rh - 1), (col - c0)[..., None], (row - r0)[..., None]
    p = lambda j, i: render[j, i].astype("f4")
    out = (p(r0, c0) * (1 - fc) + p(r0, c1) * fc) * (1 - fr) + (p(r1, c0) * (1 - fc) + p(r1, c1) * fc) * fr
    return np.rint(out).astype("u1"), inside


BLANK = 4  # sRGB steps between the 1st and 99th percentile under which a render is no picture at all


def score_view(view, plane, crops, render):
    """One view's render against both crops: {name, rectified, context}. `crops` holds the four pictures of the view.

    The rectified score is the one to rank by. The limits were measured on rectified pairs, and the edge measures look
    along the picture's own rows and columns, which only there are the wall's.
    """
    pose, name, no = view["pose"], view["name"], lambda reason: {"name": view["name"], "pixels": 0, "status": "abstained", "reason": reason}
    if render.shape != (pose["height"], pose["width"], 3):
        return {"name": name, "rectified": no("wrong_size"), "context": no("wrong_size")}
    if np.ptp(np.percentile(render, (1, 99))) < BLANK:
        return {"name": name, "rectified": no("blank_render"), "context": no("blank_render")}
    flat, inside = unroll_render(render, pose, plane, crops["rectified"].shape[:2])
    return {"name": name,
            "rectified": score_photo_vs_render(crops["rectified"], flat, crops["rectified_mask"] & inside, name, view["slip_px"]["rectified"]),
            "context": score_photo_vs_render(crops["context"], render, crops["context_mask"], name, view["slip_px"]["context"])}


def score_command(args):
    """`score`: every named view of a manifest that has a render, scored, in the manifest's order."""
    parser = argparse.ArgumentParser(prog="house_views.py score", description=score_command.__doc__)
    parser.add_argument("--views-manifest", type=Path, required=True, help="what this program wrote beside the crops")
    parser.add_argument("--renders", type=Path, required=True, help="a folder of <view>.png, each at its view's pose and size")
    parser.add_argument("--out", type=Path, required=True, help="the scores as JSON, outside git")
    parser.add_argument("--views", nargs="+", help="only these views")
    args = parser.parse_args(args)
    out = private_folder(args.out.expanduser().parent) / args.out.name
    source = args.views_manifest.expanduser()
    found = [(v, f["plane"]) for b in json.loads(source.read_text())["buildings"] for f in b["fronts"] for v in f["views"]]
    if args.views and (unknown := sorted(set(args.views) - {v["name"] for v, _ in found})):
        raise SystemExit(f"{source} has no view {unknown[:3]}")
    rows = []
    for view, plane in found:
        path = args.renders.expanduser() / f"{view['name']}.png"
        if (args.views and view["name"] not in args.views) or not path.is_file():
            continue
        crops = {}
        for kind, file in view["files"].items():
            with Image.open(source.parent / file) as img:
                crops[kind] = np.asarray(img.convert("L")) > 127 if kind.endswith("_mask") else np.asarray(img.convert("RGB"))
        with Image.open(path) as img:
            rows.append(score_view(view, plane, crops, np.asarray(img.convert("RGB"))))
    part = out.with_suffix(".part")
    part.write_bytes(hc.encoded({"version": 1, "scores": rows}))
    part.replace(out)
    print(f"{out}  {len(rows)} views")


# ── What is on this disk
class City:
    """The outlines and ground of the pinned release's near tiles, read as they are asked for."""

    def __init__(self, root, pin):
        pinned = json.loads(pin.read_text())
        manifest = root / pinned["manifest"]
        self.release, self.folder = pinned["release"], manifest.parent
        self.tiles = next(v for v in json.loads(manifest.read_text())["levels"] if v["level"] == 0)["tiles"]
        self.ground, self.rows = hc.Ground(), {}

    def load(self, name):
        if name in self.rows:
            return self.rows[name]
        rows = self.rows[name] = []
        if name in self.tiles:
            data = (self.folder / self.tiles[name]["path"]).read_bytes()
            h = struct.unpack_from("<16i", data)
            if h[0] != 0x31594142:
                raise ValueError("expected a raw BAY1 tile: " + name)
            self.ground.tiles[tuple(map(int, name.split("_")))] = (h[6], h[7], h[4], np.frombuffer(data, "<i2", h[5] ** 2, 64).reshape(h[5], h[5]).copy())
            at = 64 + 2 * h[5] ** 2 + (4 + 2 * (h[15] & 1)) * h[9] ** 2
            verts = np.frombuffer(data, "<i4", 3 * h[13], at + 24 * h[12]).reshape(-1, 3)
            for start, count, _, _, style, base in np.frombuffer(data, "<i4", 6 * h[12], at).reshape(-1, 6).tolist():
                rows.append({"tile": name, "verts": verts[start : start + count].tolist(), "style": style, "base": base})
        return rows

    def around(self, bounds):
        """Every outline that reaches within AROUND of these bounds, by id."""
        x0, z0, x1, z1 = (v + s * AROUND * 10 for v, s in zip(bounds, (-1, -1, 1, 1)))
        names = [f"{i}_{j}" for i in range(int(x0 // hc.TILE), int(x1 // hc.TILE) + 1) for j in range(int(z0 // hc.TILE), int(z1 // hc.TILE) + 1)]
        found, _ = hc.audit([r for n in names for r in self.load(n)])
        return {o["id"]: o for o in found if o["bounds"][0] <= x1 and o["bounds"][2] >= x0 and o["bounds"][1] <= z1 and o["bounds"][3] >= z0}


def eave_level(outline):
    """The middle of an outline's measured eaves in cells, or None. `house_census.measured` reads the same bits."""
    eaves = sorted((int(f) >> 8 & 0xFFFF ^ 0x8000) - 0x8000 for _, _, f in outline["verts"] if f & hc.EAVE)
    return eaves[len(eaves) // 2] if eaves and eaves[len(eaves) // 2] > outline["base"] else None


def walls_between(outlines, own_id, own_walls):
    """Every wall of these outlines that could hide the front, as `horizon` takes them. The front's own walls are left out.

    A building whose eaves were not measured stands as high as three of its storeys.
    """
    skip, out = {tuple(w[:4]) for w in own_walls}, []
    for o in outlines.values():
        eave = eave_level(o)
        top = o["base"] + 3 * max(20, o["style"] & 255) if eave is None else eave
        start = 0
        for i, (x, z, flags) in enumerate(o["verts"]):
            last = flags & hc.RING_END or i + 1 == len(o["verts"])
            a, b = o["verts"][start if last else i + 1][:2]
            if not (o["id"] == own_id and (x, z, a, b) in skip):
                out.append((x / 10, z / 10, a / 10, b / 10, top / 10))
            start = i + 1 if last else start
    return out


class Photos:
    def __init__(self, folder):
        self.folder = folder
        self.meta = lru_cache(maxsize=None)(self._meta)
        self.picture = lru_cache(maxsize=12)(self._picture)

    def _meta(self, square, id):
        path = self.folder / square / f"{id}.json"
        return json.loads(path.read_text()) if path.is_file() else None

    def _picture(self, square, id):
        path = self.folder / square / f"{id}.jpg"
        if not path.is_file():
            return None
        with Image.open(path) as img:
            return np.asarray(img.convert("RGB"))

    def __call__(self, square, id):
        meta, picture = self.meta(square, id), self.picture(square, id)
        return None if picture is None or not (meta and meta.get("computed_rotation")) else (picture, rotation(meta["computed_rotation"]))


# ── A split
def check_isolated(manifest, split):
    """The split's buildings, after making sure none is in another split and no held-out photograph is used for fitting."""
    rows = {n: s["buildings"] for n, s in manifest["splits"].items()}
    if split not in rows:
        raise ValueError(f"the census has no split {split!r}, only {sorted(rows)}")
    ids = {b["id"] for b in rows[split]}
    for name, others in rows.items():
        if name != split and (both := ids & {b["id"] for b in others}):
            raise ValueError(f"{split} and {name} share buildings {sorted(both)[:3]}")
    seen = lambda name: {p["id"] for b in rows.get(name, []) for f in b["fronts"] for p in f["poses"]}
    if split != "noe_holdout" and (both := seen(split) & seen("noe_holdout")):
        raise ValueError(f"{split} would use the held-out block's photographs {sorted(both)[:3]}")
    return rows[split]


def furthest(rows):
    """The reason of the attempt that came nearest to being usable."""
    return max((r["reason"] for r in rows), key=REASONS.index, default="no_pose")


def view_building(building, city, photos, config, held_out, save, slips=None):
    """One building's row for the manifest. `save(name, picture)` keeps a picture and returns where. `slips` are the
    cameras' errors as `camera_slips` gives them; a camera without one stays where it was solved."""
    near = city.around(building["bounds"])
    own = near.get(building["id"])
    if own is None or own["ring"] != building["ring"]:
        raise ValueError(f"building {building['id']} is not the release's outline: make the census again")
    walls = hc.street_walls(own["verts"])
    fronts, attempts = [], []
    for k, (told, found) in enumerate(zip(building["fronts"], hc.fronts_of(walls), strict=True)):
        name = f"{building['id']}-{k}"
        if k and told["length_m"] < config["min_front_m"]:
            fronts.append({"front": k, "primary": False, "length_m": told["length_m"], "status": "skipped", "reason": "short_front", "views": []})
            continue
        mine = [walls[i] for i in found["walls"]]
        eave = eave_level({**own, "verts": [v for v in own["verts"] if v[2] & hc.STREET]}) or eave_level(own) or own["base"] + 3 * max(20, own["style"] & 255)
        front = front_plane(mine, eave, own["base"], city.ground)
        between = walls_between(near, own["id"], mine)
        rows, kept = [], {}
        for pose in told["poses"]:
            meta = photos.meta(pose["square"], pose["id"])
            slip, margin = (slips or {}).get(pose["id"], ((0.0, 0.0), 0.0))
            eye = camera_place(pose, meta, city, own["base"], slip)
            row, pictures = try_camera(front, eye, lambda: photos(pose["square"], pose["id"]), between, config)
            row["moved_m"], row["moved_margin"] = list(slip), margin
            if pictures:
                row["sideways"] = sideways(front, eye, pictures["photo"], margin)
            rows.append({"id": pose["id"], "square": pose["square"], "pass": pose["pass"], "captured_at": meta and meta.get("captured_at"), "eye": eye, **row})
            kept[pose["id"]] = pictures
        views = []
        for n, row in enumerate(choose_views(rows, config, held_out)):
            got = kept[row["id"]]
            picture, mask, pose = context_view(front, row["eye"], got["photo"], got["mask"], got["layout"], config["max_px"])
            row = {k: v for k, v in row.items() if k not in ("eye", "reason")}
            files = {"rectified": got["rectified"], "rectified_mask": got["mask"], "context": picture, "context_mask": mask}
            views.append({**row, "name": f"{name}-{n}", "files": {k: save(f"{name}-{n}-{k}", v) for k, v in files.items()},
                          "slip_px": {"rectified": round(SLIP * row["px_per_m"]), "context": slip_at(pose, front)},
                          "pose": pose, "query": engine_query(pose)})
        attempts += rows
        fronts.append({"front": k, "primary": k == 0, "length_m": told["length_m"], "status": "usable" if views else "rejected",
                       "reason": None if views else furthest(rows),
                       "plane": {"origin_m": [round(v, 3) for v in front["origin"]], "right": [round(v, 5) for v in front["right"]],
                                 "normal": [round(v, 5) for v in front["normal"]], "width_m": round(front["width"], 2),
                                 "picture_low_m": round(front["low"] - FOOT, 2), "picture_high_m": round(front["high"] + HEADROOM, 2)},
                       "candidates": [{**{k: v for k, v in r.items() if k != "eye"}, "eye_m": r["eye"]} for r in rows], "views": views})
    usable = any(f["views"] for f in fronts)
    return {"id": building["id"], "neighbourhood": building["neighbourhood"], "status": "usable" if usable else "rejected",
            "reason": None if usable else furthest(attempts), "fronts": fronts}


def counts(buildings):
    """What a run found, as numbers."""
    fronts = [f for b in buildings for f in b["fronts"] if f["status"] != "skipped"]
    main = [f for f in fronts if f["primary"]]
    tally = lambda rows: dict(sorted(Counter(r["reason"] for r in rows if r["reason"]).items()))
    most = lambda b: max((len(f["views"]) for f in b["fronts"]), default=0)
    views = [v for f in fronts for v in f["views"]]
    return {
        "buildings": len(buildings),
        "buildings_with_a_view": sum(most(b) >= 1 for b in buildings),
        "buildings_with_two_diverse_views_of_a_front": sum(most(b) >= 2 for b in buildings),
        "buildings_rejected": tally(buildings),
        "primary_fronts_with_a_view": sum(len(f["views"]) >= 1 for f in main),
        "primary_fronts_with_two": sum(len(f["views"]) >= 2 for f in main),
        "primary_fronts_rejected": tally(main),
        "fronts": len(fronts),
        "fronts_with_a_view": sum(bool(f["views"]) for f in fronts),
        "fronts_with_two": sum(len(f["views"]) >= 2 for f in fronts),
        "fronts_rejected": tally(fronts),
        "short_fronts_skipped": sum(f["status"] == "skipped" for b in buildings for f in b["fronts"]),
        "candidates": sum(len(f["candidates"]) for f in fronts),
        "candidates_rejected": tally([c for f in fronts for c in f["candidates"]]),
        "views": len(views),
        "views_by_role": dict(sorted(Counter(v["role"] for v in views).items())),
        "doubtful_views": sum(v["doubtful"] for v in views),
        "views_by_doubt": dict(sorted(Counter(d for v in views for d in v["doubts"]).items())),
        "independent_pass_views": sum(v["independent_pass"] for v in views),
        "photographs_used": len({v["id"] for v in views}),
    }


def private_folder(path):
    """The output is photographs of people's houses. Refuse a folder that a commit could pick them up from."""
    path = path.expanduser().resolve()
    if any((p / ".git").exists() for p in (path, *path.parents)):
        raise SystemExit(f"{path} is inside a git repository. Write the views under ~/.village/ws4/views.")
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    home = Path.home() / ".village/ws4"
    parser.add_argument("--manifest", type=Path, default=home / "census/pilot-manifest.json", help="what house_census.py wrote")
    parser.add_argument("--split", choices=hc.SPLITS, default="clay_powell")
    parser.add_argument("--out", type=Path, help="a folder outside git; ~/.village/ws4/views/<split> without it")
    parser.add_argument("--release", type=Path, default=hc.BAY / "450-city-paint/sf", help="the folder that holds releases/<pin>/tiles")
    parser.add_argument("--photos", type=Path, default=hc.BAY / "prestage-1867/dense-360", help="the solved panoramas, a folder a square")
    parser.add_argument("--min-visible", type=float, default=DEFAULTS["min_visible"], help="share of the wall a view must show")
    parser.add_argument("--min-width-px", type=int, default=DEFAULTS["min_width_px"], help="source pixels across the wall it shows")
    parser.add_argument("--min-cos", type=float, default=DEFAULTS["min_cos"], help="cosine between the view and square on")
    parser.add_argument("--near", type=float, default=DEFAULTS["near_m"], help="metres: a nearer camera is not used")
    parser.add_argument("--far", type=float, default=DEFAULTS["far_m"], help="metres: a further camera is not used")
    args = parser.parse_args()
    began = time.monotonic()
    out = private_folder(args.out or home / "views" / args.split)
    config = {**DEFAULTS, "min_visible": args.min_visible, "min_width_px": args.min_width_px, "min_cos": args.min_cos, "near_m": args.near, "far_m": args.far}
    census = json.loads(args.manifest.expanduser().read_text())
    buildings = check_isolated(census, args.split)
    city, photos = City(args.release, hc.PIN), Photos(args.photos)
    if census["release"] != city.release:
        raise SystemExit("The census was made from another release than the pinned one. Run house_census.py again.")
    crops, manifest = out / "crops", out / "views-manifest.json"
    crops.mkdir(parents=True, exist_ok=True)
    written = set()

    def save(name, picture):
        path = crops / f"{name}.png"
        picture = picture.astype("u1") * 255 if picture.dtype == bool else np.rint(picture).clip(0, 255).astype("u1")
        Image.fromarray(picture).save(path)
        written.add(path.name)
        return f"crops/{path.name}"

    slips = camera_slips([p for b in buildings for f in b["fronts"] for p in f["poses"]], city, photos)
    rows = [view_building(b, city, photos, config, args.split == "noe_holdout", save, slips) for b in buildings]
    found = counts(rows)
    value = {"version": 1, "split": args.split, "release": city.release, "config": config, "credit": CREDIT, "eye_above_ground_m": EYE, "counts": found, "buildings": rows}
    part = manifest.with_suffix(".part")
    part.write_bytes(hc.encoded(value))
    part.replace(manifest)
    # Pictures of an earlier run that this one did not make would pass for its own.
    for path in crops.glob("*.png"):
        if path.name not in written:
            path.unlink()
    print(json.dumps(found, indent=1))
    print(f"{manifest}  {time.monotonic() - began:.1f} s")


if __name__ == "__main__":
    score_command(sys.argv[2:]) if sys.argv[1:2] == ["score"] else main()
