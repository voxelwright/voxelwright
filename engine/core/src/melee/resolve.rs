//! Contact resolution: stab binding, weapon parries, plasma clashes, dynamic targets, and voxel carving.

use crate::hash::hash3;
use crate::kinds::{STEEL, breaks_at, burns, material};
use crate::tree::Kind;
use super::math::*;
use super::weapon::*;
use super::types::*;
use super::sweep::*;

// ── 1-DOF Prismatic Slider Binding (`StabBind`) ──────────────────────────────

pub(super) fn solve_stab_bind(
    weapon: &mut WeaponBody,
    targets: &mut [MeleeTarget],
    dt_sub: f32,
) -> Option<MeleeEvent> {
    let mut bind = weapon.stab_bind?;
    let mut target_vel = [0.0f32; 3];
    let mut target_idx = None;
    if let Some(tid) = bind.target_id
        && let Some(idx) = targets.iter().position(|t| t.id == tid)
    {
        target_vel = targets[idx].vel;
        if targets[idx].mass > 0.0 {
            bind.entry_pos = add(bind.entry_pos, scale(target_vel, dt_sub));
        }
        target_idx = Some(idx);
    }

    // Lock weapon orientation in the cut channel and report blocked rotational twist as arm recoil.
    let blocked_spin = weapon.spin;
    weapon.rot = bind.locked_rot;
    weapon.spin = [0.0; 3];
    if len_sq(blocked_spin) > 1e-8 && dt_sub > 0.0 {
        let blocked_tau = [
            -blocked_spin[0] * weapon.spec.inertia_local[0] / dt_sub,
            -blocked_spin[1] * weapon.spec.inertia_local[1] / dt_sub,
            -blocked_spin[2] * weapon.spec.inertia_local[2] / dt_sub,
        ];
        weapon.arm_recoil.torque = add(weapon.arm_recoil.torque, quat_turn(weapon.rot, blocked_tau));
    }

    // Decompose relative velocity into axial (along slider) and lateral (locked by material).
    let v_rel = sub(weapon.vel, target_vel);
    let mut v_axial = dot(v_rel, bind.axis);
    let v_lat = sub(v_rel, scale(bind.axis, v_axial));

    // Cancel lateral velocity completely (material slot locks sideways motion).
    if len_sq(v_lat) > 1e-10 {
        let j_lat = scale(v_lat, -weapon.spec.mass);
        weapon.arm_recoil.shock_impulse = add(weapon.arm_recoil.shock_impulse, j_lat);
        if dt_sub > 0.0 {
            weapon.arm_recoil.force = add(weapon.arm_recoil.force, scale(j_lat, dt_sub.recip()));
        }
        if let Some(idx) = target_idx {
            let inv_mt = targets[idx].inv_mass();
            if inv_mt > 0.0 {
                targets[idx].vel = add(targets[idx].vel, scale(j_lat, -inv_mt));
            }
        }
    }

    // Apply Coulomb + viscous sliding friction opposing axial motion.
    let dv_fric = bind.friction * weapon.spec.inv_mass * dt_sub;
    if v_axial.abs() <= dv_fric {
        v_axial = 0.0;
    } else {
        v_axial -= v_axial.signum() * dv_fric;
        // Mild viscous channel grip damping for smooth pull-out.
        let visc = 1.0 + 12.0 * weapon.spec.inv_mass * dt_sub;
        v_axial /= visc;
    }

    bind.depth += v_axial * dt_sub;
    if bind.depth > bind.max_depth {
        bind.depth = bind.max_depth;
        if v_axial > 0.0 {
            v_axial = 0.0;
        }
    }

    let tip_offset = quat_turn(bind.locked_rot, weapon.active_tip_local());

    if bind.depth <= 0.0 {
        // Clean release just outside the entry surface, preserving backward extraction velocity.
        weapon.pos = sub(sub(bind.entry_pos, scale(bind.axis, 0.05)), tip_offset);
        weapon.vel = add(target_vel, scale(bind.axis, v_axial.min(0.0)));
        weapon.stab_bind = None;
        weapon.bind_cooldown = 0.08;
        return Some(MeleeEvent::StabReleased {
            weapon_id: weapon.id,
            target_id: bind.target_id,
        });
    }

    weapon.pos = sub(add(bind.entry_pos, scale(bind.axis, bind.depth)), tip_offset);
    weapon.vel = add(target_vel, scale(bind.axis, v_axial));
    weapon.stab_bind = Some(bind);
    None
}

// ── Contact Resolvers ────────────────────────────────────────────────────────

/// Rewinds a weapon pair to their continuous time-of-impact pose `hit.t` so fast colliding
/// blades (or blades continuously pushed together from `t = 0`) never step through each other
/// before contact resolution. Skips rewinding when already separating from `t = 0`.
#[inline]
pub(super) fn rewind_pair_to_toi(
    wa: &mut WeaponBody,
    wb: &mut WeaponBody,
    hit_t: f32,
    approaching: bool,
) -> f32 {
    if hit_t < 1.0 && (hit_t > 0.0 || approaching) {
        wa.pos = lerp3(wa.prev_pos, wa.pos, hit_t);
        wa.rot = q_nlerp(wa.prev_rot, wa.rot, hit_t);
        wb.pos = lerp3(wb.prev_pos, wb.pos, hit_t);
        wb.rot = q_nlerp(wb.prev_rot, wb.rot, hit_t);
        1.0 - hit_t
    } else {
        0.0
    }
}

