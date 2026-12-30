// Spinner. A ring of lamps that take turns: one is lit, the ones behind it are going out, and the
// rest are dark studs, as a lamp that is off is in the meter.
// Tool: what shows a state (lamps: the accent, something is in progress). Each lamp is a steel
// stud a voxel high with a voxel of light on it. Not a key: nothing in it can be pressed.
// Markup, alone:        <span class="vx-spinner" role="status"><span class="vx-spinner-word">Loading the deploys</span></span>
//         beside words: <p role="status"><span class="vx-spinner" aria-hidden="true"></span> Building harbor-api</p>
//         data-vx-size="large" is a ring of sixteen. The region being waited for takes
//         aria-busy="true"; the status stands outside it.
// It runs only while it can be seen. Out of sight, removed or hidden it stops; under
// prefers-reduced-motion it is a still ring, and the words carry the news.
// Taking a spinner out of the page stops it, but the kit goes on holding its model: call
// release(el) first (index.ts), as for any part that is removed.

import { halo, byTheme, lightName } from '../core/light.ts';
import { reducedMotion } from '../core/motion.ts';
import { listeners } from './util.ts';
import type { Live, PartDefinition } from '../core/stage.ts';

interface SpinnerState {
  /** [x, y] of each lamp, in the order the light goes round. */
  seats: [number, number][];
  /** The seat of each drawn cube. */
  turn: number[] | null;
}

const TURN = 0.8;   // seconds for the light to go once round
const WAIT = 0;     // the size of a lamp's light while it waits: none, so its stud shows dark
const STILL = 0.75; // the size of every lamp's light when nothing may move
const TAIL = 0.6;   // how much of the ring is still going out behind the full cube

const running = (live: Pick<Live, 'el'>) => live.el.isConnected && !reducedMotion();

export const spinner = {
  name: 'spinner',
  selector: '.vx-spinner',
  pad: 5,
  glowRadius: 2.4,
  glowStrength: halo(0.1),

  build(live, m) {
    const { W, H, el } = live;
    // cubes two voxels apart round the edge of the box, clockwise from the top left
    const seats: [number, number][] = [];
    for (let i = 0; i < W - 1; i += 2) seats.push([i, 0]);
    for (let j = 0; j < H - 1; j += 2) seats.push([W - 1, j]);
    for (let i = W - 1; i > 0; i -= 2) seats.push([i, H - 1]);
    for (let j = H - 1; j > 0; j -= 2) seats.push([0, j]);
    // the studs: what a lamp is when it is not lit
    const studs = m.part('studs');
    for (const [x, y] of seats) studs.box(x, y, 0, 1, 1, 1, 'steel');
    // the light of each lamp: one voxel, standing on its stud
    const cubes = m.part('cubes');
    cubes.grounded = false; cubes.masked = true;
    const mat = lightName(el, 'light');
    for (const [x, y] of seats) cubes.plot(x, y, 1, mat);
    live.state.seats = seats;
    live.state.turn = null; // which seat each drawn cube is: found once the model is baked
    live.faceZ = 1; // the studs' tops lie on the element's box, as a lamp's collar does
  },

  pose(live) {
    const cubes = live.model.byName.cubes, sc = cubes.scales! /* they are masked */, st = live.state, n = st.seats.length;
    st.turn ??= Array.from({ length: cubes.count }, (_, i) => st.seats.findIndex(([x, y]) => x === Math.floor(cubes.rest[i * 3]) && y === Math.floor(cubes.rest[i * 3 + 1])));
    if (!running(live)) { sc.fill(STILL); }
    else {
      const head = (performance.now() / 1000 / TURN) * n; // the seat whose turn it is, and how far into it
      for (let i = 0; i < cubes.count; i++) {
        const since = (((head - st.turn[i]) % n) + n) % n; // seats since this cube's turn
        const left = Math.max(0, 1 - since / (n * TAIL));
        sc[i] = WAIT + (1 - WAIT) * left * left;
      }
    }
    live.glowStrength = halo(0.1) * byTheme(live);
  },

  step(live) {
    if (!running(live)) return false;
    // out of sight: stop the frames, and stay marked for drawing so the stage wakes it on return
    if (!live.visible) { live.dirty = true; return false; }
    return true;
  },

  bind(live) {
    const on = listeners();
    if (typeof matchMedia === 'function') on(matchMedia('(prefers-reduced-motion: reduce)'), 'change', () => live.invalidate());
    on.watch(live.el, { attributes: true, attributeFilter: ['data-vx-light', 'data-vx-size'] }, () => live.rebuild());
    return on.done;
  },
} satisfies PartDefinition<HTMLElement, SpinnerState>;
