//! The pier off Marina Green where Anthropic's headquarters (`hq.rs`) and the Spark (`spark.rs`) stand (#2356): the deck they
//! share, its edges, and what both are built of. All of it is made up for this world, and stands where there is open water;
//! only the seawall it starts from is real.
//!
//! Both landmarks use one frame: `u` north, out over the bay, and `w` east, from the headquarters' middle, so that every
//! straight line of theirs runs with the world's cells, and heights over the water. Only the seawall runs askew to that.

use village_core::kinds::*;
use village_core::landmark_shapes::*;
use village_core::tree::Kind;

use crate::bridge::{Made, Told};
use crate::letters::{level_pieces, line, Outline};

/// The deck's top over the water, and the promenade's behind the seawall.
pub const DECK: f32 = 2.9;
const PROMENADE: f32 = 2.4;
/// Where the headquarters' landmark ends and the Spark's begins.
pub const SEAM: f32 = 13.0;
/// The seawall's line: how far out it is at `w` = 0, and how that goes with `w`. Within a metre of the survey for 300 m.
const SEAWALL: [f32; 2] = [-125.8, 0.1671];

pub const IVORY: Kind = kind(PLASTER, WHITE);
pub const STONE: Kind = kind(CONCRETE, grey(2));
/// The deck's own paving, in two shades (`paved`).
const PAVING: [Kind; 2] = [kind(CONCRETE, colour(2, 0)), kind(CONCRETE, grey(4))];
pub const CLAY: Kind = kind(PLASTER, colour(1, 3));
pub const CLAY_DEEP: Kind = kind(PLASTER, colour(1, 4));
pub const CLAY_PAVING: Kind = kind(BRICK, colour(1, 3));
pub const TIMBER: Kind = kind(WOOD, colour(2, 2));
pub const SLATE: Kind = kind(STEEL, grey(12));
pub const TURF: Kind = kind(GRASS, colour(6, 6));
pub const EYE: Kind = kind(STEEL, grey(14));
pub const WARM: Kind = kind(LAMP, colour(3, 0));

/// The deck's edges: its two long sides, towards the Golden Gate and towards Fort Mason, and its end in the bay.
pub const WEST: f32 = -95.0;
pub const EAST: f32 = 99.0;
pub const END: f32 = 138.0;

/// How far inside the deck's edges a place is.
pub fn inside(u: f32, w: f32) -> f32 {
    (w - WEST).min(EAST - w).min(END - u)
}

/// How far out from where the deck meets the promenade a place is: a few metres in from the seawall's lip, but for the old
/// harbour hut, which stands on that and stays as the map has it.
pub fn from_shore(u: f32, w: f32) -> f32 {
    let hut = (25.0..45.0).contains(&w);
    u - SEAWALL[0] - SEAWALL[1] * w + if hut { -0.4 } else { 3.4 }
}

/// Whether the two landmarks say what stands at a place.
pub fn ours(u: f32, w: f32) -> bool {
    from_shore(u, w) >= 0.0 && inside(u, w) >= -2.5
}

/// The deck's top, level but for the first metres from the promenade.
pub fn deck(u: f32, w: f32) -> Option<f32> {
    let level = |t: f32| PROMENADE + (DECK - PROMENADE) * t.clamp(0.0, 1.0);
    (ours(u, w) && inside(u, w) >= 0.4).then(|| level(from_shore(u, w) / 14.0) + if u < SEAM { swell(u, w) } else { 0.0 })
}

/// The smaller of two, rounded over where they are within `soft` of each other.
pub fn least(a: f32, b: f32, soft: f32) -> f32 {
    let t = (soft - (a - b).abs()).max(0.0) / soft;
    a.min(b) - t * t * soft * 0.25
}

