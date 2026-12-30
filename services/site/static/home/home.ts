// zahynailo.dev's front page (#2288, #708). The page is whole without this file: a still of San Francisco from Ina
// Coolbrith Park with its signs as links (generator/home.ts). This makes the controls work and, where the browser can,
// brings the live city in behind the still: the engine's view (games/voxels-world/places/sf/landing/view.ts), named by
// `<html data-view>` where the deploy found one built (services/deploy/landing.ts).
//
// The order is the point: the still paints first, nothing of the engine is asked for before it has, the fog says how
// far the city has come, and the canvas is shown only once it holds the same picture as the still, lit signs and all.
// What is found later (windows, planes' jokes) and the radio are asked for when the city is whole and the page idle.
import { mountControls } from "./controls.ts";
import { fog as makeFog } from "./fog.ts";
import { HOURS, stillAt } from "./sky.ts";
import type { WindowEffect } from "../../../../engine/page/eggs-pictures.ts";
import type { Extras } from "../../../../games/voxels-world/places/sf/landing/extras.ts";
import type { LiveView, Picture } from "../../../../games/voxels-world/places/sf/landing/view.ts";
import type { Asking, HomeHost } from "./controls.ts";
import type { Veil } from "./fog.ts";
import type { Still } from "./sky.ts";

/** What `view-<hash>.json` holds (engine/sf/landing.ts `writeLanding`). */
interface ViewRecord {
  /** The address of the live view's module, landing/view.ts. */
  script: string;
  /** The address of the module with what is found later, landing/extras.ts. */
  extras: string;
  /** The place's record. The engine reads it; the page only hands it on. */
  realm: unknown;
}
/** One station of /radio.json, which the same build writes. */
interface Station {
  id: string;
  name: string;
  tracks: { title: string; file: string }[];
}
/** What the game and the eggs keep of the visitor's sound. Another page wrote it, so each value is checked where it is used. */
interface SoundPrefs { master?: unknown; music?: unknown; muted?: unknown }
/** The radio as the controls have it, and what only this page asks of it. */
interface Radio extends NonNullable<HomeHost["radio"]> {
  /** Takes on the page's volume. */
  level(): void;
  hush(to: boolean): void;
}
/** The elements this script asks for by id. generator/home.ts writes them all. */
interface Parts {
  stage: HTMLElement;
  still: HTMLPictureElement;
  city: HTMLCanvasElement;
  fog: HTMLElement;
  first: HTMLElement;
  notice: HTMLOutputElement;
}

const root = document.documentElement, $ = <Id extends keyof Parts>(id: Id) => document.getElementById(id) as Parts[Id];
const store = {
  get(key: string) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key: string, value: string | null) { try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* this visit only */ } },
};
const once = (target: HTMLImageElement, type: string) => new Promise((done) => target.addEventListener(type, done, { once: true }));
// (Not every browser has requestIdleCallback, whatever its type says.)
const idle = () => new Promise((done) => ((globalThis as Partial<typeof globalThis>).requestIdleCallback ? requestIdleCallback(done, { timeout: 4000 }) : setTimeout(done, 300)));
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

const heard = new Set<() => void>();
const changed = () => { for (const f of heard) f(); };
/** The live city, and what is found in it; null while the still is the page. */
let live: LiveView | null = null, found: Extras | null = null;
/** How far the live city has come (controls.ts `wait`), and the sign the eye stands before. */
let coming: number | null = null, asking: (Asking & { from: HTMLAnchorElement }) | null = null;

// ── The still ──
const stage = $("stage");
let still = $("still"), named = root.dataset.still;
async function showStill(name: Still) {
  if (name === named) return;
  named = name;
  const next = still.cloneNode(true) as HTMLPictureElement;
  for (const el of [...next.querySelectorAll("source"), next.querySelector("img")!]) {
    for (const at of ["src", "srcset"]) if (el.hasAttribute(at)) el.setAttribute(at, el.dataset[at]!.replaceAll("{still}", name));
  }
  await next.querySelector("img")!.decode().catch(() => {});
  if (named !== name) return;
  root.dataset.still = name;
  const last = still;
  still = next;
  last.removeAttribute("id");
  last.after(next);
  await next.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 700, easing: "ease-in-out" }).finished.catch(() => {});
  last.remove();
}

