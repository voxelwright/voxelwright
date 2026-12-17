# Street graph, v1

The street graph is where cars may drive, people may walk and rails run, one file per 1 km square. A release lists them in its manifest's `graph` section as `graph/<square>.json` ([the San Francisco release](../../guide/sf-release.md)). [street_graph.py](../bay/street_graph.py) writes them from OSM and DataSF observations, [transport.py](../bay/transport.py) adds traffic controls, and [life.py](life.py) cuts them down to the street life the page runs.

Positions are integer `[x, z]` pairs in 10 cm cells in the release frame: x east and z south of 500,000 m east, 4,250,000 m north in UTM zone 10N.

For [reconstructed shops](../bay/recon/README.md#putting-answers-in-the-game) the landmark baker seats each column
on the game grade plus any raised pavement. On the walk the landmark owns the column from the first free cell up,
so the city keeps its kerb and pavement even inside a recessed entrance. The street graph stays unchanged.

## A file

`{version: 1, square, ...arrays}`. A segment is included whole when it touches the square or a 5 m collar around it, so neighbouring files overlap. Load the adjacent squares for a seam and join by id.

| Array | Each entry |
| --- | --- |
| `roads` | A directed carriageway segment in traffic order: `id`, the two OSM node ids in `nodes`, `line`, street `name`, the nearest DataSF centreline `cnn` or null, `lanes` in this direction, `lanesInferred`, and the OSM `highway`, `tunnel`, `bridge` and `layer` strings. OSM one-way is respected. An untagged two-way road splits its lanes evenly, at least one each way. |
| `turns` | `[from road id, to road id]` for each allowed continuation at a shared OSM node. U-turns are left out, and simple via-node turn restrictions are applied. Via-way, conditional and per-lane restrictions are not represented. |
| `pavements` | A mapped footway, pavement, pedestrian street, path or steps, both directions: `id`, `nodes`, `line`, `kind`. Ends join by OSM node id, crossings included. |
| `crossings` | A mapped crossing way: `id`, `nodes`, `line`, `kind`, and its `markings` tag or null. Null is no evidence of paint. |
| `kerbs` | A DataSF surveyed kerb polyline clipped to the square and its collar: `id` (the source object id, which can repeat across pieces) and `line`. Use kerbs for street-edge placement where present. |
| `tracks` | A cable car or San Francisco narrow-gauge (1067 mm) tram track centre segment: `id`, `nodes`, `line`. |
| `parking` | An OSM parking-tagged side of a road: `id` (the segment's `<OSM way>/<from node>/<to node>` plus `/left` or `/right`), `side`, `kind`, and `line` offset 3.2 m from the centreline. Stall boundaries and restrictions are unknown. |

Road, pavement and track ids are `<OSM way>/<from node>/<to node>`, stable across squares. Mapped ways can end where coverage or mapping ends.

Graphs marked `transportVersion: 1` carry `bridge`, `tunnel` and `layer` on roads, closed carriageways, pavements and crossings before appearance or street detail runs. A surveyed way defaults to `"no"`, `"no"` and `"0"` and retains subtypes such as `building_passage`. [The retained survey](../bay/README.md) covers older observations. Rebuild old graphs before using the new bake.

## Points

Each point belongs to the one square whose half-open bounds contain it, so these arrays do not overlap.

| Array | Source and meaning |
| --- | --- |
| `controls` | OSM road nodes tagged `stop` or `traffic_signals`: `node`, `point`, `kind`, `direction`. `allWay` is true only for `stop=all`; null means unknown. |
| `stopSigns` | [DataSF Stop Signs](https://data.sf.gov/d/4542-gpa3): `id`, `point`, and the CNN, facing or status when supplied |
| `signals` | [DataSF Traffic Signals](https://data.sf.gov/d/ybh5-27n2): `id`, `point`, CNN and signal number when supplied |
| `photoStopSigns` | Mapillary stop-sign sightings as bare points, with no junction inferred |

## Street life

`life.py` writes `<square>.json`, `transit.json` and an `index.json` of `{path, bytes, sha256}` records. A life file keeps `walk`, `roads`, `park`, `rail` and `heads` as flat number arrays, carries the four point arrays above, and stores each way's OSM tags once in `roadTags`. Its docstring gives every field. Both mapped `parking` sides and inferred kerb slots in `park` follow one-way street directions (`parking_slot_reversed` checks forward/reverse edges in `roads`, and inferred left-kerb slots keep the one-way tangent rather than flipping 180°), while skipping motorway/ramp shoulders and divided-boulevard center medians (`busway` or opposing `trunk`/`primary` carriageways). `transit.json` holds the streetcar and cable car routes and the bus and trolleybus routes with their stops.

```sh
~/.village/engine/bay/venv/bin/python engine/sf/life.py --graphs GRAPHS --out OUT
~/.village/engine/bay/venv/bin/python engine/bay/transport.py ROOT OUT
```

The inputs never hold business names or mailing addresses: only the DataSF registered-business categories and coordinates.

`?street=0` turns street life off in the realm.

## Highway grade separation and surveyed kerbs

- `bay/bake.py`, `bay/street_graph.py` and `bay/street_detail.py` ignore vacated DataSF `PAPER_FWYS` and `PAPER_WATER` centrelines while keeping `PAPER`, `UPROW` and `STREETS_PEDESTRI` stairways intact.
- `bay/street_graph.py` clips obsolete kerbs within 15 m of a ground motorway or ramp. It keeps nearer local streets and protects mapped sidewalks outside the travel lanes. Both the raster and `sf/kerbs.mjs` use the retained pieces. For a split kerb the first piece carries the original `survey` line and the number of consecutive `parts`. The packer orients that original line before trimming it to the pieces so a cut cannot reverse the far side of an island.
- `bay/street_detail.py` limits the extra grade test to 30 m around ground motorways. The test compares the bank with the road at the same station and keeps the 2 m centreline exemption for steep streets. Elevated motorways cannot restore lanes on the ground below.

## Check the streets

`test/street.mjs` checks the street paint, repainted cars and street shots (`street-shots.mjs` declares a 75 min GPU turn lease ceiling), `sf/check-highway-grades.mjs` checks generated tiles and `kerbs.bin` through the compiled Wasm core for cross-lane motorway concrete, steep off-grade embankment paving/asphalt and legitimate hill/stair controls, and `test/sf-life.mjs` counts people and vehicles and times frames with street life on and off. From the repository root:

```sh
cd engine
node test/street.mjs [--parts cars,marks,shots] [--no-build] [--places "Powell,Castro"]
node test/sf-life.mjs [--no-build]
node sf/check-highway-grades.mjs [--dist dist-sf] [--require-footbridge] [--tiles DIR --graphs DIR --kerbs FILE --bridges FILE] [--box x0,z0,x1,z1]
node sf/street-shots.mjs --out ~/.village/engine/sf/street-2/new [--only city|realm]
~/.village/engine/bay/venv/bin/python -I sf/street_checks.py ~/.village/engine/sf/street-2/new
~/.village/engine/bay/venv/bin/python -I sf/street_sheet.py photos ~/.village/engine/sf/street-2/new
~/.village/engine/bay/venv/bin/python -I sf/street_sheet.py sheet OLD NEW OUT
```

The highway check needs the offline Wasm core, tagged street graphs and both survey packs. It reads the six pins and the full connecting corridor in cells (`523000,701500,526500,711000`). A larger box still checks all controls. Missing tiles, empty probes and stale levels fail. The controls include hill centre lines, local kerb direction, a yard beneath a deck and walks near 22nd and 16th. It reports steep concrete in yards and the 16th Street yard edge separately. The 22nd Street checks cover both approaches only. The deck itself needs a bridge survey.

`street_sheet.py photos` finds a Mapillary photograph for each view that has none, and `sheet` lays old render, new render and photograph side by side.
