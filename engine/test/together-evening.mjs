// #2447. Play one outing per run. Use --built after the first and a separate --out directory for each.
// --drive or --solo, --bail, --close, --doors, --phone, --map, --trees, --crash, --roll or --hill.
// --three adds Cleo for rear seats, a tyre and a rocket. See guide/multiplayer.md.
// With no flag, try the radio, a late passenger and a second delivery while the first car is occupied.
import { together } from './lib/together.mjs'
import { has } from './kit.mjs'

setTimeout(() => { console.error('Evening exceeded its time budget'); process.kill(process.pid, 'SIGINT') }, 285_000).unref()
const phone = has('phone'), three = has('three'), trees = has('trees') || phone
const t = await together(has('solo') ? ['Ada'] : phone ? ['Bram', 'Ada'] : three ? ['Ada', 'Bram', 'Cleo'] : ['Ada', 'Bram'], {
  // (In the middle of a block that rises 28 in 100.)
  ...(has('hill') ? { spot: [514258, 662053] } : {}),
  size: has('hill') ? [1280, 720] : [800, 450], phone: phone ? ['Bram'] : [], query: '&street=0' + (has('drive') || has('solo') || has('hill') ? '&quality=med' : '&quality=min&scale=0.7') + '&sound=1&radio_providers=fm' + (trees ? '&fire=1' : ''),
  server: trees ? ['--valet-minute', '20'] : [],
})
const { ada, bram, cleo, check, wait } = t
const startFeet = await Promise.all(t.players.map((p) => p.feet()))
const live = () => t.players.filter((p) => !p.page.isClosed())
const all = (fn) => Promise.all(live().map(fn))
const until = async (ask, ms = 12_000) => {
  const end = Date.now() + ms
  do { const result = await ask(); if (result) return result; await wait(120) } while (Date.now() < end)
  return null
}
const distance = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2]) / 10
const car = (p, id) => p.eval((e, id) => {
  const c = e.alive.things.find((o) => o.ref === id), w = c && e.alive.where(c)
  if (!w) return null
  return { at: [...w.at], front: [...w.front], up: 1 - 2 * (w.rot[0] ** 2 + w.rot[2] ** 2), kmh: (c.state?.speed ?? 0) * 0.36,
    seats: e.alive.seats(c).map((s) => s.seat), riders: e.alive.company(c).map((s) => s.name + '/' + s.seat), damage: c.durableDamage }
}, id)
const seat = (p, id) => p.eval((e, id) => e.alive.riding?.ref === id ? e.alive.seat : null, id)
const shot = async (name) => {
  console.log(name, JSON.stringify(await all((p) => p.eval((e) => [e.alive.seat, e.alive.riding?.ref, e.ears?.radio.playing(), e.me.feet?.at]))))
  await t.shots(name, live())
}
const face = async (p, at, pitch = -0.18) => {
  const { at: f } = await p.feet()
  await p.look(Math.atan2(at[0] - f[0], f[2] - at[2]), pitch)
}
const summon = async (p, call = () => p.press('KeyG')) => {
  const old = await p.eval((e) => e.myCar()?.id)
  await p.eval((e) => { e.garageChoice.model = 'saloon' })
  let id
  for (let attempt = 0; attempt < 2; attempt++) {
    await call()
    id = await until(() => p.eval((e, old) => { const id = e.myCar()?.id; return id !== old && id }, old), 15_000)
    if (id) break
    const reason = await p.eval((e) => e.carSummon.failure)
    console.log('valet', reason)
    await shot('no-car-' + attempt)
    if (!/too long/i.test(reason)) break
  }
  if (!id || !await until(async () => (await all((q) => car(q, id))).every(Boolean))) throw Error('delivery did not reach everyone')
  await wait(1200)
  const cars = await all((q) => car(q, id))
  check(cars.every((c) => distance(c.at, cars[0].at) < 0.3), 'delivery within 30 cm on all pages ' + JSON.stringify(cars.map((c) => c.at)))
  return id
}
// Stage the feet beside the chosen door. Only the page's own prompt and controls can then get someone in.
const door = async (p, id, side, ahead = 5) => {
  const { at: a, front: f } = await car(p, id)
  await p.put(Math.round(a[0] - side * 23 * f[2] + ahead * f[0]), Math.round(a[2] + side * 23 * f[0] + ahead * f[2]), 0, 3000)
  await face(p, a)
  if (!await until(() => p.eval((e, id) => e.alive.near?.ref === id, id), 6000)) throw Error(p.name + ' cannot reach the door')
  await wait(450)
}
const enter = async (p, id, want, hold = false) => {
  if (hold) await p.hold('KeyF', 950)
  else await p.press('KeyF')
  const got = await until(() => seat(p, id))
  if (!check(got === want, p.name + (hold ? ' holds' : ' taps') + ' F for ' + want + ', got ' + got) && !got) throw Error('not aboard')
  await wait(800)
}
const exit = async (p) => {
  await p.press('KeyF')
  if (!await until(() => p.feet())) throw Error(p.name + ' did not get out')
  await wait(1200)
}
async function ride(prefix = '') {
  const id = await summon(ada)
  const { at, seats } = await car(ada, id)
  console.log('seats', seats)
  await all((p) => face(p, at))
  await wait(700)
  await shot(prefix + 'delivery')
  await Promise.all([door(ada, id, -1), bram && door(bram, id, 1)])
  await enter(ada, id, 'driver')
  await shot(prefix + 'driver')
  if (!bram) return id
  await enter(bram, id, 'front')
  await shot(prefix + 'pair')
  if (prefix) return id
  // A/B the contact shadows and tyre tracks on a fresh delivery, before anyone drives.
  await bram.eval((e) => { e.off.add('under') })
  await wait(650)
  await shot(prefix + 'no-under-on-bram')
  await bram.eval((e) => { e.off.delete('under') })
  return id
}
const tune = async (p) => {
  const playing = (q) => q.eval((e) => e.ears?.radio.playing())
  const pair = await until(async () => {
    const [a, b] = await Promise.all([ada, p].map(playing))
    return a && a.station !== 'off' && b?.station === a.station && b.track === a.track && [a, b]
  }, 8000)
  check(!!pair, p.name + ' hears the same station and track ' + JSON.stringify(pair))
}
async function evening(id) {
  await ada.press('KeyQ')
  await tune(bram)
  await shot('station')
  const first = await ada.eval((e) => e.ears.radio.playing()?.station)
  await exit(bram)
  await ada.page.keyboard.down('KeyQ')
  await wait(700)
  await ada.press('Period')
  await wait(400)
  await shot('tuner')
  await ada.page.keyboard.up('KeyQ')
  check(await until(() => ada.eval((e, first) => { const s = e.ears.radio.playing()?.station; return s && s !== 'off' && s !== first }, first), 5000), 'Ada changes station')
  await shot('changed')
  await door(bram, id, 1)
  await enter(bram, id, 'front', true)
  await tune(bram)
  await shot('late')
  if (has('close')) return disconnect(id)
  await exit(ada)
  await face(ada, (await car(ada, id)).at)
  await shot('wheel-free')
  const other = await summon(ada)
  check(other !== id && await seat(bram, id) === 'front' && !!await car(ada, id), 'Bram keeps the first car')
  await face(ada, (await car(ada, other)).at)
  await wait(600)
  await shot('second')
  await bram.press('KeyR')
  check(await until(async () => await seat(bram, id) === 'driver'), 'Bram can drive the old car')
  await wait(800)
  await shot('takeover')
  // The first car now belongs to the street for two minutes, even if the valet comes again.
  await exit(bram)
  const atFirst = (await car(bram, id)).at
  await all((p) => face(p, atFirst))
  await wait(600)
  await shot('parked')
  await summon(ada)
  check((await all((p) => car(p, id))).every(Boolean), 'another call leaves the street car where Bram parked it')
  await shot('third')
  if (has('drive')) {
    await Promise.all([door(ada, id, -1), door(bram, id, 1)])
    await enter(ada, id, 'driver')
    await enter(bram, id, 'front')
    await drive(id)
  }
}
async function touch() {
  const tap = async (selector, want) => {
    const button = bram.page.locator(selector)
    await button.waitFor({ state: 'visible', timeout: 5000 })
    const b = await button.evaluate((el) => {
      const r = el.getBoundingClientRect(), label = el.getAttribute('aria-label') || el.innerText
      const clear = [0.15, 0.5, 0.85].every((k) => el.contains(document.elementFromPoint(r.left + r.width * k, r.top + r.height / 2)))
      return { label, text: el.innerText, clear, width: r.width, height: r.height, fits: r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1 }
    })
    check(b.fits && b.clear && b.width >= 44 && b.height >= 44 && want.test(b.label), selector + ' ' + JSON.stringify(b))
    await button.tap({ timeout: 4000 })
  }
  await tap('.ph-trig', /open phone/i)
  await wait(700)
  await shot('home')
  await tap('[data-app-id="garage"]', /valet/i)
  await wait(900)
  await shot('valet')
  const id = await summon(bram, () => tap('.garage-call', /request vehicle/i))
  await shot('requested')
  await bram.page.locator('.ph-btn-close').tap({ timeout: 5000 })
  await wait(700)
  await face(ada, (await car(ada, id)).at)
  for (const passenger of [false, true]) {
    if (passenger) { await door(ada, id, -1); await enter(ada, id, 'driver') }
    await door(bram, id, passenger ? 1 : -1)
    const role = passenger ? 'front' : 'driver'
    await shot('tap-' + role)
    await tap('.vw-enter-key', passenger ? /beside Ada/i : /drive/i)
    check(await until(async () => await seat(bram, id) === role), 'touch gets Bram into ' + role)
    await wait(1000)
    const gap = await bram.page.evaluate(() => {
      const tag = document.getElementById('lobby-tag')?.getBoundingClientRect()
      const notice = document.querySelector('#notices p')?.getBoundingClientRect()
      return tag?.height && notice?.height ? notice.top - tag.bottom : null
    })
    check(gap !== null && gap >= 0, 'car notice clears the player count by ' + gap + ' px')
    await shot('in-' + role)
    await tap('[data-act="leave"]', /exit vehicle/i)
    check(!!await until(() => bram.feet()), 'touch gets Bram out')
    await wait(700)
    await shot('out-' + role)
  }
}
async function maps() {
  const apart = async () => distance((await ada.feet()).at, (await bram.feet()).at)
  const north = (await ada.feet()).at[2] < (await bram.feet()).at[2]
  await Promise.all([ada.look(north ? 0 : Math.PI), bram.look(north ? Math.PI : 0)])
  await all((p) => p.hold('KeyW', 7000))
  await wait(800)
  check(await apart() > 12, 'walked apart ' + (await apart()).toFixed(1) + ' m')
  for (const [p, q] of [[ada, bram], [bram, ada]]) check(await p.eval((e, by) => e.map.marks.corner.some((m) => m.by === by), q.by), p.name + ' finds ' + q.name + ' on the corner map')
  await shot('apart')
  await Promise.all([ada.press('KeyM'), phone ? bram.page.locator('#minimap').tap({ timeout: 4000 }) : bram.press('KeyM')])
  await wait(1500)
  await all((p) => {
    const friend = p.page.locator('#world-map .wm-friend', { hasText: p === ada ? 'Bram' : 'Ada' })
    return phone && p === bram ? friend.tap({ timeout: 5000 }) : friend.click({ timeout: 5000 })
  })
  await wait(500)
  await shot('map')
  await bram.press('Escape')
  await ada.page.locator('#world-map .wm-friend-act.go').click({ timeout: 5000 })
  // (The map closes a moment before the dive begins, and Ada still stands where they were: that is not a landing.)
  const left = await until(() => ada.eval((e) => document.documentElement.classList.contains('entry-going') || !e.me.feet), 5000)
  const landed = left && await until(() => ada.eval((e) => !e.map.open && !document.documentElement.classList.contains('entry-going') && !!e.me.feet && !e.me.aloft), 40_000)
  await wait(1200)
  check(landed && await apart() < 15, 'Go to them lands beside Bram, ' + (await apart()).toFixed(1) + ' m')
  await bram.eval((e) => e.map.toggle(false))
  await Promise.all([ada.lookAt('Bram'), bram.lookAt('Ada')])
  await wait(600)
  await shot('found')
}
async function doors(id) {
  for (const [side, ahead, want] of [[-1, 4, 'rearLeft'], [1, 5, 'front'], [-1, -12, 'rearLeft'], [1, -12, 'rearRight']]) {
    for (const held of [true, false]) {
      await door(ada, id, side, ahead)
      await face(bram, (await car(bram, id)).at)
      await enter(ada, id, held ? want : 'driver', held)
      await shot((held ? 'hold' : 'tap') + '-' + side + '-' + ahead)
      await exit(ada)
    }
  }
}
async function disconnect(id) {
  await ada.page.close()
  const start = Date.now()
  const free = await until(async () => (await car(bram, id))?.riders.length === 0, 40_000)
  check(free && await seat(bram, id) === 'front', 'Bram stays and the wheel comes free after ' + (Date.now() - start) + ' ms')
  await wait(700)
  await shot('alone')
  await bram.press('KeyR')
  check(await until(async () => await seat(bram, id) === 'driver'), 'takes over after Ada closes the page')
  const from = await car(bram, id)
  await bram.hold('KeyW', 2300)
  const moved = distance(from.at, (await car(bram, id)).at)
  check(moved > 2, 'drives ' + moved.toFixed(1) + ' m')
  await shot('drives')
}
// Start on asphalt beside a crown of leaves, in order along a short walk. This keeps both pages
// in the same loaded part of the city and avoids asking the world to accept a series of long jumps.
async function deliveries() {
  const places = await ada.eval((e) => {
    const [x, , z] = e.me.feet.at.map(Math.round), sites = []
    // top() names the surface under the tree. Check real cells above it for foliage.
    for (let i = -1300; i <= 1300; i += 25) for (let j = -1300; j <= 1300; j += 25) {
      const g = Math.round(e.ground((x + i) / 10, (z + j) / 10) * 10)
      if (![38, 57, 76].some((h) => (e.kind(x + i, g + h, z + j) & 15) === 13)) continue
      if (sites.some((s) => Math.hypot(s.tx - x - i, s.tz - z - j) < 135)) continue
      for (let k = 0; k < 12; k++) {
        const a = k * Math.PI / 6, u = x + i + Math.round(65 * Math.cos(a)), v = z + j + Math.round(65 * Math.sin(a))
        if ((e.top(u, v) & 15) !== 6 || (e.top(u + 12, v) & 15) !== 6) continue
        sites.push({ x: u, z: v, tx: x + i, tz: z + j })
        break
      }
    }
    const route = [{ x, z }]
    while (sites.length && route.length <= 18) {
      const last = route.at(-1), d = (p) => Math.hypot(p.x - last.x, p.z - last.z)
      sites.sort((a, b) => d(a) - d(b))
      route.push(sites.shift())
    }
    return route.slice(1)
  })
  console.log('tree sites', places)
  const seen = []
  for (const [index, { x, z, tx, tz }] of places.entries()) {
    await Promise.all([ada.put(x, z, 0, 3000), bram.put(x + 14, z + 10, 0, 3000)])
    await all((p) => face(p, [tx, 0, tz]))
    await wait(400)
    const before = await all((p) => p.eval((e) => e.burning))
    const id = await summon(ada)
    const { at } = await car(ada, id)
    await all((p) => face(p, at, p === ada ? -0.22 : -0.06))
    await wait(1200)
    const after = await all((p) => p.eval((e) => e.burning))
    // The valet may park on the next block. Measure from the delivered car to the nearest foliage.
    const near = await ada.eval((e, at) => {
      const [x, , z] = at.map(Math.round)
      let best = Infinity
      for (let u = x - 160; u <= x + 160; u += 5) for (let v = z - 160; v <= z + 160; v += 5) {
        const d = Math.hypot(u - x, v - z)
        if (d >= best) continue
        const g = Math.round(e.ground(u / 10, v / 10) * 10)
        for (let y = g + 38; y <= g + 95; y += 5) if ((e.kind(u, y, v) & 15) === 13) { best = d; break }
      }
      return Number.isFinite(best) ? best / 10 : null
    }, at)
    check(after.every((n) => n === 0), 'tree ' + (near?.toFixed(1) ?? 'over 16') + ' m away, burning cells ' + before + ' -> ' + after)
    await shot('tree-' + (index + 1))
    if (!index) {
      await ada.eval((e) => { e.off.add('under') })
      await wait(600)
      await shot('no-under-on-ada')
      await ada.eval((e) => { e.off.delete('under') })
    }
    if (near !== null && near <= 16 && seen.every((v) => distance(v, at) > 3)) seen.push(at)
    if (seen.length === 12) break
  }
  check(seen.length === 12, seen.length + ' different deliveries within 16 m of leaves')
}

