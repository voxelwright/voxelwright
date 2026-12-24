---
name: character-animation
description: "Real-clip-only character animation, style-c.chr donor rig, retargeting, and packing. Load before editing character clips or character-*.ts."
---

# Character animation pipeline

Real skeletal clips only, authored once onto the single donor rig (`engine/sf/characters/style-c.chr`), verified visually and numerically in Just Add Z, and retargeted at runtime across the entire 22-character cast.

## Hard rules

1. **Real clips only (owner, 2026-12-10):** **Never hand-code full-body procedural poses or quaternion animations in TypeScript.**
2. **Micro-layering limit:** Procedural adjustments in `kits/characters/character-anim.ts` are strictly limited to small offsets layered over real clips:
   - Ground slope pitch / pelvis lean
   - Aim pitch and head look-at
   - Idle rate / start-phase stagger (`CrowdVariety`)
   - Slight weapon recoil kick

   Follow the [vehicle contact rule](../../../release/v1-vision.md) (#1405). Fit a recorded reach or step to the panel, ground or other actor only during contact. Preserve the free foot’s swing and the knee bend plane. The current opening and pull fits cap horizontal shoe correction at 2.4 model cells. For a driver turning in a tight space, use the rig’s measured walk phase, fit the supporting shoe by at most 1.5 model cells in total and leave the swinging leg untouched. Each grip can use up to 0.76 radians of spine rotation and 2.2 model cells of pelvis travel to close the remaining gap. If a take needs more, change the take. Never stretch a limb or synthesize a replacement clip from joint angles.

3. **Machine boundary (strict):** Autonomous browser/desktop interaction on Mixamo is approved **only on `knz-omarchy` / `steamdeck`**. The owner's MacBook is retired as a development host: **never use its browser or desktop.**

## Single donor rig architecture

- Every shipped character (`engine/sf/characters/*.chr`, 22 packs total) uses a Mixamo T-pose skeleton normalized to `1.76 m` (`17.6` cells), facing `-Z`, feet grounded at `Y = 0` (`engine/page/character-format.ts`).
- `engine/sf/characters/style-c.chr` (packed from `Voxelwright Style C - Street Animation Master.glb`) is the canonical animation donor pack.
- `kits/characters/character-borrow.ts` (`borrowClips`, `retargetClip`, `BORROWED_CLIPS`) samples donor clips at `30` fps and retargets each bone delta in model space (`world * bindWorld^-1`, hips path scaled by `standHipYCells` ratio) onto the 21 other packs at runtime.
- Adding a clip once to `style-c.chr` and listing its `CanonicalClipKey` in `BORROWED_CLIPS` fills that slot for each eligible pack that does not already carry its own clip for that key, except where the rig cannot wear it (`canBorrow` in `character-borrow.ts`: a pack whose wrist joints are outside its hands is never lent `phoneRead`, #1293; every shipped pack passes since the bodega clerk was re-rigged, #1319). Packs that already embed a clip for an existing slot (for example `npc-s01-sfpd-patrol`'s `walk` alias in `engine/sf/characters/manifest.json`) keep their own clip unless those packs are also re-packed or that slot is removed from them. `stepBorrow` in `kits/characters/characters.ts` lends missing slots, including `carOpen`, `carPull` and `carEnter` (#1279), onto every loaded pack, player avatars included; only `style-c`, the primary donor, is skipped while it is the selected player.
- **A clip with no slot is lent by name (#1968).** Pack it and any rig can play it: the first body given a `moveName` its own rig cannot answer asks for it (`clipAsks` in `character-borrow.ts`), `stepLoans` (same file, called each frame by `characters.ts`) bakes that one clip from a loaded donor within its one bake a frame, the player's rig first, and the name finds it from then on. `style-c` is asked first, and nothing is asked until it has loaded or failed. The name is the clip's whole name or a canonical key (any case), the same for playing and borrowing: part of a name matches nothing. A rule may name any clip of a donor (`sfDonorSkins`), and a rig remembers at most `CLIP_ASKS_MOST` names. A name no donor has is looked for once and leaves the body idle. Only a rig that asked holds the clip: about 20 KB a second of clip, against some 130 MB if a hundred 3 s clips were baked on every rig up front. So give a clip a slot in `BORROWED_CLIPS` only when the graph has to choose it.
- **The player's steps are not the donor's clips (#2498).** On foot the player plays `engine/sf/characters/player.mot` by motion matching (`kits/characters/motion-match.ts`), made by `engine/sf/motion/build-motion.mjs` from `sources.json`. After a change run `node kits/test/motion-set.mjs` (each take: sliding, floating, snapping), `node kits/test/motion-lab.mjs` and `node kits/test/character-moves.mjs` (the player run by keys over blocks). The street and every action still use the donor's.
- **What the hands hold is fitted after the clips (#2590).** `kits/characters/weapon-hold.ts` puts the weapon where it belongs and the arms on it, for the player and other players. A new weapon needs a row in its `HOLDS`: read the grip, fore-end, butt, ends and magazine (`mag`, or it has no reload) off the model, in the weapon's own frame. Then run `node kits/test/weapon-clearance.mjs --only <weapon> --table --pictures <folder>` and look at the pictures. A pack with more fingers than the clips have needs `poseFollowers` before it is drawn or measured, or its hands look flat.
- **A take that touches the world has a row** in `kits/characters/traversal-clips.ts`: when each hand and shoe is on what, and the size of what it was recorded over, measured from the packed clip. `engine/page/traverse.ts` bends the body's way to the real edge from those numbers, so a row that is off puts hands in the air. `node kits/test/traversal-clips.mjs` measures every row again, and `--reclip` puts a new clip on `player-one`.
- **Falling into a ragdoll** starts from the drawn pose (#1405). `segmentsOf` in `kits/characters/character-ragdoll.ts` is the inverse of `applyRagdollPose`: change one and you change the other. Then run `node kits/test/character-fall.mjs`.
- **Getting up from a ragdoll** is a take fitted to the body, never the solver's own stand-up, which floats (#1405). `placeRise` in `kits/characters/character-rise.ts` places it, for anybody. If you change either get-up clip, its part or its length, run `node kits/test/character-rise.mjs`: it holds the numbers in `RISES` to the clip and measures floating, sinking and jumps on every rig.
- **Emotes** are the donor's clips that read as no slot but `wave`, `cheer`, `clap` or `dance` (`emotesOf` in `engine/page/emotes.ts`). A newly packed one is on the emote wheel with nothing else to do. Its `TABLE` gives a better name, makes one go round (`loop`) or keeps one off (`off`): check the wheel after packing a clip that is no emote and reads as no slot. A clip's name as a move is at most 40 letters, digits, spaces and the marks in `CLIP_NAME` (`engine/page/moves.ts`).
- A local import of `style-c` older than the shipped pack lends only the clips it has: its missing slots are fetched, clips asked for by name are not.
- If a clip passes the pack checks but disappears in play, check for an older local import with the same name. The development server serves the local version first. For `style-c` the renderer equips the local rig first and fetches missing donor motions from `/characters/style-c.chr?shipped=1` in the background. Inspect the live model after the transfer. The initial load result lists only the takes available at equip time. Test a stalled response and replacement with `node games/voxels-world/test/phone-streaming-lifecycle.mjs`.
- `briskWalk` is a runtime alias for the donor's walk when the character's own short steps cannot cover walking speed. Preserve the slow take. When testing a borrowed walk, check both support and swing. The retargeter restores up to 5 cm of toe clearance from the donor. Use the same knee bend as the ground solver even when no lift is needed. A longer shin can reverse a nearly straight knee, then a 2 mm bump can snap it forward. Check the full swing and the change on both higher and lower pavement with `node kits/test/character-motion.mjs`.
- Check vehicle contacts after blending and IK in world cells. For a moving door, compare the palm to a tagged vertex transformed around the render hinge over the entire swing. Track the planted ankle and body clearance separately. For a takeover check both actors at the same simulation time, including the step after release. Measure both palms after the second hand has been fitted to the posed forearm. Check the landing against independently skinned vertices after the renderer drops the CPU mesh. Exercise the standing recovery beside a wall too. Run `node games/voxels-world/test/car-entry.mjs`, `node games/voxels-world/test/car-ways-in.mjs` (every door, and the climb over) and `node kits/test/car-collision-entry.mjs`. The right-hand doors play the left ones' takes mirrored (`MIRRORED_CLIPS` in `character-borrow.ts`): replacing a left take replaces both.
- Put combat slots in `ACTION_CLIPS` (#1405). The renderer bakes one missing clip per frame, prioritising the player and then NPCs with combat actions. Other bystanders skip those slots. Leave scene nodes above the hips in the target rig’s frame. Two exports can share the same helper name with different axes. Verify both the full-body action and the moving upper-body layer with `node kits/test/character-motion.mjs`.
- `style-c` is not the only donor: `donorSlugs` also lends from the courier pack and `residentRoster[0]`, using whichever donors have loaded. If one of those loads before `style-c`, any slot it fills keeps its clip after `style-c` arrives, because `borrowKeys` skips slots that already have an alias. The same holds for the rest of the session if `style-c` fails to load (`failedDonors` is not retried). So a new `style-c` clip is not guaranteed to be the one played for a slot the courier or first resident also carries.

## Choosing a step (#1405)

- Use a [pose and future path query](https://theorangeduck.com/media/uploads/other_stuff/Learned_Motion_Matching.pdf#page=3) when a free first step needs a new contact. The graph selects the gait. `matchStep` searches only that recording, using two toe positions per frame from the shared 60-sample stride pass. Use the last displayed pose and keep anchors in absolute world cells. A speed change alone preserves the old stride phase.
- A reversal or a turning start is stepped round, from shoe to shoe (`matchPivot`, `turnStep`). The body turns about its own middle, so a shoe held through a half turn ends on the wrong side of the hips. Holding one shoe for the whole turn passed every contact check and lost a blind comparison with the old build on 7 of 8 streets: the legs crossed and the knees marched. Read the pose beside the contact, and put a limit on both: ankles apart across the hips, how far both trail behind the hips (a run from rest that left them 31–38 cm back looked like a fall), hips and knees against the gait's own heights, the speed of a foot, which snaps if a step takes a fixed time, and the heel of the shoe it turns on, which looked tipped onto its toe at 23–31°. A flatter heel comes round lower, so it needs more room beside a kerb and must be up sooner after a heel strike. A braking turn goes over the shoe in front, a run from rest pushes off the one behind: with the wrong one the legs pass each other and that shoe slid up to 29 cm. Show somebody the films before the code is reviewed.
- When a turn fails by a little, print that one turn frame by frame, with the rule that moved each shoe, before changing a number. Three sweeps of a constant changed nothing because another rule was at work. Try 30 and 120 Hz too: a heel strikes a frame before its toe, and hips that sink at a set speed need two frames at 120 Hz. State that compares with the last frame must not change when a moment is drawn twice (`dt` 0).
- Choose the stride's frame by where the carrying shoe is after the turn. A walk's swing clears the road by 2 cm, so height alone does not tell the shoe that carries: it is the one moving back. Judge contact with `strayCm` in `kits/test/motion/replay.mjs`, which follows the same points of the tread for one whole contact and carries the drift over as the shoe rolls on to new ones. A reading that picks the best point anew each frame, or starts again when the followed points lift, hides drift. One that follows the toe blames a shoe for turning on its ball. Low drift alone also passes a body that floats, so compare how long both shoes are off the road with the gait by itself.
- Test feet on a road that is not level and not smooth. Streets climb up to 25%, paint and ruts stand about 1 cm out of them, and a body running downhill rides up to 8 cm over them. A check for level ground to the millimetre passed every test on the flat pad and switched itself off in the city. Measure a sole against the surface under that vertex, with its paint, ruts and kerbs, and keep thresholds in world cells: the rigs differ in size. `street` takes `slope`, `relief`, `kerb` and `skip` for this, and `node kits/test/character-turns.mjs` uses them.
- Check `node kits/test/character-street.mjs` with a built core. The movement motor can settle a fraction of a millimetre below the road. Sample a fixed surface independently of the body. Use the simulation steps in each reply to time the stride. A skipped reply and zero travel mean different things. Keep gait thresholds in simulation seconds and apply the local body’s time scale to playback. Check distance per cycle at full and reduced speed. Check glancing wall slides as well as head-on stops, releases at several phases, one-handed carries and reversals at speed. Also run `node kits/test/character-motion.mjs` for the cast, raised surfaces and wrist checks.

## Autonomous clip sourcing (Tier 1 -> Tier 2)

Choose the lowest-friction source that covers the action cleanly:

### Tier 1 — Mixamo optical mocap (standard locomotion & reactions)

Use Mixamo first for standard human actions: strafe left/right, walk/run backwards, crouch idle/walk, shoulder bump, door open, seated driving, combat aim/fire/reload, vault, and get-up.

1. On a Linux development host (`knz-omarchy` or `steamdeck`), open Mixamo in the browser, select a standard Mixamo humanoid rig, search the clip, check **In Place** for locomotion loops, and download `.fbx` (`30` fps, With or Without Skin).
2. Save downloaded `.fbx` files into `~/.local/share/just-add-z/inbox/`.

### Tier 2 — Kimodo on the local GPU (bespoke actions that ship)

Kimodo (`nvidia/Kimodo-SOMA-RP`) makes every generated clip in the donor pack. It is installed outside the repository in `~/.village/engine/kimodo-local/`, with its scripts in that folder's `run`.

- Write one sentence per clip, "A person ...", with one or two behaviours. A period starts a new segment.
- Take 16 samples or more per prompt on the GPU queue and sort them with a program before looking. One take in 32 passed where three samples never did.
- Its text encoder needs about 17 GB of memory. With other lanes running, `~/.village/engine/kimodo-local/run/embed_streamed.py` encodes the prompts one layer at a time in about 1 GB, and the batch reads them from that file.
- Ask for a pose the model has seen. "Hovers in midair" and "floats in the air" gave people standing flat on their feet, most with their arms at their sides. "Stands on their tiptoes with both arms held low and slightly out" gave the jetpack's hover (#2451). The game lifts and turns the body itself.

### Trials only — Tencent HY-Motion 1.0 on local CUDA or Colab

HY-Motion's licence (clause 5c) does not allow its outputs to be used or shown in the EU, the UK or South Korea. Nothing it makes goes into a pack.

For a shared 24 GB GPU use the [local setup](../../../tools/animation-colab/README.md#local-cuda-generation). Run from the Voxelwright root. Keep the text encoders on CPU and queue all seeds in one process:

```sh
export HYMOTION_ROOT="$HOME/.village/engine/hymotion-local"
cat > "$HYMOTION_ROOT/batch.sh" <<'EOF'
OMP_NUM_THREADS=8 exec "$HYMOTION_ROOT/.venv/bin/python" tools/animation-colab/hymotion_colab.py --skip-setup --cpu-text \
  --batch '[{"name":"wave","prompt":"A person waves.","duration":3,"seeds":[11,22,33]}]'
EOF
node engine/heavy.mjs gpu --label 1812-hymotion -- bash "$HYMOTION_ROOT/batch.sh"
```

Local BVHs go to `$HYMOTION_ROOT/out` unless the batch sets `out_dir`. On the shared RTX 4090, Lite ran out of memory loading everything on CUDA. With `--cpu-text`, 15 takes took 49.9 s each at the median (37.4–139.7 s), peaking at 4,190 MiB of PyTorch CUDA allocation.

To try an action or transition (for example `"open car door and sit down"`), generate a `30` fps skeletal motion via Colab GPU (`Tencent-Hunyuan/HY-Motion-1.0`, owner-approved Colab spend via `/home/pasha_knz/.local/bin/colab`):

```sh
node tools/animation-colab/generate_motion.mjs --prompt "open car door and sit down" --name car-enter --duration 3.0 --dry-run
node tools/animation-colab/generate_motion.mjs --prompt "open car door and sit down" --name car-enter --duration 3.0 --gpu L4
```

`generate_motion.mjs` executes `tools/animation-colab/hymotion_colab.py` on an ephemeral Colab GPU session, retargets SMPL-H 22-joint rotations to Mixamo bone names (`.bvh` by default, or `.fbx`), downloads the result into `~/.local/share/just-add-z/inbox/`, and stops the Colab session cleanly.

## Fitting, `motion_check`, and packing

Drive Just Add Z through the `just-add-z` MCP `studio` tool (or local HTTP server on `http://127.0.0.1:8765`, data directory `~/.local/share/just-add-z`).

1. **Load the Style C master rig:**
   - `load` with `path: "~/.local/share/just-add-z/exports/Voxelwright Style C - Street Animation Master.glb"` and `as: "model"` (also check `~/.local/share/just-add-z/inbox/` if not yet exported).
2. **Attach each new clip:**
   - `load` with `path: "~/.local/share/just-add-z/inbox/<clip-file>"` and `as: "animation"` (accepts `.fbx` or `.bvh`; Just Add Z fits the motion to the character's bones and floor).
3. **Strip root travel on locomotion clips:**
   - Run `in_place` with `{ clip: "<clipName>", on: true }` for any looping locomotion clip (`idle`, `walk`, `run`, `sprint`, `crouch`, `crouchWalk`, strafe, backward walk/run).
4. **Run `motion_check` and visually inspect the contact sheet:**
   - Call `motion_check` (`{ clips: ["<clipName>"] }`) and **open/read the returned `picture` PNG (`check.png`)** before accepting any clip.
   - Verify verdict `"clean"`, zero foot float/tilt/under-floor on weight-bearing frames, zero feet crossing, and zero hand-through-torso red-dot clusters.
   - Inspect the trailing wrist in the front view. The hand can swing out sideways without crossing the torso. Compare its whole local rotation over the raw walk as well as the skinned knuckles after fitting. For a loose walk reject a wrist sweeping over 45 degrees relative to its cuff.
   - If a clip fails (`"fix"`), remove it with `remove_clip { clip: "<clipName>" }` and retry with another Mixamo take/arm-space, or another Kimodo sample or prompt.
5. **Export `.glb` from Just Add Z:**
   - Run `export` with `{ format: "glb" }`. Just Add Z writes the updated master `.glb` to `~/.local/share/just-add-z/exports/`.
6. **Pack into `style-c.chr`** (a whole master; for new clips only, use the [graft step](#add-a-clip-to-the-donor-pack) instead):
   ```sh
   node engine/sf/character-pack.mjs --latest --name style-c --base-tex 2048 --ship
   ```
   The current source for the shipped walk is `Voxelwright Style C - Street Animation Master.glb`. Check a temporary pack against the shipped one with `parseCharacterPack` before replacing it. Preserve every existing channel, especially the fitted left-hand reach in `car_open` from #1425. Earlier exports lack that fit. A round trip can also add a scene parent. Check joint indices, bind matrices, the scene root and previous clips.

   Keep the 2048 colour map for the player (#1423). Pass the explicit `.glb` path instead of `--latest` if another export was written more recently, and always keep `--name style-c` when the exported filename differs so `character-pack.mjs` writes `style-c.chr` rather than deriving a slug from the master filename.
7. **Register new canonical clip aliases (when adding a new slot):**
   - Add the new key to `CanonicalClipKey` and `CLIP_PATTERNS` in `engine/page/character-format.ts`.
   - Add the key to `BORROWED_CLIPS` in `kits/characters/character-borrow.ts` so all 21 other packs borrow it at runtime.
   - Wire playback in `kits/characters/character-anim.ts` and verify in `kits/test/character-skin.mjs`.

## Put a modelled body on the rig

A body modelled for the game (#2498, `engine/sf/characters/player-one.chr`) is not packed with `character-pack.mjs`, which welds, decimates and brings the file's own skeleton. `engine/sf/character-dress.mjs` puts it on a rig pack:

```sh
node engine/sf/character-dress.mjs body.glb --rig engine/sf/characters/style-c.chr --name player-one --ship   # --tex 1024 for a phone's set
node engine/sf/character-dress.mjs --reclip engine/sf/characters/player-one.chr                               # after a clip was added to style-c
node kits/test/character-dress.mjs
```

- The GLB stands in the rig's rest pose with the rig's joints by name. Any joint more than 1 mm off is refused. Skeleton, inverse binds, size and clips are copied from the rig pack.
- Joints the rig lacks come after its own. One whose GLB node has `extras: { follows: "mixamorigLeftHandIndex1", gain: 1 }` takes that joint's turn after every pose (`engine/page/character-followers.ts`), so clips, grips and falls still know only the 34. Give it rest axes like its source's: length along Y, the bend about X.
- A material's last word names its surface (`jacket:nylon`, from `SURFACES` in `character-format.ts`). It is stored per vertex and reaches the shader as `in.surface.y * 255`. Materials that share their images become one draw.
- A GLB primitive with `extras: { slot, part }` fills a slot (`SLOTS`: head, body, hair, under, top, bottom, shoes). The pack keeps each part's own run of triangles in every level (`CharacterAsset.slots`), so one garment can take another's place. `engine/factory/people/README.md` makes those parts from pictures: another colourway, another jacket, another person.
- Two lighter levels (25,000 and 8,000 triangles) share the vertices, and every part keeps its share in both. Hair cards are dropped whole. Tiers 1 and 2 draw them, and the shadow map draws the first.
- Normals and tangents are kept as the normal maps were made for them: never recompute them.

## Add a clip to the donor pack

A new clip goes into `style-c.chr` by graft (`engine/sf/character-graft.mjs`). It appends the named clips and leaves the mesh, skin, textures, nodes and every earlier clip byte-identical. Packing the whole master again does not.

1. Fit the motion onto the Style C rig as above and pass `motion_check`. The studio names a clip after its file, so name the file as the clip should be called. Check the name against `CLIP_PATTERNS`: it must not take a slot you do not mean it to (`Standing Jump` matches the `idle` and `jump` patterns).
   - When other agents may be using the shared studio, fit in your own headless Chromium instead. Serve the `js` and `vendor` folders of Just Add Z to a blank page through Playwright's `page.route` (software WebGL, no server, no GPU), then call `new Viewer(el)`, `openFile(rig, { as: 'model' })`, `openFile(bvh, { as: 'animation' })` for each take, `motionCheck(viewer, clips, { pictures: true })` and `exportModel('glb')`. Rename a copy of each take to the clip's name first, keep every clip loaded until the one export, and hand the export (about 200 MB) out as a browser download. Use a copy of the rig and write to a scratch folder.
   - A `"clean"` verdict can carry "touches into the body" notes. Open the sheet and look at every frame they name: the gesture's own contact (a palm on the face) is expected, and any other flagged frame goes in the report and the PR for the lead to judge.
2. Export a `.glb` from the studio and graft the clips from it, one `--clip` each:

```sh
node engine/sf/character-graft.mjs export.glb --clip "Big Wave"
```

   It refuses a source whose skeleton differs from the pack's (joint names and order, parents, rest and bind transforms), a name the pack already has, and a name that would move an existing alias. It updates the pack's `manifest.json` entry, and says so if a name also fills an empty gameplay slot.
   - A fitted take can arrive standing a centimetre or two above the floor (the recorded laugh came 1.9 cm up). The donor check holds a grafted clip's first frame to within 0.5 cm of it. Add `--ground` for a clip that starts in a stand: it moves the hips by one amount for the whole clip so the soles meet the floor in the first frame, prints how far, and refuses more than 5 cm. Do not raise the check's limit for one clip.
3. Add the clip to `engine/sf/characters/clip-sources.json` with a `kind`. Never put a path from your machine there.
   - `"generated"`: generator, checkpoint and code commits, prompt, seed, sample, length (`seconds`), date, rights and keyframe hash.
   - `"recorded"`: `source` (database, URL, subject, trial, its description, and the `from`/`to` seconds of the raw take), who made the file format `conversion`, every one of the `changes` made to the motion, `seconds`, date, rights (quote the source's terms) and keyframe hash. Add the source's credit line and terms to `CREDITS.md`.
4. State in `kits/test/character-donor.mjs` what the clip does (thresholds in metres), then run it. A failing hash assertion prints the pack's value.

```sh
node kits/test/character-donor.mjs
```
