// Weapons in the hands of the player's own figure (#2590), run by the keys over the real mover: every weapon of the wheel,
// standing, walking, running and turning, lowered and aimed, shot, reloaded. Measured on what is drawn: how deep any part
// of the weapon goes into the body, the arms into the body and the pack, where the palms are on it, where it points.
//   node kits/test/weapon-clearance.mjs                       (needs the built core)
//   node kits/test/weapon-clearance.mjs --table               prints weapon by gait, twice as closely, and fails nothing
//   node kits/test/weapon-clearance.mjs --only awp,ak47 --pictures <folder>    draws the worst moments, three sides each
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { file, player } from './motion/cast.mjs'
import { course } from './motion/course.mjs'
import { bodySolid, solidOf } from './motion/solid.mjs'
import { picture } from './motion/still.mjs'
import { sampleClipPose } from '../characters/character-anim.ts'
import { limbRigFor } from '../characters/character-ik.ts'
import { wearMotion } from '../characters/motion-match.ts'
import { parseMotionSet } from '../characters/motion-set.ts'
import { createWeaponAnimTracker } from '../../engine/page/people.ts'
import { ACTIVE_WEAPONS, WEAPON_MESHES, parseWeaponGlb } from '../../engine/page/weapon-mesh.ts'
import { weaponPose } from '../../engine/page/weapon-pose.ts'

const arg = (name) => { const i = process.argv.indexOf(name); return i < 0 ? null : process.argv[i + 1] ?? '' }
const only = arg('--only')?.split(','), gaits = arg('--gaits')?.split(';'), pictures = arg('--pictures'), table = process.argv.includes('--table') || !!pictures
const asset = wearMotion(player, parseMotionSet(file('sf/characters/player.mot')), sampleClipPose), body = bodySolid(asset), rig = limbRigFor(asset)
const DT = 1 / 60, cm = (cells) => cells * 10

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const norm = (a) => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l] }
/** A point of a held thing in the world, and back. */
const out = (h, p) => [0, 1, 2].map((k) => h[9 + k] + h[k] * p[0] + h[3 + k] * p[1] + h[6 + k] * p[2])
const into = (h, w) => { const d = [w[0] - h[9], w[1] - h[10], w[2] - h[11]]; return [0, 3, 6].map((o) => h[o] * d[0] + h[o + 1] * d[1] + h[o + 2] * d[2]) }

/** A model as points of its surface no more than `apart` cells apart, and as a solid. */
function thing(name, apart) {
  const glb = parseWeaponGlb(new Uint8Array(file(`sf/weapons/${name}.glb`))), corners = []
  for (const { vertices, indices } of glb.primitives) for (const i of indices) corners.push([vertices[i * 8], vertices[i * 8 + 1], vertices[i * 8 + 2]])
  const kept = new Map(), put = (p) => { const k = p.map((x) => Math.round(x / apart)).join(); if (!kept.has(k)) kept.set(k, p) }
  for (let t = 0; t < corners.length; t += 3) {
    const [a, b, c] = corners.slice(t, t + 3), n = Math.max(1, Math.ceil(Math.max(Math.hypot(...sub(a, b)), Math.hypot(...sub(b, c)), Math.hypot(...sub(a, c))) / apart))
    for (let i = 0; i <= n; i++) for (let j = 0; j <= n - i; j++) put([0, 1, 2].map((k) => (a[k] * (n - i - j) + b[k] * i + c[k] * j) / n))
  }
  return { name, corners, points: [...kept.values()], solid: solidOf((i) => corners[i], corners.length, 0.05, 0.05), muzzle: glb.muzzle ?? WEAPON_MESHES[name]?.muzzle }
}

