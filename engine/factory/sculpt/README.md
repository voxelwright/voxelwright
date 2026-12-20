# Sculpt tools

Local reference preparation and Blender inspection tools for direct 3-artist vehicle sculpting (#2153, #2154). They work on private local files outside git and never order images or contact external services.

For a new Blender sculpt, start with the [adaptive vehicle shot list](../reference-views.md) and [private workbook](refs.md). Choose a seating and door layout, establish measurements and add studies for details the starting views miss. Supply the exact emblem and model lettering separately.

The reference team uses [vehicle-reference-preparation](../../../.agents/skills/vehicle-reference-preparation/SKILL.md). Give the artist a fresh workspace with the approved handoff and a short literal prompt such as this one.

> Build the best exterior you can for the supplied vehicle. The reference pack gives its design, dimensions and identity. Choose how to construct it. Compare multiple views and iterate. The prepared scene is there to use. Run the inspections your brief names before handoff. Deliver the editable Blender source and GLB in the specified coordinates with the requested parts separate.

For a complete car, the lead follows [vehicle-sculpt-workflow](../../../.agents/skills/vehicle-sculpt-workflow/SKILL.md), which splits the exterior, wheels and cabin between artists and supplies their briefs. Keep that skill and the prep team's notes out of the artists' prompts. [Blender troubleshooting](../../../.agents/skills/blender-troubleshooting/SKILL.md) is a lookup for a specific observed problem.

## Lead gates

The lead runs these on the saved files, and an artist's report does not stand in for them. Before the cabin starts, the exterior must pass `fairness` and the San Francisco Gate 1. Before any level of detail, the assembled car must pass `contract`, which needs the cabin, steering and pedals and so cannot run earlier.

| Tool | Notes | What it does |
| --- | --- | --- |
| `fairness.py` | [Panel ripple](fairness.md) | Gate on numeric reflection ripple across painted panels. Runs as a check in an `inspect.mjs` plan. |
| `sf-verify.mjs` | [SF verification](sf-verify.md) | `--gate1` draws the bare exterior in San Francisco. `--full` checks the finished car and driver fit. |
| `contract.py` | [Assembled car](contract.md) | Gate on part selectors, pivots, UVs, sheen, cabin light leaks and door and tire sweeps. Runs as a check in an `inspect.mjs` plan. |
| `wheel_lod.py` | [Wheel levels of detail](wheel_lod.md) | Makes the wheel levels of detail and a reusable library entry from the master wheel. |

## Running inspections

Use Node 25+ and Blender 4.2 (`VW_BLENDER` or `blender` on PATH) with trusted local files outside git. Paths in the plan are relative to the JSON file. The scene uses metres, +X forward, +Y left and +Z up. Convert workbook millimetres to metres.

```sh
inspect=engine/factory/sculpt/inspect.mjs
node "$inspect" /private/sculpt.blend
node "$inspect" /private/checks.json
node "$inspect" --watch /private/checks.json
```

A bare `.blend` or `.glb` checks visible mesh geometry. For GLB topology only, the importer ignores split normals and merges matching vertices, so inspect the editable source for original connectivity. For a plan, select any combination of checks. Replace the sample names with the exact names in your scene.

```json
{
  "source": "sculpt.blend",
  "checks": {
    "geometry": {"objects": ["Rim", "Caliper"], "sections": {"X": [1.3]}},
    "fit": {"pairs": [{"a": "Rim", "b": "Caliper", "clearance_m": 0.003}]},
    "studio": {"mode": "render"}
  }
}
```

| Key | Options and outputs |
| --- | --- |
| `studio` | [Reference setup or inspection](studio.md). To start from scratch put the prepare example under `checks.studio` alone and omit `source`. This writes studio/reference.blend in the run directory. Render mode gives matched neutral and zebra PNGs. |
| `alignment` | [Perspective match](alignment.md) from measured landmarks, saved camera, silhouette overlay and errors in pixels. Reserve separate profile points to test the fit. |
| `geometry` | [Topology and bounds](geometry.md), with optional sections as SVG. Name deliberate open sheets in `allow_open`. |
| `fit` | [Clearance and motion](fit.md) for installed pairs, including sampled rotations and translations. Review contacts in context. A badge touching its mount may be intentional. |
| `fairness` | [Ripple in painted panels](fairness.md) by object name, with the worst locations. |
| `contract` | [Installed-car checks](contract.md) with part selectors, hinges, hubs and seat points. |
| `delivery` | [Export comparison](delivery.md) with `{"glb":"car.glb"}` and a saved `.blend` source. Checks freshness, names, transforms, geometry and paired renders after reimport. |

Pack external data or list extra watched dependencies beside `checks` as `"inputs":["paint.png"]`. Watch waits for two stable samples, runs one inspection at a time and retries only on a new save. Each check reopens the saved file. Keep the plan, source and `.sculpt-checks/run-*` folders private. Scene files can contain packed photos.

Open the returned report.json for input hashes, every finding and artifacts under each check's subdirectory. The command prints the first 20 findings and the total. One run exits 0 for complete, 1 for findings and 2 for errors. Interrupted or superseded runs publish no report. A clean report covers only the requested samples. Look at the renders and compare against the references.

## Offline exercises

Run the offline exercises from the repository root with Blender installed.

```sh
node --test engine/factory/sculpt/test_*.mjs
for test in engine/factory/sculpt/test_*.py; do
  blender -b -t 2 --factory-startup --python-exit-code 1 -P "$test" || exit 1
done
```

### Kensho Pious rig check

Run `node engine/factory/sculpt/test_pious.mjs <lod-directory>` with the private handoff containing the JSON configuration in the package folder and `L0.glb` through `L4.glb` in the inputs folder. The six tests check the registered cabin, geometry counts, material roles, door pivots and wheel motion. For a repacked release, use a copy of the handoff with the actual release GLBs and their corresponding SHA-256 digests. Without a directory only the manifest test runs.
