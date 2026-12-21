//! Crash severity, breakaway parts and carving the surviving chassis.
use super::super::{CRUSH_FROM, DetachedPart, Foot, VehicleImpact};
use super::*;

/// Deterministic coarse 10 cm bounding box `(lo, hi)` (inclusive-exclusive) for breakaway panel `panel_idx` (`0..6`)
/// on a chassis of `size` cells facing `front` (`0=+x, 1=-x, 2=+z, 3=-z`). Matches `engine/sf/chassis.mjs` (#584).
pub fn panel_local_box(size: [usize; 3], front: u8, panel_idx: usize) -> ([usize; 3], [usize; 3]) {
    let zone = PANEL_ZONES[panel_idx.min(5)];
    let span = |n: usize, f0: f32, f1: f32| -> (usize, usize) {
        if n == 0 {
            return (0, 0);
        }
        let a = ((n as f32 * f0).floor().max(0.0) as usize).min(n - 1);
        let b = ((n as f32 * f1).ceil().max(0.0) as usize).clamp(a + 1, n);
        (a, b)
    };
    let (s0, s1, y0, y1, w0, w1) = (zone[0], zone[1], zone[2], zone[3], zone[4], zone[5]);
    let (ya, yb) = span(size[1], y0, y1);
    let ((xa, xb), (za, zb)) = match front & 3 {
        0 => (span(size[0], s0, s1), span(size[2], w0, w1)),
        1 => (span(size[0], 1.0 - s1, 1.0 - s0), span(size[2], 1.0 - w1, 1.0 - w0)),
        2 => (span(size[0], 1.0 - w1, 1.0 - w0), span(size[2], s0, s1)),
        _ => (span(size[0], w0, w1), span(size[2], 1.0 - s1, 1.0 - s0)),
    };
    ([xa, ya, za], [xb, yb, zb])
}

/// Maps a breakaway panel's original uncropped coarse bounding box into `b`'s current cropped local grid (#1151).
pub(in super::super) fn panel_box_in_current(b: &Body, front: u8, panel_idx: usize) -> ([usize; 3], [usize; 3]) {
    let (orig_lo, orig_hi) = panel_local_box(b.orig_size, front, panel_idx);
    let mut lo = [0usize; 3];
    let mut hi = [0usize; 3];
    for a in 0..3 {
        let off = b.born[a].wrapping_sub(b.orig_born[a]);
        lo[a] = (orig_lo[a] as i32 - off).clamp(0, b.size[a] as i32) as usize;
        hi[a] = (orig_hi[a] as i32 - off).clamp(0, b.size[a] as i32) as usize;
    }
    (lo, hi)
}

/// How far a crash pushes a vehicle's hull in (`Hull::crush_local`, cells), from how fast it closed on what it hit
/// (cells a second) and its impulse: nothing under 35 cells a second (12.6 km/h), up to 2.32 cells (23 cm).
fn crush_depth_for_impact(closing_speed: f32, push: f32) -> f32 {
    if !closing_speed.is_finite() || closing_speed < CRUSH_FROM || !push.is_finite() || push <= 0.0 {
        return 0.0;
    }
    knock_cells(closing_speed, push) * 0.9
}

fn knock_cells(closing_speed: f32, push: f32) -> f32 {
    0.08 + 2.5 * impact_severity(closing_speed, push)
}

const BEYOND_FROM: f32 = 128.0;
const BEYOND_MOST: f32 = 348.0;
const BEYOND_CELLS: f32 = 2.3;

/// How far a hit pushes a vehicle's crash field in, in cells (#731, single Rust owner).
pub(crate) fn crush_cells(closing_speed: f32, push: f32) -> f32 {
    let speed = if closing_speed.is_finite() { closing_speed } else { 0.0 };
    let beyond = (speed.min(BEYOND_MOST) - BEYOND_FROM).max(0.0) / 110.0;
    knock_cells(closing_speed, push) + BEYOND_CELLS * beyond
}

/// 0..1 for how hard a hit was, from how fast it closed (cells a second) and its impulse.
pub(crate) fn impact_severity(closing_speed: f32, push: f32) -> f32 {
    ((closing_speed - 18.0) / 110.0).clamp(0.0, 1.0) * (0.85 + 0.15 * push / (push + 8000.0))
}

/// Computes a wheel's local voxel bounding box `(min, max)` in chassis grid coordinates.
fn wheel_local_box(feet: &[Foot], front: u8, b: &Body, index: usize) -> ([usize; 3], [usize; 3]) {
    let foot = &feet[index];
    let along_x = front < 2;
    let r_wheel = (foot.reach * 0.5).round().clamp(2.0, 5.0) as isize;
    let lat_half = 1isize;
    let mut lo = [0usize; 3];
    let mut hi = [0usize; 3];
    for a in 0..3 {
        let max_s = b.size[a].max(1) as isize;
        let c = foot.at[a].round() as isize;
        let half = if (along_x && a == 2) || (!along_x && a == 0) { lat_half } else { r_wheel };
        let a0 = (c - half).clamp(0, max_s - 1);
        let a1 = (c + half).clamp(a0 + 1, max_s);
        lo[a] = a0 as usize;
        hi[a] = a1 as usize;
    }
    (lo, hi)
}

