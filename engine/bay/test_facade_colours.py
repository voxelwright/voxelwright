"""A panorama of a street whose wall colours are known, measured by facade_colours on the CPU with no network (#2580).

The scene: a cream house with white-framed windows and a sage ground storey, a blue neighbour to its right and a red
building to the left, a white pavement and a grey road. The photograph is half exposed and tinted, and the camera is
turned and tilted. The measured body, street and trim must come back as the albedo the scene was painted with; a
mirrored projection, a camera rotation applied the wrong way round, or a missing exposure or white balance must not.

    PYTHONPATH=~/.village/engine/bay/facade-colours/pydeps ~/.village/engine/bay/recon-1867/venv-torch/bin/python \
        -m unittest engine/bay/test_facade_colours.py
"""

import math
import sys
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))

import facade_colours as fc  # noqa: E402
from facade_evidence import encoded, lab, linear  # noqa: E402
from frontage import rotation  # noqa: E402

CREAM = np.array([0.62, 0.52, 0.34])
SAGE = np.array([0.20, 0.27, 0.17])
TRIM = np.array([0.70, 0.69, 0.66])
BLUE = np.array([0.12, 0.22, 0.45])
RED = np.array([0.42, 0.08, 0.06])
GLASS = np.array([0.02, 0.025, 0.03])
PAVEMENT = np.array([0.75, 0.75, 0.75])
ROAD = np.array([0.16, 0.16, 0.16])
SKY = np.array([0.30, 0.50, 0.95])
EXPOSE = 0.5
CAST = np.array([1.07, 1.0, 0.93])
EAVE = 10.0  # metres
# Fronts (east, north) in metres, left to right as seen from the camera at the origin looking north-east.
FRONTS = {"red": ((-12.0, 9.0), (-3.0, 9.5)), "cream": ((3.0, 12.0), (11.0, 10.0)), "blue": ((11.0, 10.0), (19.0, 8.0))}


def outline(a, b, depth=8.0):
    """A rectangular building behind the front a-b, as tile vertices in cells: front open to the street, eave surveyed."""
    (ax, an), (bx, bn) = a, b
    ux, un = bx - ax, bn - an
    length = math.hypot(ux, un)
    nx, nn = -un / length * depth, ux / length * depth  # away from the camera
    ring = [(ax, an), (bx, bn), (bx + nx, bn + nn), (ax + nx, an + nn)]
    eave = int(EAVE * 10)
    open_air = 1 | 128 | eave << 8
    verts = []
    for i, (e, n) in enumerate(ring):
        flags = open_air | (2 if i == 0 else 0) | (4 if i == 3 else 0)
        verts.append((round(e * 10), round(-n * 10), flags))
    return np.array(verts, "i4")


def city():
    c = fc.City.__new__(fc.City)
    c.p = dict(gx0=-2000, gz0=-2000, gw=400, tx0=-2000, tz0=-2000, tw=800, ground=np.zeros((400, 400), "i2"), top=np.zeros((800, 800), "i2"))
    found = {name: (outline(*front), (0, 0, 32, 0)) for name, front in FRONTS.items()}
    c.keys = [tuple(fc.outline_key(v)) for v, _ in found.values()]
    c.buildings = list(found.values())
    c.walls = c._walls()
    c.names = list(found)
    return c


def camera_rotation():
    """World (east, north, up) to camera (right, down, forward): turned 50 degrees from north, tilted and rolled."""
    level = np.array([[1.0, 0, 0], [0, 0, -1.0], [0, 1.0, 0]])  # forward north, down is -up
    yaw, pitch, roll = math.radians(-50), math.radians(4), math.radians(-3)
    turn = np.array([[math.cos(yaw), -math.sin(yaw), 0], [math.sin(yaw), math.cos(yaw), 0], [0, 0, 1]])
    tilt = np.array([[1, 0, 0], [0, math.cos(pitch), -math.sin(pitch)], [0, math.sin(pitch), math.cos(pitch)]])
    spin = np.array([[math.cos(roll), -math.sin(roll), 0], [math.sin(roll), math.cos(roll), 0], [0, 0, 1]])
    R = spin @ tilt @ level @ turn
    import cv2

    vec = cv2.Rodrigues(R)[0].ravel()
    assert np.allclose(rotation(vec), R, atol=1e-6)
    return vec


def albedo(name, e, n, up, s, along):
    """The paint at a point of a front: `up` metres above the street, `along` metres from its left end."""
    if name == "red":
        return RED
    if name == "blue":
        return BLUE
    # Windows 1.2 m by 1.6 m every 2.5 m, at two storeys, framed by 0.15 m of trim; the ground storey sage.
    cx = (np.floor(along / 2.5) + 0.5) * 2.5
    out = np.tile(CREAM, (len(up), 1))
    for mid in (4.9, 7.9):
        fx, fy = np.abs(along - cx), np.abs(up - mid)
        frame = (fx <= 0.75) & (fy <= 0.95)
        pane = (fx <= 0.6) & (fy <= 0.8)
        out[frame] = TRIM
        out[pane] = GLASS
    out[up < 3.2] = SAGE
    return out


