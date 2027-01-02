// GENERATED FILE — DO NOT EDIT BY HAND.
// Single-source Rust -> TypeScript Wasm ABI contract (#1499).
// Regenerate with: node engine/core/gen-abi.ts
// Verified against compiled core.wasm and Rust sources by: node engine/test/ffi-abi.mjs

/**
 * Exports always present in every `core.wasm` build (including slim `--no-default-features`
 * browser builds).
 */
export interface CoreBrowserExports {
  readonly memory: WebAssembly.Memory
  // bay/pack.rs
  bay_bridge_field(x: number, z: number): number
  bay_bridge_field_words(): number
  // bay/sidewalks.rs
  bay_sidewalk_words(): number
  bay_sidewalks(x: number, z: number): number
  // bay/street_faces.rs
  bay_street_revision(): bigint
  bay_street_faces_local(x: number, z: number): number
  bay_street_blade_edited(index: number, pier: number, x: number, z: number): number
  bay_street_face_count(): number
  // bay/upper_rooms.rs
  bay_upper_window_at(wx: number, wy: number, wz: number): number
  bay_upper_window_ptr(): number
  // bay/walk_seams.rs
  bay_gutter_samples(): number
  bay_pack_gutters(): number
  // bay/walk_wells.rs
  bay_tree_well(x: number, z: number, base: number, radius32: number): bigint
  // bay/wall_planes.rs
  bay_wall_field(x: number, z: number): number
  bay_wall_field_words(): number
  bay_far_wall_field(x: number, z: number): number
  bay_far_wall_begin(x: number, z: number): number
  bay_far_wall_step(budget: number): number
  bay_far_wall_field_ptr(): number
  bay_far_wall_field_words(): number
  // crash_field.rs
  crash_field_impacts_room(count: number): number
  crash_field_wheels_room(count: number): number
  crash_field_build(bx: number, by: number, bz: number, per: number, min_x: number, min_y: number, min_z: number, max_x: number, max_y: number, max_z: number, half_res: number, count: number, wheel_count: number): number
  crash_field_out_ptr(): number
  crash_field_dim(axis: number): number
  crash_field_rig_room(): number
  crash_field_rig(): number
  // ffi/acoustics.rs
  acoustics_room_ptr(): number
  acoustics_room_len(): number
  acoustics_probe_room(lx: number, ly: number, lz: number, yaw: number, rays: number, max_dist: number): number
  acoustics_room_begin(lx: number, ly: number, lz: number, yaw: number, rays: number, max_dist: number): void
  acoustics_room_step(rays: number): number
  acoustics_path_ptr(): number
  acoustics_path_len(): number
  acoustics_probe_path(sx: number, sy: number, sz: number, lx: number, ly: number, lz: number, max_dist: number): number
  acoustics_path_begin(sx: number, sy: number, sz: number, lx: number, ly: number, lz: number, max_dist: number): number
  acoustics_path_step(openings: number): number
  // ffi/ai.rs
  eqs_results_ptr(): number
  // ffi/bodies.rs
  world_memory_budget(keeps: number): void
  world_budget(tier: number, keeps: number, max_bodies: number, max_fires: number): void
  world_edit(after: number): void
  world_edit_transient(after: number, group: number): void
  world_page_retires_edits(): void
  world_retire_edits(group_count: number): void
  world_trim_edited(x: number, y: number, z: number, u: number, v: number, w: number): number
  world_display_cut_tag(): number
  world_display_hit_limit(): number
  bodies_display_status(): number
  bodies_display_progress(x: number, y: number, z: number, radius: number, previous: number): number
  bodies_replay_display_blast(x: number, y: number, z: number, radius: number, progress: number): number
  world_edit_walk_in(after: number, group: number): void
  world_regrow(x0: number, z0: number, x1: number, z1: number): void
  world_forget(): void
  bodies_blast(x: number, y: number, z: number, radius: number, after: number, spark: number): number
  bodies_keep_settle_region(on: number): void
  world_set_focus(x: number, z: number): void
  bodies_advance(dt: number): number
  bodies_flush(): number
  bodies_step_stats(): number
  bodies_sector_builds(): number
  bodies_anomalies_enable(on: number): void
  bodies_anomalies_count(): number
  bodies_anomalies_dropped(): number
  bodies_anomalies_ptr(): number
  bodies_anomalies_clear(): void
  bodies_words(): number
  bodies_count(): number
  bodies_asleep_unsupported(): number
  bodies_asleep_unsupported_some(most: number): number
  bodies_asleep_unjudged(): number
  bodies_asleep_unsupported_at(what: number): number
  bodies_tried(): number
  bodies_last_dt(): number
  bodies_last_dropped_dt(): number
  bodies_last_pose_dt(): number
  bodies_draw_moves(): number
  bodies_pose_horizon(): number
  bodies_last_steps(): number
  bodies_ignite(x: number, y: number, z: number, radius: number): number
  bodies_burning(): number
  world_kind(x: number, y: number, z: number): number
  world_solid(x: number, y: number, z: number): number
  world_ped_blocked(px: number, fy: number, pz: number, pad: number): number
  world_stops(x: number, y: number, z: number): number
  world_los(ax: number, ay: number, az: number, bx: number, by: number, bz: number): number
  world_clear_way(hx: number, hy: number, hz: number, ox: number, oy: number, oz: number): number
  world_columns(x: number, y0: number, z: number, dx: number, dz: number, steps: number, lanes: number, gap: number): number
  world_axis_hit(sx: number, sy: number, sz: number, axis: number, step: number, max_cells: number): number
  world_solid_box(ox: number, oy: number, oz: number, step: number, nx: number, ny: number, nz: number): number
  world_under(x: number, y: number, z: number, depth: number): number
  rubble_tile(x0: number, z0: number, step: number, n: number, from_y: number, depth: number, up: number): number
  bodies_flowing(): number
  bodies_throw(x: number, y: number, z: number, vx: number, vy: number, vz: number, radius: number, kind: number): number
  bodies_release(x: number, y: number, z: number, radius: number): number
  bodies_sbv_sync(): number
  bodies_sbv_ptr(): number
  bodies_sbv_count(): number
  bodies_sbv_pos_f64_ptr(): number
  bodies_set_sbv_rubble_batched(on: number): void
  bodies_breakaway_register(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, shear_dip: number, trigger_region: number): number
  bodies_domino_crush_count(): number
  bodies_sbv_tier_budget(paged: number): number
  bodies_sbv_budget(max_active: number): number
  bodies_region_register(pool_root: number, ox: number, oy: number, oz: number, sx: number, sy: number, sz: number, kind: number): number
  bodies_region_detach(handle: number, vx: number, vy: number, vz: number, wx: number, wy: number, wz: number): number
  bodies_region_queue_detach(handle: number, vx: number, vy: number, vz: number, wx: number, wy: number, wz: number): number
  bodies_rubble_stamp_drain(): number
  bodies_rubble_stamp_batch_id(): number
  bodies_rubble_stamp_ack(batch_id: number): number
  bodies_rubble_stamp_serials(): number
  bodies_rubble_stamp_ptr(): number
  bodies_structural_brick_check(x0: number, y0: number, z0: number, bx: number, by: number, bz: number): number
  // ffi/fine.rs
  fine_cells_room(n: number): number
  fine_cells_ptr(): number
  fine_out_cells_ptr(): number
  fine_bytes_room(n: number): number
  fine_bytes_ptr(): number
  fine_bytes_len(): number
  fine_palette_room(n: number): number
  fine_palette_ptr(): number
  fine_palette_len(): number
  fine_faces_ptr(): number
  fine_smooth_ptr(): number
  fine_filled(): number
  fine_swap_out_to_cells(): void
  fine_unrun_b64(n: number): number
  fine_encode_runs(n: number, from_out: number): number
  fine_faces(w: number, h: number, d: number): number
  fine_faces_smooth(w: number, h: number, d: number, reach: number): number
  fine_surface_room(n: number): number
  fine_surface_ptr(): number
  fine_surface_len(): number
  fine_faces_smooth_baked(w: number, h: number, d: number, reach: number): number
  fine_trim(): void
  fine_outside_air(w: number, h: number, d: number): number
  fine_out_air_ptr(): number
  fine_decode_surface_b64(): number
  fine_encode_surface_b64(): number
  fine_coarser(w: number, h: number, d: number, by: number): number
  // ffi/fold.rs
  fold_put(words: number): void
  fold_take(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): number
  fold_words(): number
  // ffi/living.rs
  living_spawn(sx: number, sy: number, sz: number, x: number, y: number, z: number, take: number): number
  living_last(): number
  living_motor(id: number, count: number): number
  living_traits(id: number, sport: number, heavy: number): number
  living_mass(id: number, mass: number, cx: number, cy: number, cz: number, ix: number, iy: number, iz: number, front: number): number
  living_slides(id: number, on: number): number
  living_breaks(id: number, on: number): number
  living_smash(id: number, mass: number): number
  living_rupture(id: number, on: number): number
  living_smashed(id: number): number
  living_footless(id: number): number
  living_spare(id: number, how: number): number
  living_drive(id: number, go: number, turn: number, rise: number, roll: number, jump: number): number
  enable_rotorcraft(id: number): number
  drive_rotorcraft(id: number, collective: number, forward: number, lateral: number, yaw: number): number
  rotorcraft_telemetry(id: number): number
  living_drive_aux(id: number, boost: number, wetness: number, surface_grip: number): number
  living_repair(id: number): number
  living_puncture_tire(id: number, wheel_idx: number): number
  living_puncture_tire_at(id: number, wx: number, wy: number, wz: number): number
  living_keep(id: number, on: number): number
  living_pilot(id: number, count: number, offset: number, speed: number): number
  living_follow(id: number, lead: number, gap: number): number
  living_wear(id: number, wear: number): number
  living_refill(id: number, share: number): number
  living_damage_get(id: number): number
  living_damage_ptr(): number
  living_damage_set(id: number, count: number): number
  living_restore_cut(id: number, cut_kind: number): number
  living_end(id: number): number
  living_place(id: number, x: number, y: number, z: number, qx: number, qy: number, qz: number, qw: number): number
  living_figure(x: number, y: number, z: number, wide: number, tall: number, deep: number): number
  living_walk(id: number, heading: number, go: number, side: number, rise: number, jump: number): number
  living_vanish(id: number): number
  living_ways(id: number, fall: number, climb: number): number
  living_ghost(x: number, y: number, z: number, wide: number, tall: number, deep: number): number
  living_through(ghost: number, body: number): number
  living_kick(id: number, vx: number, vy: number, vz: number): number
  living_blast(id: number, x: number, y: number, z: number, radius: number): number
  bodies_passing(id: number): number
  // ffi/mend.rs
  world_mend_rows(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): number
  world_mend_words(): number
  world_give_back(): void
  world_bodies_in(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): number
  world_burning_in(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): number
  world_clear_ruins(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): number
  // ffi/nav.rs
  nav_dirty_count(): number
  nav_rebake_budget(fx: number, fz: number, max_tiles: number): number
  nav_upkeep(fx: number, fz: number, radius_tiles: number, budget_cells: number): number
  nav_bake_area(fx: number, fz: number, radius_tiles: number, max_tiles: number): number
  nav_fill(fx: number, fz: number, radius_tiles: number, budget_cells: number): number
  nav_find_path(sx: number, sy: number, sz: number, gx: number, gy: number, gz: number, flags: number): number
  nav_path_ptr(): number
  nav_path_len(): number
  nav_flow_clear(): void
  nav_flow_add_threat(x: number, y: number, z: number, radius: number): void
  nav_flow_build(): number
  nav_flow_anew(): void
  nav_flow_step(budget: number): number
  nav_flow_sample(x: number, y: number, z: number): number
  nav_flow_vec_ptr(): number
  crowd_reset(): void
  crowd_agents_ptr(): number
  crowd_capacity(): number
  crowd_clear_obstacles(): void
  crowd_add_obstacle(x0: number, z0: number, x1: number, z1: number): void
  crowd_set_origin(ox: number, oz: number): void
  crowd_step(count: number, dt: number, time_horizon: number): number
  // ffi/pillars.rs
  stress_analyze(x0: number, y0: number, z0: number, sx: number, sy: number, sz: number): number
  stress_creaks_drain(): number
  stress_creaks_ptr(): number
  stress_creaks_stride(): number
  pancake_crush(x: number, y: number, z: number, mass_kg: number, speed: number, radius: number): number
  pancake_drain(): number
  pancake_ptr(): number
  pancake_stride(): number
  water_live_wire_add(x: number, y: number, z: number, voltage: number, radius: number): number
  water_live_wire_update(id: number, x: number, y: number, z: number, active: number): number
  water_live_wire_remove(id: number): number
  water_propagate_electricity(): number
  water_electricity_at(x: number, y: number, z: number): number
  water_electric_arcs_drain(): number
  water_electric_arcs_ptr(): number
  water_electric_arcs_stride(): number
  fire_extinguish_coupled(rain_intensity: number): number
  fire_steam_drain(): number
  fire_steam_ptr(): number
  fire_steam_stride(): number
  fire_updraft_at(x: number, y: number, z: number): number
  fire_thermal_plumes_query(): number
  fire_thermal_plumes_ptr(): number
  fire_thermal_plumes_stride(): number
  cable_span_add(sx: number, sy: number, sz: number, ex: number, ey: number, ez: number, segments: number, kind: number): number
  cable_span_add_anchored(sx: number, sy: number, sz: number, ex: number, ey: number, ez: number, segments: number, kind: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number): number
  cable_span_remove(id: number): number
  cable_sever_at(x: number, y: number, z: number, radius: number): number
  cable_snaps_drain(): number
  cable_snaps_ptr(): number
  cable_snaps_stride(): number
  thruster_add(body_id: number, lx: number, ly: number, lz: number, dx: number, dy: number, dz: number, max_thrust: number, throttle: number, fuel_seconds: number): number
  thruster_set_throttle(id: number, throttle: number): number
  thruster_remove(id: number): number
  joints_add_axle(a: number, b: number, px: number, py: number, pz: number, ax: number, ay: number, az: number, target_vel: number, max_torque: number, break_force: number): number
  joints_add_piston(a: number, b: number, lax: number, lay: number, laz: number, lbx: number, lby: number, lbz: number, ax: number, ay: number, az: number, min_travel: number, max_travel: number, target_pos: number, max_force: number, break_force: number): number
  joints_add_spring_6dof(a: number, b: number, lax: number, lay: number, laz: number, lbx: number, lby: number, lbz: number, lin_hz: number, lin_zeta: number, ang_hz: number, ang_zeta: number, max_force: number, max_torque: number): number
  joints_set_motor(joint_id: number, mode: number, target: number, max_effort: number): number
  joints_yields_drain(): number
  joints_yields_ptr(): number
  joints_yields_stride(): number
  joints_creaks_drain(): number
  joints_creaks_ptr(): number
  joints_creaks_stride(): number
  sensor_add(body_id: number, kind_tag: number, p0: number, p1: number, p2: number, p3: number, p4: number, p5: number, p6: number, p7: number, action_tag: number, target_id: number, on_val: number, off_val: number): number
  sensor_remove(id: number): number
  sensor_eval_all(): number
  sensor_readings_ptr(): number
  sensor_readings_stride(): number
  ragdoll_enable_reflexes(id: number): number
  ragdoll_blast_cover(id: number, bx: number, by: number, bz: number, intensity: number): number
  ragdoll_try_grab(id: number, hand_bone: number, ax: number, ay: number, az: number): number
  ragdoll_release_grab(id: number, hand_bone: number): number
  ragdoll_stand_up(id: number): number
  ragdoll_active_reflex(id: number): number
  perception_media_clear(): void
  perception_media_add(x: number, y: number, z: number, radius: number, smoke_density: number, steam_density: number): number
  perception_sample_sight(ax: number, ay: number, az: number, bx: number, by: number, bz: number, luminance: number): number
  perception_sight_sample_ptr(): number
  eqs_find_cover_live(ox: number, oy: number, oz: number, tx: number, ty: number, tz: number, radius: number): number
  // ffi/systemic.rs
  bodies_carve_sphere(body_id: number, x: number, y: number, z: number, r: number): number
  bodies_carve_capsule(body_id: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number, r: number): number
  bodies_carve_plane(body_id: number, px: number, py: number, pz: number, nx: number, ny: number, nz: number, thick: number): number
  bodies_set_env(sea_on: number, sea_y: number, rain: number): void
  bodies_drawn_cars(count: number): number
  joints_add_hinge(a: number, b: number, px: number, py: number, pz: number, ax: number, ay: number, az: number, wx: number, wy: number, wz: number): number
  joints_add_rope(a: number, b: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number, max_len: number, break_force: number): number
  joints_set_winch(joint_id: number, speed: number): number
  joints_remove(joint_id: number): number
  joints_add_fixed(body_a: number, body_b: number, lax: number, lay: number, laz: number, lbx: number, lby: number, lbz: number, break_force: number, break_torque: number, yield_torque: number, break_bend: number): number
  bodies_cleave(ex: number, ey: number, ez: number, nx: number, ny: number, nz: number, e1x: number, e1y: number, e1z: number, e2x: number, e2y: number, e2z: number, theta: number, reach: number, sx: number, sy: number, sz: number): number
  bodies_hang_tick(real_dt: number): number
  bodies_hanging(): number
  bodies_cleft_cells(): number
  bodies_set_pose(id: number, px: number, py: number, pz: number, rx: number, ry: number, rz: number, rw: number, vx: number, vy: number, vz: number, wx: number, wy: number, wz: number): number
  bodies_capture_orbit(cx: number, cy: number, cz: number, radius: number, max_count: number): number
  bodies_capture_fling(dx: number, dy: number, dz: number, speed: number): number
  ragdoll_spawn(x: number, y: number, z: number, yaw: number): number
  ragdoll_spawn_drawn(x: number, y: number, z: number, yaw: number, count: number): number
  ragdoll_bail(car: number, ox: number, oy: number, oz: number, yaw: number, px: number, py: number, pz: number): number
  ragdoll_remove(id: number): number
  ragdoll_hit(id: number, bone: number, ix: number, iy: number, iz: number, cut_energy: number): number
  ballistics_fire(caliber: number, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number): number
  shockwave_blast(x: number, y: number, z: number, radius: number, pressure: number, shrapnel: number): number
  beams_fire(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, power: number, dt: number): number
  bodies_said(): number
  living_down(id: number, dx: number, dy: number, dz: number, cling: number): number
  assemble_wrecker(chassis: number, boom: number, ball: number, hinge_x: number, hinge_y: number, hinge_z: number, tip_x: number, tip_y: number, tip_z: number, ball_x: number, ball_y: number, ball_z: number, rope_len: number): number
  wrecker_last_hinge(): number
  wrecker_last_rope(): number
  wrecker_slew(hinge_id: number, command: number): number
  wrecker_stop(chassis: number, boom: number, ball: number, hinge: number, rope: number): number
  wrecker_remove(chassis: number, boom: number, ball: number, hinge: number, rope: number, remove_bodies: number): number
  wrecker_rope_anchors_world(rope_id: number): number
  wrecker_rope_anchors_ptr(): number
  // ffi/world.rs
  edits_room(words: number): number
  merge_rows(lod: number, x0: number, x1: number, z0: number, z1: number): number
  merged_words(): number
  core_mem_stat(which: number): number
  fine_cells(on: number): void
  house_quarters(boxes: number): void
  fine_refused(): number
  make_sector(sx: number, sy: number, sz: number, lod: number): number
  make_finer(sx: number, sy: number, sz: number, fine: number): number
  tree_words(): number
  world_bedrock_y(): number
  world_dig_sphere(cx: number, cy: number, cz: number, r: number): number
  dig_runs_words(): number
  dig_yield_words(): number
  sector_span(sx: number, sz: number, lod: number): number
  bay_room(bytes: number): number
  bay_cook(strip_wires: number): number
  bay_cooked(): number
  bay_load(): number
  bay_load_staged(): number
  bay_begin(): void
  bay_marks_room(bytes: number): number
  bay_marks(): number
  bay_road_field(x: number, z: number): number
  bay_road_field_words(): number
  bay_road_finish(): number
  world_road_step(x: number, z: number, y: number, rain: number): number
  bay_road_epoch(): number
  world_road_top(x: number, z: number, top: number): number
  bay_kerbs(): number
  bay_bridges(): number
  bay_bridge_y(x: number, z: number, layer: number): number
  bay_tunnel_y(x: number, z: number): number
  bay_drop(x0: number, z0: number, gstep: number): number
  bay_hero(sort: number, x: number, z: number, foot: number, turn: number): number
  bay_landmarks(on: number): void
  bay_furniture_drawn(on: number): void
  bay_furniture(x: number, z: number, size: number): number
  bay_furniture_told(): number
  bay_trees(x: number, z: number, size: number): number
  bay_trees_told(): number
  tree_trunks_drawn(on: number): void
  fittings_drawn(on: number): void
  fittings(x: number, z: number, size: number): number
  fittings_told(): number
  fittings_text(): number
  fittings_text_len(): number
  bay_furniture_lockstep(on: number, tile_size: number): void
  bay_furniture_tile_ready(tx: number, tz: number, ready: number): void
  bay_lean_recycle(on: number): void
  bay_trim_lean(): void
  hero_reach(sort: number, which: number): number
  hero_night(sort: number, which: number): number
  hero_line(sort: number, u: number, which: number): number
  hero_mark(sort: number, i: number, which: number): number
  hero_light(sort: number, which: number): number
  hero_lamp(sort: number, i: number, which: number): number
  whole_house(i: number, which: number): number
  whole_house_count(): number
  whole_house_lot_sig(): bigint
  houses_near(x: number, z: number, radius: number): number
  houses_near_ptr(): number
  whole_house_front(i: number, k: number, which: number): number
  world_set_origin(ox: number, oy: number, oz: number): void
  world_origin_axis(axis: number): number
  world_source_kind(): number
  world_source_caps(): number
  world_landmark_load(): number
  world_landmark_load_min_step(min_step_dm: number): number
  world_landmark_min_step(id: number): number
  world_landmark_evict(id: number): number
  world_landmark_drop(id: number): number
  world_landmark_count(): number
  world_tunnel_load(): number
  world_tunnel_count(): number
  world_rules_load(): number
  world_podium(on: number): void
  town_shop_front(x: number, z: number, shop: number): number
  ground_at(x: number, z: number): number
  feet_at(x: number, z: number): number
  roof_at(x: number, z: number): number
  surface4_at(x: number, z: number): number
  paving_at(x: number, z: number): number
  top_at(x: number, z: number): number
  // melee_ffi.rs
  melee_reset(): void
  melee_set_ground(mode: number, y: number): number
  melee_spawn(kind: number, px: number, py: number, pz: number, rx: number, ry: number, rz: number, rw: number): number
  melee_remove(id: number): number
  melee_count(): number
  melee_ignite(id: number, on: number): number
  melee_set_color(id: number, r: number, g: number, b: number): number
  melee_set_hand(id: number, tx: number, ty: number, tz: number, qx: number, qy: number, qz: number, qw: number, dt: number): number
  melee_step(dt: number): number
  melee_drive_hand(id: number, tx: number, ty: number, tz: number, qx: number, qy: number, qz: number, qw: number, dt: number): number
  melee_events_ptr(): number
  melee_events_len(): number
  melee_glow_ptr(): number
  melee_glow_count(): number
  melee_pose_room(): number
  melee_pose(id: number, out_ptr: number): number
  melee_blade(id: number): number
  // paged/ffi.rs
  paged_open(words: number): number
  paged_levels(count: number): void
  paged_make_sector(x: number, y: number, z: number, level: number, fine: number): number
  paged_encode(x: number, y: number, z: number, level: number, n: number, snapshot: number, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): number
  paged_packet(): number
  paged_encode_brick_attrs(x: number, y: number, z: number, level: number, brick_id: number, snapshot: number): number
  paged_room(words: number): number
  paged_apply_bmd2(): number
  paged_install(x: number, y: number, z: number, level: number, limit_words: number, provisional: number): number
  paged_edit(intent: number, group: number): number
  paged_stamp_rubble(intent: number): number
  paged_retire(intent: number, group: number): number
  paged_kind(x: number, y: number, z: number): number
  paged_solid_box(ox: number, oy: number, oz: number, step: number, side: number): number
  paged_drop(x: number, y: number, z: number, level: number): number
  paged_invalidate(): void
  paged_advance(budget: number): number
  paged_changes(): number
  paged_flush(): number
  paged_uploads(): number
  paged_stat(i: number): number
  paged_rubble_tile(x: number, z: number, from: number): number
  paged_damage(): number
  paged_confirm(damage_words: number): number
  paged_predict_blast(intent: number, cx: number, cy: number, cz: number, radius: number): number
  paged_predict_ack(acked_intent: number): void
  paged_predict_rollback(intent: number): number
}

