// The race's screens, checked in Node with a stand-in DOM and a recording canvas (no browser, no GPU): the HUD's
// numbers and how they are formatted, the split delta's colour, the countdown and the finish card, the minimap's race
// layer by the calls it makes, and the Quick Race Selector's config. What this does not show is how it looks: that is
// seen in the realm, at full size.
//
//   node test/racing-ui.mjs
import {
  ON_COURSE, checkpointGuide, countdownLabel, deriveFinish, deriveHud, finishActionForKey, formatDelta, formatDistance, formatLap, formatPosition,
  formatSpeed, formatTime, raceHud,
} from '../page/racing/race-hud.ts'
import { routeGuide, LOOK_MAX, LOOK_MIN } from '../page/racing/race-route.ts'
import { RACE_MAP_COLORS, copFlash, drawRaceMapLayer } from '../page/racing/race-minimap.ts'
import { readFileSync } from 'node:fs'
import { DEFAULT_SELECTION, TIMES_OF_DAY, buildRaceConfig, menuCourses, normalizeSelection, raceMenu } from '../page/racing/race-menu.ts'
import { parseCourses } from '../page/racing/courses.ts'
import { HUD_REFLOW, paceDump, paceProbe } from '../page/pace-probe.ts'

// The menu offers the courses file's own courses (seam #704 a): their ids are the ones courses.ts `courseById` finds.
const COURSES = menuCourses(parseCourses(JSON.parse(readFileSync(new URL('../sf/races/sf-courses.json', import.meta.url), 'utf8'))))

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps
const near_ = (a, b) => Math.abs(a - b) < 1e-6
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// ── A stand-in DOM: just what the three files touch ────────────────────────────────────────────────────────────────
let writes = 0
class Node {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase(); this.ownerDocument = doc; this.children = []; this.parent = null; this.attrs = new Map(); this.listeners = new Map()
    this.className = ''; this.hidden = false; this._text = ''; this.checked = false; this.value = ''; this.type = ''; this.name = ''; this.id = ''
    const props = new Map()
    this.style = { setProperty: (k, v) => { writes++; props.set(k, v) }, getPropertyValue: (k) => props.get(k) ?? '' }
  }
  append(...nodes) { for (const n of nodes) { n.parent?.children.splice(n.parent.children.indexOf(n), 1); n.parent = this; this.children.push(n) } }
  remove() { if (this.parent) { this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null } }
  setAttribute(k, v) { writes++; this.attrs.set(k, String(v)); if (k === 'class') this.className = String(v) }
  getAttribute(k) { return this.attrs.get(k) ?? null }
  removeAttribute(k) { this.attrs.delete(k) }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join('') }
  set textContent(v) { writes++; this._text = String(v); this.children = [] }
  addEventListener(type, fn) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]) }
  removeEventListener(type, fn) { this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn)) }
  dispatch(type, extra = {}) { for (const fn of this.listeners.get(type) ?? []) fn({ type, target: this, ...extra }) }
  click() { this.dispatch('click') }
  find(pred) { for (const c of this.children) { if (pred(c)) return c; const f = c.find?.(pred); if (f) return f } return null }
  all(pred, out = []) { for (const c of this.children) { if (pred(c)) out.push(c); c.all?.(pred, out) } return out }
  hasClass(cls) { return this.className.split(/\s+/).includes(cls) }
}
class Dialog extends Node {
  constructor(tag, doc) { super(tag, doc); this.open = false }
  showModal() { this.open = true }
  close() { if (!this.open) return; this.open = false; this.dispatch('close') } // the real one fires `close`, later; here at once, the harder case for a state that is already false
}
const makeDoc = () => {
  const doc = {
    createElement: (tag) => (tag === 'dialog' ? new Dialog(tag, doc) : new Node(tag, doc)),
    createElementNS: (_ns, tag) => new Node(tag, doc),
    createTextNode: (text) => { const n = new Node('#text', doc); n._text = text; return n },
  }
  doc.head = new Node('head', doc); doc.body = new Node('body', doc)
  return doc
}
const byClass = (root, cls) => root.find((n) => n.hasClass?.(cls))
/** What a person reads in `node`: the text of every part not put away (`hidden`), its own and its children's. */
const seenText = (node) => (node.hidden ? '' : node._text + node.children.map(seenText).join(' ')).replace(/\s+/g, ' ').trim()
const byAttr = (root, k, v) => root.find((n) => n.getAttribute?.(k) === v)

// ── 1. Formatting ──────────────────────────────────────────────────────────────────────────────────────────────────
console.log('formatting')
check(formatSpeed(30, 'kmh') === '108' && formatSpeed(30, 'mph') === '67', 'speed: 30 m/s is 108 km/h and 67 mph')
check(formatSpeed(-4, 'kmh') === '0' && formatSpeed(NaN, 'mph') === '0', 'speed never shows a negative or NaN')
check(formatPosition(1, 6) === '1/6' && formatPosition(0, 0) === '1/1', 'position: 1/6, and never 0')
check(formatLap(2, 2) === '2/2' && formatLap(3, 2) === '2/2' && formatLap(0, 3) === '1/3', 'lap: 2/2, kept inside the race')
check(formatTime(42.349) === '42.34' && formatTime(62.35) === '1:02.35' && formatTime(0) === '0.00' && formatTime(NaN) === '0.00', 'time: truncated hundredths, minutes past 60 s')
check(formatDistance(42, 'kmh') === '42 m' && formatDistance(480, 'kmh') === '480 m' && formatDistance(1250, 'kmh') === '1.3 km', 'distance in metres and kilometres')
check(formatDistance(100, 'mph') === '330 ft' && formatDistance(2000, 'mph') === '1.2 mi', 'distance in feet and miles for mph')

