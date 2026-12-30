// Voxelmorphism. Plain HTML and CSS carry the interface; this turns each control into voxels
// where a renderer is available. Without one, or with data-vx-plain on <html>, the CSS stands alone.

import { Stage } from './core/stage.ts';
import { Renderer } from './core/gl.ts';
import { renderer as engine } from './engine.ts';
import { button } from './components/button.ts';
import { lampKey } from './components/lamp-key.ts';
import { toggle } from './components/toggle.ts';
import { instrument, settings } from './looks/instrument.ts';
import { backplane } from './components/backplane.ts';
import { rotary } from './components/rotary.ts';
import { slider } from './components/slider.ts';
import { field } from './components/field.ts';
import { card } from './components/card.ts';
import { list } from './components/list.ts';
import { tabs } from './components/tabs.ts';
import { meter } from './components/meter.ts';
import { menu } from './components/menu.ts';
import { dialog } from './components/dialog.ts';
import { toastDef, makeToast } from './components/toast.ts';
import { lettering } from './components/lettering.ts';
import { block } from './components/block.ts';
import { groove, recess, lamp, pointer, applyTheme } from './looks/lit.ts';
import './looks/slim.ts';
import { accordion } from './components/accordion.ts';
import { avatar } from './components/avatar.ts';
import { callout } from './components/callout.ts';
import { checkbox } from './components/checkbox.ts';
import { collapsible } from './components/collapsible.ts';
import { hoverCard } from './components/hover-card.ts';
import { kbd } from './components/kbd.ts';
import { listGroup } from './components/list-group.ts';
import { pagination } from './components/pagination.ts';
import { popover } from './components/popover.ts';
import { prose } from './components/prose.ts';
import { radio } from './components/radio.ts';
import { scrollArea } from './components/scroll-area.ts';
import { scrollSpy } from './components/scroll-spy.ts';
import { select } from './components/select.ts';
import { skeleton } from './components/skeleton.ts';
import { spinner } from './components/spinner.ts';
import { stepper } from './components/stepper.ts';
import { table } from './components/table.ts';
import { toggleButton } from './components/toggle-button.ts';
import { toggleGroup } from './components/toggle-group.ts';
import { tooltip } from './components/tooltip.ts';
import { validation } from './components/validation.ts';
import { bubble } from './components/bubble.ts';
import { messageScroller } from './components/message-scroller.ts';
import { attachment } from './components/attachment.ts';
import { questionnaire } from './components/questionnaire.ts';
import { trace } from './components/trace.ts';
import { sheet } from './components/sheet.ts';
import { drawer } from './components/drawer.ts';
import { contextMenu } from './components/context-menu.ts';
import { dataTable } from './components/data-table.ts';
import { chart } from './components/chart.ts';
import { themePicker } from './components/theme-picker.ts';
import { navs } from './components/navs.ts';
import { navbar } from './components/navbar.ts';
import { sidebar } from './components/sidebar.ts';
import { navigationMenu, navigationMenuFloat } from './components/navigation-menu.ts';
import { menubar } from './components/menubar.ts';
import { commandPalette } from './components/command-palette.ts';
import { combobox } from './components/combobox.ts';
import { calendar } from './components/calendar.ts';
import { datePicker } from './components/date-picker.ts';
import { carousel } from './components/carousel.ts';
import { resizable } from './components/resizable.ts';
import { codeInput } from './components/code-input.ts';
import { behave, unbehave, plainPart, wireTabs } from './plain.ts';
import { hardwareSwitchSound } from './core/hardware-theme.js';
import { cue } from './core/sound.ts';
import type { AccentTheme } from './core/look.ts';
import type { AnyPart, KitRenderer, Live, PartDefinition } from './core/stage.ts';
import type { Root } from './plain.ts';

