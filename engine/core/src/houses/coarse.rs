//! The 80 and 160 cm clipmap levels. Reuse the style's plan and paint, without
//! constructing the rooms, solids, spatial indices or fitting records.
use super::common::{self, EffectiveBay, PlacedBay};
use super::record::{BACK, FRONT, LEFT, ORN_SECONDARY_WING, RIGHT, RoofExtra};
use super::{HouseStyle, HouseTrade, Q, RoofAccess, SideGround, Site};
use crate::kinds::*;
use crate::tree::Kind;

pub(crate) struct CoarseShell {
    pub origin: [f32; 2],
    pub lot: [i16; 2],
    bottom: f32,
    first: f32,
    storey: f32,
    roof: f32,
    rim: f32,
    access: Option<[f32; 5]>,
    wall: Kind,
    deck: Kind,
    seed: u32,
    streets: u8,
    seams: u8,
    side_ground: SideGround,
    shop: bool,
    projection: [f32; 4],
    bays: Vec<(PlacedBay, f32)>,
}

// The same occupancy roll as the surveyed streets. Limit bright panes to the
// two dimmer warm styles, since a distant voxel represents the entire sash.
pub(super) fn distant_glass(seed: u32, side: usize, floor: i32, along: f32) -> Kind {
    let bay = (along / 3.5).floor() as i32;
    crate::bay::window_glass(seed, side as u32, floor, bay, false).min(kind(GLASS, 250))
}

impl CoarseShell {
    pub fn new(site: &Site) -> Self {
        let [dx, dz] = site.corner.map(|v| v.rem_euclid(10) as f32 * 0.01);
        let (s, c) = (site.turn as f32 * 1e-6).sin_cos();
        let right = site.on_street(RIGHT) && !site.on_street(LEFT);
        let flipped = right.then(|| site.mirrored());
        let oriented = flipped.as_ref().unwrap_or(site);
        let (paint, plan, raw_bays) = match site.house_style() {
            HouseStyle::BrickCommercial => super::brick_commercial::shell_plan(site, oriented),
            HouseStyle::VictorianFlat => super::victorian_flat::shell_plan(site, oriented),
            HouseStyle::Edwardian => super::edwardian::shell_plan(site, oriented),
            HouseStyle::StuccoApartment => super::stucco_apartment::shell_plan(site, oriented),
            HouseStyle::ModernFlat => super::modern_flat::shell_plan(site, oriented),
        };
        let streets = site.streets & !site.extras.wing_seams;
        let mut projection = [0f32; 4];
        // An awning projects one metre. Keep its envelope even at levels
        // where the separate cloth mesh and near-only soffit disappear.
        if site.is_legacy_edwardian()
            || site.extras.has(super::record::ORN_AWNING)
            || site.house_trade() == HouseTrade::Cafe
        {
            for (i, p) in projection.iter_mut().enumerate() {
                if streets & (1 << i) != 0 {
                    *p = super::fittings::OUT as f32 / Q;
                }
            }
        }
        // Include the measured envelope even when the layout clamps a bay to
        // clear a corner or live tuning shrinks it.
        for b in &site.bays {
            if let Some(p) = projection.get_mut(b.side as usize) {
                *p = p.max(b.out as f32 / Q);
            }
        }
        let mut bays = Vec::with_capacity(raw_bays.len());
        for mut b in raw_bays {
            let Some(start_idx) = common::bay_start_floor(oriented, &plan.floors, b) else {
                continue;
            };
            let start_y = plan.floors[start_idx] as f32 / Q;
            if right {
                match b.side as usize {
                    FRONT | BACK => b.at = site.width - b.at,
                    LEFT => b.side = RIGHT as u8,
                    _ => b.side = LEFT as u8,
                }
            }
            if site.floors == 0 || streets & (1 << b.side) == 0 || b.mode == EffectiveBay::None {
                continue;
            }
            let p = &mut projection[b.side as usize];
            *p = p.max(b.out as f32 / Q);
            bays.push((b, start_y));
        }
        let first = plan.first() as f32 / Q;
        let roof = plan.roof() as f32 / Q;
        let roof_kind = site.extras.roof_kind();
        let access = common::top_flight_params(&plan)
            .filter(|_| !site.extras.has(ORN_SECONDARY_WING) && !matches!(roof_kind, RoofExtra::GablePeak | RoofExtra::Hipped))
            .map(|(_, _, end, from)| {
                let hatch = site.extras.roof_access_kind() == RoofAccess::Hatch && site.floors <= 2;
                let [l, r] = plan.stair;
                let [l, r] = if right {
                    [site.width - r, site.width - l]
                } else {
                    [l, r]
                };
                [
                    (l - 6) as f32 / Q,
                    (r + 6) as f32 / Q,
                    (from - 10) as f32 / Q,
                    (end + 42) as f32 / Q,
                    roof + if hatch { 0.45 } else { 2.55 },
                ]
            });
        let roof_peak = match roof_kind {
            RoofExtra::Hipped => plan.roof() + 6 + super::fittings::hipped_rise(site.extras.roof_rise_q()),
            RoofExtra::HipBand => plan.roof() + 6 + super::fittings::hip_band_rise(site.extras.roof_rise_q()),
            _ => plan.top(),
        };
        let bottom = f32::from(*site.ground_knots().iter().flatten().min().unwrap()) * 0.01;
        Self {
            origin: [dx * c + dz * s, dz * c - dx * s],
            lot: [site.width, site.depth],
            bottom: bottom.min(plan.hall as f32 / Q),
            first,
            storey: (roof - first) / site.floors.max(1) as f32,
            roof,
            rim: plan.top().max(roof_peak) as f32 / Q,
            access,
            wall: paint.body,
            deck: paint.roof,
            seed: site.seed,
            streets,
            seams: site.extras.wing_seams,
            side_ground: site.extras.side_ground_kind(),
            shop: matches!(site.house_trade(), HouseTrade::Cafe | HouseTrade::Grocery),
            projection,
            bays,
        }
    }

