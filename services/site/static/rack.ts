// Works the blog's rack: the finish strip, the header's lamps and Light knob, the shortcuts etched
// on the keys, how far a note has been read, and the two windows that open over a page (rack/).
// A page is whole without it: its keys are links, and what only this script can work is hidden
// until the page says it runs (html[data-js], generator/rack.ts).
import {
  applyHardwareBuild, cue, HARDWARE_BUILD_KEY, HARDWARE_PRESETS, keyIsTaken, linkWithFinish, loadHardwareBuild, saveHardwareBuild, sound, takeFinish,
} from "./vendor/village/kit/src/hardware.js";
import type { HwBuild } from "../../../engine/page/hw-ui/theme.ts";

/** A build before the kit has checked it: from this browser's storage, so each choice may be anything. */
type HardwareChoices = { [K in keyof HwBuild]?: unknown };
/** The name of one of the kit's finishes. */
export type HardwarePreset = keyof typeof HARDWARE_PRESETS;
/** A key of the finish strip: its value is the finish it puts on (generator/rack.ts `finishKeys`). */
export type FinishKey = HTMLButtonElement & { value: HardwarePreset };

const root = document.documentElement;
const all = <E extends HTMLElement = HTMLElement>(selector: string) => document.querySelectorAll<E>(selector);
const store = {
  get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch {} },
};
// nothing kept is null, which JSON.parse reads as "null" and gives back
const json = (k: string): Record<string, unknown> => { try { return JSON.parse(store.get(k)!) ?? {}; } catch { return {}; } };

// ---- the finish: one saved build for every page (and the game's, which is another site: it comes and goes on links)
takeFinish();
const GAME = "https://voxels.world";
for (const press of ["click", "auxclick"]) addEventListener(press, (event) => {
  // the target may be the document, which has no `closest`: here and in each listener below that says `closest?.`
  const link = (event.target as Element).closest?.<HTMLAnchorElement>("a[href]");
  // the game itself, not its studio, whose fragments are its own
  if (link?.origin === GAME && link.pathname === "/") link.href = linkWithFinish(link.href);
}, { capture: true });
const CERAMIC = "glossy-white-ceramic";
const DARK = "vx-dark-build"; // the build Light goes back to
const knob = document.querySelector<HTMLButtonElement>(".rack-light");

/** Put a finish on and keep it. The switch sound is a choice of its own, so it stays. */
export function setFinish(preset: HardwarePreset) {
  wear({ ...HARDWARE_PRESETS[preset].build, switchSound: loadHardwareBuild().switchSound });
}
function wear(build: HardwareChoices) {
  saveHardwareBuild(build);
  // storage may be blocked: the page still wears it
  applyHardwareBuild(document.body, build);
  show(build);
}
function show(build: HardwareChoices = loadHardwareBuild()) {
  const light = build.enclosure === HARDWARE_PRESETS[CERAMIC].build.enclosure;
  root.dataset.theme = light ? "light" : "dark";
  for (const button of all<FinishKey>("[data-finish]")) button.setAttribute("aria-pressed", String(HARDWARE_PRESETS[button.value].build.enclosure === build.enclosure));
  knob?.setAttribute("aria-pressed", String(light));
  knob?.style.setProperty("--vx-craft-position", light ? ".86" : ".5");
  if (!light) store.set(DARK, JSON.stringify(build));
}
for (const button of all<FinishKey>("[data-finish]")) button.addEventListener("click", () => setFinish(button.value));
knob?.addEventListener("click", () => {
  if (knob.getAttribute("aria-pressed") !== "true") return setFinish(CERAMIC);
  const dark = json(DARK);
  if (dark.enclosure) wear({ ...dark, switchSound: loadHardwareBuild().switchSound });
  else setFinish("obsidian-walnut");
});
show();
addEventListener("pageshow", (e) => { if (e.persisted) show(); });
addEventListener("storage", (e) => { if (e.key === HARDWARE_BUILD_KEY || e.key === null) show(); });
addEventListener("vw:hw-build", () => show());

// ---- on a phone the rail is one row that scrolls: the page you are on is in sight, not off its end
const rail = document.querySelector<HTMLElement>(".rack-rail");
const here = rail?.querySelector("[aria-current]");
function showHere() {
  if (!here || rail!.scrollWidth <= rail!.clientWidth) return; // `here` is in the rail, so there is one
  const at = here.getBoundingClientRect(), row = rail!.getBoundingClientRect();
  rail!.scrollLeft += at.left + at.width / 2 - row.left - row.width / 2;
}
showHere();
document.fonts?.ready.then(showHere); // the blog's own letters are wider than the ones that stood in for them

// ---- switch sounds: off until asked for, then the build's own switch on every key
const audio = document.querySelector(".rack-audio");
const wanted = () => store.get("vx-sound") === "1";
const KEYS = ".vx-craft-key:not([aria-disabled]), .vx-craft-lamp, .vx-craft-seg, .vx-craft-octagon, .vx-craft-swatch";
const showAudio = () => audio?.setAttribute("aria-pressed", String(wanted()));
showAudio();
addEventListener("pageshow", (e) => { if (e.persisted) showAudio(); });
audio?.addEventListener("click", () => {
  store.set("vx-sound", wanted() ? "0" : "1");
  sound(wanted());
  showAudio();
  cue("release", { target: audio });
});
addEventListener("pointerdown", (e) => {
  if (!wanted()) return;
  // a browser starts sound only from a press, so the first one opens it
  if (!sound()) sound(true);
  const key = (e.target as Element).closest?.(KEYS);
  if (key) {
    cue("press", { target: key });
    addEventListener("pointerup", () => cue("release", { target: key }), { once: true });
  }
}, { capture: true });

