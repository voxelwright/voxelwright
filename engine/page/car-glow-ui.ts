// Car glow's menu and its accents on the screen (#632). The colours, the stored choice, the light and the accents'
// spawning are car-glow.ts's; this file opens the menu (U while driving, the Glow key by touch), keeps the choice,
// reads the driven car each frame and draws the accents over the picture as flat inked shapes.
//
// The accents are drawn on a 2D canvas over the WebGPU picture: they are graphic marks, not lit things, so they skip
// the HDR chain, bloom and TAA (visual-effects rule 9 does not reach them) and have no depth. Those that fall behind
// the driven car's own outline, farther than its middle, are not drawn, so a stroke off the far wheel never lies over
// the body; anything else between the eye and the car (a pole, a passing car) does not hide them.
import {
  accents, colourOf, emitUnderglow, loadPrefs, savePrefs,
  ACCENT_CAP, ACCENT_STRIDE, FLICK, GLOW_COLOURS, KICK, SPARK,
  type CarPose, type DriveSample, type GlowPrefs, type GlowStore,
} from './car-glow.ts'
import type { Input } from './input.ts'
import type { LocalLightSink } from './lights.ts'
import type { Living } from './living.ts'
import type { View } from './march.ts'

export interface CarGlow {
  readonly prefs: Readonly<GlowPrefs>
  /** The underglow is on and a car is being driven: the light under it is this file's (delivery.ts leaves its kit's pool out). */
  readonly lit: boolean
  set(change: Partial<GlowPrefs>): void
  open(): void
  close(): void
  toggle(): void
  readonly isOpen: boolean
  /** Emits the underglow's light for the frame (main.ts `updateLocalLights`). */
  lights(sink: LocalLightSink): void
  /** Steps and draws the accents (after the eye has moved this frame). */
  frame(dt: number): void
  /** Clears the accents (reset, leaving the realm). */
  reset(): void
  /** How many accents are alive (for checks). */
  readonly live: number
}

