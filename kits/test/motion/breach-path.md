# Which route crossed the wall?

Use `breachPath` on one continuous leg of solver feet in world cells. Freeze the material ID (0–15, air is 0) and solidity of each covered cell before firing. Return `null` or `undefined` for unknown cells. Include possible detours in the snapshot.

```ts
import { breachPath } from './breach-path.ts'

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
