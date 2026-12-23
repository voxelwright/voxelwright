// What a visitor of zahynailo.dev may find once the picture stands (#2288): the windows that hold something, the banner
// planes' own jokes, the videos on the towers and the line that is typed to the city. The page asks for this module when
// the browser is idle and the city whole (services/site/static/home/home.js), so none of it is ever waited for.
//
// The eggs are the engine's (eggs.ts), told the little a page with a still eye can answer: nobody walks, nothing breaks,
// and the page's own key in its dock opens the grid of windows.
import { crumbs } from '../../../../../engine/page/crumbs.ts'
import { eggs } from '../../../../../engine/page/eggs.ts'
import type { WindowEffect } from '../../../../../engine/page/eggs-pictures.ts'
import { eggSky } from '../../../../../engine/page/eggs-sky.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import { written, type Input, type Mode } from '../../../../../engine/page/input.ts'
import { puffs } from '../../../../../engine/page/puffs.ts'
import { signs } from '../../../../../engine/page/signs.ts'
import type { LiveView } from './view.ts'

export interface ExtrasOptions {
  /** Where the eggs lay their own controls: the page's `#first` layer, over the picture. */
  layer: HTMLElement
  /** Words for a moment, said by the page. */
  notice(text: string, ms: number): void
  /** The page's own sound steps aside while an egg's plays. */
  hush(on: boolean): void
  /** What the windows below a playing video show (the page's Window glow keys). */
  glow(): WindowEffect
}

export interface Extras {
  secrets: { readonly found: number; readonly total: number; open(): void } | null
  /** Another glow was chosen: called in the press itself, which is what lets the equalizer hear the video. */
  glowChanged(): void
  changed: (() => void) | null
}

/** The page's keys, as the eggs ask for them: a few that always mean the same, and modes with a key or a click of their own. */
function keys(canvas: HTMLElement): Input {
  const modes: Mode[] = [], always = new Map<string, (e: KeyboardEvent) => boolean | void>()
  addEventListener('keydown', (e) => {
    if (written(e.target) || modes.some((m) => m.text)) return
    // (A key of the page's own under focus keeps Enter and the space bar.)
    if (e.target instanceof Element && e.target.closest(/^(Enter|NumpadEnter|Space)$/.test(e.code) ? 'a,button,summary,[role="dialog"]' : '[role="dialog"]')) return
    if (always.get(e.code)?.(e)) return
    for (let i = modes.length - 1; i >= 0; i--) if (modes[i].key?.(e.code, e)) { e.preventDefault(); return }
  })
  canvas.addEventListener('click', () => { for (let i = modes.length - 1; i >= 0; i--) if (modes[i].use?.()) return })
  return {
    push(mode: Mode) { modes.push(mode); return () => { const i = modes.indexOf(mode); if (i >= 0) modes.splice(i, 1) } },
    always(code: string, act: (e: KeyboardEvent) => boolean | void) { always.set(code, act); return () => { always.delete(code) } },
    // (Nobody moves here: the things that stand in the streets are offered to nobody.)
    live: () => false,
  } as unknown as Input
}

export async function extras(live: LiveView, o: ExtrasOptions): Promise<Extras> {
  const { inner } = live, { device, march, farModel, core, passes, canvas } = inner, boards = inner.boards
  if (!boards) throw new Error('no signs, so nothing to find')
  const lay = passes as unknown as { add(name: string, draw: Parameters<typeof passes.add>[1]): void }
  const [debris, smoke, drones] = await Promise.all([crumbs(device, inner.format, { localLights: march.localLights.buffer }), puffs(device, inner.format, march), eggSky(device, inner.format, march)])
  // An egg's picture is on the towers' windows (march.screen) and, between them, on a swarm of drones over a bank of fog.
  inner.overSky = (encoder, to, view, time) => drones.draw(encoder, to, farModel.depth, view, time, farModel.portalMask)
  inner.each.add((gap) => {
    const dt = Math.min(0.1, gap / 1000)
    debris.step(dt, (x, z) => core.ground_at(Math.round(x), Math.round(z)))
    smoke.step(dt)
  })
  lay.add('puffs', (encoder, to, view) => { debris.draw(encoder, to, view); smoke.draw(encoder, to, view) })

  document.documentElement.classList.add('first')
  const { atmos, skies } = live.sky as import('./sky.ts').SkyOwner
  const self: Extras = { secrets: null, glowChanged() {}, changed: null }
  const said = eggs({
    device, march, controls: keys(canvas), sky: skies, ui: o.layer, signs,
    hour: () => atmos.hour, setHour: atmos.setHour, ownLight: () => atmos.ownLight(),
    view: inner.view, pose: inner.pose, aspect: () => canvas.clientWidth / Math.max(1, canvas.clientHeight),
    callPlane: (on) => { const p = boards.plane; if (p) { p.call(true); p.loud = on } },
    planeSeen: () => { const p = boards.plane; return p ? p.readable && (!p.loud || p.come >= 1) : true },
    mood: (m) => { inner.mood = m },
    notice: (text, ms) => o.notice(text, ms ?? 5000),
    watch: (each) => void inner.each.add(each), onReset() {}, base: new URL('/', location.href).href, canvas, counts: true,
    plane: () => boards.plane, planes: () => boards.planes, onPlaneClick: (fn) => { boards.onPlaneClick = fn },
    calm() {}, darkBoards: (on) => { boards.dark = on }, still: () => true,
    pieces: inner.pieces, smoke, debris, hud: { notice: o.notice, cue: () => ({ text: '', remove() {} }) } as unknown as Hud,
    fov: () => inner.fov, setFov: (deg) => { inner.fov = deg },
    feet: () => null, ground: (x, z) => core.feet_at(Math.round(x), Math.round(z)), far: farModel,
    overrideScale: (scale) => { inner.scaled = scale },
    setPortal: inner.setPortal, hush: o.hush, windowEffect: o.glow,
  })
  self.glowChanged = () => said.wakeAudio()
  const locks = said.lockers
  if (locks) {
    await locks.ready
    self.secrets = { get found() { return locks.found }, get total() { return locks.total }, open: () => locks.show() }
    locks.onTally = () => self.changed?.()
  }
  return self
}