    pub fn heap_bytes(&self) -> usize {
        size_of::<Self>() + 2 * size_of::<usize>() + self.bays.capacity() * size_of::<(PlacedBay, f32)>()
    }

    /// Returns `[first_m, roof_m, rim_m]` in metres above `foot`.
    #[cfg(test)]
    pub fn heights(&self) -> [f32; 3] {
        [self.first, self.roof, self.rim]
    }

    pub fn bounds(&self, margin: f32) -> [f32; 6] {
        let [u, w] = self.origin;
        let [front, left, right, back] = self.projection;
        [
            u - left - margin,
            self.bottom - margin,
            w - front - margin,
            u + self.lot[0] as f32 / Q + right + margin,
            self.rim.max(self.access.map_or(self.roof, |a| a[4])) + margin,
            w + self.lot[1] as f32 / Q + back + margin,
        ]
    }

    pub fn in_lot(&self, u: f32, w: f32) -> bool {
        let a = (u - self.origin[0]) * Q;
        let o = (w - self.origin[1]) * Q;
        a >= 0. && o >= 0. && a < self.lot[0] as f32 && o < self.lot[1] as f32
    }

    pub fn kind_at(&self, (u, w): (f32, f32), y: f32, step: f32) -> Kind {
        if y < self.bottom - step {
            return 0;
        }
        let a = u - self.origin[0];
        let o = w - self.origin[1];
        let mut sides = [o, a, self.lot[0] as f32 / Q - a, self.lot[1] as f32 / Q - o];
        let along = [a, o, o, a];
        if y >= self.first {
            for &(b, start_y) in &self.bays {
                if y < start_y {
                    continue;
                }
                let i = b.side as usize;
                if sides[i] >= step {
                    continue;
                }
                let half = b.w as f32 / (2. * Q);
                let off = (along[i] - b.at as f32 / Q).abs();
                if off >= half {
                    continue;
                }
                let out = b.out as f32 / Q;
                sides[i] += match b.mode {
                    EffectiveBay::Canted => out.min(half - off),
                    EffectiveBay::Round => out * (1. - (off / half).powi(2)).sqrt(),
                    _ => out,
                };
            }
        }
        let mut side = FRONT;
        for i in 1..4 {
            if sides[i] < sides[side] {
                side = i;
            }
        }
        if sides[side] < 0. {
            return 0;
        }
        if y >= self.roof - 0.5 * step {
            if let Some([x0, x1, z0, z1, top]) = self.access
                && a >= x0
                && a < x1
                && o >= z0
                && o < z1
                && y < top + step * 0.5
            {
                return if y >= top - step * 0.5 {
                    self.deck
                } else {
                    self.wall
                };
            }
            if sides[side] < step * 0.75
                && self.seams & (1 << side) == 0
                && y < self.rim + step * 0.5
            {
                return self.wall;
            }
            return if y < self.roof + step * 0.5 {
                self.deck
            } else {
                0
            };
        }
        if sides[side] >= step || self.streets & (1 << side) == 0 {
            return self.wall;
        }
        let x = along[side];
        let level = (y - self.first) / self.storey.max(0.1);
        let ground_window = match (side, self.side_ground) {
            (FRONT, _) | (_, SideGround::Auto) => self.shop,
            (_, SideGround::Shop | SideGround::Windows) => true,
            _ => false,
        };
        let opening = if level >= 0. {
            ((level.fract() - 0.48) * self.storey).abs() <= 0.82
        } else {
            ground_window && (y - self.first + 1.9).abs() <= 0.82
        };
        if opening && (x % 3.5 - 1.75).abs() <= 0.72 {
            return distant_glass(self.seed, side, (level.floor() as i32 + 1).max(0), x);
        }
        self.wall
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::houses::{BaySpec, Cladding, record::BAY_SHAPE_SQUARE};

    #[test]
    fn outline_projection_and_access_fit_the_envelope() {
        for (i, point) in [
            (FRONT, (8., -1.19)),
            (LEFT, (-1.19, 8.)),
            (RIGHT, (19.19, 8.)),
            (BACK, (8., 22.19)),
        ] {
            let mut site = Site::level([0, 0], 0, 0);
            site.streets = 1 | (1 << i);
            site.bays.push(BaySpec {
                side: i as u8,
                shape: BAY_SHAPE_SQUARE,
                at: 320,
                w: 144,
                out: 48,
            });
            site.extras.roof_access = RoofAccess::Bulkhead as u8;
            let h = CoarseShell::new(&site);
            let [x0, _, z0, x1, y1, z1] = h.bounds(0.);
            assert!(point.0 >= x0 && point.0 < x1 && point.1 >= z0 && point.1 < z1);
            assert_ne!(h.kind_at(point, h.first + 1.5, 0.8), 0, "missing bay {i}");
            assert_eq!(h.kind_at(point, h.first - 1., 0.8), 0);
            assert!(y1 >= h.roof + 2.5);
            let exact = crate::houses::make(&site).reach();
            let pad = h.bounds(5.);
            for k in 0..3 {
                assert!(
                    pad[k] <= exact[k] && pad[k + 3] >= exact[k + 3],
                    "{pad:?} {exact:?}"
                );
            }
        }
    }

    #[test]
    fn street_glass_stops_at_party_walls_and_seams_and_paint_reaches_the_roof() {
        let mut site = Site::level([0, 0], 0, 0);
        site.extras.cladding = Cladding::Stone as u8;
        site.extras.wing_seams = 1 << LEFT;
        site.wall_ci = 42;
        let h = CoarseShell::new(&site);
        let y = h.first + 1.4;
        for step in [0.8, 1.6] {
            for i in 1..170 {
                let t = i as f32 / 10.;
                for at in [(0.05, t), (17.95, t), (t, 20.95)] {
                    assert_eq!(h.kind_at(at, y, step), kind(ROCK, 42));
                }
            }
            assert_eq!(h.kind_at((9., 14.), h.roof, step), kind(ROOFING, grey(9)));
            assert_eq!(h.kind_at((17.95, 8.), h.roof + 0.55, step), kind(ROCK, 42));
            assert_eq!(h.kind_at((0.05, 8.), h.roof + 0.55 * step, step), 0);
        }
        site.extras.wing_seams = 0;
        site.extras.side_ground = SideGround::Plain as u8;
        let plain = CoarseShell::new(&site);
        site.extras.side_ground = SideGround::Shop as u8;
        let shop = CoarseShell::new(&site);
        assert_eq!(
            material(plain.kind_at((0.1, 5.25), plain.first - 1.9, 0.8)),
            ROCK
        );
        assert_eq!(
            material(shop.kind_at((0.1, 5.25), shop.first - 1.9, 0.8)),
            GLASS
        );
    }

    #[test]
    fn distant_panes_use_surveyed_occupancy_and_dim_warm_styles() {
        let mut lit = [0; 3];
        let mut glass = [0; 3];
        for seed in 0..24 {
            let mut site = Site::level([0, 0], 0, 0);
            site.seed = seed;
            site.streets = 1;
            site.style = HouseStyle::BrickCommercial as u8;
            let shell = CoarseShell::new(&site);
            let exact = crate::houses::make(&site);
            for floor in 0..3 {
                let y = shell.first + (floor as f32 + 0.4) * shell.storey;
                for i in 0..180 {
                    let x = (i as f32 + 0.5) * 0.1;
                    for (j, k) in [
                        exact.kind_at((x, 0.15), y, 0.2),
                        exact.kind_at((x, 0.), y, 0.4),
                        shell.kind_at((x, 0.2), y, 0.8),
                    ]
                    .into_iter()
                    .enumerate()
                    {
                        if material(k) == GLASS {
                            assert!((248..=250).contains(&(k >> 8)));
                            glass[j] += 1;
                            lit[j] += i32::from(k >> 8 > 248);
                        }
                    }
                }
            }
        }
        for i in 0..3 {
            assert!(glass[i] > 500, "{glass:?}");
            let share = lit[i] as f32 / glass[i] as f32;
            assert!((0.18..0.48).contains(&share), "{lit:?}/{glass:?}");
        }
        assert!((0.3..0.5).contains(&(glass[2] as f32 / (24. * 3. * 180.))));
    }
}
