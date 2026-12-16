"""    python engine/bay/recon/test_groundfloor.py"""
import unittest

import numpy as np

import check_parsed
import groundfloor as g

S = g.SCALE


class Wall:
    """Twelve metres of straight wall whose pavement climbs 20 cm."""
    s0, s1, w, start, face = 0., 12., 12 * S, np.array([0.]), np.zeros(12 * S, int)
    ground = np.linspace(19., 19.2, 12 * S)
    y0, y1, top = 18.5, 24.2, 24.

    def at(self, s):
        return int(np.clip((s - self.s0) * S, 0, self.w - 1))


def reading(door=(5., 6.), back=.9, sill=.5, tall=2.2, name=None):
    """A shopfront with glass over a sill wall, and a door set back in it. Nothing is said about the door but what the views agree on."""
    r = g.Reading.__new__(g.Reading)
    r.wall, r.planes, r.cache, r.boxes = Wall(), g.FORE + g.BACK, {}, []
    r.up = np.arange(-.45, g.HIGH - .02, 1 / S)
    s, y = np.meshgrid((np.arange(Wall.w) + .5) / S, r.up)
    for b in g.BACK:
        img = np.full((*s.shape, 3), 128., np.float32)
        img[y < 0] = (90, 128, 128)
        img[(y > 0) & (y < sill)] = (150, 120, 100)
        img[(y > sill) & (y < 2.6) & (s % 3 > .3)] = (40, 128, 128)
        inside = (s > door[0]) & (s < door[1])
        img[inside & (y < tall)] = (90, 128, 128)       # the entry's floor, where the wall would be
        if abs(b - back) < .08:
            img[inside & (y > 0) & (y < tall)] = (190, 140, 140)
        r.cache[b, ''] = img
    h = int((Wall.y1 - Wall.y0) * S / 4)
    up = (Wall.y1 - (np.arange(h) + .5) * 4 / S)[:, None] - Wall.ground[2::4]
    at = (np.arange(Wall.w // 4) + .5) * 4 / S
    r.agree = np.zeros((len(r.planes), h, Wall.w // 4))
    flat, leaf = len(g.FORE), len(g.FORE) + g.BACK.index(back)
    r.agree[flat] = .3 * ((up > 0) & (up < 3) & ~((at > door[0]) & (at < door[1]) & (up < tall)))
    r.agree[leaf] += .3 * ((at > door[0]) & (at < door[1]) & (up > 0) & (up < tall))
    if name:
        r.boxes = [{'what': name, 'plane': back, 'score': .5, 'box': (door[0], 0., door[1], tall)}]
    return r


class GroundFloor(unittest.TestCase):
    def test_a_door_nobody_named_is_found_by_where_it_stands(self):
        found = reading().doors()
        self.assertEqual(len(found), 1)
        self.assertEqual(found[0]['by'], 'shape')
        self.assertAlmostEqual(found[0]['plane'], .9)

    def test_its_sides_are_within_three_centimetres_and_it_reaches_the_pavement_not_the_sill(self):
        for name in (None, 'door'):
            r = reading(name=name)
            d = r.measure(r.doors()[0])
            self.assertLess(abs(d['span'][0] - 5), .03)
            self.assertLess(abs(d['span'][1] - 6), .03)
            self.assertLess(abs(d['low']), .06)         # the sill is at .5
            self.assertLess(abs(d['deep'] - .9), .08)
            self.assertLessEqual(d['entry'][0], d['span'][0])

    def test_glass_with_the_wall_running_on_under_it_is_no_door(self):
        # goods on a shelf behind the glass agree on their own plane, less well than a door does
        r = reading()
        r.agree[len(g.FORE) + 1:] *= .4
        self.assertEqual(len(r.doors()), 1)
        for img in r.cache.values():
            img[(r.up > 0) & (r.up < .5)] = (150, 120, 100)
        self.assertEqual(r.doors(), [])

    def test_a_flat_wall_has_no_door(self):
        r = reading()
        r.agree[len(g.FORE) + 1:] = 0
        self.assertEqual(r.doors(), [])


FRONT = [[0, -4], [0, 0], [10, 0], [10, -4]]
GROUND = {'origin': [100., 200.], 'along': [0., 1.], 'front': FRONT, 'colours': {'g9-1': [9, 1]}, 'marks': [
    {'mass': 0, 'face': 1, 'a': [0, 10], 'y': [0, 4], 'kind': 'paint', 'colour': 'g9-1'},
    {'mass': 0, 'face': 1, 'a': [4, 5], 'y': [0, 2.2], 'kind': 'door', 'entry': [3.8, 5.2], 'measured': [4, 0, 5, 2.2], 'pavement': 0.}]}


def parsed(**more):
    """The same wall, drawn from two metres further along and from the middle of the road."""
    return {'origin': [92., 202.], 'along': [0., 1.], 'colours': {'wall': [9, 2]}, 'masses': [{'y': [0, 4], 'front': [[s - 2, d - 8] for s, d in FRONT]}, {'y': [4, 9], 'front': FRONT}], 'marks': [
        {'mass': 0, 'face': 1, 'a': [4, 5.1], 'y': [.5, 2.2], 'kind': 'window', 'what': 'the door read as a window'},
        {'mass': 0, 'face': 1, 'a': [7, 9], 'y': [.5, 2.2], 'kind': 'window', 'what': 'a window this reader did not see'},
        {'mass': 1, 'face': 1, 'a': [4, 5], 'y': [5, 7], 'kind': 'window', 'what': 'upstairs'}], **more}


class Onto(unittest.TestCase):
    def test_the_door_replaces_the_window_and_the_floors_above_stay(self):
        got = g.onto(parsed(), GROUND)
        self.assertEqual([m.get('what') for m in got['marks'] if m['kind'] == 'window'], ['a window this reader did not see', 'upstairs'])
        self.assertEqual([m['a'] for m in got['marks'] if m['kind'] == 'door'], [[4, 5]])
        self.assertEqual(check_parsed.faults(got), [])

    def test_marks_go_to_the_same_place_in_the_world_when_the_faces_start_elsewhere(self):
        p = parsed()
        p['masses'][0]['front'] = [[-3, -12], [-3, -8], [8, -8], [8, -12]]      # this front starts a metre earlier
        door = [m for m in g.onto(p, GROUND)['marks'] if m['kind'] == 'door'][0]
        self.assertEqual((door['a'], door['entry'], door['measured']), ([5, 6], [4.8, 6.2], [5, 0, 6, 2.2]))

    def test_another_building_is_refused(self):
        with self.assertRaises(SystemExit):
            g.onto(parsed(origin=[80., 202.]), GROUND)


if __name__ == '__main__':
    unittest.main()
