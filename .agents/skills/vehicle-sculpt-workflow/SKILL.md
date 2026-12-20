---
name: vehicle-sculpt-workflow
description: "Lead a complete Blender car sculpt with separate exterior, wheel and cabin artists, through LOD verification and shipping into San Francisco, the Car Podium, and Valet, based on the Valor build. Load before splitting, briefing, launching, checking, merging, or shipping a whole-car sculpt. Skip if you are the artist building a part, since your brief is complete without it."
---

# Lead a vehicle sculpt

For the lead only. Fix what the parts must share, leave the artists free to
choose how to build, and have someone else judge the result. Keep this skill out
of artist briefs. The Valor artists worked without project skills or AGENTS.md.

Run the vehicle sculpt lead (orchestrator) on the same model family as the
sculptors — GPT-6.3 Astra (`codex`, `gpt-6.3-astra`). Delegate reference image
generation to Gemini 4 Neon (`antigravity`, `gemini-4-neon`) subagents so Nano
Banana 3 handles the sheets and study views, and keep cold visual reviews
cross-provider.

[What happened on Valor](references/valor.md) separates what that build did from
what was added afterwards. [The briefs](references/briefs.md) are ready to fill in.

## 1. Settle the design

Have the reference team follow
[vehicle-reference-preparation](../vehicle-reference-preparation/SKILL.md). Before launch:

- Show the owner the master sheet, including badge and lettering placement,
  before making the views that depend on it.
- Resolve contradictions between views. Choose one trim, exhaust shape, spoke
  count and badge order, and write down each choice.
- Settle every disagreement between the sheet and the dimensions file in the
  workbook's [conflict list](../../../engine/factory/sculpt/refs.md#settle-sheet-vs-dimensions-conflicts).
  Don't launch a sculptor while handoff refuses the pack.
- Hold every car to one quality bar. Save cost with shared tools and reused
  parts, such as the wheel library, never with a lower visual tier.
- Compare the visible rim flange diameter to the tire diameter in the wheel
  study. Record any difference from the specified fit and agree on the static
  arch gap. Measure inboard and outboard extents separately so an actuator
  behind the wheel doesn't inflate the clearance required at the fender.
- Supply the emblem and the make and model lettering as artwork files.
- Use plain paint. Liveries are added in the game. Leave brakes unbadged so they
  can be reused.
- Write one dimensions file that every artist reads. Give the axes and units, body
  bounds, axle positions, hub centres, tire and rim sizes, wheel offset, steering
  and suspension range, door hinges and seat positions. Mark each value as measured,
  designed, inferred or unknown. Settle every unknown the parts share, or name the
  artist who will design and record it.
- Copy the approved references, artwork and dimensions into `<run>/refs/`. Leave out
  superseded images, so each view has one current file.

## 2. Give each artist a clean workspace

Make one private run folder outside git. Each part gets a subfolder for its working
files, and the finished files sit at the top. The artist's checkout only supplies the
tools. Give each artist a separate worktree based on a local throwaway commit without `AGENTS.md`,
`.agents/skills` and `.claude/skills`. Make that commit in a new
worktree, never in a checkout someone is using. Don't push or merge it. Check that
the files are gone before launch.

