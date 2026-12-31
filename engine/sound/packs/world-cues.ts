// Source selections for the world mix. Patterns match WAV basenames in the committed inventory.
// Sonniss takes are addressed by ZIP CRC so the local source name need not reach shipped metadata.
/** One recording in the inventory: by its file's name, or by its checksum in the ZIP. */
export type WorldTake =
  | { pack: 'nox'; name: RegExp; crc?: undefined }
  | { pack: 'sonniss'; crc: string; name?: undefined }

/** How a cue or a bed is cut from its recordings. Times are seconds. */
export interface WorldRecipe {
  take: WorldTake
  duration: number
  /** How many clips the cue has. A bed has one. */
  count?: number
  /** Loudness of the finished clip, in dBFS, where world-levels.json has none. */
  level?: number
  /** One more ffmpeg audio filter. */
  filter?: string
  /** Where in the take to begin. */
  start?: number
  /** Find the loud moments in one take, `gap` apart, and begin each clip `lead` before its own. */
  hits?: boolean
  gap?: number
  lead?: number
  /** The loud moment is a rise and fall and has no attack. */
  swell?: boolean
  /** Repeat the steady part between `from` and `to`, so the player can hold the sound. */
  sustain?: { from: number; to: number; seconds: number; fade: number }
}

const nox = (name: string): WorldTake => ({ pack: 'nox', name: new RegExp(name + '\\.wav$', 'i') })
const sonniss = (crc: string): WorldTake => ({ pack: 'sonniss', crc })
const shot = (name: string, duration: number, options: Pick<WorldRecipe, 'count' | 'level' | 'filter' | 'sustain'> = {}): WorldRecipe => ({ take: nox(name), duration, count: 3, ...options })
const step = (name: string) => shot('Footsteps_' + name, 0.34, { count: 4, level: -20 })
const land = (name: string, count = 3) => shot('Footsteps_' + name, 0.48, { level: -16, count })
const bed = (name: string): WorldRecipe => ({ take: nox('Ambiance_' + name + '_Loop_(Mono|Stereo)'), duration: 12 })

