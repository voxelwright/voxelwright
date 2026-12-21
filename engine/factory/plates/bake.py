#!/usr/bin/env python3
"""Bakes the California plate lettering into one signed-distance atlas (#2326).

    uv venv /tmp/plates && uv pip install --python /tmp/plates/bin/python numpy scipy pillow shapely scikit-image fonttools brotli
    /tmp/plates/bin/python engine/factory/plates/bake.py            # writes engine/page/plate-atlas-data.ts
    /tmp/plates/bin/python engine/factory/plates/bake.py --proof p.png
    /tmp/plates/bin/python engine/factory/plates/bake.py --trace plate.jpg   # rewrites california-script.json

Everything is drawn in inches, x right and y down, because a California plate is 12 x 6 inches. The serial die is drawn
below as strokes, matched by eye to photographs of real plates; the state's name is the outline in california-script.json,
traced once from a public-domain photograph; the small print and the stickers use Overpass (OFL, engine/kit/fonts).
"""
import argparse, base64, io, json, math, sys, zlib
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw
from scipy.ndimage import distance_transform_edt, gaussian_filter, zoom
from shapely import affinity
from shapely.geometry import LineString, MultiPolygon, Polygon
from shapely.ops import unary_union

HERE = Path(__file__).resolve().parent
ENGINE = HERE.parent.parent
OUT = ENGINE / 'page' / 'plate-atlas-data.ts'
SCRIPT = HERE / 'california-script.json'

# Atlas layout in texels. engine/page/vehicle-plate-atlas.ts holds the same numbers and engine/test/license-plates.mjs compares them.
W, H, SPREAD = 1024, 400, 6
DIE = dict(x=0, y=0, w=56, h=112, cols=18, scale=56 / 1.5)
SANS = dict(x=0, y=224, w=28, h=40, cols=36, scale=34.0)
WORD = dict(x=0, y=264, w=480, h=128, scale=60.0)
SITE = dict(x=496, y=264, w=400, h=44, scale=60.0)
EXEMPT = dict(x=496, y=316, w=400, h=64, scale=60.0)
CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'

# ── The serial die ────────────────────────────────────────────────────────────────────────────────────────────────
S = 0.28            # stroke width
DW, DH = 0.93, 2.38  # the box the stroke's centre line fills; the inked glyph is one stroke larger


def bez(p0, p1, p2, p3, n=24):
    t = np.linspace(0, 1, n)[:, None]
    p0, p1, p2, p3 = map(np.array, (p0, p1, p2, p3))
    return [tuple(q) for q in (1 - t) ** 3 * p0 + 3 * (1 - t) ** 2 * t * p1 + 3 * (1 - t) * t ** 2 * p2 + t ** 3 * p3]


def arc(cx, cy, rx, ry, a0, a1, n=20):
    """Degrees, 0 to the right and 90 down (y grows downwards)."""
    return [(cx + rx * math.cos(math.radians(a)), cy + ry * math.sin(math.radians(a))) for a in np.linspace(a0, a1, n)]


def ring(x0, y0, x1, y1, r, ry=None):
    ry = ry or r
    p = arc(x1 - r, y0 + ry, r, ry, -90, 0) + arc(x1 - r, y1 - ry, r, ry, 0, 90) + arc(x0 + r, y1 - ry, r, ry, 90, 180) + arc(x0 + r, y0 + ry, r, ry, 180, 270)
    return p + [p[0]]


