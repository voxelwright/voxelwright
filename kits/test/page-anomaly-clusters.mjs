// Focused regression checks for #304 step 3 (page-side and detector anomaly clusters):
//   1. physics_explosion: deliberate alive.place() (sync + async-lagged), mount, summon, teleport/visit
//      must reset the detector reference without firing; real unannounced >20 m jumps must still fire.
//   2. pedestrian_glitch: interior NPCs in synthesizeInteriorBlueprint & fitBlueprintToWalkIn (including
//      narrow SF walk-in rooms) must never place worker-main/worker-cook or any pair closer than 0.70 m.
//   3. vehicle_overlap: parked & spawned cars must stay clear of tramLines and cable-car lines (both
//      when transit.json is already loaded and when it arrives after initial parking), and one-way
//      kerb parking must face with traffic while dropping divided-boulevard center-median slots.
//   4. hud_overlap:
//      - 440x755 portrait phone: #realm .cue.on must stay clear of center #aim reticle.
//      - 1280x720 desktop (/city) driving: #hud vs [data-panel="summon"] button, #hud vs #card,
//        and #tools vs [data-panel="drive-hud"] must have 0 overlaps.
//   5. minimap double (N) compass badge: shotBuffer while turning must render exactly one (N) badge
//      on #minimap (never duplicating a live 2D .mm-ov canvas with a stale <img> clone).
//
// Usage:
//   node kits/test/page-anomaly-clusters.mjs [--node-only] [--browser-only] [--dist /tmp/dist-sf-304-qa] [--shots-dir DIR]
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateSync } from 'node:zlib'
import { createRecorder } from '../../engine/page/recorder.ts'
import { getInteriorModuleKit } from '../../engine/page/interior-modules.ts'
import { synthesizeInteriorBlueprint } from '../../engine/page/interior-blueprint.ts'
import { buildWalkInShellEdit, fitBlueprintToWalkIn, fitWalkInFootprint, walkInLocalToWorld } from '../../engine/page/walkin-interiors.ts'
import * as streetMod from '../open-world/street/index.ts'
import { arg, chrome, has, serve, shotBuffer, still } from '../../engine/test/kit.mjs'

const nodeOnly = has('node-only')
const browserOnly = has('browser-only')
const distArg = arg('dist', '')
const shotsDir = arg('shots-dir', '')
const prefix = arg('prefix', 'after')
if (shotsDir) mkdirSync(shotsDir, { recursive: true })

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

/** Minimal pure-Node 8-bit RGBA/RGB PNG decoder (for pixel-level minimap compass badge detection). */
export function decodePng(buf) {
  const sig = '89504e470d0a1a0a'
  if (buf.subarray(0, 8).toString('hex') !== sig) throw new Error('not a PNG')
  let off = 8, width = 0, height = 0, bitDepth = 0, colorType = 0
  const idat = []
  while (off < buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.subarray(off + 4, off + 8).toString('ascii')
    const data = buf.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
    off += 12 + len
  }
  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`unsupported PNG format depth=${bitDepth} colorType=${colorType}`)
  }
  const bpp = colorType === 6 ? 4 : 3
  const stride = width * bpp
  const raw = inflateSync(Buffer.concat(idat))
  const out = new Uint8Array(width * height * 4)
  const prev = new Uint8Array(stride)
  const cur = new Uint8Array(stride)
  const paeth = (a, b, c) => {
    const p = a + b - c
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
  }
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)]
    const rowOff = y * (stride + 1) + 1
    for (let i = 0; i < stride; i++) {
      const x = raw[rowOff + i]
      const a = i >= bpp ? cur[i - bpp] : 0
      const b = prev[i]
      const c = i >= bpp ? prev[i - bpp] : 0
      if (f === 0) cur[i] = x
      else if (f === 1) cur[i] = (x + a) & 255
      else if (f === 2) cur[i] = (x + b) & 255
      else if (f === 3) cur[i] = (x + ((a + b) >> 1)) & 255
      else if (f === 4) cur[i] = (x + paeth(a, b, c)) & 255
      else throw new Error(`unknown PNG filter ${f}`)
    }
    prev.set(cur)
    for (let x = 0; x < width; x++) {
      const s = x * bpp, d = (y * width + x) * 4
      out[d] = cur[s]
      out[d + 1] = cur[s + 1]
      out[d + 2] = cur[s + 2]
      out[d + 3] = bpp === 4 ? cur[s + 3] : 255
    }
  }
  return { width, height, data: out }
}

/**
 * Counts circular dark-disc + white-ring '(N)' compass badges along the minimap perimeter
 * inside a full-page PNG screenshot. Returns `{ count, centers }` in image pixel coordinates.
 */
export function countMinimapCompassBadges(pngBuf, mmRectCss, dpr) {
  const { width, height, data } = decodePng(pngBuf)
  const x0 = Math.max(0, Math.floor((mmRectCss.left - 8) * dpr))
  const y0 = Math.max(0, Math.floor((mmRectCss.top - 8) * dpr))
  const x1 = Math.min(width - 1, Math.ceil((mmRectCss.right + 8) * dpr))
  const y1 = Math.min(height - 1, Math.ceil((mmRectCss.bottom + 8) * dpr))
  const innerX0 = (mmRectCss.left + 18) * dpr
  const innerX1 = (mmRectCss.right - 18) * dpr
  const innerY0 = (mmRectCss.top + 18) * dpr
  const innerY1 = (mmRectCss.bottom - 18) * dpr
  const r = (mmRectCss.width < 160 ? 7.2 : 8.5) * dpr

  const lumaAt = (px, py) => {
    const ix = Math.round(px), iy = Math.round(py)
    if (ix < 0 || ix >= width || iy < 0 || iy >= height) return 255
    const idx = (iy * width + ix) * 4
    return data[idx] * 0.299 + data[idx + 1] * 0.587 + data[idx + 2] * 0.114
  }

  const hits = []
  const step = Math.max(1, Math.round(dpr))
  for (let y = y0 + Math.ceil(r); y <= y1 - Math.ceil(r); y += step) {
    for (let x = x0 + Math.ceil(r); x <= x1 - Math.ceil(r); x += step) {
      // Only check along the perimeter band where the N compass badge glides (never the center player arrow)
      if (x > innerX0 && x < innerX1 && y > innerY0 && y < innerY1) continue
      // Inside a circular black '#0d1117' disc with white 'N' glyph and bright white rim:
      // 1) Ring at radius r must be bright around most of the circumference.
      let ringBright = 0
      const ringN = 16
      for (let k = 0; k < ringN; k++) {
        const a = (k * Math.PI * 2) / ringN
        // Sample max brightness within +-1.2px of ring radius
        let best = 0
        for (const dr of [-1.2, 0, 1.2]) {
          const l = lumaAt(x + Math.cos(a) * (r + dr), y + Math.sin(a) * (r + dr))
          if (l > best) best = l
        }
        if (best >= 135) ringBright++
      }
      if (ringBright < 11) continue
      // 2) Dark disc interior (annulus ~0.68*r) must be predominantly very dark (#0d1117 ~ luma 16).
      let innerDark = 0
      for (let k = 0; k < 16; k++) {
        const a = (k * Math.PI * 2) / 16
        const l = lumaAt(x + Math.cos(a) * (r * 0.68), y + Math.sin(a) * (r * 0.68))
        if (l <= 48) innerDark++
      }
      if (innerDark < 11) continue
      // 3) Core must have bright white pixels (the 'N' letter) AND dark pixels beside it.
      let coreWhite = 0, coreDark = 0
      const cr = Math.max(2, Math.round(r * 0.48))
      for (let dy = -cr; dy <= cr; dy += step) {
        for (let dx = -cr; dx <= cr; dx += step) {
          const l = lumaAt(x + dx, y + dy)
          if (l >= 165) coreWhite++
          else if (l <= 45) coreDark++
        }
      }
      if (coreWhite < 2 || coreDark < 2) continue
      hits.push({ x, y, score: ringBright + innerDark })
    }
  }

  // Non-maximum suppression into distinct badges separated by >= 0.85 * r (overlapping ghost badges are ~1.0-1.5*r apart)
  hits.sort((a, b) => b.score - a.score)
  const centers = []
  const minSep = r * 0.85
  for (const h of hits) {
    if (centers.some((c) => Math.hypot(c.x - h.x, c.y - h.y) < minSep)) continue
    centers.push({ x: Math.round(h.x), y: Math.round(h.y) })
  }
  return { count: centers.length, centers }
}

