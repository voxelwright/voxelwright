// Client-side RDR2/GTA 6 social interaction & living-city HUD tests (#164):
//   1. Target acquisition: 6 m (60-cell) radius, 70° forward cone, vertical bounds, self-exclusion, witness priority.
//   2. Auto-hiding HUD rules: completely hidden at rest, while driving, typing, first view, or map/wheel open;
//      contextual `[G] Greet · [H] Antagonize` + `[F] Defuse` after antagonism + `[F] Intercept` on active witness;
//      body-box overlap avoidance keeps prompt clear of the character's box.
//   3. Offline 0 ms Greet/Antagonize/Defuse escalation, 3D overhead speech pill injection (`observeLocal`),
//      and `[Enter] Talk` Mind escalation callback.
//   4. Live `POST /world/social` & `GET /world/city` round-trip against `serve.ts`: calm auto-hide, greet/antagonize
//      escalation, non-omniscient witness alert auto-show, and `[F]` witness interception auto-hide.
//   5. Zero key-binding collisions against `engine/page/keys.ts` (`OWN`/`YIELDED`, never `FREE`) and passthrough when idle.
//
//   node engine/test/social-ui.mjs
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { standsBy } from '../page/eye.ts'
import { cappedVerticalFovDeg } from '../page/fov.ts'
import { FREE, OWN, YIELDED } from '../page/keys.ts'
import { plainSight } from '../page/plain-sight.ts'
import {
  LATE_GREETING_MS,
  SOCIAL_CLOSE,
  SOCIAL_CONE_DEG,
  SOCIAL_KEYS,
  SOCIAL_LAYOUT_MAX_AGE_MS,
  SOCIAL_RANGE_CELLS,
  createLocalBarks,
  createSocial,
  localDistrictTone,
  selectSocialTarget,
} from '../page/social.ts'
import { serve } from './kit.mjs'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

/** Minimal DOM mock sufficient to verify visibility, attributes, clicks, style vars, and body avoidance in Node. */
function createMockDom() {
  class MockEl {
    constructor(tag, doc) {
      this.tagName = tag.toUpperCase()
      this.ownerDocument = doc
      this.id = ''
      this.className = ''
      this.hidden = false
      this.type = ''
      this.dataset = {}
      this.children = []
      this.parentElement = null
      this.attrs = new Map()
      this.listeners = new Map()
      this.props = new Map()
      this._text = ''
      this._rect = { left: 500, top: 650, right: 780, bottom: 696, width: 280, height: 46 }
      this.style = {
        setProperty: (k, v) => this.props.set(k, v),
        getPropertyValue: (k) => this.props.get(k) ?? '',
      }
    }
    get textContent() {
      if (this.children.length === 0) return this._text
      return this._text + this.children.map((c) => c.textContent).join('')
    }
    set textContent(v) {
      this._text = String(v ?? '')
      this.children.length = 0
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue
        n.parentElement = this
        this.children.push(n)
      }
    }
    remove() {
      if (!this.parentElement) return
      const i = this.parentElement.children.indexOf(this)
      if (i >= 0) this.parentElement.children.splice(i, 1)
      this.parentElement = null
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)) }
    getAttribute(k) { return this.attrs.get(k) ?? null }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? []
      list.push(fn)
      this.listeners.set(type, list)
    }
    click() {
      for (const fn of this.listeners.get('click') ?? []) fn({ stopPropagation() {} })
    }
    blur() {}
    contains(other) { for (let e = other; e; e = e.parentElement) if (e === this) return true; return false }
    // (As a browser says it: the pill's shift is a translate, so its box moves with it.)
    getBoundingClientRect() {
      const dx = parseFloat(this.props.get('--soc-dx')) || 0, dy = parseFloat(this.props.get('--soc-dy')) || 0
      const r = this._rect
      return { ...r, left: r.left + dx, right: r.right + dx, top: r.top + dy, bottom: r.bottom + dy }
    }
    query(pred) {
      for (const c of this.children) {
        if (pred(c)) return c
        const hit = c.query(pred)
        if (hit) return hit
      }
      return null
    }
    queryAll(pred, out = []) {
      for (const c of this.children) {
        if (pred(c)) out.push(c)
        c.queryAll(pred, out)
      }
      return out
    }
  }

  const doc = {
    visibilityState: 'visible',
    activeElement: null,
    head: null,
    body: null,
    createElement(tag) { return new MockEl(tag, doc) },
    getElementById(id) { return doc.head.query((e) => e.id === id) || doc.body.query((e) => e.id === id) },
    querySelector(sel) { return sel.startsWith('#') ? doc.getElementById(sel.slice(1)) : null },
    querySelectorAll(sel) {
      if (sel.startsWith('#') && !sel.includes(' ')) {
        const hit = doc.getElementById(sel.slice(1))
        return hit ? [hit] : []
      }
      if (sel === '#realm .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive)') {
        const act = doc.body.query((e) => e.id === 'realm')?.query((e) => e.className.split(/\s+/).includes('act'))
        return act ? act.queryAll((e) => e.className.split(/\s+/).some((c) => ['use', 'shoot', 'reload', 'aim', 'up', 'down', 'walks', 'toolkey', 'drive'].includes(c))) : []
      }
      if (sel === '[data-panel="summon"] button') {
        const panel = doc.body.query((e) => e.dataset.panel === 'summon')
        return panel ? panel.queryAll((e) => e.tagName === 'BUTTON') : []
      }
      const panelMatch = /^\[data-panel="([^"]+)"\]$/.exec(sel)
      if (panelMatch) return doc.body.queryAll((e) => e.dataset.panel === panelMatch[1])
      return []
    },
  }
  doc.head = new MockEl('head', doc)
  doc.body = new MockEl('body', doc)
  const mount = doc.createElement('div')
  mount.dataset.panel = 'social'
  doc.body.append(mount)
  return { doc, mount }
}

/** Minimal Input mode stack matching `engine/page/input.ts` dispatch semantics. */
function createMockInput() {
  const stack = []
  return {
    push(mode) {
      stack.push(mode)
      return () => {
        const i = stack.indexOf(mode)
        if (i >= 0) stack.splice(i, 1)
      }
    },
    press(code, repeat = false) {
      for (let i = stack.length - 1; i >= 0; i--) {
        const handled = stack[i].key?.(code, { code, repeat })
        if (handled === true) return true
        if (stack[i].solid) return false
      }
      return false
    },
  }
}

// ── 1. Target Acquisition & Cone Filtering ───────────────────────────────────
console.log('1. Target acquisition (6 m radius, 70° view cone, witness priority)')
{
  // Observer at (0, 0, 0) facing north (-z, yaw = 0).
  const obs = { at: [0, 0, 0], forward: [0, 0, -1], yaw: 0 }

  const behind = { id: 'npc-behind', name: 'Behind', at: [0, 0, 20], remote: false }
  const tooFar = { id: 'npc-far', name: 'Far', at: [0, 0, -(SOCIAL_RANGE_CELLS + 5)], remote: false }
  const outOfCone = { id: 'npc-side', name: 'Side', at: [30, 0, -25], remote: false } // ~50.2° off axis (> 35°)
  const onRoof = { id: 'npc-roof', name: 'Roof', at: [0, 60, -20], remote: false }
  const selfAtOrigin = { id: 'npc-self', name: 'Self', at: [0, 0, 0], remote: false }

  check(
    selectSocialTarget(obs, [behind, tooFar, outOfCone, onRoof, selfAtOrigin]) === null,
    `rejects NPCs behind, beyond ${SOCIAL_RANGE_CELLS} cells (6 m), outside ${SOCIAL_CONE_DEG}° cone, >3.5 m vertical, or at self origin`,
  )

  const aheadNear = { id: 'npc-near', name: 'Near', at: [2, 0, -25], remote: false }
  const aheadMid = { id: 'npc-mid', name: 'Mid', at: [-4, 0, -45], remote: false }
  const picked = selectSocialTarget(obs, [behind, aheadMid, aheadNear, outOfCone])
  check(
    picked?.candidate.id === 'npc-near' && picked.distanceM > 2 && picked.angleDeg < 10,
    `locks nearest NPC in forward 70° cone (${picked?.candidate.id}, ${picked?.distanceM} m, ${picked?.angleDeg}°)`,
  )

  // Witness slightly further in cone still gets priority when within 6 m.
  const wit = { id: 'rule/witness', name: 'Witness', at: [0, 0, -30], remote: true }
  const pickedWit = selectSocialTarget(obs, [aheadNear, wit], { witnessIds: new Set(['rule/witness']) })
  check(
    pickedWit?.candidate.id === 'rule/witness' && pickedWit.isWitness === true,
    'prioritizes active reporting witness inside the forward cone',
  )
}

