// The lit look: one system of depth and light. Its tools and helpers are in core/light.ts; this
// file draws the kit's parts with them, and adds four parts the look needs: a groove, a recess,
// a lamp and a pointer. `--vx-look: lit` on an element (the kit's stylesheet sets it for
// data-vx-look="lit") holds for everything inside it.
import { defineLook, LOOKS } from '../core/look.ts';
import { defineMaterial } from '../core/materials.ts';
import { CALM, SLIDE } from '../core/motion.ts';
import { seatIndicator, pilot, FULL, halo, byTheme, warmth, lightName, kindOf, seatedKey, keyLight, ring, hole, cap as capOf, bezel, rowLens } from '../core/light.ts';
import { inlineX } from '../plain.ts';
import { toggle, KNOB } from '../components/toggle.ts';
import { meter } from '../components/meter.ts';
import { wrapLabel, listeners } from '../components/util.ts';
import { cardSpine } from '../components/card.ts';
import { capIcon } from '../components/button.ts';
import { parts as existing } from './lit-existing.ts';
import type { SeatedKeyState } from '../core/light.ts';
import type { AccentTheme, PartDrawing } from '../core/look.ts';
import type { MaterialOptions } from '../core/materials.ts';
import type { Model } from '../core/model.ts';
import type { Live, PartDefinition } from '../core/stage.ts';

// ---------------------------------------------------------------------------------------------
// Key. A cap standing on a ring of light.

interface KeyState extends SeatedKeyState {
  off?: boolean;
  /** Not there until it has been built once. */
  first?: boolean;
  /** The travel it was last built with. */
  pressTravel?: number;
  /** How much of the press's flare is left, 0 to 1. */
  flare?: number;
}

const key = {
  pad: 9,
  soft: 0.65,

  build(live, m) {
    const { el } = live;
    const off = el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true';
    const kind = kindOf(el);
    const cap = seatedKey(live, m, off, kind === 'main' ? 'enamel' : 'key', lightName(el, kind === 'danger' ? 'light-stop' : 'light'));
    capIcon(live, cap, live.faceZ - 1, !off && kind === 'main' ? 'ivory' : 'ink');
    live.state.off = off;
    live.label(el.querySelector(':scope > .vx-label'), () => live.state.top! + cap.tz); // seatedKey set it
    // a key that is already held down as the page arrives (open, or pressed) is drawn down
    if (live.state.first === undefined || live.state.pressTravel !== m.keyTravel) {
      live.state.first = false;
      live.state.pressTravel = m.keyTravel;
      if (!off && (el.getAttribute('aria-expanded') === 'true' || el.getAttribute('aria-pressed') === 'true')) live.spring('press').snap(-m.keyTravel!); // as above
    }
  },

  pose(live) {
    const cap = live.model.byName.cap;
    const press = live.spring('press').x, hover = live.spring('hover').x;
    cap.tz = live.state.off ? 0 : press + hover;
    // the light answers: brighter while aimed at, a flare as the key goes down, a slow fall after
    const f = live.state.flare ?? 0;
    keyLight(live, hover, f);
    if (kindOf(live.el) === 'main' && !live.state.off) {
      live.glowStrength *= 2.6;
      live.glowRadius += 1;
    }
    live.el.style.setProperty('--lit', f.toFixed(3));
  },

  step(live, dt) {
    if (live.state.off) return false;
    const down = live.spring('press').x < -0.4;
    const was = live.state.flare ?? 0;
    const f = down ? Math.min(1, was + dt / 0.06) : Math.max(0, was - dt / 0.55);
    live.state.flare = f;
    return f > 0 && f !== was;
  },
} satisfies PartDrawing<HTMLElement, KeyState>;

// ---------------------------------------------------------------------------------------------
// Well. A level below the surface for what you put in. The light is in its rim: the floor you
// type on stays plain. In focus the rim is the accent and brighter; an invalid one is red.
const WELL_GLOW = 0.05;

