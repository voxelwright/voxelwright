"""Generate the Caliber Hawk Patrol artwork with FontTools, Liberation Sans and rsvg-convert.

Run python3 graphics.py OUT before patrol.py, using the same OUT directory.
"""

import sys
from math import *
from pathlib import Path
import subprocess, random
from fontTools.ttLib import TTFont
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.boundsPen import BoundsPen

if len(sys.argv) != 2:
    raise SystemExit("Usage: python3 graphics.py OUT")
OUT = Path(sys.argv[-1]).expanduser().resolve()
OUT.mkdir(parents=True, exist_ok=True)
bold = "Liberation Sans:style=Bold"
reg = "Liberation Sans:style=Regular"


def write(name, w, h, bg, paths, res):
    svg = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}"><rect width="100%" height="100%" fill="{bg}"/>{paths}</svg>'
    subprocess.run(
        ["rsvg-convert", "-w", str(res), "-o", str(OUT / (name + ".png"))], input=svg.encode(), check=True
    )


fonts = {}


def text(s, x, y, w, h, col, face=bold, tracking=0):
    if face not in fonts:
        fonts[face] = TTFont(subprocess.check_output(["fc-match", "-f", "%{file}", face], text=True))
        if fonts[face]["name"].getBestFamilyName() != "Liberation Sans":
            raise RuntimeError("Install the Liberation Sans fonts to reproduce the patrol decals")
    font = fonts[face]
    g = font.getGlyphSet()
    ct = font.getBestCmap()
    d = ""
    a = 0
    bounds = []
    for c in s:
        glyph = g[ct[ord(c)]]
        pen = SVGPathPen(g)
        glyph.draw(pen)
        b = BoundsPen(g)
        glyph.draw(b)
        if b.bounds:
            x1, y1, x2, y2 = b.bounds
            bounds.extend([(x1 + a, y1), (x2 + a, y2)])
            d += f'<path transform="translate({a},0)" d="{pen.getCommands()}"/>'
        a += glyph.width + tracking
    xx, yy = zip(*bounds)
    return f'<g fill="{col}" transform="translate({x},{y}) scale({w / (max(xx) - min(xx))},{-h / (max(yy) - min(yy))}) translate({-(min(xx) + max(xx)) / 2},{-(min(yy) + max(yy)) / 2})">{d}</g>'


def poly(pts, c, s="none", w=1):
    return (
        '<polygon points="'
        + " ".join("%g,%g" % p for p in pts)
        + f'" fill="{c}" stroke="{s}" stroke-width="{w}"/>'
    )


def path(d, c, w=1, f="none"):
    return f'<path d="{d}" stroke="{c}" stroke-width="{w}" fill="{f}"/>'


def disc(x, y, r, c, s="none", w=1):
    return f'<circle cx="{x}" cy="{y}" r="{r}" fill="{c}" stroke="{s}" stroke-width="{w}"/>'


def rect(x, y, w, h, c, r=0):
    return f'<rect rx="{r}" x="{x}" y="{y}" width="{w}" height="{h}" fill="{c}"/>'


navy = "#172337"
gold = "#e5ad56"
sun = "#ffda8b"
dark = "#78431a"
ink = "#172034"
white = "#e6e8ec"
obs = "#131619"


def at(i, r):
    return (r * sin(pi * i / 7), -r * cos(pi * i / 7))


star = [at(i, 148 if i % 2 == 0 else 94) for i in range(14)]
badge = poly(star, gold, navy, 4) + poly([at(i, 140 if i % 2 == 0 else 89) for i in range(14)], "#e7af53", dark, 2)
for i in range(0, 14, 2):
    badge += poly([at(i, 138), at(i + 1, 88), at(i, 92)], "#b57534") + poly(
        [at(i, 138), at(i - 1, 88), at(i, 92)], "#f7d28e"
    )
    badge += poly([at(i, 127), at(i - 0.28, 95), at(i, 94)], "#ffebc1")
    badge += disc(*at(i, 148), 7.1, gold, navy, 2.4) + disc(*at(i, 148), 4.2, sun, dark, 1)
