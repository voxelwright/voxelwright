// Hardware surfaces opt in individually. Only the nine build choices are stored.
export const HARDWARE_BUILD_EVENT = 'vw:hw-build';
export const HARDWARE_BUILD_KEY = 'vw.hwBuild';

export const HARDWARE_OPTIONS = Object.freeze({
  enclosure: Object.freeze(['graphite-walnut', 'smoke-poly', 'walnut-bronze', 'forged-carbon', 'glazed-ceramic', 'jade-poly', 'purple-poly']),
  keycapMaterial: Object.freeze(['sculpted-pbt', 'clear-poly', 'ridgeline-pbt', 'low-profile-pbt', 'glazed-ceramic', 'frosted-jade', 'frosted-purple']),
  lightingMode: Object.freeze(['off', 'steady', 'spectrum']),
  hardwareFinish: Object.freeze(['brass-gunmetal', 'silver-chrome', 'brushed-brass', 'silver-titanium', 'mirror-chrome', 'satin-brass', 'blasted-chrome']),
  deskMat: Object.freeze(['dark-weave', 'slate-navy', 'oatmeal', 'sf-topo', 'dove-felt', 'plum', 'forest-weave']),
});

export const SWITCH_SOUNDS = Object.freeze({
  'tactile-brown': 'Tactile Brown',
  'linear-red': 'Linear Red',
  'clicky-blue': 'Clicky Blue',
  'silent-thock': 'Silent Thock',
});

export function isSwitchSound(id) {
  return typeof id === 'string' && Object.hasOwn(SWITCH_SOUNDS, id);
}

const defaultBuild = Object.freeze({
  enclosure: 'graphite-walnut', keycapMaterial: 'sculpted-pbt', lightingMode: 'steady',
  lightingColor: '#FF4726', lightingBrightness: 0.8, hardwareFinish: 'brass-gunmetal',
  deskMat: 'dark-weave', syncMatToEnclosure: true, switchSound: 'tactile-brown',
});

function preset(name, choices = defaultBuild) {
  return Object.freeze({ name, build: Object.freeze({ ...defaultBuild, ...choices }) });
}

export const HARDWARE_PRESETS = Object.freeze({
  'obsidian-walnut': preset('Obsidian & Walnut'),
  'prism-poly': preset('Prism Poly', {
    enclosure: 'smoke-poly', keycapMaterial: 'clear-poly', lightingMode: 'spectrum',
    lightingColor: '#4BE8FF', hardwareFinish: 'silver-chrome', deskMat: 'slate-navy',
  }),
  'bay-mist-horizon': preset('Bay Mist Horizon', {
    enclosure: 'walnut-bronze', keycapMaterial: 'ridgeline-pbt',
    lightingColor: '#FF9E3B', hardwareFinish: 'brushed-brass', deskMat: 'oatmeal',
  }),
  'carbon-low-pro': preset('Carbon Low-Pro', {
    enclosure: 'forged-carbon', keycapMaterial: 'low-profile-pbt', lightingBrightness: 0.55,
    lightingColor: '#4BE8FF', hardwareFinish: 'silver-titanium', deskMat: 'sf-topo',
  }),
  'glossy-white-ceramic': preset('Glossy White Ceramic', {
    enclosure: 'glazed-ceramic', keycapMaterial: 'glazed-ceramic',
    hardwareFinish: 'mirror-chrome', deskMat: 'dove-felt',
  }),
  'atomic-jade': preset('Atomic Jade', {
    enclosure: 'jade-poly', keycapMaterial: 'frosted-jade', lightingColor: '#FF7A2F',
    hardwareFinish: 'satin-brass',
  }),
  'atomic-purple': preset('Atomic Purple', {
    enclosure: 'purple-poly', keycapMaterial: 'frosted-purple', lightingColor: '#4BE8FF',
    hardwareFinish: 'blasted-chrome', deskMat: 'plum',
  }),
});

const matchedMats = Object.fromEntries(Object.values(HARDWARE_PRESETS).map(({ build }) =>
  [build.enclosure, build.enclosure === 'jade-poly' ? 'forest-weave' : build.deskMat]));

export function resolveHardwareBuild(choices) {
  const build = { ...defaultBuild };
  for (const [key, options] of Object.entries(HARDWARE_OPTIONS)) {
    if (options.includes(choices?.[key])) build[key] = choices[key];
  }
  const color = choices?.lightingColor;
  if (typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)) build.lightingColor = color.toUpperCase();
  const brightness = choices?.lightingBrightness;
  if (Number.isFinite(brightness)) build.lightingBrightness = Math.max(0, Math.min(1, brightness));
  if (typeof choices?.syncMatToEnclosure === 'boolean') build.syncMatToEnclosure = choices.syncMatToEnclosure;
  if (isSwitchSound(choices?.switchSound)) build.switchSound = choices.switchSound;
  return build;
}

// The getter itself can throw when browser storage is blocked.
export function loadHardwareBuild(storage) {
  try {
    if (storage === undefined) storage = globalThis.localStorage;
    return resolveHardwareBuild(JSON.parse(storage?.getItem(HARDWARE_BUILD_KEY) ?? 'null'));
  } catch {
    return resolveHardwareBuild();
  }
}

/** Return the normalized build even if this session cannot persist it. */
export function saveHardwareBuild(choices, storage) {
  const build = resolveHardwareBuild(choices);
  try {
    if (storage === undefined) storage = globalThis.localStorage;
    if (storage) {
      storage.setItem(HARDWARE_BUILD_KEY, JSON.stringify(build));
      // Storage events reach other documents only. The game can stay mounted under Studio.
      globalThis.dispatchEvent?.(new Event(HARDWARE_BUILD_EVENT));
    }
  } catch { /* Storage may be blocked or full. */ }
  return build;
}

/** Apply a preview or a saved build to one opted-in root. A software boundary always wins. */
export function applyHardwareBuild(root, choices) {
  if (root?.getAttribute('data-vx-surface') !== 'hardware' || root.closest('[data-vx-surface="software"]')) return null;
  const build = choices === undefined ? loadHardwareBuild() : resolveHardwareBuild(choices);
  for (const [key, value] of Object.entries(build)) {
    const attribute = 'data-vx-' + key.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase());
    root.setAttribute(attribute, String(value));
  }
  root.setAttribute('data-vx-mat', build.syncMatToEnclosure ? matchedMats[build.enclosure] : build.deskMat);
  root.style.setProperty('--vx-craft-led', build.lightingColor);
  root.style.setProperty('--vx-craft-brightness', String(build.lightingBrightness));
  return build;
}

/** The target of a switch cue must belong to a hardware surface. */
export function hardwareSwitchSound(target) {
  if (target?.closest?.('[data-vx-surface="software"]')) return undefined;
  const root = target?.closest?.('[data-vx-surface="hardware"]');
  if (!root) return undefined;
  const profile = root.getAttribute('data-vx-switch-sound');
  return isSwitchSound(profile) ? profile : defaultBuild.switchSound;
}
