# Street graph, v1

The street graph is where cars may drive, people may walk and rails run, one file per 1 km square. A release lists them in its manifest's `graph` section as `graph/<square>.json` ([the San Francisco release](../../guide/sf-release.md)). [street_graph.py](../bay/street_graph.py) writes them from OSM and DataSF observations, [transport.py](../bay/transport.py) adds traffic controls, and [life.py](life.py) cuts them down to the street life the page runs.

Positions are integer `[x, z]` pairs in 10 cm cells in the release frame: x east and z south of 500,000 m east, 4,250,000 m north in UTM zone 10N.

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
- `bay/street_graph.py` clips obsolete kerbs within 15 m of a ground motorway or ramp. It keeps nearer local streets and protects mapped sidewalks outside the travel lanes. Both the raster and `sf/kerbs.ts` use the retained pieces. For a split kerb the first piece carries the original `survey` line and the number of consecutive `parts`. The packer orients that original line before trimming it to the pieces so a cut cannot reverse the far side of an island.
- `bay/street_detail.py` limits the extra grade test to 30 m around ground motorways. The test compares the bank with the road at the same station and keeps the 2 m centreline exemption for steep streets. Elevated motorways cannot restore lanes on the ground below.

## Sidewalks and curb grades

The fine tile owns the ground. A sidewalk is a destructible concrete course on that ground. Street detail, walking contact and the first visible hit all use the same 10 cm column, including its live material and height. The drawing code cannot add pavement to an empty column.

- Each square in the ground survey includes 4.9 m of its neighbours. [kerb-joins.ts](kerb-joins.ts) clips those overlaps to the shared edge before widths and driveway mouths are fitted. Matching cuts have to face the same way and meet within 25 cm. A continuous line then has one origin for joint spacing and utility covers. Keep the outer collar where there is no adjoining survey.
- [kerbs.ts](kerbs.ts) orients the survey so positive transverse distance points onto the walk. It carries the width of each segment from [sidewalk-widths.ts](sidewalk-widths.ts) in `SW01`, crossing and driveway mouths in `CW01`, and surveyed surface transit boarding islands from `street-tags.json` in `TP01` ([platforms.rs](../core/src/bay/platforms.rs): raised concrete boarding decks, safety-yellow trackside tactile edges, and traffic-side steel guardrails). Width includes planting space. Zero means unknown. [kerb-levels.ts](kerb-levels.ts) streams the metre grids through the same Wasm build to add `SG01` gutter samples at tile seams. Rebuild the street pack after changing the grade estimator.
- [walk_widths.rs](../core/src/bay/walk_widths.rs) repairs the half-metre land cover against evidence of the road, walk and foundation. Width bounds a search. Steps, trees, soil, tracks, medians and genuine openings can shorten the clear course. [walk_returns.rs](../core/src/bay/walk_returns.rs) routes the curb smoothly around storefronts that meet or pinch the surveyed edge—both on measured frontages (`>= 1.6 m`) and on unmeasured (`width == 0`) blocks whose shared-collar raster and buildings are probed at `<= 0.4 m` spacing across `6.0 m` (strictly inside the `8.0 m` collar minus `1.8 m` `KERB_REACH`), whose full `9.0 m` carriageway is verified against the tile-independent global `Kerbs` index, and whose short (`<= 6.5 m`) recesses are bridged locally with independent left/right taper blends so curbs stay smooth while avoiding scalloping and tile-seam flips (leaving narrow alleys, measured narrow walks, poles on wide unmeasured walks, and adequate setbacks untouched). [walk_banks.rs](../core/src/bay/walk_banks.rs) describes the back of a cut or planted verge in each affected cell. [query.rs](../core/src/bay/query.rs) resolves it, vector curb cuts and apron coverage in the live world. [boundary.rs](../core/src/bay/boundary.rs) rasterises the actual cut through a 10 cm voxel.
- [walk_grade.rs](../core/src/bay/walk_grade.rs) fits a symmetric longitudinal profile from the gutter, using the road interior where the survey includes a bank. It weights adjacent tangents by length and proximity. It fits a 1.4% fall towards the curb, with one 100 mm reveal above the road. These are targets on a clear straight section. A steep street keeps its longitudinal rise. At returns the lip follows both approaches. [landings.rs](../core/src/bay/landings.rs) sets a lowered toe and wings. [driveways.rs](../core/src/bay/driveways.rs) follows an actual garage sill. The tile worker keeps the original elevations and [caches the reversible fit](../core/src/bay/fit_cache.rs) with its survey identity. Replacing the survey or a lot reconsiders the affected work.
- [walk_dividers.rs](../core/src/bay/walk_dividers.rs) keeps the two grades of a narrow split-level median separate. Beyond 3.2 m, the two curb lines can enclose a pair of footways up to 2 m each. Probe both approaches for at least three half-metre samples of pavement between them. A planting pocket can interrupt one walk without dragging the opposite edge uphill. A bank with two narrow lips or a flight of steps keeps its own profile. The coping continues down to 25 mm of relief at a taper. A signed distance selects the carriageway. Only windows containing such a cut upload a second pair of height fields and a distance grid. A retained footway on a steep bank needs a paved approach and usable asphalt below it. Its upper edge follows the local curb normal through short survey spans only while the bank continues. The editable 1.25 cm masks also cut these vertical faces. Treads keep their own level tops.
- [walk_returns.rs](../core/src/bay/walk_returns.rs) moves the curb out, by 1.6 m at most, where a wall, post or tree on a measured face leaves too little walk. Obstructions up to 15 m apart share one curb line, so a row of shops that stand forward does not scallop the curb. The line comes back to the survey where the lane beside it is not clear road, and it is not shared within 3.5 m of a tile's edge, since a tile does not hold every building of the next one. A post or tree with 1.3 m of walk behind it moves nothing.
- [road.rs](../core/src/road.rs) interpolates intact courses for feet and tyres. [road-surface.ts](../page/road-surface.ts) uses those same metre knots to refine depth and slope before shading. Both reject an exposed lower layer. The [moving sidewalk index](../core/src/bay/sidewalks.rs) carries arc distance from the original polyline, including the part outside the window. [walk-field.ts](../page/walk-field.ts) reads it in both passes. The [finish](../page/sidewalks.ts) uses distances in cells, projects each pixel onto the actual sloping plane and changes colour, normal and roughness without moving the walking plane.

