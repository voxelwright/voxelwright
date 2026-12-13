//! Top-level melee simulation arena (`MeleeWorld`) and 240 Hz sub-stepped CCD loop.

use crate::tree::Kind;
use super::math::*;
use super::weapon::*;
use super::types::*;
use super::sweep::*;
use super::resolve::*;

// ── Melee Simulation World ───────────────────────────────────────────────────

/// Top-level simulation arena coordinating weapons, 240 Hz swept CCD, stab bindings,
/// cooling plasma glows, and combat events.
pub struct MeleeWorld {
    pub weapons: Vec<WeaponBody>,
    pub cooling_glow: CoolingGlowMap,
    pub events: Vec<MeleeEvent>,
    pub config: MeleeConfig,
    substep_counter: u32,
    /// Short per-`(weapon_id, target_id)` cooldown preventing duplicate slice emissions in one swing.
    slice_cooldowns: Vec<((u32, u32), f32)>,
    scratch: MeleeScratch,
}

impl Default for MeleeWorld {
    fn default() -> Self {
        Self::new()
    }
}

impl MeleeWorld {
    pub fn new() -> Self {
        Self::with_config(MeleeConfig::default())
    }

    pub fn with_config(config: MeleeConfig) -> Self {
        Self {
            weapons: Vec::new(),
            cooling_glow: CoolingGlowMap::new(),
            events: Vec::new(),
            config,
            substep_counter: 0,
            slice_cooldowns: Vec::new(),
            scratch: MeleeScratch::new(),
        }
    }

    /// Adds a weapon to the world and returns its index.
    pub fn add_weapon(&mut self, weapon: WeaponBody) -> usize {
        self.weapons.push(weapon);
        self.weapons.len() - 1
    }

    /// Looks up a weapon by its stable `id`.
    #[inline]
    pub fn weapon(&self, id: u32) -> Option<&WeaponBody> {
        self.weapons.iter().find(|w| w.id == id)
    }

    /// Looks up a mutable weapon by its stable `id`.
    #[inline]
    pub fn weapon_mut(&mut self, id: u32) -> Option<&mut WeaponBody> {
        self.weapons.iter_mut().find(|w| w.id == id)
    }

    /// Advances the combat simulation by `dt` seconds.
    ///
    /// At the standard `TICK_DT` (`1/120 s`), this executes `config.substeps_per_tick` (`2`)
    /// substeps at `240 Hz` (`dt_sub = 1/240 s`). Clears `self.events` before stepping and
    /// returns all events generated during this tick.
    pub fn step<F>(
        &mut self,
        dt: f32,
        targets: &mut [MeleeTarget],
        mut kind_at: F,
    ) -> &[MeleeEvent]
    where
        F: FnMut([i32; 3]) -> Kind,
    {
        self.events.clear();
        if dt <= 0.0 {
            return &self.events;
        }
        let target_substeps = ((dt / SUBSTEP_DT).round() as usize)
            .max(self.config.substeps_per_tick.max(1));
        let dt_sub = dt / target_substeps as f32;
        for _ in 0..target_substeps {
            self.step_substep(dt_sub, targets, &mut kind_at);
        }
        &self.events
    }

