// List group. Rows of words parted by hairlines; every row has a smoked lens at its start, and the
// current row's is lit. The rows and the hairlines are plain HTML and CSS: the part draws only the mark.
// Tool: the row lens (core/light.ts rowLens): smoked glass one course proud, lit by the accent.
// Markup: <ul class="vx-list-group">
//           <li><a href="/harbor-api" aria-current="page">harbor-api</a></li>
//           <li><a href="/fog-site">fog-site</a></li>
//         </ul>
// The current row is the first with aria-current on it, or on the link or button in it. The mark
// is drawn from that and from nothing else: set it from code and the mark is drawn again.

import { rowLens, halo, byTheme } from '../core/light.ts';
import { listeners } from './util.ts';
import type { PartDefinition } from '../core/stage.ts';

/** `lit`: one of its rows is current. */
interface ListGroupState { lit: boolean }

const rowsOf = (el: Element) => [...el.children].filter((n): n is HTMLLIElement => n.tagName === 'LI');
const on = (n: Element) => !!n && n.hasAttribute('aria-current') && n.getAttribute('aria-current') !== 'false';
const isCurrent = (li: Element) => on(li) || [...li.children].some(on);

export const listGroup = {
  name: 'list-group',
  selector: '.vx-list-group',
  pad: 6,
  glowRadius: 2.6,
  glowStrength: halo(0.05),

  build(live, m) {
    const { W, el, vx } = live;
    const x = getComputedStyle(el).direction === 'rtl' ? W - 2 : 1;
    // every row has its lens; only the current row's is lit
    const lens = m.part('lens');
    let lit = false;
    for (const li of rowsOf(el)) {
      const top = Math.round(li.offsetTop / vx), h = Math.max(1, Math.round(li.offsetHeight / vx));
      // two voxels short of the row at each end, one voxel in from the start of the line
      const inset = h > 4 ? 2 : 0;
      const current: boolean = !lit && isCurrent(li);
      lit ||= current;
      rowLens(lens, x, top + inset, 1, h - inset * 2, current);
    }
    live.state.lit = lit;
  },

  pose(live) { live.glowStrength = live.state.lit ? halo(0.05) * byTheme(live) : 0; },

  bind(live) {
    const hear = listeners();
    // which row is current, rows coming and going, words that make a row taller
    hear.watch(live.el, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['aria-current', 'dir'] }, (list) => {
      const real = list.filter((r) => r.target !== live.canvas && !(r.type === 'childList' && [...r.addedNodes, ...r.removedNodes].every((n) => n === live.canvas)));
      if (!real.length) return;
      // an app that writes the whole list again takes the canvas out with the old rows
      if (!live.canvas.isConnected) live.el.prepend(live.canvas);
      live.rebuild();
    });
    return hear.done;
  },
} satisfies PartDefinition<HTMLElement, ListGroupState>;
