//! Only the standing world can bear a parked rotorcraft. Skid contacts themselves
//! still belong to the body solver, including on a stepped roof.
use super::*;
use crate::bodies::living::surface::ray_hit;

#[cfg(test)]
mod tests;

const DWELL: f32 = 0.15; // seconds
const MAX_SINK: f32 = 4.0; // cells/s
const MIN_UP: f32 = 0.978; // about 12 degrees from upright
const QUADRANTS: [(i32, i32); 4] = [(-1, -1), (-1, 1), (1, -1), (1, 1)];

#[derive(Clone, Copy, Debug, Default)]
pub(super) struct Landing {
    // Original grid coordinates survive a change of mass centre or a cropped body.
    corners: [[u8; 3]; 4],
    settled: f32,
}

impl Landing {
    /// Find both ends of each outside runner once. A cabin or tail can extend
    /// well past the skids, so only occupied cells on the lowest layer count.
    pub(super) fn new(b: &Body, front: u8) -> Self {
        let [width, _, depth] = b.size;
        let layer = width * depth;
        let Some((y, cells)) = b.cells.chunks(layer).enumerate().find(|(_, row)| row.iter().any(|&k| k != 0)) else {
            return Self::default();
        };
        let bottom = cells.iter().enumerate().filter(|&(_, &k)| k != 0)
            .map(|(i, _)| [(i % width) as i32, y as i32, (i / width) as i32]);
        let corners = QUADRANTS.map(|(x, z)| {
            let c = bottom.clone().max_by_key(|p| {
                if front < 2 { (z * p[2], x * p[0]) } else { (x * p[0], z * p[2]) }
            }).unwrap();
            std::array::from_fn(|i| (c[i] + (b.born[i] - b.orig_born[i])) as u8)
        });
        Self { corners, settled: 0.0 }
    }

    fn supported(&self, b: &Body, ground: &mut Ground, o: Origin) -> bool {
        // Each end must still exist, with a roof top immediately below its sole.
        // Start above the sole to tolerate solver penetration. Starting inside a
        // wall produces a zero-distance hit and cannot support the runner.
        self.corners.iter().zip(QUADRANTS).all(|(c, (x, z))| {
            let cell = std::array::from_fn(|i| c[i] as i32 - (b.born[i] - b.orig_born[i]));
            if !b.solid(cell) {
                return false;
            }
            let sole = add(cell.map(|v| v as f32), [0.5, 0.0, 0.5]);
            // Each quadrant around the current mass centre needs its own skid end.
            if (sole[0] - b.com[0]) * x as f32 <= 0.0 || (sole[2] - b.com[2]) * z as f32 <= 0.0 {
                return false;
            }
            let p = add(carve::local_to_world(b, sole), [0.0, 0.5, 0.0]);
            ray_hit(ground, o, p, [0.0, -1.0, 0.0], 0.85).is_some_and(|(distance, _)| distance > 0.0)
        })
    }

    pub(super) fn step(&mut self, b: &Body, ground: &mut Ground, o: Origin, up: f32, rise: f32, aloft: &mut bool, h: f32) {
        // Proximity alone must never end a hover. Require recent physical contact
        // throughout the dwell, then keep checking the skids on every awake step.
        if rise > 0.0 || up < MIN_UP || b.vel[1].abs() > MAX_SINK
            || (*aloft && b.apart >= 0.05) || !self.supported(b, ground, o)
        {
            self.settled = 0.0;
            *aloft = true;
        } else if *aloft {
            self.settled += h;
            if self.settled >= DWELL {
                *aloft = false;
            }
        }
    }
}
