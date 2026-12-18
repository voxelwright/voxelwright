"""Makes sheets (sheets.py) of streets that never stood: real geometry, photographed the way our cameras do, with exact answers.

    synth.py run FIRST LAST --out DIR [--blender PATH] [--samples 48] [--exact] [--keep]
    synth.py wall DIR OUT.png REAL.png ...   # twelve synthetic views beside twelve real ones from unroll.py
    synth.py overlay SHEET.npz OUT.png [--view N]   # the edges of `kind` over a view; use sheets made with --exact

One seed is one front (styles.py, with the carved work of ornament.py) between neighbours, across from other fronts, with a street before it. It gives one
sheet a mass, named SEED-MASS.npz, as unroll.py gives one strip a mass. front.py holds the labels and their rule,
synth_render.py draws. `run` keeps one Blender open and shares the rest of the work over the processors.

    the shares  a seed under 10000 (EVEN) draws its style by the shares in styles.STYLES, the largest of them .22. From 10000 on the
                styles take turns, so seven seeds in a row hold one of each. Neighbours always follow the shares. The chance of
                every smaller thing (a hood, a flag, an open shop door) stands where it is drawn, in styles.py.
    the way     the road runs along the front, with a camera at 1.6 to 3.4 m, most often near 2.5 m, in one or two lanes, 3.6 m between photographs, as in
                cameras.json. unroll.py's own `pick` chooses the views and its own `Strip` lays them on the wall line.
    the faults  each camera is put 1 to 5 cm and about a tenth of a degree from where it stood, and the wall line 2 to 8 cm
                off and a little turned, before anything is unrolled. `ray` and `relief` are given from the faulty line, as
                they would be. The answers are the true ones. --exact leaves the faults out.
    the film    exposure for the whole scene and not the wall, a cool or warm cast, a soft lens, light scattered in it, coloured
                edges, uneven stitching, the halo of a sharpened photograph, noise on walls and next to none in the sky, JPEG.

Everything drawn is made here: no texture, sky or photograph is downloaded, so no licence but ours is on it. Letters are
set in DejaVu and Liberation, which are free to use and to ship in pictures."""
import argparse
import json
import os
import pathlib
import shutil
import subprocess
import sys
import time
from concurrent.futures import ProcessPoolExecutor

HERE = pathlib.Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent)]
import cv2
import numpy as np

import unroll
import world
from front import CELL, HIDES, MAT, NOT, K, Atlas, Mass, Mesh, belongs, cells, lin, look
from sheets import KINDS, PX, load, save, wrong
import things
from styles import BODY, LOUD, METAL, STYLES, board, front, mural, pick, streamer, text, tint

unroll.SCALE = round(PX / CELL)
PANO = int(os.environ.get('VW_PANO', 6144))      # pixels round. The real ones have 7680, but hold no more detail than this


# the street -----------------------------------------------------------------------------------------------------------
def rounded(q, times=2):
    """An outline with its corners cut, twice over, as pressed steel has them."""
    q = np.asarray(q, float)
    for _ in range(times):
        e = np.roll(q, -1, 0)
        q = np.stack([.82 * q + .18 * e, .18 * q + .82 * e], 1).reshape(-1, 2)
    return q


