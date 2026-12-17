"""Carved and turned work of old fronts, as parts (front.py): columns, pediments, brackets, friezes, sunbursts, cornices, parapets.

Every function hangs its parts on one mass and takes the house (styles.py's `House`) for its colours. What stands off the wall is
`trim`, at its real depth, and so is the whole field a pattern is carved on, as the people who label real fronts have it; a flat frieze
with nothing on it stays `wall`. Pieces meant to be seen at 10 cm are 8 cm or
more across; smaller ones are there for the photograph and fall under the sampling rule like any other thin trim.
No pattern is taken from one building: each is drawn from its rule with random sizes."""
import numpy as np

SKY = (.75, .8, .85)


def pick(r, seq):
    return seq[int(r.integers(len(seq)))]


def disc(m, a, y, rad, d0, d1, col, n=14, **more):
    t = np.linspace(0, 2 * np.pi, n, endpoint=False)
    m.poly(np.c_[a + rad * np.cos(t), y + rad * np.sin(t)], d0, d1, 'trim', 'gloss', col, **more)


def column(h, m, a, y0, y1, wide=.2, d=0., col=None, kind=None):
    """A round or square post from a plinth to a capital, its back at `d`."""
    r, c = h.o, col or h.trim
    kind, s = kind or pick(r, ['round', 'round', 'square', 'turned']), wide / 2
    foot, head = min(.28, (y1 - y0) * .12), min(.26, (y1 - y0) * .1)
    m.box(a - s * 1.25, a + s * 1.25, y0, y0 + foot, d, d + wide * 1.25, 'trim', 'gloss', c)
    m.box(a - s * 1.1, a + s * 1.1, y1 - head, y1 - head * .6, d, d + wide * 1.1, 'trim', 'gloss', h.accent)
    m.box(a - s * 1.35, a + s * 1.35, y1 - head * .6, y1, d, d + wide * 1.35, 'trim', 'gloss', c)
    lo, hi = y0 + foot, y1 - head
    if kind == 'square':
        m.box(a - s * .85, a + s * .85, lo, hi, d, d + wide * .85, 'trim', 'gloss', c)
        if hi - lo > .6 and wide > .15:
            m.box(a - s * .4, a + s * .4, lo + .12, hi - .12, d, d + wide * .85 + .015, 'trim', 'gloss', h.accent)
    else:
        m.bar((a, lo, d + s), (a, hi, d + s), s * .85, 'trim', 'gloss', c)
        if kind == 'turned':
            for q in (.2, .5, .8):
                y = lo + (hi - lo) * q
                m.box(a - s * 1.1, a + s * 1.1, y - .04, y + .04, d, d + wide * 1.1, 'trim', 'gloss', h.accent)


def pilaster(h, m, a0, a1, y0, y1, out=.06, col=None):
    r, c, e = h.o, col or h.trim, min(.03, (a1 - a0) * .2)
    m.box(a0, a1, y0, y1, 0, out, 'trim', 'gloss', c)
    m.box(a0 - e, a1 + e, y0, y0 + .18, 0, out + .035, 'trim', 'gloss', c)
    m.box(a0 - e, a1 + e, y1 - .2, y1, 0, out + .05, 'trim', 'gloss', h.accent if h.rich > .5 else c)
    if a1 - a0 > .2 and y1 - y0 > .8:
        k = pick(r, ['flute', 'panel', 'disc', 'plain'])
        if k == 'flute':
            for q in (.25, .5, .75):
                a = a0 + (a1 - a0) * q
                m.box(a - .012, a + .012, y0 + .26, y1 - .28, 0, out + .012, 'trim', 'gloss', c)
        elif k == 'panel':
            h.ring(m, a0 + .04, a1 - .04, y0 + .26, y1 - .28, .025, 0, out + .02, 'trim', 'gloss', h.accent)
        elif k == 'disc':
            disc(m, (a0 + a1) / 2, (y0 + y1) / 2, (a1 - a0) * .36, 0, out + .03, h.accent)


def bracket(m, a, y, wide, high, deep, col, d=0.):
    """A scrolled bracket that holds up whatever is at height y."""
    t = np.linspace(0, 1, 7)
    m.prof(a, a + wide, [(d, y - high)] + [(d + deep * (.22 + .78 * q ** 1.6) + .05 * deep * np.sin(q * 9), y - high + high * .9 * q + .02 * high) for q in t] + [(d + deep, y), (d, y)], 'trim', 'gloss', col)