/** Where a joint is at rest, in the mesh's own space. */
const restOf = (name) => body.rest(asset.jointNodes.indexOf(asset.nodes.findIndex((n) => n.name === 'mixamorig' + name)))
/** The skin of a palm: the vertices round the middle of a hand's inner side, as they are at rest. */
function palmOf(side) {
  const F = 12, V = asset.staticVertices, Side = side === 'right' ? 'Right' : 'Left', wrist = restOf(Side + 'Hand'), knuckle = restOf(Side + 'HandMiddle1'), thumb = restOf(Side + 'HandThumb1')
  const f = norm(sub(knuckle, wrist)), t = sub(thumb, wrist), k = side === 'right' ? -1 : 1, inner = norm([k * (f[1] * t[2] - f[2] * t[1]), k * (f[2] * t[0] - f[0] * t[2]), k * (f[0] * t[1] - f[1] * t[0])])
  const mid = [0, 1, 2].map((i) => wrist[i] + 0.65 * (knuckle[i] - wrist[i])), skin = []
  for (let v = 0; v < asset.vertexCount; v++) {
    const o = v * F, d = sub([V[o], V[o + 1], V[o + 2]], mid), along = dot(d, inner)
    if (body.lies[v] === side + ' hand' && dot([V[o + 3], V[o + 4], V[o + 5]], inner) > 0.7 && along > 0 && Math.hypot(...d) ** 2 - along ** 2 < (0.22 * body.unit) ** 2) skin.push(v)
  }
  assert.ok(skin.length > 8, `a ${side} palm has skin (${skin.length} vertices)`)
  return skin
}
const PALM = { left: palmOf('left'), right: palmOf('right') }
const ARMS = body.lies.flatMap((p, v) => v % 5 === 0 && /forearm|hand/.test(p ?? '') ? [[v, p.startsWith('left') ? 'left' : 'right']] : [])

const LONG = new Set(['ak47', 'awp', 'rocket', 'laser'])

/** What is done with a weapon: `keys`, `stick` and `turn` (radians a second) at a time, `up` whether it is raised, `look` how far up (radians), `shots` when. */
const jog = ['KeyW'], sprint = ['KeyW', 'ShiftLeft'], never = () => false, always = () => true
const DOES = {
  stand: { seconds: 5, keys: () => [], up: never },
  walk: { seconds: 5, keys: () => [], stick: () => [0, -0.45], up: never },
  jog: { seconds: 5, keys: () => jog, up: never },
  sprint: { seconds: 5, keys: () => sprint, up: never },
  turning: { seconds: 6, keys: (t) => [['KeyW'], ['KeyD'], ['KeyS'], ['KeyA'], ['KeyW', 'KeyD'], ['KeyS']][Math.floor(t)], up: never },
  'start, stop': { seconds: 6, keys: (t) => t % 2 < 1 ? [] : Math.floor(t / 2) % 2 ? sprint : jog, up: never },
  crouch: { seconds: 5, keys: (t) => t < 2.5 ? ['KeyC'] : ['KeyC', 'KeyW'], up: never },
  'aim, stand': { seconds: 4, keys: () => [], up: always, turn: (t) => t > 2 ? 1.5 : 0 },
  'aim, up and down': { seconds: 5, keys: () => [], up: always, look: (t) => 0.6 * Math.sin(t * 1.9) },
  'aim, walk': { seconds: 6, keys: (t) => [['KeyW'], ['KeyD'], ['KeyA'], ['KeyS'], ['KeyW', 'KeyD'], ['KeyW']][Math.floor(t)], up: always },
  'aim, crouch': { seconds: 5, keys: (t) => t < 2.5 ? ['KeyC'] : ['KeyC', 'KeyW'], up: always },
  shots: { seconds: 4, keys: (t) => t < 2 ? [] : jog, up: always, shots: [1.5, 1.65, 1.8, 2.5, 2.65, 3.4] },
  reload: { seconds: 4, keys: (t) => t < 2 ? [] : jog, up: () => false, reload: true },
  'raise, lower': { seconds: 6, keys: (t) => t < 3 ? [] : jog, up: (t) => t % 1.5 > 0.75 },
}

