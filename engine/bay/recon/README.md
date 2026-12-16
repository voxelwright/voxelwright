# Street reconstruction

Rebuilds real buildings as 10 cm cells from open survey data and street photographs (#1867). It is being built on one Valencia Street block and nothing here feeds a city release yet.

Photographs, lidar and results live under `~/.village/engine/bay/recon-1867/<area>` (set `VW_RECON` to choose another area). They are private: never in git, on GitHub or on a public page.

| File | What it does |
| --- | --- |
| `world.py` | The shared frames: world metres, cells, the camera convention, panorama sampling. Read this first. |
| `lidar_points.py` | Fetches every USGS 3DEP return over a box at full density. |
| `skyline.py` | Gives a panorama a first pose by matching its skyline to the lidar's. |
| `build.py` | Turns a parsed frontage (wall lines, windows, trim, colours, in metres) into cells. Its docstring is the contract between the steps that find things and the one that builds them. |
| `cells.py` | Packs whole-number cells into the engine's `rows` edit, and reports any cell a table lost. |

Make the Python environment once, then run the tests:

```sh
uv venv -p 3.13 ~/.village/engine/bay/recon-1867/venv
uv pip install -p ~/.village/engine/bay/recon-1867/venv numpy scipy pillow "laspy[lazrs]" pyproj shapely opencv-python-headless
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_cells.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_build.py
```

## The route

1. **Cameras.** Put every photograph in the lidar's frame. Nothing else is worth doing at the published poses.
2. **Fronts.** Wall lines, bays, turrets and rooflines from lidar returns, not from the footprint.
3. **Parse.** Unroll each front from the sharpest views and find what is on it: windows, doors, trim, signs, awnings, and what hides it.
4. **Build.** `build.py` lays cells from that description, in the game's own materials. A photograph's pixels are evidence for a colour or an edge. They are never copied into cells: that brings in shadows, trees and noise.

Each part says whether it was seen, repeated from a seen one, or guessed.

## What is measured so far

- **Published camera positions are wrong here.** Four neighbouring panoramas on the 900 block, each solved alone, moved 2.4 to 3.0 m north and 0.4 to 0.5 m east. At the published poses one building's bays fall on its neighbour's windows.
- **The skyline pose is a start, not an answer.** Four starts for one panorama end within 0.25 m of each other. Lidar then falls on the street-level cornice and bays, but sits about 0.3 m low at the roofline, where the survey misses thin parapet tops.
- **Lidar sees walls.** The street faces of 900 Valencia carry 11 to 13 returns a square metre, mostly on the upper storeys. The returns lie a median 1.3 cm from five straight, parallel lines, which puts both bays 0.90 m deep. The surveyed footprint is 0.4 to 1.0 m outside the real wall.
- **Panoramas come at 7680 × 3840.** Mapillary's 2048 px copies lose trim, signs and parapet shape.
- **10 cm cells and the shared palette are enough for the architecture.** The same front parsed by hand and built by `build.py` keeps its storeys, bays, turret, sashes, transoms and scrolled parapet in the game. Lettering is too fine for cells and belongs to the engine's boards.

## Put a frontage in a private city build

Use a fresh `--fast` SF build from this checkout. Keep all inputs, outputs and pictures under `~/.village` or `~/.cache`. Put one solid JSON per building in an otherwise empty folder. The survey supplies `verts` in world cells. The roof and each upper floor take absolute elevations in metres, in ascending order.

```sh
python engine/bay/recon/solid.py "$front" "$survey" "$solids/one.json" --roof "$roof" --floors "$second" "$third"
node engine/bay/recon/pack.mjs "$solids" "$fast_dist" "$new_private_folder"
node engine/bay/recon/check_pack.mjs "$solids" "$new_private_folder"
```

The front wins over guessed side and rear walls, partitions and slabs. The baker trims buried cells and party walls, adds inferred framing until the support check passes, and verifies the fine cells after encoding. The command copies the build into `dist/`, installs five landmark levels, removes the old shop entry and replaces the matching skyline faces. For an axis-aligned landmark with `FLAG_REPLACES_LOT`, the 10 cm ownership grid spans the exact survey bounds. A matching loaded pack hides the generated building while its outline still guides the kerb. The last command takes a GPU turn and checks every packed cell and the air above grade inside the plan through the game.

This route handles a block. Every core holds the bundle, capped at 256 landmarks. Overlapping claims, three overlapping landmark boxes, an ambiguous far survey or a tile in the landing cut stop the bake. Large areas need tile-local bricks with shared ownership across seams. Guessed rooms have no furnishings or working shop entrances. Glass colours 242–247 use the upper-window shader, with 242 dark. Use 248–253 for ordinary panes and 254–255 for lit shop glass. Signs need their own board placements.
