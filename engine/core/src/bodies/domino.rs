//! Phase 4C (#1778): Dynamic-vs-static domino crush carving and high-speed swept breakaway supports.
//!
//! 1. **Domino crush carving:** When a high-momentum Dynamic SBV impacts static built geometry above
//!    a material-specific crush threshold, emits a batched crush/carve intent on both the struck
//!    static bricks (`self.ground`) and the impacting dynamic leading edge (`carve::carve_sphere_with`),
//!    then feeds directly into the struck neighbour's brick-level connectivity and load-bearing stress
//!    pass (`support::BrickGraph` via `release_brick_structure`).
//!
//! 2. **High-speed swept breakaway supports:** Pre-solver continuous swept AABB-vs-AABB intersection
//!    for rolling vehicles (`120–150 mph` = `536–671 cells/s`, up to `5.6 cells/step`) against tagged
//!    `20–40 cm` (`2–4 cell`) breakaway prop/trap support legs. Prevents tunneling, shears the leg
//!    cleanly, caps the vehicle's shear impulse to a tuned `5–12%` tactile speed dip instead of halting
//!    the car, and triggers any linked `RegionHandle` or overhead structural release.

use super::*;
use crate::kinds::{
    ASPHALT, BRICK, CONCRETE, EARTH, GLASS, GRASS, LAMP, LEAVES, PLASTER, ROCK, ROOFING, SAND,
    STEEL, WATER, WOOD, gives, material, rubble,
};
use crate::sbv::RegionHandle;

/// Minimum closing speed (cells/s) for a rolling vehicle to shear a tagged breakaway support leg (~22 mph).
const BREAKAWAY_MIN_SPEED: f32 = 100.0;
/// Allowed tactile speed-dip fraction range when shearing a breakaway support leg (`5%..=12%`).
pub const BREAKAWAY_MIN_DIP: f32 = 0.05;
pub const BREAKAWAY_MAX_DIP: f32 = 0.12;
pub const BREAKAWAY_DEFAULT_DIP: f32 = 0.08;

/// Maximum domino crush intents executed per fixed physics step (bounds worst-case frame time).
const MAX_DOMINO_CRUSHES_PER_STEP: usize = 2;
/// Minimum cooldown (seconds) between domino crush triggers on the same Dynamic SBV.
const DOMINO_BODY_COOLDOWN_S: f32 = 0.14;
/// Maximum static cells carved by a single domino crush intent.
const MAX_DOMINO_STATIC_CELLS: usize = 2048;
/// Maximum retained telemetry records in `Bodies::domino_crushes`.
const MAX_DOMINO_TELEMETRY: usize = 64;

/// A tagged breakaway prop/trap support leg (e.g., 20–40 cm column under a pursuit-breaker structure).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BreakawaySupport {
    pub id: u32,
    /// Inclusive low corner in 10 cm world cells.
    pub lo: [i32; 3],
    /// Exclusive high corner in 10 cm world cells.
    pub hi: [i32; 3],
    /// Tuned tactile speed dip fraction (`0.05..=0.12`) absorbed when a high-speed vehicle shears this leg.
    pub shear_dip: f32,
    /// Optional pre-grouped `RegionHandle` detached in `O(1)` when this support shears.
    pub trigger_region: RegionHandle,
    /// True until sheared by a vehicle or blast.
    pub intact: bool,
}

/// Telemetry record for a dynamic-vs-static domino crush carve intent (#1778).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DominoCrushIntent {
    /// Dynamic SBV body id that caused the impact.
    pub body_id: u32,
    /// Struck static world cell (10 cm cells).
    pub impact_cell: [i32; 3],
    /// Outward normal from the struck static surface toward the impacting body.
    pub impact_normal: [f32; 3],
    /// Material id (`kinds.rs`) of the struck static brick.
    pub struck_material: u8,
    /// Static carve radius (cells).
    pub static_radius: f32,
    /// Dynamic leading-edge carve radius (cells).
    pub dynamic_radius: f32,
    /// Number of static cells carved from `Ground`.
    pub static_cells_carved: u32,
    /// Number of dynamic leading-edge cells carved from the impacting SBV.
    pub dynamic_cells_carved: u32,
    /// Number of neighbour brick clusters released by `BrickGraph` stress/connectivity.
    pub detached_clusters: u32,
}

/// Material crush threshold `(min_impulse_kg_cells_s, min_closing_speed_cells_s)` for built static
/// materials struck by a high-momentum Dynamic SBV. Natural terrain, asphalt, water, and foliage
/// return `None` so falling slabs settle on streets instead of digging holes into the ground.
#[inline]
pub fn domino_crush_threshold(mat: u8) -> Option<(f32, f32)> {
    match mat {
        GLASS => Some((2_500.0, 16.0)),
        PLASTER | ROOFING => Some((7_500.0, 22.0)),
        WOOD | LAMP => Some((9_000.0, 24.0)),
        BRICK => Some((11_000.0, 26.0)),
        CONCRETE => Some((16_000.0, 30.0)),
        STEEL => Some((55_000.0, 48.0)),
        0 | EARTH | ROCK | GRASS | SAND | WATER | ASPHALT | LEAVES => None,
        _ => None,
    }
}

