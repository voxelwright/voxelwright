"""The step from boxes and masks to openings, on a drawn wall. No photograph, no model, about a second.

    python engine/bay/recon/test_parse.py"""
import unittest

import numpy as np

import parse

S, W, H = 50, 14., 11.      # pixels a metre, and a wall in metres
COLUMNS, ROWS, SIZE = (1.5, 5., 9.), (1.2, 4.4, 7.6), (1.3, 1.8)
WALL, TRIM, GLASS = (120, 100, 90), (205, 200, 195), (50, 40, 35)


def grid():
    return [[x, y, x + SIZE[0], y + SIZE[1]] for y in ROWS for x in COLUMNS]


def fill(a, box, value):
    x0, y0, x1, y1 = (int(round(v * S)) for v in box)
    a[y0:y1, x0:x1] = value


def views(windows, hidden=(), panels=(), count=4):
    """Photographs of one wall: trim 20 cm wide round each window, a little noise, and what stands in front."""
    rng, out = np.random.default_rng(7), {}
    for v in range(count):
        img = np.full((int(H * S), int(W * S), 3), WALL, np.float32)
        hide = np.zeros(img.shape[:2], bool)
        for b in windows:
            fill(img, np.array(b) + [-.2, -.2, .2, .2], TRIM)
        for b in windows:
            fill(img, b, GLASS)
            fill(img, [b[0], b[1], b[2], (b[1] + b[3]) / 2 - .2], (95, 80, 70))      # a blind half down
        for b in panels:
            fill(img, b, TRIM)
        for b in hidden:
            fill(hide, b, True)
        img = np.clip(img + rng.normal(0, 3, img.shape), 0, 255).astype(np.uint8)
        out[str(v)] = parse.View(img, hide, np.ones(int(W * S)), S)
    return out


def boxes(things, count=4, off=.05, name='window', score=.5):
    """What a detector says in each view: near the truth, not at it."""
    rng = np.random.default_rng(3)
    return {str(v): [[*(np.array(b) + rng.uniform(-off, off, 4)), score, name] for b in things] for v in range(count)}


def both(*found):
    return {v: [r for f in found for r in f[v]] for v in found[0]}


def ring(b, by=.2):
    return list(np.array(b) + [-by, -by, by, by])


class Openings(unittest.TestCase):
    def near(self, got, want, within=.03):
        self.assertEqual(len(got), len(want), [np.round(w['box'], 2).tolist() for w in got])
        for b in want:
            self.assertLess(min(np.abs(w['box'] - b).max() for w in got), within, b)

    def test_sides_snap_to_the_drawn_edges(self):
        self.near(parse.openings(boxes(grid()), views(grid()), H), grid())

    def test_a_casing_and_its_glass_are_one_window(self):
        got = parse.openings(both(boxes(grid()), boxes([ring(b) for b in grid()], score=.7)), views(grid()), H)
        self.near(got, grid())
        self.assertTrue(all(np.abs(w['casing'] - ring(w['box'])).max() < .05 for w in got))

    def test_the_upper_sash_is_not_the_window(self):
        tops = [[b[0], b[1], b[2], b[1] + .88] for b in grid()]
        feet = [[b[0], b[1] + .92, b[2], b[3]] for b in grid()]
        cases = boxes([ring(b) for b in grid()])
        got = parse.openings(both(cases, boxes(tops, score=.8), boxes(feet, score=.6)), views(grid()), H)
        self.near(got, grid(), .08)

    def test_short_glass_over_a_panel_stays_short(self):
        """900 Valencia has three: a casing as tall as its neighbours' with glass in its upper part only."""
        real = grid()
        real[4] = [real[4][0], real[4][1], real[4][2], real[4][1] + .8]
        cases = boxes([ring(b) for b in grid()])
        self.near(parse.openings(both(cases, boxes(real, score=.8)), views(real), H), real, .06)

    def test_a_window_out_of_line_is_not_forced(self):
        odd = grid()
        odd[4] = [odd[4][0] + .3, odd[4][1] + .35, odd[4][2] + .3, odd[4][3] + .35]
        self.near(parse.openings(boxes(odd), views(odd), H), odd)

    def test_a_hidden_window_is_repeated_and_says_so(self):
        all_, gone = grid(), grid()[4]
        rest = [b for b in all_ if b is not gone and b != gone]
        got = parse.openings(boxes(rest), views(all_, hidden=[ring(gone, .5)]), H)
        self.near(got, all_)
        self.assertEqual([w['source'] for w in got if np.abs(w['box'] - gone).max() < .1], ['repeated'])

    def test_a_gap_everyone_sees_is_left_as_wall(self):
        rest = [b for i, b in enumerate(grid()) if i != 4]
        self.near(parse.openings(boxes(rest), views(rest), H), rest)

    def test_what_one_view_of_four_claims_is_not_there(self):
        found = boxes(grid())
        found['0'].append([7.2, 2., 8.2, 3.5, .6, 'window'])
        self.near(parse.openings(found, views(grid()), H), grid())

    def test_a_painted_panel_is_not_a_window(self):
        real, panel = [b for b in grid() if b[1] != 4.4], [5., 4., 6.3, 4.6]
        self.near(parse.openings(boxes(real + [panel]), views(real, panels=[panel]), H), real)

    def test_a_shopfront_is_its_panes(self):
        panes = [[1 + 1.6 * i, 5., 2.5 + 1.6 * i, 8.] for i in range(4)]
        got = parse.openings(both(boxes([[.9, 4.9, 7.4, 8.1]], name='shopfront'), boxes(panes, score=.6)), views(panes), H)
        self.near(got, panes)


class Bars(unittest.TestCase):
    def test_a_meeting_rail_is_found_and_a_blinds_foot_is_not(self):
        b = grid()[4]
        for at, want in ((.5, 1), (.25, 0)):
            seen = views(grid())
            for v in seen.values():
                img = np.full((int(H * S), int(W * S), 3), GLASS, np.uint8)
                y = b[1] + at * SIZE[1]
                fill(img, [b[0], y - .03, b[2], y + .03], TRIM)
                v.__init__(img, v.hide, v.gain, S)
            rails, able = parse.bars(np.array(b), seen, True)
            self.assertEqual((len(rails), able), (want, 4))


if __name__ == '__main__':
    unittest.main()
