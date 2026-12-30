// @ts-nocheck
// A picture viewer built as rack hardware, for the posts that compare pictures. A post's compare.js
// has the data and says what to show; this has the parts and how they behave: banks of keys that
// choose, the picture under glass, the divider between two of them, zoom, pan and pinch, the wide
// view, and the shortcuts etched on the caps. viewer.css dresses it, fetched with the first viewer.
//
//   viewer(host, {
//     label,                       what the viewer is called
//     state,                       what is chosen, by bank id; `compare: false` shows one picture
//     banks: [{ id, label, name, items: (state) => [{ value, label, off }] }],   `off`: why it can't be chosen
//     look: (state) => ({ left, right }),    each { src, alt, name, notes, badge }; no left, one picture
//     settle: (state, id) => state,          put right what choosing `id` made impossible
//     keepsZoom: [id],             banks that change the picture without changing the view of it
//     steps: id,                   the bank that ← and → step through
//     canCompare,                  a Compare key, for a viewer that can show one picture or two; the
//                                  banks `left` and `right` choose them, and `left` is dark for one
//     slices: id,                  three pictures in one frame, cut on the slant: `look` gives
//                                  { slices: [{ value, focus, band, ...a side }] }. A press on a slice
//                                  chooses its `value` in this bank and opens it to the whole frame; any
//                                  other choice shows all three. `focus` is what stands in the middle of
//                                  the slice, { x, y, scale } of the picture, and `band` the same on a phone
//     slides,                      a press on the picture moves the divider there (else it zooms)
//     screen,                      the wide view is the whole screen where the browser allows it
//   })

const LEVELS = [1, 1.5, 2, 3, 4, 6];
const MAX = LEVELS.at(-1);
const between = (low: number, n: number, high: number | undefined) => Math.min(high, Math.max(low, n));
export const levelUp = (scale: number) => LEVELS.find((n) => n > scale) ?? 1;
export const levelDown = (scale: number) => LEVELS.findLast((n) => n < scale) ?? 1;

/** The view at another scale, with the point of the picture under `at` (from the middle) kept there. */
export function zoomAbout(view: { scale: number; x: number; y: number }, scale: number, at = { x: 0, y: 0 }) {
  const ratio = scale / view.scale;
  return { scale, x: at.x + (view.x - at.x) * ratio, y: at.y + (view.y - at.y) * ratio };
}
/** The view with its pan held to the picture's edges: `picture` as it was drawn, fitted in `frame`. */
export function heldTo(view: { scale: number; x: number; y: number }, picture, frame: { width: number; height: number }) {
  const fit = picture.width ? Math.min(frame.width / picture.width, frame.height / picture.height) : 0;
  const hold = (n: number, size: number, room: number) => { const most = Math.max(0, (size * fit * view.scale - room) / 2); return between(-most, n, most) + 0; };
  return { scale: view.scale, x: hold(view.x, picture.width, frame.width), y: hold(view.y, picture.height, frame.height) };
}
/** How much of the left picture shows, in percent, with the divider at `x`. */
export const splitAt = (x: number, box: DOMRect) => between(0, (100 * (x - box.left)) / box.width, 100);
/** The next item that can be chosen, round the end. */
export function stepFrom(items, value, delta: number) {
  const open = items.filter((item) => !item.off || item.value === value);
  return open[(open.findIndex((item) => item.value === value) + delta + open.length) % open.length]?.value;
}

const parts = (html: string) => {
  const box = document.createElement("template");
  box.innerHTML = html;
  return box.content;
};
// The shortcut is etched in the cap's corner. A legend that is its own key ("+") has nothing to add.
const key = (does: string, legend: string, { corner = "", name = "", led = false }: { name?: string; corner?: string; led?: boolean } = {}) =>
  `<button class="vx-craft-key" type="button" data-does="${does}"${name ? ` aria-label="${name}" title="${name}"` : ""}>` +
  `<span class="vx-craft-cap">${corner ? `<span class="vx-craft-corner" aria-hidden="true">${corner}</span>` : ""}<span class="vx-craft-legend">${legend}</span></span>` +
  `${led ? '<i class="vx-craft-led" aria-hidden="true"></i>' : ""}</button>`;