// ── G as the greeting goes (#3216) ───────────────────────────────────────────
// The prompt leaves in the frame its walker steps out of reach, and a person's press lands 200 to 500 ms after what they
// saw: the page's own G under this one (a car by valet) must not get it.
console.log('G as the greeting goes')
{
  const input = createMockInput(), { mount } = createMockDom()
  let nowMs = 10_000, ordered = 0, grip = false, picked = 0
  const fallen = new Set(), me = [0, 0, 0]
  input.push({ name: 'moving', key: (code) => code === 'KeyG' && ++ordered > 0 })
  // hands.ts takes G while something is held or in reach. Registered before this, so under it: only suppressKey lets it through.
  const popHands = input.push({ name: 'offered', key: (code) => code === 'KeyG' && grip && ++picked > 0 })
  const social = createSocial({ mount, input, observer: () => ({ at: me, forward: [0, 0, -1], yaw: 0 }), now: () => nowMs, pollMs: 0, candidates: () => world, isAway: (who) => fallen.has(who.seed), suppressKey: (code) => code === 'KeyG' && grip })
  const greeted = () => social.lastResult
  const walker = { at: [0, 0, -30], yaw: 0, seed: 77, name: 'Passer-by' }
  let about = true, world = []
  // (Whole milliseconds, so that an edge is an edge.)
  const step = () => { nowMs += 16; walker.at[2] -= 13 / 60; social.observeLocal(about ? [walker] : []); social.frame(nowMs) }
  /** Whether G orders a car, pressed this long after a walker going off at 1.3 m/s has lost the greeting. */
  const orders = (ms) => {
    walker.at[2] = -50; step()
    while (social.promptVisible) step()
    for (const end = nowMs + ms; nowMs + 16 <= end;) step()
    const was = ordered
    input.press('KeyG')
    return ordered > was
  }
  check(input.press('KeyG') && ordered === 1, 'G with nobody near orders a car')
  step()
  check(social.promptVisible && input.press('KeyG') && ordered === 1, 'G with the greeting up orders none')
  const late = [0, 100, 200, 300, 400].filter(orders)
  check(late.length === 0, `nor does G within 500 ms of the greeting leaving (it did at ${late.join(', ') || 'none'} ms)`)
  check(orders(1500), 'G 1.5 s after it has gone orders one')
  /** The greeting just gone, its walker still in the street; then `then`, and G this long after. */
  const lose = () => { walker.at[2] = -50; walker.at[1] = 0; walker.inCar = false; walker.down = 0; about = true; fallen.clear(); me.fill(0); step(); while (social.promptVisible) step(); return nowMs }
  const pressAt = (ms, then = () => {}) => {
    const gone = lose(), was = { ordered, greeted: greeted() }
    then()
    for (; nowMs + 16 <= gone + ms;) step()
    nowMs = gone + ms
    input.press('KeyG')
    return `${ordered > was.ordered ? 'orders' : 'no car'}, ${greeted() !== was.greeted ? 'greets' : 'no greeting'}`
  }
  const edge = [pressAt(480), pressAt(520)]
  check(edge[0] === 'no car, greets' && edge[1] === 'orders, no greeting', `480 ms after, G greets them; 520 ms after it orders (${edge.join('; ')})`)
  const exact = [pressAt(499), pressAt(500)]
  check(exact[0] === 'no car, greets' && exact[1] === 'orders, no greeting', `499 ms after is the last it greets at, and at 500 ms it orders (${exact.join('; ')})`)
  {
    pressAt(200)
    const was = { ordered, greeted: greeted() }
    input.press('KeyG')
    check(ordered === was.ordered + 1 && greeted() === was.greeted, 'a second press right after that greeting orders a car')
  }
  const gone = { 'out of the street': () => { about = false }, 'in a car': () => { walker.inCar = true }, 'down or dead': () => { fallen.add(77) }, 'lying down': () => { walker.down = 1 }, 'ten metres up': () => { walker.at[1] = 100 }, 'left 12 m behind': () => { me[2] = 70 } }
  for (const [how, then] of Object.entries(gone)) {
    const now = pressAt(200, then), was = ordered
    input.press('KeyG')
    const twice = ordered - was, later = pressAt(520, then)
    check(now === 'no car, no greeting' && twice === 1 && later === 'orders, no greeting', `with them ${how}, G within 500 ms does nothing, a second one right after orders, and so does one after that time (${now}; ${twice} ordered; ${later})`)
  }
  grip = true
  const held = pressAt(200)
  check(picked === 1 && held === 'no car, no greeting', `reaching for something, G within 500 ms picks it up (${picked} picked up; ${held})`)
  popHands()
  // As the page has them the rule is over this one: the thing is taken there, and this is never asked.
  const popOver = input.push({ name: 'offered', key: (code) => code === 'KeyG' && grip && ++picked > 0 })
  const over = pressAt(200)
  check(picked === 2 && over === 'no car, no greeting', `and with that rule over this one (${picked} picked up; ${over})`)
  popOver(); grip = false
  // Somebody of a shared world, known by what it says of them: as near as a step or two more, and no further.
  {
    about = false
    const who = { id: 'town/ada', name: 'Ada', at: [0, 0, -50], remote: true, seed: 5 }
    const far = (then) => { world = [who]; who.at = [0, 0, -50]; fallen.clear(); me.fill(0); walker.at[2] = -900; nowMs += 1000; social.observeLocal([]); social.frame(nowMs); who.at = [0, 0, -61]; social.frame(nowMs += 16); then(); const was = { ordered, greeted: greeted() }; input.press('KeyG'); return `${ordered > was.ordered ? 'orders' : 'no car'}, ${asked.length ? 'greets' : 'no greeting'}` }
    const asked = [], act = social.act
    social.act = (...a) => { asked.push(a); return Promise.resolve(null) }
    const near = far(() => {}); asked.length = 0
    const away = { '100 m off': () => { who.at = [0, 0, -1000] }, '10 m up': () => { who.at = [0, 100, -61] }, 'down or riding': () => { fallen.add(5) }, 'gone': () => { world = [] } }
    const got = Object.entries(away).map(([how, then]) => { asked.length = 0; return [how, far(then)] })
    social.act = act; world = []
    check(near === 'no car, greets' && got.every(([, g]) => g === 'no car, no greeting'), `someone of a shared world just out of reach is greeted (${near}), and not ${got.map(([how, g]) => `${how} (${g})`).join(', ')}`)
  }
  // Gone from the street or out of range in the very last frame, in which the page looks and the prompt is drawn at one time.
  for (const [order, tick] of Object.entries({ 'looked for first': (list) => { social.observeLocal(list); social.frame(nowMs) }, 'drawn first': (list) => { social.frame(nowMs); social.observeLocal(list) } })) {
    const last = (list) => {
      about = true; fallen.clear(); me.fill(0); Object.assign(walker, { inCar: false, down: 0 }); walker.at = [0, 0, -50]
      nowMs += 1000; for (let i = 0; i < 3; i++) { nowMs += 16; tick([walker]) }
      walker.at = [0, 0, -60.1]; for (let i = 0; i < 2; i++) { nowMs += 16; tick([walker]) }
      const up = social.promptVisible
      nowMs += 440; walker.at = [0, 0, -89.97]; tick([walker])
      nowMs += 16; const then = list(); tick(then)
      const was = { ordered, greeted: greeted() }
      input.press('KeyG')
      return `${up ? 'still up' : ordered > was.ordered ? 'orders' : 'no car'}, ${greeted() !== was.greeted ? 'greets' : 'no greeting'}`
    }
    const got = [last(() => [walker]), last(() => []), last(() => [{ ...walker, at: [0, 0, -91] }])]
    check(got.join() === ['no car, greets', 'no car, no greeting', 'no car, no greeting'].join(), `${order}: 8.997 m off they are greeted, and not once gone or 9.1 m off in the next frame (${got.join('; ')})`)
  }
  const h = [lose(), input.press('KeyH')]
  check(h[1] === false, 'H after the greeting has gone is left alone')
  social.destroy()
}