Keep the two gutter elevations under a planted pocket. Only the exposed part of the dividing face gets a concrete cap. A continuous verge keeps its sloping soil. [Tree and hedge placement](../core/src/bay/trees.rs) classifies the survey against the original terrain before lowering the slab. A planter keeps its measured height above the sidewalk, a low return cannot grow into a new obstacle and a raised walk retains the measured stem. The voxel and tree mesh use the same height.

The native entrance selector, the optional building release check and the live loader all place the lot and grade its approach before fitting the room. A new building outline invalidates a cached fit. A late survey also regrades already resident pavement. The selected floor and the treads of its stair remain solid at their original heights.

Feet and wheels reuse the [column](../core/src/bay/query.rs) found by a contact ray during the same survey generation. Each substep still samples the grade at the new point of contact. The phone page and mover keep up to 1,024 columns each, compared with 2,048 on desktop. A change of memory budget releases the old table. Run `node test/mover-memory-soak.mjs` from the engine directory to check the five-kilometre phone drive.

Each moving record uses seven floats. Positive lengths describe the original edges. Negative lengths describe flares and rounded returns. A zero length places a fitting along the curb tangent. Its last word distinguishes warning tiles (0), shared wings (−1), driveways (positive half width), inspection covers (−2) and grates (−3). The core tests a whole service position for pavement, clearance from the ends of a flag, landing wings, walls, stems and uprights. These flush fittings never change the grade. Records and bin indices share a 16,384 word limit. The core budgets curbs and ramps first.

Inside bends meet on the angle bisector. The shader corrects the longitudinal coordinate by the offset of the inset course at that point, easing the correction over the adjacent slab. Its derivative also scales the filtered joint and bevel. A width change terminates both grids with one joint. The transverse fade starts beyond the measured course, with a five metre minimum search on a continuous concrete surface. The survey alone can never change a park path into a slab.

### Repeat the sidewalk comparison

Use two complete builds of the same city. Set `BEFORE` and `AFTER` to their respective deployment directories and `OUT` to an empty evidence directory. Run in `engine/`. Keep the baseline read-only. The scripts check the release, rules, Wasm and sampled tile hashes and record the street pack hashes. The camera also checks the assets it actually fetched, resolution, pose and pixel hash.

```sh
node sf/sidewalk-sweep.ts --select "$BEFORE" --dist "$BEFORE" --layout "$AFTER" --out "$OUT/set.json"
for stage in before after
do
  dist="$BEFORE"
  if [ "$stage" = after ]; then dist="$AFTER"; fi
  node sf/sidewalk-audit.ts --dist "$dist" --layout "$AFTER" --out "$OUT/audit-$stage.json"
  node sf/sidewalk-sweep.ts --set "$OUT/set.json" --dist "$dist" --layout "$AFTER" --out "$OUT/sweep-$stage.json"
  node sf/sidewalk-crossings.ts --reference "$BEFORE" --dist "$dist" --out "$OUT/ends-$stage.json"
  node sf/sidewalk-cost.ts --reference "$BEFORE" --dist "$dist" --out "$OUT/cost-$stage.json"
  node sf/sidewalk-views.ts --dist "$dist" --out "$OUT/$stage"
  node sf/sidewalk-views.ts --dist "$dist" --additional --out "$OUT/$stage-extra"
  node sf/sidewalk-views.ts --dist "$dist" --dividers --out "$OUT/$stage-dividers"
  node sf/sidewalk-contact.ts --dist "$dist" --frames "$OUT/$stage" --out "$OUT/contact-$stage.json"
  node sf/sidewalk-views.ts --dist "$dist" --measure --only '^(clay|columbus|filbert|grant|peaks|glen|potrero|dogpatch)-(eye|corner)$' --out "$OUT/time-$stage"
done
node sf/sidewalk-network.ts --reference "$BEFORE" --dist "$AFTER" --set "$OUT/set.json" --out "$OUT/network.json"
node sf/sidewalk-motion.ts --dist "$AFTER" --out "$OUT/motion.json"
node sf/sidewalk-contact.ts --guard --dist "$AFTER" --frames "$OUT/after" --out "$OUT/contact-after.json"
```