/// How far inside the lawns on the headquarters' two sides a place is. They lie as the deck's rings do, each a piece of
/// one round the Spark, with a way through between two and a walk along the water.
pub fn lawn(u: f32, w: f32) -> f32 {
    let out = (u - crate::spark::AT).hypot(w);
    let ring = 11.0 - (((out - 80.0) / 26.0).rem_euclid(1.0) - 0.5).abs() * 26.0;
    let side = if w < 0.0 { -71.5 - w } else { w - 69.5 };
    let ends = (3.0 - u).min(u + if w < 0.0 { 94.0 } else { 116.0 });
    least(least(ring, ends, 6.0), least(side, inside(u, w) - 6.5, 6.0), 6.0)
}

/// How high a lawn swells over the deck.
fn swell(u: f32, w: f32) -> f32 {
    let t = (lawn(u, w) / 7.0).clamp(0.0, 1.0);
    1.25 * t * t * (3.0 - 2.0 * t)
}

/// The deck's paving: rings run out from the Spark over all of it, close together near it and wider apart further off, as
/// from a stone dropped in water.
pub fn paved(u: f32, w: f32) -> Kind {
    let out = (u - crate::spark::AT).hypot(w);
    PAVING[usize::from((out.sqrt() * 2.6).fract() < 0.3)]
}

/// Where along the deck's side at `w` it starts from the seawall.
pub fn side_from(w: f32) -> f32 {
    SEAWALL[0] + SEAWALL[1] * w + 0.6
}

/// Frames for the deck's edges, `a` along each: west and east, `o` east of it, and the end, `o` in from it.
pub fn edge_frames() -> [Frame; 3] {
    let along = |w: f32| Frame { origin: [0.0, w], ..Frame::FOOT };
    [along(WEST), along(EAST), Frame { origin: [END, 0.0], turn: [0.0, 1.0], ..Frame::FOOT }]
}

/// A stretch of the deck's edge: a concrete lip, timber fenders and a rail with lamps. `inward` is the side the deck is on.
pub fn edge(m: &mut Made, frame: u8, [from, to]: [f32; 2], inward: f32) {
    let (long, mid) = (to - from, (from + to) * 0.5);
    let every = |gap: f32| ((long / gap).floor() as u32).max(1);
    m.block(frame, kind(CONCRETE, grey(4)), [mid, -1.6, 0.0], [long * 0.5, 0.75], DECK + 1.72);
    m.add(frame, kind(WOOD, colour(2, 9)), TUBE, [from + 1.5, -4.0, -inward * 1.05], &[0.24, 0.24, 0.0, 7.6, 1.0]).with(THIN).each(4.5, every(4.5)).cells(1, 4);
    let rail = DECK + 0.12;
    m.block(frame, SLATE, [from + 0.5, rail, inward * 0.35], [0.035, 0.035], 1.0).with(THIN | QUARTERED).each(2.0, every(2.0)).cells(1, 2);
    for up in [0.42, 0.72] {
        m.run(frame, SLATE, [from, to], [rail + up, rail + up + 0.03], inward * 0.35, 0.015).with(THIN | QUARTERED).cells(1, 1);
    }
    m.run(frame, TIMBER, [from, to], [rail + 1.0, rail + 1.08], inward * 0.35, 0.08).with(THIN | QUARTERED).cells(1, 4);
    posts(m, frame, [from + 4.0, rail, inward * 1.5], 16.0, every(16.0));
}

/// A row of lamp posts from `at` on, `gap` metres apart.
pub fn posts(m: &mut Made, frame: u8, [a, y, o]: [f32; 3], gap: f32, count: u32) {
    m.block(frame, SLATE, [a, y, o], [0.07, 0.07], 3.4).with(THIN | QUARTERED).each(gap, count).cells(1, 4);
    m.block(frame, WARM, [a, y + 3.4, o], [0.17, 0.17], 0.42).with(THIN | QUARTERED | LIGHTS).each(gap, count).cells(1, 8);
}

