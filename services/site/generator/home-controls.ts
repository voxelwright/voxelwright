// The front page's controls as markup (static/home/controls.ts makes them work, controls.css places them), and the one
// sheet they need. Two pieces of hardware in the blog's default finish: a settings unit behind a gear, top right, and
// a small radio, bottom left. Every `data-home`, `data-picture`, `data-glow`, `data-live` and `data-needs` is what
// controls.ts looks for.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { escapeHtml as e } from "../lib/html.ts";
import { BUILD_ATTRS } from "./rack.ts";
import { KIT_ROOT, trimmedHardwareCss } from "./trim-css.ts";
import { sitePath } from "../lib/paths.ts";

// The module is named at run time, so its type is said here. import() takes the URL object, which Node reads as its
// string; the types only know the string. One of the two layouts of the kit is there.
const { digitsMarkup }: { digitsMarkup: (time: string) => string } = await import(pathToFileURL(["src/core/seven-segment.ts", "browser/kit/src/core/seven-segment.js"].map((file) => path.join(KIT_ROOT, file)).find((file) => fs.existsSync(file))!) as unknown as string);

const icon = (body: string) => `<svg class="vx-craft-legend home-icon" viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
const ICONS = {
  gear: icon('<circle cx="12" cy="12" r="5.4" stroke-width="4.2"/><circle cx="12" cy="12" r="9" stroke-width="3.4" pathLength="16" stroke-dasharray="1.05 .95" stroke-dashoffset=".5" stroke-linecap="butt"/>'),
  close: icon('<path d="m6 6 12 12M18 6 6 18"/>'),
  power: icon('<path d="M12 3v8M7 6.6a7.6 7.6 0 1 0 10 0"/>'),
  next: icon('<path d="M6 5.5v13l9.5-6.5z" fill="currentColor"/><path d="M19 5v14"/>'),
  mute: icon('<path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z" fill="currentColor"/><path d="m16 9.5 5 5m0-5-5 5"/>'),
  out: icon('<path d="M9 6h9v9M18 6 6 18"/>'),
  windows: icon('<path d="M5 3.5h14v17H5zM12 3.5v17M5 12h14"/><path d="M12 12h7v8.5h-7z" fill="currentColor"/>'),
};
const LED = '<i class="vx-craft-led"></i>';
/** A key of the kit. `attrs` says what it does, `lamp` gives it one, for what stays on. */
const key = (legend: string, attrs: string, { lamp = false, className = "" }: { lamp?: boolean; className?: string } = {}) =>
  `<button class="vx-craft-key${className && ` ${className}`}" type="button" ${attrs}><span class="vx-craft-cap">${legend}</span>${lamp ? LED : ""}</button>`;
const word = (text: string) => `<span class="vx-craft-legend">${text}</span>`;
const bank = (name: string, attribute: string, choices: string[][], attrs = "") => `<fieldset class="home-set"${attrs}><legend class="vx-craft-label">${name}</legend><div class="home-bank">${
  choices.map(([id, label]) => key(word(label), `data-${attribute}="${id}" aria-pressed="false"`, { lamp: true })).join("")}</div></fieldset>`;
const fader = (input: string, at: number, ticks: number) => `<span class="vx-craft-range" style="--vx-craft-position:${at};--vx-craft-ticks:${ticks}">${input}<span class="vx-craft-scale" aria-hidden="true"></span><span class="vx-craft-track" aria-hidden="true"><span class="vx-craft-fader-thumb"></span></span></span>`;

export function homeControls(credits: readonly { name: string; url?: string }[] = []): string {
  return `<div class="home-controls" data-vx-surface="hardware"${BUILD_ATTRS}>