// ── 1b. The arrow along the road (#704: the lead's look at 2110 m) ───────────────────────────────────────────────────
console.log('route arrow')
{
  // Bay to Broadway's tunnel, in metres: from the east portal west through the bore, a turn at its far end and back east on the
  // road beside it (25 m off) to Washington Square, so from the bore the next gate lies behind the car.
  const line = [53023.6, 66290.2, 51868.9, 66507.9, 51542.6, 66566.9, 51100, 66640, 51100, 66600, 51600, 66535, 51921.6, 66176]
  const gates = [{ x: 51868.9, z: 66507.9, radius: 16 }, { x: 51542.6, z: 66566.9, radius: 16 }, { x: 51921.6, z: 66175.7, radius: 16 }]
  const g = routeGuide(line, gates)
  check(g && g.gateAt.length === 3 && g.gateAt.every((s, i) => i === 0 || s > g.gateAt[i - 1]) && g.gateAt[2] > g.gateAt[1] + 800, `the gates stand in order along the line (at ${g?.gateAt.map(Math.round).join(', ')} of ${Math.round(g?.length ?? 0)} m)`)
  const out = { bearing: 0, distance: 0, onRoute: false }
  // The car driven along the line, a point every 10 m, facing the way each stretch runs.
  const pts = []
  for (let i = 0; i + 3 < line.length; i += 2) {
    const dx = line[i + 2] - line[i], dz = line[i + 3] - line[i + 1], len = Math.hypot(dx, dz), yaw = Math.atan2(dx, -dz)
    for (let d = 0; d < len; d += 10) pts.push({ x: line[i] + (dx * d) / len, z: line[i + 1] + (dz * d) / len, yaw, bore: i === 4 })
  }
  // Driven along the whole line: the car's place only moves forward, the distance only falls, the road beside the bore (25 m
  // off) is not taken for it on the way back, and on the straight through the bore the arrow stays near the nose.
  let prev = Infinity, worst = 0, off = 0, maxBearing = 0, atBore = null
  for (const p of pts) {
    const o = g.update(p, 20, 2, out)
    if (!o.onRoute) { off++; continue }
    if (o.distance > prev + 1e-6) worst = Math.max(worst, o.distance - prev)
    prev = o.distance
    if (p.bore && p.x > 51100 + 150) maxBearing = Math.max(maxBearing, Math.abs(o.bearing))
    if (p.bore && !atBore && p.x <= 51172) atBore = { ...o, p }
  }
  check(off === 0 && worst === 0, `driving the line end to end the distance only falls and the car is never lost (${pts.length} points, ${off} off the route, worst rise ${worst.toFixed(1)} m)`)
  // Heading west in the bore, 750 m (east-west) from the gate, as the frame at 2110 m shows: the straight line points behind, the road ahead.
  const carAt = atBore.p, straight = checkpointGuide(carAt, gates[2])
  check(Math.abs(straight.bearing) > 2.4, `(the straight line to the gate points behind the car there: ${straight.bearing.toFixed(2)} rad, ${Math.round(straight.distance)} m)`)
  check(atBore.onRoute && Math.abs(atBore.bearing) < 0.12 && maxBearing < 0.12, `heading west in the bore, the arrow points ahead along it (${atBore.bearing.toFixed(3)} rad here, at most ${maxBearing.toFixed(3)} rad along the straight)`)
  check(atBore.distance > straight.distance + 150 && Math.abs(atBore.distance - (g.gateAt[2] - (g.gateAt[1] + Math.hypot(carAt.x - 51542.6, carAt.z - 66566.9)))) < 1, `and the distance is the road's, ${Math.round(atBore.distance)} m, not the straight line's ${Math.round(straight.distance)} m`)
  // The look-ahead: 40 m standing, 80 m from 30 m/s, and never past the gate.
  g.reset()
  const on = { x: 53023.6 + (51868.9 - 53023.6) * 0.1, z: 66290.2 + (66507.9 - 66290.2) * 0.1 }, yawE = Math.atan2(51868.9 - 53023.6, -(66507.9 - 66290.2))
  const slow = g.update({ ...on, yaw: yawE + 0.5 }, 0, 0, { ...out }), fast = (g.reset(), g.update({ ...on, yaw: yawE + 0.5 }, 40, 0, { ...out }))
  check(LOOK_MIN === 40 && LOOK_MAX === 80 && Math.abs(slow.bearing + 0.5) < 0.02 && Math.abs(fast.bearing + 0.5) < 0.02, 'on a straight stretch the arrow is the car\'s yaw off the line whatever the look-ahead')
  const near = routeGuide([0, 0, 0, -200, 100, -300], [{ x: 0, z: -20, radius: 5 }]).update({ x: 0, z: 0, yaw: 0 }, 30, 0, { ...out })
  check(near.onRoute && Math.abs(near.bearing) < 1e-6 && near.distance > 15 && near.distance < 25, `a gate nearer than the look-ahead is aimed at itself (${near.distance.toFixed(1)} m)`)
  const bend = routeGuide([0, 0, 0, -20, 100, -20], [{ x: 100, z: -20, radius: 5 }]).update({ x: 0, z: 0, yaw: 0 }, 0, 0, { ...out })
  check(bend.onRoute && bend.bearing > 0.3 && bend.bearing < 1.2, `40 m ahead of the car on a turn to the right, the arrow leans right (${bend.bearing.toFixed(2)} rad)`)
  // Off the line (a shortcut, a break) or past a gate not taken: the straight line.
  const lost = g.update({ x: 51000, z: 67500, yaw: 0 }, 20, 2, { ...out }), back = (g.reset(), g.update({ x: 51921.6, z: 66176 - 60 + 1, yaw: 0 }, 20, 0, { ...out }))
  check(lost.onRoute === false && near_(lost.distance, Math.hypot(51921.6 - 51000, 66175.7 - 67500)), `off the line the arrow falls back to the straight line (${Math.round(lost.distance)} m)`)
  check(g.update({ x: 0, z: 0, yaw: 0 }, 0, 9) === null && routeGuide([1, 1], []) === null, 'no such gate, or a line with no length, gives no guide')
  void back
}

console.log('split delta')
{
  const ahead = formatDelta(-0.42), behind = formatDelta(1.07), level = formatDelta(0.001), none = formatDelta(null), long = formatDelta(75.5)
  check(same(ahead, { text: '-0.42', tone: 'ahead' }), 'ahead is "-0.42" and tone ahead (green)')
  check(same(behind, { text: '+1.07', tone: 'behind' }), 'behind is "+1.07" and tone behind (red)')
  check(level.tone === 'even' && level.text === '0.00', 'within 5 ms is level')
  check(none.text === '--' && none.tone === 'even' && formatDelta(NaN).tone === 'even', 'no split yet is "--", neutral')
  check(long.text === '+1:15.50', 'a delta over a minute is read as a time')
}

