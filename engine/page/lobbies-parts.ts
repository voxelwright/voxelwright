// What the servers' screens are made of (lobbies.ts, lobbies-admin.ts, #2386): the few parts they share, and how they are
// laid out: one hardware console at a time, in the kit's own parts (kit/css/hardware-*.css: its keys, glass, lamps and
// light). This sheet says where they stand and how big they are.
// The measures are the design's at 1344 by 756; a desk's window scales the console from there (`zoom`, lobbies.ts
// `fit`), and a phone held upright has its own arrangement at the end.

export { plain } from './wire.ts'
/** One of the console's keys, as markup. `corner`: the key on a keyboard that does the same, etched in the cap. Every word here is this page's own. */
export const key = (words: string, cls: string, o: { corner?: string; main?: boolean; submit?: boolean; label?: string } = {}): string =>
  `<button class="vx-craft-key ${cls}" type="${o.submit ? 'submit' : 'button'}"${o.main ? ' data-vx-kind="main"' : ''}${o.label ? ` aria-label="${o.label}"` : ''}><span class="vx-craft-cap">${o.corner ? `<span class="vx-craft-corner" aria-hidden="true">${o.corner}</span>` : ''}<span class="vx-craft-legend">${words}</span></span></button>`
/** A key's words, changed. */
export const legend = (el: Element, words: string): void => { const on = el.querySelector('.vx-craft-legend'); if (on && on.textContent !== words) on.textContent = words }
/** A line that says something, or nothing. */
export const line = (el: HTMLElement, text: string, bad = false): void => { if (el.textContent !== text) el.textContent = text; if (bad && text) { el.dataset.tone = 'bad'; el.scrollIntoView({ block: 'nearest' }) } else delete el.dataset.tone }