// ── The sky ──
// (The hour is not kept: every visit opens by night.)
let hour: number = HOURS.night;
const sky = {
  get hour() { return live ? live.sky.hour : hour; },
  setHour(to: number) {
    hour = to;
    if (live) return live.sky.setHour(to);
    void showStill(stillAt(to));
    changed();
  },
};

// ── The sound: kept as the game and the eggs keep theirs (engine/page/sound/audio-prefs.ts) ──
const SOUND = "vw.audioPrefs.v1", unit = (v: unknown, or: number) => (typeof v === "number" && v >= 0 && v <= 1 ? v : or);
// (With nothing kept it is given null, which it reads as null.)
const prefs: SoundPrefs = (() => { try { return JSON.parse(store.get(SOUND)!) ?? {}; } catch { return {}; } })();
const sound = {
  volume: unit(prefs.master, 1), muted: prefs.muted === true,
  set(to: { volume?: number; muted?: boolean }) {
    if (to.volume !== undefined) sound.volume = unit(to.volume, sound.volume);
    if (to.muted !== undefined) sound.muted = to.muted;
    store.set(SOUND, JSON.stringify({ sfx: 1, music: 1, ...prefs, master: sound.volume, muted: sound.muted }));
    radio?.level();
    changed();
  },
};

// ── The radio: one <audio>, one file at a time, asked for only when it is switched on ──
let radio: Radio | null = null;
async function tuneIn() {
  const stations: Station[] = await fetch("/radio.json").then((r) => (r.ok ? r.json() : [])).catch(() => []);
  if (!stations.length) return;
  const audio = new Audio();
  audio.preload = "none";
  let at = Math.max(0, stations.findIndex((s) => s.id === store.get("vx-station"))), track = 0, on = false, hushed = false;
  const music = unit(prefs.music, 1);
  const play = () => {
    const file = stations[at].tracks[track % stations[at].tracks.length].file;
    if (audio.getAttribute("src") !== file) audio.src = file;
    if (on && !hushed) audio.play().catch(() => { on = false; changed(); });
  };
  const next = () => { track++; play(); changed(); };
  let failed = 0;
  audio.addEventListener("ended", next);
  audio.addEventListener("playing", () => { failed = 0; });
  audio.addEventListener("error", () => { if (on && ++failed < 4) next(); else { on = false; changed(); } });
  radio = {
    get on() { return on; },
    get station() { return stations[at].name; },
    get title() { return stations[at].tracks[track % stations[at].tracks.length].title; },
    toggle() { on = !on; if (on) play(); else audio.pause(); changed(); },
    step(by: number) {
      at = (at + by + stations.length) % stations.length;
      track = Math.floor(Math.random() * stations[at].tracks.length);
      store.set("vx-station", stations[at].id);
      play();
      changed();
    },
    level() { audio.volume = sound.volume * music; audio.muted = sound.muted; },
    /** An egg's own sound has the page for a while. */
    hush(to: boolean) { hushed = to; if (to) audio.pause(); else if (on) play(); },
  };
  track = Math.floor(Math.random() * stations[at].tracks.length);
  radio.level();
  changed();
}

