// The slim look (Voxelmorphism v1): compact, low-profile, precision-machined hardware designed
// for live gameplay HUDs over a 3D world. Fine voxel pitch (--vx: 2px for HUD keys, 3px for
// panels), low cap height (3 courses), translucent smoked polycarbonate caps with Fresnel rim
// gleam, cobalt enamel primary keys, hollow stepped octagonal thumbstick gimbal, and subtle
// edge backlighting that flares on press.
import { defineLook, LOOKS } from '../core/look.ts';
import './lit.ts';
import { FULL, halo, byTheme, lightName, kindOf, ring, hole, keyLight } from '../core/light.ts';
import { capIcon } from '../components/button.ts';
import { ICONS } from '../core/icons.ts';
import type { Icons } from '../core/icons.ts';
import type { PartDrawing } from '../core/look.ts';
import type { MaterialOptions } from '../core/materials.ts';

// Precision micro-voxel icons for slim keys (at 2px voxel pitch, 9-11 cells = 18-22px crisp relief).
const SLIM_ICONS: Icons = {
  ...ICONS,
  back: [
    '....##',
    '...##.',
    '..##..',
    '.##...',
    '##....',
    '.##...',
    '..##..',
    '...##.',
    '....##',
  ],
  spark: [
    '....#....',
    '....#....',
    '...###...',
    '..#####..',
    '#########',
    '..#####..',
    '...###...',
    '....#....',
    '....#....',
  ],
  car: [
    '..#####..',
    '.#.....#.',
    '#########',
    '##.###.##',
    '#########',
    '.##...##.',
  ],
  radio: [
    '......#..',
    '....##...',
    '..##.....',
    '#########',
    '#..###..#',
    '#.#####.#',
    '#..###..#',
    '#########',
  ],
  // A media player's keys (the eggs' player, engine/page/eggs.ts).
  play: [
    '##......',
    '####....',
    '######..',
    '########',
    '########',
    '######..',
    '####....',
    '##......',
  ],
  pause: [
    '###..###',
    '###..###',
    '###..###',
    '###..###',
    '###..###',
    '###..###',
    '###..###',
    '###..###',
  ],
  stop: [
    '#######',
    '#######',
    '#######',
    '#######',
    '#######',
    '#######',
    '#######',
  ],
  next: [
    '#....#....##',
    '##...##...##',
    '###..###..##',
    '####.####.##',
    '###..###..##',
    '##...##...##',
    '#....#....##',
  ],
  sound: [
    '...#...#..',
    '..##....#.',
    '####..#..#',
    '####...#.#',
    '####...#.#',
    '####..#..#',
    '..##....#.',
    '...#...#..',
  ],
  muted: [
    '...#......',
    '..##......',
    '####.#...#',
    '####..#.#.',
    '####...#..',
    '####..#.#.',
    '..##.#...#',
    '...#......',
  ],
  minimize: [
    '........',
    '........',
    '........',
    '........',
    '........',
    '........',
    '########',
    '########',
  ],
  playing: [
    '...##......',
    '...##......',
    '...##....##',
    '...##....##',
    '##.##....##',
    '##.##....##',
    '##.##.##.##',
    '##.##.##.##',
    '##.##.##.##',
  ],
};

/** Corner step scaled to control proportion: sculpted octagon for square keys, crisp chamfer for pills. */
const cornerStep = (W: number, H: number) => {
  const m = Math.min(W, H);
  if (Math.abs(W - H) <= 4 && m >= 16) return Math.min(4, Math.floor(m / 5));
  return m >= 10 ? 2 : 1;
};

// ---------------------------------------------------------------------------------------------
// Slim key. A low-profile floating keycap (3 courses total, 1.5 travel) that stays strictly
// inside W x H with no bulky outer collar. Sculpted stepped plateau, backlit under-ring that
// flares on press, and an optional top pilot LED slit when active/latched.

interface SlimKeyState {
  off?: boolean;
  /** Latched, flying or open when it was built. */
  active?: boolean;
  isMain?: boolean;
  /** How high the cap's top stands, in voxels. */
  top?: number;
  /** Not there until it has been built once. */
  first?: boolean;
  /** The travel it was last built with. */
  pressTravel?: number;
  /** How much of the press's flare is left, 0 to 1. */
  flare?: number;
}

