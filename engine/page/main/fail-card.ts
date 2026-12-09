// Error card UI, GPU device-loss handling, and fatal boot failure reporting (#81, #385, #450, #704).
import { tell } from '../host.ts'
import type { Hud } from '../hud.ts'
import type { Input } from '../input.ts'
import { loading } from '../loading.ts'
import { LOCAL } from '../local.ts'
import type { PodiumHost } from '../podium.ts'
import type { Recorder } from '../recorder.ts'
import type { Gpu } from '../../probe/gpu.ts'
import type { Report } from '../../probe/tell.ts'

declare global { var VW_LANDING: boolean | undefined }

export interface FailCardKey {
  label: string
  main?: boolean
  run: (key: HTMLButtonElement) => void
}

export interface FailCardLink {
  label: string
  href: string
}

export interface FailCardOptions {
  title: string
  lines: (string | HTMLElement)[]
  keys: FailCardKey[]
  links?: FailCardLink[]
}

export interface DeviceLossDeps {
  gpu: Pick<Gpu, 'onLost'>
  report: Pick<Report, 'notes'>
  controls: Pick<Input, 'push'>
  over: Pick<Hud, 'status'>
  podiumHost?: Pick<PodiumHost, 'failed'> | undefined
  getTelemetry?: (() => Pick<Recorder, 'deviceLost'> | null) | undefined
  dismissArrivalCover?: (() => void) | undefined
  silenceAudio?: (() => void) | undefined
}

export interface DeviceLossState {
  isLost(): boolean
  why(): string
  isUnloading(): boolean
}

export interface BootFailureDeps {
  over: Pick<Hud, 'status'>
  report: Pick<Report, 'notes'>
  post: (stage: string) => Promise<boolean>
  podiumHost?: Pick<PodiumHost, 'failed'> | undefined
}

/**
 * A card in the middle of the page that says why the realm is not shown and what to do (#81): over the loader's
 * dimmed view (loading.html styles `.vw-fail`), or over the last picture where the GPU was lost after it opened.
 * One at a time; the realm's own controls are hidden under it.
 */
export function failCard(o: FailCardOptions): void {
  document.documentElement.dataset.failed = '1'
  // The landing has the plain front page under it (deploy/landing.mjs): `data-failed` shows that, not a card.
  if (globalThis.VW_LANDING) return
  document.querySelector('.vw-fail')?.remove()
  document.querySelector<HTMLElement>('#boom')?.style.setProperty('display', 'none')
  // (A modal dialog, in the top layer: no dialog open on the page (the drive controls, Your AI, a report) covers it, and
  // what is under it cannot be reached. Escape does not put it away: it is the only way on. #385)
  const card = document.createElement('dialog')
  const h = document.createElement('h2')
  const keys = document.createElement('div')
  card.className = 'vw-fail'
  card.setAttribute('role', 'alertdialog')
  card.setAttribute('aria-labelledby', 'vw-fail-h')
  card.addEventListener('cancel', (e) => e.preventDefault())
  h.id = 'vw-fail-h'
  h.textContent = o.title
  card.append(h, ...o.lines.map((l) => {
    if (typeof l !== 'string') return l
    const p = document.createElement('p')
    p.textContent = l
    return p
  }))
  keys.className = 'keys'
  for (const k of o.keys) {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = k.label
    if (k.main) b.className = 'main'
    b.addEventListener('click', () => k.run(b))
    keys.append(b)
  }
  card.append(keys)
  if (o.links?.length) {
    const links = document.createElement('p')
    links.className = 'links'
    for (const l of o.links) {
      const a = document.createElement('a')
      a.href = l.href
      a.textContent = l.label
      a.rel = 'noopener'
      links.append(a)
    }
    card.append(links)
  }
  document.body.append(card)
  try { card.showModal() } catch { card.setAttribute('open', '') }
  keys.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true })
}

/** Whether the page is in an app's own browser (X, Instagram, Facebook and the like), which most often leave WebGPU out. */
export function inApp(): boolean {
  return /\b(FBAN|FBAV|Instagram|Twitter|TwitterAndroid|LinkedInApp|Line\/|Snapchat|TikTok|musical_ly|GSA\/)|; wv\)/i.test(navigator.userAgent)
}

/**
 * Copies this page's address, and says so on the key only if it was copied (an app's browser often has no clipboard).
 * Handles clipboard errors internally and never rejects.
 */
