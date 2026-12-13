// Coalesced ring-buffered staging uploader (`copyBufferToBuffer`) with strict per-frame byte
// budget for sector octree pool uploads (#1617, matching `far-upload.ts` #958).
//
// Instead of issuing dozens of individual `queue.writeBuffer(poolBuffer, ...)` calls per frame,
// `SectorUploadRing` packs incoming sector trees into one pre-allocated CPU staging arena,
// uploads the entire frame batch in a single `queue.writeBuffer(ringBuf[slot], ...)` call, and
// encodes coalesced `encoder.copyBufferToBuffer` copies into `poolBuffer` before `topBuffer`
// pointers are published. On headless mock devices lacking `createCommandEncoder`, falls back
// transparently to direct `queue.writeBuffer`.

/** Default per-frame sector GPU upload byte budgets (matching `far.ts` 1.5 MB desktop budget). */
export const SECTOR_UPLOAD_BUDGET_DESKTOP_BYTES = 1_500_000
export const SECTOR_UPLOAD_BUDGET_PHONE_BYTES = 768 * 1024

/** Number of rotating GPU staging buffers in the ring (triple-buffered for zero pipeline stalls). */
export const SECTOR_RING_SLOTS = 3
/** Ring slice capacity in 32-bit words (desktop: 512K words = 2 MiB; phone: 256K words = 1 MiB). */
export const SECTOR_RING_WORDS_DESKTOP = 512 * 1024
export const SECTOR_RING_WORDS_PHONE = 256 * 1024

export interface SectorUploadStats {
  readonly batchesSubmitted: number
  readonly copyCommands: number
  readonly coalescedMerges: number
  readonly directFallbacks: number
  readonly totalBytesUploaded: number
  readonly lastBatchBytes: number
}

interface PendingCopy {
  srcByte: number
  dstByte: number
  bytes: number
}

export class SectorUploadRing {
  private readonly device: GPUDevice
  private readonly sliceWords: number
  private readonly canRing: boolean
  private ringBuffers: (GPUBuffer | null)[] = new Array(SECTOR_RING_SLOTS).fill(null)
  private ringCursor = 0
  private cpuStage: Uint32Array<ArrayBuffer> | null = null
  private stagedWords = 0
  private copies: PendingCopy[] = []
  private copyCount = 0
  private destroyed = false

  private batchesSubmitted = 0
  private copyCommands = 0
  private coalescedMerges = 0
  private directFallbacks = 0
  private totalBytesUploaded = 0
  private lastBatchBytes = 0

  constructor(device: GPUDevice, phone: boolean) {
    this.device = device
    this.sliceWords = phone ? SECTOR_RING_WORDS_PHONE : SECTOR_RING_WORDS_DESKTOP
    const dev = device as Partial<GPUDevice> & { queue?: Partial<GPUQueue> }
    this.canRing = typeof dev.createCommandEncoder === 'function' && typeof dev.queue?.submit === 'function'
  }

  /** Whether this device uses the coalesced GPU staging ring vs mock direct `writeBuffer`. */
  get usesRing(): boolean { return this.canRing }

  /** Number of staged words waiting to be flushed into `poolBuffer`. */
  get pendingWords(): number { return this.stagedWords }

  /** Diagnostic counters for tests & telemetry. */
  get stats(): SectorUploadStats {
    return {
      batchesSubmitted: this.batchesSubmitted,
      copyCommands: this.copyCommands,
      coalescedMerges: this.coalescedMerges,
      directFallbacks: this.directFallbacks,
      totalBytesUploaded: this.totalBytesUploaded,
      lastBatchBytes: this.lastBatchBytes,
    }
  }

  private ensureRing(slot: number): GPUBuffer {
    let buf = this.ringBuffers[slot]
    if (!buf) {
      buf = this.device.createBuffer({
        label: `trees-stage-${slot}`,
        size: this.sliceWords * 4,
        usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      })
      this.ringBuffers[slot] = buf
    }
    return buf
  }

