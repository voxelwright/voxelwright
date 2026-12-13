// #583: walking into a store's door on foot enters its modular room; walking past, standing, flying, the roof, a
// teleport-free stand and a neighbouring door do not. Checks the pure doorway rule `doorwayWalkIn` in delivery.ts.
//   node games/voxels-world/test/doorway-walkin.mjs
import assert from 'node:assert/strict'
import { doorwayWalkIn, yawFacingOut } from '../places/sf/delivery.ts'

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

// A mixed wall can have room for a display, but not a seamless shop.
// The actual interaction, automatic entry and exit must use the fitted
// destination, even when the old directory point is outside cue range.
{
  const { createDeliveryEngine } = await import('../places/sf/delivery.ts')
  const pin = { n: 'Corner', c: 'cafe', t: '', s: 0, ...shop, w: 6 }
  const payload = { shops: [pin], styles: [] }
  const fit = { ...shop, doorX: 0, doorZ: 4.5, widthM: 2.9, sharedFront: true }
  const walk = (z, route = false, shift = false) => {
    let cue, act, entered, gps, gpsZ, tab, rejected = route, placement = fit, separate = !route
    const map = { setWaypoints(stops) { gps = stops.map(s => s.id); gpsZ = stops.map(s => s.z) } }
    const player = { x: 1.6, z, y: 0, yaw: 0, onFoot: true, driving: false }
    const engine = createDeliveryEngine({
      land: { ground_at: () => 0, feet_at: () => 0, world_kind: () => 4, top_at: () => 4 },
      alive: { things: [], riding: null, struck: [], telemetry: { kmh: 0 }, where: () => null },
      hud: { cue(_, at, cb) { cue = at(); act = cb; return { remove() {} } }, notice() {} },
      pieces: { add: () => ({ destroy() {} }) },
      phone: { setStatusChip() {} }, sound: () => null,
      interiors: { active: false, enter(args) { this.active = true; entered = args } },
      walkIn: { shopWindows: true, frame() {}, needsSeparateRoom: () => separate,
        isResurveying: id => id === 'blocked' && !placement && !separate,
        isDoorRejected: id => rejected && id === 'blocked', placementFor: id => rejected || id === 'unknown' ? undefined : placement },
      places: () => payload, player: () => player, engaged: () => true, map: () => route ? map : null, street: () => null, hour: () => 12,
    })
    if (route) {
      for (const [id, kind] of [['food', 'pickup'], ['goods', 'shop'], ['unknown', 'pickup']]) {
        const store = { ...pin, id: id === 'unknown' ? id : 'blocked' }
        engine.activeOrders.push({ id, store, status: 'accepted', dropoff: { x: 300, z: 0, curbVerified: true } })
        engine.routeStops.push({ id, orderId: id, kind, x: 0, z: 0 }, { id: id + '-drop', orderId: id, kind: 'dropoff', x: 300, z: 0 })
      }
      engine.subscribe(() => { tab = engine.routeStops.map(s => s.id) })
      engine.frame(0.05, 0)
      assert.deepEqual(engine.routeStops.map(s => s.id), ['food-drop', 'goods-drop', 'unknown', 'unknown-drop'],
        'a rejected entrance must leave the route without dropping unmeasured stops')
      assert.deepEqual(gps, engine.routeStops.map(s => s.id), 'the map must lose the same rejected stops')
      assert.deepEqual(tab, gps, 'the Route tab must refresh its indices after withdrawing a pickup')
      rejected = false
      engine.frame(0.05, 0.05)
      assert.deepEqual(tab, ['food', 'food-drop', 'goods', 'goods-drop', 'unknown', 'unknown-drop'],
        'the replacement survey restores a valid pickup before its dropoff')
      assert.deepEqual(gps, tab, 'GPS and Route agree after restoring pickups')
      assert.equal(engine.routeStops[0].z, fit.doorZ)
      engine.offers.push({ ...engine.activeOrders[0], id: 'next', chat: [], etaSeconds: 300 })
      assert.ok(engine.acceptOffer('next'))
      assert.equal(gpsZ.at(-2), fit.doorZ, 'an accepted pickup must use the known fit on its first map update')
      // A pending support check can hold the replacement survey across frames.
      // Sample both the live stops and the coordinates published to the map.
      const pickupPositions = () => [0, 2].flatMap(i => [engine.routeStops[i].z, gpsZ[i]])
      const pending = []
      placement = undefined
      for (let i = 2; i < 8; i++) {
        engine.frame(0.05, i * 0.05)
        pending.push(pickupPositions())
      }
      assert.deepEqual(pending, Array(6).fill(Array(4).fill(fit.doorZ)), 'a pending survey routed pickups back to the home')
      engine.cancelOrder('next')
      engine.offers.push({ ...engine.activeOrders[0], id: 'during', chat: [], etaSeconds: 300 })
      assert.ok(engine.acceptOffer('during'))
      assert.ok(!gps.includes('stop:pick:during') && gps.includes('stop:drop:during'), 'new orders must wait for the replacement survey')
      placement = { ...fit, doorZ: 6.25 }
      engine.frame(0.05, 0.4)
      assert.equal(gpsZ.at(-2), placement.doorZ, 'an order accepted during the survey must rejoin at the new door')
      assert.deepEqual(pickupPositions(), Array(4).fill(placement.doorZ), 'a replacement fit must move both pickups')
      placement = undefined
      separate = true
      engine.frame(0.05, 0.45)
      assert.deepEqual(pickupPositions(), Array(4).fill(pin.z), 'an approved separate room must restore the original pin')
      return
    }
    if (shift) {
      engine.frame(0.05, 0)
      placement = { ...fit, doorZ: z + 0.25 }
      engine.frame(0.05, 0.05)
      assert.equal(cue?.[2], placement.doorZ * 10, 'the entrance prompt stayed at the previous fit')
      act()
      assert.equal(entered?.place.z, placement.doorZ, 'the prompt opened the previous entrance')
      return
    }
    for (let i = 0; i < 12; i++) {
      player.x = 1.6 - i * 0.1
      engine.frame(0.05, 0.05 * i)
    }
    return { cue, entered }
  }
  const actual = walk(fit.doorZ)
  assert.equal(actual.cue?.[2], fit.doorZ * 10, 'the entrance prompt stayed at the home')
  assert.equal(actual.entered?.place.z, fit.doorZ, 'the shifted door did not open')
  assert.equal(actual.entered?.returnPose.z, fit.doorZ, 'leaving returns to a different door')
  assert.deepEqual(walk(0), { cue: undefined, entered: undefined }, 'walking to the home enters the shop')
  walk(20, true)
  walk(fit.doorZ, false, true)
  console.log('mixed frontage: 6 entry and 14 routing checks ok')
}
