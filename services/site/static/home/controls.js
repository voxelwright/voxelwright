// The controls on zahynailo.dev's front page (#2288): the sky, the sound, the picture, the radio and the found secrets.
//
// This file and controls.css own how they look and move, built from the kit's hardware parts. What they control is the
// `host` that home.js hands over. The markup is written into the page by generator/home-controls.mjs, so the keys are
// there with the first paint; `mountControls` makes them work, before the live city has come and with no city at all.

/**
 * @typedef {object} HomeHost
 * @property {{ readonly hour: number, setHour(hour: number): void }} sky
 *   `hour` is 0 to 24, as it is shown. Before the city is live, `setHour` picks the still nearest that hour.
 * @property {{ readonly volume: number, readonly muted: boolean, set(to: { volume?: number, muted?: boolean }): void }} sound
 * @property {{ readonly value: "auto" | "low" | "high", set(to: "auto" | "low" | "high"): void }} picture
 * @property {{ readonly value: "ambilight" | "equalizer" | "off", set(to: "ambilight" | "equalizer" | "off"): void } | null} glow
 *   What the windows below a playing video show; null until there are videos to play.
 * @property {{ readonly on: boolean, readonly station: string, readonly title: string, toggle(): void, step(by: 1 | -1): void } | null} radio
 *   null until the live city brings it, and for good where there is none.
 * @property {{ readonly found: number, readonly total: number, open(): void } | null} secrets  null as `radio` is.
 * @property {readonly { name: string, url?: string }[]} credits
 * @property {boolean} live  Whether the city is drawn live (else the still is the page: hide what only a live city has).
 * @property {number | null} wait  How far the live city has come, 0 to 1 (1: it is all there); null when nothing is waited for.
 * @property {{ readonly name: string, readonly href: string } | null} asking  The sign the eye stands before: a card asks whether to open it.
 * @property {() => void} back  Back from that sign to the view.
 * @property {(changed: () => void) => () => void} subscribe  Called whenever anything above changed.
 */

/**
 * Makes the page's controls work.
 * @param {HTMLElement} root the `.home-controls` element
 * @param {HomeHost} host
 */
export function mountControls(root, host) {
  const q = (name) => root.querySelector(`[data-home="${name}"]`);
  const all = (attribute) => root.querySelectorAll(`[${attribute}]`);
  const panel = q("panel"), gear = q("settings"), hour = q("hour"), volume = q("volume");
  const press = (name, does) => q(name).addEventListener("click", does);
  const open = (on, focus = true) => {
    panel.hidden = !on;
    gear.setAttribute("aria-expanded", String(on));
    if (focus) (on ? q("close") : gear).focus({ preventScroll: true });
  };
  press("settings", () => open(panel.hidden));
  press("close", () => open(false));
  root.addEventListener("keydown", (e) => { if (e.key === "Escape" && !panel.hidden) { e.stopPropagation(); open(false); } });
  addEventListener("pointerdown", (e) => { if (!panel.hidden && !panel.contains(e.target)) open(false, false); });

  for (const b of all("data-picture")) b.addEventListener("click", () => host.picture.set(b.dataset.picture));
  for (const b of all("data-glow")) b.addEventListener("click", () => host.glow?.set(b.dataset.glow));
  hour.addEventListener("input", () => host.sky.setHour(Number(hour.value)));
  volume.addEventListener("input", () => host.sound.set({ volume: Number(volume.value) / 100, muted: false }));
  press("mute", () => host.sound.set({ muted: !host.sound.muted }));
  press("radio", () => host.radio?.toggle());
  press("radio-next", () => host.radio?.step(1));
  press("secrets", () => host.secrets?.open());
  press("leave-back", () => host.back());
  addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !host.asking || !panel.hidden) return;
    e.preventDefault();
    e.stopPropagation();
    host.back();
  }, true);

  const pressed = (el, on) => el.setAttribute("aria-pressed", String(on));
  // The cap stands where the hand has it while it is being moved, not where a late answer puts it.
  const slide = (input, value, says) => {
    if (!input.matches(":active")) input.value = String(value);
    input.setAttribute("aria-valuetext", says);
    input.parentElement.style.setProperty("--vx-craft-position", String((input.value - input.min) / (input.max - input.min)));
  };
  let shown = "";
  const showClock = (clock) => {
    if (clock === shown) return;
    shown = clock;
    const digits = clock.replace(":", "");
    q("clock").querySelectorAll("g").forEach((figure, i) => {
      for (const segment of figure.children) segment.toggleAttribute("data-on", segment.dataset.n.includes(digits[i]));
    });
  };
  const say = (name, text) => { const el = q(name); if (el.textContent !== text) el.textContent = text; };

  let asked = null;
  const ask = (asking) => {
    if (asking === asked) return;
    asked = asking;
    q("leave").hidden = !asking;
    if (!asking) return;
    say("leave-word", `Open ${asking.name} in a new tab?`);
    say("leave-name", `Open ${asking.name}`);
    q("leave-go").href = asking.href;
    q("leave-go").focus({ preventScroll: true });
  };
  const lamps = [...q("wait-meter").children];
  const showWait = (wait) => {
    q("wait").hidden = wait === null;
    if (wait === null) return;
    const lit = Math.floor(wait * lamps.length), ready = wait >= 1;
    lamps.forEach((lamp, i) => { lamp.toggleAttribute("data-on", i < lit); lamp.toggleAttribute("data-next", i === lit); });
    q("wait").toggleAttribute("data-ready", ready);
    q("wait-meter").setAttribute("aria-valuenow", String(Math.round(wait * 100)));
    say("wait-word", ready ? "Ready" : "Loading city");
  };

  const sync = () => {
    const { sky, sound, picture, glow, live, wait } = host;
    // (The keys take the meter's place when it is done, all at once.)
    const radio = wait === null ? host.radio : null, secrets = wait === null ? host.secrets : null;
    showWait(wait);
    ask(host.asking);
    for (const b of all("data-picture")) pressed(b, b.dataset.picture === picture.value);
    q("glow").hidden = !glow;
    for (const b of all("data-glow")) pressed(b, b.dataset.glow === glow?.value);
    const minutes = Math.round(sky.hour * 60) % 1440;
    const clock = [Math.floor(minutes / 60), minutes % 60].map((n) => String(n).padStart(2, "0")).join(":");
    slide(hour, sky.hour, clock);
    showClock(clock);
    const percent = Math.round(sound.volume * 100);
    slide(volume, percent, sound.muted ? "Muted" : `${percent}%`);
    pressed(q("mute"), sound.muted);
    for (const el of all("data-live")) el.hidden = !live;
    for (const el of all("data-needs")) el.hidden = !(el.dataset.needs === "radio" ? radio : radio?.on);
    pressed(q("radio"), !!radio?.on);
    say("station", radio?.on ? radio.station : "");
    say("title", radio?.on ? radio.title : "");
    q("secrets").hidden = !secrets;
    if (secrets) {
      say("count", `${secrets.found}/${secrets.total}`);
      q("secrets").setAttribute("aria-label", `Windows found: ${secrets.found} of ${secrets.total}`);
    }
    q("dock").hidden = wait === null && !radio && !secrets;
  };
  host.subscribe(sync);
  sync();
}
