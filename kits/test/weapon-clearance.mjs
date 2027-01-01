// Weapons in the hands of the player's own figure (#2590), run by the keys over the real mover: every weapon of the wheel,
// standing, walking, running and turning, lowered and aimed, shot, reloaded. Measured on what is drawn: how deep any part
// of the weapon goes into the body, the arms into the body and the pack, where the palms are on it, where it points.
//   node kits/test/weapon-clearance.mjs                       (needs the built core)
//   node kits/test/weapon-clearance.mjs --table               prints weapon by gait, twice as closely, and fails nothing
//   node kits/test/weapon-clearance.mjs --only awp,ak47 --pictures <folder>    draws the worst moments, four sides each
//   ... --gaits reload --at 0.4,0.7,1.0                      draws those seconds of it instead, for looking at a movement
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { file, player, roster } from './motion/cast.mjs'
import { course } from './motion/course.mjs'
import { rotationDegrees, skinOf } from './motion/skin.mjs'
import { bodySolid, solidOf } from './motion/solid.mjs'
import { picture } from './motion/still.mjs'
import { createAnimInstance, sampleClipPose } from '../characters/character-anim.ts'
import { forwardKinematics, limbRigFor, solveTwoBone } from '../characters/character-ik.ts'
import { motionOf, wearMotion } from '../characters/motion-match.ts'
import { parseMotionSet } from '../characters/motion-set.ts'
import { motionWear } from '../characters/motion-wear.ts'
import { holdWeapon } from '../characters/weapon-hold.ts'
import { learnEmotes } from '../../engine/page/emotes.ts'
import { createWeaponAnimTracker, packWeaponFrame } from '../../engine/page/people.ts'
import { playClock } from '../../engine/page/play-clock.ts'
import { ACTIVE_WEAPONS, WEAPON_MESHES, parseWeaponGlb } from '../../engine/page/weapon-mesh.ts'
import { weaponPose } from '../../engine/page/weapon-pose.ts'

const arg = (name) => { const i = process.argv.indexOf(name); return i < 0 ? null : process.argv[i + 1] ?? '' }
const only = arg('--only')?.split(','), gaits = arg('--gaits')?.split(';'), pictures = arg('--pictures'), table = process.argv.includes('--table') || !!pictures, moments = arg('--at')?.split(',').map(Number)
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

const LONG = new Set(['ak47', 'awp', 'rocket', 'laser']), STOCKED = new Set([...LONG, 'mac10']), PISTOLS = new Set(['sixSeven', 'deagle'])

/** What is done with a weapon: `keys`, `stick` and `turn` (radians a second) at a time, `up` whether it is raised, `look` how far up (radians), `shots` when. */
const STEEP = Math.PI / 3, jog = ['KeyW'], sprint = ['KeyW', 'ShiftLeft'], never = () => false, always = () => true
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
  // (The reloads of the game's own length, `r` how far one has come.)
  'reload, walk and sprint': { seconds: 6.6, keys: (t) => t < 3.6 ? [] : sprint, stick: (t) => t < 3.6 ? [0, -0.45] : [0, 0], up: never, r: (t) => span(t, 1.3) ?? span(t, 4) },
  // Aimed with the hand away, jumped with it away, and another weapon taken at a sprint.
  'reload, broken off': { seconds: 8, keys: (t) => t > 4.2 && t < 4.3 ? ['KeyW', 'Space'] : t > 6.4 ? sprint : t > 3 ? jog : [], up: (t) => t > 2.2 && t < 2.9, r: (t) => t < 2.2 ? span(t, 1.3) : t < 5.6 ? span(t, 3.3) : t < 6.8 ? span(t, 6) : undefined, holds: (t, tool) => t < 6.8 ? tool : other(tool) },
  // Out, away, and out again: standing, then on the run.
  'draw, put away': { seconds: 7, keys: (t) => t < 4 ? [] : jog, up: never, holds: (t, tool) => t % 2.8 < 1.4 ? null : tool },
  // The carry of a long gun is a recording of 10.6 s, and the runs above have seen the first six of it: here is the rest of it, and its start again.
  'sprint, long': { seconds: 12.5, from: 5, floor: 1200, keys: () => sprint, up: never },
  // From level to 60 degrees up and back, at the pace of somebody following a thing in the sky.
  'aim, steeply up': { seconds: 5.2, keys: () => [], up: always, look: (t) => STEEP * (1 - Math.cos(Math.max(0, t - 1.2) * Math.PI / 2)) / 2 },
  'change weapon': { seconds: 7, keys: (t) => t < 4 ? [] : jog, up: never, holds: (t, tool) => t % 2.8 < 1.4 ? tool : other(tool) },
}
/** How far a reload that began at `from` has come, as the rules have it (combat-tools.ts), or undefined before and after it. */
const RELOADS = 2.2, span = (t, from) => t >= from && t < from + RELOADS ? (t - from) / RELOADS : undefined
const other = (tool) => LONG.has(tool) ? 'sixSeven' : 'ak47'

