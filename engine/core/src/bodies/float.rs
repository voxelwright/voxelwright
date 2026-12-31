//! Hulls displace the sea even where a stride over solid cells would miss the whole shell: a car's, which fills and goes
//! down, and a boat's (`living/boat.rs`), which takes its lift, drag and push at the same samples. A figure on legs
//! wades and swims in it (`living/walker.rs`).
use super::*;
use crate::water::{BuoyancyResult, Water};
use crate::world_source::{StreamedPackSource, VoxelWorldSource};

/// How many places over a hull are asked how wet they are: six along it, three across, three high.
pub(super) const SAMPLES: f32 = 54.0;

pub(super) fn step(water: &Water, origin: Origin, sea: Option<f32>, b: &mut Body, h: f32) -> BuoyancyResult {
    // Its legs ask for the ground in the step to come, and are told of the sea here.
    let figure = b.live.as_ref().is_some_and(|live| live.sea().is_some());
    let level = if figure { sea_at(origin, sea, b) } else { None };
    if let Some(wk) = b.live.as_mut().and_then(|live| live.walker_mut()) {
        wk.sea.level = level;
    }
    let (buoy, fill) = sample(water, origin, sea, b, b.vel, b.spin, true);
    if fill > 0.0 {
        let car = b.live.as_mut().unwrap().vehicle_mut().unwrap();
        car.flood = (car.flood + h * fill).min(1.0);
    }
    buoy
}

pub(super) fn at_rest(water: &Water, origin: Origin, sea: Option<f32>, b: &Body) -> BuoyancyResult {
    sample(water, origin, sea, b, [0.0; 3], [0.0; 3], false).0
}

/// The height of the sea a body reaches down into. None in a road tunnel: water above one stays wet.
fn sea_at(origin: Origin, sea: Option<f32>, b: &Body) -> Option<f32> {
    let sea = sea.filter(|&sea| b.aabb().min[1] < sea)?;
    let [x, _, z] = origin.cell(b.pos);
    let road = StreamedPackSource.tunnel_y(x, z) as f32;
    // Same 55-cell bore clearance as shore recovery.
    (!(road..road + 55.0).contains(&b.pos[1])).then_some(sea)
}

/// Forces and cabin fill per second. Only a solver step (`driven`) advances the fill or turns a propeller.
fn sample(water: &Water, origin: Origin, sea: Option<f32>, b: &Body, vel: V, spin: V, driven: bool) -> (BuoyancyResult, f32) {
    let mut plane = sea;
    if let Some(live) = &b.live
        && (live.boat().is_some() || live.vehicle().is_some() && live.hull_bounds().is_some() || live.sea().is_some())
    {
        // Shallow water still works inside tunnels and above the sea.
        plane = None;
        if let Some(sea) = sea_at(origin, sea, b) {
            let (buoy, fill) = afloat(b, live, sea, vel, spin, driven);
            if buoy.submerged_ratio > 0.0 {
                return (buoy, fill);
            }
        }
    }
    (water.compute_buoyancy(origin.told(b.pos), b.rot, b.com, b.size, &b.cells, vel, spin, plane, b.enclosed_air()), 0.0)
}

fn afloat(b: &Body, live: &living::Live, sea: f32, vel: V, spin: V, driven: bool) -> (BuoyancyResult, f32) {
    if let Some(boat) = live.boat() {
        return (living::boat::forces(b, live, boat, sea, vel, spin, driven), 0.0);
    }
    if let Some(figure) = live.sea() {
        let (wet, force) = figure.force(b, sea, vel);
        let submerged_cells = if wet > 0.0 { ((wet * b.count as f32).round() as usize).max(1) } else { 0 };
        return (BuoyancyResult { force, submerged_ratio: wet, submerged_cells, ..Default::default() }, 0.0);
    }
    let (Some(car), Some((lo, hi))) = (live.vehicle(), live.hull_bounds()) else { return Default::default() };
    let front = living::FRONTS[live.front as usize];
    let buoy = hull(b, sea, lo, hi, front, car.flood, vel, spin);
    // Water below the sills (lower third) cannot enter. Fully under fills at 9%/s.
    let fill = 0.09 * ((3.0 * buoy.submerged_ratio - 1.0) * 0.5).max(0.0);
    (buoy, fill)
}

/// Calls `each` for every sample under the sea of the box from `lo` to `hi` (from the middle of mass): where it is in the
/// box (0 to 1 along each axis), where that is from the middle of mass, and how much of it is wet (to 1).
pub(super) fn wet_points(b: &Body, sea: f32, lo: V, hi: V, front: V, mut each: impl FnMut(V, V, f32)) {
    let size = sub(hi, lo);
    let counts = if front[0] != 0.0 { [6, 3, 3] } else { [3, 3, 6] };
    let stride = [0, 1, 2].map(|i| size[i] / counts[i] as f32);
    let up = back(b.rot, [0.0, 1.0, 0.0]);
    let span = dot(up.map(f32::abs), stride);
    let depth = sea - b.pos[1];
    for x in 0..counts[0] {
        for y in 0..counts[1] {
            for z in 0..counts[2] {
                let index = [x, y, z];
                let u = [0, 1, 2].map(|i| (index[i] as f32 + 0.5) / counts[i] as f32);
                let local = [0, 1, 2].map(|i| lo[i] + size[i] * u[i]);
                let wet = (0.5 + (depth - dot(up, local)) / span).clamp(0.0, 1.0);
                if wet > 0.0 {
                    each(u, local, wet);
                }
            }
        }
    }
}

fn hull(b: &Body, sea: f32, lo: V, hi: V, front: V, flood: f32, vel: V, spin: V) -> BuoyancyResult {
    let mid = scale(add(lo, hi), 0.5);
    let mass = 1.0 / (SAMPLES * b.inv_mass);
    // More air escapes at the nose. Equalise the ends as the cabin fills.
    let bias = 0.35 * ((0.68 - flood) / 0.3).clamp(0.0, 1.0);
    let mut buoy = BuoyancyResult::default();
    let mut wet_sum = 0.0;
    wet_points(b, sea, lo, hi, front, |u, local, wet| {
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
    });
    if wet_sum > 0.0 {
        buoy.submerged_ratio = (wet_sum / SAMPLES).min(1.0);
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