// ── Somebody close beside the runner, in the middle of the picture (#2061) ───
// The cone is measured from the body and the picture is taken from behind and to the right of it, so somebody a metre to the
// right of the runner stood in the middle of the picture with no prompt. The eye here is where person.ts puts it.
console.log('Close beside the runner')
{
  const had = globalThis.matchMedia
  globalThis.matchMedia = () => ({ matches: false })
  const { behindAt } = await import('../page/person.ts')
  const PITCH = -0.06, turn = (deg) => (deg * Math.PI) / 180
  /** The eye behind a body at the origin that looks `yaw` (degrees), on a screen of this shape. */
  const eyeAt = (yaw = 0, aspect = 1280 / 720, pitch = PITCH, me = [0, 0, 0]) => {
    const a = turn(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch)
    return { eye: behindAt(me, a, pitch), forward: [Math.sin(a) * cp, sp, -Math.cos(a) * cp], right: [Math.cos(a), 0, Math.sin(a)], up: [-Math.sin(a) * sp, cp, Math.cos(a) * sp], tanHalf: Math.tan(turn(cappedVerticalFovDeg(58, aspect)) / 2) }
  }
  const at = (metres, deg) => [metres * 10 * Math.sin(turn(deg)), 0, -metres * 10 * Math.cos(turn(deg))]
  /** A page with people about a runner: `set` stands them, `look` turns the view. `G` and `H` under the prompt are the page's own. */
  const street = (close = true, more = {}) => {
    const input = createMockInput(), { mount } = createMockDom(), was = { G: 0, H: 0, F: 0 }, fallen = new Set(), undrawn = new Set(), told = new Set(), things = { grip: false, car: false }
    let nowMs = 50_000, folk = [], yaw = 0, aspect = 1280 / 720, pitch = PITCH, looks = 0, solid = () => false, hits = 0, cars = [], world = [], off = false, held = {}, me = [0, 0, 0]
    input.push({ name: 'moving', key: (code) => { const k = code.slice(3); if (!(k in was)) return false; was[k]++; return true } })
    const sight = plainSight((x, y, z) => { const stands = solid(x, y, z); if (stands) hits++; return stands }, (x, z, reach, out) => { cars.forEach((c, i) => { out[i] = c }); return cars.length })
    const social = createSocial({
      mount, input, now: () => nowMs, pollMs: 0, observer: () => ({ at: me, forward: eyeAt(yaw, aspect, pitch).forward, yaw: turn(yaw) }),
      candidates: () => world, canTalk: () => true, isAway: (who) => fallen.has(who.seed), disabled: () => off,
      suppressKey: (code) => (code === 'KeyG' && things.grip) || (code === 'KeyF' && things.car),
      ...more, ...(close ? { close: { eye: () => ({ ...eyeAt(yaw, aspect, pitch, me), ...held }), drawn: () => [...folk, ...world.map((w) => ({ seed: w.seed, who: w.id, at: w.at }))].filter((p) => !undrawn.has(p.seed)), standing: (who) => !told.has(who.seed), clear: (eye, feet) => { looks++; return sight(eye, feet) } } } : {}),
    })
    const self = {
      social, fallen, undrawn, told, things,
      /** The buttons on the prompt, by what they do. */
      get buttons() { return mount.query((e) => e.className === 'vw-social-prompt').children.filter((b) => b.dataset.act && !b.hidden).map((b) => b.dataset.act).join() },
      get hits() { return hits },
      step(ms = 16) { nowMs += ms; social.observeLocal(folk); social.frame(nowMs); return social.target?.candidate.seed ?? null },
      set(...list) { folk = list.map((p, i) => ({ yaw: 0, seed: i + 1, name: 'Resident', ...p })); return self },
      look(y, shape = aspect, p = PITCH) { yaw = y; aspect = shape; pitch = p; return self },
      /** The eye somewhere else than its own place. */
      eye(over) { held = over; return self },
      walls(fn) { solid = fn; return self }, parked(...list) { cars = list; return self }, remote(...list) { world = list; return self }, off(v) { off = v; return self },
      /** What a key does: to whom it speaks, or that it was the page's own. */
      press(key) { const p = was[key], r = social.lastResult; input.press(`Key${key}`); return was[key] > p ? 'page' : social.lastResult !== r ? `${social.lastResult.action} ${social.lastResult.actorId}` : 'nothing' },
      get looks() { return looks }, get seen() { return social.promptVisible },
    }
    return self
  }
  const SHAPES = { '1280 x 720': 1280 / 720, '3384 x 1289': 3384 / 1289 }
  for (const [name, shape] of Object.entries(SHAPES)) {
    const q = at(1, 75), e = eyeAt(0, shape), d = [q[0] - e.eye[0], q[1] + 11 - e.eye[1], q[2] - e.eye[2]], dot = (v) => v[0] * d[0] + v[1] * d[1] + v[2] * d[2]
    const aside = dot(e.right) / dot(e.forward) / e.tanHalf / shape / 2
    const main = street(false).look(0, shape).set({ at: q }), now = street().look(0, shape).set({ at: q })
    const before = [main.step(), main.press('G'), main.press('H')].join(), after = [now.step(), now.seen, now.press('G'), now.press('H')].join()
    check(Math.abs(aside) < 0.05 && before === ',page,page', `${name}: 1 m off at 75° they are ${(aside * 100).toFixed(1)}% of the width from the middle, and the cone has nobody (${before})`)
    check(after === '1,true,greet local:1,antagonize local:1', `${name}: they have the prompt, and G and H are for them (${after})`)
    const facing = street().look(75, shape).set({ at: q })
    check([facing.step(), facing.press('G'), facing.looks].join() === '1,greet local:1,0', `${name}: turned to face them it is the cone that has them, and nothing is looked for`)
  }
  /** Whether somebody alone there has the prompt, by the page as it is and by the cone alone. */
  const one = (p, tune = () => {}) => { const s = street().set(typeof p[0] === 'number' ? { at: p } : p); tune(s); const who = s.step(); return `${who ?? 'nobody'}, G ${s.press('G')}` }
  const NONE = 'nobody, G page'
  const wall = (z0, z1, x0 = -99, x1 = 99) => (x, y, z) => x >= x0 && x < x1 && z >= z0 && z < z1 && y < 40
  const rows = new Float32Array(15 * 4); for (let y = 0; y < 15; y++) rows.set([-9, 9, -22, 22], y * 4)
  const car = (x, z) => ({ of: {}, at: [x, 0, z], rot: [0, Math.SQRT1_2, 0, Math.SQRT1_2], vel: [0, 0, 0], turning: 0, rows, lives: false })
  const side = at(1, 75)
  const never = {
    'not drawn, or still loading': [side, (s) => s.undrawn.add(1)],
    'behind the eye, where that is further on': [side, (s) => s.eye({ eye: [side[0], 16.5, side[2] - 20] })],
    'behind the body': [at(1, 150)],
    'beside the body and a little behind it': [at(1, 91)],
    'above or below the middle of the picture, at its edge': [side, (s) => s.eye({ tanHalf: 0.16 })],
    'left of the runner, out of the middle': [at(1, -75)],
    '1.6 m off': [at(1.6, 75)],
    '1.5 m up': [[side[0], 15, side[2]]],
    'below the picture, through a scope': [side, (s) => s.eye({ tanHalf: 0.05 })],
    'behind a wall': [side, (s) => s.walls(wall(10, 12))],
    'behind a car': [side, (s) => s.parked(car(5, 20))],
    'knocked down or dead': [side, (s) => s.fallen.add(1)],
    'lying down': [[{ at: side, down: 1 }][0]],
    'in a car': [[{ at: side, inCar: true }][0]],
  }
  check(one(side) === '1, G greet local:1', `somebody alone there is greeted (${one(side)})`)
  for (const [how, [p, tune]] of Object.entries(never)) {
    const got = Array.isArray(p) ? one(p, tune) : (() => { const s = street().set(p); tune?.(s); return `${s.step() ?? 'nobody'}, G ${s.press('G')}` })()
    check(got === NONE, `never ${how}: G is the page's (${got})`)
  }
  {
    // (A post in the middle look at them: it is hit, and the looks past it on both sides are not.)
    const post = street().set({ at: side }).walls((x, y, z) => x === 7 && z === 21), trunk = street().set({ at: side }).walls((x, y, z) => x >= 6 && x <= 9 && z >= 20 && z <= 23)
    const got = [post.step(), post.hits, post.press('G'), trunk.step(), trunk.hits > 1].join()
    check(got === '1,1,greet local:1,,true', `a lamp post in the way of one look hides nobody, and a wide trunk there does (${got})`)
    check(one(side, (s) => s.parked(car(60, 0))) === '1, G greet local:1', 'nor does a car elsewhere')
  }
  {
    // One cell thick and slantwise: its cells meet at their edges, and a look at every so often went between them.
    const slant = (x, y, z) => Math.floor(x) + Math.floor(z) === 10 && x >= 12
    let seen = 0, open = 0
    for (let n = 0; n < 200; n++) { const s = street().look(-55).set({ at: at(1.4 + n * 0.0002, 5) }).walls(slant); if (s.step() !== null) seen++; if (s.walls(() => false).step() !== null) open++ }
    check(seen === 0 && open === 200, `a slantwise wall of one cell hides somebody from every one of 200 places (seen from ${seen}; without it ${open})`)
    // Every cell of a line, by another way: whichever a point of it is in, at 4,000 points.
    let missed = 0
    for (let n = 0; n < 60; n++) {
      const eye = [3.3 + n * 0.37, 16.5 - n * 0.11, 40.2 - n * 0.53], feet = [-9.1 + n * 0.29, 0, -4.7 + n * 0.17], asked = new Set(), flat = Math.hypot(feet[0] - eye[0], feet[2] - eye[2])
      plainSight((x, y, z) => { asked.add(`${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`); return false }, () => 0)(eye, feet)
      for (const side of [-2, 0, 2]) {
        const way = [feet[0] - eye[0] - (feet[2] - eye[2]) / flat * side, 11 - eye[1], feet[2] - eye[2] + (feet[0] - eye[0]) / flat * side]
        for (let i = 0; i <= 4000; i++) { const t = i / 4000; if (!asked.has(way.map((w, a) => Math.floor(eye[a] + w * t)).join())) { missed++; break } }
      }
    }
    check(missed === 0, `no cell on a look at them is passed over (${missed} of 180 looks)`)
    // And the one they stand in, where the way there is a round number that adding up sides does not always come to.
    let short = 0
    for (let n = 0; n < 5000; n++) {
      const eye = [n * 0.1, 16.5 + (n % 7) * 0.1, 40 + (n % 13) * 0.1], feet = [Math.floor(n * 0.1) + n % 9, 0, -(n % 5)], asked = new Set()
      plainSight((x, y, z) => { asked.add(`${x},${y},${z}`); return false }, () => 0)(eye, feet)
      if (!asked.has([feet[0], 11, feet[2]].join())) short++
    }
    check(short === 0, `nor is the last (${short} of 5000)`)
  }
  {
    // A wall right in front of them, and the same people with the wall behind them: a flat one, slantwise ones and a corner.
    const front = one(side, (s) => s.walls((x, y, z) => x >= 4 && z === -1 && y >= 0 && y <= 40))
    const behind = { flat: (x, y, z) => z <= -5, left: (x, y, z) => (x - side[0]) + (z - side[2]) * 2 < -5.5, right: (x, y, z) => (side[0] - x) + (z - side[2]) * 2 < -5.5, corner: (x, y, z) => z <= -5 || x >= 12, shoulder: (x, y, z) => x >= 11 }
    const got = Object.entries(behind).map(([how, fn]) => `${how} ${one(side, (s) => s.walls(fn))}`)
    check(front === NONE && got.every((g) => g.endsWith('1, G greet local:1')), `a wall right in front of them hides them (${front}), and one they stand against does not (${got.join('; ')})`)
  }
  check(one(side, (s) => s.walls(wall(-9, -6))) === '1, G greet local:1', 'nor does a wall they stand against')
  check([street().set({ at: side }, { at: at(1.2, 95) }), street().set({ at: side }, { at: at(1.5, 180) })].every((s) => s.step() === null && s.press('G') === 'page'), 'of two people so near neither is taken')
  { const s = street().set({ at: side }, { at: at(1.2, 95), down: 1 }); check(s.step() === 1, 'somebody lying there is no second one') }
  {
    const ada = { id: 'town/ada', name: 'Ada', at: side, remote: true, seed: 5 }, s = street().remote(ada)
    const got = [s.step(), s.fallen.add(5) && s.step(600)]
    check(got.join() === '5,', `a resident of a shared world likewise, and not once down or riding (${got})`)
    s.fallen.clear()
    const fell = [s.step(), s.told.add(5) && s.step(), s.press('G')].join()
    check(fell === '5,,page', `nor from the frame in which the world tells that they fell (${fell})`)
  }
  {
    const s = street().set({ at: side }, { at: at(4, 10) })
    check(s.step() === 2 && s.looks === 0, 'somebody in the cone comes first, however near the other is, and nothing is looked for')
  }
  {
    // Away between the frame and the key: shot, or into a car. With a late greeting pending the press is used up, as it is without this rule.
    const gone = (close, id) => { const s = street(close); if (id) s.remote({ id: 'town/ada', name: 'Ada', at: side, remote: true, seed: 1 }); else s.set({ at: side }); const who = s.step(); s.fallen.add(1); return `${who ?? 'nobody'} ${s.press('G')} ${s.press('H')} ${s.press('F')}` }
    const late = (close) => { const s = street(close).set({ at: at(1, 34) }); s.step(); s.set({ at: side }); s.step(); s.fallen.add(1); const was = s.social.lastResult; return [s.press('G') === 'nothing' && s.social.lastResult === was, s.press('G')].join() }
    check(gone(true) === '1 page page page' && gone(true, 1) === '1 page page page' && late(true) === 'true,page' && late(false) === 'true,page', `somebody who falls or gets into a car between the frame and the key gets nothing of it (${gone(true)}; ${gone(true, 1)}; late ${late(true)}, without this rule ${late(false)})`)
  }
  // The keys of everything else.
  {
    const s = street().set({ at: side })
    s.things.grip = true
    const held = [s.step(), s.press('G'), s.press('H')].join()
    check(held === ',page,page', `with a thing in the hand or in reach there is no prompt, and G is the thing's (${held})`)
    s.things.grip = false; s.things.car = true
    const near = [s.step(), s.press('F'), s.press('G')].join()
    check(near === '1,page,greet local:1', `beside a car to get into F is the car's (${near})`)
    s.things.car = false; s.step()
    const f = [s.press('F'), s.press('H'), s.step(), s.press('F'), s.buttons]
    for (let i = 0; i < 3; i++) { s.press('G'); s.step() }
    f.push(s.press('F'), s.buttons)
    check(f.join() === 'page,antagonize local:1,1,page,greet,antagonize,page,greet,antagonize', `F is the page's before and after H, and the prompt offers G and H alone (${f})`)
    const ada = { id: 'town/ada', name: 'Ada', at: side, remote: true, seed: 5 }
    const w = street(true, { world: { base: '/world', me: 'me', name: () => 'me', fetch: async () => ({ ok: true, json: async () => ({ heat: 2, witnesses: [{ witnessId: 'town/ada' }] }) }) } }).remote(ada)
    w.step(); await w.social.pollCity()
    const told = [w.social.status.heat, w.social.target.isWitness, w.buttons].join()
    check(told === '2,false,greet,antagonize', `somebody beside the runner whom the city names as a witness is offered no F (${told})`)
    const beside = [w.step(), w.social.target.isWitness, w.press('F'), w.buttons].join(), ahead = [w.look(75).step(), w.social.target.isWitness, w.buttons].join()
    check(beside === '5,false,page,greet,antagonize' && ahead === '5,true,greet,antagonize,intercept', `nor is a witness beside the runner intercepted, and ahead they are (${beside}; ${ahead})`)
    s.press('H'); s.look(75).step()
    check(s.buttons.startsWith('greet,antagonize,defuse') && s.press('F') === 'defuse local:1', `turned to face them F is for them as ever (${s.buttons})`)
    s.look(0)
    s.off(true)
    const shut = [s.step(), s.press('G')].join()
    check(shut === ',page', `driving, typing or with the map open there is nobody (${shut})`)
  }
  // The late greeting (#3216): while G is still for whoever has just gone, nobody else comes up under it.
  {
    const s = street().set({ at: [0, 0, -59] }, { at: [200, 0, 0] })
    s.step()
    s.set({ at: [0, 0, -61] }, { at: side })
    const gone = [s.step(), s.step(200), s.press('G')].join()
    check(gone === ',,greet local:1', `somebody beside the runner does not take the late greeting of another (${gone})`)
    check(s.step() === 2 && s.press('G') === 'greet local:2', 'and has the prompt once that is done')
    s.set({ at: [0, 0, -61] }, { at: [200, 0, 0] })
    const left = [s.step(), s.step(LATE_GREETING_MS), s.press('G')].join()
    check(left === ',,page', `half a second after the last of them has gone G orders a car (${left})`)
    s.step(600); s.set({ at: [0, 0, -61] }, { at: side }); s.step()
    s.set({ at: [0, 0, -61] }, { at: at(1.9, 75) })
    const late = [s.step(), s.press('G')].join()
    check(late === ',page', `one who had the prompt beside the runner has no late greeting: G is the page's as soon as the prompt has gone (${late})`)
    // Out of the cone and beside the runner, then gone from there too: the cone's late greeting, once, as with no such rule.
    const pass = (close, press) => { const p = street(close).set({ at: at(1, 34) }); p.step(); p.set({ at: at(1, 75) }); const then = [p.step(100) ?? 'nobody']; if (press) then.push(p.press('G')); p.set({ at: at(3, 75) }); p.step(100); return [...then, p.press('G'), p.press('G')].join() }
    const through = [pass(true, false), pass(false, false), pass(true, true), pass(false, true)]
    check(through.join('; ') === '1,greet local:1,page; nobody,greet local:1,page; 1,greet local:1,page,page; nobody,greet local:1,page,page', `whom the cone has lost beside the runner is greeted late once, as without this rule (${through.join('; ')})`)
  }
  // The border between the two rules, and the outer one.
  {
    const s = street()
    let gaps = 0, changes = 0, was = null
    for (let deg = 0; deg <= 90; deg += 0.25) { const now = s.set({ at: at(1, deg) }).step(); if (now === null) gaps++; if (deg && now !== was) changes++; was = now }
    for (let deg = 90; deg >= 0; deg -= 0.25) if (s.set({ at: at(1, deg) }).step() === null) gaps++
    check(gaps === 0 && changes === 0, `going round from ahead to beside and back they keep the prompt (${gaps} frames without, ${changes} changes)`)
    /** How often the prompt comes or goes for somebody who sways about a place, and whether they ever have it. */
    const sways = (deg, metres, by, far, up = 0, rise = 0, tune) => { const s = street(); tune?.(s); let flips = 0, held = 0, then; for (let i = 0; i < 240; i++) { const w = Math.sin(i / 3), [x, , z] = at(metres + far * w, deg + by * w), now = s.set({ at: [x, up + rise * w, z] }).step(); if (now !== null) held++; if (i > 20 && now !== then) flips++; then = now } return held ? flips : NaN }
    /** Where between `a` (they have it) and `b` (they have not) somebody new no longer gets the prompt. */
    const edge = (a, b, got) => { for (let i = 0; i < 30; i++) { const m = (a + b) / 2; if (got(m)) a = m; else b = m } return (a + b) / 2 }
    const left = edge(-37, -60, (deg) => street().set({ at: at(0.8, deg) }).step() !== null), low = edge(0.55, 0.02, (tanHalf) => street().set({ at: side }).eye({ tanHalf }).step() !== null), tall = (s) => s.eye({ tanHalf: low })
    const flips = { 'the cone\'s edge': sways(35, 1, 3, 0), 'the edge of reach': sways(75, 1.5, 0, 0.2), 'behind': sways(87, 1, 2.9, 0), 'the side of the middle': sways(left, 0.8, 2, 0), 'up a step': sways(75, 1, 0, 0, 10, 0.1), 'down one': sways(75, 1, 0, 0, -10, 1.9), 'the top of the picture': sways(75, 1, 0, 0, 0, 0.1, tall) }
    check(Object.values(flips).every((n) => n === 0), `swaying at an edge nobody\'s prompt flickers (${Object.entries(flips).map(([k, n]) => `${k} ${n}`).join(', ')})`)
    // Another who sways at the edge of being near: at 2.2 m, where they stand in the way of somebody new, and at 2.0 m, where of anybody.
    const second = (metres, by) => { const t = street(), first = t.set({ at: side }).step(); let changes = 0, then = first; for (let i = 0; i < 240; i++) { const now = t.set({ at: side }, { at: at(metres + by * Math.sin(i / 3), 180) }).step(); if (now !== then) changes++; then = now } return `${first} ${changes} ${then ?? 'nobody'}` }
    const by = [second(2.2, 0.15), second(2.1, 0.08), second(2, 0.15)]
    check(by.join() === '1 0 1,1 0 1,1 1 nobody', `nor as another sways at the edge of being near: kept, kept, and gone once (${by})`)
  }
  // What it costs: a look at what stands in the way, of one person, once a frame.
  {
    const s = street().set({ at: side })
    for (let i = 0; i < 60; i++) s.step(1000 / 60)
    const near = s.looks, far = street().set({ at: at(3, 75) }), two = street().set({ at: side }, { at: at(1, 95) }), hid = street().set({ at: side })
    hid.undrawn.add(1)
    for (let i = 0; i < 60; i++) { far.step(1000 / 60); two.step(1000 / 60); hid.step(1000 / 60) }
    // (And asked anew in every frame: a wall that comes between them is known in that frame, and so is its going.)
    const shut = [s.walls(wall(10, 12)).step(), s.press('G'), s.walls(() => false).step()].join()
    check(shut === ',page,1', `behind a wall from one frame to the next, and out again (${shut})`)
    check(near === 60 && far.looks + two.looks + hid.looks === 0, `a second beside somebody looks ${near} times, and none for one further off, two, or one not drawn`)
  }
  check(SOCIAL_CLOSE.range.out < 20 && SOCIAL_CLOSE.range.out < SOCIAL_CLOSE.alone.out, 'close is under 2 m, and nearer than anybody else may be')
  check(standsBy(() => 1)(0, 0, 0) && !standsBy(() => 0)(0, 0, 0), 'a cell that stands is in the way, and air is not')
  globalThis.matchMedia = had
}

