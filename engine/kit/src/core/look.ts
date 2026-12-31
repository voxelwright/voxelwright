// A look is the set of numbers the parts are drawn from: how high things stand, how loud the
// surface is, what each material's colour is, and, where a look needs it, another model for a
// part. CSS chooses the look, as it chooses the theme: `--vx-look: name` on any element holds for
// everything inside it, so two looks can stand side by side on one page.
//
//   defineLook('quiet', { quiet: true, materials: { chalk: { night: '#3b3f52' } } });
//   .that-corner { --vx-look: quiet; }

import { MATERIALS, LIGHTS, revision } from './materials.ts';
import type { Light } from '../../../blocks/pass.ts';
import type { Icons } from './icons.ts';
import type { Material, MaterialOptions, Rgb, Theme } from './materials.ts';
import type { Model } from './model.ts';
import type { SurfaceKind } from './motion.ts';
import type { Live } from './stage.ts';

/**
 * How a part is drawn: what its definition gives (stage.ts PartDefinition), and what a look may give in its place.
 * E is the part's element, S what the part keeps in `live.state`.
 */
export interface PartDrawing<E extends HTMLElement = HTMLElement, S extends object = object> {
  /** Voxels of room round the element's box, for what stands out of it and for its shadow and light. 6 if left out. */
  pad?: number;
  /** How soft its shadows are: the penumbra's radius in voxels. */
  soft?: number;
  /** Its halo, unless `live.glowRadius` and `live.glowStrength` say otherwise. */
  glowRadius?: number;
  glowStrength?: number;
  /** How it is built and taken apart when `live.play` is not told: as a surface, not brick by brick. */
  surface?: SurfaceKind;
  /** A bank of keys (toggle-group.ts): the key let go is heard, in place of the choice changing. */
  recordedReturn?: boolean;
  /** A bank of keys (toggle-group.ts): a choice made with the keyboard is shown at once. */
  instantKeyboardChoice?: boolean;
  /** Fill the new, empty model from the element. Runs again at each `live.rebuild()`. */
  build?(live: Live<E, S>, m: Model): void;
  /** Put the parts of the model where the springs and the state say. Runs before each drawing. */
  pose?(live: Live<E, S>): void;
  /** Advance what the part times itself by dt seconds. True while it needs another frame. */
  step?(live: Live<E, S>, dt: number): boolean;
}

/** A colour by day and at night, '#rrggbb'. */
export interface DayNight { day: string; night: string }

/** One accent and what follows it (looks/lit.ts THEMES). */
export interface AccentTheme {
  /** What a picker calls it. Left out: its name. */
  label?: string;
  /** The light under what acts. */
  light: DayNight;
  /** The cap of the one main key. */
  cap: DayNight;
  link: DayNight;
  /** The words on that cap. */
  legend: string;
}

/** How a material's edges and shine are drawn, each 0 to 255. Left out: a chamfer of 255, and no shine. */
export interface Finish { chamfer?: number; specular?: number }

/** What a look changes in a material: what it leaves out stays the kit's. */
export type LookMaterial = Partial<MaterialOptions>;

export interface Look {
  /** How far a thing you press stands above the page, and how far a press pushes it down, in voxels. */
  rise: number;
  travel: number;
  step: number;
  slab: number;
  float: number;
  dialog: number;
  well: number;
  groove: number;
  round: number;
  icons: Icons | null;
  inlay: boolean;
  seam: number;
  grain: number;
  quiet: boolean;
  materials: Record<string, LookMaterial>;
  light: Partial<Record<Theme, Partial<Light>>> | null;
  /** By part name. A part that the look leaves alone is not there. */
  parts: Record<string, PartDrawing>;
  /** The shadow's softness on the page only, in voxels. */
  groundSoft?: number;
  /** By material name. Without any, no voxel is given a finish. */
  finishes?: Record<string, Finish>;
  /** How far a chosen key of a bank latches down, in voxels. Left out: `travel`. */
  latch?: number;
  /** False: the long keys of a bank have no raised ends. */
  shoulders?: boolean;
  /** An instrument's fittings, as one word: its parts have the machined details (looks/instrument.ts). */
  tooling?: string;
  /** The material of the plate that words lie on. */
  readingPlate?: string;
  /** The caps carry the Ridgeline print. */
  artwork?: boolean;
  /** An instrument's lamp: its colour, '#rrggbb', and how bright, 0 to 1. */
  illuminant?: string;
  dimmer?: number;
  /** The accent the look wears (looks/lit.ts applyTheme). */
  appliedTheme?: AccentTheme;
  /** Kept by tableOf and lightOf. Delete `_table` after changing `materials` in place. */
  _table?: Material[];
  _rev?: number;
  _lights?: Partial<Record<Theme, Light>>;
}

