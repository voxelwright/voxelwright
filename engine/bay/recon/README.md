# Street reconstruction

Rebuilds real buildings as 10 cm cells from open survey data and street photographs (#1867). It is being built on one Valencia Street block and nothing here feeds a city release yet.

Photographs, lidar and results live under `~/.village/engine/bay/recon-1867/<area>` (set `VW_RECON` to choose another area). They are private: never in git, on GitHub or on a public page.

| File | What it does |
| --- | --- |
| `world.py` | The shared frames: world metres, cells, the camera convention, panorama sampling. Read this first. |
| `lidar_points.py` | Fetches every USGS 3DEP return over a box at full density. |
| `skyline.py` | Gives a panorama a first pose by matching its skyline to the lidar's. |
| `cells.py` | Packs whole-number cells into the engine's `rows` edit, and reports any cell a table lost. |

Make the Python environment once, then run the packing tests:

```sh
uv venv -p 3.13 ~/.village/engine/bay/recon-1867/venv
uv pip install -p ~/.village/engine/bay/recon-1867/venv numpy scipy pillow "laspy[lazrs]" pyproj shapely opencv-python-headless
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_cells.py
```

## What is measured so far

- **Published camera positions are wrong here.** Four neighbouring panoramas on the 900 block, each solved alone, moved 2.4 to 3.0 m north and 0.4 to 0.5 m east. At the published poses one building's bays fall on its neighbour's windows.
- **The skyline pose is a start, not an answer.** Four starts for one panorama end within 0.25 m of each other. Lidar then falls on the street-level cornice and bays, but sits about 0.3 m low at the roofline, where the survey misses thin parapet tops.
- **Lidar sees walls.** The street faces of 900 Valencia carry 11 to 13 returns a square metre, mostly on the upper storeys. The surveyed footprint is 0.4 to 1.0 m outside the real wall.
- **Panoramas come at 7680 × 3840.** Mapillary's 2048 px copies lose trim, signs and parapet shape.

## Photographing the game

`photograph.mjs` serves a pinned SF release on `127.0.0.1` (`--dist`, default `~/.cache/vw-1867/dist-base`, read-only), hides the HUD, held tools, traffic and people, disables TAA/jitter and sparse-vis approximation (`scale=1`, `taa=0`, `roll=0`, `sparseVis=false`), applies optional `runs`/`rows` cell tables via `engine.world.edit` (sorted by `(y, z, x0)`, waiting for `editSeq` and verifying every cell via `engine.kind`), and writes one PNG and one JSON sidecar per shot matching `world.View`'s pinhole convention. When the engine supports the requested `(w, h, f)` natively (inverting `fov.ts`'s wide-aspect cap above 16:9), it saves 1:1 native pixels (`projection.mode = "native"`); otherwise it renders wider and resamples with separable Lanczos-3 (`projection.mode = "resampled"`). Pass `--depth` to also save `<name>.depth` (little-endian `uint16` decimetre ray ranges, `0` for sky) and `<name>.cells.bin` (`int32[4]` `[x, y, z, kind]` first-hit cells from `vis0Texture`/`vis1Texture`).

```sh
node engine/bay/recon/photograph.mjs --shots shots.json --out ~/.cache/vw-1867/renders \
  --cells ~/.cache/vw-1867/dist-base/recon/b01.json:floor --hour 14 --depth
node engine/bay/recon/check_photograph.mjs
```

`check_photograph.mjs` proves the projection end-to-end by placing single bright cells across depths and corners for four cameras (different headings, pitches, focal lengths, native and resampled), checking every marker within `1.5 px` of `world.View.project` (measured `0.20–0.44 px`), verifying `--depth`/`.cells.bin` hits, and confirming a 1-cell (`0.1 m`) camera shift fails the bar.