const ZOOM_KEYS = key("out", "−", { name: "Zoom out" }) + key("reset", "1×", { corner: "0", name: "Reset zoom" }) + key("in", "+", { name: "Zoom in" });

// ---- the sheet, and the rack a viewer stands in

const here = (file: string) => new URL(file, import.meta.url).href;
const link = (home: HTMLHeadElement, href: string) => new Promise((done) => {
  home.append(Object.assign(document.createElement("link"), { rel: "stylesheet", href, onload: done, onerror: done }));
});
let sheet, kit: Promise<string>;
/**
 * Where a part goes. On a page of the blog that is its host. The drafts editor is no rack, so there
 * a part gets one of its own, in a shadow root with the blog's kit and the finish the owner wears.
 */
async function standing(host: HTMLSpanElement & { hidden: boolean }) {
  if (host.closest(".vx-rack")) {
    await (sheet ??= link(document.head, here("./viewer.css")));
    return host;
  }
  const root = host.shadowRoot ?? host.attachShadow({ mode: "open" });
  root.innerHTML = "<style>:host{display:block;margin:1.75rem 0}.vx-rack{background:none}</style>";
  // the kit's sheet is named by its content, and the blog's own pages know the name
  kit ??= fetch(here("./")).then((page) => page.text()).then((html) => new URL(/href="([^"]*\/voxelmorphism[^"]*\.css)"/.exec(html)[1], location.href).href);
  // in this order: viewer.css is weighed against the kit by which came last
  await kit.then((href) => link(root, href), () => {});
  await link(root, here("./viewer.css"));
  const rack = Object.assign(document.createElement("div"), { className: "vx-rack" });
  rack.dataset.vxSurface = "hardware";
  root.append(rack);
  import(here("./vendor/village/kit/src/hardware.js")).then((hardware) => hardware.applyHardwareBuild(rack)).catch(() => {});
  return rack;
}

// ---- pictures: fetched once, on the first sign that one is wanted

const kept = new Map<string, Promise<HTMLImageElement>>();
function fetchPicture(src: string) {
  if (!kept.has(src)) {
    const image = new Image();
    image.src = src;
    const ready = image.decode().then(() => image);
    ready.catch(() => kept.delete(src)); // so that choosing the view again tries again
    kept.set(src, ready);
  }
  return kept.get(src);
}
async function picture({ src, alt }) {
  const image = (await fetchPicture(src)).cloneNode();
  image.alt = alt;
  image.draggable = false;
  await image.decode();
  return image;
}

// ---- zoom, pan and pinch

/**
 * Works the pictures in `frame`. `tap` is what a press that did not move does and `drag` what one
 * that did does while nothing is zoomed; with neither a press zooms in and there is nothing to drag.
 * `pick` is asked first, and takes a press for itself by answering true.
 */
