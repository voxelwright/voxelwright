// The player gets into parked cars by either side and drives off (#2447), in the game as it is played: a page alone in
// the built San Francisco, the keys a person presses, cars the street parked itself. For each car it measures how far
// the palm is from the door it holds, how far open the door is as the hips pass it, how far the head goes through the
// roof, and how far each part of the body jumps from one drawn frame to the next; and it makes a strip of pictures.
//
//   node heavy.mjs submit gpu --label doors -- node test/car-doors.mjs [--cars toro_furia_60,saloon,suv] [--out <dir>] [--built] [--side right,left] [--near] [--bare] [--dir <build>]
//
// `--near`: pictures from close by, over the bonnet, in place of the game's own view. `--bare`: pictures only, for a
// build that does not tell what it does (what the game did before).
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { arg, chrome, has, still } from './kit.mjs'
import { plain } from '../player/serve.mjs'
import { mirrorPage } from './lib/mirror.mjs'
import { builtGame } from './lib/together.mjs'
import { doorOpenRad } from '../page/car-entry.ts'

const out = resolve(arg('out', join(homedir(), '.village', 'engine', 'car-doors')))
mkdirSync(out, { recursive: true })
const cars = arg('cars', 'toro_furia_60,saloon,suv').split(','), sides = arg('side', 'right,left').split(','), bare = has('bare')
let failed = 0
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; return ok }
setTimeout(() => { check(false, 'the run took over 9 minutes'); process.exit(1) }, 9 * 60_000).unref()

// (`--dir`: some other build of the game, to look at what it did.)
const site = await plain(arg('dir', null) ?? builtGame(), '127.0.0.1', 0), browser = await chrome()

/** Streets with parked cars (the world's finest cells): the first with a car that has room is used. */
const STREETS = [null, [529467, 662580], [522628, 664243], [519580, 668046], [515700, 663500], [533794, 667234]]

/** Runs in the page: finds a parked car with room on both sides and stands the player on `side` of it, a few steps off. */
const standBy = async ({ side, model, at: place }) => {
  const e = globalThis.engine, [sx, sz] = place ?? [Math.round(e.pose.x * 10), Math.round(e.pose.z * 10)], wait = (ms) => new Promise((r) => setTimeout(r, ms))
  if (Math.hypot(e.pose.x * 10 - sx, e.pose.z * 10 - sz) > 1500) {
    e.me.walk(false)
    Object.assign(e.pose, { x: sx / 10, z: sz / 10, y: e.feet(sx, sz) / 10 + 3 })
  }
  let all = []
  for (let n = 0; n < 40; n++) {
    await wait(500)
    e.pose.y = Math.max(e.pose.y, e.feet(Math.round(e.pose.x * 10), Math.round(e.pose.z * 10)) / 10 + 2)
    all = e.street.snapshot(sx, sz, 1800).filter((c) => c.kind === 'parked')
    if (n > 8 && all.length > 5) break
  }
  const near = all.filter((c) => c.modelId === model && !c.living)
  let tight = 0
  const open = (x, z, y) => [2, 8, 15].every((h) => (e.kind(x, y + h, z) & 15) === 0) && !e.street.carAt(x, y, z, 3)
  const tried = (globalThis.__tried ??= new Set())
  for (const c of near.sort((a, b) => Math.hypot(a.x - e.pose.x * 10, a.z - e.pose.z * 10) - Math.hypot(b.x - e.pose.x * 10, b.z - e.pose.z * 10))) {
    if (tried.has(c.id)) continue
    const fx = Math.cos(c.heading), fz = Math.sin(c.heading), by = side === 'right' ? 1 : -1
    const at = (along, out) => [c.x + fx * along - fz * by * out, c.z + fz * along + fx * by * out]
    // Room to walk up, to open the door and to stand on this side.
    const free = [[-6, 14], [-6, 20], [4, 17], [-14, 17], [-4, 24]].every(([a, o]) => open(...at(a, o), c.y))
    if (!free) { tight++; continue }
    tried.add(c.id)
    const [x, z] = at(-8, 26)
    e.me.walk(false)
    Object.assign(e.pose, { x: x / 10, y: c.y / 10 + 2.2, z: z / 10, yaw: Math.atan2(c.x - x, -(c.z - z)), pitch: -0.12 })
    await wait(600)
    // (Some of a street's cars are not there to walk up to by the time somebody stands beside them.)
    if (!e.street.carAt(c.x, c.y + 6, c.z, 3)) continue
    return { id: c.id, heading: c.heading, at: [c.x, c.y, c.z] }
  }
  return { parked: all.length, model: near.length, tight }
}

