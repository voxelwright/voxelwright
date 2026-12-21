// voxels.world/studio: the hub and the latest podium build,
// each the engine's page from its own commit with that commit's car bake (engine/podium/build.mjs).
//
//   node deploy/studio.mjs publish --cars <release>/cars | --car <baked car json> [--allow-dirty] [--allow-unpushed] [--replace] [--no-deploy] [--dry-run]
//   node deploy/studio.mjs assemble [--out deploy/dist-studio] [--cache <dir>] [--local <builds> | --release <tag> --sha256 <digest>] [--no-waveforms]
//
// The car is baked on the machine that has its sources (the workbench, ~/.village), never in CI, so a build is
// published from there: `publish` builds this checkout's podium with the car beside it, packs it, and uploads it as the
// GitHub prerelease `studio-<12 hex>` (never Latest, so the realm's releases keep that), then asks the `studio`
// workflow to deploy. Assembly mounts the showroom, Audio Studio and Finish & Fittings in one asset tree.
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { carsFrom, copyRadioIcons } from '../../engine/podium/build.mjs'
import { finishHtml } from './finish-page.mjs'
import { UI_KIT_PATH, uiKitHtml } from './ui-kit-page.mjs'
import { paintBayCss, paintPickerCss } from '../../engine/page/paint.ts'
import { studioStyle } from './finish-style.mjs'
import { scopePaths, studioShortcut } from './finish-controls.mjs'
import { assembleAudio } from './assemble-audio.mjs'
import { AUDIO_PREFIX, STUDIO_PREFIX } from './public-routes.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repo = dirname(dirname(here))
const podiumPreview = 'adler-v8-gt.webp'
const hubPath = `${STUDIO_PREFIX}/hub`
const sfMapPath = '/bay/map.bin?featured=1&police=1'

const finishes = [
  ['walnut-bronze', 'Walnut'], ['purple-poly', 'Atomic Purple'], ['glazed-ceramic', 'Ceramic'], ['forged-carbon', 'Carbon'],
]
const hubKey = (href, shortcut, label, touchLabel = label) => `<a class="vws-key" data-vx-hw="keycap" data-shortcut="${shortcut}" href="${href}" aria-keyshortcuts="${shortcut.toUpperCase()}"${shortcut === 'p' ? ' data-vx-kind="main"' : ''}>
  <kbd aria-hidden="true">${shortcut.toUpperCase()}</kbd><span class="vx-label"><span>${label}</span>${touchLabel === label ? '' : `<span>${touchLabel}</span>`}</span></a>`

function audioPreview() {
  // Separate phosphor bars, with a quiet interval either side of the centre.
  const bars = Array.from({ length: 97 }, (_, x) => {
    const swell = (at, width) => Math.exp(-(((x - at) / width) ** 2))
    const envelope = 1 + 20 * swell(8, 3) + 31 * swell(17, 3) + 38 * swell(28, 3) +
      17 * swell(38, 3) + 32 * swell(56, 4) + 19 * swell(66, 3) + 14 * swell(78, 4) + 10 * swell(86, 4)
    const height = envelope * (.35 + .65 * Math.abs(Math.cos(x * 1.37)))
    return `M${1 + x * 3} ${(40 - height).toFixed(1)}v${(height * 2).toFixed(1)}`
  }).join('')
  return `<svg class="audio-wave" viewBox="0 0 290 80" preserveAspectRatio="none" aria-hidden="true"><path d="${bars}"/></svg>
    <div class="vws-scale" aria-hidden="true"><span>−24</span><span>−21</span><span>−18</span><span>−15</span><span>−12</span><span>−9</span><span>−6</span><span>−3</span><span>0 dB</span></div>`
}

function finishPreview() {
  const traces = scopePaths(1, 46, 0).map(d => `<path d="${d}"/>`).join('')
  const samples = finishes.map(([id, label]) => `<div><span class="socket"><i data-sample="${id}"></i></span><span>${label}</span></div>`).join('')
  return `<div class="vws-signal" data-vx-surface="software" aria-hidden="true"><strong>Signal Desk · SD-01</strong><div class="vws-instrument">
    <svg class="vx-craft-display" viewBox="0 9 300 49" preserveAspectRatio="none">${traces}</svg><span class="vws-mini-dial"></span></div>
    <span class="vws-mini-track"></span>
    <div class="vws-samples">${samples}</div></div>`
}

