"""A scanned head of hair -> a shell of its clumps on the bald head, and loose locks that break its outline (#2498).

    python hair.py PERSON.json OUT_DIR

Runs after head.py. What stands off the bald head becomes the shell; the clipped sides are already painted on the scalp. The way the hair
runs is read from the clumps themselves and kept at every vertex (`flow`), so the shader's highlight crosses the strands it sees.
Writes OUT_DIR/hair.npz and hair_{base,normal,orm}.png; the base has an alpha.
"""
import sys
import cv2
import numpy as np
from scipy.spatial import cKDTree
from bake import Pictures
from garment import Garment, light, log
from head import LUMA, bumped, scalp_mask, texel
from mesh import Body, Caster, Texels, bleed, linear, open_sky, person, save, smooth, split, srgb, step, unit, unwrap, vnormals

SHEET = .80  # of the square for the shell; the strip beside it holds the loose locks
LOCKS = 6


class Hair(Garment):
    """The part of the scan that is hair standing off the head."""

    def __init__(self, folder, spec, head):
        d = np.load(f"{folder}/{spec['scan']}.npz")
        self.M = np.load(f"{folder}/{spec['to']}")
        v = (d['v'] @ self.M[:3, :3].T + self.M[:3, 3]).astype(np.float32)
        lum = linear(d['c'][:, :3].astype(np.float32) / 255) @ LUMA
        near = np.nonzero(v[:, 2] > 1.5)[0]
        tree = cKDTree(head['v'])
        _, i = tree.query(v[near], workers=-1)
        off = ((v[near] - head['v'][i]) * head['n'][i]).sum(1)
        ok = (off > np.interp(v[near, 2], [1.555, 1.60, 1.64], [.012, .0065, .0035])) & (lum[near] < spec.get('light', .12)) & (scalp_mask(v[near]) + step(off, .010, .014) > .4) & ((v[near, 1] > -.075) | (v[near, 2] > 1.635))
        keep = np.zeros(len(v), bool)
        keep[near[ok]] = True
        # Holes and specks go: what most of the points round it are, a point is.
        some = near[::6]
        _, k = cKDTree(v[some]).query(v[near], k=40, workers=-1)
        keep[near] = keep[some][k].mean(1) > .5
        f = d['f']
        f = f[keep[f].all(1)]
        if not len(f):
            raise SystemExit(f"no hair found on {spec['scan']}: hair lighter than skin needs `light` in the hair's entry, 1 for white")
        used, f = np.unique(f, return_inverse=True)
        self.scan, self.v, self.f = d['v'][used], v[used], f.reshape(-1, 3).astype(np.int32)
        self.c = d['c'][used].astype(np.float32) / 255
        log('hair', len(self.f), 'triangles of scan', self.v.min(0).round(3), self.v.max(0).round(3))


