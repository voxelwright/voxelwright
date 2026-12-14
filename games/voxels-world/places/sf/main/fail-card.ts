// Error card UI, GPU device-loss handling, and fatal boot failure reporting (#81, #385, #450, #704).
import { tell } from '../../../../../engine/page/host.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import { getActiveAppHsm } from '../../../../../engine/runtime/app-hsm.ts'
import { loading } from '../../../../../engine/page/loading.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import type { PodiumHost } from '../../../../../engine/page/podium.ts'
import type { Recorder } from '../../../../../engine/page/recorder.ts'
import { WebGpuUnavailable, type Gpu } from '../../../../../engine/probe/gpu.ts'
import type { Report } from '../../../../../engine/probe/tell.ts'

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
  /**
   * Optional in-place recovery callback (#1495). When provided and returning `true`, the engine
   * tears down old GPU passes via unified `destroy()` and rebuilds on a fresh `GPUDevice` without
   * reloading the page. Returning `false` or exceeding `maxRecoveries` falls back to `failCard`.
   */
  onRecover?: ((info: { reason: string; message: string }, signal?: AbortSignal) => Promise<boolean>) | undefined
  /** Invoked only after a recovery attempt is accepted (not unloading and no nested loss on the replacement device). */
  onRecovered?: (() => void) | undefined
  /** Maximum automatic in-place recoveries before falling back to the modal reload card (default `3`). */
  maxRecoveries?: number | undefined
  /** Deadline in ms for a single in-place recovery attempt before falling back to the reload card (default `30000`). */
  recoveryTimeoutMs?: number | undefined
}

export interface DeviceLossState {
  isLost(): boolean
  isRecovering(): boolean
  /** True if the replacement device already reported a loss during an in-progress recovery. */
  hasNestedLoss(): boolean
  why(): string
  isUnloading(): boolean
  recoveryCount(): number
  /** Attaches the loss listener to a freshly recovered `Gpu` instance. */
  rebind(gpu: Pick<Gpu, 'onLost'>): void
}

export interface BootFailureDeps {
  over: Pick<Hud, 'status'>
  report: Pick<Report, 'notes'>
  post: (stage: string) => Promise<boolean>
  podiumHost?: Pick<PodiumHost, 'failed'> | undefined
  /** Optional in-place retry callback (#1669). Renders a primary "Try again" button ahead of "Reload". */
  onRetry?: (() => void | Promise<void>) | undefined
  /** Optional stage label for concise diagnostic output (e.g. `'world-collision'`, `'shaders-warmup'`). */
  stage?: string | undefined
  /** Optional list of degraded/failed subsystem identifiers to include in diagnostics. */
  degraded?: readonly string[] | undefined
  /** When true, replaces an already-shown failure card (default `false` preserves the first root-cause failure). */
  allowReplace?: boolean | undefined
}

let activeFailureShown = false

/** Extracts a concise, single-line diagnostic summary safe for user-facing failure cards. */
function conciseErrorSummary(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e ?? '')
  const line = raw.split('\n')[0]?.trim() ?? ''
  if (!line) return ''
  return line.length > 180 ? `${line.slice(0, 177)}...` : line
}

/**
 * Dismisses any visible fatal boot failure card and clears failure state (#1669) so an in-place retry
 * can resume cleanly without leaving stale `data-failed` markers or pause modals behind.
 */