The fixed sections in [sidewalk-sites.json](sidewalk-sites.json) exercise ordinary streets, crossings and difficult frontages at 10 cm intervals. The sweep selects additional blocks at survey square centres before looking at the grades. Keep the same selection, including failures. The neighbourhood scan visits short arcs and both edges of islands too. It counts raw breaks even where two real walks face one another across planting or a lane. Use the footprint and gap tests on a traced walk to distinguish a through route from that broader diagnostic.

The longitudinal residual subtracts the local two-metre slope from a single step. This preserves the hill. The fixed route checks allow 5 mm of residual at the 95th percentile and 25 mm at a transition, one quarter of a voxel. Crossfall uses pairs a metre apart. A 2.5% target at the 95th percentile allows for bends and survey variation around the 1.4% design fall. The reveal test spans 40 cm so it includes short stretches of road and sidewalk slope. A 15 mm allowance at the 95th percentile covers the designed crossfall plus one fine cell of uncertainty.

The ordinary rows also have a 4% limit at the 99th percentile. Driveways are checked separately up to 8%, allowing 6.25% for the 100 mm rise over 1.6 m, 1.4% for the paving and a small sampling margin. A 1.2 m clear interval at each station can still leave a pole blocking the next one. Follow both 90 cm and 1.1 m circular footprints through every fixed section, allowing at most 10 cm sideways for each 10 cm forward.

The contact check reads the actual visibility buffers and ray jitter. It reports all eligible pavement tops, clear tops and the largest mismatch with its image pixel. The guard requires clear contact within one 12.5 mm subcell at the 95th percentile and two at the 99th, including on the six holdouts as a group. It also counts every difference larger than a full voxel. The material probe replays identical hits through the production shader during survey and origin changes. It tests both sides of inside bends 0.4 mm apart and follows a fixed joint past the distance fade. For frame pacing run `node test/play-gate.mjs` separately from readback and capture.

The street contrast check also draws the same camera with cast shadows off (`@sun.png`). It applies the photographic asphalt and pavement limits to that whole sample and to the directly lit portion of the ordinary frame. A point counts as lit if it retains at least 80% of its brightness in the control. This keeps a shaded storefront walk out of the comparison with a sunny road. Geometry, paint and aliasing still use the ordinary shadowed pictures. Run `python -m unittest discover -s sf -p test_street_checks.py` with the survey environment to exercise the light and shadow cases.

## Check the streets

`test/street.mjs` checks the street paint, repainted cars and street shots (`street-shots.ts` declares a 75 min GPU turn lease ceiling), `sf/check-highway-grades.ts` checks generated tiles and `kerbs.bin` through the compiled Wasm core for cross-lane motorway concrete, steep off-grade embankment paving/asphalt and legitimate hill/stair controls, and `test/sf-life.mjs` counts people and vehicles and times frames with street life on and off. From the repository root:

```sh
cd engine
node test/street.mjs [--parts cars,marks,walks,shots] [--no-build] [--places "Powell,Castro"]
node test/sf-life.mjs [--no-build]
node sf/check-highway-grades.ts [--dist dist-sf] [--require-footbridge] [--tiles DIR --graphs DIR --kerbs FILE --bridges FILE] [--box x0,z0,x1,z1]
node sf/street-shots.ts --out ~/.village/engine/sf/street-2/new [--only city|realm]
~/.village/engine/bay/venv/bin/python -I sf/street_checks.py ~/.village/engine/sf/street-2/new
~/.village/engine/bay/venv/bin/python -I sf/street_sheet.py photos ~/.village/engine/sf/street-2/new
~/.village/engine/bay/venv/bin/python -I sf/street_sheet.py sheet OLD NEW OUT
```

The highway check needs the offline Wasm core, tagged street graphs and both survey packs. It reads the six pins and the full connecting corridor in cells (`523000,701500,526500,711000`). A larger box still checks all controls. Missing tiles, empty probes and stale levels fail. The controls include hill centre lines, local kerb direction, a yard beneath a deck and walks near 22nd and 16th. It reports steep concrete in yards and the 16th Street yard edge separately. The 22nd Street checks cover both approaches only. The deck itself needs a bridge survey.

`street_sheet.py photos` finds a Mapillary photograph for each view that has none, and `sheet` lays old render, new render and photograph side by side.
