"""Fit HMS1 reflection presets. All reference and model values are linear RGB * N.L."""
import argparse
import hashlib
import json
import subprocess
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
from scipy.optimize import minimize
from scipy.stats import qmc

HERE = Path(__file__).resolve().parent
FILES = {
    "Fine flake": "irid_flake_paint1_fine",
    "Pearl flake": "irid_flake_paint2",
    "Military green wrap": "cm_military_green",
    "Brushed alloy": "aniso_brushed_aluminium_1",
}
# Linear RGB, metalness, perceptual roughness. These are authored baselines.
BASELINES = {
    "Tire rubber": ([.024, .022, .021], 0, .82),
    "Black trim": ([.032, .032, .032], 0, .65),
    "Cabin liner": ([.016, .014, .012], 0, .96),
    "Glass reflection": ([0, 0, 0], 0, .07),
}


def unit(v):
    return v / np.linalg.norm(v, axis=-1, keepdims=True)


def direction(z, azimuth):
    radius = np.sqrt(1 - z*z)
    return np.column_stack((radius*np.cos(azimuth), radius*np.sin(azimuth), z))


def sample(seed, power):
    u = qmc.Sobol(6, scramble=True, seed=seed).random_base2(power)
    view = direction(np.sqrt(u[:, 0]), 2*np.pi*u[:, 1])
    light = direction(np.sqrt(u[:, 2]), 2*np.pi*u[:, 3])
    # Add grazing views and log-spaced half-angle slopes near the mirror ray.
    grazing = u[:, 4] < .25
    view[grazing] = direction(.01 + .24*u[grazing, 0], 2*np.pi*u[grazing, 1])
    mirror = u[:, 5] < .5
    half = direction(1 / np.sqrt(1 + 10**(-6 + 6*u[:, 2])), 2*np.pi*u[:, 3])
    light[mirror] = (2*np.sum(view*half, axis=1)[:, None]*half-view)[mirror]
    valid = light[:, 2] > .001
    return view[valid], light[valid]


def geometry(view, light):
    half = unit(view+light)
    return (view[:, 2:3], light[:, 2:3], half[:, 2:3],
            np.clip(np.sum(view*half, axis=1)[:, None], 0, 1))


def fresnel(cosine, f0=.04):
    return f0 + (1-f0)*(1-cosine)**5


def ggx(g, roughness):
    # D * G / (4*N.V), including N.L; separable exact Smith G1.
    v, l, h, _ = g
    a2 = roughness**4
    d = a2 / (np.pi*((1-h*h) + h*h*a2)**2)
    def smith_den(c):
        return c + np.sqrt(c*c + a2*(1-c*c))
    return d*l / (smith_den(v)*smith_den(l))


def model(p, g):
    v, l, _, vh = g
    color = p[:3] + (p[7:10]-p[:3])*(1-vh)**p[10]
    f = fresnel(vh, .04 + p[3]*(color-.04))
    base = ggx(g, p[4])*f + (1-f)*(1-p[3])*color*l/np.pi
    trans = (1-p[5]*fresnel(v))*(1-p[5]*fresnel(l))
    return trans*base + p[5]*fresnel(vh)*ggx(g, p[6])


def parameters(rgb, metallic, rough):
    return np.array([*rgb, metallic, rough, 0., .2, *rgb, 1.])


def reference(name, cache, view, light):
    if name in FILES:
        data = cache / (FILES[name] + "_rgb.bsdf")
        directions = np.column_stack((view, light)).astype(np.float32)
        result = subprocess.run([cache/"evaluate", data], input=directions.tobytes(),
                                stdout=subprocess.PIPE, check=True)
        rgb = np.frombuffer(result.stdout, np.float32).reshape(len(view), 3)
    elif name == "Chrome":
        # Complex Fresnel at Johnson & Christy Cr wavelengths 617, 549, 451 nm.
        g = geometry(view, light)
        c = g[3]
        eta = np.array([3.17+3.30j, 3.18+3.33j, 2.33+3.14j])
        transmitted = np.sqrt(1 - (1-c*c)/eta**2)
        rs = (c-eta*transmitted)/(c+eta*transmitted)
        rp = (eta*c-transmitted)/(eta*c+transmitted)
        rgb = ggx(g, .075)*.5*(abs(rs)**2 + abs(rp)**2)
    else:
        # Single dielectric interface over Lambertian red pigment.
        v, l, _, vh = g = geometry(view, light)
        rgb = (ggx(g, .16)*fresnel(vh) + (1-fresnel(v))*(1-fresnel(l))
               * np.array([.36, .018, .012])*l/np.pi)
    if not np.all(np.isfinite(rgb)) or np.any(rgb < 0):
        raise ValueError(f"Invalid reference radiance for {name}")
    return rgb


def perceptual(x):
    return np.log1p(x/.01)