export function dismissFailCard(): void {
  activeFailureShown = false
  if (typeof document !== 'undefined') {
    delete document.documentElement.dataset.failed
    delete document.documentElement.dataset.failReason
    document.querySelector('dialog.vw-fail')?.remove()
    const boom = document.querySelector<HTMLElement>('#boom')
    if (boom && boom.style.display === 'none') boom.style.removeProperty('display')
  }
  const hsm = getActiveAppHsm()
  hsm.setPauseReason('lost', false)
  hsm.popModal('boot-failed')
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
  document.querySelector('dialog.vw-fail')?.remove()
  document.querySelector<HTMLElement>('#boom')?.style.setProperty('display', 'none')
  // (A modal dialog, in the top layer: no dialog open on the page (the drive controls, Your AI, a report) covers it, and
  // what is under it cannot be reached. Escape does not put it away: it is the only way on. #385)
  const card = document.createElement('dialog')
  const h = document.createElement('h2')
  const keys = document.createElement('div')
  card.className = 'vw-fail'
  card.setAttribute('role', 'alertdialog')
  card.setAttribute('aria-labelledby', 'vw-fail-h')
  card.setAttribute('aria-describedby', 'vw-fail-detail')
  card.addEventListener('cancel', (e) => e.preventDefault())
  h.id = 'vw-fail-h'
  h.textContent = o.title
  const details = document.createElement('div')
  details.id = 'vw-fail-detail'
  details.append(...o.lines.map((l) => {
    if (typeof l !== 'string') return l
    const p = document.createElement('p')
    p.textContent = l
    return p
  }))
  card.append(h, details)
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
  return /\b(FBAN|FBAV|Instagram|Twitter|TwitterAndroid|XApp|X\/\d|Reddit|Discord|LinkedInApp|Line\/|Snapchat|TikTok|musical_ly|GSA\/)|;\s*wv\)/i.test(navigator.userAgent)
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
  let lost: { reason: string; message: string } | null = null
  let lostDuringRecovery: { reason: string; message: string } | null = null
  let recovering = false
  let recoveries = 0
  let recoveryAttempts = 0
  let activeAttempt = 0
  const maxRecoveries = Math.max(0, deps.maxRecoveries ?? 3)
  const recoveryTimeoutMs = Math.max(0, deps.recoveryTimeoutMs ?? 30_000)
  let shown = false
  let pageUnloading = false
  let boundGpu: Pick<Gpu, 'onLost'> | null = null
  const showLoss = () => {
    if (!lost || recovering || shown || pageUnloading || activeFailureShown) return
    shown = true
    if (typeof document !== 'undefined') document.documentElement.classList.remove('arriving', 'entry-going')
    deps.dismissArrivalCover?.()
    deps.silenceAudio?.()
    deps.podiumHost?.failed(lost.message)
    // The mouse is given back and the keys are the card's (#385): with the pointer held, the card could be read but not
    // pressed, and keys went on to a world that had stopped.
    const hsm = getActiveAppHsm()
    hsm.setPauseReason('lost', true)
    hsm.releasePointerLock('device-lost')
    hsm.pushModal({ id: 'lost', kind: 'lost', priority: 100, pausesSim: true, releasesPointerLock: false, blocksSettingsEscape: true })
    deps.controls.push({ name: 'lost', solid: true, text: true, terminal: true })
    const name = LOCAL?.name ?? 'The world'
    if (!LOCAL) { deps.over.status(`The GPU was lost (${lost.reason}). Reload to go on.`); return }
    loading.fail()
    tell('error', { message: 'the GPU was lost', fatal: true })
    failCard({
      title: 'Ready to get back to the city?',
      lines: [`The browser reset the graphics for ${name}. Reload the page to play again.`],
      keys: [{ label: 'Reload game', main: true, run: () => location.reload() }],
    })
  }
  if (typeof addEventListener === 'function') {
    addEventListener('pagehide', () => { pageUnloading = true })
    // A device can be lost while this page is in the back-forward cache.
    addEventListener('pageshow', () => { pageUnloading = false; showLoss() })
  }
  const handleLoss = (info: { reason: string; message: string }) => {
    if (lost) return
    lost = info
    deps.getTelemetry?.()?.deviceLost(info)
    deps.report.notes.push(`device lost: ${info.reason}`)
    if (deps.onRecover && !pageUnloading && recoveryAttempts < maxRecoveries) {
      recoveryAttempts++
      const myAttempt = ++activeAttempt
      recovering = true
      lostDuringRecovery = null
      let timer: ReturnType<typeof setTimeout> | null = null
      const ac = typeof AbortController !== 'undefined' ? new AbortController() : null
      const recoverWork = deps.onRecover(info, ac?.signal)
      const raced = recoveryTimeoutMs > 0
        ? Promise.race([
            recoverWork,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                const err = new Error(`device recovery timed out after ${recoveryTimeoutMs} ms`)
                ac?.abort(err)
                reject(err)
              }, recoveryTimeoutMs)
            }),
          ])
        : recoverWork
      void raced.then(
        (ok) => {
          if (timer !== null) { clearTimeout(timer); timer = null }
          if (myAttempt !== activeAttempt) return
          recovering = false
          const nestedLoss = lostDuringRecovery
          lostDuringRecovery = null
          if (nestedLoss) {
            // Replacement device was lost during initialization: preserve the loss instead of reporting success.
            lost = null
            handleLoss(nestedLoss)
            return
          }
          if (ok && !pageUnloading) {
            recoveries++
            lost = null
            shown = false
            deps.report.notes.push(`device recovered (#${recoveries})`)
            deps.onRecovered?.()
          } else {
            if (!lost) lost = info
            showLoss()
          }
        },
        (err) => {
          if (timer !== null) { clearTimeout(timer); timer = null }
          if (myAttempt !== activeAttempt) return
          activeAttempt++
          recovering = false
          const nestedLoss = lostDuringRecovery
          lostDuringRecovery = null
          deps.report.notes.push(`device recovery failed: ${err instanceof Error ? err.message : String(err)}`)
          if (nestedLoss) lost = nestedLoss
          else if (!lost) lost = info
          showLoss()
        },
      )
      return
    }
    showLoss()
  }
  const bind = (gpuTarget: Pick<Gpu, 'onLost'>) => {
    boundGpu = gpuTarget
    if (recovering) {
      lost = null
      shown = false
      lostDuringRecovery = null
    }
    gpuTarget.onLost((info) => {
      if (boundGpu !== gpuTarget) return
      if (recovering) {
        lostDuringRecovery ??= info
        return
      }
      handleLoss(info)
    })
  }
  bind(deps.gpu)
  return {
    isLost: () => lost !== null,
    isRecovering: () => recovering,
    hasNestedLoss: () => lostDuringRecovery !== null,
    why: () => lost ? `${lost.reason}: ${lost.message}` : '',
    isUnloading: () => pageUnloading,
    recoveryCount: () => recoveries,
    rebind: bind,
  }
}