console.log('guide')
{
  const east = checkpointGuide({ x: 0, z: 0, yaw: 0 }, { x: 100, z: 0 }), ahead = checkpointGuide({ x: 0, z: 0, yaw: 0 }, { x: 0, z: -50 })
  const left = checkpointGuide({ x: 0, z: 0, yaw: Math.PI / 2 }, { x: 0, z: -50 }), behind = checkpointGuide({ x: 0, z: 0, yaw: 0 }, { x: 0, z: 30 })
  check(near(east.bearing, Math.PI / 2) && near(east.distance, 100), 'facing north, a checkpoint to the east is to the right (+90°)')
  check(near(ahead.bearing, 0) && near(ahead.distance, 50), 'straight ahead is 0')
  check(near(left.bearing, -Math.PI / 2), 'facing east, one to the north is to the left (-90°)')
  check(near(Math.abs(behind.bearing), Math.PI) && Math.abs(behind.bearing) <= Math.PI, 'behind is ±180° and stays in range')
  check(Math.abs(checkpointGuide({ x: 0, z: 0, yaw: 6 * Math.PI }, { x: 0, z: -1 }).bearing) < 1e-9, 'a yaw of many turns is wrapped')
  // #704 (the lead's look at 2110 m): in a straight tunnel the arrow pointed down-right at "750 m". The bearing is the
  // straight line to the gate off the car's nose; Bay to Broadway's tunnel runs west and its next gate, Washington Square,
  // lies east of the bore, so from the tunnel's far end the gate really is behind the car.
  {
    const west = (3 * Math.PI) / 2, car = { x: 51170, z: 66567, yaw: west }, gate = { x: 51921.6, z: 66175.7 }
    const g = checkpointGuide(car, gate), expected = Math.atan2(gate.x - car.x, -(gate.z - car.z)) - west
    check(near(Math.cos(g.bearing), Math.cos(expected)) && near(Math.sin(g.bearing), Math.sin(expected)) && Math.abs(g.bearing) > 2.5 && near(g.distance, Math.hypot(gate.x - car.x, gate.z - car.z)), `heading west with the gate to the east, the arrow points behind (bearing ${g.bearing.toFixed(2)} rad, ${Math.round(g.distance)} m)`)
    check(Math.abs(checkpointGuide({ ...car, yaw: Math.PI / 2 }, gate).bearing) < 0.7, 'and turned to face the gate, it points ahead')
  }
}

console.log('countdown labels')
{
  const g = (c) => countdownLabel({ phase: 'grid', countdown: c, raceTime: 0 }), r = (t) => countdownLabel({ phase: 'racing', countdown: 0, raceTime: t })
  check(same([g(3), g(2.4), g(2), g(1.01), g(0.5), g(0)], ['3', '3', '2', '2', '1', 'GO!']), 'grid: 3 - 2 - 1 - GO!')
  check(r(0) === 'GO!' && r(0.89) === 'GO!' && r(0.9) === null && r(30) === null, 'GO! holds 0.9 s after the start, then goes')
  check(countdownLabel({ phase: 'finished', countdown: 0, raceTime: 0.1 }) === null, 'no countdown after the finish')
}

// ── 2. The view ────────────────────────────────────────────────────────────────────────────────────────────────────
const racing = () => ({
  phase: 'racing', countdown: 0, raceTime: 42.5, position: 1, racers: 6, lap: 2, laps: 2, circuit: true, speed: 30, rpm: 0.5, nitro: 2.4, nitroActive: false,
  ability: { kind: 'roar', charge: 1, active: false }, splitDelta: -0.42, heat: { status: 'evading', level: 0.6 }, checkpoint: { bearing: 0.1, distance: 480 }, unit: 'mph',
})
console.log('view')
{
  const v = deriveHud(racing())
  check(v.position === '1/6' && v.lap === '2/2' && v.speed === '67' && v.unit === 'MPH', 'a racing state reads 1/6, 2/2, 67 MPH')
  check(same(v.pips.map((p) => +p.toFixed(2)), [1, 1, 0.4]), 'nitro 2.4 is two full pips and a pip 40% full')
  check(v.ability.name === 'ROAR' && v.ability.ready && !v.ability.active, 'a full ability is ready')
  check(v.heat.visible && v.heat.name === 'EVADING' && near(v.heat.level, 0.6), 'heat: EVADING with its bar')
  check(v.checkpoint.visible && v.checkpoint.text === '0.3 mi' && v.checkpoint.onCourse, 'the checkpoint is shown in miles for mph, and is on course within ±0.2 rad')
  const wild = deriveHud({ ...racing(), rpm: NaN, nitro: 9, ability: { kind: 'agro', charge: -3, active: true }, heat: { status: 'busted', level: 4 }, checkpoint: { bearing: ON_COURSE + 0.5, distance: NaN } })
  check(wild.rpm === 0 && same(wild.pips, [1, 1, 1]) && wild.ability.charge === 0 && !wild.ability.ready && wild.heat.level === 1 && wild.heat.name === 'BUSTED' && !wild.checkpoint.visible, 'NaN, out-of-range and a checkpoint with no distance are clamped, not shown')
  check(deriveHud({ ...racing(), heat: { status: 'clear', level: 0.3 } }).heat.visible === false, 'no heat plate while clear')
  check(deriveHud({ ...racing(), heat: { status: 'cooldown', level: 0.3 } }).heat.name === 'COOLDOWN', 'COOLDOWN')
  check(deriveHud({ ...racing(), rpm: 0.95 }).redline && !deriveHud({ ...racing(), rpm: 0.5 }).redline, 'redline from 90%')
  const f = deriveFinish({ position: 1, racers: 6, totalTime: 125.5, bestLap: 60.25, copsWrecked: 3 }), f2 = deriveFinish({ position: 12, racers: 12, totalTime: 9, bestLap: null, copsWrecked: 0 })
  check(f.place === '1st' && f.of === 'of 6' && f.total === '2:05.50' && f.bestLap === '1:00.25' && f.cops === '3' && f.podium, 'finish card: 1st of 6, 2:05.50, best lap 1:00.25, 3 cops')
  check(f2.place === '12th' && f2.bestLap === '--' && !f2.podium && deriveFinish({ position: 22, racers: 30, totalTime: 1, bestLap: 1, copsWrecked: 0 }).place === '22nd', 'ordinals: 12th, 22nd; no best lap is "--"')
  check(finishActionForKey('KeyR') === 'retry' && finishActionForKey('KeyN') === 'next' && finishActionForKey('KeyF') === 'free' && finishActionForKey('KeyX') === null, 'finish keys R, N, F')
}

