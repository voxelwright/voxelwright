// The frame's local lights ask for the street's lit signs (#2504): the game's own light controller, run with no GPU over
// a sink that notes what it is told. What a sign's light is, engine/test/sign-light.mjs checks.
//
//   node games/voxels-world/test/sign-light-frame.mjs
import assert from 'node:assert/strict'

globalThis.location = { search: '?bay=1', href: 'http://localhost/?bay=1', hostname: 'localhost' }
const { ON } = await import('../../../engine/page/bay.ts')
const { signLight } = await import('../../../engine/page/sign-light.ts')
const { createLocalLights } = await import('../places/sf/main/local-lights.ts')
assert.ok(ON, 'the city is on, as it is in the game')

/** The spots of one frame at `dark` (1 is night) in a quality tier, `podium` with the car showroom up. */
const frame = ({ dark = 1, spec = { gi: true }, features = { fastShade: false, gi: true }, podium = false } = {}) => {
  const spots = []
  const sink = { dark: 0, quality: 'high', eyeX: 0, eyeY: 0, eyeZ: 0, clustered: null,
    beginFrame(v, _x, _y, _z, quality, lights) { this.quality = quality; this.dark = lights; [this.eyeX, this.eyeY, this.eyeZ] = v.eye },
    addSpot: (...a) => spots.push(a), addPoint() {}, addStreetLamps() {}, finishFrame() {}, clear() {} }
  const none = () => null
  createLocalLights({
    core: { world_kind: () => 0 }, pose: { x: 0, y: 50, z: 0 }, off: new Set(), started: 0, features: { lights() {} },
    march: { lights: dark, rain: 1, day: 1 - dark, localLights: sink },
    getActiveFeatures: () => features, getActiveSpec: () => spec, getPodiumActive: () => podium, getClusterLightsEnabled: () => false,
    getPlayHooks: none, getInteriorSys: none, getStreetLife: none, getFalling: none, getSmoke: none, getPillars: none,
  }).updateLocalLights({ eye: [0, 50, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }, 0)
  return spots.length
}

const without = frame()
const street = {}
signLight.show(street, [{ kind: 'fascia', at: [0, 60, 120], hu: [30, 0, 0], hv: [0, 3, 0], normal: [0, 0, -1],
  style: { bg: '#f3efe6', ink: '#222428', accent: '#b07d52', trim: '#000000', font: 'clean', glow: true } }])
assert.equal(frame(), without + 1, 'a lit sign near the eye is one light more at night')
assert.equal(frame({ spec: { gi: false } }), without + 1, 'on Med and on a phone too')
assert.equal(frame({ features: { fastShade: true, gi: false } }), without, 'not on Min')
assert.equal(frame({ dark: 0 }), without, 'not by day')
assert.equal(frame({ podium: true }), without, 'not in the showroom')
signLight.drop(street)
assert.equal(frame(), without, 'nor once the street has dropped it')
console.log('sign-light-frame: 7 checks passed')
