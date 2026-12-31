// Meter. Two kinds.
//   plain:  a channel that fills with leaf, one column of voxels at a time.
//   growth: a plant in a pot. The value is how far along its life it is.
// Markup: <span class="vx-meter"><progress value="3" max="5">3 of 5</progress></span>
//         <span class="vx-meter" data-vx-kind="growth" data-vx-seed="4"><progress value="0.6"></progress></span>

import { inlineX, watchDirection } from '../plain.ts';
import { plant, pot } from '../core/plant.ts';
import { CALM } from '../core/motion.ts';
import { listeners, clamp } from './util.ts';
import type { PartDefinition } from '../core/stage.ts';

export interface MeterState {
  /** Drawn as a plant that grows, or as a bar of separate lamps. */
  growth: boolean;
  segmented?: boolean;
  /** It has been built before: a new value is moved to. */
  built?: boolean;
  /** The model that stands has been drawn at its value. */
  posed: boolean;
}

const read = (el: HTMLElement) => {
  const p = el.querySelector<HTMLProgressElement | HTMLMeterElement>('progress, meter');
  if (!p) return Number(el.dataset.vxValue || 0);
  const max = Number(p.getAttribute('max') || p.max || 1), min = Number(p.getAttribute('min') || 0);
  return clamp((Number(p.getAttribute('value') ?? p.value) - min) / (max - min || 1), 0, 1);
};

export const meter = {
  name: 'meter',
  selector: '.vx-meter',
  pad: 8,

  build(live, m) {
    const { W, H, el } = live;
    const growth = live.state.growth = el.dataset.vxKind === 'growth';
    const segmented = live.state.segmented = el.dataset.vxKind === 'segmented';
    const v = read(el);
    const s = live.spring('v', v, CALM.k, CALM.c);
    if (live.state.built === undefined) s.snap(v);
    live.state.built = true;
    live.state.posed = false;
    if (growth) {
      const potW = 7, x = Math.floor((W - potW) / 2), base = H - 6;
      pot(m.part('pot'), x, base, 0, potW, el.dataset.vxPot || 'brick');
      const p = m.part('plant');
      p.grounded = false;
      plant(p, { x: x + 3, base, z: 2, seed: Number(el.dataset.vxSeed || 1), height: Math.max(8, Math.min(22, base - 6)), petal: el.dataset.vxPetal });
      live.faceZ = 0;
    } else if (segmented) {
      // Recessed discrete LED segment bar (RPM or stereo VU): smoked-glass unlit cells + colour-banded lit cells.
      const segs = Math.max(4, Math.min(24, Number(el.dataset.vxSegments || 12)));
      const band = el.dataset.vxBand || 'vu'; // 'vu' (green->amber->red) | 'rpm' (ivory->amber->red)
      const h = Math.max(3, H);
      m.part('rail').slab(0, 0, 0, W, h, 2, 'gasket', 1).carve(1, 1, 1, Math.max(1, W - 2), Math.max(1, h - 2), 1);
      m.part('floor').box(1, 1, 0, Math.max(1, W - 2), Math.max(1, h - 2), 1, 'floor');
      const fill = m.part('fill');
      fill.grounded = false;
      const x = inlineX(live), inner = Math.max(1, W - 2);
      const cellW = Math.max(1, Math.floor((inner - (segs - 1)) / segs));
      const stride = cellW + 1;
      for (let i = 0; i < segs; i++) {
        const frac = (i + 0.5) / segs;
        const mat = frac > 0.8 ? 'light-stop' : frac > 0.56 ? 'light-warm' : (band === 'rpm' ? 'ivory' : 'light-go');
        const sx = 1 + i * stride;
        for (let dx = 0; dx < cellW && sx + dx < W - 1; dx++) {
          for (let j = 1; j < h - 1; j++) fill.plot(x(sx + dx), j, 1, mat, frac);
        }
      }
      live.faceZ = 2;
    } else {
      const y = Math.floor((H - 5) / 2);
      m.part('rail').slab(0, y, 0, W, 5, 2, 'steel', 1).carve(1, y + 1, 1, W - 2, 3, 1);
      m.part('floor').box(1, y + 1, 0, W - 2, 3, 1, 'slate');
      const fill = m.part('fill');
      fill.grounded = false;
      const x = inlineX(live), n = W - 2;
      for (let i = 0; i < n; i++) for (let j = 0; j < 3; j++) for (let k = 1; k <= 2; k++) fill.plot(x(1 + i), y + 1 + j, k, el.dataset.vxMaterial || 'leaf', (i + 0.5) / n);
      live.faceZ = 2;
    }
  },

  pose(live) {
    // first drawing: show the value as it is, with no growing in
    if (!live.state.posed) { live.state.posed = true; meter.step(live, 0); }
  },

  step(live, dt) {
    const v = live.spring('v').x;
    const part = live.state.growth ? live.model.byName.plant : live.model.byName.fill;
    return part.grow(v + 0.0001, dt);
  },

  bind(live) {
    const on = listeners();
    watchDirection(live, on);
    const set = () => { live.spring('v').to(read(live.el)); live.invalidate(); };
    on.watch(live.el, { attributes: true, subtree: true, attributeFilter: ['value', 'max', 'data-vx-value'] }, set);
    on.watch(live.el, { attributes: true, attributeFilter: ['data-vx-kind', 'data-vx-seed', 'data-vx-petal', 'data-vx-pot', 'data-vx-segments', 'data-vx-band'] }, () => live.rebuild());
    return on.done;
  },
} satisfies PartDefinition<HTMLElement, MeterState>;
