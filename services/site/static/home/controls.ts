// The controls on zahynailo.dev's front page (#2288): the sky, the sound, the picture, the radio and the found secrets.
//
// This file and controls.css own how they look and move, built from the kit's hardware parts. What they control is the
// `host` that home.ts hands over. The markup is written into the page by generator/home-controls.ts, so the keys are
// there with the first paint; `mountControls` makes them work, before the live city has come and with no city at all.

import type { WindowEffect } from "../../../../engine/page/eggs-pictures.ts";
import type { Picture } from "../../../../games/voxels-world/places/sf/landing/view.ts";

/** The sign the eye stands before, and what the card asks to open. */
export interface Asking {
  readonly name: string;
  readonly href: string;
}

/** What the controls show and change. A part that has not come, or that this page does not have, is null. */
export interface HomeHost {
  sky: { readonly hour: number; setHour(hour: number): void };
  /** `volume` is 0 to 1. */
  sound: { readonly volume: number; readonly muted: boolean; set(to: { volume?: number; muted?: boolean }): void };
  picture: { readonly value: Picture; set(to: Picture): void };
  readonly glow: { readonly value: WindowEffect; set(to: WindowEffect): void } | null;
  readonly radio: { readonly on: boolean; readonly station: string; readonly title: string; toggle(): void; step(by: 1 | -1): void } | null;
  readonly secrets: { readonly found: number; readonly total: number; open(): void } | null;
  credits: readonly { name: string; url?: string }[];
  /** Whether the live city is what the page shows. */
  readonly live: boolean;
  /** How far the live city has come, 0 to 1; null when nothing is waited for. */
  readonly wait: number | null;
  readonly asking: Asking | null;
  /** Answers the card with no: the eye goes back. */
  back(): void;
  /** Has `changed` called with every change of the above. Returns what ends that. */
  subscribe(changed: () => void): () => void;
}

/** Every part of the markup the script asks for, by its `data-home` (generator/home-controls.ts writes them all). */
interface Parts {
  settings: HTMLButtonElement;
  panel: HTMLElement;
  close: HTMLButtonElement;
  hour: HTMLInputElement;
  clock: HTMLElement;
  volume: HTMLInputElement;
  mute: HTMLButtonElement;
  glow: HTMLFieldSetElement;
  dock: HTMLElement;
  wait: HTMLElement;
  "wait-word": HTMLElement;
  "wait-meter": HTMLElement;
  radio: HTMLButtonElement;
  "radio-next": HTMLButtonElement;
  station: HTMLElement;
  title: HTMLElement;
  secrets: HTMLButtonElement;
  count: HTMLElement;
  leave: HTMLElement;
  "leave-word": HTMLElement;
  "leave-name": HTMLElement;
  "leave-go": HTMLAnchorElement;
  "leave-back": HTMLButtonElement;
}

/**
 * Makes the page's controls work.
 * @param root the `.home-controls` element
 */
export function mountControls(root: HTMLElement, host: HomeHost): void {
  const q = <Name extends keyof Parts>(name: Name) => root.querySelector<Parts[Name]>(`[data-home="${name}"]`)!;
  const all = (attribute: string) => root.querySelectorAll<HTMLElement>(`[${attribute}]`);
  const panel = q("panel"), gear = q("settings"), hour = q("hour"), volume = q("volume");
  const press = (name: keyof Parts, does: () => void) => q(name).addEventListener("click", does);
  const open = (on: boolean, focus = true) => {
    panel.hidden = !on;
    gear.setAttribute("aria-expanded", String(on));
    if (focus) (on ? q("close") : gear).focus({ preventScroll: true });
  };
  // (Only this script hides the panel, with true or false: it is never "until-found".)
  press("settings", () => open(panel.hidden as boolean));
  press("close", () => open(false));
  root.addEventListener("keydown", (e) => { if (e.key === "Escape" && !panel.hidden) { e.stopPropagation(); open(false); } });
  addEventListener("pointerdown", (e) => { if (!panel.hidden && !panel.contains(e.target as Node)) open(false, false); });

  // (The markup gives each key one of the values its type has.)
  for (const b of all("data-picture")) b.addEventListener("click", () => host.picture.set(b.dataset.picture as Picture));
  for (const b of all("data-glow")) b.addEventListener("click", () => host.glow?.set(b.dataset.glow as WindowEffect));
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

  const pressed = (el: HTMLElement, on: boolean) => el.setAttribute("aria-pressed", String(on));
  // The cap stands where the hand has it while it is being moved, not where a late answer puts it.
  const slide = (input: HTMLInputElement, value: number, says: string) => {
    if (!input.matches(":active")) input.value = String(value);
    input.setAttribute("aria-valuetext", says);
    input.parentElement!.style.setProperty("--vx-craft-position", String(
      // @ts-expect-error an input's value, min and max are strings, and the minus signs make them numbers
      (input.value - input.min) / (input.max - input.min),
    ));
  };
  let shown = "";
  const showClock = (clock: string) => {
    if (clock === shown) return;
    shown = clock;
    const digits = clock.replace(":", "");
    // (A figure is a <g> of seven segments, and each names in `data-n` the digits it is lit for.)
    q("clock").querySelectorAll("g").forEach((figure, i) => {
      for (const segment of figure.children as HTMLCollectionOf<SVGElement>) segment.toggleAttribute("data-on", segment.dataset.n!.includes(digits[i]));
    });
  };
  const say = (name: keyof Parts, text: string) => { const el = q(name); if (el.textContent !== text) el.textContent = text; };

  let asked: Asking | null = null;
  const ask = (asking: Asking | null) => {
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
  const showWait = (wait: number | null) => {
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
