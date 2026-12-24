"""Puts a scanned garment on the shared rig (#2498).

A scan stands as its pictures did: arms held out a little higher than the rig's, legs a little closer. Each limb of the garment is
carried from its own middle line to the body's, slice by slice, so folds keep their shape and a sleeve ends where the hand begins.
"""
import json
import numpy as np
from mesh import step, unit


def middle(p, along, stations, reach, at=None, near=None):
    """The middle of the points in a slab round each station along an axis: the box's centre, which a one-sided fold cannot pull."""
    out = []
    for s in stations:
        m = np.abs(along - s) < reach
        if near is not None:
            m &= near
        q = p[m]
        out.append((np.quantile(q, .01, axis=0) + np.quantile(q, .99, axis=0)) / 2 if len(q) > 12 else np.full(3, np.nan))
    out = np.array(out)
    ok = np.isfinite(out).all(1)
    return np.stack([np.interp(stations, stations[ok], out[ok, k]) for k in range(3)], 1)


def blur(c, rounds=6):
    for _ in range(rounds):
        c = np.vstack([c[:1], (c[:-2] + 2 * c[1:-1] + c[2:]) / 4, c[-1:]])
    return c


def along(c, s, x):
    return np.stack([np.interp(x, s, c[:, k]) for k in range(3)], 1)


def turned(a, b, d):
    """Turns each vector d the short way that takes a to b."""
    ax = np.cross(a, b)
    c = (a * b).sum(1, keepdims=True)
    return d * c + np.cross(ax, d) + ax * ((ax * d).sum(1, keepdims=True) / (1 + c))


class Fit:
    """scan -> body. `spec` is the part's entry in the person's file; `scale` the scale.json its views left."""

    def __init__(self, spec, scale, body, sample):
        self.spec, self.body = spec, body
        self.unit = scale['unit'] * spec['metres']  # a unit of the scan in metres; `metres` is what one mark is
        self.top = scale['first'] * spec['metres'] + spec.get('top', 0.0)  # height of the scan's middle
        p = self.placed(sample)
        self.kind = spec['kind']
        if self.kind == 'top':
            self.arms = {s: self.arm(p, s) for s in (1, -1)} if spec.get('sleeves', True) else {}
        if self.kind == 'bottom':
            self.legs = {s: self.leg(p, s) for s in (1, -1)}

    def placed(self, v):
        p = v.astype(float) * self.unit
        if self.spec['kind'] == 'shoe':
            t = np.radians(self.spec['toe_out'])
            c, s = np.cos(t), np.sin(t)
            p = np.c_[p[:, 0] * c - p[:, 1] * s, p[:, 0] * s + p[:, 1] * c, p[:, 2]]
            return p + self.spec['at']
        wide = self.spec.get('wide', 1.0)  # generated pictures of a garment alone come out slimmer or fuller than it is worn
        return p * [wide, wide, 1] + [0, self.spec.get('back', 0.0), self.top]

    def arm(self, p, side):
        """The sleeve's middle line, and the line of the rig's arm it belongs on."""
        J = {k: self.body.at['Left' + k] * [side, 1, 1] for k in ('Arm', 'ForeArm', 'Hand')}
        S = J['Arm']
        d = unit(np.array([side * .64, 0, -.77]))
        for _ in range(4):
            t = (p - S) @ d
            r = np.linalg.norm(p - S - t[:, None] * d, axis=1)
            near = (t > .10) & (r < .115) & (p[:, 0] * side > .1)
            end = np.quantile(t[near], .999)
            st = np.linspace(.14, end - .012, 14)
            c = middle(p, t, st, .012, near=near)
            far = c[-4:].mean(0) - S
            d = unit(far - [0, far[1] * .5, 0])
        st = np.r_[0, st]
        c = blur(np.vstack([S, c]))
        # The rig's arm from the shoulder over the elbow to a little past the wrist; a short sleeve stops where it stops.
        E, W = J['ForeArm'], J['Hand']
        upper, whole = np.linalg.norm(E - S), np.linalg.norm(E - S) + np.linalg.norm(W - E)
        goal = whole + self.spec['past_wrist'] if 'past_wrist' in self.spec else end
        u = st / end * goal
        q = blur(np.where((u < upper)[:, None], S + (E - S) * (u / upper)[:, None], E + (W - E) * ((u - upper) / (whole - upper))[:, None]), 2)
        tan = lambda a: unit(np.gradient(a, axis=0))
        return dict(S=S, d=d, st=st, c=c, q=q, a=tan(c), b=tan(q), end=end)

    def leg(self, p, side):
        z0 = p[:, 2].min()
        st = np.linspace(z0 + .012, .84, 26)
        mine = p[:, 0] * side > .004
        c = blur(middle(p, p[:, 2], st, .012, near=mine))
        B = self.body
        skin = B.v[B.used]
        legs = B.of('Leg', 'Foot', 'Hips', 'Spine')[B.used] > .5
        q = blur(middle(skin, skin[:, 2], st, .03, near=legs & (skin[:, 0] * side > .002)))
        return dict(st=st, off=q - c)

    def __call__(self, v):
        """Points on the body, and how much each is sleeve (0 for anything else)."""
        p = self.placed(v)
        share = np.zeros(len(p))
        if self.kind == 'top':
            for side, a in self.arms.items():
                t = (p - a['S']) @ a['d']
                r = np.linalg.norm(p - a['S'] - t[:, None] * a['d'], axis=1)
                w = step(t, .0, .17) * (1 - step(r, .115, .15)) * (p[:, 0] * side > .08)
                m = w > 0
                c, q, x, y = (along(a[k], a['st'], np.clip(t[m], 0, a['st'][-1])) for k in ('c', 'q', 'a', 'b'))
                x, y = unit(x), unit(y)
                over = np.maximum(t[m] - a['st'][-1], 0)[:, None]
                d = p[m] - c
                d -= x * ((d * x).sum(1, keepdims=True) - over)
                p[m] += w[m, None] * (q + turned(x, y, d) - p[m])
                share[m] = w[m]
        if self.kind == 'bottom':
            for side, l in self.legs.items():
                m = p[:, 0] * side > 0
                w = (1 - step(p[m, 2], .70, .92)) * step(np.abs(p[m, 0]), 0, .05 * step(p[m, 2], .60, .72) + 1e-4)
                p[m] += w[:, None] * along(l['off'], l['st'], p[m, 2]) * [1, 1, 0]
        return p, share


def load(folder, name, spec, body, sample):
    return Fit(spec, json.load(open(f'{folder}/views-{name}/scale.json')), body, sample)