${key(ICONS.gear, 'data-home="settings" aria-label="Settings" aria-expanded="false" aria-controls="home-panel"', { className: "home-gear" })}
<section class="vx-craft-cheeks home-panel" id="home-panel" data-home="panel" role="dialog" aria-labelledby="home-panel-title" hidden>
<header class="home-head"><h2 class="vx-craft-title" id="home-panel-title">Settings</h2>${key(ICONS.close, 'data-home="close" aria-label="Close settings" aria-keyshortcuts="Escape"')}</header>
<div class="home-sets">
<div class="home-set"><label class="vx-craft-label" for="home-hour">Time</label><div class="home-row">${
  fader('<input type="range" id="home-hour" min="0" max="24" step="0.25" value="21.5" data-home="hour">', 0.8958, 24)}<span class="vx-craft-display home-clock" data-home="clock">${digitsMarkup("21:30")}</span></div></div>
<div class="home-set"><label class="vx-craft-label" for="home-volume">Volume</label><div class="home-row">${
  fader('<input type="range" id="home-volume" min="0" max="100" step="1" value="100" data-home="volume">', 1, 20)}${key(ICONS.mute, 'data-home="mute" aria-label="Mute" aria-pressed="false"', { lamp: true })}</div></div>
${bank("Picture", "picture", [["auto", "Auto"], ["low", "Low"], ["high", "High"]], " data-live hidden")}
${bank("Window glow", "glow", [["ambilight", "Ambient"], ["equalizer", "EQ"], ["off", "Off"]], ' data-home="glow" hidden')}
</div>
<details class="home-credits"><summary class="vx-craft-key"><span class="vx-craft-cap">${word("Credits")}</span></summary><ul class="vx-craft-well">${
  credits.map((c) => `<li>${c.url ? `<a href="${e(c.url)}" rel="noopener">${e(c.name)}</a>` : e(c.name)}</li>`).join("")}</ul></details>
</section>
<div class="vx-craft-cheeks home-dock" data-home="dock" role="group" aria-label="Radio and secrets" hidden>
<div class="home-wait" data-home="wait" hidden><span class="vx-craft-label" data-home="wait-word" role="status">Loading city</span><span class="vx-craft-meter" data-home="wait-meter" role="progressbar" aria-label="Loading the live city" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">${"<i></i>".repeat(16)}</span></div>
${key(ICONS.power + word("Radio"), 'data-home="radio" data-needs="radio" aria-pressed="false" hidden', { lamp: true, className: "home-radio" })}
<output class="vx-craft-display home-station" data-needs="radio-on" hidden><span class="vx-craft-label" data-home="station"></span><span data-home="title"></span></output>
${key(ICONS.next, 'data-home="radio-next" data-needs="radio-on" aria-label="Next station" hidden')}
<button class="vx-craft-key home-secrets" type="button" data-home="secrets" hidden><span class="vx-craft-cap">${ICONS.windows}</span><span class="vx-craft-display home-count" data-home="count"></span></button>
</div>
<section class="vx-craft-cheeks home-leave" data-home="leave" role="dialog" aria-labelledby="home-leave-word" hidden>
<p id="home-leave-word" data-home="leave-word"></p>
<div><a class="vx-craft-key" data-vx-kind="main" data-home="leave-go" href="/" target="_blank" rel="noopener"><span class="vx-craft-cap"><span class="vx-craft-legend" data-home="leave-name"></span>${ICONS.out}</span></a>${key(word("Back"), 'data-home="leave-back" aria-label="Back to the view" aria-keyshortcuts="Escape"')}</div>
</section>
</div>`;
}

/**
 * The finished sheet for the controls: controls.css and the kit's rules they use, to be inlined in the page.
 * It names one font, the blog's own Inter.
 * @param {string} base where the site is mounted (site.config.mjs `base`)
 */
export function homeControlsCss(base: string = "/"): string {
  const own = fs.readFileSync(path.resolve(import.meta.dirname, "../static/home/controls.css"), "utf8");
  // (With what controls.ts puts on the meter as it fills.)
  const states = '<div class="home-wait" data-ready><i data-next></i><span class="vx-craft-meter"><i data-next></i></span></div>';
  return trimmedHardwareCss(homeControls([{ name: "a", url: "https://a" }]) + states, own.replaceAll("url(../fonts/", `url(${sitePath(base, "/fonts/")}`));
}