    /// Runs a single 240 Hz substep, appending events to `self.events`.
    pub fn step_substep<F>(
        &mut self,
        dt_sub: f32,
        targets: &mut [MeleeTarget],
        kind_at: &mut F,
    ) where
        F: FnMut([i32; 3]) -> Kind,
    {
        self.substep_counter = self.substep_counter.wrapping_add(1);

        // Decay slice deduplication cooldowns.
        self.slice_cooldowns.retain_mut(|(_, t)| {
            *t -= dt_sub;
            *t > 0.0
        });

        // 1. Save previous poses, advance lightsaber extension, drive hand springs & stab sliders,
        //    and build swept capsule + compact AABB cache in a single cache-hot pass.
        let gravity = self.config.gravity;
        self.scratch.swept_aabbs.clear();
        self.scratch.swept_caps.clear();
        for w in &mut self.weapons {
            w.prev_pos = w.pos;
            w.prev_rot = w.rot;
            w.arm_recoil = HandRecoil::default();
            w.last_plasma_drag = [0.0; 3];
            if w.bind_cooldown > 0.0 {
                w.bind_cooldown = (w.bind_cooldown - dt_sub).max(0.0);
            }
            if w.spec.kind == WeaponKind::Lightsaber {
                let target_ext = if w.ignited { 1.0 } else { 0.0 };
                let delta = BLADE_EXTEND_RATE * dt_sub;
                if w.blade_extension < target_ext {
                    w.blade_extension = (w.blade_extension + delta).min(target_ext);
                } else if w.blade_extension > target_ext {
                    w.blade_extension = (w.blade_extension - delta).max(target_ext);
                }
            }

            let tip_local = w.active_tip_local();
            let (p0_p, p1_p, r) = w.capsule_at(w.prev_pos, w.prev_rot, tip_local);

            if gravity != [0.0; 3] && w.spec.inv_mass > 0.0 {
                w.vel = add(w.vel, scale(gravity, dt_sub));
            }
            if let Some(hand_target) = w.hand_target {
                let params = w.hand_params;
                drive_hand_spring(w, &hand_target, &params, dt_sub);
            }

            if w.stab_bind.is_some() {
                if let Some(evt) = solve_stab_bind(w, targets, dt_sub) {
                    self.events.push(evt);
                }
            } else {
                w.pos = add(w.pos, scale(w.vel, dt_sub));
                w.rot = q_integrate(w.rot, w.spin, dt_sub);
            }

            let (p0_c, p1_c, _) = w.capsule_at(w.pos, w.rot, tip_local);
            let (lo, hi) = quad_swept_aabb(p0_p, p1_p, p0_c, p1_c, r);
            let emit_frac = w.emitter_fraction(tip_local);
            self.scratch.swept_aabbs.push((lo, hi));
            self.scratch
                .swept_caps
                .push((p0_p, p1_p, p0_c, p1_c, r, emit_frac));
        }

        // 2. Advance dynamic targets and cache swept AABBs.
        self.scratch.target_prev.clear();
        self.scratch.target_aabbs.clear();
        for t in targets.iter_mut() {
            let prev = t.pos;
            self.scratch.target_prev.push(prev);
            if t.mass > 0.0 {
                t.pos = add(t.pos, scale(t.vel, dt_sub));
            }
            self.scratch.target_aabbs.push(t.swept_aabb(prev, t.pos));
        }

        // 4. CCD Phase 1: Weapon-vs-Weapon (Steel-on-Steel Parrying & Lightsaber Plasma Clashes).
        let n_weapons = self.weapons.len();
        for i in 0..n_weapons {
            let (a_lo, a_hi) = self.scratch.swept_aabbs[i];
            for j in (i + 1)..n_weapons {
                let (b_lo, b_hi) = self.scratch.swept_aabbs[j];
                if !aabb_overlap(a_lo, a_hi, b_lo, b_hi) {
                    continue;
                }
                if let (Some(wa), Some(wb)) = (self.weapons[i].wielder_id, self.weapons[j].wielder_id)
                    && wa == wb
                {
                    continue;
                }
                let (a0_p, a1_p, a0_c, a1_c, r_a, ef_a) = self.scratch.swept_caps[i];
                let (b0_p, b1_p, b0_c, b1_c, r_b, ef_b) = self.scratch.swept_caps[j];
                let Some(hit) = swept_capsule_capsule_toi(
                    a0_p, a1_p, a0_c, a1_c, r_a, b0_p, b1_p, b0_c, b1_c, r_b,
                ) else {
                    continue;
                };

                let (left, right) = self.weapons.split_at_mut(j);
                let wa = &mut left[i];
                let wb = &mut right[0];
                let plasma_a = wa.is_plasma_active() && hit.s_a >= ef_a * 0.9;
                let plasma_b = wb.is_plasma_active() && hit.s_b >= ef_b * 0.9;

                if plasma_a && plasma_b {
                    if let Some(evt) =
                        resolve_plasma_clash(wa, wb, &hit, dt_sub, self.substep_counter)
                    {
                        self.events.push(evt);
                    }
                } else if wa.spec.is_metallic_parry() || wb.spec.is_metallic_parry() {
                    if let Some(evt) = resolve_weapon_parry(wa, wb, &hit, dt_sub) {
                        self.events.push(evt);
                    }
                } else {
                    resolve_blunt_weapon_pair(wa, wb, &hit, dt_sub);
                }
            }
        }

        // 5. CCD Phase 2: Weapon-vs-Dynamic `MeleeTarget`.
        for i in 0..n_weapons {
            if self.weapons[i].stab_bind.is_some() {
                continue;
            }
            let (a_lo, a_hi) = self.scratch.swept_aabbs[i];
            for k in 0..targets.len() {
                let (t_lo, t_hi) = self.scratch.target_aabbs[k];
                if !aabb_overlap(a_lo, a_hi, t_lo, t_hi) {
                    continue;
                }
                let (a0_p, a1_p, a0_c, a1_c, r_a, ef_a) = self.scratch.swept_caps[i];
                let prev_t_pos = self.scratch.target_prev[k];
                let curr_t_pos = targets[k].pos;
                let hit = match targets[k].kind {
                    TargetKind::Capsule | TargetKind::Ragdoll => {
                        let (b0_p, b1_p) = targets[k].capsule_endpoints_at(prev_t_pos);
                        let (b0_c, b1_c) = targets[k].capsule_endpoints_at(curr_t_pos);
                        swept_capsule_capsule_toi(
                            a0_p,
                            a1_p,
                            a0_c,
                            a1_c,
                            r_a,
                            b0_p,
                            b1_p,
                            b0_c,
                            b1_c,
                            targets[k].radius,
                        )
                    }
                    TargetKind::Aabb => swept_capsule_aabb_toi(
                        a0_p,
                        a1_p,
                        a0_c,
                        a1_c,
                        r_a,
                        prev_t_pos,
                        curr_t_pos,
                        targets[k].aabb_half_extents(),
                    ),
                };
                if let Some(hit) = hit {
                    let w_id = self.weapons[i].id;
                    let t_id = targets[k].id;
                    let can_slice = !self.slice_cooldowns.iter().any(|&(p, _)| p == (w_id, t_id));
                    let drag_scale = self.config.plasma_drag_scale;
                    let (emitted_slice, evts) = resolve_weapon_vs_target(
                        &mut self.weapons[i],
                        &mut targets[k],
                        &hit,
                        ef_a,
                        dt_sub,
                        drag_scale,
                        can_slice,
                    );
                    if emitted_slice {
                        self.slice_cooldowns.push(((w_id, t_id), 0.06));
                    }
                    for e in evts.into_iter().flatten() {
                        self.events.push(e);
                    }
                    if self.weapons[i].stab_bind.is_some() {
                        break;
                    }
                }
            }
        }

        // 6. CCD Phase 3: Weapon-vs-Voxel World (`kind_at`).
        let drag_scale = self.config.plasma_drag_scale;
        for i in 0..n_weapons {
            if self.weapons[i].stab_bind.is_some() {
                continue;
            }
            let (a0_p, a1_p, a0_c, a1_c, r_a, ef_a) = self.scratch.swept_caps[i];
            if self.weapons[i].is_plasma_active() {
                // Sweep only the active plasma emitter -> tip segment (already interpolated along capsule).
                let e0_p = lerp3(a0_p, a1_p, ef_a);
                let e0_c = lerp3(a0_c, a1_c, ef_a);
                resolve_lightsaber_voxels(
                    &mut self.weapons[i],
                    e0_p,
                    a1_p,
                    e0_c,
                    a1_c,
                    r_a,
                    dt_sub,
                    drag_scale,
                    &mut self.scratch,
                    &mut self.cooling_glow,
                    &mut self.events,
                    kind_at,
                );
            } else {
                resolve_solid_weapon_voxels(
                    &mut self.weapons[i],
                    a0_p,
                    a1_p,
                    a0_c,
                    a1_c,
                    r_a,
                    &mut self.scratch,
                    &mut self.events,
                    kind_at,
                );
            }
        }

        // 7. Cool incandescent lightsaber cut glow cells.
        self.cooling_glow
            .tick_with_duration(dt_sub, self.config.cooling_duration);
    }
}