// ── The controls ──
let picture: Picture = (["low", "high"] as (string | null)[]).includes(store.get("vx-picture")) ? store.get("vx-picture") as Picture : "auto";
// (Kept under the game's own name for it: places/sf/main/graphics-settings.ts.)
const GLOW = "village.windowEffect";
let glow: WindowEffect = (["equalizer", "off"] as (string | null)[]).includes(store.get(GLOW)) ? store.get(GLOW) as WindowEffect : "ambilight";
const glowKeys = { get value() { return glow; }, set(to: WindowEffect) { glow = to; store.set(GLOW, to); found?.glowChanged(); changed(); } };
mountControls(document.querySelector<HTMLElement>(".home-controls")!, {
  sky, sound,
  picture: { get value() { return picture; }, set(to) { picture = to; store.set("vx-picture", to === "auto" ? null : to); if (live) live.picture = to; changed(); } },
  get glow() { return found && glowKeys; },
  get radio() { return radio; },
  get secrets() { return found?.secrets ?? null; },
  credits: [],
  get wait() { return coming; },
  get asking() { return asking; },
  back: () => leave(),
  get live() { return !!live; },
  subscribe(f) { heard.add(f); return () => heard.delete(f); },
});

let hiding = 0;
function notice(text: string, ms: number) {
  const box = $("notice");
  box.textContent = text;
  box.hidden = false;
  clearTimeout(hiding);
  hiding = setTimeout(() => { box.hidden = true; }, ms);
}

// ── The way into the game: a finish picked on the blog goes along (static/rack.ts does the same there) ──
if (store.get("vw.hwBuild")) import(new URL("../vendor/village/kit/src/hardware.js", import.meta.url).href).then(({ linkWithFinish }: typeof import("../vendor/village/kit/src/hardware.js")) => {
  const play = stage.querySelector<HTMLAnchorElement>('a[data-sign="explore"]')!;
  play.href = linkWithFinish(play.href);
}).catch(() => {});

