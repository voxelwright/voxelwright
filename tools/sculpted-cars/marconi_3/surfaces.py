"""Marconi 3 pressings in metres. X points forward, Y left, Z up."""

import numpy as np


def smooth(x, start, end):
    t = np.clip((x - start) / (end - start), 0., 1.)
    return t * t * (3 - 2 * t)


def curve(*stations):
    """Natural cubic through a measured section, with clamped endpoints."""
    x, y = np.array(stations).T
    h = np.diff(x)
    a = np.eye(len(x))
    i = np.arange(1, len(x) - 1)
    a[i, i - 1], a[i, i], a[i, i + 1] = h[:-1], 2 * (h[:-1] + h[1:]), h[1:]
    d = np.linalg.solve(a, np.r_[0., np.diff(np.diff(y) / h), 0.])

    def at(t):
        t = np.clip(t, x[0], x[-1])
        k = np.maximum(0, np.searchsorted(x, t) - 1)
        b = (t - x[k]) / h[k]
        c = 1 - b
        return c*y[k] + b*y[k+1] + h[k]**2*((c**3-c)*d[k] + (b**3-b)*d[k+1])
    return at


# The backlight and the deck share one decreasing tangent until the turned lip.
spine = curve((.28, 1.498), (.48, 1.500), (.85, 1.475), (1.15, 1.425),
              (1.46, 1.349), (1.81, 1.235), (2.06, 1.151), (2.195, 1.117), (2.28, 1.113))
lift = curve((.25, 0), (.6, .004), (1., .017), (1.42, .034), (1.675, .032),
             (1.815, .056), (1.92, .058), (2.06, .046), (2.2, .022), (2.29, .018))


def fastback(s, w, z):
    # Let the curved foot of the backlight run further down the deck. Avoid
    # pulling the fixed rear pillars, seat backs or the tops of the side seals.
    shoulder = smooth(w, .405, .66 + .140*smooth(s, 1.35, 1.77))
    panel = smooth(z, .985, 1.146 - .064*shoulder)
    slide = smooth(s, 1.03, 1.706) * smooth(s, 2.20, 1.776) * (1-shoulder) * panel
    station = s + .086*slide
    breadth = w * (1 + .032 * slide)
    rise = lift(s) * smooth(s, .25, .65) * (1 - shoulder) * panel

    # Limit the correction to the crown. Preserve the turn under the lip.
    raised = z + rise
    crown = spine(station) - (.112 + .098 * smooth(station, 1.56, 2.14)) * breadth**2
    skin = smooth(s, 1.28, 1.589) * smooth(s + .21*w*w, 2.244, 2.095)
    skin *= smooth(w, .696, .455) * smooth(z, 1.021, 1.084)
    return -station, breadth, raised + skin * .046 * np.tanh((crown - raised)/.055)


def flank(x, w, z):
    # Unpress the old double bulge in material coordinates. Preserve the
    # thickness of the door, the rebates and the radii at the panel edges.
    t = z + .038*x*smooth(z, .24, .46)
    old = smooth(x, -.89, -.5)*smooth(x, .925, .53)
    old *= .024*np.exp(-((t-.386)/.045)**2) - .017*np.exp(-((t-.483)/.089)**2)

    # A shallow hollow over a wedge with a tight lower return. Fan it out
    # from the front door and run it into the foot of the rear wheel arch.
    extent = smooth(x, -.891, -.552) * smooth(x, .912, .558)
    width = .40 + .60*smooth(x, .85, -.48)
    h = (z - .397 + .045*x) / width
    lip = .5 * (h + np.hypot(h, .009))
    relief = .010 * np.exp(-((h+.008)/.105)**2) - .036 * (1 - np.exp(-lip/.071)) * np.exp(-(lip/.194)**2)
    k = smooth(w, .779, .851)*smooth(z, .275, .332)*smooth(z, .794, .624)
    return w + k * (extent * relief - old)


def opening(x, z):
    """Locate each vertex along and across the original painted return."""
    front = x > 0
    axle = np.where(front, 1.48475, -1.365)
    base = np.where(front, .431, .426)
    radius = np.where(front, .392, .391)
    r = np.maximum(1.e-6, np.hypot(x-axle, np.maximum(z-base, 0)))
    c = np.maximum(z-base, 0)/r
    depth = r - radius + np.where(front, .026, .030)*c**2
    return axle, base, radius, depth, (x-axle)/r, c


