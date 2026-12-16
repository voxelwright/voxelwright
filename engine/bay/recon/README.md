# Street reconstruction

Rebuilds real buildings as 10 cm cells from open survey data and street photographs (#1867). It is being built on one Valencia Street block and nothing here feeds a city release yet.

Photographs, lidar and results live under `~/.village/engine/bay/recon-1867/<area>` (set `VW_RECON` to choose another area). They are private: never in git, on GitHub or on a public page.

| File | What it does |
| --- | --- |
| `world.py` | The shared frames: world metres, cells, the camera convention, panorama sampling. Read this first. |
| `lidar_points.py` | Fetches every USGS 3DEP return over a box at full density. |
| `skyline.py` | Gives a panorama a first pose by matching its skyline to the lidar's. |
| `unroll.py` | Lays one front flat, 2 cm a pixel, once for each of its twelve best panoramas, and settles those cameras against each other. |
| `detect.py` | Runs on a GPU, alone: boxes for openings and signs (OWLv2), and what each pixel is (UperNet), so that trees and people are not read as wall. |
| `parse.py` | Turns the boxes of many views into openings, casings, bars, ledges, ornament, signs and colours, and writes the frontage `build.py` reads. |
| `build.py` | Turns a parsed frontage (wall lines, windows, trim, colours, in metres) into cells. Its docstring is the contract between the steps that find things and the one that builds them. |
| `cells.py` | Packs whole-number cells into the engine's `rows` edit, and reports any cell a table lost. |

Make the Python environment once, then run the tests:

```sh
uv venv -p 3.13 ~/.village/engine/bay/recon-1867/venv
uv pip install -p ~/.village/engine/bay/recon-1867/venv numpy scipy pillow "laspy[lazrs]" pyproj shapely opencv-python-headless tifffile
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_cells.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_build.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_parse.py
```

## The route

1. **Cameras.** Put every photograph in the lidar's frame. Nothing else is worth doing at the published poses.
2. **Fronts.** Wall lines, bays, turrets and rooflines from lidar returns, not from the footprint.
3. **Parse.** Unroll each front from the sharpest views and find what is on it: windows, doors, trim, signs, awnings, and what hides it.
4. **Build.** `build.py` lays cells from that description, in the game's own materials. A photograph's pixels are evidence for a colour or an edge. They are never copied into cells: that brings in shadows, trees and noise.

Each part says whether it was seen, repeated from a seen one, or guessed.

## Reading a front

```sh
python engine/bay/recon/unroll.py ID FRONTAGE.json   # unrolled/ID: the views, about 30 s
python detect.py ID                                  # on a GPU, inside unrolled/: adds detections.json and look-*.seg.png
python engine/bay/recon/parse.py ID                  # parsed/ID.json, ID-overlay.png, ID-beside.png, ID-signs/, about 20 s
python engine/bay/recon/build.py ID.json runs.json   # the file parse.py wrote
```

`detect.py` needs nothing else from here, so a Colab machine gets that file and one folder. No language model takes part, and no length in the code was chosen for one building.

- **Views vote.** A box counts when two views put it at the same place on the wall. A tree, a reflection or a sign that stands off the wall lands somewhere else in each. A sign's distance from the wall is the one at which its views agree.
- **Irregular windows stay irregular.** Sides that nearly line up are made equal. A whole window out of line is left alone, and so is short glass above a panel, which 900 Valencia has.
- **Every mark says where it came from.** `seen`, `repeated` (hidden, copied from its column), or `guessed`. `unseen` lists the parts no view shows. Materials are all plaster for now: nothing here tells brick or wood.
- **Colour** is the middle value of bare wall, or of casings, with each photograph balanced on the grey of its road, then the nearest palette entry. `ID-beside.png` shows the photographs, the built cells and both colours together.

## What is measured so far

- **Published camera positions are wrong here.** Four neighbouring panoramas on the 900 block, each solved alone, moved 2.4 to 3.0 m north and 0.4 to 0.5 m east. At the published poses one building's bays fall on its neighbour's windows.
- **The skyline pose is a start, not an answer.** Four starts for one panorama end within 0.25 m of each other. Lidar then falls on the street-level cornice and bays, but sits about 0.3 m low at the roofline, where the survey misses thin parapet tops.
- **Lidar sees walls.** The street faces of 900 Valencia carry 11 to 13 returns a square metre, mostly on the upper storeys. The returns lie a median 1.3 cm from five straight, parallel lines, which puts both bays 0.90 m deep. The surveyed footprint is 0.4 to 1.0 m outside the real wall.
- **Panoramas come at 7680 × 3840.** Mapillary's 2048 px copies lose trim, signs and parapet shape.
- **Windows read from photographs are close, not yet within 10 cm everywhere.** On 900 Valencia, the front the parser was built on, 28 of 30 clearly visible upper windows are found. None of the 36 drawn is invented, but only 29 overlap their label well. Against labels made before any detector ran, the found windows' edges are off by a median 4 cm; 86% are within 10 cm and the worst is 48 cm. The worst are on the bays' side faces and behind the street trees.
- **Painted panels look like windows to the detector.** Their tone varies by 3 to 5 of 255 across the box, where windows vary by 18 or more, so `parse.py` drops flat ones. Panels on a bay's slanted sides still get through.
- **10 cm cells and the shared palette are enough for the architecture.** The same front parsed by hand and built by `build.py` keeps its storeys, bays, turret, sashes, transoms and scrolled parapet in the game. Lettering is too fine for cells and belongs to the engine's boards.
