# Street reconstruction

Rebuilds real buildings as 10 cm cells from open survey data and street photographs (#1867). It is being built on one Valencia Street block and nothing here feeds a city release yet.

Photographs, lidar and results live under `~/.village/engine/bay/recon-1867/<area>` (set `VW_RECON` to choose another area). They are private: never in git, on GitHub or on a public page.

| File | What it does |
| --- | --- |
| `world.py` | The shared frames: world metres, cells, the camera convention, panorama sampling. Read this first. |
| `photos.py` | Fetches every full-size panorama Mapillary has in a box, and the metadata of every image. Needs the private Mapillary token. |
| `lidar_points.py` | Fetches every USGS 3DEP return over a box at full density. |
| `skyline.py` | Gives a panorama a first pose by matching its skyline to the lidar's. |
| `build.py` | Turns a parsed frontage (wall lines, windows, trim, colours, in metres) into cells. Its docstring is the contract between the steps that find things and the one that builds them. |
| `cameras.py` | Solves 136 panoramas together, fits them to surveyed surfaces and registers perspective images with the panoramas fixed. |
| `check_cameras.py` | Triangulates reserved features again from each set of poses and measures the errors in pixels and centimetres. |
| `photograph.mjs` | Takes the game's picture from a real photograph's camera, with optional cells laid first. |
| `check_photograph.mjs` | Proves that picture lines up: single cells must land within 1.5 px, and a one-cell camera shift must fail. |
| `placements.py` | Finds where advertising hangs, measures each face from solved photographs and keeps its ID between rebuilds. Its docstring lists the steps. |
| `cells.py` | Packs whole-number cells into the engine's `rows` edit, and reports any cell a table lost. |

Make the Python environment once, then run the tests:

```sh
uv venv -p 3.13 ~/.village/engine/bay/recon-1867/venv
uv pip install -p ~/.village/engine/bay/recon-1867/venv numpy scipy pillow "laspy[lazrs]" pyproj shapely opencv-python-headless
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_cells.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_build.py
~/.village/engine/bay/recon-1867/venv/bin/python engine/bay/recon/test_placements.py
```

## The route

1. **Cameras.** Put every photograph in the lidar's frame. Nothing else is worth doing at the published poses.
2. **Fronts.** Wall lines, bays, turrets and rooflines from lidar returns, not from the footprint.
3. **Parse.** Unroll each front from the sharpest views and find what is on it: windows, doors, trim, signs, awnings, and what hides it.
4. **Build.** `build.py` lays cells from that description, in the game's own materials. A photograph's pixels are evidence for a colour or an edge. They are never copied into cells: that brings in shadows, trees and noise.

Each part says whether it was seen, repeated from a seen one, or guessed.

## Advertising placements

A billboard, poster frame, shelter panel, hoarding or screen is kept as a place whose picture can change (owner, December 16, 2026). Each area has one list of them, in this form: The frame and its supports become cells. The face carries no cells and no artwork.

```
{"version": 1, "placements": [{
  "id": "ad-7k2m9q",                       minted once, then kept
  "kind": "billboard" | "wall" | "poster" | "shelter" | "hoarding" | "digital" | "kiosk",
  "mount": "facade" | "roof" | "freestanding" | "shelter",
  "host": "way/123" | null,                the building or structure it is fixed to
  "face": {"centre": [x, y, z], "turn": degrees clockwise from north, "tilt": degrees up, "size": [wide, tall]},
  "frame": {"border": metres, "deep": metres, "posts": [[x, y0, y1, z], ...]},
  "light": "none" | "front" | "back" | "led",
  "source": "seen" | "guessed",            per the table above; a guessed one is never counted as real
  "evidence": [{"image": id, "taken": ms, "corners": [[u, v] x 4]}],
  "error_cm": how far apart the views put its corners,
  "state": "standing" | "gone"}]}
```

Metres and axes are those of `world.py`. `turn` is where the face looks. A rebuild matches what it finds to the list by place, bearing and size, and keeps the old `id`. An unmatched entry is marked `gone` and its `id` is never used again. A shop's own name sign, a street sign and a mural are not placements.

`corners` are pixels of the full-size photograph, from the top left clockwise as seen from in front. `error_cm` is the greatest distance between the places any two of the listed views put the same corner. `frame` may also carry `unmeasured`, a list of its own fields that hold a usual value because nothing showed the real one.

### Finding them

```sh
P=~/.village/engine/bay/recon-1867/venv/bin/python
"$P" engine/bay/recon/placements.py find      # needs cameras.json, or run solve first in a new area
"$P" engine/bay/recon/placements.py look      # crops of every candidate, in placements/crops
"$P" engine/bay/recon/placements.py guess     # optional: needs torch and transformers, in an environment of its own
"$P" engine/bay/recon/placements.py record    # reads the review file, writes placements.json
"$P" engine/bay/recon/placements.py draw ~/.cache/vw-1867/placements/drawn
"$P" engine/bay/recon/placements.py crops ~/.cache/vw-1867/placements/valencia   # every candidate, filed by what became of it
```

Mapillary's detector outlines signs in each photograph, and outlines whose rays meet become one candidate. The published positions of its map features are not used, because they come from the unsolved poses. The views are then lined up on the sharpest one through what is printed on the face. Their median loses the wires and poles in front, and shows which edge is the face's. Each photograph finds that edge again for itself, and those corners are the evidence.

**A person or a vision model decides what is advertising.** The area's review file (the docstring of `record` shows its form) says what each candidate is. A `hold` there keeps out an advertisement whose drawn face was seen to be wrong. `crops` also writes what the program would propose: Mapillary's detector and CLIP must both say advertising. On Valencia's 209 candidates that found 42 of the 47 advertisements one agent saw, and proposed eight things that are not. Those were three of the city's own speed banners, three shop signs, a mural and nothing at all. It missed a bank's board on a construction hoarding and four banners that were only partly outlined. No second area has been tried.

**Look at every drawn face before using it.** Views can agree on a wrong edge: of the faces drawn on Valencia, six were held back this way. `error_cm` compares the views with each other, not with the survey. On the billboard at 5th and Townsend the corners agree within 7 cm, while the survey's returns along the top front edge lie about 0.3 m in front of the measured face. Nothing has settled which is right.

**A pair of lamp banners often yields one.** Ten faces are recorded on Valencia, of 47 seen. Eight of its nine lamp banners hang beside a twin that is not in the list, and two of those twins never became candidates.

`solve` poses a small area that has no joint fit: the panoramas against each other first, then all of them as one body onto the survey. It was used where the skyline start failed, at an open corner with few buildings. `tighten` then adds what is printed on an accepted face as extra matches. The edges of the face stay out of the fit, so they still test it.

## What is measured so far

- **Published camera positions are wrong here.** Four neighbouring panoramas on the 900 block, each solved alone, moved 2.4 to 3.0 m north and 0.4 to 0.6 m east. At the published poses one building's bays fall on its neighbour's windows.
- **The skyline pose is a start, not an answer.** Four starts for one panorama end within 0.25 m of each other. Lidar then falls on the street-level cornice and bays, but sits about 0.3 m low at the roofline, where the survey misses thin parapet tops.
- **The skyline step carries over.** Two neighbouring panoramas in the Haight and two in the Sunset, each solved alone, agree to 0.6 m and 0.2 m, from published positions 3 to 7 m off. Its colour rule for sky leaks onto pale or blue walls in about 7 of 40 random city panoramas, so a match that ends too far off is refused, and sky should come from a segmentation model before this runs on a whole city.
- **Lidar sees walls.** The street faces of 900 Valencia carry 11 to 13 returns a square metre, mostly on the upper storeys. The returns lie a median 1.3 cm from five straight, parallel lines, which puts both bays 0.90 m deep. The surveyed footprint is 0.4 to 1.0 m outside the real wall.
- **Panoramas come at 7680 × 3840.** Mapillary's 2048 px copies lose trim, signs and parapet shape.
- **10 cm cells and the shared palette are enough for the architecture.** The same front parsed by hand and built by `build.py` keeps its storeys, bays, turret, sashes, transoms and scrolled parapet in the game. Lettering is too fine for cells and belongs to the engine's boards.
- **Colour is measured against white trim, not read off the photograph.** The wall of 900 Valencia divided by its own trim lands within ΔE 2 of a palette entry. Chosen by eye it came out lavender.
- **Most of the city has sharp photographs.** Of 900 panoramas drawn at random from the 29,177 held, 54% are 7680 px wide and 83% are 5000 px or more.

## Valencia cameras

Run from the repository root with the Valencia inputs in `world.ROOT` (called `$D` below). This solve uses the October 2023 panorama drive in `$D/images.json`, its `$D/orig/<id>.jpg` files and `$D/lidar/wide.npz`. The additional northern strip covers the first 20 cameras. Keep the same inputs while reusing `$D/camera-cache/`. Use a fresh area directory for changed inputs.

```sh
P=~/.village/engine/bay/recon-1867/venv/bin/python
D=~/.village/engine/bay/recon-1867/valencia
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
# Fetch once. The original wide crop starts 64 m into the drive.
"$P" engine/bay/recon/lidar_points.py 550885 551030 4179340 4179460 "$D/lidar/camera-north.npz"
"$P" engine/bay/recon/cameras.py prepare
"$P" engine/bay/recon/cameras.py solve
"$P" engine/bay/recon/cameras.py targets
# On the acquisition host, skip the next line if heldout/ is already populated.
"$P" ~/.cache/vw-1867/fetch_orig.py "$D/heldout" "$D/camera-cache/targets.txt"
"$P" engine/bay/recon/cameras.py register
"$P" engine/bay/recon/check_cameras.py --perspective --overlays
```

The skyline start interpolates corrections from 25 photographs, splitting at jumps in the published trajectory. Away from the sampled stretch it extends the nearest correction. The solver matches panorama features and follows corners across side views. It first adjusts all the camera poses and points together, then fits local lidar planes on the ground, walls and roofs. A final adjustment reduces wall errors in points triangulated again from the photos. It lets corrections change gradually along the street.

`$D/cameras.json` holds world centres in metres and world-to-camera rotations. For panoramas, `sigma_cm` estimates local scatter from the 68th percentile of nearby training wall distances. A value of 100 flags little or no survey support, where fewer than ten nearby wall points were available. The perspective step matches each image to the fixed panoramas and fits its pose, focal length and two radial coefficients. In `$D/cameras_heldout.json`, `K` uses original pixels and `distortion` follows OpenCV order `[k1,k2,0,0,0]`. Here `sigma_cm` converts median inlier reprojection scatter to scene units using feature depths. Neither estimate bounds absolute position error.

### What the camera check covers

The fit reserves whole tracks and excludes training features within eight pixels of their observations. The check uses the published geometry with trajectory jumps repaired to discard gross mismatches and low parallax. It triangulates the first and last rays of each retained track and measures both projections at 7680 × 3840. For wall distances it uses all rays and the same local plane in each comparison. Before the last adjustment, a track must land above street level and within 75 cm of a return on a nearly vertical patch. The 12 nearest returns must span the patch with less than 4 cm thickness by standard deviation. This tests distance perpendicular to walls. A shift along a flat wall can still move a window or corner.

The default check applies the overall limits. `--candidate published` and `--candidate skyline` test the two starts. `--strict` also requires every 20 m section to meet both wall limits. See `$D/camera-check.json` for counts and all three results by section, and `$D/overlays/` for six native-pixel crops with red survey returns. A crop includes returns from behind the visible surface.

The Valencia run measured 5,594 reserved tracks, including 693 points with wall support. The pixel limits are 1.5 and 4. The wall limits are 5 and 15 cm.

| Poses | Median px | 90th percentile px | Median wall cm | 90th percentile wall cm |
| --- | ---: | ---: | ---: | ---: |
| Published | 1.43 | 3.70 | 122.61 | 161.27 |
| Interpolated skyline | 2.22 | 7.89 | 20.03 | 91.61 |
| Joint fit | 1.09 | 2.78 | 3.45 | 11.36 |

The joint fit passes overall. **It misses the section target.** Of 26 sections, 16 meet both wall limits, nine miss and one at z 70620 has no qualifying wall points. The worst median is 6.75 cm at z 71020. The worst 90th percentile is 19.92 cm at z 70800. The final section has only one point. In the six crops the survey follows the bays and street cornices. Some east-side returns sit above the roof edge and west-side returns stop below thin eaves.

The fixed solution registered all 141 October 2023 SONY images and 57 of 94 December 2019 iPhone candidates. The median of the per-image inlier errors was 1.63 and 4.62 pixels respectively. These describe the fit on each perspective image. Only the panorama results above use reserved tracks.

Use `--crosswalks` to compare road paint in 13 frames against survey intensity at two intersections. Intensity stays out of the fit. On a 6 cm grid the best match for frames 67 and 68 was 30 cm north of the solved pose. Changing shadows, road markings and panorama stitching can affect the match. Treat this as a warning about along-street accuracy. The wall check alone cannot establish that every corner lands within one cell.

## Photographing the game

`photograph.mjs` serves a pinned SF release on `127.0.0.1` (`--dist`, default `~/.cache/vw-1867/dist-base`, read-only), hides the HUD, held tools, traffic and people, disables TAA/jitter and sparse-vis approximation (`scale=1`, `taa=0`, `roll=0`, `sparseVis=false`), applies optional `runs`/`rows` cell tables via `engine.world.edit` (sorted by `(y, z, x0)`, waiting for `editSeq` and verifying every cell via `engine.kind`), and writes one PNG and one JSON sidecar per shot matching `world.View`'s pinhole convention. When the engine supports the requested `(w, h, f)` natively (inverting `fov.ts`'s wide-aspect cap above 16:9), it saves 1:1 native pixels (`projection.mode = "native"`); otherwise it renders wider and resamples with separable Lanczos-3 (`projection.mode = "resampled"`). Pass `--depth` to also save `<name>.depth` (little-endian `uint16` decimetre ray ranges, `0` for sky) and `<name>.cells.bin` (`int32[4]` `[x, y, z, kind]` first-hit cells from `vis0Texture`/`vis1Texture`).

```sh
node engine/bay/recon/photograph.mjs --shots shots.json --out ~/.cache/vw-1867/renders \
  --cells ~/.cache/vw-1867/dist-base/recon/b01.json:floor --hour 14 --depth
node engine/bay/recon/check_photograph.mjs
```

`check_photograph.mjs` proves the projection end-to-end by placing single bright cells across depths and corners for four cameras (different headings, pitches, focal lengths, native and resampled), checking every marker within `1.5 px` of `world.View.project` (measured `0.20–0.44 px`), verifying `--depth`/`.cells.bin` hits, and confirming a 1-cell (`0.1 m`) camera shift fails the bar.