/// Steel-on-steel blade or shield parry clash with reciprocal 6-DOF impulses and recoil.
#[inline]
pub(super) fn resolve_weapon_parry(
    wa: &mut WeaponBody,
    wb: &mut WeaponBody,
    hit: &SweepHit,
    dt_sub: f32,
) -> Option<MeleeEvent> {
    let n = hit.normal; // points from B toward A
    let v_rel_pre = sub(wa.point_velocity(hit.pos), wb.point_velocity(hit.pos));
    let approaching = dot(v_rel_pre, n) < 0.0 || dot(sub(wa.vel, wb.vel), n) < 0.0;
    let rem_frac = rewind_pair_to_toi(wa, wb, hit.t, approaching);
    let v_a = wa.point_velocity(hit.pos);
    let v_b = wb.point_velocity(hit.pos);
    let v_rel = sub(v_a, v_b);
    let v_n = dot(v_rel, n);

    // Positional separation proportional to inverse masses.
    let pen = hit.penetration.max(if rem_frac > 0.0 { 0.01 } else { 0.0 });
    if pen > 1e-4 {
        let sum_inv = wa.spec.inv_mass + wb.spec.inv_mass;
        if sum_inv > 1e-8 {
            let corr = pen * 0.95 / sum_inv;
            wa.pos = add(wa.pos, scale(n, corr * wa.spec.inv_mass));
            wb.pos = sub(wb.pos, scale(n, corr * wb.spec.inv_mass));
        }
    }

    if v_n >= 0.0 {
        return None;
    }

    let ma = q_to_mat3(wa.rot);
    let mb = q_to_mat3(wb.rot);
    let inv_eff = wa.inv_mass_along_mat(&ma, hit.pos, n) + wb.inv_mass_along_mat(&mb, hit.pos, n);
    if inv_eff <= 1e-8 {
        return None;
    }

    // Shields absorb more energy (higher parry stability) and deflect sharply.
    let e = 0.5 * (wa.spec.restitution + wb.spec.restitution);
    let j_n = -(1.0 + e) * v_n / inv_eff;

    // Steel-on-steel Coulomb sliding friction.
    let v_tan = sub(v_rel, scale(n, v_n));
    let v_tan_mag = len(v_tan);
    let j_vec = if v_tan_mag > 1e-4 {
        let t_dir = scale(v_tan, v_tan_mag.recip());
        let inv_eff_t =
            wa.inv_mass_along_mat(&ma, hit.pos, t_dir) + wb.inv_mass_along_mat(&mb, hit.pos, t_dir);
        let j_t = (v_tan_mag / inv_eff_t.max(1e-6)).min(0.28 * j_n);
        sub(scale(n, j_n), scale(t_dir, j_t))
    } else {
        scale(n, j_n)
    };

    // Stability scaling: higher parry_stability dampens recoil impulse on shields.
    let scale_a = (wb.spec.parry_stability / wa.spec.parry_stability).clamp(0.55, 1.35);
    let scale_b = (wa.spec.parry_stability / wb.spec.parry_stability).clamp(0.55, 1.35);
    wa.apply_impulse_at_mat(&ma, scale(j_vec, scale_a), hit.pos);
    wb.apply_impulse_at_mat(&mb, scale(j_vec, -scale_b), hit.pos);

    // Advance remaining substep fraction with post-clash deflected velocities.
    if rem_frac > 0.0 {
        let dt_rem = rem_frac * dt_sub;
        wa.pos = add(wa.pos, scale(wa.vel, dt_rem));
        wa.rot = q_integrate(wa.rot, wa.spin, dt_rem);
        wb.pos = add(wb.pos, scale(wb.vel, dt_rem));
        wb.rot = q_integrate(wb.rot, wb.spin, dt_rem);
    }

    let sparks = ((j_n * 0.12 + v_tan_mag * 0.18) as u32).clamp(2, 32);
    Some(MeleeEvent::ParryClash {
        pos: hit.pos,
        normal: n,
        impulse: j_n,
        spark_count: sparks,
    })
}

