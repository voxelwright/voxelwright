// Who and what a scene is cast with: the player as a driver, officers, the player's gun, robotaxi scanners, cafés.
// Everything here is the game's own (its cars, clothes, guns, moves and shots), placed by hand. Loaded after director.ts.
// Evaluated as a script, as director.ts is: only `import type` and types may stand outside the function.
import type { Person } from '../../../../engine/page/people.ts'
import type { Piece } from '../../../../engine/page/pieces.ts'
import type { RawShop } from '../../../../engine/page/places-data.ts'
import type { Quat, Vec3 } from '../../../../engine/page/ragdoll-bridge.ts'
import type { CarModel } from '../../../../engine/page/summon.ts'
import type { WalkInPlacement } from '../../../../engine/page/walkin-interiors.ts'
import type { FilmCar, FilmEngine, Ground, PeopleSource } from './director.ts'

/** How `d.mount` dresses the player (`skin`, a character's name), what they drive and what they hold. */
export interface MountOptions { model?: CarModel; hex?: string; skin?: string; deck?: number; tool?: string }

/** An officer as he is drawn. `handR` is filled each time he is, and the shots start from it. */
export interface OfficerFigure extends Person { handR: Float64Array; stride: number }

/** An officer cast by hand. Times are seconds on the squad's own clock. */
export interface Officer {
  p: OfficerFigure
  kind: 'pistol' | 'rifle'
  /** When he fired last. */
  last: number
  /** How long until he may fire again, and how many shots are left in this burst. */
  cool: number
  left: number
  /** Where he runs to, if he does, and how long he waits before he sets off. */
  goal: Ground | null
  delay: number
  /** How fast he runs, m/s. */
  v: number
  crouch: boolean
  /** Where his shots go (cells), in place of near the man. */
  target?: () => Vec3
}

/** The player's gun, aimed at a point wherever the lens is. `eye` (cells) and `dir` are null until the first `aim`. */
export interface PlayerGun {
  eye: Vec3 | null
  dir: Vec3 | null
  down: boolean
  aim(target: Vec3, hold?: number): void
  pull(on: boolean): void
}

/** A shop with its room fitted. n is metres out from its door, s metres along its front. */
export interface ShopSet {
  name: string
  address: string
  fit: WalkInPlacement
  at: (n: number, s: number) => Ground
  P: (n: number, s: number, up?: number) => Vec3
}

declare module './director.ts' {
  interface Director {
    mount: (at: Ground, yaw: number, options?: MountOptions) => Promise<FilmCar>
    hold: (tool: string) => void

    squad: Officer[]
    /** The squad as people to draw. */
    people: PeopleSource
    officer: (at: Ground, options?: { rifle?: boolean; helmet?: boolean; crouch?: boolean; yaw?: number }) => Officer
    stepSquad: (dt: number, man: Vec3, hot: boolean) => void

    /** None on a page without the game's combat. */
    gun?: PlayerGun
    glint: number
    clearLens: number

    scanners: () => void
    shop: (name: string, near: Ground, options?: { couriers?: number; couriersInside?: number }) => Promise<ShopSet>
  }
}

