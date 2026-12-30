// The Finish & Fittings bench: what the studio's pages and the blog's share. The SD-01's scope, the
// swatches, and a build that is tried on before it is saved. The page brings its own layout and
// marks its parts with the data attributes mountBench reads.
import { bindHardwareRange } from './hardware-controls.ts';
import { applyHardwareBuild, HARDWARE_BUILD_KEY, HARDWARE_PRESETS, loadHardwareBuild, resolveHardwareBuild, saveHardwareBuild } from './hardware-theme.js';
import { auditionSwitchSound } from './sound.ts';
import type { HwBuild } from '../../../page/hw-ui/theme.ts';

/** HARDWARE_PRESETS as it is used here. Its JavaScript is read as holding only the default build's own words. */
type Presets = Record<string, { name: string; build: Readonly<HwBuild> }>;
/** Where a build is kept: localStorage, or a stand-in. */
export type BuildStorage = Pick<Storage, 'getItem' | 'setItem'>;

// Seven offset traces through the same sampled signal. Contour changes its envelope;
// a scan advances the sampling phase without requiring motion or an animation loop.
export function scopePaths(lamp: number, contour: number, scan: number): string[] {
  const spread = contour / 100;
  return Array.from({ length: 7 }, (_, row) => {
    const points: string[] = [];
    for (let x = 0; x <= 300; x += 3) {
      const t = x / 300;
      const envelope = Math.sin(Math.PI * t) ** 2;
      const phase = t * Math.PI * (4 + lamp) + scan * .8 + row * .18;
      const y = 12 + row * 7 - envelope * (5 + 9 * spread) * Math.sin(phase);
      points.push(`${x === 0 ? 'M' : 'L'}${x},${y.toFixed(1)}`);
    }
    return points.join('');
  });
}

// Presets include additional variants of the four cap families shown in the inspector.
export function capFamily(material: string): string {
  if (material.startsWith('frosted-')) return 'frosted-purple';
  if (['low-profile-pbt', 'glazed-ceramic'].includes(material)) return 'sculpted-pbt';
  return material;
}

/** Press the swatches that `build` has. Returns them by the field each one sets. */
export function renderSwatches(fields: Iterable<HTMLButtonElement>, build: HwBuild, mat: string | null): Map<string, HTMLButtonElement> {
  const values: Record<string, unknown> = { ...build, deskMat: mat, keycapMaterial: capFamily(build.keycapMaterial) };
  const selected = new Map<string, HTMLButtonElement>();
  for (const button of fields) {
    const field = button.dataset.field!; // it is what makes a button one of these
    const active = values[field] === button.value;
    button.setAttribute('aria-pressed', String(active));
    if (active) selected.set(field, button);
    if (field === 'deskMat') button.disabled = build.syncMatToEnclosure;
  }
  return selected;
}

// Keep preview edits across unrelated writes from another tab. Applying a single fitting
// must also preserve choices made by the other same-origin tools since this page opened.
export interface HardwareWorkspace {
  /** Take up what other pages saved meanwhile, under what is still only tried on here. */
  refresh(): HwBuild;
  edit(patch: Partial<HwBuild>): HwBuild;
  /** Save it. False if the browser could not. */
  apply(): boolean;
  readonly build: HwBuild;
}
export function hardwareWorkspace(storage?: BuildStorage): HardwareWorkspace {
  let pending: Partial<HwBuild> = {};
  let build: HwBuild = loadHardwareBuild(storage);
  function refresh() {
    build = resolveHardwareBuild({ ...loadHardwareBuild(storage), ...pending });
    return build;
  }
  function edit(patch: Partial<HwBuild>) {
    Object.assign(pending, patch);
    build = resolveHardwareBuild({ ...build, ...patch });
    return build;
  }
  function apply() {
    refresh();
    let saved = false;
    saveHardwareBuild(build, { setItem(key: string, value: string) {
      const destination = storage === undefined ? globalThis.localStorage : storage;
      destination.setItem(key, value);
      saved = true;
    } });
    if (saved) pending = {};
    return saved;
  }
  return { refresh, edit, apply, get build() { return build } };
}

