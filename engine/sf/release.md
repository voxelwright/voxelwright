# Staging and pinning a San Francisco release

How to cut a release with `release.py`. What a release contains, the BAY1 and FAR1 formats and what a reader checks are in [the San Francisco release](../../guide/sf-release.md).

Run every command from the repository root with the Bay's Python:

```sh
PY=~/.village/engine/bay/venv/bin/python
```

## 1. Stage

`ROOT` is a verified `full_run.py` output (`<root>/state.json` and `<root>/packs/`). `OUT` is a staging folder that plays the site's `sf/` folder. The city job stages into `~/.village/engine/bay/sf-450-city/sf` on its own.

```sh
$PY engine/sf/release.py ROOT OUT
```

It checks every object against the run's checkpoint hashes, writes `OUT/releases/<digest>/`, and prints the digest with "panel required to promote". Options:

| Option | Adds |
| --- | --- |
| `--far FAR_JSON` | The far model: the listing `sf/far/pack.mjs` writes, with the `far/<band>/` folders beside it |
| `--life DIR`, `--cars DIR` | Street life from `sf/life.py` and vehicles from `sf/cars.mjs`. Without them, `<root>/life` and `<root>/cars` are used if present. |
| `--graphs DIR` | Street graphs from outside the run. Otherwise `<root>/packs/graph` is used. |
| `--paint BATCH_JSON` | An accepted facade paint batch, written into the level-0 tiles as `SFPT` rows |
| `--facades FILE` | Replace the bundled three-footprint SF survey with a reviewed wall source in the release frame. Staging applies it after SFPT and carries its credit into the manifest. |
| `--compact-store DIR` | Keep tiles as shared zstd bases in `DIR` instead of full copies |
| `--inventory-only` | Write the manifest only, for inspection |

The [bundled survey](../bay/evidence-reviewed-sf.json) is a working input example. Each key lists the ordered 10 cm footprint corners. Each record gives the zero-based last vertex of each ring, the original BAY1 wall word, source camera IDs and a held-out camera ID. Supply only the reviewed `palette` index (1–255), `material` (7 concrete for a smooth finish, 8 brick, 9 plaster with fine horizontal courses), or both. `poses` supplies the solved x,z in cells for each ID. The source names its frame and attribution. Staging requires the same original wall, residential use and ring geometry on each copy. It skips known walls, special forms and any footprint with an SFPT edge.

Check the previous and candidate exported level-0 directories against that source:

```sh
$PY engine/bay/evidence_check.py engine/bay/evidence-reviewed-sf.json --tiles BEFORE/tiles/0 AFTER/tiles/0
```

Use corresponding sets of tiles covering all supplied footprints. The check reports missing and unexpected row edits and compares every other byte, including fixtures and paint.

Before the panel, build the candidate and check that its carriageway lies only on OSM's drivable roads (#364):

```sh
node engine/sf/build.mjs --from ROOT --fast --out DIR    # stages ROOT's candidate into DIR and points DIR at it
node engine/sf/check-carriageway.mjs --dist DIR
node engine/sf/check-steps.mjs --dist DIR
node engine/sf/check-spots.mjs --dist DIR
node games/voxels-world/places/sf/ad-boards/place.mjs --dist DIR --check    # the AI billboards still stand; --settle mends placed.ts
```

## 2. Promote after the panel

New tiles need the visual panel. Score each of the 16 places in `engine/bay/neighbourhoods.json` at street level and at 100 m, then run the same command with the receipt:

```sh
$PY engine/sf/release.py ROOT OUT --panel RECEIPT [--core CORE_WASM]
```

The receipt is JSON with:

| Field | Value |
| --- | --- |
| `release` | The candidate's digest |
| `previousRelease` | The release `<out>/current.json` pins now, or `null` for the first |
| `coreSha256` | SHA-256 of the tested core Wasm: the page's built core by default, or the file `--core` names |
| `panelSpecSha256` | SHA-256 of `engine/bay/neighbourhoods.json` |
| `scores` | Each place name to `[street, 100 m]`, both numbers from 0 to 10 |