export function landingHtml(kitCss) {
  const pushbutton = (id, label) => `<button class="vws-toggle" type="button" data-${id} aria-pressed="false" disabled>
    <span class="vws-lens" aria-hidden="true"></span>${label}</button>`
  const bay = (id, title, copy, shortCopy, preview, actions) => `<article class="vws-bay vws-${id}"><i class="screws" aria-hidden="true"></i>
    <div class="vws-window">${preview}</div><div class="vws-bay-copy"><h2>${title}</h2><p>${copy}</p><p>${shortCopy}</p></div>
    <div class="vws-cavity">${actions}</div></article>`
  const escape = value => String(value).replace(/[&<>"]/g, char => `&#${char.charCodeAt(0)};`)
  return `<!doctype html><html lang="en" data-theme="dark" data-vx-plain><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Studio · voxels.world</title><link rel="icon" href="${STUDIO_PREFIX}/icons/icon-192.png">
<link rel="stylesheet" data-studio-style href="${escape(kitCss)}"><link rel="stylesheet" data-studio-style href="${STUDIO_PREFIX}/hardware.css">
<link rel="stylesheet" data-studio-style href="${hubPath}/deck.css">
<meta name="studio-entry" data-studio-entry content="${hubPath}/deck.js"><script type="module" src="${STUDIO_PREFIX}/navigation.js"></script>
</head><body class="vws" data-studio-page="hub" data-vx-surface="hardware" data-vx-look="lit"><div class="vws-mat vx-craft-mat"><div class="vws-deck"><div class="vws-face vx-craft-plate" data-vx-flush>
  <header class="vws-head"><div class="vws-brand"><span class="vws-oled"><img src="./icons/icon-192.png" width="34" height="34" alt=""></span><h1>Studio</h1></div>
  <div class="vws-controls">${pushbutton('gpu', 'WebGPU')}${pushbutton('audio', 'Audio')}
    <label class="vws-dial"><span class="vx-craft-range vx-craft-dial">
      <input type="range" min="0" max="100" value="80" data-light aria-label="Light brightness">
      <span class="vx-craft-dial-face"></span><span class="vx-craft-dial-well"><span class="vx-craft-knob"></span></span>
    </span>Light</label></div></header>
  <main class="vws-content">
    <section class="vws-hero" aria-label="San Francisco"><i class="screws" aria-hidden="true"></i>
      <div class="vws-map" data-map aria-label="San Francisco map" role="region" aria-describedby="vws-map-help">
        <span id="vws-map-help" class="vws-visually-hidden">Use arrow keys to pan, plus or minus to zoom, and Home to recenter.</span>
        <canvas data-map-lite aria-hidden="true"></canvas><canvas data-map-gpu aria-hidden="true" hidden></canvas>
        <i class="vws-beacon" data-beacon aria-hidden="true" hidden></i><span class="vws-coordinates" data-coordinates hidden></span>
        <span class="vws-map-status" role="status" data-map-status></span>
      </div>
      <div class="vws-hero-controls"><div class="vws-world"><img src="./hub/wordmark.png" alt="voxels.world">
        <p>Open world sandbox in San Francisco with cars, guns, and fully destructible environment</p></div>
        <div class="vws-cavity">${hubKey('/', 'p', 'Start')}</div></div>
    </section>
    <div class="vws-bays">
      ${bay('podium', 'Car Podium', 'Explore the latest cars on a lit stage. Pick a model, turn around it, repaint it, or change the lights.', 'Inspect, repaint &amp; light cars.',
        `<img src="./${podiumPreview}" width="600" height="273" alt="Red Adler V8 GT under studio lights">`, hubKey(`${STUDIO_PREFIX}/podium`, '1', 'Open the podium', 'Open podium'))}
      ${bay('audio', 'Audio Studio', 'Every sound, song and radio station in the game: browse them, read how each was made, and play them.', 'Browse &amp; audition sounds.',
        audioPreview(), hubKey(AUDIO_PREFIX, '2', 'Open the audio studio', 'Open audio'))}
      ${bay('finish', 'Finish &amp; Fittings', 'Customize enclosures, keycaps, case lighting, and desk mats. Every studio and menu follows your build.', 'Customize enclosures, keycaps, lighting &amp; mats.',
        finishPreview(), hubKey(`${STUDIO_PREFIX}/finish`, '3', 'Customize hardware') + hubKey(`${STUDIO_PREFIX}/ui-kit`, '4', 'UI Kit'))}
    </div>
  </main><div class="vws-bezel"><span>VWS-01</span></div>
</div></div></div></body></html>`
}

export const hubStyle = `
.vws { --vws-vermilion: #ff4726; --vws-gutter: clamp(12px, 2.1vw, 33px); }
.vws .vws-mat {
  display: grid; align-items: center; padding: clamp(12px, 3.4vh, 48px) clamp(14px, 5vw, 98px); border-radius: 0;
  min-height: calc(100svh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px));
  position: relative; outline: none;
}
.vws-mat::before {
  content: ""; position: absolute; inset: 1.4svh; border: 2px dashed var(--vx-craft-stitch);
  border-radius: min(2vw, 27px); filter: drop-shadow(0 1px 1px #000); pointer-events: none;
}
.vws[data-vx-enclosure="graphite-walnut"] .vws-deck, .vws [data-vx-enclosure="graphite-walnut"].vws-deck {
  --vx-craft-case: repeating-radial-gradient(ellipse 34px 680px at 0 64%, #451b0c33, #f9a77935 4%, #642f1e1a 7% 13%),
    repeating-radial-gradient(ellipse 28px 1160px at 100% 35%,#22090447,#c7774720 3%,transparent 8% 15%),
    linear-gradient(#d6a682, #8c5133 5%, #804028 48%, #925130 79%, #552916);
}
.vws-deck {
  width: min(100%, 108rem); margin-inline: auto; min-width: 0; padding-inline: clamp(9px, 2vw, 30px);
  border-radius: 9px; background: linear-gradient(90deg,#1b100dbb,transparent 1.5% 98.5%,#170c09bd), var(--vx-craft-case);
  box-shadow: inset 0 2px 2px #ffe4ca7a, inset 0 -3px 4px #090503a6, 0 8px 21px #000a;
}
.vws .vws-face {
  border-radius: 3px; border: 1px solid #000b; border-block-end: 2px solid #0009;
  background: var(--vx-craft-plate, linear-gradient(#333337,#18191b));
  box-shadow: inset 0 1px var(--vx-craft-bevel), inset 0 -5px 10px -6px #0009, 0 2px 4px #000a;
}
.vws-face[data-vx-gpu] :is(.vws-cavity, .vws-bay) { background: transparent; }
.vws-face[data-vx-gpu] .vws-bay { box-shadow: inset 0 1px #ffffff25, 0 1px #000a; }
.vws-face[data-vx-gpu] .vws-key:active > * { transform: translateY(2px); }
.vws-head, .vws-brand, .vws-controls { display: flex; align-items: center; }
.vws-head { justify-content: space-between; gap: 8px; padding: 7px var(--vws-gutter); border-bottom: 1px solid #000b; box-shadow: 0 1px var(--vx-craft-bevel); }
.vws-brand { gap: clamp(6px, 1vw, 15px); }
.vws-brand h1 { font: 600 clamp(1.12rem, 1.9vw, 2rem)/1.1 system-ui, sans-serif; }
.vws-oled {
  display: grid; place-items: center; width: clamp(35px, 4.2vw, 58px); aspect-ratio: 1; border-radius: 8px;
  background: radial-gradient(ellipse at 50% 66%, #1b272a, #080a0a 75%); box-shadow: inset 0 2px 4px #000, 0 1px var(--vx-craft-bevel);
}
.vws-oled img { width: 70%; height: auto; display: block; }
.vws-controls { gap: clamp(2px, 1.1vw, 18px); }
.vws-toggle, .vws-dial {
  display: grid; justify-items: center; gap: 1px; min-width: 44px; padding: 0;
  border: 0; background: none; color: inherit; font: 500 clamp(.64rem, 1.13vw, .9rem)/1.25 system-ui, sans-serif;
}
.vws-toggle:disabled { cursor: default; }
.vws-lens {
  display: grid; place-items: center; width: clamp(38px, 3.7vw, 50px); aspect-ratio: 1; border-radius: 50%;
  background: radial-gradient(circle, #18241e 51%, #0c1010 54% 65%, #48514b 68%, #151718 73%);
  box-shadow: inset 0 2px 4px #000a, 0 1px var(--vx-craft-bevel);
}
.vws-lens::before {
  content: ''; width: 61%; aspect-ratio: 1; border-radius: inherit;
  background: radial-gradient(circle at 42% 35%, #53615b, #313b35 55%, #171e1a 78%);
  box-shadow: inset 0 1px 2px #fff4, 0 1px 3px #000; transition: transform 120ms ease-out;
}
.vws-toggle[aria-pressed="true"] .vws-lens::before {
  background: radial-gradient(circle at 45% 42%, #e0fff2 15%, #a7e3c9 56%, #4c9b7d 80%);
  box-shadow: inset 0 1px 4px #fff9, 0 0 12px 2px #57db9d70;
}
.vws-toggle:active:not(:disabled) .vws-lens::before { transform: scale(.86); }
.vws .vws-dial .vx-craft-range { min-block-size: 44px; min-inline-size: 44px; }
.vws .vws-dial .vx-craft-dial-face { inline-size: clamp(40px, 4.05vw, 52px); }
.vws .vws-dial .vx-craft-dial-well { inline-size: clamp(34px, 3.3vw, 42px); }
.vws .vws-dial .vx-craft-knob { inline-size: clamp(26px, 2.67vw, 34px); --vx-craft-metal: linear-gradient(116deg,#6b4d2a,#efd198 34%,#ad864a 56%,#594022); }
.vws-content { display: grid; gap: clamp(10px, 1.4vw, 22px); padding: clamp(10px, 1.5vw, 24px) var(--vws-gutter) 0; }
.vws-hero { position: relative; min-width: 0; }
.vws-hero .screws { display: none; }
.vws-map, .vws-window {
  position: relative; isolation: isolate; min-width: 0; overflow: hidden; border: 2px solid #090c0e; border-radius: 8px;
  background: #10191e; box-shadow: inset 0 1px 5px #000c, 0 1px #ffffff36;
}
.vws-map {
  height: clamp(190px, 16vw, 308px); cursor: grab; touch-action: pan-y;
  background: repeating-linear-gradient(90deg,#638d9a54 0 1px,transparent 1px var(--vws-grid, 32px)), repeating-linear-gradient(#638d9a54 0 1px,transparent 1px var(--vws-grid, 32px)), #0c171d;
}
.vws-map:active { cursor: grabbing; }
.vws-map canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
.vws-map::after, .vws-window::after {
  content: ''; position: absolute; inset: 0; z-index: 1; pointer-events: none;
  background: linear-gradient(160deg,#d7edff1b, #a8cbe205 31%, transparent 31.2%); box-shadow: inset 0 0 0 1px #afc3c34d, inset 0 0 18px #0008;
}
.vws-map::after { background: linear-gradient(160deg,#cadaec20, #a8cbe210 33%, transparent 33.2%), linear-gradient(transparent 58%,#0a111978),
  repeating-linear-gradient(90deg,#70959f55 0 1px,transparent 1px var(--vws-grid, 32px)), repeating-linear-gradient(#70959f55 0 1px,transparent 1px var(--vws-grid, 32px)); }
.vws-beacon, .vws-coordinates { position: absolute; pointer-events: none; z-index: 2; }
.vws-beacon { width: 10px; height: 10px; border-radius: 50%; translate: -50% -50%; background: #ffba8a; box-shadow: 0 0 0 2px var(--vws-vermilion), 0 0 12px 5px #ff472690; }
.vws-beacon::before { content: ''; position: absolute; inset: -5px; border: 1px solid #ff7456; border-radius: 50%; animation: vws-pulse 2.3s ease-out infinite; }
@keyframes vws-pulse { 0% { scale: .8; opacity: .95; } 75%, 100% { scale: 2.65; opacity: 0; } }
.vws-coordinates { translate: 0 -50%; max-width: calc(100% - 12px); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; border-radius: 2px;
  padding: 2px 4px; background: #0c1920b3; color: #ff9167; font: 540 clamp(.55rem, .85vw, .75rem)/1.3 ui-monospace, monospace; text-transform: uppercase; }
.vws-coordinates[data-left] { translate: -100% -50%; }
.vws-map-status:not(:empty) { position: absolute; inset: 10% 10% auto; text-align: center; color: #dfebef; }
.vws-hero-controls { position: absolute; inset: auto 0 0; z-index: 3; pointer-events: none; display: grid; align-items: end;
  grid-template-columns: minmax(0, 1fr) minmax(140px, 15%); gap: 12px; padding: 13px 16px; }
.vws-hero-controls .vws-cavity { pointer-events: auto; position: relative; isolation: isolate; }
.vws-world img { display: block; width: min(100%, 330px); height: auto; }
.vws-world p { color: #f0f2f3; font: 400 clamp(.8rem, 1vw, 1rem)/1.28 system-ui, sans-serif; }
.vws-bays { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: clamp(9px, 1.6vw, 25px); }
.vws-bay {
  position: relative; display: grid; grid-template-rows: auto 1fr auto; gap: clamp(6px, .8vw, 12px); min-width: 0;
  padding: clamp(12px, 1.35vw, 24px); border: 1px solid #0d0e10; border-radius: 8px;
  background: linear-gradient(140deg,#ffffff0c,#0a0c101c), var(--vx-craft-plate); color: var(--vx-craft-ink);
  box-shadow: inset 0 1px var(--vx-craft-bevel), inset 0 -1px #0008, 0 1px #0008;
}
.vws-bay .screws { inset: 3px; opacity: .8; }
.vws-window { aspect-ratio: 3.2; }
.vws-podium .vws-window {
  background: radial-gradient(ellipse 40% 32% at 50% 86%, #141415 48%, #373638 79%, #27262a 85%, #050505 86%, #424043 87%, #111 92%, #080809 98%, transparent),
    radial-gradient(ellipse at 50% 85%, #4b4a4e, #08080a 76%);
}
.vws-podium img { display: block; width: auto; max-width: 100%; height: 88%; margin: 3.2% auto 0; object-fit: contain;
  filter: brightness(1.12) saturate(1.17); mask-image: radial-gradient(ellipse 52% 58% at 50% 49%, #000 80%, transparent 100%); }
.vws-audio .vws-window { display: grid; grid-template-rows: minmax(0, 1fr) auto; gap: 1px; padding: 3% 5%;
  background: repeating-linear-gradient(90deg,#92bec957 0 1px,transparent 1px 10%), repeating-linear-gradient(#7db6be40 0 1px,transparent 1px 33%),#060d12;
  background-origin: content-box; background-color: #050c10; }
.vws-audio .audio-wave { stroke-width: 1.25; filter: drop-shadow(0 0 2.5px #51d6ffad); }
.vws-audio .vws-window::after { background: linear-gradient(156deg,#c9eafe25, #a1c3d915 38%,transparent 38.3%); }
.vws-scale span:nth-child(even) { display: none; }
.vws-scale { display: flex; justify-content: space-between; gap: 3px; color: #a8c4c8; font: 500 clamp(.5rem,.8vw,.7rem)/1 ui-monospace, monospace; }
.vws-finish .vws-window { display: grid; place-items: center; background: radial-gradient(ellipse at 42% 0,#3b3e43,#131519 72%); }
.vws-signal { display: grid; grid-template-rows: auto minmax(0, 1fr) auto auto; gap: 2px; width: min(79%, 340px); height: 90%; min-height: 0; padding: 3px 6px; border: 1px solid #0e0f12; border-radius: 5px;
  background: linear-gradient(156deg,#39383d,#222325 42%,#18191d); box-shadow: inset 0 1px #fff4, 0 2px 4px #0008; color: #dedbd3; font: 500 clamp(.47rem,.75vw,.66rem)/1.1 ui-monospace, monospace; }
.vws-signal > strong { font-weight: 500; text-transform: uppercase; letter-spacing: .04em; color: #c4c3bf; }
.vws-instrument { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 4px; align-items: center; }
.vws-instrument svg { display: block; width: 100%; height: 100%; min-height: 0; fill: none; stroke: #70d2e0; stroke-width: .8; }
/* The miniature sits inside a smoked window above the GPU. It is a
   picture, so the interactive dial and fader selectors skip it. */
.vws-instrument { min-height: 0; gap: 8%; padding-inline: 2%; }
.vws-instrument svg {
  background: radial-gradient(ellipse at 48% 45%, #20404f, #0c181f 68%);
  border-radius: 3px; box-shadow: inset 0 2px 3px #000c, 0 1px #fff2;
}
.vws-instrument .vws-mini-dial {
  display: block; inline-size: clamp(12px, 1.5vw, 24px); aspect-ratio: 1; border-radius: 50%;
  background: conic-gradient(from -50deg,#6f5235,#ead8ac,#886337,#fbe6b2,#6f5235);
  box-shadow: 0 0 0 2px #0a0c0e, inset 0 -2px #0006, 0 3px 3px #000b;
}
.vws-mini-track {
  position: relative; display: block; margin: 3px 2%; height: 4px; border-radius: 2px;
  background: linear-gradient(90deg, #76cdda 0 46%, #08090a 46%);
  box-shadow: inset 0 1px 1px #000a, 0 1px #fff2;
}
.vws-mini-track::after {
  content: ''; position: absolute; top: -3px; left: 45%; height: 10px; width: 7px;
  background: linear-gradient(90deg,#676667,#e4ded0 40%,#6c6964); box-shadow: 1px 2px 2px #0009;
}
.vws-audio .audio-wave { stroke-width: 1.9; stroke: #5fb8cd; filter: drop-shadow(0 0 3px #41b5cd85); }
.vws-podium img { transform: scaleX(-1); }
.vws-samples { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 4px; text-align: center; }
.vws .vws-samples .socket { height: clamp(14px, 2.15vw, 29px); padding: 2px; border-radius: 4px; }
.vws-samples span + span { display: none; margin-top: 3px; }
.vws-samples [data-sample="walnut-bronze"] {
  --sample: repeating-radial-gradient(ellipse 70% 8% at 85% 80%, #e2a27525, #4d21132e 48%, transparent 62% 99%), linear-gradient(#9d6746, #704026 90%);
}
.vws-samples [data-sample="purple-poly"] {
  --sample: radial-gradient(circle at 86% 50%, #2e0a4644 1px,#debdfc66 2px,transparent 3px),
    radial-gradient(circle at 14% 50%, #2e0a4644 1px,#debdfc66 2px,transparent 3px),linear-gradient(115deg,#70428b,#a37bbc 59%,#55326c);
}
.vws-samples [data-sample="forged-carbon"] {
  --sample: repeating-linear-gradient(132deg, #0006 0 2px,transparent 2px 4px),repeating-conic-gradient(#68686b 0 25%,#28292d 0 50%) 0 0/6px 6px;
}
.vws-samples [data-sample="glazed-ceramic"] { --sample: linear-gradient(135deg,#fefcf4, #e0dacb 80%); }
.vws-samples .socket i { box-shadow: inset 2px 2px 2px #fff6, inset -2px -3px 1px #0003, 0 2px 3px #000b; }
.vws-bay h2 { font: 600 clamp(.95rem,1.35vw,1.4rem)/1.18 system-ui,sans-serif; letter-spacing: -.028em; }
.vws-bay p { margin-top: 3px; font: 400 clamp(.72rem,1vw,.96rem)/1.25 system-ui,sans-serif; }
.vws-bay p + p, .vws-key .vx-label > span + span, .vws-key kbd { display: none; }
.vws-cavity { display: grid; grid-auto-columns: minmax(0, 1fr); grid-auto-flow: column; gap: 6px; padding: 2px;
  background: #0d0e10; border: 1px solid #060709; border-radius: 6px; box-shadow: inset 0 3px 4px #000c, 0 1px #ffffff3a; }
.vws-finish .vws-cavity { grid-template-columns: minmax(0, 1.2fr) minmax(0, .8fr); }
.vws .vws-key { --vx: 3px; --_on: #fff7ef; --vws-key-face: var(--vx-craft-cap); --vws-key-skirt: #131416;
  display: grid; place-items: center; position: relative; text-decoration: none; cursor: pointer;
  width: 100%; min-inline-size: 0; min-block-size: 44px; padding: 3px 7px 5px; border-radius: 4px; font: 550 clamp(.73rem, 1.1vw, .94rem)/1.08 system-ui,sans-serif;
  white-space: normal; text-align: center; color: var(--vx-craft-cap-ink); }
.vws .vws-key[data-vx-kind="main"] { --vws-key-face: linear-gradient(164deg,#ff8268,var(--vws-vermilion) 32%,#c72d14 98%); --vws-key-skirt: #741b0d; color: #fff7ef; font-size: 1.06rem; }
.vws .vws-key:not([data-vx-live]) { background: var(--vws-key-face); box-shadow: inset 0 1px #ffffff58, inset 1px 0 #fff2, inset -2px -5px var(--vws-key-skirt); transform: none; }
.vws .vws-key:not([data-vx-live])::before { content: none; }
.vws .vws-key:not([data-vx-live]):active { transform: translateY(2px); }
.vws .vws-key .vx-label { margin: 0; max-width: 100%; }
.vws-key kbd { position: absolute; z-index: 2; inset: 5px auto auto 6px; font: 550 .72rem/1 ui-monospace, monospace; color: #fff7efaa; text-shadow: 0 1px #000b; pointer-events: none; }
.vws-bezel { display: flex; justify-content: end; padding: 8px var(--vws-gutter) 16px; }
.vws-bezel span { color: color-mix(in srgb, var(--vx-craft-ink) 8%, #080809); opacity: .88; text-shadow: 0 -1px #000, 0 1px var(--vx-craft-bevel); font: 650 clamp(.76rem,1.6vw,1.33rem)/1 system-ui,sans-serif; }
.vws-visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@media (hover: hover) and (pointer: fine) and (min-width: 601px) { .vws-key kbd { display: block; } .vws .vws-key { padding-inline: 16px 7px; } }
/* The console has two 44-unit cheeks around a 1704-unit plate.
   Size the instruments off that plate, including on wide, shallow windows. */
@media (min-width: 1200px) and (min-height: 680px) {
  .vws .vws-mat { padding: 4.25svh 4vw 2.5svh; outline-offset: -1.4svh; }
  .vws-deck { width: min(89.6vw, 177svh, 2400px); padding-inline: min(2.2vw, 4.35svh, 59px); container-type: inline-size;
    border-radius: 12px; box-shadow: inset 0 4px 5px #ffe4ca80, inset 0 -8px 8px #120803ae, 0 12px 34px #000d; }
  .vws .vws-face { --vws-gutter: 2.2cqi; --vws-grid: 3.05cqi; }
  .vws-head { min-height: 6.78cqi; padding: .46cqi 1.92cqi .2cqi 1.32cqi; }
  .vws-brand { gap: 1cqi; }
  .vws-brand h1 { font-size: 1.98cqi; letter-spacing: -.005em; }
  .vws-oled { width: 3.78cqi; border-radius: .65cqi; }
  .vws-controls { gap: 1.34cqi; }
  .vws-toggle, .vws-dial { min-width: 4cqi; font: 400 max(12px,.96cqi)/1.2 system-ui, sans-serif; }
  .vws-lens { width: max(44px,3.3cqi); }
  .vws .vws-dial .vx-craft-dial-face { inline-size: max(44px,3.75cqi); }
  .vws .vws-dial .vx-craft-dial-well { inline-size: 3.15cqi; }
  .vws .vws-dial .vx-craft-knob { inline-size: 2.45cqi; }
  .vws-content { gap: 1.5cqi; padding-top: 1.48cqi; }
  .vws-map { height: 17.6cqi; border-radius: 1.15cqi; border-width: 3px; }
  .vws-beacon { width: .76cqi; height: .76cqi; box-shadow: 0 0 0 4px #ff4726bf, 0 0 0 6px #f8724d33, 0 0 0 17px #ff472612, 0 0 0 18px #ff927499, 0 0 0 27px #ff472610, 0 0 0 28px #ff92747a, 0 0 17px 10px #ff47264c; }
  .vws-coordinates { font-size: max(10px,.82cqi); font-weight: 390; letter-spacing: -.022em; margin-inline: .58cqi; }
  .vws-hero-controls { padding: 1.45cqi 1.62cqi; grid-template-columns: minmax(0,1fr) 13.4cqi; }
  .vws-world img { width: 27cqi; }
  .vws-world p { font-weight: 350; font-size: max(12px,1cqi); text-shadow: 0 1px 4px #000; }
  .vws-bays { gap: 2.08cqi; }
  .vws-bay { border: 3px solid #08090a; border-radius: 1.3cqi; gap: .81cqi; padding: 1.22cqi 2.04cqi; }
  .vws-face[data-vx-gpu] .vws-bay { box-shadow: inset 1px 2px 1px #ffffff36, inset 0 -3px 4px #0006, 0 1px #ffffff35; }
  .vws-bay .screws { display: none; }
  .vws-window { border-radius: .91cqi; border-width: 3px; }
  .vws-scale { font-size: .75cqi; }
  .vws-scale span:nth-child(even) { display: inline; }
  .vws-signal { width: 72%; padding: .38cqi .88cqi; gap: .25cqi; }
  .vws-bay h2 { font-size: 1.42cqi; letter-spacing: -.012em; }
  .vws-bay p { font-size: max(12px,1cqi); line-height: 1.33; font-weight: 350; letter-spacing: 0; color: color-mix(in srgb, currentColor 83%, transparent); }
  .vws-cavity { border-radius: .55cqi; }
  .vws .vws-key, .vws .vws-key[data-vx-kind="main"] { min-block-size: max(44px,3.96cqi); font-size: 1.15cqi; font-weight: 500; border-radius: .45cqi; }
  .vws .vws-key kbd { inset: .78cqi auto auto .94cqi; font: 450 .9cqi/1 system-ui, sans-serif; }
  .vws-bezel { padding-block: .91cqi 1.34cqi; }
  .vws-bezel span { font-size: 2.13cqi; }
}
@media (max-width: 900px) and (orientation: landscape) {
  .vws .vws-mat { padding: 6px; } .vws-window { aspect-ratio: 4.4; }
  .vws-head { padding-block: 3px; }
  .vws-map { height: clamp(100px, 29svh, 178px); }
  .vws-content { gap: 6px; padding-top: 5px; }
  .vws .vws-bay { padding: 6px; gap: 4px; }
  .vws .vws-bezel { padding-block: 3px 5px; }
  .vws .vws-world p, .vws .vws-bay p { display: none; }
  .vws .vws-bay h2 { font-size: .8rem; }
  .vws-coordinates, .vws-coordinates[data-left] { inset: 5px 5px auto auto !important; translate: none; }
  .vws-world img { max-width: 240px; }
  .vws-bay { padding: 8px; }
  .vws-bay p:first-of-type, .vws-key .vx-label:has(>span + span) > span:first-child { display: none; }
  .vws-bay p + p, .vws-key .vx-label > span + span { display: block; }
}
@media (max-width: 600px) {
  .vws { --vws-gutter: clamp(6px, 2.4vw, 14px); }
  .vws .vws-mat { padding: 0; border: 0; align-items: start; }
  .vws-mat::before { display: none; }
  .vws .vws-deck { padding-inline: clamp(12px, 4.4vw, 26px); border-radius: 5px; }
  .vws-brand { gap: 2vw; }
  .vws-controls { gap: 0; }
  .vws-toggle, .vws-dial { font-weight: 380; font-size: clamp(9px,2.12vw,12px); }
  .vws-lens { width: clamp(28px,7.4vw,38px); }
  .vws .vws-dial .vx-craft-dial-face { inline-size: 31px; }
  .vws .vws-dial .vx-craft-dial-well { inline-size: 26px; }
  .vws .vws-dial .vx-craft-knob { inline-size: 22px; }
  .vws .vws-dial .vx-craft-range { min-block-size: 32px; }
  .vws-content { gap: 8px; padding-top: 8px; }
  .vws-head { padding-block: 2px; }
  .vws .vws-bay { gap: 6px; padding: 9px 11px; }
  .vws .vws-cavity { padding: 0; gap: 4px; }
  .vws .vws-bay .screws, .vws-hero .screws { display: block; inset: 2px; }
  .vws .vws-bay p { margin-top: 2px; color: color-mix(in srgb, currentColor 76%, transparent); font-weight: 350; font-size: clamp(9px, 2.42vw, 12px); }
  .vws .vws-bay h2 { font-size: clamp(11px,2.9vw,14px); }
  .vws .vws-key { padding: 2px 4px 4px; min-block-size: 32px; font-weight: 490; font-size: clamp(10px,2.63vw,13px); }
  .vws .vws-key[data-vx-kind="main"] { font-size: clamp(12px, 3.1vw, 16px); }
  .vws .vws-key::after { content: ""; position: absolute; inset: -6px 0; }
  .vws .vws-scale { font-size: clamp(6px,1.5vw,8px); gap: 1px; font-weight: 400; }
  .vws-scale span:nth-child(even) { display: inline; }
  .vws .vws-window { aspect-ratio: 2.32; }
  .vws .vws-finish .vws-window { aspect-ratio: auto; }
  .vws .vws-bezel { padding-top: 4px; }
  .vws-hero { padding: clamp(8px, 2.85vw, 14px); border: 1px solid #0d0e10; border-radius: 8px; box-shadow: inset 0 1px var(--vx-craft-bevel), 0 1px #0009; }
  .vws-map { height: auto; aspect-ratio: 3.08; }
  .vws-map::after { --vws-grid: 3.2vw; background: linear-gradient(156deg,#d7edff23,#bcd9f618 34%,transparent 34.4%),
    repeating-linear-gradient(90deg,#70959f55 0 1px,transparent 1px var(--vws-grid, 32px)), repeating-linear-gradient(#70959f55 0 1px,transparent 1px var(--vws-grid, 32px)); }
  .vws-coordinates { font: 430 clamp(6px,1.57vw,9px)/1.2 ui-monospace,monospace; max-width: none; padding: 1px 2px; letter-spacing: -.025em; transform-origin: left center; }
  .vws-coordinates[data-left] { transform-origin: right center; }
  .vws-coordinates[data-wrap] { white-space: normal; text-wrap: balance; }
  .vws-coordinates:not([data-wrap]) { transform: scaleX(.75); }
  .vws-beacon { width: 6px; height: 6px; box-shadow: 0 0 0 1px #ff4726, 0 0 0 6px #ff472617, 0 0 0 7px #ff927474, 0 0 0 11px #ff472612, 0 0 0 12px #ff92744f, 0 0 8px 4px #ff472680; }
  .vws-hero-controls { position: static; grid-template-columns: minmax(0, 1fr); gap: 6px; pointer-events: auto; padding: 5px 0 0; text-align: center; }
  .vws-world img { width: min(100%, 63vw); margin: 0 auto 3px; }
  .vws[data-vx-enclosure="glazed-ceramic"] .vws-world img { padding: 4px 8px; border-radius: 4px; background: #242629; }
  .vws-world p { color: color-mix(in srgb, var(--vx-craft-ink) 82%, transparent); font-weight: 375; margin-inline: auto; max-width: 31em; font-size: clamp(10px, 2.7vw, 14px); }
  .vws-bays { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .vws-finish { grid-column: 1 / -1; }
  .vws-finish .vws-bay-copy { grid-row: 1; }
  .vws-finish .vws-signal { display: contents; }
  .vws-signal > :not(.vws-samples) { display: none; }
  .vws .vws-finish .vws-window { background: transparent; border: 0; box-shadow: none; }
  .vws-finish .vws-window::after { content: none; }
  .vws-samples { width: 100%; gap: 2vw; font: 400 clamp(8px, 2.12vw, 11px)/1.15 system-ui, sans-serif; color: color-mix(in srgb, currentColor 70%, transparent); }
  .vws-samples span + span { display: block; }
  .vws .vws-samples .socket { height: clamp(25px, 7vw, 40px); }
  .vws-bay p:first-of-type, .vws-key .vx-label:has(>span + span) > span:first-child { display: none; }
  .vws-bay p + p, .vws-key .vx-label > span + span { display: block; }
  .vws-bezel { padding-bottom: 18px; }
}
@media (prefers-reduced-motion: reduce) { .vws-beacon::before { animation: none; } .vws-lens::before { transition: none; } }
`

// These browser functions are also called by the deploy tests. Bundle them with their browser-only imports below.
export function mountHubControls(doc, win, { hardware, kit, renderer, shortcut, onRenderer, signal, navigate = href => win.location.assign(href) }) {
  const root = doc.documentElement, body = doc.body
  const gpu = doc.querySelector('[data-gpu]'), audio = doc.querySelector('[data-audio]'), light = doc.querySelector('[data-light]')
  const keys = [...doc.querySelectorAll('[data-shortcut]')]
  const bays = new Map(keys.map(link => [link.dataset.shortcut, link.href]))
  bays.set('P', bays.get('p'))
  const { applyHardwareBuild, bindHardwareRange, HARDWARE_BUILD_KEY, loadHardwareBuild, saveHardwareBuild } = hardware
  const soundKey = 'vw.studioMuted', liteKey = 'vw.studioLite'
  const stored = key => { try { return win.localStorage.getItem(key) === '1' } catch { return false } }
  const keep = (key, on) => { try { win.localStorage.setItem(key, on ? '1' : '0') } catch { /* keep this visit */ } }
  const pressed = (button, on) => button.setAttribute('aria-pressed', String(on))
  const range = bindHardwareRange(light)
  let build = loadHardwareBuild(), native = null, enabled = false, waiting = false
  const audioAvailable = Boolean(win.AudioContext || win.webkitAudioContext)
  let audioOn = audioAvailable && !stored(soundKey)

  function showBuild() {
    applyHardwareBuild(body, build)
    light.value = String(Math.round(build.lightingBrightness * 100))
    light.setAttribute('aria-valuetext', light.value + '%')
    range.sync()
  }
  light.addEventListener('input', () => {
    build = saveHardwareBuild({ ...loadHardwareBuild(), lightingBrightness: light.valueAsNumber / 100 })
    showBuild()
  })
  const restoreBuild = () => { build = loadHardwareBuild(); showBuild() }
  win.addEventListener('storage', e => { if (e.key === HARDWARE_BUILD_KEY || e.key === null) restoreBuild() }, { signal })
  win.addEventListener('pageshow', e => { if (e.persisted) restoreBuild() }, { signal })
  showBuild()

  audio.disabled = !audioAvailable
  pressed(audio, audioOn)
  const startSound = () => { if (audioOn && !kit.sound()) kit.sound(true) }
  win.addEventListener('pointerdown', startSound, { capture: true, passive: true, signal })
  win.addEventListener('keydown', startSound, { capture: true, signal })
  audio.addEventListener('click', () => {
    audioOn = !audioOn
    kit.sound(audioOn)
    keep(soundKey, !audioOn)
    pressed(audio, audioOn)
    if (audioOn) kit.cue('press', { target: audio })
  })
  for (const key of keys) key.addEventListener('click', () => {
    if (!key.hasAttribute('data-vx-live')) kit.cue('press', { target: key })
  })
  win.addEventListener('keydown', event => shortcut(event, { bays, navigate }), { signal })

  function useLite() {
    enabled = false
    kit.release(body)
    root.setAttribute('data-vx-plain', '')
    pressed(gpu, false)
    onRenderer(null)
  }
  function unavailable() {
    useLite()
    native = null
    gpu.disabled = true
    gpu.title = 'WebGPU is unavailable. Lite mode is active.'
  }
  async function useWebGpu() {
    waiting = true
    gpu.disabled = true
    try {
      if (!native) {
        native = await renderer()
        if (signal?.aborted) return
        if (!native) return unavailable()
        await kit.use(native)
        if (signal?.aborted) return
      }
      root.removeAttribute('data-vx-plain')
      if (!kit.adopt(body)) return unavailable()
      enabled = true
      pressed(gpu, true)
      gpu.disabled = false
      onRenderer(native)
    } catch { if (!signal?.aborted) unavailable() }
    finally { waiting = false }
  }
  doc.addEventListener('vx-plain', unavailable, { signal })
  signal?.addEventListener('abort', () => { range.dispose(); kit.release(body) }, { once: true })
  gpu.addEventListener('click', () => {
    if (waiting || gpu.disabled) return
    kit.cue('press', { target: gpu })
    keep(liteKey, enabled)
    if (enabled) useLite()
    else void useWebGpu()
  })
  if (!win.navigator.gpu) unavailable()
  else if (stored(liteKey)) gpu.disabled = false
  else return useWebGpu()
}

export function studioMapLocation(map, rawSave, { parseSave, latLon, place }) {
  const save = parseSave(rawSave)
  const entry = save.kind === 'ok' ? save.blob.records.place : null
  const pose = entry && !entry.gone ? entry.value : null
  const saved = pose?.realm === 'sf' && pose.x / 10 >= map.x0 && pose.x / 10 <= map.x0 + map.spanX &&
    pose.z / 10 >= map.z0 && pose.z / 10 <= map.z0 + map.spanZ
  const cells = saved ? pose : place(37.800, -122.410)
  const x = cells.x / 10, z = cells.z / 10
  const { lat, lon } = latLon(cells.x, cells.z, '10n4250')
  let name = saved ? 'San Francisco' : 'North Beach', nearest = 1200 ** 2
  if (saved) for (const hood of map.places) {
    if (hood.kind !== 'hood') continue
    const distance = (hood.x - x) ** 2 + (hood.z - z) ** 2
    if (distance < nearest) { nearest = distance; name = hood.name }
  }
  return { x, z, label: `${Math.abs(lat).toFixed(3)}° ${lat < 0 ? 'S' : 'N'} · ${Math.abs(lon).toFixed(3)}° ${lon < 0 ? 'W' : 'E'} · ${name}` }
}

function liteMapPicture(doc, map) {
  const { rw, rh, raster, nEdges, edgeA, edgeB, edgeFlags, nodes } = map
  const terrain = doc.createElement('canvas')
  terrain.width = rw; terrain.height = rh
  const ctx = terrain.getContext('2d')
  const pixels = ctx.createImageData(rw, rh)
  const water = [10, 23, 31], shore = [28, 75, 94], park = [22, 42, 44], land = [22, 38, 49]
  for (let i = 0; i < rw * rh; i++) {
    const ground = raster[i * 2] & 15, elevation = raster[i * 2 + 1]
    const tone = !ground ? ((raster[i * 2] >> 4) <= 1 ? shore : water) : ground === 2 ? park : land
    const contour = ground && i >= rw && Math.floor(elevation / 8) !== Math.floor(raster[(i - rw) * 2 + 1] / 8) ? 9 : 0
    for (let c = 0; c < 3; c++) pixels.data[i * 4 + c] = tone[c] + contour
    pixels.data[i * 4 + 3] = 255
  }
  ctx.putImageData(pixels, 0, 0)
  const streets = new Path2D(), highways = new Path2D()
  for (let i = 0; i < nEdges; i++) {
    const path = edgeFlags[i] & 12 ? highways : streets, a = edgeA[i] * 2, b = edgeB[i] * 2
    path.moveTo(nodes[a], nodes[a + 1]); path.lineTo(nodes[b], nodes[b + 1])
  }
  return (canvas, w, h, cam) => {
    if (canvas.width !== w) canvas.width = w
    if (canvas.height !== h) canvas.height = h
    const output = canvas.getContext('2d'), scale = h / (2 * cam.span)
    output.resetTransform()
    output.fillStyle = '#0a171f'
    output.fillRect(0, 0, w, h)
    output.setTransform(scale, 0, 0, scale, w / 2 - cam.cx * scale, h / 2 - cam.cz * scale)
    output.drawImage(terrain, map.x0, map.z0, map.spanX, map.spanZ)
    output.strokeStyle = '#74b4ca90'; output.lineWidth = .78 / scale; output.stroke(streets)
    output.strokeStyle = '#96d7e1b0'; output.lineWidth = 1.2 / scale; output.stroke(highways)
  }
}

export function mountHubMap(doc, win, { mapUrl, parseMap, MapGpu, projectMapPoint, locationOf, paintLite, saveKey, signal }) {
  const viewport = doc.querySelector('[data-map]'), beacon = doc.querySelector('[data-beacon]'), coordinates = doc.querySelector('[data-coordinates]')
  const status = doc.querySelector('[data-map-status]'), lite = doc.querySelector('[data-map-lite]'), canvas = doc.querySelector('[data-map-gpu]')
  let map, anchor, paint, native, observed, gpu, device, drawRequest, unobserve, zoom = 1, cx, cz
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n))
  const pointers = new Map()
  // Foreshorten the north axis of the wide chart. Project and drag in
  // chart coordinates so the saved location stays pinned to the same road.
  const minimap = viewport.classList?.contains('ui-minimap')
  const chartHeight = () => minimap ? viewport.clientHeight : Math.max(viewport.clientHeight, viewport.clientWidth / 3)
  const span = () => zoom * (minimap ? 1050 :
    Math.max(2300, 1750 * chartHeight() / viewport.clientHeight, 6850 * chartHeight() / viewport.clientWidth))
  function queueDraw() { if (!signal?.aborted) drawRequest ??= win.requestAnimationFrame(draw) }
  function recenter() {
    zoom = 1
    cx = cz = undefined
    queueDraw()
  }
  // Mobile preview can mount a hidden map. Wait for its first measured frame.
  function centerCamera() {
    cx = anchor.x - span() * viewport.clientWidth / chartHeight() * (minimap ? 0 : viewport.clientWidth > 4 * viewport.clientHeight ? .24 : .30)
    cz = anchor.z - span() * (minimap ? .24 : viewport.clientWidth > 4 * viewport.clientHeight ? .18 : .10)
  }
  function readPosition() {
    if (!map) return
    let raw = null
    try { raw = win.localStorage.getItem(saveKey) } catch { /* no saved location */ }
    const next = locationOf(map, raw)
    if (next.x === anchor?.x && next.z === anchor.z) return
    anchor = next
    coordinates.textContent = anchor.label.replaceAll('° ', '°\u00a0')
    recenter()
  }
  function connectMap() {
    if (!native || !map) return
    try {
      const current = native.stage.device
      if (current === device) return
      gpu?.destroy()
      device = current
      gpu = new MapGpu(current, win.navigator.gpu.getPreferredCanvasFormat())
      // This is a north-up street map. The building buffers are useful in the game's tilted views.
      gpu.setMap({ ...map, nBldgs: 0 })
      void gpu.warm().then(queueDraw, () => {
        if (device !== current) return
        gpu?.destroy()
        gpu = null
        queueDraw()
      })
      void device.lost.then(() => {
        if (device !== current) return
        gpu?.destroy()
        device = gpu = null
        queueDraw()
      })
    } catch { gpu?.destroy(); device = gpu = null }
  }
  function draw() {
    drawRequest = undefined
    const w = viewport.clientWidth, h = viewport.clientHeight
    if (!map || !w || !h) return
    if (cx === undefined) centerCamera()
    const cam = { cx, cz, yaw: 0, tilt: 0, span: span(), style: 0, studio: !minimap, extrude: 0, targetOffsetY: 0, playerX: anchor.x, playerZ: anchor.z,
      routeAlong: 0, routeFadeLen: 0, time: 0, destActive: false, destX: 0, destZ: 0, night: 1 }
    const dpr = minimap ? Math.min(Math.max(1.5, win.devicePixelRatio || 1), 2) : 2
    const pw = Math.round(w * dpr), ph = Math.round(chartHeight() * dpr)
    let vp = null
    if (native && gpu) {
      try { vp = gpu.render(canvas, pw, ph, cam) }
      catch { gpu.destroy(); gpu = null }
    }
    canvas.hidden = !vp
    lite.hidden = Boolean(vp)
    if (!vp) paint(lite, pw, ph, cam)
    const at = vp ? projectMapPoint(vp, anchor.x, 0, anchor.z, w, h) : [w / 2 + (anchor.x - cx) * chartHeight() / (2 * cam.span), h / 2 + (anchor.z - cz) * h / (2 * cam.span)]
    const visible = at && at[0] >= 10 && at[0] <= w - 10 && at[1] >= 10 && at[1] <= h - 10
    beacon.hidden = coordinates.hidden = !visible
    if (!visible) return
    const [x, y] = at, left = x > w * .68
    const compact = win.innerWidth <= 600 && !minimap
    const gap = compact ? 8 : 14
    beacon.style.left = x + 'px'; beacon.style.top = y + 'px'
    coordinates.toggleAttribute('data-left', left)
    coordinates.style.left = x + (left ? -gap : gap) + 'px'
    coordinates.style.top = y + 'px'
    const room = (left ? x : w - x) - gap - 3
    const wrap = room < (compact ? Math.min(90, w * .29) : 145)
    coordinates.style.maxWidth = Math.max(0, room / (compact && !wrap ? .75 : 1)) + 'px'
    // A long label on a small screen can wrap below the pin without
    // forcing the coordinates outside the map while dragging.
    coordinates.toggleAttribute('data-wrap', wrap)
  }
  function move(dx, dy) {
    if (!map || !viewport.clientWidth || !viewport.clientHeight) return
    if (cx === undefined) centerCamera()
    const metres = 2 * span() / viewport.clientHeight
    cx = clamp(cx - dx * metres * viewport.clientHeight / chartHeight(), map.x0, map.x0 + map.spanX)
    cz = clamp(cz - dy * metres, map.z0, map.z0 + map.spanZ)
    queueDraw()
  }
  function magnify(factor) { zoom = clamp(zoom * factor, .18, 2.7); queueDraw() }
  viewport.addEventListener('pointerdown', e => {
    if (!map || e.button !== 0) return
    viewport.setPointerCapture(e.pointerId)
    pointers.set(e.pointerId, e)
  })
  viewport.addEventListener('pointermove', e => {
    const from = pointers.get(e.pointerId)
    if (!from) return
    pointers.set(e.pointerId, e)
    if (pointers.size === 1) move(e.clientX - from.clientX, e.clientY - from.clientY)
    else if (pointers.size === 2) {
      const other = [...pointers.values()].find(p => p.pointerId !== e.pointerId)
      const distance = p => Math.hypot(p.clientX - other.clientX, p.clientY - other.clientY)
      magnify(distance(from) / Math.max(1, distance(e)))
    }
  })
  viewport.addEventListener('lostpointercapture', e => pointers.delete(e.pointerId))
  viewport.addEventListener('wheel', e => {
    if (!map || doc.activeElement !== viewport || e.ctrlKey) return
    e.preventDefault()
    magnify(e.deltaY > 0 ? 1.15 : 1 / 1.15)
  }, { passive: false })
  viewport.addEventListener('dblclick', () => { if (map) magnify(1 / 1.35) })
  viewport.addEventListener('keydown', e => {
    if (e.altKey || e.ctrlKey || e.metaKey) return
    switch (e.key) {
      case 'ArrowLeft': move(48, 0); break
      case 'ArrowRight': move(-48, 0); break
      case 'ArrowUp': move(0, 48); break
      case 'ArrowDown': move(0, -48); break
      case '+': case '=': magnify(.8); break
      case '-': magnify(1.25); break
      case 'Home': recenter(); break
      default: return
    }
    e.preventDefault()
  })
  const observer = new win.ResizeObserver(() => { if (map) queueDraw() })
  observer.observe(viewport)
  signal?.addEventListener('abort', () => {
    observer.disconnect()
    if (drawRequest !== undefined) win.cancelAnimationFrame(drawRequest)
    gpu?.destroy()
    unobserve?.()
    device = gpu = native = null
  }, { once: true })
  win.addEventListener('storage', e => { if (e.key === saveKey || e.key === null) readPosition() }, { signal })
  win.addEventListener('pageshow', e => { if (e.persisted) readPosition() }, { signal })

  const ready = (async () => {
    try {
      const response = await win.fetch(mapUrl, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) })
      if (!response.ok) throw new Error(`Map response ${response.status}`)
      const parsed = parseMap(await response.arrayBuffer())
      if (signal?.aborted) return
      if (!parsed?.nEdges || !parsed.rw || !parsed.rh) throw new Error('No SF map data')
      paint = paintLite(doc, parsed)
      map = parsed
      readPosition()
      connectMap()
      viewport.tabIndex = 0
    } catch { status.textContent = 'San Francisco map unavailable.' }
  })()
  return { ready, setRenderer(next) {
    if (!next) gpu?.release(canvas)
    else if (observed !== next) {
      unobserve?.()
      observed = next
      const restoreHardware = next.onrestore
      const restored = () => { restoreHardware?.(); if (native === next) connectMap() }
      next.onrestore = restored
      unobserve = () => { if (next.onrestore === restored) next.onrestore = restoreHardware }
    }
    native = next
    connectMap()
    queueDraw()
  } }
}

