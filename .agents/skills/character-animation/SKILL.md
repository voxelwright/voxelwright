---
name: character-animation
description: "Real-clip-only character animation, donor rig (style-c.chr), retargeting, and packing. Load before editing character clips or character-*.ts."
---

# Character animation pipeline

Real skeletal clips only, authored once onto the single donor rig (`engine/sf/characters/style-c.chr`), verified visually and numerically in Just Add Z, and retargeted at runtime across all 23 shipped packs (`engine/sf/characters/manifest.json`).

## Hard rules

1. **Real clips only (`#1083`, `#1405`, `#1812`):** Never hand-code full-body procedural poses or quaternion animations in TypeScript.
2. **Micro-layering & bounded contact fitting (`kits/characters/character-anim.ts`):** Procedural adjustments are strictly limited to small offsets layered over real clips: ground slope pitch / pelvis lean, aim pitch and head look-at, idle rate / start-phase stagger (`CrowdVariety`), slight weapon recoil, and bounded contact fitting (`release/v1-vision.md`).
   - Fit a recorded reach or step only during contact; preserve the free foot's swing and knee bend plane.
   - Caps: car opening/pull horizontal shoe correction `<= 2.4` cells; tight-space driver turn supporting shoe `<= 1.5` cells (swinging leg untouched); grip closing `<= 0.76 rad` spine rotation and `<= 2.2` cells pelvis travel. If a take needs more, replace the take — never stretch limbs or synthesize poses.
3. **Host boundary:** Autonomous browser/desktop interaction on Mixamo runs **only on `knz-omarchy`** (the sole Linux dev host).

## Donor rig, borrowing, and runtime systems

- **Normalized skeleton (`engine/page/character-format.ts`):** All 23 shipped packs (`engine/sf/characters/*.chr`) use a Mixamo T-pose skeleton normalized to `1.76 m` (`17.6` cells), facing `-Z`, feet grounded at `Y = 0`.
- **Canonical donor (`engine/sf/characters/style-c.chr`):** `kits/characters/character-borrow.ts` (`borrowClips`, `retargetClip`, `BORROWED_CLIPS`) samples donor clips at `30` fps and retargets bone deltas in model space (`world * bindWorld^-1`, hips scaled by `standHipYCells` ratio) onto the other 22 packs at runtime.
  - `stepBorrow` (`kits/characters/characters.ts`) fills missing `BORROWED_CLIPS` slots (including `carOpen`, `carPull`, `carEnter`) onto every loaded pack whose rig passes `canBorrow`. Packs with their own clip for a slot keep it. Note `donorSlugs` also lends from the courier pack and `residentRoster[0]` if they load before `style-c` (or if `style-c` fails to load, `failedDonors`).
  - **On-demand name loans (`#1968`):** Clips without a slot in `BORROWED_CLIPS` are lent by exact full name or canonical key via `clipAsks` / `stepLoans` (1 bake/frame, player first, capped at `CLIP_ASKS_MOST` per rig, ~20 KB/s per rig instead of baking all rigs up front). Only add a slot to `BORROWED_CLIPS` when the animation graph must select it.
  - **Combat slots:** Put combat takes in `ACTION_CLIPS` (baked 1/frame prioritizing player then active combat NPCs); keep scene nodes above hips in the target rig's frame.
  - **Local vs shipped dev trap:** The dev server serves local imports ahead of shipped packs; `style-c` fetches missing donor clips from `/characters/style-c.chr?shipped=1` in the background. Verify stalled-response replacement with `node games/voxels-world/test/phone-streaming-lifecycle.mjs`.
