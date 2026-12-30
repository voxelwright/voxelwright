// Mechanical press/release recordings for the original kit, with synthesized switches for hardware builds.
// The output context opens on user activation. Restored consent can warm the recordings silently. Sounds are short, a little different each time, and quieter than speech.

import { hardwareSwitchSound, isSwitchSound } from './hardware-theme.js';

/** The browser's own names, and the older ones that some still have. */
type AudioWindow = Window & typeof globalThis & { webkitAudioContext?: typeof AudioContext; webkitOfflineAudioContext?: typeof OfflineAudioContext };

// ensure() makes these three together, and what plays a sound runs only after it: hence their `!` below.
let ctx: AudioContext | null = null, master: GainNode | null = null, switchFilter: BiquadFilterNode | null = null, on = false, listening = false, visListening = false;
let previewOutput: GainNode | null = null;
let preview: (AudioBufferSourceNode | undefined)[] = [];
let previewRevision = 0;
let treble = 0;
let gainScale = 1;

// Voice the recorded impact for the enclosure. Keep the attack time and the
// two different strokes in the recording. A change never starts audio.
export function switchTreble(db: number): void {
  if (treble === db) return;
  treble = db;
  if (switchFilter) switchFilter.gain.setTargetAtTime(db, ctx!.currentTime, .012);
}
const samples = new Map<string, AudioBuffer>();
let loading: Promise<unknown> | null = null;
let resuming: Promise<void> | null = null;
let muteRevision = 0;
function loadSamples(decoder: BaseAudioContext) {
  if (loading) return loading;
  loading = Promise.all(['press', 'release'].map(async (name) => {
    const response = await fetch(new URL(`./audio/${name}.wav`, import.meta.url));
    if (!response.ok) throw new Error(`Switch audio: ${response.status}`);
    samples.set(name, await decoder.decodeAudioData(await response.arrayBuffer()));
  })).catch(() => { loading = null; });
  return loading;
}
// Decode before the first gesture in a new showcase document, without opening an output device.
export function prepareSwitchSound(): void {
  if (loading || samples.size === 2) return;
  const Offline = window.OfflineAudioContext || (window as AudioWindow).webkitOfflineAudioContext;
  if (Offline) void loadSamples(new Offline(1, 1, 44100));
}

// A real switch never clicks twice the same, and a big cap sounds lower and fuller than a
// small one. Each stroke gets its own voice: the cap's mass (the face it was pressed on, in
// square voxels at 4 px; a 44 px key about 300) sets its pitch and weight, and a little jitter
// in both keeps a run of presses from ringing like a machine gun. Pure, so it can be checked.
const MASS = 300;
let lastJitter = 0;
export function voice(mass = MASS, random = Math.random): { rate: number; gain: number } {
  const weight = Math.log2(Math.max(16, mass) / MASS);
  const pitch = Math.min(1.07, Math.max(0.9, 1 - 0.035 * weight));
  const level = Math.min(1.12, Math.max(0.88, 1 + 0.05 * weight));
  // the jitter steps away from the last stroke's, so two strokes in a row always differ
  let jitter = (random() - 0.5) * 0.05;
  if (Math.abs(jitter - lastJitter) < 0.008) jitter = lastJitter + (lastJitter > 0 ? -0.012 : 0.012);
  lastJitter = jitter;
  return { rate: pitch * (1 + jitter), gain: level * (0.88 + random() * 0.12) };
}

// What the hand last touched, so a cue knows how heavy a cap it is sounding. Any control
// that cues press or release is covered without passing anything: the contact is read here.
let contact: { el: Element; at: number } | null = null;
const CONTROL = 'button, [role="button"], [role="tab"], [role="switch"], [role="option"], [role^="menuitem"], label, a, input, select, summary';
function touched(e: Event) {
  const el = e.target instanceof Element ? e.target.closest(CONTROL) ?? e.target : null;
  contact = el && { el, at: performance.now() };
}
function contactTarget() {
  return contact && performance.now() - contact.at < 1500 ? contact.el : document.activeElement;
}
function massOf(el: Element, opts: CueOptions | undefined): number {
  if (opts && typeof opts.mass === 'number') return opts.mass;
  if (!el || el === document.body || !el.isConnected) return MASS;
  return ((el as HTMLElement).offsetWidth * (el as HTMLElement).offsetHeight) / 16 || MASS; // no size, as in a drawing: MASS
}

