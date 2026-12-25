// The march's address knobs, uniform layouts and pass flags, shared with its callers (#1603: split from march.ts).
import type { Moon } from './types.ts'
import { SPAN_F32 } from './span.ts'
import { SPAN_LIT_F32 } from './span-light.ts'
import { SHADE_CLASS_OFF, SHADE_TILE_LISTS_OFF, tileListsAsked } from '../march-shade/tile-lists.ts'

/**
 * A number an address asks for (#81: the measuring knobs, `?workers=`, `?pool=`, `?farfaces=` and the like), kept
 * between `least` and `most`, and whole where `whole`. Where the address says nothing, or nothing that is a finite
 * number, the fallback: a crafted link cannot ask for a billion workers, a pool past the device, or a shader with NaN in it.
 */
export function bounded(said: string | null | undefined, fallback: number, least: number, most: number, whole = false): number {
  const n = said === null || said === undefined || said.trim() === '' ? NaN : Number(said)
  if (!Number.isFinite(n)) return fallback
  const kept = Math.min(most, Math.max(least, n))
  return whole ? Math.round(kept) : kept
}

/** `?fine=` (#259): retired in Zero Legacy (#1876); sub-10cm detail lives in paged `FINE` brick blocks. */
export const FINE_ASKED = 0

export const MAX_LEVELS = 10

/** Diagnostic override: `?beam=0` disables the 1/4-res conservative beam pre-pass. */
export const BEAM_ON = new URLSearchParams(globalThis.location?.search ?? '').get('beam') !== '0'

/** Diagnostic override: `?sun_compute=0` falls back to legacy per-tile `fs_sun` render passes. */
export const SUN_COMPUTE_ON = new URLSearchParams(globalThis.location?.search ?? '').get('sun_compute') !== '0'

/** Diagnostic override: `?gtao=0` disables GTAO (falls back to `openness()` unless `FAST_SHADE`); `?gtao=1` forces it on `igpu`. */
export const gtaoQuery = new URLSearchParams(globalThis.location?.search ?? '').get('gtao')

/** Diagnostic override: `?gi=0` disables voxel-native 3D clipmap GI + SVGF allocation and warmup; `?gi=1` forces it on phones/igpu. */
export const giQuery = new URLSearchParams(globalThis.location?.search ?? '').get('gi')

/** Diagnostic override: `?fast_shade=1` compiles out soft PCF, micro-bevel, SSS, openness, and autotiling (#811). */
export const fastShadeQuery = new URLSearchParams(globalThis.location?.search ?? '').get('fast_shade')

/** Diagnostic override: `?autotile=0|1` overrides autotiling independently of `FAST_SHADE`. */
export const autotileQuery = new URLSearchParams(globalThis.location?.search ?? '').get('autotile')

/** Diagnostic override: `?split_refl=0` falls back to inline reflections in `march-shade.ts`. */
export const SPLIT_REFL_ASKED = new URLSearchParams(globalThis.location?.search ?? '').get('split_refl') !== '0'

/**
 * `cs_refl_classify` writes the half-res G-buffer (#2646). Diagnostic override: `?cs_surface_gbuf=0` or
 * `?legacy_half_gbuf=1` draws it in the `march-half-gbuf` render pass instead.
 */
export const csSurfaceGbufAsked = (search: string): boolean => {
  const q = new URLSearchParams(search)
  return q.get('cs_surface_gbuf') !== '0' && q.get('legacy_half_gbuf') !== '1'
}
export const CS_SURFACE_GBUF_ON = csSurfaceGbufAsked(globalThis.location?.search ?? '')

/** The `engine.off` name (`march.ablate`) that draws the half-res G-buffer in its render pass, for a paired A/B. */
export const CS_SURFACE_GBUF_OFF = 'csSurfaceGbuf'

/**
 * `cs_refl_classify` emits 16x16 disjoint shade-class tile lists and `drawIndirect` args (#2646, slice S5).
 * Diagnostic override: `?tile_lists=0` or `tileListsOff` in `engine.off` disables emission for a paired A/B.
 * `classShade` in `engine.off` falls back to full-screen monolith `draw(3)` while keeping tile-list emission active (slice S7b).
 */
export { SHADE_CLASS_OFF, SHADE_TILE_LISTS_OFF as TILE_LISTS_OFF, tileListsAsked }
export const TILE_LISTS_ON = tileListsAsked(globalThis.location?.search ?? '')

/** Byte size of `ReflParams` uniform buffer (`dims`, `state`, `prevDims`, `tileInfo`: 4 x vec4 = 64 bytes). */
export const REFL_PARAMS_BYTES = 64

