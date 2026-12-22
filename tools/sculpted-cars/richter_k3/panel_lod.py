"""K3 sheet sampling for the two nearest play meshes. Dimensions in mm."""
import numpy as np
import shapely as sh
import triangle
from scipy.spatial import cKDTree
from body import arch_unit, belt, fade, fit, hub, rho


# These have one exterior face per panel. Folds, backs and other details
# are handled separately by the game mesh build.
PAIRED = {'Front door', 'Rear door', 'Front wing', 'Lower sill',
          'Front arch • painted lip', 'Rear arch • painted lip', 'Roof frame & quarter panel'}
CENTRAL = {'Bonnet • pressed aluminium', 'Nose • sculpted fascia',
           'Liftgate • aluminium skin', 'Rear bumper • colour apron'}


def span(start, stop, step):
    return np.linspace(start, stop, round((stop-start)/step) + 1)


def spacing(a, bands, scale):
    # Carry the same rows along the full length of a highlight.
    rows = [a]
    for b, step in bands:
        rows.extend(np.linspace(rows[-1], b, 1+max(1, round((b-rows[-1])/(step*scale))))[1:])
    return np.asarray(rows)


def arch(cx, scale):
    # Straight legs and a concentric rounded crown. The two bevels need
    # rings parallel to the cut edge, including at the tangent at hub height.
    arc = np.linspace(0, np.pi, 1+(108 if scale == 1 else 54))
    c, s = arch_unit(arc)
    h = span(249.44, 360, 22*scale)[:-1]
    bands = spacing(1.44, [(4, 1.33), (17, 2.8), (23, 1.75), (41, 3.7), (43.16, 1.1)], scale)
    u = np.r_[1+(360-h)/(431*28.5), c, -1-(360-h[::-1])/(431*28.5)]
    v = np.r_[h-360, s*428, h[::-1]-360]
    x = cx + u*(431+bands[:,None])
    z = 360 + v*(1+(v>0)*bands[:,None]/428)
    a = np.arange(x.size).reshape(x.shape)[:-1, :-1].ravel()
    b = a + x.shape[1]
    return np.c_[x.ravel(), z.ravel()], np.vstack((np.c_[a, b, b+1], np.c_[a, b+1, a+1]))


def bonnet(F, scale, lo, hi):
    # Follow both hood folds right up to the brow. Solve their transverse
    # station from the hood's actual width as it narrows towards the lamps.
    h = spacing(lo, [(98, 5.5), (297, 10.5), (902, 17), (hi, 13)], scale)
    ribs = []
    for y, slope in [(297, .113), (483, .077)]:
        u = np.full_like(h, y)
        for _ in range(4):
            x, w, _ = F(u, h, 0).T
            u += (y - slope*(x-1067)) - w
        ribs.append(u)
    a, b = ribs
    def fill(u, v, gap):
        return np.linspace(u, v, max(2, round(np.mean(v-u)/(gap*scale))), endpoint=False)
    cols = np.vstack((fill(np.zeros_like(a), a-61, 19), fill(a-61, a+41, 4.1),
                      fill(a+41, b-56, 15), fill(b-56, b+54, 4.6),
                      fill(b+54, b*0+770, 14)))
    u = np.vstack((-cols[:0:-1], cols))
    return np.c_[u.ravel(), np.broadcast_to(h, u.shape).ravel()]


