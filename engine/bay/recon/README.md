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

## Fronts from lidar

`fronts.py` finds every building front on both sides of a street between two cross streets, from lidar returns alone. It uses no photograph, no learned model and no number about any one building.

```sh
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/fronts.py "VALENCIA ST" "20TH ST" "21ST ST" --survey <survey tile>.zip
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_fronts.py
```

The survey tile supplies footprints, street lines and addresses. They say which building is which and how far out to look; they do not place the wall. The run writes one JSON file and one plan picture per front into the area's `fronts` folder, with an index, in about 45 seconds for the block. Ids count from the first cross street, `E` and `W` by side.

- **What counts as wall.** Returns at four or more half-metre heights on one thin line in plan. A bay must also have open air in front of it, and a depth that many returns pass through is not a wall. The test removes these guards and checks that its tree is then taken for wall.
- **What a file holds.** The `build.py` form, plus `parts` (returns, residual, confidence and `measured` or `assumed` for each face), `bays`, `arcs`, `heldout` errors, the plan `outline` and a 0.5 m `roof` grid. Masses marked `slab` close the underside and top of bays. They come last and are not walls, so skip them when unrolling photographs.
- **What is assumed.** The ground floor has few returns, so it takes the main wall's line. Sides and back come from the footprint, unless the side faces open air and lidar saw it.
- **How the error is measured.** The shape is fitted to a random half of the returns and measured on the other half. The shipped shape then uses all of them.

On the Valencia block it finds 24 fronts. Bays on 900 Valencia come out 0.90 and 0.91 m deep and the turret's radius 1.73 m. The aim was a median under 4 cm and a 90th percentile under 12 cm along 90% of the street. It is **not met**: about a third of the length has the median and just under half the 90th percentile. Window reveals and trim are real relief that one line per storey range cannot follow, and the narrow houses on the east side have too few wall returns. Known gaps: upper storeys set back from the street are not separate masses, and a front hidden by trees rests on little evidence.
