"""A scanned garment or shoe -> a part of the game's person: a light mesh on the rig, its UVs, its maps and its weights (#2498).

    python garment.py PERSON.json OUT_DIR NAME [NAME ...]

PERSON.json names the shared body, the scans, and an entry for each part: how it stands on the rig (fit.py), its colours, how many
triangles it may have and how big its maps are. Writes OUT_DIR/NAME.npz and NAME_{base,normal,orm}.png.

A garment's colours are named, not painted: every texel belongs to one of the part's `palette` entries, and the picture gives only the
small light and dark in it. So edges between panels are as sharp as the map, and another colourway is another palette.
"""
import os
import sys
import time
import cv2
import numpy as np
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree
import fit
from bake import Pictures, Surface, dense_normals, faced
from mesh import (Body, Caster, Texels, bleed, compact, linear, neighbours, open_sky, person, pieces, reduce, save, skin, smooth, split, srgb, step,
                  turned_to, unit, unwrap, vnormals)


def log(*a):
    print(f'[{time.perf_counter():.0f}s]', *a, flush=True)


class Garment(Surface):
    """A scan fitted on the body, with what is needed to bake from it."""

    def __init__(self, who, name, spec, body):
        d = np.load(f"{who['scans']}/{spec.get('scan', name)}.npz")
        self.scan, self.f, self.c = d['v'], d['f'], d['c'].astype(np.float32) / 255
        self.fit = fit.load(who['scans'], spec.get('scan', name), spec, body, self.scan[::40])
        self.v, self.sleeve = self.fit(self.scan)
        self.v = self.v.astype(np.float32)

    def face(self, v, n):
        """Its normals, now that the skin round it says which side is out."""
        faced(self.v, self.f, v, n)
        self.flat = dense_normals(self.scan, self.f)
        super().__init__(self.v, self.f)


def light(D, spec, worn=None):
    """The mesh the game draws: an even skin over the scan, without what nobody can see, in as few triangles as asked."""
    voxel, gap = spec.get('voxel', .002), spec.get('gap', .0022)
    v, f = skin(D.v, voxel, gap)
    log('even skin', len(f), 'triangles')
    v, f = reduce(v, f, min(len(f), 600_000))
    n = vnormals(v, f)
    mid = v[f].mean(1)
    fn = unit(np.cross(v[f[:, 1]] - v[f[:, 0]], v[f[:, 2]] - v[f[:, 0]]))
    own = Caster(v, f)
    if worn is not None:
        # A lining faces what wears it, or, where it hangs loose round an ankle, only itself; the outside, even under an arm, has some sky.
        out = (1 - turned_to(mid, fn, own, worn)) * step(open_sky(mid, fn, [own], rays=70, lift=1e-3), .01, .05)
    else:
        out = open_sky(mid, fn, [own], rays=140, lift=1e-3)
    at = np.zeros(len(v))
    np.add.at(at, f.ravel(), np.repeat(out, 3))
    at = smooth((at / np.maximum(np.bincount(f.ravel(), minlength=len(v)), 1))[:, None], f, 4)[:, 0]
    seen = at[f].mean(1) > spec.get('seen', .34 if worn is None else .80)
    if 'within' in spec:  # worn under another: its sleeves are left out
        k = np.abs(mid[:, 0]) < spec['within']
        f, seen = f[k], seen[k]
    area = np.linalg.norm(np.cross(v[f[:, 1]] - v[f[:, 0]], v[f[:, 2]] - v[f[:, 0]]), axis=1) / 2
    for kind in (True, False):  # specks of the one in the other: first the lit ones inside, then the creases outside
        some = np.nonzero(seen == kind)[0]
        _, p = np.unique(pieces(f[some], len(v)), return_inverse=True)
        seen[some[np.bincount(p, area[some])[p] < spec.get('crease', .004)]] = not kind
    on = np.zeros(len(v))
    on[f[seen]] = 1
    lit = on
    A = neighbours(f, len(v))
    for _ in range(int(spec.get('hem', .016) / np.sqrt(area.mean() * 2))):  # some lining inside every opening
        on = ((A @ on + on) > 0).astype(float)
    f = f[(on[f] > 0).all(1)]
    p = pieces(f, len(v))
    big = np.bincount(p)
    f = f[big[p] > .004 * len(f)]
    v, f, lit = compact(v, f, lit)
    n = vnormals(v, f)
    D.face(v[lit > 0], n[lit > 0])
    # The outside goes back onto the sheet itself; what is left of the lining stays off it, so a hem has two sides.
    v = smooth(v - n * gap * smooth(lit[:, None], f, 2), f, 2, .4)
    log('seen from outside', len(f), 'on', len(v))
    v, f = reduce(v, f, spec['triangles'])
    e = np.linalg.norm(np.cross(v[f[:, 1]] - v[f[:, 0]], v[f[:, 2]] - v[f[:, 0]]), axis=1)
    v, f = compact(v, f[e > 1e-10])
    log('light mesh', len(f))
    return v, f