(() => {
  const e = globalThis.engine as FilmEngine, d = globalThis.d, { RAD, cells, unit, mul } = d

  // ── the driver ──
  /** The player, dressed as `skin`, at the wheel of a car: `{ model, hex, skin, deck, tool }`. F (`e.input.tap('KeyF')`) gets out, or bails out at speed. */
  d.mount = async (at, yaw, o = {}) => {
    await e.ensurePlayFeatures?.()
    const eye = d.eye; d.eye = null
    Object.assign(e.pose, { x: at[0], y: d.road(...at, o.deck) + 1.7, z: at[1], yaw: yaw * RAD, pitch: 0 })
    e.me.walk(true); e.me.view = 'behind'; await d.frames(6); d.eye = eye
    if (o.skin) await e.avatar.use(o.skin)
    d.hold(o.tool ?? 'Charge')
    const car = await d.car(o.model ?? 'valor_duelist', at, yaw, { hex: o.hex ?? '#e8480c', deck: o.deck }); await d.dressed()
    d.light(car, [0, 0, 1])
    e.alive.mount(car); await d.frames(16); d.lay(car, at, yaw, o.deck); await d.frames(6)
    return car
  }
  /** Puts one of the game's tools in the player's hands, by its name. */
  d.hold = (name) => { const i = e.getTools().indexOf(name); if (i < 0) throw new Error(`no tool ${name}: there is ${e.getTools().join(', ')}`); e.pickTool(i) }

  // ── officers ──
  let clock = 0, count = 0, roll = 11
  const dice = () => (roll = (roll * 48271) % 2147483647) / 2147483647
  d.squad = []
  { const people = () => globalThis.d.squad.map((o) => o.p); d.own('squad', () => { e.folk.from.push((...a) => globalThis.d.people?.(...a) ?? []); return 1 }); d.people = people }
  /** An officer on foot at [x, z]: `{ rifle, helmet, crouch, yaw }`. `d.stepSquad` moves them; `o.goal = [x, z]` makes one run there. */
  d.officer = ([x, z], o = {}) => {
    const w = e.police?.wardrobe; if (!w) throw new Error('no police here: `await e.ensurePlayFeatures()` first')
    const kind = o.rifle ? 'rifle' : 'pistol'
    const p: OfficerFigure = { at: [x * 10, d.road(x, z) * 10, z * 10], yaw: (o.yaw ?? 0) * RAD, seed: 0x7a0000 + 91 + count++ * 7, sfSpecialist: o.helmet ? w.skins.pursuit : w.skins.patrol, handR: new Float64Array(12), down: 0,
      weaponAnim: { tool: kind, ads: true, fireAge: 9, fireSeq: 0 }, stride: 0, walking: 0, running: 0, pace: 0, time: 0, look: w.looks[kind], weaponMesh: w.guns[kind] }
    const one: Officer = { p, kind, last: -9, cool: 0.2 + (count * 0.37) % 0.9, left: 3, goal: null, delay: 0, v: 0, crouch: o.crouch ?? false }
    d.squad.push(one); return one
  }
  const run = (o: Officer, dt: number) => {
    const p = o.p; o.delay -= dt
    const dx = o.goal![0] - p.at[0] / 10, dz = o.goal![1] - p.at[2] / 10, far = Math.hypot(dx, dz)
    o.v += ((o.delay > 0 || far < 0.4 ? 0 : 5.6) - o.v) * (1 - Math.exp(-dt / 0.16))
    if (o.v > 0.2) {
      const turn = Math.atan2(dx, -dz) - p.yaw, s = Math.min(far, o.v * dt)
      p.yaw += Math.atan2(Math.sin(turn), Math.cos(turn)) * (1 - Math.exp(-dt / 0.07))
      const x = p.at[0] + Math.sin(p.yaw) * s * 10, z = p.at[2] - Math.cos(p.yaw) * s * 10
      p.at = [x, e.feet(Math.round(x), Math.round(z)), z]
    }
    const pace = o.v * 10
    p.stride += pace * dt; p.pace = pace; p.walking = pace > 2 ? 1 : 0; p.running = d.clamp((pace - 18) / 18, 0, 1); p.crouching = false
    if (o.v > 0.5) { p.move = undefined; p.weaponAnim = undefined; p.weaponMesh = undefined }
  }
  const shoot = (o: Officer, aim: Vec3) => {
    const p = o.p, h = p.handR, m = p.weaponMesh!.muzzle, rifle = o.kind === 'rifle'
    o.last = clock; o.left--; o.cool = o.left > 0 ? (rifle ? 0.11 : 0.24) : 0.35 + dice() * 0.5; if (o.left <= 0) o.left = rifle ? 4 : 2
    const held = Math.hypot(h[0], h[1], h[2]) > 0.5 && Math.hypot(h[9] - p.at[0], h[11] - p.at[2]) < 25
    const from: Vec3 = held ? [0, 1, 2].map((i) => h[9 + i] + h[i] * m[0] + h[3 + i] * m[1] + h[6 + i] * m[2]) as Vec3 : [p.at[0] + Math.sin(p.yaw) * 6, p.at[1] + 13.5, p.at[2] - Math.cos(p.yaw) * 6]
    const to: Vec3 = o.target?.() ?? [aim[0] + (dice() - .5) * 26, aim[1] + (dice() - .35) * 14, aim[2] + (dice() - .5) * 26]
    const back = unit([from[0] - to[0], from[1] - to[1], from[2] - to[2]])
    e.smoke.glint?.(from, 3); e.combat!.addTracer(from, to, { speed: rifle ? 7600 : 5800 })
    e.debris.spark(to, 7, { dir: [back[0], 0.4, back[2]], speed: 50, spread: 0.65, lasts: 0.26, size: 0.1 })
  }
  /** Every frame: the officers aim at `man` ([x, y, z] of his feet, metres), fire in short bursts while `hot`, or run to their goals. */
  d.stepSquad = (dt, man, hot) => {
    clock += dt
    const aim = cells([man[0], man[1] + 1.1, man[2]]), moves = e.police!.wardrobe.moves
    for (const o of d.squad) {
      const p = o.p, both = o.kind === 'rifle'; p.time = clock
      if (o.goal) { run(o, dt); continue }
      p.crouching = o.crouch; p.yaw = Math.atan2(aim[0] - p.at[0], -(aim[2] - p.at[2]))
      if (hot && (o.cool -= dt) <= 0) shoot(o, aim)
      const age = clock - o.last, firing = age < 0.24
      p.move = { move: moves[firing ? (both ? 'fire-both' : 'fire') : both ? 'aim-both' : 'aim'], t: firing ? age : 0.25, aim }
      p.weaponAnim = { tool: o.kind, ads: true, fireAge: age, fireSeq: o.last }
    }
  }

  // ── the player's gun ──
  // Fired from their own shoulder at a chosen point, wherever the lens is, with the kick held down so the burst stays on it.
  if (e.combat) {
    const own = d.own('combat', () => ({ update: e.combat!.update.bind(e.combat), primary: e.combat!.primary.bind(e.combat) }))
    e.combat.update = (dt, eye, dir) => { const g = globalThis.d.gun!; return own.update(dt, g.eye ?? eye, g.dir ?? dir) }
    d.gun = {
      eye: null, dir: null, down: false,
      /** Aims at `target` ([x, y, z], metres). Every frame. */
      aim(target, hold = 0.9) {
        const m = d.me(); if (!m) return
        const eye: Vec3 = [m[0], m[1] + 1.5, m[2]], v = target.map((x, i) => x - eye[i]), k = e.combat!.telemetry?.()?.recoilDeg ?? [0, 0]
        const yaw = Math.atan2(v[0], -v[2]), pitch = Math.atan2(v[1], Math.hypot(v[0], v[2])), y = yaw - k[1] * RAD * hold, q = pitch - k[0] * RAD * hold
        this.eye = cells(eye); this.dir = [Math.sin(y) * Math.cos(q), Math.sin(q), -Math.cos(y) * Math.cos(q)]
        d.face(yaw / RAD, pitch / RAD)
      },
      /** Pulls the trigger or lets go of it. */
      pull(on) { if (on === this.down) return; this.down = on; own.primary(this.eye!, this.dir!, on) /* once aimed */ },
    }
  }
  // Rapid fire stacks its flashes into one fireball on a close lens: `d.glint` shrinks them, and nothing burns nearer to the lens than `d.clearLens` metres.
  d.glint = 1; d.clearLens = 0
  const close = (at: Readonly<Vec3>) => { const l = e.film.lens, s = globalThis.d; return !!l && s.clearLens > 0 && Math.hypot(at[0] / 10 - l.p[0], at[1] / 10 - l.p[1], at[2] / 10 - l.p[2]) < s.clearLens }
  if (e.smoke.glint) { const f = d.own('glint', () => e.smoke.glint.bind(e.smoke)); e.smoke.glint = (at, r, ...a) => (close(at) ? undefined : f(at, r * globalThis.d.glint, ...a)) }
  if (e.smoke.emitMoltenSparks) { const f = d.own('molten', () => e.smoke.emitMoltenSparks.bind(e.smoke)); e.smoke.emitMoltenSparks = (at, ...a) => (close(at) ? undefined : f(at, ...a)) }
  { const f = d.own('spark', () => e.debris.spark.bind(e.debris)); e.debris.spark = (at, ...a) => (close(at) ? undefined : f(at, ...a)) }

  // ── robotaxi roof scanners ──
  const LAMP = 15, GLOSS = 12, GLASS = 14, grey = (s: number) => 1 + s, hue = (h: number, tone: number) => 16 + h * 10 + tone, cell = (material: number, colour: number) => material | (colour << 8)
  const scanner = (stuck: boolean) => d.own(`scanner${stuck}`, () => {
    const W = 18, H = 12, D = 18, kinds = new Uint16Array(W * H * D), [ring, beam] = stuck ? [hue(2, 4), hue(3, 3)] : [hue(11, 4), hue(10, 4)]
    for (let y = 0; y < H; y++) for (let z = 0; z < D; z++) for (let x = 0; x < W; x++) {
      const r = y >= 10 ? 5 : y >= 8 ? 6.8 : y >= 2 ? 7.8 : 7, dx = x + .5 - W / 2, dz = z + .5 - D / 2, far = Math.hypot(dx, dz), face = far > r - 1.7
      if (far > r) continue
      let k = cell(GLASS, grey(13))
      if (y >= 9) k = cell(GLOSS, y === 11 ? hue(stuck ? 2 : 10, 4) : grey(1))
      else if (y === 7 && far > r - 1.6) k = cell(GLOSS, hue(stuck ? 2 : 10, 4))
      else if (y < 2) k = cell(GLOSS, grey(11))
      else if (face && dx > 0 && Math.abs(dz) < 1.3 && (y === 4 || y === 5)) k = cell(LAMP, grey(0))
      else if (face && dx > 0 && Math.abs(dz) < 3 && y >= 3 && y <= 6) k = cell(LAMP, beam)
      else if (face && (y === 4 || y === 5)) k = cell(LAMP, ring)
      kinds[x + W * (z + D * y)] = k
    }
    return Object.assign(e.prop(kinds, [W, H, D]), { com: [W / 2, 0, D / 2] })
  })
  /** A lit, turning scanner on every robotaxi within 110 m of the lens until the next scene. `car.stuck = true` turns that car's amber. */
  d.scanners = () => {
    const pieces = new Map<string, Piece>(); let time = 0
    d.each.push((_t, dt) => {
      time += dt || 1 / 60
      const seen = new Set<string>()
      const put = (key: string, pos: Vec3, rot: Quat, spin: number, stuck: boolean) => {
        key += stuck; seen.add(key)
        let p = pieces.get(key)
        if (!p) { p = e.falling.add(scanner(stuck), true); p.cell = 0.28; pieces.set(key, p) }
        const a = time * spin; p.pos = pos; p.rot = mul(rot, [0, Math.sin(a / 2), 0, Math.cos(a / 2)])
      }
      d.cars.forEach((car, i) => { if (car?.alive && car.__model === 'paymo') put(`car${i}`, e.alive.placeLocal!(car, [car.size[0] / 2 - 2.6, 17.5, car.size[2] / 2])!, e.alive.where(car)!.rot, 5.8, !!car.stuck) })
      for (const c of d.eye ? e.street.snapshot(d.eye.p[0] * 10, d.eye.p[2] * 10, 1100) : []) {
        if (c.modelId !== 'paymo' || c.living) continue
        put(`street${c.id}`, [c.x - Math.cos(c.heading) * 2.6, c.y + 17.5, c.z - Math.sin(c.heading) * 2.6], [0, Math.sin(-c.heading / 2), 0, Math.cos(-c.heading / 2)], c.v > 2 ? 5.6 : 2.6, false)
      }
      for (const [k, p] of pieces) if (!seen.has(k)) { p.destroy(); pieces.delete(k) }
    })
    d.strike.push(() => { for (const p of pieces.values()) p.destroy(); pieces.clear() })
  }

  // ── a real café, open to walk into, with couriers ──
  /**
   * The shop whose name has `name` in it, near [x, z], fitted with its room and `couriers` waiting outside. Answers its set:
   * `P(n, s, up)` is n metres out from the door, s along the front, up from its floor; `at(n, s)` is that as [x, z].
   */
  d.shop = async (name, [x, z], { couriers = 0, couriersInside = 0 } = {}) => {
    await e.ensurePlayFeatures?.(); await d.frames(20)
    const { shops }: { shops: (RawShop & { id?: string })[] } = await (await fetch('/bay/places.json')).json()
    const s = shops.filter((q) => (q.fn || q.n || '').includes(name)).sort((a, b) => Math.hypot(a.x - x, a.z - z) - Math.hypot(b.x - x, b.z - z))[0]
    if (!s || Math.hypot(s.x - x, s.z - z) > 80) throw new Error(`no shop called ${name} within 80 m`)
    const meta = { id: s.id || `${s.x.toFixed(1)},${s.z.toFixed(1)}`, name: s.fn || s.n, category: s.c, brandId: s.br ?? null, x: s.x, z: s.z, nx: s.nx, nz: s.nz, widthM: s.w ?? 8, heightM: s.h ?? 8, address: s.a || '' }
    const [nx, nz] = unit([s.nx || 0, s.nz || 1]), out: Ground = [s.x + nx * 8, s.z + nz * 8], y = d.road(...out) + 2
    d.see([out[0], y, out[1]], [s.x, y, s.z], 50); await d.frames(25)
    if (!e.walkIn?.ensureShop(meta, couriersInside)) throw new Error(`${meta.name} has no room to walk into`)
    await d.frames(60)
    const fit = e.walkIn.ensureShop(meta, couriersInside)! // it had one a second ago
    if (couriers && e.delivery) {
      e.delivery.startShift?.({ focus: 'citywide' })
      const spot = e.delivery.hangouts?.[0]; if (spot) Object.assign(spot, { x: fit.doorX + fit.nx * 2.4 - fit.nz * 2.2, z: fit.doorZ + fit.nz * 2.4 + fit.nx * 2.2, driverCount: couriers })
    }
    d.clear([fit.doorX, fit.doorZ], 13)
    const at = (n: number, along: number): Ground => [fit.doorX + fit.nx * n - fit.nz * along, fit.doorZ + fit.nz * n + fit.nx * along]
    return { name: meta.name, address: meta.address, fit, at, P: (n, along, up = 0) => { const [a, b] = at(n, along); return [a, fit.floorYCells / 10 + up, b] } }
  }
})()
