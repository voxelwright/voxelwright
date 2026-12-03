// Which recorded takes each game sound is cut from (#648), read by build.mjs.
//
// A cue is `{ from: [source...], n, level?, ...render options }`. A source names takes in catalog.json (`take`: a
// RegExp over the take id, or a substring) and how to cut them:
//   mode 'whole' (default)  each take is one clip, trimmed to where it starts and dies away (maxDur caps it)
//   mode 'hits'             the single events found in a long take (n per take, loudest/cleanest first)
//   mode 'peaks'            the loudest swells of a long take (a pass-by, thunder), `pre`/`post` seconds around each
//   at: [[start, dur], ...] explicit windows
// Render options: rate (pitch/speed ratio), hp/lp (Hz), ch (1 mono for things placed in the world, 2 for beds/UI),
// level (dBFS of the loudest 50 ms; default is the replaced clip's level from levels.json held to -16..-7).
// Beds are `{ take, start?, len, cf, rate?, hp?, lp?, level? }` cut into a seamless loop.
//
// For events without a literal field recording, shape a related take to fit the in-game action.

const N = 'nox:Essentials_Series_NOX_SOUND/'
const FS = `${N}Footsteps_Essentials_NOX_SOUND/`
const ICE = `${N}Iceland_Packs_NOX_SOUND/Iceland_Footsteps_Pack_NOX_SOUND/`
const CAR = `${N}Vehicle_Essentials_NOX_SOUND/Vehicle_Essential_Car/`
const TRUCK = `${N}Vehicle_Essentials_NOX_SOUND/Vehicle_Essential_Truck/`
const EM = `${N}Electromagnetic_NOX_SOUND/`
const NAT = `${N}Nature_Essentials_NOX_SOUND/`
const VM = `${N}Voices_Essentials_NOX_SOUND/Voice_Essential_Male/`
const VF = `${N}Voices_Essentials_NOX_SOUND/Voice_Essential_Female/`
const S = 'sonniss:'

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** Takes under `dir` whose file name matches `name` (a RegExp source). */
const at = (dir, name) => new RegExp(`^${esc(dir)}.*${name}`)
const step = (dir, name, extra = {}) => ({ take: at(dir, name), ...extra })