/// Crash impact handler for rolling vehicles (#332, #584, #1141).
pub(in super::super) fn apply_vehicle_impact_inner(
    live: &mut Live,
    veh: &mut VehicleState,
    b: &Body,
    impact: VehicleImpact,
) -> Vec<DetachedPart> {
    let VehicleImpact { point, outward, speed: impact_speed, push, .. } = impact;
    let mut detached = Vec::new();
    if live.hull.is_none()
        || !impact_speed.is_finite()
        || impact_speed <= 0.0
        || !push.is_finite()
        || push <= 0.0
        || point.iter().any(|v| !v.is_finite())
        || outward.iter().any(|v| !v.is_finite())
    {
        return detached;
    }
    let local_com = back(b.rot, sub(point, b.pos));
    let local_grid = add(local_com, b.com);
    let local_norm = if dot(outward, outward) > 1e-10 { unit(back(b.rot, outward)) } else { unit(local_com) };

    let hull_depth = crush_depth_for_impact(impact_speed, push);
    if hull_depth > 0.0 {
        if let Some(hull) = &mut live.hull {
            hull.crush_local(local_norm, hull_depth);
        }
    }

    let tough = live.tough.max(40.0);
    let mass_mod = 0.85 + 0.15 * (push / (push + 8000.0));

    let build_part =
        |wheel: u8, panel: Option<u8>, local_box: ([usize; 3], [usize; 3]), eject_up: f32| -> DetachedPart {
            let mid_local = [
                (local_box.0[0] + local_box.1[0]) as f32 * 0.5,
                (local_box.0[1] + local_box.1[1]) as f32 * 0.5,
                (local_box.0[2] + local_box.1[2]) as f32 * 0.5,
            ];
            let r_local = sub(mid_local, b.com);
            let r_world = turn(b.rot, r_local);
            let world_pos = add(b.pos, r_world);
            let out_dir = if dot(r_world, r_world) > 1e-4 { unit(r_world) } else { [0.0, 1.0, 0.0] };
            let eject_spd = (impact_speed * 0.12).clamp(8.0, 35.0);
            let vel = add(b.speed_at(r_world), add(scale(out_dir, eject_spd), [0.0, eject_up, 0.0]));
            let tumble_axis = unit(cross(out_dir, [0.0, 1.0, 0.0]));
            let spin = add(b.spin, scale(tumble_axis, (impact_speed * 0.03).clamp(2.0, 8.0)));
            DetachedPart { wheel, panel, local_box, world_pos, rot: b.rot, vel, spin }
        };

    // Breakaway body panels for 4-wheel vehicles (`impact_speed > tough * 0.48`, #584).
    let panel_limit = tough * 0.48;
    if live.upright == 0.0 && live.feet.len() >= 4 && impact_speed > panel_limit {
        let p_excess = (impact_speed - panel_limit) / (tough * 0.34);
        let p_damage = (p_excess * p_excess * mass_mod).max(0.0);
        let local_fwd = FRONTS[live.front as usize];
        let local_right = [-local_fwd[2], 0.0, local_fwd[0]];
        let panel_dirs: [V; 6] = [
            local_fwd,
            scale(local_fwd, -1.0),
            unit(add(scale(local_fwd, 0.7), [0.0, 0.7, 0.0])),
            unit(add(scale(local_fwd, -0.7), [0.0, 0.7, 0.0])),
            scale(local_right, -1.0),
            local_right,
        ];
        for p_idx in 0..6 {
            if (veh.detached_panels & (1u8 << p_idx)) != 0 {
                continue;
            }
            let local_box = panel_box_in_current(b, live.front, p_idx);
            let (lo, hi) = local_box;
            if lo[0] >= hi[0] || lo[1] >= hi[1] || lo[2] >= hi[2] {
                continue;
            }
            let mut d2 = 0.0f32;
            for a in 0..3 {
                let c = local_grid[a].clamp(lo[a] as f32, hi[a] as f32);
                let diff = local_grid[a] - c;
                d2 += diff * diff;
            }
            let dist = d2.sqrt();
            const PANEL_REACH: f32 = 10.0;
            if dist >= PANEL_REACH {
                continue;
            }
            let prox = (1.0 - dist / PANEL_REACH).clamp(0.0, 1.0);
            let dir_align = dot(local_norm, panel_dirs[p_idx]).max(0.0);
            let weight = prox * (0.35 + 0.65 * dir_align);
            if weight <= 0.05 {
                continue;
            }
            let fragility = match p_idx {
                0 | 1 => 1.25,
                2 | 3 => 0.95,
                _ => 0.85,
            };
            veh.panel_health[p_idx] = (veh.panel_health[p_idx] - p_damage * weight * fragility).max(0.0);
            if veh.panel_health[p_idx] <= 0.0 {
                veh.detached_panels |= 1u8 << p_idx;
                detached.push(build_part(u8::MAX, Some(p_idx as u8), local_box, 14.0));
            }
        }
    }

    let quiet_limit = tough * 0.55;
    if impact_speed <= quiet_limit || live.upright > 0.0 || live.feet.len() < 2 {
        return detached;
    }
    let excess = (impact_speed - quiet_limit) / (tough * 0.65);
    let damage = (excess * excess * mass_mod).max(0.0);

    let wheel_count = live.feet.len().min(4);
    for i in 0..wheel_count {
        if veh.wheel_detached(i) {
            continue;
        }
        let foot_at = live.feet[i].at;
        let wheel_r = (live.feet[i].reach * 1.35).max(5.5);
        let d = sub(local_grid, foot_at);
        let dist = dot(d, d).sqrt();
        if dist >= wheel_r {
            continue;
        }
        let prox = if dist <= wheel_r * 0.55 {
            1.0
        } else {
            (1.0 - (dist - wheel_r * 0.55) / (wheel_r * 0.45)).clamp(0.0, 1.0)
        };
        veh.wheel_health[i] = (veh.wheel_health[i] - damage * prox).max(0.0);
        if veh.wheel_health[i] <= 0.0 {
            veh.detached_wheels |= 1u8 << i;
            live.on = live.on.saturating_sub(u32::from(live.feet[i].road.is_finite()));
            live.feet[i].pressed = 0.0;
            live.feet[i].road = f32::NAN;
            live.feet[i].rise = 0.0;
            veh.wheels[i].reset_motion();
            let local_box = wheel_local_box(&live.feet, live.front, b, i);
            detached.push(build_part(i as u8, None, local_box, 12.0));
        }
    }

    detached
}