/// Opposing plasma lightsabers locking via high-friction magnetic repulsion + micro-jitter.
#[inline]
pub(super) fn resolve_plasma_clash(
    wa: &mut WeaponBody,
    wb: &mut WeaponBody,
    hit: &SweepHit,
    dt_sub: f32,
    substep_counter: u32,
) -> Option<MeleeEvent> {
    let n = hit.normal;
    let v_rel_pre = sub(wa.point_velocity(hit.pos), wb.point_velocity(hit.pos));
    let approaching = dot(v_rel_pre, n) < 0.0 || dot(sub(wa.vel, wb.vel), n) < 0.0;
    let rem_frac = rewind_pair_to_toi(wa, wb, hit.t, approaching);
    let v_a = wa.point_velocity(hit.pos);
    let v_b = wb.point_velocity(hit.pos);
    let v_rel = sub(v_a, v_b);
    let v_n = dot(v_rel, n);

    // Magnetic containment separation prevents plasma blades passing through one another.
    let sum_inv = wa.spec.inv_mass + wb.spec.inv_mass;
    let pen = hit.penetration.max(if rem_frac > 0.0 { 0.02 } else { 0.0 });
    if pen > 1e-4 && sum_inv > 1e-8 {
        let corr = pen * 1.05 / sum_inv;
        wa.pos = add(wa.pos, scale(n, corr * wa.spec.inv_mass));
        wb.pos = sub(wb.pos, scale(n, corr * wb.spec.inv_mass));
    }

    let ma = q_to_mat3(wa.rot);
    let mb = q_to_mat3(wb.rot);
    let inv_eff = wa.inv_mass_along_mat(&ma, hit.pos, n) + wb.inv_mass_along_mat(&mb, hit.pos, n);
    if inv_eff <= 1e-8 {
        return None;
    }

    // Low restitution + strong magnetic containment repulsion along normal.
    let magnetic_push = (pen * 68.0).min(36.0);
    let j_n = if v_n < 0.0 {
        (-(1.0 + 0.14) * v_n + magnetic_push) / inv_eff
    } else {
        magnetic_push / inv_eff
    };

    // High-friction plasma lock (mu = 1.65) strongly resists sliding past the opposing blade.
    let v_tan = sub(v_rel, scale(n, v_n));
    let v_tan_mag = len(v_tan);
    let j_fric = if v_tan_mag > 1e-4 {
        let t_dir = scale(v_tan, v_tan_mag.recip());
        let inv_eff_t =
            wa.inv_mass_along_mat(&ma, hit.pos, t_dir) + wb.inv_mass_along_mat(&mb, hit.pos, t_dir);
        let max_f = 1.65 * j_n.max(12.0 * dt_sub / inv_eff);
        let j_t = (v_tan_mag / inv_eff_t.max(1e-6)).min(max_f);
        scale(t_dir, -j_t)
    } else {
        [0.0; 3]
    };

    // Deterministic high-frequency tangential magnetic micro-jitter unpacked from a single hash
    // (projected orthogonal to `n` so sparks crackle along the lock without pulling blades through).
    let h = hash3(wa.id as i32, wb.id as i32, substep_counter as i32, 0x5A8E_C1A5);
    let unpack = |shift: u32| (((h >> shift) & 0x3FF) as f32 / 511.5) - 1.0;
    let raw_j = [unpack(0), unpack(10), unpack(20)];
    let tan_j = sub(raw_j, scale(n, dot(raw_j, n)));
    let jitter_dir = unit_or(tan_j, [0.0, 1.0, 0.0]);
    let intensity = ((j_n * 0.012) + (v_tan_mag * 0.008) + (pen * 0.65)).clamp(0.12, 2.0);
    let j_jitter = scale(jitter_dir, intensity * 0.75);

    let total_j = add(add(scale(n, j_n), j_fric), j_jitter);
    // When two plasma blades meet nearly parallel along a shared line contact, distribute the
    // normal magnetic containment impulse across the blade span (preventing single-point
    // off-center pitching that would invert the hilts into an X-crossing).
    let axis_a = mat3_mul(&ma, wa.spec.blade_axis);
    let axis_b = mat3_mul(&mb, wb.spec.blade_axis);
    let parallel_lock = dot(axis_a, axis_b).abs() > 0.85;
    if parallel_lock {
        let r_a = sub(hit.pos, wa.pos);
        let r_b = sub(hit.pos, wb.pos);
        let apply_point_a = add(wa.pos, scale(r_a, 0.25));
        let apply_point_b = add(wb.pos, scale(r_b, 0.25));
        wa.apply_impulse_at_mat(&ma, total_j, apply_point_a);
        wb.apply_impulse_at_mat(&mb, scale(total_j, -1.0), apply_point_b);
        // Line contact also damps pitching spin along cross(axis, n).
        let pitch_axis = unit_or(cross(axis_a, n), [0.0, 0.0, 1.0]);
        let sp_a = dot(wa.spin, pitch_axis);
        let sp_b = dot(wb.spin, pitch_axis);
        wa.spin = sub(wa.spin, scale(pitch_axis, sp_a * 0.65));
        wb.spin = sub(wb.spin, scale(pitch_axis, sp_b * 0.65));
    } else {
        wa.apply_impulse_at_mat(&ma, total_j, hit.pos);
        wb.apply_impulse_at_mat(&mb, scale(total_j, -1.0), hit.pos);
    }

    // Magnetic blade-lock arrests linear CoM closing along the lock normal so opposing
    // hand springs cannot shear hilts through the containment boundary.
    let v_cm_n = dot(sub(wa.vel, wb.vel), n);
    if v_cm_n < 0.0 && sum_inv > 1e-8 {
        let j_cm = (-v_cm_n * 1.02) / sum_inv;
        wa.vel = add(wa.vel, scale(n, j_cm * wa.spec.inv_mass));
        wb.vel = sub(wb.vel, scale(n, j_cm * wb.spec.inv_mass));
    }

    if rem_frac > 0.0 {
        let dt_rem = rem_frac * dt_sub;
        wa.pos = add(wa.pos, scale(wa.vel, dt_rem));
        wa.rot = q_integrate(wa.rot, wa.spin, dt_rem);
        wb.pos = add(wb.pos, scale(wb.vel, dt_rem));
        wb.rot = q_integrate(wb.rot, wb.spin, dt_rem);
    }

    let hum_pitch_shift = (0.06 + 0.24 * intensity.min(1.5) + 0.002 * v_tan_mag).min(0.55);
    Some(MeleeEvent::PlasmaClash {
        pos: hit.pos,
        intensity,
        hum_pitch_shift,
    })
}