const well = {
  pad: 7,
  glowRadius: 3.2,
  glowStrength: halo(WELL_GLOW),

  build(live, m) {
    const { W, H, el } = live, D = live.look.well;
    const input = el.querySelector('input, textarea');
    const bad = input?.getAttribute('aria-invalid') === 'true', focus = !!input?.matches(':focus');
    const off = input?.matches(':disabled');
    const lined = live.look.tooling;
    const rtl = lined && getComputedStyle(el).direction === 'rtl';
    const depth = lined ? Math.min(2, D) : D;
    const wall = lined || bad && !focus ? 'gasket' : focus ? 'light' : lightName(el, 'light-warm');
    hole(live, m, { depth, wall, floor: off ? 'slate' : 'floor' });
    if (lined) {
      const frame = m.part('frame');
      ring(frame, -1, -1, 0, W + 2, H + 2, 'steel', 1);
      // The frosted rail is always fitted. Focus lights a short segment at
      // the entry end, keeping the text surface quiet during editing.
      const n = Math.min(5, W - 2);
      frame.box(rtl ? W - n - 1 : 1,
        -1, 0, n, 1, 1, focus ? 'light' : 'lens');
    }
    if (el.hasAttribute('data-vx-mail-pilot')) {
      // An end fitting keyed into the liner, flush with the edge of the well.
      const w = Math.min(7, W);
      const x = rtl ? 0 : W - w;
      const y = Math.floor((H - 2) / 2);
      const center = x + Math.floor(w / 2);
      const socket = m.part('socket');
      socket.sunk = true;
      socket.box(x, 0, -depth, w, H, depth, 'slate');
      socket.box(x, 0, -1, w, H, 1, 'chalk');
      if (w >= 5) {
        socket.box(center - 2, y - 1, -1, 5, 4, 1, 'gasket');
        socket.carve(center - 1, y, -depth, 3, 2, depth);
        const tell = m.part('tell');
        tell.sunk = true;
        const on = bad && !off;
        // Two bright cells in a red diffuser. The lower course stays non-emissive.
        tell.box(center - 1, y, -1, 3, 2, 1, on ? 'brick' : 'lens');
        if (on) {
          tell.box(center - 1, y, -1, 2, 1, 1, 'light-stop');
          tell.plot(center + 1, y, -1, 'stop-wash');
        }
        // Case material covers the back of the package at the upper shoulder.
        socket.carve(center - 1, y - 2, -depth, 3, 3, 1);
        tell.box(center - 1, y - 2, -depth, 3, 3, 1, on ? 'light-stop' : 'gasket');
      }
    } else if (bad || (lined && el.closest('.vx-field')?.querySelector('.vx-field-error'))) {
      const tell = m.part('tell');
      tell.sunk = true;
      const w = lined ? Math.min(9, W - 2) : W;
      const x = rtl ? W - w - 1 : lined ? 1 : 0;
      tell.box(x, H - 1, -depth, w, 1, 1, bad && !off ? 'light-stop' : 'lens');
      if (bad && !off) m.byName.floor.box(x, H - 2, -depth - 1, w, 1, 1, 'stop-wash');
    }
    live.state.bad = bad;
    live.spring('lit').snap(focus ? 1 : 0);
  },

  pose(live) {
    const lit = live.spring('lit').x;
    // the tube's light stays in the well: only a breath of it reaches the surface
    live.glowStrength = halo(WELL_GLOW) * (0.2 + lit * (live.theme === 'day' ? 2.2 : 1.6)) + (live.state.bad ? halo(0.006) : 0);
    live.glowRadius = 3.2 + lit * 1.2;
  },
} satisfies PartDrawing<HTMLElement, { bad: boolean }>;

// ---------------------------------------------------------------------------------------------
// Groove. A channel one voxel deep with light in it. Lies along its longer side.
// Markup: <div class="vx-groove" role="separator"></div>

interface GrooveState {
  /** Whether its row is the current one. Not there for a groove that is no row's lens. */
  lens?: boolean;
  /** The tint (live.tintRevision) that the resin was last lit for. */
  resinTint?: number | null;
}

