"""Final K3 cross sections shared by the shell, glazing and cabin trim (mm)."""
import numpy as np
from scipy.interpolate import CubicSpline


hub = 1432.
arch_n = 2.235


def arch_unit(angle):
    """Unit superellipse shared by the wheel cut, lip and radial support rows."""
    c, s = np.cos(angle), np.sin(angle)
    r = (np.abs(c)**arch_n + np.abs(s)**arch_n)**(-1/arch_n)
    return r*c, r*s


def rho(x, z):
    return (np.abs((np.abs(x)-hub)/431)**arch_n
            + np.abs(np.maximum(0, z-360)/428)**arch_n)**(1/arch_n)*431


def belt(u):
    return 1118 - .045*u + .000003*u*u


def fade(a, b, x):
    """A blend with zero slope and curvature at both ends."""
    t = np.clip((x-a)/(b-a), 0, 1)
    return t**3 * (10+t*(6*t-15))


def stations(pairs):
    heights, values = zip(*pairs)
    return CubicSpline(heights, values, bc_type='clamped')


# Fractional draw-in along the posts and at the two lower bumper corners.
# The upper curve begins above the arches. The lower one begins behind the axle.
canopy = stations([(699, 0), (813, .003), (892, .015), (998, .046),
                   (1104, .095), (1183, .114), (1280, .118), (1390, .126),
                   (1460, .114), (1530, .085), (1585, .067), (1700, .054)])
apron = stations([(0, .12), (251, .092), (335, .076), (450, .056), (538, .04),
                  (660, .027), (808, .022), (924, .014), (1050, .002), (1152, 0)])
# The split lamp, gate shut and bumper end in a much flatter transverse plane.
# Hold the lens width steady across the two bars and the outer upright.
gate = stations([(0, .123), (280, .105), (487, .072), (722, .051), (848, .064),
                 (921, .07), (1014, .07), (1101, .072), (1214, .086),
                 (1360, .104), (1490, .096), (1600, .067), (1700, .054)])
# Height gain from the sill up through the tailgate, fading out at the roof.
rise = stations([(0, 84), (244, 81), (354, 71), (515, 57), (669, 47), (822, 38),
                 (995, 23), (1107, 14), (1200, -10), (1300, -15), (1452, -12),
                 (1555, -6), (1620, 0)])


def blend(a, b, x):
    """Quintic ramp with its slope, flat at both ends."""
    t = np.clip((x - a) / (b - a), 0, 1)
    return t**3 * (10 + t * (6*t - 15)), 30*t**2 * (1-t)**2 / (b-a)


def taper(x, z):
    """Fraction of the half-width removed from the outer skin and its slopes."""
    upper, du = blend(325, -1950, x)
    lower, dl = blend(-1460, -1915, x)
    aft, da = blend(-1980, -2266, x)
    top = np.maximum(z, 699)
    bottom = np.minimum(z, 1152)
    side_taper = canopy(top)*upper + apron(bottom)*lower
    amount = (1-aft)*side_taper + aft*gate(z)
    dz = (1-aft)*(canopy(top, 1)*upper + apron(bottom, 1)*lower) + aft*gate(z, 1)
    dx = (1-aft)*(canopy(top)*du + apron(bottom)*dl) + da*(gate(z)-side_taper)
    return amount, dx, dz


def fit(points, normals):
    x, y, z = points.T
    if x.min() >= 325:
        return points, normals

    tail, dt = blend(-1550, -2074, x)
    height = np.minimum(z, 1620)
    side, ds = blend(280, 650, np.abs(y))
    amount, dx, dz = taper(x, z)
    surface = np.column_stack((x, y*(1-side*amount), z + rise(height)*tail))
    if normals is None:
        return surface, None

    # Transport the authored normals by the inverse transpose of this section.
    # X is unchanged and Z is independent of Y, so the solve is triangular.
    nx, ny, nz = np.asarray(normals).reshape(-1, 3).T
    ny = ny / (1 - (side + np.abs(y)*ds)*amount)
    nz = (nz + ny*y*side*dz) / (1 + rise(height, 1)*tail)
    nx = nx + ny*y*side*dx - nz*rise(height)*dt
    n = np.column_stack((nx, ny, nz))
    return surface, n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