- **Player motion matching (`#2498`):** On-foot player locomotion plays `engine/sf/characters/player.mot` via `kits/characters/motion-match.ts` (built by `engine/sf/motion/build-motion.ts` from `sources.json`). After edits run `node kits/test/motion-set.mjs`, `node kits/test/motion-lab.mjs`, and `node kits/test/character-moves.mjs`.
- **Weapon holds (`#2590`):** `kits/characters/weapon-hold.ts` fits weapons and hands post-clip via `HOLDS` (grip, fore-end, butt, ends, `mag`). Packs with extra finger joints need `poseFollowers` before drawing/measuring. Verify with `node kits/test/weapon-clearance.mjs --only <weapon> --table --pictures <folder>`.
- **Arm swing (`#2962`):** `diagnoseCarry` in `kits/test/motion/carry.ts` finds a running body whose arm hangs still, goes only sideways, or swings with the leg of its own side, as no recorded runner's does, unless it aims. One frame that is out counts for nothing. It does not judge a walk, and it reports the turn of the shoulders without judging it. Run `npm --prefix engine run check -- --only motion-carry,weapon-clearance` after changing a hold, an upper-body layer or the takes. A gun in one fist swings about `low.runs.from` by `low.runs.swings` (`weapon-hold.ts`) and turns with the forearm, and it is up in the frame of a shot. It is held still on a body whose trunk leaves the arm no room (`BROAD`, a bag skinned as the trunk), and so is one with a stock, which meets the upper arm.
- **World traversal (`kits/characters/traversal-clips.ts`, `engine/page/traverse.ts`):** Every world-contact take needs measured hand/shoe/obstacle timing rows; re-verify with `node kits/test/traversal-clips.mjs` (`--reclip` updates `player-one`).
- **Ragdoll fall & rise (`#1405`):** `segmentsOf` and `applyRagdollPose` (`kits/characters/character-ragdoll.ts`) are inverses — update both together and run `node kits/test/character-fall.mjs`. Legs are measured per rig in `character-legs.ts` and told to the core with the pose, so shoes stay on the ground: `node kits/test/own-legs.ts`. Stand-up uses fitted clips via `placeRise` (`kits/characters/character-rise.ts`), never solver stand-up; verify with `node kits/test/character-rise.mjs`. A person has a body in the core only while they are drawn as it: whoever makes one takes it out again with `RagdollLiveController.release`, or it stands there unseen and the next blow meets it. Nobody is held up by nothing: with both feet off the ground the core's hold on a staggering body's hips keeps them upright but lifts nothing, and with no ground near under them it lets go (`unborne`, `engine/core/src/ragdoll/sim.rs`), and whoever loses the ground as they get up is a ragdoll again (`riseBorne`, asked by `folk-rise.ts` and `car-bailout.ts`): `node games/voxels-world/test/floor-gone.ts`.
- **Emotes (`engine/page/emotes.ts`, `engine/page/moves.ts`):** Donor clips not matched to a gameplay slot (plus `wave`, `cheer`, `clap`, `dance`) appear on the emote wheel via `emotesOf`; configure friendly labels, `loop`, or `off` in `TABLE`. Move names stay <= 40 chars matching `CLIP_NAME`.
- **Locomotion, turns, and car contacts:**
  - `briskWalk` aliases the donor walk when short native steps cannot cover walk speed; retargeter restores up to `5 cm` toe clearance and must share the ground solver's knee bend plane so longer shins never snap backward.
  - Reversals/turning starts step shoe-to-shoe (`matchPivot`, `turnStep`) rather than pivoting on one locked foot. Test at 30 and 120 Hz (zero-`dt` redraws must not mutate state), check `strayCm` in `kits/test/motion/replay.mjs` alongside airborne duration, and test slopes/relief/kerbs with `node kits/test/character-turns.mjs`, `node kits/test/character-street.mjs`, and `node kits/test/character-motion.mjs`.
  - Check car contacts after blending + IK in world cells against tagged door vertices and independently skinned landings; right-hand doors mirror left-hand takes (`MIRRORED_CLIPS`). Verify with `node games/voxels-world/test/car-entry.mjs`, `car-ways-in.mjs`, and `node kits/test/car-collision-entry.mjs`.

## Clip sourcing

