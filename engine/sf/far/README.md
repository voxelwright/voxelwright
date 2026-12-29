# The far view

Past about a kilometre the realm's cells are boxes of 6.4 m and more, and a tower becomes a plain block. So the city is also baked as faces: the outside faces of the lidar's columns, every side of them, in 500 m tiles. `page/far.ts` draws them past 500 m from the eye. Past that distance `page/march.ts` leaves whatever its cells meet in a tile the far model holds, so cells are drawn near and faces far, never both.

The faces ship in the release as its `far` section and `.far` objects. Their format (`FAR1`, 20-byte faces in three bands by size) is in [the San Francisco release](../../../guide/sf-release.md#far1-far-faces).

## Where the faces come from

| Source | Covers | Made by |
| --- | --- | --- |
| The Ina wedge | Bearings 87 to 152 degrees from the eye of the photograph the first view is rebuilt from, out to 3.3 km | `landing/ina/matte.py` (place `ina-all`). Faces are 25 cm out to 700 m from the apex and 50 cm past that, laid out along the streets. Colours are fitted to the photograph. |
| The squares | Everywhere else | `bake.py`, from each square's retained archive. Faces are 1 m. |
| Landmarks | Each landmark in `sf/heroes.json` | `heroes.mjs`, from streamed `LND1`/`LNDB` packs (`sf/landmark-baker`, `core/src/landmarks.rs`) |

`pack.mjs` gives each place one owner. Inside the wedge the wedge's faces win; a tile the wedge holds only in part takes each face by where its middle is. Lidar faces are left out wherever a landmark rule owns the place.

Mapped lagoons can sit at the same elevation as the Bay. The square baker labels their low surfaces and islands `ground-inland`, so the packer preserves them when it filters open sea. The baker merges faces only within the output block. It reads the adjacent cells when calculating a bank’s exposed height. Run `~/.village/engine/landing/ina/venv/bin/python engine/sf/far/test_blocks.py` from the repository root to check that a flat pond and bank remain continuous across block edges. The Palace lagoon and both islands are sampled in the packaged release by `engine/sf/check_water.py`.

### Past the survey

The faces cover only the 155 surveyed squares and the landmarks. The land past them, such as the Marin Headlands behind the Golden Gate and the East Bay, stays the cells' to draw, from the planet's tiles:

- Coarse terrain streams after the first view. The ray marcher defers to distant geometry only in fully surveyed tiles whose required faces have arrived. It continues past a covered cell so it can hit a hill or a player edit farther along the ray.
- The packer checks the union of the actual square footprints before adding a tile to `ground`. At a partial edge, after a failed fetch or with an older listing, the cells continue to supply the ground. The four landmark-only Golden Gate tiles retain their Marin hillside underneath the bridge.

`node test/far-ground.mjs [--far <manifest.json>]` checks both, without a GPU.

In the wedge, faces begin 100 m from the eye instead of 500 m, but only from the wedge's own eye and through a lens narrower than 50 degrees (`looksFromWedge`; by the lens alone a wide window or a raised gun had them so all over the wedge, #2590). That is where the first view's 25 degree lens makes each cell 3 to 7 pixels across, and the wedge's finer faces look better. The listing's `wedge` says where it is. Cut the first view (`landing.mjs`) with `--reach 100` so its first picture has that foreground.

The wedge's colours were fitted under the photograph's light (`landing/ina/light.json`). The listing's `light` carries it, and `far.ts` uses it only inside the wedge, from its eye and through a narrow lens, which is all the photograph vouches for. Faces take the march's fog as cells do.

The Transamerica Pyramid uses the DataSF footprint and the lidar surface. Its regular daylight material follows the white quartz concrete and aluminium louvres documented by San Francisco. As the viewer approaches the photograph’s eye and lens in fair weather, its fitted face colours blend into the daylight finish. The aluminium spire has no office window bands. The same footprint selects the wall colour and sloping roof tint in the near square’s appearance pass. [SF landmark record](https://media.api.sf.gov/documents/r0246-26.pdf)

### Trees

Lidar sees a tree as a solid green column, and a crown over a building's outline as part of that building. For the base release, `crown_rule` in `landing/ina/matte.py` finds every crown and gives it trunks, a ragged top and gaps. Both the wedge and `bake.py` call it. The wedge bakes crowns in layered slabs, with the ragged top and gaps only within 400 m of the eye (`DETAILED`). The square bake writes one smooth slab per crown. Raising `VERSION` in `bake.py` makes `grow.sh` bake every square again.

In whole-city far bakes (`houses.mjs` + `trees-tile.mjs`, #2836), surveyed trees come directly from the core (`bay_trees` over each 500 m tile's four level-0 `BAY1` packs) instead of the old lidar canopy slabs:

- **Crowns and stems**: broadleaf lobe unions and arched palm rosettes are rasterized per tree onto a `1.0 m` (`TREE_CELL = 10`) grid cell by cell, a lobe's surface going in and out with the clumps its leaves lie in (`CLUMP`, by the place in the world) and the air between lobes left open, and 2D greedy-merged (`mergeHouseFaces2D`) into Band 1/2 (`layer: "tree-crown"`, `farWhole() === 2`), with `0.5 m` (`STEM_CELL = 5`) vertical/leaning bark stems and an inscribed `0.5 m`-grid Band-0 proxy box for large trees so Band 0 stays cheap without poking past the rounded Band-1 crown. Every tree belongs once to the 500 m tile its trunk stands in; shrubs (`TreeForm::Shrub`) are omitted from the far model.
- **Replacing old canopy**: each tile builds a `16 m` (`TREE_REPLACE_SQUARE = 160`) per-square mask marked wherever any core tree part (plus a `4 m` halo) falls. Old `far-crown0` and `isSurveyedTreeFace` bark/leafy faces are dropped in marked squares and kept where the city has no trees of its own (hills across the water, trunkless coastal scrub, squares without trunks), still respecting `treesTooHigh` (`LONE_TREE_MOST = 32 m`).
- **Shading (`page/far.ts`)**: `b.whole == 2u` faces keep bark in its own colour and paint leaf faces in the cells' near-leaf colour (`march-shade/surface.ts`, and `leafNight(..., 1.0) * dark * 0.6` by night) at the 500 m handover, blending smoothly into the distant-hill olive and `hillFill` between `900 m` and `2 km` so distant hills and the far coast stay unchanged. Check with `node engine/test/far-trees.mjs`. The metre boxes are bent by their corners' place (`crownBend`) and their leaves shaded in clumps (`farClumps`) until a clump is under two pixels, so a crown at the first ground past 500 m, as the opening view's long lens shows it, is no pile of flat blocks (#2580).

### Ground, streets, lawns, piers, and elevated bridges

In whole-city far bakes (`houses.mjs` + `ground-tile.mjs`, #2838), the ground and above-ground non-building, non-tree structures inside level-0 `BAY1` coverage come directly from the core instead of old lidar ground and clutter faces:

- **Ground heightfield (`GROUND_CELL = 16`, `GROUND_YQ = 8`)**: each 500 m tile loads its 4×4 ring of level-0 `BAY1` packs once (shared with `trees-tile.mjs`) along with worker-scoped `kerbs.bin`, `bridges.bin`, `tunnels.bin`, and landscape `landmarks.bin` ground surfaces (`loadGroundSurveys`). Ground cells are sampled on a globally aligned `1.6 m` grid (`0.8 m` vertical quantization matching LOD-3 `core` ground tops, with a 1-cell border ring for seamless inter-tile risers), normalized into asphalt streets, light/mid/dark concrete pavements and yards, park lawns, beaches, cliffs, piers, and inland ponds, then 2D greedy-merged into `layer: "ground-own"` (`farWhole() === 6`). Open Bay sea (`g <= 10` on `SAND`/`WATER`) is omitted so `far.ts` `fsHorizon` keeps drawing the Bay unchanged; inland ponds (`g > 10` `WATER`) and piers/seawalls are preserved. Ground hidden >= 2 m inside solid building boxes merges its colour to mid concrete for tighter Band 1 face counts, and steep slopes/narrow strips that fall only in Band 1 get an inset `6.4 m` Band-0 backing skirt (`80 cm` below min sub-cell height) so distant hills stay watertight past Band 1 reach without z-fighting.
- **Elevated bridges and tunnel portals (`BRIDGE_CELL = 8`)**: inside tiles touching `bridges.bin` spans/piers or `tunnels.bin` portals, `ground-tile.mjs` walks `core.make_sector(sx, sy, sz, 3)` (`0.8 m` cells) strictly above ground inside the bridge/tunnel volumes and greedy-merges exposed decks, shoulders, Jersey barriers/parapets, box girders, concrete piers, ramps, and tunnel portals into `layer: "ground-own"`.
- **Removing old lidar faces**: in covered quadrants (all 4 quadrants of full L0 tiles, or the covered 250 m quadrants of partial edge tiles), old lidar `ground*`/`land` faces, unnumbered `bid = 0` non-tree `far`/`near` clutter (poles, curtains), and ghost canopy faces (`far-crown0` / tree faces where L0 has no `CANOPY` or over a bridge) are removed. Tiles without level-0 packs (across the water), uncovered quadrants of partial edge tiles, `hero`/`hero-coated` landmarks, and genuine trunkless coastal scrub (`cl & 8`) stay untouched.
- **Shading (`page/far.ts`)**: `b.whole == 6u` bypasses `farPaint`/`farFill` and building window/lamp logic, using the style byte (`w3 >>> 24`) to apply Style C asphalt value (`0.66` with cool binder tint and wet darkening), Style C lawn/hillside grass (`cleanGrass` converging to `hillOliveG` past `800 m` with softened grass risers), top-normal softening on shallow terrain risers (`<= 1.6 m`, keeping true vertical normals on retaining walls, seawalls, piers, parapets, and girders), and Fresnel sky reflection on inland water. Check with `node engine/test/far-ground-own.mjs`.

## Run it

From `engine/`:

```sh
cd engine
npm run core                         # build the FAR1 codec and landmark rules
sh sf/far/grow.sh                    # bake new or changed squares, repack only the tiles they touch
sh sf/far/grow.sh --watch 300        # the same every five minutes, while the city run goes on
node sf/far/coverage.mjs             # how many lidar squares are archived, baked and packed
node sf/build.mjs                    # the static realm, with the far model
node sf/far/check.mjs                # four views: the park beside the photograph, downtown, the Pyramid, a street
node sf/far/check.mjs --only park    # one view
node sf/far/check-pyramid.mjs /path/to/release  # trace the registered skyline camera against packed faces
python sf/check_pyramid.py /path/to/landmark-shots  # compare quartz, aluminium and a shaded wall in the 14:00 PNG
```

Baked blocks go to `~/.village/engine/sf/far/squares/<square>/`, the packed listing and tiles to `~/.village/engine/sf/far/release/`, and pictures to `~/.village/engine/sf/far/shots/`. The Python tools use the Ina venv, `~/.village/engine/landing/ina/venv/bin/python`.

To put new far tiles or a new first-view cut into a release, restock it ([release.md](../release.md)): far tiles first, then cut the first view from that release, because a cut holds faces of the tiles it was made from.

## Files

| File | What it does |
| --- | --- |
| `bake.py` | One square's faces, a block per 500 m tile it touches. Skips a square whose archive is unchanged. |
| `pack.mjs` | Packs the blocks into far tiles and their listing (`far.json`, `far/<band>/<x>_<z>.far`). Repacks only tiles whose sources changed. Raise `PACKED` when the object layout changes. |
| `codec.mjs` | Groups the 20 byte planes. For band 1 the Rust codec sorts within each LOD slice and stores deltas. Offline readers use the same decoder as the worker. |
| `towers.py`, `tower-guard.mjs` | The far tiles that go with a building selection's measured towers |
| `delta.mjs` | Checks those tiles against the release and the selection, and merges them into a private build |
| `heroes.mjs` | Landmarks' faces from their rules, as a source for `pack.mjs` |
| `houses.mjs`, `houses-tile.mjs`, `houses-worker.mjs`, `trees-tile.mjs`, `ground-tile.mjs` | Generated buildings' (`HSE1`/`HSX2`/`HSV1`), core surveyed trees' (`bay_trees`), and core ground/bridges/tunnels' (`ground-own`) faces from the core, removing old surveyed building faces, replaced canopy slabs, and old lidar ground/clutter in partial or tile-by-tile whole-city mode and writing changed tiles and a listing for a private build |
| `coarse.mjs`, `coarse-tile.mjs`, `coarse-worker.mjs` | Rewrites coarse `BAY1` tiles (`tiles/1` at 2 m, `tiles/2` at 16 m) with generated buildings' dominant wall kinds, roof tints, and roof heights using the shared finish helpers in `houses-tile.mjs`, preserving landmarks, bridges, trees, and ground and clearing unreplaced surveyed blocks to open ground |
| `landing.mjs` | The first-view cut: of every band, only the faces seen from the realm's arrival camera (`sf/realm.json`), one object a tile, fetched before the first picture |
| `grow.sh` | Runs `bake.py`, `pack.mjs` and `coverage.mjs` |
| `coverage.mjs` | Squares wanted, archived, baked and packed |
| `check.mjs` | Shots from four eyes with faces drawn, bytes held and fetched, and GPU ms with and without the far model |
| `measure.py` | The park's skyline against the photograph |
| `sheet.py` | Contact sheets of `check.mjs` runs |
| `strike.mjs` | Where a ray meets the far faces, without a GPU (used to seat signs on towers) |

## Address switches

| Switch | Default | Meaning |
| --- | --- | --- |
| `?farreach=` | 500 | Metres from the eye where faces begin. 0 turns the far model off. |
| `?farcull=0` | on (desktop) | Draws the asked sections whole, with no test of each face on the GPU (`far-cull.ts`) |
| `?farnear=` | 100 | Metres from the eye where faces begin inside the wedge |
| `?farlight=fill,gain` | the listing's `light` | The faces' light |
| `?fardetail=` | 0.75 (High/Ultra; 1.5 Med, 2.0 Min) | How many pixels across a face must be to be drawn |
| `?farfaces=` | 12000000 (6M tablet, 3M phone) | The most faces held (clamped to 100,000–20,000,000). When the view asks for more detail than that, the nearest tiles get it, further detail is let go for them, and the tiles past it stay coarse cells (`engine.far.stats.cells` counts them) |
| `?farlanding=URL` | | A first-view cut's listing, for a release without one |
| `?farcutfit=` | 1.6 | How much taller than its tallest picture the first-view cut is still trusted. zahynailo.dev's landing sets `cutAlone` (`far.ts`): there the cut is the far model at its eye on every lens and picture size, because its folder holds no bands |
| `?farthest=` | 16000 (6000 on `saveData` / `2g` / `3g`) | Metres from the eye out to which far tiles are drawn and streamed (clamped to 100–50,000) |
| `?packs=0` | enabled | Disables reading `VXPK` release packs (landing cut pack and 2 km band-0 packs under the built release) and falls back to individual `.far` objects |

The two-metre ground cells use the same inland shorelines as the near bake. A mapped island keeps its own ground colour. The source signature includes the water geometry and any measured pond levels. The packaged water check reads the elevation of actual FAR1 faces and all four near-ground samples at two points in each levelled pond.

## The skyline of measured towers

A building selection ([the San Francisco release](../../../guide/sf-release.md#measured-towers-and-world-identity)) gives some towers measured tiers (`TWR1`) and others a crown of level and sloped planes (`CRN1`). Without the steps here their cells change up close and the far model keeps the lidar's old shape past 500 m. `towers.py` bakes the far tiles that go with a selection. `sf/build.mjs --buildings` merges them into the private release it makes.

Run it from the repository root with the far bake's Python environment, Shapely 2, and the built core and Brotli Wasm modules. `$DIST` is a build of the survey release the selection names, which is only read. `$EXAMPLES` is the folder of debug examples in the Cargo target folder, where the first line builds the two readers. Give `--reader` only for a selection with `towers` and `--crowns-reader` only for one with `crowns`. `$OUT` must not exist yet. On a shared machine queue the bake with `node engine/heavy.mjs cpu`. Baking 68 towers and 14 crowns took two minutes and 1.3 GB.

```sh
cargo build --manifest-path engine/core/Cargo.toml --example building_rules --example crown_rules
python engine/sf/far/towers.py --sf "$DIST/sf" --buildings "$SELECTION" \
  --reader "$EXAMPLES/building_rules" --crowns-reader "$EXAMPLES/crown_rules" --out "$OUT"
node engine/sf/build.mjs --buildings "$OUT/buildings.json" \
  --placed-things games/voxels-world/places/sf/placed-things.mjs --out "$PRIVATE_DIST"
```

`$OUT/buildings.json` is the selection with a `far` record. `$OUT/far.json` names the release and the exact `TWR1` and `CRN1` sections it was baked from, each replaced band with the digest of the one it replaces, the building number each tower's faces carry, and what became of every tower of both. Keep both folders private.

There is one encoding of a tower, under one survey key. The heights come from the selection's own sections through the core's readers, rounded to the far model's whole metres. For a crown, `crown_rules roofs` answers the roof at the middle of each metre column, so no plane is read here, and a slope becomes terraces of one metre. A column changes only where it is the building's own in the survey, inside the tier and its parents or the crown's outline, and where no neighbour's wall is bared or buried. Ground, crowns, colours and window styles stay the original bake's.

A tower keeps its old skyline, with the reason in `kept`, when:

- the tile holds the photograph's faces, or the tower stands in the photographed wedge or the first view
- it stands beside a landmark
- the archives do not repack to the release's own faces for its tiles, for example where a landmark's rule took lidar faces out
- the archive has no outline of its key, or an ambiguous one, or another base or shape
- the release's own faces do not single out one building that fills the outline's box, or the bake gives the tower more than one building number
- two survey squares disagree about it at their seam

A fast trial can show these roofs up close while the skyline stays as surveyed. A release build refuses a selection with any such keys in `kept`, or measured roofs without a skyline. Leave the held keys out of the measured sections and bake the skyline again. Review the handover even for a complete bake.

The build proves the delta again before it merges anything. It refuses another release, other towers or other crowns, a band whose old or new bytes are not the ones named, a tower left out of the account or selected twice, and any changed face that does not carry the number of a tower named for its tile or does not stand at it. So a neighbour inside a turned tower's box cannot change with it. The delta's word on the numbers is not enough: each must be the one building that fills the box of the tower's survey key in the release's own faces, and still fill it in the new ones. A band's header is worked out again from its faces, so no neighbour can be hidden by a wrong bound, a wrong LOD count or a move to a finer band. All other sections must keep every word. The heights themselves are not read again: they rest on the bake. The new bands are part of the manifest, so the release gets a new digest. A build of linked folders first makes its own folder of links, and the staged release is never written.

To go back, build with the selection that has no `far` record, or select the earlier release.

```sh
npm --prefix engine run check -- --only building-skyline,far-towers,building-release
cargo test --manifest-path engine/core/Cargo.toml --example building_rules --example crown_rules
```

`far-towers` runs the Python tests of this folder in an environment `uv` makes. CI skips it, so run it after a change to the bake.

## Generated buildings (`HSE1`) in the far view

Buildings generated from rules (`engine/core/src/houses/`, `HSE1` + optional `HSX2`/`HSV1` records) register as landmarks (`landmarks::HOUSES + i`) and are drawn in cells near the eye. `houses.mjs` bakes the same generated buildings into `FAR1` faces in all three bands so near and far agree past 500 m:

```sh
node engine/sf/far/houses.mjs --houses <file.hse> --release <dist-or-release> --out <dir> \
  [--step 8] [--workers 2] [--whole-city | --partial] [--brotli [5|11]]
```

The mode comes from the pack's own note (the `.json` of the same name beside it, written by `engine/bay/bake_city.py`), or from the flag where there is none. A whole-city `far.json` names its pack's digest (`houses`), and `release.py --restock` takes only the pack, the far tiles and the coarse tiles of one bake. Both bakers refuse a release that has generated buildings already: `--release` is the survey it was made from.

- **Partial mode** (default, or `--partial`): runs in-process, replaces only old building faces on the selected lots (numbered footprints with `>= 50%` of faces inside `house.in_lot`, `solid` church faces on those lots, and tall unnumbered lidar overhangs along the perimeter), bakes every selected building at full `step` detail, and keeps untouched tiles byte-identical to the release.
- **Whole-city mode** (a pack noted as whole, or `--whole-city`): streams tile by tile across 1 or 2 deterministic worker processes (`houses-worker.mjs`, bounded memory, bit-for-bit identical output regardless of worker count). Only the houses touching each 500 m tile (plus a 25 m seam margin) are loaded into `core.wasm` at a time.
  - **Tall buildings (`>= 24 m` actual height)**: sampled at `step` (default `8` = 0.8 m) through `core.hero_faces`, with weathered brick skins normalized and glass tagged as room glass (`style 15`, coated RGB), unlit spandrel glass (`FAR_SPANDREL = 13`), or street-floor hall glass (`FAR_HALL = 12`). Band 0 carries an inset watertight procedural-window shell (`layer: "house-far"`, `b.whole = 4` in `page/far.ts`: its cells' own paint by day, matching the release's `paneGain = 2.4 -> 1.5` night lighting and `farPane` daytime window rows with zero `style = 0` occlusion). Detailed `step` faces are split under 4 m so they sit in Band 1/2 (`layer: "house"`, `b.whole = 3`) 20 cm in front of the backing shell, preserving full architecture, sky reflections, and lit windows at 500 m to 1.5 km.
  - **Low houses (`< 24 m` actual height)**: sampled at 1.6 m to extract each house's heightmap and dominant wall/roof colours, then merged into shared 5.625-degree global angle-bucket 2.5D heightfields on a 2.0 m global lattice (2.0 m vertical quantization) in `layer: "house-far"` (`b.whole = 4`: painted by day as the cells are, without the corrections the photographed city's roofs and glass take, and matching the release's night window brightness at every distance). Touching rowhouse party walls cancel seamlessly across lots and tile seams, roofs keep their own colour (`style 0`), walls carry anti-aliased procedural window rows (`style 1..3`, day and night), and zero sub-1 m Band-2 flicker faces are emitted.
  - **Release layout & surveyed face removal**: written tiles preserve the input release's `delta` header flag (`false` on today's SF release) so tiles decode cleanly everywhere without requiring `brotli.wasm`. Every `solid` face and every surveyed `bid > 0` face in `far`/`near` is deleted except protected landmarks: Transamerica Pyramid (`surveySkin = 1`), Coit Tower and any unreplaced `special` outline from level-0 `BAY1` tiles, and unreplaced surveyed footprints adjacent to authored landmarks (`sf/heroes.json`, e.g. Pier 3 shed behind Pier 3 bulkhead). In quadrants covered by level-0 `BAY1` packs, old lidar `ground*`/`land` faces, unnumbered `bid = 0` non-tree `far`/`near` faces, and ghost lidar canopy faces (outside L0 `CANOPY` or over bridges) are replaced by `ground-tile.mjs` (`layer: "ground-own"`) and `trees-tile.mjs` (`layer: "tree-crown"`). Uncovered tiles (across the water), uncovered quadrants of partial edge tiles, `hero`/`hero-coated` landmarks, and genuine trunkless coastal canopy are preserved and tallied in `report.json`.
  - **Whole-city `bid = 0` guard (`auditWholeCityBid0`)**: after a whole-city bake, every remaining `bid = 0` non-tree face in `far`/`near` standing more than 12 m over bare ground, off water, canopy, bridges (`bay/bridges.bin`), and authored/protected landmarks is counted, clustered, printed, and recorded in `report.json` (`leftoverBid0`).
- Touched tiles are dropped from the arrival landing cut.

`live-snap.mjs snap --far <dir>` serves a pre-baked far folder directly (zero re-baking), and `live-snap.mjs snap --houses <file.hse>` without `--far` runs the fast in-process partial bake for small house files. Check the baker with:

```sh
node engine/test/far-houses.mjs [--houses <file.hse> --release <dist-or-release>]
```

## Generated buildings (`HSE1`) in coarse `BAY1` tiles (`tiles/1`, `tiles/2`)

From level 5 on (`3.2 m` cells and coarser), the ray marcher draws buildings through `What::Mass(roof, tint, wall)` from the coarse `BAY1` packs (`tiles/1` at `tstep = 20`, `tiles/2` at `tstep = 160`) whenever the far faces are off or have not arrived yet. `coarse.mjs` bakes generated buildings into those coarse tiles in the same `BAY1` format so the coarse city matches the generated buildings and far faces:

```sh
node engine/sf/far/coarse.mjs --houses <file.hse> --release <dist-or-release> --out <dir> \
  [--step 8] [--workers 2] [--whole-city | --partial]
```

- Reuses `houses-tile.mjs` (`extractHouseCoarse` / `resolveDominantKinds`) to build each house in `core.wasm` and extract its dominant wall kind, roof tint, and per-column roof height. Glass curtain-wall towers store `GLASS | (ci << 8)` in `walls[]`, and `What::Mass` in `engine/core/src/bay/query.rs` renders coarse `GLASS` walls as opaque `CONCRETE` in that glass colour (and honours the building's real `ROOFING` roof tint instead of a cyan glass cap or random `roof_tint` remap) so daylight colours stay close to the far faces and night windows stay lit.
- Rasterizes `tiles/1` (`2 m` cells) with 4×4 sub-cell coverage per cell (taking the building that covers most of each cell, deterministic tie-breaks) across 1 or 2 workers, then coarsens `tiles/2` (`16 m` cells) directly from the updated `tiles/1` grids.
- Leaves authored landmarks (`sf/heroes.json`), tile-drawn landmarks (`special = 1, 2`), surveyed bridges (`bay/bridges.bin`), trees (`CANOPY`), and open ground untouched, and clears unreplaced surveyed `BUILT` cells inside the surveyed city region to open ground.
- Marks each tile that has a building in it as made from the generated buildings (`GENERATED`, bit 1 of the `BAY1` flags). A core takes off the samples a building's own walls stand in, and in cells over 1.6 m it reads them back from a tile with that mark.
- Finds a building's tiles by the ground it stands on (`spans` of `parseHousePack`) as well as by its key, which has no side over 204.7 m.
- Writes only changed `tiles/1/*.bay` and `tiles/2/*.bay` files plus `coarse.json` and `report.json`. Pass `--coarse <dir>` to `engine/sf/live-snap.mjs` to serve them over a release's tiles (next to `--houses` and `--far`). Check with:

```sh
node engine/test/far-coarse.mjs
```