/// Non-metallic weapon-vs-weapon collision (e.g. fist vs fist).
pub(super) fn resolve_blunt_weapon_pair(
    wa: &mut WeaponBody,
    wb: &mut WeaponBody,
    hit: &SweepHit,
    dt_sub: f32,
) {
    let n = hit.normal;
    let v_rel_pre = sub(wa.point_velocity(hit.pos), wb.point_velocity(hit.pos));
    let approaching = dot(v_rel_pre, n) < 0.0 || dot(sub(wa.vel, wb.vel), n) < 0.0;
    let rem_frac = rewind_pair_to_toi(wa, wb, hit.t, approaching);
    let v_rel = sub(wa.point_velocity(hit.pos), wb.point_velocity(hit.pos));
    let v_n = dot(v_rel, n);
    if v_n >= 0.0 {
        return;
    }
    let inv_eff = wa.inv_mass_along(hit.pos, n) + wb.inv_mass_along(hit.pos, n);
    if inv_eff <= 1e-8 {
        return;
    }
    let e = 0.5 * (wa.spec.restitution + wb.spec.restitution);
    let j_n = -(1.0 + e) * v_n / inv_eff;
    let j = scale(n, j_n);
    wa.apply_impulse_at(j, hit.pos);
    wb.apply_impulse_at(scale(j, -1.0), hit.pos);
    if rem_frac > 0.0 {
        let dt_rem = rem_frac * dt_sub;
        wa.pos = add(wa.pos, scale(wa.vel, dt_rem));
        wb.pos = add(wb.pos, scale(wb.vel, dt_rem));
    }
}