// Stroke contacts: time in seconds, resonance in Hz, decay in seconds, and impact/texture levels.
const switchImpacts: Record<string, Record<'press' | 'release', [delay: number, frequency: number, decay: number, impact: number, texture: number][]>> = {
  'tactile-brown': {
    press: [[0, 850, .004, .16, .09], [.009, 240, .010, .32, .10]],
    release: [[0, 480, .006, .22, .09]],
  },
  'linear-red': {
    press: [[0, 310, .008, .30, .075]],
    release: [[0, 435, .007, .19, .06]],
  },
  'clicky-blue': {
    press: [[0, 2650, .005, .27, .24], [.012, 325, .009, .25, .08]],
    release: [[0, 1930, .004, .21, .17], [.007, 610, .006, .15, .07]],
  },
  'silent-thock': {
    press: [[0, 160, .012, .15, .017]],
    release: [[0, 235, .009, .09, .012]],
  },
};

/** Render the same dry stroke played by the kit. Unknown profiles use Tactile Brown. */
export function synthesizeSwitchStroke(profile: string, stroke: string, sampleRate: number, random = Math.random): Float32Array<ArrayBuffer> {
  const impacts = switchImpacts[isSwitchSound(profile) ? profile : 'tactile-brown'];
  const pcm = new Float32Array(Math.ceil(sampleRate * .075));
  for (const [delay, frequency, decay, impact, texture] of impacts[stroke === 'release' ? 'release' : 'press']) {
    const start = Math.round(sampleRate * delay);
    const phaseStep = 2 * Math.PI * frequency / sampleRate;
    let noise = 0;
    for (let i = start; i < pcm.length; i++) {
      const t = (i - start) / sampleRate;
      const phase = (i - start) * phaseStep;
      noise += (.13 + Math.min(.7, frequency / 5000)) * ((2 * random() - 1) - noise);
      const envelope = Math.min(1, t / .00045) * Math.exp(-t / decay) * Math.min(1, (pcm.length - 1 - i) / (sampleRate * .006));
      pcm[i] += envelope * (impact * (.8 * Math.sin(phase) + .2 * Math.sin(phase * 1.63)) + texture * noise);
    }
  }
  return pcm;
}

const synthesized = new Map<string, AudioBuffer>();
function switchBuffer(profile: string, stroke: string) {
  const key = profile + ':' + stroke;
  if (!synthesized.has(key)) {
    const pcm = synthesizeSwitchStroke(profile, stroke, ctx!.sampleRate);
    const buffer = ctx!.createBuffer(1, pcm.length, ctx!.sampleRate);
    buffer.copyToChannel(pcm, 0);
    synthesized.set(key, buffer);
  }
  return synthesized.get(key);
}

function mechanical(name: 'press' | 'release', at: number, mass?: number, profile?: string, output: AudioNode | null = switchFilter): AudioBufferSourceNode | undefined {
  const buffer = isSwitchSound(profile) ? switchBuffer(profile!, name) : samples.get(name); // a switch's name is there
  const { rate, gain } = voice(mass);
  if (!buffer) {
    // Contact is immediate even during a cold load. Never replay it when the buffer arrives.
    tock(at, (name === 'press' ? 175 : 320) * rate, .03, .18 * gain);
    return;
  }
  const source = ctx!.createBufferSource(), level = ctx!.createGain();
  source.buffer = buffer;
  source.playbackRate.value = rate;
  level.gain.value = gain;
  source.connect(level).connect(output!);
  source.onended = () => { source.disconnect(); level.disconnect(); };
  source.start(at);
  return source;
}