class Street:
    """Everything that is not the front. Places are (along, up, out); `rise` tilts the road and all that stands on it."""

    def __init__(self, mesh, atlas, r, rise):
        self.mesh, self.atlas, self.r, self.rise, self.far = mesh, atlas, r, rise, 80.
        self.m = Mass([(-self.far, 0), (self.far, 0)], 0, 1)

    def now(self, what):
        """What the parts put from here on are, for `hides`."""
        self.mesh.who = self.m.who = HIDES.index(what)

    def place(self, v):
        return np.c_[v[:, 0], v[:, 1] + self.rise * v[:, 0], v[:, 2]]

    def box(self, x0, x1, y0, y1, d0, d1, mat, col):
        self.m.box(x0 + self.far, x1 + self.far, y0, y1, d0, d1, None, mat, col)

    def poly(self, pts, d0, d1, mat, col):
        self.m.poly(np.asarray(pts) + [self.far, 0], d0, d1, None, mat, col)

    def rod(self, p, q, rad, mat, col):
        self.m.bar((p[0] + self.far, *p[1:]), (q[0] + self.far, *q[1:]), rad, None, mat, col)

    def lathe(self, x, d, rings, mat, col, n=10):
        t = np.arange(n) * 2 * np.pi / n
        v = np.concatenate([np.c_[x + rad * np.cos(t), np.full(n, y), d - rad * np.sin(t)] for rad, y in rings])
        q = [[i * n + j, i * n + (j + 1) % n, (i + 1) * n + (j + 1) % n, (i + 1) * n + j] for i in range(len(rings) - 1) for j in range(n)]
        self.mesh.add(self.place(v), q, MAT[mat], col, v[:, :2])

    def done(self):
        self.mesh.mass(self.m, self.place)

    def ground(self, walk, wide):
        g = self.r
        self.box(-self.far, self.far, -.3, 0, -1, walk, 'pavement', tint(g, (150, 147, 140)))
        self.box(-self.far, self.far, -.3, .004, walk - .16, walk, 'concrete', tint(g, (165, 162, 155)) if g.random() < .7 else tint(g, (160, 45, 40)))
        self.box(-self.far, self.far, -.4, -.15, walk, wide - walk, 'asphalt', tint(g, (82, 82, 84)))
        self.box(-self.far, self.far, -.3, 0, wide - walk, wide + 1, 'pavement', tint(g, (150, 147, 140)))
        for x in np.arange(-60, 60, 7.):
            self.box(x, x + 3, -.15, -.145, wide / 2 - .06, wide / 2 + .06, 'paint', lin(205, 170, 70))
        self.box(-self.far, self.far, -.15, -.146, walk + 2.35, walk + 2.45, 'paint', lin(215, 215, 210))

    def tree(self, x, d):
        r = self.r
        high, span, stem = r.uniform(4.5, 10), r.uniform(1.3, 2.8), r.uniform(2.2, 3.2)
        self.lathe(x, d, [(.16, 0), (.11, stem), (.07, high * .75)], 'bark', tint(r, (95, 80, 68)), 7)
        for _ in range(6):
            a, h = r.uniform(0, 6.3), r.uniform(stem, max(high * .7, stem + .3))
            self.rod((x, h, d), (x + span * .7 * np.cos(a), h + r.uniform(.5, 1.6), d + span * .7 * np.sin(a)), .035, 'bark', tint(r, (95, 80, 68)))
        k = int(r.integers(35, 70))
        q = r.normal(size=(k, 3))
        q *= (r.uniform(.25, 1, k) ** .5 / np.linalg.norm(q, axis=1))[:, None]
        tall = (high - stem) / 2
        blobs, size = q * [span, tall, span] + [x, stem + tall + .2, d], r.uniform(.4, .8, k)
        core = r.spawn(1)[0]      # the shade inside the crown: large dim leaves near the middle of each bough, that turn every way and hold no shape
        k2 = int(min((size ** 2).sum() * 800, 30000))
        at = core.integers(0, k, k2)
        c2 = blobs[at] + core.normal(size=(k2, 3)) * (size[at] * .3)[:, None]
        a2, b2 = core.normal(size=(2, k2, 3))
        a2 /= np.linalg.norm(a2, axis=1)[:, None]
        b2 = np.cross(a2, b2)
        b2 /= np.linalg.norm(b2, axis=1)[:, None]
        s2 = core.uniform(.035, .075, k2)[:, None]
        dim = np.array([lin(24, 32, 20), lin(34, 44, 26), lin(44, 54, 32)])[core.integers(0, 3, k2)]
        self.mesh.many(self.place(np.stack([c2 - a2 * s2, c2 - b2 * s2 * .5, c2 + a2 * s2, c2 + b2 * s2 * .5], 1).reshape(-1, 3)), k2, MAT['leaf'], dim)
        leaf = r.uniform(.035, .07)
        n = int(min((size ** 2).sum() * r.uniform(1500, 2600) * (.05 / leaf) ** 2, 90000))      # so many that a crown is closed, whatever its size
        b = r.integers(0, k, n)
        q = r.normal(size=(n, 3))
        q *= (size[b] * r.uniform(.15, 1, n) ** .5 / np.linalg.norm(q, axis=1))[:, None]
        c = blobs[b] + q
        u, w = r.normal(size=(2, n, 3))
        u /= np.linalg.norm(u, axis=1)[:, None]
        w -= (w * u).sum(1)[:, None] * u
        w /= np.linalg.norm(w, axis=1)[:, None]
        s = (leaf * r.uniform(.7, 1.3, n))[:, None]
        green = np.array(pick(r, [(62, 88, 42), (50, 75, 42), (55, 78, 48), (72, 95, 50), (78, 95, 68), (45, 66, 38), (105, 95, 48)]), float)
        col = np.array([lin(np.clip(green * f, 0, 255)) for f in np.linspace(.75, 1.7, 8)])[(r.integers(0, 4, n) + b % 5)]
        g = r.spawn(1)[0]      # each is a twig of four small leaves that turn every way
        c = np.repeat(c, 4, 0) + g.normal(size=(4 * n, 3)) * leaf * .9
        u, w, s = (np.roll(np.repeat(q, 4, 0), g.integers(1, 4 * n), 0) for q in (u, w, s * .55))
        v = np.stack([c - u * s, c - w * s * .5, c + u * s, c + w * s * .5], 1)
        self.mesh.many(self.place(v.reshape(-1, 3)), 4 * n, MAT['leaf'], np.repeat(col, 4, 0))

    def car(self, x, d, side=1):
        """A parked car, van or lorry from its outline, side on."""
        r = self.r
        kind = pick(r, ['car'] * 6 + ['suv'] * 5 + ['van'] * 2 + ['truck', 'pickup', 'pickup'])
        L, H = {'car': (4.5, 1.42), 'suv': (4.7, 1.72), 'van': (5.4, 2.15), 'truck': (7., 3.1), 'pickup': (5.6, 1.9)}[kind]
        W = {'truck': 2.2, 'van': 1.95, 'pickup': 1.95}.get(kind, 1.78)
        col = tint(r, pick(r, [(240, 240, 240), (30, 30, 32), (120, 122, 125), (175, 178, 180), (40, 60, 95), (130, 30, 30), (200, 200, 195), (60, 75, 65), (190, 160, 110)]))
        s = -1 if r.random() < .5 else 1

        def p(q):
            return [(x + s * (a - .5) * L, y - .15) for a, y in q]
        b = H * .56
        if kind in ('car', 'suv'):
            body = [(0, .35), (0, b * .95), (.04, b), (.3, b + .02), (.96, b * .92), (1, b * .75), (1, .35)]
            cab = [(.08 if kind == 'suv' else .14, b), (.14 if kind == 'suv' else .27, H - .04), (.58, H - .02), (.74, b)]
            roof = [(.13 if kind == 'suv' else .26, H - .06), (.15 if kind == 'suv' else .29, H), (.56, H), (.595, H - .06)]
        elif kind == 'pickup':
            body = [(0, .45), (0, b * 1.02), (.43, b * 1.02), (.44, b * 1.04), (.72, b * 1.02), (.97, b * .95), (1, b * .8), (1, .45)]
            cab, roof = [(.42, b), (.44, H - .05), (.62, H - .03), (.73, b)], [(.425, H - .07), (.44, H), (.6, H), (.635, H - .07)]
        elif kind == 'van':
            body = [(0, .35), (0, H), (.72, H), (.8, H * .62), (.98, H * .5), (1, .35)]
            cab, roof = [(.66, H * .62), (.68, H * .9), (.735, H * .9), (.79, H * .62)], [(0, H - .02), (0, H), (.72, H), (.72, H - .02)]
        else:
            body = [(0, .6), (0, H), (.7, H), (.7, H * .85), (.86, H * .83), (.93, H * .5), (1, H * .45), (1, .45), (.7, .5)]
            cab, roof = [(.74, H * .5), (.74, H * .78), (.85, H * .78), (.91, H * .5)], [(0, H - .02), (0, H), (.7, H), (.7, H - .02)]
        side, mid = rounded(p(body)), None
        self.poly(side, d + .07, d + W - .07, 'gloss', col)      # full in the middle of its width and a little smaller at the skin: an edge that catches light
        mid = side.mean(0)
        self.poly(mid + (side - mid) * [.985, .94], d + .02, d + W - .02, 'gloss', col)
        self.poly(mid + (side - mid) * [.97, .84], d, d + W, 'gloss', col)
        if kind in ('car', 'suv', 'pickup'):
            self.poly(p(cab), d + .16, d + W - .16, 'mirror', (.015, .017, .02))
            for e in (.66, .7):      # the mirror by the front door
                self.poly(rounded(p([(e, b), (e, b + .16), (e + .035, b + .14), (e + .035, b)])), d - .12, d + .1, 'gloss', col) if e == .66 else None
            self.poly(p(roof), d + .18, d + W - .18, 'gloss', col)
            for q in {'suv': (.2, .42, .6), 'car': (.3, .45, .6), 'pickup': (.45, .53, .63)}[kind]:
                self.poly(p([(q - .012, b), (q - .012 if q < .6 else q - .03, H - .04), (q + .008 if q < .6 else q - .01, H - .04), (q + .012, b)]), d + .15, d + W - .15, 'gloss', col)
        else:
            self.poly(p(cab), d - .005, d + W + .005, 'mirror', (.015, .017, .02))
            for a in np.linspace(.05, .62, 5):      # seams, and a stripe or a name on the side
                self.poly(p([(a, .5), (a, H - .1), (a + .004, H - .1), (a + .004, .5)]), d - .004, d + W + .004, 'paint', tuple(.45 * c for c in col))
            im = self.atlas.add(board(r, 2.6, .8)) if r.random() < .7 else None
            if im:
                for q in (d - .006, d + W + .006):
                    self.m.box(x + self.far - L * .3, x + self.far + L * .1, H * .45, H * .75, q, q, None, 'image', col, im=im)
        self.poly(p([(0, .3), (0, .5), (1, .5), (1, .3)]), d - .004, d + W + .004, 'paint', (.02, .02, .022))
        self.poly(p([(.0, b * .8), (.0, b * .9), (.035, b * .9), (.035, b * .8)]), d - .006, d + W + .006, 'gloss', (.35, .01, .01))
        for a in {'car': (.36, .57), 'suv': (.36, .57), 'pickup': (.44, .54, .68)}.get(kind, ()):
            self.poly(p([(a, .45), (a, b * .97), (a + .005, b * .97), (a + .005, .45)]), d - .004, d + W + .004, 'paint', tuple(.3 * c for c in col))
        t = np.arange(18) * np.pi / 9
        for a in (.17, .82):
            rad = .33 if kind not in ('truck', 'pickup') else .4
            c = p([(a, rad)])[0]
            o = np.c_[np.cos(t), np.sin(t)]
            self.poly(np.array(c) + (rad + .07) * o, d - .004, d + W + .004, 'paint', (.006, .006, .007))
            self.poly(np.array(c) + rad * o, d - .01, d + W + .01, 'paint', (.012, .012, .013))
            self.poly(np.array(c) + rad * .6 * o, d - .02, d + W + .02, 'metal', lin(150, 152, 155))

    def person(self, x, d):
        r = self.r
        h, top, low = r.uniform(1.55, 1.88), tint(r, pick(r, LOUD + BODY + [(30, 30, 35)] * 6)), tint(r, pick(r, [(35, 40, 60), (25, 25, 28), (110, 95, 75), (70, 72, 78)]))
        skin, g = tint(r, pick(r, [(225, 180, 150), (165, 115, 85), (95, 65, 50), (200, 150, 120)])), r.uniform(.05, .22)
        for s in (-1, 1):
            hip, knee, foot = (x + s * .07, h * .5, d), (x + s * g * .9, h * .27, d + .04), (x + s * g * 1.5, .05, d)
            for (p, q, w) in ((hip, knee, .085), (knee, foot, .06)):
                self.rod(p, q, w, 'cloth', low)
            self.box(foot[0] - .1, foot[0] + .12, 0, .09, d - .05, d + .06, 'paint', (.03, .03, .03))
            arm = (x + s * .2, h * .8, d), (x + s * (.24 + g * .4), h * .63, d + .02), (x + s * (.2 + g * .3) + .08, h * .49, d + .1)
            self.rod(arm[0], arm[1], .052, 'cloth', top)
            self.rod(arm[1], arm[2], .042, 'cloth', top if g < .16 else skin)
        self.lathe(x, d, [(.14, h * .45), (.16, h * .5), (.15, h * .6), (.185, h * .72), (.19, h * .78), (.13, h * .83), (.05, h * .85)], 'cloth', top, 14)
        if g > .1:
            self.box(x - .14, x + .14, h * .55, h * .8, d - .28, d - .1, 'cloth', tint(r, pick(r, LOUD)))
        self.lathe(x, d, [(.05, h * .84), (.07, h * .87), (.088, h * .91), (.092, h * .94), (.075, h * .98), (.03, h)], 'paint', skin, 12)
        if r.random() < .8:
            self.lathe(x, d - .02, [(.1, h * .93), (.115, h * .96), (.07, h * 1.015), (0, h * 1.02)], 'paint', tint(r, pick(r, [(30, 22, 18), (60, 40, 28), (190, 160, 110), (40, 60, 90)])))

    def thing(self, x, d):
        """A bin, a wheeled bin, a news box, a utility box, a bicycle rack or a board on the pavement."""
        r, k = self.r, self.r.integers(5)
        if k == 0:
            c = tint(r, (45, 62, 52))
            self.lathe(x, d, [(.27, 0), (.3, .1), (.3, .85), (.33, .87), (.33, .95), (.2, 1.08)], 'gloss', c, 14)
        elif k == 1:
            for i, c in enumerate([(40, 70, 120), (45, 95, 60), (45, 45, 48)][:int(r.integers(1, 4))]):
                a, c = x + i * .68, tint(r, c)
                self.poly([(a + .05, .08), (a + .5, .08), (a + .58, .95), (a, .95)], d - .6, d, 'gloss', c)
                self.poly([(a - .02, .95), (a + .6, .95), (a + .56, 1.06), (a + .02, 1.06)], d - .64, d + .04, 'gloss', tuple(.7 * v for v in c))
        elif k == 2:
            for i in range(int(r.integers(1, 5))):
                c = tint(r, pick(r, LOUD))
                self.box(x + i * .5, x + i * .5 + .44, .35, 1.2, d - .4, d, 'gloss', c)
                self.box(x + i * .5 + .05, x + i * .5 + .39, .75, 1.12, d, d + .005, 'mirror', (.03, .03, .03))
                self.rod((x + i * .5 + .22, 0, d - .2), (x + i * .5 + .22, .4, d - .2), .04, 'metal', (.1, .1, .1))
        elif k == 3:
            c = tint(r, (150, 155, 145))
            self.box(x, x + .9, 0, 1.35, d - .5, d, 'metal', c)
            self.box(x + .44, x + .46, .1, 1.28, d, d + .004, 'paint', tuple(.3 * v for v in c))
        else:
            t = np.linspace(0, np.pi, 9)
            q = np.c_[x + .35 * np.cos(t), .55 + .35 * np.sin(t)]
            q = np.r_[[[x + .35, 0]], q, [[x - .35, 0]]]
            for i in range(len(q) - 1):
                self.rod((*q[i], d), (*q[i + 1], d), .025, 'metal', lin(120, 122, 125))

    def parklet(self, x, d, w):
        r = self.r
        c, wood, hi = tint(r, pick(r, LOUD + BODY)), tint(r, pick(r, [(140, 100, 65), (90, 65, 48), (70, 72, 75)])), r.uniform(.8, 1.1)
        for d0 in (d, d + 1.9):
            for a in np.arange(x, x + w, .14) if r.random() < .5 else ():
                self.box(a, a + .1, 0, hi, d0, d0 + .03, 'wood', wood)
            else:
                self.box(x, x + w, .05, hi, d0, d0 + .05, 'wood', wood if r.random() < .5 else c)
        for a in np.linspace(x, x + w - .1, 3):
            for d0 in (d, d + 1.85):
                self.box(a, a + .1, 0, 2.5, d0, d0 + .1, 'wood', wood)
        if r.random() < .75:
            self.m.prof(x + self.far - .2, x + self.far + w + .2, [(d - .3, 2.75), (d + 2.2, 2.45), (d + 2.2, 2.52), (d - .3, 2.82)], None, 'corrugated', tint(r, pick(r, BODY)))
        for _ in range(int(r.integers(1, 5))):
            self.lathe(x + r.uniform(.3, w - .3), d + r.uniform(.4, 1.5), [(.3, .75), (.3, .79), (0, .79)], 'wood', wood)

    def post(self, x, d):
        r, c = self.r, tint(self.r, pick(self.r, METAL + [(150, 152, 150)] * 4))
        k = r.random()
        if k < .45:
            h = r.uniform(7.5, 9.5)
            self.lathe(x, d, [(.11, 0), (.09, 1), (.06, h)], 'metal', c, 8)
            self.rod((x, h, d), (x, h + .5, d + 1.8), .035, 'metal', c)
            self.box(x - .12, x + .12, h + .42, h + .55, d + 1.6, d + 2.3, 'metal', c)
            if r.random() < .6:      # a pair of cloth banners, or one
                y = r.uniform(3.2, 5.4)
                for s in pick(r, [(-1, 1), (-1, 1), (1,)]):
                    im = self.atlas.add(streamer(r, .65, 1.6))
                    a0, a1 = sorted((x + s * .1 + self.far, x + s * .75 + self.far))
                    if im:
                        self.m.box(a0, a1, y, y + 1.6, d - .01, d + .01, None, 'image', (.5, .5, .5), im=im)
                    self.rod((x, y + 1.62, d), (x + s * .8, y + 1.62, d), .012, 'metal', c)
        elif k < .75:
            self.rod((x, 0, d), (x, 3, d), .025, 'metal', c)
            self.box(x - .22, x + .22, 2.3, 2.95, d + .03, d + .04, 'gloss', tint(r, pick(r, [(240, 240, 240), (170, 30, 30), (30, 90, 60)])))
        else:
            self.lathe(x, d, [(.15, 0), (.12, 6), (.1, 10.5)], 'bark', tint(r, (100, 80, 65)), 8)
            self.box(x - 1.1, x + 1.1, 9.4, 9.55, d - .06, d + .06, 'wood', tint(r, (100, 80, 65)))
            if r.random() < .5:
                self.lathe(x + .35, d, [(.2, 7.6), (.22, 7.7), (.22, 8.5), (0, 8.55)], 'metal', tint(r, (140, 142, 140)), 10)
            for _ in range(int(r.integers(1, 5))):      # service lines from the pole to the houses
                self.rod((x, r.uniform(7, 9.4), d), (x + r.uniform(-9, 9), r.uniform(4.5, 9), .05), .009, 'paint', (.01, .01, .011))

    def wires(self):
        r = self.r
        for _ in range(int(r.integers(0, 3))):
            d, y, sag = r.uniform(2.5, 12), r.uniform(6.2, 10.5), r.uniform(.1, .6)
            for k in range(int(r.integers(1, 5))):
                x = np.linspace(-40, 45, 15)
                h = y + .22 * k + sag * (((x + 40) % 28 / 14 - 1) ** 2 - 1) + r.normal(0, .03)
                o = d + r.uniform(-.4, .4) + x * r.uniform(-.02, .02)
                for i in range(len(x) - 1):
                    self.rod((x[i], h[i], o[i]), (x[i + 1], h[i + 1], o[i + 1]), r.uniform(.006, .016), 'paint', (.01, .01, .011))
        if r.random() < .06:      # small flags or lamps over the street
            for _ in range(int(r.integers(1, 4))):
                x, y, e, flag = r.uniform(-4, 18), r.uniform(5, 8), r.uniform(-3, 3), r.random() < .6
                for q in np.linspace(0, 1, 36)[1:-1]:
                    a, z, h = x + e * q, 18 * q, y - 1.1 * 4 * q * (1 - q)
                    if flag:
                        self.poly([(a - .1, h), (a + .1, h), (a, h - .28)], z, z + .004, 'cloth', tint(r, pick(r, LOUD)))
                    else:
                        self.lathe(a, z, [(0, h - .1), (.04, h - .06), (0, h)], 'gloss', (.8, .78, .7), 6)
        for _ in range(int(r.integers(0, 3))):      # one that crosses to a house
            x, y = r.uniform(-5, 20), r.uniform(5, 9)
            self.rod((x, y, -.1), (x + r.uniform(-12, 12), y + r.uniform(.5, 2), r.uniform(6, 12)), .009, 'paint', (.01, .01, .011))


