// What the world's own stuff sounds like (#247): one patch for each material struck, one for it coming apart, and
// the few sounds that are nobody's material (a blast, a step, a tool). They are patches like any a model writes
// (patch.ts): the world is heard through the same form a made thing is, and the checks read these as data too.
//
// A patch's pitch is for a piece about 30 cm across: a bigger piece is lower and rings longer, by the synthesiser's rule.
import type { Patch } from './patch.ts'
import { cueOf, tagCues } from './ai.ts'

/** The core's materials by number (core/src/kinds.rs), as form.mjs names them. */
export const MATERIALS = ['air', 'earth', 'rock', 'grass', 'sand', 'water', 'asphalt', 'concrete', 'brick', 'plaster', 'wood', 'glass', 'steel', 'leaves', 'roofing', 'lamp'] as const

/** Struck: by a tool, or as a piece of it lands. */
export const HIT: Record<string, Patch> = {
  earth: { how: 'struck', hard: 0.15, rough: 0.7, shape: 'lump', pitch: 85, ring: 0.09, damp: 0.9, air: { from: 500, to: 140, for: 0.12, gain: 0.5, q: 0.7 }, gain: 0.8 },
  rock: { how: 'struck', hard: 0.95, rough: 0.35, shape: 'lump', pitch: 520, ring: 0.07, damp: 0.75, air: { from: 3200, to: 1200, for: 0.04, gain: 0.25 }, gain: 0.9 },
  grass: { how: 'struck', hard: 0.1, rough: 0.8, shape: 'lump', pitch: 75, ring: 0.07, damp: 0.95, air: { from: 3000, to: 1100, for: 0.14, gain: 0.35, q: 0.6 }, gain: 0.6 },
  sand: { how: 'struck', hard: 0.2, rough: 1, shape: 'lump', pitch: 130, ring: 0.04, damp: 0.95, air: { from: 5200, to: 2400, for: 0.16, gain: 0.7, q: 0.5 }, gain: 0.6 },
  water: { how: 'struck', hard: 0.3, rough: 0.6, shape: 'hollow', pitch: 420, ring: 0.09, damp: 0.6, bend: -0.5, pieces: { count: 6, over: 0.3, spread: 0.7 }, air: { from: 1800, to: 5000, for: 0.3, gain: 0.6, q: 0.5 }, gain: 0.7 },
  asphalt: { how: 'struck', hard: 0.85, rough: 0.55, shape: 'lump', pitch: 290, ring: 0.05, damp: 0.85, air: { from: 2400, to: 900, for: 0.05, gain: 0.3 }, gain: 0.85 },
  concrete: { how: 'struck', hard: 0.9, rough: 0.45, shape: 'lump', pitch: 240, ring: 0.09, damp: 0.8, air: { from: 2800, to: 900, for: 0.05, gain: 0.3 }, gain: 0.9 },
  brick: { how: 'struck', hard: 0.85, rough: 0.5, shape: 'lump', pitch: 390, ring: 0.06, damp: 0.8, air: { from: 3400, to: 1300, for: 0.09, gain: 0.35 }, gain: 0.9 },
  plaster: { how: 'struck', hard: 0.5, rough: 0.6, shape: 'plate', pitch: 210, ring: 0.07, damp: 0.9, air: { from: 2600, to: 800, for: 0.09, gain: 0.4, q: 0.6 }, gain: 0.75 },
  wood: { how: 'struck', hard: 0.6, rough: 0.35, shape: 'bar', pitch: 250, ring: 0.13, damp: 0.45, gain: 0.85 },
  glass: { how: 'struck', hard: 1, rough: 0.1, shape: 'plate', pitch: 1250, ring: 0.45, damp: 0.3, gain: 0.7 },
  steel: { how: 'struck', hard: 1, rough: 0.1, shape: 'plate', pitch: 310, ring: 1.6, damp: 0.12, gain: 0.75 },
  leaves: { how: 'struck', hard: 0.05, rough: 1, shape: 'lump', pitch: 240, ring: 0.03, damp: 1, air: { from: 6500, to: 2800, for: 0.25, gain: 0.6, q: 0.5 }, gain: 0.4 },
  roofing: { how: 'struck', hard: 0.7, rough: 0.5, shape: 'plate', pitch: 430, ring: 0.08, damp: 0.75, gain: 0.8 },
  lamp: { how: 'struck', hard: 1, rough: 0.1, shape: 'cup', pitch: 1900, ring: 0.3, damp: 0.3, gain: 0.6 },
}