export const groove = {
  name: 'groove',
  selector: '.vx-groove',
  pad: 6,
  glowRadius: 2.6,
  glowStrength: halo(0.05),

  build(live, m) {
    const { W, H, el } = live;
    // A row lens (data-vx-lens): every row of a list carries the same smoked lens, and only the
    // current row's is lit. Nothing appears from nowhere when the choice moves; a lens lights.
    if (el.hasAttribute('data-vx-lens')) {
      const on = currentRow(el);
      live.state.lens = on;
      if (el.dataset.vxLens === 'flush') {
        hole(live, m, { depth: 2, wall: 'steel', floor: 'gasket' });
        // Seat the light under smoked resin; the unpowered ends stay dark.
        live.state.resinTint = null;
        const core = m.part('core');
        core.sunk = true;
        core.box(1, 1, -2, W - 2, H - 2, 1, 'gasket');
        const lamp = on ? lightName(el) : 'lens';
        const vertical = H >= W;
        const x = vertical ? 1 : 2, y = vertical ? 2 : 1;
        const width = Math.max(1, W - 2 * x), height = Math.max(1, H - 2 * y);
        core.box(x, y, -2, width, height, 1, lamp);
        const lens = m.part('lens');
        lens.sunk = true;
        lens.box(1, 1, -1, W - 2, H - 2, 1, 'groove-resin');
        // The polished exit stripe carries the core's light up to the flush face.
        lens.box(x, y, -1, vertical ? 1 : width, vertical ? height : 1, 1, lamp);
        return;
      }
      const w = Math.min(W, H), h = Math.max(W, H);
      if (W >= H) rowLens(m.part('lens'), 0, 0, h, w, on, lightName(el, 'light'));
      else rowLens(m.part('lens'), 0, 0, w, h, on, lightName(el, 'light'));
      live.faceZ = 0;
      return;
    }
    live.state.lens = undefined;
    const mat = lightName(el, 'light-warm');
    const header = !el.dataset.vxLight && W > H && el.parentElement?.matches('.vx-card')
      && el.parentElement.querySelector(':scope > .vx-groove') === el;
    const { floor } = hole(live, m, { depth: live.look.groove, wall: mat, floor: mat });
    if (header) {
      // A short opal tube is recessed below the header; the remaining channel reflects it.
      const length = Math.min(W - 2, Math.max(6, Math.round(W / 4)));
      if (length > 0) floor.box(1, 0, -live.look.groove - 1, length, H, 1, 'lamp');
    }
  },

  pose(live) {
    if (live.el.dataset.vxLens === 'flush') {
      if (live.state.lens && live.state.resinTint !== live.tintRevision) {
        live.state.resinTint = live.tintRevision;
        const { core, lens } = live.model.byName;
        const source = core.col.findIndex((value, i) => i % 4 === 3 && value > 0) - 3;
        if (source >= 0) {
          for (let i = 0; i < lens.count; i++) {
            // Frost carries light to adjacent resin. Preserve its transmission channel.
            if (lens.col[4 * i + 3] >= 0) continue;
            const axis = live.H >= live.W ? 1 : 0;
            const along = lens.rest[3 * i + axis];
            const endDistance = Math.max(0, 2.5 - along, along - (Math.max(live.W, live.H) - 2.5));
            const scatter = .45 / (1 + endDistance * endDistance);
            for (let c = 0; c < 3; c++) {
              const at = 4 * i + c;
              lens.col[at] += (core.col[source + c] - lens.col[at]) * scatter;
            }
          }
        }
      }
      live.glowRadius = 1.5;
      live.glowStrength = live.state.lens ? halo(0.018) * byTheme(live) : 0;
      return;
    }
    if (live.state.lens !== undefined) { live.glowStrength = live.state.lens ? halo(0.05) * byTheme(live) : 0; return; }
    live.glowStrength = halo(0.05) * (live.el.dataset.vxLight ? byTheme(live) : warmth(live));
  },

  // a lens follows its row: when aria-current moves, the old lens goes dark and the new one lights
  bind(live) {
    if (!live.el.hasAttribute('data-vx-lens')) return null;
    const row = rowOf(live.el);
    if (!row) return null;
    const on = listeners();
    on.watch(row, { attributes: true, attributeFilter: ['aria-current', 'aria-selected'] }, () => {
      if (currentRow(live.el) !== live.state.lens) live.rebuild?.();
    });
    return on.done;
  },
} satisfies PartDefinition<HTMLElement, GrooveState>;

// the row a lens belongs to, and whether it is the current one
const rowOf = (el: Element) => el.closest('li, a, [role="option"], [role="tab"], [role="treeitem"]');
function currentRow(el: Element): boolean {
  const row = rowOf(el);
  if (!row) return false;
  const c = row.getAttribute('aria-current'), s = row.getAttribute('aria-selected');
  return (c !== null && c !== 'false') || s === 'true';
}