// ── 3. The HUD in a DOM ────────────────────────────────────────────────────────────────────────────────────────────
console.log('HUD')
{
  const doc = makeDoc(), mount = new Node('div', doc), actions = []
  const adopted = []
  const hud = raceHud({ mount, document: doc, onAction: (a) => actions.push(a), kit: { adopt: (r) => adopted.push(r) } })
  const root = hud.root
  const text = (cls) => byClass(root, cls).textContent
  check(mount.children.includes(root) && doc.head.find((n) => n.id === 'race-ui-style') && adopted[0] === root, 'it mounts in the panel, adds its style once and hands itself to the kit')
  check(root.hidden, 'hidden until a state arrives')
  check(root.all((n) => n.hasClass?.('plate')).length === 6 && root.all((n) => n.hasClass?.('plate')).every((n) => n.hasClass('vx-card')), 'every plate is a kit card')
  check(root.all((n) => n.hasClass?.('vx-kbd')).map((n) => n.textContent).join() === 'R,N,F', 'the finish keys are named by kit key caps')
  {
    // Each key is named once, inside its own button, and nothing is written under the buttons (the old card repeated a hint line).
    const fin = byClass(root, 'finish'), caps = fin.all((n) => n.hasClass?.('vx-kbd'))
    check(caps.length === 3 && caps.every((k) => k.parent.hasClass('vx-button')), 'finish card: one key cap per button, set inside the button')
    check(fin.all((n) => n.hasClass?.('hint')).length === 0, 'finish card: no hint line under the buttons')
    check(['Retry', 'Next Race', 'Free Roam'].every((w) => fin.textContent.split(w).length === 2), 'finish card: each action is named once')
    const row = byClass(fin, 'actions')
    check(row.parent.children.at(-1) === row, 'finish card: the buttons are the last thing on the card')
  }

  hud.update({ ...racing(), phase: 'grid', countdown: 2.4, raceTime: 0 })
  check(!root.hidden && byClass(root, 'countdown').textContent === '3' && !byClass(root, 'countdown').hidden, 'grid, 2.4 s: the countdown says 3')
  check(byClass(root, 'where').hidden && byClass(root, 'drive').hidden && byClass(root, 'split').hidden, 'the race plates are away while on the grid')
  hud.update({ ...racing(), phase: 'grid', countdown: 0.4, raceTime: 0 })
  check(byClass(root, 'countdown').textContent === '1', 'then 1')
  hud.update({ ...racing(), raceTime: 0.2 })
  check(byClass(root, 'countdown').textContent === 'GO!' && byClass(root, 'countdown').getAttribute('data-go') === 'true' && !byClass(root, 'where').hidden, 'the start: GO! in green, and the plates come up')
  hud.update({ ...racing(), raceTime: 1.5 })
  check(byClass(root, 'countdown').hidden, 'GO! goes after 0.9 s')

  hud.update(racing())
  const plate = (cls) => byClass(root, cls)
  {
    // The frame-pace probe's HUD_REFLOW: raised where a plate is shown or put away, not where a number changes.
    paceProbe.start({ on: true })
    const frame = (t, fn) => { paceProbe.frameStart(t); fn(); paceProbe.frameEnd({}, { steps: 1, eye: [0, 0, 0] }); return paceDump(1).events[0] }
    check(frame(1, () => hud.update({ ...racing(), speed: 31, rpm: 0.7 })) === 0, 'a new speed and RPM raise no HUD_REFLOW (text and a bar, not layout)')
    check(frame(2, () => hud.update({ ...racing(), phase: 'grid', countdown: 2 })) === HUD_REFLOW, 'the plates put away for the grid raise HUD_REFLOW')
    check(frame(3, () => hud.update(racing())) === HUD_REFLOW && frame(4, () => hud.update(racing())) === 0, 'and coming back raises it once, then not again')
  }
  check(text('where').includes('1/6') && text('where').includes('2/2'), 'position and lap are shown')
  check(seenText(root).includes('POSITION 1/6') && seenText(root).includes('LAP 2/2'), 'a circuit against five others reads POSITION 1/6 and LAP 2/2')

  // #704 (the lead's look at Bay to Broadway): a sprint said LAP 1/1, and a race alone said POSITION 1/1. The place
  // is shown only against others, the lap only on a circuit, and the plate goes when it has neither.
  hud.update({ ...racing(), racers: 1, lap: 1, laps: 1, circuit: false })
  check(plate('where').hidden && !/POSITION|LAP|1\/1/.test(seenText(root)), `a sprint alone shows neither POSITION nor LAP (reads "${seenText(root).slice(0, 60)}")`)
  hud.update({ ...racing(), racers: 5, lap: 1, laps: 1, circuit: false })
  check(!plate('where').hidden && seenText(plate('where')) === 'POSITION 1/5', `a sprint against four rivals shows the place and no lap (reads "${seenText(plate('where'))}")`)
  hud.update({ ...racing(), racers: 1, lap: 1, laps: 2, circuit: true })
  check(!plate('where').hidden && seenText(plate('where')) === 'LAP 1/2', `a circuit alone shows the lap and no place (reads "${seenText(plate('where'))}")`)
  hud.update({ ...racing(), racers: 1, lap: 1, laps: 1, circuit: false, phase: 'grid', countdown: 2 })
  check(plate('where').hidden, 'and on the grid the plate is away whatever it would hold')
  const hiddenRule = doc.head.find((n) => n.id === 'race-ui-style').textContent.match(/\.race-hud \[hidden\]\s*\{[^}]*display:\s*none\s*!important/)
  check(!!hiddenRule, 'a part put away stays away in the page: "[hidden]" beats the display its class gives it (.cap, .big)')
  hud.update(racing())
  check(byClass(byClass(root, 'speedo'), 'big').textContent === '67' && text('speedo').includes('MPH'), 'the speed and its unit')
  check(plate('rpm').style.getPropertyValue('--rpm') === '0.500' && plate('rpm').getAttribute('data-redline') === 'false', 'the RPM bar at half')
  const pipFills = root.all((n) => n.tagName === 'I').map((n) => n.style.getPropertyValue('--fill'))
  check(same(pipFills, ['1.000', '1.000', '0.400']), 'three nitro pips: full, full, 40%')
  check(plate('ability').getAttribute('data-ready') === 'true' && text('ability') === 'ROAR', 'the ability ring is ready and says ROAR')
  const arc = root.find((n) => n.hasClass?.('arc'))
  check(arc.getAttribute('stroke-dashoffset') === '0.0', 'a full ability ring has no gap')
  check(plate('split').getAttribute('data-tone') === 'ahead' && byClass(plate('split'), 'big').textContent === '-0.42', 'split ahead: green tone, -0.42')
  hud.update({ ...racing(), splitDelta: 1.07 })
  check(plate('split').getAttribute('data-tone') === 'behind' && byClass(plate('split'), 'big').textContent === '+1.07', 'split behind: red tone, +1.07')
  // #704 (the lead's look at 2110 m): with no best run to compare against the plate said "--" for the whole race.
  hud.update({ ...racing(), splitDelta: null })
  check(plate('split').hidden && !/SPLIT|--/.test(seenText(root)) && !deriveHud({ ...racing(), splitDelta: null }).showSplit && !deriveHud({ ...racing(), splitDelta: NaN }).showSplit, `no delta, no split plate (reads "${seenText(root).slice(0, 50)}")`)
  hud.update({ ...racing(), splitDelta: 0 })
  check(!plate('split').hidden && deriveHud({ ...racing(), splitDelta: 0 }).showSplit && byClass(plate('split'), 'big').textContent === '0.00', 'a delta of exactly 0 is a delta: the plate shows, level')
  hud.update({ ...racing(), splitDelta: 1.07 })
  check(byClass(plate('heat'), 'vx-lamp').getAttribute('data-vx-light') === 'accent' && byClass(plate('heat'), 'vx-badge'), 'the heat status is a kit badge with a lamp')
  check(!plate('heat').hidden && plate('heat').getAttribute('data-status') === 'evading' && byClass(plate('heat'), 'name').textContent === 'EVADING', 'heat plate: EVADING')
  hud.update({ ...racing(), heat: { status: 'busted', level: 0.8 } })
  check(plate('heat').getAttribute('data-status') === 'busted' && byClass(plate('heat'), 'name').textContent === 'BUSTED' && byClass(plate('heat'), 'vx-lamp').getAttribute('data-vx-light') === 'stop', 'heat plate: BUSTED, the lamp red')
  hud.update({ ...racing(), heat: { status: 'clear', level: 0 } })
  check(plate('heat').hidden, 'heat plate goes when clear')
  check(!plate('guide').hidden && text('dist') === formatDistance(480, 'mph') && plate('guide').getAttribute('data-on-course') === 'true', 'checkpoint chevron and distance')
  hud.update({ ...racing(), checkpoint: { bearing: -1.2, distance: 90 } })
  check(plate('guide').getAttribute('data-on-course') === 'false' && plate('chevron').style.getPropertyValue('--bearing') === '-1.200', 'turned off course: the chevron turns with the bearing')
  hud.update({ ...racing(), checkpoint: null })
  check(plate('guide').hidden, 'no checkpoint, no chevron')

  // Writes follow change, not frames.
  hud.update(racing()); const before = writes
  for (let i = 0; i < 5; i++) hud.update(racing())
  check(writes === before, 'the same state five more times writes nothing to the DOM')

  // The finish.
  check(plate('finish').hidden, 'no finish card while racing')
  hud.update({ ...racing(), phase: 'finished' })
  check(plate('finish').hidden && byClass(root, 'where').hidden, 'finished but with no result yet: the plates go, no card')
  hud.finish({ position: 2, racers: 6, totalTime: 83.4, bestLap: 40.1, copsWrecked: 2 })
  const card = plate('finish')
  const dds = card.all((n) => n.tagName === 'DD').map((n) => n.textContent)
  check(!card.hidden && text('place') === '2nd' && same(dds, ['1:23.40', '40.10', '2']), 'finish card: 2nd, 1:23.40, best lap 40.10, 2 cops wrecked')
  hud.update({ ...racing(), phase: 'finished' })
  check(!plate('finish').hidden, 'an update that still says finished keeps the card')
  for (const [action, label] of [['retry', 'Retry'], ['next', 'Next Race'], ['free', 'Free Roam']]) {
    const b = byAttr(card, 'data-action', action)
    b.click()
    check(byClass(b, 'name').textContent === label && b.textContent === `${{ retry: 'R', next: 'N', free: 'F' }[action]}${label}` && b.hasClass('vx-button') && actions.at(-1) === action, `the ${label} key makes "${action}"`)
  }
  actions.length = 0
  check(hud.handleKey('KeyR') && hud.handleKey('KeyN') && hud.handleKey('KeyF') && same(actions, ['retry', 'next', 'free']), 'R, N and F do the same from the keyboard')
  check(!hud.handleKey('KeyQ') && actions.length === 3, 'other keys are not taken')
  hud.update({ ...racing(), raceTime: 0.1, lap: 1 })
  check(plate('finish').hidden && !hud.handleKey('KeyR') && actions.length === 3, 'a retry (racing again) takes the card away and its keys with it')
  // Alone, the card says the race is done, not "1st of 1" (#704).
  hud.finish({ position: 1, racers: 1, totalTime: 83.4, bestLap: null, copsWrecked: 0 })
  check(seenText(byClass(plate('finish'), 'card')).startsWith('Finished Total time') && !/1st|of 1/.test(seenText(plate('finish'))) && plate('finish').getAttribute('data-podium') === 'false', `alone, the finish card says Finished, with no place (reads "${seenText(plate('finish')).slice(0, 40)}")`)
  hud.finish({ position: 2, racers: 6, totalTime: 83.4, bestLap: 40.1, copsWrecked: 2 })
  check(seenText(plate('finish')).startsWith('2nd of 6'), 'and against others it says the place again')

  // #704 (the lead's look at the finish): the race stops calling `update` at the line, so the plates of its last frame
  // (the "12 m" arrow, the speed, the split) stayed up behind the card; a sprint showed "Best lap --".
  const plateNames = ['where', 'split', 'drive', 'heat', 'guide', 'countdown']
  {
    const speedo = () => hud.root.find((n) => n.hasClass?.('speedo'))
    hud.update({ ...racing(), showSpeedo: false })
    check(speedo().hidden === true, 'Show speedometer off: the race speedometer is put away')
    hud.update(racing())
    check(speedo().hidden === false, 'and a state that says nothing of it shows it')
  }
  hud.update({ ...racing(), racers: 5, circuit: false, unit: 'kmh', checkpoint: { bearing: 0.1, distance: 12 } })
  check(plateNames.every((c) => !plate(c).hidden || c === 'countdown') && text('dist') === '12 m', 'racing, 12 m from the last gate: its plates and arrow are up')
  hud.finish({ position: 1, racers: 5, totalTime: 292.03, bestLap: null, copsWrecked: 0 })
  check(plateNames.every((c) => plate(c).hidden), `at the line every race plate is put away, the stale arrow too (${plateNames.filter((c) => !plate(c).hidden).join(', ') || 'all away'})`)
  check(!/12 m/.test(seenText(root)) && !/POSITION|SPLIT|KM\/H|MPH|ZONE/.test(seenText(root)), `and the finish card is all that reads (reads "${seenText(root).slice(0, 80)}")`)
  check(!/Best lap/.test(seenText(plate('finish'))) && /Total time/.test(seenText(plate('finish'))), `a sprint's card has no best lap row (reads "${seenText(plate('finish')).slice(0, 70)}")`)
  hud.update({ ...racing(), raceTime: 0.1, lap: 1 })
  hud.finish({ position: 1, racers: 5, totalTime: 292.03, bestLap: 71.5, copsWrecked: 0 })
  check(/Best lap 1:11.50/.test(seenText(plate('finish'))), `and a circuit's card has it (reads "${seenText(plate('finish')).slice(0, 70)}")`)
  hud.update({ ...racing(), racers: 5, circuit: false, raceTime: 0.1 })
  hud.update({ ...racing(), racers: 5, circuit: true, laps: 2, raceTime: 0.1 })
  hud.finish({ position: 1, racers: 5, totalTime: 292.03, bestLap: null, copsWrecked: 0 })
  check(/Best lap --/.test(seenText(plate('finish'))), 'a circuit with no lap timed says "--" there, the row kept')
  check(deriveFinish({ position: 1, racers: 2, totalTime: 9, bestLap: 4, copsWrecked: 0 }).showBestLap && !deriveFinish({ position: 1, racers: 2, totalTime: 9, bestLap: 4, copsWrecked: 0 }, false).showBestLap, 'a finish with no word of the course shows a best lap only if there is one; the course says otherwise')
  hud.update({ ...racing(), raceTime: 0.1, lap: 1 })
  hud.update({ ...racing(), raceTime: 0.1, lap: 1 })
  hud.destroy()
  check(!mount.children.includes(root), 'destroy takes it out')

  // A finish that arrives before any frame (a restored race) shows the card, not an empty screen.
  {
    const fresh = raceHud({ mount: new Node('div', doc), document: doc })
    fresh.finish({ position: 1, racers: 2, totalTime: 10, bestLap: null, copsWrecked: 0 })
    check(!fresh.root.hidden && !byClass(fresh.root, 'finish').hidden && byClass(fresh.root, 'where').hidden, 'finish() before any update shows the card over no plates')
  }

  // Two HUDs on one page add one style.
  raceHud({ mount, document: doc }); check(doc.head.all((n) => n.id === 'race-ui-style').length === 1, 'the style is added once per page')
}

