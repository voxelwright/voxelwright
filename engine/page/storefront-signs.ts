// Single-draw-call instanced storefront & civic plaza signage renderer (#93).
// Draws up to 64 active nearby shop fascia signboards, double-sided projecting blade signs,
// and neighborhood plaza archway plaques in ONE GPU instanced pass using a 2048x2048
// texture atlas (4 cols x 16 rows of crisp 512x128 sign slots).
// Hardware depth-tested against the unified reversed-Z depth32float buffer (containing both marched and far depth), realistically
// shaded by sun & sky in daylight, and warmly self-illuminated at dusk/night.
import { WALLS_ON } from './wall-surface.ts'
import { nightGlowAtWgsl, STYLE_C } from './style.ts'
import { LIGHTS_BYTES, LOCAL_LIGHTS_STRUCT, localLightsDiffuse } from './lights.ts'
import { MAX_PANELS, type StreetPanels } from './shop-joinery.ts'
import { flagWords, PIECE_BASE, PIECE_STEPS } from './joinery-damage.ts'
import { SHOP_SHADING } from './shop-shading.ts'
import { DEPTH, FAR, NEAR, shader, viewProjection, type Target } from '../probe/gpu.ts'
import { BUDGET } from './bay.ts'
import { DYNAMIC_SHADOW_WGSL, dynamicShadowBindings, SKY_IRRADIANCE_WGSL, SURFACE_SKY_SH_WGSL, SHADE_EXTRA_WGSL, SKY_AERIAL_WGSL, SURFACE_AIR_WGSL } from './march-shade-wgsl.ts'
import { AIR, FOG, GLOBALS, LIGHT, NOISE, SHADOWS, sunlitText, type Marcher, VELOCITY_FORMAT, type OverlayTemporal, type View } from './march.ts'
import { CABINET_PARTS, CABINET_SHADING, cabinetParts, type Cabinet } from './cabinet-signs.ts'
import { signLight } from './sign-light.ts'
import { shopLight } from './shop-light.ts'
import { signPainter, type SignPainter, type SignWork } from './sign-paint.ts'
import { GLOBALS_BYTES, SHADE_EXTRA_BYTES } from './march/config.ts'
import { createRenderPipelineAsync, warmupBuffer, warmupPass, warmupTexture, type WarmDraw } from './pipeline-registry.ts'

export interface SignStyle {
  bg: string
  ink: string
  accent: string
  trim: string
  font: 'serif' | 'bold' | 'retro' | 'clean'
  glow: boolean
}

export interface SignSpec {
  id: string
  title: string
  subtitle?: string
  category: string
  kind: 'fascia' | 'blade' | 'plaza'
  /** Center position in world cells (10 cm). */
  at: [number, number, number]
  /** Half-width vector along the sign's right edge (cells). */
  hu: [number, number, number]
  /** Half-height vector along the sign's up edge (cells). */
  hv: [number, number, number]
  /** Outward face normal (unit vector). */
  normal: [number, number, number]
  /** 1 = readable from both sides (projecting blade signs & plaza entrance archways). */
  both: boolean
  /** Optional outer draw distance (cells) for smooth screen-space dissolve before culling; 0/omitted = no distance fade. */
  maxDistCells?: number
  /** A blade that is a tall box with sides (cabinet-signs.ts). `at` and `hv` take in its crown. */
  cabinet?: Cabinet
  /**
   * Only the lettering on its ground, for a board that has its own shape (fittings.ts). `aspect` is the face's width over
   * its height. `thick` is how far each face stands from `at`: the board between them would hide one sheet read from both sides.
   */
  plain?: { readonly aspect: number; readonly thick: number }
  style: SignStyle
}

export interface StorefrontSigns {
  readonly capacity: number
  /** Updates the active set of visible nearby signs (reuses cached atlas slots, zero per-frame repainting for unchanged ids). */
  sync(specs: readonly SignSpec[], panels?: StreetPanels): void
  /**
   * Letters somebody else's boards as well, in the same atlas and draw, until lent another list. They come first, take at
   * most a quarter of the slots, and stand in for one of the street's own signs where both would hang in one place.
   */
  lend(specs: readonly SignSpec[]): void
  /** Uploads sign uniforms before a render pass begins; returns true when at least one sign will draw. */
  prepare(
    to: Target,
    view: View,
    sun: readonly [number, number, number],
    day: number,
    dull: number,
    faced?: GPUTextureView | null,
    temporal?: OverlayTemporal,
  ): boolean
  /** Records the prepared storefront and plaza signs into an active `(to.color, to.depth)` render pass. */
  record(pass: GPURenderPassEncoder): void
  draw(
    encoder: GPUCommandEncoder,
    to: Target,
    view: View,
    sun: readonly [number, number, number],
    day: number,
    dull: number,
    faced?: GPUTextureView | null,
    sharedPass?: GPURenderPassEncoder,
  ): void
  readonly count: number
  clear(): void
  destroy(): void
}

const COLS = 4
const ROWS = 16
const FLOATS_PER_INST = 20 // 5 x vec4f (80 bytes)

/** Shared depth-gate, GTAO, GI, and awning-underside tuning constants mirrored between WGSL and CPU checks (#2648). */
export const SHOP_LIGHT_CONSTANTS = {
  depthNearCells: 12.0,
  depthNearFrac: 0.035,
  depthFarCells: 28.0,
  depthFarFrac: 0.09,
  giAoSoften: 0.76,
  aoFloor: 0.18,
  /** An underside keeps its measured shade, all but a sliver of light. */
  giAoSoftenUnder: 1.0,
  aoFloorUnder: 0.06,
  underSkyScale: 0.55,
  canvasTransSide: 0.35,
  canvasTransUnder: 0.16,
  underGiBounce: 0.28,
  /** Crease-AO floor on dusk/night local lamp fill for vertical storefront/plinth faces (awning undersides stay at 1.0, #2648). */
  lampAoFloor: 0.50,
  giFadeStart: 3200.0,
  giFadeEnd: 3900.0,
} as const

function smoothstepCpu(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)))
  return t * t * (3 - 2 * t)
}

/**
 * Depth gate matching WGSL `shopDepthGate`: returns 1 when the marched depth behind the pixel sits within the
 * shopfront/awning tolerance of `meshZ` (world cells), smoothly falling to 0 when mismatched or sky (`marchZ <= 0`).
 */
export function shopDepthGate(meshZ: number, marchZ: number): number {
  if (!Number.isFinite(meshZ) || !Number.isFinite(marchZ) || meshZ <= 0 || marchZ <= 0) return 0
  const delta = Math.abs(marchZ - meshZ)
  const nearTol = Math.max(SHOP_LIGHT_CONSTANTS.depthNearCells, meshZ * SHOP_LIGHT_CONSTANTS.depthNearFrac)
  const farTol = Math.max(SHOP_LIGHT_CONSTANTS.depthFarCells, meshZ * SHOP_LIGHT_CONSTANTS.depthFarFrac)
  return 1 - smoothstepCpu(nearTol, farTol, delta)
}

export interface ShopIndirectFillInput {
  readonly baseFill: readonly [number, number, number]
  readonly oppFill?: readonly [number, number, number]
  readonly lamp?: readonly [number, number, number]
  readonly dusk?: number
  readonly ny: number
  readonly isCanvas: boolean
  readonly ao: number
  readonly giMix: number
  readonly giIrr?: readonly [number, number, number]
}

/**
 * Pure CPU mirror of WGSL `shopIndirectFill` (#2648): attenuates indirect sky and thin-canvas transmission by
 * depth-gated GTAO + underside occlusion while preserving warm GI bounce and dusk/night local lamp irradiance.
 */