export async function copyLink(key: HTMLButtonElement): Promise<void> {
  const was = key.textContent
  let copied = false
  try { await navigator.clipboard.writeText(location.href); copied = true } catch { /* no clipboard here */ }
  key.textContent = copied ? 'Copied' : 'Copy it from the address bar'
  setTimeout(() => { key.textContent = was }, 2200)
}

/**
 * Watches page unload visibility and `gpu.onLost` (#81, #704), stopping rendering and showing the recovery card
 * unless the page itself is unloading.
 */
export function attachDeviceLoss(deps: DeviceLossDeps): DeviceLossState {
  let lost = false
  let lostWhy = ''
  let pageUnloading = false
  if (typeof addEventListener === 'function') {
    addEventListener('pagehide', () => { pageUnloading = true })
    addEventListener('pageshow', () => { pageUnloading = false })
  }
  // The device lost (#81: a GPU reset, a phone short of memory, a long while in the background): the frames stop and
  // the visitor is told, with a key that opens the realm again, rather than a picture that silently stands still.
  // WebKit/iOS tears down RemoteGPU on app switch or IPC timeout with `reason: 'destroyed'` (main.ts never calls
  // `device.destroy()` itself), so only skip the card when the page itself is unloading (`pagehide`).
  deps.gpu.onLost((info) => {
    lost = true
    lostWhy = `${info.reason}: ${info.message}`
    deps.getTelemetry?.()?.deviceLost(info)
    deps.report.notes.push(`device lost: ${info.reason}`)
    if (pageUnloading) return
    document.documentElement.classList.remove('arriving', 'entry-going')
    deps.dismissArrivalCover?.()
    deps.silenceAudio?.()
    deps.podiumHost?.failed(info.message)
    // The mouse is given back and the keys are the card's (#385): with the pointer held, the card could be read but not
    // pressed, and keys went on to a world that had stopped.
    try { document.exitPointerLock?.() } catch { /* nothing held */ }
    deps.controls.push({ name: 'lost', solid: true, text: true, terminal: true })
    const name = LOCAL?.name ?? 'The world'
    if (!LOCAL) { deps.over.status(`The GPU was lost (${info.reason}). Reload to go on.`); return }
    loading.fail()
    tell('error', { message: 'the GPU was lost', fatal: true })
    failCard({
      title: `${name} stopped drawing`,
      lines: ['The graphics processor was reset. This happens when a phone runs short of memory, or a tab was in the background for a long time.'],
      keys: [{ label: `Reload ${name}`, main: true, run: () => location.reload() }],
    })
  })
  return {
    isLost: () => lost,
    why: () => lostWhy,
    isUnloading: () => pageUnloading,
  }
}

/** Reports fatal boot failure to the host, loader, error card UI, console, and telemetry report. */
export async function handleBootFailure(e: unknown, deps: BootFailureDeps): Promise<void> {
  deps.podiumHost?.failed(e)
  loading.fail()
  const text = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e)
  deps.over.status(`This did not work here: ${text.split('\n')[0]}`)
  // A visitor to a realm run alone (#450) is told plainly, in the middle of the page, with what to do next (#81).
  if (LOCAL) {
    tell('error', { message: text.split('\n')[0] })
    const name = LOCAL.name
    if (/webgpu/i.test(text)) {
      const touch = navigator.maxTouchPoints > 0
      failCard({
        title: `${name} needs WebGPU`,
        lines: [
          `This browser doesn't offer WebGPU here, so ${name} can't be drawn.`,
          inApp() || touch ? 'Open this link in Safari or Chrome. Browsers inside apps, like X\'s, often leave WebGPU out.' : 'It opens in a recent Chrome, Edge or Safari.',
        ],
        keys: [{ label: 'Copy link', main: true, run: (k) => void copyLink(k) }],
        links: [{ label: 'zahynailo.dev', href: 'https://zahynailo.dev' }, { label: 'Voxelwright on GitHub', href: 'https://github.com/voxelwright/voxelwright' }],
      })
    } else {
      failCard({
        title: `${name} couldn't open`,
        lines: ['Something went wrong while it was loading. Reloading often helps.'],
        keys: [{ label: 'Reload', main: true, run: () => location.reload() }],
      })
    }
  } else document.documentElement.dataset.failed = '1'
  console.error(e)
  deps.report.notes.push(`failed: ${text}`)
  await deps.post('error')
}
