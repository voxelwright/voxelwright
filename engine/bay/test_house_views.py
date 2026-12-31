"""The photograph crops and the photo-against-render score on made-up streets (#2580). Reads nothing from outside the repository."""

import ast
import copy
import math
import tempfile
import unittest
from pathlib import Path

import numpy as np

import house_census as hc
import house_views as hv

HERE = Path(__file__).resolve().parent
CONFIG = hv.DEFAULTS


def wall_front(x=0.0, z=0.0, width=10.0, high=9.0):
    """A front on the x axis that looks south (+z), with level pavement at 0. All metres."""
    cells = [(x * 10, z * 10, (x + width) * 10, z * 10, 0.0, 1.0, width * 10)]
    return hv.front_plane(cells, high * 10, 0, lambda a, b: 0)


def painted_panorama(eye, paint, width=1024):
    """A panorama by a level camera with no solve turn: every ray that meets the plane z = 0 gets `paint(x, y)`."""
    h = width // 2
    lon = ((np.arange(width) + 0.5) / width - 0.5) * 2 * np.pi
    lat = ((np.arange(h) + 0.5) / h - 0.5) * np.pi
    # Camera (x right, y down, z forward) with the identity turn is (east, north, up), so z here is the world's up.
    cx, cy, cz = np.cos(lat)[:, None] * np.sin(lon), np.repeat(np.sin(lat)[:, None], width, 1), np.cos(lat)[:, None] * np.cos(lon)
    with np.errstate(divide="ignore", invalid="ignore"):
        t = eye[2] / cy  # north is -z: the wall lies eye[2] metres north
    hit = cy > 1e-6
    return np.where(hit[..., None], paint(eye[0] + cx * t, eye[1] + cz * t), 90).astype("u1")


def bands(x, y):
    """A colour that says where on the wall it is."""
    return np.stack((np.clip(60 + 14 * y, 0, 240), np.full_like(x, 60), np.clip(60 + 14 * x, 0, 240)), -1)


def original(file, *names, **scope):
    """Functions out of a module this environment cannot import, compiled from its source."""
    tree = ast.parse((HERE / file).read_text())
    tree.body = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name in names]
    space = {"np": np, "math": math, **scope}
    exec(compile(tree, file, "exec"), space)
    return [space[n] for n in names]