def shell(mesh, masses, place):
    """Roofs, undersides and backs, so that no light comes through a house."""
    for m in masses:
        n, c = len(m.line), m.house.trim
        gable = len(masses) == 3 and m is masses[-1]
        top = np.c_[m.line[:, 0], np.full(n, m.y1), m.line[:, 1]]
        low = np.c_[m.line[:, 0], np.full(n, m.y0), m.line[:, 1]]
        if gable:
            w, b, t = m.line[2, 0], m.y0, m.y1
            v = np.array([[0, b, .2], [w / 2, t, .2], [w / 2, t, -4], [0, b, -4], [w, b, .2], [w, b, -4]], float)
            mesh.add(place(v), [[0, 1, 2, 3], [1, 4, 5, 2]], MAT['shingle'], lin(80, 78, 76), v[:, [0, 2]])
            continue
        mesh.add(place(top), [list(range(n))[::-1]], MAT['concrete'], lin(120, 118, 115), top[:, [0, 2]])
        mesh.add(place(low), [list(range(n))], MAT['paint'], c, low[:, [0, 2]])
        v = np.array([low[-1], low[0], top[0], top[-1]])
        mesh.add(place(v), [[0, 1, 2, 3]], MAT['paint'], c, v[:, :2])
        if hasattr(m, 'cone'):
            x, rad, h = m.cone
            t = np.linspace(0, 2 * np.pi, 15)[:-1]
            v = np.r_[np.c_[x + rad * np.cos(t), np.full(14, m.y1), rad * np.sin(t)], [[x, m.y1 + h, 0]]]
            mesh.add(place(v), [[i, 14, (i + 1) % 14] for i in range(14)], MAT['shingle'], lin(85, 82, 80), v[:, :2])