badge += (
    disc(0, 0, 92, navy, dark, 2)
    + disc(0, 0, 88, navy, sun, 3)
    + disc(0, 0, 67, "#245788", gold, 5)
    + disc(0, 0, 63, "none", sun, 1)
)
legend = "CITY OF SAN FRANCISCO"
for i, c in enumerate(legend):
    if c != " ":
        badge += (
            f'<g transform="rotate({-79 + i * 158 / (len(legend) - 1)})">'
            + text(c, 0, -77, 3.2 if c == "I" else 7.4, 9.5, "#fff1cd")
            + "</g>"
        )
badge += disc(0, 77, 4.6, gold)
badge += path("M-56 11H56M-54 14H54", gold, 3.3)
for t in [-1, 1]:
    for x in [22, 31]:
        badge += rect(x * t - 2, -38, 4, 57, gold)
    for y in [-32, -18, -4, 6]:
        badge += rect(t * 26.5 - 4.5, y, 9, 2.4, sun)
badge += path("M-58 -2Q-42 -31 -30 -34Q0 -1 30 -34Q42 -31 58 -2", sun, 2)
for x in [-53, -46, -39, -16, -8, 0, 8, 16, 39, 46, 53]:
    badge += path(
        f"M{x} {(-17 - 16 * (x / 30) ** 2 if abs(x) < 20 else -33 + (abs(x) - 30) ** 1.44 / 4.5)}V10", gold, 1.15
    )
badge += text("POLICE", 0, 32, 68, 14, "#ffedc1", tracking=50)
for sign in [1, -1]:
    # millimetres, +X nose, left flank viewed from +Y
    art = f'<g transform="translate({800 - sign * 403},426)">{badge}</g>' + text(
        "POLICE", 800 + sign * 133, 430, 687, 151, ink, tracking=15
    )
    write("Door" + ("L" if sign == 1 else "R"), 1600, 850, white, art, 4096)