/** Coming apart: the blow, then pieces of it going on. Glass is many small bright ones; a wall is fewer, lower, in dust. */
export const BREAK: Record<string, Patch> = {
  glass: { how: 'struck', hard: 1, rough: 0.3, shape: 'plate', pitch: 1500, ring: 0.35, damp: 0.3, pieces: { count: 34, over: 0.7, spread: 0.9 }, air: { from: 6500, to: 3200, for: 0.3, gain: 0.55, q: 0.7 }, gain: 0.8 },
  brick: { how: 'struck', hard: 0.85, rough: 0.7, shape: 'lump', pitch: 330, ring: 0.07, damp: 0.8, pieces: { count: 16, over: 0.7, spread: 0.5 }, air: { from: 1900, to: 240, for: 0.7, gain: 0.8, q: 0.5 }, gain: 0.9 },
  concrete: { how: 'struck', hard: 0.9, rough: 0.7, shape: 'lump', pitch: 210, ring: 0.1, damp: 0.8, pieces: { count: 14, over: 0.8, spread: 0.5 }, air: { from: 1600, to: 180, for: 0.9, gain: 0.85, q: 0.5 }, gain: 0.9 },
  rock: { how: 'struck', hard: 0.95, rough: 0.6, shape: 'lump', pitch: 420, ring: 0.08, damp: 0.75, pieces: { count: 12, over: 0.6, spread: 0.6 }, air: { from: 2200, to: 300, for: 0.6, gain: 0.7, q: 0.5 }, gain: 0.9 },
  wood: { how: 'struck', hard: 0.7, rough: 0.6, shape: 'bar', pitch: 520, ring: 0.12, damp: 0.8, pieces: { count: 9, over: 0.35, spread: 0.7 }, air: { from: 4200, to: 1100, for: 0.25, gain: 0.7, q: 0.7 }, gain: 0.9 },
  plaster: { how: 'struck', hard: 0.5, rough: 0.8, shape: 'plate', pitch: 200, ring: 0.06, damp: 0.9, pieces: { count: 10, over: 0.5, spread: 0.5 }, air: { from: 2400, to: 300, for: 0.6, gain: 0.8, q: 0.5 }, gain: 0.85 },
  steel: { how: 'struck', hard: 1, rough: 0.4, shape: 'plate', pitch: 260, ring: 1.4, damp: 0.15, pieces: { count: 5, over: 0.5, spread: 0.4 }, air: { from: 5000, to: 900, for: 0.3, gain: 0.5 }, gain: 0.85 },
  earth: { how: 'struck', hard: 0.15, rough: 0.9, shape: 'lump', pitch: 80, ring: 0.1, damp: 0.9, pieces: { count: 6, over: 0.5, spread: 0.3 }, air: { from: 900, to: 150, for: 0.5, gain: 0.8, q: 0.5 }, gain: 0.85 },
  leaves: { how: 'struck', hard: 0.05, rough: 1, shape: 'lump', pitch: 240, ring: 0.03, damp: 1, air: { from: 7000, to: 2500, for: 0.6, gain: 0.8, q: 0.5 }, gain: 0.5 },
}
for (const [like, as] of [['asphalt', 'concrete'], ['roofing', 'brick'], ['lamp', 'glass'], ['grass', 'earth'], ['sand', 'earth'], ['water', 'earth']]) BREAK[like] = BREAK[as]