// ── 2. Auto-Hide HUD, Escalation, Speech Pills, Avoidance & Touch Buttons ───
console.log('2. Auto-hide HUD, offline 0 ms escalation, overhead speech pills & body avoidance')
{
  const { doc, mount } = createMockDom()
  const mockInput = createMockInput()
  let nowMs = 10_000
  let disabled = false
  let suppressedG = false
  let candidates = []
  let bodyBoxes = []
  let escalatedCount = 0
  let talkOpened = 0

  const social = createSocial({
    mount,
    input: mockInput,
    observer: () => ({ at: [0, 0, 0], forward: [0, 0, -1], yaw: 0 }),
    candidates: () => candidates,
    disabled: () => disabled,
    suppressKey: (code) => code === 'KeyG' && suppressedG,
    avoidBoxes: () => bodyBoxes,
    district: () => 'Mission',
    weather: () => 'fog',
    canTalk: () => true,
    onEscalateToMind: () => { escalatedCount++ },
    openTalk: () => { talkOpened++ },
    now: () => nowMs,
    pollMs: 0,
  })

  const promptEl = mount.query((e) => e.className === 'vw-social-prompt')
  const statusEl = mount.query((e) => e.className === 'vw-city-status')
  const barkEl = mount.query((e) => e.className === 'vw-social-bark')
  const greetBtn = mount.query((e) => e.dataset.act === 'greet')
  const antagonizeBtn = mount.query((e) => e.dataset.act === 'antagonize')
  const secondaryBtn = mount.query((e) => e.className === 'vw-social-btn' && (e.dataset.act === 'defuse' || e.dataset.act === 'intercept'))
  const talkBtn = mount.query((e) => e.dataset.act === 'talk')

  // Idle: everything hidden, keys pass through.
  social.frame(nowMs)
  check(
    promptEl.hidden === true && statusEl.hidden === true && barkEl.hidden === true && !social.promptVisible && !social.statusVisible,
    'all social & city overlays stay hidden when idle with no NPCs and calm city',
  )
  check(
    mockInput.press('KeyG') === false && mockInput.press('KeyH') === false && mockInput.press('KeyF') === false,
    'G/H/F pass through cleanly when no NPC is locked',
  )

  // Local pedestrian enters 6 m cone via observeLocal (SF offline path).
  const localPed = { at: [0, 0, -30], yaw: Math.PI, seed: 4242, name: 'Neighbor' }
  social.observeLocal([localPed])
  social.frame(nowMs)
  check(
    !promptEl.hidden && social.promptVisible && social.target?.candidate.id === 'local:4242' && secondaryBtn.hidden === true,
    'facing local pedestrian within 6 m reveals contextual prompt ([G] Greet · [H] Antagonize, [F] hidden)',
  )

  // Body-box overlap avoidance: if character box overlaps prompt rect (500..780, 650..696), prompt shifts clear!
  bodyBoxes = [{ left: 580, top: 440, right: 700, bottom: 720 }]
  social.frame(nowMs)
  const dxShift = parseFloat(promptEl.style.getPropertyValue('--soc-dx')) || 0
  const dyShift = parseFloat(promptEl.style.getPropertyValue('--soc-dy')) || 0
  check(
    dxShift !== 0 || dyShift !== 0,
    `prompt shifts clear of character body box (dx=${dxShift}px, dy=${dyShift}px)`,
  )
  bodyBoxes = []

  // Landscape phone (844x390): when center body box AND bottom-right .up button exist, prompt clears both without sliding onto .up!
  const prevW = globalThis.innerWidth, prevH = globalThis.innerHeight
  const prevPromptRect = promptEl._rect
  globalThis.innerWidth = 844
  globalThis.innerHeight = 390
  promptEl._rect = { left: 292, top: 326, right: 552, bottom: 376, width: 260, height: 50 }
  const realmEl = doc.createElement('div')
  realmEl.id = 'realm'
  const actEl = doc.createElement('div')
  actEl.className = 'act'
  const upEl = doc.createElement('button')
  upEl.className = 'vx-button up'
  upEl._rect = { left: 654, top: 304, right: 700, bottom: 350, width: 46, height: 46 }
  actEl.append(upEl)
  realmEl.append(actEl)
  doc.body.append(realmEl)
  bodyBoxes = [{ left: 372, top: 150, right: 472, bottom: 360 }]
  social.frame(nowMs)
  const lsDx = parseFloat(promptEl.style.getPropertyValue('--soc-dx')) || 0
  const lsDy = parseFloat(promptEl.style.getPropertyValue('--soc-dy')) || 0
  const movedPrompt = { left: 292 + lsDx, right: 552 + lsDx, top: 326 + lsDy, bottom: 376 + lsDy }
  const meetsUp = movedPrompt.left < 700 + 6 && movedPrompt.right > 654 - 6 && movedPrompt.top < 350 + 6 && movedPrompt.bottom > 304 - 6
  const meetsBody = movedPrompt.left < 472 + 6 && movedPrompt.right > 372 - 6 && movedPrompt.top < 360 + 6 && movedPrompt.bottom > 150 - 6
  check(
    !meetsUp && !meetsBody && movedPrompt.left >= 10 && movedPrompt.right <= 834 && movedPrompt.top >= 10 && movedPrompt.bottom <= 380,
    `landscape prompt clears both center body box and bottom-right .up button (dx=${lsDx}px, dy=${lsDy}px)`,
  )

  // Landscape phone (844x390) with #aim, #ask-row, summon, and .up: prompt shifts beside body in lower band below #aim!
  const aimEl = doc.createElement('div')
  aimEl.id = 'aim'
  aimEl._rect = { left: 420, top: 192, right: 425, bottom: 198, width: 5, height: 5 }
  const askRowEl = doc.createElement('div')
  askRowEl.id = 'ask-row'
  askRowEl._rect = { left: 14, top: 332, right: 58, bottom: 376, width: 44, height: 44 }
  const summonPanel = doc.createElement('div')
  summonPanel.dataset.panel = 'summon'
  const summonBtn = doc.createElement('button')
  summonBtn._rect = { left: 66, top: 332, right: 110, bottom: 376, width: 44, height: 44 }
  summonPanel.append(summonBtn)
  doc.body.append(aimEl, askRowEl, summonPanel)
  social.frame(nowMs)
  const lbDx = parseFloat(promptEl.style.getPropertyValue('--soc-dx')) || 0
  const lbDy = parseFloat(promptEl.style.getPropertyValue('--soc-dy')) || 0
  const lowerPrompt = { left: 292 + lbDx, right: 552 + lbDx, top: 326 + lbDy, bottom: 376 + lbDy }
  const allBlockers = [
    { name: 'body', ...bodyBoxes[0] },
    { name: 'aim', ...aimEl._rect },
    { name: 'ask-row', ...askRowEl._rect },
    { name: 'summon', ...summonBtn._rect },
    { name: 'up', ...upEl._rect },
  ]
  const lbOverlaps = allBlockers.filter(
    (b) => lowerPrompt.left < b.right + 6 && lowerPrompt.right > b.left - 6 && lowerPrompt.top < b.bottom + 6 && lowerPrompt.bottom > b.top - 6,
  )
  check(
    lbOverlaps.length === 0 && lowerPrompt.top > aimEl._rect.bottom && lowerPrompt.left >= 10 && lowerPrompt.right <= 834 && lowerPrompt.top >= 10 && lowerPrompt.bottom <= 380,
    `landscape prompt stays below #aim in lower band and clears all 5 chrome/body blockers (dx=${lbDx}px, dy=${lbDy}px, top=${lowerPrompt.top}px)`,
  )

  // Compact landscape pill (~200px) with notch safe-left (59px): fits cleanly in open bottom lane beside Make+Summon without lifting up over residents!
  promptEl._rect = { left: 322, top: 332, right: 522, bottom: 374, width: 200, height: 42 }
  askRowEl._rect = { left: 73, top: 332, right: 117, bottom: 376, width: 44, height: 44 }
  summonBtn._rect = { left: 125, top: 332, right: 169, bottom: 376, width: 44, height: 44 }
  bodyBoxes = [{ left: 405, top: 185, right: 450, bottom: 365 }]
  social.frame(nowMs)
  const blDx = parseFloat(promptEl.style.getPropertyValue('--soc-dx')) || 0
  const blDy = parseFloat(promptEl.style.getPropertyValue('--soc-dy')) || 0
  const blPrompt = { left: 322 + blDx, right: 522 + blDx, top: 332 + blDy, bottom: 374 + blDy }
  check(
    blDy === 0 && blPrompt.left >= summonBtn._rect.right + 6 && blPrompt.right <= bodyBoxes[0].left - 6,
    `landscape compact prompt stays in bottom lane at dy=0 clear of Make/Summon and player (dx=${blDx}px, dy=${blDy}px)`,
  )

  // Upright portrait phone (390x844, N1): prompt must move clear above avatar box and never sit over shins/feet or bottom Make/Summon/Use keys!
  globalThis.innerWidth = 390
  globalThis.innerHeight = 844
  promptEl._rect = { left: 68, top: 688, right: 294, bottom: 738, width: 226, height: 50 }
  askRowEl._rect = { left: 14, top: 750, right: 58, bottom: 794, width: 44, height: 44 }
  summonBtn._rect = { left: 66, top: 750, right: 110, bottom: 794, width: 44, height: 44 }
  upEl._rect = { left: 316, top: 660, right: 376, bottom: 794, width: 60, height: 134 }
  const minimapEl = doc.createElement('div')
  minimapEl.id = 'minimap'
  minimapEl._rect = { left: 14, top: 48, right: 136, bottom: 112, width: 122, height: 64 }
  doc.body.append(minimapEl)
  aimEl._rect = { left: 192, top: 414, right: 198, bottom: 428, width: 6, height: 14 }
  bodyBoxes = [{ left: 155, top: 510, right: 235, bottom: 735 }]
  social.frame(nowMs)
  const ptDx = parseFloat(promptEl.style.getPropertyValue('--soc-dx')) || 0
  const ptDy = parseFloat(promptEl.style.getPropertyValue('--soc-dy')) || 0
  const ptPrompt = { left: 68 + ptDx, right: 294 + ptDx, top: 688 + ptDy, bottom: 738 + ptDy }
  const ptBlockers = [
    { name: 'body', ...bodyBoxes[0] },
    { name: 'aim', ...aimEl._rect },
    { name: 'minimap', ...minimapEl._rect },
    { name: 'ask-row', ...askRowEl._rect },
    { name: 'summon', ...summonBtn._rect },
    { name: 'up', ...upEl._rect },
  ]
  const ptOverlaps = ptBlockers.filter(
    (b) => ptPrompt.left < b.right + 6 && ptPrompt.right > b.left - 6 && ptPrompt.top < b.bottom + 6 && ptPrompt.bottom > b.top - 6,
  )
  check(
    ptOverlaps.length === 0 && ptPrompt.left >= 10 && ptPrompt.right <= 380 && ptPrompt.top >= 10 && ptPrompt.bottom <= 834,
    `portrait phone prompt clears avatar box and all chrome (dx=${ptDx}px, dy=${ptDy}px, overlaps=${ptOverlaps.map((o) => o.name).join(',') || 'none'})`,
  )
  minimapEl.remove()
  aimEl.remove()
  askRowEl.remove()
  summonPanel.remove()
  realmEl.remove()
  bodyBoxes = []
  promptEl._rect = prevPromptRect
  globalThis.innerWidth = prevW
  globalThis.innerHeight = prevH

  // The tool bar along the foot of the picture (thirteen tools since #226) is not covered: the prompt stands above it.
  const toolsBar = doc.createElement('div')
  toolsBar.id = 'tools'
  toolsBar._rect = { left: 120, top: 670, right: 1160, bottom: 706, width: 1040, height: 36 }
  doc.body.append(toolsBar)
  social.frame(nowMs)
  const lifted = parseFloat(promptEl.style.getPropertyValue('--soc-dy')) || 0
  check(696 + lifted <= 670, `prompt stands above the tool bar, not over it (dy=${lifted}px)`)
  toolsBar.remove()
  social.frame(nowMs)

  // Driving / typing / first view hides prompt immediately and releases keys.
  disabled = true
  social.frame(nowMs)
  check(
    promptEl.hidden === true && !social.promptVisible && mockInput.press('KeyG') === false,
    'hides prompt and ignores social keys while driving, typing, or in first view',
  )
  disabled = false
  social.observeLocal([localPed])
  social.frame(nowMs)

  // Suppress G (e.g. holding a made thing in hands.ts) passes G through while H still works.
  suppressedG = true
  check(mockInput.press('KeyG') === false, 'KeyG passes through when suppressed (e.g., holding/reaching a made thing)')
  suppressedG = false

  // 0 ms local Greet 1 -> 2 -> 3 escalation via key/button + 3D overhead speech pill injection.
  const g1 = await social.act('greet')
  const g2 = await social.act('greet')
  const g3 = await social.act('greet')
  check(
    g1?.bark.ms === 0 && g1.bark.tone === 'friendly' && g1.bark.step === 1 && g2?.bark.step === 2 && g3?.bark.step === 3 && g3.escalateToMind === true,
    `offline 0 ms Greet escalates 1->2->3 in Mission ('friendly') with escalateToMind=true`,
  )
  check(
    !barkEl.hidden && escalatedCount >= 1 && !talkBtn.hidden,
    '3rd Greet shows instant speech pill, fires onEscalateToMind, and reveals [Enter] Talk nudge',
  )
  talkBtn.click()
  check(talkOpened === 1, 'clicking Talk button invokes openTalk callback')

  // Verify observeLocal injects the 0 ms speech directly onto Person.says for 3D WebGPU overhead pill!
  const pedFrame = { at: [0, 0, -30], yaw: Math.PI, seed: 4242, name: 'Neighbor' }
  social.observeLocal([pedFrame])
  check(
    typeof pedFrame.says === 'string' && pedFrame.says === g3.bark.text,
    'observeLocal injects 0 ms local bark directly into Person.says for 3D overhead speech pill',
  )

  // Antagonize via button -> reveals [F] Defuse -> Defuse via KeyF resets mood & hides [F].
  antagonizeBtn.click()
  await Promise.resolve()
  social.frame(nowMs)
  check(
    secondaryBtn.hidden === false && secondaryBtn.dataset.act === 'defuse',
    'antagonizing reveals contextual [F] Defuse button',
  )
  check(mockInput.press('KeyF') === true, 'pressing KeyF while antagonized triggers Defuse')
  await Promise.resolve()
  social.frame(nowMs)
  check(
    social.lastResult?.bark.outcome === 'defused' && secondaryBtn.hidden === true,
    'Defuse resets exchange to calm and auto-hides [F] again',
  )

  // Speech pill expires cleanly after duration.
  nowMs += 15_000
  social.observeLocal([localPed])
  social.frame(nowMs)
  check(barkEl.hidden === true && social.speechFor(4242, nowMs) === '', 'speech pill and overhead bark auto-expire cleanly')

  // KeyG works when facing target and not suppressed; KeyF passes through when not antagonized/witness.
  check(mockInput.press('KeyG') === true && mockInput.press('KeyF') === false, 'KeyG triggers Greet while KeyF passes through when not antagonized/witness')

  // Check localDistrictTone & createLocalBarks determinism.
  const b1 = createLocalBarks()
  const rA = b1.interact({ actorId: 'a', action: 'greet', district: 'Financial District', now: 1, seed: 7 })
  check(localDistrictTone('Pacific Heights') === 'aloof' && rA.bark.tone === 'aloof' && rA.bark.ms === 0, 'neighborhood tone mapping matches district profiles deterministically')

  // Guard: verify activeElement INPUT auto-hides even if disabled() is false.
  doc.activeElement = { tagName: 'INPUT' }
  const prevDoc = globalThis.document
  globalThis.document = doc
  try {
    social.frame(nowMs)
    check(promptEl.hidden === true, 'auto-hides when typing inside an <input> element')
  } finally {
    doc.activeElement = null
    globalThis.document = prevDoc
  }

  // Guard: verify prompt hides cleanly while flying, airborne, or inside a 3D interior, and reappears on foot.
  const prevEngine = globalThis.engine
  try {
    globalThis.engine = { me: { on: false, aloft: false }, walkIn: { inside: false } }
    social.observeLocal([localPed])
    social.frame(nowMs)
    check(
      promptEl.hidden === true && !social.promptVisible && mockInput.press('KeyG') === false,
      'auto-hides prompt and ignores KeyG while flying (!me.on)',
    )

    globalThis.engine = { me: { on: true, aloft: true }, walkIn: { inside: false } }
    social.frame(nowMs)
    check(
      promptEl.hidden === true && !social.promptVisible,
      'auto-hides prompt while airborne (me.aloft)',
    )

    globalThis.engine = { me: { on: true, aloft: false }, walkIn: { inside: true } }
    social.frame(nowMs)
    check(
      promptEl.hidden === true && !social.promptVisible,
      'auto-hides prompt while inside a 3D building interior (walkIn.inside)',
    )

    globalThis.engine = { me: { on: true, aloft: false }, walkIn: { inside: false } }
    social.observeLocal([localPed])
    social.frame(nowMs)
    check(
      promptEl.hidden === false && social.promptVisible === true,
      'restores prompt once back on foot outside',
    )
  } finally {
    globalThis.engine = prevEngine
  }

  social.destroy()
  check(mount.children.length === 0, 'destroy() cleanly unmounts all social overlay elements')
}

