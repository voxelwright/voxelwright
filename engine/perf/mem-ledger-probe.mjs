// Unified Tagged Allocation Ledger probe & pure timeline attribution helpers (#2862).
//
// Zero-engine-edit injectable browser probe tracking allocations >= threshold (default 64 KiB)
// across ArrayBuffer / SharedArrayBuffer / TypedArrays, Blobs, Response.arrayBuffer,
// Worker/MessagePort postMessage transfers & clones, WebAssembly.Memory (initial + grow),
// and WebGPU GPUBuffer / GPUTexture (size, usage, destroy reclamation, GC drops, plus an
// untagged sub-threshold GPU bucket for exact VRAM accounting).
//
// Sanitizer, stack parser, and texture byte helpers are defined once and serialized into the
// browser init script via `Function.prototype.toString()` so Node and browser behavior never drift.

export const MB = 1 << 20
export const DEFAULT_THRESHOLD_BYTES = 64 * 1024
export const CAMPAIGN_TARGET_MIB = 1640
export const PHONE_BUDGET_MIB = 1200
export const IOS_HARD_LIMIT_MIB = 2048

export const CATEGORIES = Object.freeze([
  'jsBacking',
  'blob',
  'workerTransfer',
  'wasm',
  'gpuBuffer',
  'gpuTexture',
])

const TEXTURE_BPP = Object.freeze({
  r8unorm: 1, r8snorm: 1, r8uint: 1, r8sint: 1,
  r16unorm: 2, r16snorm: 2, r16uint: 2, r16sint: 2, r16float: 2,
  rg8unorm: 2, rg8snorm: 2, rg8uint: 2, rg8sint: 2,
  r32uint: 4, r32sint: 4, r32float: 4,
  rg16unorm: 4, rg16snorm: 4, rg16uint: 4, rg16sint: 4, rg16float: 4,
  rgba8unorm: 4, 'rgba8unorm-srgb': 4, rgba8snorm: 4, rgba8uint: 4, rgba8sint: 4,
  bgra8unorm: 4, 'bgra8unorm-srgb': 4, rgb9e5ufloat: 4, rgb10a2uint: 4, rgb10a2unorm: 4, rg11b10ufloat: 4,
  rg32uint: 8, rg32sint: 8, rg32float: 8,
  rgba16unorm: 8, rgba16snorm: 8, rgba16uint: 8, rgba16sint: 8, rgba16float: 8,
  rgba32uint: 16, rgba32sint: 16, rgba32float: 16,
  stencil8: 1, depth16unorm: 2, depth24plus: 4, 'depth24plus-stencil8': 4, depth32float: 4, 'depth32float-stencil8': 8,
})

/** Validates a byte threshold strictly; rejects NaN, negative, Infinity, and malformed strings like "64k". */
export function parseThresholdBytes(raw, fallback = DEFAULT_THRESHOLD_BYTES) {
  if (raw === undefined || raw === null) return fallback
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!/^\d+$/.test(trimmed)) {
      throw new RangeError(`invalid thresholdBytes "${raw}": expected a non-negative integer byte count (e.g. 65536)`)
    }
    const n = Number(trimmed)
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new RangeError(`invalid thresholdBytes "${raw}": out of safe integer range`)
    }
    return n
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || !Number.isInteger(raw)) {
    throw new RangeError(`invalid thresholdBytes ${String(raw)}: expected a finite non-negative integer`)
  }
  return raw
}

// ── Shared pure helpers (used directly in Node AND serialized into browser init script) ─────────────────────

/**
 * Exact byte-size estimate for a `GPUTextureDescriptor` including compressed blocks, mip chains,
 * array layers / 3D depth, and MSAA sample count.
 */
export function estimateTextureBytes(desc) {
  if (!desc || !desc.size) return 0
  const s = desc.size
  const w = Math.max(1, Number(Array.isArray(s) ? s[0] : s.width) || 1)
  const h = Math.max(1, Number((Array.isArray(s) ? s[1] : s.height) ?? 1) || 1)
  const depth = Math.max(1, Number((Array.isArray(s) ? s[2] : s.depthOrArrayLayers) ?? 1) || 1)
  const is3d = desc.dimension === '3d'
  const mips = Math.max(1, Number(desc.mipLevelCount ?? 1) || 1)
  const samples = Math.max(1, Number(desc.sampleCount ?? 1) || 1)
  const fmt = String(desc.format ?? 'rgba8unorm').toLowerCase()

  const astc = /^astc-(\d+)x(\d+)-/.exec(fmt)
  const block = astc
    ? [Number(astc[1]), Number(astc[2]), 16]
    : (/^bc[23567]|^etc2-rgba|^eac-rg/.test(fmt)
        ? [4, 4, 16]
        : (/^bc[14]|^etc2-rgb|^eac-r/.test(fmt) ? [4, 4, 8] : null))

  let total = 0
  for (let m = 0; m < mips; m++) {
    const mw = Math.max(1, w >> m)
    const mh = Math.max(1, h >> m)
    const md = is3d ? Math.max(1, depth >> m) : depth
    if (block) {
      total += Math.ceil(mw / block[0]) * Math.ceil(mh / block[1]) * md * block[2]
    } else {
      total += mw * mh * md * (TEXTURE_BPP[fmt] ?? 4)
    }
  }
  return total * samples
}

/**
 * Strips origins, credentials, query strings, fragments, `blob:` URLs, and absolute local
 * filesystem paths so no username, host, token, or absolute path ever appears in an owner tag.
 * When no repo-relative anchor is present, keeps only the basename.
 */
export function sanitizePathSegment(raw) {
  if (!raw || typeof raw !== 'string') return ''
  let s = raw.trim()
  s = s.replace(/[?#].*$/, '')
  if (/^blob:/i.test(s)) return 'blob'
  // Strip protocol + optional credentials + host (http://, https://, file://, etc.).
  s = s.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*\/?/, '')
  // Normalize backslashes (Windows paths) to forward slashes.
  s = s.replace(/\\/g, '/')
  // Strip Windows drive letters and leading slashes.
  s = s.replace(/^[a-zA-Z]:\/+/, '')
  s = s.replace(/^\/+/, '')
  // Anchor on known repo-relative roots so absolute checkout paths never leak.
  const anchor = /(?:^|\/)((?:engine|games|kits|sf|page|bay|render|runtime|probe|sound|perf|assets)\/.+)$/i.exec(s)
  if (anchor) {
    s = anchor[1]
  } else {
    // No known repo anchor: keep only basename so parent dirs (/var/home/<user>, /run/media/<user>, etc.) never leak.
    const parts = s.split('/').filter(Boolean)
    s = parts.length ? parts[parts.length - 1] : ''
  }
  return s.replace(/[^a-zA-Z0-9_./:-]/g, '_')
}

function sanitizeLabel(raw, maxLen = 48) {
  if (!raw || typeof raw !== 'string') return ''
  let s = raw.trim()
  s = s.replace(/[?#].*$/, '')
  s = s.replace(/blob:[^\s)]+/gi, 'blob')
  s = s.replace(/[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s)]+/g, (m) => sanitizePathSegment(m))
  // Match full Windows paths and any multi-segment Unix path (/home/user/x, /var/home/alice/foo.js, /run/media/alice/x.js).
  s = s.replace(/[a-zA-Z]:\\[^\s)]+/g, (m) => sanitizePathSegment(m))
  s = s.replace(/(?:\/[^\s)/]+){2,}/g, (m) => sanitizePathSegment(m))
  s = s.replace(/\s+/g, '_').replace(/[^a-zA-Z0-9_./:-]/g, '_').replace(/_+/g, '_')
  s = s.replace(/^_+|_+$/g, '')
  return s.slice(0, maxLen)
}

