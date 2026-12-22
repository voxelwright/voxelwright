"""Shared front and rear fender sections for the editable and playable Marconi."""
import numpy as np
from mathutils.bvhtree import BVHTree
from surfaces import unit, smooth


def spline(knots):
    # Natural cubic basis. A point needs only its own interval in the final table.
    x = np.array(knots, dtype=float)
    h = np.diff(x)
    a = np.eye(len(x))
    i = np.arange(1, len(x)-1)
    a[i, i-1], a[i, i], a[i, i+1] = h[:-1], 2*(h[:-1]+h[1:]), h[1:]
    d = np.zeros_like(a)
    d[1:-1] = np.diff(np.diff(np.eye(len(x)), axis=0)/h[:, None], axis=0)
    # Express the curvature in units of the longest span. Keep the same
    # units throughout the table so all five exports round consistently.
    span = h.max()
    d = np.linalg.solve(a, d)*span**2
    y = np.eye(len(x))
    r = (h[:, None]/span)**2
    return np.stack([y[:-1], np.diff(y, axis=0)-r*(2*d[:-1]+d[1:]),
                     3*r*d[:-1], r*np.diff(d, axis=0)], axis=1)


def panel(x, z, w):
    x, z = np.array(x), np.array(z)
    coefficients = np.einsum('iak,lk,jbl->ijab', spline(x), w, spline(z))

    def interval(t, vector):
        i = np.clip(np.searchsorted(vector, t)-1, 0, len(vector)-2)
        f = (t-vector[i])/(vector[i+1]-vector[i])
        return i, np.column_stack([np.ones_like(f), f, f*f, f*f*f])

    def width(u, h):
        i, a = interval(u, x)
        j, b = interval(h, z)
        return np.einsum('ia,iab,ib->i', a, coefficients[i, j], b)
    return width


# Wheel-centred longitudinal stations, height above the road and half-breadth in mm.
front = panel([-550,-460,-370,-260,-120,0,120,240,350,460],
              [280,455,600,690,745,790,835,873,899,924], [
    [872,901,911,920,923,924,925,934,940,938],
    [892,909,918,923,927,928,930,934,937,938],
    [904,915,924,930,932,933,935,937,938,936],
    [909,915,923,929,932,933,934,934,932,919],
    [911,913,920,928,931,932,929,924,918,888],
    [900,905,911,919,925,925,918,902,875,845],
    [874,884,894,904,912,911,896,860,814,772],
    [851,858,875,888,897,889,856,788,730,680],
    [841,840,858,872,878,866,820,716,640,562],
    [819,817,834,846,853,830,748,625,510,430],
])
rear = panel([-520,-420,-300,-150,0,140,260,370,460,560],
             [265,430,560,670,765,826,857,877,910], [
    [922,932,934,935,935,928,904,885,873,855],
    [927,930,933,936,937,933,914,898,883,870],
    [929,933,935,937,938,935,924,907,892,883],
    [925,930,933,936,937,934,927,913,898,894],
    [920,925,929,932,934,931,925,916,904,903],
    [914,922,927,930,931,929,922,913,909,907],
    [910,920,924,927,928,925,918,912,910,907],
    [905,915,919,921,924,919,912,909,907,902],
    [891,896,899,902,903,898,894,890,885,878],
])


def panel_shift(x, w, z, forward):
    u = x - (1484.75 if forward else -1365.)
    if forward:
        target = front(u, z)
        mix = smooth(u, -596, -408) * smooth(u, 462, 263)
        mix *= smooth(z, 914, 843) * smooth(w, 816, 880)
    else:
        target = rear(u, z)
        mix = smooth(u, -502, -326)*smooth(u, 523, 334)
        mix *= smooth(z, 902, 819) * smooth(w, 815, 883)
    mix *= smooth(z, 268, 484)
    radius, base = (392, 416) if forward else (391, 411)
    d = (np.hypot(u/radius, np.maximum(z-base, 0)/(radius-41))-1)*365
    bevel = (.24 if forward else .17)*2.0*np.logaddexp(0, (32-d)/2.)
    bevel += .9*np.exp(-np.maximum(0, d)/1.1)
    return mix*(target-w-bevel)


class Fenders:
    """Move surrounding hardware and the lining by the change at the paint."""
    def __init__(self, panels):
        verts, faces, count = [], [], 0
        for q, f in panels:
            x, y, z = q.T
            mask = (abs(x) > .77) & (abs(x) < 2.05) & (abs(y) > .764) & (z > .25) & (z < .98)
            ids, idx = np.unique(f[mask[f].any(1)], return_inverse=True)
            verts.append(q[ids])
            faces.append(idx.reshape(-1, 3) + count)
            count += len(ids)
        self.bvh = BVHTree.FromPolygons(np.vstack(verts), np.vstack(faces), all_triangles=True)

    def fit(self, q, n=None, enamel=False):
        x, y, z = q.T
        for forward in (True, False):
            around = (x > .888) & (x < 1.947) if forward else (x < -.842) & (x > -1.867)
            ids = np.flatnonzero(around & (abs(y) > .776) & (z > .282) & (z < .915))
            if not len(ids):
                continue
            sign = np.sign(y[ids])
            origins = np.column_stack((x[ids], sign*1.14, z[ids]))
            hits = [self.bvh.ray_cast(at, (0, -s, 0)) for at, s in zip(origins, sign)]
            depth = np.array([abs(hit.y) if hit is not None else 0. for hit, _, _, _ in hits])
            if enamel:
                # An exact edge hit can miss at a cutout. Keep each exposed vertex
                # on its own surface and leave the depth of the inboard returns.
                exposed = abs(y[ids]) >= depth-.00018
                depth[exposed] = abs(y[ids[exposed]])
            delta = abs(y[ids])-depth
            keep = (abs(delta) < .085) & (depth > .81)
            if not keep.any():
                continue
            if n is not None:
                source = np.array([tuple(v) if v is not None else (0,1,0) for _,v,_,_ in hits])
                if enamel:
                    source[exposed] = n[ids[exposed]]
                source = source[keep]
            ids, sign = ids[keep], sign[keep]
            X, W, Z = x[ids]*1000, depth[keep]*1000, z[ids]*1000
            fade = smooth(abs(delta[keep]), .085, .024)
            shift = panel_shift(X, W, Z, forward)
            if n is not None:
                # Transport the panel's tangent plane to the same section at
                # every tier. A flat fold retains its own lighting direction.
                dx, dz = -source[:, [0,2]].T/np.where(abs(source[:,1])>.2, source[:,1], 1.)
                for axis, slope in [(0, dx), (2, dz)]:
                    step = np.eye(3)[axis]*.05
                    grad = panel_shift(X+step[0], W+slope*sign*.05, Z+step[2], forward)
                    grad -= panel_shift(X-step[0], W-slope*sign*.05, Z-step[2], forward)
                    n[ids, axis] -= sign*fade*grad*10*n[ids, 1]
                n[ids] = unit(n[ids])
            y[ids] += sign*fade*shift/1000.