/** How bright a lit window's pane is, for the march's windows and the far model's (see PANE_LIGHT in the shader). */
export const PANE_LIGHT = 1.25

/** How many lettering boards' letters have a light of their own (letterlight.ts, Looks.letters). */
export const LIT_LETTERS = 32

/** How many neon blade signs may wash nearby walls and roofs by night (`Globals.neon`, #429). */
export const NEON_LIGHTS = 2

/** Float32 index of `Globals.lightSun`, after the view and both level arrays. */
export const GLOBALS_LIGHT_SUN_F32 = 36 + MAX_LEVELS * 32

/** Float32 index of `Globals.skyGain` (`vec4f`: visibleSkyGain, reflectedSkyGain, cityGlow, hazeGain, #1042). */
export const GLOBALS_SKY_GAIN_F32 = GLOBALS_LIGHT_SUN_F32 + 184 + NEON_LIGHTS * 20

/** Float32 index of `Globals.span`: the roadway of a bridge told by its shapes (span.ts, #2325). */
export const GLOBALS_SPAN_F32 = GLOBALS_SKY_GAIN_F32 + 4
/** Float32 index of `Globals.spanLit`: how that bridge is lit by night (span-light.ts). */
export const GLOBALS_SPAN_LIT_F32 = GLOBALS_SPAN_F32 + SPAN_F32

/** Byte size of the shared `Globals` uniform buffer across every pass that binds `march.globals`. */
export const GLOBALS_BYTES = (GLOBALS_SPAN_LIT_F32 + SPAN_LIT_F32) * 4

/** Float32 index of `ShadeExtra.skyExposures` (`vec4f`: visible, reflected, diffuse SH, aerial perspective, #1042). */
export const SHADE_EXTRA_SKY_EXPOSURES_F32 = 104

/** Float32 index of `ShadeExtra.skyReflect` (`vec4f`: x = reflected-sky whitening 0..1, y = Style C Bay water 0..1, z = Style C foliage clean 0..1, w unused; Style C, #1051, #1159). */
export const SHADE_EXTRA_SKY_REFLECT_F32 = SHADE_EXTRA_SKY_EXPOSURES_F32 + 4

/** Float32 index of `ShadeExtra.trailOrigin` (`vec4f`: xy = anchor-relative patch origin cells, zw = wrap UV offset, #1559). */
export const SHADE_EXTRA_TRAIL_ORIGIN_F32 = SHADE_EXTRA_SKY_REFLECT_F32 + 4

/** Float32 index of `ShadeExtra.trailParams` (`vec4f`: x = active, y = 1/dim, z = epoch trailTime, w = snowSparkle, #1559). */
export const SHADE_EXTRA_TRAIL_PARAMS_F32 = SHADE_EXTRA_TRAIL_ORIGIN_F32 + 4

/** Float32 index of `ShadeExtra.volClouds` (3 x `vec4f`: uvScaleInvAlloc, flags, extra, #1560). */
export const SHADE_EXTRA_VOL_CLOUDS_F32 = SHADE_EXTRA_TRAIL_PARAMS_F32 + 4

/** Float32 index of `ShadeExtra.windInfo` (`vec4f`: dirX, dirZ, speedMs, gustAmp, #1561). */
export const SHADE_EXTRA_WIND_INFO_F32 = SHADE_EXTRA_VOL_CLOUDS_F32 + 12

/** Float32 index of `ShadeExtra.windState` (`vec4f`: time, prevTime, burstEnergy, foliageWarpScale, #1561). */
export const SHADE_EXTRA_WIND_STATE_F32 = SHADE_EXTRA_WIND_INFO_F32 + 4

/** Float32 index of `ShadeExtra.cloudShadow0` (`vec4f`: phaseX, phaseZ, strength, coverage, #1568). */
export const SHADE_EXTRA_CLOUD_SHADOW0_F32 = SHADE_EXTRA_WIND_STATE_F32 + 4

/** Float32 index of `ShadeExtra.cloudShadow1` (`vec4f`: invPatchCells, sunProjX, sunProjZ, cloudAltCells, #1568). */
export const SHADE_EXTRA_CLOUD_SHADOW1_F32 = SHADE_EXTRA_CLOUD_SHADOW0_F32 + 4

/** Float32/Uint32 index of `ShadeExtra.pagedMipInfo` (`vec4u`: mipBase, slotMask, modeFlags, pad, #1767). */
export const SHADE_EXTRA_PAGED_MIP_F32 = SHADE_EXTRA_CLOUD_SHADOW1_F32 + 4

