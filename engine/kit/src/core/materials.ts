// Materials. A material is what a voxel is made of, and it says what the voxel is for.
// Each has a designed colour for day (light) and night (dark): the colour of its front face.
// The renderer derives the top, side and shadowed tones from it.

import type { Light } from '../../../blocks/pass.ts';

/** The time of day a part is drawn for. */
export type Theme = 'day' | 'night';
/** Red, green and blue, 0 to 1. */
export type Rgb = [number, number, number];
/** How much lighter or darker the voxel at x, y, z is than its material's colour, for materials with a pattern. */
export type Grain = (x: number, y: number, z: number) => number;

/** A material as it is written: colours as '#rrggbb'. */
export interface MaterialOptions {
  day: string;
  /** Left out: the day's colour. */
  night?: string;
  /** How much one voxel may differ in lightness from its neighbour. 0.02 if left out. */
  jitter?: number;
  /** How much a voxel emits, 0 to 1. */
  glow?: number;
  grain?: Grain | null;
  /** No grid between its voxels. */
  seamless?: boolean;
  /** How much of what is behind it shows through, 0 to 1. Only a look's own colours for a material are read for it. */
  transmission?: number;
}

/** A material as the voxels are painted from it. `hex` is what it was written as. */
export interface Material {
  name: string;
  id: number;
  day: Rgb;
  night: Rgb;
  jitter: number;
  glow: number;
  grain: Grain | null;
  seamless: boolean;
  hex: MaterialOptions;
  /** Set where a look has its own colours for the material (look.ts tableOf). */
  transmission?: number;
}

const hex = (h: string): Rgb => [parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255];

// jitter: how much one voxel may differ in lightness from its neighbour (the material's grain).
// glow: how much the voxel emits at night (0 to 1). Glowing voxels also ignore shadow.
// grain: optional (x, y, z) => lightness offset, for materials with a pattern.
const defs: Record<string, MaterialOptions> = {
  // Enamel blue: things you act on.
  enamel: { day: '#0e22ff', night: '#2b3dff', jitter: 0.018 },
  // Signal yellow: where you are, what is on, what wants attention. It glows at night.
  signal: { day: '#fff600', night: '#fff600', jitter: 0.025, glow: 1 },
  // Chalk: surfaces that hold content.
  chalk: { day: '#fbfcff', night: '#3a4692', jitter: 0.006 },
  // Floor: what you type on, at the bottom of a field. Chalk by default; a look may darken it.
  floor: { day: '#fbfcff', night: '#3a4692', jitter: 0.006 },
  // Slate: the recessed floor of a well, a track, a socket.
  slate: { day: '#c3c9de', night: '#222963', jitter: 0.012 },
  // Turned stock catches two soft lobes across its concentric tool marks.
  // Coordinates on the disc are centred on the spindle.
  'spun-brass': { day: '#ba9765', night: '#b18f61', jitter: 0.002, grain(x, y) {
    const dx = x + 0.5, dy = y + 0.5, radius = Math.hypot(dx, dy);
    const alignment = (0.86 * dx - 0.51 * dy) / radius;
    return 0.22 * alignment ** 6 - 0.045 + 0.015 * Math.sin(radius * 2.6);
  } },
  'warm-metal': { day: '#d4b383', night: '#ac895b', jitter: 0.003 },
  gasket: { day: '#565447', night: '#151c21', jitter: 0.008 },
  // Steel: neutral parts and anything switched off.
  steel: { day: '#aab1c9', night: '#33375a', jitter: 0.018 },
  // Ivory: the knob of a switch. It stays light at night so the knob can always be found.
  ivory: { day: '#fbfcff', night: '#ccd1f2', jitter: 0.006 },
  // Walnut: structure that carries other things (shelves, frames, trays).
  walnut: {
    day: '#7c4a29', night: '#5a3520', jitter: 0.03,
    grain: (x, y, z) => 0.05 * Math.sin(y * 2.4 + Math.sin(x * 0.35 + z) * 1.7),
  },
  // Leaf, stem, soil, petal: the garden.
  leaf: { day: '#23a84b', night: '#2ec25c', jitter: 0.06 },
  stem: { day: '#5c8f2f', night: '#6aa53a', jitter: 0.04 },
  soil: { day: '#3d2a20', night: '#2a1c15', jitter: 0.07 },
  petal: { day: '#ff5c8a', night: '#ff6f98', jitter: 0.04 },
  // Brick: destructive actions and failures.
  brick: { day: '#d42c18', night: '#ff5340', jitter: 0.025 },
  // Lamp: a light source. Warm, always on at night.
  lamp: { day: '#fff3c4', night: '#ffe9a0', jitter: 0.01, glow: 1 },
  // Ink: lettering set into a surface.
  ink: { day: '#0a0f3d', night: '#eceefb', jitter: 0.0, seamless: true },
  // Lights (the lit look). They glow by day too where a look's light says so.
  // light: the accent, under what acts. A theme changes it.
  light: { day: '#388de6', night: '#458fe3', jitter: 0, glow: 1 },
  // light-warm: the room's own light, half as strong: grooves, wells at rest.
  'light-warm': { day: '#f1d9a8', night: '#c9a264', jitter: 0, glow: 0.5 },
  // light-go: done, live. light-stop: failed, destructive. The same in every theme.
  'light-go': { day: '#12b556', night: '#35e07a', jitter: 0, glow: 1 },
  caution: { day: '#ac6615', night: '#efb664', jitter: 0, glow: 0.55 },
  'light-stop': { day: '#f0442e', night: '#ff5a44', jitter: 0, glow: 1 },
  // Lens: an unlit lamp window, smoked glass. It is there before it lights, and stays when it goes out.
  lens: { day: '#7a766c', night: '#14171b', jitter: 0.004 },
  // Stop wash: the floor of a well where the red tube's light falls on it. Lit, not glowing.
  'stop-wash': { day: '#d39c86', night: '#3a1d1c', jitter: 0.004 },
  // Key: the cap of an ordinary key.
  key: { day: '#fffefa', night: '#2b3046', jitter: 0.004 },
  // Pointer-edge: the outline of the voxel pointer.
  'pointer-edge': { day: '#191b27', night: '#04050a', jitter: 0 },
};