export function shopIndirectFill(input: ShopIndirectFillInput): [number, number, number] {
  const underW = smoothstepCpu(-0.1, -0.5, input.ny)
  const aoRaw = Number.isFinite(input.ao) ? Math.max(0, Math.min(1, input.ao)) : 1
  const giMix = Number.isFinite(input.giMix) ? Math.max(0, Math.min(1, input.giMix)) : 0
  const { giAoSoften, giAoSoftenUnder, aoFloor, aoFloorUnder } = SHOP_LIGHT_CONSTANTS
  const soften = giAoSoften + (giAoSoftenUnder - giAoSoften) * underW
  const aoSoft = aoRaw + ((1 - (1 - aoRaw) * soften) - aoRaw) * giMix
  const aoEff = Math.max(aoSoft, aoFloor + (aoFloorUnder - aoFloor) * underW)
  const underSkyScale = 1 + (SHOP_LIGHT_CONSTANTS.underSkyScale - 1) * underW
  const transScale = SHOP_LIGHT_CONSTANTS.canvasTransSide + (SHOP_LIGHT_CONSTANTS.canvasTransUnder - SHOP_LIGHT_CONSTANTS.canvasTransSide) * underW
  const opp = input.oppFill ?? [0, 0, 0]
  const gi = input.giIrr ?? [0, 0, 0]
  const lamp = input.lamp ?? [0, 0, 0]
  const dusk = Number.isFinite(input.dusk ?? 0) ? Math.max(0, Math.min(1, input.dusk ?? 0)) : 0
  const giBounceScale = SHOP_LIGHT_CONSTANTS.underGiBounce * giMix * underW * aoEff
  const duskSky = 1 - 0.45 * dusk
  const lampAo = SHOP_LIGHT_CONSTANTS.lampAoFloor + (1 - SHOP_LIGHT_CONSTANTS.lampAoFloor) * aoEff
  const duskLamp = 0.72 * Math.min(1, dusk * 4) * (lampAo + (1 - lampAo) * underW)
  const out: [number, number, number] = [0, 0, 0]
  for (let c = 0; c < 3; c++) {
    const b = Number.isFinite(input.baseFill[c]) ? Math.max(0, input.baseFill[c]) : 0
    const o = Number.isFinite(opp[c]) ? Math.max(0, opp[c]) : 0
    const gVal = Number.isFinite(gi[c]) ? Math.max(0, Math.min(60000, gi[c])) : 0
    const l = Number.isFinite(lamp[c]) ? Math.max(0, lamp[c]) : 0
    let v = b * (underSkyScale * aoEff)
    if (input.isCanvas) v += o * (transScale * aoEff)
    if (underW > 0.001 && giMix > 0.001) v += gVal * giBounceScale
    if (dusk > 0) v = v * duskSky + duskLamp * l
    out[c] = Number.isFinite(v) ? Math.max(0, v) : 0
  }
  return out
}

/**
 * Pure CPU mirror of `ambientLight`'s `giOverride` + Style C `dayBounce` + `GI_FLOOR` blend for vertical/upward
 * shopfront faces (`underW = 0`) joining the scene's voxel GI (#2648).
 */
export function shopWallGiBlend(
  baseAmb: readonly [number, number, number],
  giIrr: readonly [number, number, number],
  giMix: number,
  day: number,
): [number, number, number] {
  const mixW = Number.isFinite(giMix) ? Math.max(0, Math.min(1, giMix)) : 0
  const d = Number.isFinite(day) ? Math.max(0, Math.min(1, day)) : 0
  const gr = Number.isFinite(giIrr[0]) ? Math.max(0, Math.min(60000, giIrr[0])) : 0
  const gg = Number.isFinite(giIrr[1]) ? Math.max(0, Math.min(60000, giIrr[1])) : 0
  const gb = Number.isFinite(giIrr[2]) ? Math.max(0, Math.min(60000, giIrr[2])) : 0
  const luma = 0.2126 * gr + 0.7152 * gg + 0.0722 * gb
  const desat = 0.5 * d
  const bounced = [
    gr + (luma - gr) * desat,
    gg + (luma - gg) * desat,
    gb + (luma - gb) * desat,
  ]
  const GI_FLOOR = 0.042
  const out: [number, number, number] = [0, 0, 0]
  for (let c = 0; c < 3; c++) {
    const b = Number.isFinite(baseAmb[c]) ? Math.max(0, baseAmb[c]) : 0
    const target = Math.max(bounced[c], GI_FLOOR)
    out[c] = b + (target - b) * mixW
  }
  return out
}

/** Whether two signs hang in the same place and face the same way. */
function sameBoard(a: SignSpec, b: SignSpec): boolean {
  const wide = Math.max(Math.hypot(a.hu[0], a.hu[2]), Math.hypot(b.hu[0], b.hu[2]))
  return Math.hypot(a.at[0] - b.at[0], a.at[2] - b.at[2]) < wide && Math.abs(a.at[1] - b.at[1]) < a.hv[1] + b.hv[1]
    && a.normal[0] * b.normal[0] + a.normal[2] * b.normal[2] > 0.7
}

/**
 * The march's GTAO and voxel GI for something drawn over it, where the marched surface behind the pixel is close enough to
 * share them (#2648). Fittings use it too (fittings-view.ts). Reads `g`, `shadeExtra`, `gtaoTex`, `giTex`, `marchVis1Tex`, `NEAR`.
 */