async function writeHub(studio, kitCss, build) {
  const hub = join(studio, 'hub')
  mkdirSync(join(hub, 'audio'), { recursive: true })
  copyFileSync(join(here, 'logo-world.png'), join(hub, 'wordmark.png'))
  copyFileSync(join(repo, 'engine/page/valet/adler-Red.webp'), join(studio, podiumPreview))
  for (const stroke of ['press', 'release']) {
    copyFileSync(join(repo, `engine/kit/src/core/audio/${stroke}.wav`), join(hub, `audio/${stroke}.wav`))
  }
  await build({ stdin: { resolveDir: here, sourcefile: 'studio-hub-entry.mjs', contents: `
    import { adopt, release, use, LOOKS, theme, cue, sound, bindHardwareRange } from '../../engine/kit/src/index.js'
    import * as hardware from '../../engine/kit/src/core/hardware-theme.js'
    import { renderer } from '../../engine/kit/src/engine.js'
    import { lightInstrument } from './ui-kit-gpu.ts'
    import { latLon, place } from '../../engine/runtime/utm.ts'
    import { MapGpu, projectMapPoint } from '../../engine/page/map-gpu.ts'
    import { parseMap } from '../../engine/page/nav-data.ts'
    import { parseSave, SAVE_KEY } from '../../engine/page/save.ts'

    LOOKS.lit.materials.key = { day: '#36373c', night: '#36373c', jitter: .006 }
    theme({ light: { day: '#787981', night: '#5b5c64' }, cap: { day: '#ff4726', night: '#ff4726' }, link: { day: '#90311f', night: '#ffac92' }, legend: '#fff7ef' })
    export function mountMap(document, window, signal) {
      return (${mountHubMap})(document, window, {
        mapUrl: ${JSON.stringify(sfMapPath)}, parseMap, MapGpu, projectMapPoint, saveKey: SAVE_KEY, signal,
        locationOf: (data, raw) => (${studioMapLocation})(data, raw, { parseSave, latLon, place }), paintLite: ${liteMapPicture},
      })
    }
    // The kit keeps one stage for the document, so a Hub mounted again (Hub -> Finish -> Hub) reuses the renderer
    // and the stage it already accepted instead of opening another device that use() would refuse.
    let sharedRenderer, acceptedStage
    const reuseRenderer = () => (sharedRenderer ??= renderer())
    const useOnce = given => (acceptedStage ??= use(given))
    export function mount(document, window, { signal, navigate }) {
      const map = mountMap(document, window, signal)
      let light
      signal.addEventListener('abort', () => light?.abort(), { once: true })
      function onRenderer(native) {
        map.setRenderer(native)
        light?.abort()
        if (!native) return
        light = new AbortController()
        for (const root of document.querySelectorAll('.vws-face, .vws-hero-controls .vws-cavity')) {
          void lightInstrument(root, document.body, light.signal, native.stage.device)
        }
      }
      void (${mountHubControls})(document, window, {
        hardware: { ...hardware, bindHardwareRange }, kit: { adopt, release, use: useOnce, cue, sound }, renderer: reuseRenderer,
        shortcut: ${studioShortcut}, onRenderer, signal, navigate,
      })
    }
  ` }, outfile: join(hub, 'deck.js'), bundle: true, format: 'esm', minify: true })
  writeFileSync(join(hub, 'deck.css'), hubStyle)
  writeFileSync(join(studio, 'index.html'), landingHtml(`./kit/${kitCss}`))
}