export const SFX = {
  // ── Material struck (a hammer, a piece landing). Footstep landings are a body on a surface; good thuds. ──────────
  hit_brick: { n: 4, from: [step(S, 'Concrete_MetalPipe02'), step(FS, 'Footsteps_Rock_Jump_Land_\\d+'), step(S, 'CaseDown_Concrete')] },
  hit_concrete: { n: 4, from: [step(FS, 'Footsteps_Tile_Jump_Land_\\d+'), step(S, 'CaseDown_Concrete'), step(S, 'Concrete_MetalPipe02', { rate: 0.85 })] },
  hit_rock: { n: 4, from: [step(FS, 'Footsteps_Rock_Jump_Land_\\d+'), step(ICE, 'Jump_Land_Black_Pebble')] },
  hit_asphalt: { n: 3, from: [step(FS, 'Footsteps_DirtyGround_Jump_Land_\\d+'), step(FS, 'Footsteps_Rock_Jump_Land_\\d+', { rate: 0.85 })] },
  hit_plaster: { n: 3, from: [step(FS, 'Footsteps_Tile_Jump_Land_\\d+', { rate: 0.8, lp: 3500 }), step(S, 'WOODImpt_Hit Blood Spill Splat Wood', { lp: 4000 })] },
  hit_roofing: { n: 3, from: [step(FS, 'Footsteps_MetalV1_Jump_Land_\\d+'), { take: 'Metal Bangs, Metal Hits', mode: 'hits', n: 2, hz: [250, 400], maxDur: 0.6 }] },
  hit_wood: { n: 4, from: [step(FS, 'Footsteps_Wood_Jump_Land_\\d+'), { take: 'Spear And Stick Impact', mode: 'hits', n: 3, maxDur: 0.4 }] },
  hit_earth: { n: 3, from: [step(FS, 'Footsteps_DirtyGround_Jump_Land_\\d+'), step(FS, 'Footsteps_Mud_Jump_Land_\\d+')] },
  hit_grass: { n: 3, from: [step(FS, 'Footsteps_Grass_Jump_Land_\\d+'), step(ICE, 'Jump_Land_Grass')] },
  hit_sand: { n: 3, from: [step(FS, 'Footsteps_Sand_Jump_Land_\\d+')] },
  hit_leaves: { n: 3, from: [step(FS, 'Footsteps_Leaves_Jump_Land_\\d+'), step(FS, 'Footsteps_Leaves_Run_\\d+')] },
  hit_glass: { n: 3, from: [{ take: 'ice, surface cracking, fissure', mode: 'hits', n: 2, maxDur: 0.5, rate: 1.25 }, step(S, 'Metal Old File Impact Tap', { rate: 1.4 })] },
  hit_steel: { n: 4, from: [{ take: 'Metal Bangs, Metal Hits', mode: 'hits', n: 3, hz: [120, 260], maxDur: 1.2, clean: 18 }, step(S, 'METAL SWING HIT Weapon Swing To Metallic Body', { offset: 0.25, maxDur: 1.4 })] },
  hit_lamp: { n: 2, from: [step(S, 'Metal Old File Impact Tap'), step(S, 'Metal Old File Impact Tap', { rate: 1.3 })] },
  hit_water: { n: 3, from: [step(FS, 'Footsteps_Water_Jump_Light_\\d+', { maxDur: 1.0 }), step(S, 'Water, Liquid Impact, Bubble', { maxDur: 1.0 })] },

  // ── Material coming apart. ───────────────────────────────────────────────────────────────────────────────────
  break_brick: { n: 3, from: [step(S, 'block of ice crushed, heavy', { rate: 0.6, lp: 6000, maxDur: 1.4 }), step(S, 'Colossal Impacts/Woosh Debris')] },
  break_concrete: { n: 3, from: [step(S, 'block of ice crushed, heavy', { rate: 0.5, lp: 5000, maxDur: 1.5 }), step(S, 'Colossal Impacts/Impact Cut Sweep')] },
  break_rock: { n: 2, from: [step(S, 'ice, crack, ice block snapping', { rate: 0.55, maxDur: 1.4 }), step(S, 'block of ice crushed, heavy', { rate: 0.7, maxDur: 1.3 })] },
  break_plaster: { n: 2, from: [step(S, 'Pile Of Antique Books Falling Over', { maxDur: 1.6, lp: 6000 }), step(S, 'block of ice crushed, heavy', { rate: 0.75, lp: 4500, maxDur: 1.2 })] },
  break_wood: { n: 3, from: [step(S, 'ice, crack, ice block snapping', { rate: 0.7, maxDur: 1.1 }), { take: 'Spear And Stick Impact', mode: 'hits', n: 2, maxDur: 0.5, rate: 0.8 }] },
  break_earth: { n: 2, from: [step(FS, 'Footsteps_Mud_Jump_Land_\\d+', { rate: 0.85 }), step(ICE, 'Jump_Land_Gravel_Wet')] },
  break_leaves: { n: 2, from: [step(FS, 'Footsteps_Grass_Tall_Movement_\\d+', { maxDur: 1.0 })] },
  break_glass: { n: 3, level: -11, from: [step(S, 'Whoosh Glass Crystal Fragments Sharp Shards'), step(S, 'Skill Freeze Whoosh Break Impact Layered Movement Shatter', { offset: 0.35 })] },
  break_steel: { n: 3, from: [{ take: 'Metal Bangs, Metal Hits', mode: 'hits', n: 3, hz: [120, 220], maxDur: 1.6, fixed: true, clean: 25 }, step(S, 'METAL SWING HIT Weapon Swing To Metallic Body', { offset: 0.25, maxDur: 1.6, rate: 0.8 })] },

  // ── Blasts, tools, steps. ────────────────────────────────────────────────────────────────────────────────────
  world_crack: { n: 4, from: [{ take: 'Fireworks_powerful explosions_multiples in a row_near', mode: 'hits', n: 4, clean: 33, maxDur: 0.7 }] },
  world_boom: { n: 3, from: [step(S, 'EffectiveTrailer_Booms_Vol2_011', { maxDur: 3 }), step(S, 'EffectiveTrailer_Booms_Vol2_214', { maxDur: 3 }), step(S, 'EffectiveTrailer_Booms_Vol2_075', { maxDur: 3 })] },
  world_shot: { n: 2, from: [{ take: 'Fireworks_powerful explosions_multiples in a row_near', mode: 'hits', n: 2, clean: 37, maxDur: 0.9, rate: 0.8 }] },
  world_place: { n: 3, from: [step(S, 'CaseDown_Concrete'), step(FS, 'Footsteps_Tile_Jump_Land_\\d+', { rate: 1.15 })] },
  world_catch: { n: 2, from: [step(S, 'Whoosh Fire Deep Growl Monster', { maxDur: 1.2 }), step(S, 'Opening Lid Of Antique Blowtorch', { maxDur: 1.0 })] },
  world_cut: { n: 2, from: [step(S, 'Metal Scrape Low Tonal LFE', { maxDur: 1.2, rate: 1.3 }), step(S, 'Sword Slide Cuts, Metallic', { maxDur: 1.2 })] },
  world_step: { n: 8, level: -17, from: [step(FS, 'Footsteps_Rock_Walk_\\d+')] },
  world_step_soft: { n: 6, level: -18, from: [step(FS, 'Footsteps_DirtyGround_Walk_\\d+')] },
  world_step_loose: { n: 6, level: -17, from: [step(FS, 'Footsteps_Gravel_Walk_\\d+'), step(ICE, 'Walk_Black_Pebble')] },

  // ── Your own car and the cars about you. ─────────────────────────────────────────────────────────────────────
  world_car_door: { n: 3, from: [step(CAR, 'Door_Closing_Exterior')] },
  world_car_start: { n: 2, from: [step(CAR, 'Start_Engine_Exterior', { maxDur: 1.6 }), step(S, 'Kawasaki Ninja ZX 10R Engine Start Leave', { maxDur: 1.6 })] },
  world_car_shift: { n: 2, from: [step(S, 'Click Deep Mechanism Latch Button Nearfield Thunk'), step(CAR, 'Hand_Brake', { maxDur: 0.6 })] },
  world_car_pop: { n: 2, from: [step(S, 'CrackerPull_WithBang', { lp: 5000 }), step(S, 'CrackerPull_WithBang', { lp: 3000, rate: 0.8 })] },
  world_car_thump: { n: 3, from: [step(CAR, 'Trunk_Close_Impact'), step(TRUCK, 'Trunk_Closing_Mono', { maxDur: 0.8 })] },
  world_body_bump: { n: 3, from: [step(S, 'SinglePats04'), step(S, '4 x Punch, Body', { at: [[1.15, 0.4], [3.19, 0.3]], lp: 2500 })] },
  world_car_bump: { n: 3, from: [step(CAR, 'Trunk_Close_Impact', { rate: 0.85 }), step(TRUCK, 'Back_Door_Closing_Exterior')] },
  world_car_crunch: { n: 3, from: [{ take: 'Metal Bangs, Metal Hits', mode: 'hits', n: 3, maxDur: 1.0, clean: 15 }] },
  world_car_horn: { n: 2, from: [step(CAR, 'Horn_Exterior'), step(S, 'Honda CB500F Horn Long', { maxDur: 1.0 })] },
  world_ev_door: { n: 2, from: [step(TRUCK, 'Sliding_Door_Closing', { maxDur: 1.4 })] },
  world_ev_start: { n: 2, level: -12, ch: 2, from: [step(S, 'Game Entry Happy Short'), step(S, 'Kalimba 3 Up')] },
  world_ev_boost: { n: 2, from: [step(S, 'ArcPowerUpDesign04', { maxDur: 0.9 }), step(S, 'Power Up Bright Positive', { maxDur: 0.9, lp: 6000 })] },
  world_waymo_stuck_chime: { n: 2, level: -13, from: [step(S, 'Interface Sci-Fi Ping Down'), step(S, 'Interface Plucks Happy')] },
  world_waymo_hazard_tick: { n: 3, level: -16, from: [{ take: 'CLOCKTick_Crooked Antique Clock', mode: 'hits', n: 3, maxDur: 0.12, clean: 35 }] },
  world_waymo_lidar_scan: { n: 2, from: [step(S, 'Tower Deploy Hitech Robot Motor Dark Thump Servo Whine'), step(S, 'Quadcopter, Toy, Turn On', { at: [[1.0, 0.9]] })] },
  world_waymo_brake_sigh: { n: 2, from: [step(S, 'Car Foey Gas and Brakes Pedals', { maxDur: 0.8 }), step(CAR, 'Hand_Brake_Mono_01', { maxDur: 0.7, rate: 0.85 })] },
  world_waymo_support_beep: { n: 2, level: -13, from: [step(S, 'Button Arp Twinkle', { maxDur: 1.0 }), step(S, 'Interface Plucks Happy')] },
  world_waymo_reverse: { n: 1, level: -14, from: [step(S, 'Thermometer_Beep11')] },
  world_waymo_yield: { n: 2, level: -13, from: [step(S, 'Kalimba 3 Up'), step(S, 'Interface Accept Glassy Snap')] },
  world_scooter_unlock: { n: 2, level: -13, from: [step(S, 'Quadcopter, Toy, Turn On', { at: [[0.0, 0.8]] }), step(S, 'Thermometer_ButtonPress_Beep03', { offset: 0.6, maxDur: 0.6 })] },
  world_scooter_lock: { n: 1, level: -13, from: [step(S, 'Thermometer_Beep11', { rate: 0.8 })] },
  world_scooter_bell: { n: 1, from: [step(S, 'Shimmer Loop Small Bell Metal Taps', { at: [[2.09, 0.8]], hp: 650, fadeOut: 0.26 })] },
  world_scooter_boost: { n: 2, from: [step(S, 'Quadcopter, Toy, Flying Sustained', { at: [[3.0, 0.7], [9.0, 0.7]] })] },
  world_scooter_thump: { n: 3, from: [step(FS, 'Footsteps_MetalV2_Jump_Land_\\d+', { maxDur: 0.6 })] },
  radio_click: { n: 2, level: -15, from: [step(S, 'Mode Select Wheel', { at: [[0.02, 0.12], [0.54, 0.14]] })] },
  radio_static: { n: 2, from: [step(S, 'SBvr_AM EQ Sweeping', { at: [[12.0, 0.5], [41.0, 0.5]] })] },
  radio_whoosh: { n: 3, from: [step(S, 'Kawasaki Ninja ZX 10R Pass By Fast', { mode: 'peaks', n: 1, pre: 0.45, post: 0.35 }), step(S, 'Metal, Slow Whoosh, Rattle, Pass By', { maxDur: 1.0 }), step(S, 'Woosh Sweep Slide Infographics')] },
  radio_whoosh_tail: { n: 2, from: [step(S, 'WINDDsgn_Wind, Rush, Whoosh, Long', { lp: 2200 })] },

  // ── The Cleave and Time. ─────────────────────────────────────────────────────────────────────────────────────
  world_cleave_aim: { n: 1, ch: 2, from: [step(S, 'Magic Light Spell Enchantment Potion Effect Tonal Bright', { maxDur: 1.0 })] },
  world_cleave_draw: { n: 1, ch: 2, from: [step(S, 'magic, energy flow, astonishment', { at: [[2.0, 1.6]] })] },
  world_cleave_strike: { n: 2, ch: 2, from: [step(S, 'SWING SCRAPE Swift Melee Weapon Swing With A Long Blade', { maxDur: 1.3 }), step(S, 'Action Deploy Units Sword Slice Special Move', { maxDur: 1.3 })] },
  world_rewind: { n: 2, ch: 2, from: [{ take: 'CLOCKTick_Crooked Antique Clock', mode: 'hits', n: 2, maxDur: 0.45, fixed: true, clean: 60, rate: 0.7 }] },

  // ── Combat. ──────────────────────────────────────────────────────────────────────────────────────────────────
  combat_parry_clash: { n: 3, from: [{ take: 'Sword Slide Cuts, Metallic', mode: 'hits', n: 3, maxDur: 1.0, fixed: true, floor: -40 }] },
  combat_parry_sparks: { n: 2, from: [step(S, 'ArcDesign15', { maxDur: 0.5 }), step(S, 'Spring Wire Impact Flick', { maxDur: 0.5 })] },
  combat_blunt_hit: { n: 3, from: [{ take: 'Quick Heavy Weapon Swing To Thud Impact', mode: 'hits', n: 3, maxDur: 0.6, fixed: true }] },
  combat_blade_stab: { n: 2, from: [{ take: 'Sword Slide Cuts, Metallic', mode: 'hits', n: 2, maxDur: 0.6, fixed: true, rate: 1.15, floor: -40 }] },
  combat_blade_scrape: { n: 1, from: [step(S, 'Metal Scrape Low Tonal LFE', { maxDur: 1.0, rate: 1.6 })] },
  combat_saber_ignite: { n: 1, from: [step(S, 'ArcPowerUpDesign04', { maxDur: 1.2 })] },
  combat_saber_retract: { n: 1, from: [step(S, 'Impact Electric Tonal Deep Movement Motion Hiss', { maxDur: 1.0 })] },
  combat_saber_hum: { n: 1, from: [step(S, 'ELECBuzz_Buzz27', { at: [[2.0, 2.0]], fadeIn: 0.02, fadeOut: 0.02 })] },
  combat_saber_swing: { n: 2, from: [step(S, 'Impact Electric Tonal Deep Movement Motion Hiss', { at: [[0.0, 0.7]], rate: 1.3 }), step(S, 'WINDDsgn_Wind, Rush, Whoosh, Long', { rate: 0.8 })] },
  combat_saber_clash: { n: 2, from: [step(S, 'ArcDesign15'), step(S, 'ArcDesign15', { rate: 0.8 })] },
  combat_laser_sizzle: { n: 1, from: [step(S, 'ArcDesign15', { rate: 1.3 })] },
  combat_laser_hum: { n: 1, from: [step(EM, 'Electromagnetic_Neon_Light_Loop_Mono_Elektrousi_01', { at: [[1.0, 1.4]], fadeIn: 0.02, fadeOut: 0.02 })] },
  combat_bullet_crack: { n: 2, from: [step(S, 'WHIP Snap Crack', { maxDur: 0.5 }), step(S, 'WHIP Snap Crack', { maxDur: 0.5, rate: 1.2 })] },
  combat_ricochet: { n: 2, from: [
    step(S, 'Spring Wire Impact Flick', { at: [[2.75, 0.42]], hp: 650, rate: 1.5, fadeOut: 0.14 }),
    step(S, 'Metal Old File Impact Tap', { maxDur: 0.34, hp: 800, rate: 1.65 }),
  ] },
  // Four distinct contacts: a taut slap, a woody rim knock, a hollow court bounce, and a muffled net.
  combat_tennis_pop: { n: 2, from: [step(S, 'WashingBasket_Pats&Movement43', { at: [[1.12, 0.15], [0.12, 0.16]], hp: 130, lp: 5600, rate: 1.18 })] },
  combat_tennis_frame: { n: 3, from: [step(S, 'Spear And Stick Impact', { mode: 'hits', n: 3, maxDur: 0.16, hp: 180, rate: 1.28 })] },
  combat_tennis_bounce: { n: 1, from: [step(S, 'Organic Connect Dots Fall Bounce', { maxDur: 0.20, lp: 3200, rate: 0.8 })] },
  combat_tennis_net: { n: 1, from: [step(S, 'SinglePats04', { maxDur: 0.24, lp: 2300, rate: 0.88 })] },
  combat_shockwave_boom: { n: 2, from: [step(S, 'EffectiveTrailer_Booms_Vol2_214', { maxDur: 2.5 }), step(S, 'EffectiveTrailer_Booms_Vol2_011', { maxDur: 2.5 })] },
  combat_shockwave_crack: { n: 2, from: [{ take: 'Fireworks_powerful explosions_multiples in a row_near', mode: 'hits', n: 2, clean: 38, maxDur: 0.6, rate: 1.1 }] },
  combat_shockwave_occluded: { n: 1, from: [step(S, 'Interior Thunder Rumble', { maxDur: 2.0, lp: 900 })] },

  // ── The phone, deliveries, stunts. ───────────────────────────────────────────────────────────────────────────
  delivery_order: { n: 1, ch: 2, level: -12, from: [step(S, 'Kalimba 3 Up')] },
  delivery_chat: { n: 1, ch: 2, level: -14, from: [step(S, 'Interface Pop High Short')] },
  delivery_tap: { n: 1, ch: 2, level: -16, from: [step(S, 'UI Button Analog Vintage Double Click')] },
  delivery_eat: { n: 2, ch: 2, from: [step(S, 'Dinosaur Eating Meat', { at: [[16.025, 0.29], [17.92, 0.34]], hp: 130, rate: 1.3 })] },
  delivery_finger: { n: 1, ch: 2, from: [step(CAR, 'Horn_Exterior', { maxDur: 0.23, rate: 0.80, fadeOut: 0.035 })] },
  delivery_scan: { n: 1, ch: 2, level: -14, from: [step(S, 'Thermometer_Beep11')] },
  delivery_seal: { n: 1, from: [step(S, 'Click Deep Mechanism Latch Button Nearfield Thunk', { rate: 1.3 })] },
  delivery_spill: { n: 1, from: [step(S, 'Water, Liquid Impact, Bubble', { maxDur: 0.8 })] },
  delivery_cash: { n: 1, ch: 2, level: -12, from: [step(S, 'Ting Coins')] },
  delivery_likes: { n: 1, ch: 2, level: -13, from: [step(S, 'Button Arp Twinkle')] },
  delivery_thud: { n: 2, from: [step(N, 'Backpack_Medium_Polyester_Drop'), step(S, 'CaseDown_Concrete', { lp: 3000 })] },
  delivery_door: { n: 1, ch: 2, level: -14, from: [{ take: 'Magic Christmas Bells', mode: 'hits', n: 1, maxDur: 1.2, floor: -45 }] },
  stunt_bank: { n: 1, ch: 2, level: -11, from: [step(S, 'Power Up Bright Positive Successful', { maxDur: 1.4 })] },
  stunt_tier: { n: 1, ch: 2, level: -13, from: [step(S, 'Interface Accept Glassy Snap')] },
  stunt_bust: { n: 1, ch: 2, level: -13, from: [step(S, 'Interface Deny Low Fat Dark')] },

  // ── New: footsteps by surface, takeoff and landing, the body's voice (#648). ─────────────────────────────────
  world_step_wood: { n: 6, level: -17, from: [step(FS, 'Footsteps_Wood_Walk_\\d+')] },
  world_step_metal: { n: 6, level: -17, from: [step(FS, 'Footsteps_MetalV1_Walk_\\d+'), step(FS, 'Footsteps_MetalV2_Walk_\\d+')] },
  world_step_grass: { n: 6, level: -19, from: [step(FS, 'Footsteps_Walk_Grass_Mono_\\d+'), step(ICE, 'Walk_Grass')] },
  world_step_sand: { n: 6, level: -18, from: [step(FS, 'Footsteps_Sand_Walk_\\d+')] },
  world_step_snow: { n: 6, level: -18, from: [step(FS, 'Footsteps_Snow_Walk_\\d+'), step(ICE, 'Walk_Snow_Hard')] },
  world_step_water: { n: 5, level: -16, from: [step(FS, 'Footsteps_WaterV1_Walk_\\d+', { maxDur: 0.8 })] },
  world_step_leaves: { n: 5, level: -18, from: [step(FS, 'Footsteps_Leaves_Walk_\\d+')] },
  world_step_mud: { n: 5, level: -17, from: [step(FS, 'Footsteps_Mud_Walk_\\d+')] },
  world_jump: { n: 4, level: -18, from: [step(FS, 'Footsteps_Rock_Jump_Start_\\d+'), step(FS, 'Footsteps_DirtyGround_Jump_Start_\\d+')] },
  world_land: { n: 4, level: -12, from: [step(FS, 'Footsteps_Rock_Jump_Land_\\d+'), step(FS, 'Footsteps_Tile_Jump_Land_\\d+')] },
  world_land_soft: { n: 4, level: -13, from: [step(FS, 'Footsteps_Grass_Jump_Land_\\d+'), step(FS, 'Footsteps_DirtyGround_Jump_Land_\\d+')] },
  world_land_sand: { n: 3, level: -13, from: [step(FS, 'Footsteps_Sand_Jump_Land_\\d+')] },
  world_land_snow: { n: 3, level: -13, from: [step(FS, 'Footsteps_Snow_Jump_Land_\\d+')] },
  world_land_wood: { n: 2, level: -12, from: [step(FS, 'Footsteps_Wood_Jump_Land_\\d+')] },
  world_land_metal: { n: 3, level: -12, from: [step(FS, 'Footsteps_MetalV1_Jump_Land_\\d+', { maxDur: 1.0 })] },
  world_land_water: { n: 3, level: -11, from: [step(FS, 'Footsteps_Water_Jump_Light_\\d+', { maxDur: 1.2 })] },
  world_voice_land: { n: 5, level: -16, from: [step(VM, 'Voice_Male_V1_Land_Mono_\\d+')] },
  world_voice_hurt: { n: 5, level: -14, from: [step(VM, 'Voice_Male_V1_Hit_Short_Mono_\\d+')] },

  // ── New: water, weather. ─────────────────────────────────────────────────────────────────────────────────────
  world_splash_in: { n: 3, level: -10, from: [step(FS, 'Footsteps_Water_Jump_Big_\\d+', { maxDur: 2.0 }), step(S, 'Impact Water Deep Submerge Bubble', { maxDur: 2.0 })] },
  world_splash_out: { n: 3, level: -14, from: [step(FS, 'Footsteps_Water_Run_\\d+', { maxDur: 1.0 })] },
  world_swim: { n: 4, level: -18, from: [step(FS, 'Footsteps_WaterV2_Walk_\\d+', { maxDur: 1.0, lp: 4000 })] },
  world_thunder: { n: 3, level: -12, ch: 2, from: [step(S, 'Interior Thunder Rumble', { maxDur: 7, fadeOut: 1.5 }), step(S, 'Texas Rain Thunder Initial Crash Boom', { mode: 'peaks', n: 2, pre: 1.0, post: 6, minGap: 15, fadeOut: 1.5, within: 10 })] },
  world_thunder_near: { n: 1, level: -9, ch: 2, from: [step(S, 'Texas Rain Thunder Initial Crash Boom', { mode: 'peaks', n: 1, pre: 0.4, post: 6, fadeOut: 1.5 })] },

  // ── New: street traffic on foot. ─────────────────────────────────────────────────────────────────────────────
  world_pass_car: { n: 3, level: -12, from: [step(S, 'Traffic Multiple Cars Passing By', { mode: 'peaks', n: 3, pre: 1.6, post: 1.4, minGap: 3.5, fadeIn: 0.4, fadeOut: 0.5 })] },
  world_pass_truck: { n: 1, level: -11, from: [step(S, 'Freight Truck Pass By', { mode: 'peaks', n: 1, pre: 2.0, post: 1.8, fadeIn: 0.5, fadeOut: 0.6 })] },
  world_pass_moto: { n: 1, level: -12, from: [step(S, 'Kawasaki Ninja ZX 10R Pass By Fast', { mode: 'peaks', n: 1, pre: 1.8, post: 1.6, fadeIn: 0.5, fadeOut: 0.6 })] },
  world_pass_tram: { n: 2, level: -12, from: [step(S, 'Generic Tram Pass Py', { mode: 'peaks', n: 1, pre: 3.0, post: 3.0, fadeIn: 0.8, fadeOut: 0.8 }), step(S, 'Electric Train Passby 02 Long Subway Slow', { mode: 'peaks', n: 1, pre: 3.0, post: 3.0, fadeIn: 0.8, fadeOut: 0.8 })] },

  // ── New: hands, doors, travel, fireworks, bells, people. ─────────────────────────────────────────────────────
  world_pickup: { n: 2, level: -16, from: [step(N, 'Backpack_Small_Polyester_PickUp'), step(S, 'Action Inventory Open Flip Cloth Canvas Bag')] },
  world_toss: { n: 2, level: -16, from: [step(S, 'ClothMovement29', { maxDur: 0.6 }), step(S, 'WINDDsgn_Wind, Rush, Whoosh, Long', { rate: 1.4, lp: 5000 })] },
  world_put: { n: 2, level: -16, from: [step(N, 'Backpack_Medium_Polyester_Drop'), step(S, 'Case_Closed06', { maxDur: 0.6 })] },
  world_door_open: { n: 2, level: -14, from: [step(N, 'Household_Door_Wood_Open'), step(S, 'DOORMetl_StairWellDoor01', { maxDur: 1.4 })] },
  world_door_close: { n: 1, level: -13, from: [step(S, 'DOORMetl_StairWellDoor01', { mode: 'hits', n: 1, maxDur: 1.0, floor: -35 })] },
  world_teleport: { n: 1, ch: 2, level: -13, from: [step(S, 'Cartoon Pull Swoosh Readout', { maxDur: 1.4 })] },
  world_steam_hiss: { n: 2, level: -18, from: [
    { take: at(N, 'Ambiance_Hot_Spring_Furnas_Caldeiras_Loop_Stereo_0[12]'), at: [[4, 0.9]], hp: 700, lp: 4600, fadeOut: 0.26 },
  ] },
  world_electric_arc: { n: 1, level: -16, from: [step(S, 'ELECArc_ArcDesign15', { maxDur: 0.6 })] },
  world_cable_snap: { n: 1, level: -14, from: [step(S, 'ice, crack, ice block snapping', { rate: 1.15, maxDur: 0.65 })] },
  world_stress_creak: { n: 2, level: -18, from: [
    step(S, 'FOLYProp_Sitting Down, Creaky Seat', { lp: 2600, rate: 0.8, maxDur: 0.65 }),
    step(S, 'ICEFric_Dry Ice High Metal Squeal', { lp: 2500, rate: 0.55, maxDur: 0.8 }),
  ] },
  world_chute: { n: 2, level: -14, from: [step(N, 'Cloth_Winter_Coat_Throw_Moderate', { maxDur: 0.9 }), step(S, 'ClothMovement24', { maxDur: 0.9 })] },
  world_firework: { n: 3, level: -11, ch: 2, from: [step(S, '02 Fireworks_ explosions_dense_whistles', { mode: 'peaks', n: 3, pre: 0.6, post: 2.2, minGap: 8, fadeOut: 0.8 })] },
  world_bells: { n: 2, level: -14, ch: 2, from: [step(S, '04 Church Bells, Near Distance', { at: [[10, 9], [40, 9]], fadeIn: 0.3, fadeOut: 2.0, lp: 3500 })] },
  world_npc_voice: { n: 8, level: -17, from: [step(VM, 'Voice_Male_V1_Reflexion_Mouth_Close_Mono_\\d+'), step(VF, 'Voice_Female_V1_Reflexion_Mouth_Close_Mono_\\d+'), step(VM, 'Voice_Male_V2_Nod_Mono_\\d+'), step(VF, 'Voice_Female_V1_Nod_Mono_\\d+')] },
  world_npc_laugh: { n: 6, level: -16, from: [step(VM, 'Voice_Male_V2_Laugh_Short_Mono_\\d+'), step(VF, 'Voice_Female_V1_Laugh_Short_Mono_\\d+')] },

  // ── New: interface (heard in the head). ──────────────────────────────────────────────────────────────────────
  ui_click: { n: 1, ch: 2, level: -20, from: [step(S, 'UI Button Analog Vintage Double Click')] },
  ui_hover: { n: 1, ch: 2, level: -24, from: [step(S, 'Game Play Piece Action Organic Connect Dots Fall Bounce')] },
  ui_open: { n: 1, ch: 2, level: -18, from: [step(S, 'Woosh Sweep Slide Infographics')] },
  ui_close: { n: 1, ch: 2, level: -19, from: [step(S, 'Woosh Sweep Slide Infographics', { rate: 0.8 })] },
  ui_confirm: { n: 1, ch: 2, level: -16, from: [step(S, 'Interface Accept Glassy Snap')] },
  ui_deny: { n: 1, ch: 2, level: -16, from: [step(S, 'Deny Muted')] },
  ui_notice: { n: 1, ch: 2, level: -17, from: [step(S, 'Interface Pop High Short')] },
  ui_equip: { n: 1, ch: 2, level: -17, from: [step(S, 'Action Inventory Open Flip Cloth Canvas Bag')] },
  ui_holster: { n: 1, ch: 2, level: -18, from: [step(S, 'VelcroRip29', { maxDur: 0.4 })] },
}

