// SF-ism tow-banner click easter eggs (#405), loaded lazily alongside eggs.ts after the park is shown.
// Keeps initial boot bytes untouched while driving all 18 custom SF-ism click spectacles:
// P(doom), Demon time 😈, Goblin mode (voxel Green Goblin on glider + pumpkin bomb blast + video),
// Tokenmaxxing (falling glowing voxel tokens + live animated exponential usage graph),
// SF is cooked, GPU-poor, Feel the AGI, Locked in, Help my pilot is a clanker, Claude-pilled,
// Claude just killed your startup, How much have you raised?, Reaching PMF, Founder mode, Peptides,
// plus Pivot, Hill climbing, and Directionally very bad flight maneuvers.
import type { BannerPlane } from './boards.ts'
import {
  eggForText,
  samplePumpkinBomb,
  SKYSCRAPERS,
  type GoblinAttackPlan,
  type SfismEggKind,
} from './banner-fleet.ts'
import type { Crumbs } from './crumbs.ts'
import type { Picture } from './eggs-pictures.ts'
import type { Look } from './eggs-said.ts'
import { thing } from './fine.ts'
import { SCREEN_SIZE, type Marcher, type View } from './march.ts'
import type { Piece, Pieces } from './pieces.ts'
import type { Puffs } from './puffs.ts'
import type { Skies } from './weather.ts'

export const PDOOM_YOUTUBE_ID = 'MnqLJpgq7jc'
export const GOBLIN_YOUTUBE_ID = 'kBIXaa6efNY'
export const GOBLIN_START_SEC = 41

export const PDOOM_LOOK: Look = {
  hour: 21.8,
  weather: 'clear',
  grade: [1.05, 0.25],
  tint: [1.15, 0.78, 0.60],
}

export const DEMON_LOOK: Look = {
  hour: 23.5,
  weather: 'clear',
  grade: [1.06, 0.28],
  tint: [1.10, 0.68, 0.94],
}

export const GOBLIN_LOOK: Look = {
  hour: 21.5,
  weather: 'clear',
  tint: [0.92, 1.0, 0.92],
}

export interface BannerEggsHost {
  device: GPUDevice
  march: Marcher
  pieces: Pieces
  smoke?: Puffs
  debris?: Crumbs
  view(): View
  planes(): readonly BannerPlane[]
  canvas: HTMLCanvasElement
  laidOn(): HTMLElement
  notice(text: string, ms?: number): void
  mood(m: { grade?: readonly [number, number]; tint?: readonly [number, number, number] } | null): void
  sky: Skies
  fov?(): number
  setFov?(deg: number): void
  overrideScale?(scale: number | null): void
  playVideo(clipId: string, videoId: string, opts: { title: string; look: Look; egg?: string; keepBanner?: boolean; startAt?: number; onError?: () => void }): void
  dressSky(look: Look): void
  undressSky(): void
  startScreenPicture(pic: Picture, opts: { egg: string; look?: Look; durationSec: number }): void
  hasRunningEgg(): boolean
  /** A firework bursts here (cells), for its sound (#648). */
  firework?(at: readonly [number, number, number]): void
}

const STEEL = 12
const LAMP = 15

// Palette indices (march.ts): 16 + hue*10 + tone
// hue: 0=red, 2=orange (36..45), 4=yellow (56..65), 8=green (96..105), 19=violet-purple (206..215)
const GOBLIN_GREEN_HI = STEEL | (100 << 8)
const GOBLIN_GREEN_MID = STEEL | (101 << 8)
const GOBLIN_GREEN_DARK = STEEL | (102 << 8)
const GOBLIN_PURPLE_HI = STEEL | (210 << 8)
const GOBLIN_PURPLE_DARK = STEEL | (211 << 8)
const GLIDER_SILVER = STEEL | (9 << 8)
const GLIDER_DARK = STEEL | (13 << 8)
const GOBLIN_EYE = LAMP | (60 << 8)
const GLIDER_JET = LAMP | (40 << 8)
const PUMPKIN_SHELL = STEEL | (40 << 8)
const PUMPKIN_RIB = STEEL | (41 << 8)
const PUMPKIN_GLOW = LAMP | (40 << 8)
const PUMPKIN_CORE = LAMP | (60 << 8)

/** Builds a recognizable voxel Green Goblin crouched on a swept bat-wing chevron glider (+X nose, +Y up, +Z right). */
function buildGoblinGlider() {
  const size: [number, number, number] = [38, 26, 48]
  const kinds = new Uint16Array(size[0] * size[1] * size[2])
  const set = (x: number, y: number, z: number, k: number) => {
    const ix = Math.round(x), iy = Math.round(y), iz = Math.round(z)
    if (ix >= 0 && iy >= 0 && iz >= 0 && ix < size[0] && iy < size[1] && iz < size[2]) {
      kinds[ix + size[0] * (iz + size[2] * iy)] = k
    }
  }
  const mid = Math.floor(size[2] / 2)

  // 1. Bat-wing chevron glider deck (y = 1..5): swept forward tips, serrated trailing edge, purple trim, fiery rear jets.
  for (let dz = -22; dz <= 22; dz++) {
    const adz = Math.abs(dz)
    const sweep = Math.round(adz * 0.55)
    const xFront = Math.min(36, 22 + sweep - (adz > 17 ? (adz - 17) * 2 : 0))
    const xBack = Math.max(4, 11 + Math.round(adz * 0.35) - (adz % 5 === 0 ? 2 : 0))
    for (let x = xBack; x <= xFront; x++) {
      const edge = x === xFront || x === xBack || adz >= 20
      const k = edge ? GOBLIN_PURPLE_HI : adz < 5 ? GLIDER_DARK : GLIDER_SILVER
      set(x, 3, mid + dz, k)
      if (adz < 15 && x >= xBack + 2 && x <= xFront - 1) set(x, 4, mid + dz, adz < 4 ? GLIDER_DARK : GLIDER_SILVER)
      if (adz < 7 && x >= 11 && x <= 23) set(x, 2, mid + dz, GLIDER_DARK)
    }
  }
  // Forward glider prongs / bat-ears
  for (let x = 24; x <= 32; x++) {
    set(x, 4, mid - 3, GLIDER_SILVER); set(x, 4, mid + 3, GLIDER_SILVER)
    set(x, 5, mid - 3, GOBLIN_PURPLE_HI); set(x, 5, mid + 3, GOBLIN_PURPLE_HI)
  }
  // Twin glowing orange rear jet thrusters
  for (const tz of [mid - 5, mid - 4, mid + 4, mid + 5]) {
    for (let y = 2; y <= 4; y++) {
      for (let x = 7; x <= 11; x++) set(x, y, tz, GLIDER_DARK)
      set(6, y, tz, GLIDER_JET)
      set(5, y, tz, PUMPKIN_CORE)
    }
  }

  // 2. Green Goblin crouched on the glider (y = 5..24)
  // Purple pirate boots planted wide on glider deck
  for (const legZ of [mid - 5, mid + 5]) {
    for (let x = 14; x <= 21; x++) for (let z = legZ - 2; z <= legZ + 2; z++) {
      set(x, 5, z, GOBLIN_PURPLE_HI)
      if (x <= 18) set(x, 6, z, GOBLIN_PURPLE_HI)
      if (x <= 18) set(x, 7, z, GOBLIN_PURPLE_DARK)
    }
    // Green armored shins & thighs bending forward into a crouch
    for (let y = 8; y <= 12; y++) {
      const lx = 16 + Math.round((y - 8) * 0.5)
      for (let x = lx - 1; x <= lx + 2; x++) for (let z = legZ - 1; z <= legZ + 2; z++) {
        set(x, y, z, (x + y) % 2 === 0 ? GOBLIN_GREEN_HI : GOBLIN_GREEN_MID)
      }
    }
  }
  // Purple tunic / waist + green armored torso leaning aggressively forward
  for (let y = 12; y <= 18; y++) {
    const cx = 17 + Math.round((y - 12) * 0.45)
    const halfZ = y >= 16 ? 5 : 4
    for (let x = cx - 2; x <= cx + 3; x++) for (let z = mid - halfZ; z <= mid + halfZ; z++) {
      const tunic = y <= 14 || Math.abs(z - mid) <= 2
      const satchel = Math.abs((z - mid) - (y - 15)) <= 1
      const k = satchel ? GOBLIN_PURPLE_DARK : tunic ? GOBLIN_PURPLE_HI : GOBLIN_GREEN_HI
      set(x, y, z, k)
    }
  }
  // Green Goblin head & fierce grin (x = 18..24, y = 19..24)
  for (let y = 19; y <= 23; y++) {
    for (let x = 18; x <= 24; x++) {
      for (let z = mid - 3; z <= mid + 3; z++) {
        const dist = Math.hypot((x - 21) / 3.4, (y - 21) / 2.6, (z - mid) / 3.2)
        if (dist <= 1.05) set(x, y, z, y === 19 ? GOBLIN_GREEN_DARK : GOBLIN_GREEN_HI)
      }
    }
  }
  // Glowing yellow Goblin eyes & pointy ears
  for (const ez of [mid - 2, mid - 1, mid + 1, mid + 2]) set(24, 21, ez, GOBLIN_EYE)
  for (let i = 0; i < 3; i++) {
    set(20 - i, 21 + Math.floor(i / 2), mid - 4 - i, GOBLIN_GREEN_HI)
    set(20 - i, 21 + Math.floor(i / 2), mid + 4 + i, GOBLIN_GREEN_HI)
  }
  // Long pointed purple Goblin cap streaming backward in the slipstream
  for (let i = 0; i <= 11; i++) {
    const hx = 21 - i
    const hy = 23 + Math.round(Math.sin(i * 0.25) * 1.4) - Math.floor(i / 5)
    const rad = Math.max(0, Math.round(3 - i * 0.25))
    for (let dz = -rad; dz <= rad; dz++) for (let dy = -Math.min(1, rad); dy <= Math.min(1, rad); dy++) {
      set(hx, hy + dy, mid + dz, i % 3 === 0 ? GOBLIN_PURPLE_DARK : GOBLIN_PURPLE_HI)
    }
  }
  // Left arm braced forward on glider controls
  for (let i = 0; i <= 7; i++) {
    set(20 + i, 17 - Math.floor(i / 2), mid - 5 - Math.floor(i / 4), i >= 5 ? GOBLIN_PURPLE_HI : GOBLIN_GREEN_HI)
    set(20 + i, 16 - Math.floor(i / 2), mid - 5 - Math.floor(i / 4), GOBLIN_GREEN_MID)
  }
  // Right arm raised high holding a bright orange pumpkin bomb!
  for (let i = 0; i <= 6; i++) {
    const ax = 20 + Math.floor(i * 0.5), ay = 17 + i, az = mid + 5 + Math.floor(i / 3)
    set(ax, ay, az, i >= 4 ? GOBLIN_PURPLE_HI : GOBLIN_GREEN_HI)
    set(ax, ay, az + 1, GOBLIN_GREEN_MID)
  }
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
    if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) <= 2) {
      set(24 + dx, 24 + dy, mid + 7 + dz, dy === 0 && dx === 1 ? PUMPKIN_GLOW : PUMPKIN_SHELL)
    }
  }

  const born = thing(kinds, size)
  born.com = [size[0] / 2, 9, size[2] / 2]
  return born
}