const STYLE = /* css */ `
#glow-picker {
  --gp-accent: #27e3ff;
  --gp-bg: rgba(13, 17, 24, 0.94);
  --gp-line: rgba(255, 255, 255, 0.12);
  --gp-ink: #f2f5fa;
  --gp-muted: rgba(226, 232, 242, 0.72);
  position: fixed;
  inset: auto auto auto max(16px, calc(env(safe-area-inset-left, 0px) + 12px));
  top: 50%;
  transform: translateY(-50%);
  margin: 0;
  padding: 0;
  width: min(328px, calc(100vw - 32px));
  max-height: calc(100dvh - 32px);
  border: 1px solid var(--gp-line);
  border-radius: 18px;
  background: var(--gp-bg);
  color: var(--gp-ink);
  box-shadow: 0 20px 56px rgba(0, 0, 0, 0.58), 0 0 0 1px rgba(255, 255, 255, 0.04) inset;
  backdrop-filter: blur(20px);
  -webkit-backdrop-filter: blur(20px);
  font: 400 13.5px/1.4 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
  overflow: auto;
  overscroll-behavior: contain;
  user-select: none;
  -webkit-user-select: none;
}
/* The car stays in sight while choosing: no dimming over the picture. */
#glow-picker::backdrop { background: transparent; }
#glow-picker[open] { display: flex; flex-direction: column; }
#glow-picker * { box-sizing: border-box; }
#glow-picker :is(button):focus:not(:focus-visible) { outline: none; }
#glow-picker :is(button):focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
#glow-picker .gp-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 14px 14px 10px 16px; border-bottom: 1px solid rgba(255, 255, 255, 0.07); }
#glow-picker .gp-title { margin: 0; font: 700 15px/1.15 -apple-system, system-ui, sans-serif; letter-spacing: -0.01em; color: #fff; }
#glow-picker .gp-key { margin-left: 8px; padding: 2px 5px; border-radius: 4px; background: rgba(255, 255, 255, 0.1); color: var(--gp-muted); font: 600 10.5px/1 ui-monospace, SFMono-Regular, Menlo, monospace; }
#glow-picker .gp-close { display: inline-flex; align-items: center; justify-content: center; width: 36px; height: 36px; border: 0; border-radius: 10px; background: rgba(255, 255, 255, 0.07); color: #e4eaf3; font: 500 20px/1 -apple-system, system-ui, sans-serif; cursor: pointer; touch-action: manipulation; }
#glow-picker .gp-close:hover { background: rgba(255, 255, 255, 0.14); }
#glow-picker .gp-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; width: 100%; padding: 12px 16px; border: 0; background: transparent; color: inherit; text-align: left; font: inherit; cursor: pointer; touch-action: manipulation; }
#glow-picker .gp-row:hover { background: rgba(255, 255, 255, 0.05); }
#glow-picker .gp-row-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
#glow-picker .gp-row-name { font: 650 14px/1.2 -apple-system, system-ui, sans-serif; color: #fff; }
#glow-picker .gp-row-note { font-size: 12px; color: var(--gp-muted); }
/* A switch: its knob's place and the word say the state, not its colour alone (game-ux rule 10). */
#glow-picker .gp-switch { position: relative; flex: none; display: inline-flex; align-items: center; gap: 8px; font: 700 11px/1 -apple-system, system-ui, sans-serif; letter-spacing: 0.06em; text-transform: uppercase; color: var(--gp-muted); }
#glow-picker .gp-track { position: relative; width: 44px; height: 26px; border-radius: 999px; background: rgba(255, 255, 255, 0.16); border: 1.5px solid rgba(255, 255, 255, 0.34); transition: background 0.16s ease; }
#glow-picker .gp-knob { position: absolute; top: 2px; left: 2px; width: 19px; height: 19px; border-radius: 50%; background: #c9d2df; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.5); transition: transform 0.16s ease, background 0.16s ease; }
#glow-picker [aria-checked="true"] .gp-track { background: color-mix(in srgb, var(--gp-accent) 62%, #0d1118); border-color: var(--gp-accent); }
#glow-picker [aria-checked="true"] .gp-knob { transform: translateX(18px); background: #fff; }
#glow-picker [aria-checked="true"] .gp-switch { color: #fff; }
#glow-picker .gp-colours { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; padding: 4px 12px 12px; border-bottom: 1px solid rgba(255, 255, 255, 0.07); }
#glow-picker .gp-legend { grid-column: 1 / -1; padding: 6px 4px 2px; font: 700 10.5px/1.2 -apple-system, system-ui, sans-serif; letter-spacing: 0.08em; text-transform: uppercase; color: var(--gp-muted); }
#glow-picker .gp-colour { display: flex; align-items: center; gap: 9px; min-height: 40px; padding: 6px 8px; border: 1.5px solid transparent; border-radius: 10px; background: rgba(255, 255, 255, 0.05); color: #eef2f8; font: 600 12.5px/1.15 -apple-system, system-ui, sans-serif; text-align: left; cursor: pointer; touch-action: manipulation; }
#glow-picker .gp-colour:hover { background: rgba(255, 255, 255, 0.1); }
#glow-picker .gp-chip { position: relative; flex: none; width: 22px; height: 22px; border-radius: 50%; background: var(--c); box-shadow: 0 0 0 1.5px rgba(0, 0, 0, 0.55), 0 0 10px color-mix(in srgb, var(--c) 55%, transparent); }
#glow-picker .gp-colour[aria-checked="true"] { border-color: #fff; background: rgba(255, 255, 255, 0.12); }
/* The chosen one is marked with a tick on its chip too. */
#glow-picker .gp-colour[aria-checked="true"] .gp-chip::after { content: ""; position: absolute; left: 7px; top: 4px; width: 5px; height: 10px; border: solid #0b0e14; border-width: 0 2.5px 2.5px 0; transform: rotate(45deg); }
#glow-picker .gp-foot { padding: 10px 16px 14px; font-size: 12px; color: var(--gp-muted); }
#glow-picker .gp-foot[hidden] { display: none; }
@media (pointer: coarse) {
  #glow-picker .gp-close { width: 44px; height: 44px; }
  #glow-picker .gp-colour { min-height: 44px; }
  #glow-picker .gp-key { display: none; }
}
/* A phone held upright: a sheet along the top, the car below it still in sight. */
@media (max-width: 560px) and (orientation: portrait) {
  #glow-picker { top: max(12px, calc(env(safe-area-inset-top, 0px) + 8px)); left: 12px; right: 12px; width: auto; transform: none; max-height: 52dvh; }
}
/* A phone on its side: a column at the left edge. */
@media (max-height: 520px) and (orientation: landscape) {
  #glow-picker { top: max(8px, env(safe-area-inset-top, 0px)); transform: none; max-height: calc(100dvh - 16px); width: min(300px, 46vw); }
  #glow-picker .gp-row { padding: 8px 14px; }
}
@media (prefers-reduced-motion: reduce) {
  #glow-picker .gp-track, #glow-picker .gp-knob { transition: none; }
}
/* Over the picture, under every control: the accents. */
[data-panel="glow-fx"] { position: absolute; inset: 0; pointer-events: none; }
[data-panel="glow-fx"] canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
[data-panel="glow-fx"] canvas[hidden] { display: none; }
`

