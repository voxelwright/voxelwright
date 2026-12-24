//! Two opposite blades in the body's XZ plane. Phase starts at +X and advances toward +Z.
use super::*;
use crate::math::{fast_sin_cos, len3, lerp3, quat_conj};
use std::f32::consts::TAU;

#[cfg(test)]
mod tests;

const ROOT: f32 = 2.0; // cells from the mast
const RADIUS: f32 = 50.0;
const SPACING: f32 = 0.5; // cells, along the blade and around the tip arc
const MAX_RPM: f32 = 360.0;
const MAX_HUB_SPEED: f32 = 1200.0; // cells/s, including motion from body rotation

#[derive(Clone, Copy, Debug, Default)]
pub(super) struct Hub {
    mount: V,
    // The solver can recentre between motor steps. Keep the previous point in world cells.
    world: [f64; 3],
    rot: Q,
}

impl Hub {
    pub(super) fn new(b: &Body, o: Origin) -> Self {
        // The highest occupied layer is the mast cap. Centre the disk half a cell
        // above it and remember the mount in the original grid through later carves.
        let [width, _, depth] = b.size;
        let (y, cap) = b.cells.chunks(width * depth).enumerate().rev()
            .find(|(_, layer)| layer.iter().any(|&k| k != 0)).expect("living body has cells");
        let (mut x, mut z, mut count) = (0, 0, 0);
        for (i, &k) in cap.iter().enumerate() {
            if k != 0 {
                x += i % width;
                z += i / width;
                count += 1;
            }
        }
        let local = [x as f32 / count as f32 + 0.5, y as f32 + 1.5, z as f32 / count as f32 + 0.5];
        let mount = add(local, Self::crop(b));
        Self { mount, world: o.world(carve::local_to_world(b, local)), rot: b.rot }
    }

    fn crop(b: &Body) -> V {
        std::array::from_fn(|i| (b.born[i] - b.orig_born[i]) as f32)
    }
}

impl Rotorcraft {
    pub(super) fn sweep(&mut self, b: &Body, ground: &mut Ground, o: Origin, aloft: bool, h: f32) {
        let previous = self.hub;
        let hub = carve::local_to_world(b, sub(previous.mount, Hub::crop(b)));
        self.hub.world = o.world(hub);
        self.hub.rot = b.rot;
        if !aloft {
            self.rpm = 0.0;
            return;
        }
        if self.strike.is_none() {
            self.rpm = MAX_RPM;
        }
        let phase = self.phase;
        let arc = self.rpm.clamp(0.0, MAX_RPM) * (TAU / 60.0) * h.min(STEP);
        self.phase = (phase + arc) % TAU;
        if self.strike.is_some() || arc <= 0.0 {
            return;
        }

        let start = o.local(previous.world);
        let travel = len3(sub(hub, start));
        // A discontinuous relocation must not cut a path across the city.
        let (start, rot, travel) = if travel > MAX_HUB_SPEED * STEP {
            (hub, b.rot, 0.0)
        } else {
            (start, previous.rot, travel)
        };
        let steps = intervals(travel, rot, b.rot, arc);
        for i in 0..=steps {
            let t = i as f32 / steps as f32;
            let center = lerp3(start, hub, t);
            let attitude = sleep::nlerp_short(rot, b.rot, t);
            let (sin, cos) = fast_sin_cos(phase + t * arc);
            let blade = turn(attitude, [cos, 0.0, sin]);
            for dir in [blade, scale(blade, -1.0)] {
                if let Some(cell) = blade_hit(ground, o, center, dir) {
                    self.strike = Some(cell);
                    self.rpm *= 0.5;
                    return;
                }
            }
        }
    }
}

fn intervals(travel: f32, from: Q, to: Q, arc: f32) -> usize {
    // Shortest-path nlerp turns fastest at the midpoint, at 4 tan(angle/4)
    // radians per unit t (at most 4). Sum the speed bounds even when the
    // hub, body rotation and blade spin all move the tip the same way.
    let [x, y, z, w] = qmul(to, quat_conj(from));
    let turn = 4.0 * len3([x, y, z]) / (1.0 + w.abs());
    ((travel + RADIUS * (turn + arc)) / SPACING).ceil().max(1.0) as usize
}

fn blade_hit(ground: &mut Ground, o: Origin, center: V, dir: V) -> Option<[i32; 3]> {
    let mut last = None;
    for i in 0..=((RADIUS - ROOT) / SPACING) as usize {
        let cell = o.cell(add(center, scale(dir, ROOT + i as f32 * SPACING)));
        if last == Some(cell) {
            continue;
        }
        let [x, y, z] = cell;
        if ground.stops(x, y, z) {
            return Some(cell);
        }
        last = Some(cell);
    }
    None
}
