# Fit the HMS1 car materials

Paste [the WGSL table](results/oem.wgsl) into the car shader. It contains four fits to EPFL measurements, two fits to analytic references and four authored baselines. Review [the paired renders](results/comparison.png) and [held-out residuals](results/residuals.json) before choosing a preset. The wrap and solid gloss preserve the broad appearance. Both flake fits lose the measured iridescent rings. The isotropic alloy fit replaces the brushed streak with a round highlight.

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

## Shader contract

All colors and reflectances are linear sRGB. For unit directions L and V, H is the normalized half vector. Both GGX lobes use alpha = roughness squared, separable Smith masking/shadowing, and Schlick Fresnel. The fit uses the following reciprocal flop convention. Match these choices when using the table.

```text
C = mix(baseColor, flopColor, (1 - V.H)^flopPower)
F = Schlick(mix(0.04, C, metallic), V.H)
base = GGX(base roughness, F) + (1 - F) * (1 - metallic) * C / pi
T(x) = 1 - coatWeight * Schlick(0.04, x)
BRDF = T(N.L) * T(N.V) * base + coatWeight * GGX(coat roughness, Schlick(0.04, V.H))
```

Here GGX returns DGF/(4 N.L N.V). Multiply the final BRDF by N.L once. The base pays Fresnel losses on entry and exit through the coat. The fitted weights are effective appearance parameters. The glass preset describes dielectric surface reflection at F0 = 0.04. The car renderer supplies window transmission separately.

## References and residuals

- Fine flake, pearl flake, wrap and alloy use the RGB files identified by SHA256SUMS. EPFL lists these measurements in its [material database](https://rgl.epfl.ch/materials) and provides its [data licensing terms](https://rgl.epfl.ch/pages/lab/material-database). The table contains only model parameters.
- Solid gloss uses a synthetic lacquer with roughness 0.16 over red Lambertian pigment. Chrome uses exact conductor Fresnel at 617, 549 and 451 nm as three representative channels and an assumed polished roughness of 0.075. The optical constants come from [Johnson and Christy](https://doi.org/10.1103/PhysRevB.9.5056). Chrome is an analytic reference with measured optical constants.
- Tire, trim, cabin liner and glass use authored neutral dielectric baselines. They have no measured target or residual.
- Scrambled Sobol draws start with cosine-weighted view/light hemispheres. A quarter of views specifically probe grazing incidence and half of the lights probe log-spaced slopes around the mirror direction. Below-horizon lights are discarded. Absolute azimuth varies for the brushed sample. Every retained direction pair has equal weight in the objective.
- SciPy L-BFGS-B uses two starts and numerical gradients of squared differences in log(1 + radiance/0.01), averaged over RGB and samples. The separate validation scramble evaluates the exported float32 coefficients. The JSON gives both linear and log-domain RMSE. Grazing means either direction exceeds 75 degrees from the normal. Linear RMSE includes bright, narrow mirror peaks. The metrics describe this mixture of angles under unit incident light.
- Each pair uses the same sphere, tangent frame, two directional lights, exposure, Reinhard mapping and sRGB encoding. The first four reference spheres use the downloaded measurements. The last two use their analytic references. The paired renders are single-light-direction evaluations summed per pixel and do not simulate individual flake grains.