impl Made {
    /// What outlines hold between them, `size` times as large and `at` a place along and up, `half` as deep each way about
    /// `o`. `way` is -1 where they are read from the frame's other side.
    pub fn prism(&mut self, frame: u8, kind: Kind, part: &[Outline], [a, y]: [f32; 2], size: f32, way: f32, [o, half]: [f32; 2], flags: u16) {
        for [y0, y1, l0, r0, l1, r1] in level_pieces(part) {
            let (foot, head) = ((l0 + r0) * 0.5, (l1 + r1) * 0.5);
            let p = [(r0 - l0) * 0.5 * size, half, (r1 - l1) * 0.5 * size, half, (y1 - y0) * size, 0.0, (head - foot) * size * way, 0.0];
            self.add(frame, kind, BOX, [a + foot * size * way, y + y0 * size, o], &p).with(flags);
        }
    }

    /// Words `size` high from `at` on, or about it where `middle`. How long they came out.
    pub fn words(&mut self, frame: u8, kind: Kind, text: &str, at: [f32; 2], size: f32, way: f32, depth: [f32; 2], middle: bool, cells: [u16; 2]) -> f32 {
        let line = line(text);
        let long = line.long * size;
        let first = self.0.len();
        let from = if middle { at[0] - way * long * 0.5 } else { at[0] };
        for (off, part) in &line.parts {
            self.prism(frame, kind, part, [from + way * off * size, at[1]], size, way, depth, QUARTERED);
        }
        for shape in &mut self.0[first..] {
            shape.cells(cells[0], cells[1]);
        }
        long
    }

    /// Words told in square stones `stone` metres wide, for cells of 40 cm and more: strokes thinner than a cell come and go
    /// from letter to letter there, and stones laid on the world's own cells do not. `at` is where the line begins, along
    /// and up.
    pub fn stones(&mut self, frame: u8, kind: Kind, text: &str, at: [f32; 2], stone: f32, way: f32, [o, half]: [f32; 2]) {
        for (row, runs) in crate::letters::stones(text).iter().enumerate() {
            for [from, to] in runs {
                let mid = at[0] + way * (from + to) * 0.5 * stone;
                self.block(frame, kind, [mid, at[1] + row as f32 * stone, o], [(to - from) * 0.5 * stone, half], stone).cells(4, 16);
            }
        }
    }