def fit(name, g, target):
    flake = "flake" in name
    alloy = name in ("Brushed alloy", "Chrome")
    bounds = [(0, 1)]*4 + [(.045, 1), (0, 1), (.045, 1)] + [(0, 1)]*3 + [(.15, 8)]
    p = parameters([.1]*3, float(alloy or flake), .35)
    active = [0, 1, 2, 4]
    if not alloy:
        active.extend([5, 6])
    if flake:
        active.extend([3, 7, 8, 9, 10])
    def expand(x):
        full = p.copy()
        full[active] = x
        if not flake:
            full[7:10] = full[:3]
        return full
    expected = perceptual(target)
    def loss(x):
        return np.mean((perceptual(model(expand(x), g))-expected)**2)
    candidates = []
    for rough, coat in [(.18, .1), (.5, .32)]:
        p[4] = rough
        if not alloy:
            p[5:7] = [.7, coat]
        res = minimize(loss, p[active], bounds=[bounds[i] for i in active],
                       method="L-BFGS-B", options={"maxiter": 600, "ftol": 1e-10})
        if res.success:
            candidates.append((res.fun, expand(res.x)))
    if not candidates:
        raise RuntimeError(f"{name}: optimization failed: {res.message}")
    return min(candidates, key=lambda item: item[0])[1].astype(np.float32)


def strip(name, cache, p):
    # Orthographic sphere, local tangent follows latitude; two directional lights.
    y, x = np.mgrid[-80:80, -80:80] + .5
    x, y = x/76, -y/76
    mask = x*x + y*y < 1
    n = np.column_stack((x[mask], y[mask], np.sqrt(1-x[mask]**2-y[mask]**2)))
    tangent = unit(np.cross([0, 1, 0], n))
    frame = np.stack((tangent, np.cross(n, tangent), n), axis=1)
    view = frame[:, :, 2]
    pair = np.zeros((2, len(n), 3))
    for axis, strength in [([-.6, .8, 1], 3.), ([1, .2, -.2], 1.5)]:
        light = frame @ unit(np.array(axis))
        hit = light[:, 2] > 0
        pair[0, hit] += strength*reference(name, cache, view[hit], light[hit])
        pair[1, hit] += strength*model(p, geometry(view[hit], light[hit]))
    out = Image.new("RGB", (320, 184), "#202020")
    for i, rgb in enumerate(pair):
        mapped = rgb/(1+rgb)
        srgb = np.where(mapped <= .0031308, 12.92*mapped, 1.055*mapped**(1/2.4)-.055)
        pixels = np.full((160, 160, 3), 32, np.uint8)
        pixels[mask] = np.rint(255*srgb)
        out.paste(Image.fromarray(pixels), (160*i, 24))
    kind = "RGL" if name in FILES else "analytic"
    ImageDraw.Draw(out).text((4, 4), f"{name} ({kind})", fill="white")
    return out


def wgsl(rows):
    def number(x):
        return np.format_float_positional(np.float32(x), unique=True, trim="0")
    def vec(rgb):
        return "vec3f(" + ", ".join(map(number, rgb)) + ")"
    lines = ["""struct OemMaterial {
    baseColor: vec3f,
    metallic: f32,
    roughness: f32,
    coatWeight: f32,
    coatRoughness: f32,
    flopColor: vec3f,
    flopPower: f32,
}""", f"const OEM_MATERIALS = array<OemMaterial, {len(rows)}>("]
    for name, p in rows.items():
        fields = [vec(p[:3]), *map(number, p[3:7]), vec(p[7:10]), number(p[10])]
        lines.append(f"    OemMaterial({', '.join(fields)}), // {name}")
    return "\n".join([*lines, ");", ""])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", required=True, type=Path)
    parser.add_argument("--out", default=HERE/"results", type=Path)
    args = parser.parse_args()
    for line in (HERE/"SHA256SUMS").read_text().splitlines():
        digest, filename = line.split()
        if hashlib.sha256((args.cache/filename).read_bytes()).hexdigest() != digest:
            raise ValueError(f"Measurement checksum mismatch: {filename}")
    train, test = sample(131, 12), sample(881, 14)
    rows, metrics, strips = {}, {}, []
    for name in [*FILES, "Solid gloss", "Chrome"]:
        p = fit(name, geometry(*train), reference(name, args.cache, *train))
        rows[name] = p
        actual = reference(name, args.cache, *test)
        predicted = model(p, geometry(*test))
        difference = predicted-actual
        grazing = np.minimum(test[0][:, 2], test[1][:, 2]) < np.cos(np.deg2rad(75))
        metrics[name] = {"source": FILES.get(name, "synthetic"), "test_samples": len(actual),
                         "grazing_samples": int(sum(grazing))}
        for label, mask in [("all", slice(None)), ("grazing", grazing)]:
            for domain, err in [("linear", difference), ("log", perceptual(predicted)-perceptual(actual))]:
                metrics[name][label+"_"+domain+"_rmse"] = float(np.sqrt(np.mean(err[mask]**2)))
        strips.append(strip(name, args.cache, p))
    for name, baseline in BASELINES.items():
        rows[name] = parameters(*baseline)
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out/"oem.wgsl").write_text(wgsl(rows))
    (args.out/"residuals.json").write_text(json.dumps(metrics, indent=2)+"\n")
    sheet = Image.new("RGB", (320, 24+184*len(strips)), "#202020")
    draw = ImageDraw.Draw(sheet)
    draw.text((5, 4), "Reference", fill="white")
    draw.text((165, 4), "HMS1 fit", fill="white")
    for i, row in enumerate(strips):
        sheet.paste(row, (0, 24+i*184))
    sheet.save(args.out/"comparison.png")


if __name__ == "__main__":
    main()