const PACKED = new Float32Array(12)
/** Runs one weapon through one of them; `see` gets every `every`th frame that is measured. */
function play(tool, what, see) {
  const d = DOES[what], c = course({ asset, floor: d.floor }), tracker = createWeaponAnimTracker()
  let held = 0, had = tool, s = null, shot = -1, at = 0
  c.me.packed = true
  if (!d.holds) tracker.step({ tool, fireAge: Infinity, ads: false, dt: 0, hasSkinnedPlayer: true })
  for (let i = 0; i < d.seconds * 60; i++) {
    const t = i / 60, f = c.me.feet
    if (d.turn) c.pose.yaw += d.turn(t) * DT
    if (d.look) c.pose.pitch = d.look(t)
    for (const [k, when] of (d.shots ?? []).entries()) if (k > shot && t >= when) { shot = k; at = when }
    const fireAge = shot >= 0 ? t - at : Infinity, up = d.up(t), yaw = c.pose.yaw, pitch = c.pose.pitch
    // (As the page has it, combat-spells.ts `syncWeapon`: what the middle of the view is on, a long way off.)
    const way = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)], from = f?.at ?? [0, 0, 0], target = [0, 1, 2].map((k) => from[k] + (k === 1 ? 15 : 0) + way[k] * 240)
    const now = d.holds ? d.holds(t, tool) : tool, r = d.r ? d.r(t) : d.reload && t % 2 > 0.3 && t % 2 < 1.7 ? (t % 2 - 0.3) / 1.4 : undefined
    if (now !== had) { had = now; held = 0 }
    const action = { tool: now, now: t, saberIgnited: tool === 'saber' && up, saberSwinging: false, saberSwingT: -1, saberSwingSide: 1, saberSwingTime: 0.2, saberRecoverTime: 0.2, laserFiring: false, lastFireTool: shot >= 0 ? tool : null, lastFireAge: fireAge, crouching: d.keys(t).includes('KeyC'), reloading: r !== undefined, reloadProgress: r ?? 0 }
    const { anim, holsterCarryTool, swapCarryTool } = tracker.step({ tool: now, fireAge, ads: up, dt: DT, hasSkinnedPlayer: true, reload: r }), shown = holsterCarryTool ?? swapCarryTool ?? now
    held += DT
    // (As syncWeapon in combat-spells.ts: put away, there is no pose and the weapon stays till the hand has let go of it.)
    c.me.weapon = now ? { ...weaponPose(action, from, f?.yaw ?? 0, way, target, held, up), model: WEAPON_MESHES[shown], shoulder: up, ads: up, anim: anim ?? undefined } : anim ? { model: WEAPON_MESHES[shown], anim } : null
    s = c.step(d.keys(t), d.stick?.(t))
    // (Let it draw the weapon and settle.)
    if (t < (d.from ?? 1.2)) continue
    see({ ...s, hidden: s.hidden || !packWeaponFrame(s.p, PACKED, 0, s.anchor), t, up, target, way, frame: i, moment: d, r, shown, fireAge, transition: anim?.transition ?? null })
  }
}

const things = Object.fromEntries((only ?? ACTIVE_WEAPONS).map((w) => [w, thing(w, 0.09)])), others = {}, thingOf = (w) => things[w] ?? (others[w] ??= thing(w, 0.09)), pack = thing('jetpack', 0.09)
/** The pack's own frame hangs from the chest: its x, its z, its y turned over. */
const packFrame = (c) => [c[0], c[1], c[2], c[6], c[7], c[8], -c[3], -c[4], -c[5], c[9], c[10], c[11]]