def classes(D, hit, name, spec, tx):
    """Which entry of the palette each texel is, from the colours of the scan, with the specks taken out."""
    names = list(spec['palette'])
    if len(names) == 1:
        return names, np.zeros(len(tx.at), int)
    rgb = D.carry(D.c[:, :3], hit)
    key = np.float32([spec['palette'][k].get('scan', spec['palette'][k]['colour']) for k in names]) / 255
    hue = lambda c: np.c_[(c - c.mean(1, keepdims=True)) / (c.max(1, keepdims=True) + .06) * 1.2, c.mean(1, keepdims=True) * .8]
    d = np.linalg.norm(hue(rgb)[:, None] - hue(key)[None], axis=2)
    votes = tx.picture(np.exp(-(d / .12) ** 2) + 1e-6)
    votes = cv2.GaussianBlur(votes, (0, 0), 2.2)
    cls = votes.reshape(-1, len(names))[tx.at].argmax(1)
    # All the rest is settled on the cloth itself, since a seam is often the edge of a piece of the sheet too.
    # Along a seam a picture mixes two dyes into a third. A thread of a colour between two others is no panel, so the panels close over it.
    some = np.random.default_rng(7).permutation(len(tx.at))[:400_000]
    at, own = np.c_[tx.p[some], tx.n[some] * .01], cls[some]
    tree = cKDTree(at)
    area = np.linalg.norm(np.cross(tx.v[tx.f[:, 1]] - tx.v[tx.f[:, 0]], tx.v[tx.f[:, 2]] - tx.v[tx.f[:, 0]]), axis=1).sum() / 2
    near = tree.query(at, k=int(np.clip(np.pi * spec.get('thread', .0035) ** 2 / (area / len(some)), 6, 64)), workers=-1)[1]
    core = (own[near] == own[:, None]).all(1)
    kept = core | ((own[near] == own[:, None]) & core[near]).any(1)
    own = np.where(kept, own, own[kept][cKDTree(at[kept]).query(at, workers=-1)[1]])
    # Nor is a patch smaller than a hand's palm: a shadow under an arm looks like the dark knit.
    a, b = np.repeat(np.arange(len(at)), 7), near[:, 1:8].ravel()
    k = own[a] == own[b]
    patch = connected_components(csr_matrix((np.ones(k.sum()), (a[k], b[k])), (len(at), len(at))), False)[1]
    small = np.bincount(patch)[patch] * area / len(at) < spec.get('patch', .0025)
    own = np.where(small, own[~small][cKDTree(at[~small]).query(at, workers=-1)[1]], own)
    log('threads and patches of a third colour closed:', round(100 * float((~kept | small).mean()), 2), '%')
    # The samples only say where a thread or a patch went. Every other texel stays what the picture made it: an edge drawn
    # again from scattered samples is torn, and the picture's own is straight.
    good = own == cls[some]
    d, near = cKDTree(at[good]).query(np.c_[tx.p, tx.n * .01], k=12, workers=-1)
    share = np.exp(-.5 * (d / (1.5 * np.sqrt(area / len(some)))) ** 2)[..., None] * np.eye(len(names), dtype=np.float32)[own[good][near]]
    share = share.sum(1) / np.maximum(share.sum((1, 2)), 1e-9)[:, None]
    cls = np.where(share[np.arange(len(cls)), cls] > .05, cls, share.argmax(1))
    off = wander(tx, cls)
    log('seams stray', round(off * 1000, 2), 'mm from a straight line, over a centimetre')
    if off > spec.get('seam', 1):
        raise SystemExit(f"the seams of {name} look torn: they stray {off * 1000:.2f} mm from a straight line over a centimetre (at most {spec['seam'] * 1000:.2f})")
    return names, cls


