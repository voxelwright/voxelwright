# Sculpted car Python build scripts

Per-car Blender Python build scripts live here so future fixups, variants, and rebuilds edit parametric source instead of reverse-engineering baked `.blend` files (#2234).

## Layout

- `tools/sculpted-cars/<car_id>/` — bespoke build scripts for one vehicle (clean of private reference paths and real-world brand names; point brand artwork at `engine/page/brands/`).
- `tools/sculpted-cars/shared/` — strictly curated, lean Blender helpers shared across multiple vehicles.

## Rebuild the Richter K3

Use Blender 4.2 LTS with OptiX. Run from this folder with `OUT` set to a new scratch directory outside the checkout. The wheel uses the in-game Richter badge. The body and cabin share the cross sections and normal transform in `body.py`. No reference photographs are required.

```sh
mkdir -p "${OUT:?Set OUT}/refs/brand" "$OUT/ext_work/pythonlibs"
cp richter_k3/*.py "$OUT/"
cp ../../engine/page/brands/richter-badge.webp "$OUT/refs/brand/"
uv pip install --python 3.11 --target "$OUT/ext_work/pythonlibs" --no-deps \
  scipy==1.13.1 shapely==2.1.2 triangle==20250106 pillow==13.0.0
build_k3_part() {
  flock ~/.village/heavy.lock blender -b --factory-startup -t 2 --python-exit-code 1 -P "$@"
}
build_k3_part "$OUT/wheel_unit.py" -- export
build_k3_part "$OUT/exterior.py" -- deliver none
build_k3_part "$OUT/interior.py" -- deliver
build_k3_part "$OUT/exterior.py" -- panels none
```

Blender supplies NumPy. Assembly writes `car.blend` and `car.glb`. The last command samples the same trimmed surfaces along the wheel openings, highlights and body folds for the two closest game meshes. It writes 18 sheets per level in the scratch directory’s `panels` folder, each with positions `v` in metres, unit normals `n` and triangle indices `t`. The game axes are +X forward, +Y up and +Z right. Keep the folded edges and moving panels separate when building the game package.

Run the [K3 exterior checks](../../engine/sf/release.md#richter-k3) on the exported game meshes after wheel clearance, panel fitting and simplification.

## Rebuild Paymo, Caliber Hawk Patrol and the Delivery Scooter

Run these commands from this folder with Blender 4.2. Set `OUT` to a scratch directory outside the checkout. Set `JAGER` and `HAWK` to the paths of the original civilian Jäger T-Pose and Caliber Hawk master blends. Each variant adds a collection and saves a separate blend and GLB. The scooter builds from an empty scene.

```sh
blender -b "$JAGER" -t 2 --python-exit-code 1 -P paymo/paymo.py -- "$OUT/paymo"
python3 caliber_hawk_patrol/graphics.py "$OUT/patrol"
blender -b "$HAWK" -t 2 --python-exit-code 1 -P caliber_hawk_patrol/patrol.py -- "$OUT/patrol"
blender -b --factory-startup -t 2 --python-exit-code 1 -P scooter/scooter.py -- "$OUT/scooter"
```

The patrol artwork uses Python FontTools, Liberation Sans, `fc-match` and `rsvg-convert`. The Blender script packs all seven generated images into the master. The [SF release instructions](../../engine/sf/release.md) cover shipping verified five-tier packages.

## Rebuild Steiner 990 Turbo, Cable Car and City Bus

Use Blender 4.2 LTS with OptiX. Run from this folder with `OUT` set to a scratch directory outside the checkout. The bus and cable car lettering uses Liberation Sans, Liberation Serif and Noto Serif. The Steiner scripts read the artwork from `engine/page/brands/` and use ImageMagick's `magick`. Set `STEINER_PY_LIB` to a Python 3.11 site-packages directory containing SciPy 1.12, Shapely 2.1, Triangle and Pillow.

```sh
for car in steiner cable-car bus; do
  for part in exterior wheel_unit interior; do
    flock ~/.village/heavy.lock blender -b --factory-startup -t 2 --python-exit-code 1 \
      -P "$car/$part.py" -- "${OUT:?Set OUT}/$car" || exit 1
  done
done
```

The interior step combines the exterior and wheel masters with the cabin and saves `car.blend` and `car.glb`. Keep Steiner's `wheel_preview` directory until assembly finishes. It contains the baked wheel finishes.

## Rebuild Toro Furia 6.0, Streetcar and Trolleybus

Run from this folder with Blender 4.2 LTS and OptiX. Set `OUT` to a scratch directory and `BUS` to the clean City Bus master (`car.blend`). The trolley script adds `Mod_trolley` to that coach and writes a separate `car-trolley.blend` and `car-trolley.glb`. The other two builds start empty and produce `car.blend` and `car.glb`.

The Streetcar’s printed textures use Liberation Sans and Liberation Serif. The Toro scripts read the crest from `engine/page/brands/`. The following commands use a Python 3.11 environment for the image and geometry libraries.

```sh
uv venv --python 3.11 "${OUT:?Set OUT}/py"
uv pip install --python "$OUT/py/bin/python" numpy==1.24.3 scipy==1.14.1 shapely==2.0.7 \
  triangle==20250106 opencv-python-headless==4.10.0.84 pillow==13.0.0
export TORO_PY_LIB="$OUT/py/lib/python3.11/site-packages"
"$OUT/py/bin/python" streetcar/printing.py "$OUT/streetcar"
for car in toro_furia_60 streetcar; do
  for part in exterior wheel_unit interior; do
    flock ~/.village/heavy.lock blender -b --factory-startup -t 2 --python-exit-code 1 \
      -P "$car/$part.py" -- "$OUT/$car" || exit 1
  done
done
flock ~/.village/heavy.lock blender -b "${BUS:?Set BUS}" -t 2 --python-exit-code 1 \
  -P trolley/trolley.py -- "$OUT/trolley"
```

## Post-run curation rule

Review each run's `.py` scripts **separately after the run finishes**:

1. Separate what is bespoke to that car from small utilities that genuinely help other cars.
2. Put bespoke scripts in `tools/sculpted-cars/<car_id>/`.
3. Promote only lean, self-contained, multi-car helpers into `tools/sculpted-cars/shared/`. Do not turn `shared/` into a framework or dump car-specific panel math into it.
4. Keep large binary `.blend` / `.glb` masters and private reference photos out of git — sync latest workable versions to the project's Google Drive with `node engine/factory/sculpt/drive-sync.mjs push <car_id> <run>`.