/// Exact slab ray-vs-AABB intersection for `p(t) = p0 + disp * t`, `t in [0.0, 1.0]`.
/// Returns `Some((t_enter, normal))` when the segment intersects `[b_min, b_max]`.
#[inline]
pub(super) fn swept_aabb_hit(p0: V, disp: V, b_min: V, b_max: V) -> Option<(f32, V)> {
    let mut t_min = 0.0f32;
    let mut t_max = 1.0f32;
    let mut hit_axis = 0usize;
    let mut hit_sign = -1.0f32;
    for a in 0..3 {
        if disp[a].abs() < 1e-6 {
            if p0[a] < b_min[a] || p0[a] > b_max[a] {
                return None;
            }
        } else {
            let inv = 1.0 / disp[a];
            let mut t0 = (b_min[a] - p0[a]) * inv;
            let mut t1 = (b_max[a] - p0[a]) * inv;
            let sign = if disp[a] > 0.0 { -1.0 } else { 1.0 };
            if t0 > t1 {
                core::mem::swap(&mut t0, &mut t1);
            }
            if t0 > t_min {
                t_min = t0;
                hit_axis = a;
                hit_sign = sign;
            }
            t_max = t_max.min(t1);
            if t_min > t_max {
                return None;
            }
        }
    }
    if t_min <= 1.0 && t_max >= 0.0 {
        let mut n = [0.0f32; 3];
        n[hit_axis] = hit_sign;
        Some((t_min.clamp(0.0, 1.0), n))
    } else {
        None
    }
}

impl Bodies {
    /// Registers a tagged breakaway prop/trap support leg `[lo, hi)` (in 10 cm world cells).
    /// When a high-speed rolling vehicle (`>= 100 cells/s`, e.g. `120–150 mph`) sweeps through it,
    /// the leg shears cleanly without tunneling and caps the vehicle's shear impulse to a tuned
    /// `shear_dip` (`0.05..=0.12`, 5–12% tactile speed dip) while triggering `trigger_region` (if valid)
    /// or overhead brick-level structural release.
    pub fn register_breakaway_support(
        &mut self,
        lo: [i32; 3],
        hi: [i32; 3],
        shear_dip: f32,
        trigger_region: RegionHandle,
    ) -> u32 {
        if (0..3).any(|a| hi[a] <= lo[a]) {
            return 0;
        }
        let span_x = hi[0].saturating_sub(lo[0]);
        let span_y = hi[1].saturating_sub(lo[1]);
        let span_z = hi[2].saturating_sub(lo[2]);
        let volume = i64::from(span_x) * i64::from(span_y) * i64::from(span_z);
        if volume <= 0 || volume > 16_384 {
            return 0;
        }
        let dip = if shear_dip.is_finite() && shear_dip > 0.0 {
            shear_dip.clamp(BREAKAWAY_MIN_DIP, BREAKAWAY_MAX_DIP)
        } else {
            BREAKAWAY_DEFAULT_DIP
        };
        let id = self.next_breakaway_id;
        self.next_breakaway_id = self.next_breakaway_id.wrapping_add(1).max(1);
        self.breakaway_supports.push(BreakawaySupport {
            id,
            lo,
            hi,
            shear_dip: dip,
            trigger_region,
            intact: true,
        });
        id
    }

    /// Returns the registered breakaway supports (for tests/inspection).
    #[inline]
    pub fn breakaway_supports(&self) -> &[BreakawaySupport] {
        &self.breakaway_supports
    }

    /// Returns recent domino crush intents emitted during dynamic-vs-static impacts (#1778).
    #[inline]
    pub fn domino_crush_intents(&self) -> &[DominoCrushIntent] {
        &self.domino_crushes
    }

    /// Clears drained domino crush telemetry records.
    pub fn clear_domino_crush_intents(&mut self) {
        self.domino_crushes.clear();
    }