const INK = '#0b0e14'

/** Turns v by quaternion q. */
const turn = (q: readonly number[], v: readonly number[]): [number, number, number] => {
  const [x, y, z, w] = q, tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0])
  return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)]
}
const FRONTS = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] as const

export function createCarGlow(o: {
  alive: Living
  input: Input
  /** The hud's panels: the accents' canvas is laid in one, under the others. */
  panel(name: string): HTMLElement
  /** The eye this frame and the picture's size in CSS pixels. */
  view(): View
  size(): { w: number; h: number }
  /** The world's clock rate (0 when time is stopped). */
  rate(): number
  store?: GlowStore | null
}): CarGlow {
  const store: GlowStore | null = o.store !== undefined ? o.store : (() => { try { return globalThis.localStorage ?? null } catch { return null } })()
  let prefs = loadPrefs(store)
  const reducedQuery = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null
  let reduced = !!reducedQuery?.matches
  reducedQuery?.addEventListener?.('change', (e) => { reduced = e.matches; sync() })
  const pool = accents()
  let boostLift = 0

  // ---- The driven car, read once a frame ------------------------------------------------------------------
  const pose = (): CarPose | null => {
    const r = o.alive.riding
    if (!r || !r.alive || (r.controls ?? 'drive') !== 'drive') return null
    const w = o.alive.where(r)
    if (!w) return null
    const f = turn(w.rot, FRONTS[r.motor.front] ?? FRONTS[0]), up = turn(w.rot, [0, 1, 0])
    const long = r.motor.front < 2
    return { at: w.at, front: f, up, halfLen: (long ? r.size[0] : r.size[2]) * 0.5, halfWide: (long ? r.size[2] : r.size[0]) * 0.5, halfHigh: r.size[1] * 0.5 }
  }

  // ---- The menu ---------------------------------------------------------------------------------------------
  let dialog: HTMLDialogElement | null = null
  let glowRow: HTMLButtonElement | null = null, accentRow: HTMLButtonElement | null = null, foot: HTMLElement | null = null
  const colourBtns: HTMLButtonElement[] = []
  let leaveInput: (() => void) | null = null
  let returnFocus: HTMLElement | null = null

  const switchRow = (name: string, note: string, press: () => void) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: 'gp-row' })
    b.setAttribute('role', 'switch')
    const text = Object.assign(document.createElement('span'), { className: 'gp-row-text' })
    text.append(Object.assign(document.createElement('span'), { className: 'gp-row-name', textContent: name }), Object.assign(document.createElement('span'), { className: 'gp-row-note', textContent: note }))
    const sw = Object.assign(document.createElement('span'), { className: 'gp-switch' })
    sw.setAttribute('aria-hidden', 'true')
    const word = Object.assign(document.createElement('span'), { className: 'gp-word' })
    const track = Object.assign(document.createElement('span'), { className: 'gp-track' })
    track.append(Object.assign(document.createElement('span'), { className: 'gp-knob' }))
    sw.append(word, track)
    b.append(text, sw)
    b.addEventListener('click', (e) => { e.preventDefault(); press() })
    return b
  }

  const build = () => {
    if (!document.getElementById('glow-picker-style')) {
      const style = Object.assign(document.createElement('style'), { id: 'glow-picker-style', textContent: STYLE })
      document.head.append(style)
    }
    const d = document.createElement('dialog')
    d.id = 'glow-picker'
    d.setAttribute('aria-labelledby', 'glow-picker-title')
    const head = Object.assign(document.createElement('div'), { className: 'gp-head' })
    const title = Object.assign(document.createElement('h2'), { className: 'gp-title', id: 'glow-picker-title', textContent: 'Car glow' })
    title.append(Object.assign(document.createElement('span'), { className: 'gp-key', textContent: 'U' }))
    const close = Object.assign(document.createElement('button'), { type: 'button', className: 'gp-close', textContent: '×' })
    close.setAttribute('aria-label', 'Close car glow')
    close.addEventListener('click', () => api.close())
    head.append(title, close)
    glowRow = switchRow('Underglow', 'Lights the road under your car', () => api.set({ glow: !prefs.glow }))
    const colours = Object.assign(document.createElement('div'), { className: 'gp-colours' })
    colours.setAttribute('role', 'radiogroup')
    colours.setAttribute('aria-labelledby', 'glow-picker-colours')
    colours.append(Object.assign(document.createElement('div'), { className: 'gp-legend', id: 'glow-picker-colours', textContent: 'Colour' }))
    colourBtns.length = 0
    for (const c of GLOW_COLOURS) {
      const b = Object.assign(document.createElement('button'), { type: 'button', className: 'gp-colour' })
      b.setAttribute('role', 'radio')
      b.dataset.colour = c.id
      const chip = Object.assign(document.createElement('span'), { className: 'gp-chip' })
      chip.style.setProperty('--c', c.hex)
      b.append(chip, Object.assign(document.createElement('span'), { textContent: c.name }))
      b.addEventListener('click', () => api.set({ colour: c.id }))
      // Arrows move along the group, as a radio group's do; Tab leaves it from the chosen one.
      b.addEventListener('keydown', (e) => {
        const i = GLOW_COLOURS.indexOf(c), n = GLOW_COLOURS.length
        const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0
        if (!step) return
        e.preventDefault()
        const next = GLOW_COLOURS[(i + step + n) % n]
        api.set({ colour: next.id })
        colourBtns[(i + step + n) % n]?.focus()
      })
      colourBtns.push(b)
      colours.append(b)
    }
    accentRow = switchRow('Drift & boost marks', 'Inked strokes when you slide or boost', () => api.set({ accents: !prefs.accents }))
    foot = Object.assign(document.createElement('p'), { className: 'gp-foot' })
    d.append(head, glowRow, colours, accentRow, foot)
    d.addEventListener('close', () => {
      leaveInput?.(); leaveInput = null
      const back = returnFocus
      returnFocus = null
      if (back?.isConnected) back.focus({ preventScroll: true })
    })
    // Keys pressed in the menu go no further: no driving key reaches the world while it is open.
    // Escape and U close it at once (the dialog's own close event comes a task later, and a key in between would be lost).
    d.addEventListener('keydown', (e) => {
      if ((e.code === 'KeyU' || e.key === 'Escape') && !e.repeat) { e.preventDefault(); api.close() }
      e.stopPropagation()
    })
    // A click on the picture beside the menu closes it, as a light-dismiss menu does.
    d.addEventListener('click', (e) => { if (e.target === d) { const r = d.getBoundingClientRect(); if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) api.close() } })
    document.body.append(d)
    dialog = d
    sync()
  }

  const setSwitch = (b: HTMLButtonElement | null, on: boolean) => {
    if (!b) return
    b.setAttribute('aria-checked', String(on))
    const word = b.querySelector('.gp-word')
    if (word) word.textContent = on ? 'On' : 'Off'
  }
  const sync = () => {
    if (!dialog) return
    const c = colourOf(prefs.colour)
    dialog.style.setProperty('--gp-accent', c.hex)
    setSwitch(glowRow, prefs.glow)
    setSwitch(accentRow, prefs.accents)
    for (const b of colourBtns) {
      const on = b.dataset.colour === prefs.colour
      b.setAttribute('aria-checked', String(on))
      b.tabIndex = on ? 0 : -1
    }
    if (foot) {
      const notes: string[] = []
      if (reduced && prefs.accents) notes.push('Reduced motion is on: the marks stay still and fewer.')
      if (!o.alive.riding) notes.push('Shows while you drive.')
      foot.textContent = notes.join(' ')
      foot.hidden = notes.length === 0
    }
  }

  // ---- The accents' canvas ----------------------------------------------------------------------------------
  let canvas: HTMLCanvasElement | null = null
  let ctx: CanvasRenderingContext2D | null = null
  let drawn = false
  const surface = () => {
    if (canvas) return ctx
    const panel = o.panel('glow-fx')
    // Under every other control the hud lays.
    panel.parentElement?.prepend(panel)
    canvas = document.createElement('canvas')
    canvas.hidden = true
    canvas.setAttribute('aria-hidden', 'true')
    panel.append(canvas)
    ctx = canvas.getContext('2d')
    return ctx
  }

  const sample: DriveSample = { driving: false, drifting: false, slip: 0, latSpeed: 0, boosting: false, kmh: 0, pose: null }
  const screen = new Float32Array(ACCENT_CAP * 4)
  const tmp = new Float32Array(4)

  const draw = (car: CarPose | null) => {
    const live = pool.live
    if (!live && !drawn) return
    const c = surface()
    if (!c || !canvas) return
    const { w, h } = o.size()
    const dpr = Math.min(1.5, globalThis.devicePixelRatio || 1)
    const pw = Math.max(1, Math.round(w * dpr)), ph = Math.max(1, Math.round(h * dpr))
    if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph }
    c.setTransform(1, 0, 0, 1, 0, 0)
    c.clearRect(0, 0, pw, ph)
    drawn = false
    if (!live) { canvas.hidden = true; return }
    canvas.hidden = false
    c.setTransform(dpr, 0, 0, dpr, 0, 0)
    const v = o.view(), half = h / 2, k = half / v.tanHalf
    const [ex, ey, ez] = v.eye, F = v.forward, R = v.right, U = v.up
    /** Projects a world point: x, y on the screen, its depth and pixels a cell there; false behind the eye. */
    const proj = (x: number, y: number, z: number, out: Float32Array, i: number) => {
      const dx = x - ex, dy = y - ey, dz = z - ez
      const d = dx * F[0] + dy * F[1] + dz * F[2]
      if (d <= 2) return false
      out[i] = w / 2 + ((dx * R[0] + dy * R[1] + dz * R[2]) / d) * k
      out[i + 1] = half - ((dx * U[0] + dy * U[1] + dz * U[2]) / d) * k
      out[i + 2] = d
      out[i + 3] = k / d
      return true
    }
    // The car's outline on the screen and its middle's depth: what falls behind it is hidden by it.
    let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity, carDepth = Infinity
    if (car) {
      const [fx, fy, fz] = car.front, [ux, uy, uz] = car.up
      const rx = fy * uz - fz * uy, ry = fz * ux - fx * uz, rz = fx * uy - fy * ux
      for (let n = 0; n < 8; n++) {
        const a = (n & 1 ? 1 : -1) * car.halfLen, s = (n & 2 ? 1 : -1) * car.halfWide, hh = (n & 4 ? 1 : -1) * car.halfHigh
        if (!proj(car.at[0] + fx * a + rx * s + ux * hh, car.at[1] + fy * a + ry * s + uy * hh, car.at[2] + fz * a + rz * s + uz * hh, tmp, 0)) continue
        bx0 = Math.min(bx0, tmp[0]); bx1 = Math.max(bx1, tmp[0]); by0 = Math.min(by0, tmp[1]); by1 = Math.max(by1, tmp[1])
      }
      if (proj(car.at[0], car.at[1], car.at[2], tmp, 0)) carDepth = tmp[2]
      const shrinkX = (bx1 - bx0) * 0.06, shrinkY = (by1 - by0) * 0.06
      bx0 += shrinkX; bx1 -= shrinkX; by0 += shrinkY; by1 -= shrinkY
    }
    const fill = colourOf(prefs.colour).hex
    const data = pool.data
    c.lineJoin = 'round'; c.lineCap = 'round'
    for (let i = 0; i < ACCENT_CAP; i++) {
      const a = i * ACCENT_STRIDE
      const life = data[a + 12]
      if (life <= 0) continue
      const s = i * 4
      if (!proj(data[a + 1], data[a + 2], data[a + 3], screen, s)) continue
      const sx = screen[s], sy = screen[s + 1], depth = screen[s + 2], px = screen[s + 3]
      if (depth > carDepth + 2 && sx > bx0 && sx < bx1 && sy > by0 && sy < by1) continue
      const t = data[a + 11] / life, kind = data[a], size = data[a + 13], seed = data[a + 10]
      const grow = Math.min(1, t / 0.18), fade = t < 0.55 ? 1 : 1 - (t - 0.55) / 0.45
      // (Capped on the screen: a mark flung past the eye never fills it, visual-effects rule 5.)
      const r = Math.min(size * px, h * 0.12)
      if (r < 1.2 || sx < -r * 4 || sx > w + r * 4 || sy < -r * 4 || sy > h + r * 4) continue
      c.globalAlpha = Math.max(0, fade)
      // Its direction on the screen.
      let ux = 1, uy = 0
      if (kind !== SPARK && kind !== KICK) {
        if (proj(data[a + 1] + data[a + 7] * size, data[a + 2] + data[a + 8] * size, data[a + 3] + data[a + 9] * size, tmp, 0)) {
          const ddx = tmp[0] - sx, ddy = tmp[1] - sy, l = Math.hypot(ddx, ddy)
          if (l > 0.5) { ux = ddx / l; uy = ddy / l }
        }
      }
      if (kind === FLICK) {
        // A tapered brush stroke, curved, with a white wet line along its spine.
        const len = r * (0.6 + 0.6 * grow), wid = r * 0.34 * (1 - t * 0.5), bend = (seed - 0.5) * 0.8 + 0.35
        const nx = -uy, ny = ux
        const tx = sx + ux * len, ty = sy + uy * len
        const mx = sx + ux * len * 0.5 + nx * len * bend * 0.35, my = sy + uy * len * 0.5 + ny * len * bend * 0.35
        c.beginPath()
        c.moveTo(sx, sy)
        c.quadraticCurveTo(mx + nx * wid, my + ny * wid, tx, ty)
        c.quadraticCurveTo(mx - nx * wid, my - ny * wid, sx, sy)
        c.closePath()
        c.fillStyle = fill; c.fill()
        c.lineWidth = Math.max(1.5, r * 0.09); c.strokeStyle = INK; c.stroke()
        c.beginPath()
        c.moveTo(sx + ux * len * 0.18, sy + uy * len * 0.18)
        c.quadraticCurveTo(mx + nx * wid * 0.25, my + ny * wid * 0.25, sx + ux * len * 0.78, sy + uy * len * 0.78)
        c.lineWidth = Math.max(1, r * 0.05); c.strokeStyle = 'rgba(255,255,255,0.85)'; c.stroke()
      } else if (kind === SPARK) {
        // A four-point star that pops and shrinks, turned a little by its seed.
        const pop = t < 0.25 ? 0.4 + 0.75 * (t / 0.25) : 1.15 - 0.6 * ((t - 0.25) / 0.75)
        const R0 = r * pop, R1 = R0 * 0.3, rot = seed * 0.8 - 0.4
        c.beginPath()
        for (let p = 0; p < 8; p++) {
          const ang = rot + (p * Math.PI) / 4, rr = p % 2 ? R1 : R0
          const qx = sx + Math.cos(ang) * rr, qy = sy + Math.sin(ang) * rr
          if (p) c.lineTo(qx, qy); else c.moveTo(qx, qy)
        }
        c.closePath()
        c.fillStyle = fill; c.fill()
        c.lineWidth = Math.max(1.5, r * 0.1); c.strokeStyle = INK; c.stroke()
        c.beginPath(); c.arc(sx, sy, R1 * 0.55, 0, Math.PI * 2); c.fillStyle = '#fff'; c.fill()
      } else if (kind === KICK) {
        // A ring of short wedges flung outward as a boost lights.
        const rad = r * (0.45 + 0.9 * Math.sqrt(t)), n = 9
        for (let p = 0; p < n; p++) {
          const ang = seed * 6.283 + (p * Math.PI * 2) / n, ca = Math.cos(ang), sa = Math.sin(ang) * 0.62
          const r0 = rad, r1 = rad + r * 0.42 * (1 - t), wd = r * 0.09 * (1 - t * 0.6)
          c.beginPath()
          c.moveTo(sx + ca * r0 - sa * wd, sy + sa * r0 + ca * wd)
          c.lineTo(sx + ca * r1, sy + sa * r1)
          c.lineTo(sx + ca * r0 + sa * wd, sy + sa * r0 - ca * wd)
          c.closePath()
          c.fillStyle = fill; c.fill()
          c.lineWidth = Math.max(1.2, r * 0.035); c.strokeStyle = INK; c.stroke()
        }
      } else {
        // A speed streak: a long thin wedge trailing back from where it was thrown.
        const len = r * (0.9 + 0.9 * grow), wid = Math.max(1.2, r * 0.045)
        const nx = -uy, ny = ux
        c.beginPath()
        c.moveTo(sx + nx * wid, sy + ny * wid)
        c.lineTo(sx + ux * len, sy + uy * len)
        c.lineTo(sx - nx * wid, sy - ny * wid)
        c.closePath()
        c.fillStyle = fill; c.fill()
        c.lineWidth = Math.max(1, wid * 0.6); c.strokeStyle = INK; c.stroke()
      }
      drawn = true
    }
    c.globalAlpha = 1
    if (!drawn) canvas.hidden = true
  }

  const api: CarGlow = {
    get prefs() { return prefs },
    get lit() { return prefs.glow && pose() !== null },
    get isOpen() { return !!dialog?.open },
    get live() { return pool.live },
    set(change) {
      const next: GlowPrefs = { ...prefs, ...change }
      if (!GLOW_COLOURS.some((c) => c.id === next.colour)) next.colour = prefs.colour
      prefs = next
      if (!prefs.accents) pool.clear()
      savePrefs(store, prefs)
      sync()
    },
    open() {
      if (!dialog) build()
      sync()
      if (!dialog || dialog.open) return
      returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
      leaveInput = o.input.push({ name: 'glow-picker', solid: true, text: true })
      dialog.showModal()
      glowRow?.focus()
    },
    close() {
      if (!dialog?.open) return
      // The keys go back to the car now, not when the dialog's close event comes.
      leaveInput?.(); leaveInput = null
      dialog.close()
    },
    toggle() { if (dialog?.open) api.close(); else api.open() },
    lights(sink) {
      emitUnderglow(sink, prefs.glow ? pose() : null, prefs, boostLift)
    },
    frame(dt) {
      if (!prefs.glow && !prefs.accents) {
        boostLift = 0
        if (drawn) draw(null)
        return
      }
      const t = o.alive.telemetry, wd = o.alive.wheelDrive
      const boosting = !!t?.boosting
      // The boost lifts the glow over a quarter second each way: a ramp, not a flash.
      const ease = 1 - Math.exp(-Math.max(0, dt) * 8)
      boostLift += ((boosting ? 1 : 0) - boostLift) * ease
      if (!prefs.accents) { if (drawn) draw(null); return }
      const car = pose()
      sample.driving = !!car && !o.alive.inside
      sample.drifting = !!t?.drifting
      sample.slip = t?.slip ?? 0
      sample.latSpeed = wd?.latSpeed ?? 0
      sample.boosting = boosting
      sample.kmh = t?.kmh ?? 0
      sample.pose = car
      pool.step(sample, dt, o.rate(), reduced)
      draw(sample.driving ? car : null)
    },
    reset() { pool.clear(); boostLift = 0; if (drawn) draw(null) },
  }
  return api
}
