// #583: walking into a store's door on foot enters its modular room; walking past, standing, flying, the roof, a
// teleport-free stand and a neighbouring door do not. Checks the pure doorway rule `doorwayWalkIn` in delivery.ts.
//   node engine/test/doorway-walkin.mjs
import assert from 'node:assert/strict'
import { doorwayWalkIn, yawFacingOut } from '../page/delivery.ts'

// A storefront at the origin facing +x (onto the sidewalk), ground at 0 m.
const shop = { x: 0, z: 0, nx: 1, nz: 0, widthM: 6 }
const at = (x, z, vx, vz, extra = {}) => ({ x, z, feetY: 0, vx, vz, standY: 0, frontGroundY: 0, ...extra })

// Walking straight in at 1.4 m/s, a step from the glass: enters.
const e = doorwayWalkIn(shop, at(0.6, 0.2, -1.4, 0))
assert.ok(e, 'walking straight into the door enters')
assert.equal(e.nx, 1); assert.equal(e.nz, 0)

// Walking along the sidewalk past the shop, close to the glass: no.
assert.equal(doorwayWalkIn(shop, at(0.5, 0, 0, 1.4)), null, 'walking past does not enter')
// Glancing in at 60 degrees off the door's line: no.
assert.equal(doorwayWalkIn(shop, at(0.5, 0, -0.6, 1.3)), null, 'a glancing walk does not enter')
// Standing (or pressing a wall with no motion): no.
assert.equal(doorwayWalkIn(shop, at(0.4, 0, 0, 0)), null, 'standing at the door does not enter')
// Still far out on the sidewalk: no.
assert.equal(doorwayWalkIn(shop, at(2, 0, -1.4, 0)), null, 'two metres out is not the doorway')
// Beside the door, past the doorway's width: no.
assert.equal(doorwayWalkIn(shop, at(0.5, 2.5, -1.4, 0)), null, 'outside the doorway width does not enter')
// From behind (already past the facade plane, inside the building): no.
assert.equal(doorwayWalkIn(shop, at(-1, 0, -1.4, 0)), null, 'from behind the facade does not enter')
// Walking out of it: no.
assert.equal(doorwayWalkIn(shop, at(0.5, 0, 1.4, 0)), null, 'walking away does not enter')
// Driving speed: no.
assert.equal(doorwayWalkIn(shop, at(0.5, 0, -14, 0)), null, 'vehicle speed does not enter')
// In the air (jump, fly) over the threshold: no.
assert.equal(doorwayWalkIn(shop, at(0.5, 0, -1.4, 0, { feetY: 1.5 })), null, 'flying over the door does not enter')
// On the roof above the shop (standable there, but 9 m over its street): no.
assert.equal(doorwayWalkIn(shop, at(0.5, 0, -1.4, 0, { feetY: 9, standY: 9 })), null, 'the roof does not enter')
// Non-finite input (unloaded tiles): no, and no throw.
assert.equal(doorwayWalkIn(shop, at(0.5, 0, -1.4, 0, { standY: NaN })), null, 'unloaded ground does not enter')

// No mapped front: the beacon point is the door from any side, entered only heading into it.
const syn = { x: 10, z: 10, widthM: 9 }
const s1 = doorwayWalkIn(syn, at(10, 10.7, 0, -1.3))
assert.ok(s1, 'walking into a synthetic store point enters')
assert.ok(Math.abs(s1.nz - 1) < 1e-9 && Math.abs(s1.nx) < 1e-9, 'its normal is where the walker came from')
assert.equal(doorwayWalkIn(syn, at(10, 10.7, 1.3, 0)), null, 'crossing past a synthetic store does not enter')
assert.equal(doorwayWalkIn(syn, at(10, 12, 0, -1.3)), null, 'two metres off a synthetic store does not enter')
// A degenerate normal is treated as missing, not as a facade pointing nowhere.
assert.ok(doorwayWalkIn({ ...syn, nx: 0, nz: 0 }, at(10, 10.7, 0, -1.3)), 'a zero normal falls back to the point door')

// Two doors side by side: the one walked into scores squarer than the neighbour (delivery picks the least out+|lateral|).
const left = { x: 0, z: -2.2, nx: 1, nz: 0, widthM: 6 }
const right = { x: 0, z: 0, nx: 1, nz: 0, widthM: 6 }
const pa = at(0.5, -0.1, -1.4, 0)
const eL = doorwayWalkIn(left, pa), eR = doorwayWalkIn(right, pa)
assert.ok(eR, 'the door ahead enters')
const score = (x) => (x ? Math.abs(x.lateral) + Math.max(0, x.out) : Infinity)
assert.ok(score(eR) < score(eL), 'the door ahead wins over the neighbour')

// Leaving faces out of the door: forward is (sin yaw, -cos yaw).
for (const [nx, nz] of [[1, 0], [0, 1], [-1, 0], [0, -1], [Math.SQRT1_2, Math.SQRT1_2]]) {
  const y = yawFacingOut(nx, nz)
  assert.ok(Math.abs(Math.sin(y) - nx) < 1e-9 && Math.abs(-Math.cos(y) - nz) < 1e-9, `yaw faces out along (${nx}, ${nz})`)
}

console.log('doorway walk-in: 26 checks ok')