    /// Pre-solver swept pass for rolling vehicles against tagged breakaway support legs (#1778).
    /// Runs before `gather_step_contacts` so sheared support legs are carved out before discrete
    /// contacts can halt or wreck the vehicle, and uses continuous swept AABB-vs-AABB slab tests so
    /// 120–150 mph cars (`4.5–5.6 cells/step`) can never tunnel a `20–40 cm` (`2–4 cell`) leg.
    pub(super) fn step_breakaway_supports(&mut self, h: f32) {
        if self.breakaway_supports.is_empty() || !self.breakaway_supports.iter().any(|s| s.intact) {
            return;
        }
        let origin = self.origin;
        // Collect (vehicle_idx, support_idx, toi, hit_normal) deterministically.
        let mut hits: Vec<(usize, usize, f32, V)> = Vec::new();
        for (vi, b) in self.list.iter().enumerate() {
            if b.asleep || !b.live.as_ref().is_some_and(|l| l.rides() && !l.ghost) {
                continue;
            }
            let horiz_speed = crate::math::fast_hypot(b.vel[0], b.vel[2]);
            if horiz_speed < BREAKAWAY_MIN_SPEED {
                continue;
            }
            let disp = [b.vel[0] * h, (b.vel[1] - G * h) * h, b.vel[2] * h];
            let veh_aabb = b.aabb();
            let veh_center = [
                0.5 * (veh_aabb.min[0] + veh_aabb.max[0]),
                0.5 * (veh_aabb.min[1] + veh_aabb.max[1]),
                0.5 * (veh_aabb.min[2] + veh_aabb.max[2]),
            ];
            let veh_half = [
                (0.5 * (veh_aabb.max[0] - veh_aabb.min[0])).max(1.0),
                (0.5 * (veh_aabb.max[1] - veh_aabb.min[1])).max(1.0),
                (0.5 * (veh_aabb.max[2] - veh_aabb.min[2])).max(1.0),
            ];
            for (si, sup) in self.breakaway_supports.iter().enumerate() {
                if !sup.intact {
                    continue;
                }
                let s_min = origin.corner(sup.lo);
                let s_max = origin.corner(sup.hi);
                // Minkowski-expanded support box for exact continuous swept AABB intersection.
                let exp_min = [s_min[0] - veh_half[0], s_min[1] - veh_half[1], s_min[2] - veh_half[2]];
                let exp_max = [s_max[0] + veh_half[0], s_max[1] + veh_half[1], s_max[2] + veh_half[2]];
                if let Some((toi, nrm)) = swept_aabb_hit(veh_center, disp, exp_min, exp_max) {
                    hits.push((vi, si, toi, nrm));
                }
            }
        }
        if hits.is_empty() {
            return;
        }
        // Sort by (toi, vehicle_idx, support_idx) for strict determinism.
        hits.sort_unstable_by(|a, b| {
            a.2.total_cmp(&b.2)
                .then_with(|| a.0.cmp(&b.0))
                .then_with(|| a.1.cmp(&b.1))
        });

        let mut detached_regions: Vec<(RegionHandle, V, V)> = Vec::new();
        let mut structural_boxes: Vec<([i32; 3], [usize; 3], V)> = Vec::new();

        for (vi, si, toi, _nrm) in hits {
            if !self.breakaway_supports[si].intact {
                continue;
            }
            let sup = self.breakaway_supports[si];
            // Verify at least one solid cell still stands inside the tagged support box.
            let mut clear_runs: Vec<Run> = Vec::new();
            let mut sample_kind: Kind = 0;
            let mut cleared_count = 0u32;
            for y in sup.lo[1]..sup.hi[1] {
                for z in sup.lo[2]..sup.hi[2] {
                    let mut open: Option<Run> = None;
                    for x in sup.lo[0]..sup.hi[0] {
                        let k = self.ground.kind(x, y, z);
                        if k != 0 {
                            if sample_kind == 0 {
                                sample_kind = k;
                            }
                            cleared_count += 1;
                            match &mut open {
                                Some(r) if r.x1 == x => r.x1 = x + 1,
                                _ => {
                                    if let Some(r) = open.take() {
                                        clear_runs.push(r);
                                    }
                                    open = Some(Run { x0: x, x1: x + 1, y, z, kind: 0 });
                                }
                            }
                        } else if let Some(r) = open.take() {
                            clear_runs.push(r);
                        }
                    }
                    if let Some(r) = open {
                        clear_runs.push(r);
                    }
                }
            }
            self.breakaway_supports[si].intact = false;
            if cleared_count == 0 {
                continue;
            }
            // Carve the sheared support leg out of static Ground before discrete contacts run.
            self.change(clear_runs);
            let sup_mid_w = [
                0.5 * (sup.lo[0] + sup.hi[0]) as f32,
                0.5 * (sup.lo[1] + sup.hi[1]) as f32,
                0.5 * (sup.lo[2] + sup.hi[2]) as f32,
            ];
            let sup_mid_local = origin.heard(sup_mid_w);
            self.record(
                DUST,
                &[
                    sup_mid_w[0].to_bits(),
                    sup_mid_w[1].to_bits(),
                    sup_mid_w[2].to_bits(),
                    sample_kind as u32,
                    cleared_count.min(256),
                ],
            );

            // Apply the capped shear impulse (`5–12%` tactile speed dip) to the vehicle.
            let b = &mut self.list[vi];
            let speed_before = crate::math::fast_hypot(b.vel[0], b.vel[2]);
            if speed_before > 1e-3 && b.inv_mass > 0.0 {
                let dir = [b.vel[0] / speed_before, 0.0, b.vel[2] / speed_before];
                let dip = sup.shear_dip.clamp(BREAKAWAY_MIN_DIP, BREAKAWAY_MAX_DIP);
                let dv = speed_before * dip;
                let mass = 1.0 / b.inv_mass;
                let j_cap = mass * dv;
                // Reduce forward velocity by exactly `dip` along the travel direction.
                b.vel[0] -= dir[0] * dv;
                b.vel[2] -= dir[2] * dv;
                // Subtle bounded yaw feedback for off-center bumper hits (never spins out the car).
                let hit_pos = add(b.pos, scale(b.vel, toi * h));
                let arm_x = sup_mid_local[0] - hit_pos[0];
                let arm_z = sup_mid_local[2] - hit_pos[2];
                let cross_y = arm_z * dir[0] - arm_x * dir[2];
                let dyaw = (cross_y * 0.012 * dip).clamp(-0.12, 0.12);
                b.spin[1] += dyaw;
                // Record a tactile strike at `dv` (not full `speed_before`) so audio/sparks fire without wrecking.
                let car_id = b.id;
                let impact_at = sup_mid_local;
                self.struck.push(living::Struck {
                    a: car_id,
                    b: 0,
                    at: impact_at,
                    speed: dv,
                    push: j_cap,
                    kinds: [crate::kinds::kind(STEEL, crate::kinds::OWN), sample_kind],
                    flags: 1,
                });

                let topple_dir = [dir[0], 0.0, dir[2]];
                if sup.trigger_region.is_valid() {
                    let topple_vel = [topple_dir[0] * 12.0, -4.0, topple_dir[2] * 12.0];
                    let topple_spin = [-topple_dir[2] * 0.8, 0.0, topple_dir[0] * 0.8];
                    detached_regions.push((sup.trigger_region, topple_vel, topple_spin));
                } else {
                    // Check if built structure sits above the sheared support leg and release via BrickGraph.
                    let has_above = (sup.lo[0]..sup.hi[0]).any(|x| {
                        (sup.lo[2]..sup.hi[2]).any(|z| self.ground.solid(x, sup.hi[1], z))
                    });
                    if has_above {
                        let low = [
                            (sup.lo[0] - 8) & !3,
                            (sup.lo[1] - 4) & !3,
                            (sup.lo[2] - 8) & !3,
                        ];
                        let dims = [6, 10, 6];
                        structural_boxes.push((low, dims, topple_dir));
                    }
                }
            }
        }

        // Execute triggered O(1) RegionHandle detaches and overhead structural releases.
        for (handle, vel, spin) in detached_regions {
            if self.detach_region(handle, vel, spin).is_none() {
                let _ = self.queue_region_detach(handle, vel, spin);
            }
        }
        for (low, dims, dir) in structural_boxes {
            let (_detached, spawned) = self.release_brick_structure(low, dims, true);
            for sid in spawned {
                if let Some(sb) = self.list.iter_mut().find(|b| b.id == sid) {
                    sb.vel[0] += dir[0] * 8.0;
                    sb.vel[2] += dir[2] * 8.0;
                    sb.spin[0] += -dir[2] * 0.6;
                    sb.spin[2] += dir[0] * 0.6;
                    sb.rouse();
                }
            }
        }
    }