`release.py` moves `<out>/current.json` only if every score is at least the previous pin's and the floor in `engine/bay/panel-floors.json`. It saves the receipt as `panel-<sha256>.json` beside the release. A stale receipt or one lower score leaves the pointer as it was.

## 3. Restock street life, vehicles or the far model

When the tiles stay the same, restage the pinned release with only the new parts. `sf/cars.mjs` cleans each vehicle's finest outside look with `sf/sculpt-cars.mjs` before building coarser looks (specks off, pinholes and edge gaps sealed, nubs smoothed). `ROOT` is unused, so pass `-`:

```sh
$PY engine/sf/release.py --restock --life LIFE_DIR --cars CARS_DIR - OUT
$PY engine/sf/release.py --restock --far FAR_JSON - OUT
$PY engine/sf/release.py --restock --landing LANDING_DIR --base DIGEST - OUT
```

- `--far` takes a listing holding only the tiles to replace. It merges the `ground` and `landmarks` keys for those tiles, preserves known coverage on byte-identical older bands, and retains the credits for both source sets. Incoming `wedge` and `light` settings replace the base values when present.
- `--landing` takes the folder `sf/far/landing.mjs` wrote (its listing and the `far/landing/<key>.far` objects).
- `--base DIGEST` starts from another release staged in `OUT` instead of the one `<out>/current.json` pins.

Restock `--far` first, then cut the first view (`landing.mjs`) from that release and restock `--landing` with `--base` set to it, because a cut holds faces of the tiles it was made from.

### A generated city

