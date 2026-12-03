import { PAINT_MATERIALS, type CreationGun } from './build-tools.ts'
import { readDirectorCommand, sendDirectorCommand, type DirectorCommand } from './connect.ts'
import { snapshotFromHash, snapshotHash, snapshotPortal, type MiniGameRule, type SnapshotPortal, type WorldSnapshot } from './realms.ts'
import { TIME_CLONE_DURATION, type TimeBubbleMode, type TimeCloneRecorder } from './rewind.ts'
import type { ClayStroke } from './sdf-sculpt.ts'

export async function snapshotUrl(base: string, snapshot: WorldSnapshot) {
  const url = new URL(base)
  url.hash = (await snapshotHash(snapshot)).replace(/^#world=/, '#snap=')
  return url.href
}

export async function parseSnapshotUrl(input: string) {
  const hash = new URL(input.trim(), 'https://snapshot.invalid').hash
  const snapshot = snapshotFromHash(hash.replace(/^#snap=/, '#world='))
  if (!snapshot) throw new Error('Paste a world snapshot link.')
  return snapshot
}

type Dispatch = 'ramp' | 'signal' | 'timeBubble' | 'portal'
interface Target { x: number; z: number; yaw: number; signal: number }
export function buildDirectorCommand(action: Dispatch, target: Target): DirectorCommand | null {
  switch (action) {
    case 'ramp': return readDirectorCommand({ kind: 'spawn-ramp', x: target.x, z: target.z, yaw: target.yaw })
    case 'signal': return readDirectorCommand({ kind: 'flip-signal', signal: target.signal })
    case 'timeBubble': return readDirectorCommand({ kind: 'time-bubble', x: target.x, z: target.z, seconds: 5, radius: 4 })
    case 'portal': return { kind: 'open-portal-ahead', metres: 6 }
  }
}

type Clone = Pick<TimeCloneRecorder, 'state' | 'playhead' | 'duration'>
const seconds = (n: number) => Number.isFinite(n) ? Math.max(0, n) : 0
export function formatClone(clone: Clone) {
  const duration = Math.min(TIME_CLONE_DURATION, seconds(clone.duration))
  const playing = clone.state === 'playing' || clone.state === 'paused'
  const elapsed = playing ? Math.min(duration, seconds(clone.playhead)) : duration
  const limit = playing ? duration : TIME_CLONE_DURATION
  return { label: `${clone.state} · ${elapsed.toFixed(1)} / ${Number(limit.toFixed(1))} s`, progress: limit ? elapsed / limit : 0 }
}

interface Extraction { phase: string; remaining: number }
export function formatExtraction(event: Extraction) {
  return `Extraction · ${event.phase} · ${Math.ceil(seconds(event.remaining))} s`
}
type Tool = 'clay' | 'scale' | 'material' | 'bubble' | 'clone'
type Clay = Required<Pick<ClayStroke, 'operation' | 'smooth' | 'bend' | 'twist' | 'inflate'>> & { shape: ClayStroke['shape']['type'] }
export interface PillarsState {
  tool?: Tool
  snapshots?: boolean
  clone?: Clone
  game?: { rule: MiniGameRule; score: number; remaining: number }
  extraction?: Extraction
  director?: { channel: RTCDataChannel; target: Target }
  companion?: { status: string; journal: readonly string[] }
}
export interface PillarsOptions {
  parent?: HTMLElement
  clay(settings: Clay): void
  bake(settings: Clay): void
  gun(settings: CreationGun): void
  bubble(action: 'spawn' | 'clear', mode: TimeBubbleMode): void
  clone(action: 'record' | 'play' | 'clear'): void
  capture(): WorldSnapshot
  fork(snapshot: WorldSnapshot): void | Promise<void>
  portal(portal: SnapshotPortal): void | Promise<void>
  closeSnapshots(): void
}

const styleText = `
.pillars [hidden], .pillars[hidden] { display:none !important }
.pillars section,.pillars dialog { position:fixed; z-index:24; box-sizing:border-box;
 color:#f2f4fa; background:rgba(13, 17, 24, 0.92); border:1px solid #475261; border-radius:10px;
 padding:8px; font:500 13px/1.4 system-ui,sans-serif; color-scheme:dark;
 max-width:calc(100vw - 20px - env(safe-area-inset-left) - env(safe-area-inset-right));
 max-height:45dvh; overflow:auto; overflow-wrap:anywhere }
.pillars section { right:calc(8px + env(safe-area-inset-right)); top:calc(8px + env(safe-area-inset-top)) }
.pillars section.tools { right:auto; left:calc(8px + env(safe-area-inset-left)); top:auto; bottom:calc(8px + env(safe-area-inset-bottom)); width:max-content }
.pillars .group { display:flex; flex-wrap:wrap; gap:6px; align-items:center }
.pillars label { display:grid; gap:2px }
.pillars input[type=range] { width:6rem }
.pillars :is(button,select,input) { font:inherit; min-height:32px }
.pillars :focus-visible { outline:2px solid #92dfff; outline-offset:2px }
.pillars dialog::backdrop { background:#07101c88 }
@media(pointer:coarse){ .pillars :is(button,input,select,summary) { min-height:44px } }
`

export function createPillarsUi(opts: PillarsOptions) {
  function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = '') {
    const el = document.createElement(tag)
    el.textContent = text
    return el
  }
  const root = node('div')
  root.className = 'pillars'
  root.hidden = true
  const tools = node('section')
  tools.className = 'tools'
  const chip = node('section')
  const modal = node('dialog')
  modal.setAttribute('aria-label', 'World snapshot')
  root.append(node('style', styleText), tools, chip, modal)
  const parent = opts.parent ?? document.body
  parent.append(root)
  const groups = new Map<Tool, HTMLElement>()
  function group(tool: Tool, title: string) {
    const el = node('div')
    el.className = 'group'
    el.append(node('strong', title))
    groups.set(tool, el)
    tools.append(el)
    return el
  }
  const events = new AbortController()
  const listener = { signal: events.signal }
  function button(parent: HTMLElement, label: string, action: () => void) {
    const el = node('button', label)
    el.type = 'button'
    el.addEventListener('click', action, listener)
    parent.append(el)
    return el
  }
  function choice<T extends string>(parent: HTMLElement, label: string, values: readonly T[], change: (v: T) => void) {
    const wrap = node('label', label)
    const select = node('select')
    for (const v of values) select.append(node('option', v))
    select.addEventListener('change', () => change(values[select.selectedIndex]), listener)
    wrap.append(select)
    parent.append(wrap)
  }
  function slider(parent: HTMLElement, label: string, min: number, max: number, initial: number, change: (v: number) => void) {
    const wrap = node('label', label)
    const el = node('input')
    el.type = 'range'
    el.min = String(min)
    el.max = String(max)
    el.step = '0.01'
    el.value = String(initial)
    el.addEventListener('input', () => change(el.valueAsNumber), listener)
    wrap.append(el)
    parent.append(wrap)
  }
  const clay = group('clay', 'Clay')
  let brush: Clay = { shape: 'sphere', operation: 'union', smooth: 0, bend: 0, twist: 0, inflate: 0 }
  function brushChange(change: Partial<Clay>) {
    brush = { ...brush, ...change }
    opts.clay({ ...brush })
  }
  choice(clay, 'Shape', ['sphere', 'box', 'capsule'] as const, shape => brushChange({ shape }))
  choice(clay, 'Operation', ['union', 'carve'] as const, operation => brushChange({ operation }))
  for (const key of ['smooth', 'bend', 'twist', 'inflate'] as const)
    slider(clay, key, key === 'smooth' ? 0 : -1, 1, 0, value => brushChange({ [key]: value }))
  button(clay, 'Bake', () => opts.bake({ ...brush }))
  slider(group('scale', 'Scale gun'), 'Scale', 0.15, 6, 1, targetScale => opts.gun({ mode: 'scale', targetScale }))
  choice(group('material', 'Paint'), 'Material', PAINT_MATERIALS, material => opts.gun({ mode: 'material', material }))
  const bubble = group('bubble', 'Time bubble')
  let mode: TimeBubbleMode = 'slow'
  choice(bubble, 'Mode', ['slow', 'freeze', 'rewind'] as const, value => { mode = value })
  button(bubble, 'Spawn', () => opts.bubble('spawn', mode))
  button(bubble, 'Clear', () => opts.bubble('clear', mode))
  const clone = group('clone', 'Time clone')
  button(clone, 'REC', () => opts.clone('record'))
  const play = button(clone, 'PLAY', () => opts.clone('play'))
  button(clone, 'CLEAR', () => opts.clone('clear'))
  const cloneStatus = node('span')
  const progress = node('progress')
  progress.setAttribute('aria-label', 'Time clone progress')
  clone.append(cloneStatus, progress)

  const link = node('input')
  link.placeholder = 'Paste snapshot link'
  link.setAttribute('aria-label', 'Snapshot link')
  const notice = node('output')
  modal.append(node('h2', 'World snapshot'), link)
  let revision = 0
  let busy = false
  function snapshotAction(title: string, success: string, act: (active: () => boolean) => Promise<void>) {
    button(modal, title, async () => {
      if (busy) return
      busy = true
      const current = revision
      const active = () => revision === current
      notice.textContent = 'Working…'
      try {
        await act(active)
        if (active()) notice.textContent = success
      } catch (error) {
        if (active()) notice.textContent = error instanceof Error ? error.message : 'Snapshot action failed.'
      } finally {
        if (active()) busy = false
      }
    })
  }
  snapshotAction('Copy link', 'Copied.', async active => {
    const url = await snapshotUrl(location.href, opts.capture())
    if (active()) {
      link.value = url
      link.select()
      await navigator.clipboard.writeText(url)
    }
  })
  snapshotAction('Paste & Fork', 'Forked.', async active => {
    const snapshot = await parseSnapshotUrl(link.value || await navigator.clipboard.readText())
    if (active()) await opts.fork(snapshot)
  })
  snapshotAction('Drop snapshot portal', 'Portal placed.', async active => {
    const portal = await snapshotPortal(opts.capture())
    if (active()) await opts.portal(portal)
  })
  modal.append(notice)
  button(modal, 'Close', opts.closeSnapshots)
  modal.addEventListener('cancel', event => { event.preventDefault(); opts.closeSnapshots() }, listener)

  const game = node('div'), extraction = node('div'), dispatch = node('div')
  dispatch.className = 'group'
  dispatch.append(node('strong', 'Director drone'))
  const delivery = node('output')
  let state: PillarsState = {}
  for (const [action, label] of [['ramp', 'Ramp'], ['signal', 'Signal'], ['timeBubble', 'Time bubble'], ['portal', 'Portal']] as const) {
    button(dispatch, label, () => {
      if (!state.director) return
      const command = buildDirectorCommand(action, state.director.target)
      try {
        delivery.textContent = command && sendDirectorCommand(state.director.channel, command) ? 'Sent.' : 'Could not send.'
      } catch { delivery.textContent = 'Could not send.' }
    })
  }
  dispatch.append(delivery)
  const journal = node('details'), companion = node('summary'), memory = node('ul')
  journal.append(companion, memory)
  chip.append(game, extraction, dispatch, journal)
  const names = { risingLava: 'Rising lava', risingFlood: 'Rising flood', crumblingTrail: 'Crumbling trail', material: 'Material challenge', timedScore: 'Timed score', extraction: 'Extraction' }
  // The game may publish a complete state every frame. Preserve text nodes between visible changes.
  function setText(el: HTMLElement, text: string) {
    if (el.textContent !== text) el.textContent = text
  }
  function update(next: PillarsState) {
    if (events.signal.aborted) return
    state = next
    tools.hidden = !state.tool
    for (const [tool, el] of groups) el.hidden = state.tool !== tool
    chip.hidden = !(state.game || state.extraction || state.director || state.companion)
    root.hidden = tools.hidden && chip.hidden && !state.snapshots
    if (!state.snapshots && modal.open) {
      revision++
      busy = false
      modal.close()
      notice.textContent = ''
      link.value = ''
    }
    modal.hidden = !state.snapshots
    if (state.snapshots && !modal.open) modal.showModal()
    if (state.tool === 'clone') {
      const info = formatClone(state.clone ?? { state: 'idle', duration: 0, playhead: 0 })
      setText(cloneStatus, info.label)
      progress.value = info.progress
      play.disabled = !state.clone?.duration
    }
    game.hidden = !state.game
    if (state.game) setText(game, `${names[state.game.rule.kind]} · Score ${state.game.score} · ${Math.ceil(seconds(state.game.remaining))} s`)
    extraction.hidden = !state.extraction
    if (state.extraction) setText(extraction, formatExtraction(state.extraction))
    dispatch.hidden = !state.director
    if (!state.director) delivery.textContent = ''
    journal.hidden = !state.companion
    if (state.companion) {
      setText(companion, `Co-player · ${state.companion.status} · Journal`)
      const entries = state.companion.journal
      if (entries.length !== memory.children.length || entries.some((s, i) => memory.children[i].textContent !== s))
        memory.replaceChildren(...entries.map(s => node('li', s)))
    } else {
      journal.open = false
      if (memory.childElementCount) memory.replaceChildren()
    }
  }
  update({})
  return { update, dispose() { revision++; events.abort(); if (modal.open) modal.close(); root.remove() } }
}