def flow(D, v, f, n):
    """The way the hair runs at each vertex: along it the scan's normals hardly change, across it they do."""
    some = np.arange(0, len(D.v), max(1, len(D.v) // 900_000))
    d, i = cKDTree(D.v[some]).query(v, k=160, workers=-1)
    m = D.n[some][i]
    m = m - (m * n[:, None]).sum(2, keepdims=True) * n[:, None]
    m -= m.mean(1, keepdims=True)
    C = np.einsum('ijk,ijl->ikl', m, m)
    e1 = unit(np.cross(n, [.31, .52, .79]))
    e2 = np.cross(n, e1)
    B = np.stack([e1, e2], 1)
    q = np.einsum('iak,ikl,ibl->iab', B, C, B)
    w, u = np.linalg.eigh(q)
    along = np.einsum('ia,iak->ik', u[:, :, 0], B)
    sure = (w[:, 1] - w[:, 0]) / np.maximum(w[:, 1] + w[:, 0], 1e-9)
    # Hair as cut here runs back and down from the brow; that only settles which end is the root.
    T = np.einsum('ij,ik->ijk', along, along) * sure[:, None, None]
    T = smooth(T.reshape(-1, 9), f, 14).reshape(-1, 3, 3)
    T -= np.einsum('ij,ik,ikl->ijl', n, n, T)
    x = np.linalg.eigh((T + T.transpose(0, 2, 1)) / 2)[1][:, :, -1]
    x = unit(x - (x * n).sum(1, keepdims=True) * n)
    guide = np.array([0, .9, -.45]) + np.c_[np.sign(v[:, 0]) * .12, v[:, :1] * 0, v[:, :1] * 0]
    return x * np.where((x * guide).sum(1) < 0, -1, 1)[:, None]


def combed(tx, run, seed, reach):
    """Noise drawn out along the hair on the sheet, 0 to 1: single strands."""
    size = tx.size
    t = unit(tx.tan - tx.n * (tx.tan * tx.n).sum(1, keepdims=True))
    b = np.cross(tx.n, t) * tx.sign[:, None]
    d = np.stack([(run * t).sum(1), -(run * b).sum(1)], 1).astype(np.float32)
    d /= np.maximum(np.linalg.norm(d, axis=1, keepdims=True), 1e-6)
    D = bleed(tx.picture(d), tx.covered, 6)
    rng = np.random.default_rng(seed)
    grain = rng.random((size, size)).astype(np.float32)
    y, x = np.mgrid[0:size, 0:size].astype(np.float32)
    out, tot = grain.copy(), 1.0
    for way in (1, -1):
        px, py = x.copy(), y.copy()
        for k in range(reach):
            s = cv2.remap(D, px, py, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
            px += way * s[..., 0]
            py += way * s[..., 1]
            w = 1 - k / reach
            out += w * cv2.remap(grain, px, py, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT)
            tot += w
    out /= tot
    m = tx.covered
    lo, hi = np.quantile(out[m], [.02, .98])
    return np.clip((out - lo) / (hi - lo), 0, 1)


def edge(v, f):
    """How far each vertex is from the open edge of the shell, in metres."""
    e = np.sort(np.vstack([f[:, [0, 1]], f[:, [1, 2]], f[:, [2, 0]]]), 1)
    q, c = np.unique(e, axis=0, return_counts=True)
    rim = np.unique(q[c == 1])
    return cKDTree(v[rim]).query(v)[0], rim


def strips(size, rng):
    """The locks beside the shell's sheet: alpha, shade and height of a few strands each, root at the top."""
    w, h = int(size * (1 - SHEET) / LOCKS), size
    a = np.zeros((h, w * LOCKS), np.float32)
    s = np.zeros((h, w * LOCKS), np.float32)
    t = np.arange(h) / h
    for k in range(LOCKS):
        many = (34, 26, 18, 12, 8, 5)[k]
        for j in range(many):
            mid = w * (k + .5)
            x0 = mid + rng.normal(0, w * .16) * (1 if many > 8 else 1.4)
            x1 = mid + (x0 - mid) * rng.uniform(.1, .7) + rng.normal(0, w * .06)
            bend = rng.normal(0, w * .05)
            x = x0 + (x1 - x0) * t + bend * np.sin(np.pi * t * rng.uniform(.7, 1.6))
            x = np.clip(x, w * k + 3, w * (k + 1) - 4)
            end = rng.uniform(.72, .985)
            wide = rng.uniform(1.1, 2.3) * size / 2048 * np.sqrt(np.clip((end - t) / end, 0, 1)) * 1.5
            tone = rng.uniform(.55, 1.25)
            for o in range(-4, 5):
                i = np.floor(x).astype(int) + o
                c = np.clip(wide + .5 - np.abs(i + .5 - x), 0, 1)
                i = i.clip(0, a.shape[1] - 1)
                new = c > a[np.arange(h), i]
                a[np.arange(h), i] = np.maximum(a[np.arange(h), i], c)
                s[np.arange(h)[new], i[new]] = tone
    return a, s


def locks(v, f, n, run, off, spec, rng):
    """Loose locks that leave the shell: each follows the hair, lifts off and ends free."""
    count, seg = spec.get('locks', 260), 5
    c = v[f].mean(1)
    area = np.linalg.norm(np.cross(v[f[:, 1]] - v[f[:, 0]], v[f[:, 2]] - v[f[:, 0]]), axis=1)
    fn = unit(n[f].sum(1))
    # More where the outline is seen: the crest, the front, the back; none right at the rim, where the shell is thin.
    want = area * (.35 + step(c[:, 2], 1.66, 1.71) + .8 * step(-c[:, 1], .05, .09)) * step(off[f].mean(1), .004, .012)
    tree = cKDTree(v)
    vs, fs, us, ns, rs = [], [], [], [], []
    for t in rng.choice(len(f), count, p=want / want.sum()):
        p = c[t].copy()
        long = rng.uniform(.028, .060) * (1.15 if c[t, 1] < -.05 else 1)
        lift = rng.uniform(.0010, .0045) * (1 + 1.2 * (rng.random() < .15))
        wide = rng.uniform(.0028, .0066)
        kind = int(rng.integers(0, LOCKS))
        veer = rng.normal(0, .16)
        line, nor, way = [], [], []
        d = None
        for s in range(seg + 1):
            _, i = tree.query(p, k=6)
            w = 1 / np.arange(1, 7)
            nn, dd = unit((n[i] * w[:, None]).sum(0)), unit((run[i] * w[:, None]).sum(0))
            q = (v[i] * w[:, None]).sum(0) / w.sum()
            # Where the hair turns on the spot, at a whorl, a lock goes on as it went.
            d = dd if d is None else unit(d * .6 + dd * .4 * max(0, d @ dd))
            d = unit(d + np.cross(nn, d) * veer * .16)
            u = s / seg
            base = p + nn * (((q - p) @ nn))
            line.append(base + nn * (-.0012 + (lift + .0012) * np.sin(min(1, u * 1.3) * np.pi / 2) + lift * 1.6 * u * u)), nor.append(nn), way.append(d)
            p = base + d * long / seg
        line, nor, way = map(np.array, (line, nor, way))
        side = unit(np.cross(way, nor))
        o = sum(map(len, vs))
        taper = np.interp(np.arange(seg + 1) / seg, [0, .5, 1], [.8, 1, .75])[:, None] * wide / 2
        vs.append(np.stack([line - side * taper, line + side * taper], 1).reshape(-1, 3))
        ns.append(np.repeat(nor, 2, 0)), rs.append(np.repeat(way, 2, 0))
        x0 = SHEET + (1 - SHEET) * kind / LOCKS
        x1 = x0 + (1 - SHEET) / LOCKS
        uv = np.stack([np.c_[np.full(seg + 1, x0), 1 - np.linspace(.002, .998, seg + 1)], np.c_[np.full(seg + 1, x1), 1 - np.linspace(.002, .998, seg + 1)]], 1).reshape(-1, 2)
        for s in range(seg):
            a = 2 * s
            for tri in ((a, a + 1, a + 3), (a, a + 3, a + 2)):
                fs.append([x + o for x in tri]), us.append(uv[list(tri)])
    return np.vstack(vs), np.array(fs), np.array(us), np.vstack(ns), np.vstack(rs)


def main(path, out):
    who = person(path)
    folder, spec = who['scans'], {**who['head']['hair'], **who.get('hair', {})}
    body = Body(who['body'])
    head = np.load(f'{out}/head.npz')
    size, rng = spec.get('size', 1024), np.random.default_rng(11)
    D = Hair(folder, spec, head)
    scalp = Caster(head['v'], head['f'])
    v, f = light(D, dict(voxel=.0013, gap=.0014, hem=.004, triangles=spec['triangles'], crease=.0012, seen=.72), scalp)
    n = vnormals(v, f)
    run = flow(D, v, f, n)
    off, rim = edge(v, f)
    # The rim dives under the skin, so that the shell grows out of the scalp and has no lip.
    d, i = cKDTree(head['v']).query(v)
    stand = ((v - head['v'][i]) * head['n'][i]).sum(1)
    sink = (1 - step(off, 0, .009)) * step(.022 - stand, 0, .010)
    v = v - head['n'][i] * (sink * np.maximum(stand + .0012, 0))[:, None]
    n = vnormals(v, f)
    uv, charts, used = unwrap(v, f, size)
    uv = uv * SHEET
    log(charts, 'pieces of UV,', round(float(used), 2), 'used')
    V, F, U, src = split(v, f, uv)
    tx = Texels(V, F, U, n[src], size)
    hit = D.under(tx.p, tx.n, .006, .008)
    hn = unit(D.carry(D.n, hit))
    hn = unit(hn * np.where((hn * tx.n).sum(1) < 0, -1, 1)[:, None] + tx.n * .15)
    r = tx.of(run[src])
    r = unit(r - tx.n * (r * tx.n).sum(1, keepdims=True))
    fine, broad = (combed(tx, r, s, k).ravel()[tx.at] for s, k in ((1, size // 40), (2, size // 22)))
    px = tx.picture
    broad = np.clip(.5 + (cv2.GaussianBlur(px(broad), (0, 0), size / 640).ravel()[tx.at] - .5) * 2.4, 0, 1)
    deep = open_sky(D.carry(D.v, hit), hn, [D.cast, scalp], rays=48, lift=8e-4, reach=.03)
    deep = cv2.GaussianBlur(px(deep, 1.0), (0, 0), 1.2).ravel()[tx.at]
    s = np.cbrt(np.linalg.det(D.M[:3, :3]))
    pic, seen = Pictures(f"{folder}/{spec['views']}", D.scan).sample(D.carry(D.scan, hit), (hn @ (D.M[:3, :3] / s)).astype(np.float32), 2)
    lum = np.log(np.maximum(linear(np.clip(pic, 0, 1)) @ LUMA, .002))
    k = px(step(seen, .03, .15))
    per = float(np.median(texel(tx)))
    level = cv2.GaussianBlur(px(lum) * k, (0, 0), .008 / per) / np.maximum(cv2.GaussianBlur(k, (0, 0), .008 / per), 1e-3)
    shine = np.clip(lum - level.ravel()[tx.at], -.8, .8) * k.ravel()[tx.at]
    ink = linear(np.float32(spec['colour']) / 255)
    shade = np.exp(.28 * shine + .55 * (fine - .5) + .35 * (broad - .5)) * (.45 + .55 * deep)
    col = ink * shade[:, None]
    hn = bumped(tx, hn, (fine * .00005 + broad * .00013))
    o = tx.of(off[src][:, None])[:, 0]
    alpha = np.clip((step(o, 0, spec.get('feather', .010)) * 1.5 + (broad * .55 + fine * .45 - .5) * 1.5 * (1 - step(o, .004, .014))), 0, 1)
    alpha = np.where(o > .014, 1, alpha)
    base, orm = px(np.c_[srgb(np.clip(col, 0, 1)), alpha]), px(np.c_[deep * (.75 + .25 * broad), .46 - .10 * shine.clip(-.5, .5) + .10 * (1 - fine), deep * 0])
    normal = px(tx.local(hn) * .5 + .5)
    cover = tx.covered
    base, normal, orm = bleed(base, cover), bleed(normal, cover), bleed(orm, cover)
    # ---- the strip of locks
    a, sh = strips(size, rng)
    x = size - a.shape[1]
    paint = ink * np.exp(.6 * (np.where(a > 0, sh, 1)[..., None] - 1))
    base[:, x:] = np.concatenate([srgb(paint), a[..., None]], 2)
    g = cv2.GaussianBlur(a * sh, (0, 0), 1.0)
    nx = -(np.roll(g, -1, 1) - np.roll(g, 1, 1)) * .8
    normal[:, x:] = unit(np.stack([nx, nx * 0, np.ones_like(nx)], -1)) * .5 + .5
    orm[:, x:] = [1, .44, 0]
    save(f'{out}/hair_base.png', base), save(f'{out}/hair_normal.png', normal), save(f'{out}/hair_orm.png', orm)
    lv, lf, lu, ln, lr = locks(v, f, n, run, off, spec, rng)
    w = np.eye(len(body.names))[[body.ix['Head']] * (len(v) + len(lv))]
    np.savez(f'{out}/hair.npz', v=np.vstack([v, lv]), f=np.vstack([f, lf + len(v)]), uv=np.vstack([uv, lu]), n=np.vstack([n, ln]), flow=np.vstack([run, lr]),
             w=w, made=np.full(len(f) + len(lf), 'hair'), slot='hair', cut=True)
    log('shell', len(f), 'and', len(lf), 'triangles of loose locks')


if __name__ == '__main__':
    main(*sys.argv[1:])