/// Clears a detached breakaway panel's coarse cells (plus any stranded disconnected slivers) from `src`,
/// storing the removed cells in `veh.detached_panel_cells[panel_idx]` for `repair()` (#1141, #1151).
pub(in super::super) fn clear_panel_cells_from_body(
    src: &mut Body,
    panel_idx: usize,
    mut cleared: Vec<([usize; 3], Kind)>,
) -> bool {
    const MIN_CHASSIS_CELLS: usize = 16;
    if cleared.is_empty() || src.count.saturating_sub(cleared.len()) < MIN_CHASSIS_CELLS {
        return false;
    }
    for &(c, _) in &cleared {
        let idx = src.at(c[0], c[1], c[2]);
        src.cells[idx] = 0;
    }
    let [sx, sy, sz] = src.size;
    let total = src.cells.len();
    let stride_y = sx * sz;
    let mut comp = vec![0u32; total];
    let mut queue: Vec<usize> = Vec::new();
    let mut comp_id = 0u32;
    let mut best_id = 0u32;
    let mut best_len = 0usize;
    for start in 0..total {
        if src.cells[start] == 0 || comp[start] != 0 {
            continue;
        }
        comp_id += 1;
        comp[start] = comp_id;
        queue.clear();
        queue.push(start);
        let mut head = 0usize;
        while head < queue.len() {
            let cur = queue[head];
            head += 1;
            let x = cur % sx;
            let rem = cur / sx;
            let z = rem % sz;
            let y = rem / sz;
            let mut visit = |ni: usize| {
                if src.cells[ni] != 0 && comp[ni] == 0 {
                    comp[ni] = comp_id;
                    queue.push(ni);
                }
            };
            if x > 0 {
                visit(cur - 1);
            }
            if x + 1 < sx {
                visit(cur + 1);
            }
            if z > 0 {
                visit(cur - sx);
            }
            if z + 1 < sz {
                visit(cur + sx);
            }
            if y > 0 {
                visit(cur - stride_y);
            }
            if y + 1 < sy {
                visit(cur + stride_y);
            }
        }
        if queue.len() > best_len {
            best_len = queue.len();
            best_id = comp_id;
        }
    }
    if comp_id > 1 && best_len >= MIN_CHASSIS_CELLS {
        for idx in 0..total {
            if comp[idx] != 0 && comp[idx] != best_id {
                let k = src.cells[idx];
                src.cells[idx] = 0;
                let x = idx % sx;
                let rem = idx / sx;
                let z = rem % sz;
                let y = rem / sz;
                cleared.push(([x, y, z], k));
            }
        }
    }
    if let Some(veh) = src.live.as_mut().and_then(|l| l.vehicle_mut()) {
        let slot = panel_idx.min(5);
        veh.detached_panel_cells[slot].extend(cleared);
    }
    crate::bodies::carve::refresh_panel_geometry(src);
    true
}