const TRACES = ['#f5bd79', '#8adbe0', '#d5b0f2', '#fa9c7f'];

export interface BenchOptions {
  /** The window to listen to. Left out: the one `root` is in. */
  win?: Window;
  /** Aborted when the page is left: the bench drops what it listens to. */
  signal?: AbortSignal;
  /** Save each change at once. */
  live?: boolean;
}
/** What the page's shortcuts work. */
export interface Bench { turn(steps: number): void; scan(): void }

/**
 * Work a bench inside `root` (a hardware surface). Any part may be missing:
 *   [data-light] ranges and [data-percent] outputs  case light
 *   [data-field] buttons (value: the choice), [data-read] and [data-read-mat] outputs
 *   [data-preset] buttons, #match, #hardware-finish, #switch-sound, .audition
 *   [data-traces], #contour and [data-contour], [data-lamp] and [data-lamp-name], #scan
 *   #apply and #result
 * `live` saves every change at once, for a page with one dial and no Apply key.
 * Returns { turn(steps), scan() } for the page's shortcuts (benchShortcut).
 */
export function mountBench(root: HTMLElement, { win, signal, live = false }: BenchOptions = {}): Bench {
  const doc = root.ownerDocument;
  win ??= doc.defaultView!; // the page is in a window
  const find = <E extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<E>(selector);
  const all = <E extends HTMLElement = HTMLElement>(selector: string) => [...root.querySelectorAll<E>(selector)];
  const workspace = hardwareWorkspace();
  const lights = all<HTMLInputElement>('[data-light]'), percents = all('[data-percent]');
  const fields = all<HTMLButtonElement>('[data-field]'), readouts = all('[data-read]'), presets = all('[data-preset]');
  const ranges = all<HTMLInputElement>('.vx-craft-range > input').map(bindHardwareRange);
  signal?.addEventListener('abort', () => ranges.forEach((range) => range.dispose()), { once: true });
  const match = find<HTMLInputElement>('#match'), metal = find<HTMLSelectElement>('#hardware-finish'), sound = find<HTMLSelectElement>('#switch-sound');
  const result = find('#result'), matName = find('[data-read-mat]');
  const say = (words: string) => { if (result) result.textContent = words; };

  function render() {
    const { build } = workspace;
    applyHardwareBuild(root, build);
    const percent = Math.round(build.lightingBrightness * 100);
    for (const light of lights) {
      light.value = String(percent);
      light.setAttribute('aria-valuetext', percent + '%');
    }
    for (const output of percents) output.textContent = percent + '%';
    for (const range of ranges) range.sync();
    const mat = root.getAttribute('data-vx-mat');
    if (match) match.checked = build.syncMatToEnclosure;
    if (matName) matName.textContent = mat!.replaceAll('-', ' '); // a hardware surface has it: applyHardwareBuild has just set it
    if (metal) metal.value = build.hardwareFinish;
    if (sound) sound.value = build.switchSound;
    const selected = renderSwatches(fields, build, mat);
    for (const readout of readouts) {
      const field = readout.dataset.read!; // as with a swatch
      // a build can hold a choice the page has no swatch for
      const name = selected.get(field)?.textContent.trim() ?? '';
      readout.textContent = name + (field === 'lightingMode' ? ' · ' + percent + '%' : '');
    }
    for (const button of presets) {
      const preset = (HARDWARE_PRESETS as Presets)[button.dataset.preset!].build; // the page's buttons name presets that exist
      button.setAttribute('aria-pressed', String((Object.keys(preset) as (keyof HwBuild)[]).every((key) => build[key] === preset[key])));
    }
  }
  function change(patch: Partial<HwBuild>) {
    workspace.edit(patch);
    if (live) workspace.apply();
    say('');
    render();
  }
  function restore() {
    workspace.refresh();
    say('');
    render();
  }
  for (const light of lights) light.addEventListener('input', () => change({ lightingBrightness: light.valueAsNumber / 100 }));
  win.addEventListener('pageshow', (event) => { if (event.persisted) restore(); }, { signal });
  win.addEventListener('storage', (event) => { if (event.key === HARDWARE_BUILD_KEY || event.key === null) restore(); }, { signal });

  const audition = () => { auditionSwitchSound(workspace.build.switchSound).catch(() => say('This browser could not play the switch sound.')); };
  for (const button of presets) button.addEventListener('click', () => change((HARDWARE_PRESETS as Presets)[button.dataset.preset!].build));
  for (const button of fields) button.addEventListener('click', () => {
    if (button.disabled) return;
    const value = button.value === 'frosted-purple' && workspace.build.enclosure === 'jade-poly' ? 'frosted-jade' : button.value;
    change({ [button.dataset.field!]: value }); // resolveHardwareBuild drops a field or a value it does not know
  });
  match?.addEventListener('change', () => change({ syncMatToEnclosure: match.checked }));
  metal?.addEventListener('change', () => change({ hardwareFinish: metal.value }));
  sound?.addEventListener('change', () => { change({ switchSound: sound.value }); audition(); });
  find('.audition')?.addEventListener('click', audition);

  const traces = find('[data-traces]'), contour = find<HTMLInputElement>('#contour'), depth = find('[data-contour]');
  const paths = traces ? Array.from({ length: 7 }, () => {
    const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
    traces.append(path);
    return path;
  }) : [];
  let lamp = 0, scanned = 0;
  function draw() {
    const value = contour?.valueAsNumber ?? 46;
    if (depth) depth.textContent = String(value);
    if (!traces) return;
    scopePaths(lamp, value, scanned).forEach((d, i) => paths[i].setAttribute('d', d));
    // the whole screen glows in the lamp's colour, its words too where the page asks
    (traces.closest<HTMLElement>('.vx-craft-display') ?? traces).style.setProperty('--trace', TRACES[lamp]);
  }
  const lamps = all('button[data-lamp]');
  for (const button of lamps) button.addEventListener('click', () => {
    lamp = Number(button.dataset.lamp);
    for (const key of lamps) key.setAttribute('aria-pressed', String(key === button));
    const name = find('[data-lamp-name]');
    if (name) name.textContent = button.textContent.trim();
    draw();
    audition();
  });
  const scan = find('#scan');
  if (scan?.localName === 'button') scan.addEventListener('click', () => { scanned++; draw(); audition(); });
  contour?.addEventListener('input', draw);
  find('#apply')?.addEventListener('click', () => {
    // The kit tolerates blocked or full storage. Report a preview for this page only when the
    // browser could not write the build.
    say(workspace.apply() ? 'Applied to workspace.' : 'Preview active. This browser could not save your build.');
    render();
  });
  render();
  draw();
  return {
    turn: (steps: number) => change({ lightingBrightness: (Math.round(workspace.build.lightingBrightness * 100) + steps) / 100 }),
    scan: () => scan?.click(),
  };
}

/** True when a key press belongs to the focused control or the browser, not to a page's shortcuts. */
export function keyIsTaken(event: KeyboardEvent): boolean {
  return event.defaultPrevented || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing ||
    (event.target as HTMLElement).isContentEditable || Boolean((event.target as HTMLElement).closest?.('input, select, textarea, [role="textbox"]'));
}

/** ← and → turn the bench's light, Space scans. */
export function benchShortcut(event: KeyboardEvent, { turn, scan }: Partial<Bench>): void {
  if (keyIsTaken(event)) return;
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault();
    turn!(event.key === 'ArrowRight' ? 1 : -1); // a page that hands its keys to a bench has one
  } else if (event.key === ' ' && !(event.target as HTMLElement).closest?.('button, a')) {
    event.preventDefault();
    scan!(); // as above
  }
}