export type { AnyPart, Binding, KitRenderer, Label, Live, PartDefinition, Stage } from './core/stage.ts';
export type { AccentTheme, Look, LookChanges, PartDrawing } from './core/look.ts';
export type { Material, MaterialOptions, Theme } from './core/materials.ts';
export type { EffectName, PlayOptions, SpringShape } from './core/motion.ts';
export type { On } from './components/util.ts';
export type { Font, FontSource } from './core/fonts/index.ts';
export type { Root } from './plain.ts';
export { Model, Part } from './core/model.ts';
export { MATERIALS, LIGHTS, defineMaterial } from './core/materials.ts';
export { LOOKS, defineLook } from './core/look.ts';
export { FULL, halo, byTheme, warmth, lightName, kindOf, ring, hole, cap, bezel } from './core/light.ts';
export { THEMES } from './looks/lit.ts';
export { SLIM_FINISHES, applySlimFinish, slimFinish } from './looks/slim.ts';
export { pick, picked, restore, EARLY } from './components/theme-picker.ts';
export { listeners, clamp } from './components/util.ts';
export { wrapLabel } from './components/util.ts';
export { Spring, assemble, crumble, PRESS, RELEASE, SLIDE, CALM, PANEL, MOMENTUM_DECAY, projectMomentum, rubberBand } from './core/motion.ts';
export { FONTS, registerFont, makeFont, layout as layoutText, measure as measureText } from './core/fonts/index.ts';

export { plant, pot, STAGES, stageOf } from './core/plant.ts';
export { sound, cue, volume as soundVolume, auditionSwitchSound } from './core/sound.ts';
export { HARDWARE_BUILD_KEY, HARDWARE_PICKED_KEY, HARDWARE_OPTIONS, HARDWARE_PRESETS, SWITCH_SOUNDS,
  resolveHardwareBuild, loadHardwareBuild, saveHardwareBuild, applyHardwareBuild, linkWithFinish, takeFinish } from './core/hardware-theme.js';
export { bindHardwareRange, mountStereoVu } from './core/hardware-controls.ts';

const hardwareStroke: PartDefinition<HTMLButtonElement | HTMLInputElement> = {
  name: 'hardware-stroke',
  selector: '.vx-craft-key, .vx-craft-toggle > input',
  plain(el, on) {
    if (!hardwareSwitchSound(el)) return;
    return button.plain(el, on, {
      momentary: true,
      keys: el.type === 'checkbox' ? [' '] : [' ', 'Enter'],
      play: (name) => cue(name, { target: el }),
    } as Parameters<typeof button.plain>[2]); // button.ts takes `momentary` too, which its type does not say yet
  },
};

/** Every part that adopt() looks for. define() adds one. */
export const components: AnyPart[] = [
  button, lampKey, toggle, slider, rotary, backplane, field, card, list, tabs, meter, menu, dialog, toastDef, lettering, block, groove, recess, lamp, pointer,
  accordion, avatar, callout, checkbox, collapsible, hoverCard, kbd, listGroup, pagination, popover, prose, radio, scrollArea, scrollSpy, select, skeleton, spinner, stepper, table, toggleButton, toggleGroup, tooltip, validation,
  bubble, messageScroller, attachment, questionnaire, trace, sheet, drawer, contextMenu, dataTable, chart, themePicker,
  navs, navbar, sidebar, navigationMenu, navigationMenuFloat, menubar, commandPalette, combobox,
  calendar, datePicker, carousel, resizable, codeInput,
  { name: 'hardware-tabs', selector: '.vx-craft-tabs', plain: wireTabs },
  hardwareStroke,
];
// what a part must do with no voxels at all
for (const def of components) if (def.plain) plainPart(def.selector, def.plain);
let stage: Stage | null = null;

// The renderer. By default it is the Voxelwright engine's (WebGPU, src/engine.ts). use() hands the
// kit another. Where there is no WebGPU the kit's own WebGL2 renderer (core/gl.ts) still stands
// in; it goes once the plain version looks right, and such a browser then gets the plain page.
let given: KitRenderer | null | undefined;          // undefined: the default; null: none, the page stays plain; else a renderer
let pending: Promise<Stage | null> | null = null; // a promise while a renderer is still on its way
let waiting: [act: (root: Root) => unknown, root: Root][] = [];   // what adopt() and release() were asked for meanwhile, in order