def dentils(h, m, a0, a1, y, high, out, col=None, pitch=None):
    pitch = pitch or h.o.uniform(.16, .26)
    n = max(1, int((a1 - a0 - .04) / pitch))
    for i in range(n):
        a = a0 + (a1 - a0) * (i + .5) / n
        m.box(a - pitch * .28, a + pitch * .28, y, y + high, 0, out, 'trim', 'gloss', col or h.trim)


def sunburst(h, m, a, y, rad, half=True, out=.03):
    """Rays from a low middle: in a gable, over a door, in a panel."""
    r, n = h.o, int(h.o.integers(5, 10))
    n = n if half else 2 * n
    span, inner = np.pi if half else 2 * np.pi, rad * r.uniform(.22, .36)
    for i in range(n):
        t0, t1 = span * (i + .1) / n, span * (i + .9) / n
        m.poly([(a + inner * np.cos(t0), y + inner * np.sin(t0)), (a + rad * np.cos(t0), y + rad * np.sin(t0)),
                (a + rad * 1.04 * np.cos((t0 + t1) / 2), y + rad * 1.04 * np.sin((t0 + t1) / 2)),
                (a + rad * np.cos(t1), y + rad * np.sin(t1)), (a + inner * np.cos(t1), y + inner * np.sin(t1))], 0, out, 'trim', 'gloss', h.accent if i % 2 else h.trim)
    t = np.linspace(0, span, 12, endpoint=half)
    m.poly(np.c_[a + inner * .85 * np.cos(t), y + inner * .85 * np.sin(t)], 0, out * 1.7, 'trim', 'gloss', h.accent)


def swag(h, m, a0, a1, y, drop, out=.04):
    """A carved garland between two knots."""
    n = max(5, int((a1 - a0) / .07))
    for i in range(n + 1):
        q = i / n
        a, b = a0 + (a1 - a0) * q, y - drop * 4 * q * (1 - q)
        disc(m, a, b, .03 + .035 * 4 * q * (1 - q), 0, out, h.accent, 7)
    for a in (a0, a1):
        disc(m, a, y, .065, 0, out * 1.5, h.trim, 8)
        m.box(a - .025, a + .025, y - drop * .9, y, 0, out, 'trim', 'gloss', h.accent)


FRIEZES = ['panels', 'discs', 'swags', 'flutes', 'scroll', 'cross', 'lattice', 'suns', 'leaves']


def frieze(h, m, a0, a1, y0, y1, kind=None):
    """A row of carved or applied work between two mouldings."""
    r, kind = h.o, kind or pick(h.o, FRIEZES)
    w, t, c = a1 - a0, y1 - y0, (y0 + y1) / 2
    if w < .3 or t < .14:
        return
    m.box(a0, a1, y0, y1, 0, .014, 'trim', 'gloss', h.ground)
    n = max(1, round(w / max(t * pick(r, [1, 1.5, 2.4]), .25)))
    q = min(t * .4, w / n * .4)
    for i in range(n):
        b0, b1 = a0 + w * i / n, a0 + w * (i + 1) / n
        a = (b0 + b1) / 2
        if kind == 'panels':
            h.ring(m, b0 + .04, b1 - .04, y0 + .03, y1 - .03, .04, 0, .035, 'trim', 'gloss', h.trim)
            if i % 2:
                disc(m, a, c, q * .5, 0, .04, h.accent)
        elif kind == 'discs':
            disc(m, a, c, q, 0, .03, h.trim)
            disc(m, a, c, q * .5, 0, .055, h.accent)
        elif kind == 'swags' and b1 - b0 > .35:
            swag(h, m, b0 + .06, b1 - .06, y1 - .07, t * .5)
        elif kind == 'flutes':
            for k in range(3):
                x = b0 + (b1 - b0) * (k + .5) / 3
                m.box(x - .025, x + .025, y0 + .03, y1 - .03, 0, .035, 'trim', 'gloss', h.trim)
        elif kind == 'scroll':
            s = np.linspace(0, 2.4 * np.pi, 13)
            x, y = a + (-1) ** i * q * (1 - s / 11) * np.cos(s), c + q * (1 - s / 11) * np.sin(s)
            for k in range(12):
                m.bar((x[k], y[k], .015), (x[k + 1], y[k + 1], .015), .022, 'trim', 'gloss', h.accent)
        elif kind == 'cross':       # four leaves round a middle
            for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                disc(m, a + dx * q * .52, c + dy * q * .52, q * .48, 0, .035, h.accent, 10)
            h.ring(m, a - q * 1.12, a + q * 1.12, c - q * 1.12, c + q * 1.12, .035, 0, .05, 'trim', 'gloss', h.trim)
        elif kind == 'lattice':
            for s in (-1, 1):
                m.bar((b0 + .02, c - s * t * .42, .012), (b1 - .02, c + s * t * .42, .012), .022, 'trim', 'gloss', h.trim)
        elif kind == 'suns':
            sunburst(h, m, a, y0 + .03, min(t * .85, (b1 - b0) * .46))
        elif kind == 'leaves':
            for s in (-1, 1):
                m.poly([(a, c - q), (a + s * q * .9, c + q * .2), (a + s * q * .7, c + q), (a + s * .015, c + q * .3)], 0, .035, 'trim', 'gloss', h.accent)


