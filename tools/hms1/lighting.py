"""Deterministic outdoor IBL comparison in linear radiance."""
import subprocess

import numpy as np
from PIL import Image, ImageDraw
from scipy.stats import qmc

from material import geometry, model, unit, widths

SIZE = 192
ROW = SIZE + 22
SUN = unit(np.array([-.58, .50, .82]))
SUN_POWER = np.array([3.5, 3.28, 2.95])


def environment(world):
    # Diffuse skylight dome, pale horizon haze, dark distant ridge and warm ground.
    y = world[..., 1:2]
    az = np.arctan2(world[..., :1], world[..., 2:3])
    haze = np.exp(-3.8*np.maximum(y, 0))
    sky = (1-haze)*np.array([.18, .38, .74]) + haze*np.array([.92, 1.04, 1.13])
    ground = np.array([.19, .145, .103])*(.85+.15*np.cos(2*az))
    ridge = .018+.018*np.sin(4*az)+.009*np.cos(13*az)
    ground = np.where(y > -.055, ground*.50, ground)
    mix = np.clip((y-ridge)/.018, 0, 1)
    return mix*sky + (1-mix)*ground


def sphere():
    y, x = np.mgrid[-SIZE//2:SIZE//2, -SIZE//2:SIZE//2] + .5
    x, y = x/(SIZE*.476), -y/(SIZE*.476)
    mask = x*x+y*y < 1
    n = np.column_stack((x[mask], y[mask], np.sqrt(1-x[mask]**2-y[mask]**2)))
    tangent = unit(np.cross([0,1,0], n))
    return mask, np.stack([tangent, np.cross(n, tangent), n], axis=1)


def ggx_pdf(h, vh, axes):
    ax, ay = axes
    den = (h[:,0]/ax)**2 + (h[:,1]/ay)**2 + h[:,2]**2
    return h[:,2]/(4*np.pi*ax*ay*den**2*np.maximum(vh, 1.e-12))


def sample_model(view, uv, p):
    """Balance cosine and both GGX NDF proposals, including rejected samples."""
    a, b = (widths(p[4], p[17]), widths(p[6], 0.))
    u, phi, strategy = uv[:,0], 2*np.pi*uv[:,1], uv[:,2]
    ax, ay = np.where((strategy < .65)[:,None], a, b).T
    slope = np.sqrt(u/(1-u))
    half = unit(np.column_stack([ax*slope*np.cos(phi), ay*slope*np.sin(phi), np.ones(len(u))]))
    light = 2*np.sum(view*half,axis=1)[:,None]*half-view
    cosine = strategy < .2
    light[cosine] = np.column_stack([np.sqrt(u)*np.cos(phi), np.sqrt(u)*np.sin(phi), np.sqrt(1-u)])[cosine]
    gvalid = light[:,2] > 0
    l, v = light[gvalid], view[gvalid]
    h = unit(v+l)
    vh = np.sum(v*h,axis=1)
    pdf = .2*l[:,2]/np.pi + .45*ggx_pdf(h,vh,a) + .35*ggx_pdf(h,vh,b)
    return light, gvalid, pdf


def render_row(name, cache, preset, before, source, reference):
    mask, frame = sphere()
    view = frame[:,:,2]
    variants = [None, before, preset]
    result = np.zeros((len(variants),len(view),3))
    # Common Sobol sequence and deterministic shift per pixel remove coherent
    # quadrature bands. Each evaluator importance-samples its own BRDF.
    sequence = qmc.Sobol(3, scramble=True, seed=47).random_base2(7)
    shifts = np.random.default_rng(433).random((len(view),3))
    for start in range(0,len(view),512):
        section = slice(start,min(start+512,len(view)))
        local = frame[section]
        uv = ((sequence[None,:,:]+shifts[section,None,:])%1).reshape(-1,3)
        v = np.repeat(view[section],len(sequence),axis=0)
        for i, mat in enumerate(variants):
            if mat is None and source:
                dirs = np.column_stack([v,uv[:,:2]]).astype(np.float32)
                out = subprocess.run([cache/"evaluate", cache/(source+"_rgb.bsdf"), "sample"],
                                     input=dirs.tobytes(), stdout=subprocess.PIPE, check=True)
                light, weight = np.split(np.frombuffer(out.stdout,np.float32).reshape(-1,6),2,axis=1)
            else:
                if mat is None:
                    mat = preset  # Same importance PDF; evaluate the independent analytic BRDF.
                light, hit, pdf = sample_model(v,uv,mat)
                weight = np.zeros_like(v)
                val = reference(name,cache,v[hit],light[hit]) if i == 0 else model(mat,geometry(v[hit],light[hit]))
                weight[hit] = val/pdf[:,None]
            world = np.einsum("pst,ptw->psw",light.reshape(len(local),-1,3),local)
            result[i,section] = (weight.reshape(len(local),-1,3)*environment(world)).mean(axis=1)
    # Direct beam is separate from the sky integral; identical for both columns.
    light = frame @ SUN
    hit = light[:,2] > 0
    result[0,hit] += reference(name,cache,view[hit],light[hit])*SUN_POWER
    for i, mat in enumerate(variants[1:], 1):
        result[i,hit] += model(mat,geometry(view[hit],light[hit]))*SUN_POWER
    out = Image.new("RGB",(SIZE*len(variants),ROW),"#283239")
    for i, rgb in enumerate(result):
        mapped = rgb/(1+rgb)
        srgb = np.where(mapped<=.0031308,12.92*mapped,1.055*mapped**(1/2.4)-.055)
        pixels = np.empty((SIZE,SIZE,3),dtype=np.uint8)
        pixels[:] = [63,73,79]
        pixels[mask] = np.rint(255*srgb)
        out.paste(Image.fromarray(pixels),(SIZE*i,22))
    ImageDraw.Draw(out).text((6,4),name+(" (RGL)" if source else " (analytic)"),fill="white")
    return out