/** Runs one weapon through one of them; `see` gets every `every`th frame that is measured. */
function play(tool, what, see) {
  const d = DOES[what], c = course({ asset }), tracker = createWeaponAnimTracker()
  let held = 0, s = null, shot = -1, at = 0
  c.me.packed = true
  tracker.step({ tool, fireAge: Infinity, ads: false, dt: 0, hasSkinnedPlayer: true })
  for (let i = 0; i < d.seconds * 60; i++) {
    const t = i / 60, f = c.me.feet
    if (d.turn) c.pose.yaw += d.turn(t) * DT
    if (d.look) c.pose.pitch = d.look(t)
    for (const [k, when] of (d.shots ?? []).entries()) if (k > shot && t >= when) { shot = k; at = when }
    const fireAge = shot >= 0 ? t - at : Infinity, up = d.up(t), yaw = c.pose.yaw, pitch = c.pose.pitch
    // (As the page has it, combat-spells.ts `syncWeapon`: what the middle of the view is on, a long way off.)
    const way = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)], from = f?.at ?? [0, 0, 0], target = [0, 1, 2].map((k) => from[k] + (k === 1 ? 15 : 0) + way[k] * 240)
    const action = { tool, now: t, saberIgnited: tool === 'saber' && up, saberSwinging: false, saberSwingT: -1, saberSwingSide: 1, saberSwingTime: 0.2, saberRecoverTime: 0.2, laserFiring: false, lastFireTool: shot >= 0 ? tool : null, lastFireAge: fireAge, crouching: d.keys(t).includes('KeyC'), reloading: !!d.reload && t % 2 > 0.3 && t % 2 < 1.7, reloadProgress: Math.max(0, Math.min(1, (t % 2 - 0.3) / 1.4)) }
    const anim = tracker.step({ tool, fireAge, ads: up, dt: DT, hasSkinnedPlayer: true }).anim
    held += DT
    c.me.weapon = { ...weaponPose(action, from, f?.yaw ?? 0, way, target, held, up), shoulder: up, ads: up, anim: anim ?? undefined }
    s = c.step(d.keys(t), d.stick?.(t))
    // (Let it draw the weapon and settle.)
    if (t < 1.2) continue
    see({ ...s, t, up, target, way, frame: i, moment: d })
  }
}

const things = Object.fromEntries((only ?? ACTIVE_WEAPONS).map((w) => [w, thing(w, 0.09)])), pack = thing('jetpack', 0.09)
/** The pack's own frame hangs from the chest: its x, its z, its y turned over. */
const packFrame = (c) => [c[0], c[1], c[2], c[6], c[7], c[8], -c[3], -c[4], -c[5], c[9], c[10], c[11]]