def flat_top(masses):
    return masses[1].y1 if len(masses) == 3 else masses[-1].y1


EVEN = 10000     # from this seed on the styles take turns, so that a small batch holds as many of each


def build(seed):
    """Everything a seed stands for, but the pictures."""
    r = np.random.default_rng([1867, seed])
    atlas, mesh = Atlas(), Mesh()
    rise = 0 if r.random() < .5 else float(np.clip(r.normal(0, .025), -.07, .07))
    masses = front(r, atlas, 0., list(STYLES)[seed % len(STYLES)] if seed >= EVEN else None)
    W = masses[0].line[2, 0]
    rise = float(np.clip(rise, -.5 / W, .5 / W))
    base = -min(0, rise * W)      # the lowest pavement along the front is the foot of the wall
    put = lambda v: v - [0, base, 0]
    for m in masses:
        mesh.mass(m, put)
    shell(mesh, masses, put)
    tops = {}
    for side in (-1, 1):
        x = -.02 if side < 0 else W + .02
        for k in range(3):
            if k == 0 and r.random() < .06:      # a gap: the side wall is seen
                x += side * r.uniform(3, 9)
                tops[side] = (-1., 0.)
                continue
            q = front(r, atlas, 0.)
            w = q[0].line[2, 0]
            x0, set_back = x if side > 0 else x - w, pick(r, [0, 0, .05, -.1, -1.2, -2.5])
            g = min(rise * x0, rise * (x0 + w))
            go = lambda v, x0=x0, g=g, s=set_back: v + [x0, g, s]
            for m in q:
                mesh.mass(m, go)
            shell(mesh, q, go)
            if k == 0 and side not in tops:
                tops[side] = (flat_top(q) + g + base, set_back)
            x += side * (w + .02)
    walk, wide = r.uniform(2.4, 4.2), r.uniform(17, 26)
    x = W / 2 + r.uniform(14, 24)
    while x > W / 2 - 18:      # across the street, for what the glass shows
        q = front(r, atlas, 0.)
        go = lambda v, x=x: np.c_[x - v[:, 0], v[:, 1] + rise * x, wide - v[:, 2]]
        for m in q:
            mesh.mass(m, go)
        shell(mesh, q, go)
        x -= q[0].line[2, 0] + .02
    s = Street(mesh, atlas, r, rise)
    s.ground(walk, wide)
    s.now('tree')
    x, green = -14 + r.uniform(0, 6), r.random()
    while x < W + 14:
        if r.random() < green * .8:
            s.tree(x, walk - r.uniform(.5, .9))
        x += r.uniform(5, 10)
    s.now('car')
    x, full = -20 + r.uniform(0, 5), r.uniform(.15, .95)
    let = r.random() < .2
    at = r.uniform(-1, max(W - 5, 0))
    while x < W + 22:
        if r.random() < full and not (let and at - 3.5 < x < at + 8):
            s.car(x, walk + r.uniform(.15, .4))
        x += r.uniform(5.6, 7.4)
    if let:
        s.now('street')
        s.parklet(at, walk + .1, r.uniform(3.5, 5.5))
        s.now('car')
    for x in np.arange(-20, W + 22, 6.4):
        if r.random() < .7:
            s.car(x + r.uniform(-.5, .5), wide - walk - 2.2)
    s.now('pole')
    for _ in range(int(r.integers(0, 4))):
        s.post(r.uniform(-8, W + 8), walk - r.uniform(.25, .6))
    s.now('person')
    for _ in range(int(r.poisson(2))):
        s.person(r.uniform(-6, W + 6), r.uniform(.6, walk - .4))
    s.now('street')
    for _ in range(int(r.integers(0, 4))):      # what stands at the kerb
        s.thing(r.uniform(-4, W + 4), walk - r.uniform(.45, .9))
    s.wires()
    s.done()
    # the drive
    lanes = [walk + r.uniform(3.9, 5.2)] + ([wide - walk - r.uniform(3.9, 5.2)] if r.random() < .6 else [])
    cams, warm = {}, r.random()
    o = r.spawn(1)[0]
    eye = float(np.clip(o.normal(2.45, .35), 1.6, 3.4))      # cars, vans and a few people on foot carry the camera
    for k, lane in enumerate(lanes):
        way = 1 if k == 0 else -1
        for i, x in enumerate(np.arange(-30, W + 30, 3.6) + r.uniform(0, 3.6)):
            c = np.array([x, rise * x - .15 + eye + r.normal(0, .04), lane + r.normal(0, .12)])
            R = np.array([[0, 0, way], [0, -1, 0], [way, 0, 0.]])
            cams[f'{k}-{i}'] = (c, world.rotation(r.normal(0, [.015, .03, .015])) @ R, None)
    # the light: sky colours and the sun's strength are in the same units
    q = r.random()
    high = np.radians(r.uniform(12, 68))
    turn = r.uniform(0, 2 * np.pi)
    to = np.array([np.cos(high) * np.sin(turn), np.sin(high), np.cos(high) * np.cos(turn)])
    low = np.clip(1 - np.degrees(high) / 35, 0, 1)
    kind = 'clear' if q < .5 else 'broken' if q < .72 else 'overcast'
    lamp = {'seed': float(r.uniform(0, 90)), 'to': to.tolist(), 'kind': kind, 'sky': 1., 'soft': float(r.uniform(.006, .02)),
            'cloud': float({'clear': r.uniform(0, .25), 'broken': r.uniform(.4, .8), 'overcast': r.uniform(1.3, 1.8)}[kind]), 'grey': float(r.uniform(.9, 1.5)),
            'sun': float({'clear': r.uniform(7, 12), 'broken': r.uniform(0, 9), 'overcast': 0}[kind] * (1 - .55 * low)),
            'tint': [1, .93 - .22 * low, .84 - .42 * low], 'zenith': [.13, .27, .62], 'horizon': [.62 + .25 * low, .74, .95 - .2 * low],
            'wear': float(o.uniform(.4, 2.2)), 'lap': float(o.uniform(.1, .2)), 'deep': float(o.uniform(.45, 1.1))}
    if kind != 'overcast':      # haze: the sky over a street is paler than overhead, and on many days nearly white low down
        h = o.uniform(0, 1) ** 1.5
        pale = np.array([.95, 1., 1.06]) * o.uniform(.8, 1.5)
        lamp['zenith'] = (np.array(lamp['zenith']) * (1 + .8 * h) * (1 - .5 * h) + pale * .5 * h).tolist()
        lamp['horizon'] = (np.array(lamp['horizon']) * (1 - h) + pale * 1.15 * h).tolist()
    spec = {'origin': [0, 0], 'along': [1, 0], 'masses': [{'front': m.line.tolist(), 'y': [m.y0 - base, m.y1 - base]} for m in masses]}
    return {'seed': seed, 'masses': masses, 'spec': spec, 'mesh': mesh, 'atlas': atlas, 'rise': rise, 'base': base, 'tops': tops, 'width': W,
            'cams': cams, 'light': lamp, 'views': int(r.integers(6, 13)), 'warm': warm}


