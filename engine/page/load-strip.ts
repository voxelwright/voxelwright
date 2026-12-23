// The load strip (ref 43): the small hardware module that says how far a wait has gone. Two waits wear it: the realm's
// loader (loading.html, put together by sf/loading-page.mjs before any script runs) and the trip between the game and
// the Studio (app-shell.ts). The parts are the kit's own (kit/css/hardware-*.css); this is their layout on the module.
// It imports nothing, so the build can read it in Node.

export const STRIP_SEGMENTS = 24

/** How many of the bar's LEDs are lit at `percent`. (loading.html counts the same way.) */
export const stripLit = (percent: number): number => Math.round(STRIP_SEGMENTS * percent / 100)

/** The bar's LEDs with the first `lit` of them on. */
export const stripSegments = (lit = 0): string =>
  Array.from({ length: STRIP_SEGMENTS }, (_, i) => `<i${i < lit ? ' data-on' : ''}></i>`).join('')

/** The kit's parts the strip is made of, for a page that must carry them itself (kit/tools/css.mjs `hardwareCssFor`). */
export const STRIP_PARTS = ['vx-craft-module', 'vx-craft-display', 'vx-craft-meter', 'vx-craft-key', 'vx-craft-cap', 'vx-craft-legend', 'vx-craft-corner']

/** The LEDs run from the finish's own light at the start of the bar to its brighter end. */
const lamp = (i: number) => `color-mix(in oklab, var(--vx-load-end) ${Math.round(100 * i / (STRIP_SEGMENTS - 1))}%, var(--vx-load-led))`

// (The kit's sheets are scoped. A scoped rule beats a plain one of the same weight, so every rule here has two classes;
// and it never reaches the scope's own root, so the module is a child of the element that wears the finish.)
export const LOAD_STRIP_CSS = `
.vx-load {
  /* The finish's light. A warm one brightens to amber, as a hot lamp does; a cool one keeps its hue. */
  --vx-load-led: var(--vx-craft-led, #ff4726);
  --vx-load-ink: oklch(from var(--vx-load-led) .82 min(c, .15) calc(h + clamp(0, (120 - h) * 1000, max(0, 72 - h))));
  --vx-load-end: var(--vx-load-ink);
  box-sizing: border-box;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 6px 8px;
  padding: 10px 24px;
  background: #1b1e23;
  color: #f4f6fa;
  font: 600 11px/1 'JetBrains Mono', ui-monospace, Menlo, Consolas, monospace;
  letter-spacing: 0.03em;
}
[data-vx-enclosure$="-poly"] > .vx-load.vx-craft-module {
  background: var(--vx-craft-panel);
  border-color: var(--vx-craft-line);
  -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px);
}
[data-vx-lighting-mode="spectrum"] > .vx-load { --vx-load-end: #ec52f1; }
.vx-load .vx-load-row { grid-column: 1; display: flex; gap: 6px; min-inline-size: 0; }
.vx-load .vx-load-glass {
  --vx-lamp: var(--vx-load-ink); --vx-on: 0.5; --vx-spread: 3px;
  box-sizing: border-box;
  display: flex; align-items: center; gap: 8px;
  block-size: 25px; margin: 0; padding: 0 9px;
  color: var(--vx-load-ink); text-shadow: var(--vx-glow);
  font: inherit; font-variant-numeric: tabular-nums;
  text-transform: uppercase; white-space: nowrap;
}
.vx-load .vx-load-bar { --vx-lamp: var(--vx-load-led); flex: 1; min-inline-size: 0; box-sizing: border-box; block-size: 25px; padding: 4px; }
.vx-load .vx-load-bar > i { block-size: 100%; }
${Array.from({ length: STRIP_SEGMENTS }, (_, i) => `.vx-load .vx-load-bar > i:nth-child(${i + 1}) { --vx-lamp: ${lamp(i)}; }`).join('\n')}
.vx-load .vx-load-bar > i[data-on] { box-shadow: 0 0 5px color-mix(in srgb, var(--vx-lamp) 60%, transparent); }
.vx-load .vx-load-pct { min-inline-size: 5ch; justify-content: flex-end; font-size: 14px; }
.vx-load .vx-load-key { grid-area: 1 / 2 / 3 / 3; min-inline-size: 64px; }
.vx-load .vx-load-key:focus-visible { outline: 2px solid var(--vx-craft-ink, #f4f6fa); outline-offset: 2px; }
@media (prefers-reduced-transparency: reduce) {
  [data-vx-enclosure$="-poly"] > .vx-load.vx-craft-module { background: var(--vx-craft-panel), var(--vx-craft-chassis); -webkit-backdrop-filter: none; backdrop-filter: none; }
}
@media (forced-colors: active) { .vx-load .vx-load-glass { border: 1px solid CanvasText; } }
`