def guides(name, F, bounds, s):
    xmin, zmin, xmax, zmax = bounds
    def rows(z, step):
        return np.meshgrid(span(xmin, xmax, step*s), z)
    def cross(p, z):
        return np.meshgrid(np.r_[-p[:0:-1], p], z)
    if name.startswith('Bonnet'):
        return bonnet(F, s, zmin, zmax), (10, 14)
    if name.startswith('Nose'):
        p = spacing(0, [(414, 19), (510, 11), (946, 8.3), (1290, 12)], s)
        h = spacing(240, [(368, 6), (576, 12), (668, 7), (753, 4.7), (890, 9)], s)
        u, v = cross(p, h)
        return np.c_[u.ravel(), v.ravel()], (11, 8)
    if name.startswith('Liftgate'):
        p = spacing(0, [(280, 26), (346, 12), (488, 6.5), (665, 15), (765, 7)], s)
        h = spacing(625, [(688, 8), (778, 14), (853, 3.6), (1008, 9),
                         (1050, 1.55), (1120, 11), (1164, 2.3), (1220, 6)], s)
        u, v = cross(p, h)
        # Follow the diagonal embossing at the two ends of the plate recess.
        a = v-800
        side = .7*(361+.85*a-np.abs(u))
        on = (side < -21) | (side > 70) | (a < -17) | (a > 172)
        r, f = np.meshgrid(span(-21, 70, 1.85*s), span(-17, 172, 3.9*s))
        x = (361+.85*f-r/.7).ravel()
        y = (800+f).ravel()
        return np.vstack((np.c_[u[on], v[on]], np.c_[x,y], np.c_[-x,y])), (12, 4)
    if name.startswith('Rear bumper'):
        p = spacing(0, [(528, 26), (720, 11), (923, 7.5), (993, 4.5), (1310, 11), (1530, 15)], s)
        h = spacing(246, [(425, 9), (496, 6), (589, 3.8), (688, 5), (927, 10)], s)
        u, v = cross(p, h)
        return np.c_[u.ravel(), v.ravel()], (12, 6)
    if name.startswith('Lower sill'):
        u, v = rows(span(zmin, zmax, 3.8*s), 28)
        return np.c_[u.ravel(), v.ravel()], (24, 4)
    if name.startswith(('Front wing', 'Roof frame')):
        u, v = rows(span(zmin, zmax, 8.2*s), 11.7)
        # Run a fan concentric with the lip where curvature changes rapidly.
        cx = hub if name.startswith('Front') else -hub
        r = rho(u, v)
        on = (r >= 667) | (v <= 362)
        bands = spacing(482, [(548, 5.3), (663, 6.9)], s)
        a, d = np.meshgrid(span(0, np.pi, .022*s)[1:-1], bands)
        c, t = arch_unit(a)
        x = cx + d*c
        y = 360 + 428/431*d*t
        return np.vstack((np.c_[u[on], v[on]], np.c_[x.ravel(), y.ravel()])), (9, 9)
    if name.startswith(('Front door', 'Rear door')):
        z = spacing(305, [(337, 7), (390, 2.75), (487, 8), (524, 3.8), (640, 13),
                         (839, 18), (952, 8), (972, 4), (997, 2.7), (1100, 8), (1142, 5)], s)
        u, h = rows(z, 21)
        v = h-.034*u*fade(369, 504, h)
        v += (belt(u)-1118+.034*u)*fade(638, 833, h)
        # Tight circles of support around the recessed handle.
        x0, z0 = (-135, 1018) if name.startswith('Front') else (-1140, 1059)
        a, r = np.meshgrid(span(0, 2*np.pi, .104*s)[:-1], span(.1, 1.07, .069*s))
        x = r*118*np.cos(a)
        y = r*51*np.sin(a)-.046*x
        good = np.hypot((u-x0)/118, (v-z0+.046*(u-x0))/51) > 1.1
        return np.vstack((np.c_[u[good], v[good]], np.c_[x0+x.ravel(), z0+y.ravel()])), (21, 6)
    raise ValueError(f'Unknown sheet {name}')


def sheet(P, guides, distance, s):
    loops = sh.orient_polygons(P.simplify(.085*s*s))
    border, edges, holes = [], [], []
    for i, ring in enumerate([loops.exterior, *loops.interiors]):
        q = np.asarray(sh.segmentize(ring, 10*s).coords)[:-1]
        ids = np.arange(len(q)) + len(border)
        edges.extend(zip(ids, np.roll(ids, -1)))
        border.extend(q)
        if i:
            holes.append(sh.Polygon(ring).representative_point().coords[0])
    b = np.asarray(border)
    scale = np.array(distance)*s
    sh.prepare(P)
    pts = guides[sh.contains_xy(P, *guides.T)]
    pts = pts[cKDTree(b/scale).query(pts/scale)[0] > .28]
    # A cross section is sampled more densely than the length of a crease.
    # Using the same ratio to triangulate avoids diagonals across the crease.
    info = dict(vertices=np.vstack((b, pts))/scale, segments=np.array(edges, dtype='i'))
    if holes:
        info['holes'] = holes/scale
    out = triangle.triangulate(info, 'pQY')
    return out['vertices']*scale, out['triangles']


def sample(name, F, P, level, frame):
    s = 1 if not level else 2.38
    if 'arch • painted lip' in name:
        uv, t = arch(hub if name.startswith('Front') else -hub, s)
    else:
        layout = guides(name, F, P.bounds, s)
        uv, t = sheet(P, *layout, s)
    u, z = uv.T
    p = F(u, z, 0)
    _, _, n, sign = frame(F, u, z, 0)
    p, n = fit(p, n)
    v = p[:, [0,2,1]]*[.001, .001, -.001]
    n = n[:, [0,2,1]]*[1,1,-1]
    if sign < 0:
        t = t[:, ::-1]
    # Each triangle must face the analytic normal, even at the acute corners
    # around the lamps and the leading edge of the bonnet.
    a, b, c = v[t].transpose(1, 0, 2)
    facing = (np.cross(b-a, c-a)*n[t].mean(axis=1)).sum(axis=1)
    if not np.all(facing > 0):
        raise ValueError(f'Invalid or inverted triangle in L{level} {name}')
    return v, n, t


def write_panels(directory, name, suffix, mirror, F, P, frame):
    """Write positions, analytic normals and indices in game axes (metres)."""
    if name not in PAIRED and name not in CENTRAL:
        return
    directory.mkdir(exist_ok=True)
    for level in (0, 1):
        v, n, t = sample(name, F, P, level, frame)
        key = f'{level}-{name}'
        # The two quarter panels have different cuts for the filler flap.
        # The script supplies each separately, already facing its own side.
        if mirror:
            np.savez(directory/f'{key}.R.npz', v=v*[1, 1, -1], n=n*[1, 1, -1], t=t[:, ::-1])
        side = '.L' if mirror else suffix
        np.savez(directory/f'{key}{side}.npz', v=v, n=n, t=t)