/** Reports fatal boot failure to the host, loader, error card UI, console, and telemetry report. */
export async function handleBootFailure(e: unknown, deps: BootFailureDeps): Promise<void> {
  const text = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e)
  const firstLine = conciseErrorSummary(e) || 'Unknown startup error'
  deps.report.notes.push(`failed: ${text}`)
  if (activeFailureShown && !deps.allowReplace) {
    console.error(e)
    return
  }
  activeFailureShown = true
  deps.podiumHost?.failed(e)
  loading.fail()
  deps.over.status(`This did not work here: ${firstLine}`)
  const hasDom = typeof document !== 'undefined'
  if (hasDom) {
    document.documentElement.dataset.failed = '1'
    document.documentElement.dataset.failReason = firstLine
    const hsm = getActiveAppHsm()
    hsm.setPauseReason('lost', true)
    hsm.releasePointerLock('boot-failed')
    hsm.pushModal({ id: 'boot-failed', kind: 'lost', priority: 100, pausesSim: true, releasesPointerLock: false, blocksSettingsEscape: true })
  }
  // A visitor to a realm run alone (#450) is told plainly, in the middle of the page, with what to do next (#81).
  if (hasDom && LOCAL) {
    tell('error', { message: firstLine, fatal: true })
    const name = LOCAL.name
    if (e instanceof WebGpuUnavailable) {
      failCard({
        title: 'The game couldn’t start WebGPU',
        lines: [
          inApp()
            ? 'Choose “Open in browser” from the app menu, or copy this link into Safari or Chrome.'
            : 'Try reloading, or open this link in an up-to-date Safari, Chrome or Edge on a device with WebGPU support.',
          `Detail: ${firstLine}`,
        ],
        keys: [
          { label: 'Reload game', main: true, run: () => location.reload() },
          { label: 'Copy link', run: (k) => void copyLink(k) },
        ],
      })
    } else {
      const lines: string[] = ['Something went wrong while it was loading. Reloading often helps.']
      const parts: string[] = []
      if (deps.stage) parts.push(`stage: ${deps.stage}`)
      if (deps.degraded?.length) parts.push(`failed: ${deps.degraded.join(', ')}`)
      const diag = parts.length ? `${firstLine} (${parts.join('; ')})` : firstLine
      lines.push(`Detail: ${diag}`)
      const keys: FailCardKey[] = []
      if (deps.onRetry) {
        const retryFn = deps.onRetry
        keys.push({
          label: 'Try again',
          main: true,
          run: (btn) => {
            btn.disabled = true
            btn.textContent = 'Retrying…'
            dismissFailCard()
            void Promise.resolve()
              .then(() => retryFn())
              .catch((retryErr) => handleBootFailure(retryErr, { ...deps, allowReplace: true }))
          },
        })
      }
      keys.push({ label: 'Reload', main: !deps.onRetry, run: () => location.reload() })
      failCard({
        title: `${name} couldn't open`,
        lines,
        keys,
      })
    }
  }
  console.error(e)
  await deps.post('error')
}
