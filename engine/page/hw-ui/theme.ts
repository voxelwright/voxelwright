// The #1351 modular hardware build as the hardware UI pass's material uniform (#1360). No DOM here.
//
// Every colour comes from the same token the CSS fallback paints with (engine/kit/css/hardware-craft.css); the
// test (engine/test/hw-ui-gpu.mjs) reads that file and holds the two together, so the GPU look and the zero-JS look
// cannot drift apart. Translucent resins get their Beer-Lambert coefficients from the CSS resin colour itself:
// light through one wall comes out the resin colour (`--vx-craft-resin-hi`), through the thinner centre a paler
// tint of it, through a boss twice as thick a deep colour of the same hue as `--vx-craft-resin-lo`.

import { HARDWARE_OPTIONS, HARDWARE_PRESETS, resolveHardwareBuild } from '../../kit/src/core/hardware-theme.js'

type Rgb = [number, number, number]

/** A resolved #1351 build. The kit's JS infers the default's literals as the only values, so it is widened here. */
export interface HwBuild {
  enclosure: string
  keycapMaterial: string
  lightingMode: string
  lightingColor: string
  lightingBrightness: number
  hardwareFinish: string
  deskMat: string
  syncMatToEnclosure: boolean
  switchSound: string
}

/** `resolveHardwareBuild`, typed as any build rather than the default one. */
export function resolveBuild(choices?: unknown): HwBuild {
  return resolveHardwareBuild(choices) as HwBuild
}