const slimKey = {
  pad: 4,
  soft: 0.42,

  build(live, m) {
    const { W, H, el } = live;
    const off = el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true';
    const kind = kindOf(el);
    const active = !off && (el.classList.contains('chute') || el.classList.contains('flying') || el.getAttribute('aria-pressed') === 'true' || el.getAttribute('aria-expanded') === 'true');
    const isMain = !off && (kind === 'main' || el.classList.contains('chute'));
    const mat = off ? 'steel' : isMain ? 'enamel' : el.dataset.vxMaterial || 'key';
    const lamp = lightName(el, kind === 'danger' ? 'light-stop' : 'light');
    const r = cornerStep(W, H);

    // Floating thumbstick cap: precision stepped octagon with sculpted concave dish & pearl center pip.
    if (el.hasAttribute('data-vx-stick-cap')) {
      const rr = Math.min(5, Math.floor(Math.min(W, H) / 4));
      const cap = m.part('cap');
      cap.grounded = false;
      cap.slab(0, 0, 0, W, H, 1, 'steel', rr);
      cap.slab(1, 1, 1, Math.max(1, W - 2), Math.max(1, H - 2), 1, 'key', Math.max(1, rr - 1));
      if (W >= 12 && H >= 12) {
        // Subtle 1-course recessed thumb dish in the center with a crisp pearl-ivory locating pip.
        cap.carve(4, 4, 1, W - 8, H - 8, 1);
        const cx = Math.floor(W / 2) - 1, cy = Math.floor(H / 2) - 1;
        cap.box(cx, cy, 1, 2, 2, 1, 'ivory');
      }
      m.keyTravel = 0;
      live.state.off = false;
      live.state.top = live.faceZ = 2;
      return;
    }

    const depth = off ? 1 : 3;
    m.keyTravel = off ? 0 : 1.5;
    const cap = m.part('cap');

    if (off) {
      cap.slab(0, 0, 0, W, H, 1, 'steel', Math.min(r, 2));
    } else {
      // Recessed under-keycap light ring: whisper-quiet at rest, flares cleanly on hover/press.
      const lr = Math.max(1, r - 1);
      if (W >= 6 && H >= 6) {
        ring(m.part('light'), 1, 1, 0, W - 2, H - 2, isMain || active ? lamp : 'light-warm', lr);
      }
      cap.grounded = false;
      // Low-profile skirt + stepped reading face (the 1-voxel chamfer reads as machined hardware).
      cap.slab(0, 0, 1, W, H, 1, mat, r);
      if (W >= 6 && H >= 6) {
        cap.slab(1, 1, 2, W - 2, H - 2, 1, mat, lr);
      } else {
        cap.slab(0, 0, 2, W, H, 1, mat, r);
      }
      // Subtle top status LED bar when latched/flying/expanded (or red warning bar for danger).
      if ((active || kind === 'danger') && W >= 10 && H >= 8) {
        const lw = Math.min(6, Math.max(3, Math.floor(W / 4)));
        const lx = Math.floor((W - lw) / 2);
        cap.box(lx, 1, 2, lw, 1, 1, kind === 'danger' ? 'light-stop' : 'light');
      }
    }

    // Crisp voxel icon relief (inlaid flush into the top course so it never looks bulbous).
    if (el.dataset.vxIcon) {
      capIcon(live, cap, depth - 1, off ? 'slate' : 'ivory');
    }
    live.state.off = off;
    live.state.active = active;
    live.state.isMain = isMain;
    live.state.top = live.faceZ = depth;
    live.label(el.querySelector(':scope > .vx-label'), () => live.state.top! + cap.tz); // set above

    if (live.state.first === undefined || live.state.pressTravel !== m.keyTravel) {
      live.state.first = false;
      live.state.pressTravel = m.keyTravel;
      if (!off && (el.getAttribute('aria-expanded') === 'true' || el.getAttribute('aria-pressed') === 'true')) {
        live.spring('press').snap(-m.keyTravel * 0.5);
      }
    }
  },

  pose(live) {
    const cap = live.model.byName.cap;
    if (!cap) return;
    const el = live.el;
    const press = live.spring('press').x, hover = live.spring('hover').x;
    cap.tz = live.state.off ? 0 : press + hover * 0.6;
    const f = live.state.flare ?? 0;
    const active = live.state.active || (!live.state.off && (el.getAttribute('aria-pressed') === 'true' || el.getAttribute('aria-expanded') === 'true'));
    keyLight(live, hover * 0.7, f, active ? 0.95 : 0);
    live.glowStrength *= live.state.isMain ? 1.5 : active ? 1.15 : 0.65;
    live.glowRadius = 1.9 + f * 0.8;
    el.style.setProperty('--lit', f.toFixed(3));
  },

  step(live, dt) {
    if (live.state.off) return false;
    const down = live.spring('press').x < -0.3;
    const was = live.state.flare ?? 0;
    const f = down ? Math.min(1, was + dt / 0.05) : Math.max(0, was - dt / 0.45);
    live.state.flare = f;
    return f > 0 && f !== was;
  },
} satisfies PartDrawing<HTMLElement, SlimKeyState>;