// ---------------------------------------------------------------------------------------------
// Bar. A trench in the surface that fills with light, one column at a time.
const read = (el: HTMLElement) => {
  const p = el.querySelector<HTMLProgressElement | HTMLMeterElement>('progress, meter');
  if (!p) return Number(el.dataset.vxValue || 0);
  const max = Number(p.getAttribute('max') || p.max || 1), min = Number(p.getAttribute('min') || 0);
  return Math.max(0, Math.min(1, (Number(p.getAttribute('value') ?? p.value) - min) / (max - min || 1)));
};

/** What this bar and meter.ts keep: meter.ts draws the one that grows, and its bind works both. */
interface BarState { built?: boolean; posed: boolean; growth: boolean }

const bar = {
  pad: 7,
  glowRadius: 3.4,
  glowStrength: halo(0.04),

  build(live, m) {
    const { W, H, el } = live;
    if (el.dataset.vxKind === 'growth') return meter.build(live, m);
    const v = read(el);
    const s = live.spring('v', v, CALM.k, CALM.c);
    if (live.state.built === undefined) s.snap(v);
    live.state.built = true;
    live.state.posed = false;
    live.state.growth = false;
    const T = 3, y = Math.floor((H - T) / 2), D = live.look.well;
    hole(live, m, { y, h: T, depth: D, wall: 'slate', floor: 'slate' });
    // A row of lamps in a slot: each is two voxels of light, two apart. One that is not lit
    // is a dark stud, so the scale can be read with nothing on. A lit one reaches the level of the
    // surface, so its light lies on the surface.
    const inlineStud = inlineX(live);
    const studs = m.part('studs');
    studs.sunk = true; studs.grounded = false;
    const fill = m.part('fill');
    fill.sunk = true; fill.grounded = false;
    const mat = lightName(el, 'light'), n = Math.max(1, Math.floor((W + 2) / 4));
    for (let i = 0; i < n; i++) {
      const x = inlineStud(i * 4, 2);
      studs.box(x, y, -D, 2, T, 1, 'steel');
      for (let a = 0; a < 2; a++) for (let j = 0; j < T; j++) for (let k = -D; k < 0; k++) fill.plot(x + a, y + j, k, mat, (i + 0.5) / n);
    }
  },

  pose(live) {
    if (live.state.growth) return meter.pose(live);
    live.glowStrength = halo(0.04) * byTheme(live);
    if (!live.state.posed) { live.state.posed = true; live.model.byName.fill.grow(live.spring('v').x + 0.0001, 0); }
  },
} satisfies PartDrawing<HTMLElement, BarState>;

// ---------------------------------------------------------------------------------------------
// Recess. A well with no input in it: what you read as set apart (a log, code).
// Markup: <div class="vx-recess">…</div>
export const recess = {
  name: 'recess',
  selector: '.vx-recess',
  pad: 7,
  glowRadius: 3.2,
  glowStrength: halo(WELL_GLOW),

  build(live, m) {
    const { W, H, el } = live, D = live.look.well;
    if (el.dataset.vxTray === 'build-log') {
      // The folded metal edge finishes flush with the plate. A dark seal seats
      // the reading surface four courses below it, behind the fixed opening.
      const { walls } = hole(live, m, { depth: D, wall: 'steel', floor: 'floor' });
      ring(walls, 0, 0, -1, W, H, 'steel', 1);
      for (let z = -D + 1; z < -1; z++) ring(walls, 0, 0, z, W, H, 'slate');
      ring(walls, 0, 0, -D, W, H, 'gasket');
      if (el.dataset.vxReflection === 'warm') {
        walls.box(2, H - 1, -D + 1, W - 4, 1, 1, 'warm-metal');
      }
      return;
    }
    const { walls } = hole(live, m, { depth: D, wall: lightName(el, 'light-warm'), floor: 'floor' });
    if (el.dataset.vxReflection === 'warm' && W > 4) {
      walls.box(2, H, -D, W - 4, 1, Math.min(D, 2), 'warm-metal');
    }
  },

  pose(live) { live.glowStrength = halo(WELL_GLOW) * 0.2; },
} satisfies PartDefinition;