/** Builds a vivid orange ribbed voxel pumpkin bomb with glowing carved jack-o'-lantern eyes & grin. */
function buildPumpkinBomb() {
  const size: [number, number, number] = [10, 10, 10]
  const kinds = new Uint16Array(size[0] * size[1] * size[2])
  const set = (x: number, y: number, z: number, k: number) => {
    if (x >= 0 && y >= 0 && z >= 0 && x < size[0] && y < size[1] && z < size[2]) {
      kinds[x + size[0] * (z + size[2] * y)] = k
    }
  }
  for (let y = 1; y <= 8; y++) for (let z = 1; z <= 8; z++) for (let x = 1; x <= 8; x++) {
    const r = Math.hypot(x - 4.5, (y - 4.5) * 1.12, z - 4.5)
    if (r <= 3.7) {
      const ang = Math.atan2(z - 4.5, x - 4.5)
      const isRib = Math.abs(Math.sin(ang * 4)) < 0.22
      const isEye = y === 6 && Math.abs(Math.abs(x - 4.5) - 1.5) < 0.8 && Math.abs(z - 4.5) > 2.4
      const isGrin = y === 4 && Math.abs(x - 4.5) <= 2.1 && Math.abs(z - 4.5) > 2.6
      set(x, y, z, isEye ? PUMPKIN_CORE : isGrin ? PUMPKIN_GLOW : isRib ? PUMPKIN_RIB : PUMPKIN_SHELL)
    }
  }
  // Curved dark-green pumpkin stem on top
  set(4, 9, 4, GOBLIN_GREEN_DARK); set(5, 9, 4, GOBLIN_GREEN_HI); set(4, 9, 5, GOBLIN_GREEN_HI)
  const born = thing(kinds, size)
  born.com = [5, 5, 5]
  return born
}

/** Projects a world cell point into normalized screen UV `[u, v]` in `[0, 1]^2`. */
function projectUv(p: readonly [number, number, number], view: View, aspect: number): [number, number] {
  const dx = p[0] - view.eye[0], dy = p[1] - view.eye[1], dz = p[2] - view.eye[2]
  const far = Math.max(1, dx * view.forward[0] + dy * view.forward[1] + dz * view.forward[2])
  const ndcX = (dx * view.right[0] + dy * view.right[1] + dz * view.right[2]) / (view.tanHalf * aspect * far)
  const ndcY = (dx * view.up[0] + dy * view.up[1] + dz * view.up[2]) / (view.tanHalf * far)
  return [(ndcX + 1) * 0.5, (1 - ndcY) * 0.5]
}

/** Procedural skyline window Picture for "Feel the AGI": iridescent cyan-gold-violet light waves pulsing out of Salesforce Tower's crown. */
function agiWavePicture(getCrownUv: () => [number, number]): Picture {
  const [w, h] = SCREEN_SIZE
  const px = new Uint8Array(w * h * 4)
  return {
    moving: true,
    sky: false,
    rect: [0, 0, 1, 1],
    draw(device, texture, t) {
      const [cu, cv] = getCrownUv()
      const cx = Math.max(0.05, Math.min(0.95, cu)) * w
      const cy = Math.max(0.05, Math.min(0.95, cv)) * h
      const env = Math.min(1, t / 0.45) * (t > 5.4 ? Math.max(0, 1 - (t - 5.4) / 1.1) : 1)
      for (let y = 0; y < h; y++) {
        const dy = (y - cy) * 1.15
        for (let x = 0; x < w; x++) {
          const dx = x - cx
          const dist = Math.hypot(dx, dy)
          const rNorm = dist / Math.max(w, h)
          const ang = Math.atan2(dy, dx)
          // Three expanding harmonic wavefronts radiating outward from Salesforce Tower's crown
          const w1 = Math.max(0, Math.sin(rNorm * 26 - t * 8.5)) ** 2.4
          const w2 = Math.max(0, Math.sin(rNorm * 14 - t * 5.2 + Math.sin(ang * 5 + t * 2) * 0.6)) ** 2.0
          const core = Math.exp(-rNorm * rNorm * 38) * (0.75 + 0.25 * Math.sin(t * 11))
          const shimmer = 0.78 + 0.22 * Math.sin(x * 0.9 + y * 0.7 - t * 13)
          const energy = Math.min(1.4, (w1 * 0.95 + w2 * 0.6 + core * 1.35) * shimmer) * env
          // Iridescent palette shifting from gold-white crown core -> electric cyan wave -> luminous violet fringe
          const hueMix = Math.max(0, Math.min(1, rNorm * 1.85))
          const r = Math.min(255, Math.round((255 * (1 - hueMix * 0.55) * core + (68 + 150 * hueMix) * (w1 + w2 * 0.8)) * env))
          const g = Math.min(255, Math.round((235 * core + (240 - 115 * hueMix) * (w1 + w2 * 0.75)) * env))
          const b = Math.min(255, Math.round((165 * core + 255 * (w1 * 0.95 + w2)) * env))
          const a = Math.min(255, Math.round(Math.max(40, energy * 245)))
          const i = (y * w + x) * 4
          px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = a
        }
      }
      device.queue.writeTexture({ texture }, px, { bytesPerRow: w * 4 }, [w, h])
      return true
    },
    dispose() {},
  }
}