class Camera(unittest.TestCase):
    def test_yaw_and_pitch_are_the_pages(self):
        # games/voxels-world boot.ts: yaw = atan2(dx, -dz); figure-told.ts wayOf: a positive pitch looks up.
        for way, yaw, pitch in (((0, 0, -1), 0, 0), ((1, 0, 0), 90, 0), ((0, 0, 1), 180, 0), ((-1, 0, 0), -90, 0), ((0, 1, -1), 0, 45), ((1, -1, 0), 90, -45)):
            got = hv.look_at((5, 6, 7), np.add((5, 6, 7), way))
            np.testing.assert_allclose(got, (yaw, pitch), atol=1e-9)
            np.testing.assert_allclose(hv.camera_axes(*got)[0], np.array(way) / np.linalg.norm(way), atol=1e-9)

    def test_pose_round_trips_through_the_address_and_the_picture(self):
        front = wall_front(width=12)
        eye = (3.25, 2.5, 14.75)
        pose = hv.frame_front(eye, front, 768)
        said = dict(p.split("=") for p in hv.engine_query(pose).split("&"))
        self.assertEqual(tuple(map(float, said["at"].split(","))), eye)
        self.assertEqual(tuple(map(float, said["look"].split(","))), (pose["yaw_deg"], pose["pitch_deg"]))
        self.assertEqual(float(said["fov"]), pose["fov_deg"])
        middle = hv.front_point(front, 6, (front["low"] + front["high"]) / 2)
        np.testing.assert_allclose(hv.project(pose, middle), (pose["width"] / 2 - 0.5, pose["height"] / 2 - 0.5), atol=0.2)
        rays, (forward, _, _) = hv.pose_rays(pose), hv.camera_axes(pose["yaw_deg"], pose["pitch_deg"])
        for row, col in ((0, 0), (100, 300), (pose["height"] - 1, pose["width"] - 1)):
            np.testing.assert_allclose(hv.project(pose, eye + rays[row, col] * 7), (col, row), atol=1e-6)
        self.assertAlmostEqual(math.degrees(math.atan(hv.pose_rays(pose)[0, 0] @ hv.camera_axes(pose["yaw_deg"], pose["pitch_deg"])[2]
                                                      * pose["height"] / (pose["height"] - 1))) * 2, pose["fov_deg"], places=6)
        self.assertGreater(forward[1], 0)

    def test_the_whole_front_is_in_the_picture_and_its_shape_keeps_the_pages_lens(self):
        for width, high, eye in ((6, 14, (3, 2.5, 12)), (40, 5, (20, 2.5, 20)), (10, 9, (-4, 2.5, 8))):
            front = wall_front(width=width, high=high)
            pose = hv.frame_front(eye, front, 768)
            self.assertEqual(max(pose["width"], pose["height"]), 768)
            self.assertLessEqual(pose["width"] / pose["height"], 16 / 9)
            at = hv.project(pose, [hv.front_point(front, u, y) for u in (0, width) for y in (0, high)])
            self.assertTrue(((at >= 0) & (at < (pose["width"], pose["height"]))).all(), at)

    def test_the_copied_rules_are_the_paint_surveys(self):
        rng = np.random.default_rng(1)
        rgb = rng.integers(0, 256, (40, 3)).astype("u1")
        linear, lab, axes, cut = original("facade_evidence.py", "linear", "lab", "axes", "cut", FACE_W=32, FACE_H=40, FOCAL=16.0)
        np.testing.assert_allclose(hv.lab(hv.linear(rgb)), lab(linear(rgb)), atol=1e-4)
        (rotation,) = original("frontage.py", "rotation")
        turn = np.array([1.46, -0.31, 0.17])
        np.testing.assert_allclose(hv.rotation(turn), rotation(turn))
        pano = rng.integers(0, 256, (64, 128, 3)).astype("u1")
        for yaw in (0, 70, 200):
            pose = {"x_m": 0, "y_m": 0, "z_m": 0, "yaw_deg": yaw, "pitch_deg": 0, "fov_deg": math.degrees(2 * math.atan(20 / 16)), "width": 32, "height": 40}
            np.testing.assert_allclose(hv.sample_panorama(pano, rotation(turn), hv.pose_rays(pose)), cut(pano, rotation(turn), math.radians(yaw)), atol=0.05)


class Walls(unittest.TestCase):
    def test_a_front_is_its_main_plane_and_ignores_a_deep_wall(self):
        # A flat wall with a bay standing 0.9 m out of it, and a court 6 m behind.
        rows = [(0, 0, 40, 0, 0.0, 1.0, 40.0), (40, 9, 60, 9, 0.0, 1.0, 20.0), (60, 0, 100, 0, 0.0, 1.0, 40.0), (100, -60, 180, -60, 0.0, 1.0, 80.0)]
        front = hv.front_plane(rows, 90, 0, lambda x, z: x / 10)
        self.assertAlmostEqual(front["width"], 10.0)
        np.testing.assert_allclose(front["normal"], (0, 1), atol=1e-12)
        np.testing.assert_allclose((front["origin"], front["right"]), ((0, 0), (1, 0)), atol=1e-9)
        np.testing.assert_allclose((front["foot_y"][0], front["foot_y"][-1], front["high"]), (0, 1, 9), atol=1e-9)

    def test_distance_and_facing(self):
        front = wall_front()
        self.assertEqual(hv.stands(front, (5, 10)), (10.0, 1.0, 0.0))
        away, cos, angle = hv.stands(front, (15, 10))
        self.assertAlmostEqual(away, math.hypot(5, 10))
        self.assertAlmostEqual(cos, math.cos(math.radians(45)))
        self.assertAlmostEqual(angle, 45)
        self.assertLess(hv.stands(front, (5, -10))[1], 0)

    def test_a_nearer_building_hides_the_wall_behind_it_up_to_its_shadow(self):
        front, eye = wall_front(), (5.0, 2.5, 20.0)
        columns = np.array([1.0, 5.0, 9.0])
        # Halfway to the wall, before its left half only, 4.5 m high: it hides the wall up to 2.5 + (4.5 - 2.5) / 0.5.
        got = hv.horizon(front, eye, columns, [(0, 10, 4, 10, 4.5)])
        self.assertAlmostEqual(got[0], 6.5)
        self.assertEqual(got[1:].tolist(), [-math.inf, -math.inf])
        for behind in ((0, 25, 10, 25, 30), (0, -5, 10, -5, 30), (0, 0.1, 10, 0.1, 30)):  # behind the camera, behind the wall, the wall itself
            self.assertTrue(np.isneginf(hv.horizon(front, eye, columns, [behind])).all(), behind)

    def test_each_reason_for_a_rejection(self):
        front, eye = wall_front(), (5.0, 2.5, 12.0)
        good = (painted_panorama(eye, bands, 2048), np.eye(3))
        reason = lambda eye=eye, photo=good, walls=(), **over: hv.try_camera(front, eye, lambda: photo, walls, {**CONFIG, **over})[0]["reason"]
        self.assertIsNone(reason())
        self.assertEqual(reason((5, 2.5, 26)), "out_of_range")
        self.assertEqual(reason((5, 2.5, 2.4)), "out_of_range")
        self.assertEqual(reason((25, 2.5, 8)), "too_oblique")
        self.assertEqual(reason((5, 2.5, -12)), "too_oblique")
        self.assertEqual(reason(photo=None), "missing_image")
        self.assertEqual(reason(walls=[(-5, 6, 15, 6, 20)]), "occluded")
        self.assertEqual(reason(photo=(np.full((512, 1024, 3), 255, "u1") - np.array([0, 0, 30], "u1"), np.eye(3))), "overexposed")
        self.assertEqual(reason(photo=(np.full((512, 1024, 3), (60, 120, 50), "u1"), np.eye(3))), "occluded")
        self.assertEqual(reason(photo=(good[0][::8, ::8], np.eye(3))), "low_res")
        self.assertIsNone(reason((5, 2.5, 26), far_m=30, min_width_px=100))
        self.assertEqual(reason(min_width_px=2000), "low_res")

    def test_the_furthest_attempt_names_the_rejection(self):
        self.assertEqual(hv.furthest([]), "no_pose")
        self.assertEqual(hv.furthest([{"reason": r} for r in ("too_oblique", "low_res", "occluded")]), "low_res")