/**
 * Exports enabled by Cargo feature `offline-tools` (default local/Node builds, omitted from
 * `--browser` builds).
 */
export interface CoreOfflineExports {
  // car_normals.rs
  car_normals_room(w: number, h: number, nv: number, nt: number, mv: number, mt: number): number
  car_normals_buffer(slot: number): number
  car_normals_solve(): number
  // ffi/bake.rs
  bake_verts_room(floats: number): number
  bake_indices_room(count: number): number
  bake_tri_kinds_room(count: number): number
  bake_pose(long: number, pad: number, up_axis: number, flags: number, fit_tall: number, fit_wide: number): number
  bake_coarse_core(cw: number, ch: number, cd: number, scale: number, ox: number, oy: number, oz: number, mirror_z: number, flags: number, paint_kind: number, interior_kind: number): number
  bake_uvs_room(floats: number): number
  bake_tex_room(bytes: number): number
  bake_mr_room(bytes: number): number
  bake_mesh(long: number, pad: number, up_axis: number, flags: number, fit_tall: number, fit_wide: number, bilateral_iters: number, crease_cos: number, paint_kind: number): number
  bake_error_ptr(): number
  bake_error_len(): number
  source_max_vertices(): number
  source_max_triangles(): number
  bake_posed_verts_ptr(): number
  bake_normal_axes_ptr(): number
  bake_metrics_ptr(): number
  bake_raster_views(tex_w: number, tex_h: number, mr_w: number, mr_h: number, scale: number): number
  bake_views_rgba_ptr(): number
  bake_views_mr_ptr(): number
  bake_views_norm_ptr(): number
  bake_view_dims_ptr(): number
  // ffi/world.rs
  material_weighs(material: number, value: number): number
  sector_top8(cx: number, cz: number, sub: number, below: number): number
  bay_roofs(on: number): void
  bay_roof_kind(pack_idx: number, bldg_idx: number): number
  bay_roof_section(pack_idx: number, bldg_idx: number, field: number): number
  bay_roof_parapet(pack_idx: number, bldg_idx: number): number
  bay_roof_boxes(pack_idx: number): number
  hero_faces(sort: number, step: number, u: number, y: number, w: number, nu: number, ny: number, nw: number): number
  hero_faces_at(): number
  hero_owns(sort: number, u: number, w: number): number
  hero_owns_tree(sort: number, u: number, w: number): number
  bay_street_probe(x: number, z: number): number
  // hero_format.rs
  hms_input_room(len: number): number
  hms_pack(vertices: number, indices: number, ranges: number): number
  hms_output_ptr(): number
  hms_validate(): number
  hero_mechanical_room(w: number, h: number, d: number): number
  hero_mechanical_pack(): number
  hero_mechanical_bounds(): number
  hero_mechanical_ptr(): number
  // hero_topology.rs
  hero_topology_room(vertices: number, triangles: number): number
  hero_topology_indices(): number
  hero_topology_inspect(): number
  hero_topology_summary(): number
  hero_topology_membership(): number
  hero_seeds_ptr(): number
  hero_parts_ptr(): number
  hero_reduce(target: number): number
  hero_reduced_vertices(): number
  hero_reduced_positions(): number
  hero_reduced_indices(): number
  hero_reduced_labels(): number
  hero_reduced_parts(): number
  hero_source_build(): number
  hero_query_room(count: number): number
  hero_query_surface(cos: number): number
  hero_quantize(): number
  // source_gate.rs
  gate_positions_room(floats: number): number
  gate_normals_ptr(): number
  gate_uvs_room(floats: number): number
  gate_indices_room(count: number): number
  gate_raster(w: number, h: number, d: number, scale: number): number
  gate_depth_ptr(): number
  gate_normal_ptr(): number
  gate_uv_ptr(): number
  gate_dims_ptr(): number
  gate_release(): void
}