/** Formats large token counts cleanly (`1.2M`, `64.7B`, `1.42T`) matching the usage dashboard aesthetic. */
function fmtTokens(n: number): string {
  if (n >= 1e12) return `${(n / 1e12).toFixed(2)}T`
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e11 ? 0 : 1)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  return `${Math.round(n)}`
}

/** Formats currency counters cleanly (`$283,647`). */
function fmtDollars(n: number): string {
  return '$' + Math.round(n).toLocaleString('en-US')
}

const OVERLAY_CSS = /* css */ `
.sf-egg-token-card {
  position: fixed;
  left: max(16px, env(safe-area-inset-left));
  bottom: calc(max(18px, env(safe-area-inset-bottom)) + 58px);
  z-index: 12;
  width: min(560px, calc(100vw - 32px));
  padding: 13px 15px 14px;
  box-sizing: border-box;
  border-radius: 12px;
  background: rgba(9, 9, 11, 0.91);
  border: 1px solid rgba(255, 255, 255, 0.11);
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.56), inset 0 1px 0 rgba(255, 255, 255, 0.06);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  color: #f4f4f5;
  font: 500 12px/1.35 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  pointer-events: auto;
  opacity: 0;
  transform: translateY(10px) scale(0.98);
  transition: opacity 0.28s ease-out, transform 0.32s cubic-bezier(0.22, 1, 0.36, 1);
}
.sf-egg-token-card.on { opacity: 1; transform: translateY(0) scale(1); }
.sf-egg-token-top {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding-bottom: 9px; margin-bottom: 10px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  font-size: 11px; color: #a1a1aa;
}
.sf-egg-token-crumb b { color: #fafafa; font-weight: 600; }
.sf-egg-token-pills { display: inline-flex; align-items: center; gap: 4px; }
.sf-egg-token-pill {
  padding: 2px 7px; border-radius: 5px;
  background: rgba(255, 255, 255, 0.05); color: #a1a1aa; font-size: 10.5px;
}
.sf-egg-token-pill.active { background: rgba(255, 255, 255, 0.15); color: #ffffff; font-weight: 600; }
.sf-egg-token-close {
  margin-left: 4px; border: 0; background: transparent; color: #a1a1aa;
  cursor: pointer; font: 600 14px/1 system-ui; padding: 2px 5px; border-radius: 4px;
}
.sf-egg-token-close:hover { color: #fff; background: rgba(255, 255, 255, 0.1); }
.sf-egg-token-body { display: grid; grid-template-columns: 162px minmax(0, 1fr); gap: 14px; align-items: stretch; }
.sf-egg-token-total {
  font: 700 30px/1.05 system-ui, -apple-system, sans-serif;
  letter-spacing: -0.03em; font-variant-numeric: tabular-nums; color: #ffffff;
}
.sf-egg-token-sub { font-size: 10.5px; color: #8b8d98; margin: 3px 0 10px; font-variant-numeric: tabular-nums; }
.sf-egg-token-rows { display: grid; gap: 6px; }
.sf-egg-token-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 11px; }
.sf-egg-token-name { display: inline-flex; align-items: center; gap: 6px; color: #e4e4e7; }
.sf-egg-token-dot { width: 7px; height: 7px; border-radius: 999px; flex: none; }
.sf-egg-token-val { font-variant-numeric: tabular-nums; color: #fafafa; font-weight: 600; }
.sf-egg-token-chart-wrap { display: flex; flex-direction: column; min-width: 0; }
.sf-egg-token-chart-head {
  display: flex; justify-content: space-between; align-items: baseline;
  font-size: 11.5px; font-weight: 600; color: #e4e4e7; margin-bottom: 5px;
}
.sf-egg-token-rate { font-size: 10px; font-weight: 600; color: #e87a4e; font-variant-numeric: tabular-nums; }
.sf-egg-token-canvas {
  position: static !important;
  inset: auto !important;
  width: 100% !important;
  height: 126px !important;
  display: block !important;
  border-radius: 6px;
}
@media (max-width: 520px) {
  .sf-egg-token-card { bottom: calc(max(14px, env(safe-area-inset-bottom)) + 50px); padding: 11px 12px; }
  .sf-egg-token-body { grid-template-columns: 1fr; gap: 10px; }
  .sf-egg-token-total { font-size: 25px; }
  .sf-egg-token-canvas { height: 104px !important; }
}
.sf-egg-toast {
  position: fixed;
  left: 50%;
  top: max(18px, env(safe-area-inset-top));
  transform: translate(-50%, -6px);
  z-index: 14;
  max-width: min(440px, calc(100vw - 128px));
  padding: 8px 14px;
  border-radius: 9px;
  background: rgba(12, 13, 18, 0.88);
  border: 1px solid rgba(255, 255, 255, 0.14);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.42);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  color: #f4f4f5;
  font: 600 13px/1.3 system-ui, -apple-system, sans-serif;
  text-align: center;
  pointer-events: none;
  opacity: 0;
  transition: opacity 0.22s ease-out, transform 0.24s cubic-bezier(0.22, 1, 0.36, 1);
}
.sf-egg-toast.on { opacity: 1; transform: translate(-50%, 0); }
.sf-egg-vignette {
  position: fixed; inset: 0; z-index: 6; pointer-events: none;
  background: radial-gradient(circle at 50% 48%, transparent 46%, rgba(4, 8, 18, 0.52) 100%);
  opacity: 0; transition: opacity 0.45s ease-out;
}
.sf-egg-vignette.on { opacity: 1; }
.sf-egg-heat {
  position: fixed; inset: 0; z-index: 6; pointer-events: none;
  background: linear-gradient(180deg, rgba(255, 118, 36, 0.10) 0%, rgba(255, 160, 62, 0.04) 48%, rgba(255, 88, 22, 0.16) 100%);
  opacity: 0; transition: opacity 0.4s ease-out;
}
.sf-egg-heat.on { opacity: 1; }
`

const SMOOTH = (t: number) => {
  const c = Math.max(0, Math.min(1, t))
  return c * c * (3 - 2 * c)
}

/** Deterministic spike profile mirroring the user's daily token usage dashboard, multiplied by an exponential hockey stick. */
function usageCurveValue(xNorm: number, series: 0 | 1 | 2, elapsed: number): number {
  const spike = (c: number, w: number, h: number) => h * Math.exp(-(((xNorm - c) / w) ** 2))
  // Exponential runaway envelope climbing dramatically as elapsed approaches 5.5s
  const growth = Math.exp(Math.max(0, xNorm - 0.12) * (2.6 + Math.min(2.6, elapsed * 0.48))) * 0.18
  if (series === 0) {
    // Claude Code (terracotta orange, dominant ~80%)
    const base =
      spike(0.24, 0.015, 2.35) +
      spike(0.32, 0.018, 1.75) +
      spike(0.41, 0.016, 1.05) +
      spike(0.51, 0.017, 0.65) +
      spike(0.68, 0.019, 1.15) +
      spike(0.73, 0.017, 3.65) +
      spike(0.79, 0.019, 3.10) +
      spike(0.85, 0.017, 2.55) +
      spike(0.93, 0.022, 2.85) +
      spike(0.99, 0.032, 3.85)
    return (0.04 + base * 0.55 + Math.max(0, xNorm - 0.35) * 1.4) * (1 + growth)
  }
  if (series === 1) {
    // Antigravity (lavender violet, sharp late bursts)
    const base =
      spike(0.70, 0.018, 0.95) +
      spike(0.86, 0.015, 0.82) +
      spike(0.95, 0.018, 1.95) +
      spike(0.99, 0.026, 2.15)
    return (0.015 + base * 0.42 + Math.max(0, xNorm - 0.65) * 0.9) * (1 + growth * 0.72)
  }
  // Codex (crisp white, sharp peaks)
  const base =
    spike(0.23, 0.014, 0.18) +
    spike(0.71, 0.019, 1.38) +
    spike(0.85, 0.014, 1.12) +
    spike(0.94, 0.016, 0.65) +
    spike(0.99, 0.024, 1.25)
  return (0.01 + base * 0.36 + Math.max(0, xNorm - 0.68) * 0.5) * (1 + growth * 0.52)
}