def body(p):
    x, y, z = p.T
    w = np.abs(y)
    height, breadth, length = z.copy(), w.copy(), x.copy()

    rear = (x < -.25) & (z > .959)
    length[rear], breadth[rear], height[rear] = fastback(-x[rear], w[rear], z[rear])

    doors = (abs(x) < 1.) & (w > .779) & (z > .268) & (z < .802)
    breadth[doors] = flank(x[doors], w[doors], z[doors])

    # Follow the upper arc into the flanks. Keep the tread, pivots, sill and
    # lower edge of each tub at their authored coordinates.
    axle = np.where(x > 0, 1.48475, -1.365)
    distance = abs(x - axle)
    arch = smooth(distance, .477, .19) * smooth(w, .71, .904)
    arch *= smooth(z, .29, .595) * smooth(z, .97, .765)
    height -= .033 * arch
    breadth -= .012 * arch
    radius = np.hypot(distance, z-.43)
    crown = np.exp(-((radius-.498)/.086)**2) * smooth(w, .805, .911)
    breadth -= .006 * crown * smooth(z, .41, .685) * smooth(z, .998, .794)
    # The belt climbs gently towards the tail. Its centre stays put by the
    # handle while its ends flow into the shoulders over the wheels.
    belt = smooth(w, .769, .864) * smooth(z, .535, .786) * smooth(z, .981, .844)
    height -= .023 * x * smooth(x, 1.434, .926) * smooth(-x, 2., 1.15) * belt
    # Separate the cut line from the belt and the shoulder. One arc per
    # axle meets two vertical legs, with room for the steered tyre.
    ax, base, rad, d, s, c = opening(x, z)
    band = smooth(abs(d), .122, .009) * smooth(w, .73, .858)*smooth(z, .23, .406)
    length += band*(ax+(rad+d)*s-x)
    height += band*(np.minimum(z, base)-.015+(rad-.041+d)*c-height)
    # Hold the tops of the wings above a shallow centre and draw the lower
    # apron back under the bumper. All inset optics move with their apertures.
    front = smooth(x, 1.22, 2.16)
    height -= .016 * front * smooth(z, .48, .725) * smooth(w, .738, .36)
    shoulders = smooth(x, 1.06, 1.702) * smooth(x, 2.241, 2.018) * smooth(z, .612, .765)
    height += .016 * shoulders * np.exp(-((w-.53+.165*(x-1.75))/.135)**2)
    height += .007 * smooth(x, 1.36, 1.88) * smooth(z, .58, .823) * np.exp(-((w-.72)/.147)**2)
    height += .016 * smooth(x, 1.83, 2.13) * smooth(z, .401, .22)
    length -= .021 * smooth(x, 1.99, 2.241) * smooth(z, .423, .25)

    # Tuck the lower rear corners in towards the valance.
    height += .028 * smooth(-x, 1.65, 2.25) * smooth(z, .55, .23)
    breadth -= .017 * smooth(-x, 1.67, 2.10) * smooth(z, .56, .22) * smooth(w, .58, .89)
    return np.column_stack((length, np.sign(y)*breadth, height))


def alloy(p):
    """Carry the face, barrel and brake together. Blend back on the sidewall."""
    radius = np.hypot(p[:, 0], p[:, 2])
    scale = 1 + .053 * smooth(radius, .334, .26)
    return p * np.column_stack((scale, np.ones_like(scale), scale))


def unit(v):
    return v / np.maximum(1.e-12, np.linalg.norm(v, axis=-1, keepdims=True))


def reshape(p, n, form):
    """Transport split normals by the cofactor of the same local deformation."""
    q = form(p)
    axes = np.eye(3) * .00005
    a, b, c = [form(p+d) - form(p-d) for d in axes]
    normal = (np.cross(b, c)*n[:, :1] + np.cross(c, a)*n[:, 1:2] + np.cross(a, b)*n[:, 2:])
    return q, unit(normal)


def reflections(pos, n):
    """Fair the highlight across long pressings without blurring the creases.

    Fit a local linear normal field in the tangent plane. An ordinary average
    pulls the reflection towards whichever side has more vertices near a seam.
    Only points on the same sheet, facing the same way, can contribute.
    """
    from mathutils.kdtree import KDTree
    tree = KDTree(len(pos))
    for i, point in enumerate(pos):
        tree.insert(point, i)
    tree.balance()
    out = n.copy()
    for start in range(0, len(pos), 2048):
        take = slice(start, start+2048)
        p, axis = pos[take], n[take]
        neighbours = np.array([[j for _, j, _ in tree.find_n(pt, 42)] for pt in p])
        delta = pos[neighbours] - p[:, None]
        normals = n[neighbours]
        d = np.linalg.norm(delta, axis=-1)
        along = (delta*axis[:, None]).sum(-1)
        angle = (normals*axis[:, None]).sum(-1)
        weights = np.exp(-(d/.031)**2 - (along/.0034)**2 - ((1-angle)/.021)**2)
        x = unit(np.cross(axis, np.where(abs(axis[:, :1]) > .9, [0, 1, 0], [1, 0, 0])))
        basis = np.stack((x, np.cross(axis, x)), axis=-1)
        uv = (delta @ basis) / .031
        moments = (uv * weights[:, :, None]).transpose(0, 2, 1)
        slope = np.linalg.solve(moments @ uv + np.eye(2)*.001, moments.sum(2, keepdims=True))
        kernel = weights[:, :, None] * (1 - uv @ slope)
        smooth_normal = unit((kernel * normals).sum(1))
        out[take] = unit(.92*smooth_normal + .08*axis)
    return out
