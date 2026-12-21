# The Valor build

December 19 and 20, 2026. GPT-6.3 Astra built the Valor Duelist from scratch at five
effort settings. Each build used three artists. The owner judged the persistent result
good enough for any game. These are single runs, so they show what worked once and
cannot say which change made the difference.

## What was done

1. The earlier Hoshi build used one artist for the whole car, with project skills
   loaded. For Valor the owner asked for separate exterior and interior passes, no
   modeling skill and consistent references with our own badges. Wheels became a
   parallel part so they could later form a library.
2. Two owner photos anchored one four-view sheet. The owner rejected its badge
   placement, so the sheet was redone before the other views. The pack held the sheet,
   its four crops, a top view, three studio views, a cabin view, a close-up sheet, the
   emblem and a dimensions file.
3. Two launches were stopped. Artists were still finding vehicle skills, then they
   were sharing a checkout. The final launch used separate worktrees from a local
   commit with every project skill and AGENTS.md removed.
4. Exterior and wheels started together from the same coordinates. The cabin artist
   started once the exterior was finished, with both parts read-only, and merged the car.
5. The briefs were specific about parts, dimensions, branding, files and what to leave
   out. They asked for the closest match possible, set no triangle limit and did not say
   how to model anything.
6. The lead rendered every finished build with one studio setup and reflection strips.

## Time and effort

Exterior and wheels overlap, so the total is the exterior plus the cabin and merge.

| Effort | Exterior | Wheels | Cabin and merge | Total | Estimated API cost |
| --- | ---: | ---: | ---: | ---: | ---: |
| Low | 6m 28s | 4m 52s | 3m 45s | 10m 13s | $2 |
| Medium | 8m 34s | 5m 34s | 5m 44s | 14m 18s | $3 |
| High | 15m 09s | 12m 17s | 12m 23s | 27m 32s | $9 |
| Xhigh | 20m 28s | 18m 14s | 17m 03s | 37m 31s | $14 |
| Persistent | 73m 00s | 36m 16s | 82m 57s | 2h 35m 57s | $58 to $61 |

Costs come from session token counts and leave out references, coordination, stopped
launches and rendering. High was already close from a normal driving view.

## What the owner preferred

The owner compared the renders part by part on December 20, 2026.

| Part | Best setting | Owner's note |
| --- | --- | --- |
| Body shape, headlights, windshield, windows | Xhigh | |
| Side mirrors | Persistent | |
| Rear | Persistent | A close call |
| Cabin | Persistent | No contest |
| Wheels | Xhigh | Amazing and polished, especially the badge. Medium is good, high is great, and persistent looks like a refined version of those two |

The lead then compared the two areas where xhigh lost. The persistent mirrors had a
slimmer stalk that blended into the housing and a smaller foot. The persistent rear had
a shaped crease under the lamps, and exhaust tips set into the lower trim. The exterior
brief asked for that care until December 20. The owner did not give these as the reasons.

## What the persistent handoffs got right

- The exterior artist measured the inside of the finished shell and saved it with the
  inner glass edges. Nobody had asked for either file. The cabin cleared the body with
  a smallest gap of 3.43 mm and no intersections.
- The wheel artist found the exterior draft in the shared run folder and tested the
  tires in its arches.
- Each artist reopened the saved file and reimported the GLB. That caught fabric that
  became too bright after export.

## What went wrong, and what this workflow adds

| Found on Hoshi or Valor | Added here |
| --- | --- |
| Views disagreed about the exhaust and grille badges | Resolve and record the design before launch |
| Artists rebuilt lettering by hand | Supply lettering artwork |
| Cameras were fitted late and moved the windshield and hood scoop | Fit cameras before detailing |
| Both wheel artists judged the wheels alone for too long | Share an early draft shell |
| Exhausts showed through the cabin floor after a clean export | Check the empty cabin and underside before the cabin starts |
| The body had no door hinges. Cabin door trim later hit fixed parts during the first 20° of opening | Exterior owns the hinges. Sweep doors and trim together |
| The wheel brief asked for lettering on the brakes | Leave brakes plain, as the owner asked afterwards |
| Late Hoshi cabin changes existed only in preview renders | Accept saved files, never previews |
| A comparison script dropped ten real parts with “floor” in their names | Exclude studio objects by collection |

## What the later cars showed

December 20, 2026. Five cars followed, on exterior briefs that had grown with every
addition in the table above. The owner found their exteriors further from their
references than Valor's, after more rounds of fixes. The exterior brief has gone back to
the prompt he wrote for Valor. The camera, early-draft, mirror and rear lines are no
longer in it, and hinges, names and checks moved to a fit-out session that starts once the
shape is accepted. The workflow has [the comparison](../SKILL.md#the-shape-look).

## What the Marconi 3 handoff caught

Fixed seam strips crossed the door skins during the first 5° of opening. Including
the strips in the body check caught that. After the strips were recessed, each
door cleared the body and both doors could open together at equal angles.

A second check varied the two angles independently. The doors still touched
with the front door open just 0.75° to 3.5°. Moving the rear pivots cleared all
11,288 sampled combinations across both sides without changing the closed shape.
The check took about four seconds with the rear door geometry cached per angle.