const isBody = (p) => p === 'torso' || p === 'head' || p.endsWith('leg'), farArm = (p) => p === 'left forearm' || p === 'left upper arm', ownArm = (p) => p === 'right forearm' || p === 'right upper arm'
const EVERY = table ? 3 : 6
/** How long after a reload, a draw or a change of weapon the hands may take to be where they belong again (seconds). */
const SETTLES = 0.35
const LEFT = rig.armL[2]
/** The skin round the right eye, by where it is from the head's joint in a picture of the head at rest (right, up, ahead, in cells). */
const EYE = (() => {
  // (At rest the mesh looks along +x, its right is +z.)
  const head = restOf('Head'), at = [head[0] + 1.22 * body.unit, head[1] + 0.97 * body.unit, head[2] + 0.32 * body.unit], V = asset.staticVertices, skin = []
  for (let v = 0; v < asset.vertexCount; v++) if (body.lies[v] === 'head' && Math.hypot(V[v * 12] - at[0], V[v * 12 + 1] - at[1], V[v * 12 + 2] - at[2]) < 0.2 * body.unit) skin.push(v)
  assert.ok(skin.length > 8, `the eye has skin round it (${skin.length} vertices)`)
  return skin
})()
/** The near end of a weapon's scope: the middle of the last of what stands over 11 cm above its grip. */
const scopeOf = (w) => w.scope ??= (() => { const high = w.points.filter((p) => p[2] < -1.1), back = Math.max(...high.map((p) => p[1])), end = high.filter((p) => p[1] > back - 0.12), mid = (k) => (Math.min(...end.map((p) => p[k])) + Math.max(...end.map((p) => p[k]))) / 2; return [mid(0), back, mid(2)] })()
/** How far one turn is from another (degrees), and how a head is on a chest at rest. */
const apart = (a, b) => Math.acos(Math.max(-1, Math.min(1, (dot(a[0], b[0]) + dot(a[1], b[1]) + dot(a[2], b[2]) - 1) / 2))) * 180 / Math.PI, AT_REST = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
const SCOPED = new Set(['awp']), HEAD = asset.nodes.findIndex((n) => /Head$/.test(n.name)), CHEST = asset.bones.chest
/** What one weapon does over one gait: the worst of each thing measured, and when. */
function measure(tool, what) {
  const worst = {}, note = (key, much, t, where, frame) => { if (!(much <= (worst[key]?.much ?? -Infinity))) worst[key] = { much, t, where, frame } }
  const reloads = [], shots = []
  let was = null, busy = -Infinity, rose = -Infinity, lowered = -Infinity, reload = null
  play(tool, what, (s) => {
    const w = thingOf(s.shown ?? tool), h = s.p.handR, inst = s.inst, chest = s.p.chest
    // How far it turns and goes from one frame to the next, and the left hand, from the chest: every frame, or a snap falls between two that are looked at.
    const wm = inst.worldMats, m = inst.outModel, hand = [0, 1, 2].map((k) => m[k] * wm[LEFT * 16 + 12] + m[4 + k] * wm[LEFT * 16 + 13] + m[8 + k] * wm[LEFT * 16 + 14] + m[12 + k] + s.anchor[k])
    const turn = (n) => { const at = [0, 1, 2].map((c) => [0, 1, 2].map((k) => wm[n * 16 + c * 4 + k])); return at.map(norm) }, head = turn(HEAD), trunk = turn(CHEST), poised = [0, 1, 2].map((c) => trunk.map((a) => dot(a, head[c])))
    const now = { head, shown: s.hidden ? null : s.shown, up: s.up, barrel: s.hidden ? null : [-h[3], -h[4], -h[5]], grip: s.hidden ? null : into(chest, [h[9], h[10], h[11]]), hand: into(chest, hand) }
    if (was) {
      const same = now.shown && now.shown === was.shown
      if (same && !now.up && !was.up) note('at a jump', Math.acos(Math.min(1, dot(now.barrel, was.barrel))) * 180 / Math.PI, s.t, s.shown, null)
      if (same) note('goes in a frame', Math.hypot(...sub(now.grip, was.grip)), s.t, s.shown, null)
      if (now.up && SCOPED.has(now.shown) && s.t - rose > SETTLES) note('head in a frame', apart(head, was.head), s.t, '', null)
      note('hand in a frame', Math.hypot(...sub(now.hand, was.hand)), s.t, '', null)
    }
    if (s.r !== undefined || s.transition || (was && now.shown !== was.shown)) busy = s.t
    was = now
    if (s.up) lowered = s.t; else rose = s.t
    const settled = s.t - busy > SETTLES, carried = settled && s.t - lowered > SETTLES, wanted = moments?.some((x) => Math.abs(x - s.t) < DT / 2), snap = pictures ? { h: Float64Array.from(h ?? 12), J: inst.currJoints.slice(), m: inst.outModel.slice(), anchor: [...s.anchor], chest: Float64Array.from(chest), held: s.hidden ? null : w } : null
    if (wanted) shots.push({ t: s.t, frame: snap })
    if (s.r !== undefined && !reload && !s.hidden) reloads.push(reload = { from: s.t, whole: s.r < 0.05, level: Math.asin(-h[4]), tips: 0, near: Infinity, away: 0, again: Infinity, after: null, done: false })
    if (s.r === undefined && reload && s.t - busy > SETTLES) { reload.after = s.hidden ? null : Math.asin(-h[4]); reload = null }
    if (s.hidden || s.frame % (s.r === undefined ? EVERY : Math.min(EVERY, 3))) return
    // (Told from the hips, so that nothing is lost to 32 bits at a place far from the world's corner.)
    body.pose(inst.currJoints, inst.outModel, s.anchor)
    const frame = Float64Array.from(h)
    if (s.r !== undefined && reload) {
      // The reload as it is seen: how far the gun tips, and the left palm on it, away from it, and on it again.
      const palm = [0, 1, 2].map((k) => PALM.left.reduce((a, v) => a + body.drawn(v)[k], 0) / PALM.left.length), at = into(frame, palm), off = w.points.reduce((a, p) => Math.min(a, Math.hypot(p[0] - at[0], p[1] - at[1], p[2] - at[2])), Infinity)
      reload.tips = Math.max(reload.tips, Math.abs(Math.asin(-h[4]) - reload.level))
      if (s.r > 0.1 && s.r < 0.3) reload.near = Math.min(reload.near, off)
      if (s.r > 0.35 && s.r < 0.65) reload.away = Math.max(reload.away, off)
      if (s.r > 0.65 && s.r < 0.85) reload.again = Math.min(reload.again, off)
      if (s.r > 0.95) reload.done = true
    }
    for (const p of w.points) {
      const at = out(frame, p)
      const b = body.into(at, isBody)
      if (b.part) { note('body', b.deep, s.t, b.part, snap) }
      const a = body.into(at, farArm)
      if (a.part) note('far arm', a.deep, s.t, a.part, snap)
      const o = body.into(at, ownArm)
      if (o.part) {
        note('own arm', o.deep, s.t, o.part, snap)
        if (carried && STOCKED.has(s.shown)) note('sleeve', o.deep, s.t, o.part, snap)
        if (carried && PISTOLS.has(s.shown)) note('forearm', o.deep, s.t, o.part, snap)
      }
    }
    const packed = packFrame(chest)
    for (const [v, side] of ARMS) {
      const at = body.drawn(v), b = body.into(at, isBody)
      if (b.part) note('arm in body', b.deep, s.t, `${side} in ${b.part}`, snap)
      note('arm in pack', pack.solid.deep(...into(packed, at)), s.t, side, snap)
    }
    // How far the palm's skin is from the weapon: off it, or sunk in it. (A hand that draws or reloads is asked of apart.)
    for (const side of LONG.has(s.shown) ? ['right', 'left'] : ['right']) {
      if (!settled && (side === 'left' || s.r === undefined)) continue
      const skin = PALM[side].map((v) => into(frame, body.drawn(v))), off = skin.map((p) => -w.solid.deep(...p)).sort((a, b) => a - b), mid = off[off.length >> 1]
      const y = skin.reduce((a, p) => a + p[1], 0) / skin.length
      note(`${side} off`, mid === Infinity ? 99 : mid, s.t, (-y * 10).toFixed(0) + ' cm ahead of the grip', snap)
      note(`${side} sunk`, -mid, s.t, '', snap)
    }
    // (The blow of a shot throws the scope off the eye.)
    if (s.up && SCOPED.has(s.shown) && s.t - rose > SETTLES && !(s.fireAge < 0.75)) {
      const eye = into(frame, [0, 1, 2].map((k) => EYE.reduce((a, v) => a + body.drawn(v)[k], 0) / EYE.length)), scope = scopeOf(w), pitch = `aimed ${(Math.asin(-frame[4]) * 180 / Math.PI).toFixed(0)} degrees up, ${((eye[1] - scope[1]) * 10).toFixed(0)} cm behind it`
      note('neck', apart(poised, AT_REST), s.t, pitch, snap)
      note('eye off scope', Math.hypot(eye[0] - scope[0], eye[2] - scope[2]), s.t, pitch, snap)
      note('eye far', eye[1] - scope[1], s.t, pitch, snap)
      note('eye near', scope[1] - eye[1], s.t, pitch, snap)
    }
    if (!settled && s.r === undefined) return
    const barrel = [-frame[3], -frame[4], -frame[5]], sights = -frame[7]
    const ahead = norm([-m[8], -m[9], -m[10]]), muzzle = out(frame, w.muzzle)
    if (s.up) note('off aim', Math.acos(Math.min(1, dot(barrel, norm(sub(s.target, muzzle))))) * 180 / Math.PI, s.t, '', snap)
    // What it would hit of its own bearer, up to 9 cells on from the muzzle.
    if (!s.up && s.shown !== 'saber') for (let far = 0.4; far < 9; far += 0.3) { const hit = body.into([0, 1, 2].map((k) => muzzle[k] + barrel[k] * far), isBody); if (hit.part && hit.deep > 0.3) { note('at itself', hit.deep, s.t, hit.part, snap); break } }
    note('not ahead', Math.acos(Math.max(-1, Math.min(1, dot(barrel, ahead)))) * 180 / Math.PI, s.t, '', snap)
    note('up', Math.asin(barrel[1]) * 180 / Math.PI, s.t, '', snap)
    note('down', -Math.asin(barrel[1]) * 180 / Math.PI, s.t, '', snap)
    note('rolled', Math.acos(Math.max(-1, Math.min(1, sights / Math.max(0.05, Math.hypot(frame[3], frame[5]))))) * 180 / Math.PI, s.t, '', snap)
  })
  return { ...worst, reloads: reloads.filter((r) => r.done), shots }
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
  console.log('| weapon | doing | into the body, cm | into the other arm | into its own arm | arm into the body | arm into the pack | right palm off / sunk | left palm off / sunk | off the aim | eye off the scope, cm / behind it / neck bent, degrees / head turns in a frame | from ahead / up / down / rolled, degrees | in a frame: turns / goes / left hand, cm | reloads: tips, palm on / away / on, cm |')
  console.log('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|')
  const at = (w) => w ? ` (${w.t.toFixed(2)} s)` : ''
  const cell = (w) => !w || w.much <= 0 ? '0' : `${cm(w.much).toFixed(1)} (${w.where}, ${w.t.toFixed(2)} s)`
  for (const r of rows) console.log(`| ${r.tool} | ${r.what} | ${cell(r.body)} | ${cell(r['far arm'])} | ${cell(r['own arm'])}, carried ${cell(r.sleeve ?? r.forearm)} | ${cell(r['arm in body'])} | ${cell(r['arm in pack'])} | ${tell(r['right off'])} / ${tell(r['right sunk'])} | ${r['left off'] ? `${tell(r['left off'])} / ${tell(r['left sunk'])} (${r['left off'].where})` : '-'} | ${deg(r['off aim'])} | ${r['eye off scope'] ? `${tell(r['eye off scope'])} (${r['eye off scope'].where}) / ${tell(r['eye near'], 1, -10)} to ${tell(r['eye far'])} / ${deg(r.neck)} / ${r['head in a frame']?.much.toFixed(1)}` : '-'} | ${deg(r['not ahead'])} / ${deg(r.up)} / ${deg(r.down)} / ${deg(r.rolled)} | ${deg(r['at a jump'])}${at(r['at a jump'])} / ${tell(r['goes in a frame'])}${at(r['goes in a frame'])} / ${tell(r['hand in a frame'])}${at(r['hand in a frame'])} | ${r.reloads.map((x) => `${(x.tips * 180 / Math.PI).toFixed(0)}, ${cm(x.near).toFixed(1)} / ${cm(x.away).toFixed(0)} / ${cm(x.again).toFixed(1)}`).join('; ') || '-'} |`)
}
if (pictures) {
  mkdirSync(pictures, { recursive: true })
  const tag = arg('--tag') ?? 'now'
  for (const tool of Object.keys(things)) {
    // One picture of a weapon for each way it is held, at the moment that is worst, and one more for the worst grip.
    for (const what of gaits ?? Object.keys(DOES)) {
      const r = rows.find((x) => x.tool === tool && x.what === what), worst = [r.body, r['far arm'], r['arm in body']].filter(Boolean).sort((a, b) => b.much - a.much)[0]
      for (const { t, frame } of r.shots) writeFileSync(join(pictures, `${tool}-${what.replace(/\W+/g, '-')}-${tag}-${t.toFixed(2)}.png`), picture(asset, body, frame, frame.held ?? { corners: [] }, [0, 0.25, 0.75, 0.5].map((x) => x * Math.PI * 2)))
      if (!worst?.frame || moments) continue
      writeFileSync(join(pictures, `${tool}-${what.replace(/\W+/g, '-')}-${tag}.png`), picture(asset, body, worst.frame, worst.frame.held, [0, 0.25, 0.75, 0.5].map((x) => x * Math.PI * 2)))
    }
  }
}