A new bake of [every building](../../guide/city-pipeline.md#generating-every-building-of-the-city) goes in as one step, because the pack, the far tiles and the coarse tiles must show the same city:

```sh
$PY engine/sf/release.py --restock --houses $W/city.hse --far $W/far/far.json --coarse $W/coarse --base DIGEST - OUT
node engine/sf/far/landing.mjs OUT/releases/NEW --reach 100 --out $W/landing
$PY engine/sf/release.py --restock --landing $W/landing --base NEW - OUT
```

- `--houses` reads the note beside the pack and refuses a part of a city, a changed file, or a pack made from another survey than the base stands on. The object and its digest go into the manifest as `houses` ([format](../../guide/sf-release.md#the-generated-city)), and the credits of the photographs behind the designs go with it.
- `--far` and `--coarse` take only listings that name this very pack. That holds for every later restock too: a far tile packed from the survey would put old buildings back, so change the survey release, bake the city again and restock all three.
- The old landing cut is dropped with the tiles it was cut from, until `--landing` brings the new one. A cut names the far tiles it was made from (`of`), and `--landing` refuses one of others.
- `DIGEST` is the survey for the first city. For the next one it is the pinned release, so newer cars and street life stay.

To restock the cars with mesh or 5-tier sculpted VLOD1 cars, `engine/sf/ship-cars.mjs` does the whole of this section and the next for them: it starts from the pinned release's cars folder (running `node services/deploy/data.mjs fetch` automatically if the pinned release is not yet staged locally and `deploy/data.json` names it; pass `--no-fetch` to fail instead), drops the retired voxel cars (its `RETIRED` list, the one place they are named), imports each reviewed `--add` 5-tier sculpted VLOD1 package (`<id>_base.vlod` + `<id>_hi.glb`, plus optional `<id>_understructure.glb` and fitted core JSON, from `--sculpted-dir DIR` or `--garage DIR`) or HSK1 pack from `--garage DIR`, restocks, updates Valet (`valet-fleet.mjs`) and photographs newly added or missing mesh/sculpted cars on the podium (`valet-podium.mjs`, unless `--skip-portraits` / `--no-valet`), and with `--pin` verifies `node engine/test/valet-portraits.mjs`, pins, writes the opening's road again, builds and bundles. One car is one command:

```sh
flock ~/.village/heavy.lock node engine/sf/ship-cars.mjs --add valor_duelist --sculpted-dir <pkg-dir> --pin
```

For sculpted 5-tier cars (`sf/vlod-read.mjs`, `sf/factory-car.mjs`), `addSculptedCar` checks `VLOD1` framing (`L1`–`L4`), `GLB2` framing, `<= 25 MiB` static-asset limits, manifest SHA-256 digests when present, kerb weight (`CURB` in `engine/page/living/motor.ts`), and road clearance, then pins `<sha256>.vlod` and `<sha256>.glb` sidecars into the release (`release.py` `hero_sidecars`). `sf/build.mjs` copies them into `<out>/sf/sculpted/` and records them in `realm.sculpted`. See `.agents/skills/vehicle-sculpt-workflow/references/shipping.md` for the full shipping checklist across San Francisco, Car Podium, and Valet.

Caliber Hawk Patrol (`caliber_hawk_patrol`) now ships as a five-tier sculpted VLOD1 package (#2239). Its `Mod_police` collection adds the marked panels, red and blue signals and cabin equipment to the civilian Caliber Hawk. The police can dispatch it. Its only variant is `patrol`, and `onlyPolice` keeps it out of civilian traffic, kerb parking and Valet. Car Podium can load its release record directly.

Paymo and the Delivery Scooter ship in the same format. Paymo keeps its pearl-white fleet finish until a player chooses a colour. Only the body and panel returns take a respray. The scooter’s narrow frame, guards and deck take paint while the delivery bag stays red. Its two wheels use the fitted radius and 10 mm of suspension travel in each direction. Rebuild the masters with the instructions in the [sculpt scripts](../../tools/sculpted-cars/README.md).

`--add` refuses a car with no weight (neither its record nor `CURB` in `engine/page/living/motor.ts` names one: it would weigh its solid cells, some fifty tonnes), and one whose head or tail lamps' centres are not in the outer half of its length, where its beams would start on the roof.

The car record pins its sculpted `VLOD1` package and wheel packs by content hash. Older records still name HSK1 packs (`husk`); nothing loads those since #2239. Valet portraits load the release wheel from that record alongside the body. The build lists them in the realm and keeps the large streams out of the car index download.

If updating the Valet fleet separately, run `node engine/sf/valet-fleet.mjs <release>/cars --portraits` (or `--portraits --sculpted-dir <dir>`) so the garage lists the same cars and generates any missing podium portraits (`valet-podium.mjs`); a mesh car is summoned from the release's own cars folder (`meshFleet`). `node engine/test/mesh-car-wheels.mjs <cars dir>` must pass first: a mesh car's outside looks are what parked and traffic cars are drawn with, and they must hold their wheels.

A `--cars` restock carries each hero car's sidecars (the `<sha256>.hms` and `.png` its record names) as objects of the release. A restock checks the base manifest against its digest and stages the changed library in its own directory. macOS clones files on APFS and Linux copies them. A successful restock prints the new digest. It keeps the base tiles and can reuse their panel.

## 4. Pin, build and bundle

1. Make sure the release is under `~/.village/engine/bay/450-city-paint/sf/releases/<digest>/`. `build.mjs` reads it there by default and `data.mjs pack` reads it nowhere else. On any host that does not have the currently pinned release staged yet, run `node services/deploy/data.mjs fetch` to restore it (and its quality-11 Brotli cache) from the GitHub Release bundle in `deploy/data.json`. The city job stages into `~/.village/engine/bay/sf-450-city/sf`, so restock into the paint folder or copy the release folder across.
2. Copy the release's `manifest.json` to `engine/sf/pilot/releases/<digest>/manifest.json`.
3. Put the digest in `engine/sf/pilot/current.json` (`version`, `release`, `manifest`), then run `node engine/sf/intro/route.mjs`: the opening's road names the release it was read from, and `intro-route` fails on another.
4. Run `node engine/sf/build.mjs`. It builds the pinned release from the paint folder and fails if that folder does not hold it. `--staged DIR` builds whatever another staging folder's pointer names. The build fills the quality-11 Brotli cache the bundle needs.

The build embeds the processed Sonniss world recordings when the recording inputs are available. Local builds pick up the private output of the [recording pack builder](../sound/packs/README.md). CI supplies the input directory through `VOXELWRIGHT_RECORDED_SOUND`. Public deployment verifies the assembled audio bundle.
5. Run `node services/deploy/data.mjs pack` and commit the pin, the manifest copy, `chase-route.ts` and `deploy/data.json` together.

Other checkouts keep their own pin, because `build.mjs` takes the release this checkout names.

## Compact storage

With `--compact-store`, a staged release keeps a `.bay-store` link instead of a tiles folder. `build.mjs` and `deploy/data.mjs` export it on their own. To export by hand, all objects or one:

```sh
$PY engine/bay/compact_store.py MANIFEST DESTINATION [--object PATH]
```

The store shares zstd geometry bases and `SFPT` rows across releases. Every hash still describes the decoded bytes, so the public files are the ordinary static format.

### Street assets on desktop and phone

When a car ships both formats, desktop loads the five GLBs together. Phones use only the L1–L4 `_base.vlod` and skip every GLB, including the L0 hero. Desktop also uses the base when the four lower-detail GLBs are incomplete or absent, then streams the hero on approach. Both paths that use the base require `vlodStreetReady` for automatic street activation. Verify the pinned pack with `decodeSculptedVlod` and check the rig, glass, lamp roles and repaintable vertices at each level before enabling it.

Run `node engine/test/valet-drive.mjs --dist <build> --only jager_t_pose,suv --shots <private-directory>` on the GPU queue. Repeat with `--phone` and check that the only sculpted car requests are for base packs.

### Richter K3

The K3 ships as `suv`. Check its two closest exported meshes with Python and NumPy before restocking. Set `PKG` to the directory containing the five game GLBs and the VLOD1 base.

```sh
python3 tools/sculpted-cars/richter_k3/check_exterior.py "$PKG/suv_hi.glb" "$PKG/suv_traffic.glb"
node engine/test/license-plates.mjs
```

The exterior check projects the closed body at a fixed camera onto 32 measured rows of a 640 × 480 rear elevation. It also checks the outer lamp uprights, the angle of the lens under the red guides, the side reflectors, mirror and filler seams, plate bed and surface continuity. The [master build](../../tools/sculpted-cars/README.md#rebuild-the-richter-k3) and these checks use no private images.

Inspect the rear straight on and from both corners with the brakes on and off. The red outline should end on the rear face, with a separate reflector on the flank. Check that the generated plate clears the recess, then inspect the front wings and door creases under moving highlights. The plate test reads the pinned release, so run it again after pinning.

### Steiner 990 Turbo, Marconi Polygon and Kensho Pious

Ship the complete packages for `steiner`, `polygon` and `pious`. Keep the hero digests in the registered manifests aligned with the release. Polygon's packed tiers now carry the Inox paint flags and use the four-door rig. Its headlamps and front strip light independently of the body paint. Pious uses the 28-slot rig with rear doors at 26 and 27. Both keep their existing save keys.

Run `node engine/test/valet-drive.mjs --dist <build> --only steiner,polygon,pious --shots <private-directory>` on the GPU queue and repeat with `--phone`. The desktop check verifies the hero URL and all five triangle counts. Inspect the paint, wheels, glass and lamps in both sets of captures.

### Toro Furia 6.0 and the polished Polygon

Ship `toro_furia_60` with its two-door rig and fitted motor (power 190, top 675 cells/s, grip 1.66). Keep the fleet table and the upgrade for older stock motors in sync. Inspect the Polygon’s panel seams, clear coat, dark roof glass and continuous smoked rear light under the stock Podium lights.

### City Bus, Trolleybus, Streetcar and Cable Car

Keep each route body and leave the top-level motor absent for `bus`, `trolley`, `streetcar` and `cable-car`. The fitted player vehicle belongs in `drive`. Valet and Car Podium use that body with the same `sculpted` assets as the route. Both rail vehicles have rolling wheelsets with zero steering, including in the packed tiers.

Run `node engine/test/valet-portraits.mjs --ids bus,cable-car,trolley,streetcar` to check all five swatches for fixed colours, dark glass and lit lamps. Keep both 6.30 m trolley pole tips in frame above the silver and red 5712 coach. Check its 1 CALIFORNIA signs and the cream and maroon 1051 streetcar’s F Market destination.

Run `node engine/test/valet-drive.mjs --only toro_furia_60,trolley,streetcar,polygon` on the GPU queue and repeat with `--phone`. The desktop run checks all five GLBs. On phone, each vehicle loads its packed base.