// ---------------------------------------------------------------------------------------------
// Slim card. Compact HUD cues & badges are 2-course smoked translucent plates with a left
// accent edge; larger panels (Settings drawer) are refined 4-course machined enclosures.
const slimCard = {
  pad: 6,
  soft: 0.55,
  glowRadius: 2.2,
  glowStrength: halo(0.014),

  build(live, m) {
    const { W, H, el } = live;
    const panel = W >= 36 && H >= 22;
    const body = m.part('body');
    if (!panel) {
      const r = Math.min(2, Math.floor(Math.min(W, H) / 4));
      body.slab(0, 0, 0, W, H, 2, 'chalk', r);
      if (H >= 6 && W >= 8) {
        // Subtle 1-voxel backlit accent edge along the left side of a cue card.
        const h = Math.max(2, H - 4);
        body.box(0, Math.floor((H - h) / 2), 1, 1, h, 1, lightName(el, 'light'));
      }
      live.faceZ = 2;
      return;
    }
    // Refined low-profile machined hardware panel (4 courses total instead of v0's 14).
    const r = 2;
    body.slab(1, 1, 0, Math.max(1, W - 2), Math.max(1, H - 2), 1, 'gasket', r);
    body.slab(0, 0, 1, W, H, 2, 'chalk', r);
    ring(body, 0, 0, 2, W, H, 'steel', r);
    body.slab(1, 1, 3, Math.max(1, W - 2), Math.max(1, H - 2), 1, 'chalk', Math.max(1, r - 1));
    if (el.dataset.vxLight) ring(m.part('light'), 1, 1, 0, W - 2, H - 2, lightName(el), r);
    live.faceZ = 4;
  },

  pose(live) { live.glowStrength = halo(0.012) * byTheme(live); },
} satisfies PartDrawing;

// ---------------------------------------------------------------------------------------------
// Slim recess. For the floating touch thumbstick (.float), builds a HOLLOW stepped octagonal
// gimbal ring so the game world shows straight through its center; for a touch steering wheel
// (data-vx-ring, page/drive-touch.ts) a thick rim with three spokes, a hub and a lit top stripe; elsewhere a
// sleek 2-course well.
const slimRecess = {
  pad: 5,
  glowRadius: 2.2,
  glowStrength: halo(0.018),

  build(live, m) {
    const { W, H, el } = live;
    if (el.hasAttribute('data-vx-ring')) {
      // A steering wheel (page/drive-touch.ts turns the whole element): a thick rim, three spokes (left, right, down)
      // to a hub, and a lit stripe at the top of the rim, where the wheel's top is.
      const cx = (W - 1) / 2, cy = (H - 1) / 2;
      const rOut = Math.min(W, H) / 2 - 0.3, rIn = rOut - 3.6, hub = rOut * 0.24;
      const wheel = m.part('ring');
      wheel.grounded = false;
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const dx = x - cx, dy = y - cy, d = Math.hypot(dx, dy);
          const rim = d <= rOut && d >= rIn;
          const spoke = d < rIn && d > hub - 0.5 && ((Math.abs(dy) < 1.6 && Math.abs(dx) > 0) || (dy > 0 && Math.abs(dx) < 1.6));
          if (rim) {
            const top = dy < 0 && Math.abs(dx) < 1.4;
            wheel.plot(x, y, 0, 'steel');
            wheel.plot(x, y, 1, top ? 'light' : d >= rIn + 0.8 && d <= rOut - 0.8 ? 'chalk' : 'steel');
          } else if (spoke) wheel.plot(x, y, 0, 'steel');
          else if (d <= hub) { wheel.plot(x, y, 0, 'steel'); wheel.plot(x, y, 1, d <= hub - 1.2 ? 'chalk' : 'steel'); }
        }
      }
      live.faceZ = 2;
      return;
    }
    if (el.classList.contains('float')) {
      const cx = (W - 1) / 2, cy = (H - 1) / 2;
      const rOut = Math.min(W, H) / 2 - 0.35;
      const rIn = rOut - 1.65;
      const gimbal = m.part('ring');
      gimbal.grounded = false;
      // Slim stepped octagonal hollow voxel ring — 100% open interior, never bulky!
      const oct = (dx: number, dy: number) => Math.max(Math.abs(dx), Math.abs(dy), (Math.abs(dx) + Math.abs(dy)) * 0.7071);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const dx = x - cx, dy = y - cy, d = oct(dx, dy);
          if (d <= rOut && d >= rIn) {
            const cardinal = Math.abs(dx) < 1.1 || Math.abs(dy) < 1.1;
            gimbal.plot(x, y, 0, 'chalk');
            if (d >= rIn + 0.55) gimbal.plot(x, y, 1, cardinal ? 'steel' : 'chalk');
          }
        }
      }
      // Subtle 1-voxel backlit mint-cyan compass ticks at N/S/E/W.
      const midX = Math.round(cx), midY = Math.round(cy);
      const tick = Math.max(2, Math.round((rOut + rIn) * 0.5));
      for (const [tx, ty] of [[midX, midY - tick], [midX, midY + tick], [midX - tick, midY], [midX + tick, midY]]) {
        if (tx >= 0 && tx < W && ty >= 0 && ty < H) gimbal.plot(tx, ty, 1, 'light');
      }
      live.faceZ = 2;
      return;
    }
    hole(live, m, { depth: 2, wall: 'steel', floor: 'floor' });
  },

  pose(live) { live.glowStrength = halo(0.016); },
} satisfies PartDrawing;