def roll_edges(p, n, faces, level):
    """Rebuild the four painted returns directly from the edge of each wing."""
    # The authored rolled hem and the neighbouring panels have different
    # angle samples after decimation. Fit one common edge to avoid pinholes.
    rows = ([.09,.2,.34,.50,.67,.8,.90,.945,.975,.992,1],
            [.18,.45,.72,.9,.975,1], [.32,.7,.94,1], [.6,1])[level]
    x, y, z = p.T
    normals, positions, indices = [n], [p], []
    remove = np.zeros(len(faces), dtype=bool)
    count = len(p)
    for ax, height, radius, drop in [(1.48475, .431, .392, .026), (-1.365, .426, .391, .030)]:
        d = np.hypot(x-ax, z-height) - radius
        arc = (z >= height-.00001) & (abs(y) > .808)
        remove |= ((arc & (d < .000002))[faces].all(1) & (d[faces] < -.000003).any(1))
        skin = faces[(d[faces] > .0001).any(1)]
        border = np.unique(skin)
        for side in (-1, 1):
            at = border[arc[border] & (abs(d[border]) < .00006) & (side*n[border, 1] > .82)]
            angle = np.arctan2(x[at]-ax, z[at]-height)
            order = np.argsort(angle)
            keep = order[np.r_[True, np.diff(angle[order]) > .00018]]
            at, angle = at[keep], angle[keep]
            if len(at) < 6:
                raise ValueError('missing wheel opening')
            s, c = np.sin(angle), np.cos(angle)
            span = drop * c**2
            width = abs(y[at])
            end = np.minimum(.9438, np.maximum(width+.00025, .9404 if ax > 0 else .9435))
            end = width + (end-width)*(1-(1-c**2)**2)
            previous = at
            for fraction in rows:
                r = radius-fraction*span
                w = width+(end-width)*(1-(1-fraction)**1.5)
                positions.append(np.column_stack((ax+r*s, side*w, height+r*c)))
                normals.append(unit(np.column_stack((.32*s, np.full_like(s, side), .32*c))))
                current = np.arange(count, count+len(at))
                count += len(at)
                quads = np.stack([previous[:-1], previous[1:], current[1:], current[:-1]], axis=1)
                indices.append(quads[:, [0,1,2,0,2,3]].reshape(-1, 3))
                previous = current
    f = np.vstack([faces[~remove], *indices])
    used, local = np.unique(f, return_inverse=True)
    return np.vstack(positions)[used], np.vstack(normals)[used], local.reshape(-1, 3)


def support_rows(p, n, f, level):
    """Cut shared edge loops where a long triangle would cross the arch fold."""
    from surfaces import opening
    cuts = ([10, 21, 27, 30, 33, 36.5, 40, 46, 54], [20, 29, 35, 43], [27, 41], [])[level]
    distance = opening(p[:, 0], p[:, 2])[3]*1000
    for cut in cuts:
        lo = distance[f] < cut
        crossed = lo.any(1) & ~lo.all(1)
        crossed &= (abs(p[f, 1]) > .828).all(1) & (p[f, 2] > .28).any(1)
        if not crossed.any():
            continue
        # Start with the single vertex on its side of the cut. Each triangle
        # becomes one triangle and a quad along the neighbouring sheet.
        single = np.where(lo[crossed].sum(1)==1, lo[crossed].argmax(1), lo[crossed].argmin(1))
        a, b, c = np.take_along_axis(f[crossed], (single[:,None]+[0,1,2])%3, axis=1).T
        edges = np.stack([np.r_[a,a], np.r_[b,c]], 1)
        shared, idx = np.unique(np.sort(edges), axis=0, return_inverse=True)
        u, v = np.split(idx.ravel()+len(p), 2)
        i, j = shared.T
        t = ((cut-distance[i])/(distance[j]-distance[i]))[:,None]
        p = np.vstack([p, p[i]+t*(p[j]-p[i])])
        n = np.vstack([n, unit(n[i]+t*(n[j]-n[i]))])
        distance = np.r_[distance, np.full(len(t),cut)]
        # Split on the shorter diagonal to limit aspect ratios.
        use_b = ((p[b]-p[v])**2).sum(1) < ((p[c]-p[u])**2).sum(1)
        f = np.vstack([f[~crossed], np.c_[a,u,v],
            np.c_[u,b,np.where(use_b,v,c)], np.c_[np.where(use_b,b,u),c,v]])
    return p, n, f