def strips(spec):
    n = len(spec['masses'])
    return [unroll.Strip(spec, k, unroll.ABOVE if k == n - 1 else 0) for k in range(n)]


def choose(b):
    ss = strips(b['spec'])
    unroll.VIEWS = b['views']
    ids = unroll.pick(max(ss, key=lambda s: s.h * s.w), b['cams'])
    H, W, out = PANO // 2, PANO, []
    for i in ids:
        c, R, _ = b['cams'][i]
        p = []
        for s in ss:
            sine, d = s.seen(c)
            on = np.flatnonzero((sine >= unroll.SLANT * .9) & (d < unroll.FAR))[::8]
            for y in np.linspace(s.y0, s.y1, 6) if len(on) else ():
                p.append(np.c_[s.xz[on, 0], np.full(len(on), y), s.xz[on, 1]])
        u, v = world.pano_pixel((np.concatenate(p) - c) @ R.T, H, W)
        pad = 40
        out.append({'id': i, 'c': c.tolist(), 'R': R.tolist(), 'pano': [W, H],
                    'box': [max(int(u.min()) - pad, 0), max(int(v.min()) - pad, 0), min(int(u.max()) + pad, W), min(int(v.max()) + pad, H)]})
    return out


def write(seed, work):
    """The scene of a seed, for the renderer."""
    b = build(seed)
    d = pathlib.Path(work) / f'{seed:06d}'
    d.mkdir(parents=True, exist_ok=True)
    np.savez(d / 'scene.npz', **b['mesh'].arrays())
    cv2.imwrite(str(d / 'atlas.png'), np.dstack([b['atlas'].img[..., ::-1], b['atlas'].clear]), [cv2.IMWRITE_PNG_COMPRESSION, 1])
    (d / 'scene.json').write_text(json.dumps({'light': b['light'], 'views': choose(b)}))
    (d / 'ready').touch()


def exr(path):
    """An uncompressed scanline EXR, rows by columns by channels in R, G, B order. OpenCV is often built without it."""
    raw = pathlib.Path(path).read_bytes()
    at, head = 8, {}
    while raw[at]:
        name, kind, rest = raw[at:at + 300].split(b'\0', 2)
        at += len(name) + len(kind) + 2
        n = int.from_bytes(raw[at:at + 4], 'little')
        head[name.decode()] = raw[at + 4:at + 4 + n]
        at += 4 + n
    if head['compression'][0]:
        raise ValueError(f'{path} is compressed')
    x0, y0, x1, y1 = np.frombuffer(head['dataWindow'], '<i4')
    w, h, names, types, c = x1 - x0 + 1, y1 - y0 + 1, [], [], head['channels']
    while c[0]:
        name, c = c.split(b'\0', 1)
        names.append(name.decode().split('.')[-1])
        types.append(int.from_bytes(c[:4], 'little'))
        c = c[16:]
    t = {1: '<f2', 2: '<f4'}[types[0]]
    row = np.dtype([('y', '<i4'), ('n', '<i4'), ('v', t, (len(names), w))])
    lines = np.frombuffer(raw, row, h, at + 1 + 8 * h)
    return lines['v'].transpose(0, 2, 1)[..., [names.index(k) for k in 'RGB' if k in names] or [0]].astype(np.float32)