// Ask for the default renderer, once, the first time the page wants voxels. A WebGPU device
// takes a moment, so the page is plain until it arrives, exactly as with use(). A page that is
// plain by choice asks for nothing, and neither does one that was handed a renderer (or null).
function auto(): void {
  if (given !== undefined || pending || stage || typeof document === 'undefined') return;
  if (document.documentElement.hasAttribute('data-vx-plain')) return;
  if (!globalThis.navigator?.gpu) return; // no WebGPU: given stays undefined, and WebGL2 stands in
  use(engine().then((r) => r ?? own(), own));
}
// The stand-in, or null where there is no WebGL2 either.
function own(): KitRenderer | null {
  try { return Renderer.supported() ? new Renderer() : null; } catch { return null; }
}

/**
 * Hand the kit a renderer: anything with draw(frame, target), or a promise for one (a WebGPU
 * device takes a moment). target is the part's 2D context; a renderer with ownsCanvas: true is
 * given the part's canvas element instead and takes its own context on it (the kit still makes
 * and sizes the canvas, and never reads it back). The kit sets two hooks on the renderer:
 * onrestore(), to call after a lost context or device is back (every part is drawn again), and
 * onfail(), to call if it can never draw again (every part goes back to plain CSS, and the
 * document hears a `vx-plain` event). Call use() before adopt(). While the promise is open the page is plain and
 * adopt() remembers what it was asked for; if it settles on nothing, the page stays plain.
 * Returns a promise for the stage, or null.
 */
export function use(renderer: KitRenderer | null | Promise<KitRenderer | null>): Promise<Stage | null> {
  if (stage) throw new Error('voxelmorphism: use() must come before the first adopt()');
  const mine: Promise<Stage | null> = (pending = Promise.resolve(renderer).catch(() => null).then((r) => {
    if (pending !== mine) return stage; // a later use() replaced this one
    given = r && typeof r.draw === 'function' ? r : null;
    pending = null;
    const roots = waiting; waiting = [];
    for (const [act, root] of roots) if (root === document || root.isConnected) act(root);
    return stage;
  }));
  return mine;
}

// The fonts for the words on keys. A menu's items are not drawn until it first opens, so without
// this their font would arrive mid-build, resize the menu and cut its assembly short.
let keyFonts: Promise<unknown> | null = null;
function loadKeyFonts(): Promise<unknown> {
  if (keyFonts || typeof document === 'undefined' || !document.fonts?.load) return keyFonts ?? Promise.resolve();
  const family = getComputedStyle(document.documentElement).getPropertyValue('--vx-key-font').trim();
  keyFonts = family ? Promise.all([400, 700].map((w) => document.fonts.load(`${w} 20px ${family}`).catch(() => {}))) : Promise.resolve();
  return keyFonts;
}

/**
 * Resolves once it is known whether the page is live, and the fonts for key labels are in:
 * to the stage, or to null if the page is plain.
 */
export function ready(): Promise<Stage | null> {
  auto();
  if (pending) return pending.then(() => ready());
  return loadKeyFonts().then(() => getStage());
}

/** True while the CSS stands alone: by choice, for want of a renderer, or while one is on its way. */
export function plain(): boolean {
  auto();
  if (document.documentElement.hasAttribute('data-vx-plain') || pending) return true;
  return given === undefined ? !Renderer.supported() : given === null;
}

/** The stage, made on first use. Null when the page is plain. */
export function getStage(): Stage | null {
  if (stage || plain()) return stage;
  try { stage = new Stage(given ?? new Renderer()); } catch { stage = null; }
  if (stage) stage.onfail = fail;
  return stage;
}

// The renderer can never draw again (a device lost, and no other to be had). Every part goes
// back to plain CSS with its behaviour, and the page stays plain from here on.
function fail(): void {
  const st = stage;
  if (!st) return;
  release(document);
  stage = null;
  given = null;
  document.dispatchEvent(new CustomEvent('vx-plain'));
}

