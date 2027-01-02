// Automated regression suite for #3286 (initial character preloading before control handoff)
// and PR #3257 Round-5 follow-ups (roster-only rebindGpu, mid-rebind pick fallback, desktop pack fetch timeout).
//
// Proves without Chrome or a GPU:
//   1. BootGate holds initial loading until player + pinned animated backup + nearby spawn pedestrians are ready.
//   2. Stalled city `afterNearPaint` does NOT block initial character preloading.
//   3. Stalled/hung player fetch aborts within bounded timeout, falls back cleanly to pinned animated backup (`style-c`),
//      never hangs the loader, draws 0 voxel boxes, and recovers desired `player-one` via background retry.
//   4. Stalled/hung manifest fetch aborts within bounded timeout, falls back cleanly to `FALLBACK_RESIDENT_ROSTER`,
//      renders nearby pedestrians skinned on frame 1, and upgrades via background retry once online.
//   5. Remaining residents stream lazily on phone without blowing `PHONE_MAX_CHAR_MODELS = 8` / `35 MB` character VRAM
//      while keeping both player and pinned animated backup (`style-c`) resident (never LRU-evicted).
//   6. Roster-only `rebindGpu()` (no `setNpcDefault`/`setNpc` overrides) keeps pedestrians skinned on the replacement GPU.
//   7. Mid-rebind `use(B)` failing OR hanging keeps the previously worn animated body visible while `B` retries/loads.
//   8. Desktop `.chr` fetches carry a bounded abort timeout so a single hung fetch cannot block `loading.size === 0`.
//
// Run: node games/voxels-world/test/initial-character-preload.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mock } from 'node:test'