export const shopSceneLightWgsl = () => /* wgsl */ `
struct ShopSceneLight {
  ao: f32,
  giMix: f32,
  giIrr: vec3f,
  visGate: f32,
}

fn shopDepthGate(meshZ: f32, marchZ: f32) -> f32 {
  var weight = 0.0;
  if (marchZ > 0.0 && meshZ > 0.0) {
    let delta = abs(marchZ - meshZ);
    let nearTol = max(12.0, meshZ * 0.035);
    let farTol = max(28.0, meshZ * 0.09);
    weight = 1.0 - smoothstep(nearTol, farTol, delta);
  }
  return weight;
}

fn sampleShopLight(px: vec2i, meshZ: f32, dist: f32, fineScale: f32) -> ShopSceneLight {
  var out = ShopSceneLight(1.0, 0.0, vec3f(0.0), 0.0);
  let invFine = 1.0 / max(fineScale, 1e-4);
  let visDim = vec2i(textureDimensions(marchVis1Tex, 0));
  let v1 = textureLoad(marchVis1Tex, clamp(px, vec2i(0), max(visDim - vec2i(1), vec2i(0))), 0);
  let marchZ = select(0.0, (NEAR / max(v1.w, 1e-6)) * invFine, v1.w > 1e-6 && v1.x > 0.0);
  let visGate = shopDepthGate(meshZ, marchZ);
  out.visGate = visGate;
  let shadows = (g.flags & ${SHADOWS}u) != 0u;
  let flatMode = (g.flags & 32u) != 0u;
  if (visGate > 0.001 && shadows && !flatMode) {
    let aoTexDim = vec2i(textureDimensions(gtaoTex, 0));
    let giTexDim = vec2i(textureDimensions(giTex, 0));
    let aoInfoDim = vec2i(shadeExtra.gtaoInfo.xy);
    let aoDim = select(aoTexDim, min(aoTexDim, aoInfoDim), aoInfoDim.x > 0 && aoInfoDim.y > 0);
    let maxAo = max(aoDim - vec2i(1), vec2i(0));
    var b0 = vec2i(0);
    var b1 = vec2i(0);
    var w4 = vec4f(0.0);
    var wSum = 0.0;
    let halfAo = shadeExtra.gtaoInfo.z >= 0.5 && aoDim.x > 1 && aoDim.y > 1;
    if (halfAo) {
      let f = vec2f(px) * 0.5;
      b0 = clamp(vec2i(floor(f)), vec2i(0), maxAo);
      b1 = min(b0 + vec2i(1), maxAo);
      let frac = clamp(f - vec2f(b0), vec2f(0.0), vec2f(1.0));
      let c10 = vec2i(b1.x, b0.y);
      let c01 = vec2i(b0.x, b1.y);
      let t00 = textureLoad(gtaoTex, b0, 0);
      let t10 = textureLoad(gtaoTex, c10, 0);
      let t01 = textureLoad(gtaoTex, c01, 0);
      let t11 = textureLoad(gtaoTex, b1, 0);
      let g00 = shopDepthGate(meshZ, t00.g * invFine);
      let g10 = shopDepthGate(meshZ, t10.g * invFine);
      let g01 = shopDepthGate(meshZ, t01.g * invFine);
      let g11 = shopDepthGate(meshZ, t11.g * invFine);
      let omx = 1.0 - frac.x;
      let omy = 1.0 - frac.y;
      w4 = vec4f(omx * omy * g00, frac.x * omy * g10, omx * frac.y * g01, frac.x * frac.y * g11);
      wSum = w4.x + w4.y + w4.z + w4.w;
      if (wSum > 1e-4) {
        let aoVal = clamp((t00.r * w4.x + t10.r * w4.y + t01.r * w4.z + t11.r * w4.w) / wSum, 0.0, 1.0);
        let aoConf = clamp(wSum, 0.0, 1.0);
        out.ao = mix(1.0, aoVal, visGate * aoConf);
      }
    } else if (aoDim.x > 1 && aoDim.y > 1) {
      let t0 = textureLoad(gtaoTex, clamp(px, vec2i(0), maxAo), 0);
      let aoGate = shopDepthGate(meshZ, t0.g * invFine);
      out.ao = mix(1.0, clamp(t0.r, 0.0, 1.0), visGate * aoGate);
    }
    let giGain = shadeExtra.moonshotInfo.z;
    let giInfoDim = vec2i(shadeExtra.moonshotInfo.xy);
    let giDim = select(giTexDim, min(giTexDim, giInfoDim), giInfoDim.x > 0 && giInfoDim.y > 0);
    let distFade = 1.0 - smoothstep(3200.0, 3900.0, dist);
    if (giGain > 0.001 && giDim.x > 1 && giDim.y > 1 && distFade > 0.001) {
      let maxGi = max(giDim - vec2i(1), vec2i(0));
      var giRaw = vec3f(0.0);
      if (halfAo && wSum > 1e-4 && all(giDim == aoDim)) {
        let g00 = textureLoad(giTex, b0, 0).rgb;
        let g10 = textureLoad(giTex, vec2i(b1.x, b0.y), 0).rgb;
        let g01 = textureLoad(giTex, vec2i(b0.x, b1.y), 0).rgb;
        let g11 = textureLoad(giTex, b1, 0).rgb;
        giRaw = (g00 * w4.x + g10 * w4.y + g01 * w4.z + g11 * w4.w) / wSum;
      } else {
        let hPx = clamp(vec2i(floor(vec2f(px) * 0.5)), vec2i(0), maxGi);
        giRaw = textureLoad(giTex, hPx, 0).rgb;
      }
      out.giIrr = min(max(giRaw, vec3f(0.0)), vec3f(60000.0)) * giGain;
      out.giMix = visGate * distFade;
    }
  }
  return out;
}

fn shopIndirectFill(
  baseFill: vec3f,
  oppFill: vec3f,
  lamp: vec3f,
  dusk: f32,
  ny: f32,
  isCanvas: bool,
  ao: f32,
  giMix: f32,
  giIrr: vec3f,
) -> vec3f {
  let underW = smoothstep(-0.1, -0.5, ny);
  let aoClamped = clamp(ao, 0.0, 1.0);
  // Soften GTAO slightly when combined with 80 cm voxel GI to match march-shade without double-darkening creases. Under an
  // awning that lift showed as a pale lining, so an underside keeps the whole of its shade (#2648).
  let soften = mix(0.76, 1.0, underW);
  let aoEff = max(mix(aoClamped, mix(1.0, aoClamped, soften), giMix), mix(0.18, 0.06, underW));
  let underSkyScale = mix(1.0, 0.55, underW);
  var fill = max(baseFill, vec3f(0.0)) * (underSkyScale * aoEff);
  // Thin canvas transmits modest diffused light from its reverse side (tighter under overhangs so undersides stay grounded).
  if (isCanvas) {
    let transScale = mix(0.35, 0.16, underW);
    fill += max(oppFill, vec3f(0.0)) * (transScale * aoEff);
  }
  // Downward-facing undersides catch warm street and shop-window GI bounce without inheriting full vertical-wall sky light.
  if (underW > 0.001 && giMix > 0.001) {
    fill += max(giIrr, vec3f(0.0)) * (0.28 * giMix * underW * aoEff);
  }
  if (dusk > 0.0) {
    let lampAo = mix(mix(${SHOP_LIGHT_CONSTANTS.lampAoFloor.toFixed(2)}, 1.0, aoEff), 1.0, underW);
    fill = fill * (1.0 - 0.45 * dusk) + (0.72 * min(1.0, dusk * 4.0) * lampAo) * max(lamp, vec3f(0.0));
  }
  return max(fill, vec3f(0.0));
}
`

// Generate after boot selects the sun map size, just as the march does.
const streetAir = () => /* wgsl */ `
${GLOBALS}
${SHADE_EXTRA_WGSL}
@group(0) @binding(4) var<uniform> g: Globals;
@group(0) @binding(5) var<uniform> shadeExtra: ShadeExtra;
@group(0) @binding(6) var skyAerialTex: texture_3d<f32>;
@group(0) @binding(7) var skyClampSampler: sampler;
@group(0) @binding(8) var sunMap: texture_2d_array<f32>;
@group(0) @binding(9) var<uniform> skySh: array<vec4f, 9>;
${LIGHT}
${LOCAL_LIGHTS_STRUCT}
@group(0) @binding(13) var<uniform> localLights: LocalLights;
@group(0) @binding(14) var gtaoTex: texture_2d<f32>;
@group(0) @binding(15) var giTex: texture_2d<f32>;
@group(0) @binding(16) var marchVis1Tex: texture_2d<f32>;
${localLightsDiffuse()}
${SKY_IRRADIANCE_WGSL}
${SURFACE_SKY_SH_WGSL}
${DYNAMIC_SHADOW_WGSL}
${dynamicShadowBindings(0, 10)}
${sunlitText(false)}
${NOISE}
${AIR}
${FOG}
${SKY_AERIAL_WGSL}
${SURFACE_AIR_WGSL}
${shopSceneLightWgsl()}
fn streetColour(in: Out, sun: vec3f) -> vec3f {
  let ndc = in.curClip.xy / in.curClip.w;
  let ray = u.forward + u.tanHalf * (u.right * ndc.x * u.aspect + u.up * ndc.y);
  let rd = normalize(ray);
  let dist = length(ray) * in.curClip.w * u.fineScale;
  let uv = ndc * vec2f(0.5,-0.5) + 0.5;
  let n = normalize(in.norm);
  let meshZ = max(in.curClip.w, NEAR);
  let sceneLight = sampleShopLight(vec2i(in.pos.xy), meshZ, dist, u.fineScale);
  let underW = smoothstep(-0.1, -0.5, n.y);
  skyShIrr = surfaceSkySH(n);
  // Use the paint for the same dark-surface lift as the wall. Glazed
  // displays and neon handle their own emission in shopFinish.
  nightAlbedo = select(0.65, dot(in.uvRect.yzw, vec3f(0.2126,0.7152,0.0722)), in.glow == -26.0);
  let ndv = abs(dot(n, rd));
  // The wall behind takes the lower storeys' glow and only the sky the street lets in; its trim stands in the same light.
  let at = g.eye + in.receiver;
  nightGlowW = ${nightGlowAtWgsl('at', 10)};
  // Vertical & upward shopfront faces join the scene's voxel GI directly via ambientLight's giOverride;
  // downward undersides keep occluded sky fill and catch bounded warm bounce in shopIndirectFill.
  giOverride = vec4f(sceneLight.giIrr, sceneLight.giMix * (1.0 - underW));
  let baseFill = ambientLight(n, ndv, u.sun, u.direct).irrad;
  giOverride = vec4f(0.0);
  nightGlowW = vec2f(0.0);
  let isCanvas = in.glow <= -6.0 && in.glow >= -8.0;
  var oppFill = vec3f(0.0);
  if (isCanvas) {
    skyShIrr = surfaceSkySH(-n);
    oppFill = ambientLight(-n, ndv, u.sun, u.direct).irrad;
  }
  let giBounce = ${STYLE_C ? 'dayBounce(sceneLight.giIrr)' : 'sceneLight.giIrr'};
  let fill = shopIndirectFill(baseFill, oppFill, in.lamp, nightT2(), n.y, isCanvas, sceneLight.ao, sceneLight.giMix, giBounce);
  ${STYLE_C ? `// Rain wets what stands in the open: the eye's own roof keeps it off (g.weather.w).
  shopRain = clamp(g.weather.x, 0.0, 1.0) * (1.0 - g.weather.w);
  shopFilm = vec3f(0.0, 1.0, 0.04);
  let lit = signFinish(in, sun, fill);
  let own = lit + shopSheen(fill, ndv, shopFilm);` : 'let own = signFinish(in, sun, fill);'}
  var col = surfaceAir(own, hazeColour(rd), rd, dist, uv);
  // The march zeros this density when the later froxel pass owns the fog.
  if (g.fog.x > 0.0) { col = inFog(col, rd, dist); }
  return col;
}
`

