// The sounds added for things that were silent before the recorded packs (#648): the names the page plays and the
// pack build cuts. The page's patches (synth fallbacks) are tagged with these cue ids; build.mjs (map.mjs) writes
// the recorded clips under those ids in the bundled bank or local overlay.

/** One-shots. `world_*` come from WORLD in engine/page/sound/kinds.ts (camelCase key -> world_snake_case); `ui_*` from UI. */
export const NEW_SFX_CUES = [
  // Footsteps by what is underfoot (world_step = hard paving, world_step_soft = dirt, world_step_loose = gravel stay).
  'world_step_wood', 'world_step_metal', 'world_step_grass', 'world_step_sand', 'world_step_snow',
  'world_step_water', 'world_step_leaves', 'world_step_mud',
  // Takeoff and landing by surface, and the body's own voice on a hard landing or a hurt.
  'world_jump', 'world_land', 'world_land_soft', 'world_land_sand', 'world_land_snow', 'world_land_wood',
  'world_land_metal', 'world_land_water', 'world_voice_land', 'world_voice_hurt',
  // Water.
  'world_splash_in', 'world_splash_out', 'world_swim',
  // Weather.
  'world_thunder', 'world_thunder_near',
  // Street traffic heard on foot.
  'world_pass_car', 'world_pass_truck', 'world_pass_moto', 'world_pass_tram',
  // Hands, doors, travel, celebration, the city's bells, people.
  'world_pickup', 'world_toss', 'world_put', 'world_door_open', 'world_door_close', 'world_teleport',
  'world_chute', 'world_firework', 'world_bells', 'world_npc_voice', 'world_npc_laugh',
  // Systemic hazards.
  'world_steam_hiss', 'world_electric_arc', 'world_cable_snap', 'world_stress_creak',
  // Interface.
  'ui_click', 'ui_hover', 'ui_open', 'ui_close', 'ui_confirm', 'ui_deny', 'ui_notice', 'ui_equip', 'ui_holster',
]

/** Ambience beds (loops), each driven 0..1 by the page and mixed by engine/page/sound/ai.ts. */
export const NEW_BED_CUES = [
  'amb_city', // daytime streets: distant traffic, people, a few birds
  'amb_night', // city at night: sparse traffic, distant voices
  'amb_crickets', // insects at night in parks and gardens
  'amb_park', // birds and wind in trees by day
  'amb_crowd', // walla where many people are near
  'amb_traffic', // traffic wash where many cars are near
  'amb_water', // a fountain or falling water near by
  'amb_indoor', // inside a shop or restaurant
]
