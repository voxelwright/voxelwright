"""What stands along a San Francisco street, as parts (front.py). `front(rng, atlas)` draws one building of a style.

Every length is in metres and drawn at random inside the range such houses have. Names on the boards are made up.
To add a style: write a function that returns a list of masses, and add it to STYLES with its share."""
import glob
import os

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

from front import DARK, Mass, lin

WORDS = ('LUCKY STAR|GOLDEN POPPY|LA PALOMA|SUNNY SIDE|BLUE HERON|EL NOPAL|FOGLINE|RED LANTERN|TWIN PINES|OCEAN VIEW|MISSION BELL|GREEN DOOR|'
         'CASA LUNA|PEARL|JUNIPER|OLD CROW|HAPPY GARDEN|LITTLE FOX|MARIPOSA|NORTH STAR|PAPER CRANE|TIDEWATER|CACTUS|VELVET').split('|')
TRADES = ('CAFE|TAQUERIA|LAUNDRY|LIQUORS|NAILS|BAKERY|BOOKS|HARDWARE|MARKET|PIZZA|BARBER|FLOWERS|YOGA|THRIFT|CYCLES|DENTAL|NOODLES|PRODUCE|'
          'RECORDS|TAILOR|KEYS & LOCKS|PANADERIA|PHARMACY|GALLERY|BAR|SMOKE SHOP|TRAVEL|OPTICAL').split('|')
BODY = [(188, 186, 180), (160, 162, 164), (205, 202, 192), (225, 222, 212), (135, 138, 142), (212, 204, 184), (214, 206, 190), (196, 203, 205), (150, 165, 172), (222, 208, 170), (178, 190, 165), (232, 224, 208), (170, 120, 105), (120, 140, 150), (205, 175, 150), (90, 100, 112),
        (236, 214, 140), (190, 160, 175), (235, 235, 230), (140, 150, 130), (100, 125, 145), (165, 80, 70), (70, 75, 80), (225, 180, 165), (130, 175, 180), (205, 205, 200), (60, 90, 90)]
TRIM = [(244, 241, 232), (250, 250, 248), (235, 225, 200), (220, 222, 220), (70, 72, 75), (245, 235, 210), (205, 190, 160)]
LOUD = [(150, 40, 45), (30, 75, 120), (200, 160, 60), (40, 95, 70), (90, 45, 90), (25, 30, 35), (190, 90, 40), (30, 120, 130), (220, 60, 50), (240, 200, 60)]
SASH = [(245, 245, 242), (245, 245, 242), (235, 230, 215), (50, 50, 52), (90, 60, 45), (60, 80, 70), (130, 40, 40), (180, 182, 184)]
METAL = [(25, 25, 27), (25, 25, 27), (60, 62, 64), (200, 200, 195), (120, 40, 35), (110, 125, 110)]
BRICK = [(150, 84, 66), (165, 100, 78), (130, 72, 60), (185, 150, 120), (120, 85, 75)]
CLOTH = [(40, 70, 55), (120, 35, 40), (35, 45, 80), (220, 215, 200), (30, 30, 32), (190, 70, 40), (210, 170, 70), (60, 110, 130)]
_fonts = None


def pick(r, seq):
    return seq[int(r.integers(len(seq)))]


def tint(r, c, by=10):
    c = np.asarray(c, float)
    c = c + (c.mean() - c) * r.uniform(0, .45)      # paint fades
    return lin(np.clip(c + r.normal(0, by / 2) + r.normal(0, by / 3, 3), 8, 252))


def fonts():
    global _fonts
    if _fonts is None:
        found = [f for n in ('DejaVu', 'Liberation') for f in glob.glob(f'/usr/share/fonts/**/{n}*.ttf', recursive=True)]      # both free to ship
        _fonts = sorted(found, key=os.path.basename)
        if not _fonts:
            raise SystemExit('styles: no DejaVu or Liberation fonts under /usr/share/fonts')
    return _fonts


# pictures -------------------------------------------------------------------------------------------------------------
def text(img, r, words, box, col):
    x0, y0, x1, y1 = box
    pil = Image.fromarray(img)
    d, path = ImageDraw.Draw(pil), pick(r, fonts())
    size = int((y1 - y0) * .9)
    while size > 6:
        f = ImageFont.truetype(path, size)
        b = d.textbbox((0, 0), words, font=f)
        if b[2] - b[0] <= x1 - x0 and b[3] - b[1] <= y1 - y0:
            break
        size = int(size * .88)
    d.text(((x0 + x1 - b[2] - b[0]) / 2, (y0 + y1 - b[3] - b[1]) / 2), words, font=f, fill=tuple(int(v) for v in col))
    img[:] = np.asarray(pil)


def board(r, wide, high):
    """A shop's lettered board."""
    h = 160
    w = int(np.clip(h * wide / high, 120, 1400))
    back = np.array(pick(r, LOUD + TRIM))
    ink = (250, 248, 240) if back.mean() < 130 else pick(r, LOUD[:6])
    img = np.full((h, w, 3), back, np.uint8)
    if r.random() < .4:
        cv2.rectangle(img, (6, 6), (w - 7, h - 7), tuple(int(v) for v in ink), 4)
    name, trade = pick(r, WORDS), pick(r, TRADES)
    if r.random() < .5:
        text(img, r, f'{name} {trade}', (w * .06, h * .2, w * .94, h * .8), ink)
    else:
        text(img, r, name, (w * .06, h * .1, w * .94, h * .6), ink)
        text(img, r, trade + pick(r, ['', ' · OPEN DAILY', ' 415-555-01%02d' % r.integers(99)]), (w * .1, h * .66, w * .9, h * .9), ink)
    return img


def poster(r):
    w, h = 220, 300
    img = np.full((h, w, 3), pick(r, LOUD + TRIM), np.uint8)
    for _ in range(int(r.integers(2, 6))):
        c = tuple(int(v) for v in pick(r, LOUD))
        p = (int(r.integers(w)), int(r.integers(h)))
        if r.random() < .5:
            cv2.circle(img, p, int(r.integers(15, 80)), c, -1)
        else:
            cv2.rectangle(img, p, (int(r.integers(w)), int(r.integers(h))), c, -1)
    text(img, r, pick(r, WORDS), (10, 20, w - 10, 80), (250, 250, 245))
    text(img, r, pick(r, ['LIVE', 'SAT 8PM', 'FOR LEASE', 'VOTE', 'SALE', 'TONIGHT']), (10, 220, w - 10, 280), (20, 20, 20))
    return img


