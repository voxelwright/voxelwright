// The search palette: notes by any word in them (notes.json), the finishes, and the blog's pages.
import { setFinish } from "../rack.ts";
import type { FinishKey, HardwarePreset } from "../rack.ts";
import { HARDWARE_PRESETS } from "../vendor/village/kit/src/hardware.js";
import { search } from "./search.ts";
import type { Note } from "./search.ts";

/** What a new element is given: its own properties, and in `attrs` what is only an attribute. */
type Props<K extends keyof HTMLElementTagNameMap> = Partial<HTMLElementTagNameMap[K]> & { attrs?: Record<string, string> };
/** One of the bench's quick builds (generator/rack.ts): it names its finish in `data-preset` and has no value. */
type QuickBuild = HTMLButtonElement & { value: ""; dataset: { preset: HardwarePreset } };

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Props<K> = {}, ...children: (string | HTMLElement)[]): HTMLElementTagNameMap[K] => {
  const node = Object.assign(document.createElement(tag), props);
  for (const [k, v] of Object.entries(props.attrs ?? {})) node.setAttribute(k, v);
  node.append(...children);
  return node;
};
// the window and its parts are made by the first `open`
let dialog: HTMLDialogElement, input: HTMLInputElement, list: HTMLElement, notes: Note[] = [], failed = false, chosen = 0;

function build() {
  input = el("input", { type: "text", className: "vx-craft-well", placeholder: "Search notes…", autocomplete: "off", spellcheck: false, enterKeyHint: "go",
    attrs: { role: "combobox", "aria-expanded": "true", "aria-controls": "find-list", "aria-autocomplete": "list", "aria-label": "Search notes, finishes and pages" } });
  list = el("div", { id: "find-list", className: "find-list", attrs: { role: "listbox", "aria-label": "Results" } });
  const cap = (label: string, corner: string, kind?: string) => el("button", { type: "button", className: "vx-craft-key", attrs: kind ? { "data-vx-kind": kind } : {} },
    el("span", { className: "vx-craft-cap" }, el("span", { className: "vx-craft-corner", textContent: corner, attrs: { "aria-hidden": "true" } }), el("span", { className: "vx-craft-legend", textContent: label })));
  const close = cap("Close", "Esc"), take = cap("Open", "↵", "main");
  close.addEventListener("click", () => dialog.close());
  take.addEventListener("click", () => options()[chosen]?.click());
  dialog = el("dialog", { className: "vx-craft-module rack-dialog find", attrs: { "aria-label": "Search" } },
    el("div", { className: "find-head" }, input, close), list,
    el("div", { className: "find-foot" }, el("span", { className: "vx-craft-label" }, el("kbd", { textContent: "↑ ↓" }), " choose"), take));
  dialog.addEventListener("click", (e) => { if (e.target === dialog) dialog.close(); });
  input.addEventListener("input", () => { chosen = 0; render(); });
  dialog.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    const count = options().length;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (count) select((chosen + (event.key === "ArrowDown" ? 1 : count - 1)) % count);
    } else if (event.key === "Enter" && event.target === input) {
      event.preventDefault();
      options()[chosen]?.click();
    }
  });
  document.body.append(dialog);
}

const options = () => [...list.querySelectorAll<HTMLElement>('[role="option"]')];
function select(index: number) {
  chosen = index;
  options().forEach((option, i) => option.setAttribute("aria-selected", String(i === index)));
  const option = options()[index];
  if (option) input.setAttribute("aria-activedescendant", option.id);
  else input.removeAttribute("aria-activedescendant");
  // the first result keeps its group's name in sight
  (index ? option : list.firstElementChild)?.scrollIntoView({ block: "nearest" });
}

function group(name: string, id: string, rows: HTMLElement[]): HTMLElement[] {
  if (!rows.length) return [];
  return [el("div", { className: "find-group", attrs: { role: "group", "aria-labelledby": id } },
    el("p", { className: "vx-craft-label", id, textContent: name }), el("div", { className: "vx-craft-well" }, ...rows))];
}
const option = (run: () => void, ...children: (string | HTMLElement)[]) => {
  const row = el("div", { className: "vx-craft-option", attrs: { role: "option", "aria-selected": "false" } }, ...children);
  row.addEventListener("click", run);
  return row;
};
const go = (url: string) => () => { dialog.close(); location.href = url; };

function render() {
  const query = input.value.trim(), low = query.toLowerCase();
  const found = search(notes, query).slice(0, 8);
  const finishes = [...document.querySelectorAll<FinishKey | QuickBuild>(".rack-finishes [data-finish], .fit-build")].map((b) => ({ id: b.value || b.dataset.preset, name: b.textContent }))
    .filter(({ name }) => !low || `hardware finish switch to ${name}`.toLowerCase().includes(low));
  const pages = [...document.querySelectorAll<HTMLAnchorElement>(".rack-rail a, .site-foot a:not([data-export])")]
    .filter((a) => low && (a.firstElementChild ?? a).textContent.toLowerCase().includes(low));
  list.replaceChildren(
    ...group("Articles", "find-notes", found.map((note) => option(go(note.url),
      el("span", {}, el("b", { textContent: note.title }), el("span", { className: "vx-craft-label", textContent: [...note.tags.slice(0, 4), `${note.minutes} min read`].join(" · ") })),
      el("time", { className: "vx-craft-label", textContent: note.date })))),
    ...group("Hardware finishes", "find-finishes", finishes.map(({ id, name }) => option(() => { setFinish(id); dialog.close(); },
      el("i", { attrs: { "data-sample": HARDWARE_PRESETS[id].build.enclosure } }), el("span", {}, el("b", { textContent: `Switch to ${name}` })), ""))),
    ...group("Pages", "find-pages", pages.map((a) => option(go(a.href), el("span", {}, el("b", { textContent: (a.firstElementChild ?? a).textContent })), ""))),
  );
  if (!options().length) list.append(el("p", { className: "find-none", textContent: `Nothing here matches “${query}”.` }));
  else if (failed) list.append(el("p", { className: "find-none", textContent: "The notes could not be loaded. Try again in a moment." }));
  options().forEach((row, i) => { row.id = `find-${i}`; row.addEventListener("pointermove", () => { if (chosen !== i) select(i); }); });
  select(0);
}

export async function open() {
  if (!dialog) build();
  if (dialog.open) return;
  input.value = "";
  chosen = 0;
  render();
  dialog.showModal();
  input.focus();
  if (!notes.length) {
    try {
      const response = await fetch(new URL("../notes.json", import.meta.url));
      if (!response.ok) throw new Error(String(response.status));
      notes = await response.json(); // the build writes it from the same fields
      failed = false;
    } catch { failed = true; }
    render();
  }
}
