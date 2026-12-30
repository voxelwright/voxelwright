// @ts-nocheck
// The page's words for machines, in a window: its Markdown, the site's llms.txt and the Atom feed.
// Each tab shows the published file itself, so what is copied is what an agent or a reader fetches.
import { copy } from "../rack.ts";

const KINDS = { markdown: ["Markdown", "Copy Markdown"], llms: ["llms.txt", "Copy llms.txt"], atom: ["Atom XML", "Copy Atom XML"] };
const files = new Map<string, string>();
let dialog: HTMLDialogElement, kind: string;
const get = (selector: string) => dialog.querySelector(selector);
const cap = (label: string, corner = "") => `<span class="vx-craft-cap">${corner ? `<span class="vx-craft-corner" aria-hidden="true">${corner}</span>` : ""}<span class="vx-craft-legend">${label}</span></span>`;

function build() {
  dialog = document.createElement("dialog");
  dialog.className = "vx-craft-module rack-dialog export";
  dialog.setAttribute("aria-label", "This page for machines");
  // a page with no twin (404) has no Markdown link, so no tab either
  const kinds = Object.keys(KINDS).filter((k) => document.querySelector(`a[data-export="${k}"]`));
  dialog.innerHTML = `<div class="export-head">
<div class="vx-craft-strip" role="tablist" aria-label="Format">${kinds.map((k) => `<button class="vx-craft-seg" type="button" role="tab" id="export-${k}" value="${k}" aria-controls="export-text">${KINDS[k][0]}</button>`).join("")}</div>
<button class="vx-craft-key" type="button" data-close>${cap("Close", "Esc")}</button></div>
<pre class="vx-craft-well vx-code" id="export-text" role="tabpanel" tabindex="0"></pre>
<div class="export-foot"><span class="vx-craft-label" role="status"></span>
<button class="vx-craft-key" data-vx-kind="main" type="button" data-copy></button></div>`;
  dialog.addEventListener("click", (e) => { if (e.target === dialog || e.target.closest("[data-close]")) dialog.close(); });
  const tabs = [...dialog.querySelectorAll('[role="tab"]')];
  for (const tab of tabs) tab.addEventListener("click", () => show(tab.value));
  get('[role="tablist"]').addEventListener("keydown", (e) => {
    const step = { ArrowRight: 1, ArrowLeft: tabs.length - 1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const next = tabs[(tabs.findIndex((t) => t.value === kind) + step) % tabs.length];
    show(next.value);
    next.focus();
  });
  get("[data-copy]").addEventListener("click", () => { if (files.has(kind)) copy(files.get(kind)); });
  dialog.addEventListener("keydown", (e) => {
    if (e.key.toLowerCase() !== "c" || e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    e.preventDefault();
    get("[data-copy]").click();
  });
  document.body.append(dialog);
}

async function show(next: string) {
  kind = next;
  const [name, label] = KINDS[kind];
  for (const tab of dialog.querySelectorAll('[role="tab"]')) {
    const on = tab.value === kind;
    tab.setAttribute("aria-selected", String(on));
    tab.tabIndex = on ? 0 : -1;
  }
  const pre = get("pre"), size = get(".export-foot [role='status']"), button = get("[data-copy]");
  pre.setAttribute("aria-labelledby", `export-${kind}`);
  button.innerHTML = cap(label, "C");
  const link = document.querySelector(`a[data-export="${kind}"]`);
  if (!files.has(kind)) {
    pre.textContent = "";
    size.textContent = "Loading…";
    button.disabled = true;
    try {
      const response = await fetch(link.href);
      if (!response.ok) throw new Error(String(response.status));
      files.set(next, await response.text());
    } catch {
      if (kind === next) size.textContent = `${name} could not be loaded.`;
      return;
    }
    if (kind !== next) return;
  }
  const text = files.get(kind);
  // headings stand out; everything else is the file as it is
  pre.replaceChildren(...(kind === "atom" ? [text] : text.split(/(?<=\n)/).map((line: string | null) => {
    if (!/^#{1,6} /.test(line)) return line;
    const heading = document.createElement("b");
    heading.textContent = line;
    return heading;
  })));
  pre.scrollTop = 0;
  size.textContent = `UTF-8 · ${(new TextEncoder().encode(text).length / 1024).toFixed(1)} KB`;
  button.disabled = false;
}

export function open(which = "markdown") {
  if (!dialog) build();
  if (!dialog.open) dialog.showModal();
  show(document.querySelector(`#export-${which}`) ? which : "llms");
}