def die():
    w, h, m = DW, DH, DW / 2
    six = [bez((w - .03, 0), (.50, .50), (0, .98), (0, 1.62)), ring(0, 1.20, w, h, .43)]
    turn = lambda ps: [[(w - x, h - y) for x, y in p] for p in ps]
    hook = lambda y: arc(m, y, m, .46, 198, 360)  # the open top of 2 and 3
    g = {
        '0': [ring(0, 0, w, h, .45)],
        '1': [[(.56, 0), (.56, h)], [(.56, .04), (.24, .36)], [(.02, h), (w + .02, h)]],
        '2': [arc(m, .46, m, .46, 200, 360) + bez((w, .46), (w, 1.12), (0, 1.35), (0, 2.12)) + [(0, h), (w + .03, h)]],
        '3': [arc(m - .02, .46, m, .46, 205, 360) + [(w - .02, .72)] + bez((w - .02, .72), (w - .02, .98), (.82, 1.12), (.46, 1.15)),
              bez((.46, 1.15), (.82, 1.18), (w, 1.36), (w, 1.62)) + arc(m, h - .46, m, .46, 0, 155)],
        '4': [[(.42, 0), (.03, 1.92), (w + .06, 1.92)], [(.74, 1.40), (.74, h)]],
        '5': [[(w - .04, 0), (.05, 0), (.05, 1.02)] , bez((.05, 1.04), (.42, .72), (w, .82), (w, 1.40)) + arc(m, h - .46, m, .46, 0, 155)],
        '6': six,
        '7': [[(0, 0), (w, 0)] + bez((w, .02), (w, .62), (.46, 1.10), (.46, h))],
        '8': [ring(.03, 0, w - .03, 1.14, .40), ring(0, 1.14, w, h, .43)],
        '9': turn(six),
        'A': [[(.05, h), (.36, 0), (w - .36, 0), (w - .05, h)], [(.18, 1.62), (w - .18, 1.62)]],
        'B': [[(0, 0), (m, 0)] + arc(w - .44, .42, .42, .42, -90, 0) + arc(w - .44, .73, .42, .42, 0, 90) + [(0, 1.15)], [(0, 0), (0, h), (m, h)] + arc(w - .45, h - .44, .45, .44, 90, 0) + arc(w - .45, 1.59, .45, .44, 0, -90) + [(0, 1.15)]],
        'C': [arc(m, .46, m, .46, -8, -180) + arc(m, h - .46, m, .46, 180, 8)],
        'D': [[(0, 0), (.45, 0)] + arc(w - .45, .45, .45, .45, -90, 0) + arc(w - .45, h - .45, .45, .45, 0, 90) + [(0, h), (0, 0)]],
        'E': [[(w, 0), (0, 0), (0, h), (w, h)], [(0, 1.18), (.74, 1.18)]],
        'F': [[(w + .02, 0), (0, 0), (0, h)], [(0, 1.18), (.78, 1.18)]],
        'G': [arc(m, .46, m, .46, -8, -180) + arc(m, h - .46, m, .46, 180, 0) + [(w, 1.30), (.50, 1.30)]],
        'H': [[(0, 0), (0, h)], [(w, 0), (w, h)], [(0, 1.18), (w, 1.18)]],
        'I': [[(m, 0), (m, h)], [(.12, 0), (w - .12, 0)], [(.12, h), (w - .12, h)]],
        'J': [[(w - .02, 0), (w - .02, h - .46)] + arc(m - .01, h - .46, m - .01, .46, 0, 172)],
        'K': [[(0, 0), (0, h)], [(w - .02, 0), (.05, 1.36)], [(.34, .96), (w, h)]],
        'L': [[(.02, 0), (.02, h), (w, h)]],
        'M': [[(0, h), (0, 0), (.06, 0), (m, 1.36), (w - .06, 0), (w, 0), (w, h)]],
        'N': [[(0, h), (0, 0), (.05, 0), (w - .05, h), (w, h), (w, 0)]],
        'O': [ring(0, 0, w, h, .27)],
        'P': [[(0, h), (0, 0), (m, 0)] + arc(w - .43, .43, .43, .43, -90, 0) + arc(w - .43, .85, .43, .43, 0, 90) + [(0, 1.28)]],
        'Q': [ring(0, 0, w, h, .27), [(.50, 1.72), (w + .03, h + .06)]],
        'R': [[(0, h), (0, 0), (m, 0)] + arc(w - .43, .43, .43, .43, -90, 0) + arc(w - .43, .78, .43, .43, 0, 90) + [(0, 1.21)], [(.46, 1.21), (w, h)]],
        'S': [arc(m, .46, m, .46, -15, -180) + bez((0, .46), (0, 1.12), (w, 1.18), (w, h - .50)) + arc(m, h - .46, m, .46, 0, 165)],
        'T': [[(-.02, 0), (w + .02, 0)], [(m, 0), (m, h)]],
        'U': [[(0, 0), (0, h - .46)] + arc(m, h - .46, m, .46, 180, 0) + [(w, 0)]],
        'V': [[(0, 0), (.40, h), (w - .40, h), (w, 0)]],
        'W': [[(0, 0), (.13, h), (.18, h), (m, 1.02), (w - .18, h), (w - .13, h), (w, 0)]],
        'X': [[(.02, 0), (w - .02, h)], [(w - .02, 0), (.02, h)]],
        'Y': [[(0, 0), (m, 1.25), (w, 0)], [(m, 1.20), (m, h)]],
        'Z': [[(.02, 0), (w - .02, 0), (0, h), (w, h)]],
    }
    # A stroke that ends on the glyph's top or bottom line runs on past it and is cut flat there, as the die cuts it.
    def run_on(p):
        p = list(p)
        for end, inner in ((0, 1), (-1, -2)):
            (x, y), (ix, iy) = p[end], p[inner]
            if min(abs(y), abs(y - h)) < .01 and abs(y - iy) > .01:
                k = S * 1.5 / math.hypot(x - ix, y - iy)
                p[end] = (x + (x - ix) * k, y + (y - iy) * k)
        return p
    band = Polygon([(-1, -S / 2), (w + 1, -S / 2), (w + 1, h + S / 2), (-1, h + S / 2)])
    out = {}
    for c, strokes in g.items():
        ink = unary_union([LineString(run_on(p) if p[0] != p[-1] else p).buffer(S / 2, cap_style='flat', join_style='mitre', mitre_limit=1.6) for p in strokes])
        # The die's corners are eased: open, then close, by a small radius.
        out[c] = ink.intersection(band).buffer(-.045).buffer(.09).buffer(-.045)
    return out