def painted_window(img, r, x0, y0, x1, y1, door=False):
    """A window or a door that is only paint: frame, bars, panes with a shine, a shadow under the sill."""
    f, g = tuple(int(v) for v in pick(r, SASH + TRIM)), np.array(pick(r, [(60, 80, 100), (40, 45, 50), (120, 160, 190), (90, 100, 100), (240, 200, 90)]), float)
    if x1 - x0 < 8 or y1 - y0 < 8:
        return
    t = max(2, int((x1 - x0) * .08))
    cv2.rectangle(img, (x0, y0), (x1, y1), f, -1)
    q = np.linspace(1.25, .7, max(y1 - y0 - 2 * t, 1))[:, None, None] * g
    img[y0 + t:y0 + t + len(q), x0 + t:x1 - t] = np.clip(q, 0, 255)
    nx, ny = int(r.integers(1, 4)), int(r.integers(1, 5))
    for i in range(1, nx):
        x = x0 + (x1 - x0) * i // nx
        cv2.line(img, (x, y0), (x, y1), f, max(1, t // 2))
    for i in range(1, ny):
        y = y0 + (y1 - y0) * i // ny
        cv2.line(img, (x0, y), (x1, y), f, max(1, t // 2))
    if door:
        cv2.rectangle(img, (x0 + t, y0 + (y1 - y0) * 6 // 10), (x1 - t, y1), tuple(int(v) for v in pick(r, LOUD)), -1)
        cv2.circle(img, (x1 - 2 * t, y0 + (y1 - y0) * 55 // 100), max(1, t // 2), (220, 190, 90), -1)
    else:
        cv2.line(img, (x0 - t, y1 + t // 2), (x1 + t, y1 + t // 2), f, t)
        cv2.line(img, (x0 - t, y1 + t), (x1 + t, y1 + t), (40, 40, 40), 1)


def mural(r, wide, high, back=None):
    """Paint on a wall, most often with houses, windows and doors in it: the thing a reader of fronts takes for a real one."""
    w = 900
    h = int(np.clip(w * high / wide, 150, 1400))
    if back is None:
        a, b = np.array(pick(r, LOUD + BODY), float), np.array(pick(r, LOUD + BODY), float)
        img = (a + (b - a) * np.linspace(0, 1, h)[:, None, None] * np.ones((1, w, 1))).astype(np.uint8)
        for _ in range(int(r.integers(5, 16))):
            c, p = tuple(int(v) for v in pick(r, LOUD + BODY)), (int(r.integers(w)), int(r.integers(h)))
            q = r.random()
            if q < .35:
                cv2.ellipse(img, p, (int(r.integers(20, 200)), int(r.integers(20, 160))), float(r.uniform(0, 180)), 0, 360, c, -1, cv2.LINE_AA)
            elif q < .6:
                x = np.arange(0, w + 1, 12)
                y = p[1] + r.uniform(10, 70) * np.sin(x / r.uniform(30, 160))
                cv2.polylines(img, [np.c_[x, y].astype(np.int32)], False, c, int(r.integers(6, 50)), cv2.LINE_AA)
            elif q < .8:
                n = int(r.integers(5, 11))
                t = np.arange(2 * n) * np.pi / n
                rad = r.uniform(25, 120) * np.where(np.arange(2 * n) % 2, 1, .45)
                cv2.fillPoly(img, [(np.array(p) + np.c_[rad * np.cos(t), rad * np.sin(t)]).astype(np.int32)], c, cv2.LINE_AA)
            else:
                cv2.rectangle(img, p, (p[0] + int(r.integers(40, 240)), p[1] + int(r.integers(40, 300))), c, -1)
    else:
        img = np.full((h, w, 3), np.clip(back, 0, 255), np.uint8)
    px = w / wide
    for _ in range(int(r.integers(1, 6)) if back is None else int(r.integers(2, 5))):
        ww, hh = r.uniform(.7, 1.3) * px, r.uniform(1.1, 2.1) * px
        x, y = r.uniform(0, max(w - ww, 1)), r.uniform(0, max(h - hh, 1))
        painted_window(img, r, int(x), int(y), int(min(x + ww, w - 1)), int(min(y + hh, h - 1)), r.random() < .3)
    if back is None and r.random() < .5:
        text(img, r, pick(r, WORDS), (w * .1, h * .3, w * .9, h * .55), pick(r, TRIM))
    return img


# pieces ---------------------------------------------------------------------------------------------------------------
class House:
    """The paint and habits one building keeps from floor to floor."""

    def __init__(self, r, atlas):
        self.r, self.atlas = r, atlas
        self.body, self.trim, self.loud = tint(r, pick(r, BODY)), tint(r, pick(r, TRIM), 5), tint(r, pick(r, LOUD))
        self.accent = self.loud if r.random() < .35 else self.trim
        self.sash, self.metal = tint(r, pick(r, SASH), 4), tint(r, pick(r, METAL), 4)
        self.recess = r.uniform(.05, .13)
        self.case = r.uniform(.09, .18)
        self.hood = pick(r, ['none', 'shelf', 'shelf', 'pediment', 'brackets'])
        self.win = pick(r, ['hung', 'hung', 'hung', 'hung3', 'trans', 'case', 'tri'])
        self.lit = r.random() < .35

    def behind(self, m, a0, a1, y0, y1, d, deep=2.2, shop=False):
        """What shows through a pane: a room, lit or not, and a blind or a curtain. Returns the covered spans as (low, high, colour)."""
        r, out = self.r, []
        mat = 'lit' if r.random() < (.5 if shop else .3 if self.lit else .07) else 'room'
        wall, floor = tint(r, pick(r, BODY + TRIM)), tint(r, (110, 85, 65))
        f = m.face((a0 + a1) / 2)      # a room stays behind its own face, or it would show through the next one round a corner
        a, b = max(a0 - .12, m.start[f] + .02), min(a1 + .12, m.start[f + 1] - .02)
        lo, hi, back = y0 - (.1 if shop else .7), y1 + .15, d - deep
        m.box(a, b, lo, hi, back, back, None, mat, wall)
        for q in ((a, a + .01), (b - .01, b)):
            m.box(*q, lo, hi, back, d - .06, None, mat, wall)
        m.box(a, b, lo, lo + .01, back, d - .06, None, 'room', floor)
        m.box(a, b, hi - .01, hi, back, d - .06, None, mat, (.8, .8, .78))
        if shop:
            for _ in range(int((a1 - a0) * r.uniform(1, 3))):      # shelves, tables, goods
                x, w, h, z = r.uniform(a0, a1), r.uniform(.2, .9), r.uniform(.3, 1.7), r.uniform(.3, deep - .4)
                m.box(max(x - w / 2, a0), min(x + w / 2, a1), lo, lo + h, d - z - .3, d - z, None, 'paint', tint(r, pick(r, LOUD + BODY + TRIM)))
            for y in np.arange(lo + .4, hi - .7, r.uniform(.38, .6)) if r.random() < .6 else ():      # shelves of goods along the back
                x = a0
                while x < a1 - .1:
                    w = r.uniform(.08, .35)
                    m.box(x, min(x + w, a1), y, y + r.uniform(.12, .34), back + .02, back + .25, None, 'paint', tint(r, pick(r, LOUD + BODY + TRIM)))
                    x += w + r.uniform(.01, .08)
            if r.random() < .6:
                for _ in range(int(r.integers(1, 5))):
                    x, y, z = r.uniform(a0, a1), hi - r.uniform(.3, .9), r.uniform(.5, deep - .3)
                    m.box(x - .07, x + .07, y, y + .14, d - z - .07, d - z + .07, None, 'lit', (14, 10, 6))
            return out
        q = r.random()
        if q < .45:
            c, low = tint(r, pick(r, [(235, 232, 222), (225, 215, 190), (240, 240, 238), (150, 140, 125)]), 6), y1 - (y1 - y0) * pick(r, [.3, .5, .5, .7, 1, 1, r.uniform(.1, 1)])
            m.box(a0, a1, low, y1, d - .05, d - .05, None, 'blind', c)
            out.append((low, y1, c))
        elif q < .86:
            c = tint(r, pick(r, [(240, 238, 230), (245, 243, 238), (250, 250, 250), (235, 235, 228), (228, 220, 205), (215, 200, 180), (150, 60, 60), (120, 130, 150)]), 8)
            if r.random() < .65:
                m.box(a0, a1, y0, y1, d - .07, d - .07, None, 'curtain', c)
                out.append((y0, y1, c))
            else:
                w = (a1 - a0) * r.uniform(.15, .35)
                m.box(a0, a0 + w, y0, y1, d - .07, d - .07, None, 'curtain', c)
                m.box(a1 - w, a1, y0, y1, d - .07, d - .07, None, 'curtain', c)
        return out

    def glass(self, m, a0, a1, y0, y1, d, covers=()):
        at = y0
        for lo, hi, c in covers:
            lo, hi = np.clip([lo, hi], y0, y1)
            if hi > lo:
                m.box(a0, a1, at, lo, d, d, 'glass', 'glass', DARK)
                m.box(a0, a1, lo, hi, d, d, 'glass', 'glass', c)
                at = hi
        m.box(a0, a1, at, y1, d, d, 'glass', 'glass', DARK)

    def ring(self, m, a0, a1, y0, y1, w, d0, d1, kind, mat, col, bottom=None):
        b = w if bottom is None else bottom
        m.box(a0, a0 + w, y0, y1, d0, d1, kind, mat, col)
        m.box(a1 - w, a1, y0, y1, d0, d1, kind, mat, col)
        m.box(a0 + w, a1 - w, y1 - w, y1, d0, d1, kind, mat, col)
        if b > 0:
            m.box(a0 + w, a1 - w, y0, y0 + b, d0, d1, kind, mat, col)

    def lights(self, m, a0, a1, y0, y1, nx, ny, d, w=.028):
        """Bars that cut a pane into small lights, never closer than 18 cm: under that no pane would be left at 10 cm."""
        nx, ny = max(1, min(nx, int((a1 - a0) / .18))), max(1, min(ny, int((y1 - y0) / .18)))
        for i in range(1, nx):
            a = a0 + (a1 - a0) * i / nx
            m.box(a - w / 2, a + w / 2, y0, y1, d, d + .025, 'frame', 'gloss', self.sash)
        for i in range(1, ny):
            y = y0 + (y1 - y0) * i / ny
            m.box(a0, a1, y - w / 2, y + w / 2, d, d + .025, 'frame', 'gloss', self.sash)

    def arch(self, m, a0, a1, y, rise, mat, col, n=14):
        """Wall filling the corners over an arched head, and the points of the arch."""
        t = np.linspace(np.pi, 0, n)
        c, half = (a0 + a1) / 2, (a1 - a0) / 2
        pts = np.c_[c + half * np.cos(t), y + rise * np.sin(t)]
        k = n // 2
        m.poly(np.r_[[[a0, y + rise]], pts[:k + 1]] if n % 2 else np.r_[[[a0, y + rise]], pts[:k], [[c, y + rise]]], -.12, .001, 'wall', mat, col)
        m.poly(np.r_[pts[k:], [[a1, y + rise], [c, y + rise]]], -.12, .001, 'wall', mat, col)
        return pts

    def window(self, m, a0, a1, y0, y1, style=None, arch=0, case=None, hood=None, sill=True, wall=('stucco', None), deep=2.2, recess=None):
        r, style = self.r, style or self.win
        d = -(self.recess if recess is None else recess)
        case = self.case if case is None else case
        m.hole(a0, a1, y0, y1)
        for q in ((a0, a0 + .012), (a1 - .012, a1)):
            m.box(*q, y0, y1, d - .04, 0, None, 'paint', self.trim)
        m.box(a0, a1, y1 - .012, y1, d - .04, 0, None, 'paint', self.trim)
        m.box(a0, a1, y0, y0 + .012, d - .04, 0, None, 'paint', self.trim)
        covers = self.behind(m, a0, a1, y0, y1, d, deep)
        self.glass(m, a0, a1, y0, y1, d, covers)
        w, s = r.uniform(.04, .065), self.sash
        self.ring(m, a0, a1, y0, y1, w, d - .02, d + .03, 'frame', 'gloss', s, w * r.uniform(1, 1.6))
        mid = (y0 + y1) / 2
        if style in ('hung', 'hung3'):
            y = y0 + (y1 - y0) * r.uniform(.46, .58)
            m.box(a0, a1, y - .022, y + .022, d - .02, d + .04, 'frame', 'gloss', s)
            if style == 'hung3':
                self.lights(m, a0 + w, a1 - w, y, y1 - w, int(r.integers(2, 5)), int(r.integers(1, 3)), d)
        elif style in ('case', 'slider'):
            n = max(2, round((a1 - a0) / .75))
            for i in range(1, n):
                a = a0 + (a1 - a0) * i / n
                m.box(a - .035, a + .035, y0, y1, d - .02, d + .03, 'frame', 'gloss', s)
            if style == 'case' and r.random() < .4:
                for i in range(n):
                    self.lights(m, a0 + (a1 - a0) * i / n, a0 + (a1 - a0) * (i + 1) / n, y0, y1, 2, int(r.integers(2, 5)), d)
        elif style == 'trans':
            y = y1 - (y1 - y0) * r.uniform(.2, .32)
            m.box(a0, a1, y - .035, y + .035, d - .02, d + .04, 'frame', 'gloss', s)
            self.lights(m, a0 + w, a1 - w, y, y1 - w, int((a1 - a0) / r.uniform(.19, .3)), 1, d)
            if r.random() < .5:
                m.box((a0 + a1) / 2 - .03, (a0 + a1) / 2 + .03, y0, y, d - .02, d + .03, 'frame', 'gloss', s)
            else:
                m.box(a0, a1, mid - .022 - .15, mid + .022 - .15, d - .02, d + .04, 'frame', 'gloss', s)
        elif style == 'tri' and a1 - a0 > 1.5:
            for q in (.25, .75):
                a = a0 + (a1 - a0) * q
                m.box(a - .05, a + .05, y0, y1, d - .02, d + .05, 'frame', 'gloss', s)
            for b0, b1 in ((a0, a0 + (a1 - a0) * .25), (a0 + (a1 - a0) * .75, a1)):
                m.box(b0, b1, mid - .022, mid + .022, d - .02, d + .04, 'frame', 'gloss', s)
        elif style == 'tri':
            m.box(a0, a1, mid - .022, mid + .022, d - .02, d + .04, 'frame', 'gloss', s)
        elif style == 'steel':
            self.lights(m, a0 + w, a1 - w, y0 + w, y1 - w, int((a1 - a0) / r.uniform(.35, .55)), int((y1 - y0) / r.uniform(.35, .6)), d)
        pts = self.arch(m, a0, a1, y1 - arch, arch, *self.wall) if arch else None
        t = self.trim
        if case > 0:
            o = r.uniform(.02, .05)
            m.box(a0 - case, a0, y0, y1 - arch, 0, o, 'trim', 'gloss', t)
            m.box(a1, a1 + case, y0, y1 - arch, 0, o, 'trim', 'gloss', t)
            if arch:
                c, h = (a0 + a1) / 2, (a1 - a0) / 2
                out = np.c_[c + (pts[:, 0] - c) * (h + case) / h, y1 - arch + (pts[:, 1] - y1 + arch) * (arch + case) / arch]
                for i in range(len(pts) - 1):
                    m.poly([pts[i], pts[i + 1], out[i + 1], out[i]], 0, o, 'trim', 'gloss', t)
            else:
                m.box(a0 - case, a1 + case, y1, y1 + case * 1.15, 0, o, 'trim', 'gloss', t)
        if sill:
            m.box(a0 - case - .04, a1 + case + .04, y0 - r.uniform(.06, .12), y0, d, r.uniform(.06, .13), 'trim', 'gloss', t)
        hood = self.hood if hood is None else hood
        top, b0, b1 = y1 + case * 1.15, a0 - case - .06, a1 + case + .06
        if hood in ('shelf', 'brackets') and not arch:
            m.prof(b0, b1, [(0, top), (.1, top + .03), (.17, top + .09), (.17, top + .13), (0, top + .16)], 'trim', 'gloss', t)
            if hood == 'brackets':
                for a in (b0 + .03, b1 - .13):
                    m.prof(a, a + .1, [(0, top - .28), (.06, top - .2), (.13, top), (0, top + .01)], 'trim', 'gloss', self.accent)
        elif hood == 'pediment' and not arch:
            c = (b0 + b1) / 2
            m.poly([(b0, top + .05), (b1, top + .05), (c, top + .05 + (b1 - b0) * .22)], 0, .09, 'trim', 'gloss', t)
            m.box(b0, b1, top - .02, top + .05, 0, .14, 'trim', 'gloss', t)

    def panel(self, m, a0, a1, y0, y1, kind='plain'):
        """A framed panel, with a roundel or a garland in it."""
        r = self.r
        if a1 - a0 < .25 or y1 - y0 < .2:
            return
        self.ring(m, a0, a1, y0, y1, .05, 0, .035, 'trim', 'gloss', self.trim)
        c, q = ((a0 + a1) / 2, (y0 + y1) / 2), min(a1 - a0, y1 - y0) * .33
        t = np.linspace(0, 2 * np.pi, 18, endpoint=False)
        if kind == 'roundel':
            m.poly(np.c_[c[0] + q * np.cos(t), c[1] + q * np.sin(t)], 0, .03, 'trim', 'gloss', self.accent)
            m.poly(np.c_[c[0] + q * .55 * np.cos(t), c[1] + q * .55 * np.sin(t)], 0, .06, 'trim', 'gloss', self.trim)
        elif kind == 'garland':
            for s in (-1, 1):
                for i in range(6):
                    x, y = c[0] + s * (q * .3 + i * min(q * .35, (a1 - a0) * .06)), c[1] - q * .5 * np.sin(i / 5 * np.pi) + r.normal(0, .01)
                    m.poly(np.c_[x + .05 * np.cos(t[::3]), y + .05 * np.sin(t[::3])], 0, .035, 'trim', 'gloss', self.accent)
            m.poly(np.c_[c[0] + q * .5 * np.cos(t[::2]), c[1] + q * .5 * np.sin(t[::2])], 0, .05, 'trim', 'gloss', self.accent)
        elif kind == 'diamond':
            m.poly([(c[0] - q * 1.4, c[1]), (c[0], c[1] - q), (c[0] + q * 1.4, c[1]), (c[0], c[1] + q)], 0, .04, 'trim', 'gloss', self.accent)

    def cornice(self, m, faces, y, high, deep, brackets=True, dentils=False, col=None):
        r, col = self.r, col or self.trim
        for f in faces:
            a0, a1 = m.start[f], m.start[f + 1]
            m.prof(a0, a1, [(0, y), (.04, y), (.04, y + high * .45), (deep * .55, y + high * .5), (deep * .85, y + high * .72), (deep, y + high * .78), (deep, y + high), (0, y + high)], 'trim', 'gloss', col)
            n = max(2, int((a1 - a0) / self.gap))
            if brackets and a1 - a0 > .6:
                for i in range(n):
                    a = a0 + .06 + (a1 - a0 - .24) * i / (n - 1)
                    m.prof(a, a + .12, [(.04, y + .02), (.1, y + .04), (deep * .6, y + high * .48), (.04, y + high * .5)], 'trim', 'gloss', self.accent)
            if dentils:
                for a in np.arange(a0 + .05, a1 - .1, .2):
                    m.box(a, a + .1, y + high * .4, y + high * .5, .04, .1, 'trim', 'gloss', col)

    gap = .6

    def band(self, m, faces, y, high, out, col=None):
        for f in faces:
            m.box(m.start[f], m.start[f + 1], y, y + high, 0, out, 'trim', 'gloss', col or self.trim)

    def passage(self, m, a0, a1, y0, y1, deep, car=False):
        """Nothing there: a way through to the back, an open garage. `out` is how far in the first thing behind it stands."""
        r, side = self.r, tint(self.r, pick(self.r, BODY + BRICK))
        m.hole(a0, a1, y0, y1)
        m.box(a0, a1, y0, y1, -deep, -deep, 'opening', 'paint', tuple(.5 * c for c in side))
        for q in ((a0, a0 + .02), (a1 - .02, a1)):
            m.box(*q, y0, y1, -deep, 0, None, pick(r, ['paint', 'brick', 'stucco']), side)
        m.box(a0, a1, y1 - .02, y1, -deep, 0, None, 'paint', side)
        m.box(a0, a1, y0 - .02, y0, -deep, 0, None, 'concrete', tint(r, (120, 118, 112)))
        if car:
            for x, w, h, z in ((r.uniform(a0 + .2, a1 - .8), .6, r.uniform(.5, 1.8), r.uniform(1, deep - .7)) for _ in range(3)):
                m.box(x, x + w, y0, y0 + h, -z - .5, -z, None, 'paint', tint(r, pick(r, LOUD + BODY)))
        elif r.random() < .5:
            self.rail(m, a0 + .03, a1 - .03, y0, min(y1 - y0 - .05, r.uniform(1.9, 2.6)), -.05, r.uniform(.11, .14))

    def door(self, m, a0, a1, y0, y1, back, look=None, transom=True, leaf=None):
        """A door `back` metres behind the wall line, in a recess whose sides and floor are there. back 0 is a door at the wall plane."""
        r, d = self.r, -back
        if look is None and r.random() < .1 or look == 'glazed' and back > .3 and r.random() < .08:
            return self.passage(m, a0, a1, y0, y1, r.uniform(2.5, 3.6))
        look = look or pick(r, ['panel', 'panel', 'half', 'half', 'glazed', 'glazed', 'bars', 'plain'])
        col = leaf or tint(r, pick(r, LOUD + SASH + [(95, 60, 40), (120, 80, 50), (70, 45, 35)]))
        m.hole(a0, a1, y0, y1)
        if back > .15:
            side = self.body if r.random() < .6 else tint(r, pick(r, TRIM))
            for q in ((a0, a0 + .012), (a1 - .012, a1)):
                m.box(*q, y0, y1, d, 0, None, 'paint', side)
            m.box(a0, a1, y1 - .012, y1, d, 0, None, 'paint', side)
            m.box(a0, a1, y0 - .02, y0, d, 0, None, 'tile', tint(r, pick(r, BODY)))
            m.box(a0, a1, y0, y1, d - .05, d - .05, 'wall', 'paint', side)
            w = min(a1 - a0, r.uniform(.95, 1.15) if a1 - a0 < 1.7 else r.uniform(1.5, 1.9))
            c = (a0 + a1) / 2 + r.uniform(-1, 1) * (a1 - a0 - w) / 2
            a0, a1 = c - w / 2, c + w / 2
        else:
            m.box(a0, a1, y0, y1, d - .05, d - .05, 'door', 'wood', col)
        t = .07
        self.ring(m, a0, a1, y0, y1, t, d - .05, d + .02, 'frame' if look in ('glazed', 'bars') else 'trim', 'gloss', self.trim, 0)
        a0, a1, y1 = a0 + t, a1 - t, y1 - t
        if transom and y1 - y0 > 2.35:
            y = y0 + r.uniform(2.02, 2.12)
            m.box(a0, a1, y, y + .07, d - .05, d + .02, 'frame', 'gloss', self.trim)
            self.behind(m, a0, a1, y + .07, y1, d - .02, 1.5)
            m.box(a0, a1, y + .07, y1, d, d, 'glass', 'glass', DARK)
            y1 = y
        n = 2 if a1 - a0 > 1.3 else 1
        for i in range(n):
            b0, b1 = a0 + (a1 - a0) * i / n + .008, a0 + (a1 - a0) * (i + 1) / n - .008
            m.box(b0, b1, y0, y1, d - .045, d - .01, 'door', 'wood', col)
            w, h = b1 - b0, y1 - y0
            e = .11
            if look in ('half', 'glazed', 'bars'):
                low = y0 + h * (.45 if look == 'half' else .13)
                m.box(b0 + e, b1 - e, low, y1 - e, d - .008, d - .008, 'glass', 'mirror', DARK)
                for q in ((b0 + e - .02, b0 + e), (b1 - e, b1 - e + .02)):
                    m.box(*q, low, y1 - e, d - .01, d + .012, 'door', 'wood', col)
                if look == 'bars':
                    for k in range(1, 4):
                        y = low + (y1 - e - low) * k / 4
                        m.box(b0 + e, b1 - e, y - .015, y + .015, d - .01, d + .012, 'frame', 'wood', col)
                    if w > .65:
                        m.box((b0 + b1) / 2 - .015, (b0 + b1) / 2 + .015, low, y1 - e, d - .01, d + .012, 'frame', 'wood', col)
            elif look == 'panel':
                for p0, p1 in ((.08, .38), (.45, .92)):
                    for q0, q1 in (((b0 + e, (b0 + b1) / 2 - .04), ((b0 + b1) / 2 + .04, b1 - e)) if w > .7 else ((b0 + e, b1 - e),)):
                        self.ring(m, q0, q1, y0 + h * p0, y0 + h * p1, .025, d - .01, d + .01, 'door', 'wood', col)
            m.box(*((b1 - .09, b1 - .05) if i == 0 else (b0 + .05, b0 + .09)), y0 + .95, y0 + 1.15, d - .01, d + .04, 'door', 'mirror', (.6, .5, .3))
            if r.random() < .25:
                im = self.atlas.add(poster(r))
                if im:
                    m.box((b0 + b1) / 2 - .13, (b0 + b1) / 2 + .13, y0 + 1.25, y0 + 1.6, d + .015, d + .015, 'sign', 'image', (.5, .5, .5), im=im)
        return d

    def garage(self, m, a0, a1, y0, y1, back=.12):
        r, d = self.r, -back
        if r.random() < .08:
            return self.passage(m, a0, a1, y0, y1, 3.6, True)
        col = tint(r, pick(r, TRIM + BODY + [(110, 80, 60), (90, 60, 45)]))
        m.hole(a0, a1, y0, y1)
        m.box(a0, a1, y0, y1, d - .04, d, 'shutter', 'wood', col)
        for q in ((a0, a0 + .012), (a1 - .012, a1)):
            m.box(*q, y0, y1, d, 0, None, 'paint', self.trim)
        m.box(a0, a1, y1 - .012, y1, d, 0, None, 'paint', self.trim)
        k = r.random()
        if k < .55:
            nx, ny = max(2, round((a1 - a0) / r.uniform(.5, .8))), int(r.integers(3, 5))
            for i in range(nx):
                for j in range(ny):
                    b = (a0 + (a1 - a0) * (i + .1) / nx, a0 + (a1 - a0) * (i + .9) / nx, y0 + (y1 - y0) * (j + .12) / ny, y0 + (y1 - y0) * (j + .88) / ny)
                    if j == ny - 1 and r.random() < .5 and (k * 10) % 1 < .6:
                        m.box(*b, d + .004, d + .004, 'glass', 'mirror', DARK)
                    self.ring(m, *b, .02, d, d + .015, 'shutter', 'wood', col)
        else:
            for y in np.arange(y0 + .1, y1, .5 if k < .8 else .12):
                m.box(a0, a1, y - .006, y + .006, d, d + .004, 'shutter', 'wood', tuple(.35 * c for c in col))
        c = r.uniform(.06, .14)
        self.ring(m, a0 - c, a1 + c, y0, y1 + c, c, 0, .03, 'trim', 'gloss', self.trim, 0)

    def roller(self, m, a0, a1, y0, y1):
        """A roll-down shutter over a closed shop."""
        r, col = self.r, tint(self.r, pick(self.r, [(150, 152, 155), (90, 92, 95), (190, 190, 188), (70, 90, 110)]))
        m.hole(a0, a1, y0, y1)
        d = -r.uniform(.02, .15)
        im = self.atlas.add(mural(r, a1 - a0, y1 - y0)) if r.random() < .4 else None
        m.box(a0, a1, y0, y1, d, d, 'shutter', 'image' if im else 'corrugated', col, **({'im': im} if im else {}))
        m.box(a0, a1, y1 - .25, y1, d, .05, 'shutter', 'metal', col)

    def rail(self, m, a0, a1, y0, high, d, gap=.11, legs=True):
        c = self.metal
        for y in (y0 + high, y0 + .08):
            m.bar((a0, y, d), (a1, y, d), .02, 'metalwork', 'metal', c)
        for a in np.arange(a0, a1 + .01, gap):
            m.bar((a, y0 + .08, d), (a, y0 + high, d), .008, 'metalwork', 'metal', c)
        for a in (a0, a1) if legs else ():
            m.bar((a, y0, d), (a, y0 + high, d), .022, 'metalwork', 'metal', c)

    def escape(self, m, a0, a1, floors):
        """A fire escape: a slatted landing, rails and a ladder at every floor."""
        r, c, out = self.r, self.metal, r_(self.r, .75, 1.05)
        for i, y in enumerate(floors):
            for d in np.arange(.06, out, .085):
                m.bar((a0, y, d), (a1, y, d), .012, 'metalwork', 'metal', c)
            for a in (a0, a1):
                m.bar((a, y, 0), (a, y, out), .025, 'metalwork', 'metal', c)
                m.bar((a, y - .6, .02), (a, y, out * .8), .02, 'metalwork', 'metal', c)
                for h in (.5, 1.0):
                    m.bar((a, y + h, 0), (a, y + h, out), .016, 'metalwork', 'metal', c)
            self.rail(m, a0, a1, y, 1.0, out, r.uniform(.11, .2))
            up = floors[i + 1] if i + 1 < len(floors) else y + 2.8
            left = i % 2 == 0
            x0, x1 = (a0 + .25, a1 - .5) if left else (a1 - .25, a0 + .5)
            lean = r.random() < .6
            for k in (0, .4):
                m.bar((x0 + k * (1 if left else -1) * (not lean), y, out * .45 + .25 * lean * (k > 0)), ((x1 if lean else x0) + k * (1 if left else -1) * (not lean), up, out * .45 + .25 * lean * (k > 0)), .02, 'metalwork', 'metal', c)
            for q in np.linspace(.06, .96, 9):
                x = x0 + (x1 - x0) * q * lean
                m.bar((x, y + (up - y) * q, out * .45), (x + (0 if lean else .4 * (1 if left else -1)), y + (up - y) * q, out * .45 + .25 * lean), .012, 'metalwork', 'metal', c)

    def awning(self, m, a0, a1, y, drop, out):
        r, c = self.r, tint(self.r, pick(self.r, CLOTH))
        m.prof(a0, a1, [(0, y - drop + .02), (out, y - drop), (out, y - drop + .02), (.02, y), (0, y)], 'awning', 'cloth', c)
        if r.random() < .7:
            h = r.uniform(.15, .3)
            im = self.atlas.add(board(r, a1 - a0, h)) if r.random() < .5 else None
            m.box(a0, a1, y - drop - h, y - drop, out - .012, out, 'sign' if im else 'awning', 'image' if im else 'cloth', c, **({'im': im} if im else {}))
        for a in (a0 + .05, a1 - .05):
            m.bar((a, y - drop, out), (a, y - drop - .1, 0), .012, 'metalwork', 'metal', self.metal)

    def sign(self, m, a0, a1, y0, y1, d0=0, d1=.06):
        im = self.atlas.add(board(self.r, a1 - a0, y1 - y0))
        if im:
            m.box(a0, a1, y0, y1, d1, d1, 'sign', 'image', (.5, .5, .5), im=im)
            m.box(a0, a1, y0, y1, d0, d1 - .003, 'sign', 'paint', self.loud)

    def shop(self, m, a0, a1, y0, y1, faces=None):
        """A shopfront: a wall under the glass, display panes, a row of small lights over them, an entry, a board, an awning."""
        r = self.r
        top = y1 - r.uniform(.45, .8)
        if r.random() < .12:
            return self.roller(m, a0, a1, y0, top) or self.sign(m, a0 + .1, a1 - .1, top + .08, y1 - .1)
        trans = top - r.uniform(.45, .85) if r.random() < .6 else top
        bulk, d = y0 + pick(r, [.12, .4, .5, .6, .75]), -r.uniform(.05, .25)
        wide = min(r.uniform(1.1, 2.4), (a1 - a0) * .45)
        at = a0 + (a1 - a0 - wide) * pick(r, [0, .5, 1, r.random()])
        back = pick(r, [0, .03, .6, .9, 1.3, 1.8])
        self.door(m, at, at + wide, y0, trans if r.random() < .5 else top, max(back, 0), pick(r, ['glazed', 'glazed', 'glazed', 'bars', 'half', 'panel']))
        low = tint(r, pick(r, LOUD + BODY))
        for b0, b1 in ((a0, at), (at + wide, a1)):
            if b1 - b0 < .35:
                continue
            m.hole(b0, b1, y0, top)
            m.box(b0, b1, y0, bulk, d - .05, d + .02, 'wall', pick(r, ['paint', 'tile', 'brick', 'wood']), low)
            m.box(b0, b1, bulk, bulk + .06, d - .05, d + .06, 'frame', 'gloss', self.sash)
            self.behind(m, b0, b1, bulk, top, d, r.uniform(1.8, 3.2), True)
            m.box(b0, b1, bulk, trans, d, d, 'glass', 'glass', DARK)
            n = max(1, round((b1 - b0) / r.uniform(1.1, 2.4)))
            for i in range(n + 1):
                a = b0 + .03 + (b1 - b0 - .06) * i / n
                m.box(a - .03, a + .03, bulk, trans, d - .03, d + .03, 'frame', 'gloss', self.sash)
            m.box(b0, b1, trans - .07, trans, d - .03, d + .04, 'frame', 'gloss', self.sash)
            if trans < top:
                m.box(b0, b1, trans, top, d, d, 'glass', 'glass', DARK)
                m.box(b0, b1, top - .05, top, d - .03, d + .03, 'frame', 'gloss', self.sash)
                self.lights(m, b0, b1, trans, top, int((b1 - b0) / r.uniform(.2, .6)), 1, d, .035)
            for i in range(int(r.integers(0, 4))):
                x, y = r.uniform(b0 + .1, max(b1 - .6, b0 + .11)), r.uniform(bulk + .1, max(trans - .9, bulk + .11))
                im = self.atlas.add(poster(r)) if x + .4 < b1 and y + .55 < trans else None
                if im:
                    m.box(x, x + .4, y, y + .55, d + .004 + .003 * i, d + .004 + .003 * i, 'sign', 'image', (.5, .5, .5), im=im)
        if r.random() < .8:
            self.sign(m, a0 + .08, a1 - .08, top + .06, y1 - .06, 0, r.uniform(.03, .15))
        if r.random() < .42:
            self.awning(m, a0, a1, top + .05, r.uniform(.4, .9), r.uniform(.6, 1.3))
        if r.random() < .3:      # a blade sign, side on to the wall
            a = r.uniform(a0 + .2, a1 - .2)
            m.box(a - .04, a + .04, y1 - .75, y1 - .15, .25, 1.05, 'sign', 'paint', self.loud)
            m.bar((a, y1 - .1, 0), (a, y1 - .1, 1.1), .015, 'metalwork', 'metal', self.metal)

    def timber(self, m, a0, a1, y0, y1):
        r, c = self.r, tint(self.r, pick(self.r, [(60, 42, 32), (45, 38, 34), (90, 60, 45)]))
        n = max(2, round((a1 - a0) / r.uniform(.5, .9)))
        for y in (y0, y1 - .14):
            m.box(a0, a1, y, y + .14, 0, .025, 'trim', 'wood', c)
        x = np.linspace(a0 + .07, a1 - .07, n + 1)
        for i, a in enumerate(x):
            m.box(a - .07, a + .07, y0, y1, 0, .025, 'trim', 'wood', c)
            if i < n and r.random() < .35:
                q = (x[i], x[i + 1]) if i % 2 else (x[i + 1], x[i])
                m.poly([(q[0] - .06, y0), (q[0] + .06, y0), (q[1] + .06, y1), (q[1] - .06, y1)], 0, .02, 'trim', 'wood', c)


def french(h, m, a0, a1, y, high):
    """Glazed doors on an upper floor behind a small rail: they look like windows and open like doors."""
    r = h.r
    top = y + min(high - .5, r.uniform(2.1, 2.5))
    h.door(m, a0, a1, y + .05, top, r.uniform(.04, .14), pick(r, ['glazed', 'bars']), False, h.sash)
    h.ring(m, a0 - .1, a1 + .1, y + .05, top + .1, .1, 0, .035, 'trim', 'gloss', h.trim, 0)
    h.rail(m, a0 - .15, a1 + .15, y, r.uniform(.9, 1.05), r.uniform(.15, .5), r.uniform(.1, .14))


def r_(r, a, b):
    return float(r.uniform(a, b))


def line(width, bays=(), back=4.):
    """A wall line with 4 m of side wall at both ends, as fronts.py finds them, and what each face is: side, flat, front, cheek."""
    p, tag = [(0, -back), (0, 0)], ['side']
    for a0, a1, shape, deep in bays:
        if a0 > p[-1][0] + 1e-6:
            p.append((a0, 0))
            tag.append('flat')
        if shape == 'round':
            c, half = (a0 + a1) / 2, (a1 - a0) / 2
            n = max(3, int((a1 - a0) / .85))      # flat panes between narrow piers, as round bays are built
            for t in np.pi * (1 - np.cumsum([.14] + [.72, .28] * (n - 1) + [.72, .14]) / n):
                p.append((c + half * np.cos(t), deep * np.sin(t) if t > 1e-9 else 0))
                tag.append('round')
        else:
            q = {'angled': min(deep, (a1 - a0) * .3), 'box': 0}[shape]
            p += [(a0 + q, deep), (a1 - q, deep), (a1, 0)]
            tag += ['cheek', 'front', 'cheek']
    if width > p[-1][0] + 1e-6:
        p.append((width, 0))
        tag.append('flat')
    return p + [(width, -back)], tag + ['side']


def walls(h, m, mat, col):
    for f in range(len(m.length)):
        m.wall(f, mat if 0 < f < len(m.length) - 1 else pick(h.r, [mat, 'stucco', 'clapboard']), col)
    h.wall = (mat, col)


def floors(h, m, tag, y0, n, high, sill, tall, wall=None, skip=()):
    """Windows on every face of every floor, with a panel between floors on the bays."""
    r = h.r
    mid, pan = pick(r, [None, 'shelf', 'none']), pick(r, ['plain', 'roundel', 'garland', 'diamond', None, None])
    arch = r.random() < .15
    for i in range(n):
        y = y0 + i * high
        for f, t in enumerate(tag):
            a0, a1 = m.start[f], m.start[f + 1]
            w = a1 - a0
            if t == 'side' or f in skip:
                continue
            if t == 'round':
                if w > .45:
                    h.window(m, a0 + .04, a1 - .04, y + sill, y + sill + tall, 'hung' if h.win != 'case' else 'case', case=0, hood='none', deep=.5)
            elif t == 'cheek':
                if w > .62:
                    k = min(h.case, (w - .42) / 2)
                    h.window(m, a0 + k + .03, a1 - k - .03, y + sill, y + sill + tall, 'trans' if h.win == 'trans' else 'hung', case=k, hood=mid or h.hood, deep=.5)
                    if pan and high - tall > 1:
                        h.panel(m, a0 + .08, a1 - .08, y + sill - .85, y + sill - .2, pan)
            else:
                if i and t == 'flat' and 1.6 < w < 4 and r.random() < .12:
                    french(h, m, a0 + w / 2 - .7, a0 + w / 2 + .7, y, high)
                    continue
                k = h.case + .12
                c = max(1, round(w / r.uniform(1.6, 2.3))) if t == 'flat' else max(1, round(w / 2.1))
                for j in range(c):
                    b0, b1 = a0 + w * j / c + k, a0 + w * (j + 1) / c - k
                    ww = min(b1 - b0, {'tri': 2.2, 'case': 1.7, 'slider': 2.0, 'steel': 2.4}.get(h.win, 1.15))
                    if ww < .45:
                        continue
                    q = (b0 + b1) / 2
                    h.window(m, q - ww / 2, q + ww / 2, y + sill, y + sill + tall, arch=min(ww / 2, .4) if arch and t == 'flat' else 0, hood=mid or h.hood, deep=.8 if t == 'front' else 2.2)
                if pan and t == 'front' and high - tall > 1:
                    h.panel(m, a0 + .12, a1 - .12, y + sill - .85, y + sill - .2, pan)


def clutter(h, m, low):
    """What a wall gathers in a hundred years: downpipes, vents, meters, lamps, cables, quoins, tags. Pipes, boxes and quoins
    are trim, as they stand off the wall. Sprayed paint is wall in another colour."""
    r = h.r

    def clear(a0, a1, y0, y1):
        f = m.face(a0)
        return 0 < f < len(m.length) - 1 and f == m.face(a1) and y0 > m.y0 and y1 < m.y1 and not any(a0 < q[1] and a1 > q[0] and y0 < q[3] and y1 > q[2] for q in m.holes)

    lo, hi = m.start[1], m.start[-2]
    body = h.body if r.random() < .6 else tint(r, (150, 150, 148))
    for _ in range(int(r.poisson(.8))):
        a = pick(r, [lo + .12, hi - .12, r.uniform(lo, hi)])
        if clear(a - .06, a + .06, m.y0 + .1, m.y1 - 1):
            m.bar((a, m.y0, .06), (a, m.y1 - .6, .06), .045, 'trim', 'paint', body)
    for _ in range(int(r.poisson(3 if low else 1.5))):
        a, y, w, t = r.uniform(lo, hi - .5), r.uniform(m.y0 + .3, m.y1 - 1), r.uniform(.12, .4), r.uniform(.12, .45)
        if clear(a - .05, a + w + .05, y - .05, y + t + .05):
            c = body if r.random() < .5 else tint(r, pick(r, [(185, 185, 180), (110, 112, 115), (60, 62, 60)]))
            m.box(a, a + w, y, y + t, 0, r.uniform(.03, .16), 'trim', 'metal', c)
            if r.random() < .5 and clear(a + w / 2 - .02, a + w / 2 + .02, y, min(y + 2.5, m.y1 - .1)):
                m.bar((a + w / 2, y, .02), (a + w / 2, min(y + 2.5, m.y1 - .1), .02), .012, 'trim', 'metal', c)
    if r.random() < .5:      # a cable that sags along the front
        y = r.uniform(m.y0 + 1, m.y1 - .3)
        f = int(np.argmax(m.length[1:-1])) + 1
        x = np.linspace(m.start[f] + .02, m.start[f + 1] - .02, 8)
        z = y + .08 * np.cos(np.linspace(0, 9, 8)) + r.normal(0, .02, 8)
        for i in range(7):
            m.bar((x[i], z[i], .02), (x[i + 1], z[i + 1], .02), .009, None, 'paint', (.02, .02, .02))
    if low and r.random() < .3:
        c = tint(r, pick(r, LOUD + [(20, 20, 22), (240, 240, 240)]), 4)
        a, y, k = r.uniform(lo + .3, hi - 1.6), m.y0 + r.uniform(.5, 1.6), r.uniform(.25, .6)
        q = np.c_[a + np.cumsum(r.uniform(-.08, .28, 14)) * k * 1.4, y + r.uniform(0, 1, 14) * k]
        for i in range(13):
            if clear(min(q[i, 0], q[i + 1, 0]) - .03, max(q[i, 0], q[i + 1, 0]) + .03, min(q[i, 1], q[i + 1, 1]), max(q[i, 1], q[i + 1, 1])):
                m.bar((*q[i], -.02), (*q[i + 1], -.02), .024, 'wall', 'paint', c)
    if not low and r.random() < .2:      # quoins
        for i, y in enumerate(np.arange(m.y0, m.y1 - 1.1, .3)):
            w = .42 if i % 2 else .26
            for a0, a1 in ((lo, lo + w), (hi - w, hi)):
                if clear(a0 + 1e-3, a1 - 1e-3, y + 1e-3, y + .27):
                    m.box(a0, a1, y + .015, y + .285, 0, .035, 'trim', 'stucco', h.trim)


# styles ---------------------------------------------------------------------------------------------------------------
def victorian(h, g):
    """Italianate, Stick and Queen Anne: a garage or a basement, steps up to a recessed entry, a bay through the floors above."""
    r = h.r
    W, n, high, base = round(r_(r, 6.6, 8.4), 2), int(r.integers(2, 4)), r_(r, 3.2, 3.7), r_(r, 2.0, 2.7)
    look = pick(r, ['italianate', 'stick', 'queen'])
    flip, bw = r.random() < .5, r_(r, 2.9, 3.8)
    shape = 'box' if look == 'stick' else 'round' if look == 'queen' and r.random() < .5 else 'angled'
    a = .35 if flip else W - .35 - bw
    mat, siding = 'clapboard', 'shingle' if look == 'queen' else 'clapboard'
    y = g + base
    # ground
    m0 = Mass(line(W)[0], g, y)
    walls(h, m0, pick(r, ['stucco', 'brick', 'clapboard']), h.body)
    o = m0.start[1]
    c = o + a + bw / 2
    if r.random() < .7:
        h.garage(m0, c - 1.25, c + 1.25, g, y - r_(r, .15, .35), pick(r, [0.02, .12, .4]))
    else:
        h.window(m0, c - .5, c + .5, g + .7, y - .4, hood='none')
    e0 = o + (a + bw + .3 if flip else .35)
    ew = max(W - bw - 1.1, 1.3)
    steps, tread = max(4, int(base / .18)), tint(r, pick(r, [(190, 185, 178), (150, 148, 142), (140, 70, 60), (205, 200, 190)]))
    for i in range(steps):      # the stoop stands out over the pavement
        m0.box(e0, e0 + ew, g, g + base * (i + 1) / steps, .02, 1.7 * (1 - i / steps) + .1, 'trim', 'concrete', tread)
    for x in (e0 - .02, e0 + ew + .02):
        m0.bar((x, g + .9, 1.8), (x, y, .1), .03, 'metalwork', 'metal', h.metal)
    h.band(m0, [1], y - .14, .14, .06)
    # floors above
    ln, tag = line(W, [(a, a + bw, shape, r_(r, .7, 1.0))])
    m1 = Mass(ln, y, y + n * high + .9)
    walls(h, m1, mat, h.body)
    flat = int(np.argmax([(m1.length[f] if t == 'flat' else 0) for f, t in enumerate(tag)]))
    q0, q1 = m1.start[flat], m1.start[flat + 1]
    w = min(q1 - q0 - .4, 1.9)
    c = (q0 + q1) / 2
    h.door(m1, c - w / 2, c + w / 2, y, y + r_(r, 2.5, 2.9), pick(r, [.1, .6, 1.1, 1.5]))
    for x in (c - w / 2 - .2, c + w / 2):      # posts and a hood over the entry
        m1.box(x, x + .2, y, y + 2.95, 0, .2, 'trim', 'gloss', h.trim)
    m1.prof(c - w / 2 - .35, c + w / 2 + .35, [(0, y + 2.9), (.3, y + 2.95), (.4, y + 3.1), (.4, y + 3.18), (0, y + 3.2)], 'trim', 'gloss', h.trim)
    hold, h.win = h.win, pick(r, ['hung', 'hung', 'hung3'])
    floors(h, m1, tag, y, 1, high, .75, high - 1.35, skip=(flat,))
    floors(h, m1, tag, y + high, n - 1, high, .75, high - 1.35)
    h.win = hold
    mid = [f for f, t in enumerate(tag) if t != 'side']
    for i in range(1, n):
        h.band(m1, mid, y + i * high - .06, r_(r, .1, .2), .06, h.accent)
    if look == 'stick':
        for f in mid:
            for x in (m1.start[f], m1.start[f + 1] - .12):
                m1.box(x, x + .12, y, m1.y1 - .7, 0, .03, 'trim', 'gloss', h.trim)
    out = [m0, m1]
    if look == 'queen' and r.random() < .75:      # a gable over the bay
        h.cornice(m1, mid, m1.y1 - .5, .5, r_(r, .25, .4), False)
        m2 = Mass(line(W)[0], m1.y1, m1.y1 + r_(r, 2.4, 3.2))
        o, t, b = m2.start[1], m2.y1, m2.y0
        c = o + W / 2
        rise = t - b
        m2.poly([(o, b), (o + W, b), (c, t)], -.1, 0, 'wall', siding, h.body if r.random() < .5 else h.accent)
        for s in (-1, 1):      # barge boards
            m2.poly([(c + s * W / 2, b), (c + s * (W / 2 - .45), b), (c, t - .35), (c, t)], 0, .25, 'trim', 'gloss', h.trim)
        if r.random() < .7:
            lo, hi = b + .4, b + .4 + min(1.1, rise * .4)
            m2.box(c - .4, c + .4, lo, hi, .005, .005, 'glass', 'mirror', DARK)
            h.ring(m2, c - .4, c + .4, lo, hi, .05, 0, .03, 'frame', 'gloss', h.sash)
            h.ring(m2, c - .52, c + .52, lo - .12, hi + .12, .12, 0, .05, 'trim', 'gloss', h.trim)
            m2.box(c - .4, c + .4, (lo + hi) / 2 - .022, (lo + hi) / 2 + .022, 0, .035, 'frame', 'gloss', h.sash)
        h.panel(m2, c - 1.9, c - .9, b + .15, b + .75, 'roundel')
        h.panel(m2, c + .9, c + 1.9, b + .15, b + .75, 'roundel')
        out.append(m2)
    else:
        h.gap = r_(r, .4, .8)
        h.cornice(m1, mid, m1.y1 - .9, .9, r_(r, .35, .6), True, r.random() < .5)
        if look == 'stick' and r.random() < .5:
            m1.poly([(q0 + .2, m1.y1 - .9), (q1 - .2, m1.y1 - .9), ((q0 + q1) / 2, m1.y1 - .2)], 0, .5, 'trim', 'gloss', h.accent)
    return out


def edwardian(h, g):
    """Flats over shops: paired bays with a fire escape between them, sometimes a round turret at the corner."""
    r = h.r
    W, n, high, base = round(pick(r, [7.6, 7.6, 9.2, 11, 13, 15]) + r_(r, -.3, .3), 2), int(r.integers(2, 5)), r_(r, 2.95, 3.3), r_(r, 3.8, 4.7)
    y = g + base
    m0 = Mass(line(W)[0], g, y)
    walls(h, m0, pick(r, ['paint', 'stucco', 'tile']), h.body if r.random() < .6 else h.loud)
    o = m0.start[1]
    e = r_(r, 1.2, 1.7)
    left = r.random() < .5
    gate = (o + .25, o + .25 + e) if left else (o + W - .25 - e, o + W - .25)
    back = pick(r, [.03, .5, 1.2])
    h.door(m0, *gate, g, g + r_(r, 2.5, 3.1), back)
    if back > .4 and r.random() < .5:
        h.rail(m0, gate[0] + .03, gate[1] - .03, g, r_(r, 2.0, 2.4), -.05, .12)
    s0, s1 = (gate[1] + .3, o + W - .25) if left else (o + .25, gate[0] - .3)
    k = max(1, round((s1 - s0) / r_(r, 4.5, 7)))
    for i in range(k):
        a0, a1 = s0 + (s1 - s0) * i / k, s0 + (s1 - s0) * (i + 1) / k
        h.shop(m0, a0 + .1, a1 - .1, g, y - .35)
        if i:
            m0.box(a0 - .12, a0 + .12, g, y - .3, 0, .06, 'trim', 'paint', h.trim)
    h.cornice(m0, [1], y - .3, .3, r_(r, .12, .3), False)
    bays, turret = [], W > 8 and r.random() < .35
    b, shape = r_(r, 2.5, 3.1), pick(r, ['angled', 'angled', 'round', 'box'])
    at = [(.4, shape), (W - .4 - b, shape)] if W > 6.8 else [(.4, shape)]
    if W > 12.5:
        at.insert(1, ((W - b) / 2, shape))
    for a, s in at:
        bays.append((a, a + b, s, r_(r, .6, .9) if s != 'round' else b * .33))
    if turret:
        bays[-1] = (W - b - .02, W - .02, 'round', b * .48)
    if r.random() < .12:
        bays = []
    ln, tag = line(W, bays)
    m1 = Mass(ln, y, y + n * high + 1.1)
    mat = pick(r, ['clapboard', 'clapboard', 'stucco', 'brick'])
    col = tint(r, pick(r, BRICK)) if mat == 'brick' else h.body
    walls(h, m1, mat, col)
    floors(h, m1, tag, y, n, high, r_(r, .6, .85), r_(r, 1.6, 1.95))
    mid = [f for f, t in enumerate(tag) if t != 'side']
    for i in range(1, n):
        if h.hood != 'pediment' and r.random() < .5:
            h.band(m1, mid, y + i * high - .05, .12, .05)
    h.gap = r_(r, .35, .8)
    top = m1.y1
    h.cornice(m1, mid, top - .8, .8, r_(r, .4, .9), r.random() < .7, r.random() < .5)
    flats = [f for f, t in enumerate(tag) if t == 'flat' and m1.length[f] > 1.6]
    if n > 1 and flats and r.random() < .6:
        f = pick(r, flats)
        c, w = (m1.start[f] + m1.start[f + 1]) / 2, min(m1.length[f] - .1, 3.2)
        h.escape(m1, c - w / 2, c + w / 2, [y + i * high + .1 for i in range(n)])
    if turret:
        m1.cone = (W - b / 2 - .02, b * .6, r_(r, 2, 3.2))
    return [m0, m1]


def stucco(h, g):
    """A stucco house over its garage, with a tiled eave, small lights and sometimes half-timbering."""
    r = h.r
    W, base, high, n = round(r_(r, 7.2, 8.2), 2), r_(r, 2.6, 3.0), r_(r, 2.9, 3.2), int(r.integers(1, 3))
    y = g + base
    m0 = Mass(line(W)[0], g, y)
    walls(h, m0, 'stucco', h.body)
    o, left = m0.start[1], r.random() < .5
    w = r_(r, 2.4, 3.4)
    a = o + (.5 if left else W - .5 - w)
    h.garage(m0, a, a + w, g, g + r_(r, 2.1, 2.35), pick(r, [.02, .15, .35]))
    e = r_(r, 1.1, 2.0)
    b = o + (W - .6 - e if left else .6)
    back = pick(r, [0, .05, .8, 1.5])
    h.door(m0, b, b + e, g + .15, g + 2.5, back)
    if back > .5:
        (h.arch(m0, b, b + e, g + 2.1, .4, 'stucco', h.body), h.rail(m0, b + .03, b + e - .03, g, 2.0, -.04, .12)) if r.random() < .7 else None
    if r.random() < .4:
        h.window(m0, (a + b + e) / 2 - .3, (a + b + e) / 2 + .3, g + 1.2, g + 2.0, 'fixed', hood='none') if abs(a - b) > 4.6 else None
    bay = [(r_(r, .5, 1.2), r_(r, 4.2, 5.2), pick(r, ['angled', 'box', 'round']), r_(r, .45, .8))] if r.random() < .6 else []
    ln, tag = line(W, bay)
    m1 = Mass(ln, y, y + n * high + .7)
    walls(h, m1, 'stucco', h.body)
    h.hood, h.case = pick(r, ['none', 'none', 'shelf']), pick(r, [0, 0, .08, .14])
    h.win, h.recess = pick(r, ['tri', 'case', 'steel', 'slider', 'hung']), r_(r, .08, .2)
    floors(h, m1, tag, y, n, high, .7, r_(r, 1.4, 1.75))
    mid = [f for f, t in enumerate(tag) if t != 'side']
    if r.random() < .35:
        for f in mid:
            if m1.length[f] > 1.2:
                h.timber(m1, m1.start[f], m1.start[f + 1], m1.y1 - .75 if n == 1 else y + high - .35, m1.y1 - .2 if n == 1 else y + high + .4)
    elif r.random() < .5:
        tile = tint(r, (165, 85, 60))
        for f in mid:
            m1.prof(m1.start[f], m1.start[f + 1], [(.0, m1.y1 - .45), (.45, m1.y1 - .5), (.45, m1.y1 - .42), (0, m1.y1 - .02)], 'trim', 'corrugated', tile)
    else:
        h.band(m1, mid, m1.y1 - .25, .12, .06)
    if r.random() < .3:      # a balcony that is only a rail
        f = max(mid, key=lambda f: m1.length[f])
        c = (m1.start[f] + m1.start[f + 1]) / 2
        h.rail(m1, c - 1.2, c + 1.2, y + .55, .9, .3)
    return [m0, m1]


def commercial(h, g):
    """Brick or concrete: piers, wide windows with many lights, shops or docks below, a painted wall sometimes."""
    r = h.r
    W, n, high, base = round(r_(r, 8, 16), 2), int(r.integers(0, 4)), r_(r, 3.5, 4.3), r_(r, 4.2, 5.4)
    mat = pick(r, ['brick', 'brick', 'concrete', 'stucco', 'tile'])
    col = tint(r, pick(r, BRICK)) if mat == 'brick' else h.body
    y = g + base + (1.2 if n == 0 else 0)
    k = max(2, round(W / r_(r, 3.2, 5)))
    m0 = Mass(line(W)[0], g, y)
    walls(h, m0, mat, col)
    o = m0.start[1]
    pier = r_(r, .3, .6)
    for i in range(k):
        a0, a1 = o + W * i / k + pier / 2 + .05, o + W * (i + 1) / k - pier / 2 - .05
        q = r.random()
        if q < .55:
            h.shop(m0, a0, a1, g, g + base - .3)
        elif q < .68:
            h.garage(m0, a0, a1, g, g + min(3.4, base - .9), pick(r, [.02, .2]))
        elif q < .78:
            h.roller(m0, a0, a1, g, g + base - 1)
        elif q < .9:
            hi = g + base - .4
            im = h.atlas.add(mural(r, a1 - a0, hi - g - .1))
            if im:
                m0.box(a0, a1, g + .1, hi, .004, .004, 'wall', 'image', col, im=im)
        else:
            h.door(m0, a0 + .2, min(a0 + 1.4, a1), g, g + 2.5, pick(r, [0, .02, .3]))
            if a1 - a0 > 2.6:
                h.window(m0, a0 + 1.8, a1 - .1, g + 1, g + 2.9, 'steel', case=0, hood='none')
        if i and r.random() < .7:
            m0.box(o + W * i / k - pier / 2, o + W * i / k + pier / 2, g, y - .3, 0, .08, 'trim', mat, col)
    out = [m0]
    if n == 0:
        m0.box(o, o + W, y - .25, y, 0, .06, 'trim', 'concrete', h.trim)
        if r.random() < .5:
            m0.poly([(o + W * .3, y - .25), (o + W * .35, y - 1), (o + W * .65, y - 1), (o + W * .7, y - .25)], 0, .05, 'trim', 'concrete', h.trim)
        return out
    h.band(m0, [1], y - .3, .3, .12)
    m1 = Mass(line(W)[0], y, y + n * high + .9)
    walls(h, m1, mat, col)
    h.case = pick(r, [0, 0, .1])
    h.hood, h.win, h.recess = 'none', pick(r, ['steel', 'steel', 'hung', 'case', 'trans']), r_(r, .1, .25)
    arch = r.random() < .3
    fake = r.random() < .3
    for i in range(n):
        for j in range(k):
            a0, a1 = o + W * j / k + pier / 2 + .2, o + W * (j + 1) / k - pier / 2 - .2
            q = y + i * high + .8
            c = 1 if h.win == 'steel' else max(1, round((a1 - a0) / 1.6))
            if fake and r.random() < .3:      # bays where the windows are paint
                back = np.array(col) ** (1 / 2.2) * 255
                im = h.atlas.add(mural(r, a1 - a0, high - 1.2, back if r.random() < .6 else None))
                if im:
                    m1.box(a0, a1, q, q + high - 1.2, .003, .003, 'wall', 'image', col, im=im)
                    continue
            for z in range(c):
                b0, b1 = a0 + (a1 - a0) * z / c + .05, a0 + (a1 - a0) * (z + 1) / c - .05
                h.window(m1, b0, b1, q, q + high - 1.5, arch=min((b1 - b0) / 2, .5) if arch else 0)
                if mat == 'brick' and not arch:
                    m1.box(b0 - .15, b1 + .15, q + high - 1.5, q + high - 1.25, 0, .02, 'trim', 'concrete', tint(r, (200, 190, 170)))
    if r.random() < .5:
        for j in range(1, k):
            m1.box(o + W * j / k - pier / 2, o + W * j / k + pier / 2, y, m1.y1 - .5, 0, .12, 'trim', mat, col)
    h.gap = 1.
    (h.cornice(m1, [1], m1.y1 - .7, .7, r_(r, .2, .6), r.random() < .4, r.random() < .6) if r.random() < .6 else h.band(m1, [1], m1.y1 - .25, .25, .08))
    if r.random() < .25 and n > 1:
        h.escape(m1, o + W / k + .3, o + W / k + 3.2, [y + i * high + .5 for i in range(n)])
    return out + [m1]


def infill(h, g):
    """Modern flats: flat panels in two or three colours, wide aluminium windows, box bays, glass balconies."""
    r = h.r
    W, n, high, base = round(r_(r, 7.5, 15), 2), int(r.integers(2, 5)), r_(r, 2.9, 3.2), r_(r, 3.4, 4.6)
    two = tint(r, pick(r, LOUD + [(190, 110, 50), (60, 62, 66), (150, 110, 75)]))
    h.sash = tint(r, pick(r, [(40, 42, 45), (170, 172, 175), (235, 235, 235)]), 3)
    h.case, h.hood, h.win, h.recess = 0, 'none', pick(r, ['slider', 'case', 'fixed', 'trans']), r_(r, .04, .12)
    y = g + base
    m0 = Mass(line(W)[0], g, y)
    walls(h, m0, pick(r, ['concrete', 'paint', 'tile', 'wood']), two if r.random() < .5 else h.body)
    o = m0.start[1]
    x = o + .3
    while x < o + W - 1.4:
        w = min(r_(r, 1.6, 4), o + W - .3 - x)
        q = r.random()
        if q < .3:
            h.garage(m0, x, x + w, g, g + 2.5, .1)
        elif q < .55:
            h.door(m0, x, x + min(w, 2), g, g + 2.7, pick(r, [0, .02, .7]), pick(r, ['glazed', 'plain', 'bars']))
        elif q < .85:
            h.shop(m0, x, x + w, g, y - .1)
        x += w + r_(r, .2, .7)
    bays, at = [], r_(r, 0.02, 1.2)
    while at + 2.6 < W:
        b = r_(r, 2.4, 3.8)
        if at + b > W:
            break
        bays.append((at, at + b, 'box', r_(r, .5, .9)))
        at += b + r_(r, .8, 2.6)
    ln, tag = line(W, bays if r.random() < .8 else [])
    m1 = Mass(ln, y, y + n * high + .4)
    walls(h, m1, pick(r, ['paint', 'stucco', 'wood']), h.body)
    for f, t in enumerate(tag):
        if t in ('front', 'cheek'):
            m1.wall(f, pick(r, ['paint', 'wood', 'metal']) if f < 2 else 'paint', two)
    tall = r_(r, 1.5, 2.3)
    for i in range(n):
        for f, t in enumerate(tag):
            a0, a1 = m1.start[f], m1.start[f + 1]
            yy = y + i * high
            if t == 'side' or a1 - a0 < .7:
                continue
            w = (a1 - a0) * r_(r, .5, .92)
            c = (a0 + a1) / 2
            lo = yy + .15 + (high - .3 - tall) * r.random()
            h.window(m1, c - w / 2, c + w / 2, lo, lo + tall, deep=.45 if t == 'cheek' else .8 if t == 'front' else 2.2, sill=False)
            if t == 'flat' and r.random() < .3 and a1 - a0 > 1.5:
                h.rail(m1, c - w / 2, c + w / 2, lo, 1.05, .12, .11)
            elif r.random() < .3 and t != 'cheek':
                m1.box(c - w / 2, c + w / 2, lo - .02, lo + .95, .05, .06, 'glass', 'glass', DARK)
                m1.box(c - w / 2, c + w / 2, lo + .95, lo + 1.0, .03, .08, 'metalwork', 'metal', h.sash)
    for f, t in enumerate(tag):
        if t in ('flat', 'front'):
            for i in range(1, n):      # panel joints
                m1.box(m1.start[f], m1.start[f + 1], y + i * high - .008, y + i * high + .008, 0, .002, 'wall', 'paint', tuple(.4 * c for c in (two if t == 'front' else h.body)))
    h.band(m1, [f for f, t in enumerate(tag) if t != 'side'], m1.y1 - .15, .15, .05, h.sash)
    return [m0, m1]


STYLES = {victorian: .25, edwardian: .27, stucco: .16, commercial: .18, infill: .14}


def front(r, atlas, g=0., style=None):
    h = House(r, atlas)
    f = style or list(STYLES)[int(r.choice(len(STYLES), p=list(STYLES.values())))]
    masses = f(h, g)
    for i, m in enumerate(masses):
        if i < 2:
            clutter(h, m, i == 0)
        m.close()
    for m in masses:
        m.style = f.__name__
        m.house = h
    return masses
