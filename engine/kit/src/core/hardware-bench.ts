// @ts-nocheck
// The Finish & Fittings bench: what the studio's pages and the blog's share. The SD-01's scope, the
// swatches, and a build that is tried on before it is saved. The page brings its own layout and
// marks its parts with the data attributes mountBench reads.
import { bindHardwareRange } from './hardware-controls.ts';
import { applyHardwareBuild, HARDWARE_BUILD_KEY, HARDWARE_PRESETS, loadHardwareBuild, resolveHardwareBuild, saveHardwareBuild } from './hardware-theme.js';
import { auditionSwitchSound } from './sound.ts';

// Seven offset traces through the same sampled signal. Contour changes its envelope;
// a scan advances the sampling phase without requiring motion or an animation loop.
export function scopePaths(lamp: number, contour: number, scan: number) {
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
export function capFamily(material: string) {
  if (material.startsWith('frosted-')) return 'frosted-purple';
  if (['low-profile-pbt', 'glazed-ceramic'].includes(material)) return 'sculpted-pbt';
  return material;
}

export function renderSwatches(fields, build, mat) {
  const values = { ...build, deskMat: mat, keycapMaterial: capFamily(build.keycapMaterial) };
  const selected = new Map();
  for (const button of fields) {
    const field = button.dataset.field;
    const active = values[field] === button.value;
    button.setAttribute('aria-pressed', String(active));
    if (active) selected.set(field, button);
    if (field === 'deskMat') button.disabled = build.syncMatToEnclosure;
  }
  return selected;
}

// Keep preview edits across unrelated writes from another tab. Applying a single fitting
// must also preserve choices made by the other same-origin tools since this page opened.
export function hardwareWorkspace(storage) {
  let pending = {};
  let build = loadHardwareBuild(storage);
  function refresh() {
    build = resolveHardwareBuild({ ...loadHardwareBuild(storage), ...pending });
    return build;
  }
  function edit(patch) {
    Object.assign(pending, patch);
    build = resolveHardwareBuild({ ...build, ...patch });
    return build;
  }
  function apply() {
    refresh();
    let saved = false;
    saveHardwareBuild(build, { setItem(key, value) {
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
export function mountBench(root, { win, signal, live = false } = {}) {
  const doc = root.ownerDocument;
  win ??= doc.defaultView;
  const find = (selector: string) => root.querySelector(selector);
  const all = (selector: string) => [...root.querySelectorAll(selector)];
  const workspace = hardwareWorkspace();
  const lights = all('[data-light]'), percents = all('[data-percent]');
  const fields = all('[data-field]'), readouts = all('[data-read]'), presets = all('[data-preset]');
  const ranges = all('.vx-craft-range > input').map(bindHardwareRange);
  signal?.addEventListener('abort', () => ranges.forEach((range) => range.dispose()), { once: true });
  const match = find('#match'), metal = find('#hardware-finish'), sound = find('#switch-sound');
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
    if (matName) matName.textContent = mat.replaceAll('-', ' ');
    if (metal) metal.value = build.hardwareFinish;
    if (sound) sound.value = build.switchSound;
    const selected = renderSwatches(fields, build, mat);
    for (const readout of readouts) {
      const field = readout.dataset.read;
      // a build can hold a choice the page has no swatch for
      const name = selected.get(field)?.textContent.trim() ?? '';
      readout.textContent = name + (field === 'lightingMode' ? ' · ' + percent + '%' : '');
    }
    for (const button of presets) {
      const preset = HARDWARE_PRESETS[button.dataset.preset].build;
      button.setAttribute('aria-pressed', String(Object.keys(preset).every((key) => build[key] === preset[key])));
    }
  }
  function change(patch) {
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
  win.addEventListener('storage', (event: { key: string | null }) => { if (event.key === HARDWARE_BUILD_KEY || event.key === null) restore(); }, { signal });

  const audition = () => { auditionSwitchSound(workspace.build.switchSound).catch(() => say('This browser could not play the switch sound.')); };
  for (const button of presets) button.addEventListener('click', () => change(HARDWARE_PRESETS[button.dataset.preset].build));
  for (const button of fields) button.addEventListener('click', () => {
    if (button.disabled) return;
    const value = button.value === 'frosted-purple' && workspace.build.enclosure === 'jade-poly' ? 'frosted-jade' : button.value;
    change({ [button.dataset.field]: value });
  });
  match?.addEventListener('change', () => change({ syncMatToEnclosure: match.checked }));
  metal?.addEventListener('change', () => change({ hardwareFinish: metal.value }));
  sound?.addEventListener('change', () => { change({ switchSound: sound.value }); audition(); });
  find('.audition')?.addEventListener('click', audition);

  const traces = find('[data-traces]'), contour = find('#contour'), depth = find('[data-contour]');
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
    (traces.closest('.vx-craft-display') ?? traces).style.setProperty('--trace', TRACES[lamp]);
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
export function keyIsTaken(event: KeyboardEvent) {
  return event.defaultPrevented || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing ||
    event.target.isContentEditable || Boolean(event.target.closest?.('input, select, textarea, [role="textbox"]'));
}

/** ← and → turn the bench's light, Space scans. */
export function benchShortcut(event: KeyboardEvent, { turn, scan }: { turn: ((steps: number) => void) | undefined; scan: (() => void) | undefined }) {
  if (keyIsTaken(event)) return;
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault();
    turn(event.key === 'ArrowRight' ? 1 : -1);
  } else if (event.key === ' ' && !event.target.closest?.('button, a')) {
    event.preventDefault();
    scan();
  }
}