/** What defineLook takes: `from` names the look that has the rest. */
export type LookChanges = Partial<Omit<Look, '_table' | '_rev' | '_lights'>> & { from?: string };

const hex = (h: string): Rgb => [parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255];

export const BASE: Look = {
  rise: 4,       // how far a thing you press stands above the page, in voxels
  travel: 3,     // how far a press pushes it down
  step: 1,       // the keycap step: the top is this much smaller all round (0 for none)
  slab: 2,       // things that hold content: a card, a list tile
  float: 4,      // things that float for a moment: a menu, a toast
  dialog: 6,
  well: 2,       // how deep a field is cut
  groove: 1,     // how deep a groove is cut
  round: 2,      // the corner step of a slab that holds content (controls step by one)
  icons: null,   // name -> rows: icons drawn for this look's voxel, where the kit's are too large
  inlay: false,  // true: an icon is set into the face, not stood on it (a relief one voxel high is too much at 8 px)
  seam: 1,       // times the light's seam: 0 for no grid at all
  grain: 1,      // times each material's grain
  quiet: false,  // true: a voxel that shows only its front face has no seam and no grain,
                 // so a face you read from is plain and the grid is left to edges and sides
  materials: {}, // name -> { day, night, jitter, glow }: colours this look changes
  light: null,   // { day: {...}, night: {...} }: what this look changes in each theme's light (materials.ts LIGHTS);
                 // glow above 0 by day lets its lit parts shine in daylight too
  parts: {},     // part name -> { build, pose, pad }: another model for that part
};

/** Every look by name. One that nobody defined is not there. */
export const LOOKS: Record<string, Look> = { default: BASE };

/** Name a look. What it leaves out comes from the look named in `from`, or from the default. */
export function defineLook(name: string, look: LookChanges = {}): Look {
  const from = LOOKS[look.from!] ?? BASE; // no name finds no look
  const made: Look & LookChanges = { ...from, ...look, materials: { ...from.materials, ...look.materials }, parts: { ...from.parts, ...look.parts } };
  delete made.from; delete made._table; delete made._rev; delete made._lights;
  LOOKS[name] = made;
  return made;
}

/** The look an element stands in, from its computed style. */
export function lookOf(cs: CSSStyleDeclaration): Look {
  return LOOKS[cs.getPropertyValue('--vx-look').trim()] ?? BASE;
}

/** A look's materials by id: the kit's own, with this look's colours laid over them. */
export function tableOf(look: Look): Material[] {
  if (look._table && look._rev === revision.n) return look._table;
  const names = Object.keys(MATERIALS);
  const table: Material[] = [];
  for (const name of names) {
    const m = MATERIALS[name], o = look.materials[name];
    table[m.id] = o ? { ...m, day: o.day ? hex(o.day) : m.day, night: o.night ? hex(o.night) : m.night, jitter: o.jitter ?? m.jitter, glow: o.glow ?? m.glow, grain: o.grain ?? m.grain, transmission: o.transmission ?? 0 } : m;
  }
  look._table = table; look._rev = revision.n;
  return table;
}

/** The light for a theme as this look wants it. */
export function lightOf(look: Look, theme: Theme): Light {
  const own = look.light?.[theme];
  if (look.seam === 1 && !own) return LIGHTS[theme];
  return ((look._lights ??= {})[theme] ??= { ...LIGHTS[theme], ...own, seam: (own?.seam ?? LIGHTS[theme].seam) * look.seam });
}