async function writeWorkbench(studio, kitCss, build) {
  const dir = join(studio, 'ui-kit')
  mkdirSync(dir)
  const kit = join(repo, 'engine/kit/css')
  const css = readFileSync(join(kit, 'hardware-gpu.css'), 'utf8')
    + paintPickerCss('.ui-kit') + paintBayCss('.ui-kit') + readFileSync(join(here, 'ui-kit.css'), 'utf8')
  writeFileSync(join(dir, 'workbench.css'), css)
  copyFileSync(join(here, 'ui-kit-street.webp'), join(dir, 'sf.webp'))
  await build({ stdin: { resolveDir: here, sourcefile: 'studio-workbench-entry.mjs', contents: `
    import { mountWorkbench } from './ui-kit-controls.mjs'
    import { openWorkbenchGpu } from './ui-kit-gpu.ts'
    import { mountMap } from '${hubPath}/deck.js'
    export function mount(doc, win, { signal }) {
      mountWorkbench(doc, win, { signal, openGpu: openWorkbenchGpu, mountMap })
    }
  ` }, external: [`${hubPath}/deck.js`], outfile: join(dir, 'workbench.js'), bundle: true, format: 'esm', minify: true })
  writeFileSync(join(studio, 'ui-kit.html'), uiKitHtml(`${STUDIO_PREFIX}/kit/${kitCss}`))
}