/** Sounds that are not a material's. */
export const WORLD: Record<string, Patch> = {
  // A blast near: the crack. Far off only its boom is left, late.
  crack: { how: 'struck', hard: 1, rough: 1, shape: 'lump', pitch: 800, ring: 0.03, damp: 0.9, air: { from: 4800, to: 500, for: 0.22, gain: 1, q: 0.5 }, gain: 1 },
  // The boom: a great skin that starts high and falls, with the air rolling away under it.
  boom: { how: 'struck', hard: 0.45, rough: 0.6, shape: 'skin', pitch: 46, ring: 1.3, damp: 0.7, bend: 1.3, air: { from: 1400, to: 60, for: 1.8, gain: 1, q: 0.4 }, gain: 1 },
  // A shoe on something hard, on earth, on grass, on sand, in water.
  step: { how: 'struck', hard: 0.85, rough: 0.6, shape: 'lump', pitch: 92, ring: 0.07, damp: 0.7, air: { from: 2400, to: 700, for: 0.09, gain: 0.3, q: 0.6 }, gain: 0.6 },
  stepSoft: { how: 'struck', hard: 0.6, rough: 0.8, shape: 'lump', pitch: 76, ring: 0.07, damp: 0.8, air: { from: 1800, to: 500, for: 0.1, gain: 0.3, q: 0.6 }, gain: 0.55 },
  stepLoose: { how: 'struck', hard: 0.7, rough: 1, shape: 'lump', pitch: 84, ring: 0.07, damp: 0.8, air: { from: 3800, to: 1200, for: 0.12, gain: 0.25, q: 0.5 }, gain: 0.65 },
  // The torch catching: a puff that opens.
  catch: { how: 'struck', hard: 0.1, rough: 1, shape: 'lump', pitch: 120, ring: 0.1, damp: 0.9, air: { from: 250, to: 1800, for: 0.45, gain: 0.8, q: 0.5 }, gain: 0.6 },
  // The cutter: steel drawn through a wall.
  cut: { how: 'rubbed', hard: 1, rough: 0.9, shape: 'plate', pitch: 780, ring: 0.5, damp: 0.25, gain: 0.5 },
  // The cannon: a thump in a pipe, and the ball's air.
  shot: { how: 'struck', hard: 0.6, rough: 0.8, shape: 'skin', pitch: 70, ring: 0.5, damp: 0.7, bend: 1, air: { from: 3000, to: 250, for: 0.5, gain: 0.9, q: 0.5 }, gain: 0.9 },
  // Something set down.
  place: { how: 'struck', hard: 0.7, rough: 0.5, shape: 'lump', pitch: 300, ring: 0.05, damp: 0.85, gain: 0.5 },
  // Driven vehicle foley: door thump, ignition bark, upshift burble, exhaust overrun pop, suspension landing thud, dual-tone horn.
  carDoor: { how: 'struck', hard: 0.35, rough: 0.4, shape: 'lump', pitch: 72, ring: 0.09, damp: 0.9, air: { from: 420, to: 110, for: 0.08, gain: 0.45, q: 0.8 }, gain: 0.75 },
  carStart: { how: 'struck', hard: 0.4, rough: 0.85, shape: 'skin', pitch: 58, ring: 0.32, damp: 0.75, bend: 0.65, air: { from: 260, to: 900, for: 0.28, gain: 0.65, q: 1.1 }, gain: 0.8 },
  carShift: { how: 'struck', hard: 0.45, rough: 0.8, shape: 'skin', pitch: 76, ring: 0.14, damp: 0.85, bend: -0.35, air: { from: 700, to: 180, for: 0.12, gain: 0.55, q: 0.7 }, gain: 0.65 },
  carPop: { how: 'struck', hard: 0.85, rough: 1, shape: 'lump', pitch: 140, ring: 0.05, damp: 0.9, air: { from: 1900, to: 260, for: 0.09, gain: 0.75, q: 0.8 }, gain: 0.7 },
  carThump: { how: 'struck', hard: 0.2, rough: 0.5, shape: 'skin', pitch: 54, ring: 0.18, damp: 0.92, bend: -0.25, air: { from: 320, to: 85, for: 0.14, gain: 0.55, q: 0.6 }, gain: 0.85 },
  // Damped body & vehicle impacts: short hollow thuds and crumple noise, never a ringing steel bell.
  bodyBump: { how: 'struck', hard: 0.14, rough: 0.45, shape: 'lump', pitch: 82, ring: 0.055, damp: 0.92, bend: -0.15, air: { from: 320, to: 90, for: 0.06, gain: 0.35, q: 0.6 }, gain: 0.48 },
  carBump: { how: 'struck', hard: 0.32, rough: 0.55, shape: 'skin', pitch: 66, ring: 0.11, damp: 0.9, bend: -0.25, air: { from: 520, to: 110, for: 0.1, gain: 0.55, q: 0.65 }, gain: 0.8 },
  carCrunch: { how: 'struck', hard: 0.72, rough: 0.95, shape: 'plate', pitch: 155, ring: 0.16, damp: 0.82, bend: -0.2, pieces: { count: 6, over: 0.22, spread: 0.45 }, air: { from: 2400, to: 260, for: 0.22, gain: 0.85, q: 0.5 }, gain: 0.88 },
  carHorn: { how: 'blown', hard: 0.9, rough: 0.15, shape: 'tube', pitch: 415, ring: 0.08, damp: 0.28, gain: 0.55 },
  // Electric cars (EV) foley & motor surges: soft power-latch door, welcome chime + contactor click, electric torque surge.
  evDoor: { how: 'struck', hard: 0.25, rough: 0.2, shape: 'lump', pitch: 118, ring: 0.06, damp: 0.85, air: { from: 900, to: 220, for: 0.11, gain: 0.3, q: 1.1 }, gain: 0.65 },
  evStart: { how: 'struck', hard: 0.45, rough: 0.05, shape: 'cup', pitch: 587, ring: 0.55, damp: 0.25, bend: 0.18, gain: 0.65 },
  evBoost: { how: 'struck', hard: 0.3, rough: 0.25, shape: 'hollow', pitch: 380, ring: 0.35, damp: 0.4, bend: 0.55, air: { from: 600, to: 3400, for: 0.35, gain: 0.45, q: 1.5 }, gain: 0.68 },
  // Autonomous Waymo / robotaxi exterior cues (stuck alert, hazard relay, LiDAR scan, brake sigh, support chime, reverse warble, yield).
  waymoStuckChime: { how: 'struck', hard: 0.4, rough: 0.04, shape: 'cup', pitch: 659, ring: 0.45, damp: 0.3, bend: -0.1, gain: 0.62 },
  waymoHazardTick: { how: 'struck', hard: 0.8, rough: 0.1, shape: 'bar', pitch: 1480, ring: 0.04, damp: 0.85, gain: 0.48 },
  waymoLidarScan: { how: 'rubbed', hard: 0.35, rough: 0.3, shape: 'hollow', pitch: 920, ring: 0.2, damp: 0.5, waver: 0.45, gain: 0.45 },
  waymoBrakeSigh: { how: 'struck', hard: 0.15, rough: 0.7, shape: 'lump', pitch: 140, ring: 0.08, damp: 0.88, air: { from: 1800, to: 420, for: 0.24, gain: 0.55, q: 1.2 }, gain: 0.52 },
  waymoSupportBeep: { how: 'struck', hard: 0.35, rough: 0.03, shape: 'cup', pitch: 784, ring: 0.5, damp: 0.28, bend: 0.12, gain: 0.58 },
  waymoReverse: { how: 'blown', hard: 0.35, rough: 0.06, shape: 'hollow', pitch: 523, ring: 0.2, damp: 0.35, waver: 0.6, gain: 0.55 },
  waymoYield: { how: 'struck', hard: 0.3, rough: 0.03, shape: 'cup', pitch: 880, ring: 0.42, damp: 0.3, bend: 0.1, gain: 0.55 },
  // Electric scooters: rental unlock/lock digital chirps, handlebar ring-ring bell, hub-motor boost chirp, curb landing clack.
  scooterUnlock: { how: 'struck', hard: 0.65, rough: 0.05, shape: 'bar', pitch: 1046, ring: 0.22, damp: 0.35, bend: 0.25, gain: 0.65 },
  scooterLock: { how: 'struck', hard: 0.65, rough: 0.05, shape: 'bar', pitch: 784, ring: 0.18, damp: 0.4, bend: -0.25, gain: 0.6 },
  scooterBell: { how: 'struck', hard: 0.95, rough: 0.03, shape: 'cup', pitch: 2349, ring: 0.55, damp: 0.12, gain: 0.72 },
  scooterBoost: { how: 'struck', hard: 0.4, rough: 0.2, shape: 'bar', pitch: 680, ring: 0.22, damp: 0.45, bend: 0.55, gain: 0.58 },
  scooterThump: { how: 'struck', hard: 0.65, rough: 0.45, shape: 'bar', pitch: 185, ring: 0.07, damp: 0.82, air: { from: 900, to: 260, for: 0.08, gain: 0.3, q: 0.9 }, gain: 0.65 },
  // The Cleave (#226), heard in the head (world.ts `cleave`). The point taken out: a small bright glint, opening upward.
  cleaveAim: { how: 'struck', hard: 0.95, rough: 0.05, shape: 'cup', pitch: 1568, ring: 0.9, damp: 0.2, bend: -0.12, air: { from: 2200, to: 7000, for: 0.28, gain: 0.3, q: 1.4 }, gain: 0.5 },
  // The seam being drawn: a glowing breath held for as long as it is, bent up as the stroke lengthens.
  cleaveDraw: { how: 'rubbed', hard: 0.25, rough: 0.55, shape: 'hollow', pitch: 660, ring: 0.3, damp: 0.35, waver: 0.35, gain: 0.5 },
  // Let go: steel drawn hard across steel, struck once, and the blade ringing on through the dark of the instant.
  cleaveStrike: { how: 'struck', hard: 1, rough: 0.3, shape: 'plate', pitch: 1900, ring: 1.1, damp: 0.1, bend: 0.3, air: { from: 9500, to: 1500, for: 0.24, gain: 0.9, q: 1.2 }, gain: 0.85 },
  // Time (#226): a heavy clock's stroke with a breath of air through it. Low and slow as time stops, high and fast as it is wound back.
  rewind: { how: 'struck', hard: 0.75, rough: 0.5, shape: 'bar', pitch: 480, ring: 0.16, damp: 0.6, bend: 0.2, air: { from: 420, to: 2600, for: 0.3, gain: 0.8, q: 1.1 }, gain: 1 },
  // Steam, arcs, snapping cables and creaking structures from the simulation.
  steamHiss: {
    how: 'struck', hard: 0.12, rough: 1, shape: 'lump', pitch: 640, ring: 0.08, damp: 0.9,
    air: { from: 4200, to: 1400, for: 0.55, gain: 0.85, q: 1.6 }, gain: 0.42,
  },
  electricArc: {
    how: 'struck', hard: 0.92, rough: 0.95, shape: 'string', pitch: 980, ring: 0.12, damp: 0.72,
    air: { from: 6800, to: 2100, for: 0.18, gain: 0.9, q: 3.2 }, gain: 0.55,
  },
  cableSnap: {
    how: 'struck', hard: 0.88, rough: 0.55, shape: 'string', pitch: 420, ring: 0.24, damp: 0.55,
    air: { from: 3200, to: 420, for: 0.22, gain: 0.65, q: 2.0 }, gain: 0.62,
  },
  stressCreak: {
    how: 'struck', hard: 0.4, rough: 0.82, shape: 'bar', pitch: 135, ring: 0.35, damp: 0.68,
    air: { from: 460, to: 180, for: 0.32, gain: 0.45, q: 2.4 }, gain: 0.44,
  },
  // ── Things that were silent before the recorded packs (#648). Each is the synthesiser's stand-in for the recording
  // tagged with its name (engine/sound/packs/cues.mjs): short, and close enough to pass when no clip is there. ──
  // A foot on boards, on steel, in grass, in sand, in snow, in shallow water, in dry leaves, in mud.
  stepWood: { how: 'struck', hard: 0.6, rough: 0.4, shape: 'bar', pitch: 140, ring: 0.09, damp: 0.6, air: { from: 1800, to: 600, for: 0.06, gain: 0.2, q: 0.7 }, gain: 0.55 },
  stepMetal: { how: 'struck', hard: 0.9, rough: 0.3, shape: 'plate', pitch: 210, ring: 0.25, damp: 0.35, air: { from: 3000, to: 900, for: 0.05, gain: 0.2 }, gain: 0.45 },
  stepGrass: { how: 'struck', hard: 0.15, rough: 0.9, shape: 'lump', pitch: 80, ring: 0.05, damp: 0.95, air: { from: 4200, to: 1600, for: 0.12, gain: 0.45, q: 0.5 }, gain: 0.5 },
  stepSand: { how: 'struck', hard: 0.2, rough: 1, shape: 'lump', pitch: 95, ring: 0.04, damp: 0.95, air: { from: 5200, to: 2200, for: 0.14, gain: 0.55, q: 0.5 }, gain: 0.5 },
  stepSnow: { how: 'struck', hard: 0.25, rough: 1, shape: 'lump', pitch: 110, ring: 0.04, damp: 0.95, pieces: { count: 4, over: 0.08, spread: 0.3 }, air: { from: 3000, to: 1200, for: 0.16, gain: 0.5, q: 0.7 }, gain: 0.5 },
  stepWater: { how: 'struck', hard: 0.3, rough: 0.6, shape: 'hollow', pitch: 380, ring: 0.08, damp: 0.6, bend: -0.4, pieces: { count: 4, over: 0.18, spread: 0.6 }, air: { from: 1600, to: 4200, for: 0.2, gain: 0.5, q: 0.5 }, gain: 0.55 },
  stepLeaves: { how: 'struck', hard: 0.05, rough: 1, shape: 'lump', pitch: 220, ring: 0.03, damp: 1, air: { from: 6500, to: 2800, for: 0.18, gain: 0.55, q: 0.5 }, gain: 0.45 },
  stepMud: { how: 'struck', hard: 0.2, rough: 0.7, shape: 'hollow', pitch: 120, ring: 0.08, damp: 0.85, bend: -0.3, air: { from: 900, to: 300, for: 0.14, gain: 0.5, q: 0.8 }, gain: 0.55 },
  // Off the ground: a scuff and the air; and down again by what is met.
  jump: { how: 'struck', hard: 0.5, rough: 0.7, shape: 'lump', pitch: 85, ring: 0.05, damp: 0.9, air: { from: 900, to: 2400, for: 0.12, gain: 0.3, q: 0.6 }, gain: 0.45 },
  land: { how: 'struck', hard: 0.6, rough: 0.6, shape: 'lump', pitch: 70, ring: 0.09, damp: 0.85, bend: -0.2, air: { from: 1800, to: 300, for: 0.12, gain: 0.4, q: 0.6 }, gain: 0.75 },
  landSoft: { how: 'struck', hard: 0.35, rough: 0.8, shape: 'lump', pitch: 62, ring: 0.09, damp: 0.9, bend: -0.2, air: { from: 1200, to: 220, for: 0.14, gain: 0.45, q: 0.6 }, gain: 0.7 },
  landSand: { how: 'struck', hard: 0.25, rough: 1, shape: 'lump', pitch: 80, ring: 0.05, damp: 0.95, air: { from: 5000, to: 1600, for: 0.2, gain: 0.65, q: 0.5 }, gain: 0.65 },
  landSnow: { how: 'struck', hard: 0.3, rough: 1, shape: 'lump', pitch: 90, ring: 0.05, damp: 0.95, pieces: { count: 6, over: 0.12, spread: 0.3 }, air: { from: 2800, to: 900, for: 0.22, gain: 0.6, q: 0.7 }, gain: 0.65 },
  landWood: { how: 'struck', hard: 0.6, rough: 0.45, shape: 'bar', pitch: 110, ring: 0.14, damp: 0.55, air: { from: 1500, to: 400, for: 0.08, gain: 0.3, q: 0.7 }, gain: 0.75 },
  landMetal: { how: 'struck', hard: 0.9, rough: 0.35, shape: 'plate', pitch: 160, ring: 0.45, damp: 0.3, air: { from: 2600, to: 700, for: 0.08, gain: 0.3 }, gain: 0.6 },
  landWater: { how: 'struck', hard: 0.35, rough: 0.7, shape: 'hollow', pitch: 300, ring: 0.1, damp: 0.6, bend: -0.5, pieces: { count: 9, over: 0.4, spread: 0.7 }, air: { from: 1000, to: 4200, for: 0.35, gain: 0.7, q: 0.5 }, gain: 0.7 },
  // The body's own breath on a hard landing, and a hurt: a vowel through the throat, falling.
  voiceLand: { how: 'struck', hard: 0.2, rough: 0.6, shape: 'hollow', pitch: 150, ring: 0.12, damp: 0.5, bend: -0.25, air: { from: 700, to: 400, for: 0.15, gain: 0.5, q: 2 }, gain: 0.4 },
  voiceHurt: { how: 'struck', hard: 0.25, rough: 0.6, shape: 'hollow', pitch: 220, ring: 0.2, damp: 0.5, bend: -0.6, air: { from: 1100, to: 500, for: 0.25, gain: 0.5, q: 2.5 }, gain: 0.45 },
  // Into the water, out of it, and a stroke.
  splashIn: { how: 'struck', hard: 0.4, rough: 0.7, shape: 'hollow', pitch: 300, ring: 0.12, damp: 0.6, bend: -0.6, pieces: { count: 14, over: 0.6, spread: 0.8 }, air: { from: 900, to: 4500, for: 0.5, gain: 0.8, q: 0.5 }, gain: 0.8 },
  splashOut: { how: 'struck', hard: 0.3, rough: 0.7, shape: 'hollow', pitch: 360, ring: 0.1, damp: 0.6, bend: -0.4, pieces: { count: 10, over: 0.9, spread: 0.7 }, air: { from: 3500, to: 1200, for: 0.6, gain: 0.6, q: 0.5 }, gain: 0.55 },
  swim: { how: 'struck', hard: 0.25, rough: 0.6, shape: 'hollow', pitch: 260, ring: 0.1, damp: 0.7, bend: -0.4, pieces: { count: 5, over: 0.35, spread: 0.6 }, air: { from: 1200, to: 3200, for: 0.35, gain: 0.5, q: 0.6 }, gain: 0.5 },
  // Thunder far off (a roll that falls and goes on) and near (the crack first).
  thunder: { how: 'struck', hard: 0.3, rough: 0.9, shape: 'skin', pitch: 38, ring: 3.5, damp: 0.8, bend: 0.4, pieces: { count: 8, over: 2.5, spread: 0.2 }, air: { from: 900, to: 60, for: 4, gain: 1, q: 0.4 }, gain: 1 },
  thunderNear: { how: 'struck', hard: 1, rough: 1, shape: 'lump', pitch: 300, ring: 0.5, damp: 0.8, pieces: { count: 10, over: 1.5, spread: 0.4 }, air: { from: 6000, to: 80, for: 3.5, gain: 1, q: 0.4 }, gain: 1 },
  // A car, a truck, a motorbike and a streetcar going by someone on foot: the air pushed past, falling as it goes.
  passCar: { how: 'struck', hard: 0.05, rough: 1, shape: 'lump', pitch: 60, ring: 0.6, damp: 0.9, air: { from: 1800, to: 300, for: 1.4, gain: 0.9, q: 0.6 }, gain: 0.6 },
  passTruck: { how: 'struck', hard: 0.05, rough: 1, shape: 'lump', pitch: 45, ring: 0.9, damp: 0.9, air: { from: 1100, to: 160, for: 1.8, gain: 0.95, q: 0.6 }, gain: 0.75 },
  passMoto: { how: 'struck', hard: 0.2, rough: 0.9, shape: 'tube', pitch: 120, ring: 1, damp: 0.6, bend: 0.5, air: { from: 2600, to: 500, for: 1, gain: 0.6, q: 0.8 }, gain: 0.6 },
  passTram: { how: 'struck', hard: 0.4, rough: 0.7, shape: 'plate', pitch: 70, ring: 1.2, damp: 0.6, pieces: { count: 6, over: 1.4, spread: 0.3 }, air: { from: 1400, to: 250, for: 2, gain: 0.7, q: 0.6 }, gain: 0.7 },
  // The hands: something taken up, thrown, set down.
  pickup: { how: 'struck', hard: 0.4, rough: 0.5, shape: 'lump', pitch: 330, ring: 0.05, damp: 0.85, air: { from: 1200, to: 3000, for: 0.08, gain: 0.25 }, gain: 0.4 },
  toss: { how: 'struck', hard: 0.05, rough: 1, shape: 'lump', pitch: 200, ring: 0.02, damp: 1, air: { from: 900, to: 2800, for: 0.25, gain: 0.6, q: 0.9 }, gain: 0.45 },
  put: { how: 'struck', hard: 0.6, rough: 0.5, shape: 'lump', pitch: 260, ring: 0.05, damp: 0.85, gain: 0.45 },
  // A door: the latch and the swing; shut, a thump.
  doorOpen: { how: 'struck', hard: 0.55, rough: 0.5, shape: 'bar', pitch: 180, ring: 0.12, damp: 0.6, pieces: { count: 2, over: 0.15, spread: 0.6 }, air: { from: 600, to: 1400, for: 0.3, gain: 0.25, q: 1 }, gain: 0.55 },
  doorClose: { how: 'struck', hard: 0.5, rough: 0.45, shape: 'lump', pitch: 95, ring: 0.12, damp: 0.8, air: { from: 500, to: 120, for: 0.1, gain: 0.45, q: 0.7 }, gain: 0.7 },
  // Gone somewhere else at once: a glass note rising through a rush.
  teleport: { how: 'struck', hard: 0.5, rough: 0.1, shape: 'cup', pitch: 520, ring: 0.9, damp: 0.3, bend: 1.2, air: { from: 300, to: 6000, for: 0.6, gain: 0.5, q: 2 }, gain: 0.5 },
  // The canopy catching the air.
  chute: { how: 'struck', hard: 0.2, rough: 0.9, shape: 'skin', pitch: 60, ring: 0.25, damp: 0.85, bend: -0.3, air: { from: 400, to: 2400, for: 0.45, gain: 0.8, q: 0.6 }, gain: 0.65 },
  // A firework's burst and its crackle.
  firework: { how: 'struck', hard: 1, rough: 1, shape: 'lump', pitch: 160, ring: 0.4, damp: 0.8, pieces: { count: 24, over: 1.6, spread: 0.9 }, air: { from: 4800, to: 300, for: 0.9, gain: 0.9, q: 0.5 }, gain: 0.9 },
  // A church bell far off, striking the hour.
  bells: { how: 'struck', hard: 0.85, rough: 0.05, shape: 'bell', pitch: 220, ring: 6, damp: 0.15, gain: 0.7 },
  // Someone answering (no words: a vowel's shape), and someone laughing.
  npcVoice: { how: 'struck', hard: 0.15, rough: 0.5, shape: 'hollow', pitch: 170, ring: 0.15, damp: 0.5, bend: 0.2, air: { from: 800, to: 1400, for: 0.25, gain: 0.35, q: 3 }, gain: 0.35 },
  npcLaugh: { how: 'struck', hard: 0.2, rough: 0.5, shape: 'hollow', pitch: 230, ring: 0.08, damp: 0.5, pieces: { count: 4, over: 0.5, spread: 0.2 }, air: { from: 1200, to: 900, for: 0.5, gain: 0.35, q: 3 }, gain: 0.35 },
}