// ── 2b. The page is measured when it moves, not every frame (#1880) ───────────
console.log('2b. Steady frames read no layout and query nothing; a move shows on the next frame')
{
  const { doc, mount } = createMockDom()
  const reads = { rect: 0, query: 0, zoom: 0 }
  let records = null, pending = [], sizes = null
  const onDoc = new Map(), onView = new Map()
  globalThis.MutationObserver = class { constructor(cb) { records = cb } observe() {} disconnect() {} takeRecords() { return pending.splice(0) } }
  globalThis.ResizeObserver = class { constructor(cb) { sizes = cb } observe() {} unobserve() {} disconnect() {} }
  doc.documentElement = doc.body
  doc.body.matches = () => false
  doc.addEventListener = (type, f) => onDoc.set(type, f)
  doc.removeEventListener = (type) => onDoc.delete(type)
  doc.defaultView = { addEventListener: (type, f) => onView.set(type, f), removeEventListener: (type) => onView.delete(type) }
  for (const name of ['querySelector', 'querySelectorAll']) {
    const own = doc[name]
    doc[name] = (sel) => { reads.query++; return own(sel) }
  }
  /** A page piece the stand-in page knows about: it counts its box reads. */
  const piece = (el) => {
    const own = el.getBoundingClientRect.bind(el)
    el.getBoundingClientRect = () => { reads.rect++; return own() }
    Object.defineProperty(el, 'currentCSSZoom', { get: () => { reads.zoom++; return 1 } })
    el.matches = () => el.id === 'tools' || el.id === 'ask'
    el.querySelector = () => el.query((e) => e.id === 'tools' || e.id === 'ask')
    return el
  }

  let nowMs = 20_000
  let off = false
  let animations = []
  doc.getAnimations = () => animations
  const gliding = (target, more = {}) => ({ transitionProperty: 'translate', playState: 'running', effect: { target, getTiming: () => ({ iterations: 1 }) }, ...more })
  const social = createSocial({
    disabled: () => off,
    mount,
    input: createMockInput(),
    observer: () => ({ at: [0, 0, 0], forward: [0, 0, -1], yaw: 0 }),
    candidates: () => [],
    now: () => nowMs,
    pollMs: 0,
  })
  const promptEl = piece(mount.query((e) => e.className === 'vw-social-prompt'))
  for (const name of ['vw-city-status', 'vw-social-bark']) piece(mount.query((e) => e.className === name))
  const dy = () => parseFloat(promptEl.style.getPropertyValue('--soc-dy')) || 0
  const frames = (n) => { for (let i = 0; i < n; i++) { nowMs += 4; social.observeLocal([{ at: [0, 0, -30], yaw: Math.PI, seed: 4242, name: 'Neighbor' }]); social.frame(nowMs) } }
  const tell = (record) => pending.push({ addedNodes: [], removedNodes: [], attributeName: null, oldValue: null, ...record })

  frames(3)
  const settled = { ...reads }
  frames(100)
  check(social.promptVisible && JSON.stringify(reads) === JSON.stringify(settled), `100 steady frames inside one refresh, the prompt up, read ${reads.rect - settled.rect} boxes, ${reads.query - settled.query} queries, ${reads.zoom - settled.zoom} zooms`)

  const bar = piece(doc.createElement('div'))
  bar.id = 'tools'
  bar._rect = { left: 120, top: 670, right: 1160, bottom: 706, width: 1040, height: 36 }
  doc.body.append(bar)
  tell({ type: 'childList', target: doc.body, addedNodes: [Object.assign(bar, { nodeType: 1 })] })
  frames(1)
  check(696 + dy() <= 670, `a bar that appears lifts the prompt on the next frame (dy=${dy()}px)`)

  bar._rect = { ...bar._rect, top: 620, bottom: 656 }
  sizes([])
  frames(1)
  check(696 + dy() <= 620, `a bar that resizes is followed on the next frame (dy=${dy()}px)`)

  bar._rect = { ...bar._rect, top: 600, bottom: 636 }
  onView.get('resize')({})
  frames(1)
  check(696 + dy() <= 600, `a window resize measures again (dy=${dy()}px)`)

  bar._rect = { ...bar._rect, top: 580, bottom: 616 }
  onDoc.get('transitionend')({ type: 'transitionend', target: bar })
  frames(1)
  check(696 + dy() <= 580, `a transition that moves a piece measures again (dy=${dy()}px)`)

  bar.remove()
  tell({ type: 'childList', target: doc.body, removedNodes: [bar] })
  frames(1)
  check(dy() === 0, `a bar that leaves lets the prompt back down (dy=${dy()}px)`)

  doc.body.append(bar)
  tell({ type: 'childList', target: doc.body, addedNodes: [bar] })
  frames(1)
  bar._rect = { ...bar._rect, top: 560, bottom: 596 }
  const before = { ...reads }
  nowMs += SOCIAL_LAYOUT_MAX_AGE_MS
  frames(1)
  check(696 + dy() <= 560, `a move nothing told of is picked up within ${SOCIAL_LAYOUT_MAX_AGE_MS} ms (dy=${dy()}px)`)
  check(reads.rect > before.rect && reads.query === before.query, `that re-reads boxes and queries nothing (${reads.query - before.query} queries)`)

  doc.body.append(bar)
  tell({ type: 'childList', target: doc.body, addedNodes: [bar] })
  frames(1)
  animations = [gliding(bar)]
  onDoc.get('transitionrun')({ type: 'transitionrun', target: bar })
  const followed = [540, 520, 500].every((top) => {
    bar._rect = { ...bar._rect, top, bottom: top + 36 }
    frames(1)
    return 696 + dy() <= top
  })
  check(followed, `a piece sliding in a transition is followed frame by frame (dy=${dy()}px)`)
  animations = []
  onDoc.get('transitionend')({ type: 'transitionend', target: bar })
  frames(1)
  const rested = { ...reads }
  frames(20)
  check(JSON.stringify(reads) === JSON.stringify(rested), 'once it ends the frames read nothing again')

  // Already under way when the prompt comes up: no event is left to hear.
  off = true
  frames(1)
  off = false
  animations = [gliding(bar)]
  frames(2)
  const midway = [480, 460].every((top) => {
    bar._rect = { ...bar._rect, top, bottom: top + 36 }
    frames(1)
    return 696 + dy() <= top
  })
  check(midway, `a transition already running when the prompt appears is followed (dy=${dy()}px)`)
  animations = [gliding(bar, { transitionProperty: undefined, effect: { target: bar, getTiming: () => ({ iterations: Infinity }) } })]
  delete animations[0].transitionProperty
  frames(2)
  const pulsing = { ...reads }
  frames(20)
  check(JSON.stringify(reads) === JSON.stringify(pulsing), 'an endless animation on a piece does not keep it being read')
  animations = []

  // A resize and an insertion before the same frame.
  frames(2)
  sizes([])
  const ask = piece(doc.createElement('div'))
  ask.id = 'ask'
  ask._rect = { left: 120, top: 420, right: 1160, bottom: 456, width: 1040, height: 36 }
  doc.body.append(ask)
  tell({ type: 'childList', target: doc.body, addedNodes: [Object.assign(ask, { nodeType: 1 })] })
  frames(1)
  check(696 + dy() <= 420, `a bar that arrives with a resize still to be read is seen (dy=${dy()}px)`)

  // Ten seconds at 60 Hz: the backstop alone reads, at most once a period, and nothing is queried.
  nowMs += SOCIAL_LAYOUT_MAX_AGE_MS
  const one = { ...reads }
  frames(1)
  const perRead = reads.rect - one.rect
  const long = { ...reads }
  for (let i = 0; i < 600; i++) {
    nowMs += 1000 / 60
    social.observeLocal([{ at: [0, 0, -30], yaw: Math.PI, seed: 4242, name: 'Neighbor' }])
    social.frame(nowMs)
  }
  const periods = 10_000 / SOCIAL_LAYOUT_MAX_AGE_MS
  check(reads.query === long.query && reads.rect - long.rect <= periods * perRead && reads.zoom - long.zoom <= periods,
    `600 frames at 60 Hz query nothing and read boxes at most ${periods} times (${(reads.rect - long.rect) / perRead} times)`)

  social.destroy()
  check(onDoc.size === 0 && onView.size === 0, 'destroy drops every page listener')
  delete globalThis.MutationObserver
  delete globalThis.ResizeObserver
}