/// Resolves contact between an unbound weapon and a dynamic `MeleeTarget`.
/// Returns `(emitted_slice, [optional event 1, optional event 2])`.
#[allow(clippy::too_many_arguments)]
pub(super) fn resolve_weapon_vs_target(
    weapon: &mut WeaponBody,
    target: &mut MeleeTarget,
    hit: &SweepHit,
    emitter_frac: f32,
    dt_sub: f32,
    plasma_drag_scale: f32,
    can_slice: bool,
) -> (bool, [Option<MeleeEvent>; 2]) {
    let n = hit.normal; // points from target toward weapon
    let v_w = weapon.point_velocity(hit.pos);
    let v_rel = sub(v_w, target.vel);
    let v_speed = len(v_rel);
    let v_n = dot(v_rel, n);
    let v_in = (-v_n).max(0.0);

    // Case 1: Active Lightsaber plasma blade cutting through a dynamic target.
    if weapon.is_plasma_active() && hit.s_a >= emitter_frac * 0.9 {
        let hardness = breaks_at(target.material);
        let c_drag = hardness * PLASMA_DRAG_PER_HARDNESS * weapon.spec.viscous_drag_scale * plasma_drag_scale * 2.5;
        let decay = (1.0 + c_drag * weapon.spec.inv_mass * dt_sub).recip();
        let vel_old = weapon.vel;
        weapon.vel = add(target.vel, scale(sub(weapon.vel, target.vel), decay));
        let drag_f = scale(sub(weapon.vel, vel_old), weapon.spec.mass / dt_sub.max(1e-6));
        weapon.last_plasma_drag = add(weapon.last_plasma_drag, drag_f);
        weapon.arm_recoil.force = sub(weapon.arm_recoil.force, drag_f);

        // Mild forward impulse transferred into dynamic target.
        let t_inv_m = target.inv_mass();
        if t_inv_m > 0.0 {
            target.vel = sub(target.vel, scale(drag_f, t_inv_m * dt_sub * 0.35));
        }

        if can_slice {
            let (_, w_blade, w_flat) = weapon.world_axes();
            let plane_normal = unit_or(cross(w_blade, v_rel), w_flat);
            let cut_energy = (0.5 * weapon.spec.mass * v_speed * v_speed + 600.0) * weapon.spec.sharpness;
            return (
                true,
                [
                    Some(MeleeEvent::SliceCut {
                        target_id: Some(target.id),
                        plane_point: hit.pos,
                        plane_normal,
                        cut_energy,
                        is_plasma: true,
                    }),
                    None,
                ],
            );
        }
        return (false, [None, None]);
    }

    // Case 2: Edged weapon against target.
    if weapon.active_class() == WeaponClass::Edged {
        // 2a. Steel target triggers steel-on-steel parry clash.
        if target.material == STEEL {
            let inv_eff = weapon.inv_mass_along(hit.pos, n) + target.inv_mass();
            if v_in > 0.0 && inv_eff > 1e-8 {
                let j_n = (1.0 + weapon.spec.restitution) * v_in / inv_eff;
                let j = scale(n, j_n);
                weapon.apply_impulse_at(j, hit.pos);
                if target.inv_mass() > 0.0 {
                    target.vel = sub(target.vel, scale(j, target.inv_mass()));
                }
                let sparks = ((j_n * 0.10) as u32).clamp(2, 28);
                return (
                    false,
                    [
                        Some(MeleeEvent::ParryClash {
                            pos: hit.pos,
                            normal: n,
                            impulse: j_n,
                            spark_count: sparks,
                        }),
                        None,
                    ],
                );
            }
            return (false, [None, None]);
        }

        let (_, w_blade, w_flat) = weapon.world_axes();

        // 2b. Penetration / Stabbing & 1-DOF Prismatic Binding.
        if weapon.bind_cooldown <= 0.0
            && weapon.spec.pierce_factor > 0.0
            && hit.s_a >= 0.40
            && is_penetrable(target.material, target.kind)
            && v_speed > 1e-3
        {
            let align = dot(scale(v_rel, v_speed.recip()), w_blade);
            if align > STAB_ALIGNMENT_THRESHOLD
                && v_speed * weapon.spec.pierce_factor >= stab_speed_threshold(target.material, target.kind)
            {
                let friction = stab_friction(target.material, target.kind);
                let v_ax = dot(v_rel, w_blade).max(0.0);
                let ke = 0.5 * weapon.spec.mass * v_ax * v_ax;
                let depth = (ke / friction.max(1.0)).clamp(0.4, weapon.spec.max_bind_depth * 0.7);
                let bind = StabBind {
                    target_id: Some(target.id),
                    entry_pos: hit.pos,
                    axis: w_blade,
                    depth,
                    max_depth: weapon.spec.max_bind_depth,
                    friction,
                    locked_rot: weapon.rot,
                    material: target.material,
                };
                // Transfer initial thrust momentum into dynamic target.
                let t_inv_m = target.inv_mass();
                if t_inv_m > 0.0 {
                    let j_stab = weapon.spec.mass * v_ax * 0.45;
                    target.vel = add(target.vel, scale(w_blade, j_stab * t_inv_m));
                }
                let tip_offset = quat_turn(weapon.rot, weapon.active_tip_local());
                weapon.pos = sub(add(bind.entry_pos, scale(bind.axis, bind.depth)), tip_offset);
                weapon.vel = add(target.vel, scale(bind.axis, v_ax * 0.25));
                weapon.spin = [0.0; 3];
                weapon.stab_bind = Some(bind);
                return (
                    false,
                    [
                        Some(MeleeEvent::StabEntered {
                            weapon_id: weapon.id,
                            target_id: Some(target.id),
                            entry_pos: bind.entry_pos,
                            axis: bind.axis,
                            depth: bind.depth,
                        }),
                        None,
                    ],
                );
            }
        }

        // 2c. Edged Sever / Slice: decompose v_rel into (v_chop, v_draw, v_slap).
        let ev = weapon.decompose_velocity(v_rel);
        let v_chop_eff = if weapon.spec.double_edged {
            ev.v_chop.abs()
        } else {
            ev.v_chop.max(0.0)
        };
        let v_draw_eff = ev.v_draw.abs();
        let v_slap_eff = ev.v_slap.abs();
        let v_cut = v_chop_eff + 0.5 * v_draw_eff;

        if can_slice
            && v_chop_eff > v_slap_eff * 0.75
            && v_chop_eff > 1.0
            && v_cut * weapon.spec.sharpness >= slice_speed_threshold(target.material, target.kind)
        {
            let cut_energy = 0.5 * weapon.spec.mass * v_cut * v_cut * weapon.spec.sharpness;
            // Apply partial cutting resistance (follows through instead of full rigid bounce).
            let inv_eff = weapon.inv_mass_along(hit.pos, n) + target.inv_mass();
            if v_in > 0.0 && inv_eff > 1e-8 {
                let j_res = (0.30 * v_in) / inv_eff;
                let j = scale(n, j_res);
                weapon.apply_impulse_at(j, hit.pos);
                if target.inv_mass() > 0.0 {
                    target.vel = sub(target.vel, scale(j, target.inv_mass()));
                }
            }
            return (
                true,
                [
                    Some(MeleeEvent::SliceCut {
                        target_id: Some(target.id),
                        plane_point: hit.pos,
                        plane_normal: w_flat,
                        cut_energy,
                        is_plasma: false,
                    }),
                    None,
                ],
            );
        }
    }

    // Case 3: Fist / Blunt / Shield / flat slap / non-severing edged hit -> rigid impulse + shock.
    if hit.penetration > 1e-4 {
        let sum_inv = weapon.spec.inv_mass + target.inv_mass();
        if sum_inv > 1e-8 {
            let corr = hit.penetration * 0.8 / sum_inv;
            weapon.pos = add(weapon.pos, scale(n, corr * weapon.spec.inv_mass));
            if target.inv_mass() > 0.0 {
                target.pos = sub(target.pos, scale(n, corr * target.inv_mass()));
            }
        }
    }

    if v_in <= 0.0 {
        return (false, [None, None]);
    }
    let inv_eff = weapon.inv_mass_along(hit.pos, n) + target.inv_mass();
    if inv_eff <= 1e-8 {
        return (false, [None, None]);
    }
    let j_n = (1.0 + weapon.spec.restitution) * v_in / inv_eff;
    let j = scale(n, j_n);
    weapon.apply_impulse_at(j, hit.pos);
    if target.inv_mass() > 0.0 {
        target.vel = sub(target.vel, scale(j, target.inv_mass()));
    }
    let shock_scale = if weapon.spec.kind == WeaponKind::Sledgehammer {
        1.45
    } else {
        1.0
    };
    (
        false,
        [
            Some(MeleeEvent::BluntImpact {
                weapon_id: weapon.id,
                target_id: Some(target.id),
                pos: hit.pos,
                normal: n,
                impulse: j_n,
                shock_impulse: j_n * shock_scale,
            }),
            None,
        ],
    )
}

