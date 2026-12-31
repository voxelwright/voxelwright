# Which route crossed the wall?

Use `breachPath` on one continuous leg of solver feet in world cells. Freeze the material ID (0–15, air is 0) and solidity of each covered cell before firing. Return `null` or `undefined` for unknown cells. Include possible detours in the snapshot.

```ts
import { breachBand, breachPath } from './breach-path.ts'

const before = (x: number, y: number, z: number) => snapshot.get(`${x},${y},${z}`)
const layers = [73, 74, 75]
const inward = breachPath(run, '+z', layers, before)
const outward = breachPath(back, '-z', layers.toReversed(), before)
const both = inward.outcome === 'panel' && outward.outcome === 'panel'
```

Supply every layer on the intended shot line in strict travel order along `+x`, `-x`, `+z` or `-z`. Invalid axes and empty, noninteger or misordered layer lists throw. Each layer records the fractional foot position at its centre plane and the cells sampled at +12 (torso) and +1 (feet, above floor contact).

- `panel` requires one forward crossing per layer and solid torso samples throughout.
- `doorway` means every torso sample was air, even with a sill at foot height.
- `partial` covers incomplete crossings, mixed air and solid along an edge or other non-solid torso samples.
- `uncrossed` means the leg never reached a centre plane.
- `ambiguous` flags touches, travel along a plane, wrong-way crossings or repeated crossings.
- `missing` flags absent or invalid positions or either missing probe. A known foot material never determines the route.

The path is linear between consecutive samples. Mark gaps explicitly with `null`. An omitted interval or a different solid wall at the same depth can mislead this test. Check speed, distance, contacts, body clearance and support separately. Two panel crossings can use different holes.

## When the wall steps with the street

A ray can hit layer 74 while the torso actually crosses glass at 73 going in and 75 coming out. Layer 74 alone then reads as air both ways. Freeze a contiguous band containing the full thickness and steps of that wall before the shot. Capture the same cells again after impact. Keep nearby furniture and other walls out of the band.

```ts
const enter = breachBand(run, '+z', [73, 74, 75], before, after)
const leave = breachBand(back, '-z', [75, 74, 73], before, after)
```

`cleared` requires a complete pass across the band with at least one originally solid torso cell and air across the sampled torso path afterwards. Inspect `removed` for the actual layer indices. `occupied` means a later torso sample still contains material, which can include debris that arrived after the player. The original and later foot samples can show an intact sill. Keep the same band and travel direction for both snapshots of each leg. A snapshot alone cannot establish when a cell changed or whether the whole body fitted.

## Bystanders behind a breach

[The bystander check](./breach-bystanders.ts) runs two idle walkers together on a rock floor. Their centres are 1.55 m beyond the back of a 30 cm wall and 1 m either side of its centreline. The ray passes 2 cm to the right of centre, so the lateral distances to the shot are 1.02 m and 0.98 m.

Both directions use rounded rocket hits on brick and wood. A separate struck-cell shot on each face tests 20 cm of wood backed by 10 cm of plaster. Each shot has a pressure-only replay that removes the initial fragments at birth and keeps the same shockwave.

After half a second to settle, both walkers must have footing at detonation. Over the next two seconds at 30 Hz, each must move 8–40 cm horizontally from its starting position at peak, with no loss of footing. Awake walkers report foot contact. Sleeping walkers must remain stationary with the floor in reach. The check counts reported debris contacts and rejects a reported hit that changes a walker's speed by 0.5 m/s or more. It does not sum weaker hits, and the solver can omit contacts in a busy step. These direct blasts cover neither projectile flight nor secondary explosions.
