// Layout only. The shared kit (engine/kit/css/hardware-*.css) draws the case, the mat and every fitting.
// Its rules are scoped, and a scoped rule wins a tie, so a size set here on a kit part names the place it is in.
export const studioStyle = `
* , *::before, *::after { box-sizing: border-box; }
/* the case is the ground: pale on ceramic, dark on the rest */
body { margin: 0; background: var(--vx-craft-wash) no-repeat, var(--vx-craft-chassis); color: var(--vx-craft-ink); color-scheme: dark; font: 15px/1.45 var(--vx-font, system-ui, sans-serif); }
body[data-vx-enclosure="glazed-ceramic"] { color-scheme: light; }
h1, h2, p { margin: 0; } a { color: inherit; } button, input, select { font: inherit; }
button { cursor: pointer; } :focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
body { padding: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) env(safe-area-inset-bottom, 0px) env(safe-area-inset-left, 0px); }
.audio-wave { width: 100%; height: 100%; min-height: 0; stroke: #71cfdd; stroke-width: 1.5; filter: drop-shadow(0 0 3px #51bbcf99); }
.builder { max-width: 108rem; margin: auto; display: grid; grid-template-columns: minmax(0, 62fr) minmax(0, 38fr); grid-template-rows: auto 1fr; align-items: start; }
.intro, .stage { min-width: 0; margin: clamp(14px, 2vw, 36px); }
.intro { grid-column: 1; margin-bottom: 0; }
.intro > a { color: var(--vx-craft-ink); font-size: .8rem; }
.back { display: inline-block; padding-block: 10px; font-weight: 650; text-decoration: none; }
.intro small { margin-inline: 12px 16px; padding-left: 12px; border-left: 1px solid var(--vx-craft-line); color: var(--vx-craft-dim); font: 500 .72rem/1.4 var(--vx-mono, ui-monospace, monospace); }
.intro h1 { font: 600 clamp(1.3rem, 2vw, 2rem)/1.2 var(--vx-font, system-ui); letter-spacing: -.035em; margin: 14px 0 2px; }
.intro p { color: var(--vx-craft-quiet); }
.intro .presets { display: flex; flex-wrap: nowrap; overflow-x: auto; scroll-snap-type: x proximity; scrollbar-width: none; width: fit-content; max-width: 100%; margin-top: 14px; }
.intro .presets > button { display: inline-flex; align-items: center; gap: 7px; flex: none; scroll-snap-align: start; padding-inline: 11px 12px; }
.presets i { flex: none; width: 11px; height: 11px; border-radius: 50%; }
.stage { grid-column: 1; grid-row: 2; }
.stage-mat { display: grid; place-items: center; min-height: clamp(340px, 54vh, 650px); }
.signal { width: min(100%, 39rem); }
.signal-face { padding: clamp(14px, 2.2vw, 34px); display: grid; gap: clamp(10px, 1.5vw, 20px); }
.signal-head, .scope-label, .mat-head, .rail h2 { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.signal-head { padding-bottom: 10px; border-bottom: 1px solid var(--vx-craft-line); }
.signal-head strong { font: 600 .9375rem/1.3 var(--vx-mono, ui-monospace, monospace); letter-spacing: .02em; }
.signal-head > .vx-craft-key { min-width: 136px; min-height: 50px; }
.instrument { display: grid; grid-template-columns: minmax(0,1fr) auto; align-items: center; gap: 16px; }
.instrument .screen { padding: 8px 11px; }
.scope-label { color: var(--trace, #f5bd79); font: 500 .6875rem/1.4 var(--vx-mono, ui-monospace, monospace); }
.wave { display: block; width: 100%; height: clamp(45px, 6vw, 90px); fill: none; stroke-width: 1; }
.wave [data-traces] { stroke: var(--trace, #f5bd79); }
.dial { display: grid; justify-items: center; flex: none; white-space: nowrap; }
.dial-row { display: flex; align-items: center; gap: 4px; }
.dial output { display: inline-block; min-width: 4ch; text-align: end; }
.dial-row kbd { display: none; color: var(--vx-craft-dim); font: 500 .6875rem/1 var(--vx-mono, ui-monospace, monospace); }
@media (hover: hover) and (pointer: fine) {
  .dial-row kbd { display: block; }
}
.fader { display: flex; align-items: center; gap: 14px; } .fader .vx-craft-range { flex: 1; }
.lamp-bank, .sockets { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px 8px; }
.lamp-bank > .vx-craft-key { --vx-craft-facet: 8px; min-height: clamp(56px, 6vw, 82px); font-size: .875rem; }
.stage .signal button { min-height: 44px; }
.rail { grid-column: 2; grid-row: 1/3; margin: 12px 12px 12px 0; padding-top: 8px; min-width: 0; }
.rail section, .rail .apply-bar { padding: clamp(10px, 1.4vh, 18px) clamp(16px, 1.3vw, 22px); }
.rail section + * { border-top: 1px solid var(--vx-craft-line); }
.rail h2 { font-weight: 650; font-size: .8125rem; letter-spacing: .05em; }
.rail h2 output { font-size: .75rem; font-weight: 400; letter-spacing: normal; color: var(--vx-craft-quiet); }
.rail section > div:not(.mat-head) { margin-top: 11px; }
.rail .mode-bank, .lenses, .mats { display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: 3px; }
.rail .mode-bank > button { min-height: 38px; }
.lenses, .mats { grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 8px 6px; }
.rail .vx-craft-swatch-bore { block-size: clamp(42px, 5.4vh, 54px); }
@media (min-width: 761px) and (max-width: 1100px), (max-width: 440px) {
  .mats, .lenses { grid-template-columns: repeat(4,minmax(0,1fr)); }
}
@media (min-width: 761px) {
  .stage { position: sticky; top: 12px; }
  .signal { width: min(74%, 75svh, 42rem); }
  .signal-face { gap: clamp(6px, 1.25vh, 14px); padding: clamp(14px, 2.2vh, 26px); }
  .signal .wave { height: clamp(40px, 6vh, 90px); }
  .stage-mat { min-height: clamp(340px, 67svh, 720px); }
}
@media (min-width: 1200px) {
  .builder { grid-template-columns: minmax(0, 1fr) clamp(424px, 30.5%, 510px); }
  .intro, .stage { margin-inline: 2vw; }
  .stage { margin-top: 16px; }
  .stage .stage-mat { min-height: clamp(420px, 70svh, 790px); border-radius: 24px; }
  .stage .signal { width: min(39vw, 76svh, 44rem); }
  .signal-face { padding: clamp(20px, 2.65vh, 30px); gap: clamp(12px, 1.6vh, 19px); }
  .signal-face .wave { height: clamp(48px, 7vh, 100px); }
  .rail :is(.mats, .lenses) .vx-craft-swatch { font-size: .64rem; }
}
.vx-craft-swatch > span:last-child { overflow-wrap: anywhere; }
.brightness { display: flex; align-items: center; gap: 14px; min-height: 44px; margin-top: 8px; }
.brightness .vx-craft-range { flex: 1; } .brightness output { min-width: 4ch; text-align: end; color: var(--vx-craft-quiet); font-size: .8rem; }
.mat-head h2 { flex-wrap: wrap; } [data-read-mat] { text-transform: capitalize; }
.mat-head label { color: var(--vx-craft-quiet); font-size: .8rem; min-height: 44px; }
.rail .apply-bar { padding-bottom: 26px; }
.apply-bar { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto; align-items: end; gap: 10px; }
.apply-bar label { display: grid; gap: 5px; min-width: 0; }
.picker { position: relative; display: grid; }
.picker::after { content: ''; position: absolute; inset: calc(50% - 5px) 14px auto auto; width: 6px; height: 6px; border: solid var(--vx-craft-quiet); border-width: 0 1.5px 1.5px 0; rotate: 45deg; pointer-events: none; }
.apply-bar select { appearance: none; min-width: 0; min-block-size: 44px; padding-inline: 12px 28px; font-size: .8125rem; text-overflow: ellipsis; }
.apply-bar option { color: CanvasText; background: Canvas; }
.apply-bar > .audition { width: 48px; min-height: 44px; }
.audition svg { display: block; width: 14px; fill: currentColor; }
.apply-bar > #apply { --vx-craft-facet: 7px; grid-column: 1 / -1; min-height: 54px; font-size: .9rem; }
.apply-bar output { grid-column: 1 / -1; font-size: .8rem; } .apply-bar output:empty { display: none; }
@media (max-width: 760px) {
  .builder { display: block; } .intro { margin: 8px 12px; } .intro h1 { margin-top: 4px; } .intro p { font-size: .8rem; } .intro .presets { margin-top: 8px; }
  .stage { position: sticky; top: 0; z-index: 2; margin: 8px 0; padding: 4px 8px; background: var(--vx-craft-chassis); }
  .stage-mat { min-height: 0; padding: 12px; } .signal { max-width: 28rem; }
  .signal-face { padding: 10px; gap: 6px; } .signal-head { padding-bottom: 6px; } .signal-head strong { font-size: .78rem; }
  .signal-head > .vx-craft-key { min-width: 108px; min-height: 44px; }
  .signal .instrument { gap: 7px; } .signal .wave { height: 30px; } .signal .fader .vx-craft-range { min-height: 36px; }
  .lamp-bank { gap: 6px; } .lamp-bank > .vx-craft-key { --vx-craft-facet: 5px; min-height: 48px; font-size: .8rem; }
  .rail { margin: 8px; }
  .intro .presets > button { min-height: 44px; }
  .apply-bar select { font-size: 1rem; }
  .rail button, .rail input, .rail select { scroll-margin-top: 290px; }
}
@media (max-height: 520px), (orientation: landscape) and (max-width: 760px) {
  .stage { position: static; } .stage-mat { min-height: 0; } .rail button, .rail input, .rail select { scroll-margin-top: 0; }
}
`