function zoomable(target: Element | null, frame: HTMLSpanElement & { className: string; } | Element | null, { pictures, painted, tap, drag, pick, ready = () => true }) {
  let view = { scale: 1, x: 0, y: 0 }, held = null, moved = false, pinch: { view: { scale: number; x: number; y: number }; at: { x: number; y: number }; apart: number } | null = null;
  function paint() {
    const [first] = pictures();
    if (first) view = heldTo(view, { width: first.naturalWidth, height: first.naturalHeight }, { width: frame.clientWidth, height: frame.clientHeight });
    const zoomed = view.scale > 1;
    for (const image of pictures()) image.style.transform = zoomed ? `translate(${view.x}px,${view.y}px) scale(${view.scale})` : "none";
    target.style.touchAction = zoomed ? "none" : "pan-y";
    target.style.cursor = tap ? (zoomed ? "grab" : "ew-resize") : view.scale === MAX ? "zoom-out" : "zoom-in";
    painted(view, zoomed);
  }
  const fromMiddle = (x: number, y: number) => {
    const box = frame.getBoundingClientRect();
    return { x: x - box.left - box.width / 2, y: y - box.top - box.height / 2 };
  };
  function zoom(scale: number, at?: { x: number; y: number } | undefined) {
    if (!ready()) return;
    view = zoomAbout(view, scale, at);
    paint();
  }
  target.addEventListener("click", (e) => {
    if (e.target.closest("button, input") || (moved && e.detail)) return;
    if (pick?.(e)) return;
    if (tap) tap(e);
    else zoom(levelUp(view.scale), e.detail ? fromMiddle(e.clientX, e.clientY) : undefined);
  });
  target.addEventListener("pointerdown", (e) => {
    if (!e.isPrimary || e.button !== 0 || e.target.closest("button, input")) return;
    moved = false;
    if (view.scale === 1 && !drag) return;
    held = { id: e.pointerId, left: e.clientX, top: e.clientY, x: view.x, y: view.y };
    target.setPointerCapture(e.pointerId);
    // a finger may be starting to scroll the page: it moves nothing until it goes sideways or lifts
    if (tap && view.scale === 1 && e.pointerType !== "touch") tap(e);
  });
  target.addEventListener("pointermove", (e) => {
    if (held?.id !== e.pointerId) return;
    const x = e.clientX - held.left, y = e.clientY - held.top;
    if (!moved && Math.hypot(x, y) < 5) return;
    // up or down is the page scrolling, whether or not the browser has said so yet
    if (!moved && view.scale === 1 && e.pointerType === "touch" && Math.abs(y) > Math.abs(x)) held = null;
    moved = true;
    if (!held) return;
    if (view.scale === 1) return drag?.(e);
    view = { ...view, x: held.x + x, y: held.y + y };
    paint();
  });
  target.addEventListener("lostpointercapture", () => { held = null; });

  // two fingers only, so that one still scrolls the page
  const fingers = ([a, b]) => ({
    at: fromMiddle((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2),
    apart: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
  });
  target.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 2 || !ready() || ![...e.touches].every((t) => target.contains(t.target))) return;
    if (e.cancelable) e.preventDefault();
    held = null;
    moved = true;
    pinch = { ...fingers(e.touches), view };
  }, { passive: false });
  target.addEventListener("touchmove", (e) => {
    if (!pinch || e.touches.length !== 2) return;
    if (e.cancelable) e.preventDefault();
    const { at, apart } = fingers(e.touches);
    const next = zoomAbout(pinch.view, between(1, (pinch.view.scale * apart) / pinch.apart, MAX), pinch.at);
    view = { ...next, x: next.x + at.x - pinch.at.x, y: next.y + at.y - pinch.at.y };
    paint();
  }, { passive: false });
  for (const end of ["touchend", "touchcancel"]) target.addEventListener(end, () => { pinch = null; });

  new ResizeObserver(paint).observe(frame);
  return { paint, in: () => zoom(levelUp(view.scale)), out: () => zoom(levelDown(view.scale)), reset: () => { view = { scale: 1, x: 0, y: 0 }; paint(); } };
}
/** Sets the three zoom keys to the view: what it stands at, and which of them can do anything. */
function showZoom(home: HTMLSpanElement & { className: string; } | Element | null, { scale }) {
  const at = (does: string) => home.querySelector(`[data-does="${does}"]`);
  at("reset").querySelector(".vx-craft-legend").textContent = `${Number(scale.toFixed(2))}×`;
  at("out").disabled = at("reset").disabled = scale === 1;
  at("in").disabled = scale === MAX;
}