// ---------------------------------------------------------------------------------------------
// Lamp. A small light standing on the surface: a state you can see from across the room.
// Markup: <span class="vx-lamp" data-vx-light="go"></span>
export const lamp = {
  name: 'lamp',
  selector: '.vx-lamp:not([data-vx-rail="pilot-strip"] > li > .vx-lamp)',
  pad: 6,
  glowRadius: 3.4,
  glowStrength: halo(0.16),

  build(live, m) {
    const { W, H, el } = live;
    pilot(m, W, H, lightName(el, 'light-go'));
    live.faceZ = 2;
  },

  pose(live) { live.glowStrength = halo(0.032) * byTheme(live) * (1 + 2 * live.spring('pulse').x); },

  bind(live) {
    const watch = new MutationObserver(() => { live.rebuild(); const p = live.spring('pulse', 0, CALM.k, CALM.c * 0.8); p.snap(1.4); p.to(0); live.invalidate(); });
    watch.observe(live.el, { attributes: true, attributeFilter: ['data-vx-light'] });
    return () => watch.disconnect();
  },
} satisfies PartDefinition;

// ---------------------------------------------------------------------------------------------
// Surface. One slab a region. With data-vx-light it stands on a light of its own, which lies on
// the ground round it: a window that lights the page it is on.
const surface = {
  pad: 14,
  soft: 1,
  glowRadius: 3,
  glowStrength: halo(0.02),

  build(live, m) {
    const { W, el } = live;
    const inset = el.clientTop / live.vx;
    const H = Math.max(1, live.H - Math.round(inset));
    const large = W >= 48 && H >= 22;
    const wide = W > 100 && H >= 46;
    const depth = wide ? 14 : large ? 8 : live.look.slab;
    const top = inset ? Math.min(depth, 2 * inset) : depth;
    const r = large ? 3 : live.look.round;
    const body = m.part('body');
    body.slab(2, 2, 0, W - 4, H - 4, 2, 'gasket', r);
    body.slab(0, 0, 2, W, H, top - 4, 'chalk', r);
    ring(body, 0, 0, top - 3, W, H, 'gasket', r);
    body.slab(1, 1, top - 2, W - 2, H - 2, 2, 'chalk', r);
    if (live.look.tooling && W >= 16 && H >= 12) {
      // Removable reading plate inside the case: words on an instrument's card lie on the plate,
      // whatever the card's size (the plain version paints the same plate), so they keep their
      // contrast by day and at night. The light pipe is let into a large case's edge, outside
      // the plate, leaving a clear view of its four walls.
      body.slab(4, 4, top - 1, W - 8, H - 8, 1, 'panel', 1);
      if (large) m.part('pipe').box(8, H - 1, top - 3, W - 16, 1, 1, 'backlight');
    }
    if (el.dataset.vxLight) ring(m.part('light'), 1, 1, 0, W - 2, H - 2, lightName(el), r);
    if (wide && el.dataset.vxBolts !== 'none') {
      for (const x of [4, W - 5]) for (const y of [4, H - 5]) {
        body.slab(x - 1, y - 1, top - 1, 3, 3, 1, 'steel', 1);
        body.slab(x - 1, y - 1, top, 3, 3, 1, 'steel', 1);
        body.box(x, y, top, 1, 1, 1, 'slate');
      }
    }
    cardSpine(live, m, top, H);
    live.faceZ = top;
  },

  pose(live) { live.glowStrength = halo(0.012) * byTheme(live); },
} satisfies PartDrawing;

// ---------------------------------------------------------------------------------------------
// Notice. A small slab that floats above the surface on a light that says what kind of news it is.
const NEWS: Record<string, string> = { done: 'light-go', failed: 'light-stop', note: 'light' };

// A deployment receipt has one mounted pilot and a dark reading window. Keeping
// the fittings in the casting's model lets every moving brick carry its inlay.
function deployReceipt(live: Live, m: Model): void {
  const { W, H } = live;
  const x = inlineX(live);
  const body = m.part('body');
  body.slab(1, 1, 0, W - 2, H - 2, 2, 'gasket', 2);
  body.slab(0, 0, 2, W, H, 2, 'steel', 2);
  body.slab(1, 1, 4, W - 2, H - 2, 1, 'warm-metal', 1);

  // The glass sits one course below the face of the brass surround.
  body.carve(x(11, W - 14), 2, 4, W - 14, H - 4, 1);
  body.box(x(11, W - 14), 2, 3, W - 14, H - 4, 1, 'gasket');

  const y = Math.floor((H - 5) / 2);
  // The smoked insert sits below the collar. Its emitter finishes flush
  // with the metal, so it cannot rise above the forming brick.
  body.box(x(2, 7), y, 4, 7, 5, 1, 'steel');
  body.carve(x(3, 5), y + 1, 4, 5, 3, 1);
  body.box(x(3, 5), y + 1, 3, 5, 3, 1, 'lens');
  body.box(x(4, 3), y + 2, 4, 3, 1, 1, 'light-go');
  live.faceZ = 4;
}

