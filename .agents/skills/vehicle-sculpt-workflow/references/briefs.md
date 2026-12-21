# Artist briefs

Replace every `<...>` and delete lines that don't apply. Use absolute paths. Apart from
ruling out 3D generators, leave the modeling method out. Don't add lessons, skills or
earlier artists' techniques.

The [exterior shape brief](#exterior-shape) is the owner's own prompt from Valor and goes
out as written. The other briefs were adapted from Valor's with the fixes in
[the Valor record](valor.md#what-went-wrong-and-what-this-workflow-adds).

## Shared section

Put this at the end of every brief except the [exterior shape brief](#exterior-shape),
which is complete without it.

> **Frame and dimensions.** Read `<run>/refs/dimensions.md`. Metres, +X toward the nose,
> +Y vehicle left, +Z up, ground at Z = 0. Length `<m>`, body width `<m>`, width with
> mirrors `<m>`, height `<m>`. Hub centres: FL `<x, y, z>`, FR `<x, y, z>`, RL `<x, y, z>`,
> RR `<x, y, z>`. Tire `<diameter × width>`. These are the maker's published figures.
> Everything else comes from the references. Report anything you had to infer.
>
> **Goal.** Match the shape, proportions, surfaces, materials and branding as closely as
> you can. Choose how to build it. There is no triangle limit. Model directly in Blender
> without a 3D generator.
>
> **Environment.** Blender `<version and path>`, rendering on `<GPU>`. Inspection
> tools: `<repo>/engine/factory/sculpt/README.md`. Before handoff run the checks
> your brief names, with plans and outputs inside your folder, and fix what they
> find. The lead reruns them.
>
> **Four traps that fail handoff.**
> 1. **Sheen.** Keep Principled `Sheen Weight` at 0 and unlinked on every material.
>    The lead's contract check fails anything else, and the GLB export can drop
>    the weight and bring cloth back much brighter.
> 2. **Names and UVs.** The game and the lead's checks find parts by name. Use the
>    names in your brief exactly. A selector that matches nothing fails. Give every
>    mesh a render UV map with no collapsed triangles.
> 3. **Reflections.** Painted panels must pass the numeric fairness check. Clean
>    Blender zebra stripes are not enough. Run
>    `node <repo>/engine/factory/sculpt/inspect.mjs <run>/<part>/fairness.json` with
>    `{"source": "<your .blend, relative to that file>", "checks": {"fairness":
>    {"objects": [<your painted panel meshes>]}}}`.
> 4. **Materials.** Author physically honest PBR values. Never change paint or
>    leather roughness in Blender to make up for the game's lighting. The lead
>    checks materials in the game, and lighting faults are fixed there.
>
> **Limits.** Write only inside `<run>/<part>/` and the output paths below. Don't change
> repository files or another artist's files. Don't send anything to an outside service.
> The references are private. Keep studio lights, cameras and floors outside the car's
> collection.
>
> **Finish.** Save and pack the Blender file, keep the scripts that rebuild it, then
> reopen the file and reimport the GLB. Report paths, SHA-256 hashes, dimensions, triangle,
> object and material counts, checks with their results, the renders you inspected and
> anything unfinished.

## Exterior shape

This is the prompt the owner wrote for Valor, with this car's paths, names and figures in
the gaps. Send it as it is (owner, December 20, 2026).

- Fill the gaps and add nothing: no checks, sidecar files, part names, door or hinge
  work, traps or tools. Those belong to the [fit-out](#exterior-fit-out).
- Don't describe the car in words. List the parts the references show and let the
  pictures say what they look like. On Jäger T-Pose the lead wrote a grille pattern and
  diffuser fins into the brief, and the review failed the car for both.
- Give only the maker's published figures. If the wheelbase, track or tire size isn't
  published, delete that line and let the artist read it from the references.

> Create the best and most accurate 3D exterior body model possible of the car shown in
> the reference images below, directly in Blender (without using any 3D AI mesh generator).
>
> Scope of this pass:
> - Build the complete exterior only (body panels, roof, pillars, glass, panel shutlines,
>   front and rear fascias, grilles, headlights, taillights, mirrors, door handles,
>   underbody and wheel-well liners, `<other parts the references show>`, and all
>   `<make and model>` badges and lettering shown in the references).
> - Do not model wheels, tires or brakes (those are built in a separate parallel pass and
>   merged later) and do not model the interior cabin (that is built in a later pass using
>   your saved `exterior.blend` as the exact fit shell). Leave clean, accurate wheel-arch
>   openings and a hollow cabin volume inside the glass, pillars and floor pan.
> - Keep the body paint clean solid glossy `<color>` (no stripes or livery). Match all
>   badges and model lettering exactly in placement, proportions and style (using
>   `<artwork files>` and the reference sheets).
>
> Reference images:
> - `<absolute path>` (`<which view>`)
>
> Reference measurements and coordinate frame (so the parallel wheels pass and the later
> interior pass fit cleanly):
> - Units: metres. +X forward (nose), +Y left, +Z up, ground plane at Z = 0.
> - Overall length `<m>` (rear bumper X = `<m>`, front bumper X = `<m>`); width `<m>`
>   (`<m>` with mirrors); height `<m>`.
> - Wheelbase `<m>`: front axle centre at X = `<m>` (track `<m>`, hub Z = `<m>`); rear axle
>   centre at X = `<m>` (track `<m>`, hub Z = `<m>`); tire outer diameter `<m>`, width `<m>`.
>
> Goal:
> Match the shape, form, proportions, surface quality, materials, badges and lettering,
> and all observable exterior properties as closely and faithfully as possible. You may
> use as many triangles as you need.
>
> Environment and outputs:
> - Blender `<version and path>` with `<GPU>`. Use the GPU (Cycles with OptiX) whenever
>   rendering.
> - Put all exterior car objects inside a collection named `Exterior` (no studio lights,
>   cameras or floor planes inside it).
> - Write all scripts, renders and outputs strictly inside `<run>/exterior/`.
> - Save the final Blender file to `<run>/exterior.blend` (with external resources packed)
>   and export `<run>/exterior.glb`.
> - Do not modify any repository files or anything outside that folder. The references are
>   private: don't send anything to an outside service. When finished, report paths,
>   triangle, object and material counts, exact bounding dimensions and the renders you
>   inspected.

## Exterior fit-out

Launch in a new session once the shape has passed its
[look beside the references](../SKILL.md#the-shape-look). Give the hash of the accepted shell.

> Make this finished car body ready for the game without changing how it looks.
>
> **Start from:** `<run>/exterior.blend` (`<hash>`, frozen). Its shape was accepted beside
> the references. Don't move an outer surface, lamp, opening or proportion. If a
> requirement below cannot be met without doing so, stop and report it.
>
> **Names:** body meshes `Body.<detail>`, glass `Glass.<detail>` and one wheelhouse
> liner mesh for each corner, `Arch_FL`, `Arch_FR`, `Arch_RL` and `Arch_RR`.
>
> **Doors:** make each opening door a separate assembly: an empty at its hinge named
> exactly `Door_FL` or `Door_FR` (`Door_RL` and `Door_RR` for rear doors), with the
> door's meshes as its children, named `Door_FL.<detail>` and so on. Put the hinge at
> `<position, or "design a plausible hinge and record it">`. It must open to `<degrees>` without hitting the body,
> seals or adjacent doors. Test unequal opening angles, including one door barely open.
>
> **Inside:** nothing under the floor may show inside the hollow cabin.
>
> **Checks:** `geometry` on your meshes, `fairness` on the painted panels and a
> `fit` sweep of each door. A panel that fails fairness may be smoothed inside its
> outline.
>
> **Leave out:** wheels, tires, brakes and the cabin.
>
> **Outputs:** `<run>/exterior-fit.blend` and `<run>/exterior-fit.glb` with collection `Exterior`.
> `<run>/exterior/cabin-fit.json` with the measured inner surfaces of the roof, floor,
> sides and bulkheads. `<run>/exterior/glass-edges.json` with the inner edge of every pane.
> `<run>/exterior/hinges.json` with each door's parts, pivot, axis and opening angle.
> Renders of the frozen shell and your result from the same cameras.

## Wheels, tires and brakes

> Build the best and most accurate wheels, tires and brakes you can for the car in these
> references. They must fit this car and work as a reusable wheel set.
>
> **Build:** `<rim size and design>`, `<tire size>`, valves, lug nuts, center caps with
> `<artwork>`, front rotors `<size>` with `<caliper>`, rear rotors `<size>` with `<caliper>`.
> Bolt circle `<mm>`, offset `<mm>`. Keep brakes unbadged. Make center caps separate so
> another make can replace them.
>
> **Names:** an empty at each hub named exactly `Wheel_FL`, `Wheel_FR`, `Wheel_RL` and
> `Wheel_RR`. Under `Wheel_FL`, put tire, rim, spokes and hub under a child empty
> `Wheel_FL_Roll`, the rotor under a child empty `Wheel_FL_Rotor` and the caliper
> directly under `Wheel_FL`. Do the same at the other corners. Name meshes
> `Wheel_FL.<detail>` and give each a string custom property `wheel_role`: `tire`,
> `rim`, `spoke`, `hub`, `rotor` or `caliper`. Use all six roles. Caps and lug
> hardware take `hub` or `rim`. Export custom properties with the GLB.
>
> **Leave out:** the body and cabin.
>
> **Fit:** when `<run>/exterior.blend` appears, test a copy of your wheels in its
> arches, combining `<steering degrees>` with `<suspension travel>`. Report problems with the
> body without changing it. Don't wait for it.
>
> **References:** `<wheel face, wheel depth, brakes, side view>`.
>
> **Outputs:** `<run>/wheels.blend` and `<run>/wheels.glb` with collection `Wheels` and
> roots `Wheel_FL`, `Wheel_FR`, `Wheel_RL`, `Wheel_RR`. `<run>/wheel_unit.glb` with one
> wheel, tire, rotor and caliper, hub at the origin, outer face toward +Y and Z up, with
> the `wheel_role` properties and solid base colors. The tire must reach its radius on
> both X and Z to within 0.1 mm. If front and rear sizes differ, save
> `wheel_unit_front.glb` and `wheel_unit_rear.glb` instead.
>
> **Checks:** `geometry` and `fit` on your parts. Each wheel unit must also build levels
> of detail, into a new folder:
> `blender -b -t 2 --factory-startup --disable-autoexec --python-exit-code 1
> -P <repo>/engine/factory/sculpt/wheel_lod.py -- <run>/wheel_unit.glb <run>/wheels/lod-check`

## Cabin and merge

Launch after the fitted-out exterior passes Gate 1. Give the hashes of the approved files.

> Build the best and most accurate cabin you can for the car in these references, fitted
> inside the finished body. Then merge the complete car.
>
> **Read-only inputs:** `<run>/exterior-fit.blend` (`<hash>`), `<run>/wheels.blend` (`<hash>`),
> `<run>/exterior/cabin-fit.json`, `<run>/exterior/glass-edges.json` and
> `<run>/exterior/hinges.json`. If the body or wheels need a change, report it.
>
> **Build:** dashboard, instruments, steering wheel on the `<left/right>`, console, pedals,
> front and rear seats, belts, door trim, pillars, headliner, floor, mirror, visors,
> `<car-specific parts>` and the cabin branding from `<artwork files and placement>`.
>
> **Names:** an empty at each control's pivot named exactly `Cabin.Steering`,
> `Cabin.Pedal.Accelerator` and `Cabin.Pedal.Brake` (`Cabin.Tach` and `Cabin.Speed`
> if the car has dial needles), with its meshes as children named after it, such as
> `Cabin.Steering.<detail>`. Front door trim goes under empties `Cabin.Door.L` and
> `Cabin.Door.R`, with meshes named `Cabin.Door.L.<detail>` and so on. Fixed trim
> meshes are `Trim.<detail>`, the headliner is `Interior.Headliner`, the steering rim
> material `Interior.SteeringHide` and the pedal pad material `Interior.PedalPad`.
>
> **Checks:** the contract plan the lead supplies, on `<run>/car.blend` and on the
> reimported `<run>/car.glb`, and `fit` for steering and pedal travel.
>
> **Fit:** nothing may pass through the body or glass. Attach door trim to the body's
> hinges and check the full opening, including adjacent doors at different angles.
> Check steering and pedals through `<travel>`. Supply control pivots, axes and rest angles.
> Look from the driver's seat and from outside through the glass.
>
> **References:** `<cabin, seats, rear bench, door openings, controls>`.
>
> **Outputs:** `<run>/interior.blend` with collection `Interior`. `<run>/car.blend` and
> `<run>/car.glb` with `Exterior`, `Wheels` and `Interior`. Confirm that the supplied body
> and wheels are unchanged in both.

## Delivery contract

For the lead. Save this as the `contract` plan beside the assembled car, with this car's
door angles, steering lock, seat points and doors. The names match the briefs above.
[contract.md](../../../../engine/factory/sculpt/contract.md) explains each field and
check. Every pattern must match a mesh.

```json
{
  "source": "car.blend",
  "checks": {
    "contract": {
      "body": "Body.*", "glass": "Glass.*",
      "cabin_trim": ["Trim.*", "Interior.Headliner"],
      "steering": "Cabin.Steering.*",
      "pedals": ["Cabin.Pedal.Accelerator.*", "Cabin.Pedal.Brake.*"],
      "seats_m": [[0.2, 0.36, 1.1], [0.2, -0.36, 1.1]],
      "doors": [
        {"parts": ["Door_FL.*", "Cabin.Door.L.*"], "hinge": "Door_FL",
         "axis": [0,0,1], "degrees": [0,-65], "samples": 27, "clearance_m": 0.002},
        {"parts": ["Door_FR.*", "Cabin.Door.R.*"], "hinge": "Door_FR",
         "axis": [0,0,1], "degrees": [0,65], "samples": 27, "clearance_m": 0.002}
      ],
      "wheels": {
        "FL": {"parts": "Wheel_FL.*", "hub": "Wheel_FL", "arch": "Arch_FL",
               "axis": [0,0,1], "degrees": [-30,30], "samples": 13, "clearance_m": 0.005},
        "FR": {"parts": "Wheel_FR.*", "hub": "Wheel_FR", "arch": "Arch_FR",
               "axis": [0,0,1], "degrees": [-30,30], "samples": 13, "clearance_m": 0.005},
        "RL": {"parts": "Wheel_RL.*", "hub": "Wheel_RL", "arch": "Arch_RL",
               "axis": [0,1,0], "degrees": [0,360], "samples": 25, "clearance_m": 0.005},
        "RR": {"parts": "Wheel_RR.*", "hub": "Wheel_RR", "arch": "Arch_RR",
               "axis": [0,1,0], "degrees": [0,360], "samples": 25, "clearance_m": 0.005}
      }
    }
  }
}
```

## Repair

For fit and delivery faults only: a door that collides, a missing name, a failed check,
a leak into the cabin. A fault in shape, proportion or lamps is never patched (owner,
December 20, 2026). [Build the exterior again](../SKILL.md#the-shape-look) instead.
Launch in a new session. Give it nothing from the build session.

> Fix these faults in the `<part>` and nothing else: `<numbered list, each with the part name,
> what is measured, the frame that shows it and the check that must pass>`.
>
> **Start from:** `<run>/<part>.blend` (`<hash>`, frozen) and the rebuild scripts in
> `<run>/<part>/`. Keep the frozen file unchanged and keep the scripts able to rebuild your result.
>
> **Outputs:** `<run>/<part>-r<n>.blend` and `<run>/<part>-r<n>.glb`, with renders of each fault
> before and after.