class Pictures(unittest.TestCase):
    def test_the_wall_is_unrolled_where_it_stands(self):
        front = wall_front()
        for eye in ((5.0, 2.5, 12.0), (-1.0, 2.5, 9.0)):
            picture, layout = hv.unroll(front, eye, painted_panorama(eye, bands, 2048), np.eye(3), 768)
            self.assertLessEqual(max(picture.shape), 768)
            want = bands(*np.meshgrid(layout["u"], layout["y"]))
            inner = (layout["y"] > 0.5) & (layout["y"] < 9)
            self.assertLess(np.abs(picture - want)[inner].max(), 2.0)
            wall, seen = hv.wall_masks(front, eye, layout, [])
            self.assertEqual(wall.shape, picture.shape[:2])
            self.assertTrue((wall == seen).all())
            self.assertFalse(wall[layout["y"] > 9].any() or wall[layout["y"] < 0].any())

    def test_no_side_passes_the_limit(self):
        for width, high, eye in ((60, 6, (30, 2.5, 3)), (5, 60, (2, 2.5, 4)), (10, 9, (5, 2.5, 25))):
            picture, _ = hv.unroll(wall_front(width=width, high=high), eye, np.zeros((1024, 2048, 3), "u1"), np.eye(3), 768)
            self.assertLessEqual(max(picture.shape), 768)
            self.assertGreater(min(picture.shape[:2]), 20)

    def test_the_context_picture_and_its_mask_show_the_same_wall(self):
        front, eye = wall_front(), (1.0, 2.5, 12.0)
        photo = (painted_panorama(eye, bands, 2048), np.eye(3))
        _, got = hv.try_camera(front, eye, lambda: photo, [], CONFIG)
        picture, mask, pose = hv.context_view(front, eye, photo, got["mask"], got["layout"], 768)
        self.assertEqual(picture.shape, (pose["height"], pose["width"], 3))
        for u, y in ((1.5, 1.5), (5, 4), (8.5, 8)):
            col, row = np.rint(hv.project(pose, hv.front_point(front, u, y))).astype(int)
            self.assertTrue(mask[row, col])
            np.testing.assert_allclose(picture[row, col], bands(np.array(u), np.array(y)), atol=3)
        for u, y in ((-0.5, 4), (10.5, 4), (5, 9.6), (5, -0.3)):
            col, row = np.rint(hv.project(pose, hv.front_point(front, u, y))).astype(int)
            self.assertFalse(mask[row, col], (u, y))

    def test_sky_is_above_and_a_blue_or_white_house_is_not(self):
        for sky in ((90, 150, 230), (225, 228, 232)):
            rgb = np.full((100, 60, 3), (150, 120, 100), "u1")
            rgb[:40] = sky
            rgb[20:22] = 40  # a wire
            rgb[60:80] = (60, 90, 160)  # a blue storey
            lost = hv.photo_losses(rgb)
            self.assertEqual((lost["sky"].sum(1) > 0).nonzero()[0].tolist(), list(range(40)))
            self.assertEqual(hv.skyline(rgb).tolist(), [40] * 60)
        self.assertEqual(hv.skyline(np.full((50, 9, 3), (240, 232, 215), "u1")).tolist(), [0] * 9)