const isMain = fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? '')

if (isMain && !browserOnly) {
  // ── Cluster 1: physics_explosion misfires on deliberate placement ───────────
  console.log('1. physics_explosion: deliberate moves reset reference; real jumps still fire')
  {
    const car = { id: 42, name: 'sports coupe', alive: true, state: { speed: 120 }, motor: { front: 0 }, size: [46, 14, 20] }
    let pos = [1000, 42, 2000]
    let mounted = car
    const alive = {
      riding: car,
      things: [car],
      struck: [],
      damage() { return null },
      where(t) { return t === car ? { at: [pos[0], pos[1], pos[2]], rot: [0, 0, 0, 1], front: [1, 0, 0] } : null },
      place(t, at) {
        // Note: simulate real async mover worker — position updates on a later tick, not synchronously!
        void t; void at
      },
      mount(t) { mounted = t; alive.riding = t },
    }
    const rec = createRecorder({
      build: 'test',
      localRealm: null,
      bay: false,
      env: () => ({}),
      release: async () => null,
      gpuFaults: () => [],
      input: { top: 'moving', held: () => false, live: () => false, stick: [0, 0], thumb: null },
      pose: { x: 100, y: 4.2, z: 200, yaw: 0, pitch: 0 },
      fov: () => 1.1,
      view: () => ({ eye: [100, 5, 200], forward: [1, 0, 0] }),
      march: { rain: 0, day: 1 },
      me: { on: false, feet: null, figure: null },
      alive,
      street: () => null,
      worldStats: () => ({ wanted: 0, stale: 0, ready: 0, poolUsed: 0, poolWords: 0, full: 0, crashed: 0 }),
      mended: () => ({ movers: 0, makers: 0 }),
      tileFails: () => 0,
      perf: () => ({ frameMs: 16, gpuMs: 8, cpuMs: 4, scale: 1, bodies: 1, loose: 0, burning: 0, resting: false, paused: false, mapOpen: false, firstStill: false }),
      settings: () => ({ hour: 12, rain: 0, fog: 0, graphics: 'high', hud: 'wheel' }),
      clock: () => 12,
      groundAt: () => 40,
      topAt: () => 6,
      worldKind: () => 0,
      whereLabel: () => 'Fremont St',
      endpointBase: null,
      crashBlackbox: false,
    })

    const explosions = () => rec.anomalies.filter((a) => a.kind === 'physics_explosion')

    // Warm up lastRidePos
    let t = 1000
    rec.frame(0.016, 16, t)
    t += 120
    pos = [1010, 42, 2000]
    rec.frame(0.016, 16, t)
    check(explosions().length === 0, 'baseline driving has 0 physics_explosion')

    // Case 1a: synchronous alive.place() (car moves 60 m immediately)
    alive.place(car, [1600, 42, 2000], [0, 0, 0, 1])
    pos = [1600, 42, 2000]
    t += 120
    rec.frame(0.016, 16, t)
    check(explosions().length === 0, `sync alive.place() (+60 m) triggers 0 physics_explosion (got ${explosions().length})`)

    // Case 1b: async mover-lagged alive.place() (worker replies 1 fast-tick LATER, plus kick velocity offset)
    alive.place(car, [2500, 42, 2000], [0, 0, 0, 1])
    // Mover hasn't replied yet on first fast check — still at old pos!
    t += 120
    rec.frame(0.016, 16, t)
    // Mover replies on next fast check (plus ~32 cells kick displacement)
    pos = [2532, 42, 2000]
    t += 120
    rec.frame(0.016, 16, t)
    check(explosions().length === 0, `async-lagged alive.place() (+93 m) triggers 0 physics_explosion (got ${explosions().length})`)

    // Case 1c: deliberate summon / teleport / district jump event
    rec.event('summon')
    pos = [3300, 42, 2000]
    t += 120
    rec.frame(0.016, 16, t)
    check(explosions().length === 0, `summon event (+80 m) triggers 0 physics_explosion (got ${explosions().length})`)

    rec.event('district_jump')
    pos = [4500, 42, 2000]
    t += 120
    rec.frame(0.016, 16, t)
    check(explosions().length === 0, `district_jump event (+120 m) triggers 0 physics_explosion (got ${explosions().length})`)

    // Case 1d: mount / remount same car at a new spot
    alive.mount(car)
    pos = [5400, 42, 2000]
    t += 120
    rec.frame(0.016, 16, t)
    check(explosions().length === 0, `alive.mount() (+90 m) triggers 0 physics_explosion (got ${explosions().length})`)

    // Case 1e: REAL unannounced physics explosion (+47 m in 120 ms) MUST still fire!
    rec.clear()
    pos = [5400, 42, 2000]
    t += 200
    rec.frame(0.016, 16, t)
    pos = [5860, 180, 2000]
    t += 120
    rec.frame(0.016, 16, t)
    check(explosions().length === 1, `real unannounced jump (+47 m) still fires physics_explosion (got ${explosions().length})`)
  }

  // ── Cluster 2: pedestrian_glitch (two interior workers on one spot) ────────
  console.log('2. pedestrian_glitch: interior NPCs keep >= 0.70 m separation in narrow & wide rooms')
  {
    const categories = ['pizza', 'burger', 'coffee', 'bakery', 'ice_cream', 'restaurant', 'supermarket']
    const fits = [
      { widthM: 4.6, depthM: 5.0, heightM: 3.4, doorLocalX: 2.3 },
      { widthM: 5.4, depthM: 5.6, heightM: 3.4, doorLocalX: 2.7 },
      { widthM: 6.0, depthM: 6.0, heightM: 3.4, doorLocalX: 3.0 },
      { widthM: 7.2, depthM: 7.4, heightM: 3.6, doorLocalX: 3.6 },
      { widthM: 9.2, depthM: 9.4, heightM: 3.8, doorLocalX: 4.6 },
    ]
    let minPairDist = Infinity
    let worstPair = ''
    let totalRooms = 0
    const kit = getInteriorModuleKit()
    const solidOverlaps = []
    for (let s = 1; s <= 12; s++) {
      for (const cat of categories) {
        const bp = synthesizeInteriorBlueprint({
          id: `test-${cat}-${s}`,
          name: `Test ${cat} ${s}`,
          category: cat,
          x: 52800 + s * 13,
          z: 66900 + s * 7,
          widthM: s % 2 === 0 ? 10.5 : 8.8,
          seed: 1000 + s * 37,
        })
        // Check raw blueprint separation AND standing NPC / solid module clearance (#431).
        const boxes = bp.modules.flatMap((m) => {
          const asset = kit[m.kind]
          if (!asset?.solid) return []
          const rot = Math.abs(Math.sin(m.yaw ?? 0)) > 0.5
          const hx = m.collider ? m.collider[0] : (rot ? asset.halfZ : asset.halfX)
          const hz = m.collider ? m.collider[1] : (rot ? asset.halfX : asset.halfZ)
          return [{ x0: m.x - hx, x1: m.x + hx, z0: m.z - hz, z1: m.z + hz, id: m.id, kind: m.kind }]
        })
        for (const npc of bp.npcs) {
          if (npc.role === 'patron_sit') continue
          for (const b of boxes) {
            if (npc.x + 0.28 > b.x0 && npc.x - 0.28 < b.x1 && npc.z + 0.28 > b.z0 && npc.z - 0.28 < b.z1) {
              solidOverlaps.push(`${cat}#${s} ${npc.id} inside ${b.id}(${b.kind})`)
            }
          }
        }
        for (let i = 0; i < bp.npcs.length; i++) {
          for (let j = i + 1; j < bp.npcs.length; j++) {
            const a = bp.npcs[i], b = bp.npcs[j]
            const d = Math.hypot(a.x - b.x, a.z - b.z)
            if (d < minPairDist) { minPairDist = d; worstPair = `raw:${cat}#${s} ${a.id}+${b.id} (${d.toFixed(2)} m)` }
          }
        }
        // Check fitted walk-in rooms across narrow and wide footprints
        for (const f of fits) {
          totalRooms++
          const fitted = fitBlueprintToWalkIn(bp, {
            doorX: 528000, doorZ: 669000, floorYCells: 40, nx: 0, nz: 1,
            widthM: f.widthM, depthM: f.depthM, heightM: f.heightM, doorLocalX: f.doorLocalX,
            box: [0, 0, 0, 100, 40, 100],
          })
          for (let i = 0; i < fitted.npcs.length; i++) {
            for (let j = i + 1; j < fitted.npcs.length; j++) {
              const a = fitted.npcs[i], b = fitted.npcs[j]
              const d = Math.hypot(a.x - b.x, a.z - b.z)
              if (d < minPairDist) {
                minPairDist = d
                worstPair = `walkin(${f.widthM}x${f.depthM}):${cat}#${s} ${a.id}+${b.id} (${d.toFixed(2)} m)`
              }
            }
          }
        }
      }
    }
    check(
      minPairDist >= 0.70,
      `all interior NPC pairs across ${totalRooms} fitted rooms stay >= 0.70 m apart (worst: ${worstPair})`,
    )
    check(
      solidOverlaps.length === 0,
      solidOverlaps.length === 0
        ? `zero standing NPC / solid module overlaps across ${12 * categories.length} synthesized interiors`
        : `${solidOverlaps.length} standing NPC / solid module overlaps (first: ${solidOverlaps[0]})`,
    )

    // Cluster 2b (#397): near-axis facades (within ~8°, |nx|>0.99 or |nz|>0.99) must not carve square
    // shells while contents stay rotated.
    {
      const bldgLand = {
        ground_at: () => 400,
        top_at: () => 7,
        world_kind(cx, cy, cz) {
          if (cx >= 860 && cx <= 1000 && cz >= 1920 && cz <= 2080 && cy >= 400 && cy <= 500) return 8
          return 0
        },
      }
      const ang = 6 * Math.PI / 180
      const tiltedPlace = {
        id: 'walkin-tilt-6deg',
        name: 'Tilted 6deg Cafe',
        category: 'coffee',
        x: 100,
        z: 200,
        nx: Math.cos(ang),
        nz: Math.sin(ang),
        widthM: 8.5,
        heightM: 10,
      }
      const fit = fitWalkInFootprint(tiltedPlace, bldgLand)
      const bp = fit ? fitBlueprintToWalkIn(synthesizeInteriorBlueprint(tiltedPlace, 2), fit) : null
      const edit = fit && bp ? buildWalkInShellEdit(bp, fit) : null

      let airBox = null
      if (edit && edit.words[0] === 5) {
        const count = edit.words[1]
        for (let b = 0; b < count; b++) {
          const o = 2 + b * 7
          const wx0 = edit.words[o], wx1 = edit.words[o + 1]
          const wy0 = edit.words[o + 2], wy1 = edit.words[o + 3]
          const wz0 = edit.words[o + 4], wz1 = edit.words[o + 5]
          const kind = edit.words[o + 6]
          if (kind === 0 && (wx1 - wx0) >= 35 && (wz1 - wz0) >= 35 && (wy1 - wy0) >= 20) {
            airBox = [wx0, wy0, wz0, wx1, wy1, wz1]
            break
          }
        }
      }

      let worstOutCells = 0
      if (fit && bp && airBox) {
        const pts = [
          [0.3, 1.0, fit.depthM - 0.3],
          [fit.widthM - 0.3, 1.0, fit.depthM - 0.3],
          ...bp.modules.map((m) => [m.x, 1.0, m.z]),
          ...bp.npcs.map((n) => [n.x, 1.0, n.z]),
        ]
        for (const [lx, ly, lz] of pts) {
          const [wx, , wz] = walkInLocalToWorld(fit, lx, ly, lz)
          const dx = Math.max(airBox[0] - wx, 0, wx - airBox[3])
          const dz = Math.max(airBox[2] - wz, 0, wz - airBox[5])
          worstOutCells = Math.max(worstOutCells, Math.hypot(dx, dz))
        }
      }
      check(
        Boolean(fit && airBox && Math.abs(fit.nx) === 1 && fit.nz === 0 && worstOutCells === 0),
        `near-axis 6deg facade snaps fit normal before carving & keeps all contents inside carved Edit::Boxes cavity (nx=${fit?.nx.toFixed(4)}, nz=${fit?.nz.toFixed(4)}, worstOut=${worstOutCells.toFixed(2)} cells)`,
      )

      // Direct caller passing an unsnapped tilted WalkInPlacement must NOT silently carve an axis-aligned box
      const manualTilted = {
        doorX: 100, doorZ: 200, floorYCells: 400, nx: Math.cos(ang), nz: Math.sin(ang),
        widthM: 7.0, depthM: 9.0, heightM: 3.6, doorLocalX: 3.5,
        box: [880, 397, 1930, 1020, 437, 2070],
      }
      const manualEdit = buildWalkInShellEdit(fitBlueprintToWalkIn(synthesizeInteriorBlueprint(tiltedPlace, 2), manualTilted), manualTilted)
      check(
        manualEdit.words[0] === 1,
        `unsnapped tilted WalkInPlacement passed directly to buildWalkInShellEdit uses rotated Edit::Runs instead of mismatched Edit::Boxes (tag=${manualEdit.words[0]})`,
      )
    }
  }

  // ── Cluster 3: vehicle_overlap (parked cars inside tram / cable-car tracks) ─
  console.log('3. vehicle_overlap: parked cars stay clear of tram and cable-car track envelopes')
  {
    const hasHelper = typeof streetMod.inTrackEnvelope === 'function'
    check(hasHelper, 'street.ts exports inTrackEnvelope helper')
    if (hasHelper) {
      const tramTrack = [{ p: new Float64Array([0, 0, 5000, 0]), box: [0, 0, 5000, 0] }]
      // Car half-width 10 cells (1.0 m) parked 15 cells (1.5 m) off centerline -> inside 2.7 m streetcar envelope!
      check(
        streetMod.inTrackEnvelope(1000, 15, 10, tramTrack, streetMod.TRAM_TRACK_HALF) === true,
        'inTrackEnvelope flags car 1.5 m from streetcar track centerline',
      )
      // Car parked 30 cells (3.0 m) off centerline -> clear of streetcar track!
      check(
        streetMod.inTrackEnvelope(1000, 30, 10, tramTrack, streetMod.TRAM_TRACK_HALF) === false,
        'inTrackEnvelope allows car 3.0 m from streetcar track centerline',
      )
      // Cable-car track
      const cableTrack = [{ p: new Float64Array([0, 200, 5000, 200]), box: [0, 200, 5000, 200] }]
      check(
        streetMod.inTrackEnvelope(1000, 212, 10, cableTrack, streetMod.CABLE_TRACK_HALF) === true,
        'inTrackEnvelope flags car 1.2 m from cable-car track centerline',
      )
      // Corner / polyline bend clamp check (t clamped to [0, 1])
      check(
        streetMod.inTrackEnvelope(5010, 0, 10, tramTrack, streetMod.TRAM_TRACK_HALF) === true,
        'inTrackEnvelope flags car intruding at track endpoint/bend',
      )
    }

    // Integration check with real street() instance: kerb slot overlapping a tram line must be rejected
    // even when transit.json resolves AFTER the kerb car spawned!
    const origFetch = globalThis.fetch
    const origMatchMedia = globalThis.matchMedia
    const origDocument = globalThis.document
    globalThis.matchMedia = () => ({ matches: false })
    globalThis.document = { documentElement: { classList: { contains: () => false } }, querySelector: () => null }
    let resolveTransit
    const transitPromise = new Promise((r) => { resolveTransit = r })
    const fakeCar = {
      name: 'sedan', kind: 'car', size: [44, 14, 20],
      motor: { front: 0, grip: 1.1, power: 100, top: 420, steer: 0.5, hover: 0, lift: 0, upright: 0, turns: 0, jump: 0, tough: 300, feet: [] },
      body: { palette: [0, 12], runs: '' },
      looks: [{ per: 1, low: [0, 0, 0], size: [44, 14, 20], runs: '', palette: [0, 12] }],
      variants: [{ name: 'red', body: [0, 12], looks: [[0, 12]] }],
    }
    globalThis.fetch = async (url) => {
      const s = String(url)
      if (s.includes('cars/index.json')) {
        return new Response(JSON.stringify({ cars: [{ id: 'sedan', kind: 'car', path: 'sedan.json' }] }), { status: 200 })
      }
      if (s.includes('sedan.json')) {
        return new Response(JSON.stringify(fakeCar), { status: 200 })
      }
      if (s.includes('life/index.json')) {
        return new Response(JSON.stringify({
          life: { '500.0_4249.0': { path: '500.0_4249.0.json' } },
          transit: { path: 'transit.json' },
        }), { status: 200 })
      }
      if (s.includes('500.0_4249.0.json')) {
        // Kerb parking slots (4 numbers per slot: [x, z, yaw*100, mapped]):
        //   8 slots along z=12 (1.2 m off the tram track at z=0) -> MUST spawn before transit.json and be evicted after!
        //   8 slots along z=80 (8.0 m off the tram track) -> MUST stay parked!
        const park = []
        for (let k = 0; k < 8; k++) park.push(500 + k * 70, 12, 0, 1)
        for (let k = 0; k < 8; k++) park.push(500 + k * 70, 80, 0, 1)
        return new Response(JSON.stringify({
          walk: [],
          roads: [[1, 1, 2, 1, 1, [], 0, 0, 180, 2000, 180]],
          park,
          rail: [],
        }), { status: 200 })
      }
      if (s.includes('transit.json')) {
        return transitPromise
      }
      return new Response('{}', { status: 404 })
    }
    try {
      let seconds = 0
      const st = streetMod.street({
        life: new URL('http://fake.local/life/'),
        cars: new URL('http://fake.local/cars/'),
        land: { ground_at: () => 40, feet_at: () => 40, top_at: () => 6, world_kind: () => 0 },
        pieces: { put: () => ({ show() {}, drop() {} }), fine: () => 1, size: () => 0 },
        alive: { things: [], riding: null, spawn: async () => ({ id: 0, alive: false }), place() {}, kick() {}, vanish() {}, where: () => null },
        hud: { notice() {}, cue: () => ({ text: '', remove() {} }), card() {}, panel: () => null },
        input: { held: () => false, live: () => false, always() {}, bind() {} },
        fine: () => true,
        hour: () => 12,
        rain: () => 0,
        clock: () => seconds,
        bodies: () => [],
        feet: () => null,
        shocks: [],
        robotaxis: Promise.resolve([]),
        facePool: { attach: () => ({ get: () => ({ postMessage() {} }), touch() {}, end() {}, live: false }) },
      })
      const view = { eye: [500, 45, 50], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], aspect: 1.5, tanHalf: 0.6 }
      // Pump frames so index.json + 500.0_4249.0.json ingest before transit.json resolves
      for (let i = 0; i < 15; i++) {
        await new Promise((r) => setTimeout(r, 10))
        seconds += 0.05
        st.frame(0.05, view)
      }
      const beforeOnTrack = st.snapshot(750, 12, 400).filter((v) => v.kind === 'parked' && Math.abs(v.z - 12) < 5)
      check(beforeOnTrack.length > 0, `kerb cars spawned along z=12 before transit.json resolved (count=${beforeOnTrack.length})`)
      // Now resolve transit.json with a 400 m streetcar track along z = 0
      resolveTransit(new Response(JSON.stringify({
        routes: [{ ref: 'F', kind: 'tram', lines: [[0, 0, 4000, 0]] }],
      }), { status: 200 }))
      for (let i = 0; i < 15; i++) {
        await new Promise((r) => setTimeout(r, 10))
        seconds += 0.05
        st.frame(0.05, view)
      }
      const onTrack = st.snapshot(750, 12, 400).filter((v) => v.kind === 'parked' && Math.abs(v.z - 12) < 5)
      const offTrack = st.snapshot(750, 80, 400).filter((v) => v.kind === 'parked' && Math.abs(v.z - 80) < 5)
      check(
        onTrack.length === 0 && offTrack.length > 0,
        `late-arriving transit.json evicts kerb cars on tram track while keeping clear kerb cars (onTrack=${onTrack.length}, offTrack=${offTrack.length})`,
      )
      const inTrackApi = typeof st.inTrack === 'function' && st.inTrack(500, 12, 10) === true && st.inTrack(500, 80, 10) === false
      check(inTrackApi, 'street.inTrack(x, z, half) reports track envelope accurately for spawners/summon')
    } finally {
      globalThis.fetch = origFetch
      globalThis.matchMedia = origMatchMedia
      globalThis.document = origDocument
    }
  }

  console.log('3b. parked_heading: one-way parked slots face traffic and skip divided-boulevard medians')
  {
    const hasAlign = typeof streetMod.alignParkedSlot === 'function'
    check(hasAlign, 'street.ts exports alignParkedSlot helper')
    if (hasAlign) {
      const onewayEast = [{ way: 1, flags: 1, p: [0, 200, 2000, 200], highway: 'secondary', layer: 0 }]
      const flippedLeft = streetMod.alignParkedSlot(500, 160, Math.PI, true, onewayEast)
      check(flippedLeft.keep && Math.cos(flippedLeft.yaw) > 0.99, `one-way left-side slot facing west flips to eastbound (keep=${flippedLeft.keep}, cos=${Math.cos(flippedLeft.yaw).toFixed(3)})`)

      const okRight = streetMod.alignParkedSlot(500, 240, 0, false, onewayEast)
      check(okRight.keep && Math.cos(okRight.yaw) > 0.99, `one-way right-side slot facing east stays eastbound (keep=${okRight.keep}, cos=${Math.cos(okRight.yaw).toFixed(3)})`)

      const twoWay = [
        { way: 2, flags: 0, p: [0, 200, 2000, 200], highway: 'residential', layer: 0 },
        { way: 2, flags: 0, p: [2000, 200, 0, 200], highway: 'residential', layer: 0 },
      ]
      const twoWayLeft = streetMod.alignParkedSlot(500, 160, Math.PI, true, twoWay)
      check(twoWayLeft.keep && Math.cos(twoWayLeft.yaw) < -0.99, `two-way left-side slot keeps westbound heading (keep=${twoWayLeft.keep}, cos=${Math.cos(twoWayLeft.yaw).toFixed(3)})`)

      const crossCheck = streetMod.alignParkedSlot(500, 240, 0, false, [
        { way: 3, flags: 1, p: [500, 0, 500, 1000], highway: 'secondary', layer: 0 },
      ])
      check(crossCheck.keep && Math.cos(crossCheck.yaw) > 0.99, `perpendicular one-way cross-street leaves heading untouched (cos=${Math.cos(crossCheck.yaw).toFixed(3)})`)

      const vanNess = [
        { way: 10, flags: 1, p: [100, 0, 100, 2000], highway: 'trunk', layer: 0 }, // southbound (+z)
        { way: 20, flags: 1, p: [270, 2000, 270, 0], highway: 'trunk', layer: 0 }, // northbound (-z)
      ]
      const medianSlot = streetMod.alignParkedSlot(175, 500, -Math.PI / 2, false, vanNess)
      check(medianSlot.keep === false, `divided trunk median slot between opposing carriageways is dropped (keep=${medianSlot.keep})`)
      const outerSlot = streetMod.alignParkedSlot(60, 500, Math.PI / 2, false, vanNess)
      check(outerSlot.keep && Math.sin(outerSlot.yaw) > 0.99, `divided trunk outer right-kerb slot stays southbound (keep=${outerSlot.keep}, sin=${Math.sin(outerSlot.yaw).toFixed(3)})`)

      const motorwaySlot = streetMod.alignParkedSlot(500, 240, 0, false, [
        { way: 30, flags: 1, p: [0, 200, 2000, 200], highway: 'motorway', layer: 0 },
      ])
      check(motorwaySlot.keep === false, `unmapped motorway slot is dropped (keep=${motorwaySlot.keep})`)
    }

    // Verify every square in engine/sf/pilot-life has zero wrong-way mapped one-way slots
    // and zero wrong-way unmapped slots requiring alignment.
    const pilotLifeDir = resolve(fileURLToPath(import.meta.url), '../../../engine/sf/pilot-life')
    let checkedSlots = 0, wrongMapped = 0, wrongUnmapped = 0
    for (const fileName of readdirSync(pilotLifeDir)) {
      if (!fileName.endsWith('.json') || fileName === 'index.json' || fileName === 'transit.json') continue
      const sq = JSON.parse(readFileSync(join(pilotLifeDir, fileName), 'utf8'))
      const rtags = sq.roadTags ?? {}
      const sqRoads = []
      for (const r of sq.roads ?? []) {
        const tag = rtags[String(r[0])] ?? {}
        sqRoads.push({
          way: r[0],
          flags: r[4],
          p: r.slice(7),
          highway: tag.highway,
          bridge: tag.bridge && tag.bridge !== 'no' && tag.bridge !== 'None',
          tunnel: tag.tunnel && tag.tunnel !== 'no' && tag.tunnel !== 'None',
          layer: Number(tag.layer ?? 0) || 0,
        })
      }
      const pk = sq.park ?? []
      for (let i = 0; i + 3 < pk.length; i += 4) {
        checkedSlots++
        const x = pk[i], z = pk[i + 1], yaw = pk[i + 2] / 100, mapped = pk[i + 3] === 1
        // Skip slots sitting inside a carriageway centerline (< 22 cells), which street.ts inLane drops at spawn time.
        let inCarriageway = false
        for (const r of sqRoads) {
          if (r.layer === 0 && !r.bridge && !r.tunnel && streetMod.offLine(r.p, x, z) < 22) { inCarriageway = true; break }
        }
        if (inCarriageway) continue
        const res = streetMod.alignParkedSlot(x, z, yaw, mapped, sqRoads)
        if (!res.keep || Math.cos(res.yaw - yaw) < 0.99) {
          if (mapped) wrongMapped++
          else wrongUnmapped++
        }
      }
    }
    check(
      checkedSlots > 5000 && wrongMapped === 0 && wrongUnmapped === 0,
      `engine/sf/pilot-life has zero wrong-way one-way or median slots (checked=${checkedSlots}, wrongMapped=${wrongMapped}, wrongUnmapped=${wrongUnmapped})`,
    )

    // Integration check with real street(): ingesting an unpatched square with a wrong-way one-way
    // left-side slot and a Van Ness divided-trunk median slot must flip the left slot and drop the median slot.
    const origFetch = globalThis.fetch
    const origMatchMedia = globalThis.matchMedia
    const origDocument = globalThis.document
    globalThis.matchMedia = () => ({ matches: false })
    globalThis.document = { documentElement: { classList: { contains: () => false } }, querySelector: () => null }
    const fakeCar = {
      name: 'sedan', kind: 'car', size: [44, 14, 20],
      motor: { front: 0, grip: 1.1, power: 100, top: 420, steer: 0.5, hover: 0, lift: 0, upright: 0, turns: 0, jump: 0, tough: 300, feet: [] },
      body: { palette: [0, 12], runs: '' },
      looks: [{ per: 1, low: [0, 0, 0], size: [44, 14, 20], runs: '', palette: [0, 12] }],
      variants: [{ name: 'red', body: [0, 12], looks: [[0, 12]] }],
    }
    globalThis.fetch = async (url) => {
      const s = String(url)
      if (s.includes('cars/index.json')) return new Response(JSON.stringify({ cars: [{ id: 'sedan', kind: 'car', path: 'sedan.json' }] }), { status: 200 })
      if (s.includes('sedan.json')) return new Response(JSON.stringify(fakeCar), { status: 200 })
      if (s.includes('life/index.json')) return new Response(JSON.stringify({ life: { '500.0_4249.0': { path: '500.0_4249.0.json' } } }), { status: 200 })
      if (s.includes('500.0_4249.0.json')) {
        // Two opposing trunk carriageways along z (Van Ness style): SB at x=500, NB at x=670.
        // Slot 1 at x=455 (outer right kerb of SB) facing SB (+PI/2) -> keep facing +PI/2.
        // Slot 2 at x=575 (center median of SB) facing NB (-PI/2) -> drop!
        // One-way eastbound street at z=1200 (Turk style):
        // Slot 3 at x=500..900, z=1160 (left kerb, mapped=1) facing WB (PI) -> flip to EB (0)!
        const park = []
        for (let k = 0; k < 6; k++) {
          park.push(455, 300 + k * 70, Math.round((Math.PI / 2) * 100), 0)
          park.push(575, 300 + k * 70, Math.round((-Math.PI / 2) * 100), 0)
          park.push(400 + k * 70, 1135, Math.round(Math.PI * 100), 1)
        }
        return new Response(JSON.stringify({
          walk: [],
          roads: [
            [10, 1, 2, 2, 1, [], 0, 500, 0, 500, 1000],
            [20, 3, 4, 2, 1, [], 0, 670, 1000, 670, 0],
            [30, 5, 6, 3, 1, [], 0, 200, 1200, 1000, 1200],
          ],
          roadTags: {
            '10': { highway: 'trunk', layer: '0', bridge: 'no', tunnel: 'no' },
            '20': { highway: 'trunk', layer: '0', bridge: 'no', tunnel: 'no' },
            '30': { highway: 'secondary', layer: '0', bridge: 'no', tunnel: 'no' },
          },
          park,
          rail: [],
        }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }
    try {
      const st = streetMod.street({
        life: new URL('http://fake.local/life/'),
        cars: new URL('http://fake.local/cars/'),
        land: { ground_at: () => 40, feet_at: () => 40, top_at: () => 6, world_kind: () => 0 },
        pieces: { put: () => ({ show() {}, drop() {} }), fine: () => 1, size: () => 0 },
        alive: { things: [], riding: null, spawn: async () => ({ id: 0, alive: false }), place() {}, kick() {}, vanish() {}, where: () => null },
        hud: { notice() {}, cue: () => ({ text: '', remove() {} }), card() {}, panel: () => null },
        input: { held: () => false, live: () => false, always() {}, bind() {} },
        fine: () => true,
        hour: () => 12,
        rain: () => 0,
        clock: () => 0,
        bodies: () => [],
        feet: () => null,
        shocks: [],
        robotaxis: Promise.resolve([]),
        facePool: { attach: () => ({ get: () => ({ postMessage() {} }), touch() {}, end() {}, live: false }) },
      })
      const view = { eye: [550, 45, 700], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], aspect: 1.5, tanHalf: 0.6 }
      for (let i = 0; i < 15; i++) {
        await new Promise((r) => setTimeout(r, 10))
        st.frame(0.05, view)
      }
      const parkedAll = st.snapshot(550, 700, 1200).filter((v) => v.kind === 'parked')
      const outerSb = parkedAll.filter((v) => Math.abs(v.x - 455) < 5)
      const medianCars = parkedAll.filter((v) => Math.abs(v.x - 575) < 5)
      const turkLeft = parkedAll.filter((v) => Math.abs(v.z - 1135) < 5)
      check(
        outerSb.length > 0 && outerSb.every((v) => Math.sin(v.heading) > 0.99),
        `street() keeps outer southbound trunk cars facing south (count=${outerSb.length})`,
      )
      check(medianCars.length === 0, `street() drops divided-trunk center-median cars (median=${medianCars.length})`)
      check(
        turkLeft.length > 0 && turkLeft.every((v) => Math.cos(v.heading) > 0.99),
        `street() flips wrong-way mapped left-side one-way cars to face eastbound traffic (count=${turkLeft.length})`,
      )
    } finally {
      globalThis.fetch = origFetch
      globalThis.matchMedia = origMatchMedia
      globalThis.document = origDocument
    }
  }
}

if (isMain && !nodeOnly) {
  // ── Clusters 4 & 5 in real Chrome WebGPU (through kit.mjs GPU turn) ───────
  console.log('4 & 5. Real Chrome WebGPU: desktop & portrait HUD overlaps + minimap compass badge')
  const server = await serve('/dev/null')
  const browser = await chrome()
  let sfServer = null
  try {
    // 4a. Desktop /city (1280x720) driving: check #hud vs summon, #hud vs #card, #tools vs drive-hud
    const dCtx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })
    const dPage = await dCtx.newPage()
    await dPage.goto(`${server.url}/city?people=0`, { waitUntil: 'domcontentloaded' })
    await dPage.waitForFunction(() => Boolean(globalThis.engine?.alive && globalThis.engine?.recorder && globalThis.engine?.summonCar), null, { timeout: 60_000 })
    await still(dPage)

    // Summon & mount a sports coupe so #card and [data-panel="drive-hud"] are live while driving!
    // Also verify the summon notice wording on desktop and that it clears on mount (#304, PR #419).
    const mountFlow = await dPage.evaluate(async () => {
      const e = globalThis.engine
      const car = await e.summonCar()
      if (!car) return { mounted: false, noticeBefore: '', noticeAfterMount: '' }
      const noticeBefore = [...document.querySelectorAll('#notices p')].map((p) => p.textContent?.trim() ?? '').join(' | ')
      e.alive.mount(car)
      await new Promise((r) => setTimeout(r, 120))
      const noticeAfterMount = [...document.querySelectorAll('#notices p')].map((p) => p.textContent?.trim() ?? '').join(' | ')
      return { mounted: Boolean(e.alive.riding), noticeBefore, noticeAfterMount }
    })
    check(mountFlow.mounted, 'desktop /city summoned and mounted a car')
    check(
      mountFlow.noticeBefore.includes('press E to drive'),
      `desktop summon notice tells player to press E (got ${JSON.stringify(mountFlow.noticeBefore)})`,
    )
    check(
      !mountFlow.noticeAfterMount.includes('Car delivered nearby'),
      `desktop summon notice clears immediately on mount (remaining: ${JSON.stringify(mountFlow.noticeAfterMount)})`,
    )
    await dPage.waitForTimeout(400)

    // Verify driving notices never overlap [data-panel="stunts"] in either order (stunt-first or notice-first).
    const stuntNotice = await dPage.evaluate(async () => {
      const e = globalThis.engine
      const measure = () => {
        const s = document.querySelector('[data-panel="stunts"]')
        const n = document.querySelector('#notices p')
        if (!s || !n) return { vis: false, overlapPx: -1, stunts: null, notice: null }
        const sVis = s.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) ?? true
        const nVis = n.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) ?? true
        const sr = s.getBoundingClientRect()
        const nr = n.getBoundingClientRect()
        const ox = Math.max(0, Math.min(sr.right, nr.right) - Math.max(sr.left, nr.left))
        const oy = Math.max(0, Math.min(sr.bottom, nr.bottom) - Math.max(sr.top, nr.top))
        return {
          vis: sVis && nVis && sr.width > 0 && nr.width > 0,
          overlapPx: Math.round(ox * oy),
          stunts: [Math.round(sr.left), Math.round(sr.top), Math.round(sr.right), Math.round(sr.bottom)],
          notice: [Math.round(nr.left), Math.round(nr.top), Math.round(nr.right), Math.round(nr.bottom)],
        }
      }
      // Order 1: stunt active, then notice appears
      e.stunts.reset()
      e.stunts.nearMiss({ speedKmh: 96, label: 'Near Miss' })
      e.hud.notice('Notice during active stunt', 4000)
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      const stuntFirst = measure()

      // Order 2: notice already up, then stunt starts
      for (const p of document.querySelectorAll('#notices p')) p.remove()
      e.stunts.reset()
      await new Promise((r) => requestAnimationFrame(r))
      e.hud.notice('Notice before active stunt', 4000)
      await new Promise((r) => requestAnimationFrame(r))
      e.stunts.nearMiss({ speedKmh: 104, label: 'Close Near Miss!' })
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      const noticeFirst = measure()

      for (const p of document.querySelectorAll('#notices p')) p.remove()
      e.stunts.reset()
      return { stuntFirst, noticeFirst }
    })
    check(
      stuntNotice.stuntFirst.vis && stuntNotice.stuntFirst.overlapPx === 0,
      `desktop /city notice steps below active stunts panel (overlapPx=${stuntNotice.stuntFirst.overlapPx}, stunts=${JSON.stringify(stuntNotice.stuntFirst.stunts)}, notice=${JSON.stringify(stuntNotice.stuntFirst.notice)})`,
    )
    check(
      stuntNotice.noticeFirst.vis && stuntNotice.noticeFirst.overlapPx === 0,
      `desktop /city existing notice steps below newly active stunts panel (overlapPx=${stuntNotice.noticeFirst.overlapPx}, stunts=${JSON.stringify(stuntNotice.noticeFirst.stunts)}, notice=${JSON.stringify(stuntNotice.noticeFirst.notice)})`,
    )

    if (shotsDir) {
      const buf = await shotBuffer(dPage)
      const outPath = join(shotsDir, `${prefix}-desktop-drive-hud.png`)
      writeFileSync(outPath, buf)
      console.log(`  shot ${outPath}`)
    }

    // Measure live HUD overlaps directly using the recorder's exact selector & auditHudLayout!
    const desktopHud = await dPage.evaluate(async () => {
      const rec = globalThis.engine.recorder
      // Wait up to 2.5s so passive 0.5 Hz HUD audit runs at least once while driving
      rec.clear()
      await new Promise((r) => setTimeout(r, 2300))
      const hudAnoms = rec.anomalies.filter((a) => a.kind === 'hud_overlap').map((a) => ({
        a: a.detail?.a, b: a.detail?.b, px: a.detail?.overlapPx, rectA: a.detail?.rectA, rectB: a.detail?.rectB,
      }))
      const rect = (sel) => {
        const el = document.querySelector(sel)
        if (!el) return null
        const vis = el.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) ?? true
        const b = el.getBoundingClientRect()
        return { vis, left: Math.round(b.left), top: Math.round(b.top), right: Math.round(b.right), bottom: Math.round(b.bottom), w: Math.round(b.width), h: Math.round(b.height) }
      }
      return {
        hudAnoms,
        hud: rect('#hud'),
        summon: rect('[data-panel="summon"] button'),
        card: rect('#card'),
        tools: rect('#tools'),
        driveHud: rect('[data-panel="drive-hud"]'),
      }
    })
    check(
      desktopHud.hudAnoms.length === 0,
      `desktop /city driving has 0 hud_overlap anomalies (got ${desktopHud.hudAnoms.length}: ${JSON.stringify(desktopHud.hudAnoms)})`,
    )
    await dCtx.close()

    // 4b & 5. Portrait phone (440x755 @ 3x) on SF fast build: #aim vs .cue.on + minimap double (N) badge
    if (distArg) {
      const distDir = resolve(distArg)
      const { createServer } = await import('node:http')
      const { existsSync, statSync } = await import('node:fs')
      const mime = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm', '.png': 'image/png', '.svg': 'image/svg+xml', '.bin': 'application/octet-stream', '.bay': 'application/octet-stream' }
      sfServer = createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1')
        let fp = join(distDir, decodeURIComponent(u.pathname))
        if (existsSync(fp) && statSync(fp).isDirectory()) fp = join(fp, 'index.html')
        if (!existsSync(fp)) { res.writeHead(404); res.end(); return }
        const ext = fp.slice(fp.lastIndexOf('.'))
        res.writeHead(200, { 'Content-Type': mime[ext] ?? 'application/octet-stream' })
        res.end(readFileSync(fp))
      })
      await new Promise((r) => sfServer.listen(0, '127.0.0.1', r))
      const sfPort = sfServer.address().port

      const pCtx = await browser.newContext({
        viewport: { width: 440, height: 755 },
        deviceScaleFactor: 3,
        hasTouch: true,
        isMobile: true,
      })
      const pPage = await pCtx.newPage()
      await pPage.goto(`http://127.0.0.1:${sfPort}/sf/?tier=phone&people=0`, { waitUntil: 'domcontentloaded' })
      await pPage.waitForFunction(() => Boolean(globalThis.engine?.explore && globalThis.engine?.recorder && globalThis.engine?.map), null, { timeout: 60_000 })
      // Take a pre-explore shotBuffer while #minimap is still hidden & .mm-gpu is uninitialized so we prove
      // shotBuffer never poisons .mm-gpu's WebGPU context before map.bin loads (#304).
      await shotBuffer(pPage)
      await pPage.evaluate(() => globalThis.engine.explore.go())
      await pPage.waitForFunction(
        () => !document.documentElement.classList.contains('first')
          && !document.documentElement.classList.contains('entry-going')
          && Boolean(globalThis.engine.map?.ready)
          && Boolean(globalThis.engine.me?.on),
        null,
        { timeout: 60_000 },
      )
      await still(pPage)

      // 4b. Trigger falling Parachute cue (.cue.on) on portrait phone and check #aim vs #realm .cue.on!
      const cueCheck = await pPage.evaluate(async () => {
        const e = globalThis.engine
        // Lift player 85 m into the air on foot so `falling` triggers `.cue.on` (Parachute) while #aim is visible
        if (e.alive.riding) e.alive.mount(null)
        const gx = e.pose.x, gy = e.ground(e.pose.x, e.pose.z), gz = e.pose.z
        const baseY = Number.isFinite(gy) ? gy : e.pose.y
        if (e.me.on) e.me.walk(false)
        e.pose.y = baseY + 85
        e.pose.pitch = -0.25
        e.me.walk(true)
        // Wait up to 6 s for `falling` (> 500 ms aloft) to turn `.cue.on` visible while #aim is shown,
        // then sweep pitch to check #aim clearance and steady placement when `aim-body` briefly hides #aim.
        let bestOverlap = null
        let cueRect = null, aimRect = null, sawCue = false
        let shownCueTop = null, hiddenCueTop = null
        for (let i = 0; i < 100; i++) {
          if (i === 40) e.pose.pitch = -0.35
          if (i === 55) e.pose.pitch = -0.15
          if (i === 70) e.pose.pitch = 0.05
          if (i === 82) e.pose.pitch = 0.2
          await new Promise((r) => setTimeout(r, 60))
          const aim = document.querySelector('#aim')
          const cue = document.querySelector('#realm .cue.on')
          const cueVis = Boolean(cue && cue.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
          if (!cueVis) continue
          const c = cue.getBoundingClientRect()
          const a = aim?.getBoundingClientRect()
          const aimVis = Boolean(aim && aim.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
          if (aimVis && a) {
            sawCue = true
            aimRect = [Math.round(a.left), Math.round(a.top), Math.round(a.right), Math.round(a.bottom)]
            cueRect = [Math.round(c.left), Math.round(c.top), Math.round(c.right), Math.round(c.bottom)]
            if (shownCueTop === null) shownCueTop = Math.round(c.top)
            const ox = Math.min(a.right, c.right) - Math.max(a.left, c.left)
            const oy = Math.min(a.bottom, c.bottom) - Math.max(a.top, c.top)
            if (ox >= 1 && oy >= 1) {
              bestOverlap = { ox: Math.round(ox), oy: Math.round(oy), aimRect, cueRect }
              break
            }
          } else if (sawCue && document.documentElement.classList.contains('aim-body') && hiddenCueTop === null) {
            hiddenCueTop = Math.round(c.top)
          }
        }
        // Return to ground for summon & minimap checks
        e.me.walk(false)
        e.pose.x = gx; e.pose.y = baseY + 2; e.pose.z = gz; e.pose.pitch = -0.1
        e.me.walk(true)
        await new Promise((r) => setTimeout(r, 300))
        const dropOnHidePx = shownCueTop !== null && hiddenCueTop !== null ? hiddenCueTop - shownCueTop : null
        return { sawCue, bestOverlap, aimRect, cueRect, dropOnHidePx }
      })
      if (shotsDir) {
        const buf = await shotBuffer(pPage)
        const outPath = join(shotsDir, `${prefix}-phone-aim-cue.png`)
        writeFileSync(outPath, buf)
        console.log(`  shot ${outPath}`)
      }
      check(
        cueCheck.sawCue && cueCheck.bestOverlap === null && (cueCheck.dropOnHidePx === null || Math.abs(cueCheck.dropOnHidePx) <= 12),
        `portrait phone #realm .cue.on visible, clears #aim, and stays steady on aim-body (sawCue=${cueCheck.sawCue}, overlap=${JSON.stringify(cueCheck.bestOverlap)}, dropOnHidePx=${cueCheck.dropOnHidePx}, aim=${JSON.stringify(cueCheck.aimRect)}, cue=${JSON.stringify(cueCheck.cueRect)})`,
      )

      // 4c. Touch summon notice names no key (no "press E") and no "tap to drive" (#1277), and clears on mount.
      const phoneSummon = await pPage.evaluate(async () => {
        const e = globalThis.engine
        if (e.alive.riding) e.alive.mount(null)
        const car = await e.summonCar()
        if (!car) return { summoned: false, noticeBefore: '', noticeAfterMount: '' }
        const noticeBefore = [...document.querySelectorAll('#notices p')].map((p) => p.textContent?.trim() ?? '').join(' | ')
        e.alive.mount(car)
        await new Promise((r) => setTimeout(r, 120))
        const noticeAfterMount = [...document.querySelectorAll('#notices p')].map((p) => p.textContent?.trim() ?? '').join(' | ')
        e.alive.mount(null)
        return { summoned: true, noticeBefore, noticeAfterMount }
      })
      check(
        phoneSummon.summoned && phoneSummon.noticeBefore.includes('walk up to it') && !/press|tap to drive/i.test(phoneSummon.noticeBefore),
        `portrait phone summon notice uses touch wording, naming no key (got ${JSON.stringify(phoneSummon.noticeBefore)})`,
      )
      check(
        phoneSummon.summoned && !phoneSummon.noticeAfterMount.includes('Car delivered nearby'),
        `portrait phone summon notice clears immediately on mount (remaining: ${JSON.stringify(phoneSummon.noticeAfterMount)})`,
      )

      // 5. Minimap double (N) compass badge while turning smoothly during shotBuffer!
      // Start a continuous yaw rotation so the N badge moves along the rim across frames during capture.
      await pPage.evaluate(() => {
        const e = globalThis.engine
        globalThis.__spinStop = false
        const spin = () => {
          if (globalThis.__spinStop) return
          e.pose.yaw += 0.12
          requestAnimationFrame(spin)
        }
        requestAnimationFrame(spin)
      })
      await pPage.waitForTimeout(150)
      const mmRect = await pPage.evaluate(() => {
        const r = document.querySelector('#minimap')?.getBoundingClientRect()
        return r ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } : null
      })
      let maxBadges = 0
      let worstShot = null
      let worstResult = null
      for (let k = 0; k < 4; k++) {
        const buf = await shotBuffer(pPage)
        const res = mmRect ? countMinimapCompassBadges(buf, mmRect, 3) : { count: -1, centers: [] }
        if (res.count > maxBadges) { maxBadges = res.count; worstShot = buf; worstResult = res }
      }
      await pPage.evaluate(() => { globalThis.__spinStop = true })
      if (shotsDir && worstShot) {
        const outPath = join(shotsDir, `${prefix}-phone-minimap-compass.png`)
        writeFileSync(outPath, worstShot)
        console.log(`  shot ${outPath}`)
      }
      check(
        maxBadges === 1,
        `minimap renders exactly 1 (N) compass badge while turning during shotBuffer (max=${maxBadges}, centers=${JSON.stringify(worstResult?.centers)})`,
      )

      await pCtx.close()
    }
  } finally {
    if (sfServer) sfServer.close()
    await browser.close()
    server.stop()
  }
}

if (isMain) {
  console.log(failures.length ? `\nFAILED (${failures.length}):\n  - ${failures.join('\n  - ')}` : '\nALL CHECKS PASSED')
  process.exit(failures.length ? 1 : 0)
}
