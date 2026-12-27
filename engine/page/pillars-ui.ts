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
  capture(): Promise<WorldSnapshot>
  fork(snapshot: WorldSnapshot): void | Promise<void>
  portal(portal: SnapshotPortal): void | Promise<void>
  closeSnapshots(): void
  selectTool?(tool: Tool | null): void
}

const TOOL_TABS: readonly { readonly id: Tool; readonly label: string }[] = [
  { id: 'clay', label: 'Clay' },
  { id: 'scale', label: 'Scale' },
  { id: 'material', label: 'Paint' },
  { id: 'bubble', label: 'Time bubble' },
  { id: 'clone', label: 'Time clone' },
]

const styleText = `
.pillars {
  --p-accent: var(--vx-hw-terra-hi, #d47245);
  --p-accent-hi: var(--vx-hw-cyan, #6ef7e6);
  --p-bg: var(--vx-hw-face, linear-gradient(180deg, #2a363f 0%, #212c34 100%));
  --p-surface: var(--vx-hw-cap-top, linear-gradient(180deg, #3a3f44 0%, #272b2f 100%));
  --p-surface-hover: rgba(255, 255, 255, 0.14);
  --p-border: var(--vx-hw-rim-hi, rgba(196, 222, 236, 0.28));
  --p-ink: var(--vx-hw-ink, #e2ebf0);
  --p-muted: var(--vx-hw-ink-dim, rgba(212, 226, 236, 0.66));
}
.pillars [hidden], .pillars[hidden] { display: none !important; }
.pillars * { box-sizing: border-box; }
.pillars section, .pillars dialog {
  position: fixed;
  z-index: 24;
  box-sizing: border-box;
  color: var(--p-ink);
  background: var(--p-bg);
  border: 2px solid var(--p-border);
  border-radius: 6px;
  padding: 9px 11px;
  font: 500 12px/1.35 var(--vx-font, "IBM Plex Sans", -apple-system, BlinkMacSystemFont, system-ui, sans-serif);
  color-scheme: dark;
  backdrop-filter: var(--vx-hw-blur, none);
  -webkit-backdrop-filter: var(--vx-hw-blur, none);
  box-shadow: 0 1px 0 var(--vx-hw-rim-hi, rgb(196 222 236 / 0.26)) inset, 0 -1px 0 var(--vx-hw-rim-lo, rgb(7 11 14 / 0.84)) inset, 0 12px 28px rgba(0, 0, 0, 0.5);
  max-width: calc(100vw - 24px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px));
  max-height: 44dvh;
  overflow: auto;
  overscroll-behavior: contain;
  overflow-wrap: anywhere;
  user-select: none;
  -webkit-user-select: none;
  -webkit-tap-highlight-color: transparent;
}
.pillars section {
  right: calc(12px + env(safe-area-inset-right, 0px));
  top: calc(12px + env(safe-area-inset-top, 0px));
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.pillars section.tools {
  right: auto;
  top: auto;
  left: 50%;
  bottom: calc(122px + env(safe-area-inset-bottom, 0px));
  transform: translateX(-50%);
  width: max-content;
  max-width: min(720px, calc(100vw - 24px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)));
  padding: 10px 14px;
  gap: 8px;
}
.pillars .pillars-tabs {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding-bottom: 8px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}
.pillars .pillars-tab {
  min-height: 28px;
  padding: 0 10px;
  border-radius: 8px;
  font-size: 12px;
  background: rgba(255, 255, 255, 0.05);
  color: var(--p-muted);
}
.pillars .pillars-tab.on {
  background: var(--vx-hw-cap-on, linear-gradient(180deg, #2c4143 0%, #1d2c2e 100%));
  border-color: rgb(110 247 230 / 0.82);
  box-shadow: 0 0 7px rgb(92 242 224 / 0.36);
  color: #f4faf9;
}
.pillars .pillars-close {
  margin-inline-start: auto;
  min-width: 28px;
  min-height: 28px;
  padding: 0 8px;
  border-radius: 8px;
  font-size: 16px;
  line-height: 1;
}
.pillars .group {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.pillars strong {
  font: 700 13px/1.2 -apple-system, system-ui, sans-serif;
  color: #fff;
  margin-inline-end: 2px;
}
.pillars label {
  display: grid;
  gap: 3px;
  font: 600 11px/1.2 -apple-system, system-ui, sans-serif;
  color: var(--p-muted);
  text-transform: capitalize;
}
.pillars button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 34px;
  padding: 0 13px;
  border: 1px solid var(--p-border);
  border-radius: 4px;
  background: var(--p-surface);
  color: var(--p-ink);
  font: 600 11.5px/1 var(--vx-font, -apple-system, system-ui, sans-serif);
  letter-spacing: 0.03em;
  cursor: pointer;
  touch-action: manipulation;
  white-space: nowrap;
  box-shadow: 0 1px 0 rgb(255 255 255 / 0.14) inset, 0 2px 0 var(--vx-hw-cap-side, #15181b);
  transition: transform 0.1s ease, opacity 0.12s ease;
}
@media (hover: hover) and (pointer: fine) {
  .pillars button:hover:not(:disabled) { filter: brightness(1.08); border-color: rgba(196, 222, 236, 0.4); }
  .pillars button.primary:hover:not(:disabled) { filter: brightness(1.08); }
}
.pillars button:active:not(:disabled) { transform: translateY(1px); }
.pillars button:disabled { opacity: 0.45; cursor: not-allowed; }
.pillars button.primary {
  background: linear-gradient(180deg, var(--vx-hw-terra-hi, #d47245) 0%, var(--vx-hw-terra, #b85e36) 100%);
  border-color: rgb(255 224 200 / 0.34);
  color: #fff6f0;
  font-weight: 700;
  box-shadow: 0 1px 0 rgb(255 224 200 / 0.32) inset, 0 2px 0 var(--vx-hw-terra-lo, #7a391c);
}
@media (prefers-reduced-transparency: reduce) {
  .pillars section, .pillars dialog { background: #1e272e; backdrop-filter: none; -webkit-backdrop-filter: none; }
}
html[data-vx-solid="1"] .pillars :is(section, dialog) { background: #1e272e; backdrop-filter: none; -webkit-backdrop-filter: none; }
.pillars select {
  min-height: 34px;
  padding: 4px 10px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 10px;
  background: rgba(6, 9, 14, 0.62);
  color: var(--p-ink);
  font: 500 12.5px/1.2 -apple-system, system-ui, sans-serif;
  cursor: pointer;
}
.pillars input:not([type="range"]) {
  width: 100%;
  min-height: 38px;
  padding: 7px 11px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 10px;
  background: rgba(6, 9, 14, 0.6);
  color: #fff;
  font: 500 16px/1.3 -apple-system, system-ui, sans-serif;
  user-select: text;
  -webkit-user-select: text;
}
.pillars input::placeholder { color: var(--p-muted); }
.pillars input[type="range"] {
  width: 4.8rem;
  min-height: 28px;
  margin: 0;
  accent-color: var(--p-accent);
  cursor: pointer;
}
.pillars progress {
  height: 6px;
  width: 6.5rem;
  accent-color: var(--p-accent);
}
.pillars dialog {
  inset: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) env(safe-area-inset-bottom, 0px) env(safe-area-inset-left, 0px);
  margin: auto;
  width: min(440px, calc(100vw - 24px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)));
  max-height: min(560px, calc(100dvh - 24px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px)));
  padding: 18px 20px;
}
.pillars dialog[open] {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.pillars dialog h2 {
  margin: 0;
  font: 700 16px/1.2 -apple-system, system-ui, sans-serif;
  letter-spacing: -0.01em;
  color: #fff;
}
.pillars .pillars-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.pillars output {
  font: 500 12.5px/1.35 -apple-system, system-ui, sans-serif;
  color: var(--p-muted);
  min-height: 1.2em;
}
.pillars :is(button, select, input, summary):focus:not(:focus-visible) { outline: none; }
.pillars :is(button, select, input, summary):focus-visible {
  outline: 2px solid color-mix(in srgb, var(--p-accent) 85%, #fff);
  outline-offset: 2px;
}
.pillars dialog::backdrop {
  background: rgba(6, 9, 14, 0.54);
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
}
@media (pointer: coarse) {
  .pillars :is(button, input, select, summary) { min-height: 44px; }
  .pillars .pillars-tab, .pillars .pillars-close { min-height: 44px; min-width: 44px; }
}
@media (prefers-reduced-motion: reduce) {
  .pillars button { transition: none !important; }
  .pillars button:active:not(:disabled) { transform: none !important; }
}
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
  function button(parent: HTMLElement, label: string, action: () => void, primary = false) {
    const el = node('button', label)
    el.type = 'button'
    if (primary) el.className = 'primary'
    el.addEventListener('click', action, listener)
    parent.append(el)
    return el
  }
  const toolTabButtons = new Map<Tool, HTMLButtonElement>()
  if (opts.selectTool) {
    const tabs = node('div')
    tabs.className = 'pillars-tabs'
    tabs.setAttribute('role', 'tablist')
    tabs.setAttribute('aria-label', 'Creation and time tools')
    for (const tab of TOOL_TABS) {
      const btn = button(tabs, tab.label, () => opts.selectTool?.(tab.id))
      btn.className = 'pillars-tab'
      btn.setAttribute('role', 'tab')
      btn.dataset.tool = tab.id
      toolTabButtons.set(tab.id, btn)
    }
    const closeTools = button(tabs, '×', () => opts.selectTool?.(null))
    closeTools.className = 'pillars-close'
    closeTools.setAttribute('aria-label', 'Close creation bar')
    tools.append(tabs)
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
  button(clay, 'Bake', () => opts.bake({ ...brush }), true)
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
  const actionsRow = node('div')
  actionsRow.className = 'pillars-actions'
  modal.append(node('h2', 'World snapshot'), link, actionsRow)
  let revision = 0
  let busy = false
  function snapshotAction(title: string, success: string, act: (active: () => boolean) => Promise<void>, primary = false) {
    button(actionsRow, title, async () => {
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
    }, primary)
  }
  snapshotAction('Copy link', 'Copied.', async active => {
    const url = await snapshotUrl(location.href, await opts.capture())
    if (active()) {
      link.value = url
      link.select()
      await navigator.clipboard.writeText(url)
    }
  }, true)
  snapshotAction('Paste & Fork', 'Forked.', async active => {
    const snapshot = await parseSnapshotUrl(link.value || await navigator.clipboard.readText())
    if (active()) await opts.fork(snapshot)
  })
  snapshotAction('Drop snapshot portal', 'Portal placed.', async active => {
    const portal = await snapshotPortal(await opts.capture())
    if (active()) await opts.portal(portal)
  }, true)
  button(actionsRow, 'Close', opts.closeSnapshots)
  modal.append(notice)
  modal.addEventListener('click', event => { if (event.target === modal) opts.closeSnapshots() }, listener)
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
    for (const [tool, btn] of toolTabButtons) {
      const on = state.tool === tool
      btn.classList.toggle('on', on)
      btn.setAttribute('aria-selected', String(on))
    }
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
