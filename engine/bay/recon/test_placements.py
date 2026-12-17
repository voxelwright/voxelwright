"""    python engine/bay/recon/test_placements.py

Every place here is made up."""
import copy
import random
import unittest

import numpy as np

import placements
import world


def face(x, y, z, turn, wide, tall, kind='poster'):
    return {'kind': kind, 'mount': 'facade', 'host': None, 'source': 'seen', 'light': 'none',
            'face': {'centre': [x, y, z], 'turn': turn, 'tilt': 0., 'size': [wide, tall]},
            'frame': {'border': .05, 'deep': .1, 'posts': []}, 'evidence': [], 'error_cm': 3.}


STREET = [
    face(100, 9, 200, 90, 7.3, 3.6, 'billboard'), face(100.4, 9, 200, 270, 7.3, 3.6, 'billboard'),     # back to back
    face(120, 2, 210, 0, 1.2, 1.8), face(121.35, 2, 210, 0, 1.2, 1.8),                                 # side by side
    face(140, 2, 220, 359.5, 1.2, 1.8), face(160, 5, 230, 180, 3, 6, 'wall')]


def ids(listed, state='standing'):
    return {tuple(p['face']['centre']): p['id'] for p in listed if p['state'] == state}


class Cameras(unittest.TestCase):
    def test_unsupported(self):
        # Camera 3 has no rays. Camera 2 loses its only two, so point 3 also goes.
        cam = np.array([0, 1, 0, 1, 0, 1, 2, 0, 2])
        point = np.array([0, 0, 1, 1, 2, 2, 2, 3, 3])
        rows, views = placements._supported(cam, point, 4)
        self.assertEqual(views.tolist(), [True, True, False, False])
        self.assertEqual(rows.tolist(), [True] * 6 + [False] * 3)
        with self.assertRaises(ValueError):
            placements._supported(cam[:4], point[:4], 2)

    def test_street_scale(self):
        # Three separated clusters on a block, with the camera reconstruction 6% too large.
        rng = np.random.default_rng(7)
        points = rng.uniform([-10, 2, -40], [10, 18, 40], (600, 3))
        points[:, 0] = np.sign(points[:, 0]) * 10
        points[:200, 2] = 30
        survey = points * .94 + [1, .2, 6]
        turn, shift, scale = placements._survey_start(placements.cKDTree(survey), points, np.zeros(3))
        self.assertLess(np.median(np.linalg.norm(points @ turn.T * scale + shift - survey, axis=1)), .15)

    def test_onto_no_match(self):
        # Empty/singleton or mismatched pairs return identity with 0 inliers instead of crashing.
        for a, b in [(np.zeros((0, 3)), np.zeros((0, 3))),
                     (np.array([[0., 0., 0.]]), np.array([[1., 0., 0.]])),
                     (np.array([[0., 0., 0.], [1., 0., 0.]]), np.array([[0., 0., 0.], [20., 0., 0.]]))]:
            turn, shift, n = placements._onto(a, b, .4, tries=50)
            self.assertEqual(n, 0)
            np.testing.assert_allclose(turn, np.eye(3))
            np.testing.assert_allclose(shift, np.zeros(3))

    def test_merge_parts_chained(self):
        # Part 2 shares points only with part 1 (not the largest part 0); chaining aligns all three.
        rng = np.random.default_rng(11)
        pts_ab = rng.uniform([-10, 2, -20], [10, 12, 20], (10, 3))
        pts_bc = rng.uniform([-10, 2, 40], [10, 12, 80], (10, 3))
        pts = np.vstack([pts_ab, pts_bc])
        true_c = np.array([[0., 2., -15.], [0., 2., 0.], [0., 2., 15.],
                           [2., 2., 5.], [2., 2., 30.], [2., 2., 55.],
                           [-2., 2., 45.], [-2., 2., 70.]])
        part = np.array([0, 0, 0, 1, 1, 1, 2, 2])
        c, r = true_c.copy(), np.repeat(np.eye(3)[None], len(true_c), 0)
        # Displace parts 1 and 2 in yaw + translation
        t1, s1 = world.rotation([0, .15, 0]), np.array([3., 0., -2.])
        t2, s2 = world.rotation([0, -.2, 0]), np.array([-4., .5, 5.])
        c[part == 1] = c[part == 1] @ t1.T + s1
        r[part == 1] = r[part == 1] @ t1.T
        c[part == 2] = c[part == 2] @ t2.T + s2
        r[part == 2] = r[part == 2] @ t2.T
        cams, p_ix, rays = [], [], []
        for pid, P in enumerate(pts):
            viewers = [0, 1, 2, 3, 4] if pid < 10 else [4, 5, 6, 7]
            for cid in viewers:
                d = (P - true_c[cid])
                d /= np.linalg.norm(d)
                cams.append(cid)
                p_ix.append(pid)
                rays.append(d)
        placements._merge_parts(c, r, part, np.array(cams), np.array(p_ix), np.array(rays), len(pts))
        np.testing.assert_allclose(c, true_c, atol=.05)