// ---------------------------------------------------------------------------------------------
// Slim inline kbd. A razor-crisp 2-course miniature smoked keycap.
const slimKbd = {
  pad: 3,

  build(live, m) {
    const { W, H } = live;
    const cap = m.part('cap');
    cap.slab(0, 0, 0, W, H, 1, 'steel', 1);
    const inset = W >= 5 && H >= 5 ? 1 : 0;
    cap.slab(inset, inset, 1, W - 2 * inset, H - 2 * inset, 1, 'key', 1);
    live.faceZ = 2;
    live.label(live.el.querySelector(':scope > .vx-label'), () => live.faceZ);
  },
} satisfies PartDrawing;

/** Voxelmorphism 2.0 slim hardware finish palettes (#812): alloy, walnut, smoke, opal. */
export const SLIM_FINISHES: Record<string, Record<string, MaterialOptions>> = {
  alloy: {
    chalk:  { day: '#34424c', night: '#26313a', jitter: 0.005 },
    floor:  { day: '#141a1f', night: '#0f1418', jitter: 0.003 },
    slate:  { day: '#202930', night: '#171f25', jitter: 0.005 },
    gasket: { day: '#101519', night: '#0b0f13', jitter: 0.003 },
    steel:  { day: '#5a6e7a', night: '#4b5e69', jitter: 0.007 },
    key:    { day: '#31363b', night: '#272b30', jitter: 0.005 },
    ivory:  { day: '#eef3f6', night: '#e4ecf1', jitter: 0.003 },
    ink:    { day: '#eef3f6', night: '#eef3f6', jitter: 0, seamless: true },
  },
  walnut: {
    chalk:  { day: '#5c3e27', night: '#462f1d', jitter: 0.012 },
    floor:  { day: '#1b120b', night: '#140d08', jitter: 0.004 },
    slate:  { day: '#352315', night: '#291a10', jitter: 0.008 },
    gasket: { day: '#170f09', night: '#110b06', jitter: 0.004 },
    steel:  { day: '#8c6945', night: '#735535', jitter: 0.008 },
    key:    { day: '#332e2a', night: '#282421', jitter: 0.005 },
    ivory:  { day: '#f4ebdf', night: '#ece0d0', jitter: 0.003 },
    ink:    { day: '#f5ece1', night: '#f5ece1', jitter: 0, seamless: true },
  },
  smoke: {
    chalk:  { day: '#21262e', night: '#171b22', jitter: 0.004, transmission: 0.24 },
    floor:  { day: '#0f1217', night: '#0a0c10', jitter: 0.003, transmission: 0.18 },
    slate:  { day: '#1a1f27', night: '#12161c', jitter: 0.004, transmission: 0.20 },
    gasket: { day: '#0d1014', night: '#090b0f', jitter: 0.003, transmission: 0.14 },
    steel:  { day: '#4e5662', night: '#3e4550', jitter: 0.006 },
    key:    { day: '#262b33', night: '#1d2128', jitter: 0.005, transmission: 0.16 },
    ivory:  { day: '#edf2f7', night: '#e2e9f0', jitter: 0.003 },
    ink:    { day: '#edf2f7', night: '#edf2f7', jitter: 0, seamless: true },
  },
  opal: {
    chalk:  { day: '#dce5eb', night: '#c9d5de', jitter: 0.004, transmission: 0.20 },
    floor:  { day: '#a4b5c1', night: '#8fa2b0', jitter: 0.003 },
    slate:  { day: '#c6d3dc', night: '#b2c2cd', jitter: 0.004 },
    gasket: { day: '#8b9eab', night: '#768997', jitter: 0.003 },
    steel:  { day: '#f2f7fa', night: '#dce6ec', jitter: 0.005 },
    key:    { day: '#eef4f7', night: '#dce6ec', jitter: 0.004, transmission: 0.14 },
    ivory:  { day: '#182630', night: '#15222c', jitter: 0.002 },
    ink:    { day: '#16222c', night: '#16222c', jitter: 0, seamless: true },
  },
};