export const WORLD_PACK_SFX: Record<string, WorldRecipe> = {
  world_step: step('Tile_Walk_\\d+'),
  world_step_soft: step('DirtyGround_Walk_\\d+'),
  world_step_loose: step('Gravel_Walk_\\d+'),
  world_step_grass: step('Walk_Grass_Mono_\\d+'),
  world_step_wood: step('Wood_Walk_\\d+'),
  world_step_metal: step('MetalV1_Walk_\\d+'),
  world_step_sand: step('Sand_Walk_\\d+'),
  world_step_snow: step('Snow_Walk_\\d+'),
  world_step_leaves: step('Leaves_Walk_\\d+'),
  world_step_mud: step('Mud_Walk_\\d+'),
  world_step_water: step('WaterV1_Walk_\\d+'),
  // At a run (#2498) the ball of the foot comes down first, and harder. The other surfaces play their walking step.
  world_run: shot('Footsteps_Tile_Run_\\d+', 0.34, { count: 6, level: -18.5 }),
  world_run_soft: shot('Footsteps_DirtyGround_Run_\\d+', 0.34, { count: 4, level: -18.5 }),
  world_run_loose: shot('Footsteps_Gravel_Run_\\d+', 0.34, { count: 4, level: -18.5 }),
  world_run_grass: shot('Footsteps_Grass_Run_\\d+', 0.36, { count: 4, level: -19 }),
  world_run_wood: shot('Footsteps_Wood_Run_\\d+', 0.34, { count: 4, level: -18.5 }),
  world_run_metal: shot('Footsteps_MetalV1_Run_\\d+', 0.34, { count: 4, level: -18.5 }),
  // Over things and up walls (#2498): a palm on an edge is a soft step without its click, a slide is one gritty push after another.
  world_grab: shot('Footsteps_Rock_Walk_\\d+', 0.24, { count: 4, level: -20, filter: 'lowpass=f=2200,highpass=f=90' }),
  world_scuff: shot('Footsteps_Rock_Jump_Start_\\d+', 0.34, { count: 5, level: -23 }),
  world_slide: shot('Footsteps_Sand_Jump_Start_\\d+', 0.46, { count: 5, level: -21 }),
  world_cloth: { take: nox('Cloth_Winter_Coat_Throw_Moderate_Stereo'), duration: 0.6, count: 4, hits: true, gap: 1.2, level: -25 },
  world_effort: shot('Voice_Male_V1_Jump_Mono_\\d+', 0.36, { count: 5, level: -24 }),
  world_land: land('Tile_Jump_Land_\\d+'),
  world_land_soft: land('DirtyGround_Jump_Land_\\d+'),
  world_land_grass: land('Grass_Jump_Land_\\d+'),
  world_land_wood: land('Wood_Jump_Land_\\d+', 2),
  world_land_metal: land('MetalV1_Jump_Land_\\d+'),
  world_land_sand: land('Sand_Jump_Land_\\d+'),
  world_land_snow: land('Snow_Jump_Land_\\d+'),
  world_land_water: shot('Footsteps_Water_Jump_Light_\\d+', 0.7, { level: -15 }),
  world_splash: shot('Footsteps_Water_Jump_Big_\\d+', 1.1, { level: -16 }),
  world_landing_voice: shot('Voice_(Male|Female)_V[12]_Land_Mono_0[12]', 0.5, { count: 8, level: -20 }),
  world_npc_laugh: shot('Voice_(Male|Female)_V[12]_Laugh_Short_Mono_0[12]', 0.7, { count: 8, level: -21 }),

  hit_water: shot('Footsteps_Water_Jump_Light_\\d+', 0.7),
  hit_wood: shot('Footsteps_Wood_Jump_Land_\\d+', 0.35, { count: 2 }),
  hit_rock: shot('Footsteps_Rock_Jump_Land_\\d+', 0.4),
  hit_sand: shot('Footsteps_Sand_Jump_Land_\\d+', 0.35),
  hit_grass: shot('Footsteps_Grass_Jump_Land_\\d+', 0.35),
  hit_earth: shot('Footsteps_DirtyGround_Jump_Land_\\d+', 0.35),
  break_leaves: shot('Footsteps_Grass_Tall_Movement_\\d+', 0.95, { count: 2 }),
  world_car_door: shot('Vehicle_Car_Door_Closing_Exterior_Mono_\\d+', 0.55),
  world_ev_door: shot('Vehicle_Car_Door_Closing_Interior_Mono_\\d+', 0.55),
  world_car_start: shot('Vehicle_Car_Start_Engine_Exterior_Mono', 1.25, { count: 1 }),
  world_car_stop: shot('Vehicle_Car_Stop_Engine_Exterior_Mono', 1.4, { count: 1, level: -15 }),
  world_car_handbrake: shot('Vehicle_Car_Hand_Brake_Mono_\\d+', 0.38, { count: 3, level: -16 }),
  world_car_window: shot('Vehicle_Car_Electric_Window_(Opening|Closing)_Mono', 1.1, { count: 2, level: -17 }),
  world_car_seatbelt: shot('Vehicle_Car_Seat_Belt_Mono_\\d+', 0.38, { count: 2, level: -19 }),
  world_car_trunk: shot('Vehicle_Car_Trunk_(Close_Impact|Close|Open)_Mono', 0.55, { count: 3, level: -15 }),
  world_car_wiper: shot('Vehicle_Car_Wiper_Interior_Solo_Mono', 1.1, { count: 1, level: -18 }),
  // The take is a short tap. `sustain` repeats its steady middle so the player can hold the horn down.
  world_car_horn: shot('Vehicle_Car_Horn_Exterior_Mono', 0.47, { count: 1, sustain: { from: 0.085, to: 0.205, seconds: 1.2, fade: 0.024 } }),
  hit_concrete: { take: sonniss('946ef9b3'), duration: 0.55, count: 1 },
  hit_steel: { take: sonniss('8c41ef90'), duration: 0.65, count: 3, hits: true, gap: 1.0 },
  break_glass: { take: sonniss('d307f665'), duration: 1.2, count: 1 },
  world_pass: { take: sonniss('f16b8276'), duration: 2, count: 3, hits: true, lead: 0.45, gap: 3.5, level: -17 },
  world_pass_tram: { take: sonniss('7c2a0200'), duration: 2.6, count: 1, hits: true, swell: true, lead: 0.85, level: -17 },
  world_pass_train: { take: sonniss('a14c7bf1'), duration: 2.4, count: 1, hits: true, swell: true, lead: 0.85, level: -17 },
  world_pass_truck: { take: sonniss('b0dc2232'), duration: 2.4, count: 1, hits: true, swell: true, lead: 0.75, level: -17 },
  world_dog_bark: { take: sonniss('1ca664dd'), duration: 0.55, count: 3, hits: true, gap: 0.9, level: -19 },
  world_thunder: { take: sonniss('237c518b'), duration: 6, count: 1, hits: true, lead: 0.08, gap: 4, level: -17 },
  // One round of a two-beat alarm, played again as it ends. The take's deep half is cut away: a siren on a wall has none.
  world_alarm: { take: sonniss('ad12cc1d'), duration: 2.4, count: 1, filter: 'highpass=f=350', level: -17 },
  world_phone_ring: { take: sonniss('7715b59f'), duration: 2.6, count: 1, level: -18 },
  // The jetpack (#2451): it lights with a rush of fire, and its fans run down.
  world_jet_light: { take: sonniss('af4a991f'), duration: 1.7, count: 1, level: -16 },
  world_jet_off: { take: sonniss('bf2b02df'), start: 10.1, duration: 1.7, count: 1, level: -22 },
}

