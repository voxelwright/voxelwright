// Who holds the camera and the clock in Act 0. Two jobs: the cold open (one unbroken take that ends behind the car)
// and short slow motion at the chase's big moments, heard from `introBeats`. It knows no page and no GPU: the host
// gives it the pose, the car and the clock (main/play-features.ts), and test/intro-director.mjs runs it as it is.
//
// The rules it keeps: the wheel is the player's no later than LATEST_S after the picture appears; a beat never takes
// the wheel, cuts or turns off the road (it only moves the lens and the eye's height over the driving camera); every
// way out of a beat puts the rate, the lens and the camera back at once. With nothing on, it holds no shot and runs no code.
import type { Beat } from './beats.ts'

/** The open, in seconds from the first visible frame: the title leaves, then the player has the wheel. */
export const TITLE_S = 3.2
export const OPEN_S = 4.2
/** Whatever else goes wrong (a stalled frame, a camera taken by someone else), the wheel is free by now. */
export const LATEST_S = 5
/** After a fresh press the wheel is live at once and the eye takes this long to come in behind the car. */
export const SKIP_S = 0.4
/** Slow motion comes in and goes out over these, in real seconds, and no beat starts sooner than GAP_S after another. */
export const IN_S = 0.08, OUT_S = 0.35, GAP_S = 5
/** The loader covers the page for two more frames after it is told to go (loading.html `done`). */
const COVER_FRAMES = 3

/** `hold` is real seconds at `rate`, the way in included and the way out not; lens in degrees, lift in metres. */
interface Moment { rate: number; hold: number; lens: number; lift: number; once?: boolean }
const still = (rate: number, hold: number, lens: number, lift = 0, once = false): Moment => ({ rate, hold, lens, lift, once })
export const MOMENTS: Readonly<Record<string, Moment>> = {
  // The bridge's first barricade only, and short: the gap beside it was the better line.
  smash: still(0.35, 0.45, -7, 0, true),
  // Gentle: the driver has to steer round this one, and needs the time more than the drama.
  cutoff: still(0.7, 0.5, -4),
  through: still(0.35, 0.6, -7),
  air: still(0.4, 0.65, 8, 0.35),
  drop: still(0.4, 0.65, 6),
  // No slow motion: a kick of the lens for shaking a cruiser off or dropping the load on one (it is behind the
  // player, so there is nothing to watch slowly), and a look over what the Core prints.
  broke: still(1, 0.3, 7),
  caught: still(1, 0.3, 7),
  print: still(1, 1.2, 3, 1.6),
  clear: still(0.6, 0.65, 4, 2.4),
}
/** These end a beat or the open on the spot: another camera or a fresh start follows in the same tick. */
const ENDS = new Set(['wreck', 'boxed', 'retry', 'delivered', 'failed'])

export interface Shot { before?(): void; after(dt: number): void }
export interface DirectorHost {
  /** The eye: metres, yaw 0 north and clockwise. The driving camera writes it anew each frame, before the shot. */
  readonly pose: { x: number; y: number; z: number; yaw: number; pitch: number }
  /** The car the player is in: its middle (cells) and the way it points; null with none. */
  car(): { readonly at: readonly number[]; readonly front: readonly number[] } | null
  fov(): number
  setFov(v: number): void
  shot(): Shot | null
  setShot(by: Shot | null): void
  setRate(v: number): void
  /** The player's reduced motion, from the system or the game's own setting. */
  reduced(): boolean
  /** The title over the picture: `wide` with the bars of the take, `plain` with no motion, null to take it away. */
  title(show: 'wide' | 'plain' | null): void
  /** Hears the next fresh press (a key already down does not count). Returns the way to stop hearing. */
  press(fn: () => void): () => void
  /** Real time, milliseconds. */
  now(): number
  later(fn: () => void, ms: number): () => void
  /** Keeps the take at this second, to look at one frame of it (`?introShot=`); null in play. */
  freeze?(): number | null
  emit(beat: Beat): void
}

// The take, over the car's own frame: how far behind and above the eye is, the point ahead it looks at, and the lens.
// It opens on the skyline, holds low behind the two cruisers with the car framed between them, then goes through the gap.
const AT = [0, 1.1, 2.1, 3.1, OPEN_S]
const BACK = [36, 27.5, 21.5, 10, 7.5]
const UP = [6.5, 3.6, 1.8, 1.5, 2]
const AHEAD = [120, 80, 45, 16, 14]
const HIGH = [7, 5, 2.8, 0.9, 0.8]
const LENS = [-25, -24, -19, 3, 0]

