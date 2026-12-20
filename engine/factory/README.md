# Car Factory

The Car Factory turns photos of a car into a game car (#1028). It is one process on the workstation that owns a queue of car jobs. It has a page for people and MCP tools for agents, and both call the same HTTP API. A car asked for on the page and a car an agent adds go through the same queue, the same workflow and the same stage programs. A fix to a stage reaches every car, however it was asked for.

For a new Blender sculpt, start with the [adaptive vehicle shot list](reference-views.md) and [private workbook](sculpt/refs.md). Choose a seating and door layout, establish measurements and add studies for details the starting views miss. Supply the exact emblem and model lettering separately. The [sculpt tools](#sculpt-tools) work on local files independently of the queue. They never order images.

## Run it

```sh
node engine/factory/server.mjs                 # http://127.0.0.1:5770/
node engine/factory/server.mjs --offline       # local programs and imports only
```

| Flag | What it is |
| --- | --- |
| `--port`, `--host` | Where it listens. The default is `127.0.0.1:5770`, this machine only. |
| `--data` | The data folder (jobs, uploads, workflow versions, brands, garage, reusable wheels). The default is `~/.village/engine/factory`. |
| `--python`, `--blender` | The assembler's Python venv and Blender. Otherwise `VW_ASSEMBLE_PYTHON` and `VW_BLENDER`, then `<data>/config.json`, then the [car assembler](../sf/assemble/README.md)'s defaults. A flag given once is kept in `<data>/config.json`. |
| `--workbench-dir` | Where Add copies the game pack, as `<dir>/husk/<name>.bin`, for the workbench's `?husk=<name>`. |
| `--engine` | The server that **Podium** opens. The default is `http://127.0.0.1:5740` (`npm run dev`). |
| `--offline` | Use saved inputs and local programs. Neither the subscription image tool nor fal runs. |

Install the assembler's [tools](../sf/assemble/README.md), run `npm --prefix engine ci` and build `engine/page/core.wasm` with `npm --prefix engine run core`. Native fairing needs Cargo and builds offline on first use. The default image steps use the signed-in Antigravity CLI (`agy`). One process holds `<data>/daemon.lock`. The address and token for agents live in `<data>/daemon.json` (mode 0600).

Jobs keep running when the page is closed. A restart picks up where the last process stopped (see [Money and restarts](#money-and-restarts)).

## The page

- **Queue.** Drop one or more photos, give a name and length if you like, and pick a brand from the list or make a new one. A new brand can take a badge picture. Without one, the workflow draws a badge. The form says what the workflow will cost. Each job shows its steps with provider, model, prompt, settings, time, cost and log. You can open any picture full size. When a job is ready for review, its renders and gate rows are at the top, failing rows first. **Podium** opens it on the engine's workbench podium in a new tab, before Add: the factory copies its pack to `<workbench dir>/husk/review-<name>.bin` and opens `/city?stage=workbench&husk=review-<name>` on the engine server (`--engine`, default `http://127.0.0.1:5740`). The engine server must run with `--studio` (as `npm run dev` does) or `--workbench`, and use the same workbench folder (`--workbench-dir`; both default to `vw-workbench` in the system temp folder). The podium stands the pack in place of the workbench's baked Rove (`<dir>/rove.json`), on the engine's own stock wheels. Before it opens the tab, the factory asks the engine server whether the podium can show the car, and says what is missing instead: no server, a server without its workbench, another folder, or no baked Rove. It opens in a tab because the engine's pages refuse to be framed by another origin. **Add to game** puts it in the garage. **Send back** runs it again, reusing every step that did not change. On any step: **Run again from here** (a new take; a paid step is paid again), **Drop in a file** (replace that step's output with your own picture or mesh), and **Edit this step in the workflow**. The assembler step lists its own nodes with times and logs.
- **Workflows.** Every step's provider, model, prompt and settings, editable. Each save is a new version with a note. Older versions can be viewed. **Fork** makes a copy under a new name to try other prompts or models.
- **Garage.** The cars added to the game, with the job each came from.

The Brand field previews the metallic badge for a shipped brand or the saved badge picture for a custom brand.
For the T-Pose, select **Jäger** (`jager` in Factory tools). PayMo is the operator.
To import one registered make without rebuilding the others, run
`node engine/sf/import-brand-assets.mjs --brand jager --src <private-folder>`
with `jager-badge.png`, `jager-icon.png` and `jager-rear.png` in that folder.
The first two use the green roundel. The last is the separate leaping stag for the tailgate.

## The MCP tools

`voxelwright-factory` (`node engine/factory/mcp.mjs`, stdio) is registered in `.mcp.json`, `.claude/settings.json` and `.codex/config.toml`. Queue tools start the factory if needed, from the main checkout when available or the agent's own checkout.

| Tool | What it does |
| --- | --- |
| `factory_car_create` | Queue a car from photo paths, with an optional name, brand (`brand` id, or `newBrand` with a name and badge path), length and workflow. Pass an `intent` key when the call might be repeated: the same key returns the first job instead of paying for a second car. |
| `factory_jobs`, `factory_job`, `factory_job_wait` | List jobs, read one with absolute paths to its files, renders and logs, and wait for one to stop running. |
| `factory_job_retry`, `factory_job_cancel`, `factory_job_add` | Retry (from a step, or on the latest workflow), stop, and add a reviewed car to the game. |
| `factory_job_portraits` | Photograph podium Valet portraits (5 colours + role fixture) for an added factory car (`sf/valet-podium.mjs`). |
| `factory_job_refinement` | Copy the completed car and its references into a private Blender workspace for Astra. |
| `factory_sculpt_inspect` | Pass an absolute `file` path to a saved sculpt or inspection plan. Runs once locally without starting the factory. |
| `factory_step_import` | Drop a file into a step, such as a sheet made with a subscription image model. |
| `factory_workflows`, `factory_workflow`, `factory_workflow_edit`, `factory_workflow_fork` | Read, edit and fork workflows. |
| `factory_status`, `factory_brands` | Tools found, queue counts, and brands. |

Every car uses the same workflow, regardless of who will drive it. Review both front doors separately and together at entry distance and inspect the closed windows. On the workbench use `shot /tmp/right.png --preset three-quarter --doors 0,1.08` for the passenger side. The angles are left and right in radians. A shot without this option closes both. Pass the canonical fleet ID such as `hoshi_wrt` to Add as `carId` to retain its underscores. Reject displaced trim, seats that miss the occupant, visible shell gaps and controls that clip the windshield. Add requires passing cabin and entry rows, the car's own core and both device packs. For older jobs retry from Assemble on the current workflow. Publish a reviewed garage id with [ship-cars](../sf/release.md).

An agent asked to add a car uses these tools rather than running the stages by hand. A fix every car needs belongs in the repository's workflow or stage program, not in an edit saved in one data folder.

## Fleet inventory

Run `node scripts/fleet-factory.mjs` from the repository root with the pinned SF city staged. An optional positional argument selects a different copy of the pinned `cars` folder. The command compares the release, Valet, starters and shared catalog, verifies primary asset hashes and file signatures, and reports which bodies still need work. It runs locally without starting a job or contacting a provider. A paired pack still needs inspection in play.

Before replacing a driving record, run `node scripts/fleet-factory.mjs --compare <target> <car-core.json>` with the target from the audit. This read-only check exits nonzero if the role, seat count, steering or driven axles, or motor settings differ. It supports the four-wheel, X-forward cars in the pin. It allows new wheel art and measured anchor positions. Check their fit, passenger access and handling in play. New cars and specialist rigs need their own gameplay review.

## Workflows

A workflow is a list of steps. Each step reads files and writes files, and is one of three kinds:

- **Image** steps accept a prompt, settings and optional input pictures. Use `agy` with `nano-banana-3` for the subscription or select a fal model.
- **mesh**: a multi-view 3D model, either locally on GPU (`provider: "local"`, model `pixal3d-geom` through `local-mesh.mjs` and `engine/heavy.mjs`, zero `nvdiffrast`, zero paid fallback) or on fal (`tripo-h35` and others, through `engine/sf/generate-car-glb.mjs`).
- **program**: a program in this repository, run with `node`, the assembler's Python, or Blender.

The `import` provider pauses any image or mesh step for a file.

The base workflows are in [workflows/](workflows/) and change by pull request. [car.json](workflows/car.json) does this:

1. Draw the badge, only for a new brand with none.
2. Draw a 2×2 sheet of the car (front, left, rear and right on mid-grey) from the photos.
3. Start two edits of that original sheet together. One removes the wheels and keeps the glass.
4. The other keeps the wheels and marks glass in magenta, head lamps in green, tail lamps in blue and reflectors in yellow.
5. Cut all three sheets into views ([programs/cut_sheet.py](programs/cut_sheet.py)): the photo views (`ref`), the wheel-less views (`views`) and the key-colour views (`key`). For long bus and rail profiles the cutter also checks for a gap further left if a central cut would cross the body. Overlapping views and deep ground shadows that join the tyres still fail. The standard passenger-car workflow accepts lengths from 2.5 to 7 m and expects two front doors. Cutting a reference sheet alone does not establish that the assembler supports its layout.
6. Make one Tripo H3.5 mesh of the sealed wheel-less body from the wheel-less views.
7. [Fair the normals](programs/fair.mjs) on light and dark paint together. Hosted `car.json` uses `--continuous` (`SOURCE_FAIR_DEFAULTS`) to smooth the Otsu transition; local `car-local.json` and `car-local-replay.json` use `--unified` (`SOURCE_FAIR_UNIFIED`: single posed class with 10-round sigma 10° graph diffusion plus the same 2-pass ball filter, legitimately signed and verified by `fairdark.mjs` without creating saw-tooth contour cliffs across curved panels). Position changes require an explicit `--shape` run and a separate shape review.
8. Assemble with [the car assembler](../sf/assemble/README.md) on its default `uncut` route (`--views`, `--key-views`, `--ref-views`), producing `car.glb` with the glass/lamp mask map, a fitted cabin with moving trim and occupant anchors (#1409), arch-fitted wheels, a bespoke reusable `WHL1` wheel pack (`<out>/wheel.bin` + `<out>/wheel.json`, #1094) keyed by a collision-free in-game wheel ID (`VW_WHEEL_ID`, falling back cleanly to procedural wheels if detection fails), the fine-skin-free 10 cm coarse core (`<out>/car-core.json`, carrying `motor.wheels.wheelId`), renders and the uncut gate rows (`glass_iou`, `lamps`, `wheel_fit`, `paint_reflection`, `glass_reflection`, `crease`, `cabin`, `coarse_core`, `tail_lamp_shape`).
9. Review the desktop and phone HSK1 files produced by assembly. The packer shares source decoding and binds both variants to the same core and `wheelId`. The final step reads back the packs, assembly rows and 22 game frames. It checks doors, lamps, repeated frames, reflections, UVs and device memory. Add verifies the captured files again and refuses altered or incomplete results. The paired export fits the exterior normal map to the space left in the 25 MiB desktop file after all other textures, meshes and bindings. The source GLB and standalone desktop pack keep the full map. **Add to game** and **Podium** copy `<name>.json` (`<out>/car-core.json`) beside `<name>.bin` and publish `<wheelId>.bin` into `<data>/wheels/` and `<workbench dir>/wheels/` so every factory car loads and drives on its own coarse core and bespoke wheels with zero 2.5 cm fine voxel skin (#1094, #1213). A garage id that a release record already uses must be the same kind of vehicle. A bus or tram keeps its route record, and the Factory body is stored in its `drive` (#1861). Once added, `factory_job_portraits` (`POST /api/jobs/:id/portraits`, or `node engine/sf/valet-podium.mjs --husk <garage>/<name>.bin <name>`) photographs its five Valet portraits and role fixture on the workbench podium.

The base workflow uses three subscription images, plus one for a new badge when needed. Its one paid fal mesh request is estimated at $0.75. Import the saved sheets and mesh for an offline replay.

[car-local.json](workflows/car-local.json) runs hands-off automated local mesh generation (#1970): it keeps the same subscription image steps, sheet cutting, unified fairing (`--unified`), assembly (`--reduce fast --rear-hardware --recessed-optics`, with `--sam-snap` and `--delight` kept opt-in/off by default alongside standalone 4-view de-lighting via [programs/delight_views.py](programs/delight_views.py)), and game pack review, while switching `mesh` to `provider: "local"` (`model: "pixal3d-geom"`, slot `heavy`, near-orthographic `fovDeg: 2` to match the studio reference sheets without perspective width/wing foreshortening). Before queueing GPU inference exclusively through `node engine/heavy.mjs submit ml --vram 20000 --exclusive`, the local provider validates both installed prerequisites (`VW_LOCAL_MESH_PYTHON`, `VW_LOCAL_MESH_MODEL`, `PIXAL3D_DIR`, `PIXAL3D_NAF_DIR`, assembler Python, Blender 4.2, and repo adapter scripts) and live host RAM (`/proc/meminfo` `MemAvailable`, cgroup headroom, `/proc/pressure/memory` PSI) plus actual `nvidia-smi` free VRAM, failing cleanly with an actionable retryable message if headroom is low. It then extracts a closed shell, runs CPU topology repair (`repair_geom.py`), normalizes into the canonical `+X` nose / `+Y` up / `+Z` right frame and strips thin inner walls (`canonical_import.py`), seals holes and bilaterally symmetrizes across the centreline (`blender_clean.py --symmetrize` when `symmetrize: true`), heals any centreline seam edges (`repair_geom.py`), refines coarse outer shells via exact midpoint subdivision (`--min-faces 600000`) so downstream bilateral fairing smooths curved panels cleanly, and projects the real 4-view studio PNGs onto the final `0/0` manifold `raw.glb` (`canonical_import.py --views`), persisting full provenance (`model`, `venv`, `seed`, `requestedResolution`, `actualResolution`, `sha256`, `zeroNvdiffrast`, `symmetrize`, `minOuterFaces`, `licenceChain`, live preflight snapshot, and stage timings) on `job.nodes.mesh`. It never falls back to `fal` or any paid provider.

[car-local-replay.json](workflows/car-local-replay.json) sets `sheet`, `nowheels`, `key`, and `mesh` to `provider: "import"` (with `--reduce fast` on `assemble`) for zero-GPU, zero-network offline replay via `factory_step_import` or **Drop in a file**. Any step on `car-local` can also be overridden with `factory_step_import`.

When the subscription image tool draws more than once in a conversation, `generatedPicture` (`agy.mjs`) validates every candidate file in that conversation directory, selects the newest valid fresh image (breaking timestamp ties by filename), and the runner records `drawCount`, `sha256`, `requestedSize`, and `actualSize` (`width`, `height`) on the step so retries, restarts, the MCP tools, and the Factory page display the real returned dimensions and draw count.

A step's fields can hold references: `{input.<name>}`, `{<step>.<output>}`, `{dir}` (the step's own folder), `{repo}`, `{python}` and `{blender}`. The factory refuses a workflow that does not hold: an unknown model, a missing program, a step that reads one that runs later or only sometimes.

An edit names only what it changes (`prompt`, `provider`, `model`, `params`, `enabled`), and each save is a version. The edits are kept in `<data>/workflows/<id>.json`, so a later change to the base still reaches the edited workflow and its forks. A fork follows its parent's latest version. Version 0 is the base alone.

A job keeps the workflow it was started with. **Retry on latest workflow** moves it to the newest version.

## Money and restarts

- An interrupted subscription request with an uncertain result stays stopped. Import its result or explicitly start a new take. A plain retry cannot spend the quota again.
- The mesh key uses the contents of the wheel-less views. Correcting only a mask or wheel reference leaves a matching mesh reusable. A missing or modified saved provider result requires recovery or an explicit new take.
- A step is reused, not run, when its key matches the one it last finished with. The key covers its settings, the code of its program and that program's dependencies (for fairing, `engine/page/core.wasm` too), its inputs, the keys of the steps it reads, and its take. So after an edit to one prompt, only that step and the ones after it run again.
- A paid call is split into submit and wait. The request id is saved between them. Until the step's file is saved, a retry or a restart waits on that same request and fetches its answer again, so a file that did not come down (fal busy, a 429, the network) is not paid for twice.
- A request whose id never came back (the factory stopped, or the connection dropped while sending) may still be billed. Its step fails and says so. A plain retry leaves it failed. **Run again from here** sends a new request, or drop in a file.
- If fal ends a request with an error, or answers with no file or a wrong one, a retry sends a new request.
- **Stop** stops waiting, but fal goes on and bills the request. A retry picks up its answer. A retry right after Stop is refused until the step has stopped.
- The spend shown for a job counts every answered request, every take, once.
- The page sends each new car with its own key, so a form sent again after its answer was lost gets the first job back.
- Programs run again after a restart. They write their outputs whole. The assembler step is `incremental`: it keeps its folder on a retry, and the assembler skips its own nodes that are still fresh, so a fix to one stage reruns that stage and the ones after it.
- Only the process that holds `<data>/daemon.lock` starts steps or sends to fal. It reads the lock again before each, so two processes that broke the same stale lock do not both send.
- A failed step blocks only the steps that read it.
- The fal key goes only to `queue.fal.run`, with `X-Fal-Store-IO: 0`. It is never written down, and programs start without any variable whose name ends in `KEY`, `TOKEN`, `SECRET`, `PASSWORD` or `CREDENTIALS`.

## Who can reach it

The factory listens on this machine only. Requests must name one of its own host names, which turns away DNS rebinding. Changes are accepted from the page's own origin or with the token from `<data>/daemon.json`. Cross-site requests are refused. These checks keep out web pages. They do not keep out programs on this machine or, with `--host`, devices on that network: either can send the page's origin, and through the factory spend on fal. Run it only where every account and device is yours. The page runs under a content security policy that allows only its own files. Uploads are content-addressed, checked by their bytes (PNG, JPEG, WebP or GLB), and capped at 512 MB, or 40 MB for a picture.

## Files

| Path | What it is |
| --- | --- |
| `server.mjs` | The process: config, lock, HTTP API, page. |
| `runner.mjs` | The queue: slots (4 remote calls, 1 heavy program, 2 light ones), keys, reuse, retries, restarts, Add. |
| `workflow.mjs` | Workflows: checks, versions and forks, references, models and prices. |
| `store.mjs` | The data folder: jobs, uploads, brands, garage. |
| `fal.mjs` | fal's queue API: submit, wait, fetch a result. |
| `local-mesh.mjs` | Local zero-`nvdiffrast` Pixal3D mesh provider (`heavy.mjs` ML serialization, `canonical_import.py` + `blender_clean.py` adapter, provenance). |
| `mcp.mjs` | The MCP tools. |
| `agy.mjs` | The Antigravity subscription image tool (`generatedPicture`, `generateImage`, pixel-dimension decoding). |
| `public/` | The page, on the Voxelmorphism kit's plain CSS. |
| `programs/` | The stage programs the car workflow runs. Every other stage is in `engine/sf`. |

`node engine/test/factory.mjs` (check `factory`) runs one job through a small workflow ([test/fixtures/factory](../test/fixtures/factory)) with fal mocked. It covers reuse, edits, versions and forks, a failing stage, a request fal fails, an answer whose file did not come down, a send whose answer was lost, Stop then Retry, the spend, a restart in both paid states, Add, the API's refusals, one job per intent and the MCP tools. It needs no fal key, Blender or GPU. The sheet cutter's part runs only when the assembler's Python is present.

## Sculpt tools

The reference team uses [vehicle-reference-preparation](../../.agents/skills/vehicle-reference-preparation/SKILL.md). Give the artist a fresh workspace with the approved handoff and a short literal prompt such as this one.

> Build the best exterior you can for the supplied vehicle. The reference pack gives its design, dimensions and identity. Choose how to construct it. Compare multiple views and iterate. The prepared scene and inspection tools are optional. Deliver the editable Blender source and GLB in the specified coordinates with the requested parts separate.

For a complete car, the lead follows [vehicle-sculpt-workflow](../../.agents/skills/vehicle-sculpt-workflow/SKILL.md), which splits the exterior, wheels and cabin between artists and supplies their briefs. Keep that skill and the prep team's notes out of the artists' prompts. [Blender troubleshooting](../../.agents/skills/blender-troubleshooting/SKILL.md) is a lookup for a specific observed problem.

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
| `studio` | [Reference setup or inspection](sculpt/studio.md). To start from scratch put the prepare example under `checks.studio` alone and omit `source`. This writes studio/reference.blend in the run directory. Render mode gives matched neutral and zebra PNGs. |
| `alignment` | [Perspective match](sculpt/alignment.md) from measured landmarks, saved camera, silhouette overlay and errors in pixels. Reserve separate profile points to test the fit. |
| `geometry` | [Topology and bounds](sculpt/geometry.md), with optional sections as SVG. Name deliberate open sheets in `allow_open`. |
| `fit` | [Clearance and motion](sculpt/fit.md) for installed pairs, including sampled rotations and translations. Review contacts in context. A badge touching its mount may be intentional. |
| `delivery` | [Export comparison](sculpt/delivery.md) with `{"glb":"car.glb"}` and a saved `.blend` source. Checks freshness, names, transforms, geometry and paired renders after reimport. |

Pack external data or list extra watched dependencies beside `checks` as `"inputs":["paint.png"]`. Watch waits for two stable samples, runs one inspection at a time and retries only on a new save. Each check reopens the saved file. Keep the plan, source and `.sculpt-checks/run-*` folders private. Scene files can contain packed photos.

Open the returned report.json for input hashes, every finding and artifacts under each check's subdirectory. The command prints the first 20 findings and the total. One run exits 0 for complete, 1 for findings and 2 for errors. Interrupted or superseded runs publish no report. A clean report covers only the requested samples. Look at the renders and compare against the references.

Run the offline exercises from the repository root with Blender installed.

```sh
node --test engine/factory/sculpt/test_*.mjs
for test in engine/factory/sculpt/test_*.py; do
  blender -b -t 2 --factory-startup --python-exit-code 1 -P "$test" || exit 1
done
```

## Refining a car in Blender

Use the base workflow to generate the studio, wheel-free and colour key sheets. For pre-existing images, select imports on a fork. Import the sheets into the waiting steps. The usual cutter, image-to-3D step, fairing, assembly and export still run.

Call `factory_job_refinement` with `id` for a job in review or already added. Optional `markings` lists approved in-game text with its location. Use `studies` for local paths to extra generated reference images. The tool prepares a snapshot under `<data>/refinements/<job>/<digest>/` with the photos, generated sheets, cut views, badge artwork, meshes, available game assets, review renders, [brief](refine.md) and a file inventory with SHA-256 digests. It checks the copies on reuse and leaves the job alone. Work in a sibling folder so repeated calls can verify the original files.

Give the returned brief and manifest to a fresh GPT-6.3 Astra task with persistent reasoning. This is a separate dispatch. The handoff itself runs locally without requesting any generation or changing a garage car. Inspect the original photos and all views before modeling. Match the shape and fit of each lamp, place our marks wherever the photos show branding, and inspect the fitted cabin and both moving doors from the entry camera. Keep a separate reusable wheel and test both final game packs.

## Not yet

- No hosted door at voxels.world/studio. The factory runs where Blender and the venv are.
- The assembler builds the brand's badge on the nose and the tail as a small bevelled chrome part (#1373; `VW_BADGE`, [engine/sf/assemble](../sf/assemble/README.md#badge)): a shipped brand's flat icon, a new brand's uploaded picture, or the badge the workflow drew for it. The drawn badge is kept with the brand, not in the job's inputs, and the assembler waits for the step that draws it. A job that ran that step uses the step's own picture, so a file dropped in on it replaces the badge for that job (the brand keeps the first picture it was given). A picture without a transparent background has its flat backdrop keyed out; one on a busy background, or a brand whose picture is gone, fails the assembler step with the reason instead of making the car unbranded.
- A car added here reaches the workbench's `?husk=` and the street's `build.mjs --husk`. Publishing to a release is a separate reviewed [ship-cars](../sf/release.md) step.