class Matching(unittest.TestCase):
    def setUp(self):
        self.first = placements.match(STREET, [])

    def jittered(self, seed, metres=.12, degrees=3., share=.04):
        rng, out = np.random.default_rng(seed), copy.deepcopy(STREET)
        for p in out:
            f = p['face']
            f['centre'] = (np.array(f['centre']) + rng.uniform(-metres, metres, 3)).tolist()
            f['turn'] = (f['turn'] + rng.uniform(-degrees, degrees)) % 360
            f['size'] = (np.array(f['size']) * rng.uniform(1 - share, 1 + share, 2)).tolist()
        return out

    def kept(self, found):
        """Which of STREET each found face took its ID from."""
        before = [ids(self.first)[tuple(p['face']['centre'])] for p in STREET]
        now = ids(placements.match(found, self.first))
        return [before.index(now[tuple(p['face']['centre'])]) if now[tuple(p['face']['centre'])] in before else None for p in found]

    def test_ids_are_minted_once_each(self):
        got = [p['id'] for p in self.first]
        self.assertEqual(len(set(got)), len(STREET))
        self.assertTrue(all(i.startswith('ad-') and len(i) == 9 for i in got))

    def test_jitter_keeps_every_id(self):
        for seed in range(200):
            self.assertEqual(self.kept(self.jittered(seed)), list(range(len(STREET))))

    def test_back_to_back_faces_do_not_swap(self):
        self.assertEqual(self.kept([STREET[1], STREET[0]]), [1, 0])
        # one face left standing is that face, never the other side's
        self.assertEqual(self.kept([STREET[1]]), [1])

    def test_side_by_side_frames_do_not_merge(self):
        self.assertEqual(self.kept([STREET[3]]), [3])
        moved = copy.deepcopy(STREET)
        moved[2]['face']['centre'][0] += .15
        moved[3]['face']['centre'][0] += .15
        self.assertEqual(self.kept(moved), list(range(len(STREET))))

    def test_bearing_wraps_at_north(self):
        turned = copy.deepcopy(STREET[4])
        turned['face']['turn'] = 1.5
        self.assertEqual(self.kept([turned]), [4])

    def test_a_removed_one_is_gone_and_stays_listed(self):
        after = placements.match(STREET[1:], self.first)
        self.assertEqual(len(after), len(STREET))
        self.assertEqual(ids(after, 'gone'), {(100, 9, 200): ids(self.first)[(100, 9, 200)]})
        again = placements.match(STREET[1:], after)
        self.assertEqual(after, again)

    def test_a_returned_one_gets_a_new_id(self):
        gone = placements.match(STREET[1:], self.first)
        back = placements.match(STREET, gone)
        old = ids(self.first)[(100, 9, 200)]
        self.assertEqual(ids(back, 'gone'), {(100, 9, 200): old})
        self.assertNotIn(ids(back)[(100, 9, 200)], {p['id'] for p in gone})
        self.assertEqual(len({p['id'] for p in back}), len(STREET) + 1)
        # a third coming is new again
        third = placements.match(STREET, placements.match(STREET[1:], back))
        self.assertEqual(len({p['id'] for p in third}), len(STREET) + 2)

    def test_order_does_not_matter(self):
        for seed in range(50):
            found, known = self.jittered(seed, .3, 8, .1), list(self.first)
            found.append(face(300, 2, 300, 45, 1, 1))
            straight = placements.match(found, known)
            random.Random(seed).shuffle(found)
            random.Random(seed + 1).shuffle(known)
            self.assertEqual(placements.match(found, known), straight)

    def test_a_different_size_at_the_same_place_is_a_new_sign(self):
        small = copy.deepcopy(STREET[5])
        small['face']['size'] = [1., 1.5]
        self.assertEqual(self.kept([small]), [None])

    def test_inputs_are_left_alone(self):
        found, known = copy.deepcopy(STREET), copy.deepcopy(self.first)
        placements.match(found[1:], known)
        self.assertEqual(found, STREET)
        self.assertEqual(known, self.first)


def cameras(*at):
    return [(np.array(c, float), np.eye(3)) for c in at]