def render(height=1024):
    """The scene as an equirectangular photograph from the camera, rays traced independently of facade_colours."""
    W, H = 2 * height, height
    R = rotation(camera_rotation())
    u, v = np.meshgrid((np.arange(W) + 0.5) / W, (np.arange(H) + 0.5) / H)
    lon, lat = (u - 0.5) * 2 * math.pi, (v - 0.5) * math.pi
    cam = np.stack([np.sin(lon) * np.cos(lat), np.sin(lat), np.cos(lon) * np.cos(lat)], -1).reshape(-1, 3)
    world = cam @ R  # R maps world to camera; its transpose maps back
    colour = np.tile(SKY, (len(world), 1))
    depth = np.full(len(world), np.inf)
    eye = fc.EYE / 10
    down = world[:, 2] < 0
    t = np.where(down, -eye / np.minimum(world[:, 2], -1e-9), np.inf)
    ground = down & (t < 200)
    gn = world[:, 1] * t
    colour[ground] = np.where((gn[ground] >= 6.5)[:, None], PAVEMENT, ROAD)
    depth[ground] = t[ground]
    for name, ((ax, an), (bx, bn)) in FRONTS.items():
        a, d = np.array([ax, an]), np.array([bx - ax, bn - an])
        normal = np.array([-d[1], d[0]]) / np.linalg.norm(d)
        hit_t = (a @ normal) / np.where(np.abs(world[:, :2] @ normal) < 1e-9, 1e-9, world[:, :2] @ normal)
        p = world[:, :2] * hit_t[:, None]
        s = ((p - a) @ d) / (d @ d)
        up = world[:, 2] * hit_t + eye
        hit = (hit_t > 0) & (s >= 0) & (s <= 1) & (up >= 0) & (up <= EAVE) & (hit_t < depth)
        colour[hit] = albedo(name, *p[hit].T, up[hit], s[hit], s[hit] * np.linalg.norm(d))
        depth[hit] = hit_t[hit]
    photo = encoded(colour * EXPOSE * CAST)
    return np.rint(photo).reshape(H, W, 3).astype("u1")


class ByColour:
    """A segmenter that knows the scene's paints: the ADE20K class of the paint nearest each pixel."""

    CLASSES = [(SKY, 2), (ROAD, 6), (PAVEMENT, 11), (CREAM, 1), (SAGE, 1), (TRIM, 1), (BLUE, 1), (RED, 1), (GLASS, 8)]

    def __init__(self):
        import torch

        self.torch = torch
        self.ref = torch.tensor(np.array([encoded(c * EXPOSE * CAST) for c, _ in self.CLASSES]), dtype=torch.float32)
        self.ids = torch.tensor([k for _, k in self.CLASSES], dtype=torch.uint8)

    def __call__(self, faces):
        px = faces.permute(0, 2, 3, 1)[..., None, :]
        return self.ids[((px - self.ref) ** 2).sum(-1).argmin(-1)]


def measure():
    import torch

    c = city()
    m = fc.Measurer(c, torch.device("cpu"), ByColour(), batch=4)
    plan = m.plan(dict(id="synthetic", x=0.0, z=0.0, rot=camera_rotation().tolist()))
    assert plan is not None
    m.add(plan, PANO)
    m.flush()
    return c, {c.names[b]: rec for (_, b), rec in m.views.items()}


def delta(measured, truth):
    return float(np.linalg.norm(lab(measured[0]) - lab(truth)))


PANO = render()


class Geometry(unittest.TestCase):
    def test_walls_face_out_of_their_buildings_and_keys_are_the_outline_bounds(self):
        c = city()
        fronts = [w for w in c.walls if w[10]]
        self.assertEqual(len(fronts), 3)
        for w in fronts:
            mid = np.array([(w[0] + w[2]) / 2, (w[1] + w[3]) / 2])
            # The camera stands at the frame's origin, in front of every street wall.
            self.assertGreater(float(-mid @ w[4:6]), 0)
        v = outline(*FRONTS["cream"])
        self.assertEqual(fc.outline_key(v), [int(v[:, 0].min()), int(v[:, 1].min()), int(np.ptp(v[:, 0])), int(np.ptp(v[:, 1]))])


