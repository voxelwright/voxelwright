//! The 80 and 160 cm clipmap levels. No rooms, spatial indices or fitting records.
use super::{HouseStyle, Q, Site, common};
use crate::kinds::*;
use crate::tree::Kind;

#[derive(Clone, Copy)]
pub(crate) struct CoarseShell {
    pub origin: [f32; 2],
    pub lot: [i16; 2],
    bottom: f32,
    first: f32,
    storey: f32,
    roof: f32,
    wall: Kind,
    seed: u32,
}

impl CoarseShell {
    pub fn new(site: &Site) -> Self {
        let [dx, dz] = site.corner.map(|v| v.rem_euclid(10) as f32 * 0.01);
        let (s, c) = (site.turn as f32 * 1e-6).sin_cos();
        let knots = site.ground_knots();
        let bottom = f32::from(*knots.iter().flatten().min().unwrap()) * 0.01;
        let grade = common::round4(site.ground_between(0, 0., site.width as f32)[1]);
        let floors = common::allocate_floors(site, grade, common::GARAGE_STOREY);
        let first = floors[0] as f32 / Q;
        let roof = *floors.last().unwrap() as f32 / Q;
        let (material, tint) = match site.house_style() {
            HouseStyle::BrickCommercial => (BRICK, colour(1, 4)),
            HouseStyle::VictorianFlat | HouseStyle::Edwardian => (WOOD, colour(3, 2)),
            HouseStyle::StuccoApartment => (PLASTER, colour(2, 2)),
            HouseStyle::ModernFlat => (CONCRETE, grey(3)),
        };
        Self {
            origin: [dx * c + dz * s, dz * c - dx * s],
            lot: [site.width, site.depth],
            bottom,
            first,
            storey: (roof - first) / site.floors.max(1) as f32,
            roof,
            wall: kind(material, site.wall_colour().unwrap_or(tint)),
            seed: site.seed,
        }
    }

    pub fn bounds(self, margin: f32) -> [f32; 6] {
        let [u, w] = self.origin;
        [
            u - margin,
            self.bottom,
            w - margin,
            u + self.lot[0] as f32 / Q + margin,
            self.roof + margin,
            w + self.lot[1] as f32 / Q + margin,
        ]
    }

    pub fn in_lot(self, u: f32, w: f32) -> bool {
        let a = (u - self.origin[0]) * Q;
        let o = (w - self.origin[1]) * Q;
        a >= 0. && o >= 0. && a < self.lot[0] as f32 && o < self.lot[1] as f32
    }

    pub fn kind_at(self, (u, w): (f32, f32), y: f32, step: f32) -> Kind {
        if !self.in_lot(u, w) || y < self.bottom - step || y >= self.roof + 0.5 * step {
            return 0;
        }
        if y >= self.roof - 0.5 * step {
            return kind(CONCRETE, grey(8));
        }
        let a = u - self.origin[0];
        let o = w - self.origin[1];
        let sides = [o, a, self.lot[0] as f32 / Q - a, self.lot[1] as f32 / Q - o];
        if y >= self.first
            && self.storey > 0.
            && let Some(side) = sides.iter().position(|d| *d < step * 1.4)
        {
            let level = (y - self.first) / self.storey;
            let along = if side == 0 || side == 3 { a } else { o };
            // Use ordinary night-window colours, never the survey's sealed-room
            // parallax IDs. A band spans at least one coarse sample per floor.
            if (level.fract() - 0.5).abs() <= 0.3 && along % 4.8 < 3.5 {
                return crate::bay::window_glass(
                    self.seed,
                    side as u32,
                    level as i32 + 1,
                    (along / 4.8) as i32,
                    false,
                );
            }
        }
        self.wall
    }
}