  private ensureCpuStage(): Uint32Array<ArrayBuffer> {
    if (!this.cpuStage) this.cpuStage = new Uint32Array(this.sliceWords)
    return this.cpuStage
  }

  /**
   * Stages a sector tree (`words[from .. from + count)`) destined for `poolBuffer` at word offset `dstWord`.
   * Automatically flushes the current ring slice if full, and falls back to direct `queue.writeBuffer`
   * for mock devices or single sectors exceeding `sliceWords`. Returns bytes queued/uploaded.
   */
  stage(poolBuffer: GPUBuffer, dstWord: number, words: Uint32Array<ArrayBuffer>, from: number, count: number): number {
    if (count <= 0 || this.destroyed) return 0
    const bytes = count * 4
    if (!this.canRing || count > this.sliceWords) {
      if (this.stagedWords > 0) this.flush(poolBuffer)
      this.device.queue.writeBuffer(poolBuffer, dstWord * 4, words, from, count)
      this.directFallbacks++
      this.totalBytesUploaded += bytes
      return bytes
    }
    if (this.stagedWords + count > this.sliceWords) {
      this.flush(poolBuffer)
    }
    const stage = this.ensureCpuStage()
    const srcWord = this.stagedWords
    stage.set(words.subarray(from, from + count), srcWord)
    this.stagedWords += count

    const srcByte = srcWord * 4
    const dstByte = dstWord * 4
    // Coalesce immediately when this sector lands contiguously right after the previous staged sector.
    if (this.copyCount > 0) {
      const prev = this.copies[this.copyCount - 1]
      if (prev.srcByte + prev.bytes === srcByte && prev.dstByte + prev.bytes === dstByte) {
        prev.bytes += bytes
        this.coalescedMerges++
        return bytes
      }
    }
    if (this.copyCount < this.copies.length) {
      const entry = this.copies[this.copyCount++]
      entry.srcByte = srcByte
      entry.dstByte = dstByte
      entry.bytes = bytes
    } else {
      this.copies.push({ srcByte, dstByte, bytes })
      this.copyCount++
    }
    return bytes
  }

  /**
   * Uploads all staged sectors in one `queue.writeBuffer` to the active ring slice and encodes
   * coalesced `copyBufferToBuffer` commands into `poolBuffer`. Must run BEFORE `topBuffer` publishes
   * pointers referencing these sectors so the GPU never reads unwritten pool memory.
   */
  flush(poolBuffer: GPUBuffer): number {
    if (this.stagedWords === 0 || this.destroyed) return 0
    const words = this.stagedWords
    const bytes = words * 4
    const ringSlot = this.ringCursor
    this.ringCursor = (this.ringCursor + 1) % SECTOR_RING_SLOTS
    const stageBuf = this.ensureRing(ringSlot)
    const cpu = this.cpuStage!

    this.device.queue.writeBuffer(stageBuf, 0, cpu, 0, words)
    const encoder = this.device.createCommandEncoder({ label: 'trees-stage-copy' })
    for (let i = 0; i < this.copyCount; i++) {
      const c = this.copies[i]
      encoder.copyBufferToBuffer(stageBuf, c.srcByte, poolBuffer, c.dstByte, c.bytes)
    }
    this.device.queue.submit([encoder.finish()])

    this.batchesSubmitted++
    this.copyCommands += this.copyCount
    this.totalBytesUploaded += bytes
    this.lastBatchBytes = bytes
    this.stagedWords = 0
    this.copyCount = 0
    return bytes
  }

  /** Discards any unstaged/unflushed copies (e.g. on world reset or podium switch). */
  clear(): void {
    this.stagedWords = 0
    this.copyCount = 0
  }

  /** Destroys GPU ring staging buffers and releases the CPU staging arena. */
  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.stagedWords = 0
    this.copyCount = 0
    this.cpuStage = null
    for (let i = 0; i < this.ringBuffers.length; i++) {
      const b = this.ringBuffers[i]
      if (b) {
        try { b.destroy() } catch { /* ignore */ }
        this.ringBuffers[i] = null
      }
    }
  }
}