/** Runs in the page: notes every drawn frame of the way in or out, and a small picture ten times a second. */
const watchIt = ({ near, bare, car }) => {
  const e = globalThis.engine, w = (globalThis.__seen = { frames: [], shots: [], from: performance.now(), off: null, lastShot: -1000 })
  const copy = () => document.querySelector('body > canvas[data-hw-overlay=mirror]')
  const pen = document.createElement('canvas'); pen.width = 640; pen.height = 360
  w.off = e.watch(() => {
    const t = performance.now() - w.from, ctrl = e.carEntry?.controller, settles = ctrl?.settling ?? null, p = e.me.carEntryPose ?? settles, c = p?.carEntry
    // (At the wheel, and still pulling the door shut: the same way in, to look at.)
    const phase = settles ? c.phase : ctrl?.phase ?? null, timed = ctrl?.active || !!settles
    const riding = !!e.alive.riding
    const joints = bare ? null : e.folk.characters?.drawnJoints('own')
    if (p || riding || w.frames.length) {
      const sample = ctrl?.target?.sample(), anc = ctrl?.anchors, spec = ctrl?.target?.spec
      if (spec) w.doors = Object.fromEntries(Object.entries(spec.doors ?? {}).filter(([, d]) => d).map(([k, d]) => [k, d.length]))
      w.frames.push({ t, phase, u: timed ? ctrl.phaseTime / ctrl.phaseDuration : 0, secs: timed ? ctrl.phaseDuration : 0, side: c?.side ?? null, riding, door: ctrl?.doorAngle ?? 0,
        joints: joints && Object.fromEntries(Object.entries(joints).map(([k, v]) => [k, [...v]])),
        grip: c?.grip ? { hand: c.grip.hand, weight: c.grip.weight, at: [...c.grip.at] } : null, hands: c?.climb ? { left: c.climb.left, right: c.climb.right } : null,
        wheel: riding ? e.alive.rider?.steeringGrip ?? null : null,
        ...(sample && anc ? { car: { ceil: sample.placeLocal([anc.seatLocal[0], ctrl.target.spec.cabin?.ceilY ?? 99, anc.seatLocal[2]])[1], hinge: sample.placeLocal(anc.door.hinge), sill: sample.placeLocal(anc.thresholdLocal), seat: sample.placeLocal(anc.seatLocal), door: { length: anc.door.length, openRadians: anc.door.openRadians } } } : {}) })
    }
    const seen = copy()
    if (seen && t - w.lastShot > 95) {
      w.lastShot = t
      pen.getContext('2d').drawImage(seen, 0, 0, 640, 360)
      w.shots.push({ t, phase, u: timed ? ctrl.phaseTime / ctrl.phaseDuration : 0, riding: riding && !settles, png: pen.toDataURL('image/jpeg', 0.85) })
    }
    if (near) {
      // Over the bonnet from the far side of the way they face, down into the cabin.
      const f = [Math.cos(car.heading), Math.sin(car.heading)], side = near === 'left' ? -1 : 1, x = car.at[0] + f[0] * 27 - f[1] * side * 17, z = car.at[2] + f[1] * 27 + f[0] * side * 17, y = car.at[1] + 19
      const to = [car.at[0] - f[0] * 1, car.at[1] + 9, car.at[2] - f[1] * 1]
      Object.assign(e.pose, { x: x / 10, y: y / 10, z: z / 10, yaw: Math.atan2(to[0] - x, -(to[2] - z)), pitch: Math.atan2(to[1] - y, Math.hypot(to[0] - x, to[2] - z)) })
    }
  })
}
const stopIt = () => { const w = globalThis.__seen; w.off(); return { frames: w.frames, shots: w.shots, doors: w.doors ?? null, ended: globalThis.engine.carEntry?.controller.lastAbortReason ?? null } }