write("Aerial", 1160, 1160, white, text("247", 580, 540, 764, 334, ink, tracking=36), 2048)
# wrap on both shoulders, projected around unit code (z 899)
write(
    "Unit",
    660,
    320,
    obs,
    text("247", 330, 113, 266, 112, "#f8f9fc", tracking=42)
    + text("EMERGENCY 911", 330, 223, 482, 41, "#f8f9fc", tracking=15),
    2048,
)
write("Exempt", 348, 174, white, text("CA EXEMPT", 174, 85, 288, 35, "#101418", reg, 40), 1024)
# Dispatch display. Drawn grid, district shading and route overlays.
random.seed(247)
a = '<defs><clipPath id="map"><rect x="270" y="18" width="988" height="592" rx="6"/></clipPath></defs><g clip-path="url(#map)">'
a += rect(257, 0, 1012, 684, "#193044")
for angle, x, y, w, h in [(-13, 588, 130, 980, 1200), (29, 1090, 388, 531, 882), (16, 606, 520, 724, 305)]:
    layer = rect(-w / 2, -h / 2, w, h, "#182c3b")
    for u in range(-w // 2, w // 2 - 25, 29):
        for v in range(-h // 2, h // 2 - 41, 45):
            layer += rect(
                u + 2,
                v + 2,
                25,
                41,
                random.choice(
                    ["#203a4f", "#223548", "#243848", "#2a4355", "#263d50", "#1f4052", "#304959", "#284f51"]
                ),
                2,
            )
    for u in range(-w // 2, w // 2, 87):
        layer += path(f"M{u} {-h / 2}v{h}", "#42607a", 2)
    for v in range(-h // 2, h // 2, 135):
        layer += path(f"M{-w / 2} {v}h{w}", "#506d89", 2)
    a += f'<g transform="translate({x} {y}) rotate({angle})">{layer}</g>'
a += poly(
    [
        (1260, 260),
        (1183, 289),
        (1132, 302),
        (1092, 356),
        (1134, 383),
        (1099, 443),
        (1026, 477),
        (997, 555),
        (926, 614),
        (1260, 615),
    ],
    "#174b69",
    "#38607b",
    4,
)
for d in [
    "M920 614Q990 580 1018 479T989 300L930 258L842 40",
    "M267 515L758 410L1054 580",
    "M540 20L635 381L549 618",
    "M270 342L738 225L906 83L1106 28",
    "M747 10L780 172L749 222L838 579",
    "M375 610L912 36",
    "M1180 0L870 606",
]:
    a += path(d, "#132435", 9) + path(d, "#7898a8", 3.7)
a += path("M396 66L474 380L696 337L779 313L856 357L972 152L1107 220", "#031929", 14) + path(
    "M396 66L474 380L696 337L779 313L856 357L972 152L1107 220", "#66bff3", 7
)
for x, y in [(474, 380), (696, 337), (972, 152), (1107, 220)]:
    a += disc(x, y, 8, "#edfbff", "#207bba", 3)
for x, y, d in [
    (573, 156, "NORTH BEACH"),
    (826, 464, "MARKET"),
    (1003, 89, "EMBARCADERO"),
    (405, 477, "CIVIC CENTER"),
    (603, 577, "MISSION"),
]:
    a += text(d, x, y, len(d) * 7.5, 10, "#b1c6d3", tracking=90)
a += disc(779, 313, 39, "#102438", "#faffff", 4) + poly(
    [(750, 321), (800, 286), (789, 343), (776, 320)], "#f2fafb"
)
a += "</g>" + text("UNIT 247", 133, 49, 191, 42, "#ebf5ff", tracking=40) + rect(36, 94, 194, 8, "#39a8dc")
for i, l in enumerate(["Dispatch", "Incidents", "Messages", "Map", "Search", "Records", "Settings"]):
    y = i * 72 + 139
    a += (
        rect(22, y, 221, 62, "#134e75" if i == 3 else "#182736", 5)
        + disc(48, y + 31, 10, "none", "#a1b4c8", 2.5)
        + path(f"M42 {y + 31}h12m-6 -6v12", "#d4e0ed", 2)
        + text(l, 119, y + 31, 11 * len(l), 16, "#dde9f5", reg)
    )
for i, l in enumerate(["AVAILABLE", "ON SCENE", "EN ROUTE", "CLEAR", "ASSIST"]):
    x = 270 + i * 199
    a += (
        rect(x, 623, 190, 75, "#1d3449", 6)
        + rect(x + 50, 678, 90, 3, "#48b7ef")
        + text(l, x + 95, 652, 10.7 * len(l), 14, "#b9d5e8")
    )
write("Dispatch", 1280, 720, "#09141e", a, 1536)
# Key legends on a shared atlas
keys = (
    ["ESC"]
    + ["F" + str(i) for i in range(1, 13)]
    + ["DEL", "INS", "END", "`", "1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "-", "=", "BACK", "TAB"]
    + list("QWERTYUIOP[]")
    + ["CAPS"]
    + list("ASDFGHJKL;'")
    + ["ENTER", "SHIFT"]
    + list("ZXCVBNM,./")
    + ["SHIFT", "CTRL", "Fn", "ALT", "", "ALT", "<", "^", "v", ">"]
)
a = ""
for i, k in enumerate(keys):
    if k:
        a += text(
            k,
            64 + (i % 16) * 128,
            64 + (i // 16) * 128,
            min(100, 33 * len(k)),
            45 if len(k) < 2 else 30,
            "#eef3fb",
            reg,
        )
write("Keys", 2048, 640, "#22242a", a, 2048)