# the photograph -------------------------------------------------------------------------------------------------------
def film(img, r, cast, bright, rough, sky=None, how=None):
    """What a street camera makes of the light that falls on it: linear colour in, sRGB 8 bit out. `sky` marks the pixels where nothing
    was met: a camera's denoiser leaves them smooth. `how` is what one camera does to all its pictures."""
    calm = 1. if sky is None else 1 - .88 * cv2.GaussianBlur(sky.astype(np.float32), (0, 0), 1.2)[..., None]
    how = how or {}
    img = np.nan_to_num(np.maximum(img, 0))
    h, w = img.shape[:2]
    g = r.spawn(1)[0]      # a stream of its own, so that what it draws moves nothing else
    lum = img @ np.float32([.2126, .7152, .0722])
    img = img * (bright / np.exp(np.log(lum[::4, ::4] + 1e-3).mean())) * cast.astype(np.float32)
    wide = cv2.GaussianBlur(np.minimum(img, 4), (0, 0), 25)      # light scattered in the lens
    img = img * .97 + wide * .03
    base = cv2.GaussianBlur(np.log(img @ np.float32([.2126, .7152, .0722]) + .004), (0, 0), 45)      # the camera lifts what lies in shade
    img = img * np.exp(g.uniform(.1, .35) * (base.mean() - base))[..., None]
    s = r.uniform(.6, 1.15) * rough * .8
    soft = cv2.GaussianBlur(img, (0, 0), s)
    if r.random() < .6:      # stitched from several lenses: softer toward one edge of the picture
        far = cv2.GaussianBlur(img, (0, 0), s * r.uniform(1.6, 2.6))
        q = np.clip(np.abs(np.arange(w) / w - r.uniform(-.2, 1.2)) * 2.2 - .9, 0, 1)[None, :, None].astype(np.float32)
        soft = soft * (1 - q) + far * q
    if r.random() < how.get('seams', .35):      # and a seam where two of them do not quite meet, in place or in brightness
        x, k = int(r.uniform(.1, .9) * w), np.float32([[1, 0, r.normal(0, how.get('slip', 1.6))], [0, 1, r.normal(0, how.get('slip', 1.6))]])
        q = np.clip((np.arange(w) - x) / 24 + .5, 0, 1)[None, :, None].astype(np.float32)
        soft = soft * (1 - q) + cv2.warpAffine(soft, k, (w, h), borderMode=cv2.BORDER_REPLICATE) * np.float32(np.exp(g.normal(0, how.get('step', 0)))) * q
    if how.get('fringe'):      # the lens bends red and blue a little apart: coloured edges
        for c, e in ((0, how['fringe']), (2, -how['fringe'])):
            soft[..., c] = cv2.warpAffine(np.ascontiguousarray(soft[..., c]), np.float32([[1, 0, e], [0, 1, e * how['slant']]]), (w, h), borderMode=cv2.BORDER_REPLICATE)
    noise = r.normal(size=(h, w, 3)).astype(np.float32) * np.float32([1, .7, 1.2])
    noise = .7 * noise + 2.2 * cv2.GaussianBlur(noise, (0, 0), 1.3)
    soft = np.maximum(soft + noise * np.sqrt(np.maximum(soft, .0015)) * r.uniform(.006, .022) * how.get('grain', 1.) * calm, 0)
    if how.get('veil'):      # light that fills the lens on a bright day: no black is left
        soft = soft * (1 - how['veil']) + how['veil'] * np.float32([.42, .46, .52])
    x = soft * (1 + soft / 2.6 ** 2) / (1 + soft)      # bright things roll off
    x = np.where(x <= .0031308, 12.92 * x, 1.055 * np.maximum(x, 1e-6) ** (1 / 2.4) - .055).astype(np.float32)
    x = np.clip((x - r.uniform(0, .05)) * r.uniform(1.05, 1.3), 0, 1)
    x = np.clip(x - r.uniform(.02, .09) * np.sin(2 * np.pi * x), 0, 1).astype(np.float32)      # contrast
    if r.random() < .8:      # the camera rubs out its noise, and fine texture with it
        x = cv2.bilateralFilter(x, 5, float(r.uniform(.03, .09)), 2)
    crumb = g.normal(size=(h, w)).astype(np.float32)      # what its denoiser leaves: every surface is mottled, at two to four pixels
    crumb = cv2.GaussianBlur(crumb, (0, 0), .8) - cv2.GaussianBlur(crumb, (0, 0), g.uniform(1.6, 2.6))
    x = x + (crumb / crumb.std() * g.uniform(.003, .014))[..., None] * (.35 + x) * how.get('grain', 1.) * calm
    grey = x.mean(2, keepdims=True)
    x = grey + (x - grey) * r.uniform(.7, 1.1) * how.get('colour', 1.)
    x = x + 1.5 * r.uniform(.8, 2.4) * (x - cv2.GaussianBlur(x, (0, 0), r.uniform(1.1, 2.)))      # then sharpens what is left: the halo at every edge
    x = (np.clip(x, 0, 1) * 255 + .5).astype(np.uint8)
    return cv2.imdecode(cv2.imencode('.jpg', x[..., ::-1], [cv2.IMWRITE_JPEG_QUALITY, int(r.integers(58, 92))])[1], 1)[..., ::-1]


def crooked(spec, r):
    """The wall line as a survey gives it: 2 to 8 cm off, and not quite parallel."""
    off, turn = pick(r, [-1, 1]) * r.uniform(.02, .08), r.normal(0, .0025)
    c, s = np.cos(turn), np.sin(turn)
    out = json.loads(json.dumps(spec))
    for m in out['masses']:
        p = np.asarray(m['front']) - [4, 0]
        m['front'] = (p @ np.array([[c, s], [-s, c]]) + [4, off]).tolist()
    return out, off


def answer(b, k):
    """kind, out, colour, the fine depth and the piece each cell is of, for one mass, with what the street and the houses next door hide taken out."""
    m = b['masses'][k]
    kind, depth, col, of = look(m, unroll.ABOVE if k == len(b['masses']) - 1 else 0, b['atlas'], True)
    h, w = kind.shape
    a, y = (np.arange(w) + .5) * CELL / PX, m.y1 + (unroll.ABOVE if k == len(b['masses']) - 1 else 0) - (np.arange(h) + .5) * CELL / PX
    f = np.clip(np.searchsorted(m.start, a, side='right') - 1, 0, len(m.length) - 1)
    p = m.line[f] + (a - m.start[f])[:, None] * m.t[f]
    no = y[:, None] < b['rise'] * p[:, 0] + b['base']
    for side, face in ((-1, 0), (1, len(m.length) - 1)):
        top, back = b['tops'][side]
        no |= (f == face) & (y[:, None] < top) & (p[:, 1] < back)
    kind[no], depth[no], col[no], of[no] = NOT, 0, 0, -1
    got = cells(kind, depth, col)
    return got + (depth, belongs(got[0], kind, of))


