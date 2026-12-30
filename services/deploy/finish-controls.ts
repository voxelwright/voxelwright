import { benchShortcut, keyIsTaken, mountBench } from '../../engine/kit/src/core/hardware-bench.ts'
import { mountStereoVu } from '../../engine/kit/src/core/hardware-controls.ts'
import type { HwBuild } from '../../engine/page/hw-ui/theme.ts'
import type { MountOptions, Navigate, StudioWindow } from './studio-navigation.ts'

/** The kit's `HARDWARE_PRESETS`, which TypeScript reads from its JavaScript as holding only the default build's own words. */
export type HardwarePresets = Readonly<Record<string, { readonly name: string; readonly build: Readonly<HwBuild> }>>
/** What the kit's `bindHardwareRange` gives for one range input. */
export interface HardwareRange { sync(): void; dispose(): void }
/** What the kit's `mountBench` gives the page's shortcuts. */
export interface Bench { turn(steps: number): void; scan(): void }
/** The page's doors, by the key that opens each. */
export type Bays = ReadonlyMap<string | undefined, string>
/** What a shortcut may work. A page with doors has no bench to turn or scan, and one without doors has both. */
export interface Shortcuts { bays: Bays; navigate: Navigate; turn?: Bench['turn']; scan?: Bench['scan'] }

export function mountStudio(doc: Document, win: StudioWindow, { signal, navigate = (href) => win.location.assign(href) }: Partial<MountOptions> = {}): void {
  const root = doc.body
  const instrument = root.querySelector<HTMLElement>('.signal-face')
  if (instrument && win.navigator.gpu && signal) {
    let lite = false
    try { lite = win.localStorage.getItem('vw.studioLite') === '1' } catch { /* no storage */ }
    if (!lite) void import('./ui-kit-gpu.ts').then(({ lightInstrument }) => {
      if (!signal.aborted) return lightInstrument(instrument, root, signal)
    })
  }
  const hub = root.classList.contains('hub')
  // The hub has one dial and no Apply key, so its changes are kept at once.
  // TypeScript reads mountBench's JavaScript as taking `live` alone and as giving what it likes.
  const bench = (mountBench as (root: HTMLElement, options: { win: StudioWindow; signal: AbortSignal | undefined; live: boolean }) => Bench)(root, { win, signal, live: hub })
  if (hub) {
    const find = (selector: string) => root.querySelector(selector)!
    find('[data-capability="gpu"]').toggleAttribute('data-on', Boolean(win.navigator.gpu))
    find('[data-capability="audio"]').toggleAttribute('data-on', Boolean(win.AudioContext || win.webkitAudioContext))
    mountStereoVu(find('.vx-craft-vu'))(-6, -10)
  }
  const bays = new Map([...root.querySelectorAll<HTMLAnchorElement>('[data-shortcut]')].map(link => [link.dataset.shortcut, link.href]))
  win.addEventListener('keydown', (event) => studioShortcut(event, { bays, navigate, ...bench }), { signal })
}

// Leave native editing, activation and modified browser shortcuts to the focused control.
export function studioShortcut(event: KeyboardEvent, { bays, navigate, turn, scan }: Shortcuts): void {
  if (!bays.size) return benchShortcut(event, { turn, scan })
  if (keyIsTaken(event) || !bays.has(event.key)) return
  event.preventDefault()
  navigate(bays.get(event.key)!)
}

export { mountStudio as mount }
export { capFamily, hardwareWorkspace, renderSwatches, scopePaths } from '../../engine/kit/src/core/hardware-bench.ts'