/** Float32 index of `ShadeExtra.deferredParams0..2` (`3 x vec4f`: packed `.vxshader` `DeferredSurfaceParams`, #1767). */
export const SHADE_EXTRA_DEFERRED_PARAMS_F32 = SHADE_EXTRA_PAGED_MIP_F32 + 4

/** Byte size of `ShadeExtra` uniform buffer shared by `march-shade.ts` and `march-trace.ts`. */
export const SHADE_EXTRA_BYTES = (SHADE_EXTRA_DEFERRED_PARAMS_F32 + 12) * 4

/** Where `Looks.edits` begins in the looks buffer, bytes: after the palette, materials, far, cover, wedge, bear, keep and letters. */
export const EDITS_AT = 256 * 16 + 16 * 32 + 16 + 512 + 64 + (2 + 2 * LIT_LETTERS) * 16

/** The window screen's size, texels. */
export const SCREEN_SIZE = [256, 144] as const

/** Boxes the world was changed in that stay the cells' at any distance (far.ts `edited`): at most this many. */
export const EDITS = 8

/** `?autotile=0` (#226): faces drawn as their cell alone, without the trims their neighbours give them (for A/B at one camera). */
export const AUTOTILE_ON = new URLSearchParams(globalThis.location?.search ?? '').get('autotile') !== '0'

/** `?terraceSun=0` (#704): a hill's cell terraces shade the tread below each step again (march-shade.ts `terraceUpSun`), for A/B at one camera. */
export const TERRACE_SUN_ON = new URLSearchParams(globalThis.location?.search ?? '').get('terraceSun') !== '0'

export const TRIES = bounded(new URLSearchParams(globalThis.location?.search ?? '').get('tries'), 16, 1, 64, true)

export const THROUGH_NUM = bounded(new URLSearchParams(globalThis.location?.search ?? '').get('through'), 2, 0.1, 64)

export const THROUGH = THROUGH_NUM.toFixed(2)

export const PANES = bounded(new URLSearchParams(globalThis.location?.search ?? '').get('panes'), 2, 1, 8, true)

/** FLAT leaves corners as bright as the open: for seeing what the darkening costs. */
/** PLAIN: no skip over empty air but from node to node. Slower and never wrong: what the skips are checked against. */
/** UNDER: the eye is under the sea. The marcher sets it itself, from `under`. */
export const SHADOWS = 1, MIRRORS = 2, HEAT = 4, COUNT = 8, PICK = 16, FLAT = 32, PLAIN = 64, UNDER = 128

/** A tool's aim (`pick`): the far model takes it over only past its reach, not its wedge's (HANDOVER), so that an edit there finds the cells it changes. */
export const CELLS = 256

export const FOG_THICK = 1 / 2400, FOG_TOP = 1400

export const PANES_FORMAT: GPUTextureFormat = 'rgba16float'

export const VELOCITY_FORMAT: GPUTextureFormat = 'rg16float'

/** Half-res G-buffer velocity format: core WebGPU storage-compatible & filterable float (`rg16float` needs `texture-formats-tier1`; `rg32float` is unfilterable for `gi.ts`, #2646 R1a). */
export const HALF_VEL_FORMAT: GPUTextureFormat = 'rgba16float'

/** Half-res reversed-Z depth as compute writes it: a core storage format holding the same f32 `depth32float` does (#2646). */
export const HALF_DEPTH_FLOAT_FORMAT: GPUTextureFormat = 'r32float'

export const VIS_NORMAL_FORMAT: GPUTextureFormat = 'rgba16float'

/** Tiles of the sun's maps drawn each frame. */
export const SUN_TILES_A_FRAME = 8

export const WHOLE_MOON: Moon = { sun: [0, -1, 0], disc: 0, light: 1 }

/**
 * How much of a whole moon's light falls straight on the world (#948). The rest of the night is the sky's fill and the
 * city's own lamps. At 0.26 (before #948) the moon outshone a street lamp or a car's beam on open asphalt, so every
 * building's moon shadow drew a hard, stair-stepped brown edge across lit streets, and beams barely showed where the
 * moon fell. Real moonlight is about a hundredth of a street lamp's; this keeps a faint cool moon that lamps outshine.
 * The fog's moon in-scatter (main/frame-overlays.ts) takes the same share, so air and ground stay one medium.
 */
export const MOON_DIRECT = 0.08

/** The share of the moon's direct light kept against the 0.26 it was before #948, for passes that scale their own. */
export const MOON_DIRECT_SHARE = MOON_DIRECT / 0.26
