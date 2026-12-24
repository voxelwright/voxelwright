//! Rolling hulls displace the sea even where a stride over solid cells would miss the whole shell.
use super::*;
use crate::water::{BuoyancyResult, Water};
use crate::world_source::{StreamedPackSource, VoxelWorldSource};

pub(super) fn step(water: &Water, origin: Origin, sea: Option<f32>, b: &mut Body, h: f32) -> BuoyancyResult {
    let (buoy, fill) = sample(water, origin, sea, b, b.vel, b.spin);
    if fill > 0.0 {
        let car = b.live.as_mut().unwrap().vehicle_mut().unwrap();
        car.flood = (car.flood + h * fill).min(1.0);
    }
    buoy
}

pub(super) fn at_rest(water: &Water, origin: Origin, sea: Option<f32>, b: &Body) -> BuoyancyResult {
    sample(water, origin, sea, b, [0.0; 3], [0.0; 3]).0
}

/// Forces and cabin fill per second. Only a solver step advances the fill.
fn sample(water: &Water, origin: Origin, sea: Option<f32>, b: &Body, vel: V, spin: V) -> (BuoyancyResult, f32) {
    let mut plane = sea;
    if let Some(sea) = sea
        && let Some(live) = &b.live
        && let Some(car) = live.vehicle()
        && let Some((lo, hi)) = live.hull_bounds()
    {
        // Shallow water still works inside tunnels and above the sea.
        plane = None;
        if b.aabb().min[1] < sea {
            let [x, _, z] = origin.cell(b.pos);
            let road = StreamedPackSource.tunnel_y(x, z) as f32;
            // Same 55-cell bore clearance as shore recovery. Water above a tunnel stays wet.
            if !(road..road + 55.0).contains(&b.pos[1]) {
                let front = living::FRONTS[live.front as usize];
                let buoy = hull(b, sea, lo, hi, front, car.flood, vel, spin);
                if buoy.submerged_ratio > 0.0 {
                    // Water below the sills (lower third) cannot enter. Fully under fills at 9%/s.
                    let fill = 0.09 * ((3.0 * buoy.submerged_ratio - 1.0) * 0.5).max(0.0);
                    return (buoy, fill);
                }
            }
        }
    }
    (water.compute_buoyancy(origin.told(b.pos), b.rot, b.com, b.size, &b.cells, vel, spin, plane, b.enclosed_air()), 0.0)
}

fn hull(b: &Body, sea: f32, lo: V, hi: V, front: V, flood: f32, vel: V, spin: V) -> BuoyancyResult {
    let size = sub(hi, lo);
    let counts = if front[0] != 0.0 { [6, 3, 3] } else { [3, 3, 6] };
    let stride = [0, 1, 2].map(|i| size[i] / counts[i] as f32);
    let up = back(b.rot, [0.0, 1.0, 0.0]);
    let span = dot(up.map(f32::abs), stride);
    let mid = scale(add(lo, hi), 0.5);
    let samples = (counts[0] * counts[1] * counts[2]) as f32;
    let mass = 1.0 / (samples * b.inv_mass);
    let depth = sea - b.pos[1];
    // More air escapes at the nose. Equalise the ends as the cabin fills.
    let bias = 0.35 * ((0.68 - flood) / 0.3).clamp(0.0, 1.0);
    let mut buoy = BuoyancyResult::default();
    let mut wet_sum = 0.0;
    for x in 0..counts[0] {
        for y in 0..counts[1] {
            for z in 0..counts[2] {
                let index = [x, y, z];
                let u = [0, 1, 2].map(|i| (index[i] as f32 + 0.5) / counts[i] as f32);
                let local = [0, 1, 2].map(|i| lo[i] + size[i] * u[i]);
                let wet = (0.5 + (depth - dot(up, local)) / span).clamp(0.0, 1.0);
                if wet == 0.0 { continue; }
                wet_sum += wet;
                let ahead = dot(front, u.map(|v| 2.0 * v - 1.0));
                let dry = (1.0 - flood * (1.0 + bias * ahead)).max(0.0);
                let lift = G * mass * wet * (0.22 + 1.35 * dry);
                // Relative to the centre of the sampled volume. Once the hull fills,
                // uniform residual lift acts through the COM even for a top-heavy shell.
                let r = turn(b.rot, sub(local, mid));
                buoy.force[1] += lift;
                buoy.torque = add(buoy.torque, cross(r, [0.0, lift, 0.0]));
                // Point drag on spin, integrated implicitly by the solver (rate in 1/s).
                let drag = scale(cross(spin, r), -2.5 * mass * wet);
                buoy.rot_drag_torque = add(buoy.rot_drag_torque, cross(r, drag));
            }
        }
    }
    if wet_sum > 0.0 {
        buoy.submerged_ratio = (wet_sum / samples).min(1.0);
        buoy.submerged_cells = ((buoy.submerged_ratio * b.count as f32).round() as usize).max(1);
        // Translation at the mass centre. Drag rate in 1/s with speed in cells/s.
        let rate = (1.2 + 0.012 * crate::math::len3(vel)).min(40.0);
        buoy.force = add(buoy.force, scale(vel, -rate * mass * wet_sum));
        // The broad floor meets more water on entry than the nose does going forward.
        let vertical = (rate + 0.085 * vel[1].abs()).min(40.0);
        buoy.force[1] -= (vertical - rate) * mass * wet_sum * vel[1];
        buoy.torque = add(buoy.torque, buoy.rot_drag_torque);
    }
    buoy
}