const isBody = (p) => p === 'torso' || p === 'head' || p.endsWith('leg'), farArm = (p) => p === 'left forearm' || p === 'left upper arm', ownArm = (p) => p === 'right forearm' || p === 'right upper arm'
const EVERY = table ? 3 : 6
/** What one weapon does over one gait: the worst of each thing measured, and when. */
function measure(tool, what) {
  const w = things[tool], worst = {}, note = (key, much, t, where, frame) => { if (!(much <= (worst[key]?.much ?? -Infinity))) worst[key] = { much, t, where, frame } }
  let was = null
  play(tool, what, (s) => {
    // How far it turns from one frame to the next, carried: every frame, or a snap falls between two that are looked at.
    const now = s.up || s.hidden ? null : [-s.p.handR[3], -s.p.handR[4], -s.p.handR[5]]
    if (now && was) note('at a jump', Math.acos(Math.min(1, dot(now, was))) * 180 / Math.PI, s.t, '', null)
    was = now
    if (s.frame % EVERY || s.hidden) return
    const h = s.p.handR, inst = s.inst, chest = s.p.chest
    // (Told from the hips, so that nothing is lost to 32 bits at a place far from the world's corner.)
    body.pose(inst.currJoints, inst.outModel, s.anchor)
    const frame = Float64Array.from(h), snap = pictures ? { h: frame, J: inst.currJoints.slice(), m: inst.outModel.slice(), anchor: [...s.anchor], chest: Float64Array.from(chest) } : null
    for (const p of w.points) {
      const at = out(frame, p)
      const b = body.into(at, isBody)
      if (b.part) { note('body', b.deep, s.t, b.part, snap) }
      const a = body.into(at, farArm)
      if (a.part) note('far arm', a.deep, s.t, a.part, snap)
      const o = body.into(at, ownArm)
      if (o.part) note('own arm', o.deep, s.t, o.part, snap)
    }
    const packed = packFrame(chest)
    for (const [v, side] of ARMS) {
      const at = body.drawn(v), b = body.into(at, isBody)
      if (b.part) note('arm in body', b.deep, s.t, `${side} in ${b.part}`, snap)
      note('arm in pack', pack.solid.deep(...into(packed, at)), s.t, side, snap)
    }
    // How far the palm's skin is from the weapon: off it, or sunk in it.
    for (const side of LONG.has(tool) ? ['right', 'left'] : ['right']) {
      const skin = PALM[side].map((v) => into(frame, body.drawn(v))), off = skin.map((p) => -w.solid.deep(...p)).sort((a, b) => a - b), mid = off[off.length >> 1]
      const y = skin.reduce((a, p) => a + p[1], 0) / skin.length
      note(`${side} off`, mid === Infinity ? 99 : mid, s.t, (-y * 10).toFixed(0) + ' cm ahead of the grip', snap)
      note(`${side} sunk`, -mid, s.t, '', snap)
    }
    const barrel = [-frame[3], -frame[4], -frame[5]], sights = -frame[7]
    const m = inst.outModel, ahead = norm([-m[8], -m[9], -m[10]]), muzzle = out(frame, w.muzzle)
    if (s.up) note('off aim', Math.acos(Math.min(1, dot(barrel, norm(sub(s.target, muzzle))))) * 180 / Math.PI, s.t, '', snap)
    // What it would hit of its own bearer, up to 9 cells on from the muzzle.
    if (!s.up && tool !== 'saber') for (let far = 0.4; far < 9; far += 0.3) { const hit = body.into([0, 1, 2].map((k) => muzzle[k] + barrel[k] * far), isBody); if (hit.part && hit.deep > 0.3) { note('at itself', hit.deep, s.t, hit.part, snap); break } }
    note('not ahead', Math.acos(Math.max(-1, Math.min(1, dot(barrel, ahead)))) * 180 / Math.PI, s.t, '', snap)
    note('up', Math.asin(barrel[1]) * 180 / Math.PI, s.t, '', snap)
    note('down', -Math.asin(barrel[1]) * 180 / Math.PI, s.t, '', snap)
    note('rolled', Math.acos(Math.max(-1, Math.min(1, sights / Math.max(0.05, Math.hypot(frame[3], frame[5]))))) * 180 / Math.PI, s.t, '', snap)
  })
  return worst
}

/** How far the measure itself is out: the drawn skin should be no way into the body and no way off it. */
{
  const off = [], F = 12, V = asset.staticVertices, outer = body.lies.flatMap((p, v) => p && !/hand/.test(p) && v % 11 === 0 && Math.abs(body.solid.deep(V[v * F], V[v * F + 1], V[v * F + 2])) < 0.03 * body.unit ? [v] : [])
  play(Object.keys(things)[0], 'sprint', (s) => {
    if (s.frame % 20) return
    body.pose(s.inst.currJoints, s.inst.outModel, s.anchor)
    for (const v of outer) { const b = body.into(body.drawn(v), (p) => p === body.lies[v]); if (b.part) off.push(b.deep) }
  })
  off.sort((a, b) => a - b)
  const q = (f) => cm(off[Math.floor(f * (off.length - 1))]).toFixed(1)
  console.log(`the measure: skin of a sprinting body reads ${q(0.01)} to ${q(0.99)} cm deep (1st to 99th percentile of ${off.length} points, middle ${q(0.5)})`)
}