/** A picture in the words that zooms where it stands. Its keys come up with the first zoom. */
export async function zoomPicture(image: string | EventTarget | null) {
  const frame = Object.assign(document.createElement("span"), { className: "viewer-loose" });
  const tray = Object.assign(document.createElement("span"), { hidden: true });
  image.after(tray);
  const rack = await standing(tray);
  frame.style.cssText = "display:block;position:relative;overflow:hidden";
  image.before(frame);
  frame.append(image, tray);
  const keys = Object.assign(document.createElement("span"), { className: "vx-craft-module viewer-tray" });
  keys.append(parts(ZOOM_KEYS));
  rack.append(keys);
  tray.style.cssText = "position:absolute;z-index:1;inset:auto 8px 8px auto;margin:0";
  image.draggable = false;
  image.tabIndex = 0;
  image.setAttribute("role", "button");
  const zoom = zoomable(image, frame, {
    pictures: () => [image],
    painted(view, zoomed) {
      tray.hidden = !zoomed;
      image.title = view.scale === MAX ? "Reset zoom" : `Click to zoom${zoomed ? " · Drag to pan" : ""}`;
      image.setAttribute("aria-label", `${image.alt} · ${Number(view.scale.toFixed(2))}× · ${image.title}`);
      showZoom(keys, view);
    },
  });
  keys.addEventListener("click", (e) => zoom[e.target.closest("[data-does]")?.dataset.does]?.());
  frame.addEventListener("keydown", (e) => {
    const does = e.altKey || e.ctrlKey || e.metaKey ? "" : SHORTCUTS[e.key];
    if (zoom[does]) press(keys.querySelector(`[data-does="${does}"]`));
    else if ((e.key === "Enter" || e.key === " ") && e.target === image) image.click();
    else return;
    e.preventDefault();
  });
  image.addEventListener("load", zoom.paint);
  zoom.paint();
}

// ---- the viewer

const viewers = new Set();
let watching = false;

/** The place for a viewer in a post: the editor leaves it out of the Markdown it writes. */
export function comparison(after: { after: (arg0: HTMLDivElement) => void }, name: string | undefined, id = "") {
  const host = document.createElement("div");
  if (id) host.id = id;
  host.dataset.comparison = name;
  host.setAttribute("contenteditable", "false");
  after.after(host);
  return host;
}

