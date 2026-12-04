"""HMS1 radiance for unit incident light in an orthonormal tangent frame."""
import numpy as np


def unit(v):
    return v / np.linalg.norm(v, axis=-1, keepdims=True)


def geometry(view, light):
    half = unit(view+light)
    return (view[:, 2:3], light[:, 2:3], half[:, 2:3],
            np.clip(np.sum(view*half, axis=1)[:, None], 0, 1),
            half[:, :1]**2, half[:, 1:2]**2,
            view[:, :1]**2, view[:, 1:2]**2, light[:, :1]**2, light[:, 1:2]**2)


def fresnel(c, f0=.04):
    return f0 + (1-f0)*(1-c)**5


def widths(roughness, anisotropy):
    aspect = np.sqrt(1 - .995*abs(anisotropy))
    wide, narrow = roughness**2/aspect, roughness**2*aspect
    return (wide, narrow) if anisotropy >= 0 else (narrow, wide)


def ggx(g, roughness, anisotropy=0.):
    v, l, h, _, hx, hy, vx, vy, lx, ly = g
    ax, ay = widths(roughness, anisotropy)
    shape = hx/ax**2 + hy/ay**2 + h*h
    d = 1/(np.pi*ax*ay*shape**2)
    sv = v + np.sqrt(v*v + vx*ax**2 + vy*ay**2)
    sl = l + np.sqrt(l*l + lx*ax**2 + ly*ay**2)
    return d*l/(sv*sl)


def film(g, thickness, ior, f0):
    # First harmonic of the optical path series, integrated in XYZ.
    # Flat coatings use Snell's law at the reflecting microfacet. A signed
    # fit parameter selects diffractive pigments in the catalog search only.
    # The packed record exposes an explicit mode and a positive length.
    vh = g[3]
    if thickness < 0:
        opd = -2*thickness*vh*np.sqrt(np.maximum(0, 1-g[2]**2))
    else:
        opd = 2*thickness*np.sqrt(ior**2-1+vh*vh)
    # Fourier response of the Gaussian XYZ fits (Belcour & Barla, sec. 4).
    omega = 2*np.pi*opd*.001
    centers = np.array([1.6810, 1.7953, 2.2084, 2.2399])
    variance = np.array([.0043278, .0093046, .0066121, .0045282])
    response = np.cos(omega*centers)*np.exp(-omega**2*variance)
    # Normalize equal-energy white, so zero path has fringe = (1,1,1).
    x = .8463*response[:,0] + .1537*response[:,3]
    xyz = np.column_stack((x, response[:,1], response[:,2]))
    matrix = np.array([[3.24045,-1.53714,-.49853],[-.96927,1.87601,.04156],[.05564,-.20403,1.05723]])
    fringe = xyz @ (matrix/matrix.sum(axis=1,keepdims=True)).T
    r1 = ((ior-1)/(ior+1))**2
    # Single internal round trip; sign flips for the high-index substrate.
    nbase = (1+np.sqrt(f0))/(1-np.sqrt(np.minimum(f0, .9999)))
    amp = (nbase-ior)/(nbase+ior)
    return np.clip(r1 + (1-r1)**2*amp**2 + 2*np.sqrt(r1)*(1-r1)*amp*fringe, 0, 1)


def parameters(rgb, metallic, rough):
    return np.array([*rgb, metallic, rough, 0., .2, *rgb, 1., 1., 1., 1., 0., 400., 1.5, 0.])


def model(p, g):
    v, l, _, vh = g[:4]
    color = p[:3] + (p[7:10]-p[:3])*(1-vh)**p[10]
    f0 = .04 + p[3]*(color-.04)
    f = fresnel(vh, f0)
    if p[14] > 0:
        f = (1-p[14])*f + p[14]*fresnel(vh, film(g, p[15], p[16], f0))
    base = ggx(g, p[4], p[17])*f + (1-f)*(1-p[3])*color*l/np.pi
    # Beer attenuation along refracted entry and exit paths (coat IOR 1.5).
    trans = (1-p[5]*fresnel(v))*(1-p[5]*fresnel(l))
    if np.any(p[11:14] != 1):
        path = 1.5/np.sqrt(1.25+v*v) + 1.5/np.sqrt(1.25+l*l)
        trans = trans*np.maximum(p[11:14], .001)**(path*p[5])
    return base*trans + p[5]*fresnel(vh)*ggx(g, p[6])
