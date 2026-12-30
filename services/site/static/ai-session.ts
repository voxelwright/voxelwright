// The ai-session block reads fine without this. It adds three things:
//   "Expand all" opens every fold in the block, and closes them again (a latching key: down
//   while everything is open).
//   "Tool activity" hides or shows the tool-call lines (remembered per reader).
//   Following a link to a turn opens the folds around it and scrolls it into view.
const KEY = "ais-tools";

function remembered() {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}
function remember(value: string) {
  try {
    localStorage.setItem(KEY, value);
  } catch {
    // private window or blocked storage: the choice lasts for this page only
  }
}

function setup(block: HTMLElement) {
  if (block.dataset.aisReady) return;
  block.dataset.aisReady = "1";
  const controls = block.querySelector<HTMLElement>(".ais-controls");
  if (!controls) return;
  controls.hidden = false;
  // the controls always hold both keys (lib/session/render.ts)
  const expand = controls.querySelector<HTMLButtonElement>("[data-ais-expand]")!;
  const tools = controls.querySelector<HTMLButtonElement>("[data-ais-tools]")!;
  const folds = () => block.querySelectorAll("details");

  const press = (key: HTMLButtonElement) => {
    const on = key.getAttribute("aria-pressed") !== "true";
    key.setAttribute("aria-pressed", String(on));
    return on;
  };
  expand.addEventListener("click", () => {
    const open = press(expand);
    for (const d of folds()) d.open = open;
  });
  // its lamp says everything is open, so it goes out when one fold is closed by hand
  block.addEventListener("toggle", () => {
    expand.setAttribute("aria-pressed", String([...folds()].every((d) => d.open)));
  }, true);

  const applyTools = (on: boolean) => {
    block.dataset.tools = on ? "on" : "off";
    tools.setAttribute("aria-pressed", String(on));
  };
  applyTools(remembered() !== "off");
  tools.addEventListener("click", () => {
    const on = press(tools);
    applyTools(on);
    remember(on ? "on" : "off");
  });
}

/** Opens every fold around the linked turn, then brings it into view. */
function reveal() {
  const id = decodeURIComponent(location.hash.slice(1));
  if (!id) return;
  const target = document.getElementById(id);
  const block = target?.closest<HTMLElement>(".ais");
  if (!block) return; // and with a block there is a target, hence each `!` below
  for (const el of block.querySelectorAll(".ais-here")) el.classList.remove("ais-here");
  if (target!.classList.contains("ais-act") && block.dataset.tools === "off") block.dataset.tools = "on";
  for (let d: HTMLDetailsElement | null | undefined = target!.closest("details"); d; d = d.parentElement?.closest("details")) d.open = true;
  if (target!.matches("details")) (target as HTMLDetailsElement).open = true;
  // A link to an exchange opens what came back, too.
  target!.querySelector(":scope > .ais-ex-body > .ais-answer")?.setAttribute("open", "");
  target!.classList.add("ais-here");
  target!.scrollIntoView({ block: "start" });
}

for (const block of document.querySelectorAll<HTMLElement>(".ais")) setup(block);
window.addEventListener("hashchange", reveal);
if (location.hash) reveal();