/**
 * Turn every Voxelmorphism element under root into voxels. Safe to call again after adding nodes.
 * Returns the stage, or null if the page is plain (if a renderer is on its way, the call is kept
 * and made when it arrives).
 */
export function adopt(root: Root = document): Stage | null {
  auto();
  if (pending && !document.documentElement.hasAttribute('data-vx-plain')) {
    waiting.push([adopt, root]);
    return null;
  }
  loadKeyFonts();
  fitFromMarkup();
  const st = getStage();
  // plain: no voxels, but tabs, dialogs and menus still get their behaviour
  if (!st) { behave(root); return null; }
  for (const def of components) {
    const found = root.querySelectorAll ? [...root.querySelectorAll<HTMLElement>(def.selector)] : [];
    if (root.matches?.(def.selector)) found.unshift(root as HTMLElement); // only an element has matches()
    for (const el of found) { unbehave(el); st.add(el, def); }
  }
  return st;
}

/** Give an element, and everything under it, back to plain CSS. */
export function release(root: Root = document): void {
  if (pending) { waiting.push([release, root]); return; }
  if (!stage) return;
  const bound = stage.boundUnder(root);
  for (const el of bound) stage.remove(el);
  for (const el of bound) behave(el, false);
}

/**
 * Say that an element changed in a way the kit cannot hear. Setting a slider's value or a
 * switch's checked from code is heard by itself; call this after changing anything else that a
 * part is drawn from (its text, its attributes, its children). It rebuilds the part.
 */
export function refresh(el: Element): void {
  stage?.lives.get(el)?.rebuild();
  for (const binding of stage?.bindings.get(el)?.values() ?? []) binding.def.refresh?.(binding);
}

/** The live model behind an element, or null when the element only has behavior. */
export function live(el: Element): Live | null {
  return stage?.lives.get(el) ?? null;
}

/**
 * Set the lit look's theme: 'bay', 'rose', 'dusk', or an object shaped like one of THEMES. Every
 * part that is drawn is recoloured, and the stylesheet's tokens follow.
 */
export function theme(t?: string | AccentTheme): AccentTheme {
  const th = applyTheme(t as string); // it takes the object too (looks/lit.ts)
  if (stage) for (const l of stage.lives.values()) l.recolor();
  return th;
}

let fittedNow: ReturnType<typeof settings> | null = null;
// A page that names its fittings in its HTML (<html data-shell="walnut" data-caps="field">) is
// fitted by its first adopt(): the stylesheet has its colours already, by day and at night, and
// this gives the voxels the same. fitInstrument() called earlier wins.
function fitFromMarkup(): void {
  const d = document.documentElement.dataset;
  if (fittedNow || !d.shell) return;
  fitInstrument({ shell: d.shell, caps: d.caps, profile: d.profile, rail: d.rail });
}

/** Fit an enclosure, cap set, profile and backlight to the lit kit. May be called before adopt(). */
export function fitInstrument(choice: { shell?: string; caps?: string; profile?: string; rail?: string }): ReturnType<typeof settings> {
  const fitted = settings(choice);
  fittedNow = fitted;
  instrument(fitted, document.documentElement, stage);
  return fitted;
}

/** Omit build for behavior only. A mixed definition can select its drawn variant with draws(el). */
export function define<E extends HTMLElement, S extends object>(def: PartDefinition<E, S>): void {
  if (components.includes(def)) return;
  components.push(def);
  // what it must do with no voxels at all (keys, opening, closing): def.plain(el, on)
  if (def.plain) plainPart(def.selector, def.plain);
}

/** Show a toast: toast('Watered.', { kind: 'done' | 'failed' | 'note', duration }). Works plain too. */
export const toast = makeToast((el?: Root) => adopt(el), (el: Element) => live(el));

/** Close a dialog the way its own buttons do: it lowers, then closes. */
export function closeDialog(el: HTMLDialogElement, value?: string): void {
  // a dialog that is drawn keeps its own way to close there (components/dialog.ts)
  const l = live(el) as Live<HTMLDialogElement, { leave?(value?: string): void }> | null;
  if (l?.state.leave) return l.state.leave(value);
  el.close(value);
}