# ── The small print ───────────────────────────────────────────────────────────────────────────────────────────────
def sans(text, height, stretch=1.0, weight=800, track=0.0):
    """Outlines of `text` with capitals `height` tall, its top-left corner at the origin."""
    from fontTools.pens.recordingPen import DecomposingRecordingPen
    from fontTools.ttLib import TTFont
    from fontTools.varLib.instancer import instantiateVariableFont
    if not hasattr(sans, 'font'):
        f = TTFont(ENGINE / 'kit/fonts/overpass/overpass-latin-wght-normal.woff2')
        sans.font = instantiateVariableFont(f, {'wght': weight})
    font, glyphs, cmap = sans.font, sans.font.getGlyphSet(), sans.font.getBestCmap()
    cap = font['OS/2'].sCapHeight
    k, x, polys = height / cap, 0.0, []
    for ch in text:
        name = cmap[ord(ch)]
        pen = DecomposingRecordingPen(glyphs)
        glyphs[name].draw(pen)
        contours, cur = [], []
        for op, a in pen.value:
            if op == 'moveTo': cur = [a[0]]
            elif op == 'lineTo': cur.append(a[0])
            elif op == 'curveTo': cur += bez(cur[-1], *a, n=10)[1:]
            elif op == 'qCurveTo':
                pts = list(a)
                for i in range(len(pts) - 1):
                    c, e = pts[i], pts[i + 1] if i == len(pts) - 2 else ((pts[i][0] + pts[i + 1][0]) / 2, (pts[i][1] + pts[i + 1][1]) / 2)
                    s = cur[-1]
                    cur += [((1 - t) ** 2 * s[0] + 2 * (1 - t) * t * c[0] + t * t * e[0], (1 - t) ** 2 * s[1] + 2 * (1 - t) * t * c[1] + t * t * e[1]) for t in np.linspace(.125, 1, 8)]
            elif op in ('closePath', 'endPath') and len(cur) > 2: contours.append(cur)
        shape = Polygon()
        for c in contours: shape = shape.symmetric_difference(Polygon(c).buffer(0))
        polys.append(affinity.translate(affinity.scale(shape, k * stretch, -k, origin=(0, 0)), x, height))
        x += (glyphs[name].width * k + track) * stretch
    return unary_union(polys)


# ── The state's name ──────────────────────────────────────────────────────────────────────────────────────────────
def trace(photo):
    """Traces the red lettering of a straight-on plate photograph and writes it, in inches, to california-script.json."""
    from skimage.measure import approximate_polygon, find_contours
    im = np.asarray(Image.open(photo).convert('RGB')).astype(float)
    red = im[..., 0] - (im[..., 1] + im[..., 2]) / 2
    top = red[: int(im.shape[0] * .37)]
    k = 6
    big = gaussian_filter(zoom(top, k, order=3), k * .55)
    cs = [c for c in find_contours(big, .5 * np.percentile(big[big > 60], 60)) if len(c) > 60]
    polys = sorted((Polygon(approximate_polygon(c, .8)[:, ::-1]).buffer(0) for c in cs), key=lambda p: -p.area)
    polys = [p for p in polys if p.area > polys[0].area * .002]
    ink = Polygon()
    for p in polys: ink = ink.symmetric_difference(p)
    x0, y0, x1, y1 = ink.bounds
    # On the plate the word runs from 2.61 to 9.73 inches; 7.12 inches wide.
    s = 7.12 / (x1 - x0)
    ink = affinity.scale(affinity.translate(ink, -x0, -y0), s, s, origin=(0, 0))
    ink = ink.buffer(.012).buffer(-.024).buffer(.012).simplify(.004)
    parts = ink.geoms if isinstance(ink, MultiPolygon) else [ink]
    rings = [[[round(x, 3), round(y, 3)] for x, y in r.coords[:-1]] for p in parts for r in (p.exterior, *p.interiors)]
    SCRIPT.write_text(json.dumps({'note': "Outline of the word on California's plate in inches, traced by bake.py --trace from Wikimedia Commons 2009_Californian_license_plate.jpg (public domain). Even-odd rings.", 'rings': rings}, separators=(',', ':')) + '\n')
    print(f'{SCRIPT.name}: {len(rings)} rings, {sum(map(len, rings))} points, {ink.bounds[2]:.2f} x {ink.bounds[3]:.2f} in')