/** A monotone cubic through (AT, v): no overshoot, so the eye never dips under the deck between two keys. */
function track(v: readonly number[]): (t: number) => number {
  const n = v.length, slope: number[] = [], m: number[] = []
  for (let i = 0; i < n - 1; i++) slope.push((v[i + 1] - v[i]) / (AT[i + 1] - AT[i]))
  for (let i = 0; i < n; i++) {
    const a = slope[Math.max(0, i - 1)], b = slope[Math.min(n - 2, i)]
    m.push(a * b <= 0 ? 0 : (2 * a * b) / (a + b))
  }
  return (t) => {
    if (t <= 0) return v[0]
    if (t >= AT[n - 1]) return v[n - 1]
    let i = 0
    while (t > AT[i + 1]) i++
    const h = AT[i + 1] - AT[i], u = (t - AT[i]) / h, u2 = u * u, u3 = u2 * u
    return v[i] * (2 * u3 - 3 * u2 + 1) + m[i] * h * (u3 - 2 * u2 + u) + v[i + 1] * (3 * u2 - 2 * u3) + m[i + 1] * h * (u3 - u2)
  }
}
const back = track(BACK), up = track(UP), ahead = track(AHEAD), high = track(HIGH), lensAt = track(LENS)
const ease = (u: number) => { const x = u <= 0 ? 0 : u >= 1 ? 1 : u; return x * x * (3 - 2 * x) }
const M = 10

export interface Director {
  /** Whether the car is still driven for the player. False for good once the wheel is theirs. */
  holding(): boolean
  /** Whether the loading cover is still over the first run. The physics already runs under it, so when this turns
   * false the chase puts the car and the pack back where the open starts. */
  covered(): boolean
  /** The chase asks for the loading cover to lift; the open starts when it has. */
  reveal(): void
  hear(beat: Beat): void
  destroy(): void
  readonly mode: 'idle' | 'open' | 'beat'
}

