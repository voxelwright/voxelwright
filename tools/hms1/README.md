# Fit the HMS1 car materials

Paste [the WGSL evaluator and table](results/oem.wgsl) into the car shader. There are four fits to EPFL measurements, two analytic references and four authored baselines. The [outdoor comparison](results/comparison.png) shows the reference, original HMS1 and upgraded HMS1 under identical lighting. The [residuals](results/residuals.json) use the same 15,731 held-out angle pairs as the original fits.

**Brushed alloy is experimental.** The highlight follows the brush direction. Its held-out log-radiance RMSE is 0.483 against the required 0.30. The independent acceptance command exits with failure on this row.

## Reproduce

Run from this directory on Linux with Python 3.14 (tested with 3.14.6), Git, curl, sha256sum and a C++17 compiler. Prepare an external cache once while online. The RGB adapter uses EPFL's original evaluator. Its arguments are the camera direction first and light direction second, both pointing away from the surface. Its return already includes the light cosine.

```sh
set -eu
cache="$HOME/.cache/hms1-fit"
mkdir -p "$cache"
python3.14 -m venv "$cache/venv"
"$cache/venv/bin/pip" install -r requirements.txt
git clone https://github.com/rgl-epfl/brdf-loader "$cache/brdf-loader"
git -C "$cache/brdf-loader" checkout --detach c9ea6f9f8a5fae7135cd359d29c50302a8a3b9ab
c++ -std=c++17 -O2 -I"$cache/brdf-loader" evaluate.cpp -o "$cache/evaluate"
while read -r digest file; do
    id=${file%_rgb.bsdf}
    curl -fLsS --retry 2 "https://d38rqfq1h7iukm.cloudfront.net/media/materials/$id/$file" -o "$cache/$file"
done < SHA256SUMS
(cd "$cache" && sha256sum -c -) < SHA256SUMS
```

Run the following command offline. It verifies each measurement, fits six presets, appends the four baselines and writes three artifacts to the output directory. Seeds and optimizer settings are fixed. Different compilers or numerical libraries can change the last digits.

```sh
cache="$HOME/.cache/hms1-fit"
OPENBLAS_NUM_THREADS=1 "$cache/venv/bin/python" fit.py --cache "$cache" --out results
```

Rebuild the C++ adapter when upgrading an existing cache. The renderer uses the new `sample` operation. To test the material gates, run the following offline command. Add `--gpu` to dispatch the WGSL for numerical parity against Python. The optional GPU check requires `wgpu==0.33.0` and a WebGPU adapter.

```sh
"$cache/venv/bin/python" verify.py --cache "$cache"
```

## Using the WGSL

```wgsl
let m = unpackOem(OEM_MATERIALS[materialIndex]);
let reflected = oemReflect(m, viewTangentSpace, lightTangentSpace) * incidentRadiance;
```

Use unit directions pointing away from the surface in an orthonormal material tangent frame. Local +Z is the normal. Local +X follows the broad axis of the RGL brushed reflection. The result includes N.L. Decode the material once per shading point and reuse it across lights. The packed struct has a 48-byte array stride, so 200 entries occupy 9,600 bytes. Six scalar fields retain float32 precision. The other twelve occupy six packed float16 pairs decoded with core WGSL builtins. No textures or shader-f16 device feature are required. The fitter evaluates the quantized table for metrics and rendering.

The base uses Schlick Fresnel, Lambertian diffuse and separable Smith GGX. A signed anisotropy splits the two slope widths around roughness squared, preserving their product. The aspect ratio uses sqrt(1 − 0.995 |anisotropy|) to include polished brush grooves. The dielectric clearcoat has its own isotropic lobe and F0 of 0.04. Fresnel transmission attenuates the base on entry and exit. Coat tint is the linear RGB transmittance at normal incidence for one pass, with Beer absorption along the two refracted paths.

The iridescence term retains the first interference harmonic and integrates it analytically with Gaussian XYZ sensitivities before converting to linear RGB. A flat film uses the refracted optical path at the microfacet. The two RGL flake samples also change hue when the light and view coincide and move together, where V.H is one. The fitter therefore also tests a diffractive pigment with path difference `period * length((V + L).xy)`. It searches film thickness and pigment period separately. The selected pigment model stores its period in the same word, using the sign as a tag. The decoder exposes positive `iridescenceThicknessNm` and `gratingPeriodNm` separately. This is a smooth angular response. The fit estimates effective optical lengths. See [Belcour and Barla](https://belcour.github.io/blog/research/publication/2017/05/01/brdf-thin-film.html) and the [Khronos iridescence reference](https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Khronos/KHR_materials_iridescence).

## Fit and verification

- Each material uses 4,096 accepted training pairs split evenly inside and outside the 15° half-vector cone. Squared-angle sampling resolves its core. The wide stratum includes cosine-weighted and grazing samples. Wrap also uses coaxial samples in both strata to resolve its body and highlight profile.
- Bounded L-BFGS-B minimizes pseudo-Huber differences of cube-root linear radiance, normalized by the cube-root target plus 0.12. The loss weight combines a light cosine with a grazing floor and a Gaussian peak emphasis inside roughly 2°. The pigment fits also penalize differences in channel contrasts. Their multi-start search screens optical lengths and IOR before refinement.
- Reported log RMSE retains the original transform, log(1 + radiance/0.01). Grazing means either direction exceeds 75°. The wrap and flake fits improve their targeted visual features while increasing overall log RMSE. The verification script samples the exported table directly, checks angular chromaticity profiles, wrap core and body, brushed response in both tangent directions, alloy RMSE and the rendered chrome sky/ground reflection.
- The reference, previous and upgraded columns share an orthographic sphere, tangent frame, deterministic procedural sky, distant horizon ridge, ground and one warm direct sun. Each pixel integrates 128 scrambled sky samples in linear radiance, with common exposure, Reinhard mapping and sRGB encoding. RGL uses its measured VNDF sampler. The parametric models use a cosine/base/coat mixture with the full mixture PDF. The old table is frozen in baseline.json for this comparison.
- The measured inputs come from the [EPFL RGL database](https://rgl.epfl.ch/materials), with [licensing terms](https://rgl.epfl.ch/pages/lab/material-database) and SHA-256 pins in this directory. The analytic red lacquer uses roughness 0.16 over Lambertian pigment. Chrome uses GGX roughness 0.075 and chromium optical constants at 617, 549 and 451 nm from [Johnson and Christy](https://doi.org/10.1103/PhysRevB.9.5056).
- Tire, trim, cabin liner and glass use authored dielectric baselines. The glass preset covers surface reflection. Window transmission belongs to the car renderer.