let currentSlimFinish = 'alloy';

/** Switch the live 3D `slim` look & matching `[data-vx-finish]` CSS fallback palette. */
export function applySlimFinish(name: string, rootEl: HTMLElement | null = typeof document !== 'undefined' ? document.documentElement : null): string {
  const key = Object.prototype.hasOwnProperty.call(SLIM_FINISHES, name) ? name : 'alloy';
  currentSlimFinish = key;
  const look = LOOKS.slim;
  if (look?.materials) Object.assign(look.materials, SLIM_FINISHES[key]);
  if (rootEl) rootEl.dataset.vxFinish = key;
  return key;
}

/** Return the active slim hardware finish name. */
export function slimFinish(): string { return currentSlimFinish; }

defineLook('slim', {
  from: 'lit',
  quiet: false,
  groundSoft: 0.65,
  icons: SLIM_ICONS,
  inlay: true,
  rise: 3,
  travel: 1.5,
  // A bank of keys (toggle-group.ts) stays in one line: the chosen one is lit, not latched down, and its long keys have
  // no raised ends, which at this cap height read as dark brackets (#255).
  latch: 0,
  shoulders: false,
  step: 1,
  slab: 2,
  round: 2,
  float: 3,
  dialog: 4,
  well: 2,
  groove: 1,
  seam: 0.42,
  grain: 0.48,
  finishes: {
    ...LOOKS.lit.finishes,
    chalk: { chamfer: 135, specular: 105 },
    floor: { chamfer: 0, specular: 0 },
    slate: { chamfer: 85, specular: 28 },
    gasket: { chamfer: 80, specular: 22 },
    steel: { chamfer: 190, specular: 165 },
    enamel: { chamfer: 165, specular: 120 },
    key: { chamfer: 125, specular: 42 },
    ivory: { chamfer: 140, specular: 65 },
    lens: { chamfer: 50, specular: 140 },
    'warm-metal': { chamfer: 140, specular: 180 },
    'spun-brass': { chamfer: 90, specular: 220 },
  },
  light: {
    day: { glow: FULL, seam: 0.012, sun: 0.82, shadow: [0.03, 0.05, 0.08, 0.34] },
    night: { glow: FULL, seam: 0.016, sun: 0.68, shadow: [0, 0, 0.03, 0.50] },
  },
  materials: {
    ...SLIM_FINISHES.alloy,
    // Primary action: warm terracotta PBT (matching Voxelmorphism 2.0 design).
    enamel: { day: '#c46539', night: '#d27144', jitter: 0.006 },
    // Active indicator & backlit groove: mint-cyan Tide diffuser.
    light: { day: '#4ee6d4', night: '#6ef7e6', glow: 0.96 },
    'light-warm': { day: '#f2b155', night: '#ffbe66', glow: 0.68 },
    signal: { day: '#56eedc', night: '#6ef7e6', glow: 1 },
    'light-go': { day: '#34d874', night: '#3ee882', glow: 1 },
    'light-stop': { day: '#e84f40', night: '#ff6152', glow: 1 },
    'warm-metal': { day: '#c7aa6c', night: '#bfa266', jitter: 0.008 },
    'spun-brass': { day: '#e3ca8c', night: '#d9be7f', jitter: 0.006 },
  },
  parts: {
    button: slimKey,
    card: slimCard,
    recess: slimRecess,
    kbd: slimKbd,
  },
});