export const AUDIO_STUDIO = `${AUDIO_PREFIX}/`
/** The asset a studio release carries. */
export const PACK = 'podium.tar.gz'
/** Workers Static Assets on the Free plan: at most 25 MiB a file and 20,000 files a version. */
export const MAX_FILE = 25 * 1024 * 1024, MAX_FILES = 20_000

export const tagOf = (commit) => {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`not a full commit: ${commit}`)
  return `studio-${commit.slice(0, 12)}`
}
export const isStudioTag = (tag) => /^studio-[0-9a-f]{12}$/.test(tag)

/** Timestamp used to choose a local build, or the release time when it was published. */
function publishedTime(raw, publishedAt = raw.builtAt) {
  const time = Date.parse(publishedAt)
  if (!Number.isFinite(time)) throw new Error('build has no publish time')
  return time
}

/** Studio's Content-Security-Policy. The Podium needs Wasm and workers. */
export function studioCsp() {
  return [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
    // The workbench decodes the car's detail atlas by fetching it as a data: URL (workbench.ts decodeImageRgba).
    "connect-src 'self' data: blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join('; ')
}

export function studioHeaders() {
  return [
    '# voxels.world/studio (deploy/studio.mjs)',
    `${STUDIO_PREFIX}/*`,
    '  X-Content-Type-Options: nosniff',
    '  Referrer-Policy: strict-origin-when-cross-origin',
    '  Strict-Transport-Security: max-age=31536000; includeSubDomains',
    '  Permissions-Policy: camera=(), microphone=(), geolocation=()',
    `  Content-Security-Policy: ${studioCsp()}`,
    `${STUDIO_PREFIX}/index.json`,
    '  Cache-Control: no-cache',
    `${STUDIO_PREFIX}/podium/*`,
    '  Cache-Control: no-cache',
    `${STUDIO_PREFIX}/finish/*`,
    '  Cache-Control: no-cache',
    UI_KIT_PATH,
    '  Cache-Control: no-cache',
    `${UI_KIT_PATH}/*`,
    '  Cache-Control: no-cache',
    `${STUDIO_PREFIX}/navigation.js`,
    '  Cache-Control: no-cache',
    `${hubPath}/*`,
    '  Cache-Control: no-cache',
    `${STUDIO_PREFIX}/${podiumPreview}`,
    '  Cache-Control: no-cache',
    `${STUDIO_PREFIX}/`,
    '  Cache-Control: no-cache',
    '',
  ].join('\n')
}

const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]))