def pediment(h, m, a0, a1, y, kind=None, deep=.16, rise=None):
    """A head over a window or a door: a shelf with a triangle, an arc or a broken arc on it."""
    r, kind, w = h.o, kind or pick(h.o, ['triangle', 'triangle', 'arc', 'broken', 'crest']), a1 - a0
    rise, c = rise or w * r.uniform(.16, .3), (a0 + a1) / 2
    m.prof(a0, a1, [(0, y), (deep * .5, y + .02), (deep, y + .07), (deep, y + .12), (0, y + .13)], 'trim', 'gloss', h.trim)
    y += .13
    if kind == 'triangle':
        m.poly([(a0 + .03, y), (a1 - .03, y), (c, y + rise)], 0, deep * .35, 'trim', 'gloss', h.accent if h.rich > .6 else h.trim)
        for s, e in ((a0, 1), (a1, -1)):
            m.poly([(s, y), (s + e * .02, y + .09), (c, y + rise + .09), (c, y + rise)], 0, deep, 'trim', 'gloss', h.trim)
        if w > 1:
            sunburst(h, m, c, y + .01, rise * .62, out=deep * .35 + .03) if r.random() < .5 else disc(m, c, y + rise * .4, rise * .25, 0, deep * .35 + .035, h.trim)
    elif kind in ('arc', 'broken'):
        t = np.linspace(0, np.pi, 13)
        x, z = c + (w / 2) * np.cos(t), y + rise * np.sin(t)
        for i in range(12):
            if kind == 'broken' and 4 <= i <= 7:
                continue
            m.poly([(x[i], z[i]), (x[i + 1], z[i + 1]), (c + (x[i + 1] - c) * .88, y + (z[i + 1] - y) * .68), (c + (x[i] - c) * .88, y + (z[i] - y) * .68)], 0, deep, 'trim', 'gloss', h.trim)
        if kind == 'broken':
            disc(m, c, y + rise * .6, rise * .42, 0, deep * .8, h.accent)
        else:
            m.poly(np.c_[c + w * .43 * np.cos(t), y + rise * .66 * np.sin(t)], 0, deep * .3, 'trim', 'gloss', h.trim)
            sunburst(h, m, c, y, rise * .6, out=deep * .3 + .03)
    else:
        t = np.linspace(0, np.pi, 11)
        m.poly(np.r_[[[a0 + .05, y]], np.c_[c - w * .3 * np.cos(t), y + rise * (.35 + .65 * np.sin(t))], [[a1 - .05, y]]], 0, .05, 'trim', 'gloss', h.trim)
        disc(m, c, y + rise * .45, rise * .25, 0, .085, h.accent)


def hood(h, m, a0, a1, y, kind):
    """What stands over a window in place of a plain shelf."""
    b = min(.13, (a1 - a0) * .1)
    if kind == 'entab':       # brackets, a small frieze, a shelf
        frieze(h, m, a0 + b + .04, a1 - b - .04, y, y + .2, pick(h.o, ['discs', 'flutes', 'panels']))
        m.prof(a0 - .04, a1 + .04, [(0, y + .2), (.12, y + .22), (.2, y + .28), (.2, y + .34), (0, y + .36)], 'trim', 'gloss', h.trim)
        for a in (a0, a1 - b):
            bracket(m, a, y + .21, b, .42, .15, h.accent)
    elif kind == 'gable':
        pediment(h, m, a0, a1, y, 'triangle')
        for a in (a0, a1 - b):
            bracket(m, a, y, b, .3, .12, h.accent)
    else:
        pediment(h, m, a0, a1, y, {'segment': 'arc', 'crown': 'crest', 'broken': 'broken'}[kind], .14, min(.34, (a1 - a0) * .24))