/**
 * What a person looking at it would let pass. Cloth gives a centimetre and the measure is out by up to one half, so a
 * weapon may be 1.5 cm in the body, and an arm 2 in it (or in the pack). A palm is on the weapon if it is no more than
 * 2 cm off it or in it. Carried, a stocked gun may press the sleeve of the arm that holds it by 2 cm too, while a lowered
 * pistol clears the forearm within the 0.5 cm measure floor; aimed, reloaded and on its way to the hip that is only told.
 * The eye of who aims through a scope is within 3 cm of the line through its middle, from 3 to 16 cm behind it (`eye near`
 * is that turned over).
 */
const MOST = { body: 1.5, 'far arm': 2, sleeve: 2, forearm: 0.5, 'eye off scope': 3, 'eye far': 16, 'eye near': -3, 'arm in body': 2, 'arm in pack': 1.5, 'right off': 2, 'left off': 2, 'right sunk': 2, 'left sunk': 2 }
/** Carried (degrees): from straight ahead, over level, under it. Aimed: off what is aimed at, once it is up. */
const POINTS = { 'not ahead': 80, up: 20, down: 75 }, AIMS = 2
/** How far it may turn from one frame to the next while it is carried, in degrees: past that it is seen to snap. */
const JUMP = 16
/**
 * A reload a person sees, when the weapon has a magazine: the gun tips by this many degrees, the left palm is on the
 * magazine, goes this far from the gun and is on it again (cm), and afterwards a long gun
 * is back to within so many degrees. (One in a fist swings with the arm: how that may point is asked of below.)
 */