async function rear(id) {
  await ada.press('KeyQ')
  await tune(bram)
  for (const side of [-1, 1]) {
    const name = side < 0 ? 'rearLeft' : 'rearRight'
    await door(cleo, id, side, -12)
    await shot(name + '-prompt')
    await enter(cleo, id, name, side > 0)
    await tune(cleo)
    await cleo.press('KeyV')
    await wait(900)
    await shot(name)
    const others = await all((p) => car(p, id))
    check(others.every((c) => c.riders.length === 2), 'each sees two other riders ' + JSON.stringify(others.map((c) => c.riders)))
    await exit(cleo)
    const { front: f, at } = await car(cleo, id), { at: feet } = await cleo.feet()
    check(side * ((feet[2] - at[2]) * f[0] - (feet[0] - at[0]) * f[2]) > 5, 'Cleo exits on the side of ' + name)
    await shot(name + '-out')
  }
}
// Sample each person's horizontal offset in the car's frame on both pages. Keep pictures
// out of the timed section. A frame gap here is a browser observation, not a play-gate verdict.
const watch = (p, id, other) => p.eval((e, id, other) => {
  const rows = globalThis.evening = []
  const frame = (ms) => {
    if (globalThis.evening !== rows) return
    const c = e.alive.riding, w = c && e.alive.where(c)
    if (w && c.ref === id) {
      const offset = (a) => {
        if (!a) return null
        const x = a[0] - w.at[0], z = a[2] - w.at[2]
        return [x * w.front[0] + z * w.front[2], z * w.front[0] - x * w.front[2]]
      }
      const friend = e.folkHere().find((o) => o.by === other && o.riding === id)
      rows.push({ ms, at: [...w.at], kmh: e.alive.telemetry?.kmh, own: offset(e.alive.rider?.at), friend: offset(friend?.at) })
    }
    requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
}, id, other)
const report = async (p, pair) => {
  const rows = await p.eval(() => { const r = globalThis.evening; globalThis.evening = null; return r })
  const gaps = rows.slice(1).map((r, i) => r.ms - rows[i].ms).sort((a, b) => a - b)
  const metres = rows.slice(1).reduce((d, r, i) => d + distance(r.at, rows[i].at), 0)
  console.log(p.name, rows.length, 'frames, m', metres.toFixed(1), 'gaps ms p50/p95/worst', [0.5, 0.95, 1].map((q) => gaps[Math.floor(q * (gaps.length - 1))]?.toFixed(1)))
  check(metres > 20, p.name + ' travels more than 20 m')
  for (const key of pair ? ['own', 'friend'] : ['own']) {
    const a = rows[0]?.[key]
    const drift = Math.max(...rows.map((r) => a && r[key] ? 10 * Math.hypot(r[key][0] - a[0], r[key][1] - a[1]) : Infinity))
    check(rows.length > 30 && drift < 10, p.name + ' ' + key + ' horizontal seat drift ' + drift.toFixed(1) + ' cm')
  }
}
// Turn toward a point ahead, easing off as the car turns. Only W, A and D move it.
async function steer(id, speed, aim) {
  const kb = ada.page.keyboard, down = new Set()
  const start = Date.now()
  let last, when, w
  try {
    while (Date.now() - start < 22_000) {
      w = await car(ada, id)
      if (!w) throw Error('car disappeared while driving')
      const target = aim(w)
      if (!target || (Date.now() - start > 5000 && Math.abs(w.kmh) < 1)) break
      const angle = Math.atan2(w.front[2], w.front[0]), now = Date.now()
      const turn = Math.atan2(target[1] - w.at[2], target[0] - w.at[0]) - angle
      const rate = last === undefined ? 0 : Math.atan2(Math.sin(angle - last), Math.cos(angle - last)) * 1000 / (now - when)
      const err = Math.atan2(Math.sin(turn), Math.cos(turn)) - rate * 0.35
      last = angle; when = now
      for (const [key, want] of [['KeyW', w.kmh < speed], ['KeyD', err > 0.045], ['KeyA', err < -0.045]]) {
        if (want === down.has(key)) continue
        await kb[want ? 'down' : 'up'](key)
        if (want) down.add(key); else down.delete(key)
      }
      await wait(35)
    }
  } finally {
    for (const key of down) await kb.up(key)
  }
  return w
}
async function drive(id) {
  const pair = !!bram, start = await car(ada, id)
  await all((p) => watch(p, id, p === ada ? bram?.by : ada.by))
  const kb = ada.page.keyboard
  await kb.down('KeyW')
  await wait(3200)
  await all((p) => report(p, pair))
  await shot('moving')
  await kb.up('KeyW')
  // Follow the direction the valet parked in, moving over from the kerb into the lane.
  const [x, , z] = start.at, [fx, , fz] = start.front
  const end = await steer(id, 54, (w) => {
    const d = (w.at[0] - x) * fx + (w.at[2] - z) * fz
    if (d > 2150) return null
    return [x + (d + 190) * fx + fz * 24, z + (d + 190) * fz - fx * 24]
  })
  console.log('downhill', distance(start.at, end.at).toFixed(1), 'm')
  await shot('crossings')
  await ada.hold('KeyD', 520)
  await shot('right')
  await ada.hold('KeyA', 900)
  await shot('left')
  await all((p) => p.press('KeyV'))
  await ada.hold('KeyW', 2200)
  if (pair) check(await bram.eval((e) => e.alive.inside), 'Bram looks out from his seat')
  await shot('camera')
  await all((p) => p.press('KeyV'))
  if (!pair) return
  const up = (await car(ada, id)).up
  if (up < -0.65) {
    await shot('roof')
    await wait(2000)
    await ada.hold('KeyF', 1900)
    await wait(1400)
    await shot('back-up')
  }
  await reset()
  await bail(await ride('rolling-'))
}
// A fresh delivery for this run. The turn over the kerb may have left the first car against a wall.
async function reset() {
  await all((p) => p.eval((e) => e.map.toggle(false)))
  await all(async (p) => {
    if (!await p.feet() && await p.eval((e) => !!e.alive.driving)) await p.hold('Space', 2500)
  })
  await all(async (p) => { if (!await p.feet()) await exit(p) })
  await Promise.all(t.players.map((p, i) => p.put(startFeet[i].at[0], startFeet[i].at[2], 0, 6000)))
  await wait(1500)
}
async function bail(id) {
  const kb = ada.page.keyboard
  await kb.down('KeyW')
  await until(async () => (await car(ada, id)).kmh > 30, 5000)
  await kb.up('KeyW')
  await shot('rolling')
  const speed = (await car(ada, id)).kmh
  console.log('leaving at', speed, 'km/h')
  await ada.press('KeyF')
  await wait(180)
  if (await seat(ada, id)) await ada.press('KeyF')
  const out = await until(() => ada.feet())
  const rolling = await car(bram, id)
  check(speed > 11 && !!out && rolling.kmh > 3 && await seat(bram, id) === 'front',
    'Ada bails out and Bram stays aboard at ' + rolling.kmh.toFixed(1) + ' km/h')
  await shot('bail')
  await until(async () => !(await car(bram, id)).riders.length)
  await bram.press('KeyR')
  check(await until(async () => await seat(bram, id) === 'driver'), 'Bram takes the wheel after Ada bails out')
  await bram.hold('KeyW', 1700)
  await ada.lookAt('Bram')
  await wait(350)
  await shot('rescued')
  check(distance(rolling.at, (await car(bram, id)).at) > 2, 'Bram drives on after taking the wheel')
}
// Cleo stands broadside. Aim again as the shoulder camera settles and the car starts moving.
// Shoot the rubber above the hub, then change tools for the rocket.
async function weapons(id) {
  const { at, front } = await car(cleo, id)
  const x = at[0] + front[2] * 100, z = at[2] - front[0] * 100
  await cleo.put(Math.round(x), Math.round(z), 0, 6000)
  await face(cleo, at)
  const mouse = cleo.page.mouse
  await mouse.click(400, 225)
  const aim = async (tyre) => cleo.eval((e, id, tyre) => {
    const c = e.alive.things.find((c) => c.ref === id), w = e.alive.where(c)
    const f = c.motor.feet, i = f.findIndex((o) => o.steers && o.at[2] < c.size[2] / 2)
    const profile = c.wheelProfile?.feet[i]
    const target = tyre ? e.alive.placeLocal(c, [f[i].at[0], (profile?.restHubY ?? f[i].at[1]) + 2.5, profile?.centerLat ?? f[i].at[2]]) : w.at
    const d = target.map((v, k) => v - e.view().eye[k])
    Object.assign(e.pose, { yaw: Math.atan2(d[0], -d[2]), pitch: Math.atan2(d[1], Math.hypot(d[0], d[2])) })
  }, id, tyre)
  const aimAt = async (tool, tyre) => {
    await cleo.eval((e, n) => void e.pickTool(n), tool)
    for (let i = 0; i < 9; i++) { await aim(tyre); await wait(160) }
  }
  await aimAt(3, true)
  await shot('aim')
  await ada.page.keyboard.down('KeyW')
  await until(async () => (await car(ada, id)).kmh > 4, 1600)
  const started = await car(ada, id)
  await mouse.down()
  for (let i = 0; i < 25; i++) { await aim(true); await wait(45) }
  await mouse.up()
  await ada.page.keyboard.up('KeyW')
  check(started.kmh > 3 && distance(started.at, (await car(ada, id)).at) > 1, 'the car was moving during the burst')
  await shot('tyre')
  await ada.hold('Space', 2600)
  const masks = await all((p) => p.eval((e, id) => {
    const c = e.alive.things.find((o) => o.ref === id)
    return [c?.tireState?.punctured ?? 0, c?.durableDamage?.tire_punctured ?? 0]
  }, id))
  console.log('punctures, live and durable', masks)
  if (masks.some(([a, b]) => a || b)) check(masks.every(([a, b]) => (a || b) === (masks[0][0] || masks[0][1])), 'same tyre on every page')
  else check(false, 'setup: no confirmed tyre hit, cannot judge synchronization')
  await aimAt(6, false)
  const before = await car(ada, id)
  await mouse.down()
  await wait(120)
  await mouse.up()
  await wait(300)
  await shot('rocket')
  await wait(3800)
  const after = await all((p) => car(p, id))
  console.log('after hit', after.map((c) => [c?.at, c?.damage?.rev, c?.up]))
  check(after.every((c) => !c || distance(c.at, before.at) > 0.2 || c.damage?.rev > (before.damage?.rev ?? 0)), 'rocket moves or damages the car everywhere')
  check(after.every(Boolean) || after.every((c) => !c), 'all agree whether the car survived')
  if (after.every((c) => !c)) check(!await seat(ada, id) && !await seat(bram, id), 'both are out of the destroyed car')
  await shot('after')
}
// A temporary wall across a straight road, or a ramp under just the left wheels. These are
// ordinary edits in this run's scratch world. Neither page sets the moving car's pose.
async function crash(roll) {
  const snap = (name) => shot((roll ? 'ramp-' : 'wall-') + name)
  const street = await ada.eval((e) => {
    const parked = e.alive.things.filter((c) => c.alive && c.motor).map((c) => e.alive.where(c)?.at).filter(Boolean)
    const [ox, , oz] = e.me.feet.at.map(Math.round), road = (x, z) => (e.top(x, z) & 15) === 6
    let best
    for (let x = ox - 2600; x <= ox + 1800; x += 100) for (let z = oz - 2100; z <= oz + 2100; z += 25) {
      if (!road(x, z)) continue
      for (let slope = -0.32; slope < 0.33; slope += 0.04) {
        let d = 0, lo = Infinity, hi = -Infinity
        for (; d <= 920; d += 40) {
          const v = z + Math.round(slope * d)
          if (!road(x + d, v) || !road(x + d, v - 22) || !road(x + d, v + 22)) break
          const h = e.ground((x + d) / 10, v / 10) * 10
          lo = Math.min(lo, h); hi = Math.max(hi, h)
        }
        const cost = Math.hypot(x - ox, z - oz) + (hi - lo) * 40 + Math.abs(slope) * 3000
        if (d > 920 && (!best || cost < best.cost) &&
          !parked.some(([u, , v]) => u >= x - 95 && u <= x + 1000 && Math.abs(v - z - slope * (u - x)) < 95)) best = { x, z, slope, cost }
      }
    }
    return best
  })
  console.log('run up', street)
  if (!street) throw Error('no straight run-up found')
  const { x, z, slope } = street, end = x + 830, centre = z + Math.round(830 * slope)
  await Promise.all([ada.put(x + 22, z - 23, Math.PI, 15_000), bram.put(x + 22, z + 23, 0, 15_000)])
  const id = await ada.eval(async (e, x, z) => {
    const m = await e.fleetCar('saloon')
    return (await e.alive.spawn({ ...m, low: [x, Math.round(e.ground(x / 10, z / 10) * 10) + 4, z - (m.size[2] >> 1)] })).ref
  }, x, z)
  if (!id || !await until(() => car(bram, id))) throw Error('no car at the start')
  const y = await ada.eval((e, x, z) => Math.round(e.ground(x / 10, z / 10) * 10), end, centre)
  const rows = []
  for (let h = -4; h <= 27; h++) {
    // Follow the angle of the street so the right tyres stay on the road.
    const rise = Math.max(h, 0), run = roll ? Math.floor(1.7 * rise) : 0
    const mid = centre + (roll ? Math.round(1.7 * rise * slope) : 0)
    for (let j = roll ? -20 : -40; j <= (roll ? -4 : 40); j++) {
      rows.push([end + run, end + (roll ? 48 : 14), y + h, mid + j, 7])
    }
  }
  const built = await t.world('ask', { by: ada.by, edit: [1, rows.length, ...rows.flat()], release: [end, y + 1, centre] })
  if (!check(built.status === 202, 'obstacle built ' + built.status)) throw Error(built.text.slice(0, 180))
  await wait(1500)
  await Promise.all([ada.look(Math.PI), bram.look(0)])
  await until(async () => (await all((p) => p.eval((e, id) => e.alive.near?.ref === id, id))).every(Boolean))
  await enter(ada, id, 'driver')
  await enter(bram, id, 'front')
  await snap('run-up')
  let peak = 0, up = 1, left = Infinity, before = 0
  await steer(id, 61, (w) => {
    left = end - w.at[0]
    peak = Math.max(peak, w.kmh)
    up = Math.min(up, w.up)
    if (left < 65 && left > 23) before = Math.max(before, w.kmh)
    if ((!roll && left < 30) || left < -50 || w.up < 0) return null
    return [w.at[0] + 180, z + (w.at[0] - x + 180) * slope]
  })
  await snap('impact')
  for (let i = 0; i < 25; i++) {
    const c = await car(ada, id)
    if (!c) break
    up = Math.min(up, c.up)
    if (c.up < -0.65) { await snap('roof'); break }
    await wait(80)
  }
  if (roll) await wait(4300) // Let it settle and let the hold-to-flip prompt appear.
  console.log({ before, peak, left, up })
  await snap('rest')
  const cars = await all((p) => car(p, id))
  console.log('after', cars.map((c) => [c?.at, c?.up, c?.riders, c?.damage?.rev]))
  check(roll ? up < -0.65 : left < 30 && before > 54 && before < 68 && Math.abs(cars[0]?.kmh) < 15, roll ? 'rolled over' : 'hit the wall near 60 km/h')
  check(await seat(ada, id) === 'driver' && await seat(bram, id) === 'front', 'both still aboard')
  // (Some go all the way round and stand again, or lean on what they met: then there is nothing to turn over, but both
  // pages are to have the car lying the same way in the same place.)
  const over = cars.every((c) => c && c.up < -0.65)
  const same = cars.every(Boolean) && Math.abs(cars[0].up - cars[1].up) < 0.05 && Math.hypot(...cars[0].at.map((v, i) => v - cars[1].at[i])) < 5
  if (roll) check(same, `it lies the same way in the same place on both pages, ${over ? 'on its roof' : `not on its roof (up ${cars[0]?.up.toFixed(2)}): turning it over was not tried`}`)
  if (roll && over) {
    await ada.hold('KeyF', 1800)
    await wait(1800)
    await snap('flip')
    const righted = await all((p) => car(p, id))
    check(righted.every((c) => c && c.up > 0.8) && await seat(bram, id) === 'front', 'back on its wheels with Bram aboard')
  }
}
// The valet on a steep block (#2496): the car comes beside whoever asked, along the slope, and stays there.
async function hill() {
  const { at: asked } = await ada.feet(), id = await summon(ada)
  const [{ at, front, up }] = await all((p) => car(p, id))
  // How the road rises along the car, by the ground under its ends.
  const rise = await ada.eval((e, at, f) => (e.ground((at[0] + f[0] * 15) / 10, (at[2] + f[2] * 15) / 10) - e.ground((at[0] - f[0] * 15) / 10, (at[2] - f[2] * 15) / 10)) / 3, at, front)
  const tilt = Math.acos(up) * 180 / Math.PI, road = Math.atan(Math.abs(rise)) * 180 / Math.PI
  check(distance(at, asked) < 15, `it comes ${distance(at, asked).toFixed(1)} m from Ada`)
  check(road > 12 && Math.abs(tilt - road) < 3, `it stands along the slope: ${tilt.toFixed(1)} degrees on a road of ${road.toFixed(1)}`)
  // Ada looks at its side from the road, Bram from below its end.
  await ada.put(Math.round(at[0] + front[2] * 62), Math.round(at[2] - front[0] * 62), 0, 8000)
  const down = rise > 0 ? -1 : 1
  await bram.put(Math.round(at[0] + front[0] * down * 75 - front[2] * 25), Math.round(at[2] + front[2] * down * 75 + front[0] * 25), 0, 8000)
  await all((p) => face(p, at, -0.1))
  await wait(1500)
  await shot('hill')
  await wait(8000)
  const later = await all((p) => car(p, id))
  check(later.every((c) => c && distance(c.at, at) < 0.5 && !c.damage), 'ten seconds later it stands there still, whole, on both pages ' + JSON.stringify(later.map((c) => c && [distance(c.at, at), c.damage ?? null])))
  await shot('hill-later')
}
const part = async (name, run) => {
  try { await run() } catch (error) {
    check(false, name + ' ' + String(error.stack).slice(0, 550))
    await t.shots(name + '-failed', live())
  }
}
try {
  await shot('arrived')
  if (phone) {
    await part('touch', touch)
    for (const p of live()) if (!await p.feet()) await exit(p)
    await part('maps', maps)
    await all((p) => p.eval((e) => e.map.toggle(false)))
    await deliveries()
  }
  else if (has('map') || has('crash') || has('roll') || has('bail')) {
    // These short outings can share one arrival. Close the driver's page last.
    let first = true
    const outing = async (name, run, requested = has(name)) => {
      if (!requested) return
      await part(name, async () => { if (!first) await reset(); first = false; await run() })
    }
    await outing('map', maps)
    await outing('bail', async () => bail(await ride('rolling-')), has('bail') || has('close'))
    await outing('crash', () => crash(false))
    await outing('roll', () => crash(true))
    await outing('close', async () => disconnect(await ride()))
  }
  else if (has('doors')) await doors(await summon(ada))
  else if (has('hill')) await hill()
  else if (has('close')) await evening(await ride())
  else if (trees) await deliveries()
  else if (three) {
    const id = await ride()
    await part('rear', () => rear(id))
    if (!await cleo.feet()) await exit(cleo)
    await part('weapons', () => weapons(id))
  }
  else if (has('solo')) await drive(await ride())
  else await evening(await ride())
} catch (error) {
  check(false, String(error.stack).slice(0, 600))
  await t.shots('failed', live()).catch(() => {})
}
await t.done()