function parseStackFrames(stack) {
  if (!stack || typeof stack !== 'string') return []
  const frames = []
  for (const rawLine of stack.split('\n')) {
    const line = rawLine.trim()
    if (!line || line === 'Error' || line.startsWith('Error:')) continue
    if (line.includes('__vwMemLedger') || line.includes('vwMemLedgerProbe') || line.includes('mem-ledger-probe')) continue

    let fn = ''
    let loc = ''
    let m = /^at\s+(?:async\s+)?(?:new\s+)?([^\s(]+)\s+\((.+)\)$/.exec(line)
    if (m) {
      fn = m[1]
      loc = m[2]
    } else {
      m = /^at\s+(?:async\s+)?(.+)$/.exec(line)
      if (m) {
        loc = m[1]
      } else {
        m = /^([^@]*)@(.+)$/.exec(line)
        if (!m) continue
        fn = m[1]
        loc = m[2]
      }
    }
    if (!loc || loc.startsWith('native') || loc.startsWith('<anonymous>') || loc.startsWith('node:internal')) continue
    const locMatch = /^(.*?):(\d+)(?::(\d+))?$/.exec(loc)
    const rawFile = locMatch ? locMatch[1] : loc
    const lineNum = locMatch ? locMatch[2] : ''
    const file = sanitizePathSegment(rawFile)
    if (!file) continue
    const cleanFn = fn
      .replace(/^(?:Object|Proxy|Function|Reflect|Module)\./, '')
      .replace(/^bound\s+/, '')
      .replace(/[^a-zA-Z0-9_.$]/g, '')
      .split('.')
      .pop() || ''
    frames.push({ file, line: lineNum, fn: cleanFn })
    if (frames.length >= 8) break
  }
  return frames
}

function classifyUrlTag(url) {
  if (!url || typeof url !== 'string') return ''
  const clean = sanitizePathSegment(url)
  if (!clean) return ''
  if (clean === 'blob') return 'fetch:blob'
  if (/\.pack$/i.test(clean) || /(?:^|\/)packs?\//i.test(clean)) return 'fetch:packs'
  if (/\.bay$/i.test(clean) || /(?:^|\/)tiles?\//i.test(clean)) return 'fetch:tiles'
  if (/\.far$/i.test(clean) || /(?:^|\/)far\//i.test(clean)) return 'fetch:far'
  if (/\.wasm$/i.test(clean)) return 'fetch:wasm'
  if (/(?:^|\/)life\//i.test(clean)) return 'fetch:life'
  if (/(?:^|\/)names\//i.test(clean)) return 'fetch:names'
  if (/(?:^|\/)sound\//i.test(clean) || /\.(?:mp3|wav|ogg)$/i.test(clean)) return 'fetch:sound'
  const parts = clean.split('/').filter(Boolean)
  const tail = (parts.length > 1 ? parts.slice(-2).join('/') : clean).replace(/\d+/g, '#')
  return 'fetch:' + tail.slice(0, 40)
}

function semanticTagFromFrames(frames) {
  for (const f of frames) {
    const file = f.file
    const fn = f.fn
    if (/(?:^|\/)bay\/storage\.(?:ts|js|mjs)$/i.test(file)) {
      if (fn === 'readCooked' || fn === 'saveCooked') return 'bay:' + fn
      return 'bay:' + (fn || 'storage')
    }
    if (/(?:^|\/)bay\/(?:fetch|tiles)\.(?:ts|js|mjs)$/i.test(file)) {
      if (/fetch(?:Local)?Tile/i.test(fn)) return 'bay:fetchTile'
      if (fn === 'readCooked') return 'bay:readCooked'
      return 'bay:' + (fn || 'tiles')
    }
    if (/(?:^|\/)(?:bay\/packs|building-inputs)\.(?:ts|js|mjs)$/i.test(file)) {
      if (fn === 'withHouses' || fn === 'housesIn' || fn === 'inputsWhole') return 'packs:' + fn
      return 'packs:' + (fn || 'load')
    }
    const bm = /(?:^|\/)bay\/([a-z0-9_-]+)\.(?:ts|js|mjs)$/i.exec(file)
    if (bm) {
      const mod = bm[1]
      if (mod === 'tile-cache') return 'bay:' + (fn || 'tileCache')
      return 'bay:' + (fn || mod)
    }
  }
  return ''
}

function fallbackTagFromFrames(frames, prefix = '') {
  const f = frames[0]
  if (!f) return prefix ? prefix + ':unknown' : 'unknown'
  const isAnchored = /^(?:engine|games|kits|sf|page|bay|render|runtime|probe|sound|perf|assets)\//i.test(f.file)
  const parts = f.file.split('/').filter(Boolean)
  const shortFile = isAnchored ? parts.slice(-2).join('/') : (parts[parts.length - 1] || f.file)
  const base = f.fn
    ? shortFile + ':' + (f.line || '0') + ':' + f.fn
    : shortFile + ':' + (f.line || '0')
  return prefix ? prefix + ':' + base : base
}

/**
 * Normalizes a call stack and optional category/label/url metadata into a concise, privacy-safe
 * owner tag (e.g. `bay:readCooked`, `bay:fetchTile`, `packs:withHouses`, `gpu:buffer:<label>`,
 * `gpu:texture:<label>`, `wasm:linear`, or sanitized `file:line:fn`).
 */
export function normalizeOwnerTag(stack, opts = {}) {
  const category = opts.category || ''
  const label = sanitizeLabel(opts.label || '')
  const url = opts.url || ''
  const frames = parseStackFrames(stack)

  if (category === 'gpuBuffer') {
    if (label) return 'gpu:buffer:' + label
    const sem = semanticTagFromFrames(frames)
    if (sem) return 'gpu:buffer:' + sem
    return fallbackTagFromFrames(frames, 'gpu:buffer')
  }
  if (category === 'gpuTexture') {
    if (label) return 'gpu:texture:' + label
    const sem = semanticTagFromFrames(frames)
    if (sem) return 'gpu:texture:' + sem
    return fallbackTagFromFrames(frames, 'gpu:texture')
  }
  if (category === 'wasm') {
    if (label && label !== 'linear') return 'wasm:' + label
    return 'wasm:linear'
  }
  if (category === 'workerTransfer') {
    const mode = opts.transferMode === 'clone' ? 'clone' : 'transfer'
    const workerName = sanitizeLabel(opts.workerName || '', 28)
    if (workerName) return 'worker:' + mode + ':' + workerName
    const sem = semanticTagFromFrames(frames)
    if (sem) return 'worker:' + mode + ':' + sem
    return fallbackTagFromFrames(frames, 'worker:' + mode)
  }

  const sem = semanticTagFromFrames(frames)
  if (sem) return sem

  if (url) {
    const urlTag = classifyUrlTag(url)
    if (urlTag) return urlTag
  }

  if (category === 'blob') {
    return fallbackTagFromFrames(frames, 'blob')
  }
  if (opts.workerName) {
    const workerName = sanitizeLabel(opts.workerName, 28)
    if (workerName) return 'worker:recv:' + workerName
  }

  return fallbackTagFromFrames(frames)
}

const SHARED_BROWSER_HELPERS = [
  `const TEXTURE_BPP = ${JSON.stringify(TEXTURE_BPP)};`,
  estimateTextureBytes.toString().replace(/^export\s+/, ''),
  sanitizePathSegment.toString().replace(/^export\s+/, ''),
  sanitizeLabel.toString(),
  parseStackFrames.toString(),
  classifyUrlTag.toString(),
  semanticTagFromFrames.toString(),
  fallbackTagFromFrames.toString(),
  normalizeOwnerTag.toString().replace(/^export\s+/, ''),
].join('\n\n')

/**
 * Generates a self-contained browser init script string for Playwright `context.addInitScript(...)`.
 * Zero engine source edits required; exposes `globalThis.__vwMemLedger.snapshot()`.
 */
export function probeInitScript(options = {}) {
  const thresholdBytes = parseThresholdBytes(options.thresholdBytes, DEFAULT_THRESHOLD_BYTES)
  const emulatePhone = Boolean(options.emulatePhone)

  return `(() => {
  if (globalThis.__vwMemLedger) return;

  const THRESHOLD = ${thresholdBytes};
  const EMULATE_PHONE = ${emulatePhone ? 'true' : 'false'};

  if (EMULATE_PHONE) {
    try { Object.defineProperty(Navigator.prototype, 'deviceMemory', { get: () => undefined, configurable: true }); } catch {}
    try { Object.defineProperty(Navigator.prototype, 'hardwareConcurrency', { get: () => 4, configurable: true }); } catch {}
  }

${SHARED_BROWSER_HELPERS}

  function vwMemLedgerProbeStack() {
    try { return String(new Error().stack || ''); } catch { return ''; }
  }

  const makeCat = (extra) => ({ liveBytes: 0, cumulativeBytes: 0, peakBytes: 0, activeCount: 0, totalCount: 0, ...(extra || {}) });
  const categories = {
    jsBacking: makeCat(),
    blob: makeCat(),
    workerTransfer: makeCat({ transferBytes: 0, cloneBytes: 0 }),
    wasm: makeCat(),
    gpuBuffer: makeCat({ destroyedCount: 0, droppedCount: 0, droppedBytes: 0, subThresholdBytes: 0 }),
    gpuTexture: makeCat({ destroyedCount: 0, droppedCount: 0, droppedBytes: 0, subThresholdBytes: 0 }),
  };

  const tagMap = new Map();
  const liveWeak = new Map(); // id -> { id, category, tagRec, bytes, ref, kind }
  const weakObjToId = new WeakMap(); // ArrayBuffer | SharedArrayBuffer | Blob -> id
  const liveGpu = new Map();  // id -> { id, category, tagRec, bytes, usage, subThreshold }
  const gpuObjToId = new WeakMap();
  const seenObjects = new WeakSet();
  const wasmMemories = new WeakMap(); // WebAssembly.Memory -> id
  const wasmBackingBuffers = new WeakSet();
  const workerNames = new WeakMap();

  let nextId = 0;
  let totalPeakBytes = 0;
  let inProbe = false;

  function getTag(tag, category) {
    const key = category + '\\0' + tag;
    let rec = tagMap.get(key);
    if (!rec) {
      rec = {
        tag,
        category,
        liveBytes: 0,
        cumulativeBytes: 0,
        peakBytes: 0,
        activeCount: 0,
        totalCount: 0,
        maxSingleBytes: 0,
        usageMask: 0,
      };
      tagMap.set(key, rec);
    }
    return rec;
  }

  function currentCanvasBytes() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return 0;
    let bytes = 0;
    try {
      for (const c of document.querySelectorAll('canvas')) {
        bytes += (Number(c.width) || 0) * (Number(c.height) || 0) * 4;
      }
    } catch {}
    return bytes;
  }

  // Matches phone-memory.mjs BUDGET.total composition (wasm + jsBacking + gpuBytes + canvasBytes);
  // Blob bytes are reported separately under categories.blob.
  function currentTotalLiveBytes() {
    return (
      categories.jsBacking.liveBytes +
      categories.wasm.liveBytes +
      categories.gpuBuffer.liveBytes +
      categories.gpuTexture.liveBytes +
      currentCanvasBytes()
    );
  }

  function bumpPeaks(catRec, tagRec) {
    if (catRec.liveBytes > catRec.peakBytes) catRec.peakBytes = catRec.liveBytes;
    if (tagRec.liveBytes > tagRec.peakBytes) tagRec.peakBytes = tagRec.liveBytes;
    const tot = currentTotalLiveBytes();
    if (tot > totalPeakBytes) totalPeakBytes = tot;
  }

  function releaseWeakEntry(id) {
    const e = liveWeak.get(id);
    if (!e) return;
    liveWeak.delete(id);
    const catRec = categories[e.category];
    catRec.liveBytes = Math.max(0, catRec.liveBytes - e.bytes);
    catRec.activeCount = Math.max(0, catRec.activeCount - 1);
    e.tagRec.liveBytes = Math.max(0, e.tagRec.liveBytes - e.bytes);
    e.tagRec.activeCount = Math.max(0, e.tagRec.activeCount - 1);
  }

  function releaseWeakObject(obj) {
    if (!obj || typeof obj !== 'object') return;
    const id = weakObjToId.get(obj);
    if (!id) return;
    weakObjToId.delete(obj);
    try { weakFinalizer?.unregister(obj); } catch {}
    releaseWeakEntry(id);
  }

  function releaseTransferList(list) {
    if (!list || !list.length) return;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (item && typeof item === 'object') releaseWeakObject(item);
    }
  }

  const weakFinalizer = typeof FinalizationRegistry === 'function'
    ? new FinalizationRegistry((id) => {
        if (liveWeak.has(id)) releaseWeakEntry(id);
        else if (liveGpu.has(id)) {
          const e = liveGpu.get(id);
          liveGpu.delete(id);
          const catRec = categories[e.category];
          catRec.liveBytes = Math.max(0, catRec.liveBytes - e.bytes);
          catRec.activeCount = Math.max(0, catRec.activeCount - 1);
          if (e.subThreshold) catRec.subThresholdBytes = Math.max(0, catRec.subThresholdBytes - e.bytes);
          catRec.droppedCount++;
          catRec.droppedBytes += e.bytes;
          e.tagRec.liveBytes = Math.max(0, e.tagRec.liveBytes - e.bytes);
          e.tagRec.activeCount = Math.max(0, e.tagRec.activeCount - 1);
        }
      })
    : null;

  function trackWeakObject(obj, bytes, category, stack, opts) {
    if (inProbe || !obj || typeof obj !== 'object') return;
    if (!(bytes >= THRESHOLD)) return;
    if (category === 'jsBacking' && wasmBackingBuffers.has(obj)) return;
    if (seenObjects.has(obj)) return;
    inProbe = true;
    try {
      seenObjects.add(obj);
      const tag = normalizeOwnerTag(stack ?? vwMemLedgerProbeStack(), { ...(opts || {}), category });
      const tagRec = getTag(tag, category);
      const catRec = categories[category];
      const id = ++nextId;
      catRec.liveBytes += bytes;
      catRec.cumulativeBytes += bytes;
      catRec.activeCount++;
      catRec.totalCount++;
      tagRec.liveBytes += bytes;
      tagRec.cumulativeBytes += bytes;
      tagRec.activeCount++;
      tagRec.totalCount++;
      if (bytes > tagRec.maxSingleBytes) tagRec.maxSingleBytes = bytes;
      bumpPeaks(catRec, tagRec);
      weakObjToId.set(obj, id);
      if (typeof WeakRef === 'function') {
        liveWeak.set(id, { id, category, tagRec, bytes, ref: new WeakRef(obj), kind: category });
        weakFinalizer?.register(obj, id, obj);
      }
    } finally {
      inProbe = false;
    }
  }

  function trackWasmMemory(mem, stack, label) {
    if (inProbe || !mem || typeof mem !== 'object') return;
    if (wasmMemories.has(mem)) return;
    inProbe = true;
    try {
      const buf = mem.buffer;
      if (buf && typeof buf === 'object') wasmBackingBuffers.add(buf);
      const bytes = buf ? Number(buf.byteLength) || 0 : 0;
      const tag = normalizeOwnerTag(stack ?? vwMemLedgerProbeStack(), { category: 'wasm', label: label || 'linear' });
      const tagRec = getTag(tag, 'wasm');
      const catRec = categories.wasm;
      const id = ++nextId;
      wasmMemories.set(mem, id);
      catRec.liveBytes += bytes;
      catRec.cumulativeBytes += bytes;
      catRec.activeCount++;
      catRec.totalCount++;
      tagRec.liveBytes += bytes;
      tagRec.cumulativeBytes += bytes;
      tagRec.activeCount++;
      tagRec.totalCount++;
      if (bytes > tagRec.maxSingleBytes) tagRec.maxSingleBytes = bytes;
      bumpPeaks(catRec, tagRec);
      if (typeof WeakRef === 'function') {
        liveWeak.set(id, { id, category: 'wasm', tagRec, bytes, ref: new WeakRef(mem), kind: 'wasm' });
        weakFinalizer?.register(mem, id, mem);
      }
    } finally {
      inProbe = false;
    }
  }

  function refreshWasmMemory(mem, explicitDeltaBytes) {
    if (inProbe || !mem) return;
    const id = wasmMemories.get(mem);
    if (!id) { trackWasmMemory(mem, vwMemLedgerProbeStack(), 'linear'); return; }
    const entry = liveWeak.get(id);
    if (!entry) return;
    inProbe = true;
    try {
      const buf = mem.buffer;
      if (buf && typeof buf === 'object') wasmBackingBuffers.add(buf);
      const curBytes = buf ? Number(buf.byteLength) || 0 : 0;
      const delta = curBytes - entry.bytes;
      const added = delta > 0 ? delta : (explicitDeltaBytes > 0 ? explicitDeltaBytes : 0);
      if (delta !== 0) {
        entry.bytes = curBytes;
        const catRec = categories.wasm;
        catRec.liveBytes = Math.max(0, catRec.liveBytes + delta);
        entry.tagRec.liveBytes = Math.max(0, entry.tagRec.liveBytes + delta);
        if (added > 0) {
          catRec.cumulativeBytes += added;
          entry.tagRec.cumulativeBytes += added;
          if (curBytes > entry.tagRec.maxSingleBytes) entry.tagRec.maxSingleBytes = curBytes;
        }
        bumpPeaks(catRec, entry.tagRec);
      }
    } finally {
      inProbe = false;
    }
  }

  function trackGpuResource(obj, category, bytes, label, usage, stack) {
    if (inProbe || !obj || typeof obj !== 'object') return;
    if (!(bytes > 0)) return;
    inProbe = true;
    try {
      const subThreshold = bytes < THRESHOLD;
      const tag = subThreshold
        ? (category === 'gpuBuffer' ? 'gpu:buffer:<sub-threshold>' : 'gpu:texture:<sub-threshold>')
        : normalizeOwnerTag(stack ?? vwMemLedgerProbeStack(), { category, label });
      const tagRec = getTag(tag, category);
      const catRec = categories[category];
      const id = ++nextId;
      gpuObjToId.set(obj, id);
      liveGpu.set(id, { id, category, tagRec, bytes, usage: Number(usage) || 0, subThreshold });
      catRec.liveBytes += bytes;
      catRec.cumulativeBytes += bytes;
      catRec.activeCount++;
      catRec.totalCount++;
      if (subThreshold) catRec.subThresholdBytes += bytes;
      tagRec.liveBytes += bytes;
      tagRec.cumulativeBytes += bytes;
      tagRec.activeCount++;
      tagRec.totalCount++;
      tagRec.usageMask |= (Number(usage) || 0);
      if (bytes > tagRec.maxSingleBytes) tagRec.maxSingleBytes = bytes;
      bumpPeaks(catRec, tagRec);
      weakFinalizer?.register(obj, id, obj);
    } finally {
      inProbe = false;
    }
  }

  function destroyGpuResource(obj) {
    if (inProbe || !obj || typeof obj !== 'object') return;
    const id = gpuObjToId.get(obj);
    if (!id) return;
    const e = liveGpu.get(id);
    if (!e) return;
    inProbe = true;
    try {
      liveGpu.delete(id);
      gpuObjToId.delete(obj);
      weakFinalizer?.unregister(obj);
      const catRec = categories[e.category];
      catRec.liveBytes = Math.max(0, catRec.liveBytes - e.bytes);
      catRec.activeCount = Math.max(0, catRec.activeCount - 1);
      if (e.subThreshold) catRec.subThresholdBytes = Math.max(0, catRec.subThresholdBytes - e.bytes);
      catRec.destroyedCount++;
      e.tagRec.liveBytes = Math.max(0, e.tagRec.liveBytes - e.bytes);
      e.tagRec.activeCount = Math.max(0, e.tagRec.activeCount - 1);
    } finally {
      inProbe = false;
    }
  }

  const OrigArrayBuffer = globalThis.ArrayBuffer;
  const OrigSharedArrayBuffer = typeof globalThis.SharedArrayBuffer === 'function' ? globalThis.SharedArrayBuffer : null;

  function extractTransferList(transferOrOpts) {
    if (Array.isArray(transferOrOpts)) return transferOrOpts;
    if (transferOrOpts && typeof transferOrOpts === 'object' && Array.isArray(transferOrOpts.transfer)) {
      return transferOrOpts.transfer;
    }
    return null;
  }

  function estimateClonedBytes(val, transferredSet, budget) {
    if (!val || budget.left <= 0) return 0;
    const t = typeof val;
    if (t === 'string') return val.length * 2;
    if (t !== 'object') return 0;
    if (budget.seen.has(val)) return 0;
    budget.seen.add(val);
    budget.left--;
    if (OrigSharedArrayBuffer && val instanceof OrigSharedArrayBuffer) return 0;
    if (val instanceof OrigArrayBuffer) {
      if (transferredSet.has(val) || budget.seenBuffers.has(val)) return 0;
      budget.seenBuffers.add(val);
      return val.byteLength || 0;
    }
    if (OrigArrayBuffer.isView(val)) {
      const buf = val.buffer;
      if (!buf || (OrigSharedArrayBuffer && buf instanceof OrigSharedArrayBuffer)) return 0;
      if (transferredSet.has(buf) || budget.seenBuffers.has(buf)) return 0;
      budget.seenBuffers.add(buf);
      return buf.byteLength || 0;
    }
    if (typeof Blob === 'function' && val instanceof Blob) {
      return val.size || 0;
    }
    let sum = 0;
    if (Array.isArray(val)) {
      const n = Math.min(val.length, 64);
      for (let i = 0; i < n && budget.left > 0; i++) sum += estimateClonedBytes(val[i], transferredSet, budget);
      return sum;
    }
    const keys = Object.keys(val);
    const n = Math.min(keys.length, 48);
    for (let i = 0; i < n && budget.left > 0; i++) {
      sum += estimateClonedBytes(val[keys[i]], transferredSet, budget);
    }
    return sum;
  }

  function prepareWorkerPostMessage(target, message, transferOrOpts) {
    if (inProbe) return null;
    inProbe = true;
    try {
      const transferList = extractTransferList(transferOrOpts);
      let transferBytes = 0;
      const transferredSet = new Set();
      const transferredBufs = [];
      if (transferList) {
        for (const item of transferList) {
          if (item && item instanceof OrigArrayBuffer) {
            if (!transferredSet.has(item)) {
              transferredSet.add(item);
              transferredBufs.push(item);
              transferBytes += Number(item.byteLength) || 0;
            }
          }
        }
      }
      const cloneBytes = estimateClonedBytes(message, transferredSet, {
        left: 256,
        seen: new Set(),
        seenBuffers: new Set(),
      });
      const totalMsgBytes = transferBytes + cloneBytes;
      if (totalMsgBytes >= THRESHOLD) {
        const workerName = workerNames.get(target) || '';
        const mode = transferBytes >= cloneBytes ? 'transfer' : 'clone';
        const tag = normalizeOwnerTag(vwMemLedgerProbeStack(), { category: 'workerTransfer', workerName, transferMode: mode });
        const tagRec = getTag(tag, 'workerTransfer');
        const catRec = categories.workerTransfer;
        catRec.cumulativeBytes += totalMsgBytes;
        catRec.transferBytes += transferBytes;
        catRec.cloneBytes += cloneBytes;
        catRec.totalCount++;
        if (totalMsgBytes > catRec.peakBytes) catRec.peakBytes = totalMsgBytes;
        tagRec.cumulativeBytes += totalMsgBytes;
        tagRec.totalCount++;
        if (totalMsgBytes > tagRec.peakBytes) tagRec.peakBytes = totalMsgBytes;
        if (totalMsgBytes > tagRec.maxSingleBytes) tagRec.maxSingleBytes = totalMsgBytes;
      }
      return transferredBufs;
    } finally {
      inProbe = false;
    }
  }

  // ── 1. ArrayBuffer, SharedArrayBuffer & TypedArray constructors ──
  const wrapCtor = (name, onConstruct) => {
    const Orig = globalThis[name];
    if (typeof Orig !== 'function') return;
    try {
      const observed = new Proxy(Orig, {
        construct(target, args, newTarget) {
          const val = Reflect.construct(target, args, newTarget === observed ? target : newTarget);
          try { onConstruct(val, args); } catch {}
          return val;
        },
      });
      globalThis[name] = observed;
      try { Object.defineProperty(Orig.prototype, 'constructor', { value: observed, writable: true, configurable: true }); } catch {}
    } catch {}
  };

  wrapCtor('ArrayBuffer', (val) => {
    if (val && val.byteLength >= THRESHOLD) trackWeakObject(val, val.byteLength, 'jsBacking', null, {});
  });
  if (OrigSharedArrayBuffer) {
    wrapCtor('SharedArrayBuffer', (val) => {
      if (val && val.byteLength >= THRESHOLD) trackWeakObject(val, val.byteLength, 'jsBacking', null, {});
    });
  }

  const TYPED_ARRAYS = [
    'Uint8Array', 'Uint8ClampedArray', 'Int8Array',
    'Uint16Array', 'Int16Array', 'Uint32Array', 'Int32Array',
    'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
  ];
  for (const name of TYPED_ARRAYS) {
    wrapCtor(name, (val, args) => {
      if (!val || !(val.byteLength >= THRESHOLD)) return;
      const first = args[0];
      if (first instanceof OrigArrayBuffer || (OrigSharedArrayBuffer && first instanceof OrigSharedArrayBuffer)) return;
      if (val.buffer && val.buffer.byteLength >= THRESHOLD) {
        trackWeakObject(val.buffer, val.buffer.byteLength, 'jsBacking', null, {});
      }
    });
  }

  // ArrayBuffer.prototype.slice
  if (typeof OrigArrayBuffer.prototype.slice === 'function') {
    const origSlice = OrigArrayBuffer.prototype.slice;
    OrigArrayBuffer.prototype.slice = function (...args) {
      const out = origSlice.apply(this, args);
      try {
        if (out && out.byteLength >= THRESHOLD) trackWeakObject(out, out.byteLength, 'jsBacking', null, {});
      } catch {}
      return out;
    };
  }
  // ArrayBuffer.prototype.transfer / transferToFixedLength: release source BEFORE tracking destination so peaks never double-count.
  for (const method of ['transfer', 'transferToFixedLength']) {
    const orig = OrigArrayBuffer.prototype[method];
    if (typeof orig === 'function') {
      OrigArrayBuffer.prototype[method] = function (...args) {
        const out = orig.apply(this, args);
        try {
          releaseWeakObject(this);
          if (out && out.byteLength >= THRESHOLD) trackWeakObject(out, out.byteLength, 'jsBacking', null, {});
        } catch {}
        return out;
      };
    }
  }
  if (OrigSharedArrayBuffer && typeof OrigSharedArrayBuffer.prototype.slice === 'function') {
    const origSabSlice = OrigSharedArrayBuffer.prototype.slice;
    OrigSharedArrayBuffer.prototype.slice = function (...args) {
      const out = origSabSlice.apply(this, args);
      try {
        if (out && out.byteLength >= THRESHOLD) trackWeakObject(out, out.byteLength, 'jsBacking', null, {});
      } catch {}
      return out;
    };
  }

  // structuredClone with transfer list: release detached buffers immediately after native clone succeeds.
  if (typeof globalThis.structuredClone === 'function') {
    const origClone = globalThis.structuredClone;
    globalThis.structuredClone = function (value, options) {
      const transferList = extractTransferList(options);
      const out = origClone.apply(this, arguments);
      try {
        if (transferList && transferList.length) releaseTransferList(transferList);
      } catch {}
      return out;
    };
  }

  // ── 2. Blob & Response.prototype.arrayBuffer / blob ──
  wrapCtor('Blob', (val) => {
    if (val && val.size >= THRESHOLD) trackWeakObject(val, val.size, 'blob', null, {});
  });

  if (typeof globalThis.Blob === 'function' && typeof Blob.prototype.arrayBuffer === 'function') {
    const origBlobAb = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function () {
      const callStack = vwMemLedgerProbeStack();
      return origBlobAb.call(this).then((buf) => {
        try {
          if (buf && buf.byteLength >= THRESHOLD) trackWeakObject(buf, buf.byteLength, 'jsBacking', callStack, {});
        } catch {}
        return buf;
      });
    };
  }

  if (typeof globalThis.Response === 'function') {
    if (typeof Response.prototype.arrayBuffer === 'function') {
      const origResAb = Response.prototype.arrayBuffer;
      Response.prototype.arrayBuffer = function () {
        const callStack = vwMemLedgerProbeStack();
        const url = typeof this?.url === 'string' ? this.url : '';
        return origResAb.call(this).then((buf) => {
          try {
            if (buf && buf.byteLength >= THRESHOLD) trackWeakObject(buf, buf.byteLength, 'jsBacking', callStack, { url });
          } catch {}
          return buf;
        });
      };
    }
    if (typeof Response.prototype.blob === 'function') {
      const origResBlob = Response.prototype.blob;
      Response.prototype.blob = function () {
        const callStack = vwMemLedgerProbeStack();
        const url = typeof this?.url === 'string' ? this.url : '';
        return origResBlob.call(this).then((b) => {
          try {
            if (b && b.size >= THRESHOLD) trackWeakObject(b, b.size, 'blob', callStack, { url });
          } catch {}
          return b;
        });
      };
    }
  }

  // ── 3. Worker & MessagePort postMessage ──
  if (typeof globalThis.Worker === 'function') {
    const origPost = Worker.prototype.postMessage;
    if (typeof origPost === 'function') {
      Worker.prototype.postMessage = function (message, transferOrOpts) {
        let transferredBufs = null;
        try { transferredBufs = prepareWorkerPostMessage(this, message, transferOrOpts); } catch {}
        const ret = origPost.apply(this, arguments);
        try { if (transferredBufs && transferredBufs.length) releaseTransferList(transferredBufs); } catch {}
        return ret;
      };
    }
    wrapCtor('Worker', (w, args) => {
      const rawUrl = args && args[0] !== undefined ? String(args[0]) : '';
      const name = sanitizePathSegment(rawUrl).split('/').pop() || 'worker';
      workerNames.set(w, name);
      try {
        w.addEventListener('message', (ev) => {
          const data = ev?.data;
          if (!data || typeof data !== 'object') return;
          if (data instanceof OrigArrayBuffer || OrigArrayBuffer.isView(data)) {
            const b = OrigArrayBuffer.isView(data) ? data.buffer : data;
            if (b && b.byteLength >= THRESHOLD) trackWeakObject(b, b.byteLength, 'jsBacking', '', { workerName: name });
            return;
          }
          const keys = Object.keys(data);
          for (let i = 0; i < keys.length && i < 32; i++) {
            const v = data[keys[i]];
            if (v && (v instanceof OrigArrayBuffer || OrigArrayBuffer.isView(v))) {
              const b = OrigArrayBuffer.isView(v) ? v.buffer : v;
              if (b && b.byteLength >= THRESHOLD) trackWeakObject(b, b.byteLength, 'jsBacking', '', { workerName: name + '.' + keys[i] });
            }
          }
        });
      } catch {}
    });
  }
  if (typeof globalThis.MessagePort === 'function' && typeof MessagePort.prototype.postMessage === 'function') {
    const origPortPost = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (message, transferOrOpts) {
      let transferredBufs = null;
      try { transferredBufs = prepareWorkerPostMessage(this, message, transferOrOpts); } catch {}
      const ret = origPortPost.apply(this, arguments);
      try { if (transferredBufs && transferredBufs.length) releaseTransferList(transferredBufs); } catch {}
      return ret;
    };
  }

  // ── 4. WebAssembly.Memory (initial + .grow + module-exported memories) ──
  if (globalThis.WebAssembly) {
    const W = globalThis.WebAssembly;
    const OrigMemory = W.Memory;
    if (typeof OrigMemory === 'function') {
      const origGrow = OrigMemory.prototype.grow;
      if (typeof origGrow === 'function') {
        OrigMemory.prototype.grow = function (delta) {
          const res = origGrow.apply(this, arguments);
          try { refreshWasmMemory(this, (Number(delta) || 0) * 65536); } catch {}
          return res;
        };
      }
      try {
        const obsMem = new Proxy(OrigMemory, {
          construct(target, args, newTarget) {
            const mem = Reflect.construct(target, args, newTarget === obsMem ? target : newTarget);
            try { trackWasmMemory(mem, vwMemLedgerProbeStack(), 'linear'); } catch {}
            return mem;
          },
        });
        W.Memory = obsMem;
        try { Object.defineProperty(OrigMemory.prototype, 'constructor', { value: obsMem, writable: true, configurable: true }); } catch {}
      } catch {}
    }

    const inspectExports = (inst, callStack) => {
      if (!inst || !inst.exports) return;
      for (const val of Object.values(inst.exports)) {
        if (val && OrigMemory && val instanceof OrigMemory) {
          trackWasmMemory(val, callStack, 'linear');
        }
      }
    };

    const OrigInstance = W.Instance;
    if (typeof OrigInstance === 'function') {
      try {
        const obsInst = new Proxy(OrigInstance, {
          construct(target, args, newTarget) {
            const callStack = vwMemLedgerProbeStack();
            const inst = Reflect.construct(target, args, newTarget === obsInst ? target : newTarget);
            try { inspectExports(inst, callStack); } catch {}
            return inst;
          },
        });
        W.Instance = obsInst;
        try { Object.defineProperty(OrigInstance.prototype, 'constructor', { value: obsInst, writable: true, configurable: true }); } catch {}
      } catch {}
    }
    if (typeof W.instantiate === 'function') {
      const origInst = W.instantiate;
      W.instantiate = function (...args) {
        const callStack = vwMemLedgerProbeStack();
        return origInst.apply(this, args).then((r) => {
          try { inspectExports(r && r.instance ? r.instance : r, callStack); } catch {}
          return r;
        });
      };
    }
    if (typeof W.instantiateStreaming === 'function') {
      const origStream = W.instantiateStreaming;
      W.instantiateStreaming = function (...args) {
        const callStack = vwMemLedgerProbeStack();
        return origStream.apply(this, args).then((r) => {
          try { inspectExports(r && r.instance ? r.instance : r, callStack); } catch {}
          return r;
        });
      };
    }
  }

  // ── 5. WebGPU GPUBuffer & GPUTexture (exact VRAM including sub-threshold bucket, usage, destroy reclamation) ──
  if (typeof globalThis.GPUDevice === 'function') {
    const P = GPUDevice.prototype;
    const origBuf = P.createBuffer;
    const origTex = P.createTexture;
    if (typeof origBuf === 'function') {
      P.createBuffer = function (desc) {
        const buf = origBuf.call(this, desc);
        try {
          const size = Number(desc?.size) || 0;
          if (size > 0) {
            trackGpuResource(buf, 'gpuBuffer', size, desc?.label || '', desc?.usage || 0, null);
          }
        } catch {}
        return buf;
      };
    }
    if (typeof origTex === 'function') {
      P.createTexture = function (desc) {
        const tex = origTex.call(this, desc);
        try {
          const bytes = estimateTextureBytes(desc);
          if (bytes > 0) {
            const s = desc?.size;
            const dims = Array.isArray(s)
              ? s.join('x')
              : (s ? [s.width ?? 1, s.height ?? 1, s.depthOrArrayLayers ?? 1].join('x') : '1x1');
            const fallbackLabel = desc?.label || ((desc?.format || 'tex') + '_' + dims);
            trackGpuResource(tex, 'gpuTexture', bytes, fallbackLabel, desc?.usage || 0, null);
          }
        } catch {}
        return tex;
      };
    }
    if (typeof globalThis.GPUBuffer === 'function' && typeof GPUBuffer.prototype.destroy === 'function') {
      const origDestroyBuf = GPUBuffer.prototype.destroy;
      GPUBuffer.prototype.destroy = function () {
        try { destroyGpuResource(this); } catch {}
        return origDestroyBuf.call(this);
      };
    }
    if (typeof globalThis.GPUTexture === 'function' && typeof GPUTexture.prototype.destroy === 'function') {
      const origDestroyTex = GPUTexture.prototype.destroy;
      GPUTexture.prototype.destroy = function () {
        try { destroyGpuResource(this); } catch {}
        return origDestroyTex.call(this);
      };
    }
  }

  function sweepWeakEntries() {
    if (inProbe) return;
    inProbe = true;
    try {
      for (const [id, entry] of liveWeak) {
        const obj = entry.ref.deref();
        if (!obj) {
          releaseWeakEntry(id);
          continue;
        }
        if (entry.kind === 'jsBacking') {
          if ((obj.byteLength || 0) === 0) {
            weakObjToId.delete(obj);
            try { weakFinalizer?.unregister(obj); } catch {}
            releaseWeakEntry(id);
          }
        } else if (entry.kind === 'wasm') {
          const buf = obj.buffer;
          if (buf && typeof buf === 'object') wasmBackingBuffers.add(buf);
          const curBytes = buf ? Number(buf.byteLength) || 0 : 0;
          if (curBytes !== entry.bytes) {
            const delta = curBytes - entry.bytes;
            entry.bytes = curBytes;
            const catRec = categories.wasm;
            catRec.liveBytes = Math.max(0, catRec.liveBytes + delta);
            entry.tagRec.liveBytes = Math.max(0, entry.tagRec.liveBytes + delta);
            if (delta > 0) {
              catRec.cumulativeBytes += delta;
              entry.tagRec.cumulativeBytes += delta;
              if (curBytes > entry.tagRec.maxSingleBytes) entry.tagRec.maxSingleBytes = curBytes;
            }
            bumpPeaks(catRec, entry.tagRec);
          }
        }
      }
    } finally {
      inProbe = false;
    }
  }

  function snapshot() {
    sweepWeakEntries();
    const tags = [];
    for (const r of tagMap.values()) {
      tags.push({
        tag: r.tag,
        category: r.category,
        liveBytes: r.liveBytes,
        cumulativeBytes: r.cumulativeBytes,
        peakBytes: r.peakBytes,
        activeCount: r.activeCount,
        totalCount: r.totalCount,
        maxSingleBytes: r.maxSingleBytes,
        ...(r.usageMask ? { usageMask: r.usageMask } : {}),
      });
    }
    tags.sort((a, b) => (b.liveBytes - a.liveBytes) || (b.peakBytes - a.peakBytes) || (b.cumulativeBytes - a.cumulativeBytes));
    const canvasBytes = currentCanvasBytes();
    const totalLiveBytes =
      categories.jsBacking.liveBytes +
      categories.wasm.liveBytes +
      categories.gpuBuffer.liveBytes +
      categories.gpuTexture.liveBytes +
      canvasBytes;
    if (totalLiveBytes > totalPeakBytes) totalPeakBytes = totalLiveBytes;
    const totalCumulativeBytes =
      categories.jsBacking.cumulativeBytes +
      categories.blob.cumulativeBytes +
      categories.workerTransfer.cumulativeBytes +
      categories.wasm.cumulativeBytes +
      categories.gpuBuffer.cumulativeBytes +
      categories.gpuTexture.cumulativeBytes;

    return {
      tMs: typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now(),
      ts: Date.now(),
      thresholdBytes: THRESHOLD,
      canvasBytes,
      blobLiveBytes: categories.blob.liveBytes,
      totalLiveBytes,
      totalCumulativeBytes,
      totalPeakBytes,
      categories: {
        jsBacking: { ...categories.jsBacking },
        blob: { ...categories.blob },
        workerTransfer: { ...categories.workerTransfer },
        wasm: { ...categories.wasm },
        gpuBuffer: { ...categories.gpuBuffer },
        gpuTexture: { ...categories.gpuTexture },
      },
      tags,
      droppedGpu: {
        count: categories.gpuBuffer.droppedCount + categories.gpuTexture.droppedCount,
        bytes: categories.gpuBuffer.droppedBytes + categories.gpuTexture.droppedBytes,
      },
    };
  }

  globalThis.__vwMemLedger = {
    thresholdBytes: THRESHOLD,
    snapshot,
    top(n = 20) {
      return snapshot().tags.slice(0, n);
    },
  };
})();`
}

// ── Pure Node Analysis Functions ────────────────────────────────────────────────────────────────────────────

const round2 = (n) => Math.round(n * 100) / 100
const toMiB = (bytes) => round2((Number(bytes) || 0) / MB)

function finiteTotalBytesOrNull(s) {
  if (!s || typeof s !== 'object') return null
  if (typeof s.totalBytes === 'number' && Number.isFinite(s.totalBytes)) return s.totalBytes
  if (typeof s.ledger?.totalLiveBytes === 'number' && Number.isFinite(s.ledger.totalLiveBytes)) return s.ledger.totalLiveBytes
  if (typeof s.totalLiveBytes === 'number' && Number.isFinite(s.totalLiveBytes)) return s.totalLiveBytes
  return null
}

function extractValidatedSamples(timeline) {
  if (!timeline || (typeof timeline !== 'object')) {
    throw new Error('invalid timeline: expected a sample array or an object with a non-empty "samples" array')
  }
  const samples = Array.isArray(timeline)
    ? timeline
    : (Array.isArray(timeline.samples) ? timeline.samples : null)
  if (!samples) {
    throw new Error('invalid timeline: missing "samples" array')
  }
  if (!samples.length) {
    throw new Error('invalid timeline: "samples" array is empty (no data to analyze)')
  }
  const hasFinite = samples.some((s) => finiteTotalBytesOrNull(s) !== null)
  if (!hasFinite) {
    throw new Error('invalid timeline: no sample contains a finite memory total ("totalBytes" or "ledger.totalLiveBytes")')
  }
  return samples
}

function sampleTotalBytes(s) {
  return finiteTotalBytesOrNull(s) ?? 0
}

function sampleTimeS(s, idx) {
  if (typeof s?.tS === 'number' && Number.isFinite(s.tS)) return s.tS
  if (typeof s?.t === 'number' && Number.isFinite(s.t)) return s.t
  if (typeof s?.ledger?.tMs === 'number' && Number.isFinite(s.ledger.tMs)) return s.ledger.tMs / 1000
  return idx
}

function sampleLedger(s) {
  return s?.ledger && typeof s.ledger === 'object' ? s.ledger : s
}

function tagMapOfSample(s) {
  const led = sampleLedger(s)
  const map = new Map()
  for (const t of led?.tags ?? []) {
    if (!t || !t.tag) continue
    const prev = map.get(t.tag)
    if (!prev) {
      map.set(t.tag, {
        tag: t.tag,
        category: t.category || 'unknown',
        liveBytes: Number(t.liveBytes) || 0,
        cumulativeBytes: Number(t.cumulativeBytes) || 0,
        peakBytes: Number(t.peakBytes) || 0,
        activeCount: Number(t.activeCount) || 0,
      })
    } else {
      prev.liveBytes += Number(t.liveBytes) || 0
      prev.cumulativeBytes += Number(t.cumulativeBytes) || 0
      prev.peakBytes += Number(t.peakBytes) || 0
      prev.activeCount += Number(t.activeCount) || 0
    }
  }
  return map
}

/**
 * Given a timeline of 1 Hz samples, locates the global peak total MiB and the following trough MiB,
 * then attributes the transient drop (`peakBytes - troughBytes`) to exact owner tags plus an
 * explicit `unattributed` residual equal to `dropBytes` minus the net change across all tags.
 */
export function computePeakDropAttribution(timeline, { topN = 20 } = {}) {
  const samples = extractValidatedSamples(timeline)

  let peakIdx = 0
  let peakVal = sampleTotalBytes(samples[0])
  for (let i = 1; i < samples.length; i++) {
    const v = sampleTotalBytes(samples[i])
    if (v > peakVal) {
      peakVal = v
      peakIdx = i
    }
  }

  let troughIdx = peakIdx
  let troughVal = peakVal
  for (let i = peakIdx + 1; i < samples.length; i++) {
    const v = sampleTotalBytes(samples[i])
    if (v < troughVal) {
      troughVal = v
      troughIdx = i
    }
  }

  const perSampleMaps = samples.map(tagMapOfSample)
  const times = samples.map((s, i) => sampleTimeS(s, i))
  const peakMap = perSampleMaps[peakIdx]
  const troughMap = perSampleMaps[troughIdx]
  const lastMap = perSampleMaps.at(-1)

  const allTags = new Set()
  for (const m of perSampleMaps) for (const k of m.keys()) allTags.add(k)

  // Compute net change across ALL tags (excluding blob/workerTransfer which are excluded from totalBytes)
  // so `unattributedBytes = dropBytes - netTotalTagDelta`.
  let netTagDeltaBytes = 0
  const attributions = []
  for (const tag of allTags) {
    const atPeak = peakMap.get(tag)
    const atTrough = troughMap.get(tag)
    const atLast = lastMap.get(tag)
    const category = atPeak?.category || atTrough?.category || atLast?.category || 'unknown'
    const peakBytes = atPeak?.liveBytes ?? 0
    const troughBytes = atTrough?.liveBytes ?? 0
    const deltaBytes = peakBytes - troughBytes

    if (category !== 'blob' && category !== 'workerTransfer') {
      netTagDeltaBytes += deltaBytes
    }
    if (deltaBytes <= 0) continue

    const halfThreshold = troughBytes + deltaBytes * 0.5
    let retentionDurationS = 0
    for (let i = 0; i < samples.length; i++) {
      const live = perSampleMaps[i].get(tag)?.liveBytes ?? 0
      if (live >= halfThreshold) {
        const dt = i + 1 < samples.length
          ? Math.max(0, times[i + 1] - times[i])
          : (i > 0 ? Math.max(0, times[i] - times[i - 1]) : 1)
        retentionDurationS += dt
      }
    }

    let maxCumulative = atLast?.cumulativeBytes ?? 0
    for (const m of perSampleMaps) {
      const rec = m.get(tag)
      if (rec && rec.cumulativeBytes > maxCumulative) maxCumulative = rec.cumulativeBytes
    }

    attributions.push({
      tag,
      category,
      peakBytes,
      troughBytes,
      transientBytes: deltaBytes,
      peakMiB: toMiB(peakBytes),
      troughMiB: toMiB(troughBytes),
      transientMiB: toMiB(deltaBytes),
      retentionDurationS: round2(retentionDurationS),
      cumulativeAllocBytes: maxCumulative,
      cumulativeAllocMiB: toMiB(maxCumulative),
    })
  }

  const dropBytes = Math.max(0, peakVal - troughVal)
  const unattributedBytes = dropBytes - netTagDeltaBytes
  const unattributedMiB = toMiB(unattributedBytes)

  attributions.sort((a, b) => (b.transientBytes - a.transientBytes) || (b.peakBytes - a.peakBytes))
  const topAttributions = attributions.slice(0, topN)
  if (dropBytes > 0 && Math.abs(unattributedBytes) >= 0.05 * MB) {
    topAttributions.push({
      tag: 'unattributed',
      category: 'unattributed',
      peakBytes: Math.max(0, unattributedBytes),
      troughBytes: 0,
      transientBytes: unattributedBytes,
      peakMiB: toMiB(Math.max(0, unattributedBytes)),
      troughMiB: 0,
      transientMiB: unattributedMiB,
      retentionDurationS: 0,
      cumulativeAllocBytes: 0,
      cumulativeAllocMiB: 0,
    })
  }

  return {
    peak: {
      index: peakIdx,
      tS: round2(times[peakIdx]),
      totalBytes: peakVal,
      totalMiB: toMiB(peakVal),
    },
    trough: {
      index: troughIdx,
      tS: round2(times[troughIdx]),
      totalBytes: troughVal,
      totalMiB: toMiB(troughVal),
    },
    dropBytes,
    dropMiB: toMiB(dropBytes),
    unattributedBytes,
    unattributedMiB,
    attributions: topAttributions,
  }
}

/**
 * Selects a single-phase fitting window and drops warm-up samples so boot ramps and phase
 * transitions do not masquerade as steady-state leaks.
 */
function selectLeakFitWindow(samples, times, perSampleMaps) {
  // Group indices by contiguous phase.
  const runs = []
  for (let i = 0; i < samples.length; i++) {
    const phase = samples[i]?.phase ?? 'all'
    const last = runs.at(-1)
    if (last && last.phase === phase) last.indices.push(i)
    else runs.push({ phase, indices: [i] })
  }
  // Prefer 'active' (steady gameplay), then 'recovery', then longest non-boot run, then longest overall.
  let chosen = runs.find((r) => r.phase === 'active' && r.indices.length >= 4)
    ?? runs.find((r) => r.phase === 'recovery' && r.indices.length >= 4)
    ?? runs.filter((r) => r.phase !== 'boot').sort((a, b) => b.indices.length - a.indices.length)[0]
    ?? runs.sort((a, b) => b.indices.length - a.indices.length)[0]

  if (!chosen || chosen.indices.length < 3) {
    return { phase: chosen?.phase ?? 'none', indices: [], warmupDropped: 0 }
  }
  const warmupDropped = chosen.indices.length >= 6 ? Math.max(1, Math.floor(chosen.indices.length * 0.2)) : 0
  return {
    phase: chosen.phase,
    indices: chosen.indices.slice(warmupDropped),
    warmupDropped,
  }
}

/**
 * Full timeline summary:
 * - Peak total MiB & timestamp, following trough MiB & timestamp, in-page high-water mark,
 *   and peak-vs-trough transient drop attribution (including explicit `unattributed` residual)
 * - Steady-state leak detection within a single phase after warm-up drop, distinguishing true
 *   monotonic leaks from one-off step growth
 * - Top owner tags by peak and final live MiB, per-category summary, plus separate Blob & Canvas summaries
 * - Transparent dual budget verdict (`1640 MiB` campaign target + `1200 MiB` phone-memory budget + `2048 MiB` iOS jetsam limit)
 */
export function summarizeTimeline(timeline, options = {}) {
  const samples = extractValidatedSamples(timeline)
  const meta = !Array.isArray(timeline) && timeline?.meta && typeof timeline.meta === 'object' ? timeline.meta : {}
  const incompleteTotals = Boolean(meta.incompleteTotals || samples.some((s) => s?.incomplete))

  const campaignTargetMiB = Number(options.campaignTargetMiB ?? CAMPAIGN_TARGET_MIB)
  const phoneBudgetMiB = Number(options.phoneBudgetMiB ?? PHONE_BUDGET_MIB)
  const iosHardLimitMiB = Number(options.iosHardLimitMiB ?? IOS_HARD_LIMIT_MIB)
  const minLeakSlopeMiBPerMin = Number(options.minLeakSlopeMiBPerMin ?? 0.5)
  const topN = Number(options.topN ?? 20)

  const drop = computePeakDropAttribution(samples, { topN })
  const times = samples.map((s, i) => sampleTimeS(s, i))
  const durationS = Math.max(0, times.at(-1) - times[0])
  const perSampleMaps = samples.map(tagMapOfSample)

  let inPagePeakBytes = 0
  let canvasPeakBytes = 0
  let blobPeakBytes = 0
  let blobEndBytes = 0
  for (let i = 0; i < samples.length; i++) {
    const led = sampleLedger(samples[i])
    const ip = Number(led?.totalPeakBytes) || 0
    if (ip > inPagePeakBytes) inPagePeakBytes = ip
    const cb = Number(led?.canvasBytes) || 0
    if (cb > canvasPeakBytes) canvasPeakBytes = cb
    const bb = Number(led?.blobLiveBytes ?? led?.categories?.blob?.liveBytes) || 0
    if (bb > blobPeakBytes) blobPeakBytes = bb
    if (i === samples.length - 1) blobEndBytes = bb
  }

  const allTags = new Map()
  for (let i = 0; i < perSampleMaps.length; i++) {
    for (const rec of perSampleMaps[i].values()) {
      let agg = allTags.get(rec.tag)
      if (!agg) {
        agg = {
          tag: rec.tag,
          category: rec.category,
          maxLive: 0,
          maxPeak: 0,
          maxCumulative: 0,
          lastLive: 0,
          lastActive: 0,
        }
        allTags.set(rec.tag, agg)
      }
      if (rec.liveBytes > agg.maxLive) agg.maxLive = rec.liveBytes
      if (rec.peakBytes > agg.maxPeak) agg.maxPeak = rec.peakBytes
      if (rec.cumulativeBytes > agg.maxCumulative) agg.maxCumulative = rec.cumulativeBytes
      if (i === perSampleMaps.length - 1) {
        agg.lastLive = rec.liveBytes
        agg.lastActive = rec.activeCount
      }
    }
  }

  // Steady-state leak regression within a single phase after warm-up drop.
  const fitWindow = selectLeakFitWindow(samples, times, perSampleMaps)
  const steadyStateLeaks = []
  const stepGrowthTags = []
  if (fitWindow.indices.length >= 3) {
    const wTimes = fitWindow.indices.map((i) => times[i])
    const wDurationS = wTimes.at(-1) - wTimes[0]
    if (wDurationS > 0) {
      const xsMin = wTimes.map((t) => (t - wTimes[0]) / 60)
      const meanX = xsMin.reduce((a, b) => a + b, 0) / xsMin.length
      let varX = 0
      for (const x of xsMin) varX += (x - meanX) ** 2

      if (varX > 1e-9) {
        for (const [tag, metaRec] of allTags) {
          const ysMiB = fitWindow.indices.map((i) => (perSampleMaps[i].get(tag)?.liveBytes ?? 0) / MB)
          const startMiB = ysMiB[0]
          const endMiB = ysMiB.at(-1)
          const deltaMiB = endMiB - startMiB
          if (deltaMiB <= 0.05) continue

          const meanY = ysMiB.reduce((a, b) => a + b, 0) / ysMiB.length
          let cov = 0
          let varY = 0
          let nonDecreasingSteps = 0
          let positiveSteps = 0
          let maxPosStep = 0
          for (let i = 0; i < ysMiB.length; i++) {
            const dx = xsMin[i] - meanX
            const dy = ysMiB[i] - meanY
            cov += dx * dy
            varY += dy * dy
            if (i > 0) {
              const step = ysMiB[i] - ysMiB[i - 1]
              if (step >= -1e-6) nonDecreasingSteps++
              if (step > 1e-6) {
                positiveSteps++
                if (step > maxPosStep) maxPosStep = step
              }
            }
          }
          const slopeMiBPerMin = cov / varX
          const r2 = varY > 1e-12 ? (cov * cov) / (varX * varY) : 0
          const monotonicRatio = ysMiB.length > 1 ? nonDecreasingSteps / (ysMiB.length - 1) : 0
          const maxSingleStepShare = maxPosStep / Math.max(1e-9, deltaMiB)
          const minPosSteps = ysMiB.length >= 5 ? 3 : 2
          const isStepGrowth = positiveSteps <= 2 && maxSingleStepShare >= 0.75
          const monotonic = !isStepGrowth && slopeMiBPerMin >= minLeakSlopeMiBPerMin && monotonicRatio >= 0.8 && positiveSteps >= minPosSteps && r2 >= 0.6

          if (slopeMiBPerMin >= minLeakSlopeMiBPerMin) {
            const row = {
              tag,
              category: metaRec.category,
              phase: fitWindow.phase,
              startMiB: round2(startMiB),
              endMiB: round2(endMiB),
              deltaMiB: round2(deltaMiB),
              slopeMiBPerMin: round2(slopeMiBPerMin),
              r2: Math.round(r2 * 1000) / 1000,
              monotonicRatio: round2(monotonicRatio),
              positiveSteps,
              maxSingleStepShare: round2(maxSingleStepShare),
              growthKind: monotonic ? 'monotonic' : (isStepGrowth ? 'step' : 'noisy'),
              monotonic,
            }
            if (isStepGrowth) stepGrowthTags.push(row)
            else steadyStateLeaks.push(row)
          }
        }
        steadyStateLeaks.sort((a, b) => (Number(b.monotonic) - Number(a.monotonic)) || (b.slopeMiBPerMin - a.slopeMiBPerMin))
        stepGrowthTags.sort((a, b) => b.deltaMiB - a.deltaMiB)
      }
    }
  }

  const topTagsByPeak = [...allTags.values()]
    .sort((a, b) => (Math.max(b.maxLive, b.maxPeak) - Math.max(a.maxLive, a.maxPeak)) || (b.maxCumulative - a.maxCumulative))
    .slice(0, topN)
    .map((r) => ({
      tag: r.tag,
      category: r.category,
      peakMiB: toMiB(Math.max(r.maxLive, r.maxPeak)),
      liveMiB: toMiB(r.lastLive),
      cumulativeMiB: toMiB(r.maxCumulative),
      activeCount: r.lastActive,
    }))

  const topTagsByLive = [...allTags.values()]
    .sort((a, b) => (b.lastLive - a.lastLive) || (b.maxLive - a.maxLive))
    .slice(0, topN)
    .map((r) => ({
      tag: r.tag,
      category: r.category,
      liveMiB: toMiB(r.lastLive),
      peakMiB: toMiB(Math.max(r.maxLive, r.maxPeak)),
      cumulativeMiB: toMiB(r.maxCumulative),
      activeCount: r.lastActive,
    }))

  const categoriesSummary = {}
  for (const cat of CATEGORIES) {
    let startB = 0, peakB = 0, troughB = 0, endB = 0, cumB = 0
    for (let i = 0; i < samples.length; i++) {
      const c = sampleLedger(samples[i])?.categories?.[cat]
      const live = Number(c?.liveBytes) || 0
      const peak = Math.max(live, Number(c?.peakBytes) || 0)
      const cum = Number(c?.cumulativeBytes) || 0
      if (i === 0) startB = live
      if (i === drop.trough.index) troughB = live
      if (i === samples.length - 1) endB = live
      if (peak > peakB) peakB = peak
      if (cum > cumB) cumB = cum
    }
    categoriesSummary[cat] = {
      startMiB: toMiB(startB),
      peakMiB: toMiB(peakB),
      troughMiB: toMiB(troughB),
      endMiB: toMiB(endB),
      cumulativeMiB: toMiB(cumB),
    }
  }

  const peakMiB = drop.peak.totalMiB
  const makeVerdict = (limitMiB) => ({
    limitMiB,
    peakMiB,
    headroomMiB: round2(limitMiB - peakMiB),
    pass: incompleteTotals ? null : peakMiB <= limitMiB,
    ...(incompleteTotals ? { incomplete: true } : {}),
  })
  const budget = {
    incompleteTotals,
    campaignTarget: makeVerdict(campaignTargetMiB),
    phoneBudget: makeVerdict(phoneBudgetMiB),
    iosHardLimit: makeVerdict(iosHardLimitMiB),
  }

  return {
    sampleCount: samples.length,
    durationS: round2(durationS),
    peak: drop.peak,
    trough: drop.trough,
    inPagePeakBytes,
    inPagePeakMiB: toMiB(inPagePeakBytes),
    canvasPeakMiB: toMiB(canvasPeakBytes),
    blobSeparate: {
      peakMiB: toMiB(blobPeakBytes),
      endMiB: toMiB(blobEndBytes),
    },
    dropBytes: drop.dropBytes,
    dropMiB: drop.dropMiB,
    unattributedDropBytes: drop.unattributedBytes,
    unattributedDropMiB: drop.unattributedMiB,
    transientAttribution: drop.attributions,
    leakFitWindow: {
      phase: fitWindow.phase,
      sampleCount: fitWindow.indices.length,
      warmupDropped: fitWindow.warmupDropped,
    },
    steadyStateLeaks: steadyStateLeaks.slice(0, topN),
    stepGrowthTags: stepGrowthTags.slice(0, topN),
    topTagsByPeak,
    topTagsByLive,
    categories: categoriesSummary,
    budget,
  }
}