    /// The small square creature that lives here: `s` metres to a unit, looking the way `face` is across the frame.
    pub fn critter(&mut self, frame: u8, kind: Kind, [a, y, o]: [f32; 3], s: f32, face: f32) {
        self.block(frame, kind, [a, y + 0.42 * s, o], [0.9 * s, 0.5 * s], 1.18 * s);
        self.block(frame, kind, [a, y + 0.8 * s, o], [1.22 * s, 0.34 * s], 0.36 * s);
        for side in [-0.74, 0.46] {
            self.block(frame, kind, [a + side * s, y, o], [0.11 * s, 0.3 * s], 0.45 * s).each(0.28 * s, 2);
        }
        self.block(frame, EYE, [a - 0.42 * s, y + 0.98 * s, o + face * 0.48 * s], [0.1 * s, 0.05 * s], 0.3 * s).each(0.84 * s, 2);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::heroes::{ANTHROPIC_HQ, THE_SPARK};
    use crate::spark::AT;
    use crate::{bake_landmark, SF_JOBS};
    use village_core::landmarks::LandmarkPack;

    /// Both landmarks as they ship, asked in the pier's frame.
    struct Pier([LandmarkPack; 2]);

    impl Pier {
        fn new() -> Self {
            Self([ANTHROPIC_HQ, THE_SPARK].map(|id| bake_landmark(SF_JOBS.iter().find(|j| j.id == id).expect("a landmark of ours"))))
        }

        fn of(&self, u: f32) -> (&LandmarkPack, f32) {
            if u < SEAM { (&self.0[0], u) } else { (&self.0[1], u - AT) }
        }

        fn kind(&self, u: f32, y: f32, w: f32, cell: f32) -> Kind {
            let (pack, u) = self.of(u);
            pack.kind_at_world(u, y, y - DECK, w, cell, [1.0, 0.0])
        }

        fn ground(&self, u: f32, w: f32) -> Option<f32> {
            let (pack, u) = self.of(u);
            pack.tread_at(u, w)
        }

        fn paving(&self, u: f32, w: f32) -> Option<Kind> {
            let (pack, u) = self.of(u);
            pack.surface_at(u, w)
        }

        /// Whether one stands at a place: something underfoot within a step of `y`, and two metres clear over it. How high.
        fn stand(&self, u: f32, y: f32, w: f32) -> f32 {
            let clear = |from: f32| (0..20).all(|i| self.kind(u, from + 0.05 + i as f32 * 0.1, w, 0.1) == 0);
            let holds = |at: f32| self.kind(u, at - 0.05, w, 0.1) != 0 || self.ground(u, w).is_some_and(|g| (g - at).abs() < 0.06);
            (-4..=4)
                .map(|i| ((y * 10.0).round() + i as f32) * 0.1)
                .rfind(|&at| holds(at) && clear(at))
                .unwrap_or_else(|| panic!("no way on at u {u} w {w} from {y} m"))
        }

        /// Walks from place to place in steps of 20 cm; no step of it is higher than 40 cm. How high it ends.
        fn walk(&self, from: f32, way: &[[f32; 2]]) -> f32 {
            let mut y = from;
            for leg in way.windows(2) {
                let (du, dw) = (leg[1][0] - leg[0][0], leg[1][1] - leg[0][1]);
                let steps = (du.hypot(dw) / 0.2).ceil();
                for i in 0..=steps as i32 {
                    let t = i as f32 / steps;
                    y = self.stand(leg[0][0] + du * t, y, leg[0][1] + dw * t);
                }
            }
            y
        }
    }

    #[test]
    fn one_can_walk_from_the_promenade_through_the_reading_room_to_the_spark_and_up_to_the_roof() {
        let pier = Pier::new();
        // Straight in under the arch, round the stone at the head of the water, and to the seats about the pool.
        let y = pier.walk(PROMENADE, &[[-121.5, 0.0], [18.0, 0.0], [18.0, 8.0], [46.0, 8.0], [54.5, 17.0], [61.5, 13.0]]);
        assert!((y - DECK).abs() < 0.11, "{y}");
        // Over the small bridge, in under the Spark and out again over the stones.
        let y = pier.walk(DECK, &[[AT + 30.0, 0.0], [AT, 0.0], [AT + 3.5, 0.0], [AT + 3.5, 28.0]]);
        assert!((y - DECK).abs() < 0.11, "{y}");
        // Out of the reading room into each wing, by each of its three doors.
        for u in [-76.0, -44.0, -12.0] {
            for side in [-1.0, 1.0] {
                pier.walk(DECK, &[[u, 0.0], [u, side * 14.0]]);
            }
        }
        // By the stair on the bay side from page to page, up to the roof, and to the bench that looks at the bridge.
        let roof = crate::hq::climb(|from, way| pier.walk(from, way));
        assert!((roof - 39.4).abs() < 0.11, "the stair comes to {roof} m");
    }

    #[test]
    fn what_makes_them_out_from_afar_is_there_in_every_cell_size() {
        let pier = Pier::new();
        for cell in [0.1f32, 0.2, 0.4, 0.8, 1.6] {
            for [u, y, w] in crate::spark::middles() {
                assert_ne!(pier.kind(u, y, w, cell), 0, "a stroke of the Spark at {y} m, w {w}, in cells of {cell} m");
            }
            // The arch stays open from end to end, and one sees the Spark through it.
            for u in (-97..35).step_by(3) {
                assert_eq!(pier.kind(u as f32, DECK + 6.0, 0.0, cell), 0, "the reading room at u {u} in cells of {cell} m");
            }
        }
    }

    /// The far model draws a landmark from its faces alone. The review of #2377 found the pier missing from it: from over
    /// the bay the buildings stood on open water.
    #[test]
    fn the_far_model_has_the_deck_and_the_trees_on_it() {
        use village_core::landmarks::{encode_bundle, faces, faces_at, load};
        let pier = Pier::new();
        assert_eq!(load(&encode_bundle(&pier.0)), 2);
        for step in [4, 8] {
            let s = step as f32 * 0.1;
            // Tops of cells over a rectangle, 16 m deep from under the water: which of its columns have one near the deck.
            let tops = |id: u32, u: f32, w: f32, n: i32, low: f32, high: f32| {
                let words = faces(id, step, [(u / s) as i32, (-4.0 / s) as i32, (w / s) as i32], [n, (20.0 / s) as i32, n]);
                let faces = unsafe { std::slice::from_raw_parts(faces_at(), words) };
                let mut columns = vec![false; (n * n) as usize];
                for f in faces.chunks_exact(2) {
                    let (x, y, z) = (f[0] & 1023, f[0] >> 10 & 1023, f[0] >> 20);
                    let top = -4.0 + (y + 1) as f32 * s;
                    if f[1] >> 8 & 7 == 0b101 && (low..=high).contains(&top) {
                        (x..x + (f[1] & 255)).for_each(|x| columns[(z * n as u32 + x) as usize] = true);
                    }
                }
                columns.iter().filter(|&&c| c).count() as f32 / columns.len() as f32
            };
            assert!(tops(ANTHROPIC_HQ, -10.0, 60.0, 16, DECK - s, DECK + s + 1.3) > 0.95, "the deck before the headquarters in cells of {step} dm");
            assert!(tops(THE_SPARK, 22.0 - (AT - SEAM), 10.0, 16, DECK - s, DECK + s) > 0.95, "the deck round the Spark in cells of {step} dm");
        }
        // Leaves two metres over the deck: a crown, not a bed.
        let words = faces(ANTHROPIC_HQ, 8, [-160, 6, -122], [180, 12, 250]);
        let crowns = unsafe { std::slice::from_raw_parts(faces_at(), words) }.chunks_exact(2).filter(|f| f[1] >> 16 & 15 == u32::from(village_core::kinds::LEAVES)).count();
        assert!(crowns > 500, "{crowns} faces of leaf");
        village_core::landmarks::clear();
    }

    #[test]
    fn the_harbour_hut_keeps_its_place_and_every_lamp_that_lights_hangs_where_it_is_told() {
        let pier = Pier::new();
        for u in -132..=-121 {
            for w in 28..=42 {
                let (u, w) = (u as f32, w as f32);
                if from_shore(u, w) < 0.0 {
                    let [hq, _] = &pier.0;
                    assert!(hq.tread_at(u, w).is_none() && !hq.owns(u, 4.0, w) && pier.kind(u, 4.0, w, 0.1) == 0, "ours at u {u} w {w}");
                }
            }
        }
        for (pack, at_least) in pier.0.iter().zip([30, 24]) {
            let shapes = pack.shapes.as_ref().expect("told in shapes");
            let lamps: Vec<_> = (0..).map_while(|i| shapes.lamp(i)).collect();
            assert!(lamps.len() >= at_least, "{} lamps", lamps.len());
            for [u, y, w, _] in lamps {
                // (A ring of light is told by its middle.)
                let lit = |off: i32| pack.kind_at_world(u + off as f32 * 0.1, y, y - DECK, w, 0.1, [1.0, 0.0]) & 15 == Kind::from(LAMP);
                assert!((0..16).any(lit), "the lamp at ({u}, {y}, {w})");
            }
        }
    }

    #[test]
    fn the_pool_is_water_somebody_built() {
        let pier = Pier::new();
        for [u, w] in [[AT - 40.0, 0.0], [AT - 15.0, 8.0], [AT + 15.0, -8.0], [AT, 20.0]] {
            let kind = pier.paving(u, w).expect("paved");
            assert_eq!((kind & 15, kind & POLISHED), (Kind::from(WATER), POLISHED), "u {u} w {w}");
            assert!(pier.ground(u, w).is_some_and(|y| y < DECK), "the water's face lies under the deck");
        }
    }
}