/**
 * Exports enabled by Cargo feature `test-ffi` (default local/Node builds, omitted from
 * `--browser` builds).
 */
export interface CoreTestExports {
  // abi_check.rs
  abi_layout_json_ptr(): number
  abi_layout_json_len(): number
  abi_stream_probe_ptr(): number
  abi_stream_probe_len(): number
  abi_blast_rule(material: number): number
  // ffi/ai.rs
  eqs_results_len(): number
  eqs_find_cover(ox: number, oy: number, oz: number, tx: number, ty: number, tz: number, radius: number): number
  eqs_find_shelter(ox: number, oy: number, oz: number, radius: number): number
  eqs_find_vantage(ox: number, oy: number, oz: number, tx: number, ty: number, tz: number, min_range: number, max_range: number): number
  perception_los(ax: number, ay: number, az: number, bx: number, by: number, bz: number): number
  perception_acoustic_attenuation(ax: number, ay: number, az: number, bx: number, by: number, bz: number, max_radius: number): number
  perception_vision_reset(): void
  perception_vision_capacity(): number
  perception_vision_agents_ptr(): number
  perception_vision_set_agent(idx: number, x: number, y: number, z: number, yaw: number, lod_ring: number, flags: number): void
  perception_vision_step(count: number, range: number): number
  perception_vision_pairs_ptr(): number
  perception_vision_pairs_len(): number
  // ffi/bodies.rs
  world_warm_sector(sx: number, sy: number, sz: number): number
  // ffi/living.rs
  living_spec_get(id: number): number
  living_spec_ptr(): number
  // ffi/nav.rs
  nav_reset(): void
  nav_mark_dirty(x0: number, z0: number, x1: number, z1: number): void
  nav_tile_count(): number
  nav_tile_spans(tx: number, tz: number): number
  nav_tile_portals(tx: number, tz: number): number
  crowd_set_agent(idx: number, x: number, y: number, z: number, vx: number, vz: number, pref_vx: number, pref_vz: number, radius: number, max_speed: number, flags: number): void
  // ffi/pillars.rs
  water_live_wire_count(): number
  water_electricity_sample_ptr(): number
  cable_span_count(): number
  thruster_count(): number
  joints_stress_ratio(joint_id: number, dt: number): number
  sensor_count(): number
  ragdoll_hand_tip(id: number, hand_bone: number): number
  // ffi/systemic.rs
  joints_count(): number
  // ffi/world.rs
  bay_probe_solid(x0: number, z0: number, half: number, step: number, y0: number, y1: number, ystep: number, fresh: number): bigint
  // paged/ffi.rs
  paged_maker_scratch_words(): number
  // water_ffi.rs
  water_layer_count(): number
  water_layers_stacked(): number
  water_layers_at(x: number, z: number): number
  water_layers_len(): number
  water_layers_ptr(): number
  water_window_ptr(): number
  water_dirty_boxes_len(): number
  water_dirty_boxes_ptr(): number
  water_dirty_clear(): void
  water_pour(x: number, y: number, z: number, cells: number, fluid: number): number
  water_sdf_cover(all: number): void
  water_sdf_brick_count(): number
  water_sdf_bricks_ptr(): number
  water_sdf_room(): number
  water_sdf_build_brick(bx: number, by: number, bz: number, out_ptr: number): number
  water_sdf_build_brick_lod(bx: number, by: number, bz: number, lod: number, out_ptr: number): number
}