const code = (atmosphere: boolean) => /* wgsl */ `
struct U {
  eye: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, day: f32,
  forward: vec3f, dull: f32,
  sun: vec3f, hasPrevCam: f32,
  eyeDelta: vec3f, jitterX: f32,
  jitterY: f32, timeSec: f32, direct: f32, fineScale: f32,
  prevViewProj: mat4x4f,
}
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var atlas: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;

struct Out {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) uvRect: vec4f,
  @location(2) @interpolate(flat) front: f32,
  @location(3) @interpolate(flat) both: f32,
  @location(4) @interpolate(flat) glow: f32,
  @location(5) @interpolate(flat) norm: vec3f,
  @location(6) @interpolate(flat) uFront: f32,
  @location(7) curClip: vec4f,
  @location(8) prevClip: vec4f,
  @location(9) @interpolate(flat) fade: vec3f,
  ${atmosphere ? '@location(10) receiver: vec3f,\n  @location(11) lamp: vec3f,' : ''}
}

const NEAR = 1.0;
const FAR = 100000.0;
const PIECE_BASE = ${PIECE_BASE}u;
const PIECE_STEPS = ${PIECE_STEPS}.0;

@vertex fn vs(
  @builtin(vertex_index) v: u32,
  @location(0) atGlow: vec4f,
  @location(1) huBoth: vec4f,
  @location(2) hvPad: vec4f,
  @location(3) normPad: vec4f,
  @location(4) uvRect: vec4f,
) -> Out {
  let corner = array<vec2f, 6>(
    vec2f(0.0, 0.0), vec2f(1.0, 0.0), vec2f(1.0, 1.0),
    vec2f(0.0, 0.0), vec2f(1.0, 1.0), vec2f(0.0, 1.0),
  )[v % 6u];
  let relCenter = atGlow.xyz - u.eye;
  let n = normalize(normPad.xyz);
  let front = select(0.0, 1.0, dot(n, relCenter) < 0.0);
  // Derive horizontal face handedness from cross(hu, hv) so double-sided blade signs read left-to-right on both sides even if norm differs.
  let uFront = select(0.0, 1.0, dot(cross(huBoth.xyz, hvPad.xyz), relCenter) < 0.0);
  // What a blast left of a panel is drawn as pieces of it (joinery-damage.ts): the edges of each are in the two spare floats.
  let piece = huBoth.w >= 2.0;
  let across = u32(max(huBoth.w - 2.0, 0.0));
  let along = (across >> 1u);
  let upward = u32(max(hvPad.w, 0.0));
  let low = vec2f(f32(along / PIECE_BASE), f32(upward / PIECE_BASE)) / PIECE_STEPS;
  let high = vec2f(f32(along % PIECE_BASE), f32(upward % PIECE_BASE)) / PIECE_STEPS;
  let quadUv = select(corner, mix(low, high, corner), piece);
  let p = relCenter + huBoth.xyz * (quadUv.x * 2.0 - 1.0) + hvPad.xyz * (quadUv.y * 2.0 - 1.0);
  var out: Out;
  // Keep the sun receiver on the physical plane before applying camera bias.
  ${atmosphere ? 'out.receiver = p * u.fineScale;' : ''}
  // Small depth bias toward camera prevents z-fighting on voxel walls at distance without detaching the sign.
  let dist = max(length(p), 1.0);
  ${STYLE_C && WALLS_ON ? `// The backing inside a bay's painted faces is there to be hidden. At a corner the smooth wall covers it by a quarter of
  // a cell, less than this bias, and its dark edges drew a seam down the bay (#1440). Past the smooth walls it keeps it.
  let pull = select(1.0, smoothstep(520.0, 600.0, dist), atGlow.w == -26.0);` : 'let pull = 1.0;'}
  // Apply the pull to reversed Z only. Scaling p would also shift the
  // previous camera's projection, so lettering would slide over its wall.
  let depthScale = 1.0 - min(2.2, 0.35 + dist * 0.0012) * pull / dist;
  let d = dot(p, u.forward);
  let clip = vec4f(
    dot(p, u.right) / (u.tanHalf * u.aspect),
    dot(p, u.up) / u.tanHalf,
    // Keep w in world cells for reprojection. The march encodes reversed-Z depth at NEAR / (d * fineScale).
    NEAR / (u.fineScale * depthScale),
    d,
  );
  out.curClip = clip;
  out.pos = vec4f(clip.x - u.jitterX * clip.w, clip.y - u.jitterY * clip.w, clip.z, clip.w);
  out.prevClip = u.prevViewProj * vec4f(p + u.eyeDelta, 1.0);
  out.uv = quadUv;
  out.uvRect = uvRect;
  out.front = front;
  // 2: a piece that burst.
  out.both = select(huBoth.w, 1.0 + f32(across & 1u), piece);
  out.glow = atGlow.w;
  out.norm = select(-n, n, front > 0.5);
  // The lamps are metres off and a face is flat, so its corners say enough: at every pixel they cost the pass 0.3 ms (#2591).
  ${atmosphere ? `out.lamp = vec3f(0.0);\n  if (${STYLE_C ? 'nightT2() > 0.0 || g.weather.z > 0.01' : 'g.weather.z > 0.01'}) { out.lamp = localIrradiance(g.eye + out.receiver, out.norm, 0.95); }` : ''}
  out.uFront = uFront;
  // fade = (bornSec, maxDistCells, centerDistCells) for smooth dissolve-in and outer distance fade.
  out.fade = vec3f(select(hvPad.w, 0.0, piece), normPad.w, length(relCenter));
  return out;
}

fn signIgn(px: vec2f) -> f32 {
  // Zero-cost 4x4 Bayer screen-door matrix for 0.25 s prop entrance and ~20 m distance cross-fade (#1613).
  let p = vec2u(floor(px)) & vec2u(3u);
  let idx = (p.y << 2u) | p.x;
  const M = array<f32, 16>(
     0.0,  8.0,  2.0, 10.0,
    12.0,  4.0, 14.0,  6.0,
     3.0, 11.0,  1.0,  9.0,
    15.0,  7.0, 13.0,  5.0,
  );
  return (M[idx] + 0.5) * (1.0 / 16.0);
}

${STYLE_C ? SHOP_SHADING : ''}
${CABINET_SHADING}
fn signFinish(in: Out, sun: vec3f, sky: vec3f) -> vec3f {
  if (isCabinet(in.glow)) { return cabinetFinish(in, sun, sky); }
  return ${STYLE_C ? 'burst(in, shopFinish(in, sun, sky), sky + sun * 0.59)' : 'vec3f(0.0)'};
}
${atmosphere ? streetAir() : ''}
fn evalFs(in: Out) -> vec4f {
  cabinetPx = fwidth(in.uv);
  let cabinet = isCabinet(in.glow);
  if (in.front < 0.5 && in.both < 0.5) { discard; }
  // Smooth outer distance dissolve (last 22 m before cull) and brief 0.25 s dissolve-in on freshly painted signs.
  let distFade = select(1.0, 1.0 - smoothstep(in.fade.y - 220.0, in.fade.y, in.fade.z), in.fade.y > 0.0);
  let bornFade = select(1.0, clamp((u.timeSec - in.fade.x) / 0.25, 0.0, 1.0), in.fade.x > 0.0 && u.timeSec > 0.0);
  // Keep complete mouldings to the range boundary. Per-pixel dissolve
  // on a one-pixel casing looks like broken white and black stitching.
  let vis = ${STYLE_C ? 'select(distFade * bornFade, 1.0, in.glow < 0.0 && !cabinet)' : 'distFade * bornFade'};
  if (vis < 0.999 && (vis <= 0.001 || signIgn(in.pos.xy) > vis)) { discard; }
  var ndl = max(dot(normalize(in.norm), normalize(u.sun)), 0.0);
  ${atmosphere ? `// Only the march can trace a shadow ray through the world. In this
  // mode leave its voxel surface visible. Atlas lettering is independent,
  // and a cabinet has no surface of the world's behind it to leave.
  let shadows = (g.flags & ${SHADOWS}u) != 0u;
  if (in.glow < 0.0 && !cabinet && shadows && g.sunMaps == 0u) { discard; }
  if (ndl > 0.0 && shadows && g.sunMaps != 0u) {
    let receiver = g.eye + in.receiver;
    var visibility = sunlit(receiver, in.norm, 0u);
    // When no tile is ready, only the underlying march can trace the blocker.
    if (visibility < 0.0 && in.glow < 0.0 && !cabinet) { discard; }
    if (visibility > 0.001 && shadeExtra.atmoInfo.z > 0.5) {
      visibility = min(visibility, sampleDynamicSunShadow(receiver + shadeExtra.anchorInfo.xyz, in.norm));
    }
    if (visibility >= 0.0) { ndl *= visibility; }
  }` : ''}
  ${`if (cabinet${STYLE_C ? ' || in.glow < 0.0' : ''}) { return vec4f(${atmosphere ? 'streetColour(in, g.lightSun.rgb * ndl)' : 'signFinish(in, vec3f(u.direct * ndl), vec3f(0.32 + 0.43 * u.day))'}, 1.0); }`}
  // Keep text reading left-to-right on BOTH faces of double-sided blade & archway signs.
  let uCoord = select(1.0 - in.uv.x, in.uv.x, in.uFront > 0.5);
  let vCoord = 1.0 - in.uv.y;
  let sampleUv = mix(in.uvRect.xy, in.uvRect.zw, vec2f(uCoord, vCoord));
  let tex = textureSampleLevel(atlas, samp, sampleUv, 0.0);
  if (tex.a < 0.45) { discard; }
  // Physically grounded daylight shading in linear HDR with realistic sky bounce so shaded storefront signs stay legible.
  let base = pow(max(tex.rgb, vec3f(0.0)), vec3f(2.2));
  let daylight = (0.62 + 0.38 * ndl) * (0.30 + 0.70 * u.day) * (1.0 - 0.18 * u.dull);
  let night = 1.0 - u.day;
  // Illuminated signs & plaza plaques stay crisp in daytime shade and glow warmly in linear HDR at dusk/night.
  let lit = select(max(0.22, daylight), max(daylight, 0.72 * u.day + 0.88 * night), in.glow > 0.5);
  let warmTint = mix(vec3f(1.0), vec3f(1.08, 0.88, 0.64), night * in.glow);
  let gain = pow(lit, 1.8) * 1.65 + select(0.0, 0.65 * night, in.glow > 0.5);
  ${atmosphere ? `let lampWeight = min(1.0, max(${STYLE_C ? 'nightT2()' : '0.0'}, clamp(g.weather.z, 0.0, 1.0)) * 4.0);
  let lampFill = select(base * in.lamp * (0.72 * lampWeight), vec3f(0.0), in.glow > 0.5);` : 'let lampFill = vec3f(0.0);'}
  return vec4f(base * gain * warmTint + lampFill, 1.0);
}

struct SignVelOut { @location(0) colour: vec4f, @location(1) velocity: vec2f }

@fragment fn fs(in: Out) -> @location(0) vec4f {
  return evalFs(in);
}

@fragment fn fs_vel(in: Out) -> SignVelOut {
  let col = evalFs(in);
  // A turn about a fixed eye maps the entire view ray to the same old
  // pixel. Only translation separates the room or reflection from its pane.
  ${STYLE_C ? 'if (rejectPaneHistory && any(u.eyeDelta != vec3f(0.0))) { return SignVelOut(col, vec2f(2.0)); }' : ''}
  if (u.hasPrevCam < 0.5) { return SignVelOut(col, vec2f(0.0)); }
  if (in.curClip.w <= 1e-4 || in.prevClip.w <= 1e-4) { return SignVelOut(col, vec2f(2.0, 2.0)); }
  let curNdc = in.curClip.xy / in.curClip.w;
  let prevNdc = in.prevClip.xy / in.prevClip.w;
  let curUV = vec2f(curNdc.x * 0.5 + 0.5, 0.5 - curNdc.y * 0.5);
  let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
  return SignVelOut(col, prevUV - curUV);
}
`

