// Unit tests for the 3-plane SF-isms tow-banner fleet: message pool, zero-duplicate rotation on sign flip,
// cloth sizing, quaternion orientation, 3D flight trail, and Pivot / Hill climbing / Skyscraper near-miss maneuvers.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  BANNER_MESSAGES,
  clothFacingCos,
  clothLengthScale,
  FlightTrail,
  FlipWatcher,
  maneuverForText,
  MessageDeck,
  pickSkyscraper,
  planeQuat,
  planNearMiss,
  planPivot,
  sampleClimb,
  sampleNearMiss,
  samplePivot,
  SKYSCRAPERS,
} from '../page/banner-fleet.ts'
import { wrong } from '../sf/boards.mjs'

const here = new URL('..', import.meta.url).pathname

// Deterministic PRNG (Mulberry32) so tests are 100% reproducible.
function makeRng(seed = 0x5f150001) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// 1. Exact 20 SF-ism messages and boards.json fleet config
const EXPECTED = [
  'P(doom)',
  'Claude-pilled',
  'Help, my pilot is a clanker',
  'Founder mode',
  'Feel the AGI',
  'GPU-poor',
  'Goblin mode',
  'How much have you raised?',
  'Peptides',
  'Pivot',
  'SF is cooked',
  'Tokenmaxxing',
  "What's your moat?",
  'What are you building?',
  'Reaching PMF',
  'Locked in',
  'Hill climbing',
  'Demon time 😈',
  'Directionally very bad',
  'Claude just killed your startup',
]
assert.deepEqual([...BANNER_MESSAGES], EXPECTED, 'all 20 SF-isms match verbatim')
assert.equal(new Set(BANNER_MESSAGES).size, 20, 'all 20 SF-isms are unique')

const boardsFile = JSON.parse(readFileSync(join(here, 'sf', 'boards.json'), 'utf8'))
assert.deepEqual(wrong(boardsFile), [], 'sf/boards.json validates cleanly')
assert.notEqual(boardsFile.banner.content.text, 'zahynailo.dev', 'zahynailo.dev replaced on primary banner')
assert.equal(boardsFile.banners?.length, 2, 'boards.json configures 2 extra planes (3 total)')
assert.equal(new Set(['banner', ...boardsFile.banners.map((b) => b.id)]).size, 3, 'all 3 plane ids are unique')

// 2. Maneuver mapping & dynamic cloth sizing
assert.equal(maneuverForText('Pivot'), 'pivot')
assert.equal(maneuverForText('Hill climbing'), 'climb')
assert.equal(maneuverForText('Directionally very bad'), 'near-miss')
for (const msg of BANNER_MESSAGES) {
  if (!['Pivot', 'Hill climbing', 'Directionally very bad'].includes(msg)) {
    assert.equal(maneuverForText(msg), null, `"${msg}" has no special flight maneuver yet`)
  }
}
assert.equal(clothLengthScale('NEW POST', false), 1, 'short text keeps 1.0x length')
assert.equal(clothLengthScale('Founder mode', false), 1, '12-char text keeps 1.0x length')
assert.ok(clothLengthScale('Claude just killed your startup', false) > 1.4, 'long text widens cloth on desktop')
assert.ok(clothLengthScale('Claude just killed your startup', true) > 1.25 && clothLengthScale('Claude just killed your startup', true) < 1.4, 'long text widens modestly on phone')

// 3. Zero-duplicate message coordination across 3 planes over 5,000 simulated flips + overrides
{
  const rng = makeRng(42)
  const deck = new MessageDeck(BANNER_MESSAGES, rng)
  const active = deck.deal(3)
  assert.equal(new Set(active).size, 3, 'initial 3 messages are strictly distinct')
  assert.equal(maneuverForText(active[0]), null, 'plane 0 starts on a non-maneuver SF-ism')
  assert.notEqual(maneuverForText(active[1]), null, 'plane 1 starts with an interactive maneuver SF-ism')

  const seen = new Set(active)
  for (let step = 0; step < 5000; step++) {
    const p = step % 3
    const prev = active[p]
    const used = new Set(active)
    const next = deck.pick(used)
    assert.notEqual(next, prev, `plane ${p} never repeats its own previous message`)
    for (let other = 0; other < 3; other++) {
      if (other !== p) assert.notEqual(next, active[other], `plane ${p} never collides with plane ${other}`)
    }
    active[p] = next
    seen.add(next)
    assert.equal(new Set(active).size, 3, `all 3 planes stay strictly unique at step ${step}`)
  }
  assert.equal(seen.size, BANNER_MESSAGES.length, 'all 20 SF-isms appear across the fleet')
}

