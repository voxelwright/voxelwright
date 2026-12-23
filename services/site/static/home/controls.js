// The controls on zahynailo.dev's front page (#2288): the sky, the sound, the picture, the radio and the found secrets.
//
// This file and controls.css own how they look and move, built from the kit's hardware parts. What they control is the
// `host` that home.js hands over. The markup is written into the page by generator/home-controls.mjs, so the keys are
// there with the first paint; `mountControls` makes them work, before the live city has come and with no city at all.

/**
 * @typedef {"light" | "dark" | "sf"} SkyMode
 * @typedef {object} HomeHost
 * @property {{ readonly mode: SkyMode | null, readonly hour: number, choose(mode: SkyMode): void, setHour(hour: number): void }} sky
 *   `mode` is null for the city's own light and once the hour was set by hand. `hour` is 0 to 24, as it is shown.
 *   Before the city is live, `choose` changes the still; `setHour` picks the still nearest that hour.
 * @property {{ readonly volume: number, readonly muted: boolean, set(to: { volume?: number, muted?: boolean }): void }} sound
 * @property {{ readonly value: "auto" | "low" | "high", set(to: "auto" | "low" | "high"): void }} picture
 * @property {{ readonly on: boolean, readonly station: string, readonly title: string, toggle(): void, step(by: 1 | -1): void } | null} radio
 *   null until the live city brings it, and for good where there is none.
 * @property {{ readonly found: number, readonly total: number, open(): void } | null} secrets  null as `radio` is.
 * @property {readonly { name: string, url?: string }[]} credits
 * @property {boolean} live  Whether the city is drawn live (else the still is the page: hide what only a live city has).
 * @property {(changed: () => void) => () => void} subscribe  Called whenever anything above changed.
 */

/**
 * Makes the page's controls work.
 * @param {HTMLElement} root the `.home-controls` element
 * @param {HomeHost} host
 */
export function mountControls(root, host) {
  const q = (s) => root.querySelector(s);
  const panel = q("[data-home=panel]"), gear = q("[data-home=settings]");
  const open = (on) => {
    panel.hidden = !on;
    gear.setAttribute("aria-expanded", String(on));
    (on ? panel.querySelector("button, input") : gear).focus({ preventScroll: true });
  };
  gear.addEventListener("click", () => open(panel.hidden));
  q("[data-home=close]").addEventListener("click", () => open(false));
  root.addEventListener("keydown", (e) => { if (e.key === "Escape" && !panel.hidden) { e.stopPropagation(); open(false); } });
  addEventListener("pointerdown", (e) => { if (!panel.hidden && !root.contains(e.target)) { panel.hidden = true; gear.setAttribute("aria-expanded", "false"); } });

  for (const b of root.querySelectorAll("[data-sky]")) b.addEventListener("click", () => host.sky.choose(b.dataset.sky));
  q("[data-home=hour]").addEventListener("input", (e) => host.sky.setHour(Number(e.target.value)));
  q("[data-home=volume]").addEventListener("input", (e) => host.sound.set({ volume: Number(e.target.value) / 100, muted: false }));
  q("[data-home=mute]").addEventListener("click", () => host.sound.set({ muted: !host.sound.muted }));
  for (const b of root.querySelectorAll("[data-picture]")) b.addEventListener("click", () => host.picture.set(b.dataset.picture));
  q("[data-home=radio]").addEventListener("click", () => host.radio?.toggle());
  q("[data-home=radio-next]").addEventListener("click", () => host.radio?.step(1));
  q("[data-home=secrets]").addEventListener("click", () => host.secrets?.open());

  const sync = () => {
    for (const b of root.querySelectorAll("[data-sky]")) b.setAttribute("aria-pressed", String(b.dataset.sky === host.sky.mode));
    for (const b of root.querySelectorAll("[data-picture]")) b.setAttribute("aria-pressed", String(b.dataset.picture === host.picture.value));
    const hour = q("[data-home=hour]"), minutes = Math.round(host.sky.hour * 60) % 1440;
    const clock = `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
    if (document.activeElement !== hour) hour.value = String(host.sky.hour);
    hour.setAttribute("aria-valuetext", clock);
    q("[data-home=clock]").textContent = clock;
    q("[data-home=volume]").value = String(Math.round(host.sound.volume * 100));
    q("[data-home=mute]").setAttribute("aria-pressed", String(host.sound.muted));
    for (const el of root.querySelectorAll("[data-live]")) el.hidden = !host.live;
    for (const el of root.querySelectorAll("[data-needs=radio]")) el.hidden = !host.radio;
    if (host.radio) {
      q("[data-home=radio]").setAttribute("aria-pressed", String(host.radio.on));
      q("[data-home=station]").textContent = host.radio.on ? host.radio.title || host.radio.station : "";
    }
    q("[data-home=secrets]").hidden = !host.secrets;
    if (host.secrets) q("[data-home=count]").textContent = `${host.secrets.found}/${host.secrets.total}`;
  };
  host.subscribe(sync);
  sync();
}
