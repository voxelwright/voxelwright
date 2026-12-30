// @ts-nocheck
// List. Tiles in a slate tray, one per row, with a voxel of gap between them. The current row
// stands a voxel higher and carries a signal marker. Rows that hold a link or a button press down.
// Markup: <ul class="vx-list"><li aria-current="true"><a href>…</a></li><li>…</li></ul>

import { inlineX, watchDirection } from '../plain.ts';
import { PRESS, RELEASE } from '../core/motion.ts';
import { listeners, wrapLabel } from './util.ts';

export const list = {
  name: 'list',
  selector: '.vx-list',
  pad: 6,

  build(live, m) {
    const { W, H, el, vx } = live;
    const x = inlineX(live);
    m.part('tray').slab(0, 0, 0, W, H, 1, 'slate', 1);
    const rows = live.state.rows = [];
    const items = [...el.children].filter((n) => n.tagName === 'LI');
    items.forEach((li, i) => {
      const top = Math.round(li.offsetTop / vx), h = Math.max(2, Math.round(li.offsetHeight / vx));
      const current = li.getAttribute('aria-current') === 'true' || li.getAttribute('aria-selected') === 'true';
      const part = m.part('row' + i);
      part.grounded = false;
      // a tile stands on the tray; the current one stands a voxel higher and carries the marker
      const d = Math.max(1, live.look.slab - 1), mw = live.look.round;
      part.box(1, top, 1, W - 2, h, d, 'chalk');
      if (current) { part.box(1, top, 1 + d, W - 2, h, 1, 'chalk'); part.box(x(1, mw), top, 1 + d, mw, h, 2, 'signal'); }
      const row = { li, part, current, press: live.spring('row' + i) };
      rows.push(row);
      live.label(wrapLabel(li, 'vx-row'), () => (current ? 2 + d : 1 + d) + part.tz);
    });
    live.faceZ = 1 + Math.max(1, live.look.slab - 1);
  },

  pose(live) {
    for (const r of live.state.rows) r.part.tz = r.press.x;
  },

  bind(live) {
    const on = listeners();
    watchDirection(live, on);
    const rowOf = (e) => live.state.rows.find((r) => r.li.contains(e.target) && r.li.querySelector('a, button'));
    let held: { press: { to: (arg0: number, arg1: number, arg2: number) => void } } | null = null, pointer;
    on(live.el, 'pointerdown', (e) => {
      if (held || e.button !== 0) return;
      held = rowOf(e);
      if (!held) return;
      pointer = e.pointerId;
      held.press.to(-0.75, PRESS.k, PRESS.c);
      live.invalidate();
    });
    const release = (e) => {
      if (!held || (e.type !== 'blur' && e.pointerId !== pointer)) return;
      held.press.to(0, RELEASE.k, RELEASE.c);
      held = null;
      live.invalidate();
    };
    on(window, 'pointerup', release);
    on(window, 'pointercancel', release);
    on(window, 'blur', release);
    on.watch(live.el, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-current', 'aria-selected'] }, () => {
      if (live.building) return;
      live.building = true;
      queueMicrotask(() => { live.rebuild(); live.building = false; });
    });
    return on.done;
  },
};