class Choice(unittest.TestCase):
    def row(self, id, x, angle, score, drive=0, reason=None, sky=0.0, doubt=None):
        return {"id": id, "eye": (x, 2.5, 10.0), "angle_deg": angle, "score": score, "pass": drive, "reason": reason, "lost": {"sky": sky}, "sideways": {"doubt": doubt}}

    def pick(self, *rows, **over):
        out = hv.choose_views(rows, CONFIG, **over)
        self.assertEqual(out, hv.choose_views(rows[::-1], CONFIG, **over))
        return [(r["id"], r["role"]) for r in out]

    def test_the_second_view_must_differ_by_place_or_angle(self):
        best = self.row("a", 0, 0, 0.9)
        self.assertEqual(self.pick(best, self.row("b", 3.9, 14.9, 0.8)), [("a", "fit")])
        self.assertEqual(self.pick(best, self.row("b", 4.0, 1, 0.8)), [("a", "fit"), ("b", "fit")])
        self.assertEqual(self.pick(best, self.row("b", 1, 15, 0.8)), [("a", "fit"), ("b", "fit")])
        self.assertEqual(self.pick(best, self.row("b", 9, 40, 0.8, reason="occluded")), [("a", "fit")])
        self.assertEqual(len(self.pick(best, *(self.row(str(i), 5 * i + 5, 0, 0.5) for i in range(4)))), 2)

    def test_another_drive_is_preferred_and_kept_for_evaluation(self):
        rows = self.row("a", 0, 0, 0.9), self.row("b", 6, 20, 0.8), self.row("c", 8, 25, 0.3, drive=1)
        self.assertEqual(self.pick(*rows), [("a", "fit"), ("c", "evaluation")])
        unknown = self.row("d", 8, 25, 0.3, drive=None)
        self.assertEqual(self.pick(rows[0], unknown), [("a", "fit"), ("d", "fit")])
        self.assertEqual(self.pick(*rows, held_out=True), [("a", "evaluation"), ("c", "evaluation")])

    def test_sky_in_the_wall_marks_a_view_as_doubtful(self):
        out = hv.choose_views([self.row("a", 0, 0, 0.9, sky=0.01), self.row("b", 9, 0, 0.8, sky=0.2)], CONFIG)
        self.assertEqual([(r["doubtful"], r["doubts"]) for r in out], [(False, []), (True, ["sky_in_wall"])])

    def test_a_doubtful_view_is_taken_only_where_no_other_serves(self):
        bad = self.row("a", 0, 0, 0.9, doubt="ends_not_seen")
        self.assertEqual(self.pick(bad, self.row("b", 1, 1, 0.3)), [("b", "fit")])
        self.assertEqual(self.pick(bad, self.row("b", 9, 0, 0.3)), [("b", "fit"), ("a", "fit")])
        (alone,) = hv.choose_views([bad], CONFIG)
        self.assertEqual((alone["doubtful"], alone["doubts"]), (True, ["ends_not_seen"]))

    def test_a_split_never_reaches_the_held_out_block(self):
        building = lambda id, *poses: {"id": id, "fronts": [{"poses": [{"id": p} for p in poses]}]}
        census = {"splits": {"clay_powell": {"buildings": [building("a", "1")]}, "multi_neighbourhood_sample": {"buildings": [building("b", "1", "2")]},
                             "noe_holdout": {"buildings": [building("c", "3")]}}}
        self.assertEqual([b["id"] for b in hv.check_isolated(census, "clay_powell")], ["a"])
        for change, split, said in ((building("a", "9"), "clay_powell", "share buildings"), (building("d", "2"), "multi_neighbourhood_sample", "held-out")):
            bad = copy.deepcopy(census)
            bad["splits"]["noe_holdout"]["buildings"].append(change)
            with self.assertRaisesRegex(ValueError, said):
                hv.check_isolated(bad, split)
        with self.assertRaisesRegex(ValueError, "no split"):
            hv.check_isolated(census, "elsewhere")