// ── The live city ──
const links = [...stage.querySelectorAll<HTMLAnchorElement>("a[data-sign]")];
/** Lays the links over the signs where the live picture has them (home.css places them over the still's). */
function lay() {
  if (!live) return;
  const at = live.signs(), from = links[0].offsetParent!.getBoundingClientRect();
  for (const a of links) {
    const r = at[a.dataset.sign!];
    a.hidden = !r;
    if (r) Object.assign(a.style, { left: `${r.x - from.left}px`, top: `${r.y - from.top}px`, width: `${r.wide}px`, height: `${r.high}px` });
  }
}
for (const a of links) {
  const hot = (on: boolean) => live?.hot(on ? a.dataset.sign! : null);
  a.addEventListener("pointerenter", () => hot(true));
  a.addEventListener("pointerleave", () => hot(false));
  a.addEventListener("focus", () => hot(true));
  a.addEventListener("blur", () => hot(false));
  // (The city's own listener puts out a sign that is not under the pointer, and to it a link is not a sign.)
  a.addEventListener("mousemove", (e) => { if (live) e.stopPropagation(); });
  // With the city live the eye goes up to the sign and a card asks. PLAY is its own answer: it opens the game.
  // What asks the browser for a tab or a window of its own gets that.
  a.addEventListener("click", (e) => {
    if (!live || a.dataset.sign === "explore" || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    void visit(a);
  });
}
/** The links go with their signs while the eye flies. */
function follow() {
  lay();
  if (live?.flying) requestAnimationFrame(follow);
}
async function visit(a: HTMLAnchorElement) {
  if (asking) { asking = null; changed(); }
  const there = live!.fly(a.dataset.sign!);
  follow();
  if (!await there || !live) return;
  lay();
  asking = { name: a.dataset.sign === "blog" ? "the blog" : a.getAttribute("aria-label")!, href: a.href, from: a };
  changed();
}
/** The card was answered with Back, or by Escape while it stood. */
function leave() {
  const { from } = asking!;
  asking = null;
  changed();
  void live?.back().then(lay);
  follow();
  from.focus({ preventScroll: true });
  from.blur();
}

const asks = (query: string) => matchMedia(query).matches;
const calm = asks("(prefers-reduced-motion: reduce)");
const wanted = new URLSearchParams(location.search).get("view");
const able = !!root.dataset.view && !!navigator.gpu && !calm && wanted !== "2d"
  && (wanted === "3d" || !(navigator.connection?.saveData || asks("(forced-colors: active)") || store.get("vx-plain") === "1"));

/** The meter goes one way. */
function reach(share: number) {
  coming = Math.max(coming ?? 0, share);
  changed();
}

async function goLive(veil: Veil) {
  const record: ViewRecord = await fetch(root.dataset.view!).then((r) => { if (!r.ok) throw new Error(`${root.dataset.view}: ${r.status}`); return r.json(); });
  // The engine reads the place's record from the page (engine/page/local.ts), as the game's does: it goes in first.
  const realm = document.createElement("script");
  realm.type = "application/json";
  realm.id = "realm";
  realm.textContent = JSON.stringify(record.realm);
  document.head.append(realm);
  const canvas = $("city");
  const view: typeof import("../../../../games/voxels-world/places/sf/landing/view.ts") = await import(record.script);
  const city = await view.open({
    canvas, picture,
    progress(share: number) { veil.thin(share); reach(0.85 * share); },
    lost(why) {
      console.warn(`the live city stopped: ${why}`);
      // The hour it stood at, as near as a still has it. The page goes on as it does where nothing is live.
      if (live) hour = live.sky.hour;
      live = found = coming = asking = null;
      canvas.hidden = true;
      delete root.dataset.live;
      for (const a of links) { a.hidden = false; Object.assign(a.style, { left: "", top: "", width: "", height: "" }); }
      void showStill(stillAt(hour));
      changed();
    },
  });
  if (picture !== city.picture) city.picture = picture;
  // What was chosen while the city was coming.
  if (hour !== HOURS.night) city.sky.setHour(hour);
  // Shown when it is the still's own picture: the signs stand and are lit. (A slow machine's is shown as it is, late.)
  for (let i = 0; i < 80 && !city.settled(); i++) await wait(100);
  live = city;
  live.changed = () => { lay(); changed(); };
  live.onSign = (id) => links.find((a) => a.dataset.sign === id)?.click();
  canvas.hidden = false;
  root.dataset.live = "";
  addEventListener("resize", () => { requestAnimationFrame(() => requestAnimationFrame(lay)); });
  lay();
  reach(0.9);
  // The fog goes now, whatever else is to come: that is what says the city is there.
  const cleared = veil.clear();
  // The eggs and the radio, once the picture has faded in: the meter's last lamps.
  await wait(1200);
  await idle();
  const tuned = tuneIn();
  const later: typeof import("../../../../games/voxels-world/places/sf/landing/extras.ts") = await import(record.extras);
  if (!live) return;
  found = await later.extras(live, { layer: $("first"), notice, hush: (on) => radio?.hush(on), glow: () => glow });
  found.changed = changed;
  await Promise.all([tuned, cleared]);
}

const painted = $("still").querySelector("img")!;
if (!painted.complete) await Promise.race([once(painted, "load"), once(painted, "error"), wait(2500)]);
const veil: Veil = calm ? { thin() {}, async clear() { $("fog").remove(); } } : makeFog($("fog"));
if (able) {
  // Two pictures of the still are on the screen before the engine asks for anything.
  await new Promise((done) => requestAnimationFrame(() => setTimeout(done, 0)));
  // However long the city takes, the fog does not stand for ever over a page that works.
  const patience = setTimeout(() => void veil.clear(), 25000);
  reach(0);
  goLive(veil).then(async () => { if (live) { reach(1); await wait(1400); } }, (e: unknown) => console.warn(`the live city did not come: ${e instanceof Error ? e.message : e}`))
    .finally(() => { clearTimeout(patience); coming = null; changed(); void veil.clear(); });
} else {
  await wait(calm ? 0 : 900);
  void veil.clear();
  await idle();
  if (root.dataset.view) void tuneIn();
}