def wander(tx, cls, reach=.01):
    """How far the edges between two dyes stray from the straight line through a centimetre of them: metres, the middle one of 4,000 places."""
    rng = np.random.default_rng(1)
    pick = rng.permutation(len(cls))[:600_000]
    d, near = cKDTree(np.c_[tx.p, tx.n * .01]).query(np.c_[tx.p, tx.n * .01][pick], k=7, workers=-1)
    other = (cls[near] != cls[pick][:, None]) & (d < 2.5 * np.median(d[:, 1]))
    e = other.any(1)
    q, n = (tx.p[pick[e]] + tx.p[near[e][np.arange(e.sum()), other[e].argmax(1)]]) / 2, tx.n[pick[e]]
    at, out = rng.permutation(len(q))[:4000], []
    for i, js in zip(at, cKDTree(q).query_ball_point(q[at], reach)):
        js = np.array(js)
        js = js[n[js] @ n[i] > .5]
        if len(js) < 12:
            continue
        x, m = q[js] - q[js].mean(0), unit(n[js].mean(0)[None])[0]
        x = x - np.outer(x @ m, m)
        out.append(np.sqrt(max(np.linalg.eigvalsh(x.T @ x / len(js))[1], 0)))
    return float(np.median(out)) if out else 0.


def build(who, name, spec, body):
    out = who['out']
    D = Garment(who, name, spec, body)
    log(name, len(D.f), 'triangles of scan on the body', D.v.min(0).round(3), D.v.max(0).round(3))
    # The body, a little thinner than itself so that no tight place looks like a hole.
    worn = Caster(body.v - vnormals(body.v, body.f) * .012, body.f) if spec['kind'] in ('top', 'bottom') else None
    v, f = light(D, spec, worn)
    size = spec['size']
    uv, charts, used = unwrap(v, f, size)
    log(charts, 'pieces of UV,', round(float(used), 3), 'of the square used')
    V, F, U, src = split(v, f, uv)
    n = vnormals(v, f)
    tx = Texels(V, F, U, n[src], size)
    hit = D.under(tx.p, tx.n, spec.get('up', .008), spec.get('down', .010))
    log(len(tx.at), 'texels,', round(float(hit[2].mean()), 3), 'straight onto the scan')
    hn = unit(D.carry(D.n, hit))
    turned = np.where((hn * tx.n).sum(1) < 0, -1, 1)[:, None]  # a sheet has one normal; its lining looks the other way
    hn = hn * turned
    at = D.carry(D.scan, hit)
    flat = unit(D.carry(D.flat, hit)) * turned
    deep = open_sky(D.carry(D.v, hit), hn, [D.cast], rays=40, lift=8e-4, reach=.05)
    deep = cv2.GaussianBlur(tx.picture(deep, 1.0), (0, 0), 1.0).ravel()[tx.at]
    names, cls = classes(D, hit, name, spec, tx)
    parts = Pictures(f"{who['scans']}/views-{spec.get('scan', name)}", D.scan)
    pic, seen = parts.sample(at, flat)
    seen[(turned < 0).ravel()] = 0
    log('pictures cover', round(float((seen > .05).mean()), 3))
    lum = linear(pic) @ np.float32([.2126, .7152, .0722])
    # Of a picture's light and dark only the fine part is the cloth's own; the broad part is the studio's lamps.
    k = tx.picture((seen > .05).astype(np.float32))
    L = tx.picture(np.log(np.maximum(lum, .002)) * (seen > .05))
    s = spec.get('detail_reach', .012) / float(np.median(texel_size(tx)))
    broad = cv2.GaussianBlur(L, (0, 0), s) / np.maximum(cv2.GaussianBlur(k, (0, 0), s), 1e-3)
    fine = np.where(k > 0, L - broad, 0).ravel()[tx.at]
    base = np.zeros((len(tx.at), 3), np.float32)
    rough = np.zeros(len(tx.at), np.float32)
    metal = np.zeros(len(tx.at), np.float32)
    detail = np.zeros(len(tx.at), np.float32)
    for i, m in enumerate(names):
        q, on = spec['palette'][m], cls == i
        base[on] = linear(np.float32(q['colour']) / 255)
        rough[on], metal[on], detail[on] = q['rough'], q.get('metal', 0), q.get('detail', .5)
    fine = np.where(fine > 0, .10 * np.tanh(fine / .10), np.maximum(fine, -.9))  # what is lighter is mostly a lamp's reflection
    base = base * np.exp(fine * detail * step(seen, .05, .3))[:, None]
    # Dye sits a little lighter on raised folds and darker in the creases, where hands and rain do not reach.
    base *= (.90 + .12 * deep)[:, None]
    shape = dict(names=names, cls=cls, at=at, tx=tx, scan=D, deep=deep, flat=flat)
    hn, base, rough, metal = finish(spec, shape, hn, base, rough, metal)
    save(f'{out}/{name}_base.png', bleed(tx.picture(srgb(base)), tx.covered))
    save(f'{out}/{name}_normal.png', bleed(tx.picture(tx.local(hn) * .5 + .5), tx.covered))
    save(f'{out}/{name}_orm.png', bleed(tx.picture(np.c_[deep, rough + (1 - deep) * .05, metal]), tx.covered))
    # What each triangle is made of: the entry most of its texels are.
    votes = np.zeros((len(F), len(names)))
    np.add.at(votes, (tx.t, cls), 1)
    made = np.array([spec['palette'][m]['surface'] for m in names])[votes.argmax(1)]
    w = weights(spec, body, v, f, D.fit)
    np.savez(f'{out}/{name}.npz', v=v, f=f, uv=uv, n=n, w=w, made=made, slot=spec['slot'], mirror=spec['kind'] == 'shoe')
    log(name, 'done')


