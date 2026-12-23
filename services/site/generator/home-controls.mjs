// The front page's controls as markup (static/home/controls.js makes them work, controls.css places them).
// Every `data-home`, `data-sky`, `data-picture`, `data-live` and `data-needs` is what controls.js looks for.
import { escapeHtml as e } from "./markdown.mjs";

/** @param {readonly { name: string, url?: string }[]} credits */
export function homeControls(credits = []) {
  const sky = [["light", "Light"], ["dark", "Dark"], ["sf", "SF now"]];
  const picture = [["auto", "Auto"], ["low", "Low"], ["high", "High"]];
  return `<div class="home-controls">
<button class="home-gear" type="button" data-home="settings" aria-label="Settings" aria-expanded="false" aria-controls="home-panel">Settings</button>
<section class="home-panel" id="home-panel" data-home="panel" aria-label="Settings" hidden>
<header><h2>Settings</h2><button type="button" data-home="close" aria-label="Close settings">Close</button></header>
<fieldset><legend>Sky</legend>${sky.map(([id, name]) => `<button type="button" data-sky="${id}" aria-pressed="false">${name}</button>`).join("")}</fieldset>
<label>Time <output data-home="clock"></output><input type="range" min="0" max="24" step="0.25" value="13.5" data-home="hour"></label>
<label>Volume <input type="range" min="0" max="100" step="1" value="100" data-home="volume"></label>
<button type="button" data-home="mute" aria-pressed="false">Mute</button>
<fieldset data-live><legend>Picture</legend>${picture.map(([id, name]) => `<button type="button" data-picture="${id}" aria-pressed="false">${name}</button>`).join("")}</fieldset>
<details><summary>Credits</summary><ul>${credits.map((c) => `<li>${c.url ? `<a href="${e(c.url)}">${e(c.name)}</a>` : e(c.name)}</li>`).join("")}</ul></details>
</section>
<div class="home-dock">
<button type="button" data-home="radio" data-needs="radio" aria-pressed="false" hidden>Radio</button>
<button type="button" data-home="radio-next" data-needs="radio" aria-label="Next station" hidden>Next</button>
<output data-home="station" data-needs="radio" hidden></output>
<button type="button" data-home="secrets" aria-label="Secrets found" hidden><span data-home="count"></span></button>
</div>
</div>`;
}