// ── 3. Zero Key-Binding Collisions Against keys.ts ───────────────────────────
console.log('3. Key-binding registry check against engine/page/keys.ts')
{
  const ownSet = new Set(Object.keys(OWN))
  const yieldedSet = new Set(Object.keys(YIELDED))
  const freeSet = new Set(FREE)
  const used = Object.values(SOCIAL_KEYS)
  check(
    used.every((k) => (ownSet.has(k) || yieldedSet.has(k)) && !freeSet.has(k)),
    `all social keys (${used.join(', ')}) are declared in keys.ts OWN/YIELDED and never collide with FREE`,
  )
}

// ── 4. Live POST /world/social & GET /world/city Integration via serve.ts ─────
console.log('4. Live POST /world/social & GET /world/city integration against serve.ts')
const dir = mkdtempSync(join(tmpdir(), 'engine-social-ui-'))
const file = join(dir, 'world.log')
const server = await serve('/dev/null', ['--world', file])
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const req = async (path, init) => {
  for (;;) {
    const r = await fetch(`${server.url}/world/${path}`, init)
    if (r.status === 429) { await wait(350); continue }
    const text = await r.text()
    let json = null
    try { json = JSON.parse(text) } catch { /* plain text */ }
    return { status: r.status, ok: r.ok, json, text }
  }
}
const get = (path) => req(path)
const post = (path, body) => req(path, { method: 'POST', body: JSON.stringify(body) })
const until = async (what, fn, ms = 12_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await wait(120)) {
    const v = await fn()
    if (v) return v
  }
  throw new Error(`timeout waiting for: ${what}`)
}