1. **Tier 1 — Mixamo optical mocap:** First choice for standard actions (locomotion, crouch, bump, door open, seated drive, aim/fire/reload, vault, get-up). On `knz-omarchy`, download `.fbx` (`30` fps, **In Place** for locomotion loops) into `~/.local/share/just-add-z/inbox/`.
2. **Tier 2 — Kimodo on local GPU (shippable bespoke actions):** `nvidia/Kimodo-SOMA-RP` installed in `~/.village/engine/kimodo-local/` (scripts in its `run` folder). Write one sentence per clip (`"A person ..."`), generate >= 16 samples on the GPU queue (`node engine/heavy.ts gpu ...`) and pre-filter programmatically before inspecting. Use `~/.village/engine/kimodo-local/run/embed_streamed.py` (~1 GB VRAM) when sharing the GPU. Ask for grounded poses the model knows (the game handles midair lift/orientation).
3. **HY-Motion 1.0 license restriction (DO NOT SHIP):** Tencent HY-Motion's license (clause 5c) bars outputs from being used or shown in the EU, UK, or South Korea — **never ship HY-Motion output into any pack**. For local/Colab prototyping only (`tools/animation-colab/generate_motion.ts`, using `colab` on `PATH` or `~/.local/bin/colab`), replace any winning prototype with Mixamo or Kimodo before shipping.

## Fitting, `motion_check`, and grafting into `style-c.chr`

Drive Just Add Z via the `just-add-z` MCP `studio` tool (or `http://127.0.0.1:8765`, data dir `~/.local/share/just-add-z`). If other agents share the studio, run headless Playwright over Just Add Z's `js` and `vendor` folders to avoid contention.

1. **Load donor master rig:** `load` the master `.glb` (`~/.local/share/just-add-z/exports/Voxelwright Style C - Street Animation Master.glb`) as `"model"`, then `load` each `.fbx`/`.bvh` from `~/.local/share/just-add-z/inbox/` as `"animation"` (filename becomes clip name — verify it does not accidentally match an unintended `CLIP_PATTERNS` slot).
2. **Locomotion in-place:** Run `in_place { clip: "<clipName>", on: true }` on looping locomotion clips.
3. **Validate with `motion_check`:** Run `motion_check { clips: ["<clipName>"] }` and **open/inspect `check.png`**. Require verdict `"clean"`, zero foot float/tilt/under-floor on stance frames, zero crossing feet, zero unintended torso penetration, and trailing wrist sweep `<= 45°` relative to cuff on loose walks. Remove failed takes (`remove_clip`) and retry.
4. **Export `.glb`** (`export { format: "glb" }`), then **graft** new clips onto `style-c.chr` (leaves mesh, skin, textures, and existing clips byte-identical):
   ```sh
   node engine/sf/character-graft.ts export.glb --clip "Big Wave" [--ground]
   ```
   Use `--ground` when a standing clip starts 0.5–5 cm above the floor (never relax the 0.5 cm check). Only re-pack the full master when the master rig/mesh itself changes:
   ```sh
   node engine/sf/character-pack.ts --latest --name style-c --base-tex 2048 --ship
   ```
   Always verify a full re-pack against the shipped pack with `parseCharacterPack` so no prior clip or channel (e.g. `car_open`) is lost.
5. **Register provenance & test:** Record the clip in `engine/sf/characters/clip-sources.json` (`"generated"` or `"recorded"`, never local machine paths; add recorded source terms to `CREDITS.md`). If adding a new canonical slot, update `CanonicalClipKey`/`CLIP_PATTERNS` (`engine/page/character-format.ts`), `BORROWED_CLIPS` (`kits/characters/character-borrow.ts`), and `kits/characters/character-anim.ts`. Add behavioural thresholds to `kits/test/character-donor.mjs` and run `node kits/test/character-donor.mjs` (and `kits/test/character-skin.mjs` for new slots).

## Dressing a modelled body onto the donor rig (`#2498`)

Use `engine/sf/character-dress.ts` (never `character-pack.ts`) for modelled bodies such as `engine/sf/characters/player-one.chr`:
```sh
node engine/sf/character-dress.ts body.glb --rig engine/sf/characters/style-c.chr --name player-one --ship
node engine/sf/character-dress.ts --reclip engine/sf/characters/player-one.chr
node kits/test/character-dress.mjs
```
- The GLB must match the rig's rest pose and joint names within `1 mm`; extra follower joints use `extras: { follows, gain }` (`engine/page/character-followers.ts`, Y length, X bend).
- Material suffix names surface (`jacket:nylon`, from `SURFACES`); primitives with `extras: { slot, part }` map to `SLOTS` (`head`, `body`, `hair`, `under`, `top`, `bottom`, `shoes`; see `engine/factory/people/README.md`).
- Generates 25k and 8k LODs sharing vertices (dropping hair cards whole); preserve authored normals/tangents verbatim.