// ── 4. The minimap's race layer ────────────────────────────────────────────────────────────────────────────────────
console.log('minimap layer')
const recorder = () => {
  const calls = [], sets = []
  const ctx = new Proxy({}, {
    get: (_t, name) => (name === 'calls' ? calls : name === 'sets' ? sets : (...args) => { calls.push([name, ...args]) }),
    set: (_t, name, value) => { sets.push([name, value]); return true },
  })
  return ctx
}
const count = (ctx, name) => ctx.calls.filter((c) => c[0] === name).length
const map = { project: (x, z) => [x, z], pxPerMetre: 1, bounds: { cx: 0, cy: 0, r: 100 } }
const base = () => ({
  route: [{ x: -50, z: 0 }, { x: 0, z: 40 }, { x: 50, z: 0 }], loop: false, checkpoints: [{ x: 10, z: 10 }, { x: 40, z: -20 }, { x: 60, z: 60 }], next: 0,
  rivals: [{ x: 5, z: 5 }, { x: -30, z: 20, color: '#fff' }, { x: 500, z: 500 }], cops: [{ x: 20, z: -30, yaw: 0, range: 40, fov: 1, alert: false }], markers: [{ x: 0, z: -10, kind: 'shortcut', broken: false }, { x: 10, z: -10, kind: 'breaker', broken: true }], time: 0,
})
{
  const ctx = recorder(), d = drawRaceMapLayer(ctx, map, base())
  check(d.route && count(ctx, 'stroke') >= 2 && ctx.calls.filter((c) => c[0] === 'lineTo').length >= 2, 'the route is a stroked ribbon (edge and body)')
  check(ctx.sets.some(([k, v]) => k === 'strokeStyle' && v === RACE_MAP_COLORS.ribbon), 'in the ribbon colour')
  check(d.checkpoints === 2, 'only the next two checkpoints are drawn')
  check(d.rivals === 2, 'rivals on the map are dots; one outside the disc is skipped')
  check(d.cops === 1 && d.cones === 1, 'a cop has an icon and a vision cone')
  const cone = ctx.calls.find((c) => c[0] === 'arc' && c[4] === -Math.PI / 2 - 0.5 && c[5] === -Math.PI / 2 + 0.5)
  check(cone && cone[1] === 0 && cone[2] === 0, 'the cone is a wedge across the cop\'s fov, drawn from the cop')
  check(cone && cone[3] === 40, 'with 40 px of reach at 1 px/m for a 40 m range')
  check(d.markers === 2, 'both the shortcut and breaker markers are drawn')
  check(ctx.calls.filter((c) => c[0] === 'moveTo' || c[0] === 'lineTo').length > 0 && ctx.sets.some(([k, v]) => k === 'globalAlpha' && v === 0.55), 'a broken one is dimmed')
  check(count(ctx, 'save') === count(ctx, 'restore'), 'every save is restored')
  const clip = ctx.calls.findIndex((c) => c[0] === 'clip'), firstStroke = ctx.calls.findIndex((c) => c[0] === 'stroke' || c[0] === 'fill')
  check(count(ctx, 'clip') === 1 && clip > 0 && clip < firstStroke && same(ctx.calls[clip - 1], ['arc', 0, 0, 100, 0, Math.PI * 2]), 'everything is clipped to the map\'s disc before anything is drawn')
  const free = recorder(); drawRaceMapLayer(free, { ...map, bounds: null }, base())
  check(count(free, 'clip') === 0, 'with no disc there is no clip (the caller clips a rectangle itself)')
}
{
  // A place behind the camera (project gives null) is left out, and breaks the ribbon rather than joining across it.
  const gone = (bad) => ({ ...map, project: (x, z) => (bad(x, z) ? null : [x, z]) })
  const ctx = recorder()
  const d = drawRaceMapLayer(ctx, gone((x) => x === 7), {
    ...base(), route: [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 7, z: 5 }, { x: 20, z: 0 }], checkpoints: [{ x: 7, z: 1 }, { x: 8, z: 1 }], rivals: [{ x: 7, z: 2 }, { x: 9, z: 2 }], cops: [{ x: 7, z: 3, yaw: 0, range: 20, fov: 1, alert: false }], markers: [{ x: 7, z: 4, kind: 'breaker', broken: false }],
  })
  const body = ctx.calls.filter((c) => c[0] === 'moveTo' || c[0] === 'lineTo').slice(0, 3).map((c) => c[0])
  check(same(body, ['moveTo', 'lineTo', 'moveTo']), 'a null point breaks the ribbon: the far side starts a new stroke')
  check(d.rivals === 1 && d.cops === 0 && d.cones === 0 && d.markers === 0 && d.checkpoints === 1, 'rivals, cops, markers and the next checkpoint that cannot be projected are left out')
  const heading = recorder(); const h = drawRaceMapLayer(heading, gone((x, z) => z === -1 && x === 0), { ...base(), route: [], markers: [], rivals: [], checkpoints: [], cops: [{ x: 0, z: 0, yaw: 0, range: 20, fov: 1, alert: false }] })
  check(h.cops === 0, 'a cop whose heading cannot be projected is skipped, not drawn pointing nowhere')
}
{
  // Laps: the checkpoint after the last is the first.
  const cps = [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 20, z: 0 }], only = { ...base(), route: [], markers: [], rivals: [], cops: [], checkpoints: cps, next: 2 }
  check(drawRaceMapLayer(recorder(), map, { ...only, loop: true }).checkpoints === 2 && drawRaceMapLayer(recorder(), map, { ...only, loop: false }).checkpoints === 1, 'on a lapped course the next two wrap past the last; on a point-to-point one they stop')
  check(drawRaceMapLayer(recorder(), map, { ...only, loop: true, checkpoints: [cps[0]], next: 0 }).checkpoints === 1, 'one checkpoint is drawn once, not twice')
}
{
  // The flash: the cop's colour changes with the race clock.
  const colorAt = (t) => { const ctx = recorder(); drawRaceMapLayer(ctx, map, { ...base(), route: [], markers: [], rivals: [], checkpoints: [], time: t }); return ctx.sets.filter(([k]) => k === 'fillStyle').at(-1)[1] }
  check(copFlash(0, false) === 'red' && copFlash(0.34, false) === 'blue' && copFlash(0.17, true) === 'blue', 'police flash red and blue; an alert one at twice the rate')
  check(colorAt(0) === RACE_MAP_COLORS.copRed && colorAt(0.34) === RACE_MAP_COLORS.copBlue && colorAt(0.67) === RACE_MAP_COLORS.copRed, 'the cop icon alternates red and blue as the clock runs')
  const alertCtx = recorder(); drawRaceMapLayer(alertCtx, map, { ...base(), route: [], markers: [], rivals: [], checkpoints: [], cops: [{ x: 0, z: 0, yaw: 0, range: 30, fov: 1, alert: true }] })
  check(alertCtx.sets.some(([k, v]) => k === 'globalAlpha' && v === 0.3), 'an alert cop\'s cone is filled stronger')
  // The cone follows the heading: yaw 90° (east) rotates the canvas a quarter turn clockwise.
  const east = recorder(); drawRaceMapLayer(east, map, { ...base(), route: [], markers: [], rivals: [], checkpoints: [], cops: [{ x: 0, z: 0, yaw: Math.PI / 2, range: 30, fov: 1, alert: false }] })
  check(east.calls.some((c) => c[0] === 'rotate' && near(c[1], Math.PI / 2)), 'a cop facing east turns the cone a quarter turn')
  // The map may be turned (the minimap keeps the player's heading up): the cone turns with it.
  const turned = { ...map, project: (x, z) => [-z, x] } // the map is turned a quarter: north (-z) is drawn pointing right
  const rot = recorder(); drawRaceMapLayer(rot, turned, { ...base(), route: [], markers: [], rivals: [], checkpoints: [], cops: [{ x: 0, z: 0, yaw: 0, range: 30, fov: 1, alert: false }] })
  check(rot.calls.some((c) => c[0] === 'rotate' && near(c[1], Math.atan2(1, 0))), 'on a turned map the cone turns with the map, not the world')
}
{
  // An off-map next checkpoint is pinned to the rim; a later one is not.
  const ctx = recorder(), d = drawRaceMapLayer(ctx, map, { ...base(), route: [], markers: [], rivals: [], cops: [], checkpoints: [{ x: 300, z: 0 }, { x: 400, z: 0 }], next: 0 })
  const t = ctx.calls.find((c) => c[0] === 'translate')
  check(d.pinned && d.checkpoints === 1 && t && near(t[1], 93) && near(t[2], 0), 'a next checkpoint off the map is pinned to the rim as an arrow; the one after is left off')
  const none = drawRaceMapLayer(recorder(), map, { ...base(), route: [], markers: [], rivals: [], cops: [], checkpoints: [{ x: 5, z: 5 }], next: 1 })
  check(none.checkpoints === 0 && !none.route, 'with no checkpoint left, none is drawn; a route of fewer than two points is not a ribbon')
  const empty = drawRaceMapLayer(recorder(), { ...map, bounds: null }, { route: [], loop: true, checkpoints: [], next: 0, rivals: [], cops: [], markers: [], time: 0 })
  check(empty.rivals === 0 && empty.cops === 0 && empty.markers === 0, 'an empty race draws nothing and does not throw')
  const loop = recorder(); drawRaceMapLayer(loop, map, { ...base(), loop: true, checkpoints: [], rivals: [], cops: [], markers: [] })
  check(count(loop, 'closePath') >= 2, 'a lapped course closes its ribbon')
}