/**
 * Full `core.wasm` export surface with all default Cargo features (`offline-tools` + `test-ffi`).
 */
export type CoreFullExports = CoreBrowserExports & CoreOfflineExports & CoreTestExports

/**
 * Runtime `core.wasm` export surface safe for both slim browser builds and full builds:
 * browser exports are required; `offline-tools` and `test-ffi` exports are optional.
 */
export type CoreExports = CoreBrowserExports & Partial<CoreOfflineExports> & Partial<CoreTestExports>

/**
 * Helper for declaring a typed subset of `core.wasm` exports with required and optional methods,
 * keeping every caller pinned to the single generated ABI without duplicating signatures.
 */
export type CoreSubset<
  Required extends keyof CoreFullExports,
  Optional extends keyof CoreFullExports = never,
> = Pick<CoreFullExports, 'memory' | Required> & Partial<Pick<CoreFullExports, Optional>>

/**
 * Binary record tags emitted in the `bodies.out` / `told.ts` word stream
 * (locked against `engine/core/src/bodies/mod.rs` & `abi_check.rs` by `engine/test/ffi-abi.mjs`).
 */
export type ToldStreamTag =
  | 1  // EDIT
  | 2  // BORN
  | 3  // GONE
  | 4  // DUST
  | 5  // MOVES
  | 6  // BROKE
  | 7  // FIRE
  | 8  // FLOW
  | 9  // BURST
  | 10 // STRUCK
  | 11 // LIVE
  | 12 // FIGURE
  | 14 // POSE
  | 15 // EDIT_BOXES
  | 16 // SKIN_CLIP
  | 17 // DISPLAY_CUT
  | 18 // FELLED
  | 19 // PLOUGH
  | 20 // EDIT_SKIP
  | 21 // WHEELS
  | 22 // SCRAPE
  | 23 // DRAWN

export interface ToldStreamLayout {
  readonly tag: ToldStreamTag
  readonly least: number
  readonly stride: number
  readonly offsets: Readonly<Record<string, number>>
}