function ensure() {
  if (ctx) return ctx;
  const AC = window.AudioContext || (window as AudioWindow).webkitAudioContext;
  if (!AC) return null;
  ctx = new AC({ latencyHint: 'interactive' });
  master = ctx.createGain();
  master.gain.value = on ? 0.32 * gainScale : 0;
  master.connect(ctx.destination);
  switchFilter = ctx.createBiquadFilter();
  switchFilter.type = 'highshelf';
  switchFilter.frequency.value = 2450;
  switchFilter.gain.value = treble;
  switchFilter.connect(master);
  if (!visListening && typeof document !== 'undefined') {
    visListening = true;
    const syncVis = () => {
      if (!ctx) return;
      if (document.hidden) {
        pauseOutput();
      } else if (on && gainScale > 0 && ctx.state === 'suspended' && (navigator.userActivation?.hasBeenActive ?? false)) {
        resuming = ctx.resume().catch(() => {});
      }
    };
    document.addEventListener('visibilitychange', syncVis);
    addEventListener('pagehide', pauseOutput);
  }
  return ctx;
}

function stopPreview() {
  for (const source of preview) source!.stop(); // a switch's stroke is made when asked for, so both were there to play
  preview = [];
}

function pauseOutput() {
  previewRevision++;
  stopPreview();
  if (ctx?.state === 'running') void ctx.suspend().catch(() => {});
}

// one block knocking on another
function tock(at: number, freq: number, dur = 0.07, gain = 0.5, drop = 0.7) {
  const o = ctx!.createOscillator(), g = ctx!.createGain();
  const f = freq * (0.94 + Math.random() * 0.12);
  o.type = 'sine';
  o.frequency.setValueAtTime(f, at);
  o.frequency.exponentialRampToValueAtTime(f * drop, at + dur);
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(gain, at + 0.004);
  g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  o.connect(g).connect(master!);
  o.start(at); o.stop(at + dur + 0.02);
}

function grit(at: number, dur = 0.12, gain = 0.2) {
  const n = Math.floor(ctx!.sampleRate * dur), buf = ctx!.createBuffer(1, n, ctx!.sampleRate), d = buf.getChannelData(0);
  for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, 2);
  const s = ctx!.createBufferSource(), f = ctx!.createBiquadFilter(), g = ctx!.createGain();
  s.buffer = buf; f.type = 'bandpass'; f.frequency.value = 900 + Math.random() * 500; f.Q.value = 0.8; g.gain.value = gain;
  s.connect(f).connect(g).connect(master!);
  s.start(at);
}

/** Plays at a time of the context's clock. A stroke also takes its cap's mass and its switch. */
type Cue = (t: number, mass?: number, profile?: string) => unknown;
const CUES: Record<string, Cue> = {
  press: (t, mass, profile) => mechanical('press', t, mass, profile),
  release: (t, mass, profile) => mechanical('release', t, mass, profile),
  slide: (t) => { tock(t, 240, 0.05, 0.35, 0.7); tock(t + 0.11, 330, 0.05, 0.3, 0.8); },
  tick: (t) => tock(t, 760, 0.025, 0.14, 0.9),
  // a detent is a small, light stop: always the same light mass, still never twice the same
  detent: (t) => samples.has('release') ? mechanical('release', t, MASS / 4) : CUES.tick(t),
  build: (t) => { for (let i = 0; i < 9; i++) tock(t + 0.03 + i * 0.04 * (1 - i * 0.04), 420 + i * 55, 0.035, 0.16, 0.85); },
  break: (t) => { grit(t, 0.22, 0.3); for (let i = 0; i < 6; i++) tock(t + i * 0.03, 520 - i * 50, 0.04, 0.16, 0.7); },
  poke: (t) => { grit(t, 0.1, 0.22); tock(t, 150, 0.09, 0.5, 0.5); },
  done: (t) => { tock(t, 520, 0.09, 0.3, 0.98); tock(t + 0.1, 780, 0.14, 0.3, 0.98); },
  failed: (t) => { tock(t, 300, 0.12, 0.3, 0.7); tock(t + 0.13, 210, 0.18, 0.3, 0.7); },
};