/** Every material by name. One that nobody defined is not there. */
export const MATERIALS: Record<string, Material> = {};
export const revision = { n: 0 }; // goes up when a material is added or replaced
export const MATERIAL_IDS: Record<number, Material> = {};
let n = 0;
for (const [name, d] of Object.entries(defs)) { // each has its colour at night
  MATERIALS[name] = { name, id: n, day: hex(d.day), night: hex(d.night!), jitter: d.jitter ?? 0.02, glow: d.glow ?? 0, grain: d.grain ?? null, seamless: !!d.seamless, hex: d };
  MATERIAL_IDS[n] = MATERIALS[name];
  n++;
}

/** Add a material, or replace one, at runtime. */
export function defineMaterial(name: string, d: MaterialOptions): Material {
  const prev = MATERIALS[name];
  const id = prev ? prev.id : Object.keys(MATERIALS).length;
  MATERIALS[name] = { name, id, day: hex(d.day), night: hex(d.night ?? d.day), jitter: d.jitter ?? 0.02, glow: d.glow ?? 0, grain: d.grain ?? null, seamless: !!d.seamless, hex: d };
  MATERIAL_IDS[id] = MATERIALS[name];
  revision.n++;
  return MATERIALS[name];
}

// The light. Directions are in voxel space: x right, y down, z toward the viewer.
export const LIGHTS: Record<Theme, Light> = {
  day: {
    toLight: norm([-0.5, -0.7, 0.6]),
    sun: 0.9,
    // ambient by face: top, front, side, under
    ambient: { top: 0.64, front: 0.485, side: 0.33, under: 0.26 },
    ambientTint: [0.9, 0.93, 1.0], // shadowed faces lean cool
    highlight: [1.0, 1.0, 0.98],
    shadow: [0.04, 0.07, 0.38, 0.3], // colour and strength of shadow on the page
    seam: 0.05,
    glow: 0.0,
  },
  night: {
    toLight: norm([-0.5, -0.7, 0.6]),
    sun: 0.62,
    ambient: { top: 0.78, front: 0.646, side: 0.36, under: 0.3 },
    ambientTint: [0.82, 0.86, 1.0],
    highlight: [0.8, 0.85, 1.0],
    shadow: [0.0, 0.0, 0.05, 0.55],
    seam: 0.08,
    glow: 1.0,
  },
};

function norm(v: Rgb): Rgb {
  const l = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / l, v[1] / l, v[2] / l];
}

// A small, stable hash so a voxel's grain never changes between frames or page loads.
export function hash3(x: number, y: number, z: number): number {
  let h = (x * 374761393 + y * 668265263 + z * 2147483647) | 0;
  h = (h ^ (h >>> 13)) * 1274126177;
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}