// ---- the engine's lamp: whether this browser gives the page a WebGPU adapter
async function checkEngine() {
  if (document.prerendering) await new Promise((done) => document.addEventListener("prerenderingchange", done, { once: true }));
  let on = false;
  try { on = Boolean(await navigator.gpu?.requestAdapter()); } catch {}
  const word = on ? "online" : "offline";
  for (const lamp of all(".rack-webgpu")) {
    lamp.toggleAttribute("data-on", on);
    lamp.setAttribute("aria-label", `WebGPU: ${word}`);
  }
  for (const pill of all(".rack-engine")) {
    pill.toggleAttribute("data-on", on);
    pill.querySelector(".rack-engine-word")!.textContent = word;
  }
}
checkEngine();

// ---- a line of confirmation, in the open window when there is one (outside it nothing is announced)
let gone = 0;
export function toast(words: string) {
  const home = document.querySelector("dialog[open]") ?? document.body;
  let note = document.querySelector<HTMLElement>(".rack-toast");
  if (!note) {
    note = document.createElement("div");
    note.className = "vx-craft-toast rack-toast";
    note.popover = "manual";
    note.setAttribute("role", "status");
  }
  if (note.parentNode !== home) home.append(note);
  note.showPopover?.();
  note.textContent = words;
  clearTimeout(gone);
  gone = setTimeout(() => note.hidePopover?.(), 2600);
}
export async function copy(text: string, words = "Copied to clipboard") {
  try {
    await navigator.clipboard.writeText(text);
    toast(words);
  } catch {
    toast("This browser did not allow the copy");
  }
}

// ---- windows over the page, fetched the first time one is asked for
const windows = new URL("./rack/windows.css", import.meta.url).href;
let dressed: Promise<unknown> | undefined;
const dress = () => dressed ??= new Promise((done) => {
  const sheet = Object.assign(document.createElement("link"), { rel: "stylesheet", href: windows, onload: done, onerror: done });
  document.head.append(sheet);
});
const openPalette = () => Promise.all([import("./rack/palette.ts"), dress()]).then(([m]) => m.open());
for (const button of all('[data-open="palette"]')) button.addEventListener("click", openPalette);
for (const link of all<HTMLAnchorElement>("a[data-export]")) link.addEventListener("click", (event) => {
  if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  Promise.all([import("./rack/export.ts"), dress()]).then(([m]) => m.open(link.dataset.export), () => { location.href = link.href; });
});

// ---- the shortcuts etched on the keys
const NAMES: Readonly<Record<string, string | undefined>> = { Escape: "Esc", ArrowLeft: "←", ArrowRight: "→" };
// keys inside these already mean something: a viewer's own arrows, code that scrolls
const OWN = "[data-comparison], pre, [role='tablist'], [role='radiogroup'], model-compare, engine-scene, ai-session";
addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
    event.preventDefault();
    if (!document.querySelector("dialog[open]")) openPalette();
    return;
  }
  if (keyIsTaken(event) || document.fullscreenElement || document.querySelector("dialog[open], [popover]:popover-open:not(.rack-toast)")) return;
  if ((event.target as Element).closest?.(OWN)) return;
  const name = NAMES[event.key] ?? event.key.toUpperCase();
  const key = [...all("[data-press]")].find((el) => el.dataset.press === name && !el.closest("dialog"));
  if (!key) return;
  event.preventDefault();
  // the cap goes down for a shortcut as it does for a finger
  const cap = key.closest(".note-card")?.querySelector<HTMLElement>(".vx-craft-key") ?? key;
  cap.style.setProperty("--vx-press", "1");
  setTimeout(() => cap.style.removeProperty("--vx-press"), 140);
  if (wanted()) cue("press", { target: cap });
  key.click();
});

// ---- how far each note has been read, kept in this browser
const READ = "vx-read";
const post = document.querySelector<HTMLElement>(".post");
if (post) {
  const bar = document.querySelector<HTMLElement>(".post-progress");
  // a note always has a body and its slug (generator/pages.ts `postPage`)
  const body = post.querySelector(".post-body")!;
  let far = Number(json(READ)[post.dataset.slug!]) || 0, due = 0;
  const measure = () => {
    due = 0;
    const box = body.getBoundingClientRect();
    const read = Math.min(1, Math.max(0, (innerHeight - box.top) / box.height));
    // a note opened and left has not been read as far as its first screen
    const through = scrollY > 0 || read === 1 ? read : 0;
    bar?.style.setProperty("--read", String(through));
    far = Math.max(far, through);
  };
  const ask = () => { due ||= requestAnimationFrame(measure); };
  addEventListener("scroll", ask, { passive: true });
  new ResizeObserver(ask).observe(body);
  const keep = () => { if (far) store.set(READ, JSON.stringify({ ...json(READ), [post.dataset.slug!]: Number(far.toFixed(3)) })); };
  document.addEventListener("visibilitychange", () => { if (document.hidden) keep(); });
  addEventListener("pagehide", keep);
}
function showRead() {
  const read = json(READ);
  for (const meter of all(".note-read")) {
    const share = Math.min(1, Number(read[meter.dataset.read!]) || 0);
    const lit = Math.round(share * meter.children.length);
    [...meter.children].forEach((led, i) => led.toggleAttribute("data-on", i < lit));
    meter.setAttribute("aria-label", share ? `${Math.round(share * 100)}% read` : "Not read yet");
  }
}
showRead();
addEventListener("pageshow", (e) => { if (e.persisted) showRead(); });

// ---- a Copy key on every window of code
for (const code of all(".post-body .vx-code pre")) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "vx-craft-key code-copy";
  button.innerHTML = '<span class="vx-craft-cap"><span class="vx-craft-legend">Copy</span></span>';
  button.addEventListener("click", () => copy(code.textContent));
  code.after(button);
}