/** The interface's own sounds (#648), heard in the head (`BUS.head`) and quiet: a press, a pointer moving onto a choice, a panel opening and closing, yes and no, a notice, a tool taken up and put away. */
export const UI: Record<string, Patch> = {
  click: { how: 'struck', hard: 0.9, rough: 0.1, shape: 'bar', pitch: 1800, ring: 0.03, damp: 0.8, gain: 0.3 },
  hover: { how: 'struck', hard: 0.7, rough: 0.05, shape: 'bar', pitch: 2400, ring: 0.02, damp: 0.9, gain: 0.15 },
  open: { how: 'struck', hard: 0.6, rough: 0.05, shape: 'cup', pitch: 660, ring: 0.25, damp: 0.4, bend: 0.25, gain: 0.3 },
  close: { how: 'struck', hard: 0.6, rough: 0.05, shape: 'cup', pitch: 520, ring: 0.2, damp: 0.4, bend: -0.25, gain: 0.28 },
  confirm: { how: 'struck', hard: 0.7, rough: 0.05, shape: 'cup', pitch: 880, ring: 0.35, damp: 0.35, bend: 0.15, gain: 0.32 },
  deny: { how: 'struck', hard: 0.6, rough: 0.3, shape: 'hollow', pitch: 180, ring: 0.15, damp: 0.6, bend: -0.3, gain: 0.32 },
  notice: { how: 'struck', hard: 0.75, rough: 0.05, shape: 'bar', pitch: 1175, ring: 0.3, damp: 0.35, gain: 0.28 },
  equip: { how: 'struck', hard: 0.8, rough: 0.4, shape: 'plate', pitch: 900, ring: 0.12, damp: 0.5, air: { from: 2600, to: 5200, for: 0.08, gain: 0.25 }, gain: 0.35 },
  holster: { how: 'struck', hard: 0.6, rough: 0.6, shape: 'lump', pitch: 300, ring: 0.06, damp: 0.8, air: { from: 2400, to: 900, for: 0.1, gain: 0.3 }, gain: 0.32 },
}

const camelToSnake = (s: string) => s.replace(/[A-Z]/g, (ch) => `_${ch.toLowerCase()}`)
tagCues(HIT, (k) => `hit_${k}`)
// BREAK aliases (asphalt -> concrete, etc.) share the canonical patch reference; tag canonical entries first and preserve them.
for (const [k, p] of Object.entries(BREAK)) if (!cueOf(p)) tagCues({ [k]: p }, () => `break_${k}`)
tagCues(WORLD, (k) => `world_${camelToSnake(k)}`)
tagCues(UI, (k) => `ui_${camelToSnake(k)}`)
