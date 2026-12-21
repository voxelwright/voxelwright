export type StaticPackKind = 'landmarks' | 'kerbs'
export interface PackReleaseGuard {
  beginPrepare(): void
  endPrepare(applied: boolean): void
  beginHandoff(): void
  endHandoff(): void
  track(kind: StaticPackKind, buf: ArrayBuffer): void
  clear(): void
  readonly activePrepares: number
  readonly activeHandoffs: number
  readonly applied: boolean
  readonly scheduled: boolean
  readonly releasedCount: number
}
/**
 * Guards main-thread static-pack (`landmarks.bin` + `kerbs.bin`) ArrayBuffer reclamation on non-isolated phones
 * (#1659): never releases while any page prepare or worker handoff is active, detaches buffers cleanly once idle,
 * and clears cached promises so a later recycled worker re-fetches intact buffers instead of reading detached ones.
 */
export function createPackReleaseGuard(opts: {
  canRelease: () => boolean
  onRelease: (kind: StaticPackKind, buf: ArrayBuffer) => void
  delayMs?: number
}): PackReleaseGuard {
  const delayMs = opts.delayMs ?? 300
  const tracked: { landmarks: ArrayBuffer | null; kerbs: ArrayBuffer | null } = { landmarks: null, kerbs: null }
  let activePrepares = 0
  let activeHandoffs = 0
  let applied = false
  let releasedCount = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  const clear = () => {
    if (timer !== null) { clearTimeout(timer); timer = null }
  }
  const canRunNow = () => opts.canRelease() && applied && activePrepares === 0 && activeHandoffs === 0
  const schedule = () => {
    if (!canRunNow()) return
    clear()
    timer = setTimeout(() => {
      timer = null
      if (!canRunNow()) return
      for (const kind of ['landmarks', 'kerbs'] as const) {
        const buf = tracked[kind]
        if (!buf) continue
        tracked[kind] = null
        releasedCount++
        opts.onRelease(kind, buf)
      }
    }, delayMs)
  }
  return {
    beginPrepare() { activePrepares++; clear() },
    endPrepare(ok: boolean) {
      activePrepares = Math.max(0, activePrepares - 1)
      if (ok) applied = true
      if (activePrepares === 0) schedule()
    },
    beginHandoff() { activeHandoffs++; clear() },
    endHandoff() {
      activeHandoffs = Math.max(0, activeHandoffs - 1)
      if (activeHandoffs === 0) schedule()
    },
    track(kind, buf) { tracked[kind] = buf },
    clear,
    get activePrepares() { return activePrepares },
    get activeHandoffs() { return activeHandoffs },
    get applied() { return applied },
    get scheduled() { return timer !== null },
    get releasedCount() { return releasedCount },
  }
}