export const WORLD_PACK_BEDS: Record<string, WorldRecipe> = {
  rain: bed('Rain_Strong'),
  wind: bed('Wind_Calm'),
  fire: { ...bed('Fire_Big'), duration: 8 },
  surf: bed('Sea'),
  engine: { take: nox('Vehicle_Car_Engine_1000_RPM_Rear_Exterior_Loop_Mono'), duration: 6 },
  engine_high: { take: nox('Vehicle_Car_Engine_2000_RPM_Rear_Exterior_Loop_Mono'), duration: 6 },
  tire_gravel: { take: sonniss('9339ed1b'), start: 5.5, duration: 4, level: -18 },

  amb_park: { ...bed('Forest_Birds'), level: -28 },
  amb_night: { ...bed('Night'), level: -28 },
  amb_water: { ...bed('Waterfall_Calm'), level: -28 },
  amb_city: { take: sonniss('af1d44fd'), start: 20, duration: 12, level: -27 },
  // Quiet distant night city wash (voice- and laughter-free; crowd chatter belongs solely to amb_crowd when people are nearby).
  amb_city_night: { take: sonniss('af1d44fd'), start: 87, duration: 16, filter: 'lowpass=f=1100,highpass=f=40', level: -31 },
  amb_crowd: { take: sonniss('af94fcbd'), start: 46, duration: 12, level: -28 },
  amb_playground: { take: sonniss('157214aa'), start: 15, duration: 12, level: -28 },
  // The jetpack: its burners, its fans, and the air going by. Each a steady stretch of its take.
  jet_burn: { take: sonniss('1e125102'), start: 15.2, duration: 5.6, level: -20 },
  jet_whine: { take: sonniss('bf2b02df'), start: 1.5, duration: 6, level: -24 },
  jet_wind: { take: sonniss('94b84a6e'), start: 0.1, duration: 6, level: -20 },
  amb_boat: { take: sonniss('753f6ef3'), start: 11, duration: 10, level: -27 },
}
