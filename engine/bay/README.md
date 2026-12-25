# Baking San Francisco

The Python here turns public data into San Francisco's tiles: it fetches each 1 km square, bakes it into a `BAY1` pack, builds its street graph and cuts the packs into tiles at three levels. `engine/sf/release.py` then stages the tiles as a release. The stages are explained in [the city pipeline](../../guide/city-pipeline.md), and the files they produce in [the San Francisco release](../../guide/sf-release.md).

Everything this writes lives under `~/.village/engine/bay`, never in git. Run the commands from the repository root with the Bay's Python, `~/.village/engine/bay/venv/bin/python`. The scripts import numpy, Pillow, laspy (with lazrs), tifffile, pyproj and shapely, and `earth.py` also needs pmtiles and mapbox-vector-tile.

## Bake one square

To try a change on one square and look at it in the page server:

```sh
PY=~/.village/engine/bay/venv/bin/python
$PY engine/bay/fetch.py 551.7_4183.5      # raw data into ~/.village/engine/bay/raw/<square>/
$PY engine/bay/bake.py 551.7_4183.5       # the pack and names in ~/.village/engine/bay/packs/
$PY engine/bay/tiles.py                   # cut every baked square into tiles
cd engine && node serve.mjs --port 5920   # then open http://127.0.0.1:5920/city?bay=1
```

`VILLAGE_BAY_ROOT` points these scripts and the page server at another root than `~/.village/engine/bay`.

## Keep what was downloaded or computed