/** One picture of a run: a frame for each moment asked for, by phase. */
async function strip(name, shots, moments) {
  const picked = moments.map(([phase, u]) => {
    const of = shots.filter((s) => (phase === 'drive' ? s.riding : s.phase === phase && !s.riding))
    return of.length ? { label: `${phase}${phase === 'drive' ? '' : ` ${Math.round(u * 100)}%`}`, ...of.reduce((a, b) => Math.abs(b.u - u) < Math.abs(a.u - u) ? b : a) } : null
  }).filter(Boolean)
  const many = Math.min(12, shots.length), spread = Array.from({ length: many }, (_, i) => shots[Math.round(i * (shots.length - 1) / Math.max(1, many - 1))])
  const all = picked.length ? picked : spread.map((s) => ({ ...s, label: `${(s.t / 1000).toFixed(1)} s` }))
  const page = await browser.newPage({ viewport: { width: 4 * 644, height: Math.ceil(all.length / 4) * 384 + 28 }, deviceScaleFactor: 1 })
  await page.setContent(`<body style="margin:0;background:#111;color:#eee;font:15px sans-serif"><div style="height:28px;padding:4px">${name}</div><div style="display:grid;grid-template-columns:repeat(4,644px)">${all.map((s) => `<div style="height:384px"><div style="height:22px">${s.label}</div><img src="${s.png}"></div>`).join('')}</div></body>`)
  const path = join(out, `${name}${has('near') ? '-near' : ''}.png`)
  writeFileSync(path, await page.screenshot())
  await page.close()
  console.log(`  picture ${path}`)
}

