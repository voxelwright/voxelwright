// A stopped encoder on a native range. The outer edge tracks angle, and a drag
// starting at the spindle uses vertical travel (useful at small touch sizes).
import { clamp, listeners } from './util.ts';
import { cue } from '../core/sound.ts';
import type { PartDefinition } from '../core/stage.ts';
import type { On } from './util.ts';

interface RotaryState { pipCount: number }

/** A pointer that turns it. */
interface Drag {
  /** The pointer's id. */
  id: number;
  /** The spindle, and the pointer's last height, in client px. */
  cx: number;
  cy: number;
  y: number;
  /** How many px of vertical travel are the whole sweep. */
  span: number;
  /** It began at the outer edge, and tracks angle. */
  angular: boolean;
  /** The pointer's last angle round the spindle, in radians. */
  last: number;
  /** Where the knob is, 0 to 1. */
  t: number;
  /** The input's value when it began. */
  start: string;
}

const sweep = Math.PI * 1.5;
const valueOf = (input: HTMLInputElement) => clamp((input.valueAsNumber - Number(input.min || 0)) /
  (Number(input.max || 100) - Number(input.min || 0) || 1), 0, 1);
const angleOf = (input: HTMLInputElement) => (valueOf(input) - .5) * sweep;

/** `redraw` is called each time the angle has changed. */
function wire(el: HTMLElement, on: On, redraw: () => void = () => {}): void {
  const input = el.querySelector('input')!; // a rotary is drawn on one
  let drag: Drag | null | undefined;
  function paint() {
    el.style.setProperty('--angle', angleOf(input) + 'rad');
    redraw();
  }
  const point = (x: number, y: number) => Math.atan2(x, -y);
  on(input, 'pointerdown', (event) => {
    if (event.button !== 0 || drag || input.disabled) return;
    event.preventDefault();
    input.focus({ preventScroll: true });
    const rect = input.getBoundingClientRect(), cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
    drag = { id: event.pointerId, cx, cy, y: event.clientY, span: Math.max(96, rect.height),
      angular: Math.hypot(event.clientX - cx, event.clientY - cy) > rect.width * .19,
      last: point(event.clientX - cx, event.clientY - cy), t: valueOf(input), start: input.value };
    input.setPointerCapture(event.pointerId);
  });
  on(input, 'pointermove', (event) => {
    if (drag?.id !== event.pointerId) return;
    const angle = point(event.clientX - drag.cx, event.clientY - drag.cy);
    const delta = angle - drag.last;
    drag.t = clamp(drag.t + (drag.angular ? Math.atan2(Math.sin(delta), Math.cos(delta)) / sweep :
      (drag.y - event.clientY) / drag.span), 0, 1);
    drag.y = event.clientY;
    drag.last = angle;
    const previous = input.value, min = Number(input.min || 0);
    input.value = min + drag.t * (Number(input.max || 100) - min) as unknown as string; // it turns a number into words by itself; its type asks for the words
    if (input.value !== previous) input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  function finish(event: PointerEvent) {
    if (drag?.id !== event.pointerId) return;
    const changed = drag.start !== input.value;
    drag = null;
    if (changed) input.dispatchEvent(new Event('change', { bubbles: true }));
  }
  for (const type of ['pointerup','pointercancel','lostpointercapture'] as const) on(input, type, finish);
  on(input, 'input', (event) => {
    paint();
    const stops = (Number(input.max || 100) - Number(input.min || 0)) / Number(input.step || 1);
    if (stops > 0 && stops <= 32 && (event.isTrusted || drag)) cue(el.dataset.vxDetent === 'release' ? 'detent' : 'tick');
  });
  on.heed(input, 'value', paint);
  on.watch(input, { attributes: true, attributeFilter: ['min','max','step','value'] }, paint);
  paint();
}

export const rotary = {
  name: 'rotary', selector: '.vx-rotary', pad: 6,
  build(live, m) {
    const { W, H } = live;
    const x = W / 2, y = H / 2, radius = Math.max(3, Math.min(x, y) - 2);
    const collar = m.part('collar'), drum = m.part('drum');
    const face = m.part('face');
    // The axisymmetric face keeps its reflection under the room light. The
    // marker, side knurl and their shadows rotate with the shaft.
    face.tx = Math.floor(x);
    face.ty = Math.floor(y);
    const index = m.part('index');
    index.axle = drum.axle = { x, y, angle: 0 };
    for (let row = 0; row < H; row++) for (let col = 0; col < W; col++) {
      const dx = col + .5 - x, dy = row + .5 - y;
      const r = Math.hypot(dx, dy), a = Math.atan2(dx, -dy);
      if (r <= radius + 1.5) collar.box(col, row, 0, 1, 1, 2, 'gasket');
      if (r > radius) continue;
      const flute = Math.cos(a * 24);
      if (r < radius - 1 || flute > -.3) drum.box(col, row, 2, 1, 1, 5, flute > .25 ? 'steel' : 'slate');
      if (r < radius - 1) {
        face.plot(col - face.tx, row - face.ty, 7, 'warm-metal');
        if (r < radius - 2) face.plot(col - face.tx, row - face.ty, 8, 'spun-brass');
      }
      if (Math.abs(dx) < .85 && dy < -radius * .38 && r < radius - 3) index.plot(col, row, 9, 'gasket');
    }
    const pipCount = Math.max(0, Math.min(15, Number(live.el.dataset.vxPips || 0)));
    if (pipCount > 0) {
      const pips = m.part('pips');
      pips.grounded = false;
      const pr = radius + 1.8;
      for (let i = 0; i < pipCount; i++) {
        const frac = pipCount === 1 ? 0.5 : i / (pipCount - 1);
        const pa = (frac - 0.5) * sweep;
        const px = Math.round(x + Math.sin(pa) * pr - 0.5);
        const py = Math.round(y - Math.cos(pa) * pr - 0.5);
        pips.plot(px, py, 1, 'light', frac);
      }
      live.state.pipCount = pipCount;
    } else {
      live.state.pipCount = 0;
    }
    live.faceZ = 6;
  },
  pose(live) {
    const input = live.el.querySelector('input')!; // as in wire()
    const t = valueOf(input);
    live.model.byName.drum.axle!.angle = (t - .5) * sweep; // build gave it one
    const pips = live.model.byName.pips;
    if (pips && live.state.pipCount > 0) {
      pips.tint(live.theme, live.look);
      const lit = Math.round(t * live.state.pipCount);
      for (let i = 0; i < live.state.pipCount; i++) {
        const o = i * 4;
        if (i >= lit) {
          pips.col[o] = 0.22; pips.col[o + 1] = 0.26; pips.col[o + 2] = 0.30; pips.col[o + 3] = 0;
        }
      }
    }
  },
  bind(live) {
    const on = listeners();
    wire(live.el, on, () => live.invalidate());
    return on.done;
  },
  plain: wire,
} satisfies PartDefinition<HTMLElement, RotaryState>;