def belt(h, m, faces, y, kind='plain', deep=.12):
    """A moulding that runs round the whole front between two floors, with or without teeth under it."""
    for f in faces:
        a0, a1 = m.start[f], m.start[f + 1]
        m.prof(a0, a1, [(0, y - .1), (deep * .35, y - .08), (deep * .5, y), (deep, y + .05), (deep, y + .11), (0, y + .14)], 'trim', 'gloss', h.trim)
        if a1 - a0 > .5 and kind == 'teeth':
            dentils(h, m, a0 + .04, a1 - .04, y - .19, .09, .05)
        elif a1 - a0 > .5 and kind == 'brackets':
            n = max(2, round((a1 - a0) / .7))
            for i in range(n):
                bracket(m, a0 + .05 + (a1 - a0 - .2) * i / (n - 1), y, .1, .24, deep * .9, h.accent)


def cornice(h, m, faces, y, high, deep, carved=True, ends=True):
    """The great cornice: a moulding, a frieze with work in it between brackets that stand alone or in pairs, teeth, and a crown that curves out."""
    r = h.o
    pair, gap, kind, w = r.random() < .4, r.uniform(.55, 1.3), pick(r, FRIEZES + ['panels', 'panels', None]), r.uniform(.1, .16)
    teeth, crown = r.random() < .6, y + high * .62
    for f in faces:
        a0, a1 = m.start[f], m.start[f + 1]
        m.prof(a0, a1, [(0, y - .02), (.05, y), (.07, y + .06), (.02, y + .09), (0, y + .09)], 'trim', 'gloss', h.trim)
        t = np.linspace(0, 1, 5)
        m.prof(a0, a1, [(0, crown), (deep * .62, crown + .01), (deep * .62, crown + high * .1)] + [(deep * (.66 + .34 * q), crown + high * (.12 + .18 * q - .045 * np.sin(2 * np.pi * q))) for q in t] +
               [(deep, y + high), (0, y + high)], 'trim', 'gloss', h.trim)
        if a1 - a0 < .4:
            continue
        n = max(2, round((a1 - a0) / gap) + 1)
        x = np.linspace(a0 + .04, a1 - .04 - w, n)
        for a in x:
            for b in ((a, a + w * 1.35) if pair and a1 - a0 > 1.2 and a + 2.4 * w < a1 else (a,)):
                bracket(m, b, crown + .005, w, high * r.uniform(.5, .56), deep * .55, h.accent)
        if carved and kind:
            for a, b in zip(x[:-1], x[1:]):
                frieze(h, m, a + w * (2.6 if pair else 1.3), b - .03, y + .1, crown - (.1 if teeth else .02), kind)
        if teeth:
            dentils(h, m, a0 + .03, a1 - .03, crown - .1, .1, .08)
    if ends:      # it stops in a block on a long bracket at either end of the front
        for f, s in ((faces[0], 0), (faces[-1], 1)):
            if m.length[f] > .6:
                a = m.start[f + s] - s * .26 + .02
                m.box(a, a + .22, crown - high * .15, y + high + .06, 0, deep * 1.04, 'trim', 'gloss', h.trim)
                bracket(m, a + .02, crown - high * .15, .18, high * .75, deep * .7, h.accent)


def balusters(h, m, a0, a1, y, high, d=0.):
    """A row of turned posts under a rail. Between them is an `opening`: the sky or what stands behind shows."""
    pitch = h.o.uniform(.2, .3)
    n = max(2, int((a1 - a0) / pitch))
    m.put('box', (a0, a1), (y, y + high), (d - .3, d - .3), 'opening', None, SKY)
    m.box(a0, a1, y, y + .1, d - .16, d + .04, 'trim', 'gloss', h.trim)
    m.box(a0, a1, y + high - .12, y + high, d - .18, d + .06, 'trim', 'gloss', h.trim)
    for i in range(n):
        a = a0 + (a1 - a0) * (i + .5) / n
        m.bar((a, y + .1, d - .06), (a, y + high - .12, d - .06), .05, 'trim', 'gloss', h.trim)
        m.box(a - .06, a + .06, y + high * .35, y + high * .5, d - .12, d, 'trim', 'gloss', h.trim)
    for a in (a0, a1 - .22):
        m.box(a, a + .22, y, y + high + .06, d - .2, d + .07, 'trim', 'gloss', h.trim)