export function createDirector(h: DirectorHost): Director {
  let mode: Director['mode'] = 'idle'
  // The open: not yet, waiting behind the cover, running, or over for this visit.
  let open: 'none' | 'covered' | 'lifting' | 'live' | 'done' = 'none'
  let frames = 0, liftedAt = 0, startedAt = 0, pressedAt = -1, frozenAt = 0
  let moment: Moment | null = null, t = 0, lastBeat = -Infinity
  let lens = 0
  const played = new Set<string>()
  const front = [0, 0, 0]
  let aimed = false
  const undo: (() => void)[] = []
  let titled = false
  const title = (show: 'wide' | 'plain' | null) => { titled = show !== null; h.title(show) }

  const shot: Shot = { after(dt) { if (mode === 'open') openFrame(dt); else if (mode === 'beat') beatFrame(dt) } }

  function take(next: 'open' | 'beat'): boolean {
    if (h.shot()) return false
    mode = next
    lens = h.fov()
    h.setShot(shot)
    return true
  }

  /** Back to the player's own camera and clock, now. Safe at any time, and more than once. */
  function finish(): void {
    for (const fn of undo.splice(0)) fn()
    if (titled) title(null)
    if (open !== 'none') open = 'done'
    if (mode === 'idle') return
    mode = 'idle'
    moment = null
    h.setRate(1)
    h.setFov(lens)
    if (h.shot() === shot) h.setShot(null)
  }

  function openFrame(dt: number): void {
    const car = h.car(), now = h.now()
    if (!car) { finish(); return }
    if (open === 'lifting' && ++frames >= COVER_FRAMES) {
      open = 'live'
      startedAt = now
      title('wide')
      h.emit({ t: 0, kind: 'open', s: 0 })
      undo.push(h.press(() => { if (pressedAt < 0) { pressedAt = h.now(); frozenAt = (pressedAt - startedAt) / 1000; title(null) } }))
      // A frozen take keeps its title, so that a check can look at it; it goes when the take ends.
      undo.push(h.later(() => { if ((h.freeze?.() ?? null) === null) title(null) }, TITLE_S * 1000))
    }
    let s = open === 'live' ? (now - startedAt) / 1000 : 0
    const kept = h.freeze?.() ?? null
    if (kept !== null) s = kept
    const since = pressedAt < 0 ? -1 : (now - pressedAt) / 1000
    if (s >= OPEN_S || since >= SKIP_S) { finish(); return }
    // The car's heading, smoothed: 46 m back, a degree of steering would swing the eye most of a metre.
    const k = aimed ? 1 - Math.exp(-dt * 5) : 1
    for (let i = 0; i < 3; i++) front[i] += (car.front[i] - front[i]) * k
    aimed = true
    const at = since >= 0 ? frozenAt : s, b = back(at), a = ahead(at)
    const x = car.at[0] / M, y = car.at[1] / M, z = car.at[2] / M, p = h.pose
    const ex = x - front[0] * b, ey = y - front[1] * b + up(at), ez = z - front[2] * b
    const dx = x + front[0] * a - ex, dy = y + front[1] * a + high(at) - ey, dz = z + front[2] * a - ez
    const yaw = Math.atan2(dx, -dz), pitch = Math.atan2(dy, Math.hypot(dx, dz))
    // Into the driving camera's own pose, which is in `pose` as this runs: nothing is left to jump at the end.
    const w = since >= 0 ? Math.max(ease((frozenAt - TITLE_S) / (OPEN_S - TITLE_S)), ease(since / SKIP_S)) : ease((s - TITLE_S) / (OPEN_S - TITLE_S))
    p.x = ex + (p.x - ex) * w
    p.y = ey + (p.y - ey) * w
    p.z = ez + (p.z - ez) * w
    const turn = p.yaw - yaw
    p.yaw = yaw + Math.atan2(Math.sin(turn), Math.cos(turn)) * w
    p.pitch = pitch + (p.pitch - pitch) * w
    h.setFov(lens + lensAt(at) * (1 - w))
  }

  function beatFrame(dt: number): void {
    const car = h.car(), m = moment
    if (!car || !m) { finish(); return }
    t += dt
    if (t >= m.hold + OUT_S) { finish(); return }
    const out = 1 - ease((t - m.hold) / OUT_S)
    h.setRate(1 + (m.rate - 1) * Math.min(ease(t / IN_S), out))
    const c = Math.min(ease(t / 0.25), out), p = h.pose
    h.setFov(lens + m.lens * c)
    // From the hood or the seat the eye stays where it is: there is nothing under it to rise over.
    const away = Math.hypot(p.x - car.at[0] / M, p.z - car.at[2] / M)
    if (m.lift && away > 4) { p.y += m.lift * c; p.pitch -= Math.atan2(m.lift * c, away) }
  }

  return {
    get mode() { return mode },
    holding() {
      // The chase asks as it makes the car, before 'begun'; and the car must be driven while the cover is up.
      if (open === 'none') return !h.reduced()
      if (open === 'covered') return mode === 'open'
      if ((open !== 'lifting' && open !== 'live') || pressedAt >= 0) return false
      if ((h.freeze?.() ?? null) !== null) return true
      const now = h.now()
      return now - liftedAt < LATEST_S * 1000 && (open === 'lifting' || now - startedAt < OPEN_S * 1000)
    },
    covered: () => open === 'none' || open === 'covered',
    reveal() {
      if (open !== 'covered') return
      liftedAt = h.now()
      if (mode === 'open') {
        open = 'lifting'
        if ((h.freeze?.() ?? null) === null) undo.push(h.later(finish, LATEST_S * 1000))
        return
      }
      // Reduced motion: the title over the player's own view, and the wheel at once.
      open = 'done'
      title('plain')
      h.emit({ t: 0, kind: 'open', s: 0 })
      undo.push(h.later(() => title(null), TITLE_S * 1000))
    },
    hear(beat) {
      if (ENDS.has(beat.kind)) { finish(); return }
      if (beat.kind === 'begun') {
        if (open !== 'none') return
        open = 'covered'
        frames = 0
        // Parked on the take's first frame behind the cover, so that the first picture is already this one.
        if (!h.reduced()) take('open')
        return
      }
      const m = Object.hasOwn(MOMENTS, beat.kind) ? MOMENTS[beat.kind] : null
      if (!m || mode === 'open' || (moment && moment.rate < 1) || h.reduced() || (m.once && played.has(beat.kind))) return
      // A load that lands behind the car is not in the picture: nothing to slow the world for.
      if (beat.kind === 'drop' && beat.note !== 'ahead') return
      const now = h.now(), slow = m.rate < 1
      if ((slow && now - lastBeat < GAP_S * 1000) || !h.car()) return
      finish()
      if (!take('beat')) return
      played.add(beat.kind)
      if (slow) lastBeat = now
      moment = m
      t = 0
      // Were the frames to stop, or another camera to take the shot, the world would stay slow.
      undo.push(h.later(finish, (m.hold + OUT_S) * 1000 + 500))
    },
    destroy() { finish(); title(null); open = 'done' },
  }
}