// 4. Sign-flip edge-on detector
{
  const watcher = new FlipWatcher(0.2, 3500)
  // Broadside on side +1
  assert.equal(watcher.update(0.85, 0, true), false)
  assert.equal(watcher.update(0.5, 1000, true), false)
  // Crosses edge-on to side -1 at t = 4000 ms -> triggers!
  assert.equal(watcher.update(-0.02, 4000, true), true, 'flips cleanly on edge-on zero crossing')
  // Immediate jitter back across 0 within cooldown -> must NOT double-trigger!
  assert.equal(watcher.update(0.05, 4200, true), false, 'ignores jitter within cooldown')
  // Held or overridden -> never triggers even when crossing broadly
  assert.equal(watcher.update(0.9, 10000, false), false)
  assert.equal(watcher.update(-0.9, 15000, false), false)
  // Re-enabled broadside on -1, then crosses cleanly to +1 after cooldown -> triggers!
  assert.equal(watcher.update(-0.7, 16000, true), false)
  assert.equal(watcher.update(0.03, 20000, true), true, 'flips cleanly on opposite edge-on turn')
  // Force-flip during Pivot U-turn after brief exposure
  assert.equal(watcher.update(0.3, 20500, true), false)
  assert.equal(watcher.update(-0.04, 21200, true, true), true, 'forceFlip fires during Pivot turn')

  // clothFacingCos sign matches cross(hu, hv) . (clothAt - eye)
  const cosFront = clothFacingCos([100, 50, 0], [0, 0, 10], [0, 50, 0])
  const cosBack = clothFacingCos([100, 50, 0], [0, 0, -10], [0, 50, 0])
  assert.ok(cosFront < -0.99 && cosBack > 0.99, 'clothFacingCos flips cleanly with cloth direction')
  const cosEdge = clothFacingCos([100, 50, 0], [10, 0, 0], [0, 50, 0])
  assert.ok(Math.abs(cosEdge) < 1e-6, 'clothFacingCos is 0 when edge-on to camera')
}

// 5. Plane quaternion orientation (yaw around +Y, nose-up pitch around +Z, right-wing-down bank around +X)
{
  const rotateVec = (q, v) => {
    const [x, y, z, w] = q
    const m00 = 1 - 2 * (y * y + z * z), m10 = 2 * (x * y + z * w), m20 = 2 * (x * z - y * w)
    const m01 = 2 * (x * y - z * w), m11 = 1 - 2 * (x * x + z * z), m21 = 2 * (y * z + x * w)
    const m02 = 2 * (x * z + y * w), m12 = 2 * (y * z - x * w), m22 = 1 - 2 * (x * x + y * y)
    return [
      m00 * v[0] + m01 * v[1] + m02 * v[2],
      m10 * v[0] + m11 * v[1] + m12 * v[2],
      m20 * v[0] + m21 * v[1] + m22 * v[2],
    ]
  }
  // Pure pitch +30 deg: nose (+X) tilts UP (+Y), right wing (+Z) unchanged
  const qPitch = planeQuat(0, Math.PI / 6, 0)
  const noseUp = rotateVec(qPitch, [1, 0, 0])
  assert.ok(Math.abs(noseUp[0] - Math.cos(Math.PI / 6)) < 1e-6 && Math.abs(noseUp[1] - 0.5) < 1e-6 && Math.abs(noseUp[2]) < 1e-6, 'positive pitch tilts nose up')
  // Pure bank +45 deg: top (+Y) tilts toward right wing (+Z)
  const qBank = planeQuat(0, 0, Math.PI / 4)
  const topTilted = rotateVec(qBank, [0, 1, 0])
  assert.ok(Math.abs(topTilted[1] - Math.SQRT1_2) < 1e-6 && Math.abs(topTilted[2] - Math.SQRT1_2) < 1e-6, 'positive bank dips right wing')
  // Combined yaw + pitch + bank stays unit length
  const qAll = planeQuat(1.23, 0.42, -0.78)
  const norm = Math.hypot(...qAll)
  assert.ok(Math.abs(norm - 1) < 1e-6, 'planeQuat is unit length')
}