/**
 * Checks an unpacked build before it is served: only plain files and folders, each small enough for the host, and a
 * page whose record names the commit it is filed under. Returns its build.json.
 */
export function checkBuild(dir, commit) {
  tagOf(commit)
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name), st = lstatSync(p)
      if (st.isSymbolicLink() || !(st.isFile() || st.isDirectory())) throw new Error(`${relative(dir, p)} is not a plain file`)
      if (st.isDirectory()) walk(p)
      else if (st.size > MAX_FILE) throw new Error(`${relative(dir, p)} is ${(st.size / 1048576).toFixed(1)} MiB, over the host's 25 MiB`)
    }
  }
  walk(dir)
  const page = join(dir, 'index.html'), record = join(dir, 'build.json')
  if (!existsSync(page) || !existsSync(record)) throw new Error('a build has index.html and build.json')
  const built = JSON.parse(readFileSync(record, 'utf8'))
  if (built.commit !== commit) throw new Error(`build.json says ${built.commit}, filed as ${commit}`)
  const m = /<script type="application\/json" id="podium">([^<]*)<\/script>/.exec(readFileSync(page, 'utf8'))
  if (!m || JSON.parse(m[1]).commit !== commit) throw new Error('index.html does not carry this commit\'s podium record')
  return built
}