export const LOBBIES_CSS = /* css */ `
#lobbies { position: fixed; inset: var(--seen-top, 0px) 0 auto; box-sizing: border-box; inline-size: 100vw; max-inline-size: none; block-size: var(--seen, 100dvh); max-block-size: none; margin: 0; border: 0; overflow: hidden; background: none; --vx-focus: #f5f0e8; color: var(--vx-craft-ink, #f4f3ef); font: 400 15px/1.35 var(--vx-font, system-ui, sans-serif); }
/* (Clear of the glass's own edges; the console's shadow and boards stand out of its box.) */
#lobbies { padding: max(16px, env(safe-area-inset-top)) max(16px, env(safe-area-inset-right)) max(16px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left)); }
#lobbies[open] { display: grid; grid-template: minmax(0, 1fr) / minmax(0, 1fr); place-items: center; }
#lobbies[open]:not([data-ready]) { visibility: hidden; }
#lobbies::backdrop { background: rgb(8 10 14 / 0.3); backdrop-filter: blur(5px); -webkit-backdrop-filter: blur(5px); }
#lobbies *, #lobbies *::before, #lobbies *::after { box-sizing: border-box; }
#lobbies [hidden] { display: none !important; }
#lobbies :is(p, h2, h3, ul, ol) { margin: 0; padding: 0; }
#lobbies ul { list-style: none; }
#lobbies .hush { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

/* The case: a plate between two boards, whatever finish the player has chosen. */
#lobbies .case { --edge: 20px; display: flex; flex-direction: column; inline-size: 540px; max-inline-size: 100%; max-block-size: 100%; min-block-size: 0; padding: 0 30px; border-radius: 6px; }
#lobbies .case::before, #lobbies .case::after { inline-size: 30px; inset-block: -2px; z-index: 1; }
#lobbies:not([data-vx-enclosure="graphite-walnut"]) .case { background: var(--vx-craft-plate); }
#lobbies:not([data-vx-enclosure="graphite-walnut"], [data-vx-enclosure="walnut-bronze"]) .case:is(::before, ::after) { background: var(--vx-craft-case); }
#lobbies[data-view="list"] .case { inline-size: 972px; }
#lobbies:is([data-view="card"], [data-view="out"]) .case { inline-size: 510px; --edge: 25px; }
#lobbies[data-view="admin"] .case { inline-size: 780px; }

#lobbies .top { flex: none; display: flex; align-items: center; gap: 10px; min-block-size: 82px; padding: 0 var(--edge); }
#lobbies .top h2 { flex: 1; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 700 24px/1.2 var(--vx-font); }
#lobbies .top .vx-craft-key { flex: none; block-size: 50px; inline-size: 50px; }
#lobbies .top .refresh { inline-size: 90px; }
#lobbies[data-view="list"] .top { min-block-size: 90px; }
#lobbies:is([data-view="card"], [data-view="out"]) .top { display: none; }
#lobbies .views { flex: 0 1 auto; min-block-size: 0; display: flex; flex-direction: column; }
#lobbies .views > section { min-block-size: 0; display: flex; flex-direction: column; }
/* A milled line across the plate: its shade, then its lit lip. */
#lobbies .cut { position: relative; }
#lobbies .cut::before { content: ""; position: absolute; inset: 0 0 auto; block-size: 2px; background: linear-gradient(var(--vx-light-well, #000000c4) 50%, var(--vx-light-lip, #ffffff24) 50%); }
#lobbies .line { color: var(--vx-craft-ink); }
#lobbies .line[data-tone="bad"] { color: var(--vx-craft-accent-ink, #ff7a55); }
#lobbies .line:empty { display: none; }
#lobbies .quiet { color: var(--vx-craft-quiet, #a9b1be); }

/* Keys and fields. */
#lobbies .vx-craft-key { font-size: 14px; }
#lobbies .vx-craft-legend { white-space: nowrap; }
/* (In px, as all of it is: the game's own root is smaller than the kit's rem takes it for.) */
#lobbies .vx-craft-corner { font-size: 11px; }
/* (A small cap has no room for a column beside its legend: the shortcut stands over it.) */
@media (pointer: fine) {
  #lobbies :is(.top, .foot, .join-foot) .vx-craft-cap:has(> .vx-craft-corner) { grid-template: 11px 1fr / 1fr; row-gap: 0; padding: 3px 5px 2px; }
  #lobbies :is(.top, .foot, .join-foot) .vx-craft-corner ~ .vx-craft-legend { grid-column: 1; }
}
#lobbies .vx-craft-key svg { display: block; inline-size: 15px; block-size: 15px; }
#lobbies input.vx-craft-display { appearance: none; display: block; inline-size: 100%; block-size: 50px; padding: 0 16px; border: 0; border-radius: 6px; font: 400 18px/1.2 var(--vx-font); color: #f2f3f4; }
#lobbies input.vx-craft-display::placeholder { color: #a5a9b0; opacity: 0.86; }
#lobbies input.vx-craft-display:focus { outline: 2px solid var(--vx-focus, #f5f0e8); outline-offset: 0; }
#lobbies input[aria-invalid="true"], #lobbies input[aria-invalid="true"]:focus { outline: 2px solid var(--vx-craft-accent, #ff4f24); outline-offset: 0; }
#lobbies input:disabled { opacity: 0.55; }
#lobbies .plain { appearance: none; border: 0; background: none; padding: 0 4px; min-block-size: 44px; min-inline-size: 44px; font: 400 14px/1.2 var(--vx-font); color: var(--vx-craft-quiet, #a9b1be); cursor: pointer; }
#lobbies .plain:hover { color: var(--vx-craft-ink); }
#lobbies .plain:focus-visible { outline: 2px solid var(--vx-focus, #f5f0e8); outline-offset: 2px; }

/* The list. */
#lobbies section[data-view="list"] { display: grid; grid-template: "rows rows" minmax(0, auto) "say say" auto "find join" auto / minmax(0, 1fr) auto; }
#lobbies .rows-form { grid-area: rows; min-block-size: 0; display: flex; padding: 16px 17px 14px; }
#lobbies .vx-craft-aperture { position: relative; flex: 1; min-inline-size: 0; block-size: 322px; max-block-size: 100%; display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0; padding: 12px 12px 12px 14px; border-radius: 10px; border: 5px solid; border-color: #0a0b0d #26282d #3b3e44 #141619; }
#lobbies .rows { min-block-size: 0; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: none; display: flex; flex-direction: column; gap: 8px; padding: 1px 2px 3px; }
#lobbies .rows::-webkit-scrollbar { display: none; }
#lobbies .rail { position: relative; inline-size: 8px; margin: 2px 0 2px 8px; border-radius: 4px; background: #08090b; touch-action: none; cursor: pointer; }
#lobbies .rail > i { position: absolute; inset: 0 0 auto; block-size: var(--esc-thumb-size, 40px); translate: 0 var(--esc-thumb-at, 0px); border-radius: 4px; background: var(--vx-craft-carriage, linear-gradient(90deg, #5d636b, #a2a8ac 40%, #565d65)); touch-action: none; cursor: grab; }
#lobbies .rail[data-scrollable="false"] { cursor: default; }
#lobbies .rail[data-scrollable="false"] > i { visibility: hidden; }
#lobbies .rows > label { position: relative; flex: none; display: grid; grid-template-columns: 8px minmax(0, 1fr) auto; align-items: center; gap: 0 15px; min-block-size: 64px; padding: 0 13px 0 14px; border-radius: 7px; background: linear-gradient(#303338, #25282c); color: #f4f3ef; --vx-light-lip: #ffffff24; --vx-depth: 3px; box-shadow: var(--vx-raised); cursor: pointer; }
#lobbies .rows input { position: absolute; inset: 0; inline-size: 100%; block-size: 100%; margin: 0; opacity: 0; cursor: inherit; }
#lobbies .rows .vx-craft-led { inline-size: 8px; block-size: 36px; border-radius: 4px; --vx-lamp: var(--vx-craft-accent, #ff4f24); }
#lobbies .rows input:checked ~ .vx-craft-led { --vx-on: 1; }
#lobbies .rows label:has(input:checked) { background: linear-gradient(#3a3b3f, #2d2c2f); }
#lobbies .rows label:has(input:focus-visible) { outline: 2px solid #f5f0e8; outline-offset: -2px; }
#lobbies .rows .who { min-inline-size: 0; display: grid; gap: 1px; }
#lobbies .rows .nm { display: flex; align-items: center; gap: 8px; min-inline-size: 0; font: 600 18px/1.2 var(--vx-font); }
#lobbies .rows .nm b { font-weight: inherit; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#lobbies .rows .nm svg { display: none; }
#lobbies .rows .ab { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 15px; line-height: 1.3; color: #a9b1be; }
#lobbies .rows .strip { display: flex; align-items: stretch; block-size: 40px; min-inline-size: 212px; padding: 0 2px; font: 400 15px/1 var(--vx-mono, monospace); white-space: pre; border-radius: 5px; }
#lobbies .rows .strip > span { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 0 13px; position: relative; }
#lobbies .rows .strip > span + span::before { content: ""; position: absolute; inset: 10px auto 10px 0; inline-size: 1px; background: #ffffff26; }
#lobbies .rows .strip .ac { flex: 1; justify-content: flex-start; }
#lobbies .rows .strip .of { min-inline-size: 75px; }
#lobbies .rows .strip .ms { min-inline-size: 76px; }
#lobbies .rows svg { flex: none; inline-size: 13px; block-size: 16px; opacity: 0.72; }
#lobbies .rows label[data-off] { cursor: default; background: #222428; }
#lobbies .rows label[data-off] > :not(input) { opacity: 0.45; }
#lobbies .rows .empty { margin: auto; padding: 24px; text-align: center; font: 400 17px/1.4 var(--vx-mono, monospace); color: #d9dde3; }
#lobbies .list-line { grid-area: say; padding: 0 var(--edge) 12px; }
#lobbies .find { grid-area: find; display: flex; align-items: center; gap: 13px; padding: 17px 0 21px var(--edge); }
#lobbies .find input { inline-size: 481px; flex: 0 1 481px; min-inline-size: 0; }
#lobbies .find .vx-craft-key { inline-size: 52px; block-size: 52px; flex: none; }
#lobbies .find .k-host { margin-inline: auto 14px; }
#lobbies .join-foot { grid-area: join; display: flex; align-items: center; padding: 17px var(--edge) 21px 0; }
#lobbies .join-foot .vx-craft-key { inline-size: 105px; block-size: 52px; }

/* The card, and what stands in its place when the line drops. */
#lobbies .card-form, #lobbies section[data-view="out"] { flex: 0 1 auto; min-block-size: 0; overflow-y: auto; scrollbar-width: none; display: flex; flex-direction: column; padding: 26px var(--edge); }
#lobbies .to { font: 700 27px/1.25 var(--vx-font); overflow-wrap: anywhere; }
#lobbies .about { font-size: 18px; line-height: 1.35; color: var(--vx-craft-quiet, #a9b1be); overflow-wrap: anywhere; }
#lobbies .readout { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 16px; block-size: 48px; margin-block-start: 22px; padding: 0 18px; border-radius: 6px; font: 400 18.5px/1 var(--vx-mono, monospace); white-space: nowrap; }
#lobbies .fields { display: grid; gap: 20px; margin-block-start: 25px; padding-block-start: 24px; }
#lobbies .fields label { display: block; margin-block-end: 9px; font-size: 18px; line-height: 1.2; color: var(--vx-craft-quiet, #a9b1be); }
/* Who one is: the body worn, on the glass, beside the name it goes by; under the name, what steps it. */
#lobbies .nm-field { display: grid; grid-template: "face label" auto "face name" 50px "face pick" 57px / 128px minmax(0, 1fr); column-gap: 16px; }
#lobbies .nm-field > label { grid-area: label; }
#lobbies .nm-field > input { grid-area: name; }
#lobbies .face { display: contents; }
#lobbies .face-glass { grid-area: face; position: relative; display: block; min-block-size: 0; padding: 0; border-radius: 7px; overflow: hidden; }
/* (Lit a little from behind, so that dark hair stands off the glass.) */
#lobbies .face-glass img { position: absolute; inset: 2px; inline-size: calc(100% - 4px); block-size: calc(100% - 4px); border-radius: 5px; object-fit: cover; object-position: 50% 0; background: radial-gradient(circle at 50% 36%, #46505c, #1b1f25 74%); user-select: none; -webkit-user-select: none; }
#lobbies .face-glass:focus-visible { outline: 2px solid var(--vx-focus, #f5f0e8); outline-offset: 0; }
#lobbies .face-glass[aria-disabled="true"] { opacity: 0.55; }
#lobbies .face-says { grid-area: pick; justify-self: center; align-self: end; display: grid; align-content: center; block-size: 44px; inline-size: calc(100% - 108px); text-align: center; }
#lobbies .face-says b { font: 600 15.5px/1.15 var(--vx-font); text-wrap: balance; }
#lobbies .face-says span { font: 400 12.5px/1.3 var(--vx-mono, monospace); color: var(--vx-craft-quiet, #a9b1be); }
#lobbies .nm-field .vx-craft-key { grid-area: pick; align-self: end; block-size: 44px; inline-size: 50px; font-size: 21px; }
#lobbies .face-next { justify-self: end; }
#lobbies .join-line { font-size: 16px; line-height: 1.35; }
#lobbies .fields .pw-line { margin-block-start: 8px; }
#lobbies .card-form > .join-line { margin-block-start: 22px; }
#lobbies .foot { flex: none; display: flex; gap: 14px; margin-block-start: 24px; }
#lobbies .foot .vx-craft-key { block-size: 72px; font-size: 18px; font-weight: 500; flex: 0 0 128px; }
#lobbies .foot .vx-craft-key.wide { flex: 1 1 0; }
#lobbies .foot .vx-craft-corner { font-size: 12.5px; }
#lobbies .out-line { margin-block-start: 14px; font-size: 18px; }

/* In a server. */
#lobbies .part { padding: 16px var(--edge); }
#lobbies .part h3, #lobbies .part .count { font: 400 15px/1.3 var(--vx-font); color: var(--vx-craft-quiet, #a9b1be); }
#lobbies .phrase { appearance: none; border: 0; container-type: inline-size; display: grid; align-content: center; justify-items: center; gap: 4px; inline-size: 100%; min-block-size: 111px; margin-block-start: 9px; padding: 10px; border-radius: 7px; cursor: pointer; user-select: text; -webkit-user-select: text; }
/* (As big as its letters leave room for: a mono letter is 0.6 of its size wide.) */
#lobbies .phrase b { font: 700 min(30px, calc(100cqi / (var(--letters, 21) * 0.61)))/1.2 var(--vx-mono, monospace); white-space: nowrap; }
#lobbies .phrase span { font: 400 14px/1.3 var(--vx-mono, monospace); color: #a9b1be; overflow-wrap: anywhere; }
#lobbies .phrase:focus-visible { outline: 2px solid var(--vx-focus, #f5f0e8); outline-offset: 1px; }
#lobbies .give { display: flex; gap: 12px; margin-block-start: 14px; }
#lobbies .give .vx-craft-key { block-size: 52px; font-size: 16px; font-weight: 500; flex: 1 1 0; }
#lobbies .give .vx-craft-corner { font-size: 12px; }
#lobbies .give .vx-craft-key[data-vx-kind="main"] { flex: 1 1 auto; }
#lobbies .give .vx-craft-key + .vx-craft-key:not([data-vx-kind="main"]) { flex: 0 1 150px; }
#lobbies .who-head { display: flex; justify-content: space-between; }
#lobbies .roster { flex: 0 1 auto; min-block-size: 0; display: flex; flex-direction: column; }
#lobbies .people { margin-block-start: 8px; min-block-size: 44px; max-block-size: 164px; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: #565d65 transparent; border-radius: 6px; padding: 1px 0; }
#lobbies .people li { display: flex; align-items: center; block-size: 40px; padding: 0 14px; font-size: 16px; overflow: hidden; white-space: nowrap; }
#lobbies .people li + li { border-block-start: 1px solid #ffffff1a; }
#lobbies .people li span { overflow: hidden; text-overflow: ellipsis; }
#lobbies .people li i { font-style: normal; color: #a9b1be; margin-inline-start: 6px; }
#lobbies .told { padding: 0 var(--edge) 14px; font-size: 14px; color: var(--vx-craft-quiet, #a9b1be); overflow-wrap: anywhere; }
#lobbies .told:empty { display: none; }
#lobbies .last { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 16px var(--edge) 18px; }
#lobbies .last .vx-craft-key { block-size: 50px; min-inline-size: 122px; padding-inline: 3px; font-size: 16px; font-weight: 500; }

/* An admin's controls, and how to host: plain rows of the same parts. */
#lobbies :is(section[data-view="admin"], section[data-view="host"]) { overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: #565d65 transparent; padding: 18px var(--edge) 22px; gap: 14px; }
#lobbies .admin { display: grid; grid-template-columns: 1fr 1fr; gap: 20px 28px; align-items: start; }
#lobbies .admin .col { display: grid; gap: 20px; min-inline-size: 0; }
#lobbies .admin .col > div { display: grid; gap: 8px; min-inline-size: 0; }
#lobbies .admin h3 { font: 400 15px/1.3 var(--vx-font); color: var(--vx-craft-quiet, #a9b1be); }
#lobbies :is(.admin, .am) input.vx-craft-display { block-size: 44px; font-size: 16px; padding: 0 12px; }
#lobbies :is(.admin, .am) .vx-craft-key { block-size: 44px; min-inline-size: 44px; padding-inline: 3px; flex: none; }
#lobbies .key { display: flex; gap: 8px; }
#lobbies .key input.vx-craft-display { flex: 1; min-inline-size: 0; }
#lobbies .players li, #lobbies .bans li { display: flex; align-items: center; gap: 8px; min-block-size: 48px; }
#lobbies .players li > span, #lobbies .bans li > span { flex: 1; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#lobbies .players .tag { color: var(--vx-craft-quiet, #a9b1be); }
#lobbies .build { display: flex; flex-wrap: wrap; gap: 4px 18px; }
#lobbies .build label { display: flex; align-items: center; gap: 8px; min-block-size: 44px; cursor: pointer; }
#lobbies .build input { accent-color: var(--vx-craft-accent, #ff4f24); inline-size: 18px; block-size: 18px; margin: 0; }
#lobbies .done { font-size: 14px; }
#lobbies .done:empty { display: none; }
#lobbies .done[data-tone="bad"] { color: var(--vx-craft-accent-ink, #ff7a55); }
#lobbies pre { flex: none; margin: 0; padding: 14px 16px; overflow-x: auto; scrollbar-width: thin; scrollbar-color: #565d65 transparent; font: 400 13px/1.55 var(--vx-mono, monospace); border-radius: 6px; }

/* A window too short for the console at its size: what does not fit scrolls inside it, and its keys stay. */
@media (max-height: 560px) {
  #lobbies { padding-block: 6px; }
  #lobbies .top, #lobbies[data-view="list"] .top { min-block-size: 60px; }
  #lobbies .top .vx-craft-key { block-size: 48px; }
  #lobbies .rows-form { padding-block: 8px; }
  #lobbies .find, #lobbies .join-foot { padding-block: 8px 10px; }
  #lobbies .card-form, #lobbies section[data-view="out"] { padding-block: 14px; }
  #lobbies .readout { margin-block-start: 12px; }
  #lobbies .fields { margin-block-start: 14px; padding-block-start: 12px; }
  #lobbies .foot { margin-block-start: 14px; }
  #lobbies .foot .vx-craft-key { block-size: 52px; }
  #lobbies section[data-view="here"] { overflow-y: auto; scrollbar-width: none; }
  #lobbies section[data-view="here"] > * { flex: none; }
}

/* (Its two fields side by side, where each has room for its words.) */
@media (max-height: 560px) and (min-width: 641px) {
  #lobbies .fields:has(.pw:not([hidden])) { grid-template-columns: 1.55fr 1fr; }
  #lobbies[data-view="card"] .case { inline-size: 660px; }
}

/* A phone, either way up: the character's name on the foot of the glass, for its keys want the room beside it. */
@media (max-width: 640px), (max-height: 560px) {
  #lobbies .nm-field { grid-template: "face label label" auto "face name name" 50px "face prev next" 57px / 118px 1fr 1fr; column-gap: 12px; }
  #lobbies .nm-field .vx-craft-key { grid-area: prev; justify-self: stretch; inline-size: auto; block-size: 48px; }
  #lobbies .nm-field .face-next { grid-area: next; }
  #lobbies .face-says { grid-area: face; z-index: 1; align-self: end; inline-size: calc(100% - 4px); margin: 0 2px 2px; block-size: auto; padding: 18px 4px 5px; border-radius: 0 0 5px 5px; background: linear-gradient(#0d0f1200, #0d0f12e0 44%); pointer-events: none; }
  #lobbies .face-says b { font-size: 12.5px; color: #f4f3ef; }
  #lobbies .face-says span { display: none; }
}

/* A phone held upright. */
@media (max-width: 640px) {
  #lobbies { padding-inline: max(22px, env(safe-area-inset-left)); }
  #lobbies .case, #lobbies:is([data-view]) .case { inline-size: 100%; padding: 0 21px; --edge: 12px; }
  #lobbies .case::before, #lobbies .case::after { inline-size: 21px; }
  #lobbies .top, #lobbies[data-view="list"] .top { min-block-size: 62px; gap: 7px; }
  #lobbies .top h2 { font-size: 19px; }
  #lobbies .top .vx-craft-key, #lobbies .top .refresh { inline-size: 48px; block-size: 48px; }
  #lobbies section[data-view="list"] { grid-template: "find" auto "rows" minmax(0, 1fr) "say" auto "join" auto / minmax(0, 1fr); }
  #lobbies .find { padding: 11px var(--edge) 12px; gap: 9px; }
  #lobbies .rows-form { position: relative; }
  #lobbies .rows-form::before { content: ""; position: absolute; inset: 0 0 auto; block-size: 2px; background: linear-gradient(var(--vx-light-well, #000000c4) 50%, var(--vx-light-lip, #ffffff24) 50%); }
  #lobbies .find input { block-size: 48px; padding: 0 13px; font-size: 16px; flex: 1; }
  #lobbies .find .vx-craft-key { inline-size: 48px; block-size: 48px; }
  #lobbies .find .k-host { display: none; }
  #lobbies .rows-form { padding: 12px 10px 11px; }
  #lobbies .vx-craft-aperture { block-size: 366px; padding: 9px 9px 9px 9px; border-width: 3px; border-radius: 7px; }
  #lobbies .rows { gap: 11px; }
  #lobbies .rows > label { min-block-size: 74px; padding: 0 13px 0 11px; gap: 0 10px; }
  #lobbies .rows .nm { font-size: 16px; }
  #lobbies .rows .nm svg { display: block; inline-size: 11px; block-size: 13px; }
  #lobbies .rows .ab { font-size: 13.5px; margin-block-start: 2px; }
  #lobbies .rows .strip { min-inline-size: 0; block-size: auto; flex-direction: column; align-items: flex-end; gap: 4px; padding: 0; background: none; box-shadow: none; font: 600 15px/1.2 var(--vx-font); }
  #lobbies .rows .strip > span { padding: 0; min-inline-size: 0 !important; }
  #lobbies .rows .strip > span + span::before, #lobbies .rows .strip .ac:not([data-full]) { display: none; }
  #lobbies .rows .strip .ac { flex: none; }
  /* (Three lines where it is full: they need a taller row.) */
  #lobbies .rows > label:has(.ac[data-full]) { min-block-size: 88px; }
  #lobbies .rows .strip .ms { font-weight: 400; font-size: 13px; color: #a9b1be; }
  #lobbies .rail { margin-inline-start: 9px; inline-size: 5px; }
  #lobbies .join-foot { padding: 12px var(--edge) 13px; }
  #lobbies .join-foot .vx-craft-key { inline-size: 100%; block-size: 56px; font-size: 16px; font-weight: 500; }
  #lobbies .card-form, #lobbies section[data-view="out"] { padding: 22px 16px 17px; }
  #lobbies .to { font-size: 21px; }
  #lobbies .about { font-size: 14px; }
  #lobbies .readout { block-size: 34px; margin-block-start: 15px; padding: 0 10px; font-size: 13.5px; }
  #lobbies .fields { margin-block-start: 14px; padding-block-start: 16px; gap: 13px; }
  #lobbies .fields label { font-size: 13px; margin-block-end: 6px; }
  #lobbies .fields input.vx-craft-display { block-size: 48px; font-size: 16px; padding: 0 11px; }
  #lobbies .nm-field { grid-template-rows: auto 48px 57px; grid-template-columns: 108px 1fr 1fr; column-gap: 11px; }
  #lobbies .join-line { font-size: 14px; }
  #lobbies .foot { gap: 11px; margin-block-start: 17px; }
  #lobbies .foot .vx-craft-key { block-size: 50px; font-size: 14px; font-weight: 600; flex-basis: 94px; }
  #lobbies .part { padding-block: 16px 14px; }
  #lobbies .part h3, #lobbies .part .count { font-size: 13px; }
  #lobbies .phrase { min-block-size: 117px; }
  #lobbies .phrase span { font: 400 12.5px/1.3 var(--vx-font); }
  #lobbies .give { gap: 9px; }
  #lobbies .give .vx-craft-key { block-size: 50px; font-size: 14px; font-weight: 600; }
  #lobbies .give .vx-craft-key + .vx-craft-key:not([data-vx-kind="main"]) { flex-basis: 108px; }
  #lobbies .people { max-block-size: 164px; }
  #lobbies .people li { block-size: 53px; font-size: 15px; font-weight: 600; }
  #lobbies .last { flex-direction: column; align-items: stretch; gap: 4px; padding-block: 13px; }
  #lobbies .last .vx-craft-key { font-size: 14px; font-weight: 600; }
  #lobbies .admin { grid-template-columns: 1fr; }
}

/* In a server: whose it is and how many are here, always, in the corner; pressed, the way to invite friends. */
#lobby-tag { position: fixed; z-index: 5; left: max(24px, env(safe-area-inset-left)); top: max(24px, env(safe-area-inset-top)); max-inline-size: min(420px, calc(100vw - 140px)); min-block-size: 44px; }
/* (Settings has its own words in that corner.) */
html:has(#realm-sky:not([hidden])) #lobby-tag { visibility: hidden; }
#lobby-tag .lamp { flex: none; inline-size: 8px; block-size: 8px; background: var(--vx-leaf, #23a84b); box-shadow: 0 0 6px var(--vx-leaf, #23a84b); }
#lobby-tag .lamp.off { background: var(--vx-brick, #e0331f); box-shadow: none; }
#lobby-tag .nm { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-inline-size: 0; }
#lobby-tag .q { flex: none; opacity: 0.72; }
@media (pointer: coarse) { #lobby-tag .way { display: none; } #lobby-tag { max-inline-size: calc(100vw - 170px); } }
`