    /// Evaluates high-momentum Dynamic SBV impacts against static built geometry (#1778).
    /// When an impact exceeds the struck material's crush threshold:
    ///   1. Carves a batched pocket in the struck static bricks (`self.ground`).
    ///   2. Carves the impacting Dynamic SBV's leading edge (`carve::carve_sphere_with`), preserving
    ///      exact mass/CoM/inertia and linear/angular momentum while dissipating crush energy.
    ///   3. Feeds the struck neighbour directly into `release_brick_structure` (`BrickGraph` 6-face
    ///      connectivity + load-bearing stress propagation) so Tower A collapses Tower B as a domino.
    pub(super) fn process_domino_crushes(&mut self, h: f32) {
        // Tick down per-body domino crush cooldowns.
        for b in &mut self.list {
            if b.domino_cooldown > 0.0 {
                b.domino_cooldown = (b.domino_cooldown - h).max(0.0);
            }
        }

        // Aggregate world-contact impulses per active Dynamic SBV body, keeping ONLY contacts against
        // crushable built materials (never mixing asphalt/terrain floor contacts into building impacts)
        // and tracking the full contact footprint (`min_pos..max_pos`) so broadside impacts carve
        // across the struck span.
        struct DominoCandidate {
            body_idx: usize,
            body_id: u32,
            total_push: f32,
            max_closing: f32,
            weighted_pos: V,
            weighted_nrm: V,
            min_pos: V,
            max_pos: V,
            best_touch_push: f32,
            best_cell: [i32; 3],
            best_kind: Kind,
        }
        let origin = self.origin;
        let mut candidates: Vec<DominoCandidate> = Vec::new();

        for t in &self.touches {
            if t.b != NONE || t.pushed <= 0.0 || t.closing >= -12.0 {
                continue;
            }
            let b = &self.list[t.a];
            if !b.is_sbv_tracked() || b.asleep || b.count < 32 || b.domino_cooldown > 0.0 || b.inv_mass <= 0.0 {
                continue;
            }
            let contact_p = add(b.pos, t.ra);
            // Probe just behind the struck static surface along `-t.n` so floor/asphalt contacts
            // are excluded before aggregating into the building impact candidate.
            let mut hit_cell = origin.cell(sub(contact_p, scale(t.n, 0.55)));
            let mut hit_k = self.ground.kind_no_alloc(hit_cell[0], hit_cell[1], hit_cell[2]);
            if hit_k == 0 || rubble(hit_k) || domino_crush_threshold(material(hit_k)).is_none() {
                hit_k = 0;
                for probe in [1.1f32, 1.8] {
                    let c = origin.cell(sub(contact_p, scale(t.n, probe)));
                    let k = self.ground.kind_no_alloc(c[0], c[1], c[2]);
                    if k != 0 && !rubble(k) && domino_crush_threshold(material(k)).is_some() {
                        hit_cell = c;
                        hit_k = k;
                        break;
                    }
                }
            }
            if hit_k == 0 {
                continue;
            }
            let close = -t.closing;
            if let Some(c) = candidates.iter_mut().find(|c| c.body_idx == t.a) {
                c.total_push += t.pushed;
                c.max_closing = c.max_closing.max(close);
                c.weighted_pos = add(c.weighted_pos, scale(contact_p, t.pushed));
                c.weighted_nrm = add(c.weighted_nrm, scale(t.n, t.pushed));
                for a in 0..3 {
                    c.min_pos[a] = c.min_pos[a].min(contact_p[a]);
                    c.max_pos[a] = c.max_pos[a].max(contact_p[a]);
                }
                if t.pushed > c.best_touch_push {
                    c.best_touch_push = t.pushed;
                    c.best_cell = hit_cell;
                    c.best_kind = hit_k;
                }
            } else {
                candidates.push(DominoCandidate {
                    body_idx: t.a,
                    body_id: b.id,
                    total_push: t.pushed,
                    max_closing: close,
                    weighted_pos: scale(contact_p, t.pushed),
                    weighted_nrm: scale(t.n, t.pushed),
                    min_pos: contact_p,
                    max_pos: contact_p,
                    best_touch_push: t.pushed,
                    best_cell: hit_cell,
                    best_kind: hit_k,
                });
            }
        }
        if candidates.is_empty() {
            return;
        }
        // Highest impulse first, tie-broken deterministically by body_id.
        candidates.sort_unstable_by(|a, b| {
            b.total_push
                .total_cmp(&a.total_push)
                .then_with(|| a.body_id.cmp(&b.body_id))
        });

        let mut executed = 0usize;

        for cand in candidates {
            if executed >= MAX_DOMINO_CRUSHES_PER_STEP {
                break;
            }
            let Some(bi) = self.list.iter().position(|b| b.id == cand.body_id) else {
                continue;
            };
            let inv_w = if cand.total_push > 1e-6 { 1.0 / cand.total_push } else { continue };
            let impact_pos = scale(cand.weighted_pos, inv_w);
            let impact_nrm = unit(cand.weighted_nrm);

            // Prefer the centroid-probed crushable cell, falling back to the highest-impulse contact cell.
            let mut struck_cell = origin.cell(sub(impact_pos, scale(impact_nrm, 0.55)));
            let mut hit_kind = self.ground.kind(struck_cell[0], struck_cell[1], struck_cell[2]);
            if hit_kind == 0 || rubble(hit_kind) || domino_crush_threshold(material(hit_kind)).is_none() {
                struck_cell = cand.best_cell;
                hit_kind = self.ground.kind(struck_cell[0], struck_cell[1], struck_cell[2]);
                if hit_kind == 0 {
                    hit_kind = cand.best_kind;
                }
            }
            if hit_kind == 0 || rubble(hit_kind) {
                continue;
            }
            let struck_mat = material(hit_kind);
            let Some((min_impulse, min_speed)) = domino_crush_threshold(struck_mat) else {
                continue;
            };
            let body_mass = 1.0 / self.list[bi].inv_mass;
            let impact_momentum = body_mass * cand.max_closing;
            let effective_push = cand.total_push.max(impact_momentum * 0.45);
            if cand.max_closing < min_speed || effective_push < min_impulse {
                continue;
            }

            // Compute material-scaled static & dynamic leading-edge carve radii (cells).
            let energy_scale = effective_push / min_impulse;
            let r_static = (2.0 + crate::math::fast_cbrt_pos(energy_scale) * 1.65).clamp(2.5, 7.0);
            let r_dyn = (r_static * 0.60).clamp(1.6, 4.0);

            // 1. Batched carve on struck static bricks (`self.ground`), spanning the contact footprint
            //    expanded by `r_static` and respecting `kinds::gives`.
            let fp_min = origin.cell(sub(cand.min_pos, scale(impact_nrm, 0.55)));
            let fp_max = origin.cell(sub(cand.max_pos, scale(impact_nrm, 0.55)));
            let foot_lo = [
                fp_min[0].min(struck_cell[0]).max(struck_cell[0].saturating_sub(12)),
                fp_min[1].min(struck_cell[1]).max(struck_cell[1].saturating_sub(12)),
                fp_min[2].min(struck_cell[2]).max(struck_cell[2].saturating_sub(12)),
            ];
            let foot_hi = [
                fp_max[0].max(struck_cell[0]).min(struck_cell[0].saturating_add(12)),
                fp_max[1].max(struck_cell[1]).min(struck_cell[1].saturating_add(12)),
                fp_max[2].max(struck_cell[2]).min(struck_cell[2].saturating_add(12)),
            ];
            let static_cells_carved = self.carve_static_domino_pocket(foot_lo, foot_hi, r_static);
            if static_cells_carved == 0 {
                continue;
            }

            // 2. Carve the impacting Dynamic SBV's leading edge via `carve::carve_sphere_with`
            //    (preserves single-owner mass/CoM/inertia and exact linear/angular momentum).
            let mut dynamic_cells_carved = 0u32;
            let mut split_bodies: Vec<Body> = Vec::new();
            let mut body_destroyed = false;
            let impacting_speed_before = dot(self.list[bi].vel, self.list[bi].vel).sqrt();
            let impact_dir_into_target = scale(impact_nrm, -1.0);
            {
                let mut next_id = self.next;
                let b = &mut self.list[bi];
                b.domino_cooldown = DOMINO_BODY_COOLDOWN_S;
                // Only carve leading edge if the body is large enough to remain a coherent structural slab
                // (or let carve_sphere_with handle splitting/destruction cleanly).
                if b.count >= WHOLE * 2 {
                    let report = carve::carve_sphere_with(
                        b,
                        impact_pos,
                        r_dyn,
                        carve::CarveOptions::MATERIAL_AWARE,
                        &mut next_id,
                    );
                    if report.removed > 0 {
                        dynamic_cells_carved = report.removed as u32;
                        // Invalidate cached static pool_root because the body's brick geometry changed.
                        b.sbv_pool_root = 0;
                        body_destroyed = report.destroyed || b.count < WHOLE;
                        split_bodies = report.split_bodies;
                    }
                }
                // Inelastic crush work dissipation along impact normal (strictly non-energy-adding).
                let vn = dot(b.vel, impact_nrm);
                if vn < 0.0 {
                    b.vel = sub(b.vel, scale(impact_nrm, vn * 0.25));
                }
                self.next = next_id;
            }

            if body_destroyed {
                let gone = self.take_out(bi, false);
                self.detach_removed_body(gone.id);
                let words = origin.placed(&gone);
                self.record(GONE, &words);
            } else if dynamic_cells_carved > 0 {
                let updated_body_id = self.list[bi].id;
                self.born_by_id(updated_body_id);
                self.broadphase_stale = true;
            }
            for mut piece in split_bodies {
                if piece.count < WHOLE {
                    let p_w = origin.words(piece.pos);
                    self.record(DUST, &[p_w[0], p_w[1], p_w[2], piece.stuff as u32, (piece.count as u32).min(32)]);
                    continue;
                }
                if self.active_sbv_count < self.active_sbv_limit {
                    piece.sbv_dynamic = true;
                    piece.sbv_pool_root = 0;
                    piece.domino_cooldown = DOMINO_BODY_COOLDOWN_S;
                    self.push_sbv_body(piece);
                } else {
                    let p_w = origin.words(piece.pos);
                    self.record(DUST, &[p_w[0], p_w[1], p_w[2], piece.stuff as u32, (piece.count as u32).min(64)]);
                }
            }

            // Emit impact dust burst at the crushed contact zone.
            let dust_w = [struck_cell[0] as f32 + 0.5, struck_cell[1] as f32 + 0.5, struck_cell[2] as f32 + 0.5];
            self.record(
                DUST,
                &[
                    dust_w[0].to_bits(),
                    dust_w[1].to_bits(),
                    dust_w[2].to_bits(),
                    hit_kind as u32,
                    (static_cells_carved + dynamic_cells_carved).min(256),
                ],
            );

            // 3. Feed directly into the struck neighbour's brick-level connectivity & load-bearing stress pass.
            let (low_cell, brick_dims) = self.domino_neighbour_brick_box(struck_cell, impact_dir_into_target);
            let (detached_count, spawned_ids) = self.release_brick_structure(low_cell, brick_dims, true);

            // Transfer a bounded share of horizontal topple momentum from the impacting slab to newly
            // detached Tower B clusters so cascading domino collapses tip cleanly in the impact direction.
            if !spawned_ids.is_empty() {
                let horiz = [impact_dir_into_target[0], 0.0, impact_dir_into_target[2]];
                let h_len = crate::math::fast_hypot(horiz[0], horiz[2]);
                let push_dir = if h_len > 1e-4 { [horiz[0] / h_len, 0.0, horiz[2] / h_len] } else { [1.0, 0.0, 0.0] };
                // Cap transferred speed strictly by the impacting slab's pre-impact speed (no free energy).
                let tip_speed = (cand.max_closing * 0.22).min(impacting_speed_before * 0.45).clamp(4.0, 28.0);
                let tip_spin_axis = [push_dir[2], 0.0, -push_dir[0]];
                let mut total_momentum_given = [0.0f32; 3];
                for &sid in &spawned_ids {
                    if let Some(sb) = self.list.iter_mut().find(|b| b.id == sid) {
                        let dv = scale(push_dir, tip_speed);
                        sb.vel = add(sb.vel, dv);
                        let height_est = (sb.size[1] as f32).max(4.0);
                        let omega = (tip_speed / height_est).clamp(0.25, 1.8);
                        sb.spin = add(sb.spin, scale(tip_spin_axis, omega));
                        sb.domino_cooldown = DOMINO_BODY_COOLDOWN_S * 0.5;
                        sb.rouse();
                        if sb.inv_mass > 0.0 {
                            total_momentum_given = add(total_momentum_given, scale(dv, 1.0 / sb.inv_mass));
                        }
                    }
                }
                // Apply equal-and-opposite reaction recoil to the surviving impacting slab (clamped so it never reverses past bounce).
                if let Some(imp) = self.list.iter_mut().find(|b| b.id == cand.body_id) {
                    if imp.inv_mass > 0.0 {
                        let recoil = scale(total_momentum_given, imp.inv_mass);
                        let max_recoil = impacting_speed_before * 0.55;
                        let r_len = dot(recoil, recoil).sqrt();
                        let clamped = if r_len > max_recoil && r_len > 1e-5 {
                            scale(recoil, max_recoil / r_len)
                        } else {
                            recoil
                        };
                        imp.vel = sub(imp.vel, clamped);
                    }
                }
            }

            if self.domino_crushes.len() < MAX_DOMINO_TELEMETRY {
                self.domino_crushes.push(DominoCrushIntent {
                    body_id: cand.body_id,
                    impact_cell: struck_cell,
                    impact_normal: impact_nrm,
                    struck_material: struck_mat,
                    static_radius: r_static,
                    dynamic_radius: r_dyn,
                    static_cells_carved,
                    dynamic_cells_carved,
                    detached_clusters: detached_count as u32,
                });
            }
            executed += 1;
        }
    }