/// Resolves continuous plasma kerf carving, viscous material-hardness drag, incandescent glow,
/// and flammable neighbor ignition for an active lightsaber sweeping through voxels.
#[inline]
#[allow(clippy::too_many_arguments)]
pub(super) fn resolve_lightsaber_voxels<F>(
    weapon: &mut WeaponBody,
    e0_p: V,
    e1_p: V,
    e0_c: V,
    e1_c: V,
    radius: f32,
    dt_sub: f32,
    plasma_drag_scale: f32,
    scratch: &mut MeleeScratch,
    cooling_glow: &mut CoolingGlowMap,
    events: &mut Vec<MeleeEvent>,
    kind_at: &mut F,
) where
    F: FnMut([i32; 3]) -> Kind,
{
    scratch.carved_cells.clear();
    scratch.heat_cells.clear();
    scratch.ignite_cells.clear();

    for_each_swept_solid_voxel(
        &mut scratch.visited,
        e0_p,
        e1_p,
        e0_c,
        e1_c,
        radius,
        true,
        kind_at,
        |cell, k, _t| {
            scratch.carved_cells.push((cell, k));
        },
    );

    if scratch.carved_cells.is_empty() {
        return;
    }

    // Cells of the world, summed in an `f64` (#321): in San Francisco an `f32` sum of them loses cells.
    let mut sum_hardness = 0.0f32;
    let mut sum = [0.0f64; 3];
    for &(cell, k) in &scratch.carved_cells {
        let mat = material(k);
        sum_hardness += breaks_at(mat);
        (0..3).for_each(|a| sum[a] += cell[a] as f64 + 0.5);
    }
    let n = scratch.carved_cells.len() as f64;
    let centroid = sum.map(|v| (v / n) as f32);

    // Implicit viscous damping drag proportional to material hardness (`kinds::breaks_at`):
    // Wood/plaster cut smoothly; thick steel produces strong drag requiring sustained push.
    let v_at_cut = weapon.point_velocity(centroid);
    let c_lin = sum_hardness
        * PLASMA_DRAG_PER_HARDNESS
        * weapon.spec.viscous_drag_scale
        * plasma_drag_scale;

    let decay_lin = (1.0 + c_lin * weapon.spec.inv_mass * dt_sub).recip();
    let vel_before = weapon.vel;
    weapon.vel = scale(weapon.vel, decay_lin);
    let drag_force = scale(sub(weapon.vel, vel_before), weapon.spec.mass / dt_sub.max(1e-6));

    // Also damp rotational swing around the cut lever arm `r = centroid - weapon.pos`.
    let r = sub(centroid, weapon.pos);
    let r2 = len_sq(r);
    if r2 > 1e-4 {
        let spin_before = weapon.spin;
        let spin_local = quat_back(weapon.rot, weapon.spin);
        let mut new_spin_local = [0.0f32; 3];
        for axis in 0..3 {
            let decay_rot =
                (1.0 + c_lin * r2 * 0.35 * weapon.spec.inv_inertia_local[axis] * dt_sub).recip();
            new_spin_local[axis] = spin_local[axis] * decay_rot;
        }
        weapon.spin = quat_turn(weapon.rot, new_spin_local);
        let d_spin_local = quat_back(weapon.rot, sub(weapon.spin, spin_before));
        let drag_tau_local = [
            d_spin_local[0] * weapon.spec.inertia_local[0] / dt_sub.max(1e-6),
            d_spin_local[1] * weapon.spec.inertia_local[1] / dt_sub.max(1e-6),
            d_spin_local[2] * weapon.spec.inertia_local[2] / dt_sub.max(1e-6),
        ];
        weapon.arm_recoil.torque = sub(
            weapon.arm_recoil.torque,
            quat_turn(weapon.rot, drag_tau_local),
        );
    }

    weapon.last_plasma_drag = add(weapon.last_plasma_drag, drag_force);
    weapon.arm_recoil.force = sub(weapon.arm_recoil.force, drag_force);

    // Identify glowing exposed kerf-rim faces & flammable 6-neighbors.
    const DIRS: [([i32; 3], u8); 6] = [
        ([1, 0, 0], 1 << 1),  // neighbor at +X exposes its -X face
        ([-1, 0, 0], 1 << 0), // neighbor at -X exposes its +X face
        ([0, 1, 0], 1 << 3),  // neighbor at +Y exposes its -Y face
        ([0, -1, 0], 1 << 2), // neighbor at -Y exposes its +Y face
        ([0, 0, 1], 1 << 5),  // neighbor at +Z exposes its -Z face
        ([0, 0, -1], 1 << 4), // neighbor at -Z exposes its +Z face
    ];

    for i in 0..scratch.carved_cells.len() {
        let cell = scratch.carved_cells[i].0;
        let mut had_solid_neighbor = false;
        for &(dir, face_bit) in &DIRS {
            let nb = [cell[0] + dir[0], cell[1] + dir[1], cell[2] + dir[2]];
            if scratch.carved_cells.iter().any(|&(c, _)| c == nb) {
                continue;
            }
            let nb_k = kind_at(nb);
            if nb_k == 0 {
                continue;
            }
            had_solid_neighbor = true;
            if let Some(existing) = scratch.heat_cells.iter_mut().find(|(c, _)| *c == nb) {
                existing.1 |= face_bit;
            } else {
                scratch.heat_cells.push((nb, face_bit));
            }
            if burns(material(nb_k)).0 > 0 && !scratch.ignite_cells.contains(&nb) {
                scratch.ignite_cells.push(nb);
            }
        }
        if !had_solid_neighbor && !scratch.heat_cells.iter().any(|&(c, _)| c == cell) {
            scratch.heat_cells.push((cell, 0b11_1111));
        }
    }

    let plasma_color = weapon.plasma_color;
    let mut heat_list = Vec::with_capacity(scratch.heat_cells.len());
    for &(hc, face_mask) in &scratch.heat_cells {
        cooling_glow.heat_cell(hc, face_mask, plasma_color);
        heat_list.push(hc);
    }

    let (_, w_blade, w_flat) = weapon.world_axes();
    let sweep_mid_vel = sub(lerp3(e0_c, e1_c, 0.5), lerp3(e0_p, e1_p, 0.5));
    let plane_normal = unit_or(
        cross(w_blade, if len_sq(v_at_cut) > 1e-4 { v_at_cut } else { sweep_mid_vel }),
        w_flat,
    );
    let cut_speed = len(v_at_cut);
    let cut_energy =
        (sum_hardness * 0.5 + 0.5 * weapon.spec.mass * cut_speed * cut_speed) * weapon.spec.sharpness;
    let carved_out: Vec<[i32; 3]> = scratch.carved_cells.iter().map(|&(c, _)| c).collect();

    events.push(MeleeEvent::PlasmaKerf {
        cells: carved_out,
        cut_plane: CutPlane {
            point: centroid,
            normal: plane_normal,
        },
        cut_energy,
        heat_cells: heat_list,
    });

    for &ic in &scratch.ignite_cells {
        events.push(MeleeEvent::IgniteCell { cell: ic });
    }
}