const rows = []
for (const tool of Object.keys(things)) for (const what of gaits ?? Object.keys(DOES)) rows.push({ tool, what, ...measure(tool, what) })
const tell = (w, d = 1, k = 10) => w ? `${(w.much * k).toFixed(d)}` : '-'
const deg = (w) => w ? w.much.toFixed(0) : '-'
if (table) {
  console.log('| weapon | doing | into the body, cm | into the other arm | into its own arm | arm into the body | arm into the pack | right palm off / sunk | left palm off / sunk | off the aim | from ahead / up / down / rolled, degrees |')
  console.log('|---|---|---|---|---|---|---|---|---|---|---|')
  const cell = (w) => !w || w.much <= 0 ? '0' : `${cm(w.much).toFixed(1)} (${w.where}, ${w.t.toFixed(2)} s)`
  for (const r of rows) console.log(`| ${r.tool} | ${r.what} | ${cell(r.body)} | ${cell(r['far arm'])} | ${cell(r['own arm'])} | ${cell(r['arm in body'])} | ${cell(r['arm in pack'])} | ${tell(r['right off'])} / ${tell(r['right sunk'])} | ${r['left off'] ? `${tell(r['left off'])} / ${tell(r['left sunk'])} (${r['left off'].where})` : '-'} | ${deg(r['off aim'])} | ${deg(r['not ahead'])} / ${deg(r.up)} / ${deg(r.down)} / ${deg(r.rolled)} |`)
}
if (pictures) {
  mkdirSync(pictures, { recursive: true })
  const tag = arg('--tag') ?? 'now'
  for (const tool of Object.keys(things)) {
    // One picture of a weapon for each way it is held, at the moment that is worst, and one more for the worst grip.
    for (const what of gaits ?? Object.keys(DOES)) {
      const r = rows.find((x) => x.tool === tool && x.what === what), worst = [r.body, r['far arm'], r['arm in body']].filter(Boolean).sort((a, b) => b.much - a.much)[0]
      if (!worst?.frame) continue
      writeFileSync(join(pictures, `${tool}-${what.replace(/\W+/g, '-')}-${tag}.png`), picture(asset, body, worst.frame, things[tool], [0, 0.25, 0.75, 0.5].map((x) => x * Math.PI * 2)))
    }
  }
}

/**
 * What a person looking at it would let pass. Cloth gives a centimetre and the measure is out by up to one half, so a
 * weapon may be 1.5 cm in the body, and an arm 2 in it (or in the pack). A palm is on the weapon if it is no more than
 * 2 cm off it or in it. How far it is in the arm that holds it is only told: a stock lies along a sleeve.
 */
const MOST = { body: 1.5, 'far arm': 2, 'arm in body': 2, 'arm in pack': 1.5, 'right off': 2, 'left off': 2, 'right sunk': 2, 'left sunk': 2 }
/** Carried (degrees): from straight ahead, over level, under it. Aimed: off what is aimed at, once it is up. */
const POINTS = { 'not ahead': 80, up: 20, down: 75 }, AIMS = 2
/** How far it may turn from one frame to the next while it is carried, in degrees: past that it is seen to snap. */
const JUMP = 16
/** What is known to be worse, and why: nothing else may be. */
const KNOWN = { 'rocket|aim, up and down|arm in body': [3.5, 'the head leans into the sight as the other arm goes up across the face'] }
let checked = 0
const wrong = []
for (const r of rows) {
  const hold = (key, much, most) => { checked++; if (much > most) wrong.push(`${r.tool}, ${r.what}: ${key} ${much.toFixed(1)} (at most ${most}), ${r[key].where} at ${r[key].t.toFixed(2)} s`) }
  for (const [key, most] of Object.entries(MOST)) if (r[key]) hold(key, cm(r[key].much), KNOWN[`${r.tool}|${r.what}|${key}`]?.[0] ?? most)
  // (A hilt with no blade lit points at nothing, and a lit one is held on guard.)
  if (r.tool === 'saber') continue
  if (r['off aim'] && r.what !== 'raise, lower') hold('off aim', r['off aim'].much, AIMS)
  if (r['at a jump'] && r.what !== 'raise, lower') hold('at a jump', r['at a jump'].much, JUMP)
  if (!r['off aim']) { for (const [key, most] of Object.entries(POINTS)) hold(key, r[key].much, most); hold('at itself', cm(r['at itself']?.much ?? 0), 0) }
}
for (const w of wrong) console.log('  FAIL  ' + w)
console.log(`weapon-clearance: ${checked - wrong.length} of ${checked} measures within bounds, ${rows.length} runs of ${Object.keys(things).length} weapons`)
if (!table) assert.equal(wrong.length, 0, 'a weapon goes through its bearer, is off the hand, or points where it should not')