def texel_size(tx):
    """Metres a texel spans, for each one."""
    a, b, c = (tx.v[tx.f[:, k]] for k in range(3))
    ua, ub, uc = (tx.uv[tx.f[:, k]] * tx.size for k in range(3))
    area = np.linalg.norm(np.cross(b - a, c - a), axis=1)
    e, g = ub - ua, uc - ua
    px = np.abs(e[:, 0] * g[:, 1] - e[:, 1] * g[:, 0])
    return np.sqrt(area / np.maximum(px, 1e-9))[tx.t]


def finish(spec, s, n, base, rough, metal):
    """What is finer than any scan: ribs in the knit, the teeth of a zip."""
    v = s['tx'].p
    for i, m in enumerate(s['names']):
        q, on = spec['palette'][m], s['cls'] == i
        if 'ribs' in q and on.any():
            n, base = ribbed(q['ribs'], v, n, base, on, s['scan'].fit)
        if 'zip' in q:
            z = q['zip']
            a = on & (np.abs(s['at'][:, 0]) * s['scan'].fit.unit < z['half']) & (s['flat'][:, 1] < -.2) & (v[:, 2] < z['below'])
            if a.any():
                t = np.mod(v[a, 2], z['pitch']) / z['pitch']
                tooth = step(np.abs(t - .5), .34, .22)
                n[a] = unit(n[a] + np.c_[np.zeros(a.sum()), np.zeros(a.sum()), (step(np.abs(t - .28), .14, .02) * -.7 + step(np.abs(t - .72), .14, .02) * .7)])
                base[a] = base[a] * (1 - tooth[:, None]) + linear(np.float32(z['colour']) / 255) * tooth[:, None]
                rough[a] = rough[a] * (1 - tooth) + .32 * tooth
    return n, base, rough, metal


def ribbed(r, p, n, base, on, F):
    """Ribs that run along the body in a hem, round the neck in a collar and along the arm in a cuff."""
    for where in r:
        q = p[on]
        if where['round'] == 'body':
            m = (q[:, 2] < where['below']) & (np.abs(q[:, 0]) < .28)
            x = q - [0, .01, 0]
            ang, away = np.arctan2(x[:, 0], -x[:, 1]), np.c_[-x[:, 1] * 0 + 0, x[:, 2] * 0, x[:, 2] * 0]
            across = unit(np.c_[-x[:, 1], x[:, 0], x[:, 2] * 0])
            length = np.hypot(x[:, 0], x[:, 1])
        elif where['round'] == 'neck':
            m = q[:, 2] > where['above']
            x = q - [0, .03, 0]
            ang = np.arctan2(x[:, 0], -x[:, 1])
            across = unit(np.c_[-x[:, 1], x[:, 0], x[:, 2] * 0])
            length = np.hypot(x[:, 0], x[:, 1])
        else:
            m = np.abs(q[:, 0]) > where['beyond']
            side = np.sign(q[:, 0])
            c = np.where(side[:, None] > 0, F.arms[1]['q'][-1], F.arms[-1]['q'][-1])
            d = np.where(side[:, None] > 0, F.arms[1]['b'][-1], F.arms[-1]['b'][-1])
            x = q - c
            x -= d * (x * d).sum(1, keepdims=True)
            e = unit(np.cross(d, [0, 1.0, 0]))
            g = np.cross(d, e)
            ang = np.arctan2((x * e).sum(1), (x * g).sum(1))
            across = unit(np.cross(d, x))
            length = np.linalg.norm(x, axis=1)
        count = np.round(2 * np.pi * float(np.median(length[m])) / where['pitch']) if m.any() else 1
        wave = ang * count
        i = np.nonzero(on)[0][m]
        n[i] = unit(n[i] + across[m] * (-np.sin(wave[m]) * where['depth'])[:, None])
        base[i] *= (1 - .22 * (.5 - .5 * np.cos(wave[m])))[:, None]
    return n, base


