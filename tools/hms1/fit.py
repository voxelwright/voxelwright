"""Fit HMS1 reflection presets. All reference and model values are linear RGB * N.L."""
import argparse
import hashlib
import json
import subprocess
from pathlib import Path

from lighting import render_row, ROW, SIZE
from material import fresnel, geometry, ggx, model, parameters, unit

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
        g = geometry(view, light)
        v, l, _, vh = g[:4]
        rgb = (ggx(g, .16)*fresnel(vh) + (1-fresnel(v))*(1-fresnel(l))
               * np.array([.36, .018, .012])*l/np.pi)
    if not np.all(np.isfinite(rgb)) or np.any(rgb < 0):
        raise ValueError(f"Invalid reference radiance for {name}")
    return rgb


def perceptual(x):
    return np.log1p(x/.01)


def training(seed, count, coaxial_slices=True):
    # Equal accepted counts after rejecting below-horizon reflected rays.
    u = qmc.Sobol(6, scramble=True, seed=seed).random_base2(int(np.ceil(np.log2(count)))+1)
    z = np.where(u[:, 4] < .25, .01+.24*u[:, 0], np.sqrt(u[:, 0]))
    v = direction(z, 2*np.pi*u[:, 1])
    angle = np.deg2rad(15)*u[:, 2]**2
    h = direction(np.cos(angle), 2*np.pi*u[:, 3])
    near_view = v.copy()
    coaxial = (u[:, 5] < .2) & coaxial_slices
    near_view[coaxial] = h[coaxial]
    near = 2*np.sum(near_view*h, axis=1)[:, None]*h-near_view
    far = direction(np.sqrt(u[:, 2]), 2*np.pi*u[:, 3])
    far[coaxial] = v[coaxial]
    ok = near[:, 2] > 0
    wide = unit(v+far)[:, 2] < np.cos(np.deg2rad(15))
    n = count//2
    return np.vstack([near_view[ok][:n], v[wide][:n]]), np.vstack([near[ok][:n], far[wide][:n]])


def fit(name, g, target):
    flake = "flake" in name
    metal = name in ("Brushed alloy", "Chrome")
    active = [0, 1, 2, 4]
    if name != "Chrome":
        active += [5, 6]
    if flake:
        active += [3, 14, 15, 16]
    if name == "Military green wrap":
        active += [11, 12, 13]
    if name == "Brushed alloy":
        active += [3, 7, 8, 9, 10, 17]
    bounds = [(0, 1)]*4 + [(.035, 1), (0, 1), (.035, 1)] + [(0, 1)]*3 + [(.15, 8)] + [(.05, 1)]*3 + [(0, 1), (-2.4, 2.4), (1.01, 2.3), (-1., 1.)]
    expected = np.cbrt(target.astype(float))
    weight = (.1+.9*g[1])*(1 + 2*np.exp(-2*(1-g[2])/np.deg2rad(2)**2))
    if name == "Military green wrap":
        weight *= 1 + 4*g[3]**100
    weight /= np.mean(weight)
    # Scaled residual gives body and specular samples comparable influence.
    # Offset keeps dark measured channels finite. Difference is in cube-root space.
    scale = .12 + expected
    seed = parameters([.35]*3 if metal else [.03]*3, float(metal or flake), .3)
    seed[5:7] = [0, .18] if name == "Chrome" else [.5, .14]
    if name == "Brushed alloy":
        seed[17] = .98
    if flake:
        seed[14:17] = [.95, .5, 1.4]
    def expand(x):
        p = seed.copy()
        p[active] = x
        if name != "Brushed alloy":
            p[7:10] = p[:3]
        p[15] *= 1000 if flake else 1
        return p
    def loss(x):
        pred = np.cbrt(model(expand(x), g)+1.e-12)
        err = (pred-expected)/scale
        # Pseudo-Huber, quadratic near zero and linear for large residuals.
        val = np.mean(weight*(np.sqrt(err**2+.12**2)-.12))
        if flake:
            # Isolate spectral shape from brightness for pigment identification.
            chroma = (pred-pred.mean(axis=1, keepdims=True)) - (expected-expected.mean(axis=1, keepdims=True))
            val += np.mean(np.abs(chroma)/(.06+expected.mean(axis=1, keepdims=True)))
        return val
    starts = []
    if flake:
        # Interference is periodic in thickness. Screen optical paths before local fitting.
        for d in np.r_[np.linspace(-1.8, -.15, 49), np.linspace(.10, 2.4, 49)]:
            for ior in [1.12, 1.45, 1.85]:
                seed[15:17] = [d, ior]
                x = seed[active].copy()
                starts.append((loss(x), x))
        chosen = []
        for sign in [-1, 1]:
            family = []
            for _, x in sorted(starts, key=lambda it: it[0]):
                if sign*x[-2] > 0 and all(abs(x[-2]-y[-2]) > .10 for y in family):
                    family.append(x)
                if len(family) == 4:
                    break
            chosen.extend(family)
    else:
        chosen = [seed[active].copy()]
        seed[4] = .14
        if name != "Chrome":
            seed[5:7] = [.8, .36]
        chosen.append(seed[active].copy())
    fits = []
    for x in chosen:
        limits = [bounds[i] for i in active]
        if flake:
            limits[-2] = (-2.4, -.05) if x[-2] < 0 else (.05, 2.4)
        res = minimize(loss, x, bounds=limits, method="L-BFGS-B",
                       options={"maxiter": 350, "ftol": 2e-9, "maxls": 35})
        if res.success:
            fits.append((res.fun, expand(res.x)))
    if not fits:
        raise RuntimeError(f"{name}: optimization failed: {res.message}")
    return min(fits, key=lambda item: item[0])[1]