export function createBannerEggs(host: BannerEggsHost) {
  let styleEl: HTMLStyleElement | null = null
  const ensureCss = () => {
    if (styleEl) return
    styleEl = document.createElement('style')
    styleEl.textContent = OVERLAY_CSS
    document.head.append(styleEl)
  }

  // Cached voxel geometries for Goblin mode (built once on first click)
  let goblinBorn: ReturnType<typeof buildGoblinGlider> | null = null
  let bombBorn: ReturnType<typeof buildPumpkinBomb> | null = null

  // Active beacon override (Demon time crimson beacons / Feel the AGI crown pulse)
  let savedBeacons: Marcher['beacons'] | null = null
  let beaconOwner: string | null = null
  const applyBeacons = (owner: string, mutate: (orig: NonNullable<Marcher['beacons']>[number]) => NonNullable<Marcher['beacons']>[number]) => {
    if (!savedBeacons) savedBeacons = host.march.beacons
    beaconOwner = owner
    host.march.beacons = savedBeacons.map(mutate)
  }
  const restoreBeacons = (owner?: string) => {
    if (!savedBeacons) return
    if (owner && beaconOwner !== owner) return
    host.march.beacons = savedBeacons
    savedBeacons = null
    beaconOwner = null
  }

  // Timed mood wash owner (so multiple mood eggs don't fight or wipe an active video egg's look)
  let moodOwner: { id: string; until: number } | null = null
  const setTimedMood = (id: string, m: { grade?: readonly [number, number]; tint?: readonly [number, number, number] }, durationMs: number) => {
    moodOwner = { id, until: performance.now() + durationMs }
    host.mood(m)
  }
  const clearTimedMood = (id?: string) => {
    if (!moodOwner) return
    if (id && moodOwner.id !== id) return
    moodOwner = null
    if (!host.hasRunningEgg()) host.mood(null)
  }

  // Floating toast visible in BOTH first view (#first) and play (#realm), since #notices is hidden while html.first is active.
  let toastEl: HTMLDivElement | null = null
  let toastTimer: ReturnType<typeof setTimeout> | null = null
  const clearToast = () => {
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null }
    if (toastEl) { toastEl.remove(); toastEl = null }
  }
  const showToast = (text: string, ms = 4000) => {
    host.notice(text, ms)
    ensureCss()
    clearToast()
    const el = document.createElement('div')
    el.className = 'sf-egg-toast'
    el.setAttribute('role', 'status')
    el.textContent = text
    host.laidOn().append(el)
    toastEl = el
    requestAnimationFrame(() => el.classList.add('on'))
    toastTimer = setTimeout(() => {
      el.classList.remove('on')
      toastTimer = setTimeout(() => { if (toastEl === el) { el.remove(); toastEl = null } }, 260)
    }, Math.max(800, ms - 260))
  }

  // Timed sky look fallback (for P(doom) & Demon time when YouTube is blocked/offline so sky & crimson beacons always play out)
  let timedSkyUntil = 0

  // ── Tokenmaxxing state (falling glowing tokens + exponential usage graph card) ──
  let tokenFx: {
    plane: BannerPlane
    elapsed: number
    lastRaf: number
    duration: number
    emitAcc: number
    rafId: number
    card: HTMLDivElement
    canvas: HTMLCanvasElement
    ctx: CanvasRenderingContext2D
    totalEl: HTMLElement
    subEl: HTMLElement
    rateEl: HTMLElement
    claudeEl: HTMLElement
    agyEl: HTMLElement
    codexEl: HTMLElement
  } | null = null

  const closeTokenCard = () => {
    if (!tokenFx) return
    cancelAnimationFrame(tokenFx.rafId)
    tokenFx.card.remove()
    tokenFx = null
  }

  const startTokenmaxxing = (plane: BannerPlane) => {
    ensureCss()
    closeTokenCard()
    const card = document.createElement('div')
    card.className = 'sf-egg-token-card'
    card.setAttribute('role', 'region')
    card.setAttribute('aria-label', 'Tokenmaxxing usage graph')
    card.innerHTML = `
      <div class="sf-egg-token-top">
        <span class="sf-egg-token-crumb">Usage / <b>All environments</b> / <b>All providers</b></span>
        <span class="sf-egg-token-pills">
          <span class="sf-egg-token-pill">90 days</span>
          <span class="sf-egg-token-pill active">Tokens</span>
          <button type="button" class="sf-egg-token-close" aria-label="Close usage graph">×</button>
        </span>
      </div>
      <div class="sf-egg-token-body">
        <div>
          <div class="sf-egg-token-total">1.2M</div>
          <div class="sf-egg-token-sub">18 sessions · $5 saved</div>
          <div class="sf-egg-token-rows">
            <div class="sf-egg-token-row"><span class="sf-egg-token-name"><i class="sf-egg-token-dot" style="background:#e87a4e"></i>Claude Code</span><span class="sf-egg-token-val" data-p="c">1.0M</span></div>
            <div class="sf-egg-token-row"><span class="sf-egg-token-name"><i class="sf-egg-token-dot" style="background:#8f7df8"></i>Antigravity</span><span class="sf-egg-token-val" data-p="a">0.1M</span></div>
            <div class="sf-egg-token-row"><span class="sf-egg-token-name"><i class="sf-egg-token-dot" style="background:#f4f4f5"></i>Codex</span><span class="sf-egg-token-val" data-p="x">0.1M</span></div>
          </div>
        </div>
        <div class="sf-egg-token-chart-wrap">
          <div class="sf-egg-token-chart-head"><span>Daily processed tokens</span><span class="sf-egg-token-rate">exponential</span></div>
          <canvas class="sf-egg-token-canvas" width="720" height="252"></canvas>
        </div>
      </div>`
    card.querySelector('.sf-egg-token-close')!.addEventListener('click', (e) => { e.stopPropagation(); closeTokenCard() })
    host.laidOn().append(card)
    requestAnimationFrame(() => card.classList.add('on'))
    const canvas = card.querySelector<HTMLCanvasElement>('.sf-egg-token-canvas')!
    const ctx = canvas.getContext('2d')!
    const fx: NonNullable<typeof tokenFx> = {
      plane,
      elapsed: 0,
      lastRaf: performance.now(),
      duration: 9.2,
      emitAcc: 0,
      rafId: 0,
      card,
      canvas,
      ctx,
      totalEl: card.querySelector('.sf-egg-token-total')!,
      subEl: card.querySelector('.sf-egg-token-sub')!,
      rateEl: card.querySelector('.sf-egg-token-rate')!,
      claudeEl: card.querySelector('[data-p="c"]')!,
      agyEl: card.querySelector('[data-p="a"]')!,
      codexEl: card.querySelector('[data-p="x"]')!,
    }
    tokenFx = fx
    const stepChart = (now: number) => {
      if (tokenFx !== fx) return
      const stepDt = Math.max(0, Math.min(0.05, (now - fx.lastRaf) / 1000))
      fx.lastRaf = now
      fx.elapsed += stepDt
      drawTokenChart(fx, fx.elapsed)
      if (fx.elapsed >= fx.duration - 0.35) fx.card.classList.remove('on')
      if (fx.elapsed >= fx.duration) { closeTokenCard(); return }
      fx.rafId = requestAnimationFrame(stepChart)
    }
    drawTokenChart(fx, 0.05)
    fx.rafId = requestAnimationFrame(stepChart)
    showToast('Tokenmaxxing — cache hits going parabolic.', 3800)
  }

  const drawTokenChart = (fx: NonNullable<typeof tokenFx>, t: number) => {
    const { ctx, canvas } = fx
    const W = canvas.width, H = canvas.height
    ctx.clearRect(0, 0, W, H)
    const padL = 52, padR = 14, padT = 16, padB = 26
    const plotW = W - padL - padR, plotH = H - padT - padB
    const reveal = Math.min(1, t / 5.2)
    const steps = 110
    const endIdx = Math.max(2, Math.floor(reveal * steps))

    // Sample all 3 series so we can auto-scale the Y-axis smoothly as the exponential blows past 4B -> 100B+!
    const vals: [number[], number[], number[]] = [[], [], []]
    let maxVal = 4.0
    for (let i = 0; i <= endIdx; i++) {
      const xn = i / steps
      for (let s = 0 as 0 | 1 | 2; s < 3; s = (s + 1) as 0 | 1 | 2) {
        const v = usageCurveValue(xn, s, t)
        vals[s].push(v)
        if (v > maxVal) maxVal = v
      }
    }
    const yCeil = maxVal * 1.12

    // Horizontal grid lines + tabular Y-axis labels
    ctx.font = '500 18px system-ui, sans-serif'
    ctx.textAlign = 'right'
    ctx.textBaseline = 'middle'
    for (let k = 0; k <= 4; k++) {
      const frac = k / 4
      const y = padT + plotH * (1 - frac)
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(padL, y)
      ctx.lineTo(W - padR, y)
      ctx.stroke()
      const labelV = yCeil * frac
      ctx.fillStyle = '#71717a'
      const lbl = k === 0 ? '0' : labelV >= 1000 ? `${(labelV / 1000).toFixed(1)}T` : `${labelV >= 10 ? Math.round(labelV) : labelV.toFixed(1)}B`
      ctx.fillText(lbl, padL - 8, y)
    }

    // X-axis dates
    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'
    ctx.fillStyle = '#71717a'
    ctx.fillText('SEP 3', padL + 26, H - 20)
    ctx.fillText('OCT 18', padL + plotW * 0.5, H - 20)
    ctx.fillText('DEC 1', W - padR - 26, H - 20)

    const styles: readonly { stroke: string; fillTop: string; fillBot: string; width: number }[] = [
      { stroke: '#e87a4e', fillTop: 'rgba(232, 122, 78, 0.30)', fillBot: 'rgba(232, 122, 78, 0.01)', width: 3.4 },
      { stroke: '#8f7df8', fillTop: 'rgba(143, 125, 248, 0.24)', fillBot: 'rgba(143, 125, 248, 0.01)', width: 2.7 },
      { stroke: '#f4f4f5', fillTop: 'rgba(244, 244, 245, 0.18)', fillBot: 'rgba(244, 244, 245, 0.01)', width: 2.3 },
    ]
    // Draw Codex -> Antigravity -> Claude Code so terracotta hero curve leads cleanly
    for (const s of [2, 1, 0] as const) {
      const st = styles[s]
      const arr = vals[s]
      ctx.beginPath()
      for (let i = 0; i < arr.length; i++) {
        const px = padL + (i / steps) * plotW
        const py = padT + plotH * (1 - Math.min(1, arr[i] / yCeil))
        if (i === 0) ctx.moveTo(px, py)
        else ctx.lineTo(px, py)
      }
      ctx.strokeStyle = st.stroke
      ctx.lineWidth = st.width
      ctx.lineJoin = 'round'
      ctx.stroke()

      // Soft gradient area fill beneath curve
      const lastX = padL + ((arr.length - 1) / steps) * plotW
      const lastY = padT + plotH * (1 - Math.min(1, arr[arr.length - 1] / yCeil))
      ctx.lineTo(lastX, padT + plotH)
      ctx.lineTo(padL, padT + plotH)
      ctx.closePath()
      const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH)
      grad.addColorStop(0, st.fillTop)
      grad.addColorStop(1, st.fillBot)
      ctx.fillStyle = grad
      ctx.fill()

      // Glowing leading tip dot
      ctx.beginPath()
      ctx.arc(lastX, lastY, s === 0 ? 5.5 : 4.0, 0, Math.PI * 2)
      ctx.fillStyle = st.stroke
      ctx.fill()
    }

    // Exponentially growing headline token counter (1.2M -> 64.7B -> ~1.4T)
    const expP = Math.min(1, t / 5.4)
    const total = 1.2e6 * Math.pow(1.2e6, expP ** 1.1)
    const sessions = Math.round(18 + 3950 * (expP ** 1.55) * (1 + expP * 3.5))
    const saved = 283_647 * (total / 64.7e9)
    fx.totalEl.textContent = fmtTokens(total)
    fx.subEl.textContent = `${sessions.toLocaleString('en-US')} sessions · ${fmtDollars(saved)} saved`
    fx.rateEl.textContent = `+${fmtTokens(total * 0.42)}/day ↑`
    fx.claudeEl.textContent = fmtTokens(total * 0.809)
    fx.agyEl.textContent = fmtTokens(total * 0.100)
    fx.codexEl.textContent = fmtTokens(total * 0.091)
  }

  // ── Goblin mode state (voxel Green Goblin glider + flying pumpkin bomb + tower fireball blast) ──
  let goblinFx: {
    plane: BannerPlane
    glider: Piece
    bomb: Piece | null
    plan: GoblinAttackPlan
    throwPos: [number, number, number] | null
    detonated: boolean
    emitAcc: number
    spin: number
  } | null = null

  const endGoblin = () => {
    if (!goblinFx) return
    goblinFx.plane.hiddenCraft = false
    goblinFx.glider.destroy()
    goblinFx.bomb?.destroy()
    goblinFx = null
  }

  const startGoblinMode = (plane: BannerPlane) => {
    endGoblin()
    goblinBorn ??= buildGoblinGlider()
    bombBorn ??= buildPumpkinBomb()
    plane.trigger('goblin-swoop')
    const plan = plane.goblinPlan
    if (!plan) return
    const glider = host.pieces.add(goblinBorn)
    glider.pos = [...plane.at]
    glider.rot = [...plane.rot]
    glider.cell = plane.baseCell * 1.25
    plane.hiddenCraft = true
    goblinFx = {
      plane,
      glider,
      bomb: null,
      plan,
      throwPos: null,
      detonated: false,
      emitAcc: 0,
      spin: 0,
    }
    host.playVideo('goblin', GOBLIN_YOUTUBE_ID, {
      title: 'Goblin mode',
      look: GOBLIN_LOOK,
      egg: 'goblin',
      startAt: GOBLIN_START_SEC,
      onError: () => {
        timedSkyUntil = Math.max(timedSkyUntil, performance.now() + 8600)
      },
    })
    host.notice(`Goblin mode! Glider inbound on ${plan.tower.name}…`, 4200)
  }

  // ── P(doom) state (0% -> 100% banner ticker + apocalyptic tint + doom video) ──
  let pdoomTicker: { plane: BannerPlane; startedAt: number; lastPct: number } | null = null
  const endPdoomTicker = () => {
    if (!pdoomTicker) return
    pdoomTicker.plane.overrideText(null)
    pdoomTicker = null
  }
  const startPdoom = (plane: BannerPlane | null) => {
    endPdoomTicker()
    if (plane) {
      plane.overrideText('P(doom) = 0%')
      pdoomTicker = { plane, startedAt: performance.now(), lastPct: 0 }
    }
    const sf = SKYSCRAPERS[1]
    host.smoke?.glint([sf.x, sf.topY + 120, sf.z], 180)
    host.dressSky(PDOOM_LOOK)
    timedSkyUntil = Math.max(timedSkyUntil, performance.now() + 7500)
    host.playVideo('pdoom', PDOOM_YOUTUBE_ID, {
      title: 'P(doom)',
      look: PDOOM_LOOK,
      egg: 'pdoom',
      keepBanner: true,
      onError: () => {
        // Keep the apocalyptic blood-orange sky tint up even if media/YouTube is offline or blocked.
        host.dressSky(PDOOM_LOOK)
        timedSkyUntil = Math.max(timedSkyUntil, performance.now() + 7500)
      },
    })
    host.notice('P(doom) climbing to 100%…', 4000)
  }

  // ── Demon time 😈 state (midnight + crimson glowing skyscraper beacons + purple-crimson mood + doom video) ──
  let demonActive = false
  let demonUntil = 0
  const startDemonTime = () => {
    demonActive = true
    demonUntil = performance.now() + 8500
    applyBeacons('demon', (b) => {
      const night = [...b.night]
      night[4] = 1.0
      night[5] = 0.04
      night[6] = 0.06
      night[7] = Math.max(night[7], 2.0) * 2.4
      return { ...b, night }
    })
    host.dressSky(DEMON_LOOK)
    timedSkyUntil = Math.max(timedSkyUntil, demonUntil)
    host.playVideo('pdoom', PDOOM_YOUTUBE_ID, {
      title: 'Demon time 😈',
      look: DEMON_LOOK,
      egg: 'demon-time',
      onError: () => {
        // Keep midnight + glowing crimson beacons + purple-crimson mood even if media/YouTube is blocked.
        host.dressSky(DEMON_LOOK)
        timedSkyUntil = Math.max(timedSkyUntil, demonUntil)
      },
    })
    host.notice('Demon time 😈 — midnight & crimson skyline.', 4000)
  }

  // ── SF is cooked state (heatwave haze + rising rooftop steam plumes across downtown) ──
  let cookedFx: { t: number; duration: number; emitAcc: number; el: HTMLDivElement } | null = null
  const endCooked = () => {
    if (!cookedFx) return
    cookedFx.el.remove()
    cookedFx = null
    clearTimedMood('sf-cooked')
  }
  const startSfCooked = () => {
    ensureCss()
    endCooked()
    const el = document.createElement('div')
    el.className = 'sf-egg-heat'
    host.laidOn().append(el)
    requestAnimationFrame(() => el.classList.add('on'))
    setTimedMood('sf-cooked', { grade: [1.22, 0.12], tint: [1.30, 0.80, 0.50] }, 6200)
    cookedFx = { t: 0, duration: 6.2, emitAcc: 0, el }
    host.notice('SF is cooked — downtown heatwave.', 4000)
  }

  // ── GPU-poor state (0.25 retro pixelated render scale for ~4.2 s + cheeky toast) ──
  let gpuPoorTimer: ReturnType<typeof setTimeout> | null = null
  let gpuPoorActive = false
  const endGpuPoor = () => {
    if (gpuPoorTimer) { clearTimeout(gpuPoorTimer); gpuPoorTimer = null }
    if (!gpuPoorActive) return
    gpuPoorActive = false
    host.canvas.style.imageRendering = ''
    host.overrideScale?.(null)
  }
  const startGpuPoor = () => {
    endGpuPoor()
    gpuPoorActive = true
    host.canvas.style.imageRendering = 'pixelated'
    host.overrideScale?.(0.25)
    showToast('VRAM OOM — downgrading to GTX 1060', 4200)
    gpuPoorTimer = setTimeout(() => endGpuPoor(), 4200)
  }

  // ── Feel the AGI state (radial cyan-gold light pulse wave from Salesforce Tower crown) ──
  let agiUntil = 0
  const startFeelAgi = () => {
    const sf = SKYSCRAPERS[1]
    const crownPos: [number, number, number] = [sf.x, sf.topY - 60, sf.z]
    const pic = agiWavePicture(() => {
      const r = host.canvas.getBoundingClientRect()
      return projectUv(crownPos, host.view(), r.width / Math.max(1, r.height))
    })
    applyBeacons('agi', (b) => {
      const night = [...b.night]
      night[4] = 0.28
      night[5] = 0.94
      night[6] = 1.0
      night[7] = Math.max(night[7], 1.6) * 2.3
      return { ...b, night }
    })
    agiUntil = performance.now() + 6600
    host.smoke?.glint(crownPos, 150)
    host.startScreenPicture(pic, {
      egg: 'feel-agi',
      look: { hour: 21.4, weather: 'clear', grade: [1.10, 0.20], tint: [0.86, 0.98, 1.14] },
      durationSec: 6.5,
    })
    host.notice('Feel the AGI — radial pulse from Salesforce Tower.', 4200)
  }

  // ── Locked in state (smooth -4° FOV dolly-in + focus vignette + 2.8x supersonic plane speed + exhaust trail) ──
  let lockedFx: {
    plane: BannerPlane
    t: number
    duration: number
    baseFov: number
    lastSetFov: number
    vignette: HTMLDivElement
    emitAcc: number
  } | null = null
  const endLockedIn = () => {
    if (!lockedFx) return
    const fx = lockedFx
    lockedFx = null
    fx.plane.speedMul = 1
    fx.vignette.remove()
    // Only restore FOV if nothing else took over the camera lens mid-effect.
    if (host.fov && host.setFov && Math.abs(host.fov() - fx.lastSetFov) < 0.8) {
      host.setFov(fx.baseFov)
    }
  }
  const startLockedIn = (plane: BannerPlane) => {
    ensureCss()
    endLockedIn()
    const baseFov = host.fov ? host.fov() : 46
    const vignette = document.createElement('div')
    vignette.className = 'sf-egg-vignette'
    host.laidOn().append(vignette)
    requestAnimationFrame(() => vignette.classList.add('on'))
    lockedFx = {
      plane,
      t: 0,
      duration: 6.5,
      baseFov,
      lastSetFov: baseFov,
      vignette,
      emitAcc: 0,
    }
    host.notice('Locked in — supersonic focus mode.', 3600)
  }

  // ── Claude-pilled state (warm Claude terracotta/amber sunset wash across skyline) ──
  const startClaudePilled = () => {
    setTimedMood('claude-pilled', { grade: [1.14, 0.14], tint: [1.28, 0.78, 0.56] }, 6500)
    host.notice('Claude-pilled — terracotta sunset wash.', 3800)
  }

  // ── Valuation flash + celebratory fireworks ("How much have you raised?" / "Reaching PMF") ──
  const fireworks: { plane: BannerPlane; t: number; duration: number; nextBurst: number; bursts: number }[] = []
  const startCelebration = (plane: BannerPlane, flashText: string) => {
    plane.overrideText(flashText)
    fireworks.push({ plane, t: 0, duration: 4.4, nextBurst: 0, bursts: 0 })
    host.notice(flashText, 3800)
  }

  // ── Founder mode state (summon the other two planes into a tight V-formation flanking the leader) ──
  let founderFx: { leader: BannerPlane; wingmen: BannerPlane[]; t: number; duration: number; emitAcc: number } | null = null
  const endFounder = () => {
    if (!founderFx) return
    for (const w of founderFx.wingmen) w.formation = null
    founderFx = null
  }
  const startFounderMode = (leader: BannerPlane) => {
    endFounder()
    const wingmen = host.planes().filter((p) => p !== leader).slice(0, 2)
    if (!wingmen.length) { leader.trigger('roll'); return }
    wingmen.forEach((w, i) => {
      w.formation = { leader, slot: (i === 0 ? 1 : 2) as 1 | 2, blend: 0 }
    })
    founderFx = { leader, wingmen, t: 0, duration: 9.2, emitAcc: 0 }
    host.notice('Founder mode — fleet locking into V-formation.', 4000)
  }

  // ── Peptides state (juiced 1.65x plane size + 1.6x speed + golden shimmer) ──
  let peptidesFx: { plane: BannerPlane; t: number; duration: number; emitAcc: number } | null = null
  const endPeptides = () => {
    if (!peptidesFx) return
    peptidesFx.plane.scaleMul = 1
    peptidesFx.plane.speedMul = 1
    peptidesFx = null
  }
  const startPeptides = (plane: BannerPlane) => {
    endPeptides()
    peptidesFx = { plane, t: 0, duration: 8.2, emitAcc: 0 }
    host.notice('Peptides — plane is fully juiced (1.6x).', 3800)
  }

  // ── Smoke emitter for Clanker & Startup-killed planes ──
  let smokeAcc = 0

  /** Dispatches an SF-ism click easter egg on `plane`. Returns `true` if handled, `false` to fall back to default barrel roll. */
  const triggerPlaneEgg = (plane: BannerPlane, forcedEgg?: SfismEggKind): boolean => {
    const kind = forcedEgg ?? eggForText(plane.text)
    if (!kind) return false
    switch (kind) {
      case 'pivot':
        plane.trigger('pivot')
        return true
      case 'climb':
        plane.trigger('climb')
        return true
      case 'near-miss':
        plane.trigger('near-miss')
        return true
      case 'clanker':
        plane.trigger('clanker')
        host.notice('Help, my pilot is a clanker!', 3500)
        return true
      case 'startup-killed':
        plane.trigger('startup-killed')
        host.notice('Claude just killed your startup — stall warning!', 3800)
        return true
      case 'pdoom':
        startPdoom(plane)
        return true
      case 'demon-time':
        startDemonTime()
        return true
      case 'goblin-mode':
        startGoblinMode(plane)
        return true
      case 'tokenmaxxing':
        startTokenmaxxing(plane)
        return true
      case 'sf-cooked':
        startSfCooked()
        return true
      case 'gpu-poor':
        startGpuPoor()
        return true
      case 'feel-agi':
        startFeelAgi()
        return true
      case 'locked-in':
        startLockedIn(plane)
        return true
      case 'claude-pilled':
        startClaudePilled()
        return true
      case 'raised':
        startCelebration(plane, '$420M Seed')
        return true
      case 'pmf':
        startCelebration(plane, 'ARR: $0 → $∞')
        return true
      case 'founder-mode':
        startFounderMode(plane)
        return true
      case 'peptides':
        startPeptides(plane)
        return true
    }
  }

  /** Stops all active SF-ism click easter eggs cleanly (called on Esc / undo / reset). */
  const stopAll = () => {
    clearToast()
    closeTokenCard()
    endGoblin()
    endPdoomTicker()
    endCooked()
    endGpuPoor()
    endLockedIn()
    endFounder()
    endPeptides()
    demonActive = false
    demonUntil = 0
    timedSkyUntil = 0
    agiUntil = 0
    restoreBeacons()
    clearTimedMood()
    while (fireworks.length) {
      const f = fireworks.pop()!
      f.plane.overrideText(null)
    }
  }

  /** Called every frame from eggs.ts watcher. */
  const frame = (dt: number) => {
    const nowMs = performance.now()

    // 1. Timed mood wash & fallback sky expiration
    if (moodOwner && nowMs >= moodOwner.until) clearTimedMood()
    if (timedSkyUntil > 0 && nowMs >= timedSkyUntil) {
      timedSkyUntil = 0
      if (!host.hasRunningEgg()) host.undressSky()
    }

    // 2. Beacon restoration when Demon time finishes (after minimum 8.5s floor AND video end) or Feel the AGI ends
    if (demonActive && !host.hasRunningEgg() && nowMs >= demonUntil) {
      demonActive = false
      demonUntil = 0
      restoreBeacons('demon')
    }
    if (agiUntil > 0 && (nowMs >= agiUntil || !host.hasRunningEgg())) {
      agiUntil = 0
      restoreBeacons('agi')
    }

    // 3. P(doom) 0% -> 100% rapid counter on banner (real wall-clock time so it stays crisp at 30 fps)
    if (pdoomTicker) {
      const elapsed = (nowMs - pdoomTicker.startedAt) / 1000
      const frac = Math.min(1, elapsed / 2.2)
      const pct = Math.min(100, Math.round((frac ** 1.45) * 100))
      if (pct !== pdoomTicker.lastPct) {
        pdoomTicker.lastPct = pct
        pdoomTicker.plane.overrideText(`P(doom) = ${pct}%`)
      }
      if (elapsed >= 6.5) endPdoomTicker()
    }

    // 4. Tokenmaxxing: glowing gold/green voxel token shower cascading from plane's tail
    if (tokenFx) {
      if (tokenFx.elapsed < 7.2 && host.debris) {
        tokenFx.emitAcc += dt
        while (tokenFx.emitAcc >= 0.06) {
          tokenFx.emitAcc -= 0.06
          const p = tokenFx.plane.at
          const fwd = tokenFx.plane.fwd
          const tail: [number, number, number] = [p[0] - fwd[0] * 110, p[1] - fwd[1] * 110 - 15, p[2] - fwd[2] * 110]
          const gold: [number, number, number] = [1.65, 1.24, 0.14]
          const emerald: [number, number, number] = [0.16, 1.58, 0.48]
          host.debris.burst(tail, 110, 12, gold, 28, 4.6, 0.55)
          host.debris.burst(tail, 110, 9, emerald, 26, 4.4, 0.55)
          host.debris.spark(tail, 10, { dir: [0, -1, 0], spread: 1.5, speed: 150, colour: gold, lasts: 1.8, size: 16, plasma: true })
          host.debris.spark(tail, 8, { dir: [0, -1, 0], spread: 1.5, speed: 140, colour: emerald, lasts: 1.7, size: 15, plasma: true })
        }
      }
    }

    // 5. Goblin mode: sync Goblin glider to plane swoop, throw & arc pumpkin bomb, explode against skyscraper!
    if (goblinFx) {
      const fx = goblinFx
      if (fx.plane.maneuver !== 'goblin-swoop') {
        endGoblin()
      } else {
        const u = fx.plane.maneuverProgress
        fx.glider.pos = [...fx.plane.at]
        fx.glider.rot = [...fx.plane.rot]
        fx.glider.cell = Math.max(1.2, fx.plane.baseCell * fx.plane.currentScale * 1.15)

        // Glider orange jet exhaust trail
        fx.emitAcc += dt
        while (fx.emitAcc >= 0.06) {
          fx.emitAcc -= 0.06
          const f = fx.plane.fwd
          const jet: [number, number, number] = [fx.plane.at[0] - f[0] * 55, fx.plane.at[1] - f[1] * 55 - 12, fx.plane.at[2] - f[2] * 55]
          host.smoke?.ball(jet, 24, 0.06)
          host.debris?.spark(jet, 3, { dir: [-f[0], -f[1], -f[2]], spread: 0.45, speed: 160, colour: [1.5, 0.55, 0.08], lasts: 0.7, size: 8, plasma: true })
        }

        // Release pumpkin bomb at throwU
        if (u >= fx.plan.throwU && !fx.throwPos) {
          fx.throwPos = [fx.plane.at[0], fx.plane.at[1] + 25, fx.plane.at[2]]
          if (bombBorn) {
            fx.bomb = host.pieces.add(bombBorn)
            fx.bomb.cell = Math.max(4.5, fx.plane.baseCell * 2.1)
            fx.bomb.pos = [...fx.throwPos]
          }
        }
        // Arc pumpkin bomb straight into skyscraper facade
        if (fx.throwPos && !fx.detonated) {
          const b = samplePumpkinBomb(fx.plan, fx.throwPos, u)
          if (b.active && fx.bomb) {
            fx.spin += dt * 11
            fx.bomb.pos = b.pos
            fx.bomb.rot = [Math.sin(fx.spin * 0.5), Math.cos(fx.spin * 0.3) * 0.4, Math.sin(fx.spin * 0.4) * 0.3, Math.cos(fx.spin * 0.5)]
            host.smoke?.ball(b.pos, 32, dt)
            host.debris?.spark(b.pos, 4, { dir: [0, 1, 0], spread: 1.5, speed: 140, colour: [1.6, 0.65, 0.06], lasts: 0.6, size: 9, plasma: true })
          }
          if (u >= fx.plan.impactU) {
            fx.detonated = true
            fx.bomb?.destroy()
            fx.bomb = null
            const hit = fx.plan.impactPos
            // Massive cinematic fireball + billowing smoke + blazing sparks against the skyscraper facade (zero world corruption!)
            host.smoke?.blast(hit, 155)
            host.smoke?.blast([hit[0], hit[1] + 85, hit[2]], 105)
            host.smoke?.dust([hit[0], hit[1] + 50, hit[2]], 140, 28, [0.16, 0.14, 0.13])
            host.debris?.spark(hit, 90, { dir: [0, 0.6, 0], spread: 2.2, speed: 340, colour: [1.7, 0.62, 0.06], lasts: 1.9, size: 14, plasma: true })
            host.debris?.burst(hit, 95, 70, [1.45, 0.45, 0.06], 13, 2.6, 2.2)
            host.debris?.burst(hit, 80, 45, [0.22, 0.22, 0.24], 12, 3.0, 1.8)
          }
        }
      }
    }

    // 6. SF is cooked: rising steam/smoke plumes from downtown skyscrapers
    if (cookedFx) {
      cookedFx.t += dt
      if (host.smoke && cookedFx.t < cookedFx.duration - 0.8) {
        cookedFx.emitAcc += dt
        while (cookedFx.emitAcc >= 0.18) {
          cookedFx.emitAcc -= 0.18
          for (const t of SKYSCRAPERS) {
            const top: [number, number, number] = [
              t.x + (Math.random() - 0.5) * 180,
              t.topY - 80 + Math.random() * 140,
              t.z + (Math.random() - 0.5) * 180,
            ]
            host.smoke.dust(top, 120, 4, [0.84, 0.78, 0.70])
            host.smoke.ball([t.x, t.topY - 60, t.z], 35, 0.05)
          }
        }
      }
      if (cookedFx.t >= cookedFx.duration - 0.45) cookedFx.el.classList.remove('on')
      if (cookedFx.t >= cookedFx.duration) endCooked()
    }

    // 7. Locked in: smooth -4° FOV dolly + focus vignette + 2.8x plane speed + glowing exhaust trail
    if (lockedFx) {
      lockedFx.t += dt
      const u = Math.min(1, lockedFx.t / lockedFx.duration)
      const env = u < 0.14 ? SMOOTH(u / 0.14) : u > 0.82 ? SMOOTH((1 - u) / 0.18) : 1
      lockedFx.plane.speedMul = 1 + 1.85 * env
      if (host.fov && host.setFov) {
        if (Math.abs(host.fov() - lockedFx.lastSetFov) < 1.2) {
          const nextFov = Math.max(18, lockedFx.baseFov - 4 * env)
          host.setFov(nextFov)
          lockedFx.lastSetFov = nextFov
        }
      }
      if (u < 0.86 && host.debris) {
        lockedFx.emitAcc += dt
        while (lockedFx.emitAcc >= 0.045) {
          lockedFx.emitAcc -= 0.045
          const p = lockedFx.plane.at, f = lockedFx.plane.fwd
          const ex: [number, number, number] = [p[0] - f[0] * 60, p[1] - f[1] * 60, p[2] - f[2] * 60]
          host.debris.spark(ex, 5, { dir: [-f[0], -f[1], -f[2]], spread: 0.22, speed: 240, colour: [0.35, 0.82, 1.6], lasts: 0.65, size: 10, plasma: true })
          host.smoke?.exhaust(ex, [-f[0], -f[1], -f[2]], false, true)
        }
      }
      if (u >= 0.86) lockedFx.vignette.classList.remove('on')
      if (u >= 1) endLockedIn()
    }

    // 8. Celebratory fireworks ("How much have you raised?" / "Reaching PMF")
    for (let i = fireworks.length - 1; i >= 0; i--) {
      const fw = fireworks[i]
      fw.t += dt
      if (fw.bursts < 4 && fw.t >= fw.nextBurst) {
        fw.nextBurst = fw.t + 0.65
        const palette: readonly [number, number, number][] = [
          [1.6, 1.25, 0.15],
          [1.55, 0.25, 0.85],
          [0.2, 1.45, 1.6],
          [0.25, 1.55, 0.45],
        ]
        const col = palette[fw.bursts % palette.length]
        const col2 = palette[(fw.bursts + 2) % palette.length]
        fw.bursts++
        const p = fw.plane.at, f = fw.plane.fwd
        const burstAt: [number, number, number] = [
          p[0] - f[0] * 140 + (Math.random() - 0.5) * 260,
          p[1] + 90 + (Math.random() - 0.5) * 180,
          p[2] - f[2] * 140 + (Math.random() - 0.5) * 260,
        ]
        host.smoke?.glint(burstAt, 130)
        host.debris?.spark(burstAt, 90, { dir: [0, 0.3, 0], spread: 3.1, speed: 380, colour: col, lasts: 1.9, size: 22, plasma: true })
        host.debris?.burst(burstAt, 90, 60, col2, 22, 2.4, 2.4)
        host.firework?.(burstAt)
      }
      if (fw.t >= fw.duration) {
        fw.plane.overrideText(null)
        fireworks.splice(i, 1)
      }
    }

    // 9. Founder mode V-formation blend ramp & wingtip contrails
    if (founderFx) {
      founderFx.t += dt
      const u = Math.min(1, founderFx.t / founderFx.duration)
      const blend = u < 0.18 ? SMOOTH(u / 0.18) : u > 0.80 ? SMOOTH((1 - u) / 0.20) : 1
      founderFx.wingmen.forEach((w, idx) => {
        w.formation = { leader: founderFx!.leader, slot: (idx === 0 ? 1 : 2) as 1 | 2, blend }
      })
      if (blend > 0.4 && host.smoke) {
        founderFx.emitAcc += dt
        while (founderFx.emitAcc >= 0.12) {
          founderFx.emitAcc -= 0.12
          for (const pl of [founderFx.leader, ...founderFx.wingmen]) {
            const f = pl.fwd
            host.smoke.dust([pl.at[0] - f[0] * 70, pl.at[1] - f[1] * 70, pl.at[2] - f[2] * 70], 35, 2, [0.95, 0.96, 1.0])
          }
        }
      }
      if (u >= 1) endFounder()
    }

    // 10. Peptides juiced 1.65x plane swell + golden shimmer
    if (peptidesFx) {
      peptidesFx.t += dt
      const u = Math.min(1, peptidesFx.t / peptidesFx.duration)
      const env = u < 0.11 ? SMOOTH(u / 0.11) : u > 0.86 ? SMOOTH((1 - u) / 0.14) : 1
      peptidesFx.plane.scaleMul = 1 + 0.65 * env
      peptidesFx.plane.speedMul = 1 + 0.60 * env
      if (env > 0.35 && host.debris) {
        peptidesFx.emitAcc += dt
        while (peptidesFx.emitAcc >= 0.09) {
          peptidesFx.emitAcc -= 0.09
          const p = peptidesFx.plane.at, f = peptidesFx.plane.fwd
          host.debris.spark([p[0] - f[0] * 60, p[1], p[2] - f[2] * 60], 4, { dir: [-f[0], 0.3, -f[2]], spread: 0.9, speed: 150, colour: [1.55, 1.25, 0.22], lasts: 0.8, size: 11, plasma: true })
        }
      }
      if (u >= 1) endPeptides()
    }

    // 11. Clanker sputter & Startup-killed stall smoke / relight puffs
    smokeAcc += dt
    if (smokeAcc >= 0.07) {
      smokeAcc = 0
      for (const pl of host.planes()) {
        const hint = pl.smokeHint
        if (hint === 'none') continue
        const p = pl.at, f = pl.fwd
        const nose: [number, number, number] = [p[0] + f[0] * 35, p[1] + f[1] * 35, p[2] + f[2] * 35]
        if (hint === 'sputter') {
          host.smoke?.dust(nose, 48, 4, [0.22, 0.22, 0.24])
          host.debris?.spark(nose, 4, { dir: [-f[0], 0.2, -f[2]], spread: 1.2, speed: 130, colour: [1.4, 0.72, 0.15], lasts: 0.55, size: 8, plasma: true })
        } else if (hint === 'stall') {
          host.smoke?.dust(nose, 68, 6, [0.16, 0.16, 0.18])
          host.smoke?.ball(nose, 24, 0.05)
        } else if (hint === 'relight') {
          host.smoke?.ball([p[0] - f[0] * 45, p[1] - f[1] * 45, p[2] - f[2] * 45], 45, 0.07)
          host.debris?.spark([p[0] - f[0] * 45, p[1] - f[1] * 45, p[2] - f[2] * 45], 12, { dir: [-f[0], -f[1], -f[2]], spread: 0.6, speed: 240, colour: [1.6, 0.75, 0.12], lasts: 0.8, size: 11, plasma: true })
        }
      }
    }
  }

  return {
    triggerPlaneEgg,
    startPdoom,
    stopAll,
    frame,
    get active(): boolean {
      return !!(tokenFx || goblinFx || pdoomTicker || demonActive || timedSkyUntil > 0 || cookedFx || gpuPoorActive || agiUntil > 0 || lockedFx || founderFx || peptidesFx || fireworks.length || moodOwner)
    },
  }
}