def weights(spec, body, v, f, F):
    """Which joints a garment moves with: those of the skin beneath, without the parts it does not lie on."""
    arm, hand, head = body.of('Arm', 'Hand'), body.of('Hand'), body.of('Head', 'Neck')
    z = v[:, 2]
    if spec['kind'] == 'shoe':
        # Round the ankle the shoe goes some way with the shin; ahead of the ball of the foot, with the toes.
        t = np.radians(spec['toe_out'])
        ahead = -((v - spec['at'])[:, 1] * np.cos(t) - (v - spec['at'])[:, 0] * np.sin(t))
        toe, shin = step(ahead, .035, .085) * step(z, .13, .08), step(z, .125, .185) * .55
        x = np.zeros((len(v), len(body.names)))
        x[:, body.ix['LeftToeBase']], x[:, body.ix['LeftLeg']], x[:, body.ix['LeftFoot']] = toe, shin * (1 - toe), (1 - shin) * (1 - toe)
        return x
    if spec['kind'] == 'top':
        share = sleeve_share(F, v)[:, None]
        x = body.near(v, (hand < .02) & (head < .3)) * share + body.near(v, (arm < .35) & (head < .3)) * (1 - share)
        x = smooth(x, f, 14)
        for s in ('Left', 'Right'):
            x = body.shift(x, s + 'UpLeg', 'Hips', .55)
        # Where a top hangs over the trousers the two move as one.
        low = (1 - step(z, .925, .975)[:, None]) * (1 - share)  # but not the cuffs, which hang as low
        x = x * (1 - low) + legs(body, v, f) * low
        x = body.shift(x, 'Neck', 'Spine2', 1 - .55 * step(z, 1.42, 1.50))
        return body.shift(x, 'Head', 'Neck', 1.0)
    return legs(body, v, f, 10)


def sleeve_share(F, v):
    """How much of each vertex, already on the body, is sleeve."""
    out = np.zeros(len(v))
    for side, a in F.arms.items():
        S = a['q'][0]
        E, W = a['q'][len(a['q']) // 2], a['q'][-1]
        d = unit(W - S)
        t = (v - S) @ d
        r = np.linalg.norm(v - S - t[:, None] * d, axis=1)
        out = np.maximum(out, step(t, -.02, .13) * (1 - step(r, .12, .155)) * (v[:, 0] * side > .08))
    return out


def legs(body, v, f, rounds=4):
    side = {1: body.of('RightUpLeg', 'RightLeg', 'RightFoot', 'RightToe'), -1: body.of('LeftUpLeg', 'LeftLeg', 'LeftFoot', 'LeftToe')}
    arm = body.of('Arm', 'Hand')
    x, z = np.zeros((len(v), len(body.names))), v[:, 2]
    for s, other in side.items():
        m = v[:, 0] * s >= 0
        x[m] = body.near(v[m], (arm < .05) & (other < .35))
    x = smooth(x, f, rounds)
    low = 1 - step(z, .25, .34)
    for name, m in (('Left', v[:, 0] > 0), ('Right', v[:, 0] <= 0)):
        x[m] *= (1 - low[m])[:, None]
        x[m, body.ix[name + 'Leg']] += low[m]
    band = np.interp(z, [.80, .86, .90, .945], [0, .55, .85, 1.0])
    for s in ('Left', 'Right'):
        x = body.shift(x, s + 'UpLeg', 'Hips', band)
        x = body.shift(x, s + 'Foot', s + 'Leg', 1.0)
    return x


def main(path, out, *names):
    who = person(path)
    os.makedirs(out, exist_ok=True)
    who['out'] = out
    body = Body(who['body'])
    for n in names or who['parts']:
        build(who, n, who['parts'][n], body)


if __name__ == '__main__':
    main(*sys.argv[1:])