/// Resolves swept voxel collisions for blunt, edged, shield, and retracted weapons.
#[inline]
#[allow(clippy::too_many_arguments)]
pub(super) fn resolve_solid_weapon_voxels<F>(
    weapon: &mut WeaponBody,
    a0_p: V,
    a1_p: V,
    a0_c: V,
    a1_c: V,
    radius: f32,
    scratch: &mut MeleeScratch,
    events: &mut Vec<MeleeEvent>,
    kind_at: &mut F,
) where
    F: FnMut([i32; 3]) -> Kind,
{
    let mut earliest: Option<(SweepHit, [i32; 3], Kind)> = None;

    for_each_swept_solid_voxel(
        &mut scratch.visited,
        a0_p,
        a1_p,
        a0_c,
        a1_c,
        radius,
        false,
        kind_at,
        |cell, k, _t| {
            let center = [
                cell[0] as f32 + 0.5,
                cell[1] as f32 + 0.5,
                cell[2] as f32 + 0.5,
            ];
            if let Some(hit) =
                swept_capsule_aabb_toi(a0_p, a1_p, a0_c, a1_c, radius, center, center, [0.5; 3])
            {
                let replace = match &earliest {
                    None => true,
                    Some((best, _, _)) => {
                        hit.t < best.t - 1e-4
                            || ((hit.t - best.t).abs() <= 1e-4
                                && hit.penetration > best.penetration)
                    }
                };
                if replace {
                    earliest = Some((hit, cell, k));
                }
            }
        },
    );

    let Some((hit, cell, kind)) = earliest else {
        return;
    };

    let mat = material(kind);
    let n = hit.normal;
    let v_rel = weapon.point_velocity(hit.pos);
    let v_speed = len(v_rel);
    let v_n = dot(v_rel, n);
    let v_in = (-v_n).max(0.0);

    // Edged weapon interactions against world voxels.
    if weapon.active_class() == WeaponClass::Edged {
        // 1. Steel voxel -> Steel-on-steel parry clash.
        if mat == STEEL {
            if hit.penetration > 1e-4 {
                weapon.pos = add(weapon.pos, scale(n, hit.penetration * 0.9));
            }
            let inv_eff = weapon.inv_mass_along(hit.pos, n);
            if v_in > 0.0 && inv_eff > 1e-8 {
                let j_n = (1.0 + weapon.spec.restitution) * v_in / inv_eff;
                weapon.apply_impulse_at(scale(n, j_n), hit.pos);
                let sparks = ((j_n * 0.12) as u32).clamp(2, 30);
                events.push(MeleeEvent::ParryClash {
                    pos: hit.pos,
                    normal: n,
                    impulse: j_n,
                    spark_count: sparks,
                });
            }
            return;
        }

        let (_, w_blade, w_flat) = weapon.world_axes();

        // 2. Tip-aligned thrust into penetrable voxel -> 1-DOF `StabBind`.
        if weapon.bind_cooldown <= 0.0
            && weapon.spec.pierce_factor > 0.0
            && hit.s_a >= 0.40
            && is_penetrable(mat, TargetKind::Aabb)
            && v_speed > 1e-3
        {
            let align = dot(scale(v_rel, v_speed.recip()), w_blade);
            if align > STAB_ALIGNMENT_THRESHOLD
                && v_speed * weapon.spec.pierce_factor >= stab_speed_threshold(mat, TargetKind::Aabb)
            {
                let friction = stab_friction(mat, TargetKind::Aabb);
                let v_ax = dot(v_rel, w_blade).max(0.0);
                let ke = 0.5 * weapon.spec.mass * v_ax * v_ax;
                let depth = (ke / friction.max(1.0)).clamp(0.4, weapon.spec.max_bind_depth * 0.7);
                let bind = StabBind {
                    target_id: None,
                    entry_pos: hit.pos,
                    axis: w_blade,
                    depth,
                    max_depth: weapon.spec.max_bind_depth,
                    friction,
                    locked_rot: weapon.rot,
                    material: mat,
                };
                let tip_offset = quat_turn(weapon.rot, weapon.active_tip_local());
                weapon.pos = sub(add(bind.entry_pos, scale(bind.axis, bind.depth)), tip_offset);
                weapon.vel = scale(bind.axis, v_ax * 0.25);
                weapon.spin = [0.0; 3];
                weapon.stab_bind = Some(bind);
                events.push(MeleeEvent::StabEntered {
                    weapon_id: weapon.id,
                    target_id: None,
                    entry_pos: bind.entry_pos,
                    axis: bind.axis,
                    depth: bind.depth,
                });
                return;
            }
        }

        // 3. Edge-aligned chop / draw slice against sliceable voxels.
        let ev = weapon.decompose_velocity(v_rel);
        let v_chop_eff = if weapon.spec.double_edged {
            ev.v_chop.abs()
        } else {
            ev.v_chop.max(0.0)
        };
        let v_cut = v_chop_eff + 0.5 * ev.v_draw.abs();
        if v_chop_eff > ev.v_slap.abs() * 0.75
            && v_chop_eff > 1.0
            && v_cut * weapon.spec.sharpness >= slice_speed_threshold(mat, TargetKind::Aabb)
        {
            let cut_energy = 0.5 * weapon.spec.mass * v_cut * v_cut * weapon.spec.sharpness;
            events.push(MeleeEvent::SliceCut {
                target_id: None,
                plane_point: hit.pos,
                plane_normal: w_flat,
                cut_energy,
                is_plasma: false,
            });
            let cm = crush_metric(v_in.max(v_cut * 0.65), weapon.spec.mass);
            if cm > breaks_at(mat) {
                let push = scale(n, -weapon.spec.mass * v_cut * 0.6);
                events.push(MeleeEvent::CrushVoxel { cell, push });
            }
            let inv_eff = weapon.inv_mass_along(hit.pos, n);
            if v_in > 0.0 && inv_eff > 1e-8 {
                let j_res = (0.35 * v_in) / inv_eff;
                weapon.apply_impulse_at(scale(n, j_res), hit.pos);
            }
            return;
        }
    }

    // Blunt / Fist / Shield / non-cutting voxel impact.
    let inv_eff = weapon.inv_mass_along(hit.pos, n);
    if inv_eff <= 1e-8 {
        return;
    }

    let cm = crush_metric(v_in, weapon.spec.mass);
    let threshold = breaks_at(mat);
    if v_in > 0.0 && cm > threshold {
        let j_full = (1.0 + weapon.spec.restitution) * v_in / inv_eff;
        // Deduct fracture energy impulse while letting the weapon follow through.
        let break_ratio = (threshold / cm).clamp(0.15, 0.75);
        let j_break = (v_in * break_ratio) / inv_eff;
        weapon.apply_impulse_at(scale(n, j_break), hit.pos);
        events.push(MeleeEvent::CrushVoxel {
            cell,
            push: scale(n, -j_full),
        });
        events.push(MeleeEvent::BluntImpact {
            weapon_id: weapon.id,
            target_id: None,
            pos: hit.pos,
            normal: n,
            impulse: j_full,
            shock_impulse: j_full,
        });
        return;
    }

    // Non-breaking rigid bounce off solid voxel.
    if hit.penetration > 1e-4 {
        weapon.pos = add(weapon.pos, scale(n, hit.penetration * 0.9));
    }
    if v_in > 0.0 {
        let j_n = (1.0 + weapon.spec.restitution) * v_in / inv_eff;
        weapon.apply_impulse_at(scale(n, j_n), hit.pos);
        events.push(MeleeEvent::BluntImpact {
            weapon_id: weapon.id,
            target_id: None,
            pos: hit.pos,
            normal: n,
            impulse: j_n,
            shock_impulse: j_n,
        });
    }
}