// 6. Pivot, Hill climbing, Skyscraper near-miss, and 3D FlightTrail
{
  // Pivot
  const piv = planPivot([549000, 4850, 672000], [1, 0, 0], [548500, 4850, 672100], [-1, 0, 0], 500, 800)
  const pStart = samplePivot(piv, 0), pMid = samplePivot(piv, 0.5), pEnd = samplePivot(piv, 1)
  assert.ok(Math.hypot(pStart.pos[0] - 549000, pStart.pos[2] - 672000) < 1e-3, 'pivot starts at p0')
  assert.ok(Math.hypot(pEnd.pos[0] - 548500, pEnd.pos[2] - 672100) < 1e-3, 'pivot ends at p1')
  assert.ok(Math.abs(pMid.pos[2] - 672050) > 200, 'pivot sweeps laterally through a curved U-turn')
  assert.ok(Math.abs(pMid.extraBank) > 0.8, 'pivot banks sharply mid-turn')

  // Hill climbing
  const c0 = sampleClimb(0, 2000, 8.5), cUp = sampleClimb(0.2, 2000, 8.5), cPeak = sampleClimb(0.5, 2000, 8.5), cDown = sampleClimb(0.8, 2000, 8.5), cEnd = sampleClimb(1, 2000, 8.5)
  assert.equal(c0.offsetY, 0)
  assert.ok(cUp.velY > 0, 'climbing upward velocity is positive')
  assert.equal(cPeak.offsetY, 2000, 'reaches full climb altitude')
  assert.ok(cDown.velY < 0, 'descending velocity is negative')
  assert.equal(cEnd.offsetY, 0, 'returns cleanly to cruise altitude')

  // Skyscraper near-miss for all 3 planes & all 3 towers
  const parkEye = [516466.6, 859.8, 664022.6]
  const starts = [
    [549457, 4850, 672248],
    [546400, 6250, 679400],
    [539400, 4450, 687600],
  ]
  for (const start of starts) {
    const chosen = pickSkyscraper(start)
    assert.ok(SKYSCRAPERS.includes(chosen))
    for (const tower of SKYSCRAPERS) {
      const rejoin = [start[0] - 200, start[1], start[2] + 300]
      const plan = planNearMiss(start, [0, 0, 1], rejoin, [0, 0, 1], parkEye, tower)
      let minDistXZ = Infinity, minScale = 1, maxBank = 0
      for (let i = 0; i <= 200; i++) {
        const s = sampleNearMiss(plan, i / 200, parkEye)
        assert.ok(s.pos.every(Number.isFinite) && s.vel.every(Number.isFinite), 'near-miss sample is finite')
        const dXZ = Math.hypot(s.pos[0] - tower.x, s.pos[2] - tower.z)
        if (s.pos[1] < tower.topY + 220) {
          assert.ok(dXZ >= tower.safeR - 1e-3, `never penetrates ${tower.name} safe radius (${dXZ.toFixed(1)} < ${tower.safeR})`)
        }
        if (dXZ < minDistXZ) minDistXZ = dXZ
        if (s.scale < minScale) minScale = s.scale
        if (Math.abs(s.extraBank) > maxBank) maxBank = Math.abs(s.extraBank)
      }
      assert.ok(minDistXZ < tower.safeR + 250, `gets thrillingly close to ${tower.name} (${minDistXZ.toFixed(0)} vs safeR ${tower.safeR})`)
      assert.ok(minScale < 0.85, `scales proportionally while diving near ${tower.name} (minScale=${minScale.toFixed(2)})`)
      assert.ok(maxBank > 1.0, `executes dramatic knife-edge swerve past ${tower.name} (maxBank=${maxBank.toFixed(2)})`)
    }
  }

  // FlightTrail arc-length sampling
  const trail = new FlightTrail(64)
  trail.seed((d) => [1000 - d, 500, 200], 400, 40)
  for (let i = 1; i <= 20; i++) trail.push([1000 + i * 20, 500 + i * 10, 200])
  const behind0 = trail.back(0)
  const behind100 = trail.back(100)
  const segLen = Math.hypot(behind0[0] - behind100[0], behind0[1] - behind100[1], behind0[2] - behind100[2])
  assert.ok(Math.abs(segLen - 100) < 1e-3, `FlightTrail back(100) preserves exact 3D distance (${segLen})`)
  assert.ok(behind0[1] > behind100[1], 'FlightTrail preserves vertical climb angle for trailing banner')
}

console.log('banner-fleet: all assertions passed')
