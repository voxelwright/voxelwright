// Memory pressure & reset-leak sampling probe (#1686).
// Samples Chromium JS heap (`performance.memory`) and cross-browser WASM + GPU budgets (`deps.crashState`).
import { DEVICE, TIER } from '../bay.ts'
import type { MemorySample, RecorderDeps } from '../recorder.ts'
import { r1, type PushAnomalyFn, type RecorderProbe } from './shared.ts'

export interface MemoryProbeOptions {
  memory?: RecorderDeps['memory']
  crashState?: RecorderDeps['crashState']
  memoryBudgetBytes?: number
  playerCell: () => [number, number, number]
  pushAnomaly: PushAnomalyFn
}

export interface MemoryProbe extends RecorderProbe {
  readonly resetCount: number
  readSample(): MemorySample | null
  readNativeBytes(): number
  checkPeriodic(now: number): void
  recordReset(now: number): void
  clear(): void
}

export function createMemoryProbe(opts: MemoryProbeOptions): MemoryProbe {
  let attached = false
  const heapSamples: { t: number; usedMb: number; limitMb: number; resets: number }[] = []
  const resetHeaps: number[] = []
  const nativeSamples: { t: number; usedMb: number; budgetMb: number; resets: number }[] = []
  const resetNative: number[] = []
  let resetCount = 0

  // Phone default matches `engine/test/phone-memory.mjs` BUDGET.total (1200 MiB, leaving headroom under the 2048 MiB iOS jetsam limit).
  const nativeBudgetBytes = opts.memoryBudgetBytes ?? (DEVICE === 'phone' ? 1200 << 20 : TIER === 'tablet' ? 1600 << 20 : 2560 << 20)

  const readSample = (): MemorySample | null => {
    if (opts.memory) return opts.memory()
    const mem = (performance as Performance & { memory?: MemorySample }).memory
    if (!mem || !Number.isFinite(mem.usedJSHeapSize) || !Number.isFinite(mem.jsHeapSizeLimit)) return null
    return {
      usedJSHeapSize: mem.usedJSHeapSize,
      totalJSHeapSize: mem.totalJSHeapSize,
      jsHeapSizeLimit: mem.jsHeapSizeLimit,
    }
  }

  const readNativeBytes = (): number => {
    const cs = opts.crashState?.()
    if (!cs) return 0
    let bytes = (cs.pageWasm || 0) + (cs.moverWasm || 0) + (cs.pagedWasm || 0) + (cs.gpu?.totalBytes ?? 0)
    if (Array.isArray(cs.makerWasm)) {
      for (let i = 0; i < cs.makerWasm.length; i++) bytes += cs.makerWasm[i] || 0
    }
    return bytes
  }

  const checkNativeMemory = (now: number, trigger: 'periodic' | 'reset', center: readonly [number, number, number]) => {
    const cs = opts.crashState?.()
    if (!cs || nativeBudgetBytes <= 0) return
    let wasmBytes = (cs.pageWasm || 0) + (cs.moverWasm || 0) + (cs.pagedWasm || 0)
    if (Array.isArray(cs.makerWasm)) for (let i = 0; i < cs.makerWasm.length; i++) wasmBytes += cs.makerWasm[i] || 0
    const gpuBytes = cs.gpu?.totalBytes ?? 0
    const totalBytes = wasmBytes + gpuBytes
    if (totalBytes <= 0) return
    const usedMb = r1(totalBytes / 1048576)
    const budgetMb = r1(nativeBudgetBytes / 1048576)
    const wasmMb = r1(wasmBytes / 1048576)
    const gpuMb = r1(gpuBytes / 1048576)
    const ratio = totalBytes / nativeBudgetBytes

    if (ratio >= 0.85) {
      opts.pushAnomaly(
        'memory_pressure',
        'high',
        `WASM+GPU memory near budget (${usedMb} / ${budgetMb} MB, ${Math.round(ratio * 100)}%: WASM ${wasmMb} MB, GPU ${gpuMb} MB)`,
        { reason: 'wasm_gpu_budget', usedMb, budgetMb, wasmMb, gpuMb, pct: Math.round(ratio * 100), resets: resetCount },
        center,
        'memory_pressure:wasm_gpu_budget',
        15_000,
      )
    }
    if (trigger === 'reset') {
      nativeSamples.length = 0
      resetNative.push(usedMb)
      if (resetNative.length > 12) resetNative.shift()
      if (resetNative.length >= 3) {
        const growth = resetNative[resetNative.length - 1] - resetNative[0]
        if (growth >= 48) {
          opts.pushAnomaly(
            'memory_pressure',
            'high',
            `WASM+GPU memory grew +${r1(growth)} MB across ${resetNative.length} resets (${resetNative[0]} -> ${usedMb} MB)`,
            { reason: 'wasm_gpu_reset_leak', growthMb: r1(growth), usedMb, wasmMb, gpuMb, firstResetMb: resetNative[0], resets: resetCount },
            center,
            'memory_pressure:wasm_gpu_reset_leak',
            15_000,
          )
        }
      }
      return
    }
    nativeSamples.push({ t: now, usedMb, budgetMb, resets: resetCount })
    if (nativeSamples.length > 36) nativeSamples.shift()
    if (nativeSamples.length >= 6) {
      const tail = nativeSamples.slice(-6)
      let monotonic = true
      for (let i = 1; i < tail.length; i++) {
        if (tail[i].usedMb <= tail[i - 1].usedMb + 0.5) { monotonic = false; break }
      }
      const netMb = tail[tail.length - 1].usedMb - tail[0].usedMb
      if (monotonic && (netMb >= 120 || (netMb >= 48 && ratio >= 0.50))) {
        opts.pushAnomaly(
          'memory_pressure',
          'medium',
          `Sustained WASM+GPU growth (+${r1(netMb)} MB across ${tail.length} samples -> ${usedMb} / ${budgetMb} MB)`,
          { reason: 'wasm_gpu_growth', netMb: r1(netMb), usedMb, wasmMb, gpuMb, budgetMb, samples: tail.length },
          center,
          'memory_pressure:wasm_gpu_growth',
          20_000,
        )
      }
    }
  }

  const checkMemory = (now: number, trigger: 'periodic' | 'reset') => {
    const center = opts.playerCell()
    checkNativeMemory(now, trigger, center)
    const mem = readSample()
    if (!mem || mem.jsHeapSizeLimit <= 0) return
    const usedMb = r1(mem.usedJSHeapSize / 1048576)
    const limitMb = r1(mem.jsHeapSizeLimit / 1048576)
    const ratio = mem.usedJSHeapSize / mem.jsHeapSizeLimit

    if (ratio >= 0.85) {
      opts.pushAnomaly(
        'memory_pressure',
        'high',
        `JS heap near limit (${usedMb} / ${limitMb} MB, ${Math.round(ratio * 100)}%)`,
        { reason: 'heap_limit', usedMb, limitMb, pct: Math.round(ratio * 100), resets: resetCount },
        center,
        'memory_pressure:heap_limit',
        15_000,
      )
    }

    if (trigger === 'reset') {
      heapSamples.length = 0
      resetHeaps.push(usedMb)
      if (resetHeaps.length > 12) resetHeaps.shift()
      if (resetHeaps.length >= 3) {
        const growth = resetHeaps[resetHeaps.length - 1] - resetHeaps[0]
        if (growth >= 64) {
          opts.pushAnomaly(
            'memory_pressure',
            'high',
            `JS heap grew +${r1(growth)} MB across ${resetHeaps.length} world resets (${resetHeaps[0]} -> ${usedMb} MB)`,
            { reason: 'reset_leak', growthMb: r1(growth), usedMb, firstResetMb: resetHeaps[0], resets: resetCount, resetHeaps: [...resetHeaps] },
            center,
            'memory_pressure:reset_leak',
            15_000,
          )
        }
      }
      return
    }

    const prev = heapSamples.length ? heapSamples[heapSamples.length - 1] : null
    heapSamples.push({ t: now, usedMb, limitMb, resets: resetCount })
    if (heapSamples.length > 36) heapSamples.shift()

    const deltaMb = prev ? usedMb - prev.usedMb : 0
    if (prev && (deltaMb >= 700 || (deltaMb >= 180 && ratio >= 0.35))) {
      opts.pushAnomaly(
        'memory_pressure',
        'medium',
        `JS heap allocation spike (+${r1(deltaMb)} MB -> ${usedMb} MB)`,
        { reason: 'spike', deltaMb: r1(deltaMb), usedMb, prevMb: prev.usedMb, limitMb },
        center,
        'memory_pressure:spike',
        15_000,
      )
    }
    if (heapSamples.length >= 6) {
      const tail = heapSamples.slice(-6)
      let monotonic = true
      for (let i = 1; i < tail.length; i++) {
        if (tail[i].usedMb <= tail[i - 1].usedMb + 0.5) { monotonic = false; break }
      }
      const netMb = tail[tail.length - 1].usedMb - tail[0].usedMb
      if (monotonic && (netMb >= 900 || (netMb >= 180 && ratio >= 0.30))) {
        opts.pushAnomaly(
          'memory_pressure',
          'medium',
          `Sustained JS heap growth (+${r1(netMb)} MB across ${tail.length} samples -> ${usedMb} MB)`,
          { reason: 'sustained_growth', netMb: r1(netMb), usedMb, startMb: tail[0].usedMb, samples: tail.length, limitMb },
          center,
          'memory_pressure:sustained_growth',
          20_000,
        )
      }
    }
  }

  return {
    name: 'memory',
    get attached() { return attached },
    get resetCount() { return resetCount },

    attach() {
      attached = true
    },

    dispose() {
      attached = false
    },

    readSample,
    readNativeBytes,

    checkPeriodic(now) {
      checkMemory(now, 'periodic')
    },

    recordReset(now) {
      resetCount++
      checkMemory(now, 'reset')
    },

    clear() {
      heapSamples.length = 0
      resetHeaps.length = 0
      nativeSamples.length = 0
      resetNative.length = 0
      resetCount = 0
    },
  }
}