def scan(depth, kind, y, low, r, off):
    """A survey from the air: few returns from a wall, fewer lower down, almost none from glass, some from a tree before it."""
    h, w = kind.shape
    at = depth[PX // 2::PX, PX // 2::PX][:h, :w] - off
    up = np.clip((y - low) / 10, 0, 1)[:, None]
    p = r.uniform(.01, .12) * (.1 + up ** 1.5 * 1.6) * np.where(kind == K['glass'], .15, 1) * np.where(kind == NOT, 0, 1)
    p = p * np.where(r.random(w) < .25, .1, 1)      # flight lines leave gaps
    p = p * (1 + 5 * (at > .25))                    # ledges catch what comes from above
    got = r.random((h, w)) < p
    d = at + r.normal(0, r.uniform(.02, .07), (h, w)) + np.where(r.random((h, w)) < .03, r.uniform(.5, 3, (h, w)), 0)
    return np.where(got, d, np.nan).astype(np.float16)


def finish(seed, work, out, exact=False, keep=False):
    """The pictures of a seed, unrolled onto its faulty wall line, with the true answers beside them."""
    t = time.time()
    d = pathlib.Path(work) / f'{seed:06d}'
    if not (d / 'drawn').exists():
        return f'{seed}: not drawn'
    b, r = build(seed), np.random.default_rng([76, seed])
    views = json.loads((d / 'scene.json').read_text())['views']
    true = strips(b['spec'])
    spec, off = (b['spec'], 0.) if exact else crooked(b['spec'], r)
    given = strips(spec)
    size = [(s.h // PX, s.w // PX) for s in given]
    rgb, seen, ray, hits, hides = ([[] for _ in given] for _ in range(5))
    solved = [answer(b, k) for k in range(len(given))]
    cast = np.array([1, 1, 1.]) + (b['warm'] - .74) * np.array([.3, .04, -.36])
    bright, rough = np.exp(r.uniform(np.log(.045), np.log(.26))), r.uniform(.8, 1.4)
    o = r.spawn(1)[0]
    bright *= float(np.exp(o.normal(-.12, .3)))
    how = {'seams': .55, 'slip': float(o.uniform(.6, 2.4)), 'step': float(o.uniform(0, .12)), 'grain': float(np.exp(o.normal(0, .45))), 'veil': float(max(0, o.normal(-.01, .035))),
           'fringe': float(o.normal(0, .55)), 'slant': float(o.uniform(-.6, .6)), 'colour': float(o.uniform(.8, 1.3))}
    pano = np.zeros((PANO // 2, PANO, 3), np.uint8)
    for i, v in enumerate(views):
        x0, y0, x1, y1 = v['box']
        img = exr(d / f'{i}-c.exr')
        far, who = exr(d / f'{i}-d.exr')[..., 0], np.round(exr(d / f'{i}-o.exr')[..., 0]).astype(int)
        pano[:] = 0
        pano[y0:y0 + img.shape[0], x0:x0 + img.shape[1]] = film(img, r, cast * r.normal(1, .015, 3), bright * np.exp(r.normal(0, .15)), rough, far > 400, how)
        c, R = np.array(v['c']), np.array(v['R'])
        n = r.normal(size=3)
        c1, R1 = (c, R) if exact else (c + n / np.linalg.norm(n) * r.uniform(.01, .05), world.rotation(r.normal(0, .001, 3)) @ R)
        for k, (s, g) in enumerate(zip(true, given)):
            h, w = size[k]
            sine, dist = g.seen(c1)
            on = (sine >= unroll.SLANT) & (dist < unroll.FAR)
            cut = g.cut(pano, c1, R1)
            cut[:, ~on] = 0
            rgb[k].append(cut[:h * PX, :w * PX])
            seen[k].append(np.repeat(on[None, :w * PX], h * PX, 0))
            mid = np.arange(w) * PX + PX // 2
            to = np.stack(np.broadcast_arrays(c1[0] - g.xz[mid, 0], c1[1] - (g.y1 - (np.arange(h)[:, None] + .5) * CELL), c1[2] - g.xz[mid, 1]), -1)
            t2, n2 = g.t[g.face[mid]], g.n[g.face[mid]]
            q = np.stack([to[..., 0] * t2[:, 0] + to[..., 2] * t2[:, 1], to[..., 1], to[..., 0] * n2[:, 0] + to[..., 2] * n2[:, 1]], -1)
            ray[k].append((q / np.linalg.norm(q, axis=-1, keepdims=True)).astype(np.float16))
            # what the picture shows at a cell: looked up where `cut` took its pixels from
            got, met_by = np.zeros((h, w), int), np.zeros((len(HIDES), h, w), int)
            deep, (sine, dist) = solved[k][3], s.seen(c)
            at = np.stack([np.repeat(g.xz[None, :w * PX, 0], h * PX, 0), np.repeat(g.y[:h * PX, None], w * PX, 1), np.repeat(g.xz[None, :w * PX, 1], h * PX, 0)], -1)
            u, z = (np.round(q).astype(int) for q in world.pano_pixel((at - c1) @ R1.T, PANO // 2, PANO))
            u, z = u - x0, z - y0
            inside = (u >= 0) & (z >= 0) & (u < who.shape[1]) & (z < who.shape[0]) & on[:w * PX]
            front = np.where(inside, who[np.clip(z, 0, who.shape[0] - 1), np.clip(u, 0, who.shape[1] - 1)], HIDES.index('out of view'))
            for dy in (1, 4, 6):
                for dx in (1, 4, 6):
                    met_by += front[dy::PX, dx::PX] == np.arange(len(HIDES))[:, None, None]
            # is the true surface of a cell what the true camera met there?
            for dy in (1, 4, 6):
                for dx in (1, 4, 6):
                    col, row = np.arange(w) * PX + dx, np.arange(h) * PX + dy
                    o = deep[np.ix_(row, col)]
                    n3 = s.n[s.face[col]]
                    p = np.stack([s.xz[col, 0] + o * n3[:, 0], np.repeat(s.y[row][:, None], w, 1), s.xz[col, 1] + o * n3[:, 1]], -1) - c
                    u, z = world.pano_pixel(p @ R.T, PANO // 2, PANO)
                    u, z = np.round(u).astype(int) - x0, np.round(z).astype(int) - y0
                    inside = (u >= 0) & (z >= 0) & (u < far.shape[1]) & (z < far.shape[0])
                    met = far[np.clip(z, 0, far.shape[0] - 1), np.clip(u, 0, far.shape[1] - 1)]
                    faced = inside & (sine[col] >= unroll.SLANT) & (dist[col] < unroll.FAR)
                    got += faced & (met > np.linalg.norm(p, axis=-1) - .15)
            hits[k].append(got >= 5)
            met_by = np.where(met_by[0] >= 5, 0, met_by[1:].argmax(0) + 1)
            hides[k].append(np.where((met_by == 0) & (got < 5), HIDES.index('building'), met_by).astype(np.uint8))
    notes = []
    for k, g in enumerate(given):
        h, w = size[k]
        kind, put, col, deep, of = solved[k]
        kind, put, col, of = kind[:h, :w], put[:h, :w], col[:h, :w], of[:h, :w]
        seen_k = np.stack(seen[k])
        if h < 6 or not seen_k.any():
            continue
        turn = g.face[np.arange(w) * PX + PX // 2].astype(np.int16)
        s = {'rgb': np.stack(rgb[k]), 'seen': seen_k, 'ray': np.stack(ray[k]), 'relief': scan(deep, kind, g.y1 - (np.arange(h) + .5) * CELL, b['spec']['masses'][0]['y'][0], r, off),
             'turn': turn, 'kind': kind, 'out': put, 'colour': col, 'sure': np.ones((h, w), np.float16), 'shown': np.any(hits[k], 0)}
        s['things'] = things.read(kind, put, None, of, b['masses'][k].things)[0]
        s |= {'of': things.paint(s['things'], s)['of'], 'hides': np.stack(hides[k])}
        bad = wrong(s)
        if bad:
            notes.append(f'{seed}-{k} BROKEN {bad}')
            continue
        p = pathlib.Path(out) / f'{seed:06d}-{k}.npz'
        save(p, s)
        notes.append(f'{p.name} {h}x{w} {len(views)}v {p.stat().st_size / 1e6:.0f}MB shown {s["shown"].mean():.2f}')
    note = (d / 'drawn').read_text()
    if not keep:
        shutil.rmtree(d)
    return f'{note}; {b["masses"][0].style}, {b["light"]["kind"]}; ' + ', '.join(notes) + f'; finished {time.time() - t:.1f} s'


def run(a):
    out, work = pathlib.Path(a.out), pathlib.Path(a.work or pathlib.Path(a.out) / 'work')
    out.mkdir(parents=True, exist_ok=True)
    work.mkdir(parents=True, exist_ok=True)
    (work / 'last').unlink(missing_ok=True)
    todo, t = [s for s in range(a.first, a.last + 1) if not (out / f'{s:06d}-0.npz').exists()], time.time()
    log = open(work / 'blender.log', 'w')
    blender = subprocess.Popen([a.blender, '-b', '--factory-startup', '-P', str(HERE / 'synth_render.py'), '--', str(work), str(a.samples)], stdout=log, stderr=log)
    with ProcessPoolExecutor(a.hands or os.cpu_count()) as pool:
        made, done, left, n = {}, {}, list(todo), 0
        while left or made or done:
            while left and len(made) < 8:      # a short queue before the renderer, so a long batch needs little disk
                s = left.pop(0)
                made[s] = pool.submit(write, s, work)
            for s in list(made):
                if made[s].done():
                    if made[s].exception():
                        print(s, 'not built:', repr(made[s].exception()), flush=True)
                        del made[s]
                    elif (work / f'{s:06d}' / 'drawn').exists():
                        done[s] = pool.submit(finish, s, work, out, a.exact, a.keep)
                        del made[s]
                    elif (work / f'{s:06d}' / 'failed').exists():
                        print(s, 'not drawn:', (work / f'{s:06d}' / 'failed').read_text(), flush=True)
                        del made[s]
            for s in list(done):
                if done[s].done():
                    got = done.pop(s)
                    n += not got.exception()
                    print(f'{s} not finished: {got.exception()!r}' if got.exception() else got.result(), flush=True)
            if blender.poll() is not None and made:
                raise SystemExit(f'Blender stopped, see {work}/blender.log')
            time.sleep(.2)
    (work / 'last').touch()
    blender.wait()
    print(f'{n} fronts in {time.time() - t:.0f} s, {(time.time() - t) / max(n, 1):.1f} s each', flush=True)


# pictures for people --------------------------------------------------------------------------------------------------
def best(s):
    """The view that sees the most of the wall the most squarely."""
    return int(np.argmax([(on[::PX, ::PX] * q[..., 2]).sum() for on, q in zip(s['seen'], s['ray'])]))


def edges(s, v):
    """Where each edge of `kind` must lie in view v: (upright, x, y) in pixels, one a cell side, for its middle, and the cell.
    A thing out of the wall line, or set into it, is seen moved along the ray. An edge belongs to the nearer of its two cells."""
    kind, put, ray = s['kind'], s['out'].astype(float), s['ray'][v].astype(float)
    found = []
    for up in (True, False):
        a, b = (np.s_[:, :-1], np.s_[:, 1:]) if up else (np.s_[:-1], np.s_[1:])
        row, col = np.nonzero(kind[a] != kind[b])
        near = np.where(put[a] >= put[b], put[a], put[b])[row, col]
        q = ray[row, col]
        x, y = (col + (1 if up else .5)) * PX, (row + (.5 if up else 1)) * PX
        ok = (q[:, 2] > .2) & s['seen'][v][row * PX + PX // 2, col * PX + PX // 2]
        q = np.where(ok[:, None], q, 1)
        found += zip([up] * ok.sum(), (x - near * PX * q[:, 0] / q[:, 2])[ok], (y + near * PX * q[:, 1] / q[:, 2])[ok], row[ok], col[ok])
    return found


def check(s, v, reach=20, least=5):
    """How far the picture's own edges lie from those of `kind`, in pixels, one number for each straight run of `least` cells or more.
    Edges between two like colours, and runs with no clear step in the picture (a tree before them), are left out: they say nothing either way."""
    img = cv2.GaussianBlur(s['rgb'][v], (0, 0), 1.5).astype(float)
    tone = s['colour'].astype(float) ** (1 / 2.2)
    off, at, weak, runs = [], [], 0, {}
    for up, x, y, row, col in edges(s, v):
        if np.abs(tone[row, col] - tone[row + (not up), col + up]).mean() < .12:
            continue
        runs.setdefault((up, col if up else row), []).append((row if up else col, x, y))
    for (up, _), q in runs.items():
        q.sort()
        for part in np.split(q, np.flatnonzero(np.diff([c[0] for c in q]) != 1) + 1):
            if len(part) < least:
                continue
            x, y = np.round(part[:, 1:]).astype(int).T
            to = np.arange(-reach, reach + 2)
            px, py = (x[:, None] + to, y[:, None] + 0 * to) if up else (x[:, None] + 0 * to, y[:, None] + to)
            ok = ((px >= 0) & (py >= 0) & (px < img.shape[1]) & (py < img.shape[0])).all(1)
            if ok.sum() < least:
                continue
            step = np.linalg.norm(np.diff(np.median(img[py[ok], px[ok]], 0), axis=0), axis=1)
            if step.max() < 6 or step.max() < 4 * np.median(step):
                weak += 1
                continue
            good = np.flatnonzero(step > .4 * step.max())      # a sash, its casing and a shadow each make a step: the nearest clear one
            off.append(float(to[good[np.argmin(np.abs(to[good] + .5))]] + .5))
            at.append((x[0], y[0], x[-1], y[-1]))
    return np.array(off), weak, at


def overlay(path, to, v=None, scale=1):
    """The edges of `kind` over a view, each at its own depth."""
    s = load(path)
    v = best(s) if v is None else v
    img = cv2.resize(s['rgb'][v], None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
    for up, x, y, *_ in edges(s, v):
        h = PX / 2
        p, q = ((x, y - h), (x, y + h)) if up else ((x - h, y), (x + h, y))
        cv2.line(img, *(tuple(int(round(scale * c)) for c in e) for e in (p, q)), (255, 40, 40), 1)
    off, weak, at = check(s, v)
    far = np.abs(off) > PX
    for i in np.flatnonzero(far):      # in yellow, with how far
        x0, y0, x1, y1 = (int(scale * c) for c in at[i])
        cv2.line(img, (x0, y0), (x1, y1), (255, 255, 0), 2)
        cv2.putText(img, f'{off[i]:+.0f}', (x0 + 3, y0 + 12), 0, .4, (0, 255, 255), 1)
    cv2.imwrite(to, img[..., ::-1])
    print(f'{pathlib.Path(path).stem} view {v}: {len(off)} runs, median {np.median(np.abs(off)) if len(off) else 0:.1f} px, {far.sum()} more than a cell off, {weak} with no clear step')


def wall(folder, real, to, high=420, wide=760):
    """Twelve synthetic views beside twelve real ones, the same metres to a pixel, synthetic on the left."""
    def tile(img):
        on = np.flatnonzero(img.any((0, 2)))
        img = img[:, on[0]:on[-1] + 1] if len(on) else img
        x = max(0, (img.shape[1] - wide) // 2)
        img = img[-high:, x:x + wide]
        return np.pad(img, ((high - img.shape[0], 6), (0, wide - img.shape[1] + 6), (0, 0)), constant_values=90)
    mine, r = [], np.random.default_rng(1)
    for p in sorted(pathlib.Path(folder).glob('*.npz')):
        s = load(p)
        v = int(r.integers(len(s['rgb']))) if r.random() < .5 else best(s)
        img = s['rgb'][v if s['seen'][v].mean() > .25 else best(s)]
        if img.shape[0] > 250:
            mine.append(tile(cv2.resize(img, None, fx=.625, fy=.625, interpolation=cv2.INTER_AREA)[..., ::-1]))      # unroll.py's 2 cm a pixel
    mine = [mine[i] for i in r.permutation(len(mine))[:12]]
    real = [tile(cv2.imread(p)) for p in real[:12]]
    mine, real = ((q + [np.zeros_like(q[0])] * 12)[:12] for q in (mine, real))
    rows = [np.hstack(q[i:i + 2]) for q in (mine, real) for i in range(0, 12, 2)]
    cv2.imwrite(to, np.hstack([np.vstack(rows[:6]), np.full((rows[0].shape[0] * 6, 30, 3), 255, np.uint8), np.vstack(rows[6:])]))


if __name__ == '__main__':
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='what', required=True)
    q = sub.add_parser('run')
    q.add_argument('first', type=int)
    q.add_argument('last', type=int)
    q.add_argument('--out', required=True)
    q.add_argument('--work')
    q.add_argument('--blender', default=os.environ.get('VW_BLENDER', 'blender'))
    q.add_argument('--samples', type=int, default=48)
    q.add_argument('--hands', type=int)
    q.add_argument('--exact', action='store_true')
    q.add_argument('--keep', action='store_true')
    q = sub.add_parser('overlay')
    q.add_argument('sheet')
    q.add_argument('to')
    q.add_argument('--view', type=int)
    q.add_argument('--scale', type=int, default=1)
    q = sub.add_parser('wall')
    q.add_argument('folder')
    q.add_argument('to')
    q.add_argument('real', nargs='+')
    a = ap.parse_args()
    {'run': lambda: run(a), 'overlay': lambda: overlay(a.sheet, a.to, a.view, a.scale), 'wall': lambda: wall(a.folder, a.real, a.to)}[a.what]()