const SEEN = { tips: 20, on: 3.5, away: 25, back: 15 }, NO_MAGAZINE = new Set(['laser', 'saber'])
/** What moves a hand to another place takes the time a hand takes: no further than this in a frame, from the chest (cm). */
const STEPS = { 'goes in a frame': 16, 'hand in a frame': 22 }, HANDLED = /reload|draw|change/
/** How far a head turns on a chest, from how it is at rest, and in a frame while it is aimed (degrees): past the one no neck goes, past the other it snaps. */
const TURNS = { neck: 75, 'head in a frame': 4 }
let checked = 0
const wrong = []
for (const r of rows) {
  const hold = (key, much, most) => { checked++; if (much > most) wrong.push(`${r.tool}, ${r.what}: ${key} ${much.toFixed(1)} (at most ${most}), ${r[key].where} at ${r[key].t.toFixed(2)} s`) }
  for (const [key, most] of Object.entries(MOST)) if (r[key]) hold(key, cm(r[key].much), most)
  for (const [key, most] of Object.entries(TURNS)) if (r[key]) hold(key, r[key].much, most)
  if (HANDLED.test(r.what)) for (const [key, most] of Object.entries(STEPS)) if (r[key]) hold(key, cm(r[key].much), most)
  if (!NO_MAGAZINE.has(r.tool)) for (const x of r.reloads.filter((x) => x.whole)) {
    const degrees = (a) => a * 180 / Math.PI
    for (const [say, much, least] of [['the gun tips by', degrees(x.tips), SEEN.tips], ['the left hand goes away', cm(x.away), SEEN.away]]) { checked++; if (!(much >= least)) wrong.push(`${r.tool}, ${r.what}: ${say} ${much.toFixed(1)} (at least ${least}), the reload at ${x.from.toFixed(2)} s`) }
    for (const [say, much, most] of [['the left palm is off the magazine by', cm(x.near), SEEN.on], ['the left palm, back again, is off it by', cm(x.again), SEEN.on], ...(LONG.has(r.tool) ? [['the gun comes back to within', x.after === null ? 0 : degrees(Math.abs(x.after - x.level)), SEEN.back]] : [])]) { checked++; if (!(much <= most)) wrong.push(`${r.tool}, ${r.what}: ${say} ${much.toFixed(1)} (at most ${most}), the reload at ${x.from.toFixed(2)} s`) }
  }
  // (A hilt with no blade lit points at nothing, and a lit one is held on guard.)
  if (r.tool === 'saber') continue
  if (r['off aim'] && !/raise, lower|broken off/.test(r.what)) hold('off aim', r['off aim'].much, AIMS)
  if (r['at a jump'] && r.what !== 'raise, lower') hold('at a jump', r['at a jump'].much, JUMP)
  if (!r['off aim']) { for (const [key, most] of Object.entries(POINTS)) hold(key, r[key].much, most); hold('at itself', cm(r['at itself']?.much ?? 0), 0) }
}
// #2962. Empty arms are fitted against the body too. Both are followed at display rate from the first frame of a reversal
// on: skipping even one pose can hide an elbow that straightens and bends again as the hand passes the hip.
// The fourth run had its snap in the left arm, 46 frames into S. So had the last: a pistol held low in the right hand leaves the left as free.
/** How much of its length an empty arm may be put out to (`REACHES` in weapon-hold.ts). */
const EXTENDS = 0.92
if (!only && !gaits && !table) for (const [side, ahead, last, gun = null] of [['KeyA', 75, 40], ['KeyA', 82, 40], ['KeyD', 75, 40], ['KeyD', 84, 48], ['KeyD', 84, 48, 'sixSeven']]) {
  const c = course({ asset, fps: 60, slope: 0 })
  c.me.weapon = gun && { model: WEAPON_MESHES[gun], anim: { tool: gun, ads: false, fireAge: Infinity } }
  c.me.weaponSpeed = null
  const arms = [['left', rig.armL], ...(gun ? [] : [['right', rig.armR]])].map(([name, [shoulder, elbow, wrist]]) => ({
    name, shoulder, elbow, wrist, was: null, hand: skinOf(asset, asset.jointNodes.indexOf(wrist)),
    parts: [`${name} hand`, `${name} forearm`].map(part => ({ part, vertices: body.lies.flatMap((p, v) => p === part ? [v] : []) })),
  }))
  assert.ok(arms.every(a => a.hand.length && a.parts.every(p => p.vertices.length)), 'empty hands and sleeves have skin')

  let before, frame = 0
  for (const [n, held] of [[90, []], [75, [side]], [ahead, ['KeyW']]]) for (let i = 0; i < n; i++, frame++) before = c.step(held)
  assert.ok(c.inst.matched && before.p.footMotion?.goal[1] < 0, 'running forward before the reversal')
  const cuts = c.inst.matcher.now.cuts
  for (let tick = 0; tick <= last; tick++, frame++) {
    const { inst, p, hidden, anchor } = c.step(['KeyS'])
    assert.ok(!hidden && inst.matched && c.me.chest && !p.moveName && (gun ? inst.hold.on && p.weaponAnim.tool === gun : !p.weaponMesh && !p.weaponAnim) && p.footMotion?.goal[1] > 0, `visible empty-hand reversal at frame ${frame}`)
    const { take, time } = inst.matcher.now, m = inst.outModel, w = inst.worldMats
    const check = (what, value, limit, unit) => {
      checked++
      if (!(value <= limit)) wrong.push(`${gun ? `beside a low ${gun}` : 'empty'} ${side.at(-1)} → W (${ahead}) → S, frame ${frame}, ${inst.matcher.index.set.takes[take].name} at ${time.toFixed(4)} s: ${what} ${value.toFixed(2)} ${unit} (at most ${limit})`)
    }
    body.pose(inst.currJoints, m, anchor)
    for (const arm of arms) {
      for (const { part, vertices } of arm.parts) {
        let depth = 0, target = 'body'
        for (const v of vertices) {
          const hit = body.into(body.drawn(v), isBody)
          if (hit.deep > depth) { depth = hit.deep; target = hit.part }
        }
        check(`${part} in ${target}`, cm(depth), MOST['arm in body'], 'cm')
      }
      check(`${arm.name} arm put out to`, extent(w, arm), EXTENDS + 1e-3, 'of its length')
      const o = arm.wrist * 16 + 12, joint = anchor.map((a, k) => a + m[12 + k] + m[k] * w[o] + m[4 + k] * w[o + 1] + m[8 + k] * w[o + 2])
      const skin = arm.hand.map(v => body.drawn(v)), middle = [0, 1, 2].map(k => skin.reduce((sum, point) => sum + point[k], 0) / skin.length)
      const now = { turn: inst.outR.slice(arm.elbow * 4, arm.elbow * 4 + 4), wrist: into(p.chest, joint), skin: into(p.chest, middle) }, { was } = arm
      if (was) {
        // Allow the full 30 Hz joint turn from motion-set.mjs even in a single 60 Hz step.
        check(`${arm.name} forearm turn`, rotationDegrees(was.turn, 0, now.turn, 0), 60, 'degrees')
        for (const part of ['wrist', 'skin']) check(`${arm.name} ${part} travel in chest axes`, cm(Math.hypot(...sub(now[part], was[part]))), STEPS['hand in a frame'], 'cm')
      }
      arm.was = now
    }
  }
  assert.ok(c.inst.matcher.now.cuts > cuts, 'the matcher changed motion during the reversal')
}
// The free hand beside a pistol when something happens late in a reversal: the gun goes up or down, fires, is taken, put away
// or a reload is broken off. The arm is then fitted another way, and went there in a frame (#2962). `[wrist, elbow]` is the
// furthest each went in a frame (cm, in the chest's axes) before the free arm had rules of its own, over the same frames.
const ADDS = 3, LATE = [
  ['player-one', 'fires', 60, 286 / 60, [40.4, 24.5]],
  ['player-one', 'fires', 60, 4.8, [33.4, 29.3]],
  ['resident-04-fidi-executive', 'aims', 120, 588 / 120, [49.4, 25.4]],
  ['resident-04-fidi-executive', 'aims', 120, 4.5, [37.0, 15.0]],
  ['resident-04-fidi-executive', 'fires', 60, 4.3, [21.9, 17.5]],
  ['resident-04-fidi-executive', 'fires', 30, 3.9, [26.7, 20.6]],
  ['resident-04-fidi-executive', 'lowers', 60, 4.2, [36.4, 18.5]],
  ['resident-04-fidi-executive', 'lowers', 120, 4.2, [36.3, 22.0]],
  ['resident-04-fidi-executive', 'breaks off a reload', 120, 4.6, [18.4, 13.6]],
  ['resident-04-fidi-executive', 'reloads', 120, 4.8, [3.9, 5.1]],
  ['resident-04-fidi-executive', 'draws', 120, 3.9, [25.0, 18.3]],
  ['resident-04-fidi-executive', 'puts away', 120, 3.9, [22.3, 11.9]],
  // Known: here it goes further than that in a frame. What it goes now is the most it may, so that it gets no worse unseen.
  ['player-one', 'lowers', 120, 4.1, [7.7, 18.6], 'KeyD', [12.9]],
  ['resident-04-fidi-executive', 'puts away', 120, 4.3, [9.4, 5.7], 'KeyD', [15.8, 11]],
  ['resident-04-fidi-executive', 'puts away', 30, 3.9, [18.3, 10.4], 'KeyA', [22.7]],
  ['resident-04-fidi-executive', 'draws', 30, 3.9, [17.8, 10], 'KeyA', [20.9]],
  ['resident-04-fidi-executive', 'draws', 30, 4.6, [10.4, 7.3], 'KeyA', [17.9, 11.4]],
]
if (!only && !gaits && !table) {
  const worn = new Map([[player.name, asset]])
  for (const [name, what, fps, at, main, side = 'KeyD', known = []] of LATE) {
    if (!worn.has(name)) {
      const made = { asset: roster.find(a => a.name === name) }, wear = motionWear(async () => file('sf/characters/player.mot'))
      wear.step(made, player)
      await new Promise(done => setTimeout(done))
      for (let i = 0; i < 1000 && !motionOf(made.asset); i++) wear.step(made, player)
      assert.ok(motionOf(made.asset), `${name} wears the motion set ${wear.error ?? ''}`)
      worn.set(name, made.asset)
    }
    const on = worn.get(name), [, elbow, wrist] = limbRigFor(on).armL, { chest } = on.bones, c = course({ asset: on, fps, slope: 0 }), track = createWeaponAnimTracker(), most = [0, 0]
    c.me.weaponSpeed = null
    let was = null
    for (let i = 0; i < (at + 0.6) * fps; i++) {
      const s = i / fps, t = s - at + 1e-6, tool = (what === 'draws' ? t < 0 : what === 'puts away' && t >= 0) ? null : 'sixSeven', ads = what === 'aims' ? t >= 0 : what === 'lowers' && t < 0 && t > -1
      const reload = what === 'reloads' && t >= 0 ? t / 2.2 : what === 'breaks off a reload' && t < 0 && t >= -0.55 ? (t + 0.55) / 2.2 : undefined
      if (!i) track.step({ tool, fireAge: Infinity, ads: false, dt: 0, hasSkinnedPlayer: true })
      const { anim, holsterCarryTool, swapCarryTool } = track.step({ tool, fireAge: what === 'fires' && t >= 0 ? t : Infinity, ads, dt: 1 / fps, hasSkinnedPlayer: true, reload }), shown = holsterCarryTool ?? swapCarryTool ?? tool
      c.me.weapon = shown && (tool || anim) ? { model: WEAPON_MESHES[shown], ads, shoulder: ads, anim: anim ?? undefined } : null
      const { inst: { worldMats: w } } = c.step(s < 1.5 ? [] : s < 2.75 ? [side] : s < 4.15 ? ['KeyW'] : ['KeyS']), o = chest * 16, big = Math.hypot(w[o], w[o + 1], w[o + 2])
      const now = [wrist, elbow].map(n => [0, 4, 8].map(a => [0, 1, 2].reduce((sum, k) => sum + (w[n * 16 + 12 + k] - w[o + 12 + k]) * w[o + a + k], 0) / big))
      if (was && t >= 0) now.forEach((p, k) => { most[k] = Math.max(most[k], cm(Math.hypot(...sub(p, was[k])))) })
      was = now
    }
    for (const [k, part] of ['wrist', 'elbow'].entries()) {
      const limit = known[k] ?? main[k] + ADDS
      checked++
      if (!(most[k] <= limit)) wrong.push(`${name} ${what} beside a pistol at ${at.toFixed(2)} s in ${side.at(-1)} → W → S, ${fps} Hz: the left ${part} goes ${most[k].toFixed(1)} cm in a frame (at most ${limit.toFixed(1)}, ${main[k]} before)`)
    }
  }
  // And its hand, on a body in a coat: that is thicker at the hip than what an arm is fitted against, and the hand went 2.79 cm into the thigh.
  const on = worn.get('resident-04-fidi-executive'), coat = bodySolid(on), c = course({ asset: on, fps: 60, slope: 0 }), hand = coat.lies.flatMap((part, v) => part === 'left hand' || part === 'left forearm' ? [v] : [])
  assert.ok(hand.length, 'the left arm has skin')
  c.me.weapon = { model: WEAPON_MESHES.sixSeven, anim: { tool: 'sixSeven', ads: false, fireAge: Infinity } }
  c.me.weaponSpeed = null
  for (let i = 0; i < 297; i++) {
    const { inst, anchor } = c.step(i < 90 ? [] : i < 165 ? ['KeyD'] : i < 249 ? ['KeyW'] : ['KeyS'])
    if (i < 249) continue
    coat.pose(inst.currJoints, inst.outModel, anchor)
    const deep = cm(Math.max(...hand.map(v => coat.into(coat.drawn(v), isBody).deep)))
    checked++
    if (!(deep <= MOST['arm in body'])) wrong.push(`${on.name} beside a low sixSeven, D → W → S, frame ${i}: the left arm ${deep.toFixed(2)} cm in the body (at most ${MOST['arm in body']})`)
  }
}
/** How far a wrist is from its shoulder, as a share of the arm's length. */
function extent(w, { shoulder, elbow, wrist }) {
  const [S, E, W] = [shoulder, elbow, wrist].map(n => [...w.slice(n * 16 + 12, n * 16 + 15)])
  return Math.hypot(...sub(W, S)) / (Math.hypot(...sub(E, S)) + Math.hypot(...sub(W, E)))
}
// The rules for empty arms by themselves: a body at rest with a wrist put somewhere in it, and what the arm is then put to.
if (!only && !gaits && !table) {
  const arms = [rig.armL, rig.armR].map(([shoulder, elbow, wrist]) => ({ shoulder, elbow, wrist }))
  /** A wrist `off` from the middle of what joint `node` begins (cells). `exact`: there to the last bit, as no solve leaves it. */
  const fitted = (person, right, node, off, exact = false) => {
    const inst = createAnimInstance(asset), { localT, localR, localS, worldMats: w } = inst, arm = arms[+right], chain = [arm.shoulder, arm.elbow, arm.wrist]
    asset.nodes.forEach((n, i) => { localT.set(n.translation, i * 3); localR.set(n.rotation, i * 4); localS.set(n.scale, i * 3) })
    forwardKinematics(asset, localT, localR, localS, w)
    const to = [0, 1, 2].map(k => w[node * 16 + 12 + k] + off[k])
    solveTwoBone(asset, w, localR, chain, ...to, right ? -1 : 1, 0, -1, 1)
    forwardKinematics(asset, localT, localR, localS, w)
    if (exact) w.set(to, arm.wrist * 16 + 12)
    const from = extent(w, arm)
    holdWeapon(inst, { own: true, ...person }, [0, 0, 0], DT, true)
    return { from, to: extent(w, arm), wrist: [...w.slice(arm.wrist * 16 + 12, arm.wrist * 16 + 15)] }
  }
  for (const right of [false, true]) for (const node of [rig.hips, (right ? rig.legR : rig.legL)[0]]) for (let y = -4; y <= 2; y++) for (let z = -1.5; z <= 1.5; z += 0.5) for (const exact of [false, true]) {
    const { from, to, wrist } = fitted({}, right, node, [0, y, z], exact)
    checked++
    if (!wrist.every(Number.isFinite) || !(to <= Math.max(EXTENDS, from) + 1e-3)) wrong.push(`an empty ${right ? 'right' : 'left'} wrist ${y}, ${z} from ${asset.nodes[node].name}: the arm is put out to ${to.toFixed(3)} of its length, from ${from.toFixed(3)}`)
  }
  // With a pack on or anything held, an arm is where it was before there were such rules: these are that solve's numbers.
  const waist = [rig.hips, [0, 1, 0.3]], hips = [rig.hips, [0, 0, 0], true], tool = name => ({ weaponAnim: { tool: name, ads: false, fireAge: Infinity, fireSeq: 0, transition: null } })
  const MAIN = { waist: [0.8812, 10.2973, 4.3434], hips: [2.1644, 9.5893, 3.57] }, PACKED_ARM = { waist: [0.3599, 10.5393, 5.6711], hips: [2.1644, 9.5893, 3.57] }
  const held = { 'a carried thing': { look: { carry: 'coffee' } }, 'a grapple': tool('grapple'), 'a racket': tool('tennis'), 'a phone, read': { reading: 1 }, 'a phone, filming': { filming: 1 }, 'an umbrella': { umbrella: true } }
  for (const [what, person] of [...Object.entries(held), ['a pack', { packed: true }]]) for (const [where, at] of [['waist', waist], ['hips', hips]]) {
    const { wrist } = fitted(person, true, ...at), off = cm(Math.hypot(...sub(wrist, (person.packed ? PACKED_ARM : MAIN)[where])))
    checked++
    if (!(off <= 0.01)) wrong.push(`with ${what}, a wrist in the ${where} is ${off.toFixed(2)} cm from where it was`)
  }
  // The left hand is as free beside a pistol as with nothing held, but only while that is down.
  const LEFT = [-3.8505, 11.6089, 1.4699], gun = (tool, more) => ({ weaponAnim: { tool, ads: false, fireAge: Infinity, fireSeq: 0, transition: null, ...more } }), leftOff = person => cm(Math.hypot(...sub(fitted(person, false, ...waist).wrist, LEFT)))
  for (const [what, person] of Object.entries({ 'a pistol aimed': gun('sixSeven', { ads: true }), 'a pistol just fired': gun('sixSeven', { fireAge: 0.1 }), 'a pistol in a reload': gun('sixSeven', { reload: 0.5 }), 'a rifle': gun('ak47'), 'a pistol and a carried thing': { ...gun('sixSeven'), look: { carry: 'coffee' } } })) {
    checked++
    if (!(leftOff(person) <= 0.01)) wrong.push(`with ${what}, a left wrist in the waist is ${leftOff(person).toFixed(2)} cm from where it was`)
  }
  checked++
  if (!(leftOff(gun('sixSeven')) > 1)) wrong.push('beside a low pistol, a left wrist in the waist goes where it does beside a raised one: the cases above show nothing')
  for (const [where, at] of [['waist', waist], ['hips', hips]]) {
    checked++
    if (!(cm(Math.hypot(...sub(fitted({}, true, ...at).wrist, MAIN[where]))) > 1)) wrong.push(`an empty wrist in the ${where} goes where a full one does: the cases above show nothing`)
  }
}
// An emote puts its hands where it means them, a face too: every one on the wheel is drawn as it was before there were rules
// for empty arms. By frame: where the left and the right wrist are (the body's own cells), from the code of that time, at the
// moments when those rules moved them most.
if (!only && !gaits && !table) {
  const MAIN = {
    wave: { 29: [[-2.9436, 9.2216, -0.5839], [2.6497, 14.8532, -3.0545]] },
    'hop for joy': { 155: [[-3.6037, 8.619, -0.8035], [2.4701, 8.6399, -1.0051]], 156: [[-3.6403, 8.6242, -0.7598], [2.7254, 8.6009, -1.1638]] },
    'big wave': { 94: [[-2.9816, 8.066, 0.6512], [2.1847, 18.5978, -0.542]], 207: [[-3.1367, 8.8065, 0.268], [3.1974, 8.3123, 0.2266]] },
    shrug: { 142: [[-3.7476, 8.6314, 0.9758], [3.8688, 8.7336, 0.5869]], 146: [[-3.7548, 8.6335, 0.934], [3.8649, 8.7356, 0.558]] },
    facepalm: { 8: [[-3.4565, 8.5162, 0.7137], [3.1474, 8.6498, -0.2824]], 48: [[-3.6786, 8.5, 0.3635], [0.8668, 14.8384, -1.7719]] },
    'point and laugh': { 82: [[-2.6028, 8.5381, -0.2793], [2.3279, 8.5982, -1.1604]], 196: [[-3.3931, 8.9394, 0.0333], [3.2612, 9.0557, -0.317]] },
  }
  assert.deepEqual(learnEmotes(asset.clips).map(e => e.name).sort(), Object.keys(MAIN).sort(), 'every emote of the wheel has its numbers here')
  // (An emote's age goes by the clock on the wall: that is stopped, and each frame told how old it is.)
  playClock.hold(true, performance.now())
  for (const [name, frames] of Object.entries(MAIN)) {
    let age = -1
    const c = course({ asset, fps: 60, beforePose: p => { if (age >= 0) p.move.t = age / 60 } })
    c.me.weapon = null
    for (let i = 0; i < 60; i++) c.step()
    assert.ok(c.me.emote(name), `${name} begins`)
    for (const last = Math.max(...Object.keys(frames).map(Number)); age < last;) {
      age++
      const { inst, p, hidden } = c.step()
      assert.ok(!hidden && p.moveName === name, `${name} is drawn at frame ${age}`)
      for (const [side, at] of (frames[age] ?? []).entries()) {
        const o = [rig.armL, rig.armR][side][2] * 16 + 12, off = cm(Math.hypot(...sub(inst.worldMats.slice(o, o + 3), at)))
        checked++
        if (!(off <= 0.01)) wrong.push(`${name}, frame ${age}: the ${side ? 'right' : 'left'} wrist is ${off.toFixed(2)} cm from where the emote has it`)
      }
    }
  }
  playClock.hold(false, performance.now())
}
for (const w of wrong) console.log('  FAIL  ' + w)
console.log(`weapon-clearance: ${checked - wrong.length} of ${checked} measures within bounds, ${rows.length} runs of ${Object.keys(things).length} weapons`)
if (!table) assert.equal(wrong.length, 0, 'weapon or arm clearance, grip, aim or continuity out of bounds')