class Measuring(unittest.TestCase):
    # A 6 x 3 m face at z = 20 that looks north (turn 0), and level cameras north of it.
    TRUE = np.array([[3., 8, 20], [-3, 8, 20], [-3, 5, 20], [3, 5, 20]])     # its top left is east, seen from the north

    def rays(self, cams, off=0.):
        rng = np.random.default_rng(1)
        d = np.array([[p - c for p in self.TRUE] for c, _ in cams])
        d /= np.linalg.norm(d, axis=2, keepdims=True)
        d += rng.normal(0, off, d.shape)
        return np.array([c for c, _ in cams]), d / np.linalg.norm(d, axis=2, keepdims=True)

    def test_a_face_is_recovered(self):
        c, d = self.rays(cameras((-8, 2, 0), (0, 2, 2), (9, 2, 0)))
        got = placements.measure(c, d)
        np.testing.assert_allclose(got['centre'], [0, 6.5, 20], atol=1e-6)
        np.testing.assert_allclose(got['size'], [6, 3], atol=1e-6)
        self.assertAlmostEqual((got['turn'] + 180) % 360 - 180, 0, 5)
        self.assertAlmostEqual(got['tilt'], 0, 5)
        self.assertLess(got['error_cm'], 1e-4)

    def test_error_is_what_the_views_disagree_by(self):
        c, d = self.rays(cameras((-8, 2, 0), (0, 2, 2), (9, 2, 0)), .002)     # about 4 cm at 20 m
        self.assertTrue(1 < placements.measure(c, d)['error_cm'] < 20)

    def test_views_from_one_place_are_refused(self):
        c, d = self.rays(cameras((0, 2, 0), (.5, 2, 0), (1, 2, 0)))
        with self.assertRaises(ValueError):
            placements.measure(c, d)

    def test_corners_go_back_to_the_same_rays(self):
        c, d = self.rays(cameras((-8, 2, 0), (9, 2, 0)))
        got = placements.measure(c, d)
        np.testing.assert_allclose(placements.corners(got), self.TRUE, atol=1e-6)


class SamePicture(unittest.TestCase):
    """A made-up panorama holds a picture painted on a plane. Views of the plane agree; one painted elsewhere does not."""

    def view(self, centre, shift):
        photo = placements.Photo('made-up', {'centre': centre, 'R': np.eye(3)}, (512, 1024))
        d = world.rays(512, 1024)
        with np.errstate(divide='ignore', invalid='ignore'):
            t = (20 - centre[2]) / d[..., 2]
        x, y = centre[0] + t * d[..., 0] - shift, centre[1] + t * d[..., 1]
        on = (t > 0) & (abs(x) < 3) & (abs(y - 6.5) < 1.5)
        blocks = np.random.default_rng(3).integers(0, 255, (4, 7))
        img = np.full((512, 1024), 90, np.uint8)
        img[on] = blocks[(y[on] - 5).astype(int).clip(0, 3), (x[on] + 3).astype(int)]
        photo._pixels = np.dstack([img] * 3)
        return photo

    def test_a_view_of_something_else_is_dropped(self):
        seen = [self.view((x, 2., 8.), 0) for x in (-4., 0., 4.)] + [self.view((2., 2., 8.), 2.6)]
        there = {'centre': [0, 6.5, 20], 'turn': 0., 'tilt': 0., 'size': [6, 3]}
        self.assertEqual(placements.same_picture(there, seen), [True, True, True, False])


class OneEntryAFace(unittest.TestCase):
    def test_a_part_of_a_face_gives_way_to_the_whole(self):
        whole, part = face(50, 5, 50, 90, 1, 1.8), face(50, 5.4, 50.1, 95, .8, .7)
        whole['evidence'] = [{}] * 5
        self.assertEqual(placements.apart([part, whole]), [whole])

    def test_neighbours_and_backs_stay(self):
        self.assertEqual(len(placements.apart(copy.deepcopy(STREET))), len(STREET))


class Detections(unittest.TestCase):
    def test_a_polygon_is_read_from_its_tile(self):
        # layer "mpy-or", extent 4096: one ring (10,20) (30,20) (30,50) (10,50) in tile units, y up
        def number(n):
            out = b''
            while True:
                out, n = out + bytes([n & 127 | (128 if n > 127 else 0)]), n >> 7
                if not n:
                    return out

        def zig(n):
            return (n << 1) ^ (n >> 31)

        ops = [9, zig(10), zig(20), 26, zig(20), zig(0), zig(0), zig(30), zig(-20), zig(0), 15]
        geometry = b''.join(number(n & 0xffffffff) for n in ops)
        feature = b'\x18\x03\x22' + number(len(geometry)) + geometry
        layer = b'\x0a\x06mpy-or\x28\x80\x20\x12' + number(len(feature)) + feature
        rings = placements.polygon(b'\x1a' + number(len(layer)) + layer)
        self.assertEqual(len(rings), 1)
        np.testing.assert_allclose(rings[0] * 4096, [[10, 20], [30, 20], [30, 50], [10, 50]])


if __name__ == '__main__':
    unittest.main()