/** Scale UI switch clicks by a multiplier in [0, 1] (paired with Master & SFX settings). */
export function volume(scale?: number): number {
  if (scale === undefined) return gainScale;
  if (typeof scale === 'number' && Number.isFinite(scale)) gainScale = Math.max(0, Math.min(1, scale));
  if (master && ctx) master.gain.setValueAtTime(on ? 0.32 * gainScale : 0, ctx.currentTime);
  if (previewOutput) previewOutput.gain.setValueAtTime(0.32 * gainScale, ctx!.currentTime);
  return gainScale;
}

/** Turn sound on or off. Call it from a click or key handler: browsers need the gesture. */
export function sound(enable?: boolean) {
  if (enable === undefined) return on;
  on = !!enable;
  if (on && !listening) {
    listening = true;
    addEventListener('pointerdown', touched, { capture: true, passive: true });
    addEventListener('keydown', touched, { capture: true, passive: true });
  }
  if (on && ensure()) {
    master!.gain.setValueAtTime(0.32 * gainScale, ctx!.currentTime);
    if (ctx!.state === 'suspended' && !document.hidden) resuming = ctx!.resume().catch(() => {});
    void loadSamples(ctx!);
  } else {
    muteRevision++;
    if (master) master.gain.setValueAtTime(0, ctx!.currentTime);
  }
  return on;
}

/** Audition a press and release from an explicit user gesture, without changing click consent. */
export async function auditionSwitchSound(profile: string): Promise<boolean> {
  if (!isSwitchSound(profile) || !gainScale || typeof document === 'undefined' || document.hidden || !ensure()) return false;
  const revision = ++previewRevision;
  if (ctx!.state === 'suspended') {
    try { await ctx!.resume(); } catch { return false; }
  }
  if (revision !== previewRevision || ctx!.state !== 'running' || document.hidden || !gainScale) return false;
  if (!previewOutput) {
    previewOutput = ctx!.createGain();
    previewOutput.connect(ctx!.destination);
  }
  previewOutput.gain.value = .32 * gainScale;
  stopPreview();
  const at = ctx!.currentTime + .001;
  preview = [mechanical('press', at, MASS, profile, previewOutput), mechanical('release', at + .12, MASS, profile, previewOutput)];
  return true;
}

/** Whose press it is, where that is not the control the hand is on, and how heavy its cap is. */
export interface CueOptions {
  target?: Element | null;
  /** In square voxels. */
  mass?: number;
  switchSound?: string;
}

/**
 * Play a cue: press, release, slide, tick, build, break, poke, done, failed. Silent unless on.
 * A press or release is voiced for the touched cap. Override it with { target, mass } (square voxels).
 */
export function cue(name: string, opts?: CueOptions) {
  const fn = CUES[name];
  if (!on || !ctx || !fn || document.hidden) return;
  const target = name === 'press' || name === 'release' ? opts?.target ?? contactTarget() : null;
  const mass = target ? massOf(target, opts) : opts?.mass;
  const profile = opts?.switchSound ?? hardwareSwitchSound(target);
  if (ctx.state === 'running') { fn(ctx.currentTime + 0.001, mass, profile); return; }
  if (ctx.state !== 'suspended' || !resuming) return;
  // WebKit can unlock output just after dispatching the first tap.
  const contact = performance.now(), revision = muteRevision;
  resuming.then(() => {
    if (ctx!.state === 'running' && on && revision === muteRevision && !document.hidden && performance.now() - contact < 120)
      fn(ctx!.currentTime + 0.001, mass, profile);
  });
}
