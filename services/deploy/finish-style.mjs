// Layout and sample faces. The shared kit paints the active mat, enclosure and moving fittings.
export const studioStyle = `
* , *::before, *::after { box-sizing: border-box; }
body { margin: 0; background: #131416; color: #efece7; color-scheme: dark; font: 15px/1.45 var(--vx-font, system-ui, sans-serif); }
h1, h2, p { margin: 0; } a { color: inherit; } button, input, select { font: inherit; }
button { cursor: pointer; } :focus-visible { outline: 2px solid #78d8e9; outline-offset: 2px; }
small, .address, .dial, .scope-label, .fader { font: 500 .72rem/1.4 var(--vx-mono, ui-monospace, monospace); }
body { padding: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) env(safe-area-inset-bottom, 0px) env(safe-area-inset-left, 0px); }
.hub-mat { min-height: calc(100svh - env(safe-area-inset-top) - env(safe-area-inset-bottom)); display: grid; align-items: center; }
.hub .hub-deck { width: min(100%, 98rem); margin: auto; padding-inline: clamp(8px, 1.6vw, 27px); }
.hub-head, .hub-foot { display: flex; align-items: center; gap: clamp(12px, 2vw, 30px); padding: clamp(14px, 2vw, 28px); }
.hub-head { border-bottom: 1px solid #0009; }
.badge { flex: none; display: flex; align-items: center; gap: 10px; border-radius: 5px; padding: 8px 12px; box-shadow: inset 0 1px 3px #0009, 0 1px #fff3; }
.badge img { border-radius: 5px; } .badge h1 { font-size: 1rem; line-height: 1.25; }
.indicators { display: grid; flex: none; gap: 5px; margin-left: auto; font-size: .75rem; }
.indicators span::before { content: ''; display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: #324038; margin-right: 6px; box-shadow: 0 0 0 2px #0006; }
.indicators [data-on]::before { background: #53dd96; box-shadow: 0 0 6px #49d78bb3, 0 0 0 2px #101714; }
.dial { display: grid; justify-items: center; flex: none; white-space: nowrap; }
.bays { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); padding: clamp(14px, 2.5vw, 38px); gap: clamp(12px, 1.9vw, 30px); }
.bay, .rail { position: relative; border: 1px solid #08090a; border-radius: 9px; background: linear-gradient(142deg, #343539, #26272a 45%, #202124); color: #f0efeb; box-shadow: inset 0 1px #ffffff38, inset 0 -2px #111, 0 0 0 1px #ffffff1a, 0 4px 8px #0005; }
.screws { position: absolute; inset: 6px; pointer-events: none; --bolt: radial-gradient(circle, #0c0d0e 0 1px, #535355 1.5px, #19191b 3px, #aaa6 3.5px, transparent 4px); background: var(--bolt) left top, var(--bolt) right top, var(--bolt) left bottom, var(--bolt) right bottom; background-size: 8px 8px; background-repeat: no-repeat; }
.bay { min-width: 0; padding: clamp(16px, 1.6vw, 26px); display: flex; flex-direction: column; gap: 10px; }
.bay h2 { font-size: clamp(1.18rem, 2vw, 1.65rem); letter-spacing: -.035em; }
.bay-id { color: #ddc59a; } .bay p { color: #d2cfca; flex-grow: 1; }
.preview { --preview-ratio: 1.85; position: relative; isolation: isolate; width: 100%; aspect-ratio: var(--preview-ratio); overflow: hidden; border: 2px solid #101013; border-radius: 6px; background: radial-gradient(ellipse at top, #42474a, #16191a 75%); box-shadow: inset 0 2px 6px #000b, 0 1px #fff4; }
.podium-preview img { width: 100%; height: 100%; object-fit: cover; }
.audio-preview, .screen { background-color: #101a20; background-image: linear-gradient(#657d7a22 1px, transparent 1px), linear-gradient(90deg,#657d7a22 1px, transparent 1px); background-size: 24px 24px; }
.audio-preview { display: grid; align-content: center; padding: 8%; }
.audio-wave { width: 100%; height: 100%; min-height: 0; stroke: #71cfdd; stroke-width: 1.5; filter: drop-shadow(0 0 3px #51bbcf99); }
.meter { display: none; color: #abbfbc; }
.meter small { display: block; text-align: center; white-space: nowrap; }
/* The miniature can grow past the shared preview ratio when its controls need room. */
.finish-preview { display: grid; grid-template-columns: minmax(0, 1fr); place-items: center; aspect-ratio: auto; }
.finish-preview::before { content: ''; width: 100%; aspect-ratio: var(--preview-ratio); }
.finish-preview::before, .finish-preview > * { grid-area: 1 / 1; }
.mini { width: min(calc(100% - 16px), 20rem); margin-block: 8px; pointer-events: none; }
.mini .signal { font-size: .55rem; width: 100%; } .mini .signal-face { padding: 8px; gap: 5px; }
.mini .instrument { grid-template-columns: minmax(0,1fr) 25px; gap: 6px; }
.mini .wave { height: 27px; } .mini .scope-label, .mini .screws, .samples { display: none; }
.mini .dummy-dial { width: 24px; }
.mini .fader { font-size: .5rem; }
.mini .vx-craft-range { min-block-size: 16px; --vx-craft-thumb: 9px; --vx-craft-position: .46; }
.mini .vx-craft-track { block-size: 7px; }
.mini .vx-craft-key { min-block-size: 14px; padding-inline: 1px; font-size: .5rem; }
.mini .vx-craft-cap { padding: 3px 1px; } .mini .lamp-bank { gap: 3px; }
.address { width: fit-content; max-width: 100%; overflow-wrap: anywhere; color: #cfcfca; background: #fff1; border: 1px solid #fff2; border-radius: 5px; padding: 3px 6px; }
.open { display: flex; align-items: stretch; gap: 8px; margin-top: 9px; }
.open a { flex: 1; text-decoration: none; } .open .vx-craft-key, .rail .vx-craft-key, .signal button { min-height: 44px; }
.hub[data-vx-keycap-material="frosted-jade"] .open [data-vx-kind="main"] > .vx-craft-cap::before { content: none; }
.hub-foot { justify-content: space-between; border-top: 1px solid #0008; font-size: .85rem; }
.hub-foot a { text-underline-offset: 3px; }
.builder { max-width: 108rem; margin: auto; display: grid; grid-template-columns: minmax(0, 62fr) minmax(0, 38fr); grid-template-rows: auto 1fr; align-items: start; }
.intro, .stage { min-width: 0; margin: clamp(14px, 2vw, 36px); }
.intro { grid-column: 1; margin-bottom: 0; }
.back { display: inline-block; padding-block: 10px; font-weight: 650; font-size: .8rem; text-decoration: none; }
.intro small { margin-right: 16px; border-left: 1px solid #59595b; color: #b6b5b4; margin-left: 12px; padding-left: 12px; }
.intro h1 { font: 580 clamp(1.3rem, 2vw, 2rem)/1.2 system-ui; letter-spacing: -.035em; margin: 14px 0 2px; }
.intro p { color: #c7c6c2; }
.presets { display: flex; flex-wrap: nowrap; overflow-x: auto; scroll-snap-type: x proximity; scrollbar-width: thin; gap: 6px; padding: 7px 3px; margin-top: 12px; }
.presets button { flex: none; scroll-snap-align: start; padding: 6px 10px; border: 1px solid #49494d; color: #dededb; border-radius: 8px; background: linear-gradient(#353539,#242427); }
.presets button::before { content: ''; display: inline-block; width: .7em; height: .7em; border-radius: 50%; margin-right: 5px; background: var(--chip, #141518); box-shadow: inset 0 1px 2px #fff4; }
[data-preset="prism-poly"] { --chip: linear-gradient(130deg,#aca9fc,#5ad2bf); } [data-preset="atomic-purple"] { --chip: #a575d4; }
[data-preset="atomic-jade"] { --chip: #469c90; } [data-preset="bay-mist-horizon"] { --chip: #a3b5c4; } [data-preset="glossy-white-ceramic"] { --chip: #e7e4d7; } [data-preset="carbon-low-pro"] { --chip: #63656b; }
.presets [aria-pressed="true"], .swatch[aria-pressed="true"] .socket { outline: 2px solid #88cbd7; outline-offset: -1px; }
.stage { grid-column: 1; grid-row: 2; }
.stage-mat { display: grid; place-items: center; min-height: clamp(340px, 54vh, 650px); }
.signal { width: min(100%, 39rem); }
.signal-face { padding: clamp(14px, 2.2vw, 34px); display: grid; gap: clamp(10px, 1.5vw, 20px); }
.signal-head, .scope-label, .mat-head, .rail h2 { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
/* A diffuser behind the edge of each face carries the case light all the way around. */
.hub-deck > .vx-craft-plate, .signal-face { border-block-end: 2px solid var(--vx-craft-light); }
.signal-face { box-shadow: inset 0 1px var(--vx-craft-secondary), inset 0 -6px 12px -9px var(--vx-craft-light); }
.signal-head { padding-bottom: 6px; border-bottom: 1px solid #84848a55; }
.instrument { display: grid; grid-template-columns: minmax(0,1fr) auto; align-items: center; gap: 16px; }
.screen { padding: 8px; border: 2px solid #0e1012; border-radius: 5px; }
.scope-label { color: #e4be88; font-size: .65rem; }
.wave { display: block; width: 100%; height: clamp(45px, 6vw, 90px); fill: none; stroke-width: 1; }
.wave [data-traces] { stroke: var(--trace, #f5bd79); }
.fader { display: flex; align-items: center; gap: 8px; } .fader .vx-craft-range { flex: 1; }
.lamp-bank, .sockets { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; }
.lamp-bank button { min-height: clamp(46px, 6vw, 82px); }
[data-vx-keycap-material="sculpted-pbt"] .lamp-bank > :nth-child(1) { --vx-craft-cap: linear-gradient(#9b6233,#674020); }
[data-vx-keycap-material="sculpted-pbt"] .lamp-bank > :nth-child(2) { --vx-craft-cap: linear-gradient(#397483,#22505e); }
[data-vx-keycap-material="sculpted-pbt"] .lamp-bank > :nth-child(3) { --vx-craft-cap: linear-gradient(#836797,#5a416b); }
[data-vx-keycap-material="sculpted-pbt"] .lamp-bank > :nth-child(4) { --vx-craft-cap: linear-gradient(#b66442,#8a432e); }
.stage .hints { text-align: center; margin-top: 12px; }
.rail { grid-column: 2; grid-row: 1/3; margin: 12px 12px 12px 0; min-width: 0; overflow: clip; }
.rail section, .apply-bar { padding: clamp(8px, 1.25vh, 18px) clamp(10px, 1vw, 20px); border-bottom: 1px solid #111214; box-shadow: inset 0 -1px #fff1; }
.rail h2, .apply-bar label { font-weight: 650; font-size: .84rem; letter-spacing: .04em; }
.rail h2 output { font-size: .75rem; font-weight: 400; letter-spacing: normal; color: #d1cfca; }
.rail section > div:not(.mat-head) { margin-top: 10px; }
.swatch { display: grid; align-content: start; justify-items: stretch; gap: 6px; min-width: 0; min-height: 44px; padding: 3px 1px; border: 0; background: transparent; color: inherit; font-size: .73rem; }
.socket { display: block; padding: 5px; height: clamp(33px, 5.2vh, 55px); border-radius: 6px; background: #151517; box-shadow: inset 1px 2px 4px #000d, 0 1px #ffffff38; }
.socket i { display: block; height: 100%; border-radius: 4px; background: var(--sample, #555); box-shadow: inset 1px 1px 2px #ffffff50, inset -1px -3px 2px #0005, 0 1px 2px #000; }
[data-sample="walnut-bronze"] { --sample: var(--vx-craft-walnut); }
[data-sample="graphite-walnut"], [data-sample="sculpted-pbt"] { --sample: linear-gradient(145deg,#5c5c60,#333338 60%,#27272a); }
[data-sample="forged-carbon"] { --sample: repeating-conic-gradient(#505154 0 25%,#292a2e 0 50%) 0 0/6px 5px; }
[data-sample="glazed-ceramic"] { --sample: linear-gradient(145deg,#fffff7,#e1ded3 56%,#f4f1e8 57%,#d1cec7); }
[data-sample="jade-poly"] { --resin:#38998a; } [data-sample="purple-poly"] { --resin:#926aae; } [data-sample="smoke-poly"] { --resin:#727e87; }
[data-sample$="-poly"] { --sample: radial-gradient(circle at 16% 50%,#1117 1px,#fff3 3px,transparent 4px), repeating-linear-gradient(90deg,#fff2 0 1px,transparent 1px 19px),linear-gradient(150deg,var(--resin),#23232d); }
[data-sample="clear-poly"] { --resin:#b6c1ca; } [data-sample="ridgeline-pbt"] { --sample: linear-gradient(155deg,#f4e4bb 47%,#967451 49%,#e1ceaa 51%); }
[data-sample="frosted-purple"] { --sample: linear-gradient(140deg,#84bcba,#b9b1d9 50%,#8465a4); }
.mode-bank, .lenses, .mats { display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: 4px; }
.lenses, .mats { grid-template-columns: repeat(7, minmax(0, 1fr)); }
.empty.socket { margin: 3px 1px; }
.lenses .swatch, .mats .swatch { font-size: .68rem; }
@media (min-width: 761px) and (max-width: 1100px), (max-width: 440px) {
  .mats, .lenses { grid-template-columns: repeat(4,minmax(0,1fr)); }
}
@media (min-width: 761px) {
  .stage { position: sticky; top: 12px; }
  .signal { width: min(74%, 75svh, 42rem); }
  .signal-face { gap: clamp(6px, 1.25vh, 14px); padding: clamp(14px, 2.2vh, 26px); }
  .signal .wave { height: clamp(40px, 6vh, 90px); }
  .stage-mat { min-height: clamp(340px, 67svh, 720px); }
  .rail .apply-bar { gap: 5px; }
}
@media (min-width: 1200px) {
  .builder { grid-template-columns: minmax(0, 1fr) clamp(424px, 30.5%, 510px); }
  .intro, .stage { margin-inline: 2vw; }
  .stage { margin-top: 0; }
  .stage-mat { position: relative; min-height: clamp(420px, 70svh, 790px); border-radius: 24px; }
  .stage .signal { width: min(39vw, 76svh, 44rem); }
  .signal-face { padding: clamp(20px, 2.65vh, 30px); gap: clamp(12px, 1.6vh, 19px); }
  .signal-face .wave { height: clamp(48px, 7vh, 100px); }
  .stage .hints { position: absolute; bottom: 12px; inset-inline: 0; margin: 0; }
  .rail .apply-bar { flex-wrap: wrap; }
  .rail .apply-bar label { flex: 1 1 37%; }
  .rail .apply-bar .vx-craft-key { flex-basis: 100%; }
  .rail .apply-bar select { min-width: 0; }
  .rail .swatch { font-size: .71rem; }
  .rail :is(.mats, .lenses) .swatch { font-size: .63rem; }
}
.swatch > span:last-child { overflow-wrap: anywhere; }
.lenses .socket { width: 32px; height: 32px; padding: 4px; border-radius: 50%; margin-inline: auto; }
.lenses .socket i { border-radius: 50%; background: radial-gradient(circle at 34% 28%,white,transparent 26%), var(--lens); }
.lenses [data-sample="#EC75BB"] { --lens: conic-gradient(#fa8b8b,#f4db7c,#83e7af,#7dcdeb,#c394e2,#fa8b8b) !important; }
.brightness { display: flex; align-items: center; gap: 9px; min-height: 44px; font-size: .8rem; }
.brightness input { flex: 1; min-width: 0; accent-color: #bcc1c5; } .brightness output { min-width: 4ch; }
.mat-head h2 { flex-wrap: wrap; } [data-read-mat] { text-transform: capitalize; }
.mat-head label { font-size: .8rem; min-height: 44px; }
.mats .swatch:disabled { opacity: .5; cursor: default; }
.mats i { --sample: repeating-linear-gradient(20deg,#fff2 0 1px,transparent 1px 3px),repeating-linear-gradient(105deg,#0002 0 1px,transparent 1px 3px),var(--cloth,#454449); }
[data-sample="sf-topo"] { --cloth: repeating-radial-gradient(ellipse at top left,#222b2c 0 4px,#72777a 5px,#222b2c 6px); }
[data-sample="oatmeal"] { --cloth: #b9a687; } [data-sample="dove-felt"] { --cloth: #b2aea5; } [data-sample="plum"] { --cloth: #613c56; } [data-sample="slate-navy"] { --cloth: #394962; }
[data-sample="forest-weave"] { --cloth: #1f2925; }
.apply-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.apply-bar label { display: grid; gap: 4px; }
.apply-bar select { min-block-size: 44px; max-width: 100%; padding-inline: 6px; background: #242528; color: inherit; }
.apply-bar .vx-craft-key { flex: 1; } .apply-bar output:not(:empty) { width: 100%; font-size: .8rem; }
.audition { display: grid; place-items: center; width: 44px; height: 44px; border: 1px solid #151519; border-radius: 6px; background: #303135; }
.audition i { display: grid; place-items: center; width: 24px; height: 24px; border: 4px outset #d5c8af; background: #8f5941; color:#38251b; }
.audition i::before { content: '+'; font: bold 18px/1 monospace; }
.hints, .open kbd.vx-craft-kbd { display: none; }
@media (hover: hover) and (pointer: fine) {
  .hints { display: block; } .open kbd.vx-craft-kbd { display: grid; place-items: center; padding: 0 12px; }
}
@media (max-width: 760px) {
  .hub .hub-mat { padding: 8px; }
  .hub-head { flex-wrap: wrap; gap: 8px; } .hub-head > p { order: 4; width: 100%; font-size: .87rem; }
  .badge { padding: 4px; gap: 5px; } .badge img { width: 24px; height: 24px; } .badge h1 { font-size: .8rem; }
  .indicators { font-size: .66rem; } .dial { font-size: .63rem; }
  .bays { grid-template-columns: minmax(0, 1fr); gap: 12px; padding: 10px; }
  .bay { display: grid; grid-template-columns: 1fr auto; padding: 15px; gap: 6px 3px; }
  .bay h2 { grid-column: 1; grid-row: 1; font-size: 1rem; } .bay-id { grid-column: 2; grid-row: 1; align-self: center; font-size: .61rem; }
  .bay > :is(.preview,p,.address,.open) { grid-column: 1/-1; } .preview { --preview-ratio: 3.25; } .open { margin-top: 2px; }
  .podium-preview img { object-fit: contain; } .bay p { font-size: .85rem; }
  .audio-preview { grid-template-columns: minmax(0, 1fr) 38%; align-items: center; gap: 6%; padding: 6%; } .meter { display: block; } .meter .vx-craft-vu { padding: 2px; } .meter .vx-craft-vu-row { grid-template-columns: repeat(13,minmax(0,1fr)); gap: 2px; } .meter small { font-size: .58rem; }
  .mini { display: none; } .samples { display: grid; width: 100%; padding: 8px; grid-template-columns: repeat(4,minmax(0,1fr)); text-align: center; gap: 3px; color: #dededf; font-size: .61rem; }
  .builder { display: block; } .intro { margin: 8px 12px; } .intro h1 { margin-top: 4px; } .intro p { font-size: .8rem; } .presets { margin-top: 2px; padding-block: 3px; }
  .stage { position: sticky; top: 0; z-index: 2; margin: 8px 0; padding: 4px 8px; background: #131416; }
  .stage-mat { min-height: 0; padding: 12px; } .signal { max-width: 28rem; }
  .signal-face { padding: 10px; gap: 4px; } .signal-head { font-size: .78rem; padding: 0; }
  .signal .instrument { gap: 7px; } .signal .wave { height: 30px; } .signal .fader { min-height: 32px; }
  .stage .hints { margin: 3px 0; } .rail { margin: 8px; } .rail section, .apply-bar { padding: 14px; }
  .presets button { min-height: 44px; }
  .rail button, .rail input, .rail select { scroll-margin-top: 275px; }
}
@media (max-height: 520px), (orientation: landscape) and (max-width: 760px) {
  .stage { position: static; } .stage-mat { min-height: 0; } .rail button, .rail input, .rail select { scroll-margin-top: 0; }
}
`