const notice = {
  pad: 11,
  glowRadius: 2.2,
  glowStrength: halo(0.035),

  build(live, m) {
    const { W, H, el } = live, d = live.look.float;
    if (el.dataset.vxSpecimen === 'deploy') return deployReceipt(live, m);
    ring(m.part('light'), 0, 0, 0, W, H, NEWS[el.dataset.vxKind!] || 'light', 1); // no kind is no news of these
    const body = m.part('body');
    body.grounded = false;
    body.slab(0, 0, 1, W, H, d - 1, live.look.readingPlate ?? 'key', 1);
    live.faceZ = d;
  },

  pose(live) { live.glowStrength = halo(live.theme === 'day' ? 0.04 : 0.025); },
} satisfies PartDrawing;

// ---------------------------------------------------------------------------------------------
// Pointer. An arrow of the same voxels, under the same light, a few voxels above everything: it
// casts a shadow on what it is over, and comes down onto what it presses.
// Markup: <span class="vx-cursor"></span>, moved with CSS translate.
const ARROW = [
  '#.......',
  '##......',
  '#o#.....',
  '#oo#....',
  '#ooo#...',
  '#oooo#..',
  '#ooooo#.',
  '#oooooo#',
  '#ooo####',
  '#o#oo#..',
  '##.#oo#.',
  '#...#o#.',
  '.....##.',
];
// A brass face and an ivory sight line inside the dark perimeter.
const DEMO_TIP = [
  '#',
  'b#',
  'bi#',
  'bib#',
  'bibb#',
  'bibbb#',
  'bib####',
  'b#.#b',
  '#..#b#',
  '....##',
];
const HOVER = 6;
export const pointer = {
  name: 'cursor',
  selector: '.vx-cursor',
  pad: 15,

  build(live, m) {
    const arrow = m.part('arrow');
    arrow.grounded = false;
    const demo = live.el.hasAttribute('data-demo-pointer');
    const shape = demo ? DEMO_TIP : ARROW;
    shape.forEach((row, y) => [...row].forEach((cell, x) => {
      if (cell === '.') return;
      const face = cell === '#' ? 'pointer-edge' : cell === 'b' ? 'warm-metal' : 'ivory';
      arrow.plot(x, y, HOVER, demo ? 'pointer-edge' : face);
      arrow.plot(x, y, HOVER + 1, face);
    }));
    live.faceZ = HOVER + 2;
  },

  pose(live) {
    const arrow = live.model.byName.arrow, d = live.spring('press').x;
    // it comes down along the line of sight, so its tip stays on the point it is aimed at
    arrow.tz = d; arrow.tx = -d * 0.5; arrow.ty = -d * 0.5;
  },
} satisfies PartDefinition;

// ---------------------------------------------------------------------------------------------
// Switch. A trench with a key in it. On: the key is at the far end and the trench behind it is
// full of light.

interface SwitchState {
  input: HTMLInputElement | null;
  /** From the inline start to a model x (plain.ts), and how far the knob slides, in voxels. */
  inlineX: ReturnType<typeof inlineX>;
  travel: number;
}