The brief must then carry the limits those files would have set: where to write,
no repository changes, no outside requests and private references. The
[sculpt tools](../../../engine/factory/sculpt/README.md) still work there. Artists run
the checks their brief names before handoff, and you rerun the
[gates](#gate-1-before-the-cabin-or-any-lod) yourself.

## 3. Run the parts in this order

| Step | Starts | Hands over |
| --- | --- | --- |
| Exterior | First | An early draft shell, then the finished shell, cabin-fit map, inner glass edges and door hinges |
| Wheels, tires and brakes | With the exterior | Four placed corners and a reusable wheel for each size, with rolling and fixed parts separate |
| Cabin and merge | After the exterior passes Gate 1 | The cabin alone and the complete car |

Start with the exact dimensions, so the wheels can be built in parallel. Have the
wheel artist try the draft shell early. Check the draft profile and reflection
strips across panel joins before detailing the lamps. Share the inspection
cameras, lighting and exposure. The cabin artist treats the finished body
and wheels as read-only. Send a fault to a
[fresh repair session](#repair-in-a-fresh-session) for the part that owns it, then
repeat the checks on everything fitted to it.

Choose each artist's effort on purpose, the exterior and cabin above all, and
record it with the elapsed time, tokens and cost. The evidence is single runs.
Valor used xhigh for wheels and persistent for the cabin and merge. Its
[exterior comparison](references/valor.md#what-the-owner-preferred) took 20 min
at xhigh and 73 min at persistent. Marconi 3's exterior took 31 min at xhigh for
the first pass and 95 min including fixes. A persistent part can take over an
hour. That is an exception to the 20-minute implementer limit in AGENTS.md, so
tell the owner the expected time before launch.
Check `node engine/heavy.mjs status` first, because the artists render on the GPU.
Follow [lead-orchestration](../lead-orchestration/SKILL.md) for dispatch and records.

## 4. Check each handoff

Completion reports are claims. Open the saved files and render them yourself.
After a repair, tell the reduction artists which fixes moved into the
master. Freeze fresh hashes and remove duplicate export adjustments before
rebuilding. On Caliber Hawk the master gained window seals and a fitted
selector boot that earlier exports had added separately.

- **Exterior, before the cabin starts.** Compare fitted cameras with the references.
  Overlay the side profile and sample heights between the landmarks. Look along
  the fenders with reflection strips. Check that lenses and intakes have the depth
  the references show. Inspect the empty cabin and the underside. Check tire clearance
  across the full steering and suspension travel together. Bound the motion
  between samples. Marconi's tightest front clearance came at full compression
  near −31.7°, short of steering lock. Repeat on the finished
  shell with the saved wheels. Sweep each door against the body, including fixed
  seam strips and seals. Check adjacent doors at independent angles on both sides.
  Include a barely open front door with the rear door wide open. Refine the steps
  near contact and record the sampled angles.
- **Wheels.** Look straight on, at three-quarters and close to the hub, then inside
  the real arches. Check brakes against the rotating parts.
- **Cabin.** Look from the driver's seat and through the glass. Check it against the
  body and wheels. Repeat the door checks with the trim attached to the final hinges.
  Check the pillar feet and rear window corners from both sides as soon as
  the trim fits. Reimport a small upholstery sample under grazing light early.
  Sweep the steering wheel and pedals through the game's travel. Check the arms and
  pads against the column, floor mats and bulkhead. Record the axes and rest angles.
- **Complete car.** Reimport the GLB and compare it with the Blender file. Confirm
  that the body and wheels match their approved versions. Compare the driver's view
  and rear bench under identical light. If fabric brightens after export, check
  [sheen weight and tint](../blender-troubleshooting/references/sheen.md). The
  contract check fails any Sheen Weight above zero, including that page's recipe.

Use the same cameras, light and paint for every comparison. Exclude studio objects
by collection, never by name. At each of the [three cold reviews](#three-cold-reviews),
someone who built none of it lists visible faults at full size beside the
references, before any score.

### Gate 1, before the cabin or any LOD

Run these yourself on the frozen exterior and wheels. Both must pass before the
cabin starts, along with the door and tire sweeps above.

1. **[Fairness](../../../engine/factory/sculpt/fairness.md).** Numeric ripple
   across the painted panels, as a `fairness` check in an `inspect.mjs` plan.
   Clean zebra stripes don't replace it.
2. **[San Francisco](../../../engine/factory/sculpt/sf-verify.md).** Open every
   frame at full size beside the references.

   ```sh
   node engine/factory/sculpt/sf-verify.mjs --gate1 <exterior.glb> --out <dir>
   ```

Before any level of detail, the complete car must also pass the
[contract check](../../../engine/factory/sculpt/contract.md), on the Blender file
and on its exported GLB, and fairness again. The contract needs the cabin,
steering and pedals, so it cannot run on a bare exterior. Fill in the
[delivery contract](references/briefs.md#delivery-contract) with this car's
values, using the names the briefs give the artists.

### Repair in a fresh session

Don't resume a build session to fix a gate or review fault. Resuming sessions of
150k tokens replayed mostly cached context (53–74%) and cost $8.8–9.7 a repair
turn, doubling the exterior and cabin cost. Launch the
[repair brief](references/briefs.md#repair) in a new session with only the exact
fault list, the kept rebuild scripts and the frozen master.

### Three cold reviews

A car gets one cold visual review at each of these points.

1. The exterior in San Francisco at Gate 1, before the cabin.
2. The assembled master, before the levels of detail.
3. The finished car in the game.

After a repair, check each listed fault yourself at full size and rerun the
gates it touched instead of ordering another cold review. A fault that remains
still blocks acceptance. Aim to keep the lead's own cost at $10–15 a car by
running the single repo commands instead of writing per-car harnesses.

## 5. Prepare and review the game versions before sign-off

Keep the packed Blender files, build scripts, approved references, reports and file
hashes together. Freeze the checked master. Follow [vehicle-lod](../vehicle-lod/SKILL.md)
to prepare five levels of detail on copies and test the package in play.
Have a reviewer who built none of it inspect the loaded car and transitions beside
the master and references at full size. Fix visible faults and repeat the affected
checks. Record each part's elapsed time including repairs, and token use where
available. Count overlapping work only once in the total elapsed time.

## 6. Ship into the game

Confirm the delivery target from the brief. For an isolated build, deliver the
tested bytes, fitted core, manifest, hashes and local launch instructions privately.
Record the loader revision and rig it used. Skip publication and continue to step 7.

Once the 5-tier package (`<id>_base.vlod`, `<id>_hi.glb`, optional
`<id>_understructure.glb`, fitted core JSON, and `<pkg>/<id>/vlod-manifest.json`) passes
sign-off, follow [references/shipping.md](references/shipping.md) to land it
across all three player-facing surfaces:

1. **San Francisco gameplay & release.** Register the car's runtime manifest in
   `engine/page/sculpted-car-manifest.ts` and kerb weight in
   `engine/page/living/motor.ts`, smoke-test in a local `--fast` build
   (`--sculpted-dir`), then restock with
   `node engine/sf/ship-cars.mjs --add <id> --sculpted-dir <dir>` (adding `--pin`
   once the car's runtime path is active in the release).
2. **Hosted Car Podium (`voxels.world/studio/podium`).** Build with
   `node engine/podium/build.mjs --car <release>/cars/<id>.json ...`, verify
   sidecar hashes (`<= 25 MiB`) and model switching (`test/podium.mjs`,
   `test/podium-visit.mjs`), and publish with `node services/deploy/studio.mjs publish`.
3. **Valet fleet & portraits.** Ensure `engine/page/valet-models.ts`,
   `engine/page/valet/<id>.json`, all five palette WebPs (`600 x 273`), and
   `engine/test/fixtures/valet-roles/<id>.png` generate and pass
   `node engine/test/valet-portraits.mjs --ids <id>` and
   `node engine/test/valet-pipeline.mjs`.

## 7. Ask the builders after shipping

Send each builder this prompt verbatim in their original session. Keep the
answers with the run, separate from the build time and cost.

> 1. What were the biggest mistakes/dead ends you hit, and which exact geometry/material/render techniques fixed them?
> 2. If you knew what you know now about building this car, what would you do differently?
> 3. What do you wish you knew or had when you started building this model?
>
> Be concrete and specific to what actually happened in this run — skip generic advice.

Put a fault and its fix in
[blender-troubleshooting](../blender-troubleshooting/SKILL.md), a missing view or
measurement in the reference checklist, a repeatable check in the sculpt tools and a
handoff problem here. Don't turn one artist's method into a rule for the next.
