# Artist briefs

Adapted from the briefs the Valor artists received, with the fixes listed in
[the Valor record](valor.md#what-went-wrong-and-what-this-workflow-adds). Replace every
`<...>` and delete lines that don't apply. Use absolute paths. Name required parts and
limits. Apart from ruling out 3D generators, leave the modeling method out. The four traps in the shared
section are delivery requirements, so keep them in every brief. Don't add other lessons, skills or earlier
artists' techniques.

## Shared section

Put this at the end of every brief, repairs included.

> **Frame and dimensions.** Read `<run>/refs/dimensions.md`. Metres, +X toward the nose,
> +Y vehicle left, +Z up, ground at Z = 0. Length `<m>`, body width `<m>`, width with
> mirrors `<m>`, height `<m>`. Hub centres: FL `<x, y, z>`, FR `<x, y, z>`, RL `<x, y, z>`,
> RR `<x, y, z>`. Tire `<diameter × width>`. Dimensions override images. Design choices
> already made: `<list>`. Report anything you had to infer.
>
> **Goal.** Match the shape, proportions, surfaces, materials and branding as closely as
> you can. Choose how to build it. There is no triangle limit. Model directly in Blender
> without a 3D generator.
>
> **Environment.** Blender `<version and path>`, rendering on `<GPU>`. Inspection
> tools: `<absolute path to engine/factory/sculpt/README.md>`. Before handoff run
> `<the checks and exact commands for this part>` and fix what they find. The lead
> reruns them.
>
> **Four traps that fail handoff.**
> 1. **Sheen.** Keep Principled `Sheen Weight` at 0. The GLB export can drop the
>    weight and bring cloth back much brighter. Use sheen only after you have
>    reimported the GLB and compared it under grazing light, and report it.
> 2. **Names.** Use these exact part, hinge and hub names, and keep rolling parts
>    separate from fixed ones: `<names from the delivery contract>`. The lead's
>    `contract` check fails when a selector matches nothing.
> 3. **Reflections.** Body panels must pass the numeric fairness check
>    (`<command from fairness.md>`). Clean Blender zebra stripes are not enough.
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

## Exterior

> Build the best and most accurate exterior you can for the car in these references.
>
> **Build:** body panels, glass, shutlines, lamps, grilles, mirrors, handles, trim, floor,
> bulkheads, wheelhouses, underside, `<car-specific parts>` and the exterior branding.
> Plain `<color>` paint with no livery.
>
> **Easy to underbuild:** give the mirrors and the rear as much care as the front. Match the
> mirror's housing, stalk and foot, and how they join the door. At the rear, match the
> surface changes below the lamps and how the lower trim and any exhausts fit the bumper.
>
> **Leave out:** wheels, tires, brakes and the cabin. Other artists build those. Leave
> clear wheel openings and a hollow cabin. Nothing under the floor may show inside.
>
> **Cameras:** fit cameras to the main reference views before detailing, and keep them for
> your comparisons.
>
> **Doors:** make each opening door a separate assembly with its hinge at `<position, or
> "design a plausible hinge and record it">`. It must open to `<degrees>` without hitting the body,
> seals or adjacent doors. Test unequal opening angles, including one door barely open.
>
> **References:** `<sheet, views, close-ups>`. **Branding:** `<artwork files and placement>`.
>
> **Early handoff:** once the proportions, wheel openings and glass are right, save
> `<run>/exterior/draft.blend`, then carry on. The wheel artist will test against it.
>
> **Outputs:** `<run>/exterior.blend` and `<run>/exterior.glb` with collection `Exterior`.
> `<run>/exterior/cabin-fit.json` with the measured inner surfaces of the roof, floor,
> sides and bulkheads. `<run>/exterior/glass-edges.json` with the inner edge of every pane.
> `<run>/exterior/hinges.json` with each door's parts, pivot, axis and opening angle.

## Wheels, tires and brakes

> Build the best and most accurate wheels, tires and brakes you can for the car in these
> references. They must fit this car and work as a reusable wheel set.
>
> **Build:** `<rim size and design>`, `<tire size>`, valves, lug nuts, center caps with
> `<artwork>`, front rotors `<size>` with `<caliper>`, rear rotors `<size>` with `<caliper>`.
> Bolt circle `<mm>`, offset `<mm>`. Keep brakes unbadged. Make center caps separate so
> another make can replace them.
>
> **Leave out:** the body and cabin.
>
> **Fit:** when `<run>/exterior/draft.blend` appears, test a copy of your wheels in its
> arches, combining `<steering degrees>` with `<suspension travel>`. Report problems with the
> body without changing it. Don't wait for the draft.
>
> **References:** `<wheel face, wheel depth, brakes, side view>`.
>
> **Outputs:** `<run>/wheels.blend` and `<run>/wheels.glb` with collection `Wheels` and
> roots `Wheel_FL`, `Wheel_FR`, `Wheel_RL`, `Wheel_RR`. Separate rolling parts from fixed
> brakes. `<run>/wheel_unit.glb` with one wheel and tire centred at the origin, outer face
> toward +Y. If front and rear sizes differ, save `wheel_unit_front.glb` and
> `wheel_unit_rear.glb` instead.

## Cabin and merge

Launch after the exterior passes Gate 1. Give the hashes of the approved files.

> Build the best and most accurate cabin you can for the car in these references, fitted
> inside the finished body. Then merge the complete car.
>
> **Read-only inputs:** `<run>/exterior.blend` (`<hash>`), `<run>/wheels.blend` (`<hash>`),
> `<run>/exterior/cabin-fit.json`, `<run>/exterior/glass-edges.json` and
> `<run>/exterior/hinges.json`. If the body or wheels need a change, report it.
>
> **Build:** dashboard, instruments, steering wheel on the `<left/right>`, console, pedals,
> front and rear seats, belts, door trim, pillars, headliner, floor, mirror, visors,
> `<car-specific parts>` and the cabin branding from `<artwork files and placement>`.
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

## Repair

Launch in a new session. Give it nothing from the build session.

> Fix these faults in the `<part>` and nothing else: `<numbered list, each with the part name,
> what is seen or measured, the reference or frame that shows it and the check that must pass>`.
>
> **Start from:** `<run>/<part>.blend` (`<hash>`, frozen) and the rebuild scripts in
> `<run>/<part>/`. Keep the frozen file unchanged and keep the scripts able to rebuild your result.
>
> **References:** `<only the views these faults need>`.
>
> **Outputs:** `<run>/<part>-r<n>.blend` and `<run>/<part>-r<n>.glb`, with renders of each fault
> before and after.