export const BEDS = {
  // Weather and places that already had a bed.
  rain: { take: at(S, 'RAINConc_Rain Medium Exterior Splatter City'), start: 30, len: 14, cf: 1.5 },
  wind: { take: at(NAT, 'Ambiance_Wind_Calm_Loop'), start: 3, len: 14, cf: 1.5 },
  fire: { take: at(NAT, 'Ambiance_Fire_Big_Loop'), start: 0.5, len: 8, cf: 1.0 },
  surf: { take: at(NAT, 'Ambiance_Sea_Loop'), start: 2, len: 16, cf: 2.0 },
  under: { take: at(N, 'Ambiance_Hot_Spring_Furnas_Caldeiras_Loop_Stereo_01'), start: 2, len: 12, cf: 1.5, lp: 520 },
  rumble: { take: at(S, 'ice field cracking up'), start: 20, len: 10, cf: 1.0, rate: 0.55, lp: 2500 },
  // Vehicles.
  engine: { take: at(CAR, 'Engine_1000_RPM_Front_Exterior_Loop'), start: 2, len: 8, cf: 0.5, ch: 1 },
  engine_high: { take: at(CAR, 'Engine_2000_RPM_Front_Exterior_Loop'), start: 3, len: 8, cf: 0.5, ch: 1 },
  road: { take: at(S, 'TownDrivingAmbience06'), start: 10, len: 10, cf: 1.0, lp: 2500 },
  tire: { take: at(S, 'Tire Skids on Gravel'), start: 24.6, len: 2.0, cf: 0.25, hp: 170, ch: 1 },
  turbo: { take: at(EM, 'Car_Fan_Sequence_Mono_Elektrousi_01'), start: 4, len: 5, cf: 0.6, rate: 1.35, hp: 150, lp: 5800, ch: 1 },
  ev_hum: { take: at(EM, 'Car_Dashboard_Loop_Mono_Elektrousi_02'), start: 0.5, len: 5.5, cf: 0.6, hp: 45, lp: 1900, level: -16, ch: 1 },
  waymo_avas: { take: at(S, 'Ship Reactor Synth Layer'), start: 4, len: 7.5, cf: 1.0, rate: 1.2, hp: 140, lp: 1450, ch: 1 },
  ev_motor: { take: at(EM, 'Electromagnetic_Engine_Pool_Loop'), start: 1, len: 8, cf: 0.6, ch: 1 },
  scooter_motor: { take: at(S, 'Quadcopter, Toy, Flying Sustained'), start: 4, len: 6, cf: 0.5, rate: 0.6, ch: 1 },
  scooter_roll: { take: at(S, 'WIR028'), start: 10, len: 8, cf: 0.8, ch: 1 },
  // New ambience (#648).
  amb_city: { take: at(S, 'AMBUrbn_Ambience, City, Madrid'), start: 20, len: 16, cf: 2.0, level: -26 },
  amb_night: { take: at(S, 'AMBUrbn_City Nightlife Ext Street In Reutersplatz'), start: 30, len: 16, cf: 2.0, level: -27 },
  amb_crickets: { take: at(NAT, 'Ambiance_Night_Loop'), start: 2, len: 14, cf: 2.0, level: -28 },
  amb_park: { take: at(NAT, 'Ambiance_Forest_Birds_Loop'), start: 2, len: 16, cf: 2.0, level: -27 },
  amb_crowd: { take: at(S, 'CRWDWalla_Crowd, Walla, Dense Immersive Group of Adults'), start: 10, len: 14, cf: 2.0, level: -27 },
  amb_traffic: { take: at(S, 'AMBTraf_Downtown Construction Traffic Light Walla'), start: 40, len: 16, cf: 2.0, level: -26 },
  amb_water: { take: at(NAT, 'Ambiance_Waterfall_Calm_Loop'), start: 2, len: 12, cf: 1.5, level: -25 },
  amb_indoor: { take: at(S, 'SBbra_Bar E 001'), start: 60, len: 16, cf: 2.0, level: -27 },
}