class FakeCity:
    def __init__(self, *rows):
        self.found = {o["id"]: o for o in hc.audit(rows)[0]}
        self.ground = lambda x, z: 0

    def around(self, bounds):
        return self.found


class FakePhotos:
    """One camera 12 m south of the wall z = 0 and one place where the record has no picture."""

    def __init__(self, eye):
        self.photo = painted_panorama(eye, bands, 2048), np.eye(3)

    def meta(self, square, id):
        return None

    def __call__(self, square, id):
        return None if id == "gone" else self.photo


class Building(unittest.TestCase):
    def test_every_building_gets_a_row_with_views_or_a_reason(self):
        flags = 1 | hc.STREET | hc.EAVE | 90 << 8
        house = {"tile": "0_0", "style": 30, "base": 0, "verts": [[0, -100, 1], [100, -100, 1], [100, 0, flags], [0, 0, 1 | 4]]}
        city = FakeCity(house)
        (own,) = city.found.values()
        pose = lambda id: {"id": id, "square": "s", "x_m": 5.0, "z_m": 12.0, "pass": 0}
        row = lambda *poses: {"id": own["id"], "ring": own["ring"], "bounds": own["bounds"], "neighbourhood": "Made up", "fronts": [{"length_m": 10.0, "poses": list(poses)}]}
        saved = {}

        def save(name, picture):
            saved[name] = picture
            return name

        run = lambda *poses: hv.view_building(row(*poses), city, FakePhotos((5.0, 2.5, 12.0)), CONFIG, False, save)
        good = run(pose("gone"), pose("seen"))
        ((view,),) = [f["views"] for f in good["fronts"]]
        self.assertEqual((good["status"], view["id"], view["pose"]["yaw_deg"], view["query"][:15]), ("usable", "seen", 0.0, "at=5.0,2.5,12.0"))
        self.assertEqual(set(view["files"].values()), set(saved))
        self.assertEqual(saved[view["files"]["context"]].shape[:2], (view["pose"]["height"], view["pose"]["width"]))
        self.assertGreater(view["slip_px"]["context"], 0)
        bad, none = run(pose("gone")), run()
        self.assertEqual([(b["status"], b["reason"]) for b in (bad, none)], [("rejected", "missing_image"), ("rejected", "no_pose")])
        found = hv.counts([good, bad, none])
        self.assertEqual((found["buildings"], found["buildings_with_a_view"], found["buildings_rejected"]), (3, 1, {"missing_image": 1, "no_pose": 1}))
        with self.assertRaisesRegex(ValueError, "census again"):
            hv.view_building({**row(), "ring": "other"}, city, None, CONFIG, False, save)

    def test_the_output_stays_out_of_git(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.assertEqual(hv.private_folder(root / "views"), (root / "views").resolve())
            (root / ".git").mkdir()
            for path in (root, root / "views"):
                with self.assertRaises(SystemExit):
                    hv.private_folder(path)


class Row:
    """A row of narrow houses on the wall z = 0, no two alike in colour, height or width, and a drive past it.

    Every photograph is painted from where its camera stood. The census has the camera `error` away from there.
    """

    WIDTHS, HEIGHTS = (6.0, 7.5, 5.5, 8.0, 6.5), (8.0, 9.5, 7.0, 10.0, 8.5)
    PAINT = np.array([(190, 90, 70), (90, 130, 125), (205, 190, 150), (125, 105, 150), (150, 120, 60)], float)
    ENDS = np.cumsum((0.0, *WIDTHS))

    painted = {}  # the photographs do not depend on the error, and take longest to make

    def __init__(self, error, alike=False):
        self.walls, self.error = np.repeat(self.PAINT[:1], 5, 0) if alike else self.PAINT, error
        self.HEIGHTS = (9.0,) * 5 if alike else self.HEIGHTS
        flags = lambda high: 1 | hc.STREET | hc.EAVE | int(high * 10) << 8
        self.city = FakeCity(*({"tile": "0_0", "style": 30, "base": 0, "verts": [[a, -100, 1], [b, -100, 1], [b, 0, flags(h)], [a, 0, 1 | 4]]}
                               for a, b, h in zip((self.ENDS * 10).astype(int).tolist(), (self.ENDS[1:] * 10).astype(int).tolist(), self.HEIGHTS)))
        self.eyes = {str(i): (x, 2.5, 11.0) for i, x in enumerate((9.0, 16.0, 23.0))}
        if alike not in self.painted:
            self.painted[alike] = {i: painted_panorama(eye, self.paint, 2048) for i, eye in self.eyes.items()}
        self.pictures = self.painted[alike]
        self.poses = [{"id": i, "square": "s", "x_m": e[0] + error[0], "z_m": e[2] + error[1], "pass": 0} for i, e in self.eyes.items()]

    def house(self, x):
        return np.clip(np.searchsorted(self.ENDS, x, "right") - 1, 0, 4)

    def paint(self, x, y):
        n = self.house(x)
        out = self.walls[n]
        across = (x - self.ENDS[n]) / np.take(self.WIDTHS, n)
        glass = (np.abs(across % 0.5 - 0.25) < 0.09) & (np.abs(y % 3 - 1.7) < 0.7)
        out = np.where(glass[..., None], (45, 50, 60), out)
        return np.where(((y > np.take(self.HEIGHTS, n)) | (x < 0) | (x > self.ENDS[-1]))[..., None], (110, 160, 235), out)

    def meta(self, square, id):
        x, z = self.eyes[id][0] + self.error[0], self.eyes[id][2] + self.error[1]
        lon, lat = hc.utm().transform(500000 + x, 4250000 - z, direction="INVERSE")
        return {"captured_at": 1000 * int(id) + 1, "computed_geometry": {"coordinates": [lon, lat]}}

    def __call__(self, square, id):
        return self.pictures[id], np.eye(3)

    def view(self, k, slips):
        """The one view of house k: (its row, how much of what the mask keeps is another house's paint)."""
        own = next(o for o in self.city.found.values() if o["bounds"][0] == round(self.ENDS[k] * 10))
        row = {"id": own["id"], "ring": own["ring"], "bounds": own["bounds"], "neighbourhood": "Made up", "fronts": [{"length_m": self.WIDTHS[k], "poses": self.poses[1:2]}]}
        kept = {}
        got = hv.view_building(row, self.city, self, {**CONFIG, "min_width_px": 100}, False, lambda name, picture: kept.setdefault(name, picture) is None or name, *slips)
        (view,) = got["fronts"][0]["views"]
        paint = kept[view["name"] + "-rectified"][kept[view["name"] + "-rectified_mask"]]
        nearest = np.linalg.norm(paint[:, None] - np.vstack((self.walls, [(45, 50, 60)])), axis=-1).argmin(1)
        return view, float(((nearest != k) & (nearest != 5)).mean())


class Sideways(unittest.TestCase):
    """The next house in the picture: the camera was solved metres off along the street (#2580)."""

    def test_a_drive_solved_off_the_street_is_put_back_and_shows_one_house(self):
        for error in ((2.2, 0.0), (-2.0, 0.6), (0.0, 0.0)):
            row = Row(error)
            slips = hv.camera_slips(row.poses, row.city, row)
            self.assertEqual(set(slips), {"0", "1", "2"})
            for (east, south), _ in slips.values():
                self.assertAlmostEqual(east, -error[0], delta=0.45)
            for k in (1, 2):
                view, others = row.view(k, (slips,))
                self.assertLess(others, 0.02, (error, k))
                self.assertEqual((view["doubtful"], view["doubts"]), (False, []), (error, k, view.get("sideways")))
                self.assertAlmostEqual(view["pose"]["x_m"], 16, delta=0.45)
                self.assertEqual(view["moved_m"], list(slips["1"][0]))

    def test_a_strip_of_the_next_house_is_never_passed_as_clean(self):
        # What the program did before the cameras were put back: the picture is cut from the solved place.
        for error in (2.2, -2.2, 1.6, -1.6):
            for k in (1, 2):
                view, others = Row((error, 0.0)).view(k, ())
                self.assertGreater(others, 0.05)
                self.assertTrue(view["doubtful"], (error, k, view.get("sideways")))

    def test_houses_that_cannot_be_told_apart_are_doubtful(self):
        self.assertIn("ends_not_seen", Row((0.0, 0.0), alike=True).view(2, ())[0]["doubts"])

    def test_without_evidence_nothing_is_moved(self):
        none = np.zeros((51, 51))
        self.assertEqual(hv.settle((none, 0, none, 0)), ((0.0, 0.0), 0.0))

    def test_the_mask_leaves_out_the_party_walls_and_a_corner_that_looks_away(self):
        front, eye = wall_front(), (5.0, 2.5, 12.0)
        _, got = hv.try_camera(front, eye, lambda: (painted_panorama(eye, bands, 2048), np.eye(3)), [], CONFIG)
        shown = got["layout"]["u"][got["mask"].any(0)]
        self.assertTrue(hv.MARGIN <= shown.min() < 0.6 and 9.4 < shown.max() <= 10 - hv.MARGIN)
        # The last 1.5 m are cut back at 45 degrees, towards the side street.
        cut = math.sqrt(0.5)
        front = hv.front_plane([(0, 0, 85, 0, 0.0, 1.0, 85.0), (85, 0, 100, -15, cut, cut, 21.0)], 90, 0, lambda x, z: 0)
        u = np.array([0.5, 5.0, 8.4, 9.0, 9.9])
        self.assertEqual(hv.turned_away(front, (-6.0, 2.5, 10.0), u).tolist(), [False, False, False, True, True])
        self.assertFalse(hv.turned_away(front, (12.0, 2.5, 10.0), u).any())


def facade(wall=(170, 140, 110), glass=(40, 45, 60), sky=40, move=(0, 0)):
    """A wall under a blue sky with three storeys of uneven windows and a pale cornice."""
    rgb = np.full((300, 240, 3), wall, "u1")
    rgb[sky : sky + 12] = (225, 215, 200)
    for y in (75, 150, 232):
        for x in (20, 62, 130, 190):
            rgb[y - 4 : y + 44, x - 4 : x + 30] = (225, 215, 200)
            rgb[y : y + 40, x : x + 26] = glass
    rgb = hv.shifted(hv.shifted(rgb, move[0], 0), move[1], 1)
    rgb[: sky + move[0]] = (110, 160, 235)
    return rgb


class Score(unittest.TestCase):
    def setUp(self):
        self.photo, self.mask = facade(), np.zeros((300, 240), bool)
        self.mask[45:290, 10:230] = True

    def score(self, render, name="x", **over):
        a, b = (hv.score_photo_vs_render(self.photo, render, self.mask, name, **over) for _ in range(2))
        self.assertEqual(a, b)
        return a

    def test_the_same_picture_is_perfect(self):
        for slip in (0, 15):
            s = self.score(self.photo.copy(), slip_px=slip)
            self.assertEqual((s["edge_iou_upright"], s["edge_iou_level"], s["delta_e_wall"], s["delta_e_trim"]), (1.0, 1.0, 0.0, 0.0))
            self.assertEqual((s["contrast_log2"], s["roofline"], s["weakness"], s["dominant"], s["slid_px"]), (0.0, 0.0, 0.0, None, [0, 0]))

    def test_each_fault_is_named_and_ranks_above_the_right_render(self):
        flat = np.clip(150 + (self.photo.astype(float) - 150) * 0.12, 0, 255).astype("u1")
        flat[:40] = self.photo[:40]
        blank = facade(glass=(170, 140, 110))
        blank[52:] = (170, 140, 110)
        cases = {"moved": facade(move=(0, 9)), "painted": facade(wall=(60, 120, 190)), "flat": flat, "low": facade(sky=85), "blank": blank, "right": self.photo}
        scores = {k: self.score(v, k) for k, v in cases.items()}
        self.assertLess(scores["moved"]["edge_iou_upright"], 0.2)
        self.assertEqual(scores["moved"]["dominant"], "geometry_edges")
        self.assertGreater(scores["painted"]["delta_e_wall"], 40)
        self.assertEqual(scores["painted"]["dominant"], "colour_delta_e")
        self.assertLess(scores["flat"]["contrast_log2"], -1.5)
        self.assertEqual(scores["flat"]["dominant"], "contrast_flatness")
        self.assertEqual(scores["low"]["roofline"], 0.15)
        self.assertEqual(scores["low"]["dominant"], "roofline_mismatch")
        self.assertEqual(scores["blank"]["edge_iou_upright"], 0.0)
        ranked = hv.rank_weaknesses(scores.values())
        self.assertEqual(ranked, hv.rank_weaknesses(list(scores.values())[::-1]))
        self.assertEqual((ranked[-1]["name"], ranked[-1]["rank"]), ("right", 6))
        self.assertTrue(all(r["weakness"] > 0.1 for r in ranked[:-1]))

    def test_a_camera_slip_is_forgiven_only_when_asked_and_is_reported(self):
        moved = facade(move=(6, -9))
        self.assertEqual(self.score(moved)["dominant"], "geometry_edges")
        s = self.score(moved, slip_px=12)
        self.assertEqual(s["slid_px"], [-6, 9])
        self.assertGreater(min(s["edge_iou_upright"], s["edge_iou_level"]), 0.9)
        self.assertLess(s["weakness"], 0.05)
        self.assertNotEqual(self.score(moved, slip_px=3)["slid_px"], [-6, 9])

    def test_too_little_wall_is_said_and_ranks_last(self):
        self.mask[:] = False
        self.mask[100:110, 100:110] = True
        none = self.score(self.photo, "none")
        self.assertEqual((none["status"], none["reason"]), ("abstained", "too_little_wall"))
        self.mask[45:290, 10:230] = True
        ranked = hv.rank_weaknesses([none, self.score(self.photo, "right")])
        self.assertEqual([(r["name"], r["rank"]) for r in ranked], [("right", 1), ("none", None)])

    def test_no_sky_gives_no_roofline_and_sizes_must_agree(self):
        self.photo[:40] = (170, 140, 110)
        self.assertIsNone(self.score(self.photo)["roofline"])
        with self.assertRaisesRegex(ValueError, "same pixels"):
            hv.score_photo_vs_render(self.photo, self.photo[1:], self.mask)


class Renders(unittest.TestCase):
    """A render of the page at a context pose against both crops of its view."""

    def setUp(self):
        # The wall stands on z = 0 and is seen aslant, so a mistake in the frame or a flip cannot cancel out.
        self.front, self.eye = wall_front(), (1.0, 2.5, 12.0)
        self.pose = hv.frame_front(self.eye, self.front, 640)
        self.plane = {"origin_m": self.front["origin"], "right": self.front["right"], "width_m": 10.0,
                      "picture_low_m": self.front["low"] - hv.FOOT, "picture_high_m": self.front["high"] + hv.HEADROOM}
        rays = hv.pose_rays(self.pose)
        hit = np.array(self.eye) + rays * (-self.eye[2] / rays[..., 2])[..., None]
        self.render = bands(hit[..., 0], hit[..., 1]).astype("u1")
        h, w = 440, 400
        self.x, self.y = np.meshgrid((np.arange(w) + 0.5) / 40, self.plane["picture_high_m"] - (np.arange(h) + 0.5) / 40)
        self.wall = (self.y > 0) & (self.y < 9)
        self.crops = {"rectified": bands(self.x, self.y).astype("u1"), "rectified_mask": self.wall, "context": self.render,
                      "context_mask": (hit[..., 0] > 0) & (hit[..., 0] < 10) & (hit[..., 1] > 0) & (hit[..., 1] < 9)}
        self.view = {"name": "a", "pose": self.pose, "slip_px": {"rectified": 0, "context": 0}}

    def test_a_render_is_unrolled_onto_the_wall_it_shows(self):
        flat, inside = hv.unroll_render(self.render, self.pose, self.plane, self.wall.shape)
        self.assertTrue(inside.all())
        self.assertLess(np.abs(flat.astype(float) - bands(self.x, self.y))[self.wall].max(), 3)
        _, less = hv.unroll_render(self.render, {**self.pose, "yaw_deg": self.pose["yaw_deg"] + 20}, self.plane, self.wall.shape)
        self.assertTrue(0 < less.sum() < less.size)

    def test_both_crops_are_scored_and_a_useless_render_is_not(self):
        s = hv.score_view(self.view, self.plane, self.crops, self.render)
        self.assertLess(s["rectified"]["weakness"], 0.05)
        self.assertEqual(s["context"]["weakness"], 0.0)
        for render, reason in ((np.zeros_like(self.render), "blank_render"), (self.render[1:], "wrong_size")):
            s = hv.score_view(self.view, self.plane, self.crops, render)
            self.assertEqual([(s[k]["status"], s[k]["reason"]) for k in ("rectified", "context")], [("abstained", reason)] * 2)


if __name__ == "__main__":
    unittest.main()