try {
  const gStreet = (await get('at?x=700&y=154&z=4065')).json.ground
  const yStreet = gStreet + 1
  await post('join', { by: 'player1', at: [700, 4050] })

  // Spawn an interactive shared-world actor directly ahead of the player (within 3 m).
  await post('ask', {
    by: 'tester',
    rule: {
      id: 'plaza-npc',
      name: 'Plaza actor',
      source: `on('start', (world) => { world.actor('maya', { name: 'Maya', at: [700, 4025], face: [700, 4050] }) })`,
    },
  })
  await until('Maya spawns', async () => (await get('around?by=player1&within=1200')).json?.people?.some((p) => p.name === 'Maya'))

  const { mount } = createMockDom()
  const mockInput = createMockInput()
  let remoteActors = [{ id: 'plaza-npc/maya', name: 'Maya', at: [700, yStreet, 4025], remote: true }]
  let mindEscalations = 0

  const social = createSocial({
    mount,
    input: mockInput,
    world: {
      base: `${server.url}/world`,
      me: 'player1',
      name: () => 'player1',
      fetch: (url, init) => fetch(url, init),
    },
    observer: () => ({ at: [700, yStreet, 4050], forward: [0, 0, -1], yaw: 0 }),
    candidates: () => remoteActors,
    canTalk: () => true,
    onEscalateToMind: () => { mindEscalations++ },
    pollMs: 0,
  })

  const statusEl = mount.query((e) => e.className === 'vw-city-status')
  const witnessBadge = mount.query((e) => e.className === 'vw-city-witness')
  const secondaryBtn = mount.query((e) => e.className === 'vw-social-btn' && (e.dataset.act === 'defuse' || e.dataset.act === 'intercept'))

  // Poll calm city: heat === 0, witnesses === 0 -> status pill completely hidden!
  const calmCity = await social.pollCity()
  social.frame()
  check(
    calmCity?.heat === 0 && calmCity.witnesses.length === 0 && statusEl.hidden === true && !social.statusVisible,
    'live GET /world/city starts calm (heat=0, witnesses=0) with status pill hidden',
  )
  check(social.target?.candidate.id === 'plaza-npc/maya', 'target-locked live shared-world actor plaza-npc/maya')

  // Live POST /world/social Greet round-trip.
  const liveGreet = await social.act('greet')
  check(
    liveGreet?.remote === true && liveGreet.bark.ms === 0 && liveGreet.trust > 0 && liveGreet.bark.text.length > 0,
    `live POST /world/social greet succeeded ("${liveGreet?.bark.text?.slice(0, 44)}", trust=${liveGreet?.trust})`,
  )

  // Live POST /world/social Antagonize x3 -> escalateToMind === true.
  await social.act('antagonize')
  await social.act('antagonize')
  const liveAnt3 = await social.act('antagonize')
  check(
    liveAnt3?.remote === true && liveAnt3.escalateToMind === true && liveAnt3.trust < 0 && mindEscalations >= 1,
    `live POST /world/social antagonize escalated (trust=${liveAnt3?.trust}, escalateToMind=${liveAnt3?.escalateToMind})`,
  )

  // Trigger a blast in clear LOS of Maya so she becomes an active reporting witness!
  await post('ask', { by: 'player1', blast: [700, yStreet + 6, 4050], radius: 3, wait: true })
  const witCity = await until(
    'Maya enters active witnesses in GET /world/city',
    async () => {
      const s = await social.pollCity()
      return s?.witnesses?.some((w) => w.witnessId === 'plaza-npc/maya') ? s : null
    },
    5000,
  )
  social.frame()
  check(
    Boolean(witCity) && !statusEl.hidden && !witnessBadge.hidden && social.target?.isWitness === true && secondaryBtn.dataset.act === 'intercept' && !secondaryBtn.hidden,
    'active witness auto-shows Witness Alert pill and switches prompt [F] to Intercept',
  )

  // Press KeyF (or act('intimidate')) -> intercepts witness cleanly via live POST /world/social!
  const intercepted = await social.act('intimidate')
  const afterCity = await social.pollCity()
  social.frame()
  check(
    intercepted?.remote === true && intercepted.intercepted === true && !afterCity.witnesses.some((w) => w.witnessId === 'plaza-npc/maya'),
    `live POST /world/social witness interception cleared active witness (intercepted=${intercepted?.intercepted})`,
  )
  check(
    afterCity.heat === 0 && afterCity.witnesses.length === 0 && statusEl.hidden === true && !social.statusVisible,
    'Witness Alert auto-hides again once witness is intercepted and heat remains 0',
  )

  social.destroy()
} catch (e) {
  failures.push(String(e?.stack ?? e))
} finally {
  server.stop()
  rmSync(dir, { recursive: true, force: true })
}