/** Returns the compiled storefront-signs WGSL module source for CPU/Naga validation (#2648). */
export const storefrontSignShaderCode = (atmosphere: boolean): string => code(atmosphere)

interface SignPipelines {
  readonly bgl: GPUBindGroupLayout
  readonly pipeline: GPURenderPipeline
  readonly pipelineVel: GPURenderPipeline
}

/**
 * One set of sign pipelines per device, scene format and lit variant (#1878). A phone destroys the signs pass when no
 * shop is hydrated and makes it again at the next one; without this memo each remake asked the registry for two new
 * pipelines after the loader (948 ms each on an iPhone, 1.9 s of freeze mid-drive). The bind group layout lives with
 * the pipelines so every pass built on them binds against the layout they were made with.
 */
const signPipelineMemo = new WeakMap<GPUDevice, Map<string, Promise<SignPipelines>>>()

function signPipelinesFor(device: GPUDevice, format: GPUTextureFormat, hasMarch: boolean): Promise<SignPipelines> {
  let byKey = signPipelineMemo.get(device)
  if (!byKey) { byKey = new Map(); signPipelineMemo.set(device, byKey) }
  const key = `${format}:${hasMarch ? 1 : 0}`
  let made = byKey.get(key)
  if (!made) {
    made = buildSignPipelines(device, format, hasMarch)
    byKey.set(key, made)
    // A failed build is forgotten so the next caller (a later warmup or the first sign) can try again.
    made.catch(() => { if (byKey.get(key) === made) byKey.delete(key) })
  }
  return made
}