const far = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
function measure({ frames, ended }, what, side, leaving) {
  const on = frames.filter((f) => f.phase && f.phase !== 'idle')
  if (!check(on.length > 25, `${what}: ${on.length} drawn frames of it${ended ? `, broken off (${ended})` : ''}`)) return
  const tell = {}
  for (const [i, f] of on.entries()) {
    const m = (tell[f.phase] ??= { frames: 0, palm: 0, roof: 0 }), j = f.joints
    m.frames++
    if (!j || !f.car) continue
    // (The grip is asked for in the frame after the one that was drawn: a door moves by up to 2 cm in between.)
    if (f.grip?.weight > 0.98) m.palm = Math.max(m.palm, far(j[f.grip.hand === 'left' ? 'palmL' : 'palmR'], f.grip.at))
    // (The joints are the frame's before: on a slow machine that is a while ago, and the head was still outside.)
    const over = j.crown[1] - f.car.ceil, before = i && on[i - 1].phase === f.phase ? on[i - 1].u : f.phase === 'climb' ? 0 : f.u
    if ((f.phase === 'climb' && before > 0 || f.phase === 'enter' && before > 0.8 || f.phase === 'exit' && f.u < 0.2) && over > m.roof) { m.roof = over; m.at = f.u }
    if (f.hands?.left?.weight > 0.98) m.palm = Math.max(m.palm, far(j.palmL, f.hands.left.at))
  }
  console.log(`      ${what}: ${Object.entries(tell).map(([p, m]) => `${p} ${m.frames} frames, palm ${(m.palm * 10).toFixed(1)} cm${m.roof > 0 ? `, head ${(m.roof * 10).toFixed(1)} cm through the roof at ${m.at.toFixed(2)}` : ''}`).join('; ')}`)
  for (const [p, m] of Object.entries(tell)) {
    check(m.palm < 1.2, `${what}, ${p}: the palm within ${(m.palm * 10).toFixed(1)} cm of what it holds`)
    check(m.roof < 0.5, `${what}, ${p}: the head no more than ${(Math.max(0, m.roof) * 10).toFixed(1)} cm into the roof`)
  }
  check(on.every((f) => !f.side || f.side === side), `${what}: by the ${side}`)
  // The door stands open as the hips go past its plane.
  const seat = on.find((f) => f.car)?.car
  if (seat && !leaving) {
    const into = [seat.seat[0] - seat.sill[0], seat.seat[2] - seat.sill[2]], l = Math.hypot(...into), plane = (p) => ((p[0] - seat.hinge[0]) * into[0] + (p[2] - seat.hinge[2]) * into[1]) / l
    // (The joints are the frame's before, and the door starts to shut right behind the hips.)
    const passes = on[on.findIndex((f) => f.phase === 'enter' && f.joints && plane(f.joints.hips) > -1) - 1]
    // (As far as this door goes: a long one is stopped short of the others.)
    const wide = doorOpenRad(seat.door)
    check(!!passes && passes.door > 0.95 * wide, `${what}: the door is ${passes ? Math.round(100 * passes.door / wide) : '?'}% open as the hips go through it`)
  }
  let jump = 0, at = null
  const timed = (f) => !!f.phase && f.phase !== 'idle'
  for (let i = 1; i < frames.length; i++) {
    const [a, b] = [frames[i - 1], frames[i]]
    if (!a.joints || !b.joints || b.t - a.t > 60 || a.phase === 'approach' || b.phase === 'approach') continue
    // (Once the door is shut they only sit in a car that drives off: that is the car's speed, not theirs.)
    if (!timed(a) && !timed(b)) continue
    for (const k of ['hips', 'crown', 'ankleL', 'ankleR']) { const d = far(a.joints[k], b.joints[k]) - (k.startsWith('ankle') && b.phase === 'open' ? 0.095 : 0.06) * Math.max(b.t - a.t, a.phase === b.phase ? (b.u - a.u) * b.secs * 1000 : 0, i > 1 ? a.t - frames[i - 2].t : 0); if (d > jump) { jump = d; at = `${k}, ${a.phase} ${a.u.toFixed(2)} to ${b.phase} ${b.u.toFixed(2)}` } }
  }
  // (Faster than 6 m/s for a frame is a jump, not a step. The quick step up to the handle swings a foot at up to 9.4 m/s.)
  check(jump < 0.8, `${what}: no part of the body jumps (${(jump * 10).toFixed(1)} cm at most${at ? `: ${at}` : ''})`)
  const doorFrom = on.find((f) => f.phase !== 'approach'), there = (!leaving && on.find((f) => f.riding)) || on.at(-1), secs = doorFrom ? (there.t - doorFrom.t) / 1000 : 0
  if (!leaving) console.log(`      ${what}: ${((there.t - on[0].t) / 1000).toFixed(2)} s from the key to the wheel`)
  // (Below 20 frames a second the way itself takes longer: the game never steps further than 50 ms a frame.)
  const slow = on.length / Math.max(0.1, (on.at(-1).t - on[0].t) / 1000)
  if (slow < 22) console.log(`      ${what}: ${slow.toFixed(0)} frames a second, too slow to time`)
  else check(secs < (leaving ? side === 'right' ? 4.4 : 3.3 : side === 'right' ? 2.6 : 1.9), `${what}: ${secs.toFixed(1)} s ${leaving ? 'from the seat to the pavement' : 'from the door to the wheel'}`)
}