// Install phone-like browser/WebGPU globals before importing page modules.
Object.defineProperty(globalThis, 'navigator', {
  value: { maxTouchPoints: 5, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', hardwareConcurrency: 4, deviceMemory: 4 },
  configurable: true,
})
;(globalThis as unknown as { screen: { width: number; height: number } }).screen = { width: 440, height: 796 }
;(globalThis as unknown as { location: { search: string; href: string } }).location = { search: '?tier=phone&bay=1', href: 'http://localhost/?tier=phone&bay=1' }
;(globalThis as unknown as Record<string, unknown>).GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
;(globalThis as unknown as Record<string, unknown>).GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
;(globalThis as unknown as Record<string, unknown>).GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
;(globalThis as unknown as Record<string, unknown>).GPUMapMode = { READ: 1, WRITE: 2 }
;(globalThis as unknown as Record<string, unknown>).GPUColorWrite = { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 }

const {
  PHONE_MAX_CHAR_MODELS,
  PHONE_MAX_CHAR_TEX,
  createCharacterRenderer,
} = await import('../../../kits/characters/characters.ts')
const { createAvatarController } = await import('../../../kits/characters/avatar-ctrl.ts')
const {
  INITIAL_NEARBY_PED_SKINS_PHONE,
  collectPeopleFromProviders,
  selectNearbyPedestrianSkins,
} = await import('../../../kits/characters/initial-preload.ts')
const { people } = await import('../../../engine/page/people.ts')
const { setBudgetTier } = await import('../../../engine/page/bay.ts')
const { createBootGate } = await import('../places/sf/main/boot-gate.ts')

let passed = 0
let failed = 0
const check = (ok: boolean, msg: string) => {
  if (ok) {
    console.log(`  ok   ${msg}`)
    passed++
  } else {
    console.error(`  FAIL ${msg}`)
    failed++
  }
}

const MB = 1048576
const charDir = new URL('../../../engine/sf/characters/', import.meta.url).pathname
const manifestJson = JSON.parse(readFileSync(join(charDir, 'manifest.json'), 'utf8'))

function createTrackingDevice() {
  const liveBuffers = new Set<{ size: number; destroyed: boolean }>()
  const liveTextures = new Set<{ bytes: number; width: number; height: number; destroyed: boolean }>()
  let liveBufferBytes = 0
  let liveTextureBytes = 0
  let peakGpuBytes = 0
  let maxCharTexSide = 0

  const mipBytes = (w: number, h: number, mips: number, bpp = 4) => {
    let sum = 0
    for (let i = 0; i < mips; i++) sum += Math.max(1, w >> i) * Math.max(1, h >> i) * bpp
    return sum
  }
  const bumpPeak = () => {
    const total = liveBufferBytes + liveTextureBytes
    if (total > peakGpuBytes) peakGpuBytes = total
  }

  const device = {
    limits: { maxBufferSize: 256 << 20, maxStorageBufferBindingSize: 128 << 20, maxTextureDimension2D: 8192, maxTextureDimension3D: 2048, minUniformBufferOffsetAlignment: 256 },
    features: new Set(),
    lost: new Promise(() => {}),
    pushErrorScope() {},
    async popErrorScope() { return null },
    createShaderModule() { return { getCompilationInfo: async () => ({ messages: [] }) } },
    createBindGroupLayout(d: { label?: string }) { return { label: d?.label } },
    createPipelineLayout(d: { label?: string }) { return { label: d?.label } },
    createBindGroup(d: { label?: string }) { return { label: d?.label } },
    createSampler(d: { label?: string }) { return { label: d?.label } },
    createRenderPipeline(d: { label?: string }) { return { label: d?.label, getBindGroupLayout: () => ({}) } },
    async createRenderPipelineAsync(d: { label?: string }) { return { label: d?.label, getBindGroupLayout: () => ({}) } },
    createComputePipeline(d: { label?: string }) { return { label: d?.label, getBindGroupLayout: () => ({}) } },
    async createComputePipelineAsync(d: { label?: string }) { return { label: d?.label, getBindGroupLayout: () => ({}) } },
    createBuffer(desc: { label?: string; size?: number }) {
      const size = desc.size ?? 0
      const buf = {
        label: desc.label ?? '',
        size,
        destroyed: false,
        destroy() {
          if (this.destroyed) return
          this.destroyed = true
          if (liveBuffers.delete(this)) liveBufferBytes -= size
        },
      }
      liveBuffers.add(buf)
      liveBufferBytes += size
      bumpPeak()
      return buf
    },
    createTexture(desc: { label?: string; size: number[] | { width: number; height?: number; depthOrArrayLayers?: number }; mipLevelCount?: number; format?: string }) {
      const sz = Array.isArray(desc.size) ? desc.size : [desc.size.width, desc.size.height ?? 1, desc.size.depthOrArrayLayers ?? 1]
      const w = sz[0], h = sz[1] ?? 1, d = sz[2] ?? 1
      const mips = desc.mipLevelCount ?? 1
      const bpp = desc.format === 'r8uint' || desc.format === 'r8unorm' ? 1
        : desc.format === 'rgba16float' ? 8
        : 4
      const bytes = mipBytes(w, h, mips, bpp) * d
      if ((desc.label ?? '').startsWith('char-tex-')) {
        maxCharTexSide = Math.max(maxCharTexSide, w, h)
      }
      const tex = {
        label: desc.label ?? '',
        width: w,
        height: h,
        mipLevelCount: mips,
        format: desc.format,
        bytes,
        destroyed: false,
        createView() { return { tex } },
        destroy() {
          if (this.destroyed) return
          this.destroyed = true
          if (liveTextures.delete(this)) liveTextureBytes -= bytes
        },
      }
      liveTextures.add(tex)
      liveTextureBytes += bytes
      bumpPeak()
      return tex
    },
    queue: {
      writeBuffer() {},
      writeTexture() {},
      copyExternalImageToTexture() {},
      async onSubmittedWorkDone() {},
    },
  } as unknown as GPUDevice

  return {
    device,
    stats: () => ({
      liveGpuBytes: liveBufferBytes + liveTextureBytes,
      peakGpuBytes,
      maxCharTexSide,
    }),
  }
}

const prevCreateBitmap = globalThis.createImageBitmap
const prevFetch = globalThis.fetch
;(globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = async (
  source: { width?: number; height?: number } | undefined,
  opts?: { resizeWidth?: number; resizeHeight?: number },
) => ({
  width: opts?.resizeWidth ?? source?.width ?? 1024,
  height: opts?.resizeHeight ?? source?.height ?? 1024,
  close() {},
})

const serveLocal = async (url: string | URL | Request, _init?: RequestInit): Promise<Response> => {
  const s = String(url)
  if (s.endsWith('/characters/manifest.json')) {
    return { ok: true, status: 200, json: async () => manifestJson } as unknown as Response
  }
  const slug = s.split('/').pop()!.replace(/\?.*$/, '')
  const raw = readFileSync(join(charDir, slug))
  const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)
  return { ok: true, status: 200, arrayBuffer: async () => ab } as unknown as Response
}

const abortableHang = (signal: AbortSignal | null | undefined, onStart?: () => void): Promise<Response> => {
  onStart?.()
  return new Promise<Response>((_, reject) => {
    if (signal?.aborted) { reject(signal.reason); return }
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))
const flushAsync = async (turns = 8) => { for (let i = 0; i < turns; i++) await nextTurn() }

const makeMockMarch = (device: GPUDevice) => {
  const mockBuf = device.createBuffer({ label: 'mock-shared', size: 64, usage: GPUBufferUsage.UNIFORM })
  return {
    globals: mockBuf,
    sun: { all: {}, s: [0.6, 0.5, 0.6] },
    localLights: { buffer: mockBuf },
    dynShadowSource: () => ({ uniform: mockBuf, view: {}, sampler: {} }),
    day: 0.5,
    direct: 1,
    panes: () => ({}),
  } as unknown as Parameters<typeof people>[2]
}

const makeMockHud = () => ({ notice() {} }) as unknown as Parameters<typeof createAvatarController>[0]['hud']
const makeMockMe = () => ({}) as unknown as Parameters<typeof createAvatarController>[0]['me']
const makeMockCanvas = () => new EventTarget() as unknown as HTMLCanvasElement

const folkView = { eye: [0, 17, 0] as const, right: [1, 0, 0] as const, up: [0, 1, 0] as const, forward: [0, 0, -1] as const, tanHalf: 0.55 }
const folkTarget = { size: [1280, 720] as const, format: 'rgba8unorm' as GPUTextureFormat, color: {}, depth: {} } as unknown as Parameters<Awaited<ReturnType<typeof people>>['prepare']>[0]
const ownPlayer = { own: true, seed: 1, at: [0, 0, -40] as [number, number, number], yaw: 0 }
const makeSpawnPeds = () => [
  { seed: 101, sfResident: true, at: [-15, 0, -60] as [number, number, number], yaw: 0 },
  { seed: 202, sfResident: true, at: [15, 0, -80] as [number, number, number], yaw: 0 },
  { seed: 303, sfResident: true, at: [25, 0, -110] as [number, number, number], yaw: 0 },
  { seed: 404, sfResident: true, at: [-30, 0, -140] as [number, number, number], yaw: 0 },
  { seed: 505, sfResident: true, at: [0, 0, 180] as [number, number, number], yaw: 0 }, // behind spawn camera
]

try {
  // ── 1. Pure selector prioritizes in-front & nearest pedestrians and respects cap ──
  console.log('\n1. selectNearbyPedestrianSkins prioritizes front-view nearest pedestrians')
  {
    const peds = makeSpawnPeds()
    const picked = selectNearbyPedestrianSkins({
      people: [ownPlayer, ...peds],
      eye: folkView.eye,
      forward: folkView.forward,
      residents: [
        'resident-01-tech-founder',
        'resident-02-ai-engineer',
        'resident-03-marina-runner',
        'resident-04-fidi-executive',
        'resident-05-dog-walker',
      ],
      resolveSkin: (p) => `skin-${p.seed}`,
      maxSkins: 4,
      minSeedSkins: 2,
    })
    check(
      JSON.stringify(picked) === JSON.stringify(['skin-101', 'skin-202', 'skin-303', 'skin-404']),
      `front-view nearest 4 pedestrians picked ahead of behind-camera ped (got ${JSON.stringify(picked)})`,
    )
    const seeded = selectNearbyPedestrianSkins({
      people: [ownPlayer],
      eye: folkView.eye,
      forward: folkView.forward,
      residents: ['resident-01-tech-founder', 'resident-02-ai-engineer', 'resident-03-marina-runner'],
      maxSkins: 4,
      minSeedSkins: 2,
    })
    check(
      JSON.stringify(seeded) === JSON.stringify(['resident-01-tech-founder', 'resident-02-ai-engineer']),
      `empty street still seeds minSeedSkins residents (${JSON.stringify(seeded)})`,
    )
  }

  // ── 2. BootGate holds initial loading until player + pinned backup + nearby pedestrians are ready ──
  console.log('\n2. BootGate holds control handoff until player, pinned backup, and nearby pedestrians are ready')
  {
    const { device } = createTrackingDevice()
    const march = makeMockMarch(device)
    const peds = makeSpawnPeds().slice(0, 3)
    const realFolk = await people(device, 'rgba8unorm', march)
    realFolk.from.push(() => [ownPlayer, ...peds])

    let releasePlayer!: () => void
    let releaseBackup!: () => void
    const playerBlocked = new Promise<void>((r) => { releasePlayer = r })
    const backupBlocked = new Promise<void>((r) => { releaseBackup = r })

    globalThis.fetch = async (url, init) => {
      const s = String(url)
      if (s.endsWith('/player-one.chr')) await playerBlocked
      if (s.endsWith('/style-c.chr')) await backupBlocked
      return serveLocal(url, init)
    }

    const avatar = createAvatarController({
      device,
      march,
      folk: realFolk,
      me: makeMockMe(),
      hud: makeMockHud(),
      canvas: makeMockCanvas(),
      query: new URLSearchParams(''),
      sfResidents: true,
      defaultResidentSkins: true,
      defaultPlayerAvatar: 'player-one',
      phone: true,
      afterNearPaint: new Promise(() => {}), // stalled city near-paint must NOT block character preload!
      getCharPbrLod: () => 'med',
      resetTaa() {},
    })

    const gate = createBootGate({
      enabled: true,
      pollMs: 5,
      stageTimeoutMs: 10_000,
      getSpawnCenterCells: () => [0, 17, 0],
      checkWorldSectors: () => ({ ready: 4, total: 4, share: 1, done: true }),
      isSurveyReady: () => true,
      ensureMainTiles: async () => true,
      ensureFurniture: async () => true,
      ensureMoverCollision: async () => true,
      awaitHuskWarm: async () => true,
      ensureStreetReady: async () => true,
      ensureCharactersReady: () => avatar.ensureInitialReady!({
        timeoutMs: 10_000,
        collectNearbyPeople: () => ({
          people: collectPeopleFromProviders(realFolk.from, folkView, 0),
          eye: folkView.eye,
          forward: folkView.forward,
        }),
      }),
      awaitUiReady: async () => ({ realmUi: true, playHud: true }),
      soundEnabled: false,
      awaitAudioReady: async () => true,
      warmBootAndFirst5mShaders: async () => {},
      getShaderStatus: () => ({ ready: true, skipped: false, compiled: 1, total: 1, latePipelineCompiles: 0 }),
      runHiddenWarmupFrames: async (n) => n,
      waitGpuWorkDone: async () => {},
      markPipelinesReadyFinal: () => {},
      loader: { step() {}, stageProgress() {} },
    })

    const runP = gate.run()
    await new Promise((r) => setTimeout(r, 30))
    check(
      !gate.ready && gate.snapshot().stage === 'fleet-meshes',
      `BootGate holds loading screen in fleet-meshes while player & backup are loading (ready=${gate.ready}, stage=${gate.snapshot().stage})`,
    )

    releasePlayer()
    await new Promise((r) => setTimeout(r, 30))
    check(
      !gate.ready,
      `BootGate still holds loading screen until animated backup is also ready (ready=${gate.ready})`,
    )

    releaseBackup()
    const snap = await runP
    realFolk.prepare(folkTarget, folkView, 0)
    const ownClaim = realFolk.characters?.claim(ownPlayer)
    const pedClaims = peds.map((p) => realFolk.characters?.claim(p))
    check(
      snap.ready && snap.degraded.length === 0 && snap.characters.ready
        && snap.characters.playerReady && snap.characters.backupReady && snap.characters.nearbyReady
        && snap.characters.playerAvatar === 'player-one' && snap.characters.backupAvatar === 'style-c'
        && snap.characters.preloadedNearby.length >= 2,
      `BootGate resolves ready with player + pinned style-c backup + nearby peds (nearby=${JSON.stringify(snap.characters.preloadedNearby)})`,
    )
    check(
      ownClaim === 'skinned' && pedClaims.every((c) => c === 'skinned') && realFolk.drawn.boxes === 0 && realFolk.drawn.hidden === 0,
      `first controllable frame draws player + all ${peds.length} nearby pedestrians skinned with 0 voxel boxes and 0 hidden`,
    )
    realFolk.destroy?.()
  }

  // ── 3. Stalled afterNearPaint does NOT delay character preload at all ──
  console.log('\n3. Stalled city afterNearPaint does not block or delay character preloading')
  {
    const { device } = createTrackingDevice()
    const march = makeMockMarch(device)
    const peds = makeSpawnPeds().slice(0, 2)
    const realFolk = await people(device, 'rgba8unorm', march)
    realFolk.from.push(() => [ownPlayer, ...peds])
    globalThis.fetch = serveLocal

    const t0 = performance.now()
    const avatar = createAvatarController({
      device,
      march,
      folk: realFolk,
      me: makeMockMe(),
      hud: makeMockHud(),
      canvas: makeMockCanvas(),
      query: new URLSearchParams(''),
      sfResidents: true,
      defaultResidentSkins: true,
      defaultPlayerAvatar: 'player-one',
      phone: false,
      afterNearPaint: new Promise(() => {}), // never resolves!
      getCharPbrLod: () => 'high',
      resetTaa() {},
    })
    const status = await avatar.ensureInitialReady!({
      timeoutMs: 5_000,
      collectNearbyPeople: () => ({ people: peds, eye: folkView.eye, forward: folkView.forward }),
    })
    const elapsedMs = performance.now() - t0
    check(
      status.ready && status.playerAvatar === 'player-one' && status.backupAvatar === 'style-c'
        && status.preloadedNearby.length >= 2 && elapsedMs < 3_000,
      `stalled afterNearPaint preloaded player + backup + nearby peds immediately in ${Math.round(elapsedMs)} ms`,
    )
    realFolk.destroy?.()
  }

  // ── 4. Stalled/hung player fetch falls back to animated backup within bounded timeout & retries in background ──
  console.log('\n4. Stalled player fetch -> bounded timeout -> animated backup -> background retry')
  {
    const { device } = createTrackingDevice()
    const march = makeMockMarch(device)
    const peds = makeSpawnPeds().slice(0, 2)
    const realFolk = await people(device, 'rgba8unorm', march)
    realFolk.from.push(() => [ownPlayer, ...peds])

    let hangPlayerOne = true
    let playerOneAborted = false
    let playerOneAttempts = 0
    globalThis.fetch = async (url, init) => {
      const s = String(url)
      if (s.endsWith('/player-one.chr')) {
        playerOneAttempts++
        if (hangPlayerOne) {
          return abortableHang(init?.signal, () => {
            init?.signal?.addEventListener('abort', () => { playerOneAborted = true }, { once: true })
          })
        }
      }
      return serveLocal(url, init)
    }

    const avatar = createAvatarController({
      device,
      march,
      folk: realFolk,
      me: makeMockMe(),
      hud: makeMockHud(),
      canvas: makeMockCanvas(),
      query: new URLSearchParams(''),
      sfResidents: true,
      defaultResidentSkins: true,
      defaultPlayerAvatar: 'player-one',
      phone: true,
      preloadTimeouts: { charFetchMs: 60, manifestMs: 60, totalMs: 2_000, retryCooldownMs: 80, retryDelayMs: 20 },
      getCharPbrLod: () => 'med',
      resetTaa() {},
    })

    const status = await avatar.ensureInitialReady!({
      timeoutMs: 2_000,
      collectNearbyPeople: () => ({ people: peds, eye: folkView.eye, forward: folkView.forward }),
    })
    realFolk.prepare(folkTarget, folkView, 0)
    const fallbackClaim = realFolk.characters?.claim(ownPlayer)
    check(
      playerOneAborted && status.ready && status.usedBackupForPlayer
        && status.playerAvatar === 'style-c' && status.backupAvatar === 'style-c'
        && fallbackClaim === 'skinned' && realFolk.drawn.boxes === 0,
      `hung player-one aborted cleanly, fell back to animated style-c without hanging loader (attempts=${playerOneAttempts}, claim=${fallbackClaim})`,
    )

    // Un-hang player-one and verify background cooldown retry upgrades player seamlessly while staying skinned.
    hangPlayerOne = false
    const deadline = performance.now() + 2_000
    while (avatar.status().playerAvatar !== 'player-one' && performance.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25))
    }
    realFolk.prepare(folkTarget, folkView, 1)
    check(
      avatar.status().playerAvatar === 'player-one' && realFolk.characters?.claim(ownPlayer) === 'skinned',
      `background retry upgraded player from style-c to player-one once network recovered (attempts=${playerOneAttempts})`,
    )
    realFolk.destroy?.()
  }

  // ── 5. Stalled/hung manifest fetch falls back to FALLBACK_RESIDENT_ROSTER within bounded timeout & retries ──
  console.log('\n5. Stalled manifest fetch -> bounded timeout -> rigged fallback roster -> background retry')
  {
    const { device } = createTrackingDevice()
    const march = makeMockMarch(device)
    const peds = makeSpawnPeds().slice(0, 2)
    const realFolk = await people(device, 'rgba8unorm', march)
    realFolk.from.push(() => [ownPlayer, ...peds])

    let hangManifest = true
    let manifestAborted = false
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/characters/manifest.json') && hangManifest) {
        return abortableHang(init?.signal, () => {
          init?.signal?.addEventListener('abort', () => { manifestAborted = true }, { once: true })
        })
      }
      return serveLocal(url, init)
    }

    const avatar = createAvatarController({
      device,
      march,
      folk: realFolk,
      me: makeMockMe(),
      hud: makeMockHud(),
      canvas: makeMockCanvas(),
      query: new URLSearchParams(''),
      sfResidents: true,
      defaultResidentSkins: true,
      defaultPlayerAvatar: 'player-one',
      phone: true,
      preloadTimeouts: { charFetchMs: 2_000, manifestMs: 60, totalMs: 2_000, retryCooldownMs: 80, retryDelayMs: 20 },
      getCharPbrLod: () => 'med',
      resetTaa() {},
    })

    const status = await avatar.ensureInitialReady!({
      timeoutMs: 2_000,
      collectNearbyPeople: () => ({ people: peds, eye: folkView.eye, forward: folkView.forward }),
    })
    realFolk.prepare(folkTarget, folkView, 0)
    const pedFallbackClaims = peds.map((p) => realFolk.characters?.claim(p))
    check(
      manifestAborted && status.ready && status.rosterFallback && status.nearbyReady
        && pedFallbackClaims.every((c) => c === 'skinned') && realFolk.drawn.boxes === 0,
      `hung manifest aborted cleanly, fell back to rigged roster so nearby peds render skinned on frame 1 (claims=${pedFallbackClaims.join(',')})`,
    )

    // Restore manifest and verify cooldown retry upgrades NPCs off fallback onto real resident skins.
    hangManifest = false
    const deadline = performance.now() + 2_000
    let upgradedSkin: string | null = null
    while (performance.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25))
      realFolk.prepare(folkTarget, folkView, 2)
      const s = realFolk.characters?.avatarFor(peds[0]) ?? null
      if (s && s.startsWith('resident-')) { upgradedSkin = s; break }
    }
    check(
      Boolean(upgradedSkin?.startsWith('resident-')) && realFolk.characters?.claim(peds[0]) === 'skinned',
      `background manifest retry upgraded nearby ped onto full resident skin (${upgradedSkin})`,
    )
    realFolk.destroy?.()
  }

  // ── 6. Phone lazy streaming after preload stays <= PHONE_MAX_CHAR_MODELS (8) & <= 35 MB, backup stays pinned ──
  console.log('\n6. Phone lazy streaming respects PHONE_MAX_CHAR_MODELS=8 & 35 MB VRAM while keeping backup pinned')
  {
    setBudgetTier('phone')
    const { device, stats } = createTrackingDevice()
    const march = makeMockMarch(device)
    const peds = makeSpawnPeds()
    const realFolk = await people(device, 'rgba8unorm', march)
    realFolk.from.push(() => [ownPlayer, ...peds])
    globalThis.fetch = serveLocal

    const avatar = createAvatarController({
      device,
      march,
      folk: realFolk,
      me: makeMockMe(),
      hud: makeMockHud(),
      canvas: makeMockCanvas(),
      query: new URLSearchParams(''),
      sfResidents: true,
      defaultResidentSkins: true,
      defaultPlayerAvatar: 'player-one',
      phone: true,
      getCharPbrLod: () => 'med',
      resetTaa() {},
    })

    const status = await avatar.ensureInitialReady!({
      timeoutMs: 10_000,
      collectNearbyPeople: () => ({ people: peds, eye: folkView.eye, forward: folkView.forward }),
    })
    const initialModels = avatar.status().loadedModels.map((m) => m.id)
    check(
      status.ready && initialModels.length <= PHONE_MAX_CHAR_MODELS
        && status.preloadedNearby.length <= INITIAL_NEARBY_PED_SKINS_PHONE
        && initialModels.includes('player-one') && initialModels.includes('style-c'),
      `initial phone preload stays within cap (${initialModels.length}/${PHONE_MAX_CHAR_MODELS} models, nearby=${status.preloadedNearby.length})`,
    )

    // Lazily stream all 15 residents as if walking across SF, advancing idle frames so LRU evicts old residents.
    const allResidents = (manifestJson.characters as Array<{ name: string }>)
      .map((c) => c.name)
      .filter((n) => n.startsWith('resident-'))
    const r = realFolk.characters!
    let t = 1
    for (const slug of allResidents) {
      for (let f = 0; f < 70; f++) {
        t += 1 / 60
        r.beginFrame([0, 0, 0], t)
      }
      await r.load(slug)
    }
    for (let f = 0; f < 70; f++) {
      t += 1 / 60
      r.beginFrame([0, 0, 0], t)
    }

    const afterIds = avatar.status().loadedModels.map((m) => m.id)
    const gpu = stats()
    check(
      afterIds.length <= PHONE_MAX_CHAR_MODELS && gpu.maxCharTexSide <= PHONE_MAX_CHAR_TEX
        && gpu.liveGpuBytes <= 35 * MB,
      `lazy streaming across all ${allResidents.length} residents stays <= ${PHONE_MAX_CHAR_MODELS} models (${afterIds.length}), <= ${PHONE_MAX_CHAR_TEX}px (${gpu.maxCharTexSide}px), <= 35 MB (${(gpu.liveGpuBytes / MB).toFixed(2)} MB)`,
    )
    check(
      afterIds.includes('player-one') && afterIds.includes('style-c'),
      `player-one and pinned animated backup style-c both survive phone LRU eviction (${afterIds.join(', ')})`,
    )
    realFolk.destroy?.()
  }

  // ── 7. Opus Round-5 #1: Roster-only rebindGpu() regression test (no setNpcDefault/setNpc overrides) ──
  console.log('\n7. Roster-only rebindGpu() keeps pedestrians skinned with zero NPC overrides')
  {
    const { device } = createTrackingDevice()
    const march = makeMockMarch(device)
    const ped = { seed: 42, sfResident: true, at: [10, 0, -40] as [number, number, number], yaw: 0 }
    const oldFolk = await people(device, 'rgba8unorm', march)
    oldFolk.from.push(() => [ownPlayer, ped])
    globalThis.fetch = serveLocal

    const avatar = createAvatarController({
      device,
      march,
      folk: oldFolk,
      me: makeMockMe(),
      hud: makeMockHud(),
      canvas: makeMockCanvas(),
      query: new URLSearchParams(''),
      sfResidents: true,
      defaultResidentSkins: true,
      defaultPlayerAvatar: 'player-one',
      phone: true,
      getCharPbrLod: () => 'med',
      resetTaa() {},
    })

    await avatar.ensureInitialReady!({
      timeoutMs: 10_000,
      collectNearbyPeople: () => ({ people: [ped], eye: folkView.eye, forward: folkView.forward }),
    })
    oldFolk.prepare(folkTarget, folkView, 0)
    const beforeClaim = oldFolk.characters?.claim(ped)

    // Rebind GPU with NO setNpcDefault and NO setNpc overrides — only savedRoster!
    const nextFolk = await people(device, 'rgba8unorm', march)
    nextFolk.from.push(() => [ownPlayer, ped])
    await avatar.rebindGpu({ device, march, folk: nextFolk })
    for (let f = 0; f < 6; f++) {
      await flushAsync(8)
      nextFolk.prepare(folkTarget, folkView, 1 + f * 0.1)
    }
    const afterClaim = nextFolk.characters?.claim(ped)
    const afterSkin = nextFolk.characters?.avatarFor(ped)
    check(
      beforeClaim === 'skinned' && afterClaim === 'skinned' && Boolean(afterSkin?.startsWith('resident-')),
      `roster-only rebindGpu() restores resident roster so pedestrian stays skinned (${beforeClaim} -> ${afterClaim}, skin=${afterSkin})`,
    )
    nextFolk.destroy?.()
    oldFolk.destroy?.()
  }

  // ── 8. Opus Round-5 #2: Mid-rebind use(B) failing OR hanging keeps previously worn body visible ──
  console.log('\n8. Mid-rebind use(B) failing or hanging preserves previously worn animated body')
  setBudgetTier('desktop')
  try {
    const bodyB = 'resident-05-dog-walker'
    // 8a. Failing use(B) mid-rebind
    {
      const { device } = createTrackingDevice()
      const march = makeMockMarch(device)
      const oldFolk = await people(device, 'rgba8unorm', march)
      oldFolk.from.push(() => [ownPlayer])
      let holdPlayerOne = false
      let releaseHold: (() => void) | undefined
      let failB = true
      globalThis.fetch = async (url, init) => {
        const s = String(url)
        if (s.endsWith('/player-one.chr') && holdPlayerOne) {
          holdPlayerOne = false
          await new Promise<void>((r) => { releaseHold = r })
        }
        if (s.endsWith(`/${bodyB}.chr`) && failB) {
          return { ok: false, status: 503 } as unknown as Response
        }
        return serveLocal(url, init)
      }

      const avatar = createAvatarController({
        device,
        march,
        folk: oldFolk,
        me: makeMockMe(),
        hud: makeMockHud(),
        canvas: makeMockCanvas(),
        query: new URLSearchParams(''),
        defaultPlayerAvatar: 'player-one',
        phone: false,
        preloadTimeouts: { retryCooldownMs: 60 },
        getCharPbrLod: () => 'high',
        resetTaa() {},
      })
      await avatar.ensureInitialReady!({ timeoutMs: 5_000 })
      assert.equal(avatar.status().playerAvatar, 'player-one')

      holdPlayerOne = true
      const nextFolk = await people(device, 'rgba8unorm', march)
      nextFolk.from.push(() => [ownPlayer])
      const rebindP = avatar.rebindGpu({ device, march, folk: nextFolk })
      await flushAsync(8)
      assert.ok(releaseHold, '8a: rebindGpu should be mid-reload of player-one')

      // Mid-rebind, pick B which fails (503)
      await avatar.use(bodyB).catch(() => null)
      const unblock = releaseHold as (() => void) | undefined
      unblock?.()
      await rebindP
      await flushAsync(10)
      nextFolk.prepare(folkTarget, folkView, 1)
      const fallbackAvatar = avatar.status().playerAvatar
      const fallbackClaim = nextFolk.characters?.claim(ownPlayer)

      // Now B recovers on cooldown -> upgrades from player-one to B
      failB = false
      const deadline = performance.now() + 2_000
      while (avatar.status().playerAvatar !== bodyB && performance.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      nextFolk.prepare(folkTarget, folkView, 2)
      check(
        fallbackAvatar === 'player-one' && fallbackClaim === 'skinned'
          && avatar.status().playerAvatar === bodyB && nextFolk.characters?.claim(ownPlayer) === 'skinned',
        `8a: failing use(B) mid-rebind keeps previously worn player-one visible (${fallbackAvatar}/${fallbackClaim}) then upgrades to ${bodyB}`,
      )
      nextFolk.destroy?.()
      oldFolk.destroy?.()
    }

    // 8b. Hanging use(B) mid-rebind
    {
      const { device } = createTrackingDevice()
      const march = makeMockMarch(device)
      const oldFolk = await people(device, 'rgba8unorm', march)
      oldFolk.from.push(() => [ownPlayer])
      let holdPlayerOne = false
      let releasePlayerOne: (() => void) | undefined
      let releaseB: (() => void) | undefined
      globalThis.fetch = async (url, init) => {
        const s = String(url)
        if (s.endsWith('/player-one.chr') && holdPlayerOne) {
          holdPlayerOne = false
          await new Promise<void>((r) => { releasePlayerOne = r })
        }
        if (s.endsWith(`/${bodyB}.chr`)) {
          await new Promise<void>((r) => { releaseB = r })
        }
        return serveLocal(url, init)
      }

      const avatar = createAvatarController({
        device,
        march,
        folk: oldFolk,
        me: makeMockMe(),
        hud: makeMockHud(),
        canvas: makeMockCanvas(),
        query: new URLSearchParams(''),
        defaultPlayerAvatar: 'player-one',
        phone: false,
        getCharPbrLod: () => 'high',
        resetTaa() {},
      })
      await avatar.ensureInitialReady!({ timeoutMs: 5_000 })
      assert.equal(avatar.status().playerAvatar, 'player-one')

      holdPlayerOne = true
      const nextFolk = await people(device, 'rgba8unorm', march)
      nextFolk.from.push(() => [ownPlayer])
      const rebindP = avatar.rebindGpu({ device, march, folk: nextFolk })
      await flushAsync(8)
      assert.ok(releasePlayerOne, '8b: rebindGpu should be mid-reload of player-one')

      // Mid-rebind, start hanging use(B)
      const useBP = avatar.use(bodyB)
      await flushAsync(8)
      assert.ok(releaseB, '8b: use(B) should be hanging mid-rebind')

      // Complete rebindGpu's player-one reload while B is still hanging -> player MUST become visible in player-one!
      const unblockPlayerOne = releasePlayerOne as (() => void) | undefined
      unblockPlayerOne?.()
      await rebindP
      await flushAsync(8)
      nextFolk.prepare(folkTarget, folkView, 1)
      const whileHangingAvatar = avatar.status().playerAvatar
      const whileHangingClaim = nextFolk.characters?.claim(ownPlayer)

      // Now let B finish -> player upgrades seamlessly to B
      const unblockB = releaseB as (() => void) | undefined
      unblockB?.()
      await useBP
      nextFolk.prepare(folkTarget, folkView, 2)
      check(
        whileHangingAvatar === 'player-one' && whileHangingClaim === 'skinned'
          && avatar.status().playerAvatar === bodyB && nextFolk.characters?.claim(ownPlayer) === 'skinned',
        `8b: hanging use(B) mid-rebind shows previously worn player-one (${whileHangingAvatar}/${whileHangingClaim}) then equips ${bodyB}`,
      )
      nextFolk.destroy?.()
      oldFolk.destroy?.()
    }
  } finally {
    setBudgetTier('phone')
  }

  // ── 9. Opus Round-5 #3: Desktop pack fetch carries bounded timeout so hung fetch clears loading.size === 0 ──
  console.log('\n9. Desktop pack fetch bounded timeout prevents permanent loading.size === 0 blockage')
  {
    setBudgetTier('desktop')
    const { device } = createTrackingDevice()
    const march = makeMockMarch(device)
    const renderer = createCharacterRenderer(device, march)
    const origTimeout = AbortSignal.timeout
    const desktopStall = new AbortController()
    let receivedSignal: AbortSignal | null | undefined = null
    try {
      mock.method(AbortSignal, 'timeout', () => desktopStall.signal)
      globalThis.fetch = async (url, init) => {
        if (String(url).endsWith('/resident-03-marina-runner.chr')) {
          receivedSignal = init?.signal
          return abortableHang(init?.signal)
        }
        return serveLocal(url, init)
      }
      const hungLoad = renderer.load('resident-03-marina-runner')
      await flushAsync(4)
      check(
        Boolean(receivedSignal),
        'desktop character pack fetch attaches bounded AbortSignal timeout',
      )
      desktopStall.abort(new DOMException('desktop pack timed out', 'TimeoutError'))
      await assert.rejects(hungLoad, { name: 'TimeoutError' })

      // Once timed out, `loading` is cleared and subsequent resident claim loads cleanly!
      globalThis.fetch = serveLocal
      renderer.setResidentRoster(['resident-04-fidi-executive'])
      const ped = { seed: 77, sfResident: true, at: [0, 0, -30] as [number, number, number], yaw: 0 }
      renderer.beginFrame([0, 0, 0], 1)
      renderer.claim(ped)
      await flushAsync(8)
      renderer.beginFrame([0, 0, 0], 2)
      check(
        renderer.claim(ped) === 'skinned' && renderer.avatarFor(ped) === 'resident-04-fidi-executive',
        'after desktop fetch timeout clears loading map, subsequent resident claim loads and skins cleanly',
      )
    } finally {
      AbortSignal.timeout = origTimeout
      renderer.destroy?.()
      setBudgetTier('phone')
    }
  }

  // ── 10. Real createBootGate bandwidth-limited slow links (1.6–4 Mbps), true stalls, & rebindGpu abort (#3286) ──
  console.log('\n10. Real createBootGate across slow links (1.6–4 Mbps), true stalls, double-stall/503, & rebindGpu abort')
  {
    const createBandwidthFetch = (
      mbps: number,
      opts?: {
        readonly stallSlugs?: ReadonlySet<string>
        readonly fail503Slugs?: ReadonlySet<string>
        readonly stallAfterBytes?: Readonly<Record<string, number>>
        readonly resetOnceAtBytes?: Readonly<Record<string, number>>
        readonly stepMs?: number
      },
    ) => {
      const bytesPerMs = (mbps * 1_000_000) / 8 / 1_000
      type ActiveTransfer = {
        readonly slug: string
        readonly bytes: Uint8Array
        offset: number
        readonly controller: ReadableStreamDefaultController<Uint8Array>
        closed: boolean
        cleanup: () => void
      }
      const active = new Set<ActiveTransfer>()
      const abortedSlugs: string[] = []
      const startedSlugs: string[] = []
      const resetDone = new Set<string>()
      let ticker: ReturnType<typeof setTimeout> | null = null
      const STEP_MS = opts?.stepMs ?? 250
      const pump = () => {
        ticker = null
        if (active.size === 0) return
        const share = Math.max(1, Math.floor((bytesPerMs * STEP_MS) / active.size))
        for (const t of [...active]) {
          if (t.closed) { active.delete(t); continue }
          const resetAt = opts?.resetOnceAtBytes?.[t.slug]
          if (resetAt !== undefined && !resetDone.has(t.slug) && t.offset >= resetAt) {
            resetDone.add(t.slug)
            t.closed = true
            active.delete(t)
            t.cleanup()
            try { t.controller.error(new TypeError('connection reset')) } catch { /* already closed */ }
            continue
          }
          const freezeAt = opts?.stallAfterBytes?.[t.slug]
          if (freezeAt !== undefined && t.offset >= freezeAt) continue
          const capOffset = freezeAt !== undefined ? Math.min(t.bytes.byteLength, freezeAt) : t.bytes.byteLength
          const nextOffset = Math.min(capOffset, t.offset + share)
          const chunk = t.bytes.slice(t.offset, nextOffset)
          t.offset = nextOffset
          try {
            if (chunk.byteLength > 0) t.controller.enqueue(chunk)
            if (t.offset >= t.bytes.byteLength) {
              t.closed = true
              active.delete(t)
              t.cleanup()
              t.controller.close()
            }
          } catch {
            t.closed = true
            active.delete(t)
            t.cleanup()
          }
        }
        if (active.size > 0) {
          ticker = setTimeout(pump, STEP_MS)
        }
      }
      const startTicker = () => {
        if (ticker === null && active.size > 0) ticker = setTimeout(pump, STEP_MS)
      }
      const bwFetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const s = String(url)
        if (s.endsWith('/characters/manifest.json')) {
          return { ok: true, status: 200, json: async () => manifestJson } as unknown as Response
        }
        const slug = s.split('/').pop()!.replace(/\?.*$/, '')
        const id = slug.replace(/\.(chr|glb)$/i, '')
        startedSlugs.push(id)
        const signal = init?.signal
        if (opts?.fail503Slugs?.has(id)) {
          return { ok: false, status: 503 } as unknown as Response
        }
        if (opts?.stallSlugs?.has(id)) {
          return abortableHang(signal, () => {
            signal?.addEventListener('abort', () => { abortedSlugs.push(id) }, { once: true })
          })
        }
        const raw = readFileSync(join(charDir, slug))
        const bytes = new Uint8Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength))
        if (signal?.aborted) {
          abortedSlugs.push(id)
          throw signal.reason ?? new DOMException('aborted', 'AbortError')
        }
        let entry: ActiveTransfer | null = null
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const onAbort = () => {
              if (!entry || entry.closed) return
              entry.closed = true
              active.delete(entry)
              abortedSlugs.push(id)
              try { controller.error(signal?.reason ?? new DOMException('aborted', 'AbortError')) } catch { /* already closed */ }
            }
            entry = {
              slug: id,
              bytes,
              offset: 0,
              controller,
              closed: false,
              cleanup: () => signal?.removeEventListener('abort', onAbort),
            }
            signal?.addEventListener('abort', onAbort, { once: true })
            active.add(entry)
            startTicker()
          },
          cancel() {
            if (!entry || entry.closed) return
            entry.closed = true
            active.delete(entry)
            entry.cleanup()
          },
        })
        return new Response(stream, {
          status: 200,
          headers: { 'content-length': String(bytes.byteLength) },
        })
      }
      return {
        fetch: bwFetch,
        abortedSlugs,
        startedSlugs,
        activeCount: () => active.size,
        clear: () => {
          if (ticker !== null) { clearTimeout(ticker); ticker = null }
          for (const t of active) {
            t.closed = true
            t.cleanup()
            try { t.controller.error(new DOMException('cleared', 'AbortError')) } catch { /* ignore */ }
          }
          active.clear()
        },
      }
    }

    const runBootGateBandwidthScenario = async (cfg: {
      readonly mbps: number
      readonly phone: boolean
      readonly worldStageMs: number
      readonly maxVirtualMs?: number
      readonly stallSlugs?: ReadonlySet<string>
      readonly fail503Slugs?: ReadonlySet<string>
      readonly stallAfterBytes?: Readonly<Record<string, number>>
      readonly resetOnceAtBytes?: Readonly<Record<string, number>>
      readonly stepMs?: number
      readonly gatePollMs?: number
      readonly clockStepMs?: number
    }) => {
      setBudgetTier(cfg.phone ? 'phone' : 'desktop')
      const origTimeout = AbortSignal.timeout
      const bw = createBandwidthFetch(cfg.mbps, {
        stallSlugs: cfg.stallSlugs,
        fail503Slugs: cfg.fail503Slugs,
        stallAfterBytes: cfg.stallAfterBytes,
        resetOnceAtBytes: cfg.resetOnceAtBytes,
        stepMs: cfg.stepMs,
      })
      const { device } = createTrackingDevice()
      const march = makeMockMarch(device)
      const realFolk = await people(device, 'rgba8unorm', march)
      realFolk.from.push(() => [ownPlayer])
      let fakeNow = 0
      const perfClock = mock.method(performance, 'now', () => fakeNow)
      mock.timers.enable({ apis: ['setTimeout'] })
      let requiredFailureCalled = false
      try {
        // Route AbortSignal.timeout through mocked setTimeout so fetch caps run on the same virtual clock.
        ;(AbortSignal as unknown as { timeout: (ms: number) => AbortSignal }).timeout = (ms: number) => {
          const ac = new AbortController()
          const t = setTimeout(() => ac.abort(new DOMException(`timed out after ${ms} ms`, 'TimeoutError')), ms)
          ;(t as unknown as { unref?: () => void }).unref?.()
          return ac.signal
        }
        globalThis.fetch = bw.fetch
        const avatar = createAvatarController({
          device,
          march,
          folk: realFolk,
          me: makeMockMe(),
          hud: makeMockHud(),
          canvas: makeMockCanvas(),
          query: new URLSearchParams(''),
          sfResidents: false,
          defaultResidentSkins: false,
          defaultPlayerAvatar: 'player-one',
          phone: cfg.phone,
          getCharPbrLod: () => (cfg.phone ? 'med' : 'high'),
          resetTaa() {},
        })
        const gate = createBootGate({
          enabled: true,
          pollMs: cfg.gatePollMs ?? 250,
          stageTimeoutMs: cfg.phone ? 45_000 : 30_000,
          worldTimeoutMs: 90_000,
          getSpawnCenterCells: () => [0, 17, 0],
          checkWorldSectors: () => {
            const done = fakeNow >= cfg.worldStageMs
            return { ready: done ? 4 : 2, total: 4, share: done ? 1 : 0.5, done }
          },
          isSurveyReady: () => fakeNow >= cfg.worldStageMs,
          ensureMainTiles: async () => true,
          ensureFurniture: async () => true,
          ensureMoverCollision: async () => true,
          awaitHuskWarm: async () => true,
          ensureStreetReady: async () => true,
          ensureCharactersReady: () => avatar.ensureInitialReady!({
            timeoutMs: cfg.phone ? 30_000 : 20_000,
          }),
          awaitUiReady: async () => ({ realmUi: true, playHud: true }),
          soundEnabled: false,
          awaitAudioReady: async () => true,
          warmBootAndFirst5mShaders: async () => {},
          getShaderStatus: () => ({ ready: true, skipped: false, compiled: 1, total: 1, latePipelineCompiles: 0 }),
          runHiddenWarmupFrames: async (n) => n,
          waitGpuWorkDone: async () => {},
          markPipelinesReadyFinal: () => {},
          loader: { step() {}, stageProgress() {}, fail() {} },
          onRequiredFailure: () => { requiredFailureCalled = true },
        })
        const runP = gate.run()
        let snap: Awaited<typeof runP> | null = null
        let settledAtMs = -1
        void runP.then((s) => { snap = s; settledAtMs = fakeNow })
        const tickMs = cfg.clockStepMs ?? 250
        const maxSteps = Math.ceil((cfg.maxVirtualMs ?? 150_000) / tickMs)
        for (let step = 0; step < maxSteps && snap === null; step++) {
          fakeNow += tickMs
          mock.timers.tick(tickMs)
          await flushAsync(tickMs < 100 ? 4 : 6)
        }
        const finalAvatar = avatar.status().playerAvatar
        realFolk.prepare(folkTarget, folkView, fakeNow / 1000)
        const finalClaim = realFolk.characters?.claim(ownPlayer)
        return {
          snap: snap as Awaited<typeof runP> | null,
          settledAtMs,
          finalAvatar,
          finalClaim,
          requiredFailureCalled,
          abortedSlugs: [...bw.abortedSlugs],
          startedSlugs: [...bw.startedSlugs],
        }
      } finally {
        bw.clear()
        mock.timers.reset()
        perfClock.mock.restore()
        AbortSignal.timeout = origTimeout
        realFolk.destroy?.()
        setBudgetTier('phone')
      }
    }

    // 10a: Phone 4 Mbps -> BootGate ready with player-one, zero aborts
    const p4 = await runBootGateBandwidthScenario({ mbps: 4.0, phone: true, worldStageMs: 0 })
    check(
      Boolean(p4.snap?.stage === 'ready' && p4.snap.ready && !p4.requiredFailureCalled)
        && p4.finalAvatar === 'player-one' && p4.finalClaim === 'skinned'
        && !p4.abortedSlugs.includes('player-one'),
      `10a phone 4 Mbps: BootGate ready with player-one, 0 aborts (stage=${p4.snap?.stage}, avatar=${p4.finalAvatar}, at=${p4.settledAtMs} ms, aborts=${JSON.stringify(p4.abortedSlugs)})`,
    )

    // 10b: Phone 2.4 Mbps with 8.7 s world stage -> BootGate ready with player-one, zero Retry card, zero aborts
    const p24 = await runBootGateBandwidthScenario({ mbps: 2.4, phone: true, worldStageMs: 8_700 })
    check(
      Boolean(p24.snap?.stage === 'ready' && p24.snap.ready && !p24.requiredFailureCalled)
        && p24.finalAvatar === 'player-one' && p24.finalClaim === 'skinned'
        && !p24.abortedSlugs.includes('player-one'),
      `10b phone 2.4 Mbps (8.7 s world): BootGate ready with player-one, 0 Retry/aborts (stage=${p24.snap?.stage}, avatar=${p24.finalAvatar}, at=${p24.settledAtMs} ms, aborts=${JSON.stringify(p24.abortedSlugs)})`,
    )

    // 10c: Phone 1.6 Mbps -> BootGate ready with player-one, zero 60 s mid-download abort!
    const p16 = await runBootGateBandwidthScenario({ mbps: 1.6, phone: true, worldStageMs: 0 })
    check(
      Boolean(p16.snap?.stage === 'ready' && p16.snap.ready && !p16.requiredFailureCalled)
        && p16.finalAvatar === 'player-one' && p16.finalClaim === 'skinned'
        && !p16.abortedSlugs.includes('player-one'),
      `10c phone 1.6 Mbps: BootGate ready with player-one, 0 60s mid-download abort (stage=${p16.snap?.stage}, avatar=${p16.finalAvatar}, at=${p16.settledAtMs} ms, aborts=${JSON.stringify(p16.abortedSlugs)})`,
    )

    // 10d: Desktop 4 Mbps (0 s world stage) -> BootGate ready with player-one, zero Retry card!
    const d4 = await runBootGateBandwidthScenario({ mbps: 4.0, phone: false, worldStageMs: 0 })
    check(
      Boolean(d4.snap?.stage === 'ready' && d4.snap.ready && !d4.requiredFailureCalled)
        && d4.finalAvatar === 'player-one' && d4.finalClaim === 'skinned'
        && !d4.abortedSlugs.includes('player-one'),
      `10d desktop 4 Mbps (0 s world): BootGate ready with player-one (stage=${d4.snap?.stage}, avatar=${d4.finalAvatar}, at=${d4.settledAtMs} ms, aborts=${JSON.stringify(d4.abortedSlugs)})`,
    )

    // 10e: Desktop 2.4 Mbps (8.7 s world stage) -> BootGate ready with player-one, zero Retry card!
    const d24a = await runBootGateBandwidthScenario({ mbps: 2.4, phone: false, worldStageMs: 8_700 })
    check(
      Boolean(d24a.snap?.stage === 'ready' && d24a.snap.ready && !d24a.requiredFailureCalled)
        && d24a.finalAvatar === 'player-one' && d24a.finalClaim === 'skinned'
        && !d24a.abortedSlugs.includes('player-one'),
      `10e desktop 2.4 Mbps (8.7 s world): BootGate ready with player-one (stage=${d24a.snap?.stage}, avatar=${d24a.finalAvatar}, at=${d24a.settledAtMs} ms, aborts=${JSON.stringify(d24a.abortedSlugs)})`,
    )

    // 10f: Desktop 2.4 Mbps (20 s world stage) -> BootGate ready with player-one, zero 60 s abort!
    const d24b = await runBootGateBandwidthScenario({ mbps: 2.4, phone: false, worldStageMs: 20_000 })
    check(
      Boolean(d24b.snap?.stage === 'ready' && d24b.snap.ready && !d24b.requiredFailureCalled)
        && d24b.finalAvatar === 'player-one' && d24b.finalClaim === 'skinned'
        && !d24b.abortedSlugs.includes('player-one'),
      `10f desktop 2.4 Mbps (20 s world): BootGate ready with player-one (stage=${d24b.snap?.stage}, avatar=${d24b.finalAvatar}, at=${d24b.settledAtMs} ms, aborts=${JSON.stringify(d24b.abortedSlugs)})`,
    )

    // 10g: True stall on player-one (0 bytes), style-c healthy -> bounded fallback to style-c within ~20–30 s
    const stallOne = await runBootGateBandwidthScenario({
      mbps: 20.0,
      phone: true,
      worldStageMs: 0,
      stallSlugs: new Set(['player-one']),
    })
    check(
      Boolean(stallOne.snap?.stage === 'ready' && stallOne.snap.ready && stallOne.snap.characters.usedBackupForPlayer)
        && stallOne.finalAvatar === 'style-c' && stallOne.finalClaim === 'skinned'
        && stallOne.settledAtMs > 0 && stallOne.settledAtMs <= 30_000,
      `10g true stall (player-one 0 bytes, backup healthy): bounded fallback to style-c (stage=${stallOne.snap?.stage}, avatar=${stallOne.finalAvatar}, at=${stallOne.settledAtMs} ms)`,
    )

    // 10h: True double-stall (0 bytes on both player-one and style-c) -> bounded BootGate failed (required: characters-player)
    const doubleStall = await runBootGateBandwidthScenario({
      mbps: 20.0,
      phone: true,
      worldStageMs: 0,
      stallSlugs: new Set(['player-one', 'style-c']),
    })
    check(
      Boolean(doubleStall.snap?.stage === 'failed' && doubleStall.snap.failed && doubleStall.requiredFailureCalled)
        && doubleStall.snap!.requiredFailed.includes('characters-player')
        && doubleStall.settledAtMs > 0 && doubleStall.settledAtMs <= 35_000,
      `10h true double-stall: bounded BootGate failed with characters-player (stage=${doubleStall.snap?.stage}, required=${JSON.stringify(doubleStall.snap?.requiredFailed)}, at=${doubleStall.settledAtMs} ms)`,
    )

    // 10i: True double-503 (503 on both player-one and style-c) -> fast bounded BootGate failed (required: characters-player)
    const double503 = await runBootGateBandwidthScenario({
      mbps: 20.0,
      phone: false,
      worldStageMs: 0,
      fail503Slugs: new Set(['player-one', 'style-c']),
    })
    check(
      Boolean(double503.snap?.stage === 'failed' && double503.snap.failed && double503.requiredFailureCalled)
        && double503.snap!.requiredFailed.includes('characters-player')
        && double503.settledAtMs > 0 && double503.settledAtMs <= 5_000,
      `10i true double-503: fast BootGate failed with characters-player (stage=${double503.snap?.stage}, required=${JSON.stringify(double503.snap?.requiredFailed)}, at=${double503.settledAtMs} ms)`,
    )

    // 10j: rebindGpu() mid-slow-download aborts the old fetch so it does not compete for bandwidth with the replacement
    {
      setBudgetTier('phone')
      const origTimeout = AbortSignal.timeout
      const bw = createBandwidthFetch(2.4)
      const { device } = createTrackingDevice()
      const march = makeMockMarch(device)
      const oldFolk = await people(device, 'rgba8unorm', march)
      const nextFolk = await people(device, 'rgba8unorm', march)
      oldFolk.from.push(() => [ownPlayer])
      nextFolk.from.push(() => [ownPlayer])
      let fakeNow = 0
      const perfClock = mock.method(performance, 'now', () => fakeNow)
      mock.timers.enable({ apis: ['setTimeout'] })
      try {
        ;(AbortSignal as unknown as { timeout: (ms: number) => AbortSignal }).timeout = (ms: number) => {
          const ac = new AbortController()
          const t = setTimeout(() => ac.abort(new DOMException(`timed out after ${ms} ms`, 'TimeoutError')), ms)
          ;(t as unknown as { unref?: () => void }).unref?.()
          return ac.signal
        }
        globalThis.fetch = bw.fetch
        const avatar = createAvatarController({
          device,
          march,
          folk: oldFolk,
          me: makeMockMe(),
          hud: makeMockHud(),
          canvas: makeMockCanvas(),
          query: new URLSearchParams(''),
          sfResidents: false,
          defaultResidentSkins: false,
          defaultPlayerAvatar: 'player-one',
          phone: true,
          getCharPbrLod: () => 'med',
          resetTaa() {},
        })
        // Let player-one stream partway through (5 s on 2.4 Mbps -> ~1.5 MB downloaded, still in-flight).
        for (let s = 0; s < 20; s++) {
          fakeNow += 250
          mock.timers.tick(250)
          await flushAsync(4)
        }
        const activeBeforeRebind = bw.activeCount()
        const abortsBeforeRebind = bw.abortedSlugs.length

        // Device loss -> rebindGpu() MUST abort the old slow fetch immediately so only the replacement downloads!
        const rebindP = avatar.rebindGpu({ device, march, folk: nextFolk })
        await flushAsync(6)
        const abortsRightAfterRebind = bw.abortedSlugs.length
        const activeRightAfterRebind = bw.activeCount()

        let rebindDone = false
        void rebindP.then(() => { rebindDone = true })
        for (let s = 0; s < 240 && !rebindDone; s++) {
          fakeNow += 250
          mock.timers.tick(250)
          await flushAsync(4)
        }
        nextFolk.prepare(folkTarget, folkView, fakeNow / 1000)
        check(
          activeBeforeRebind === 1 && abortsRightAfterRebind === abortsBeforeRebind + 1
            && activeRightAfterRebind <= 1 && rebindDone
            && avatar.status().playerAvatar === 'player-one' && nextFolk.characters?.claim(ownPlayer) === 'skinned',
          `10j rebindGpu() mid-slow-download aborts old fetch (activeBefore=${activeBeforeRebind}, abortsAfter=${abortsRightAfterRebind}, activeDuringRebind=${activeRightAfterRebind}, avatar=${avatar.status().playerAvatar})`,
        )
      } finally {
        bw.clear()
        mock.timers.reset()
        perfClock.mock.restore()
        AbortSignal.timeout = origTimeout
        nextFolk.destroy?.()
        oldFolk.destroy?.()
        setBudgetTier('phone')
      }
    }

    // 10k: Mid-stream stall (headers + 1 MB arrive, then 0 bytes) -> inactivity timeout aborts player-one cleanly and falls back to style-c!
    const midStall = await runBootGateBandwidthScenario({
      mbps: 10.0,
      phone: true,
      worldStageMs: 0,
      stallAfterBytes: { 'player-one': 1 * MB },
    })
    check(
      Boolean(midStall.snap?.stage === 'ready' && midStall.snap.ready && midStall.snap.characters.usedBackupForPlayer)
        && midStall.finalAvatar === 'style-c' && midStall.finalClaim === 'skinned'
        && midStall.abortedSlugs.includes('player-one')
        && midStall.settledAtMs > 15_000 && midStall.settledAtMs <= 30_000,
      `10k mid-stream stall (1 MB then 0 bytes): inactivity timeout aborts player-one & equips style-c (stage=${midStall.snap?.stage}, avatar=${midStall.finalAvatar}, at=${midStall.settledAtMs} ms, aborts=${JSON.stringify(midStall.abortedSlugs)})`,
    )

    // 10l: Mid-download stall AFTER base budget across poll offsets with 90 ms network chunks -> Phase 1 falls back to style-c with 0 false Retry cards!
    {
      const stallCases = [
        { name: 'desktop-4mbps-5mb', mbps: 4.0, phone: false, bytes: 5 * MB },
        { name: 'desktop-2.4mbps-4mb', mbps: 2.4, phone: false, bytes: 4 * MB },
        { name: 'phone-2.4mbps-6mb', mbps: 2.4, phone: true, bytes: 6 * MB },
      ] as const
      const offsets = [0, 30, 70, 130, 210]
      let failures = 0
      const failNotes: string[] = []
      for (const sc of stallCases) {
        for (const offsetMs of offsets) {
          const r = await runBootGateBandwidthScenario({
            mbps: sc.mbps,
            phone: sc.phone,
            worldStageMs: offsetMs,
            stallAfterBytes: { 'player-one': sc.bytes },
            stepMs: 90,
            gatePollMs: 40,
            clockStepMs: 20,
          })
          const ok = Boolean(r.snap?.stage === 'ready' && r.snap.ready && !r.requiredFailureCalled)
            && r.finalAvatar === 'style-c' && r.finalClaim === 'skinned'
          if (!ok) {
            failures++
            failNotes.push(`${sc.name}@${offsetMs}ms:${r.snap?.stage}/${r.finalAvatar}@${r.settledAtMs}ms`)
          }
        }
      }
      check(
        failures === 0,
        `10l post-budget mid-download stalls (90 ms chunks across ${stallCases.length * offsets.length} offset runs) fall back to style-c with 0 false Retry cards (failures=${failures}${failNotes.length ? ' [' + failNotes.slice(0, 4).join(', ') + ']' : ''})`,
      )
    }

    // 10m: One-time connection reset at 8 MB AFTER base budget across poll offsets -> Phase 1 retry equips player-one with 0 false Retry cards!
    {
      const resetCases = [
        { name: 'desktop-2.4mbps-reset-90ms', mbps: 2.4, phone: false, stepMs: 90 },
        { name: 'desktop-2.4mbps-reset-250ms', mbps: 2.4, phone: false, stepMs: 250 },
        { name: 'phone-1.6mbps-reset-90ms', mbps: 1.6, phone: true, stepMs: 90 },
      ] as const
      const offsets = [0, 40, 110, 190]
      let failures = 0
      const failNotes: string[] = []
      for (const sc of resetCases) {
        for (const offsetMs of offsets) {
          const r = await runBootGateBandwidthScenario({
            mbps: sc.mbps,
            phone: sc.phone,
            worldStageMs: offsetMs,
            resetOnceAtBytes: { 'player-one': 8 * MB },
            stepMs: sc.stepMs,
            gatePollMs: 40,
            clockStepMs: 20,
            maxVirtualMs: 140_000,
          })
          const ok = Boolean(r.snap?.stage === 'ready' && r.snap.ready && !r.requiredFailureCalled)
            && r.finalAvatar === 'player-one' && r.finalClaim === 'skinned'
          if (!ok) {
            failures++
            failNotes.push(`${sc.name}@${offsetMs}ms:${r.snap?.stage}/${r.finalAvatar}@${r.settledAtMs}ms`)
          }
        }
      }
      check(
        failures === 0,
        `10m post-budget one-time connection reset at 8 MB (across ${resetCases.length * offsets.length} offset runs) recovers player-one with 0 false Retry cards (failures=${failures}${failNotes.length ? ' [' + failNotes.slice(0, 4).join(', ') + ']' : ''})`,
      )
    }
  }

  // ── 11. Blocker #2: boot-gate treats playerReady=false as required failure; playerReady=true + nearbyReady=false stays optional ──
  console.log('\n11. BootGate treats playerReady=false as required failure while keeping missing nearby/backup optional')
  {
    const baseGateDeps = (ensureCharactersReady: Parameters<typeof createBootGate>[0]['ensureCharactersReady']) => {
      let requiredFailureCalled = false
      const gate = createBootGate({
        enabled: true,
        pollMs: 5,
        stageTimeoutMs: 5_000,
        getSpawnCenterCells: () => [0, 17, 0],
        checkWorldSectors: () => ({ ready: 4, total: 4, share: 1, done: true }),
        isSurveyReady: () => true,
        ensureMainTiles: async () => true,
        ensureFurniture: async () => true,
        ensureMoverCollision: async () => true,
        awaitHuskWarm: async () => true,
        ensureStreetReady: async () => true,
        ensureCharactersReady,
        awaitUiReady: async () => ({ realmUi: true, playHud: true }),
        soundEnabled: false,
        awaitAudioReady: async () => true,
        warmBootAndFirst5mShaders: async () => {},
        getShaderStatus: () => ({ ready: true, skipped: false, compiled: 1, total: 1, latePipelineCompiles: 0 }),
        runHiddenWarmupFrames: async (n) => n,
        waitGpuWorkDone: async () => {},
        markPipelinesReadyFinal: () => {},
        loader: { step() {}, stageProgress() {}, fail() {} },
        onRequiredFailure: () => { requiredFailureCalled = true },
      })
      return { gate, wasRequiredFailureCalled: () => requiredFailureCalled }
    }

    // 11a: playerReady=false MUST fail the boot gate as required (never dismiss into invisible gameplay!)
    let attemptNo = 0
    const { gate: failGate, wasRequiredFailureCalled } = baseGateDeps(async () => {
      attemptNo++
      if (attemptNo === 1) {
        return {
          ready: false,
          playerReady: false,
          backupReady: false,
          nearbyReady: false,
          usedBackupForPlayer: false,
          rosterFallback: true,
          timedOut: true,
          playerAvatar: null,
          backupAvatar: null,
          preloadedNearby: [],
          failedSkins: ['player-one', 'style-c'],
        }
      }
      return {
        ready: true,
        playerReady: true,
        backupReady: true,
        nearbyReady: true,
        usedBackupForPlayer: false,
        rosterFallback: false,
        timedOut: false,
        playerAvatar: 'player-one',
        backupAvatar: 'style-c',
        preloadedNearby: ['resident-01-tech-founder'],
        failedSkins: [],
      }
    })
    const failSnap = await failGate.run()
    failGate.markDismissed()
    const afterDismissSnap = failGate.snapshot()
    check(
      failSnap.stage === 'failed' && !failSnap.ready && failSnap.failed && !afterDismissSnap.dismissed
        && wasRequiredFailureCalled() && failSnap.requiredFailed.length > 0
        && failSnap.diagnostics.some((d) => d.severity === 'required' && d.subsystem.startsWith('characters')),
      `playerReady=false surfaces as required BootGate failure and refuses dismissal (stage=${failSnap.stage}, requiredFailed=${JSON.stringify(failSnap.requiredFailed)})`,
    )
    const recoveredSnap = await failGate.retry({ onlyFailed: true })
    check(
      recoveredSnap.stage === 'ready' && recoveredSnap.ready && !recoveredSnap.failed && recoveredSnap.requiredFailed.length === 0,
      `retry({ onlyFailed: true }) recovers from required characters-player failure (stage=${recoveredSnap.stage}, attempt=${recoveredSnap.attempt})`,
    )

    // 11b: playerReady=true with nearbyReady=false stays optional (degraded playable startup allowed)
    const { gate: optGate, wasRequiredFailureCalled: optReqCalled } = baseGateDeps(async () => ({
      ready: false,
      playerReady: true,
      backupReady: true,
      nearbyReady: false,
      usedBackupForPlayer: false,
      rosterFallback: false,
      timedOut: false,
      playerAvatar: 'player-one',
      backupAvatar: 'style-c',
      preloadedNearby: [],
      failedSkins: ['resident-01-tech-founder'],
    }))
    const optSnap = await optGate.run()
    check(
      optSnap.stage === 'ready' && optSnap.ready && !optSnap.failed && !optReqCalled()
        && optSnap.requiredFailed.length === 0 && optSnap.degraded.includes('characters'),
      `playerReady=true + nearbyReady=false remains optional degradation (stage=${optSnap.stage}, degraded=${JSON.stringify(optSnap.degraded)})`,
    )
  }

  // ── 12. Blocker #3: Drawable nearbyReady (no clip-phone lie), <= 8 phone models at handoff, no nearby starvation ──
  console.log('\n12. Drawable nearbyReady (phoneRead clip/donor), <= 8 phone handoff cap, and non-starved nearby skins')
  {
    // 12a: A nearby pedestrian holding a phone (p.reading=1) must NOT report nearbyReady=true if clip-phone blocks drawing,
    // and when courier donor is available, prepareInitialClips bakes phoneRead so claim() returns 'skinned' on frame 1!
    setBudgetTier('phone')
    const phonePed = { seed: 303, sfResident: true, reading: 1, at: [15, 0, -60] as [number, number, number], yaw: 0 }
    {
      const { device } = createTrackingDevice()
      const march = makeMockMarch(device)
      const realFolk = await people(device, 'rgba8unorm', march)
      realFolk.from.push(() => [ownPlayer, phonePed])
      // Fail npc-s03-doorsmash-rider so phoneRead donor cannot load: ped is declined with clip-phone!
      globalThis.fetch = async (url, init) => {
        if (String(url).endsWith('/npc-s03-doorsmash-rider.chr')) return { ok: false, status: 503 } as unknown as Response
        return serveLocal(url, init)
      }
      const avatar = createAvatarController({
        device,
        march,
        folk: realFolk,
        me: makeMockMe(),
        hud: makeMockHud(),
        canvas: makeMockCanvas(),
        query: new URLSearchParams(''),
        sfResidents: true,
        defaultResidentSkins: true,
        defaultPlayerAvatar: 'player-one',
        phone: true,
        getCharPbrLod: () => 'med',
        resetTaa() {},
      })
      const status = await avatar.ensureInitialReady!({
        timeoutMs: 10_000,
        collectNearbyPeople: () => ({ people: [phonePed], eye: folkView.eye, forward: folkView.forward }),
      })
      realFolk.prepare(folkTarget, folkView, 0)
      const claimBlocked = realFolk.characters?.claim(phonePed)
      check(
        claimBlocked === 'hidden' && !status.nearbyReady,
        `nearby ped blocked by missing phoneRead donor reports nearbyReady=false (claim=${claimBlocked}, nearbyReady=${status.nearbyReady})`,
      )
      realFolk.destroy?.()
    }
    {
      const { device } = createTrackingDevice()
      const march = makeMockMarch(device)
      const realFolk = await people(device, 'rgba8unorm', march)
      realFolk.from.push(() => [ownPlayer, phonePed])
      globalThis.fetch = serveLocal
      const avatar = createAvatarController({
        device,
        march,
        folk: realFolk,
        me: makeMockMe(),
        hud: makeMockHud(),
        canvas: makeMockCanvas(),
        query: new URLSearchParams(''),
        sfResidents: true,
        defaultResidentSkins: true,
        defaultPlayerAvatar: 'player-one',
        phone: true,
        getCharPbrLod: () => 'med',
        resetTaa() {},
      })
      const status = await avatar.ensureInitialReady!({
        timeoutMs: 10_000,
        collectNearbyPeople: () => ({ people: [phonePed], eye: folkView.eye, forward: folkView.forward }),
      })
      realFolk.prepare(folkTarget, folkView, 0)
      const ownClaim = realFolk.characters?.claim(ownPlayer)
      const phonePedClaim = realFolk.characters?.claim(phonePed)
      const st = avatar.status()
      check(
        status.ready && status.nearbyReady && ownClaim === 'skinned' && phonePedClaim === 'skinned'
          && !st.declined['clip-phone'] && st.loadedModels.length <= PHONE_MAX_CHAR_MODELS,
        `phone-reading nearby ped preloads courier donor + phoneRead clip and draws on frame 1 (claim=${phonePedClaim}, models=${st.loadedModels.length}/${PHONE_MAX_CHAR_MODELS}, declined=${JSON.stringify(st.declined)})`,
      )
      realFolk.destroy?.()
    }

    // 12b: Crowded phone street with 12 distinct residents + 2 warmup frames stays STRICTLY <= PHONE_MAX_CHAR_MODELS (8) at handoff!
    {
      const { device } = createTrackingDevice()
      const march = makeMockMarch(device)
      const crowdedPeds = Array.from({ length: 12 }, (_, i) => ({
        seed: 1000 + i * 73,
        sfResident: true,
        at: [(i - 6) * 12, 0, -50 - (i % 4) * 20] as [number, number, number],
        yaw: 0,
      }))
      const realFolk = await people(device, 'rgba8unorm', march)
      realFolk.from.push(() => [ownPlayer, ...crowdedPeds])
      globalThis.fetch = serveLocal
      const avatar = createAvatarController({
        device,
        march,
        folk: realFolk,
        me: makeMockMe(),
        hud: makeMockHud(),
        canvas: makeMockCanvas(),
        query: new URLSearchParams(''),
        sfResidents: true,
        defaultResidentSkins: true,
        defaultPlayerAvatar: 'player-one',
        phone: true,
        getCharPbrLod: () => 'med',
        resetTaa() {},
      })
      const status = await avatar.ensureInitialReady!({
        timeoutMs: 10_000,
        collectNearbyPeople: () => ({ people: crowdedPeds, eye: folkView.eye, forward: folkView.forward }),
      })
      // Simulate 2 hidden warmup frames + first controllable frame (just like boot-gate Stage 3 -> handoff).
      for (let f = 0; f < 3; f++) {
        realFolk.prepare(folkTarget, folkView, f * 0.016)
        await flushAsync(8)
      }
      const st = avatar.status()
      check(
        status.ready && st.loadedModels.length <= PHONE_MAX_CHAR_MODELS && st.drawnInstances >= 2,
        `crowded phone street stays <= ${PHONE_MAX_CHAR_MODELS} models at handoff (${st.loadedModels.length}/${PHONE_MAX_CHAR_MODELS}, drawnInstances=${st.drawnInstances})`,
      )
      realFolk.destroy?.()
    }

    // 12c: A hung/slow optional backup (`style-c`) after `player-one` equips must NOT starve nearby pedestrian skins to 0!
    {
      const { device } = createTrackingDevice()
      const march = makeMockMarch(device)
      const peds = makeSpawnPeds().slice(0, 3)
      const realFolk = await people(device, 'rgba8unorm', march)
      realFolk.from.push(() => [ownPlayer, ...peds])
      globalThis.fetch = async (url, init) => {
        if (String(url).endsWith('/style-c.chr')) return abortableHang(init?.signal)
        return serveLocal(url, init)
      }
      const avatar = createAvatarController({
        device,
        march,
        folk: realFolk,
        me: makeMockMe(),
        hud: makeMockHud(),
        canvas: makeMockCanvas(),
        query: new URLSearchParams(''),
        sfResidents: true,
        defaultResidentSkins: true,
        defaultPlayerAvatar: 'player-one',
        phone: true,
        preloadTimeouts: { totalMs: 400 },
        getCharPbrLod: () => 'med',
        resetTaa() {},
      })
      const status = await avatar.ensureInitialReady!({
        timeoutMs: 400,
        collectNearbyPeople: () => ({ people: peds, eye: folkView.eye, forward: folkView.forward }),
      })
      realFolk.prepare(folkTarget, folkView, 0)
      const ownClaim = realFolk.characters?.claim(ownPlayer)
      const drawnPeds = peds.filter((p) => realFolk.characters?.claim(p) === 'skinned').length
      check(
        status.playerReady && status.nearbyReady && !status.backupReady
          && ownClaim === 'skinned' && drawnPeds >= 1 && status.preloadedNearby.length >= 1,
        `slow/hung backup after player-one loads does NOT starve nearby peds (playerReady=${status.playerReady}, nearbyReady=${status.nearbyReady}, drawnPeds=${drawnPeds}, preloaded=${status.preloadedNearby.length})`,
      )
      realFolk.destroy?.()
    }

    // 12d: While player-one is hung in the background under its decoupled 60 s timeout, `claim()` MUST still stream newly appearing residents!
    {
      const { device } = createTrackingDevice()
      const march = makeMockMarch(device)
      const initialPed = { seed: 101, sfResident: true, at: [-15, 0, -60] as [number, number, number], yaw: 0 }
      const latePed = { seed: 999, sfResident: true, at: [10, 0, -55] as [number, number, number], yaw: 0 }
      let activePeople = [ownPlayer, initialPed]
      const realFolk = await people(device, 'rgba8unorm', march)
      realFolk.from.push(() => activePeople)
      globalThis.fetch = async (url, init) => {
        if (String(url).endsWith('/player-one.chr')) return abortableHang(init?.signal)
        return serveLocal(url, init)
      }
      const avatar = createAvatarController({
        device,
        march,
        folk: realFolk,
        me: makeMockMe(),
        hud: makeMockHud(),
        canvas: makeMockCanvas(),
        query: new URLSearchParams(''),
        sfResidents: true,
        defaultResidentSkins: true,
        defaultPlayerAvatar: 'player-one',
        phone: true,
        preloadTimeouts: { playerGateWaitMs: 60, charFetchMs: 60_000, totalMs: 2_000 },
        getCharPbrLod: () => 'med',
        resetTaa() {},
      })
      const status = await avatar.ensureInitialReady!({
        timeoutMs: 2_000,
        collectNearbyPeople: () => ({ people: [initialPed], eye: folkView.eye, forward: folkView.forward }),
      })
      // Now a new pedestrian walks into view while player-one is STILL hung in the background!
      activePeople = [ownPlayer, initialPed, latePed]
      for (let f = 0; f < 4; f++) {
        realFolk.prepare(folkTarget, folkView, f * 0.016)
        await flushAsync(8)
      }
      const lateClaim = realFolk.characters?.claim(latePed)
      const st = avatar.status()
      check(
        status.usedBackupForPlayer && status.playerAvatar === 'style-c'
          && lateClaim === 'skinned' && st.loadedModels.length <= PHONE_MAX_CHAR_MODELS,
        `hung background player-one does NOT block lazy claim() for newly arriving ped (lateClaim=${lateClaim}, models=${st.loadedModels.length}/${PHONE_MAX_CHAR_MODELS})`,
      )
      realFolk.destroy?.()
    }

    // 12e: Delayed phone fetches + live `claim()` ticking during boot MUST stay strictly <= PHONE_MAX_CHAR_MODELS (8)!
    {
      const { device } = createTrackingDevice()
      const march = makeMockMarch(device)
      const crowdedPeds = Array.from({ length: 12 }, (_, i) => ({
        seed: 2000 + i * 97,
        sfResident: true,
        at: [(i - 6) * 10, 0, -45 - (i % 3) * 18] as [number, number, number],
        yaw: 0,
      }))
      const realFolk = await people(device, 'rgba8unorm', march)
      realFolk.from.push(() => [ownPlayer, ...crowdedPeds])
      globalThis.fetch = async (url, init) => {
        await new Promise((r) => setTimeout(r, 20))
        return serveLocal(url, init)
      }
      const avatar = createAvatarController({
        device,
        march,
        folk: realFolk,
        me: makeMockMe(),
        hud: makeMockHud(),
        canvas: makeMockCanvas(),
        query: new URLSearchParams(''),
        sfResidents: true,
        defaultResidentSkins: true,
        defaultPlayerAvatar: 'player-one',
        phone: true,
        getCharPbrLod: () => 'med',
        resetTaa() {},
      })
      let ticking = true
      const tickLoop = (async () => {
        let t = 0
        while (ticking) {
          realFolk.prepare(folkTarget, folkView, t)
          t += 0.016
          await new Promise((r) => setTimeout(r, 8))
        }
      })()
      const status = await avatar.ensureInitialReady!({
        timeoutMs: 10_000,
        collectNearbyPeople: () => ({ people: crowdedPeds, eye: folkView.eye, forward: folkView.forward }),
      })
      ticking = false
      await tickLoop
      for (let f = 0; f < 3; f++) {
        realFolk.prepare(folkTarget, folkView, 5 + f * 0.016)
        await flushAsync(8)
      }
      const st = avatar.status()
      check(
        status.ready && st.loadedModels.length <= PHONE_MAX_CHAR_MODELS && st.drawnInstances >= 2,
        `delayed phone boot + concurrent claim() stays <= ${PHONE_MAX_CHAR_MODELS} models (${st.loadedModels.length}/${PHONE_MAX_CHAR_MODELS}, drawnInstances=${st.drawnInstances})`,
      )
      realFolk.destroy?.()
    }
  }
} finally {
  ;(globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = prevCreateBitmap
  globalThis.fetch = prevFetch
}

console.log(`\ninitial-character-preload: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
