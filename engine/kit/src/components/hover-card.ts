// @ts-nocheck
// Hover card. A look ahead at what a link leads to: the same float as a popover, on the accent's
// light, that opens by itself when the pointer rests on the link or the keyboard's focus lands on
// it, after a short wait. It stays while the pointer travels into it, and Tab goes on into it.
// It is never the only way to what it shows: the link itself leads there, and a finger, which has
// no hover, simply follows the link.
// Tool: float (a ring of light and a slab, look.float high).
// Markup: <a href="/people/mina" data-vx-card="c">Mina Okafor</a>
//         <div class="vx-hover-card" id="c" popover="manual">…</div>
//         Put the card straight after its link, so Tab goes from one into the other.
//         data-vx-side="top" and data-vx-align="end" as for a popover.
// Uses anchored() and slabOnLight() from popover.ts.

import { halo } from '../core/light.ts';
import { listeners } from './util.ts';
import { anchored, slabOnLight } from './popover.ts';

const OPEN = 400;  // ms the pointer rests, or the focus stays, before it opens
const CLOSE = 250; // ms it waits after they leave: time to travel from the link into the card

let shown: { el: Element; hide: () => void } | null = null;     // the one that is open: { el, hide }
const up = new Set<() => void>(); // every open card's dismiss(), for Escape
const escape = (e: { key: string }) => { if (e.key === 'Escape') for (const dismiss of [...up]) dismiss(); };

const triggerOf = (el: { id: string }) => (el.id ? document.querySelector(`[data-vx-card="${CSS.escape(el.id)}"]`) : null);

function wire(el: Element, on, live: { state: { at: number | null; rowCenter: number }; invalidate: () => void; vx: number; rebuild: () => void } | null) {
  const t = triggerOf(el);
  if (!t || !el.showPopover) return;
  if (!el.hasAttribute('popover')) el.setAttribute('popover', 'manual');
  let timer = 0, hover = false, focus = false, mute = false;
  const isOpen = () => el.matches(':popover-open');
  const hide = () => {
    clearTimeout(timer);
    if (!isOpen()) return;
    // the focus was in the card: it goes back to the link, which does not open the card again
    if (el.contains(document.activeElement)) { mute = true; t.focus(); mute = false; focus = false; }
    el.hidePopover();
  };
  // sent away (Escape, a press on the link): it stays away until the pointer or the focus comes again
  const dismiss = () => { hover = false; hide(); focus = false; };
  const show = () => {
    clearTimeout(timer);
    if (isOpen() || !t.isConnected) return;
    if (shown && shown.el !== el) shown.hide(); // one at a time
    shown = { el, hide };
    el.showPopover();
  };
  // wanted while the pointer is on the link or the card, or the focus is in either
  const sync = () => {
    clearTimeout(timer);
    const want = hover || focus;
    if (want !== isOpen()) timer = setTimeout(want ? show : hide, want ? OPEN : CLOSE);
  };
  const travel = el.hasAttribute('data-vx-duty-plate') ? { surface: 'courses', duration: 0.22, gap: 1 } : {};
  anchored(el, on, live, { trigger: () => t, ...travel });
  on(el, 'toggle', (e: { newState: string }) => {
    if (e.newState === 'open') { if (!up.size) document.addEventListener('keydown', escape, true); up.add(dismiss); return; }
    up.delete(dismiss);
    if (!up.size) document.removeEventListener('keydown', escape, true);
    if (shown?.el === el) shown = null;
  });
  const mouse = (e: { pointerType: string }) => e.pointerType !== 'touch'; // a finger has no hover: it follows the link
  for (const node of [t, el]) {
    on(node, 'pointerenter', (e: { pointerType: string }) => { if (mouse(e)) { hover = true; sync(); } });
    on(node, 'pointerleave', (e: { pointerType: string }) => { if (mouse(e)) { hover = false; sync(); } });
    on(node, 'focusout', (e) => { const to = e.relatedTarget; focus = !!to && (to === t || el.contains(to)); sync(); });
  }
  on(t, 'focus', () => { if (!mute && t.matches(':focus-visible')) { focus = true; sync(); } });
  on(el, 'focusin', () => { focus = true; sync(); });
  // following the link is the answer: the card goes
  on(t, 'pointerdown', dismiss);
  on(t, 'click', dismiss);
  if (isOpen()) { up.add(dismiss); document.addEventListener('keydown', escape, true); }
}

export const hoverCard = {
  name: 'hover-card',
  selector: '.vx-hover-card',
  pad: 11,
  glowRadius: 2.2,
  glowStrength: halo(0.15),

  build(live, m) {
    const { el, W, H, vx } = live;
    if (!el.hasAttribute('data-vx-duty-plate')) return slabOnLight(live, m);
    // A shallow folded carrier holds the reading insert. The exposed lower rail
    // carries the on-call pilot and its legend, even when the legend wraps.
    const body = m.part('body');
    live.faceZ = 4;
    if (W < 8 || H < 6) return; // closed popovers have no measurable face
    const rail = Math.round(el.querySelector('.duty').offsetTop / vx);
    body.slab(1, 1, 0, W - 2, H - 2, 1, 'gasket', 2);
    body.slab(0, 0, 1, W, H, 2, 'steel', 2);
    body.slab(1, 1, 3, W - 2, H - 2, 1, 'gasket', 1);
    body.box(2, 2, 3, W - 4, Math.max(0, rail - 2), 1, live.look.readingPlate ?? 'chalk');
    // Two flat retaining clips fold over the top edge of the insert.
    for (const x of [5, W - 9]) body.box(x, 0, 3, 4, 2, 1, 'steel');
  },

  pose(live: { glowStrength: number; theme: string }) { live.glowStrength = halo(live.theme === 'day' ? 0.04 : 0.025); },

  bind(live: { state: { at: number | null; rowCenter: number }; invalidate: () => void; vx: number; rebuild: () => void } | null) {
    const on = listeners();
    wire(live.el, on, live);
    return on.done;
  },

  plain(el: Element, on) { wire(el, on, null); },
};
