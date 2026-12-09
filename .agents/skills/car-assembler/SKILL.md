---
name: car-assembler
description: "The stack under Voxelwright's car assembler (engine/sf/assemble, #1001): the Python venv (CPython 3.13, open3d 0.20, SciPy, NumPy, Pillow) and Blender 4.2 LTS, how to make the venv from scratch, how the runner calls each, measured node times, and the traps met moving it from a scratch folder. Load before running the assembler, changing nodes.json or a stage program, or upgrading its Python packages or Blender."
---

# Car assembler stack

Adopted December 8, 2026 for #1001. The assembler is `engine/sf/assemble`: a node list (`nodes.json`), one runner
(`run.mjs`) and the stage programs. Its README says what it takes and writes. This skill covers the tools under it.

## Versions in use

Measured on knz-omarchy, December 8, 2026 (`pip list` in the venv the acceptance run used; `blender --version`):

| Tool | Version | Used by |
| --- | --- | --- |
| CPython | 3.13.18 (uv-managed) | every `python` node |
| numpy | 2.5.5 | every Python stage |
| scipy | 1.18.1 | `ndimage`, `sparse`, `spatial.cKDTree`, `Delaunay`, `optimize` |
| open3d | 0.20.0 | `t.geometry.RaycastingScene` (ray casts in classify, panes, gates), mesh welding |
| Pillow | 13.0.0 | reading views and GLB textures, writing pictures |
| Blender | 4.2.23 LTS | `reduce.py` (decimate, unwrap, bake), `pack.py` (glTF export), `render5.py` (Cycles renders) |

The pins are in `engine/sf/assemble/requirements.txt`. open3d pulls in dash, plotly, Flask, nbformat and others; the
stages use none of them.

## Make the venv

```sh
uv venv --python 3.13 ~/.village/engine/assemble/venv
uv pip install --python ~/.village/engine/assemble/venv/bin/python -r engine/sf/assemble/requirements.txt
```

That is the runner's default Python. Elsewhere pass `--python` or set `VW_ASSEMBLE_PYTHON`. The four pins resolve
together on CPython 3.13 (`uv pip install --dry-run`, December 8, 2026). A full install from scratch was not timed.
open3d 0.20 also resolves on CPython 3.14, but no stage has run there. Blender is a separate download. The runner
uses `blender` on the PATH, or `--blender` or `VW_BLENDER`. Blender runs its own bundled Python and needs no venv.

## How the runner calls them

- Python stages: `nice <python> -I -B <program> <args>`, with the working directory set to `<out>/work` and `CAR_MM` set
  to `--length-mm`. `-I` drops the program's folder from `sys.path`, so every stage puts its own folder back to import
  its siblings (`glbio`, `open_parts`, `report`, `glbx`, `glbw`, `wheelview`, `meshside`, `glbslice`, `cutlamps`). `-B`
  keeps `__pycache__` out of the checkout: `-I` ignores `PYTHONDONTWRITEBYTECODE`.
- Blender stages: `nice <blender> -b -P <program> -- <args>`.
- A node is fresh when all its outputs are newer than its inputs, its program, its `uses` modules and `<out>/work/args.json`.
  The runner rewrites `<out>/work/args.json` only when the arguments change.

## Measured node times

knz-omarchy, December 8, 2026, second forced run from the checkout, while other agents' jobs held the load average at
6 to 10. Times are in seconds:

| classify | wells | wellfix | skinfix | split | reduce | openings | glass | wheels | pack | paintcolour | paint |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 14.3 | 3.9 | 1.2 | 11.0 | 4.0 | 117.5 | 148.0 | 15.2 | 2.5 | 0.7 | 4.0 | 4.2 |

| paintcheck | reflection | crease | gateclasses | gate | render | manifest | wheelgate | sheetglass | glassgate | photogate |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0.0 | 5.1 | 0.6 | 0.1 | 58.3 | 74.2 | 0.0 | 2.2 | 28.2 | 5.0 | 0.3 |

The total is 472 s without the optional sheet node and 501 s with it. The first run, under heavier load (another
assembler run on the same machine), took 509 s and 540 s. No node takes 5 minutes. To keep each command under 5
minutes, run it in four groups: `--to reduce`, `--from openings --to pack`, `--from paintcolour --to render` and
`--from manifest`.

The scratch run before it took 145 s (classify to reduce), 160 s (openings to pack), 17 s (paint), 127 s (gate,
render, manifest, wheel gate) and 9 s (glass gates, with the sheet mask cached). `openings`, `reduce`, `render` and
`gate` take about 85% of the total.

## Traps

- `classify.py` and `wells.py` used to write their `classes`, `envelope` and `wells` folders beside the program. Run from the
  checkout, that put mesh-derived files in the repository. They now write to the working directory.
- `glasspanes.py` rewrote the panes' `.npz` and `.json` in place. It also preferred a stale `panes-holefit.npz` left by an
  earlier run, which the scratch script deleted by hand. `panes.py` now writes to `<out>/work/openings/`, and `glasspanes.py`
  reads from there and writes to `<out>/work/`. Each file then has one writer.
- A gate that fails still exits 0. A node stops the run only on a non-zero exit (`paintcheck` exits 1 when the paint bake
  took no texels).
- Several stages had `4600` (one car's length) as a default or a literal. They now read `CAR_MM`, and the runner always
  sets it.
- `photogate.py` loaded a GLB reader from another scratch folder with `exec`. That reader is now the `glbslice.py`
  module.

## Refresh when

- open3d, SciPy or NumPy changes a major or minor version. Rerun the assembler on the first car and compare
  `<out>/gate.json`, `<out>/gates/*.json` and `<out>/wheelgate.json`. Ray casts and decimation can move by a face.
- Blender leaves the 4.2 LTS line. The glTF exporter and Cycles bake settings in `reduce.py` and `pack.py` are 4.2's.