for (const model of cars) {
  const page = await browser.newPage({ viewport: { width: 960, height: 540 }, deviceScaleFactor: 1 }), errors = []
  page.setDefaultTimeout(60_000)
  await mirrorPage(page)
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(`${site.url}/sf/index.html?intro=0&fire=0&sound=0&hour=13&streetModel=${model}`)
  await page.waitForFunction((bare) => globalThis.engine?.seen?.near > 0 && globalThis.engine.street?.ready && (bare || globalThis.engine.carEntry !== undefined) && globalThis.engine.avatar?.status().loadedModels.length > 0 && !document.querySelector('#loading')?.checkVisibility(), bare, { timeout: 150_000, polling: 250 }).catch(async (e) => {
    // (Where it stopped, for whoever reads the failure.)
    console.log(await page.evaluate(() => { const e = globalThis.engine; return JSON.stringify({ near: e?.seen?.near, street: e?.street?.ready, entry: e?.carEntry !== undefined, models: e?.avatar?.status?.()?.loadedModels.length, loading: document.querySelector('#loading')?.checkVisibility(), text: document.body.innerText.slice(0, 200) }) }), errors)
    await page.screenshot({ path: join(out, `${model}-not-in.png`) }).catch(() => {})
    throw e
  })
  // In by the way a player comes in: the first view is a still picture in which nobody walks and street life sleeps.
  await page.evaluate(() => void globalThis.engine.explore?.go())
  const came = await page.waitForFunction(() => globalThis.engine.explore.state === 'in' && globalThis.engine.me.feet, null, { timeout: 60_000 }).then(() => true, () => false)
  if (!check(came, `${model}: the player stands in the city`)) { console.log(await page.evaluate(() => { const e = globalThis.engine; return JSON.stringify({ explore: e.explore?.state, on: e.me.on, feet: !!e.me.feet, first: e.first?.engaged, at: [e.pose.x, e.pose.y, e.pose.z] }) }), errors); await page.screenshot({ path: join(out, `${model}-no-feet.png`) }) }
  for (const side of sides) {
    const what = `${model} from the ${side}`
    let car = null, feet = false
    // (A parked car may be gone by the time the street around it is drawn and somebody stands there: then another.)
    for (let go = 0; go < 4 && !car; go++) {
      let found = null
      for (const at of STREETS) {
        const told = await page.evaluate(standBy, { side, model, at })
        if (told.id !== undefined) { found = told; break }
        console.log(`      ${told.parked} parked near ${at ?? 'where they came in'} (${told.model} of the model), ${told.tight} with no room beside them`)
      }
      if (!found) break
      await still(page, { limit: 60_000 }).catch(() => {})
      await page.evaluate(() => globalThis.engine.me.walk(true))
      feet = await page.waitForFunction(() => globalThis.engine.me.feet, null, { timeout: 20_000 }).then(() => true, () => false)
      await page.waitForTimeout(1500)
      if (await page.evaluate(({ at }) => globalThis.engine.street.carAt(at[0], at[1] + 6, at[2], 3), found)) car = found
      else console.log(`      the ${model} at ${found.at.map(Math.round)} is not there any more`)
    }
    if (!check(!!car, `${what}: a parked one to walk up to`)) continue
    if (!check(feet, `${what}: they stand beside it`)) { await page.screenshot({ path: join(out, `${model}-${side}-no-feet.png`) }); continue }
    const view = has('near') ? side : null
    await page.evaluate(watchIt, { near: view, bare, car })
    await page.keyboard.press('KeyF')
    // Forward is held from the way to the door on: it turns nobody back, and drives the car off when it is theirs (#2590).
    if (!bare) { await page.waitForTimeout(250); await page.keyboard.down('KeyW') }
    const drove = await page.waitForFunction(() => globalThis.engine.alive.riding, null, { timeout: 15_000, polling: 50 }).then(() => true, () => false)
    const was = drove && await page.evaluate(() => [...globalThis.engine.alive.where(globalThis.engine.alive.riding).at])
    await page.waitForTimeout(900)
    const now = drove && await page.evaluate(() => [...globalThis.engine.alive.where(globalThis.engine.alive.riding).at])
    await page.keyboard.up('KeyW')
    if (drove && !bare) await page.keyboard.down('Space')
    const into = await page.evaluate(stopIt)
    check(drove, `${what}: they are at the wheel`)
    await strip(`${model}-${side}-in`, into.shots, bare ? [] : side === 'right'
      ? [['approach', 0.05], ['open', 0.3], ['open', 0.55], ['open', 0.9], ['enter', 0.25], ['enter', 0.5], ['enter', 0.85], ['climb', 0.15], ['climb', 0.4], ['climb', 0.6], ['climb', 0.85], ['drive', 0]]
      : [['approach', 0.05], ['open', 0.3], ['open', 0.55], ['open', 0.9], ['enter', 0.25], ['enter', 0.5], ['enter', 0.85], ['drive', 0]])
    if (!bare) measure(into, what, side, false)
    // (Cars drawn from their own mesh say which doors they have. The low one of the three has two.)
    const rear = ['rearLeft', 'rearRight'].filter((d) => into.doors?.[d])
    if (!bare) check(rear.length === (model === 'toro_furia_60' ? 0 : 2), `${what}: doors besides the driver's: ${Object.entries(into.doors ?? {}).map(([k, l]) => `${k} ${(l / 10).toFixed(2)} m`).join(', ')}`)
    if (!drove) continue
    if (!bare) check(far(was, now) > 3, `${what}: the key they held all the way drives it off (${(far(was, now) / 10).toFixed(1)} m in 0.9 s)`)
    if (bare) { await page.evaluate(() => globalThis.engine.alive.mount(null)); continue }
    // And out again: by the left, or over the other seat when that side is taken.
    await page.waitForTimeout(600)
    // (Until the car stands: a wall set beside one that still rolls ends up behind its door.)
    const rests = await page.evaluate(async () => {
      const e = globalThis.engine, at = () => [...e.alive.where(e.alive.riding).at]
      for (let n = 0, was = at(); n < 32; n++) { await new Promise((r) => setTimeout(r, 250)); const now = at(); if (Math.hypot(now[0] - was[0], now[2] - was[2]) < 0.05) return true; was = now }
      return false
    })
    check(rests, `${what}: the car comes to rest with the handbrake on`)
    const walled = side === 'right'
    const here = await page.evaluate(({ walled }) => {
      const e = globalThis.engine, r = e.alive.riding, w = e.alive.where(r), heading = Math.atan2(w.front[2], w.front[0])
      if (walled) {
        // A wall 40 cm off the driver's side: nearer than a body needs to stand there.
        const n = [-w.front[2], w.front[0]], len = Math.hypot(...n), out = r.size[2] / 2 + 5
        for (let a = -14; a <= 14; a++) for (let h = 3; h <= 18; h += 3) e.set([Math.round(w.at[0] + w.front[0] * a - n[0] / len * out), Math.round(w.at[1] + h - 5), Math.round(w.at[2] + w.front[2] * a - n[1] / len * out)], 1, 2)
      }
      return { heading, at: [w.at[0], w.at[1] - 5, w.at[2]] }
    }, { walled })
    // With nothing against the driver's door they leave by it, and the way out on the right has not been looked at: that is a failure, not a pass.
    // (The page has a changed cell a moment after it was set, and later on a busy machine.)
    const stands = walled && await page.waitForFunction(() => {
      const e = globalThis.engine, r = e.alive.riding, w = e.alive.where(r), n = [-w.front[2], w.front[0]], len = Math.hypot(...n)
      for (let out = r.size[2] / 2 + 3; out < r.size[2] / 2 + 9; out++) for (let a = -8; a <= 4; a += 2) if (e.kind(w.at[0] + w.front[0] * a - n[0] / len * out, w.at[1] + 3, w.at[2] + w.front[2] * a - n[1] / len * out) & 15) return true
      return false
    }, null, { timeout: 8000, polling: 100 }).then(() => true, () => false), by = side
    await page.waitForTimeout(700)
    await page.keyboard.up('Space')
    if (walled) check(stands, `${model}: a wall stands beside the driver's door`)
    await page.evaluate(watchIt, { near: view && by, bare, car: here })
    await page.keyboard.press('KeyF')
    await page.waitForFunction(() => !globalThis.engine.alive.riding && !globalThis.engine.me.carEntryPose && globalThis.engine.me.feet, null, { timeout: 15_000, polling: 50 }).catch(() => {})
    const from = await page.evaluate(stopIt)
    await strip(`${model}-${side}-out`, from.shots, [...(by === 'right' ? [['climb', 0.15], ['climb', 0.4], ['climb', 0.6], ['climb', 0.85]] : []), ['exit', 0.15], ['exit', 0.4], ['exit', 0.75], ['close', 0.2], ['close', 0.5], ['close', 0.9]])
    measure(from, `${model} out by the ${by}`, by, true)
    await page.waitForTimeout(800)
  }
  check(errors.length === 0, `${model}: the page has no errors${errors.length ? `: ${errors[0].slice(0, 200)}` : ''}`)
  await page.close()
}
await browser.close()
await site.stop()
console.log(failed ? `\ncar doors: ${failed} failed` : '\ncar doors: ok')
process.exit(failed ? 1 : 0)