/** sRGB hex (`#rrggbb`, alpha digits ignored) to linear light. */
export function hexToLinear(hex: string): Rgb {
  const m = /^#([0-9a-f]{6})/i.exec(hex)
  if (!m) throw new Error(`not a colour: ${hex}`)
  const n = parseInt(m[1], 16)
  const ch = (v: number) => {
    const c = v / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return [ch((n >> 16) & 255), ch((n >> 8) & 255), ch(n & 255)]
}

export interface EnclosureSpec {
  /** Face colour of an opaque plate, or the thin-edge resin colour (`--vx-craft-resin-hi`) of a translucent one. */
  plate: string
  /** Thick-wall resin colour (`--vx-craft-resin-lo`), translucent enclosures only. */
  deep?: string
  /** Encased PCB trace colour (`--vx-craft-trace`), translucent enclosures only. */
  trace?: string
  /** Side-cheek colour (walnut, titanium, glaze). */
  cheek: string
  /** 0: opaque; 1: light passes and refracts. */
  translucency: number
  /** Index of refraction (1.49 polycarbonate resin, 1.52 smoked glass); 1.5 opaque lacquer for Fresnel. */
  ior: number
  roughness: number
}

/** Enclosures, keyed as `HARDWARE_OPTIONS.enclosure`. Hex values are hardware-craft.css tokens. */
export const ENCLOSURES: Readonly<Record<string, EnclosureSpec>> = Object.freeze({
  'graphite-walnut': { plate: '#313338', cheek: '#71482e', translucency: 0, ior: 1.5, roughness: 0.42 },
  'smoke-poly': { plate: '#495865', deep: '#141d29', trace: '#aeccdf', cheek: '#141d29', translucency: 1, ior: 1.52, roughness: 0.06 },
  'walnut-bronze': { plate: '#30271f', cheek: '#71482e', translucency: 0, ior: 1.5, roughness: 0.4 },
  'forged-carbon': { plate: '#1e2023', cheek: '#bac1c5', translucency: 0, ior: 1.5, roughness: 0.3 },
  'glazed-ceramic': { plate: '#f7f4eb', cheek: '#ece9df', translucency: 0, ior: 1.54, roughness: 0.07 },
  'jade-poly': { plate: '#328a83', deep: '#062c29', trace: '#cf9053', cheek: '#062c29', translucency: 1, ior: 1.49, roughness: 0.05 },
  'purple-poly': { plate: '#8262a1', deep: '#27173e', trace: '#cec6ba', cheek: '#27173e', translucency: 1, ior: 1.49, roughness: 0.05 },
})

export interface KeycapSpec {
  /** Cap face (`--vx-craft-cap` middle stop, or `--vx-craft-resin-face`). */
  cap: string
  /** The primary (Vermilion) cap, or `--vx-craft-resin-main` on frosted resin. */
  primary: string
  translucency: number
  roughness: number
  /** Rise above the plate, px (`--vx-craft-rise`). */
  rise: number
}

/** Keycap materials, keyed as `HARDWARE_OPTIONS.keycapMaterial`. */
export const KEYCAPS: Readonly<Record<string, KeycapSpec>> = Object.freeze({
  'sculpted-pbt': { cap: '#28282c', primary: '#ff4726', translucency: 0, roughness: 0.62, rise: 4 },
  'clear-poly': { cap: '#74949c', primary: '#ff4726', translucency: 0.85, roughness: 0.12, rise: 4 },
  'ridgeline-pbt': { cap: '#d8c29c', primary: '#c77858', translucency: 0, roughness: 0.6, rise: 4 },
  'low-profile-pbt': { cap: '#252a30', primary: '#ff4726', translucency: 0, roughness: 0.58, rise: 2 },
  'glazed-ceramic': { cap: '#fefbef', primary: '#ff5b37', translucency: 0, roughness: 0.08, rise: 5 },
  'frosted-jade': { cap: '#276c66', primary: '#ffbf71', translucency: 0.55, roughness: 0.5, rise: 4 },
  'frosted-purple': { cap: '#654290', primary: '#ffa3ee', translucency: 0.55, roughness: 0.5, rise: 4 },
})

export interface FinishSpec {
  /** Brightest stop of `--vx-craft-metal`: a metal's reflectance at normal incidence. */
  f0: string
  roughness: number
  /** Brushed grain runs along the knob's turn and the toggle's bat. */
  brushed: boolean
}

/** Metal finishes, keyed as `HARDWARE_OPTIONS.hardwareFinish`. */
export const FINISHES: Readonly<Record<string, FinishSpec>> = Object.freeze({
  'brass-gunmetal': { f0: '#efce87', roughness: 0.3, brushed: false },
  'silver-chrome': { f0: '#e3eaf0', roughness: 0.12, brushed: false },
  'brushed-brass': { f0: '#d8bf82', roughness: 0.34, brushed: true },
  'silver-titanium': { f0: '#c3c8cb', roughness: 0.3, brushed: true },
  'mirror-chrome': { f0: '#ffffff', roughness: 0.04, brushed: false },
  'satin-brass': { f0: '#e2c597', roughness: 0.42, brushed: false },
  'blasted-chrome': { f0: '#d1cdd9', roughness: 0.55, brushed: false },
})

/** The spectrum mode's second hue (hardware-craft.css `--vx-craft-secondary`). */
export const SPECTRUM_SECONDARY = '#ec52f1'
/** Thickness of the thin plate centre and of a wall, in units of the coefficient's reference thickness. */
export const CENTER_THICKNESS = 0.35
export const WALL_THICKNESS = 1
/** HDR gain of a fully driven LED before the display transform: an LED is a light, brighter than paper white. */
export const LED_GAIN = 4

/** vec4s in the `Theme` uniform (wgsl.ts). */
export const THEME_VEC4S = 13
export const THEME_BYTES = THEME_VEC4S * 16

export interface HwTheme {
  build: HwBuild
  /** Whether any of its materials passes light (picks the TRANSLUCENT pipeline). */
  translucent: boolean
  /** A powered guide can light other keys through a transparent enclosure. */
  transmitsLight: boolean
  /** Beer-Lambert coefficient per reference thickness, per channel. */
  sigma: Rgb
  /** Packed uniform, `THEME_VEC4S` vec4s. */
  data: Float32Array<ArrayBuffer>
}

/** -ln(resin colour) per channel: light through one reference thickness comes out that colour. */
export function absorptionFrom(hex: string): Rgb {
  const c = hexToLinear(hex)
  return [-Math.log(Math.max(c[0], 1e-3)), -Math.log(Math.max(c[1], 1e-3)), -Math.log(Math.max(c[2], 1e-3))]
}

/** Maps any #1351 build (partial, stored or a preset's) to the pass's material uniform. */
export function themeFromBuild(choices?: unknown): HwTheme {
  const build = resolveBuild(choices)
  const enc = ENCLOSURES[build.enclosure] ?? ENCLOSURES['graphite-walnut']
  const cap = KEYCAPS[build.keycapMaterial] ?? KEYCAPS['sculpted-pbt']
  const fin = FINISHES[build.hardwareFinish] ?? FINISHES['brass-gunmetal']
  const plate = hexToLinear(enc.plate)
  const sigma: Rgb = enc.translucency > 0 ? absorptionFrom(enc.plate) : [0, 0, 0]
  const capSigma: Rgb = cap.translucency > 0 ? absorptionFrom(cap.cap) : [0, 0, 0]
  const trace = hexToLinear(enc.trace ?? enc.plate)
  const cheek = hexToLinear(enc.cheek)
  const f0 = hexToLinear(fin.f0)
  const capRgb = hexToLinear(cap.cap)
  const primary = hexToLinear(cap.primary)
  const power = build.lightingMode === 'off' ? 0 : build.lightingBrightness
  const led = hexToLinear(build.lightingColor).map(v => v * power * LED_GAIN) as Rgb
  const second = build.lightingMode === 'spectrum' ? hexToLinear(SPECTRUM_SECONDARY).map(v => v * power * LED_GAIN) as Rgb : led
  const mode = build.lightingMode === 'off' ? 0 : build.lightingMode === 'spectrum' ? 2 : 1
  // Ceramic and lacquered opaque builds bounce more of the LED back off the walls (CSS `--vx-craft-bounce`).
  const bounce = build.enclosure === 'glazed-ceramic' ? 0.35 : 0.12
  const data = new Float32Array(THEME_VEC4S * 4)
  data.set([...plate, enc.translucency], 0)
  data.set([enc.ior, enc.roughness, CENTER_THICKNESS, WALL_THICKNESS], 4)
  data.set([...sigma, enc.translucency > 0 ? 1 : 0], 8)
  data.set([...trace, enc.translucency > 0 ? 1 : 0], 12)
  // What slides or is thrown is gunmetal beside the default brass, and the build's own metal otherwise.
  data.set([...cheek, build.hardwareFinish === 'brass-gunmetal' ? 1 : 0], 16)
  data.set([...f0, fin.roughness], 20)
  data.set([...capRgb, cap.translucency], 24)
  data.set([cap.roughness, cap.rise, cap.translucency > 0 ? 1.49 : 1.5, fin.brushed ? 1 : 0], 28)
  data.set([...primary, cap.translucency], 32)
  data.set([...led, mode], 36)
  data.set([...second, bounce], 40)
  data.set([...capSigma, build.keycapMaterial === 'glazed-ceramic' || build.enclosure === 'glazed-ceramic' ? 1 : 0], 44)
  // Dark, a lens still has its colour, so it does not come from the powered LED above.
  data.set([...hexToLinear(build.lightingColor), power], 48)
  const transmitsLight = power > 0 && enc.translucency > 0 && cap.translucency > 0
  return { build, translucent: enc.translucency > 0 || cap.translucency > 0, transmitsLight, sigma, data }
}

/**
 * The LED accent the weapon wheel's grooves light in, by enclosure: its preset's lighting colour (hardware-theme.js), so a preset's
 * accent has one owner. Obsidian & Walnut and Glossy White Ceramic light Golden Gate Vermilion, Atomic Purple electric
 * cyan. An enclosure no preset wears lights Vermilion.
 */
export function wheelAccent(enclosure: string): string {
  for (const { build } of Object.values(HARDWARE_PRESETS) as { build: { enclosure: string; lightingColor: string } }[]) if (build.enclosure === enclosure) return build.lightingColor
  return '#FF4F24'
}

/** Every option the kit offers has a material here (the test walks `HARDWARE_OPTIONS` with this). */
export function missingMaterials(): string[] {
  const missing: string[] = []
  for (const id of HARDWARE_OPTIONS.enclosure) if (!ENCLOSURES[id]) missing.push(`enclosure ${id}`)
  for (const id of HARDWARE_OPTIONS.keycapMaterial) if (!KEYCAPS[id]) missing.push(`keycap ${id}`)
  for (const id of HARDWARE_OPTIONS.hardwareFinish) if (!FINISHES[id]) missing.push(`finish ${id}`)
  return missing
}