// Shared with the engine's dev server. Podium keeps its pinned kit inside its own
// directory. All other instruments use the kit that shipped with their controls.
export async function writeStudioUi(studio) {
  mkdirSync(studio, { recursive: true })
  copyRadioIcons(studio)
  const kit = join(repo, 'engine/kit')
  const css = readFileSync(join(kit, 'voxelmorphism.css'))
  const kitCss = `voxelmorphism-${createHash('sha256').update(css).digest('hex').slice(0, 8)}.css`
  cpSync(join(kit, 'fonts'), join(studio, 'kit/fonts'), { recursive: true })
  writeFileSync(join(studio, 'kit', kitCss), css)
  // Build the UI with the current hardware kit even when the latest Podium archive predates it.
  const require = createRequire(import.meta.url)
  const { build } = require(require.resolve('esbuild', { paths: [here, join(repo, 'engine'), join(repo, 'services', 'site')] }))
  await build({ entryPoints: [join(here, 'finish-controls.mjs')], outfile: join(studio, 'hardware.js'), bundle: true, format: 'esm', minify: true })
  const craft = readFileSync(join(repo, 'engine/kit/css/hardware-craft.css'), 'utf8')
  const gpuCss = readFileSync(join(repo, 'engine/kit/css/hardware-gpu.css'), 'utf8')
  writeFileSync(join(studio, 'hardware.css'), craft + gpuCss + studioStyle)
  mkdirSync(join(studio, 'finish'))
  writeFileSync(join(studio, 'finish/index.html'), finishHtml(`../kit/${kitCss}`))
  await writeHub(studio, kitCss, build)
  await writeWorkbench(studio, kitCss, build)
  writeFileSync(join(studio, 'navigation.js'), readFileSync(join(here, 'studio-navigation.mjs'), 'utf8') + '\nmountStudioNavigation(document, window)\n')
}