// ── 5. The Quick Race Selector ─────────────────────────────────────────────────────────────────────────────────────
console.log('race menu')
check(same(COURSES.map((c) => c.id), ['bay-to-broadway', 'neon-alley-circuit', 'hillcrest-free-for-all']) && COURSES[0].name === 'Bay to Broadway' && COURSES[1].laps === 2 && TIMES_OF_DAY.map((t) => t.name).join() === 'Sunset,10 PM Neon,Foggy Dawn', 'the courses file\'s three courses by its ids and names, three times of day')
{
  const c = buildRaceConfig({}, COURSES)
  check(c.course.id === 'bay-to-broadway' && c.timeOfDay.hour === 22 && !c.weather.wet && c.ability === 'zone' && c.traffic.density === 0.66 && c.police.level === 'medium', 'the default config, on the first course')
  const n = normalizeSelection({ course: 'nope', time: 7, weather: 'snow', ability: 'roar', traffic: 'high', extra: 1 }, COURSES)
  check(n.course === 'bay-to-broadway' && n.time === DEFAULT_SELECTION.time && n.weather === 'dry' && n.ability === 'roar' && n.traffic === 'high' && !('extra' in n), 'a value that is not a choice falls back to its default')
  check(same(normalizeSelection(null, COURSES), { course: 'bay-to-broadway', ...DEFAULT_SELECTION }) && same(normalizeSelection('x', COURSES), normalizeSelection(null, COURSES)), 'anything but an object gives the defaults')
  check(buildRaceConfig({}, []) === null, 'with no courses there is no config to start')
}
{
  const doc = makeDoc(), mount = new Node('div', doc), started = [], opens = []
  const menu = raceMenu({ mount, document: doc, courses: COURSES, onStart: (c) => started.push(c), onOpenChange: (o) => opens.push(o) })
  const dialog = menu.root
  const radios = (name) => dialog.all((n) => n.tagName === 'INPUT' && n.name === `race-${name}`)
  check(dialog.tagName === 'DIALOG' && dialog.hasClass('vx-dialog') && mount.children.includes(dialog) && !menu.isOpen, 'a closed kit dialog in the mount')
  check(dialog.all((n) => n.hasClass?.('vx-toggle-group')).length === 6 && dialog.all((n) => n.getAttribute?.('role') === 'radiogroup').length === 6, 'six kit toggle groups of real radios')
  check(radios('course').length === 3 && radios('time').length === 3 && radios('weather').length === 2 && radios('ability').length === 3 && radios('traffic').length === 4 && radios('police').length === 4, 'with every choice in its group')
  check(dialog.all((n) => n.hasClass?.('vx-kbd')).map((n) => n.textContent).join() === 'F6,Enter,Esc', 'its keys are named by kit key caps')
  check(radios('time').find((r) => r.checked).value === 'neon-10pm' && byClass(dialog, 'note').textContent.includes('Embarcadero'), 'the defaults are checked and the course note is shown')

  let prevented = 0
  const f6 = { code: 'F6', preventDefault: () => prevented++ }
  check(menu.handleKey(f6) && menu.isOpen && dialog.open && opens.at(-1) === true && prevented === 1, 'F6 opens it and is taken')
  check(menu.handleKey({ code: 'F6', repeat: true }) && menu.isOpen, 'a held F6 does not flicker it shut')
  check(menu.handleKey(f6) && !menu.isOpen && !dialog.open && opens.at(-1) === false && opens.length === 2, 'F6 again closes it, and the page is told once each way')
  check(!menu.handleKey({ code: 'Escape' }) && !menu.handleKey({ code: 'Enter' }), 'closed, Escape and Enter are not taken (the car\'s keys)')

  menu.open()
  const choose = (name, value) => { const r = radios(name).find((x) => x.value === value); radios(name).forEach((x) => { x.checked = x === r }); r.dispatch('change') }
  choose('course', 'hillcrest-free-for-all'); choose('time', 'foggy-dawn'); choose('weather', 'wet'); choose('ability', 'agro'); choose('traffic', 'high'); choose('police', 'off')
  check(same(menu.selection, { course: 'hillcrest-free-for-all', time: 'foggy-dawn', weather: 'wet', ability: 'agro', traffic: 'high', police: 'off' }), 'picking in each group changes the selection')
  check(byClass(dialog, 'note').textContent.includes('any order'), 'the course note follows the pick')
  const go = dialog.all((n) => n.tagName === 'BUTTON').find((b) => b.textContent === 'Start Race')
  go.click()
  const cfg = started[0]
  check(started.length === 1 && cfg.course.id === 'hillcrest-free-for-all' && cfg.course.laps === 1 && cfg.timeOfDay.hour === 6 && cfg.timeOfDay.fog === 0.75 && cfg.weather.wet && cfg.weather.rain === 0.8 && cfg.ability === 'agro' && cfg.traffic.density === 1 && cfg.police.density === 0 && cfg.police.level === 'off', 'Start Race hands over the resolved config')
  check(!menu.isOpen && !dialog.open && opens.at(-1) === false, 'and closes the menu')
  go.click()
  check(started.length === 1, 'a Start press with the menu shut starts nothing')

  menu.open(); menu.handleKey({ code: 'Escape' })
  check(!menu.isOpen && started.length === 1, 'Escape closes without starting')
  menu.open(); check(menu.handleKey({ code: 'Enter', target: { tagName: 'DIALOG' } }) && started.length === 2 && !menu.isOpen, 'Enter starts it')
  menu.open(); check(!menu.handleKey({ code: 'Enter', target: { tagName: 'BUTTON' } }) && menu.isOpen && started.length === 2, 'Enter on a key presses that key, not the race')
  // #704: F6 then Enter did not start a race in the page. The focus is in the menu's dialog, and the page's input gives
  // no key to a focused dialog, so the menu takes its keys on the dialog itself, and a key it took goes no further.
  {
    const course = radios('course')[0], stopped = []
    const key = (code, target) => dialog.dispatch('keydown', { code, target, preventDefault() {}, stopPropagation() { stopped.push(code) } })
    menu.close(); menu.open(); key('Enter', course)
    check(started.length === 3 && !menu.isOpen && stopped.includes('Enter'), 'Enter pressed with the focus on a course in the dialog starts the race, and goes no further')
    menu.open(); key('F6', course)
    check(!menu.isOpen && stopped.includes('F6'), 'F6 pressed in the dialog closes it, and goes no further (the page\'s F6 would open it again)')
    menu.open(); key('KeyW', course)
    check(menu.isOpen && !stopped.includes('KeyW'), 'other keys in the dialog are left to it')
  }
  const cancel = dialog.all((n) => n.tagName === 'BUTTON').find((b) => b.textContent === 'Cancel'); cancel.click()
  check(!menu.isOpen && started.length === 3, 'Cancel closes it')
  menu.open(); dialog.open = false; dialog.dispatch('close') // the browser closed it (Escape in a native dialog)
  check(!menu.isOpen && opens.at(-1) === false, 'a close by the browser itself is followed')
  menu.select({ weather: 'dry', ability: 'nope' })
  check(menu.selection.weather === 'dry' && menu.selection.ability === 'agro' && radios('weather').find((r) => r.checked).value === 'dry', 'select() changes picks from code, ignoring a bad one')

  const listeners = new Map(), target = { addEventListener: (t, f) => listeners.set(t, f), removeEventListener: (t) => listeners.delete(t) }
  const stop = menu.attach(target)
  listeners.get('keydown')({ code: 'F6', preventDefault() {} })
  check(menu.isOpen && listeners.has('keydown'), 'attach() listens for F6 on the window')
  stop(); check(!listeners.has('keydown'), 'and lets go when told')
  menu.destroy(); check(!mount.children.includes(dialog) && !menu.isOpen, 'destroy takes it out')
}

console.log(failures.length ? `\n${failures.length} FAILED` : '\nall racing-ui checks passed')
process.exit(failures.length ? 1 : 0)