HALF_PAIRS = [(3,5), (7,8), (9,10), (11,12), (13,14), (16,17)]


def quantize(p):
    q = p.astype(np.float32)
    for pair in HALF_PAIRS:
        q[list(pair)] = q[list(pair)].astype(np.float16)
    return q.astype(float)


def wgsl(rows):
    def number(x):
        return np.format_float_positional(np.float32(x), unique=True, trim="0")
    lines = [(HERE/"shader.wgsl").read_text(), f"const OEM_MATERIALS = array<OemMaterial, {len(rows)}>("]
    for name, q in rows.items():
        fields = ["vec3f(" + ", ".join(map(number, q[:3])) + ")", *map(number,q[[4,15,6]])]
        for pair in HALF_PAIRS:
            packed = q[list(pair)].astype("<f2").tobytes()
            fields.append(f"0x{int.from_bytes(packed,'little'):08x}u")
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
    test = sample(881, 14)
    rows, metrics, strips = {}, {}, []
    baseline = json.loads((HERE/"baseline.json").read_text())
    for name in [*FILES, "Solid gloss", "Chrome"]:
        train = training(131, 4096, name == "Military green wrap")
        p = quantize(fit(name, geometry(*train), reference(name, args.cache, *train)))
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
        before = np.r_[baseline[name], parameters([0,0,0],0,.5)[11:]]
        metrics[name]["before_log_rmse"] = float(np.mean((perceptual(model(before, geometry(*test))) - perceptual(actual))**2)**.5)
        metrics[name]["train_specular_pairs"] = int(np.sum(geometry(*train)[2] >= np.cos(np.deg2rad(15))))
        metrics[name]["train_pairs"] = len(train[0])
        strips.append(render_row(name, args.cache, p, before, FILES.get(name), reference))
    for name, baseline in BASELINES.items():
        rows[name] = quantize(parameters(*baseline))
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out/"oem.wgsl").write_text(wgsl(rows))
    (args.out/"residuals.json").write_text(json.dumps(metrics, indent=2)+"\n")
    sheet = Image.new("RGB", (SIZE*3, 24+ROW*len(strips)), "#202020")
    draw = ImageDraw.Draw(sheet)
    draw.text((5, 4), "Reference", fill="white")
    draw.text((SIZE+5, 4), "Previous HMS1", fill="white")
    draw.text((2*SIZE+5, 4), "Upgraded HMS1", fill="white")
    for i, row in enumerate(strips):
        sheet.paste(row, (0, 24+i*ROW))
    sheet.save(args.out/"comparison.png")


if __name__ == "__main__":
    main()