export async function viewer(host: HTMLSpanElement & { hidden: boolean }, { label, state, banks, look, settle = (next) => next, keepsZoom = [], steps, slices, canCompare = false, slides = false, screen = false }) {
  const rack = await standing(host);
  const words = screen ? ["Full screen", "Exit full screen"] : ["Expand", "Close"];
  const canSplit = canCompare || Boolean(look(state).left);
  const home = Object.assign(document.createElement("div"), { className: "viewer-home" });
  home.append(parts(`<div class="vx-craft-module viewer" role="group">
${banks.map((bank) => `<div class="viewer-bank" data-bank="${bank.id}">${bank.label ? `<span class="vx-craft-label" aria-hidden="true">${bank.label}</span>` : ""}<div class="vx-craft-strip"><div class="viewer-run" role="radiogroup" aria-label="${bank.name}"></div></div></div>`).join("\n")}
<div class="viewer-wide">${key("wide", words[0], { corner: "F" })}</div>
${canCompare ? `<div class="viewer-compare">${key("compare", "Compare", { corner: "C", led: true })}</div>` : ""}
<div class="viewer-stage"><div class="vx-craft-well viewer-bezel"><div class="viewer-ring"><div class="viewer-glass">
${slices ? [0, 1, 2].map((side) => `<div class="viewer-side" data-side="${side}"><div class="viewer-shift"></div></div>`).join("") + '<div class="viewer-cuts" aria-hidden="true"><i></i><i></i></div>' : '<div class="viewer-side" data-side="right"></div>'}${canSplit ? '<div class="viewer-side" data-side="left"></div>' : ""}
<span class="vx-craft-tag viewer-word" role="status"></span></div>
${canSplit ? `<div class="viewer-divider"><i class="vx-craft-led viewer-line" aria-hidden="true"></i><i class="vx-craft-fader-thumb viewer-grip" aria-hidden="true"></i><input type="range" min="0" max="100" value="50"></div>` : ""}
</div></div></div>
<div class="vx-craft-display viewer-readout" role="status"></div>
${steps ? `<div class="viewer-steps">${key("previous", "Prev", { corner: "←" })}${key("next", "Next", { corner: "→" })}</div>` : ""}
<div class="viewer-zoom">${ZOOM_KEYS}</div>
</div><dialog class="viewer-window"></dialog>`));
  const $ = (selector: string) => home.querySelector(selector);
  const plate = $(".viewer"), glass = $(".viewer-glass"), word = $(".viewer-word"), readout = $(".viewer-readout");
  const divider = $(".viewer-divider"), range = $(".viewer-divider input"), modal = $("dialog"), wide = $('[data-does="wide"]');
  plate.setAttribute("aria-label", label);
  modal.setAttribute("aria-label", label);
  plate.style.setProperty("--banks", banks.length);
  if (steps) plate.dataset.steps = "";
  if (canSplit || slices) plate.dataset.pair = "";
  if (slices) plate.dataset.slices = "";

  // ---- the divider
  let split = 50, two = canSplit && state.compare !== false, names = {};
  function slideTo(percent: number) {
    split = percent;
    if (!state.compare && canCompare) return choose("compare", true); // drawn out of its stop
    showSplit();
  }
  function showSplit() {
    const at = two ? split : 0; // one picture: parked at the left stop, its wire dark
    plate.style.setProperty("--split", at);
    range.value = at;
    range.setAttribute("aria-label", names.left ? `Percentage of ${names.left} visible` : "Divider");
    range.setAttribute("aria-valuetext", names.left ? `${Math.round(at)}% ${names.left}, ${Math.round(100 - at)}% ${names.right}` : two ? `${Math.round(at)}%` : "Parked: one picture");
    divider.firstElementChild.toggleAttribute("data-on", Boolean(names.left));
  }
  const slide = (e: { clientX: number }) => slideTo(splitAt(e.clientX, glass.getBoundingClientRect()));
  if (divider) {
    let grab = null;
    divider.addEventListener("pointerdown", (e) => {
      if (!e.isPrimary || e.button !== 0) return;
      e.preventDefault();
      range.focus({ preventScroll: true });
      const box = glass.getBoundingClientRect();
      // held where it was taken, so it does not jump under the finger
      grab = { id: e.pointerId, off: e.clientX - (box.left + (box.width * (two ? split : 0)) / 100) };
      divider.setPointerCapture(e.pointerId);
    });
    divider.addEventListener("pointermove", (e) => {
      if (grab?.id === e.pointerId) slideTo(splitAt(e.clientX - grab.off, glass.getBoundingClientRect()));
    });
    divider.addEventListener("lostpointercapture", () => { grab = null; });
    range.addEventListener("input", () => slideTo(Number(range.value)));
  }

  // ---- zoom
  let standingPictures: Node[] = [], cut = [];
  const opened = () => cut.find((slice) => slice.value === state[slices]);
  const zoom = zoomable(glass, glass, {
    pictures: () => standingPictures,
    painted: (view, zoomed) => {
      showZoom(plate, view);
      if (slices && !opened()) {
        $('[data-does="in"]').disabled = true; // three pictures: one is opened first
        glass.style.cursor = "pointer";
        glass.title = "Open this one";
      } else if (!slides) glass.title = view.scale === MAX ? "Reset zoom" : `Click to zoom${zoomed ? " · Drag to pan" : ""}`;
    },
    ready: () => standingPictures.length > 0,
    ...(slices && {
      pick(e) {
        const slice = !opened() && cut[e.target.closest(".viewer-side")?.dataset.side];
        if (slice) choose(slices, slice.value);
        return !opened() || Boolean(slice);
      },
    }),
    ...(slides && { tap: slide }),
    ...(canSplit && { drag: (e: { clientX: number }) => { if (names.left) slide(e); } }),
  });

  // a press on the picture takes the keyboard too, or the next arrow would be the page's and leave the post
  plate.tabIndex = -1;
  glass.addEventListener("pointerdown", () => (slides ? range : plate).focus({ preventScroll: true }));
  glass.addEventListener("mousedown", (e) => e.preventDefault());
  // focus put there by a press needs no ring round it until a key is used
  plate.addEventListener("pointerdown", () => { plate.dataset.pointer = ""; }, { capture: true });
  plate.addEventListener("keydown", () => { delete plate.dataset.pointer; }, { capture: true });

  // ---- the banks
  const runs = banks.map((bank) => [bank, $(`[data-bank="${bank.id}"] .viewer-run`)]);
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const showEnds = (run) => {
    run.toggleAttribute("data-before", run.scrollLeft > 1);
    run.toggleAttribute("data-after", run.scrollLeft + run.clientWidth < run.scrollWidth - 1);
  };
  /** Brings the chosen cap of a bank that slides to the middle of its slot. */
  function reveal(run, behavior = "instant") {
    const chosen = run.querySelector('[aria-checked="true"]');
    if (chosen && run.scrollWidth > run.clientWidth) run.scrollTo({ left: chosen.offsetLeft - (run.clientWidth - chosen.offsetWidth) / 2, behavior });
    showEnds(run);
  }
  function paintBanks() {
    for (const [bank, run] of runs) {
      const items = bank.items(state);
      const lit = bank.id === "left" && !state.compare ? undefined : state[bank.id];
      const labels = items.map((item) => item.label).join();
      if (run.dataset.items !== labels) {
        run.dataset.items = labels;
        run.replaceChildren(...items.map((item) => {
          const seg = Object.assign(document.createElement("button"), { type: "button", className: "vx-craft-seg", value: item.value, textContent: item.label });
          seg.setAttribute("role", "radio");
          return seg;
        }));
      }
      const stop = items.find((item) => item.value === lit) ?? items.find((item) => !item.off);
      items.forEach((item, i: string | number) => {
        const seg = run.children[i];
        seg.setAttribute("aria-checked", String(item.value === lit));
        seg.tabIndex = item === stop ? 0 : -1;
        seg.disabled = Boolean(item.off);
        seg.title = item.off || "";
      });
      reveal(run, reduced.matches ? "instant" : "smooth");
    }
    $('[data-does="compare"]')?.setAttribute("aria-pressed", String(Boolean(state.compare)));
  }
  const after = (id: string, value: boolean) => settle({ ...state, [id]: value, ...(id === "left" && canCompare && { compare: true }) }, id);
  function choose(id: string, value: boolean) {
    Object.assign(state, after(id, value));
    refresh(keepsZoom.includes(id) || id === "compare");
  }
  const step = (delta: number) => choose(steps, stepFrom(banks.find((bank) => bank.id === steps).items(state), state[steps], delta));
  for (const [bank, run] of runs) {
    // a button's value is a string, and an item's may be a number
    const valueOf = (seg: { value: string }) => bank.items(state).find((item) => String(item.value) === seg.value)?.value;
    run.addEventListener("click", (e) => {
      const seg = e.target.closest("button");
      if (seg) choose(bank.id, valueOf(seg));
    });
    const warm = (e) => {
      const seg = e.target.closest("button:enabled");
      if (seg) for (const side of Object.values(look(after(bank.id, valueOf(seg)))).flat()) if (side) fetchPicture(side.src).catch(() => {});
    };
    for (const sign of ["pointerover", "focusin", "pointerdown"]) run.addEventListener(sign, warm, { passive: true });
    run.addEventListener("keydown", (e) => {
      const delta = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      if ((!delta && e.key !== "Home" && e.key !== "End") || e.altKey || e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      const items = bank.items(state).filter((item) => !item.off);
      choose(bank.id, delta ? stepFrom(bank.items(state), valueOf(e.target), delta) : items.at(e.key === "Home" ? 0 : -1).value);
      run.querySelector('[aria-checked="true"]')?.focus({ preventScroll: true });
    });
    run.addEventListener("scroll", () => showEnds(run), { passive: true });
    new ResizeObserver(() => reveal(run)).observe(run);
  }

  // ---- what is shown: the keys answer at once; the picture, its badges and the readout change together
  let request = 0, late = 0;
  async function refresh(sameView = true) {
    const id = ++request;
    paintBanks();
    const looked = look(state);
    const sides = Object.entries(looked.slices ?? looked).filter(([, side]) => side);
    clearTimeout(late); // a choice overtaken by this one has no more to say
    late = setTimeout(() => { word.textContent = "Loading…"; plate.dataset.wait = "loading"; }, standingPictures.length ? 140 : 0);
    let images: Node[] = [];
    try {
      images = await Promise.all(sides.map(([, side]) => picture(side)));
    } catch {}
    if (id !== request) return;
    clearTimeout(late);
    cut = images.length && slices ? looked.slices : [];
    standingPictures = slices ? images.filter((_, i) => cut[i] === opened()) : images;
    two = canSplit && sides.length === 2;
    names = images.length ? Object.fromEntries(sides.map(([side, { name }]) => [side, name])) : {};
    for (const slot of glass.querySelectorAll(".viewer-side")) {
      const i = sides.findIndex(([side]) => side === slot.dataset.side);
      const shift = slot.querySelector(".viewer-shift"); // stays, so that it can move from slice to frame
      if (!images[i]) shift ? shift.replaceChildren() : slot.replaceChildren();
      else {
        if (shift) {
          shift.replaceChildren(images[i]);
          slot.replaceChildren(shift);
          const { focus, band = focus } = sides[i][1];
          for (const [kind, at] of Object.entries({ focus, band })) for (const [name, n] of Object.entries(at)) slot.style.setProperty(`--${kind}-${name}`, n);
          slot.toggleAttribute("data-open", sides[i][1] === opened());
          slot.inert = Boolean(opened()) && sides[i][1] !== opened();
        } else slot.replaceChildren(images[i]);
        if (!sides[i][1].badge) continue;
        const badge = Object.assign(document.createElement("span"), { className: "vx-craft-tag viewer-badge", textContent: sides[i][1].badge });
        badge.setAttribute("aria-hidden", "true"); // the picture's own words say it
        slot.append(badge);
      }
    }
    if (images.length) delete plate.dataset.wait;
    else plate.dataset.wait = "failed";
    word.textContent = images.length ? "" : "Picture unavailable. Choose a view to try again.";
    plate.toggleAttribute("data-open", Boolean(opened()));
    const order = { left: 0, right: 1, 0: 0, 1: 1, 2: 2 };
    readout.replaceChildren(...sides.filter(([, side]) => !opened() || side === opened()).toSorted(([a], [b]) => order[a] - order[b]).map(([side, { name, notes = [] }]) => {
      const line = document.createElement("div");
      line.dataset.side = side;
      line.append(Object.assign(document.createElement("b"), { textContent: name }), ...notes.map((note) => Object.assign(document.createElement("span"), { textContent: note })));
      return line;
    }));
    if (divider) showSplit();
    if (!sameView) zoom.reset();
    zoom.paint();
  }

  // ---- the wide view
  const isWide = () => modal.open || plate.matches(":fullscreen");
  function showWide() {
    plate.toggleAttribute("data-wide", isWide());
    wide.querySelector(".vx-craft-legend").textContent = words[Number(isWide())];
    for (const [, run] of runs) reveal(run); // a bank that moved house has slid back to its start
  }
  async function turnWide() {
    if (modal.open) return modal.close();
    if (plate.matches(":fullscreen")) return document.exitFullscreen();
    if (screen && document.fullscreenEnabled) {
      try { return await plate.requestFullscreen(); } catch {}
    }
    home.style.minBlockSize = `${home.getBoundingClientRect().height}px`; // the page keeps the viewer's place
    modal.append(plate);
    modal.showModal();
    showWide();
    wide.focus({ preventScroll: true });
  }
  modal.addEventListener("close", () => {
    modal.before(plate);
    home.style.minBlockSize = "";
    showWide();
    wide.focus({ preventScroll: true });
  });
  plate.addEventListener("fullscreenchange", showWide);

  // ---- the keys
  const does = {
    wide: turnWide, in: zoom.in, out: zoom.out, reset: zoom.reset,
    compare() {
      if (!state.compare && (split < 5 || split > 95)) split = 50; // two pictures, and both to be seen
      choose("compare", !state.compare);
    },
    previous: () => step(-1), next: () => step(1),
  };
  plate.addEventListener("click", (e) => does[e.target.closest("[data-does]")?.dataset.does]?.());
  plate.addEventListener("keydown", (e) => {
    if (!steps || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.target === range) return;
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    press($(`[data-does="${e.key === "ArrowLeft" ? "previous" : "next"}"]`));
  });
  for (const [name, action] of Object.entries({ F: "wide", C: "compare", 0: "reset", Plus: "in", "-": "out" })) $(`[data-does="${action}"]`)?.setAttribute("aria-keyshortcuts", name);
  viewers.add({ plate, isWide });
  if (!watching) document.addEventListener("keydown", shortcut);
  watching = true;

  rack.append(home);
  paintBanks();
  showZoom(plate, { scale: 1 });
  if (divider) showSplit();
  // the pictures wait until the viewer is near, and its place on the page does not
  new IntersectionObserver((seen, watch) => {
    if (!seen.some((entry) => entry.isIntersecting)) return;
    watch.disconnect();
    refresh();
  }, { rootMargin: "900px" }).observe(home);
}

// ---- the shortcuts etched on the caps, for the viewer in use or else the one being looked at

const SHORTCUTS = { f: "wide", c: "compare", 0: "reset", "+": "in", "=": "in", "-": "out" };
/** Presses a cap from the keyboard: it goes down for as long as the key does. */
function press(button: Element | null) {
  if (!button || button.disabled) return;
  button.style.setProperty("--vx-press", "1");
  const up = () => button.style.removeProperty("--vx-press");
  for (const end of ["keyup", "blur"]) addEventListener(end, up, { once: true });
  button.click();
}
function shortcut(e) {
  const does = SHORTCUTS[e.key.toLowerCase()];
  if (!does || e.defaultPrevented || e.repeat || e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
  if (e.shiftKey && does !== "in") return;
  const [target] = e.composedPath();
  if (target.isContentEditable || target.closest?.('input:not([type="range"]), select, textarea, [role="textbox"]')) return;
  const open = document.querySelector("dialog[open]");
  const middle = innerHeight / 2;
  const far = ({ plate }) => {
    if (e.composedPath().includes(plate)) return -1;
    const box = plate.getBoundingClientRect();
    return box.bottom < 0 || box.top > innerHeight ? Infinity : Math.abs((box.top + box.bottom) / 2 - middle);
  };
  const near = [...viewers].filter((v) => !open || open.contains(v.plate)).map((v) => ({ v, far: v.isWide() ? -2 : far(v) })).sort((a, b) => a.far - b.far)[0];
  const button = near?.far < Infinity && near.v.plate.querySelector(`[data-does="${does}"]`);
  if (!button) return;
  e.preventDefault();
  press(button);
}