    /// Re-emits a `BORN` record for an already-live body after an in-place leading-edge carve.
    fn born_by_id(&mut self, id: u32) {
        if let Some(idx) = self.list.iter().position(|b| b.id == id) {
            // Copy minimal fields needed or call `self.born` via index borrow workaround:
            // `Bodies::born(&mut self, b: &Body)` only borrows `self.origin` and `self.out`.
            let b_ref = &self.list[idx];
            let faces = support::faces_of(&b_ref.cells, b_ref.size);
            let mut words = Vec::with_capacity(14 + faces.len());
            words.push(b_ref.id);
            words.extend(b_ref.born.iter().map(|&c| c as u32));
            words.extend(b_ref.size.iter().map(|&s| s as u32));
            words.extend(b_ref.com.iter().map(|&c| c.to_bits()));
            words.push(b_ref.count as u32);
            words.push(b_ref.skin_parent);
            words.push(0);
            words.extend(faces);
            self.record(BORN, &words);
        }
    }

    /// Carves a material-aware crush pocket around the contact footprint `[foot_lo, foot_hi]` in
    /// `self.ground`, emitting one batched `Edit::Runs` via `self.change`. Never carves natural terrain/asphalt.
    fn carve_static_domino_pocket(&mut self, foot_lo: [i32; 3], foot_hi: [i32; 3], radius: f32) -> u32 {
        let max_r = (radius * (44.0 / 16.0)).ceil().clamp(2.0, 12.0) as i32;
        let x0 = foot_lo[0].saturating_sub(max_r);
        let x1 = foot_hi[0].saturating_add(max_r);
        let y0 = foot_lo[1].saturating_sub(max_r);
        let y1 = foot_hi[1].saturating_add(max_r);
        let z0 = foot_lo[2].saturating_sub(max_r);
        let z1 = foot_hi[2].saturating_add(max_r);
        let mut carved: Vec<[i32; 3]> = Vec::new();
        for y in y0..=y1 {
            let dy = if y < foot_lo[1] {
                foot_lo[1] - y
            } else if y > foot_hi[1] {
                y - foot_hi[1]
            } else {
                0
            };
            for z in z0..=z1 {
                let dz = if z < foot_lo[2] {
                    foot_lo[2] - z
                } else if z > foot_hi[2] {
                    z - foot_hi[2]
                } else {
                    0
                };
                for x in x0..=x1 {
                    let k = self.ground.kind(x, y, z);
                    if k == 0 || rubble(k) {
                        continue;
                    }
                    let mat = material(k);
                    if domino_crush_threshold(mat).is_none() {
                        continue;
                    }
                    let dx = if x < foot_lo[0] {
                        foot_lo[0] - x
                    } else if x > foot_hi[0] {
                        x - foot_hi[0]
                    } else {
                        0
                    };
                    let eff_r = radius * (gives(mat) as f32 * (1.0 / 16.0)).clamp(0.45, 2.2);
                    let d2 = (dx * dx + dy * dy + dz * dz) as f32;
                    if d2 <= eff_r * eff_r {
                        carved.push([x, y, z]);
                        if carved.len() >= MAX_DOMINO_STATIC_CELLS {
                            break;
                        }
                    }
                }
                if carved.len() >= MAX_DOMINO_STATIC_CELLS {
                    break;
                }
            }
            if carved.len() >= MAX_DOMINO_STATIC_CELLS {
                break;
            }
        }
        if carved.is_empty() {
            return 0;
        }
        let count = carved.len() as u32;
        carved.sort_unstable_by_key(|c| (c[1], c[2], c[0]));
        let mut runs: Vec<Run> = Vec::new();
        for c in carved {
            match runs.last_mut() {
                Some(r) if r.y == c[1] && r.z == c[2] && r.x1 == c[0] => r.x1 += 1,
                _ => runs.push(Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 }),
            }
        }
        self.change(runs);
        count
    }

    /// Computes a `4³`-brick-aligned bounding box around the struck static neighbour structure
    /// (extending into the neighbour along `into_dir` and upward to the top of the struck building,
    /// bounded to `<= 4096` bricks so `BrickGraph::evaluate()` stays fast and deterministic).
    fn domino_neighbour_brick_box(&mut self, struck: [i32; 3], into_dir: V) -> ([i32; 3], [usize; 3]) {
        // Probe upward from struck cell (offset slightly into the target structure) to find building top.
        let probe_x = struck[0].saturating_add((into_dir[0] * 4.0).round() as i32);
        let probe_z = struck[2].saturating_add((into_dir[2] * 4.0).round() as i32);
        let mut top_y = struck[1].saturating_add(16);
        let mut y = struck[1];
        let max_scan_y = struck[1].saturating_add(112);
        let mut air_streak = 0u32;
        while y <= max_scan_y {
            let has_solid = (-4..=4).step_by(2).any(|dx| {
                (-4..=4).step_by(2).any(|dz| {
                    let k = self.ground.kind(probe_x.saturating_add(dx), y, probe_z.saturating_add(dz));
                    k != 0 && domino_crush_threshold(material(k)).is_some()
                })
            });
            if has_solid {
                top_y = y.saturating_add(8);
                air_streak = 0;
            } else {
                air_streak += 1;
                if air_streak >= 4 {
                    break;
                }
            }
            y = y.saturating_add(4);
        }
        // Scan downward to find the base floor of the struck neighbour (within 48 cells below impact).
        let mut bot_y = struck[1].saturating_sub(8);
        let min_scan_y = struck[1].saturating_sub(48);
        let mut yy = struck[1];
        while yy >= min_scan_y {
            let k = self.ground.kind(probe_x, yy, probe_z);
            if k != 0 && domino_crush_threshold(material(k)).is_none() {
                bot_y = yy;
                break;
            }
            bot_y = yy;
            yy = yy.saturating_sub(4);
        }

        let shift_x = (into_dir[0] * 12.0).round() as i32;
        let shift_z = (into_dir[2] * 12.0).round() as i32;
        let cx = struck[0].saturating_add(shift_x);
        let cz = struck[2].saturating_add(shift_z);

        let low_x = (cx.min(struck[0]).saturating_sub(16)) & !3;
        let high_x = (cx.max(struck[0]).saturating_add(20) + 3) & !3;
        let low_z = (cz.min(struck[2]).saturating_sub(16)) & !3;
        let high_z = (cz.max(struck[2]).saturating_add(20) + 3) & !3;
        let low_y = (bot_y.saturating_sub(4)) & !3;
        let high_y = (top_y.saturating_add(4) + 3) & !3;

        let bx = (((high_x - low_x) / 4).clamp(4, 14)) as usize;
        let bz = (((high_z - low_z) / 4).clamp(4, 14)) as usize;
        let max_by = (4096 / (bx * bz)).clamp(4, 24);
        let by = (((high_y - low_y) / 4).clamp(4, max_by as i32)) as usize;
        ([low_x, low_y, low_z], [bx, by, bz])
    }
}
