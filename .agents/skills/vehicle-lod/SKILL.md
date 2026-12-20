---
name: vehicle-lod
description: Prepare five levels of detail from a checked vehicle sculpt. Use for VLOD1 packing, streaming, transitions, glass and rig checks, and in-game fleet comparisons before sign-off.
---

# Prepare a sculpted vehicle for play

Start after the [master checks](../vehicle-sculpt-workflow/SKILL.md#4-check-each-handoff),
including the [contract check](../vehicle-sculpt-workflow/SKILL.md#gate-1-before-the-cabin-or-any-lod).
Freeze the approved Blender file, GLB and hashes. Work on copies. Agree on
vehicle axes, ground height, hinge and control pivots, wheel hubs, lamp positions
and material roles before splitting the parts. Use the current loader contract.
A coupe's two doors and gauges won't suit every car.

Pass on the build scripts, matching panel edges, paired trim surfaces and
inspection cameras with the meshes. Record where the master already makes
contact or leaks light before reducing it. Repeat the same tests after assembly.
Keep the seat hip point separate from the character's animation origin.
Test the skinned hands and shoes against the exported rim and pedal triangles
at rest and in motion. A plane fitted before a pedal moved gave a false pass
on Marconi 3.

## Split the work

- **Wheels.** Run the deterministic
  [wheel tool](../../../engine/factory/sculpt/wheel_lod.md) on the master wheel
  unit, with a new directory for each entry of the reusable wheel library.

  ```sh
  blender -b -t 2 --factory-startup --disable-autoexec --python-exit-code 1 \
    -P engine/factory/sculpt/wheel_lod.py -- <wheel_unit.glb> <library-dir>
  ```

- **Exterior and interior.** Give one agent the exterior and one the interior.
  Both work from shared scripts that they keep and improve.

A triangle ratio alone is not enough. On Marconi Polygon a naive command-line
meshopt pass failed by eye, with damaged L2 spokes, bent flat panels, a dark L3
light bar and holes in L4. Clean L0–L4 needs shared boundary stations, paired
skins and a lofted L4.

## Build the five levels

These are starting points from Valor. The smaller distance is the approach
threshold. Keep the current level between the two distances. Cull beyond L4.
Judge each version at the distance where it appears and record actual costs.

| Level | Approach / leave | Target triangles | Valor triangles | What to keep |
| --- | --- | ---: | ---: | --- |
| L0 | 15 / 18 m | 600–850k | 802,548 | Driver's view, controls, entry, optics, wheels and brakes |
| L1 | 30 / 36 m | 150–190k | 182,782 | Close traffic, simpler cabin and wheels, working doors |
| L2 | 65 / 78 m | 38–48k | 45,166 | Glass borders, seats, dark floor and main reflections |
| L3 | 135 / 160 m | 10–15k | 14,740 | Reflective opaque windows, wheels and lamps |
| L4 | 450 / 510 m | 800–1,400 | 1,248 | Silhouette, open arches, wheels and lamps in one draw |

- Group by movement and material. Keep each door and its trim on the same
  pivot. Keep rolling parts separate from calipers. L3 and L4 can omit the
  cabin and lock doors. Keep steering, wheel spin, suspension and lamp roles.
- For L4, a simple body from measured sections held the shape better on Valor
  than reducing a dense mesh to the same count. Check for filled wheel arches.
- Reopen every export. Check bounds, pivots, moving geometry and independent
  door sweeps with trim. Test full steering together with suspension travel.
  Fit the reduced wheels inside the reduced arches at each level.
  Measure the lowest tire vertex at rest and both sidewall extremes relative
  to the hub. A tire can keep its radius yet float after reduction removes
  the bottom vertex. Check the spoke direction against the same side view.
  Compare wheel brightness at its actual screen size and check the badge
  openings with the game material.
  Render front, rear, side, overhead and reflection strips beside the master
  with matched cameras and lighting. Inspect at full size.

## Protect the window openings

On Valor, reducing both glass walls together tore holes across the panes.
For L2 and L3 keep the outer sheet and opaque ceramic border. Remove the
inner wall, rim bevels and defroster wires. Check for body triangles crossing
the opening from above. Locking every sharp paint crease can inflate the
mesh and facet the reflections.

Transferring custom normals from double walls picked up inward normals on
the remaining sheet. Clear stale split normals after rebuilding the glass
and recompute smooth outward normals. On paint, nearest-face interpolation
from the master can preserve highlights.

Compare the exported pane list against L1 so a missing pane fails. Check each
outer surface including its border. Valor kept faces with a dot product above
0.65 against the expected outward direction for that window, required every
corner normal to have a dot product of at least 0.50 with its face normal,
and measured surface area within 94–106% of the corresponding outer L1 area.
Check the outline too. Equal area can hide a hole and an overlap.

Check the assembled exports with their own reduced shells. Cast rays from the
front and rear seats through the closed cabin, counting glass as a surface.
Inspect misses at the pillars and window seals at full image resolution.
Aim a second set of rays at the pillar ends, quarter window corners and
cowl. On Caliber Hawk a broad sweep missed holes that a 0.45 mm grid
found. Repeat on the shell alone to isolate gaps hidden by trim. Check
each added seal through the first few degrees of door travel.
On Marconi 3 the L2 cabin passed against the master shell, then six rays
escaped through seams when the L2 shell replaced it.

## Pack and stream two files

- Load L1–L4 at boot in a VLOD1 base pack (VLOD magic, version 1). Include
  shared rig data, deduplicated materials and PNGs, per-level vertex and
  index ranges, draw batches and shadow ranges. Use the loader's `.vlod`
  path and keep L0 in a separate high-detail GLB. Check image
  `byteOffset` and `byteLength` with `decodeSculptedVlod` in the target
  checkout. A study reader accepted different field names on Caliber Hawk.
- Save both SHA-256 hashes, loader configuration, level capabilities and
  rebuild commands. Decode the actual files. Test corrupt hashes and truncated
  chunks. Check that motion and material roles survive packing.
- Valor requested L0 at 24 m or on selection, capped it at two cars and kept
  L1 visible until the upload finished. With all instances beyond 40 m for
  four seconds, release the high-detail resources. Continue tracking the
  timer even when no cars are visible. Detach active references and wait for
  `device.queue.onSubmittedWorkDone()` before destroying GPU resources.

## Check transitions and shadows

Start a timed 0.25 s fade on a level change. Snap on camera cuts. Give both
meshes identical current and previous poses. Use the same pixel mask and
frame phase for both. At progress t, the outgoing mesh keeps values below
1 − t and the incoming mesh keeps the rest. These masks complement each
other only where both meshes cover the pixel. Check the silhouette separately.

Valor used interleaved gradient noise with temporal anti-aliasing. With
temporal sampling off, hold the phase at zero. In WGSL keep the discard
after texture sampling and derivatives. Specialize settled draws with
`override LOD_DITHER: bool = false` so they skip the discard path.

Group shadow draws by cascade and level. Valor used L2 within 25 m, L3 out
to 90 m, then L4 in the nearest cascade. The next cascade used L3 and L4.
Count actual draws for the scene.

## Verify the delivery in an isolated game build

Use the shared harness. Never copy or fork the engine into a car's run folder.
The repo's [SF verification](../../../engine/factory/sculpt/sf-verify.md) takes
the standard day and night frames in San Francisco and checks the driver against
the exported triangles. Keep the night frames for sign-off; `--day-only` drops
them. A renderer change the car needs goes into a repository pull request.

```sh
node engine/factory/sculpt/sf-verify.mjs --full <dir-or-glb> --spec <rig.json> --out <dir>
```

Its frames don't replace the transition, traffic and timing checks below. Run
those from a local build of your checkout with `--sculpted-dir`, as in the
[shipping steps](../vehicle-sculpt-workflow/references/shipping.md).

1. Run CPU tests for distance bands, hover, reversal, camera cuts, the L0 cap,
   eviction and decoding. Check both files by hash again in the game build.
2. Verify base-only startup, every settled level and its triangle count,
   and every adjacent transition in both directions. Inspect each half fade
   and the return to zero dither draws. Check for shader and console errors.
   Before judging the paint, compare the exported finish with the live
   repaint weight and overrides on the selected car. Capture the authored
   finish in daylight with the override off in the isolated build. A
   starter repaint can hide material changes between exports.
3. Delay the high-detail fetch on a cold approach. Verify L1 stays visible,
   promotion completes and eviction returns high-detail GPU bytes to zero.
   Approach again. Check entry, hands, glass, lamps and driving from the seat.
   Capture the driver partway through entry and inspect both grips from
   the passenger side with the driver visible.
   At the switch to opaque glass, compare front and rear views by day and at
   night. A bright display can vanish through the back window in a single step.
   If glare hides the lamps, repeat the pair from above the beam.
4. Inspect full-size daylight and rainy-night captures with 50 traffic cars.
   Then measure the same route without capture hooks or HUD. Compare fleet
   on and off in alternating paired runs, then compare fixed L1 and fixed L0.
   Check the starting position and heading against the road. Record distance
   travelled on each leg so a blocked car is visible in the results.
   Record actual instance counts, frame times, stalls, GPU time and memory.
5. Have an independent reviewer inspect matched reference, master and game
   frames. This is the [final cold review](../vehicle-sculpt-workflow/SKILL.md#three-cold-reviews).
   Fix visible faults, rerun affected checks and keep the results with
   the package. Return to the sculpt workflow for sign-off and interviews.

### Valor comparison, December 20, 2026

The isolated 1920×1080 Ultra run on an RTX 4090 measured 4.29 MiB on disk
and 17.50 MiB on GPU for the base, plus 23.42 MiB and 63.41 MiB for L0.
The 50-car drives measured 7.43 ms mean GPU time by day and 8.98 ms on a
rainy night. The paired fleet cost averaged 0.401 ms. With 54 cars the
five levels used 7.32 ms versus 7.78 ms for fixed L1 and 9.84 ms for fixed L0.
These measurements describe one setup. Repeat them on the new car.

On the build host, the original private study has the following scripts. Keep
the study read-only. Copy reduction and packing scripts from it, never its
engine copy, and adapt vehicle data to the shared loader.

```text
~/.cache/vw-astra-blender-valor-runtime/game/lod-experiment/tools/
  build-lods.py       geometry and glass checks
  pack-vlod.mjs       packing
  test-lod.mjs        controller
  test-decode.mjs     decoding
  bench-fleet50.mjs   timings
```