class KnownWall(unittest.TestCase):
    def test_the_cream_house_is_measured_as_painted(self):
        _, seen = measure()
        cream = seen["cream"]
        self.assertLess(delta(cream["body"], CREAM), 3.0, lab(cream["body"][0]))
        self.assertLess(delta(cream["street"], SAGE), 4.0, lab(cream["street"][0]))
        self.assertIsNotNone(cream["trim"])
        self.assertLess(delta(cream["trim"], TRIM), 6.0, lab(cream["trim"][0]))

    def test_the_neighbours_keep_their_own_colours(self):
        _, seen = measure()
        self.assertLess(delta(seen["blue"]["body"], BLUE), 4.0)
        self.assertIsNone(seen["blue"]["trim"])

    def test_a_mirrored_projection_reads_the_wrong_wall(self):
        real = fc.pano_pixel

        def mirrored(cam, width, height, xp=np):
            uu, vv = real(cam, width, height, xp)
            return width - 1 - uu, vv

        with mock.patch.object(fc, "pano_pixel", mirrored):
            _, seen = measure()
        body = seen.get("cream", {}).get("body")
        self.assertTrue(body is None or delta(body, CREAM) > 10)

    def test_a_rotation_applied_backwards_reads_the_wrong_wall(self):
        real = fc.rotation
        with mock.patch.object(fc, "rotation", lambda r: real(r).T):
            _, seen = measure()
        body = seen.get("cream", {}).get("body")
        self.assertTrue(body is None or delta(body, CREAM) > 10)

    def test_without_white_balance_or_exposure_the_colour_is_off(self):
        real = fc.face_balance
        with mock.patch.object(fc, "face_balance", lambda f, l: (real(f, l)[0], np.ones(3, "f4"))):
            _, seen = measure()
        self.assertGreater(delta(seen["cream"]["body"], CREAM), 3.0)
        with mock.patch.object(fc, "face_balance", lambda f, l: (1.0, real(f, l)[1])):
            _, seen = measure()
        self.assertGreater(delta(seen["cream"]["body"], CREAM), 10.0)


class Sun(unittest.TestCase):
    """Views of a wall facing away from the sun, or in a neighbour's shadow, are told apart (they read dark and blue)."""

    def pooled_sky(self, az, el, rot):
        """A panorama pooled 8 x 8 (128 x 256) with a blown-out sun at azimuth `az`, elevation `el` (degrees)."""
        h, w = 128, 256
        small = np.full((h, w, 3), 150, "u1")
        R = rotation(rot)
        world = np.array([math.sin(math.radians(az)) * math.cos(math.radians(el)), math.cos(math.radians(az)) * math.cos(math.radians(el)), math.sin(math.radians(el))])
        cam = R @ world
        u = (math.atan2(cam[0], cam[2]) / (2 * math.pi) + 0.5) % 1
        v = 0.5 + math.atan2(cam[1], math.hypot(cam[0], cam[2])) / math.pi
        r, c = int(v * h), int(u * w)
        small[max(0, r - 3) : r + 4, [(c + k) % w for k in range(-4, 5)]] = 255
        return small

    def test_the_sun_is_found_where_it_shines(self):
        rot = camera_rotation()
        sun = fc.sun_of(self.pooled_sky(120, 30, rot), rot)
        self.assertIsNotNone(sun)
        self.assertAlmostEqual(math.degrees(math.atan2(sun[0], sun[1])), 120, delta=4)
        self.assertAlmostEqual(math.degrees(math.asin(sun[2])), 30, delta=4)
        overcast = np.full((128, 256, 3), 250, "u1")
        self.assertIsNone(fc.sun_of(overcast, rot))

    def test_a_wall_facing_away_or_in_a_shadow_is_not_lit(self):
        c = city()
        front = next(w for w in c.walls if w[10] and c.names[int(w[9])] == "cream")
        towards = np.array([0.0, -1.0, 0.5]) / math.hypot(1, 0.5)  # from the south, where the fronts look
        away = np.array([0.0, 1.0, 0.5]) / math.hypot(1, 0.5)
        self.assertEqual(fc.sunlit(c.p, front, towards), 1.0)
        self.assertEqual(fc.sunlit(c.p, front, away), 0.0)
        # A 30 m block across the street, between the front and a low sun.
        p = dict(c.p, top=c.p["top"].copy())
        p["top"][(-60 - p["tz0"]) // 5 : (-20 - p["tz0"]) // 5, :] = 300
        self.assertEqual(fc.sunlit(p, front, towards), 0.0)


class Consensus(unittest.TestCase):
    def test_trust_needs_agreeing_views(self):
        view = lambda srgb: (linear(np.array(srgb, "f4")), 900, 0.0, 0.6)  # noqa: E731
        one = fc.agree_lab([view([214, 200, 170])])
        self.assertEqual(one["trust"], 0)
        three = fc.agree_lab([view([214, 200, 170]), view([212, 199, 168]), view([216, 201, 171])])
        self.assertEqual(three["trust"], 2)
        torn = fc.agree_lab([view([214, 200, 170]), view([60, 90, 160])])
        self.assertEqual(torn["trust"], 0)


if __name__ == "__main__":
    unittest.main()