def script():
    ink = Polygon()
    for r in json.loads(SCRIPT.read_text())['rings']: ink = ink.symmetric_difference(Polygon(r).buffer(0))
    return ink


# ── Distance fields ───────────────────────────────────────────────────────────────────────────────────────────────
def field(shape, cell, over=8):
    """Signed distance in texels of a shape given in inches with its middle at the cell's middle: 127.5 on the edge, higher inside."""
    w, h, k = cell['w'], cell['h'], cell['scale'] * over
    im = Image.new('L', (w * over, h * over), 0)
    d = ImageDraw.Draw(im)
    for p in (shape.geoms if hasattr(shape, 'geoms') else [shape]):
        if p.is_empty: continue
        pt = lambda ring: [(x * k + w * over / 2, y * k + h * over / 2) for x, y in ring.coords]
        d.polygon(pt(p.exterior), fill=255)
        for r in p.interiors: d.polygon(pt(r), fill=0)
    a = np.asarray(im) > 127
    sd = (distance_transform_edt(a) - distance_transform_edt(~a)) / over
    sd = sd.reshape(h, over, w, over).mean((1, 3))
    return np.clip(np.round(127.5 + sd * 127.5 / SPREAD), 0, 255).astype(np.uint8)


def centred(shape, box=None):
    x0, y0, x1, y1 = box or shape.bounds
    return affinity.translate(shape, -(x0 + x1) / 2, -(y0 + y1) / 2)


def atlas():
    a = np.zeros((H, W), np.uint8)
    put = lambda cell, i, f: a.__setitem__((slice(cell['y'] + (i // cell.get('cols', 1)) * cell['h'], cell['y'] + (i // cell.get('cols', 1) + 1) * cell['h']), slice(cell['x'] + (i % cell.get('cols', 1)) * cell['w'], cell['x'] + (i % cell.get('cols', 1) + 1) * cell['w'])), f)
    glyphs = die()
    for i, c in enumerate(CHARS):
        put(DIE, i, field(centred(glyphs[c], (0, 0, DW, DH)), DIE))
        g = sans(c, .72)
        x0, _, x1, _ = g.bounds
        put(SANS, i, field(centred(g, (x0, 0, x1, .72)), SANS))
    put(WORD, 0, field(centred(script()), WORD))
    put(SITE, 0, field(centred(sans('dmv.ca.gov', .40, stretch=1.62, track=.035)), SITE))
    put(EXEMPT, 0, field(centred(sans('CA EXEMPT', .62, stretch=1.18, track=.05)), EXEMPT))
    return a


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--trace', metavar='PHOTO')
    ap.add_argument('--proof', metavar='PNG')
    o = ap.parse_args()
    if o.trace: return trace(o.trace)
    a = atlas()
    if o.proof: return Image.fromarray(a).save(o.proof)
    # Rows are stored as differences from the row above, which deflates to half the size; the page undoes it.
    diff = np.vstack([a[:1], a[1:] - a[:-1]]).tobytes()
    data = base64.b64encode(zlib.compress(diff, 9)).decode()
    OUT.write_text(f"""// Written by engine/factory/plates/bake.py: do not edit. The California plate lettering as a {W} x {H} signed-distance atlas,
// row differences, zlib, base64 (#2326). Loaded lazily by vehicle-plate-atlas.ts. Overpass is OFL (engine/kit/fonts).
export const PLATE_ATLAS_DATA = '{data}'
""")
    print(f'{OUT.relative_to(ENGINE.parent)}: {len(data) / 1024:.0f} KiB of base64')


if __name__ == '__main__':
    sys.exit(main())
