"""Check the shipped table against RGL and exercise the native WGSL evaluator."""
import argparse
import json
import re
from pathlib import Path

import numpy as np
from PIL import Image

from fit import HALF_PAIRS, HERE, direction, perceptual, reference, sample, wgsl
from lighting import ROW, SIZE
from material import geometry, model, parameters


def read_catalog(shader):
    catalog = {}
    for row in shader.splitlines():
        if row.startswith("    OemMaterial(vec3f("):
            fields, name = row.split(", // ")
            values = fields.removeprefix("    OemMaterial(vec3f(").replace(")", "").split(", ")
            p = np.empty(18)
            p[[0,1,2,4,15,6]] = list(map(float, values[:6]))
            for word, pair in zip(values[6:], HALF_PAIRS, strict=True):
                raw = int(word.removesuffix("u"), 16).to_bytes(4, "little")
                p[list(pair)] = np.frombuffer(raw, "<f2")
            catalog[name] = p
    declared = re.search(r"const OEM_MATERIALS = array<OemMaterial, (\d+)>", shader)
    if declared is None or len(catalog) != int(declared[1]):
        raise ValueError("Incomplete OEM table")
    return catalog


def verify_gpu(shader, rows):
    from wgpu.utils.compute import compute_with_buffers
    # Exercise positive thin-film thickness and negative anisotropy as well as
    # the presets selected by RGL. Test both near-mirror and oblique directions.
    probe = parameters([.62,.31,.22], .76, .21)
    probe[14:] = [.875, 350., 1.5, -.75]
    extra = wgsl({"Control": probe}).split("const OEM_MATERIALS")[1]
    shader += "\nconst CONTROL" + extra
    materials = [*rows.values(), probe]
    v, l = sample(727, 8)
    directions = np.zeros((len(v),8), np.float32)
    directions[:,:3], directions[:,4:7] = v, l
    count = len(v)
    shader += f"""
    @group(0) @binding(0) var<storage,read> dirs: array<vec4f>;
    @group(0) @binding(1) var<storage,read_write> values: array<vec4f>;
    @compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {{
        let ray = id.x % {count}u;
        let row = id.x / {count}u;
        var packed = CONTROL[0];
        if row < {len(rows)}u {{ packed = OEM_MATERIALS[row]; }}
        values[id.x] = vec4f(oemReflect(unpackOem(packed), dirs[2u*ray].xyz, dirs[2u*ray+1u].xyz),0);
    }}"""
    size = count*len(materials)
    output = compute_with_buffers({0:directions}, {1:size*16}, shader, n=size)
    actual = np.frombuffer(output[1],np.float32).reshape(-1,4)[:,:3]
    expected = np.vstack([model(p,geometry(v,l)) for p in materials])
    np.testing.assert_allclose(actual,expected,rtol=.002,atol=1e-5)
    print(f"WGSL/Python parity passed for {size} evaluations")


def acceptance(rows, cache, image_path):
    checks = {}
    def result(key, value, passed):
        checks[key] = {"value": float(value), "pass": bool(passed)}
    angle = np.deg2rad(np.linspace(0,60,241))
    v = direction(np.cos(angle),0)
    for name in ("Fine flake","Pearl flake","Military green wrap"):
        target = reference(name,cache,v,v)
        fit = model(rows[name],geometry(v,v))
        if "flake" in name:
            section = slice(20,161)  # 5–40 degrees, across several coloured bands
            def chroma(rgb):
                return rgb[section]/rgb[section].sum(axis=1,keepdims=True)
            a, b = chroma(fit), chroma(target)
            swing = np.ptp(a,axis=0).mean()/np.ptp(b,axis=0).mean()
            corr = np.mean([np.corrcoef(a[:,i],b[:,i])[0,1] for i in range(3)])
            result(name+" chroma swing fraction",swing,.50 <= swing <= 1.50)
            result(name+" ring correlation",corr,corr >= .70)
        else:
            ratio = fit[0,1]/target[0,1]
            def half_width(rgb):
                return .25*np.argmax(rgb[:,1] < rgb[0,1]*.5)
            error = half_width(fit)-half_width(target)
            body = np.max(abs(fit[180]/target[180]-1))
            result("Wrap green peak ratio",ratio,abs(ratio-1) < .15)
            result("Wrap green half-width error (degrees)",error,abs(error)<=.5)
            result("Wrap 45-degree body max relative RGB error",body,body<=.25)
    name = "Brushed alloy"
    v,l = sample(881,14)
    predicted = model(rows[name],geometry(v,l))
    target = reference(name,cache,v,l)
    rmse = np.sqrt(np.mean((perceptual(predicted)-perceptual(target))**2))
    result("Alloy held-out log RMSE",rmse,rmse<.30)
    probe = np.deg2rad(5.0)
    both = direction(np.array([np.cos(probe)]*2),np.array([0,np.pi/2]))
    def stretch(rgb):
        return rgb[0].mean()/rgb[1].mean()
    ratio = stretch(model(rows[name],geometry(both,both)))
    result("Alloy horizontal/vertical response at 5 degrees",ratio,ratio > 10)
    im = np.asarray(Image.open(image_path).convert("RGB"),dtype=float)
    # Sample the chrome reflection away from its sun and silhouette.
    tile = im[24+5*ROW+22:24+6*ROW, -SIZE:]
    sky,ground = tile[45:70,85:105].mean(axis=(0,1)),tile[120:145,85:105].mean(axis=(0,1))
    result("Chrome reflected sky/ground RGB separation",np.linalg.norm(sky-ground),
           min(sky.mean(),ground.mean()) > 25 and sky[2]>sky[0] and ground[0]>ground[2])
    return checks


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache",type=Path,required=True)
    parser.add_argument("--out",type=Path,default=HERE/"results")
    parser.add_argument("--gpu",action="store_true")
    args = parser.parse_args()
    shader = (args.out/"oem.wgsl").read_text()
    rows = read_catalog(shader)
    if args.gpu:
        verify_gpu(shader,rows)
    checks = acceptance(rows,args.cache,args.out/"comparison.png")
    print(json.dumps(checks,indent=2))
    raise SystemExit(int(not all(item["pass"] for item in checks.values())))


if __name__ == "__main__":
    main()