// ── 6. Async lifecycle & out-of-order reply guards (#398) ────────────────────
{
  // 6a. pollCity() and act() must not mutate state, render DOM, or escalate after destroy().
  const { doc, mount } = createMockDom()
  globalThis.document = doc
  let resolvePollFetch = null
  let resolveActFetch = null
  let escalations = 0
  let now = 5000

  const actor = { id: 'remote/alex', name: 'Alex', at: [0, 0, -25], yaw: 0, district: 'downtown', seed: 91, remote: true }
  const social = createSocial({
    mount,
    now: () => now,
    world: {
      base: 'http://127.0.0.1:0/world',
      me: 'player1',
      name: () => 'player1',
      fetch: (url) => {
        if (String(url).endsWith('/city')) {
          return new Promise((resolve) => { resolvePollFetch = resolve })
        }
        return new Promise((resolve) => { resolveActFetch = resolve })
      },
    },
    observer: () => ({ at: [0, 0, 0], forward: [0, 0, -1], yaw: 0 }),
    candidates: () => [actor],
    canTalk: () => true,
    onEscalateToMind: () => { escalations++ },
    pollMs: 0,
  })
  social.frame()
  const pendingPoll = social.pollCity()
  const pendingAct = social.act('antagonize')
  social.destroy()

  resolvePollFetch({
    ok: true,
    json: async () => ({ heat: 0.85, witnesses: [{ witnessId: 'remote/alex', reportProgress: 0.7 }], mood: { dominant: 'tense', panicRatio: 0.4 } }),
  })
  resolveActFetch({
    ok: true,
    json: async () => ({
      actorId: 'remote/alex',
      name: 'Alex',
      action: 'antagonize',
      bark: { text: 'Late reply after destroy', mood: 'hostile', ms: 0, outcome: 'escalated' },
      trust: -0.9,
      mood: 'hostile',
      intercepted: false,
      escalateToMind: true,
    }),
  })

  const [pollAfterDestroy, actAfterDestroy] = await Promise.all([pendingPoll, pendingAct])
  check(
    pollAfterDestroy === null && social.status.heat === 0 && social.status.witnesses.length === 0,
    'pollCity() ignores in-flight reply after destroy() without mutating status',
  )
  check(
    actAfterDestroy === null && escalations === 0 && social.lastResult?.remote === false,
    'act() ignores in-flight POST /world/social reply after destroy() without escalating or overwriting state',
  )

  // 6b. Out-of-order POST /world/social replies must not overwrite newer act() state.
  const dom2 = createMockDom()
  globalThis.document = dom2.doc
  const resolvers = []
  const social2 = createSocial({
    mount: dom2.mount,
    now: () => now,
    world: {
      base: 'http://127.0.0.1:0/world',
      me: 'player1',
      name: () => 'player1',
      fetch: () => new Promise((resolve) => { resolvers.push(resolve) }),
    },
    observer: () => ({ at: [0, 0, 0], forward: [0, 0, -1], yaw: 0 }),
    candidates: () => [actor],
    canTalk: () => true,
    pollMs: 0,
  })
  social2.frame()
  const firstAct = social2.act('greet')
  const secondAct = social2.act('antagonize')
  check(resolvers.length === 2, 'two overlapping POST /world/social requests were dispatched')

  // Newer reply (#2) arrives first.
  resolvers[1]({
    ok: true,
    json: async () => ({
      actorId: 'remote/alex',
      name: 'Alex',
      action: 'antagonize',
      bark: { text: 'Back off!', mood: 'hostile', ms: 0, outcome: 'escalated' },
      trust: -0.5,
      mood: 'hostile',
      intercepted: false,
      escalateToMind: false,
    }),
  })
  const secondRes = await secondAct
  check(
    secondRes?.remote === true && social2.lastResult?.action === 'antagonize' && social2.lastResult?.trust === -0.5,
    'newer act() reply updates lastResult cleanly',
  )

  // Stale reply (#1) arrives second and must be dropped.
  resolvers[0]({
    ok: true,
    json: async () => ({
      actorId: 'remote/alex',
      name: 'Alex',
      action: 'greet',
      bark: { text: 'Stale greet reply', mood: 'friendly', ms: 0, outcome: 'friendly' },
      trust: 0.9,
      mood: 'friendly',
      intercepted: false,
      escalateToMind: false,
    }),
  })
  const firstRes = await firstAct
  check(
    firstRes === null && social2.lastResult?.action === 'antagonize' && social2.lastResult?.trust === -0.5 && social2.lastResult?.bark.text === 'Back off!',
    'stale out-of-order POST /world/social reply is dropped without overwriting newer act() state',
  )
  social2.destroy()
}

if (failures.length) {
  console.error(`FAILED\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('social-ui: ok')
process.exit(0)