async function buildSignPipelines(device: GPUDevice, format: GPUTextureFormat, hasMarch: boolean): Promise<SignPipelines> {
  const module = await shader(device, 'storefront-signs', code(hasMarch))
  const bgl = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      ...(hasMarch ? [
        { binding: 4, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
        { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '3d' as const } },
        { binding: 7, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        { binding: 8, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array' as const, sampleType: 'unfilterable-float' as const } },
        { binding: 9, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
        { binding: 10, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
        { binding: 11, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array' as const, sampleType: 'depth' as const } },
        { binding: 12, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'comparison' as const } },
        { binding: 13, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
        { binding: 14, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' as const } },
        { binding: 15, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' as const } },
        { binding: 16, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' as const } },
      ] : []),
    ],
  })
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bgl] })
  const vertexState: GPUVertexState = {
    module,
    entryPoint: 'vs',
    buffers: [
      {
        arrayStride: FLOATS_PER_INST * 4,
        stepMode: 'instance',
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x4' },
          { shaderLocation: 1, offset: 16, format: 'float32x4' },
          { shaderLocation: 2, offset: 32, format: 'float32x4' },
          { shaderLocation: 3, offset: 48, format: 'float32x4' },
          { shaderLocation: 4, offset: 64, format: 'float32x4' },
        ],
      },
    ],
  }
  const [pipeline, pipelineVel] = await Promise.all([
    createRenderPipelineAsync(device, {
      label: 'storefront-signs',
      layout: pipelineLayout,
      vertex: vertexState,
      fragment: { module, entryPoint: 'fs', targets: [{ format }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'storefront-signs-vel',
      layout: pipelineLayout,
      vertex: vertexState,
      fragment: { module, entryPoint: 'fs_vel', targets: [{ format }, { format: VELOCITY_FORMAT }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
    }, { warmPhase: 'first5m' }),
  ])
  return { bgl, pipeline, pipelineVel }
}

/**
 * Compiles every storefront sign pipeline the street can ask for and nothing else: no atlas, no instance buffer, so a
 * phone pays for the pipeline objects alone and no texture memory (#1878). The street's neighbourhood signs are lit by
 * the march (one variant, Style C only) and the walk-in shops' signs are not (the other); the passes made later reuse
 * these through the memo above.
 */
export async function warmStorefrontSignPipelines(device: GPUDevice, format: GPUTextureFormat): Promise<void> {
  await Promise.all([
    signPipelinesFor(device, format, false),
    STYLE_C ? signPipelinesFor(device, format, true) : undefined,
  ])
}

/** Both street and walk-in signs use the same labels but distinct pipeline objects. No atlas or sign placement. */
export async function prepareStorefrontWarmDraw(device: GPUDevice, format: GPUTextureFormat): Promise<WarmDraw> {
  const [plain, lit] = await Promise.all([
    signPipelinesFor(device, format, false),
    STYLE_C ? signPipelinesFor(device, format, true) : undefined,
  ])
  return ctx => {
    const zero = { buffer: warmupBuffer(ctx, Math.max(176, GLOBALS_BYTES, SHADE_EXTRA_BYTES), GPUBufferUsage.UNIFORM | GPUBufferUsage.VERTEX) }
    const tex = warmupTexture(ctx, { size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING })
    const sampler = device.createSampler()
    const entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: zero }, { binding: 1, resource: tex.createView() }, { binding: 2, resource: sampler },
    ]
    const draw = ({ bgl, pipeline, pipelineVel }: SignPipelines) => {
      const group = device.createBindGroup({ layout: bgl, entries })
      for (const pipe of [pipeline, pipelineVel]) {
        const pass = warmupPass(ctx, pipe, pipe === pipeline ? [ctx.colorView] : [ctx.colorView, ctx.velocityView])
        pass.setBindGroup(0, group)
        pass.setVertexBuffer(0, zero.buffer)
        pass.draw(6)
        pass.end()
      }
    }
    draw(plain)
    if (lit) {
      const aerial = warmupTexture(ctx, { size: [1, 1, 1], dimension: '3d', format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING })
      const shadow = warmupTexture(ctx, { size: [1, 1], format: DEPTH, usage: GPUTextureUsage.TEXTURE_BINDING })
      const halfTex = warmupTexture(ctx, { size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
      const vis1Tex = warmupTexture(ctx, { size: [1, 1], format: 'rgba32float', usage: GPUTextureUsage.TEXTURE_BINDING })
      entries.push(
        { binding: 4, resource: zero }, { binding: 5, resource: zero },
        { binding: 6, resource: aerial.createView() }, { binding: 7, resource: sampler },
        { binding: 8, resource: tex.createView({ dimension: '2d-array' }) },
        { binding: 9, resource: zero }, { binding: 10, resource: zero },
        { binding: 11, resource: shadow.createView({ dimension: '2d-array' }) },
        { binding: 12, resource: device.createSampler({ compare: 'greater' }) },
        { binding: 13, resource: { buffer: warmupBuffer(ctx, LIGHTS_BYTES, GPUBufferUsage.UNIFORM) } },
        { binding: 14, resource: halfTex.createView() },
        { binding: 15, resource: halfTex.createView() },
        { binding: 16, resource: vis1Tex.createView() },
      )
      draw(lit)
    }
  }
}

export async function createStorefrontSigns(
  device: GPUDevice,
  format: GPUTextureFormat,
  options?: {
    slotW?: number
    slotH?: number
    rows?: number
    painter?: SignPainter
    march?: Pick<Marcher, 'globals' | 'shadeExtra' | 'skySh' | 'aerialView' | 'direct' | 'fineScale' | 'sun' | 'dynShadowSource' | 'localLights'>
      & Partial<Pick<Marcher, 'gtaoView' | 'giView' | 'vis1View'>>
  },
): Promise<StorefrontSigns> {
  const slotW = options?.slotW ?? BUDGET.signSlot[0]
  const slotH = options?.slotH ?? BUDGET.signSlot[1]
  const rows = Math.max(1, Math.min(ROWS, Math.round(options?.rows ?? ROWS)))
  const maxSigns = COLS * rows
  const atlasW = COLS * slotW
  const atlasH = rows * slotH
  const march = STYLE_C ? options?.march : undefined
  const { bgl, pipeline, pipelineVel } = await signPipelinesFor(device, format, !!march)

  const atlas = device.createTexture({
    label: 'storefront-sign-atlas',
    size: [atlasW, atlasH],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  })
  const atlasView = atlas.createView()
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
  const uniforms = device.createBuffer({ size: 176, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  // A cabinet is drawn as several sides where another sign is one.
  const capacity = maxSigns * CABINET_PARTS + (STYLE_C ? MAX_PANELS : 0)
  const instances = device.createBuffer({
    size: capacity * FLOATS_PER_INST * 4,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  })

  // Lazy 1x1 dummy fallbacks (GTAO=1.0, GI=0.0, depth=0.0) when a standalone caller omits march scene-light views (#2648).
  let fallbackGtaoTex: GPUTexture | null = null
  let fallbackGtaoView: GPUTextureView | null = null
  let fallbackGiTex: GPUTexture | null = null
  let fallbackGiView: GPUTextureView | null = null
  let fallbackVis1Tex: GPUTexture | null = null
  let fallbackVis1View: GPUTextureView | null = null
  const getFallbackGtao = (): GPUTextureView => {
    if (!fallbackGtaoView) {
      fallbackGtaoTex = device.createTexture({
        label: 'storefront-gtao-fallback',
        size: [1, 1],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      device.queue.writeTexture?.({ texture: fallbackGtaoTex }, new Uint16Array([0x3c00, 0x7bff, 0, 0]), { bytesPerRow: 8 }, [1, 1])
      fallbackGtaoView = fallbackGtaoTex.createView()
    }
    return fallbackGtaoView
  }
  const getFallbackGi = (): GPUTextureView => {
    if (!fallbackGiView) {
      fallbackGiTex = device.createTexture({
        label: 'storefront-gi-fallback',
        size: [1, 1],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      device.queue.writeTexture?.({ texture: fallbackGiTex }, new Uint16Array([0, 0, 0, 0]), { bytesPerRow: 8 }, [1, 1])
      fallbackGiView = fallbackGiTex.createView()
    }
    return fallbackGiView
  }
  const getFallbackVis1 = (): GPUTextureView => {
    if (!fallbackVis1View) {
      fallbackVis1Tex = device.createTexture({
        label: 'storefront-vis1-fallback',
        size: [1, 1],
        format: 'rgba32float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      device.queue.writeTexture?.({ texture: fallbackVis1Tex }, new Float32Array([-1, -1, 0, 0]), { bytesPerRow: 16 }, [1, 1])
      fallbackVis1View = fallbackVis1Tex.createView()
    }
    return fallbackVis1View
  }

  let bound: {
    aerial?: GPUTextureView
    skySh?: GPUBuffer
    dyn?: ReturnType<Marcher['dynShadowSource']>
    gtao?: GPUTextureView
    gi?: GPUTextureView
    vis1?: GPUTextureView
    group: GPUBindGroup
  } | null = null
  const bindFor = () => {
    const aerial = march?.aerialView, skySh = march?.skySh, dyn = march?.dynShadowSource()
    const gtao = march ? (march.gtaoView ?? getFallbackGtao()) : undefined
    const gi = march ? (march.giView ?? getFallbackGi()) : undefined
    const vis1 = march ? (march.vis1View ?? getFallbackVis1()) : undefined
    if (
      !bound
      || bound.aerial !== aerial
      || bound.skySh !== skySh
      || bound.dyn !== dyn
      || bound.gtao !== gtao
      || bound.gi !== gi
      || bound.vis1 !== vis1
    ) {
      bound = {
        aerial, skySh, dyn, gtao, gi, vis1,
        group: device.createBindGroup({
          layout: bgl,
          entries: [
            { binding: 0, resource: { buffer: uniforms } },
            { binding: 1, resource: atlasView },
            { binding: 2, resource: sampler },
            ...(march && aerial && dyn && gtao && gi && vis1 ? [
              { binding: 4, resource: { buffer: march.globals } },
              { binding: 5, resource: { buffer: march.shadeExtra } },
              { binding: 6, resource: aerial },
              { binding: 7, resource: sampler },
              { binding: 8, resource: march.sun.all },
              { binding: 9, resource: { buffer: march.skySh } },
              { binding: 10, resource: { buffer: dyn.uniform } },
              { binding: 11, resource: dyn.view },
              { binding: 12, resource: dyn.sampler },
              { binding: 13, resource: { buffer: march.localLights.buffer } },
              { binding: 14, resource: gtao },
              { binding: 15, resource: gi },
              { binding: 16, resource: vis1 },
            ] : []),
          ],
        }),
      }
    }
    return bound.group
  }

  // A sign's picture is painted by the sign worker (sign-paint.ts, #958: its words' `measureText` and `fillText` held
  // the page's thread 7 to 8 ms a sign on an AMD APU) and uploaded when it comes; until then its slot is not drawn.
  const painter = options?.painter ?? signPainter()

  // LRU-like slot allocation: maps sign id -> slot index [0..maxSigns-1].
  // At most this many signs are asked for a frame, shared across `sync()` and `prepare()` so both calls within the
  // same animation frame never double the budget.
  const MAX_PAINTS_PER_FRAME = 4
  let paintedThisFrame = 0
  const wanted = new Set<string>()
  const slotOf = new Map<string, number>()
  const slotOwner: (string | null)[] = Array(maxSigns).fill(null)
  const slotPainted: boolean[] = Array(maxSigns).fill(false)
  const slotAsked: boolean[] = Array(maxSigns).fill(false)
  // Which sign a slot holds now: a picture that comes for an older one (the slot freed or given to another) is dropped.
  const slotGen = new Uint32Array(maxSigns)
  const slotBornSec = new Float32Array(maxSigns)
  const freeSlot = (slot: number) => { slotPainted[slot] = false; slotAsked[slot] = false; slotGen[slot]++; slotBornSec[slot] = 0 }
  const startPerf = performance.now()
  let hasDrawnFrame = false
  let currentSpecs: readonly SignSpec[] = []
  let streetSpecs: readonly SignSpec[] = [], lent: readonly SignSpec[] = []
  let hasPendingPaints = false
  const instData = new Float32Array(maxSigns * CABINET_PARTS * FLOATS_PER_INST)
  const uData = new Float32Array(44)
  const prevCamZero: [number, number, number] = [0, 0, 0]
  const prevCamWrap = {
    eye: prevCamZero,
    forward: [0, 0, 1] as readonly [number, number, number],
    right: [1, 0, 0] as readonly [number, number, number],
    up: [0, 1, 0] as readonly [number, number, number],
    tanHalf: 1,
  }
  let panels: StreetPanels | undefined
  let panelCount = 0
  let signCount = 0
  let partCount = 0
  let activeCount = 0
  let preparedBind: GPUBindGroup | null = null
  let preparedCount = 0
  let preparedWriteVel = false

  /** Asks the sign worker for `spec`'s picture and lays it in `slot` when it comes, if the slot still holds it. */
  const ask = (slot: number, spec: SignSpec) => {
    const gen = slotGen[slot]
    slotAsked[slot] = true
    const { plain, style } = spec
    // A narrow blade reads a word to a line.
    const work: SignWork = plain
      ? { words: { text: plain.aspect < 1.5 ? spec.title.trim().replace(/\s+/g, '\n') : spec.title, style: { ground: style.bg, ink: style.ink }, aspect: plain.aspect } }
      : { sign: { title: spec.title, subtitle: spec.subtitle, category: spec.category, kind: spec.kind, cabinet: spec.cabinet, style } }
    painter.paint({ w: slotW, h: slotH, ...work }).then((bitmap) => {
      if (slotGen[slot] !== gen) { bitmap.close(); return }
      device.queue.copyExternalImageToTexture({ source: bitmap }, { texture: atlas, origin: [(slot % COLS) * slotW, Math.floor(slot / COLS) * slotH, 0] }, [slotW, slotH])
      bitmap.close()
      slotPainted[slot] = true
      slotBornSec[slot] = hasDrawnFrame ? Math.max(0.01, (performance.now() - startPerf) * 0.001) : 0
      // (Drawn from the next `prepare`, which lays out the instances again.)
      hasPendingPaints = true
    }, () => { /* said on the console by the painter; the slot stays undrawn */ })
  }

  let originX = 0, originZ = 0
  /** The signs whose pictures are in, which are the ones drawn. */
  const shown: SignSpec[] = []
  const uploadActiveInstances = (paintBudget: number) => {
    let paintedNow = 0
    let pending = false
    let outIdx = 0
    let drawn = 0
    shown.length = 0
    for (let i = 0; i < currentSpecs.length; i++) {
      const spec = currentSpecs[i]
      const slot = slotOf.get(spec.id)
      if (slot === undefined) continue
      if (!slotPainted[slot]) {
        if (slotAsked[slot]) continue
        if (paintedNow < paintBudget) { ask(slot, spec); paintedNow++ } else pending = true
        continue
      }
      // The atlas upload succeeded and this instance will be drawn.
      // Patch one float rather than uploading the block of panels again.
      const word = panels?.fascias?.get(spec.id)
      if (panels && word !== undefined && panels.data[word] !== 1) for (const at of flagWords(panels.data, word)) {
        panels.data[at] = 1
        device.queue.writeBuffer(instances, at * 4, panels.data, at, 1)
      }
      const col = slot % COLS
      const row = Math.floor(slot / COLS)
      // Inset UV by half a texel so linear filtering never bleeds from neighboring atlas slots.
      const u0 = (col * slotW + 0.5) / atlasW
      const v0 = (row * slotH + 0.5) / atlasH
      const u1 = ((col + 1) * slotW - 0.5) / atlasW
      const v1 = ((row + 1) * slotH - 0.5) / atlasH

      drawn++
      shown.push(spec)
      if (spec.cabinet) {
        outIdx += cabinetParts(instData, outIdx, spec, originX, originZ, [u0, v0, u1, v1], slotBornSec[slot])
        continue
      }
      const thick = spec.plain?.thick ?? 0
      for (const side of thick ? [1, -1] : [1]) {
        const o = outIdx * FLOATS_PER_INST
        instData[o + 0] = spec.at[0] + spec.normal[0] * thick * side - originX
        instData[o + 1] = spec.at[1]
        instData[o + 2] = spec.at[2] + spec.normal[2] * thick * side - originZ
        instData[o + 3] = spec.style.glow ? 1 : 0
        instData[o + 4] = spec.hu[0] * side
        instData[o + 5] = spec.hu[1] * side
        instData[o + 6] = spec.hu[2] * side
        instData[o + 7] = spec.both && !thick ? 1 : 0
        instData[o + 8] = spec.hv[0]
        instData[o + 9] = spec.hv[1]
        instData[o + 10] = spec.hv[2]
        instData[o + 11] = slotBornSec[slot]
        instData[o + 12] = spec.normal[0] * side
        instData[o + 13] = spec.normal[1] * side
        instData[o + 14] = spec.normal[2] * side
        instData[o + 15] = spec.maxDistCells ?? 0
        instData[o + 16] = u0
        instData[o + 17] = v0
        instData[o + 18] = u1
        instData[o + 19] = v1
        outIdx++
      }
    }
    hasPendingPaints = pending
    signCount = drawn
    partCount = outIdx
    activeCount = panelCount + partCount
    // (The street's signs only: a room's are lit by its own lamps.)
    if (march) signLight.show(self, shown, panels)
    if (partCount > 0) {
      device.queue.writeBuffer(instances, panelCount * FLOATS_PER_INST * 4, instData.subarray(0, partCount * FLOATS_PER_INST))
    }
    return paintedNow
  }

  const self: StorefrontSigns = {
    capacity: maxSigns,
    get count() {
      return signCount
    },
    clear() {
      signLight.drop(self)
      shopLight.drop(self)
      slotOf.clear()
      slotOwner.fill(null)
      for (let i = 0; i < maxSigns; i++) freeSlot(i)
      hasDrawnFrame = false
      currentSpecs = streetSpecs = []
      hasPendingPaints = false
      paintedThisFrame = 0
      panels = undefined
      panelCount = 0
      signCount = 0
      partCount = 0
      activeCount = 0
      preparedCount = 0
    },
    destroy() {
      self.clear()
      atlas.destroy()
      uniforms.destroy()
      instances.destroy()
      fallbackGtaoTex?.destroy(); fallbackGtaoTex = null; fallbackGtaoView = null
      fallbackGiTex?.destroy(); fallbackGiTex = null; fallbackGiView = null
      fallbackVis1Tex?.destroy(); fallbackVis1Tex = null; fallbackVis1View = null
      bound = null
      preparedBind = null
    },
    sync(specs, joinery) {
      // Place the stable geometry first so asynchronous lettering uploads
      // never move or re-upload the entire block of window instances.
      originX = joinery?.originX ?? Math.round(lent[0]?.at[0] ?? 0)
      originZ = joinery?.originZ ?? Math.round(lent[0]?.at[2] ?? 0)
      panelCount = (joinery?.data.length ?? 0) / FLOATS_PER_INST
      panels = joinery
      if (march) shopLight.show(self, panels)
      streetSpecs = specs
      const all = lent.length ? [...lent, ...specs.filter((own) => !lent.some((other) => sameBoard(own, other)))] : specs
      const capped = all.length > maxSigns ? all.slice(0, maxSigns) : all
      wanted.clear()
      for (let i = 0; i < capped.length; i++) wanted.add(capped[i].id)
      // Free slots no longer in the active window.
      for (let i = 0; i < maxSigns; i++) {
        const owner = slotOwner[i]
        if (owner && !wanted.has(owner)) {
          slotOf.delete(owner)
          slotOwner[i] = null
          freeSlot(i)
        }
      }
      for (let i = 0; i < capped.length; i++) {
        const spec = capped[i]
        if (slotOf.has(spec.id)) continue
        const slot = slotOwner.indexOf(null)
        if (slot < 0) continue
        slotOwner[slot] = spec.id
        slotOf.set(spec.id, slot)
        freeSlot(slot)
      }
      if (joinery?.data.length) {
        for (const [id, word] of joinery.fascias ?? []) {
          const slot = slotOf.get(id)
          for (const at of flagWords(joinery.data, word)) joinery.data[at] = slot !== undefined && slotPainted[slot] ? 1 : 0
        }
        device.queue.writeBuffer(instances, 0, joinery.data)
      }
      currentSpecs = capped
      // Share MAX_PAINTS_PER_FRAME across `sync()` and `prepare()` so entering a dense retail street stays budgeted.
      const budget = Math.max(0, MAX_PAINTS_PER_FRAME - paintedThisFrame)
      paintedThisFrame += uploadActiveInstances(budget)
    },
    lend(specs) {
      if (!specs.length && !lent.length) return
      lent = specs.slice(0, Math.floor(maxSigns / 4))
      self.sync(streetSpecs, panels)
    },
    prepare(to, view, sun, day, dull, faced = null, temporal) {
      preparedWriteVel = Boolean(temporal?.writeVelocity)
      if (hasPendingPaints && paintedThisFrame < MAX_PAINTS_PER_FRAME) {
        uploadActiveInstances(MAX_PAINTS_PER_FRAME - paintedThisFrame)
      }
      paintedThisFrame = 0
      if (activeCount <= 0) {
        preparedCount = 0
        return false
      }
      const jx = temporal?.ndcJitter[0] ?? 0
      const jy = temporal?.ndcJitter[1] ?? 0
      const prevView = temporal?.prevView ?? null
      const hasPrevCam = prevView !== null
      uData[0] = view.eye[0] - originX; uData[1] = view.eye[1]; uData[2] = view.eye[2] - originZ; uData[3] = view.tanHalf
      uData[4] = view.right[0]; uData[5] = view.right[1]; uData[6] = view.right[2]; uData[7] = to.size[0] / to.size[1]
      uData[8] = view.up[0]; uData[9] = view.up[1]; uData[10] = view.up[2]; uData[11] = day
      uData[12] = view.forward[0]; uData[13] = view.forward[1]; uData[14] = view.forward[2]; uData[15] = dull
      uData[16] = sun[0]; uData[17] = sun[1]; uData[18] = sun[2]; uData[19] = hasPrevCam ? 1 : 0
      if (hasPrevCam) {
        // Store eye delta in f64 before casting to f32 so UTM world coords preserve sub-pixel precision.
        uData[20] = view.eye[0] - prevView.eye[0]
        uData[21] = view.eye[1] - prevView.eye[1]
        uData[22] = view.eye[2] - prevView.eye[2]
        prevCamWrap.forward = prevView.forward
        prevCamWrap.right = prevView.right
        prevCamWrap.up = prevView.up
        prevCamWrap.tanHalf = prevView.tanHalf
        uData.set(viewProjection(prevCamWrap, temporal!.prevAspect, NEAR, FAR), 28)
      } else {
        uData[20] = 0; uData[21] = 0; uData[22] = 0
        uData.fill(0, 28, 44)
      }
      uData[23] = jx; uData[24] = jy; uData[25] = Math.max(0.01, (performance.now() - startPerf) * 0.001)
      uData[26] = march?.direct ?? day; uData[27] = march?.fineScale ?? 1
      hasDrawnFrame = true
      device.queue.writeBuffer(uniforms, 0, uData)
      preparedBind = bindFor()
      preparedCount = activeCount
      return true
    },
    record(pass) {
      if (preparedCount <= 0 || !preparedBind) return
      pass.setPipeline(preparedWriteVel ? pipelineVel : pipeline)
      pass.setBindGroup(0, preparedBind)
      pass.setVertexBuffer(0, instances)
      pass.draw(6, preparedCount)
    },
    draw(encoder, to, view, sun, day, dull, faced = null, sharedPass) {
      if (!self.prepare(to, view, sun, day, dull, faced)) return
      if (sharedPass) { self.record(sharedPass); return }
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: to.color, loadOp: 'load', storeOp: 'store' }],
        depthStencilAttachment: { view: to.depth, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(0, 0, to.size[0], to.size[1])
      self.record(pass)
      pass.end()
    },
  }
  return self
}