The photographs, lidar, solved cameras, labels and results behind the street reconstruction (#1867) are kept in the owner's private cloud backup, for that work and for training the [real-time image model](https://github.com/voxelwright/voxelwright/milestone/11). Run this on a machine with backup access whenever a step finishes. It needs only Python and rclone. The always-on desktop also runs `save` every night (a systemd user timer, `vw-preserve.timer`, with the program as it is on `main`).

```sh
python3 engine/bay/preserve.py status              # what is not saved yet
python3 engine/bay/preserve.py save                # copy it, then compare every file's hash
python3 engine/bay/preserve.py restore recon haight   # bring one area back
```

`SETS` in `preserve.py` lists the folders. Add one when a step writes somewhere new. Built cities are left out, because they can be made again. A folder agents write to has a size limit, and past it the save refuses that set and names the largest folders. A catalogue in the backup's San Francisco folder says what each set is, its licence, size and last check. A changed file's earlier version moves to a dated folder there, and deleting a file here never deletes it there. Keys and tokens are never copied.

`originals.py` fetches the city's panoramas at their original size, with each photographer's name and the full camera metadata. The first sweep kept 2048 px copies, which lose trim and signs. Each square becomes one tar in the backup with its metadata beside it, and nothing stays on this disk. Run it again to carry on after a stop.

Game renders do not need keeping for training. They can be made again from a photograph's solved camera, and will be better each time the buildings are. The photograph, its camera and its labels are what cannot be replaced.

## Option A truthful SF pipeline (`#2580`)

Active everyday San Francisco building fidelity runs through the `#2580` Option A pipeline (6-axis compositional Rust building grammar + local VLM observations + DataSF/lidar priors, judged side-by-side against calibrated street photographs and untouched holdout blocks; see [city-pipeline.md](../../guide/city-pipeline.md#which-buildings-the-photo-lane-may-use) for full stage details):

| Script | Role |
| --- | --- |
| `house_census.py` | Joins near tiles, solved panoramas, assessor/parcel records, and storefront categories into disjoint `clay_powell`, `multi_neighbourhood_sample`, and `noe_holdout` splits (zero network fetches; refuses to write inside a git checkout). |
| `house_views.py` | Cuts rectified wall crops, perspective context views, masks, and exact `?at=&look=&fov=` cameras per front, with drive-slip correction and `doubtful` pose tagging. |
| `house_observe.py` | Queries a local image-text model (`unsloth/gemma-4-31B-it-unsloth-bnb-4bit` by default via `--model`, with `vllm`/`transformers`, or `--backend mock` for plumbing tests) against rectified crops into strict schema forms with multi-view agreement and content-addressed caching. |
| `house_priors.py` | Fits and evaluates building priors from parcel/assessor records and photo observations (`--min-views 1|2`, `--exclude-split`, `--holdout-neighbourhood`), enforcing holdout isolation (`noe_holdout`) and `>= +10` percentage point accuracy lift before promotion. |
| `bake_traits.py` | Deterministic `ARC1` building-trait baker (`--mode priors-only|calibrated`) mapping open-data priors and non-doubtful VLM observations + rectified crop Lab colours into engine palette `Kind`s for `engine/sf/build.mjs --traits`, refusing holdout leaks and in-repo outputs. |
| `house_render_judge.mjs` | Renders the live game from each photograph's exact camera (via `engine/heavy.mjs gpu`), unrolls onto each wall, and ranks fronts in **scorecard.md** / **scorecard.json** for side-by-side human inspection. |

```sh
PY=~/.village/engine/bay/venv/bin/python
$PY engine/bay/house_census.py --out ~/.village/ws4/census/pilot-manifest.json
$PY engine/bay/house_views.py --split clay_powell --out ~/.village/ws4/views/clay_powell
$PY engine/bay/house_observe.py --views-manifest ~/.village/ws4/views/clay_powell/views-manifest.json \
  --out ~/.village/ws4/priors/observations/clay_powell --backend mock
$PY engine/bay/house_priors.py --manifest ~/.village/ws4/census/pilot-manifest.json \
  --out ~/.village/ws4/priors/priors-pilot.json
node engine/bay/house_render_judge.mjs --manifest ~/.village/ws4/views/clay_powell/views-manifest.json \
  --out ~/.village/ws4/judge/clay_powell --dry-run
$PY -m unittest discover -s engine/bay -p 'test_house_*.py'
```

*(Single-block reconstruction research under `#1867` lives separately in [engine/bay/recon/README.md](recon/README.md).)*

## Run the city

Run `full_run.py` directly on the Linux bake host (`knz-omarchy`), then stage the release with `engine/sf/release.py`:

```sh
bay="$HOME/.village/engine/bay"
"$bay/venv/bin/python" -u engine/bay/full_run.py --compact --output "$bay/sf-450-city"
"$bay/venv/bin/python" engine/sf/release.py "$bay/sf-450-city" "$bay/sf-450-city/sf" \
  --compact-store "$bay/sf-450-city/objects"
```

`full_run.py` runs each step as a checkpointed task. A finished task records SHA-256 checksums in `state.json`, and a restart checks them again. A changed recipe needs a new output directory. The one exception is the street fixture rule (`CUT_RULE`): a state recorded under another rule cuts its level-0 tiles again and keeps its verified squares. Before each task it checks free disk (`--free-gib`, 15 GiB by default and at least 18 with `--compact`): a plain run stops with its state saved, and a `--compact` run, as the city job is, waits for room.

For a smaller run, `--pilot` bakes the six squares in `PILOT`. With `--offline-inputs`, the square bake reads its retained observations from the seed directories. The tile cutter can still request Overture and terrain data where a tile extends beyond a survey.

```sh
bay="$HOME/.village/engine/bay"
"$bay/venv/bin/python" engine/bay/full_run.py --pilot --offline-inputs \
  --input-seed "$bay/sf-450-city/inputs" --street-seed "$bay/sf-450-city/inputs" \
  --detail-seed "$bay/sf-450-city/inputs" --output "$bay/sf-six-rebake"
```

Once a city release is staged, score it and promote it as [release.md](../sf/release.md) describes.

## Squares

[sf-squares.json](sf-squares.json) lists every 1 km square touching DataSF's shoreline polygons: 155 with lidar and 11 made from planet data. Square corners end in 700 m east and 500 m north in EPSG:26910. A lidar square is one that intersects county land and a populated node of the USGS lidar index; a square without usable samples fails the bake. `coverage.py` regenerates the file and records a hash of each source response. Around every county square the run cuts planet tiles out to 500 m, 4 km and 16 km at the three levels.

During inventory generation, `coverage.py` calls `node engine/sf/landmark-tiles.mjs --json` to find landmark approaches beyond the county coverage. The full bake includes those tile addresses from `landmarkExtras`. After staging, run `node engine/sf/landmark-audit.mjs --manifest PATH` against the candidate's manifest to check coverage.

## Retained observations

`fetch.py` downloads one square into `raw/<square>/`. `intermediate.py` keeps what the bakes need as `inputs/<square>.zip`, in EPSG:26910 with the north-west edge in `frame.json` and 16 m of padding:

- the DataSF layers as GeoJSON (footprints, streets, curbs, addresses, trees, land use);
- a 1 m ground grid in metres (NAVD88);
- quarter-metre lidar grids: `top_mm`, `count`, `multi`, `intensity` and `footprint` (each pixel's building, counted from 1);
- NAIP colour and near-infrared imagery.

Beside each ZIP are gzip JSON sidecars, each naming its `square`:

| Sidecar | Contents |
| --- | --- |
| `<square>.json.gz` | OSM ways, nodes and relations with the tags the street bake reads, and DataSF registered-business categories and coordinates (no names) |
| `<square>.detail.json.gz` | Extra DataSF outlines, OSM building ways, visible fixtures and wires, and Assessor year, units and storeys by parcel |
| `<square>.stops.json.gz` | Mapillary stop-sign points |
| `<square>.fixtures.json.gz` | San Francisco Public Works street lights and trolley wires, and Mapillary utility poles |

`full_run.py` collects them on its own. `street_detail_sources.py DESTINATION ARCHIVES...` collects the detail, fixture and stop sidecars separately. Public Works fixtures are included by default; `--no-public-works-fixtures` bakes lamps and wires from OSM alone, and needs a fresh output directory.

### Transport levels before the bake

`street_graph.py` reads bridge, tunnel and layer tags from `roadTagVersion: 1` observations. The 155 retained SF observations predate those tags. For these only, `sf-way-levels.json` records non-default levels by OSM way for the exact inventory of roads, closed carriageways, pavements and crossings. The source is [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), ODbL 1.0. Start with the road levels in `cade59660bda` and overlay the OSM survey of 2026-12-15, including pedestrian ways. It used three Overpass queries of the form `way[highway][bridge] (37.68,-122.54,37.85,-122.34)` with `out tags`, substituting `tunnel` and `layer` for `bridge`. Reject incomplete responses.

The SHA-256 per square covers compact JSON rows `[way,bridge,tunnel,layer]` sorted by unique way ID as a string. Missing individual tags default to `no`, `no`, `0`. A different inventory or changed level fails verification. Acquire fresh observations for a changed way set. Use a fresh `full_run.py` output directory when changing the recipe. Old graph checkpoints lack the survey. The later `transport.py` pass adds traffic controls and leaves these levels alone.

## What the bake infers

- **Buildings.** Outlines come from DataSF, repaired where lidar shows a building the outlines miss. Each square's `audits/<square>.json` records source ids with low lidar coverage and what remained after repair.
- **Facades.** Near packs carry facade cues in each outline vertex's flags: an eave height, and residential bays, cornice, garage, stoop, awning and fire escape. They are inferred from parcel use, building age, storeys, units, frontage and the ground-floor classifier.
- **Streets.** `bake.py` grows a carriageway out from every DataSF centreline, and paper streets and stair streets have one with no road under it. `street_detail.py` (`carriageway`) keeps road only where an OSM road reaches it, on every pack (the pilot's frozen ones too). An OSM road is a drivable one (`graph.roads`) or a carriageway closed to cars (`graph.closed`, #580: `highway=busway`, or a drivable non-service way tagged `motor_vehicle=no`, such as car-free Market Street, where buses, taxis and streetcars still run on asphalt). `closed` carries lanes but no car routes over it, and `carriageway` refuses a graph without it rather than paving those streets over (`python -m unittest test_carriageway`):
  - Within half the road's width (1.75 m a lane of the whole road and 3.5 m for parking, at least 5 m) it is road unless it crosses `highway=steps` or a >40% slope outside 2 m of the OSM centreline.
  - Beyond that it is road where the OSM centreline reaches it through road, kerbs, `highway=steps` and >40% slopes being walls, before a DataSF centreline that runs with no OSM road under it does. It never reaches past the end of an OSM road that no road carries straight on from (at a T, past the road across and 1.5 m), nor more than 6 m beyond half the width.
  - The rest becomes pavement, or grass where the aerial picture is leafy. Open paving and planting within 15 m of a paper street's DataSF centreline (one that runs where no OSM road does) takes its ground from one smooth profile along the nearest paper-street centreline (drivable OSM road centrelines are excluded). A centreline whose ends lie within 15 degrees of an axis, and which runs steadily along it, is read along that axis alone, so the risers run straight across the grid rather than in a stagger and never jump where the line bends. Where the profile itself climbs more than one in ten its paving is marked steps (64 on a pavement sample), only where every ground sample a tread reads was laid from it; raw ground is never terraced. Paving beside the laid street whose own ground stands more than half a metre off the profile (the bank beside Greenwich Street's flight), and more than 3 m from a road, is planted, so the flight keeps one clean edge; and on the laid street each open sample takes the paving or planting most of the open 5 by 5 around it has, twice, so no loose slab or notched edge is left (#425, `node engine/sf/check-steps.mjs`). Along OSM's flights of steps elsewhere (park stairs) the ground rises steadily and never falls back, and they are marked steps too. Nothing within 3 m of a road is marked, so a stepped sidewalk along a road keeps its ramp and a flight's foot is a paved landing with its kerb. The core draws steps unramped, in treads of two cells (20 cm).
  `ground_stage.py` then replaces this street ground in a staged release, working from whole kerbs instead of a square's own (#2418, below).
- **Kerbs.** Kerbs and flush crossings are class bits on pavement samples. At level 0 the road surface follows the ground in 2.5 cm steps, except on a flight of steps.
- **Trees.** Trunks are aligned to the DataSF tree inventory, crown heights reject isolated returns, and the leaf colour comes from NAIP colour and near-infrared.
- **Fixtures.** Lamps, poles, signs and wires go in each pack's `SFST` trailer. Heights of masts, signs and hydrants are typical values, not measured. A utility span inferred from lidar needs narrow raised returns along it and photo-supported poles at both ends.

For the two measured pitches on 36th Avenue, run `node engine/sf/check-roof-fronts.mjs /path/to/packs/tiles/0` from the repository root after building the core. It samples the compiled heights across each pitch and checks the Mission flat and three low porch sites.

For a fixed-camera comparison of two built releases, run `node engine/sf/landmark-shots.mjs --dist /path/to/dist-sf --out /path/to/shots` from the repository root for each build. Each image has a sibling JSON file with the requested camera, the rendered eye and forward vector, and the release and renderer digests. The [city pipeline](../../guide/city-pipeline.md#place-and-check-a-landmark) shows how to reproduce a surveyed roof surface and use the neighbourhood poses.

## Lay the street ground again (#2418)

```sh
py="uv run --no-project --python 3.13 --with scipy --with shapely --with pillow --with numpy --with pyproj --with laspy --with lazrs --with tifffile --with pmtiles --with mapbox-vector-tile python"
$py engine/bay/fetch.py city                       # once: every kerb and bike path, into raw/city/
$py engine/bay/ground_stage.py STAGE               # the whole city: 25 to 70 minutes with four workers, by how busy the machine is
$py engine/bay/ground_stage.py STAGE --around 516140 664390 200   # or only near a cell. Repeat for more
$py engine/bay/ground_stage.py STAGE --resume      # finish a run that was stopped among its near tiles
node engine/sf/build.mjs --fast --staged STAGE --out DIST
```

It reads the pinned release and the retained archives and changes neither. STAGE holds a full staged release: tiles it did not touch are the pinned ones. `street_surface.py` holds the rules for what lies where, and `ground_stage.py` the heights, the tiles and the graphs' kerbs.

`sf-street-widths.json` gives the width of each street side without a surveyed kerb. `street_width.py` writes it, and prints how far it is off on squares it did not learn from (run it with `$py` and `--with scikit-learn` too). Run it again after the kerbs, the lidar or the aerial picture change.

## Citywide street audit (#1446)

Run this offline with the 155 retained input archives, the city street graphs and a local copy of the pinned release. Keep reports and pictures in a private folder. The command never requests a photograph or changes the city.

```sh
npm --prefix engine run core -- --release
bay="$HOME/.village/engine/bay"
out=$(mktemp -d "$bay/street-audit.XXXXXX")
"$bay/venv/bin/python" engine/bay/street_audit.py "$out/city.json" --references 3
(cd engine/bay && "$bay/venv/bin/python" -m unittest test_street_audit)
node engine/bay/street-audit.test.mjs
```

Use `--core FILE` to compare a second full core in a fresh report. Use `--release DIR` for a different local release only when the graph and terrain records match the pin. The audit hashes the graphs and each sampled L0 tile, builds the same kerbs as the game and records the core, kerb and manifest digests. The audit records the source and aggregate hash of the graph files used for curb widths. For a legacy build, it checks that the cached road, path, crossing and curb geometry agrees with the release before using those widths. Street names and width lookup IDs can differ. Check the curb digest when comparing reports.

- `networkMetres` estimates how much of each ground-level network has archived cameras within 25 m. The audit restores legacy transport tags from the verified way inventory and excludes bridges, tunnels and other layers. Samples are at most 10 m apart and weighted by length. Opposite directions and overlapping copies of the same way and nodes count once. Pavements here are mapped sidewalks. Camera counts exclude the recognition panel IDs. Nearby cameras may be occluded or part of the same pass.
- `curbMetres` counts oriented curb runs in the build, which can overlap. For a recorded width of at least 2 m, check the cooked ground every metre or less. Use the road class 1.6 m into the street as the datum, including paint and rails. Probe 0.7, 1.3 and 1.9 m inside the curb. Skip stair cells. On wider walks also measure slope 0.7 m short of the recorded back edge, up to 3.9 m from the curb. Ignore this extra point when it lands in a building, on stairs or in the road. Flag runs of at least 4 m where probes encounter a building, the ground rises or falls sharply, or the whole strip is classified as road. A bank or drop spans over 20 cm across the strip and reaches past +30 cm or −20 cm relative to the road. The larger excursion determines the direction. These search thresholds cannot prove a clear route or check a doorway.
- Each finding gives the first and last sampled centres, a target in 10 cm world cells and its three offsets above the road in cm. The optional `outer` point gives its distance from the curb and height relative to the road in cm. Maxima cover the run. Check each station and up to two neighbours on either side for steps within 3 m or a road axis within 1.2 m. Prefer a clear station, then the most camera views, then nearby sidewalk mapping and proximity to the middle. `conflictStations` counts affected stations. Only runs without a clear station get `map-conflict`. Other runs have either `no-view` or a target to `inspect`. An absent sidewalk line within 3 m of the target sets `sidewalkMapped` to false and leaves the lead available. The nearest road name describes the target. Use the coordinates for exact placement.
- `--references N` projects local Mapillary views of the longest N runs marked `inspect` into a sibling `.views` directory. File names use the zero-based finding index and source image ID. Views face the same target from the road side, 5–25 m away, at most 60° off the curb normal and over 5 m apart. The angle is degrees clockwise from north. Check pose, scale, occlusion, date and attribution before using a view. None is automatically a held-out reference.

## The recognition panel

Every release with new tiles is judged at 16 fixed places (`neighbourhoods.json`), each at street level and from 100 m, against a solved Mapillary panorama and a NAIP crop. `panel-floors.json` holds the lowest score each view may have.

```sh
PY=~/.village/engine/bay/venv/bin/python
$PY engine/bay/neighbourhood_panel.py stage --release DEST --places PLACE ...
$PY engine/bay/neighbourhood_panel.py capture --release DEST --port PORT --phase baseline --places PLACE ...
$PY engine/bay/neighbourhood_panel.py sheet --phase baseline --places PLACE ...
$PY engine/bay/panel_gate.py --shots FOLDER     # the pixel gate on any folder of <place>-0.png and <place>-1.png
```

Start the engine's page server with `VILLAGE_BAY_ROOT=DEST` between `stage` and `capture`. `panel_gate.py` reads each picture before any score counts: thin uprights in the sky beyond the photograph's, shade on the street bluer than red by more than 22 (`SHADE_BLUE`), and a vision judge (`JUDGE_MODEL` in `render_checks.py`) that fails a defect two readings both name.

## Check rendered buildings

From the checkout root, use a fresh private build and an unused output directory. Set `REF1`, `REF2` and `REF3` to the three local reference paths. The judge uses the original recognition panel and its cached panoramas. Use `--no-refs` in place of `--refs` and the three paths on a machine missing the references.

```sh
PY=~/.village/engine/bay/venv/bin/python
RUN=$(mktemp -d)
npm --prefix engine run core -- --release
node engine/sf/build.mjs --fast --out "$RUN/dist"
"$PY" engine/bay/building_judge.py --dist "$RUN/dist" \
  --refs "$REF1" "$REF2" "$REF3" --out "$RUN/default"
```

The default uses the checkout's release pin. To check an automatic trial with manual notes off, point `--dist` at the completed trial build, add `--trial-release` with its full manifest SHA-256 and use a new `--out`. This digest identifies the release manifest. Check the bake inputs separately. For a matched second run on the same build, add `--shop-windows` and use another new directory. This requests `shopWindows=1`. Compare both `release` and `snapshot` between the two reports. The snapshot covers the staged renderer and distribution. The judge reserves the GPU for one camera batch at a time. Keep the default capture too. Run the physical entrance comparison separately on the matched bakes.

Exit 2 with a report means incomplete coverage. Exit 1 with a report means the judge found defects. A capture error without a report needs a fresh run. Read both lists even on an incomplete run. The [city pipeline](../../guide/city-pipeline.md#check-the-buildings-at-street-level) explains the evidence. Keep the entire run private.

Run `"$PY" engine/bay/test_building_judge.py` for the controls without a GPU. To replay the known faults in the original default captures on pin `97b6418b9d4b`, run `"$PY" engine/bay/test_building_judge.py --baseline "$RUN/default"`. It reads the frames, first-hit ranges and fitted geometry again, independently of the saved report. Each `.depth` file holds a 960 × 540 grid of little-endian 16-bit words. The low 15 bits store the nearest range in decimetres, with zero for a miss. The high bit marks a visible switched pane. Use this last command only for the faulty baseline.

## Facade paint and evidence

Wall paint from street photographs works under `~/.village/engine/bay/450-city-paint/`. Workers survey street windows from Mapillary panoramas within a shared request budget, and each batch is judged on the panel before it is accepted. While a `hold-acceptance` file exists there, no panel or publication runs. Accept a pending batch with `city_panel.py accept --batch HASH [--scores FILE]`. An accepted batch enters a release through `release.py --paint`, and `paint_publication.py` stages the combined city release.

`facade_evidence.py` measures facade parameters in street photographs. The experimental tile cutter can read the full model output with `VILLAGE_FACADE_EVIDENCE=<records folder>`. Leave that unset for releases. Normal SF staging applies the smaller [reviewed source](evidence-reviewed-sf.json) after accepted street paint. It holds two colours and one material confirmed on separate street photographs. Supply another survey with `release.py ROOT OUT --facades FILE`.

## Files

| File | What it does |
| --- | --- |
| `coverage.py` | Rebuilds `sf-squares.json` |
| `fetch.py`, `intermediate.py`, `dem.py` | Downloads a square and keeps its retained archive |
| `street_sources.py`, `street_detail_sources.py`, `street_inputs.py` | The street sidecars and which of them a recipe reads |
| `bake.py`, `appearance.py`, `surface_detail.py`, `street_detail.py`, `street_trees.py`, `street_furniture.py` | One square's pack: ground, buildings, facades, surfaces, trees and fixtures |
| `street_graph.py`, `transport.py`, `transit_platforms.py` | The street graph, its road levels and controls, and measured boarding islands and rails |
| `ground_stage.py`, `street_surface.py` | Lays a staged release's roads, sidewalks and islands again from the citywide survey |
| `street_width.py` | Reads the width of streets without a surveyed kerb into `sf-street-widths.json` |
| `tiles.py`, `earth.py` | Cuts packs into tiles. `earth.py` makes tiles anywhere from Overture and Mapterhorn. |
| `house_census.py`, `house_views.py`, `house_observe.py`, `house_priors.py`, `bake_traits.py`, `house_render_judge.mjs` | Active `#2580` Option A truthful SF building pipeline (census splits, rectified wall views, local VLM observations, priors, deterministic `ARC1` trait baker, and calibrated photo-vs-render judge) |
| `full_run.py` | The checkpointed city run |
| `compact_store.py` | zstd storage for tiles, and export of a compact release |
| `neighbourhood_panel.py`, `recognition.py`, `panel_gate.py`, `render_checks.py` | The recognition panel and its pixel gate |
| `paint_service.py`, `city_paint.py`, `city_panel.py`, `paint_*.py`, `facade_paint.py`, `frontage.py`, `frontage_tiles.py`, `panoramas.py` | The facade paint survey |
| `facade_evidence.py`, `evidence_*.py` | Facade evidence from photographs |
| `shot.mjs`, `quiet.mjs` | Pictures of the baked place, and running a command asynchronously while holding and renewing GPU turn leases (`maxMs` 90 min) |

## Check a change

```sh
~/.village/engine/bay/venv/bin/python -m unittest discover -s engine/bay -p 'test_*.py'
node engine/sf/check-carriageway.mjs --dist /path/to/built-sf   # a build of the release (sf/build.mjs --fast --out is enough)
node engine/sf/check-streets.mjs --dist /path/to/built-sf       # kerbs, asphalt, slopes and widths over a citywide sample of tiles
node engine/sf/check-street-mounds.mjs --dist /path/to/built-sf # lumps left on roads and pavements over a citywide sample of tiles
```

A change to `bake.py`, `street_detail.py`, `tiles.py`, `ground_stage.py` or `street_surface.py` changes tile bytes, so it needs a new release and a panel pass before the pin moves.

`check-carriageway.mjs` reads a built release's level-0 tiles through this checkout's core (`npm --prefix engine run core`). It fails where a 40 m square holds 3 or more asphalt samples (every 2 m) steeper than 25% and more than half a road's width and 6 m from an OSM drivable road: the paper-street ramps of #364. It also lists the OSM ways steeper than 35% over 3 m or bumpier than 4 cm, and fails on them with `--strict-grades`; release 28814519 has 472 such ways, so they are listed rather than failed. It also fails (c) where a known carriageway closed to cars is not asphalt across its middle (`KEPT`: Market Street at 3rd, 0 of 9 m in b029a3e5, #580). `npm run check` runs it on `engine/dist-sf` where that build exists. `--line x0,z0,x1,z1` prints the surface every metre along a line.

`check-streets.mjs` (#1114) reads the same way over a fixed sample of level-0 tiles (every 24th with a through street, or `--box`) and fails where (a) more than 3% of stations every 25 cm along a surveyed straight kerb draw their kerb more than 15 cm off it, (b) more than 2% of lane samples every metre are a palette grey off their street's mean (a grey apart is 40% of the light), (d) more than 10% of street middles draw their carriageway more than 1 m off the surveyed kerb-to-kerb width; it lists where (c) a graded street's lane rises 10 cm or more between neighbouring 10 cm columns more than once a kilometre (fails only with `--strict-slopes`), and reports how many surveyed widths fit their OSM lanes at San Francisco's 3.0 to 3.7 m with parking. Release 28814519, default sample of 78 tiles, through this core: (a) 2.3%, (b) 0% (8.8% before #1114, the aerial's brightness stepped across greys 8 to 12), (c) 54 risers in 33 km, 42 of them on a lumpy lidar stretch of Cesar Chavez Street, (d) 4.8%, 72% plausible. It reads the finest cells only: what coarser cells draw farther off is not measured.

`check-street-mounds.mjs` (#1115) reads the same way (every 24th level-0 tile, `--every 1` for the whole city, or `--box`), every 50 cm, through the core's `bay_street_probe`. Instead of a blind 2D opening that bleeds across split-level hillside roads and shaves convex crests, it chains ground OSM road edges (`manifest.graph`, skipping bridges and tunnels), fits a 1D asymmetric IRLS smoothing spline along each corridor with junction curvature relaxation and smoothed cross-slope clamped to 18% behind rasterised `kerbs.bin` barriers, and fits a 3 m sidewalk strip along surveyed kerbs plus unkerbed OSM sidewalk lines (covering both concrete `PAVEMENT` and leafy NAIP-NIR `GRASS` tree mounds). It reports corridor mounds (>= 30 cm high over >= 1 m² with a >= 35% side, bound 0; fails with `--strict`), corridor potholes (>= 30 cm deep), off-corridor hillside bank overlaps separately, and mounds over surveyed `STEPS` or within 12 m of a surveyed bridge deck as kept. Pass `--baseline <file.json> --no-regressions` to fail if a repair creates any fresh mound or fresh pothole (matched one-to-one within 5 m against the same `sampleTiles`). Authoritative citywide flattening lives in `street_detail.py` (`street_mounds()` using bounded discrete harmonic interpolation with a pre-commit 35% step guard after `paths()`, plus `trees(..., replace_missing=True)` gated on flattened mounds or NAIP-NIR canopy), pinned by `test_street_mounds.py`, and shipped in the full 155-square SF rebake release `97b6418b9d4b` (default 120-tile sample: `126 -> 111` mounds vs `4ed220c9`, `check-carriageway` pass with Embarcadero `14/14 m` and Broadway `12/12 m`, `check-streets` pass with kerbs off-line `1.9%` and `47` graded lane risers). Each tile is read with 15 m of its neighbours so a mound across a seam is read whole and counted once: in the sampled tile holding its peak, else in the first sampled tile it reaches into.

Both terrain bakes read inland water from the street-detail survey. An OSM multipolygon retains its outer shore and any islands. Eight mapped water features in Golden Gate Park and at the Palace of Fine Arts are retained in `sf-garden-water.json` for older archives of the three survey squares. Each polygon uses the same projected cells as the building footprints. Six still ponds also have measured levels in metres NAVD88. Run `~/.village/engine/bay/venv/bin/python engine/bay/mapped_water.py <inputs-dir>` to reproduce them from retained lidar. Near and distant ground both read these levels.

### Check neighbouring entrances (#1436)

Use the private paired studies from `north_beach.py`. Pass the directory baked with `--experiment segments` as `segments`. For the negative control, bake the same square and places catalogue with `--experiment whole` in a separate directory. Both studies must have manual photo notes disabled. Use a release core that reads the trial segments and fits the shops. The check defaults to the study's saved core. To test a later layout, supply the same `--wasm` file to both commands.

```sh
node engine/bay/entrance_check.mjs --study "$segments" --wasm "$wasm"
node engine/bay/entrance_check.mjs --study "$whole" --frontages "$segments" --wasm "$wasm"
```

The check verifies the release pins, near tiles, frontage files and street overlays. Each proposed shop beside an explicit entrance needs a newly glazed shopfront at the assigned grade and width. The same shop shifted slightly cannot count as an addition. A study without mixed walls cannot establish preservation.

Each fitted stoop and garage must keep its position, clear width, orientation and threshold. The check reads cells across a player's width from the pavement through the door, including timber doors without separate trim and reserved sites for possible garages. A new obstruction, missing stair or lost door fails. The `face`, `entryFlag` and `possibleLastBay` observations can cover the same entrance, so count distinct locations when reporting losses. The North Beach whole-building control should exit 1 with entrance losses in the report.

Run `npm --prefix engine run check -- --only entrance-check` for the small synthetic controls. Run the storefront walk-through separately to check playable doors.