const switchPart = {
  pad: 7,
  glowRadius: 3,
  glowStrength: halo(0.05),

  build(live, m) {
    const { W, H } = live, D = live.look.well;
    const input = live.state.input = live.el.parentElement!.querySelector('input'); // its label
    const off = input?.disabled;
    // a slide switch: a bezel round a slot, a knob with ridges to grip, light in the slot behind it
    bezel(m, 0, 0, W, H);
    hole(live, m, { depth: D, wall: 'slate', floor: 'slate' });
    const lit = m.part('lit');
    lit.masked = true; lit.grounded = false; lit.sunk = true; lit.covered = true;
    lit.box(1, Math.floor((H - 2) / 2), -D, W - 2, 2, 1, 'light-go'); // light on the floor of the trench: the trench stays a trench
    // the key stands on the floor of the trench, on its own light, a voxel proud of the surface
    const knob = m.part('knob');
    knob.grounded = false;
    if (!off) ring(knob, 0, 0, -D, KNOB, H - 2, 'light');
    knob.slab(0, 0, 1 - D, KNOB, H - 2, D + 1, off ? 'steel' : 'ivory', 1);
    const paddle = off ? 'steel' : 'ivory';
    knob.slab(0, 0, 2, KNOB, H - 2, 1, paddle, 1);
    knob.box(1, 1, 3, KNOB - 2, 2, 1, paddle);
    knob.box(2, 1, 3, KNOB - 4, 1, 1, off ? 'slate' : 'key');
    knob.ty = 1;
    live.state.inlineX = inlineX(live);
    live.state.travel = W - 2 - KNOB;
    const s = live.spring('at', input?.checked ? 1 : 0);
    if (!s.moving) s.snap(input?.checked ? 1 : 0);
  },

  pose(live) {
    toggle.pose(live as typeof live & { glowStrength: number }); // the next line sets it
    live.glowStrength = halo(0.05) * byTheme(live);
  },
} satisfies PartDrawing<HTMLElement, SwitchState>;

// ---------------------------------------------------------------------------------------------
// Choice. A trench of seats; the chosen one is a key level with the surface, standing on its
// light; the others are down in the trench.

interface ChoiceState {
  tabs: HTMLElement[];
  /** The chosen tab's number. */
  index: number;
  /** A seat's width and where each begins, in voxels. */
  seat: number;
  xs: number[];
  /** Opens the light under a seat, 0 to 1. */
  indicators: ((amount: number) => void)[];
}

const choice = {
  pad: 7,
  glowRadius: 3.4,
  glowStrength: halo(0.07),

  build(live, m) {
    const { W, H, el, vx } = live, D = live.look.well;
    const tabsEl = live.state.tabs = [...el.querySelectorAll<HTMLElement>(':scope > [role="tab"]')];
    hole(live, m, { depth: D, wall: 'slate', floor: 'slate' });
    const seat = live.state.seat = tabsEl.length ? Math.round(tabsEl[0].offsetWidth / vx) : W;
    const block = m.part('block');
    block.grounded = false;
    ring(block, 1, 1, -D, seat - 2, H - 4, 'light');
    capOf(block, 1, 1, 1 - D, seat - 2, H - 4, D - 1, 'key');

    const index = Math.max(0, tabsEl.findIndex((t) => t.getAttribute('aria-selected') === 'true'));
    live.state.index = index;
    const xs = live.state.xs = tabsEl.map((t) => Math.round(t.offsetLeft / vx) + 1);
    live.state.indicators = xs.map((x, i) => seatIndicator(live, i, x, 1, seat - 2, H - 2));
    live.spring('x', xs[index] ?? 1, SLIDE.k * 1.25, SLIDE.c * 1.12).snap(xs[index] ?? 1);
    tabsEl.forEach((t) => live.label(wrapLabel(t), () => live.faceZ));
  },

  pose(live) {
    const x = live.spring('x').x;
    live.model.byName.block.tx = x - 1;
    live.state.indicators.forEach((indicator, i) => {
      const distance = Math.abs(x - live.state.xs[i]);
      indicator(Math.max(0, 1 - distance / (live.state.seat / 2)));
    });
    live.glowStrength = halo(0.07) * byTheme(live);
  },
} satisfies PartDrawing<HTMLElement, ChoiceState>;

// ---------------------------------------------------------------------------------------------
const grooveResin: MaterialOptions = { day: '#999b90', night: '#737b7a', jitter: 0.004, transmission: 0.64 };
defineMaterial('groove-resin', grooveResin);