def parapet(h, m, f, kind=None):
    """What stands above the roof on one face: steps, a curve, a low gable, teeth, balusters. The sky is its edge."""
    r, a0, a1, y = h.o, m.start[f], m.start[f + 1], m.y1
    w, c = a1 - a0, (a0 + a1) / 2
    kind, high = kind or pick(r, ['step', 'curve', 'gable', 'teeth', 'balusters']), r.uniform(.5, 1.2)
    mat, col = h.wall
    if w < 2:
        return
    if kind == 'balusters':
        return balusters(h, m, a0 + .02, a1 - .02, y, r.uniform(.6, .9))
    if kind == 'teeth':
        n = max(3, round(w / r.uniform(1, 1.8)))
        for i in range(n):
            b0, b1 = a0 + w * (i + .2) / n, a0 + w * (i + .8) / n
            m.box(b0, b1, y, y + high * .5, -.25, 0, 'wall', mat, col)
            m.box(b0 - .04, b1 + .04, y + high * .5, y + high * .5 + .1, -.29, .05, 'trim', 'gloss', h.trim)
        return
    if kind == 'step':
        q = r.uniform(.15, .3)
        p = [(a0, y), (a0, y + .25), (a0 + w * q, y + .25), (a0 + w * q, y + high), (a1 - w * q, y + high), (a1 - w * q, y + .25), (a1, y + .25), (a1, y)]
    elif kind == 'gable':
        p = [(a0, y), (a0, y + .2), (a0 + w * .2, y + .25), (c, y + high), (a1 - w * .2, y + .25), (a1, y + .2), (a1, y)]
    else:
        t = np.linspace(-1, 1, 17)
        p = [(a0, y)] + [(c + s * w / 2, y + .15 + high * (.5 + .5 * np.cos(np.pi * s)) ** .8 + .12 * (abs(s) > .95)) for s in t] + [(a1, y)]
    m.poly(p, -.25, 0, 'wall', mat, col)
    for (xa, ya), (xb, yb) in zip(p[1:-2], p[2:-1]):      # a coping along its top
        if abs(xa - xb) < 1e-6:
            continue
        m.poly([(xa, ya - .02), (xb, yb - .02), (xb, yb + .1), (xa, ya + .1)], -.3, .06, 'trim', 'gloss', h.trim)
    if high > .6 and kind != 'gable':
        frieze(h, m, c - .5, c + .5, y + .02, y + high * .8, pick(r, ['cross', 'discs', 'suns', 'scroll']))


def porch(h, m, a0, a1, y0, y1, deep):
    """Columns, a beam with work on it, and a roof or a railed balcony over a front door."""
    r, w = h.o, h.o.uniform(.16, .26)
    for a in (a0 + w * .7, a1 - w * .7):
        column(h, m, a, y0, y1, w, deep - w * 1.3)
        if deep > .5:
            pilaster(h, m, a - w / 2, a + w / 2, y0, y1, .05)
    y = y1 + r.uniform(.28, .45)
    m.box(a0, a1, y1, y, 0, deep, 'trim', 'gloss', h.trim)
    fr = pick(r, ['panels', 'swags', 'discs', 'flutes', 'leaves', None])
    if fr:
        mark = len(m.parts)
        frieze(h, m, a0 + .08, a1 - .08, y1 + .03, y - .03, fr)
        for p in m.parts[mark:]:      # the work is on the beam, not on the wall behind it
            p['d'] = tuple(np.asarray(p['d']) + deep)
    top = pick(r, ['triangle', 'arc', 'flat', 'rail', 'gable'])
    if top == 'rail':
        m.prof(a0 - .08, a1 + .08, [(0, y), (deep + .02, y), (deep + .12, y + .07), (deep + .12, y + .12), (0, y + .12)], 'trim', 'gloss', h.trim)
        n = max(3, int((a1 - a0) / .22))
        for i in range(n + 1):
            a = a0 + .06 + (a1 - a0 - .12) * i / n
            m.bar((a, y + .12, deep), (a, y + .6, deep), .05, 'trim', 'gloss', h.trim)
        m.box(a0, a1, y + .6, y + .7, deep - .06, deep + .06, 'trim', 'gloss', h.trim)
    elif top == 'flat':
        m.prof(a0 - .1, a1 + .1, [(0, y), (deep + .02, y), (deep + .16, y + .1), (deep + .16, y + .17), (0, y + .2)], 'trim', 'gloss', h.trim)
        dentils(h, m, a0, a1, y - .09, .09, deep + .05)
    else:
        pediment(h, m, a0 - .1, a1 + .1, y, 'arc' if top == 'arc' else 'triangle', deep + .12)