/** Install only the most recently published showroom. Old build bookmarks open it too. */
export async function writeSite(out, builds, audioOptions) {
  const latest = builds.toSorted((a, b) => b.time - a.time)[0]
  if (!latest) throw new Error('no podium builds to publish')
  rmSync(out, { recursive: true, force: true })
  const studio = join(out, STUDIO_PREFIX.slice(1))
  mkdirSync(studio, { recursive: true })
  const newest = join(studio, 'podium')
  cpSync(latest.dir, newest, { recursive: true })
  // Published Podium bundles still carry the original navigation markup. Update the copy we serve.
  const oldLinks = '<a href="/">Studio</a><a href="https://audio.voxelwright.world/">Audio Studio</a>'
  const links = `<a href="${STUDIO_PREFIX}/">Studio</a><a href="${AUDIO_STUDIO}">Audio Studio</a>`
  for (const file of files(newest).filter((path) => /\.(?:js|html)$/.test(path))) {
    const text = readFileSync(file, 'utf8')
    if (text.includes(oldLinks)) writeFileSync(file, text.replaceAll(oldLinks, links))
  }
  await writeStudioUi(studio)
  const audio = await assembleAudio(join(out, AUDIO_PREFIX.slice(1)), audioOptions)
  writeFileSync(join(out, '_headers'), studioHeaders() + audio.headers)
  // The deployment health check reads index.latest and probes the versioned page and build.json.
  // Serve those URLs from the same files. Bookmarks for earlier releases open the current showroom.
  const buildsPath = `${STUDIO_PREFIX}/b`
  const currentBuild = `${buildsPath}/${latest.commit.slice(0, 12)}/`
  const podiumPath = `${STUDIO_PREFIX}/podium/`
  writeFileSync(join(studio, 'index.json'), `${JSON.stringify({ latest: latest.commit })}\n`)
  writeFileSync(join(out, '_redirects'), `${STUDIO_PREFIX}/customize ${STUDIO_PREFIX}/finish/ 301\n${STUDIO_PREFIX}/customize/ ${STUDIO_PREFIX}/finish/ 301\n${currentBuild} ${podiumPath} 200\n${currentBuild}* ${podiumPath}:splat 200\n${buildsPath}/:commit/ ${podiumPath} 302\n${buildsPath}/:commit ${podiumPath} 302\n`)
  writeFileSync(join(studio, '404.html'), `<!doctype html><meta charset="utf-8"><title>Not here</title><style>body{background:#10141a;color:#e8ecf1;font:16px system-ui;padding:40px}</style><p>Nothing here. <a style="color:inherit" href="${STUDIO_PREFIX}/">Voxelwright Studio</a></p>\n`)
  const all = files(out)
  if (all.length > MAX_FILES) throw new Error(`${all.length} files, over the host's ${MAX_FILES}`)
  let bytes = 0
  for (const f of all) {
    const size = statSync(f).size
    if (size > MAX_FILE) throw new Error(`${relative(out, f)} is over the host's 25 MiB limit`)
    bytes += size
  }
  return { commit: latest.commit, files: all.length, bytes }
}

// ── The command line ──

const arg = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
const flag = (name) => process.argv.includes(`--${name}`)
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...opts }).trim()

async function publish() {
  if (!flag('cars') && !flag('car')) throw new Error('pass --cars <release>/cars for the whole fleet, or --car <baked car json> for each model')
  const cars = carsFrom().map((file) => resolve(file))
  const dry = flag('dry-run')
  const commit = run('git', ['rev-parse', 'HEAD'])
  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (branch === 'HEAD') throw new Error('HEAD is detached: check out the branch the build belongs to')
  if (!flag('allow-dirty') && run('git', ['status', '--porcelain', '--untracked-files=no'])) throw new Error('the checkout has changes: commit them, or pass --allow-dirty (the build would not be its commit)')
  if (!flag('allow-unpushed')) {
    spawnSync('git', ['fetch', '--quiet', 'origin', branch], { cwd: repo, stdio: 'ignore' })
    const remote = spawnSync('git', ['branch', '-r', '--contains', commit], { cwd: repo, encoding: 'utf8' }).stdout.trim()
    if (!remote) throw new Error(`${commit.slice(0, 12)} is not on GitHub yet: push ${branch} first, or pass --allow-unpushed`)
  }
  const tag = tagOf(commit)
  const exists = spawnSync('gh', ['release', 'view', tag], { cwd: repo, stdio: 'ignore' }).status === 0
  if (exists && !flag('replace')) throw new Error(`${tag} is published already: pass --replace to publish this commit again`)

  const work = mkdtempSync(join(tmpdir(), 'vw-studio-'))
  try {
    const out = join(work, 'build')
    const steps = [
      ['node', [join('engine', 'podium', 'build.mjs'), ...cars.flatMap((file) => ['--car', file]), '--out', out, '--commit', commit, '--branch', branch]],
      ['tar', ['-czf', join(work, PACK), '-C', out, '.']],
      ...(exists ? [['gh', ['release', 'delete', tag, '--yes', '--cleanup-tag']]] : []),
      ['gh', ['release', 'create', tag, join(work, PACK), join(out, 'build.json'), '--target', commit, '--prerelease', '--latest=false',
        '--title', `Car Podium ${commit.slice(0, 7)} (${branch})`, '--notes', `The Car Podium as built from ${commit} on ${branch}, for voxels.world/studio. Made by deploy/studio.mjs.`]],
      ...(flag('no-deploy') ? [] : [['gh', ['workflow', 'run', 'studio.yml', '--ref', 'main', '-f', 'target=dev']]]),
    ]
    for (const [cmd, args] of steps) {
      console.log(`${dry ? '[dry-run] ' : ''}${cmd} ${args.join(' ')}`)
      if (dry && cmd !== 'node' && cmd !== 'tar') continue
      const r = spawnSync(cmd, args, { cwd: repo, stdio: 'inherit' })
      if (r.status !== 0) throw new Error(`${cmd} failed (${r.status})`)
    }
    if (dry) console.log(`built ${out}; nothing uploaded`)
    else console.log(`published ${tag}${flag('no-deploy') ? '' : '; requested a Studio staging deploy'}`)
  } finally {
    if (!dry) rmSync(work, { recursive: true, force: true })
  }
}

async function assemble() {
  const out = resolve(repo, arg('out', join('services', 'deploy', 'dist-studio')))
  const builds = []
  const local = arg('local', null)
  if (local) {
    // A folder of unpacked builds (each with its build.json), for trying the site without GitHub.
    for (const name of readdirSync(resolve(local))) {
      const dir = join(resolve(local), name)
      if (!existsSync(join(dir, 'build.json'))) continue
      const raw = JSON.parse(readFileSync(join(dir, 'build.json'), 'utf8'))
      checkBuild(dir, raw.commit)
      builds.push({ dir, time: publishedTime(raw), commit: raw.commit })
    }
  } else {
    const cache = resolve(arg('cache', join(homedir(), '.cache', 'vw-studio')))
    const release = arg('release', null), expectedDigest = arg('sha256', null)
    if ((release || expectedDigest) && (!isStudioTag(release) || !/^[0-9a-f]{64}$/.test(expectedDigest))) {
      throw new Error('pin both --release studio-<12 hex> and --sha256 <64 hex>')
    }
    const listed = JSON.parse(run('gh', ['release', 'list', '--limit', '1000', '--json', 'tagName,publishedAt,isPrerelease']))
    const tags = listed.filter((r) => r.isPrerelease && (release ? r.tagName === release : isStudioTag(r.tagName)))
      .sort((a, b) => (a.publishedAt < b.publishedAt ? 1 : -1)).slice(0, 1)
    for (const { tagName, publishedAt } of tags) {
      // Cache the archive, then verify and extract it afresh for each deployment.
      const dir = join(cache, `${tagName}-${Date.parse(publishedAt)}`), unpacked = join(dir, 'build')
      const archive = join(dir, PACK)
      if (!existsSync(archive)) {
        mkdirSync(dir, { recursive: true })
        run('gh', ['release', 'download', tagName, '--pattern', PACK, '--dir', dir])
      }
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(archive)) hash.update(chunk)
      const digest = hash.digest('hex')
      if (expectedDigest && digest !== expectedDigest) throw new Error(`Podium archive SHA-256 does not match the approved ${tagName} build`)
      console.log(`Podium archive ${tagName} SHA-256 ${digest}`)
      rmSync(unpacked, { recursive: true, force: true })
      mkdirSync(unpacked, { recursive: true })
      run('tar', ['--no-same-owner', '--no-same-permissions', '-xzf', archive, '-C', unpacked])
      const raw = JSON.parse(readFileSync(join(unpacked, 'build.json'), 'utf8'))
      if (tagOf(raw.commit) !== tagName) throw new Error(`${tagName} holds a build of ${raw.commit}`)
      checkBuild(unpacked, raw.commit)
      builds.push({ dir: unpacked, time: publishedTime(raw, publishedAt), commit: raw.commit })
    }
  }
  const made = await writeSite(out, builds, { includeWaveforms: !flag('no-waveforms') })
  console.log(`${relative(process.cwd(), out).split(sep).join('/')}: showroom ${made.commit.slice(0, 12)}, ${made.files} files, ${(made.bytes / 1048576).toFixed(1)} MB`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const what = process.argv[2]
  try {
    if (what === 'publish') await publish()
    else if (what === 'assemble') await assemble()
    else { console.log('usage: node deploy/studio.mjs publish --cars <release>/cars | --car <baked car json> | assemble [--out dir] [--local dir]'); process.exit(what ? 1 : 0) }
  } catch (err) {
    console.error(`studio: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