defineLook('lit', {
  // Objects, not flat faces: the cubes show on every face, slabs and caps are thick, a key is a
  // keycap, what slides has a bezel, a panel is bolted down.
  quiet: false,
  groundSoft: 1,
  finishes: {
    'groove-resin': { chamfer: 55, specular: 105 },
    chalk: { chamfer: 75 }, floor: { chamfer: 0 }, slate: { chamfer: 80 },
    steel: { chamfer: 195, specular: 165 }, enamel: { chamfer: 175, specular: 105 },
    key: { chamfer: 135, specular: 30 }, ivory: { chamfer: 150, specular: 38 }, lens: { chamfer: 40, specular: 150 },
  },
  rise: 6, travel: 4, step: 1,
  slab: 5, round: 2, float: 6, dialog: 7, well: 4,
  light: {
    day: { glow: FULL, seam: 0.008, shadow: [0.13, 0.10, 0.07, 0.34] },
    night: { glow: FULL, seam: 0.016, sun: 0.63, shadow: [0, 0, 0.02, 0.6] },
  },
  materials: {
    'groove-resin': grooveResin,
    chalk: { day: '#e9dcc5', night: '#23313b', jitter: 0.006 },   // the surface
    floor: { day: '#c8bda7', night: '#141a1f', jitter: 0.004 },   // the bottom of a well
    slate: { day: '#9f998a', night: '#283038', jitter: 0.008 },   // trays, trenches
    'light-warm': { day: '#c1ac83', night: '#87704e', glow: 0.2 },
    steel: { day: '#aba58f', night: '#535b5b', jitter: 0.012 },   // bezels, bolts, collars, and what is switched off
    enamel: { day: '#174ec6', night: '#315aca', jitter: 0.012 },  // the cap of the one main key
    key: { day: '#f2ebda', night: '#505966', jitter: 0.006 },     // an ordinary cap
    ivory: { day: '#fffefa', night: '#d7dbf0', jitter: 0.006 },
    light: { day: '#388de6', night: '#458fe3', glow: 0.68 },
    signal: { day: '#388de6', night: '#458fe3', glow: 1 }, // what is on: the accent's light
  },
  parts: { button: key, field: well, meter: bar, card: surface, toast: notice, toggle: switchPart, tabs: choice, ...existing },
});

// ---------------------------------------------------------------------------------------------
// Themes. A theme is the accent: the light under what acts, the cap of the one main key, and the
// words that follow them. The system does not change with it. An accent keeps clear of green and
// red, which mean done and failed whatever the theme. One object holds all of a theme: the
// materials and the stylesheet's tokens are both set from it.
export const THEMES: Record<string, AccentTheme> = {
  bay: { light: { day: '#388de6', night: '#458fe3' }, cap: { day: '#174ec6', night: '#315aca' }, link: { day: '#1f40c4', night: '#9db8ff' }, legend: '#dfe8ff' },
  rose: { light: { day: '#ff3d9a', night: '#ff6fb4' }, cap: { day: '#c2186f', night: '#c9237a' }, link: { day: '#9a1056', night: '#ffa3cf' }, legend: '#ffe3f1' },
  dusk: { light: { day: '#6a4dff', night: '#9278ff' }, cap: { day: '#5b3df0', night: '#6548f2' }, link: { day: '#4a2fd0', night: '#b9a8ff' }, legend: '#e9e3ff' },
};

/**
 * Set the theme: a name from THEMES, or an object of the same shape. Changes the look's
 * materials and writes the tokens on <html>. The kit's theme() calls this and then recolours
 * every part that is drawn.
 */
export function applyTheme(t: string | AccentTheme = 'bay'): AccentTheme {
  const th = typeof t === 'string' ? THEMES[t] ?? THEMES.bay : t;
  const look = LOOKS.lit;
  look.appliedTheme = th;
  look.materials.enamel = th.cap;
  look.materials.light = { ...th.light, glow: 0.68 };
  look.materials.signal = { ...th.light, glow: 1 };
  if (LOOKS.instrument) {
    for (const name of ['enamel', 'light', 'signal']) LOOKS.instrument.materials[name] = look.materials[name];
  }
  defineMaterial('light', { ...th.light, glow: 1, jitter: 0 }); // and every look's colours are read again
  const root = globalThis.document?.documentElement;
  if (root) {
    const set = (k: string, v: string) => root.style.setProperty(k, v);
    set('--lit-accent-day', th.light.day); set('--lit-accent-night', th.light.night);
    set('--lit-cap-day', th.cap.day); set('--lit-cap-night', th.cap.night);
    set('--lit-link-day', th.link.day); set('--lit-link-night', th.link.night);
    set('--lit-legend-night', th.legend);
    if (typeof t === 'string') root.dataset.vxTheme = t; else delete root.dataset.vxTheme;
  }
  return th;
}
