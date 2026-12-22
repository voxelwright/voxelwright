//! The Golden Gate Bridge as exact shapes (#2325): what `heroes.rs` says of its line, its roadway and its cables, and
//! here what it is made of, for the core to ask at any cell size (`village_core::landmark_shapes`). A 40 cm brick bake of
//! it had stairs for a road and lost its railings, its flutes and every other hanger.
//!
//! Published figures as in `heroes.rs`; the towers' stepped legs, pleated struts and haunches, the balconies round the
//! legs, the hanger pairs with their cable bands, the lamp standards, the fluted pylons and the Fort Point arch are placed
//! from photographs, not surveyed.
//!
//! Shapes are painted in order, the last on top. What is `MIRROR`ed stands at both towers or on both sides.

use std::sync::OnceLock;

use village_core::kinds::*;
use village_core::landmark_shapes::*;
use village_core::tree::Kind;

use crate::heroes::{
    gg_cable, gg_line, gg_road, smooth01, GG_ABUTMENT, GG_MOUTH_OUT, GG_MOUTH_U, GG_NORTH, GG_PANEL, GG_PLANE, GG_PLAZA_FALL, GG_PLAZA_FALL_RUN,
    GG_PYLON, GG_SOUTH, GG_TOWER, GT_BAR, GT_BAR_FACE, GT_BAR_TOP, GT_CLOSE, GT_CLOSE_HALF, GT_D, GT_DIR, GT_FONT, GT_INK, GT_JERSEY, GT_ORANGE, GT_P0W,
    GT_REACH_U, GT_RI, GT_RO, GT_WHITE,
};

/// International Orange, and the same steel where a recess keeps it in its own shade.
pub const ORANGE: Kind = kind(STEEL, colour(1, 4));
const RECESS: Kind = kind(STEEL, colour(1, 5));
const STONE: Kind = kind(CONCRETE, grey(5));
const YELLOW: Kind = kind(PLASTER, colour(3, 4));
const WHITE_LINE: Kind = kind(PLASTER, WHITE);
/// The lamps of the roadway, sodium amber, and the red ones that warn aircraft.
const AMBER: Kind = kind(LAMP, colour(3, 2));
const BEACON: Kind = kind(LAMP, colour(0, 3));

const BOTH: u16 = MIRROR_A | MIRROR_O;

// The frames the shapes stand in.
/// The bridge's own: along it, across it, heights over the water.
const FOOT: u8 = 0;
/// Along the roadway and off 101's middle line, heights over the roadway.
const ROAD: u8 = 1;
/// Across the bridge first: what repeats from leg to leg. `o` is how far along the bridge, the other way.
const CROSS: u8 = 2;
/// As FOOT, heights over the main cable's middle.
const CABLE: u8 = 3;
/// The Marin turning bay's: along 101 from the landing, heights over the roadway.
const BAY: u8 = 4;
/// Its sign's face, its closure's line and the Toll Plaza mouths' line: along each, `o` towards who drives up to it.
const SIGN: u8 = 5;
const CLOSURE: u8 = 6;
const MOUTH: u8 = 7;

/// The roadway's own shapes run this far past the north landing, square to it, under the connector that turns away.
const LAP: f32 = 17.0;
/// Half the deck's width to its fascia, and to where the asphalt ends at the kerb rail.
const EDGE: f32 = 14.2;
const KERB: f32 = 10.55;
const HANGER: f32 = 15.24;
/// How far apart the red lights along a cable are.
const CABLE_LIGHT_STEP: f32 = HANGER * 8.0;
/// The lamp standards, every third hanger on each side, one side half way between the other's.
pub const LAMP_STEP: f32 = 45.72;
/// Where the first is on the ocean side and on the bay side, how many a side, how high a lamp is over the roadway and how
/// far from its middle.
pub const LAMP_FIRST: [f32; 2] = [GG_SOUTH + 24.0, GG_SOUTH + 24.0 + LAMP_STEP * 0.5];
pub const LAMP_COUNT: u32 = 59;
pub const LAMP_HIGH: f32 = 8.9;
pub const LAMP_OUT: f32 = 8.9;

/// A leg from its pier to its top: from, to, and half its size across the bridge and along it. Each tier draws in to the
/// next over a chamfered shoulder.
const LEG: [(f32, f32, f32, f32); 6] = [
    (13.0, 21.0, 4.95, 8.1),
    (21.0, 74.0, 4.3, 7.3),
    (74.0, 123.5, 4.0, 6.6),
    (123.5, 163.5, 3.5, 5.8),
    (163.5, 195.5, 3.0, 5.0),
    (195.5, 224.0, 2.5, 4.3),
];
const SHOULDER: f32 = 2.6;
/// The four struts over the roadway: foot, head, half how deep along the bridge, and how large its haunches are.
const STRUTS: [(f32, f32, f32, f32); 4] = [(109.5, 122.0, 3.9, 1.0), (150.5, 162.0, 3.5, 0.8), (184.0, 194.0, 3.1, 0.66), (214.0, 223.5, 2.8, 0.55)];

pub(crate) struct Made(pub(crate) Vec<Shape>);

impl Made {
    pub(crate) fn add(&mut self, frame: u8, kind: Kind, form: u8, at: [f32; 3], p: &[f32]) -> &mut Shape {
        let mut all = [0.0; 8];
        all[..p.len()].copy_from_slice(p);
        self.0.push(Shape { kind, form, frame, flags: 0, cells: [1, 16], count: 1, every: 0.0, at, p: all });
        self.0.last_mut().expect("just pushed")
    }

    /// What was made from shape `first` on is told in quarter cells however near, but for what cuts, the great blocks and
    /// the roadway with all that is painted on it: the page lays that on the deck itself (`page/march/span.ts`), and a
    /// line rounded to a quarter cell would stand proud of the blacktop, which is rounded to a whole one.
    fn fine(&mut self, first: usize) {
        for shape in &mut self.0[first..] {
            let roadway = shape.flags & TOP != 0 && shape.at[1] == -0.3 && shape.at[2] < GG_PLANE;
            if shape.kind != 0 && !roadway && !(shape.form == BOX && (shape.p[4] > 9.0 || shape.p[0].min(shape.p[1]) > 3.0)) {
                shape.flags |= QUARTERED;
            }
        }
    }

    /// A plain box: its middle along and across, where it stands and how high, half its size along and across.
    pub(crate) fn block(&mut self, frame: u8, kind: Kind, at: [f32; 3], half: [f32; 2], high: f32) -> &mut Shape {
        self.add(frame, kind, BOX, at, &[half[0], half[1], half[0], half[1], high])
    }

    /// A box from `a0` to `a1` along, `o` across its middle, from `y0` to `y1`.
    pub(crate) fn run(&mut self, frame: u8, kind: Kind, [a0, a1]: [f32; 2], [y0, y1]: [f32; 2], o: f32, half_o: f32) -> &mut Shape {
        self.block(frame, kind, [(a0 + a1) * 0.5, y0, o], [(a1 - a0) * 0.5, half_o], y1 - y0)
    }

    /// A member from one place to another, its section's half width and half depth.
    pub(crate) fn bar(&mut self, frame: u8, kind: Kind, from: [f32; 3], to: [f32; 3], half: [f32; 2]) -> &mut Shape {
        self.add(frame, kind, BAR, from, &[to[0] - from[0], to[1] - from[1], to[2] - from[2], half[0], half[1]]).with(THIN)
    }
}

pub(crate) trait Told {
    fn with(&mut self, flags: u16) -> &mut Self;
    fn cells(&mut self, from: u16, to: u16) -> &mut Self;
    fn each(&mut self, every: f32, count: u32) -> &mut Self;
}

impl Told for Shape {
    fn with(&mut self, flags: u16) -> &mut Self {
        self.flags |= flags;
        self
    }
    fn cells(&mut self, from: u16, to: u16) -> &mut Self {
        self.cells = [from, to];
        self
    }
    fn each(&mut self, every: f32, count: u32) -> &mut Self {
        (self.every, self.count) = (every, count);
        self
    }
}

/// The bridge, once.
pub fn golden_gate() -> &'static LandmarkShapes {
    static MADE: OnceLock<LandmarkShapes> = OnceLock::new();
    MADE.get_or_init(|| LandmarkShapes::new(guides(), frames(), shapes()).and_then(|s| s.lit(lights())).expect("the bridge's shapes are valid"))
}

/// The six uprights that are floodlit: along the bridge, their foot, their top, half their size across and along it, and
/// how strong their light is. The towers' lights stand at their piers and on the roadway; the pylons' are fainter.
const UPRIGHTS: [(f32, f32, f32, f32); 6] =
    [(-GG_TOWER, 13.0, 0.0, 1.0), (GG_TOWER, 13.0, 0.0, 1.0), (-GG_PYLON, 24.0, 17.0, 0.4), (GG_PYLON, 24.0, 17.0, 0.4), (-1085.0, 40.0, 14.0, 0.4), (1050.0, 50.0, 14.0, 0.4)];

/// How the bridge is lit by night, as `page/march/span-light.ts` reads it: the lamp standards (where the first is on
/// each side, how far apart, how many a side, how high over the roadway, how far from its middle), from where to where
/// the roadway is lit, the uprights, and the red lights.
fn lights() -> Vec<f32> {
    let mut out = vec![LAMP_FIRST[0], LAMP_FIRST[1], LAMP_STEP, LAMP_COUNT as f32, LAMP_HIGH, LAMP_OUT, GG_SOUTH, GG_NORTH];
    for (u, foot, over, strength) in UPRIGHTS {
        let tower = u.abs() == GG_TOWER;
        let top = if tower { 227.0 } else { gg_road(u) + over };
        out.extend([u, foot, top, if tower { 18.7 } else { 22.3 }, if tower { 8.1 } else { 5.4 }, strength]);
    }
    // The red lights that warn aircraft: how far across they stand, then where each is and how high.
    out.push(GG_PLANE);
    for u in [-GG_TOWER, GG_TOWER] {
        out.extend([u, 228.45]);
    }
    for i in -4..=4 {
        let u = i as f32 * CABLE_LIGHT_STEP;
        out.extend([u, gg_cable(u).map_or(0.0, |c| c.0) + 0.7]);
    }
    out
}

fn guides() -> Vec<Guide> {
    let along = |from: f32, to: f32, du: f32, knot: &dyn Fn(f32) -> GuideKnot| Guide {
        u0: from,
        du,
        knots: (0..=((to - from) / du).ceil() as usize).map(|i| knot(from + i as f32 * du)).collect(),
    };
    let road = |u: f32| {
        let (centre, turn) = gg_line(u);
        GuideKnot { centre, turn, y: gg_road(u), fall: -GG_PLAZA_FALL * (1.0 - smooth01((u - GG_SOUTH) / GG_PLAZA_FALL_RUN)) }
    };
    let cable = |u: f32| GuideKnot { y: gg_cable(u.clamp(-GG_PYLON - 149.0, GG_PYLON + 149.0)).map_or(0.0, |c| c.0), ..GuideKnot::default() };
    vec![along(GG_SOUTH, GT_REACH_U, 1.0, &road), along(-GG_PYLON - 149.0, GG_PYLON + 149.0, 2.0, &cable)]
}

fn frames() -> Vec<Frame> {
    let (mouth, turn) = gg_line(GG_MOUTH_U);
    let long = (1.0 + turn * turn).sqrt();
    let ahead = |along: f32| [GG_NORTH + along * GT_DIR.0, GT_P0W + along * GT_DIR.1];
    vec![
        Frame::FOOT,
        Frame { height: OVER_GUIDE, follows: true, ..Frame::FOOT },
        Frame { turn: [0.0, 1.0], ..Frame::FOOT },
        Frame { height: OVER_GUIDE, guide: 1, ..Frame::FOOT },
        Frame { height: OVER_GUIDE, origin: [GG_NORTH, GT_P0W], turn: [GT_DIR.0, GT_DIR.1], ..Frame::FOOT },
        Frame { height: OVER_GUIDE, origin: ahead(GT_D - 2.0), turn: [-GT_DIR.1, GT_DIR.0], ..Frame::FOOT },
        Frame { height: OVER_GROUND, origin: ahead(GT_D + GT_RO + GT_CLOSE), turn: [-GT_DIR.1, GT_DIR.0], ..Frame::FOOT },
        Frame { height: OVER_GROUND, origin: [GG_MOUTH_U, mouth], turn: [-turn / long, 1.0 / long], ..Frame::FOOT },
    ]
}

fn shapes() -> Vec<Shape> {
    let mut m = Made(Vec::new());
    hangers(&mut m);
    truss(&mut m);
    ashore(&mut m);
    fort_point_arch(&mut m);
    pylons(&mut m);
    let first = m.0.len();
    roadway(&mut m);
    lamps(&mut m);
    balconies(&mut m);
    m.fine(first);
    towers(&mut m);
    let first = m.0.len();
    cables(&mut m);
    m.fine(first);
    turnaround(&mut m);
    mouths(&mut m);
    m.0
}

/// The hangers, each a pair of ropes, from the cable down past the roadway; what is under the roadway is cut again.
fn hangers(m: &mut Made) {
    // The main span's, tower to tower, and the side spans'.
    for (first, count, flags) in [(-41.0 * HANGER, 83, MIRROR_O), (GG_TOWER + HANGER, 22, BOTH)] {
        for off in [-0.2, 0.2] {
            m.block(CABLE, ORANGE, [first + off, -160.0, GG_PLANE], [0.04, 0.04], 160.0).with(flags | THIN | BOLD | QUARTERED).each(HANGER, count).cells(1, 1);
        }
        m.block(CABLE, ORANGE, [first, -160.0, GG_PLANE], [0.1, 0.1], 160.0).with(flags | THIN | BOLD | QUARTERED).each(HANGER, count).cells(2, 8);
        // In the coarsest cells every other one, the main span's counted from its middle: a rope there is a cell 1.6 m thick.
        let far = first + if flags == MIRROR_O { HANGER } else { 0.0 };
        m.block(CABLE, ORANGE, [far, -160.0, GG_PLANE], [0.1, 0.1], 160.0).with(flags | THIN).each(HANGER * 2.0, count / 2).cells(16, 16);
    }
    m.block(ROAD, 0, [0.0, -200.0, GG_PLANE], [GG_PYLON, 2.5], 199.5).with(MIRROR_O);
}

/// The stiffening truss in each cable's plane, and the floor beams and laterals between the two.
fn truss(m: &mut Made) {
    let (from, to) = (GG_SOUTH + GG_ABUTMENT - 1.0, GG_NORTH - GG_ABUTMENT * 0.5 + 1.0);
    let (first, last) = ((from / GG_PANEL).ceil(), (to / GG_PANEL).floor());
    let panels = (last - first) as u32;
    let at = first * GG_PANEL;
    for (y, half) in [(-1.45, 0.36), (-8.0, 0.42)] {
        m.run(ROAD, ORANGE, [from, to], [y, y + 0.85], GG_PLANE, half).with(MIRROR_O | THIN);
    }
    m.block(ROAD, ORANGE, [at, -7.6, GG_PLANE], [0.2, 0.26], 6.6).with(MIRROR_O | THIN).each(GG_PANEL, panels + 1).cells(1, 8);
    for (start, low, high) in [(at, -7.4, -1.2), (at + GG_PANEL, -1.2, -7.4)] {
        m.bar(ROAD, ORANGE, [start, low, GG_PLANE], [start + GG_PANEL, high, GG_PLANE], [0.26, 0.28]).with(MIRROR_O).each(GG_PANEL * 2.0, panels / 2);
    }
    // Plates where the diagonals meet the chords.
    m.block(ROAD, ORANGE, [at, -7.9, GG_PLANE], [0.85, 0.36], 1.3).with(MIRROR_O).each(GG_PANEL * 2.0, panels / 2 + 1).cells(1, 2);
    m.block(ROAD, ORANGE, [at + GG_PANEL, -1.9, GG_PLANE], [0.85, 0.36], 1.2).with(MIRROR_O).each(GG_PANEL * 2.0, panels / 2).cells(1, 2);
    // Under the roadway: a deep beam across at every panel, a strut at the lower chords, stringers, and a brace that
    // leans one way and then the other.
    m.block(ROAD, ORANGE, [at, -2.7, 0.0], [0.2, GG_PLANE], 1.8).with(THIN).each(GG_PANEL, panels + 1).cells(1, 8);
    m.block(ROAD, ORANGE, [at, -7.95, 0.0], [0.24, GG_PLANE], 0.6).with(THIN).each(GG_PANEL, panels + 1).cells(1, 8);
    for o in [2.4, 6.0, 9.6] {
        m.run(ROAD, RECESS, [from, to], [-1.6, -1.0], o, 0.14).with(MIRROR_O | THIN).cells(1, 4);
    }
    for (start, o) in [(at, -GG_PLANE), (at + GG_PANEL, GG_PLANE)] {
        m.bar(ROAD, ORANGE, [start, -7.65, o], [start + GG_PANEL, -7.65, -o], [0.2, 0.2]).each(GG_PANEL * 2.0, panels / 2).cells(1, 4);
    }
}

/// What carries the roadway past the cables: the anchorages, the approaches' bents, and an abutment at each landing.
fn ashore(m: &mut Made) {
    for (from, to) in [(-1150.0, -1091.0), (1056.0, 1110.0)] {
        m.run(ROAD, STONE, [from, to], [-110.0, -8.6], 0.0, 20.0);
        // Pilasters down its sides under a cornice.
        m.run(ROAD, STONE, [from - 0.6, to + 0.6], [-10.6, -8.6], 0.0, 20.8);
        m.run(ROAD, kind(CONCRETE, grey(6)), [from - 0.3, to + 0.3], [-12.0, -11.2], 0.0, 20.4).cells(1, 8);
        let bays = ((to - from) / 7.0).floor();
        let every = (to - from - 2.4) / bays;
        m.block(ROAD, STONE, [from + 1.2, -110.0, 20.0], [1.2, 0.7], 100.0).with(MIRROR_O).each(every, bays as u32 + 1);
    }
    for (first, count) in [(-1245.2, 3), (1129.0, 7)] {
        let (every, pair) = (5.0 * GG_PANEL, GG_PANEL);
        for off in [0.0, pair] {
            // Two legs, spreading, with struts and crossed braces between them.
            m.bar(ROAD, ORANGE, [first + off, -8.0, 9.2], [first + off, -66.0, 13.0], [0.45, 0.45]).with(MIRROR_O).each(every, count);
            for k in 0..4 {
                let (top, foot) = (-8.6 - 14.0 * k as f32, -22.6 - 14.0 * k as f32);
                let half = |y: f32| 9.2 + 3.8 * (-8.0 - y) / 58.0;
                m.block(ROAD, ORANGE, [first + off, foot, 0.0], [0.24, half(foot)], 0.5).with(THIN).each(every, count).cells(1, 8);
                let middle = [first + off, (top + foot) * 0.5, 0.0];
                m.bar(ROAD, ORANGE, middle, [first + off, top, half(top)], [0.2, 0.22]).with(MIRROR_O).each(every, count).cells(1, 8);
                m.bar(ROAD, ORANGE, middle, [first + off, foot, half(foot)], [0.2, 0.22]).with(MIRROR_O).each(every, count).cells(1, 8);
            }
        }
        for k in 0..4 {
            let (top, foot) = (-8.6 - 14.0 * k as f32, -22.6 - 14.0 * k as f32);
            let out = |y: f32| 9.2 + 3.8 * (-8.0 - y) / 58.0;
            m.block(ROAD, ORANGE, [first + pair * 0.5, foot, out(foot)], [pair * 0.5, 0.22], 0.45).with(MIRROR_O | THIN).each(every, count).cells(1, 8);
            m.bar(ROAD, ORANGE, [first, top, out(top)], [first + pair, foot, out(foot)], [0.18, 0.2]).with(MIRROR_O).each(every, count).cells(1, 4);
            m.bar(ROAD, ORANGE, [first, foot, out(foot)], [first + pair, top, out(top)], [0.18, 0.2]).with(MIRROR_O).each(every, count).cells(1, 4);
        }
    }
}

/// Fort Point's arch: two lattice ribs between the south pylons, columns from them up to the truss.
fn fort_point_arch(m: &mut Made) {
    const MIDDLE: f32 = -1034.0;
    const HALF: f32 = 46.0;
    const RIB: f32 = 12.2;
    let road = gg_road(MIDDLE);
    let top = |x: f32| road - 10.0 - 26.0 * (x / HALF) * (x / HALF);
    let low = |x: f32| road - 13.4 - 28.0 * (x / HALF) * (x / HALF);
    for (y, rise) in [(road - 10.0, 26.0), (road - 13.4, 28.0)] {
        m.add(FOOT, ORANGE, CURVE, [MIDDLE, y, RIB], &[HALF, 0.0, -rise / (HALF * HALF), 0.5, 0.45]).with(MIRROR_O | THIN);
    }
    let step = HALF / 6.0;
    for k in -6..=6 {
        let x = k as f32 * step;
        let deck = gg_road(MIDDLE + x) - 7.6;
        m.block(FOOT, ORANGE, [MIDDLE + x, low(x), RIB], [0.34, 0.4], deck - low(x)).with(MIRROR_O | THIN);
        for y in [top(x), low(x)] {
            m.block(FOOT, ORANGE, [MIDDLE + x, y - 0.25, 0.0], [0.2, RIB], 0.5).with(THIN).cells(1, 8);
        }
        if k == 6 {
            continue;
        }
        let next = x + step;
        let (from, to) = if k < 0 { (top(x), low(next)) } else { (low(x), top(next)) };
        m.bar(FOOT, ORANGE, [MIDDLE + x, from, RIB], [MIDDLE + next, to, RIB], [0.22, 0.24]).with(MIRROR_O).cells(1, 8);
        // Braces between the columns where they are tall, a storey at a time.
        let (floor, roof) = (top(x).max(top(next)), deck.min(gg_road(MIDDLE + next) - 7.6));
        let storeys = ((roof - floor) / 7.0).floor() as i32;
        for storey in 0..storeys {
            let high = (roof - floor) / storeys as f32;
            let (y0, y1) = (floor + high * storey as f32, floor + high * (storey + 1) as f32);
            m.bar(FOOT, ORANGE, [MIDDLE + x, y0, RIB], [MIDDLE + next, y1, RIB], [0.16, 0.18]).with(MIRROR_O).cells(1, 8);
            m.bar(FOOT, ORANGE, [MIDDLE + x, y1, RIB], [MIDDLE + next, y0, RIB], [0.16, 0.18]).with(MIRROR_O).cells(1, 8);
            m.run(FOOT, ORANGE, [MIDDLE + x, MIDDLE + next], [y0 - 0.2, y0 + 0.2], RIB, 0.2).with(MIRROR_O | THIN).cells(1, 8);
        }
    }
}

/// The concrete pylons, a pair where each side span ends and a pair beyond: fluted shafts beside the roadway, stepped in
/// at their tops as the towers are.
fn pylons(m: &mut Made) {
    const OUT: f32 = 18.2;
    for (u, over) in [(-GG_PYLON, 17.0), (-1085.0, 14.0), (GG_PYLON, 17.0), (1050.0, 14.0)] {
        let road = gg_road(u);
        let mut from = -30.0;
        for (to, half_a, half_o) in [(road - 13.0, 5.4, 4.1), (road + over - 5.0, 4.6, 3.4), (road + over - 2.3, 3.9, 2.8), (road + over, 3.1, 2.1)] {
            m.block(FOOT, STONE, [u, from, OUT], [half_a, half_o], to - from).with(MIRROR_O);
            from = to;
        }
        // The flutes: three down each face, from under the steps to under the roadway.
        let (low, high) = (road - 11.5, road + over - 6.2);
        for side in [-1.0, 1.0] {
            for (kind, deep, cells) in [(0, 0.4, [1, 4]), (kind(CONCRETE, grey(7)), 0.3, [8, 8])] {
                m.block(FOOT, kind, [u - 1.7, low, OUT + side * (3.4 - deep * 0.5)], [0.3, deep * 0.5], high - low).with(MIRROR_O).each(1.7, 3).cells(cells[0], cells[1]);
                m.block(CROSS, kind, [OUT - 1.2, low, -u + side * (4.6 - deep * 0.5)], [0.28, deep * 0.5], high - low).with(MIRROR_A).each(1.2, 3).cells(cells[0], cells[1]);
            }
        }
        // Under the roadway a wall joins the two, open below.
        m.block(FOOT, STONE, [u, -30.0, 0.0], [2.8, OUT], road - 8.4 + 30.0);
        m.block(FOOT, 0, [u, 18.0, 0.0], [3.2, 7.4], (road - 17.0 - 18.0).max(1.0));
    }
}

/// The deck's top, its paint, its barriers and its rails.
fn roadway(m: &mut Made) {
    let all = [GG_SOUTH, GG_NORTH + LAP];
    m.run(ROAD, RECESS, all, [-1.0, -0.3], 0.0, EDGE - 0.1).cells(1, 8);
    for (from, to, deep) in [(GG_SOUTH, GG_SOUTH + GG_ABUTMENT, 24.0), (GG_NORTH - GG_ABUTMENT * 0.5, GG_NORTH + LAP, 16.0)] {
        m.run(ROAD, STONE, [from, to], [-deep, -0.3], 0.0, EDGE);
    }
    m.run(ROAD, STONE, all, [-0.3, 0.0], 0.0, EDGE).with(THIN | TOP);
    m.run(ROAD, ORANGE, all, [-1.15, 0.12], EDGE, 0.16).with(MIRROR_O | THIN);
    m.run(ROAD, kind(ASPHALT, OWN), all, [-0.3, 0.0], 0.0, KERB - 0.15).with(THIN | TOP);
    let line = |m: &mut Made, kind: Kind, o: f32, half: f32| {
        m.run(ROAD, kind, all, [-0.3, 0.0], o, half).with(MIRROR_O | THIN | TOP | PAINT).cells(1, 4);
    };
    line(m, YELLOW, 0.55, 0.12);
    line(m, WHITE_LINE, 10.0, 0.12);
    for o in [3.45, 6.75] {
        m.block(ROAD, WHITE_LINE, [GG_SOUTH + 4.0, -0.3, o], [1.8, 0.11], 0.3).with(MIRROR_O | THIN | TOP | PAINT).each(10.0, 274).cells(1, 4);
    }
    // The joints where the suspended spans meet the towers.
    m.block(ROAD, kind(CONCRETE, grey(10)), [GG_TOWER - 8.6, -0.3, 0.0], [0.22, KERB - 0.2], 0.3).with(MIRROR_A | THIN | TOP).each(17.2, 2).cells(1, 2);
    // The movable median barrier: narrow units clad in steel, their top yellow.
    m.run(ROAD, kind(STEEL, grey(3)), all, [0.0, 0.78], 0.0, 0.3).with(THIN).cells(1, 8);
    m.run(ROAD, YELLOW, all, [0.55, 0.78], 0.0, 0.3).with(THIN).cells(1, 4);
    // The rail between the road and the sidewalk: a kerb, posts and a beam near; farther off, one piece.
    m.run(ROAD, ORANGE, all, [0.0, 0.3], KERB, 0.22).with(MIRROR_O).cells(1, 1);
    m.run(ROAD, ORANGE, all, [0.6, 0.85], KERB, 0.11).with(MIRROR_O | THIN).cells(1, 1);
    m.block(ROAD, ORANGE, [GG_SOUTH + 0.8, 0.3, KERB], [0.1, 0.1], 0.5).with(MIRROR_O | THIN).each(1.524, 1800).cells(1, 1);
    m.run(ROAD, ORANGE, all, [0.0, 0.85], KERB, 0.16).with(MIRROR_O | THIN).cells(2, 4);
    railing(m, ROAD, all, GG_PLANE, MIRROR_O);
}

/// A sidewalk's outer railing along `a`: pickets under a handrail near, posts and rails farther off, then a band.
fn railing(m: &mut Made, frame: u8, all: [f32; 2], o: f32, flags: u16) {
    let long = all[1] - all[0];
    m.run(frame, ORANGE, all, [1.2, 1.35], o, 0.08).with(flags | THIN).cells(1, 1);
    m.run(frame, ORANGE, all, [0.1, 0.2], o, 0.05).with(flags | THIN).cells(1, 1);
    m.block(frame, ORANGE, [all[0] + 0.15, 0.1, o], [0.04, 0.04], 1.2).with(flags | THIN).each(0.3, (long / 0.3) as u32).cells(1, 1);
    m.block(frame, ORANGE, [all[0] + 0.1, 0.0, o], [0.1, 0.1], 1.45).with(flags | THIN).each(3.81, (long / 3.81) as u32 + 1).cells(1, 1);
    m.run(frame, ORANGE, all, [1.2, 1.4], o, 0.08).with(flags | THIN | TOP).cells(2, 4);
    m.run(frame, ORANGE, all, [0.0, 0.2], o, 0.08).with(flags | THIN).cells(2, 2);
    m.block(frame, ORANGE, [all[0] + 0.2, 0.0, o], [0.06, 0.06], 1.3).with(flags | THIN).each(0.8, (long / 0.8) as u32).cells(2, 2);
    m.block(frame, ORANGE, [all[0] + 0.2, 0.0, o], [0.06, 0.06], 1.3).with(flags | THIN).each(1.6, (long / 1.6) as u32).cells(4, 4);
    m.run(frame, ORANGE, all, [0.0, 1.35], o, 0.1).with(flags | THIN).cells(8, 8);
}

/// The lamp standards along both sidewalks: a tapered post, an arm reaching in over the road, an amber lamp under it.
fn lamps(m: &mut Made) {
    for (first, side) in LAMP_FIRST.into_iter().zip([-1.0, 1.0]) {
        let out = side * 10.98;
        let each = |s: &mut Shape, to: u16| {
            s.each(LAMP_STEP, LAMP_COUNT).cells(1, to);
        };
        each(m.block(ROAD, ORANGE, [first, 0.0, out], [0.26, 0.26], 1.1).with(THIN), 2);
        each(m.add(ROAD, ORANGE, BOX, [first, 0.0, out], &[0.16, 0.16, 0.1, 0.1, 8.4]).with(THIN), 8);
        each(m.bar(ROAD, ORANGE, [first, 8.1, out], [first, 9.1, out - side * 0.7], [0.09, 0.09]), 2);
        each(m.bar(ROAD, ORANGE, [first, 9.1, out - side * 0.6], [first, 9.25, side * (LAMP_OUT + 0.3)], [0.09, 0.09]), 4);
        each(m.block(ROAD, ORANGE, [first, LAMP_HIGH + 0.12, side * LAMP_OUT], [0.24, 0.5], 0.24).with(THIN), 4);
        each(m.block(ROAD, AMBER, [first, LAMP_HIGH - 0.06, side * LAMP_OUT], [0.18, 0.4], 0.18).with(THIN), 8);
    }
}

/// A tower's balconies: half their length, and how far out their railing stands.
pub const BALCONY_LONG: f32 = 10.6;
pub const BALCONY_OUT: f32 = 20.6;

/// Where the sidewalks go round the towers' legs: a balcony hung outside each, on brackets.
fn balconies(m: &mut Made) {
    const LONG: f32 = BALCONY_LONG;
    const OUT: f32 = BALCONY_OUT;
    // The straight railing is open where the balcony is.
    m.run(ROAD, 0, [GG_TOWER - LONG + 0.5, GG_TOWER + LONG - 0.5], [0.0, 1.7], GG_PLANE + 0.2, 0.75).with(BOTH);
    for (y0, y1, kind, inset) in [(-1.15, -0.3, ORANGE, 0.0), (-0.3, 0.0, STONE, 0.14)] {
        // Its outer corners are cut off.
        m.run(ROAD, kind, [GG_TOWER - LONG + inset, GG_TOWER + LONG - inset], [y0, y1], 15.9, 2.0).with(BOTH | THIN | TOP);
        m.add(ROAD, kind, BOX, [GG_TOWER, y0, 17.8], &[LONG - 2.6 - inset, OUT - 17.8 - inset, LONG - 2.6 - inset, OUT - 17.8 - inset, y1 - y0]).with(BOTH | THIN | TOP);
        for end in [-1.0, 1.0] {
            let corner = [GG_TOWER + end * (LONG - 3.6 - inset), (y0 + y1) * 0.5, 17.9];
            m.bar(ROAD, kind, corner, [corner[0] + end * 1.45, corner[1], corner[2] + 1.35], [2.3, (y1 - y0) * 0.5]).with(BOTH).cells(1, 4);
        }
    }
    railing(m, ROAD, [GG_TOWER - LONG + 3.0, GG_TOWER + LONG - 3.0], OUT, BOTH);
    for end in [-1.0, 1.0] {
        // The rail in from the outer edge: along the cut corner, then back to the bridge's own.
        for (y, half) in [(1.28, 0.08), (0.75, 0.05), (0.18, 0.05)] {
            m.bar(ROAD, ORANGE, [GG_TOWER + end * (LONG - 3.0), y, OUT], [GG_TOWER + end * LONG, y, 17.6], [half, half]).with(BOTH).cells(1, 4);
            m.bar(ROAD, ORANGE, [GG_TOWER + end * LONG, y, 17.6], [GG_TOWER + end * LONG, y, GG_PLANE], [half, half]).with(BOTH).cells(1, 4);
        }
        for (a, o) in [(LONG - 3.0, OUT), (LONG - 1.5, 19.1), (LONG, 17.6), (LONG, 15.6)] {
            m.block(ROAD, ORANGE, [GG_TOWER + end * a, 0.0, o], [0.1, 0.1], 1.4).with(BOTH | THIN).cells(1, 2);
        }
    }
    for off in [-7.0, 0.0, 7.0] {
        m.bar(ROAD, ORANGE, [GG_TOWER + off, -6.4, 16.6], [GG_TOWER + off, -1.2, 20.0], [0.35, 0.4]).with(BOTH).cells(1, 8);
        m.block(ROAD, ORANGE, [GG_TOWER + off, -2.0, 17.8], [0.35, 2.4], 0.9).with(BOTH | THIN).cells(1, 8);
    }
}

fn towers(m: &mut Made) {
    // The piers: round-ended, stepped, down into the water, and round the south one a fender.
    m.add(FOOT, STONE, BOX, [GG_TOWER, -30.0, 0.0], &[11.85, 21.25, 11.85, 21.25, 41.6, 11.85]).with(MIRROR_A);
    m.add(FOOT, STONE, BOX, [GG_TOWER, 11.6, 0.0], &[10.7, 20.1, 10.7, 20.1, 1.4, 10.7]).with(MIRROR_A);
    m.add(FOOT, STONE, TUBE, [-GG_TOWER, -30.0, 0.0], &[27.5, 47.0, 3.0, 34.2, 1.0, 3.0]);
    m.add(FOOT, kind(CONCRETE, grey(4)), TUBE, [-GG_TOWER, 4.2, 0.0], &[27.9, 47.4, 3.6, 0.7, 1.0, 3.6]).with(THIN);

    // The bracing under the roadway, leg to leg.
    let inner = GG_PLANE - LEG[1].2 + 0.4;
    for (y0, y1) in [(23.6, 26.2), (49.6, 52.2)] {
        m.block(CROSS, ORANGE, [0.0, y0, GG_TOWER], [inner, 2.6], y1 - y0).with(MIRROR_O);
        m.block(CROSS, RECESS, [0.0, y0 + 0.5, GG_TOWER], [inner, 2.75], y1 - y0 - 1.0).with(MIRROR_O).cells(1, 4);
        m.block(CROSS, 0, [0.0, y0 + 0.5, GG_TOWER], [inner, 2.75], y1 - y0 - 1.0).with(MIRROR_O).cells(17, 17);
    }
    for (y0, y1) in [(26.2, 49.6), (52.2, 67.6)] {
        let middle = [0.0, (y0 + y1) * 0.5, GG_TOWER];
        for y in [y0, y1] {
            m.bar(CROSS, ORANGE, middle, [inner, y, GG_TOWER], [1.7, 0.95]).with(BOTH);
        }
        m.block(CROSS, ORANGE, [0.0, middle[1] - 1.7, GG_TOWER], [1.7, 1.9], 3.4).with(MIRROR_O);
    }

    // Catwalks round the legs over each shoulder, before the legs that fill their middles.
    for tier in &LEG[3..] {
        let (y, half_o, half_a) = (tier.0 + 4.6, tier.2 + 0.95, tier.3 + 0.95);
        m.block(FOOT, ORANGE, [GG_TOWER, y, GG_PLANE], [half_a, half_o], 0.15).with(BOTH | THIN).cells(1, 2);
        m.block(FOOT, ORANGE, [GG_TOWER, y + 1.05, GG_PLANE], [half_a, half_o], 0.12).with(BOTH | THIN).cells(1, 2);
        m.block(FOOT, 0, [GG_TOWER, y + 0.2, GG_PLANE], [half_a - 0.12, half_o - 0.12], 1.4).with(BOTH).cells(1, 2);
        for (a, o, every, count) in [(-half_a, half_o, half_a, 3), (-half_a, -half_o, half_a, 3), (-half_a, 0.0, half_a * 2.0, 2)] {
            m.block(FOOT, ORANGE, [GG_TOWER + a, y, GG_PLANE + o], [0.06, 0.06], 1.15).with(BOTH | THIN).each(every, count).cells(1, 2);
        }
    }

    // The struts over the roadway: a pleated panel between two plain bands, on stepped haunches.
    for (foot, head, deep, large) in STRUTS {
        let tier = LEG.iter().rfind(|t| t.0 < foot).expect("a leg beside every strut");
        let half = GG_PLANE - tier.2 + 0.5;
        m.block(CROSS, RECESS, [0.0, foot, GG_TOWER], [half, deep - 0.65], head - foot).with(MIRROR_O);
        for (y0, y1) in [(foot, foot + 2.2), (head - 1.6, head)] {
            m.block(CROSS, ORANGE, [0.0, y0, GG_TOWER], [half, deep], y1 - y0).with(MIRROR_O);
        }
        m.block(CROSS, ORANGE, [0.0, head - 0.5, GG_TOWER], [half, deep + 0.35], 0.5).with(MIRROR_O | THIN).cells(1, 8);
        let pleats = ((half - 1.4) / 1.15).floor() as u32;
        let first = -1.15 * (pleats - 1) as f32;
        m.add(CROSS, ORANGE, BOX, [first, foot + 2.2, GG_TOWER], &[0.62, deep - 0.1, 0.5, deep - 0.3, head - foot - 4.4]).with(MIRROR_O).each(2.3, pleats).cells(1, 8);
        for (reach, drop, back) in [(5.0, 1.2, 0.25), (3.7, 3.4, 0.7), (2.5, 7.2, 1.15), (1.4, 12.5, 1.6)] {
            let (reach, drop) = (reach * large, drop * large);
            let half_o = (deep - back).max(1.2);
            m.block(CROSS, ORANGE, [half - reach * 0.5, foot - drop, GG_TOWER], [reach * 0.5, half_o], drop).with(BOTH);
            // Its foot is cut on the slant.
            m.add(CROSS, ORANGE, BOX, [half - reach * 0.25, foot - drop - reach * 0.7, GG_TOWER], &[reach * 0.2, half_o - 0.5, reach * 0.5, half_o, reach * 0.7, 0.0, -reach * 0.25, 0.0]).with(BOTH).cells(1, 8);
        }
        m.block(CROSS, ORANGE, [half - 0.7 * large, head, GG_TOWER], [0.7 * large, deep - 0.5], 1.3 * large).with(BOTH).cells(1, 8);
    }

    // The legs: in plan a cross with two steps in each corner, drawn in at every shoulder.
    for (i, &(y0, y1, half_o, half_a)) in LEG.iter().enumerate() {
        let next = LEG.get(i + 1);
        let shaft = if next.is_some() { y1 - SHOULDER } else { y1 };
        for step in 0..3 {
            let plan = |half_o: f32, half_a: f32| [half_a - (2 - step) as f32 * half_a * 0.125, half_o - step as f32 * half_o * 0.14];
            let own = plan(half_o, half_a);
            m.block(FOOT, ORANGE, [GG_TOWER, y0, GG_PLANE], own, shaft - y0).with(BOTH);
            if let Some(&(_, _, half_o, half_a)) = next {
                let in_ = plan(half_o, half_a);
                m.add(FOOT, ORANGE, BOX, [GG_TOWER, shaft, GG_PLANE], &[own[0], own[1], in_[0], in_[1], SHOULDER]).with(BOTH);
            }
        }
        if i == 0 {
            continue;
        }
        // Two flutes down the middle of every face: cut near, in the steel's own shade far.
        let (low, high) = (y0 + if i == 1 { 1.5 } else { 0.4 }, shaft - 0.8);
        for (kind, cells) in [(RECESS, [1u16, 8u16]), (0, [1, 4])] {
            let deep = if kind == 0 { 0.4 } else { 0.8 };
            for side in [-1.0, 1.0] {
                let faces = [half_o - deep * 0.5, half_a - deep * 0.5];
                for off in [-1.0, 1.0] {
                    m.block(FOOT, kind, [GG_TOWER + off * half_a * 0.24, low, GG_PLANE + side * faces[0]], [0.26, deep * 0.5], high - low).with(BOTH).cells(cells[0], cells[1]);
                    m.block(FOOT, kind, [GG_TOWER + side * faces[1], low, GG_PLANE + off * half_o * 0.26], [deep * 0.5, 0.24], high - low).with(BOTH).cells(cells[0], cells[1]);
                }
            }
        }
    }

    // The tops: the saddles the cables ride over, their housings, and the red beacons.
    for (y0, y1, half_o, half_a) in [(224.0, 224.7, 2.9, 4.7), (224.7, 226.2, 1.9, 3.4), (226.2, 227.0, 1.3, 2.2)] {
        m.block(FOOT, ORANGE, [GG_TOWER, y0, GG_PLANE], [half_a, half_o], y1 - y0).with(BOTH);
    }
    for o in [-2.75, 2.75] {
        m.run(FOOT, ORANGE, [GG_TOWER - 4.6, GG_TOWER + 4.6], [225.7, 225.82], GG_PLANE + o, 0.05).with(BOTH | THIN).cells(1, 2);
        m.block(FOOT, ORANGE, [GG_TOWER - 4.6, 224.7, GG_PLANE + o], [0.05, 0.05], 1.1).with(BOTH | THIN).each(2.3, 5).cells(1, 2);
    }
    m.block(FOOT, ORANGE, [GG_TOWER, 227.0, GG_PLANE], [0.15, 0.15], 3.2).with(BOTH | THIN).cells(1, 8);
    m.block(FOOT, BEACON, [GG_TOWER, 228.0, GG_PLANE], [0.42, 0.42], 0.9).with(BOTH | THIN);
}

/// The main cables, their bands at every hanger and the ropes a painter holds on to.
fn cables(m: &mut Made) {
    let round = THIN | ROUND | JOINED;
    let end = gg_road(GG_PYLON) + 2.5;
    let high = |x: f32| end + 0.322 * x + 3.5e-4 * x * x;
    let (middle, half) = ((GG_TOWER + GG_PYLON) * 0.5, (GG_PYLON - GG_TOWER) * 0.5);
    m.add(FOOT, ORANGE, CURVE, [0.0, 81.5, GG_PLANE], &[GG_TOWER, 0.0, 143.5 / (GG_TOWER * GG_TOWER), 0.47]).with(MIRROR_O | round);
    m.add(FOOT, ORANGE, CURVE, [middle, high(half), GG_PLANE], &[half, -(0.322 + 7.0e-4 * half), 3.5e-4, 0.47]).with(BOTH | round);
    m.add(FOOT, ORANGE, CURVE, [GG_PYLON + 60.0, end - 0.322 * 60.0, GG_PLANE], &[60.0, -0.322, 0.0, 0.47]).with(BOTH | round);
    for (first, count, flags) in [(-41.0 * HANGER, 83, MIRROR_O), (GG_TOWER + HANGER, 22, BOTH)] {
        m.block(CABLE, ORANGE, [first, -0.62, GG_PLANE], [0.42, 0.6], 1.24).with(flags).each(HANGER, count).cells(1, 2);
        for o in [-0.42, 0.42] {
            m.block(CABLE, ORANGE, [first, 0.2, GG_PLANE + o], [0.04, 0.04], 1.05).with(flags | THIN).each(HANGER, count).cells(1, 1);
        }
    }
    for o in [-0.42, 0.42] {
        m.run(CABLE, ORANGE, [0.0, GG_PYLON - 2.0], [1.15, 1.22], GG_PLANE + o, 0.03).with(BOTH | THIN).cells(1, 1);
    }
    // The red lights along each cable.
    m.block(CABLE, BEACON, [-4.0 * CABLE_LIGHT_STEP, 0.5, GG_PLANE], [0.18, 0.18], 0.4).with(MIRROR_O | THIN).each(CABLE_LIGHT_STEP, 9).cells(1, 8);
}

/// A safety barrier along `a`: upright to `GT_BAR_FACE`, then drawn in to its top.
fn jersey(m: &mut Made, frame: u8, all: [f32; 2], o: f32, flags: u16) {
    let (half, long) = (GT_BAR * 0.5, (all[1] - all[0]) * 0.5);
    let top = half - (GT_BAR_TOP - GT_BAR_FACE) * 0.3;
    m.run(frame, GT_JERSEY, all, [0.0, GT_BAR_FACE], o, half).with(flags | THIN);
    m.add(frame, GT_JERSEY, BOX, [all[0] + long, GT_BAR_FACE, o], &[long, half, long, top, GT_BAR_TOP - GT_BAR_FACE]).with(flags | THIN).cells(1, 8);
}

/// The same round a circle, `r` to its outer face.
fn jersey_ring(m: &mut Made, at: [f32; 2], r: f32) {
    let in_ = (GT_BAR_TOP - GT_BAR_FACE) * 0.3;
    m.add(BAY, GT_JERSEY, TUBE, [at[0], 0.0, at[1]], &[r, r, GT_BAR, GT_BAR_FACE, 1.0, GT_BAR]).with(THIN);
    m.add(BAY, GT_JERSEY, TUBE, [at[0], GT_BAR_FACE, at[1]], &[r, r, GT_BAR, GT_BAR_TOP - GT_BAR_FACE, 1.0 - in_ / r, GT_BAR - 2.0 * in_]).with(THIN).cells(1, 8);
}

/// Traffic cones: orange, a white collar.
fn cones(m: &mut Made, frame: u8, at: [f32; 3], every: f32, count: u32, flags: u16) {
    for (y0, y1, r0, r1, kind) in [(0.0, 0.08, 0.24, 0.24, GT_ORANGE), (0.08, 0.38, 0.2, 0.13, GT_ORANGE), (0.38, 0.52, 0.12, 0.1, GT_WHITE), (0.52, 0.75, 0.09, 0.05, GT_ORANGE)] {
        m.add(frame, kind, BOX, [at[0], at[1] + y0, at[2]], &[r0, r0, r1, r1, y1 - y0]).with(flags | THIN).each(every, count).cells(1, 2);
    }
}

/// A striped barricade along `a`: posts every 4 m, three boards in orange and white.
fn barricade(m: &mut Made, frame: u8, [a0, a1]: [f32; 2], o: f32, flags: u16) {
    let posts = ((a1 - a0) / 4.0).floor() as u32 + 1;
    m.block(frame, kind(STEEL, grey(6)), [a0, 0.0, o + 0.1], [0.12, 0.06], 1.6).with(flags | THIN).each(4.0, posts).cells(1, 4);
    for y in [0.45, 0.85, 1.25] {
        m.run(frame, GT_WHITE, [a0, a1], [y, y + 0.25], o, 0.05).with(flags | THIN).cells(1, 4);
        m.add(frame, GT_ORANGE, BOX, [a0 + 0.3, y, o], &[0.15, 0.05, 0.15, 0.05, 0.25, 0.0, 0.25, 0.0]).with(flags | THIN).each(0.6, ((a1 - a0) / 0.6) as u32).cells(1, 2);
    }
}

/// The Marin end's works turnaround (#1120; `heroes.rs` says why it is there): the connector off the bridge, the turning
/// bay round an island that says the road is closed, and the closure past it.
fn turnaround(m: &mut Made) {
    let (from, bay) = (10.0, GT_D);
    let slab = |m: &mut Made, kind: Kind, y: [f32; 2], flags: u16| {
        m.run(BAY, kind, [from, bay], y, 0.0, GG_PLANE).with(flags);
        m.add(BAY, kind, TUBE, [bay, y[0], 0.0], &[GT_RO, GT_RO, 0.0, y[1] - y[0], 1.0, 0.0]).with(flags);
    };
    slab(m, STONE, [-14.0, -0.3], 0);
    slab(m, STONE, [-0.3, 0.0], THIN | TOP);
    let asphalt = kind(ASPHALT, OWN);
    // The kerb rail flares out into the side barrier, and the road with it.
    let (flare, reach) = (19.0, GG_PLANE - GT_BAR * 0.5 - KERB);
    m.run(BAY, asphalt, [from, bay], [-0.3, 0.0], 0.0, KERB - 0.15).with(THIN | TOP);
    m.bar(BAY, asphalt, [from, -0.15, KERB - 2.9], [from + flare, -0.15, KERB - 2.9 + reach], [2.9, 0.15]).with(MIRROR_O).cells(1, 4);
    m.run(BAY, asphalt, [from + flare, bay], [-0.3, 0.0], 0.0, GG_PLANE - GT_BAR).with(THIN | TOP);
    m.add(BAY, asphalt, TUBE, [bay, -0.3, 0.0], &[GT_RO - 0.2, GT_RO - 0.2, 0.0, 0.3, 1.0, 0.0]).with(THIN | TOP);
    // Its lines.
    m.run(BAY, YELLOW, [from, bay - GT_RI], [-0.3, 0.0], 0.55, 0.12).with(MIRROR_O | THIN | TOP).cells(1, 4);
    m.bar(BAY, GT_WHITE, [from, -0.15, KERB - 0.55], [from + flare, -0.15, KERB - 0.55 + reach], [0.12, 0.15]).with(MIRROR_O).cells(1, 2);
    for r in [GT_RO - GT_BAR - 0.55, GT_RI + 1.05] {
        m.add(BAY, GT_WHITE, TUBE, [bay, -0.3, 0.0], &[r, r, 0.16, 0.3, 1.0, 0.16]).with(TOP).cells(1, 2);
    }
    m.add(BAY, STONE, TUBE, [bay, -0.3, 0.0], &[GT_RI, GT_RI, 0.0, 0.3, 1.0, 0.0]).with(THIN | TOP);
    // The median barrier runs on to the island, the kerb rails into the side barriers.
    m.run(BAY, kind(CONCRETE, grey(3)), [from, bay - GT_RI + 0.4], [0.0, 0.78], 0.0, 0.3).with(THIN).cells(1, 8);
    m.run(BAY, YELLOW, [from, bay - GT_RI + 0.4], [0.55, 0.78], 0.0, 0.3).with(THIN).cells(1, 4);
    m.bar(BAY, ORANGE, [from - 0.4, 0.425, KERB], [from + flare, 0.425, KERB + reach], [0.2, 0.425]).with(MIRROR_O).cells(1, 4);
    // The bay's barrier, open where the connector comes in.
    let mouth = bay - (GT_RO * GT_RO - GG_PLANE * GG_PLANE).sqrt();
    jersey_ring(m, [bay, 0.0], GT_RO);
    m.run(BAY, 0, [mouth - 6.0, mouth + 2.0], [0.0, 1.8], 0.0, GG_PLANE - GT_BAR);
    m.run(BAY, kind(CONCRETE, grey(3)), [mouth - 7.0, mouth + 3.0], [0.0, 0.78], 0.0, 0.3).with(THIN).cells(1, 8);
    m.run(BAY, YELLOW, [mouth - 7.0, mouth + 3.0], [0.55, 0.78], 0.0, 0.3).with(THIN).cells(1, 4);
    jersey(m, BAY, [from, mouth + 0.6], GG_PLANE - GT_BAR * 0.5, MIRROR_O);
    // The island: its barrier, its planting, a ring of cones, the sign.
    jersey_ring(m, [bay, 0.0], GT_RI);
    m.add(BAY, kind(GRASS, colour(6, 5)), TUBE, [bay, 0.0, 0.0], &[GT_RI - GT_BAR, GT_RI - GT_BAR, 0.0, 0.2, 1.0, 0.0]).cells(1, 4);
    let ring = GT_RI - GT_BAR - 0.8;
    for k in 0..16 {
        let t = (k as f32 + 0.5) * std::f32::consts::TAU / 16.0;
        cones(m, BAY, [bay + ring * t.cos(), 0.2, ring * t.sin()], 0.0, 1, 0);
    }
    m.block(SIGN, kind(STEEL, grey(6)), [-2.9, 0.0, 0.0], [0.08, 0.08], 1.3).with(THIN).each(5.8, 2).cells(1, 4);
    m.block(SIGN, GT_ORANGE, [0.0, 1.3, 0.0], [3.8, 0.15], 3.6).with(THIN).cells(1, 8);
    let ink = |m: &mut Made, [a0, a1]: [f32; 2], y: [f32; 2]| {
        m.run(SIGN, GT_INK, [a0, a1], y, 0.09, 0.075).cells(1, 2);
    };
    for y in [[1.3, 1.4], [4.8, 4.9]] {
        ink(m, [-3.8, 3.8], y);
    }
    for a in [-3.8, 3.65] {
        ink(m, [a, a + 0.15], [1.3, 4.9]);
    }
    const DOT: f32 = 0.2;
    for (text, top) in [(b"ROAD".as_slice(), 4.7f32), (b"CLOSED", 2.9)] {
        let wide = (text.len() * 6 - 1) as f32;
        for (i, letter) in text.iter().enumerate() {
            let rows = GT_FONT.iter().find(|f| f.0 == *letter).expect("a letter of the works font").1;
            for (row, bits) in rows.iter().enumerate() {
                let mut col = 0;
                while col < 5 {
                    let long = (col..5).take_while(|c| bits >> (4 - c) & 1 == 1).count();
                    if long > 0 {
                        let a = ((i * 6 + col) as f32 - wide * 0.5) * DOT;
                        let y = top - (row + 1) as f32 * DOT;
                        ink(m, [a, a + long as f32 * DOT], [y, y + DOT]);
                    }
                    col += long + 1;
                }
            }
        }
    }
    // North of the bay, on the ground, the closure.
    barricade(m, CLOSURE, [-GT_CLOSE_HALF, GT_CLOSE_HALF], -0.1, 0);
    cones(m, CLOSURE, [-GT_CLOSE_HALF, 0.0, 1.4], 2.4, (GT_CLOSE_HALF * 2.0 / 2.4) as u32 + 1, 0);
}

/// The two mouths of the tile's old carriageway beside the deck at the Toll Plaza, closed (#1120): a row of barriers with
/// a fence on it, a barricade behind and cones before.
fn mouths(m: &mut Made) {
    let all = [GG_PLANE + 0.2, GG_PLANE + 0.2 + GG_MOUTH_OUT];
    jersey(m, MOUTH, all, 0.0, MIRROR_A);
    m.run(MOUTH, GT_ORANGE, all, [1.0, 2.0], 0.0, 0.05).with(MIRROR_A | THIN).cells(1, 4);
    m.block(MOUTH, GT_INK, [all[0], 1.0, 0.0], [0.06, 0.06], 1.0).with(MIRROR_A | THIN).each(3.0, 15).cells(1, 4);
    barricade(m, MOUTH, all, -2.0, MIRROR_A);
    cones(m, MOUTH, [all[0], 0.0, 1.6], 3.0, 15, MIRROR_A);
}

/// The kind of a cell of the bridge, `u` running with the grid. `ground`, where known, is how high the ground is.
pub fn kind_at(u: f32, y: f32, w: f32, s: f32, ground: Option<f32>) -> Kind {
    golden_gate().kind_at(&Plan { u, w, axis: [1.0, 0.0], ground }, y, s)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn orange(k: Kind) -> bool {
        k == ORANGE || k == RECESS
    }

    #[test]
    fn every_hanger_runs_unbroken_from_its_cable_to_the_roadway_in_every_cell_size() {
        // #2325: baked in bricks, every other hanger was cut off in the air.
        for (s, every) in [(0.1f32, 1), (0.2, 1), (0.4, 1), (0.8, 1), (1.6, 2)] {
            let mut seen = 0;
            for k in (-62i32..=62).filter(|k| k.rem_euclid(every) == 0) {
                let u = k as f32 * HANGER;
                if (u.abs() - GG_TOWER).abs() < 12.0 || u.abs() > GG_PYLON - 12.0 {
                    continue;
                }
                // (The side spans' hangers are counted from the tower, not from the middle.)
                let u = if u.abs() > GG_TOWER { u.signum() * (GG_TOWER + ((u.abs() - GG_TOWER) / (HANGER * every as f32)).round().max(1.0) * HANGER * every as f32 - if every == 2 { HANGER } else { 0.0 }) } else { u };
                let (road, cable) = (gg_road(u), gg_cable(u).expect("a cable over it").0);
                for w in [-GG_PLANE, GG_PLANE] {
                    let mut y = road + 1.6 + s;
                    while y < cable - 1.0 {
                        let mid = ((y / s).floor() + 0.5) * s;
                        let any = (-8..=8).any(|i| (-8..=8).any(|j| {
                            let (a, b) = (u + i as f32 * s * 0.25, w + j as f32 * s * 0.25);
                            orange(kind_at(((a / s).floor() + 0.5) * s, mid, ((b / s).floor() + 0.5) * s, s, None))
                        }));
                        assert!(any, "the hanger at u {u} w {w} is broken {y} m up in cells of {s} m");
                        y += (s * 7.0).max(3.1);
                    }
                    seen += 1;
                }
            }
            assert!(seen >= if every == 1 { 190 } else { 90 }, "{seen} hangers in cells of {s} m");
        }
    }

    #[test]
    fn a_lane_is_smooth_and_clear_under_a_wheel_from_landing_to_landing() {
        // Both ways, three lanes each: road or paint to the nearest cell at the roadway's height, nothing over it.
        let mut u = GG_SOUTH + 0.05;
        while u < GG_NORTH - 1.0 {
            for o in [-8.4, -5.1, -1.9, 1.9, 5.1, 8.4] {
                let (centre, turn) = gg_line(u);
                let w = centre + o * (1.0 + turn * turn).sqrt();
                let road = crate::heroes::gg_road_at(u, o);
                let cell = |up: i32| kind_at(u, ((road * 10.0).round() + up as f32) * 0.1 + 0.05, w, 0.1, None);
                assert!([ASPHALT, PLASTER, CONCRETE].contains(&((cell(-2) & 15) as u8)), "no road at u {u} o {o}");
                for up in 1..27 {
                    assert_eq!(cell(up), 0, "something {up} cells over the lane at u {u} o {o}");
                }
            }
            u += 0.7;
        }
    }

    #[test]
    fn the_roadway_and_its_paint_are_told_in_whole_cells() {
        // #2325: steps of a quarter cell in the blacktop, and a line rounded to one, made nearly every pixel of the roadway one
        // that is walked cell by cell: the bridge took three times as long to find as before, and its lines stood proud of it.
        use village_core::landmark_shapes::Plan;
        let shapes = golden_gate();
        let (mut some, mut near, mut fine) = (Vec::new(), Vec::new(), Box::new([[0; 256]; 16]));
        let mut u = GG_SOUTH + 1.0;
        while u < GG_NORTH - 1.0 {
            let (centre, turn) = gg_line(u);
            // (Between the median and the kerb rail: past the yellow line, over both lanes' dashes, on the edge line.)
            for o in [0.62f32, 1.9, 3.45, 5.1, 6.75, 8.4, 9.95] {
                for side in [-1.0, 1.0] {
                    let w = centre + side * o * (1.0 + turn * turn).sqrt();
                    let (plan, foot) = (Plan { u, w, axis: [1.0, 0.0], ground: None }, crate::heroes::gg_road_at(u, side * o) - 0.8);
                    shapes.quartered_within(&plan, 0.1, [foot, foot + 1.0], 0.1, &mut some);
                    let rows = shapes.quarters(&some, &plan, foot, 0.1, &mut near, &mut fine);
                    assert!(rows.is_empty() || rows.start as f32 * 0.025 > 0.9, "quarter cells {rows:?} in the roadway at u {u} o {o}");
                }
            }
            u += 1.3;
        }
        let marks: Vec<[f32; 7]> = (0..).map_while(|i| shapes.mark(i)).collect();
        assert_eq!(marks.iter().map(|m| (m[0] * 100.0).round() as i32).collect::<Vec<_>>(), [55, 1000, 345, 675], "its lines, as the page is told of them");
        // Each is where its cells are.
        for m in marks {
            for k in 0..(m[5] as i32).min(200) {
                let u = m[2] + k as f32 * m[4];
                let (centre, turn) = gg_line(u);
                let road = crate::heroes::gg_road_at(u, m[0]);
                assert_eq!(kind_at(u, ((road * 10.0).round() - 1.0) * 0.1 + 0.05, centre + m[0] * (1.0 + turn * turn).sqrt(), 0.1, None), m[6] as Kind, "at u {u} o {}", m[0]);
            }
        }
    }

    #[test]
    fn every_light_the_page_is_told_of_is_a_lamp_that_is_there() {
        // #2325: the page lights the roadway, the towers and the water from these numbers alone.
        let lit = golden_gate().lights();
        let near = |u: f32, y: f32, w: f32, lamp: Kind| {
            let step = |k: i32| k as f32 * 0.1;
            (-3..=3).any(|a| (-3..=3).any(|b| (-3..=3).any(|c| kind_at(u + step(a), y + step(b), w + step(c), 0.1, None) == lamp)))
        };
        let [first0, first1, step, count, high, out, from, to] = lit[..8] else { panic!("the lamps come first") };
        assert_eq!((from, to), (GG_SOUTH, GG_NORTH));
        for (first, side) in [(first0, -1.0), (first1, 1.0)] {
            for i in 0..count as i32 {
                let u = first + i as f32 * step;
                let (centre, turn) = gg_line(u);
                assert!(u < to && near(u, gg_road(u) + high, centre + side * out * (1.0 + turn * turn).sqrt(), AMBER), "no lamp at u {u}, side {side}");
            }
        }
        let (uprights, red) = lit[8..].split_at(UPRIGHTS.len() * 6);
        for up in uprights.chunks(6) {
            let [u, foot, top, across, along, strength] = up[..] else { unreachable!() };
            assert!(foot < top && strength > 0.0 && strength <= 1.0);
            // It is a wall from its foot up, as wide as is said, and nothing stands on its top.
            let wall = |y: f32| (0..=20).any(|k| (0..=10).any(|j| kind_at(u + along * j as f32 / 10.0, y, gg_line(u).0 + across * k as f32 / 20.0, 0.4, None) != 0));
            assert!(wall(foot + 1.0) && wall(top - 3.0), "an upright at u {u}, {foot} to {top}");
        }
        let (across, red) = red.split_first().expect("the red lights' plane");
        assert_eq!(red.len(), 2 * (2 + 9), "two towers' and nine along a cable");
        for l in red.chunks(2) {
            for side in [-1.0, 1.0] {
                assert!(near(l[0], l[1], side * across, BEACON), "no red light at u {}, {} m up", l[0], l[1]);
            }
        }
    }

    #[test]
    fn the_sidewalk_goes_round_each_leg_and_its_rail_with_it() {
        for tower in [-GG_TOWER, GG_TOWER] {
            for side in [-1.0f32, 1.0] {
                // Along the sidewalk, out round the leg, back: a floor to stand on and 2 m of air.
                let way = [(-14.0, 12.3), (-9.0, 12.3), (-9.0, 16.0), (-7.0, 19.0), (7.0, 19.0), (9.0, 16.0), (9.0, 12.3), (14.0, 12.3)];
                for pair in way.windows(2) {
                    for k in 0..40 {
                        let t = k as f32 / 40.0;
                        let (a, o) = (pair[0].0 + (pair[1].0 - pair[0].0) * t, pair[0].1 + (pair[1].1 - pair[0].1) * t);
                        let (u, w) = (tower + a, side * o);
                        let road = gg_road(u);
                        assert_ne!(kind_at(u, road - 0.15, w, 0.1, None), 0, "no floor {a} m along, {o} m out");
                        for up in 1..20 {
                            assert_eq!(kind_at(u, road + 0.1 + up as f32 * 0.1, w, 0.1, None), 0, "in the way {a} m along, {o} m out");
                        }
                    }
                }
                for k in -70..=70 {
                    let u = tower + k as f32 * 0.1;
                    assert!((0..8).any(|i| kind_at(u, gg_road(u) + 1.28, side * (20.3 + i as f32 * 0.08), 0.1, None) == ORANGE), "no handrail outside the leg at {u}");
                }
            }
        }
    }

    #[test]
    fn the_towers_draw_in_as_they_rise_and_are_open_between_their_struts() {
        // (From a leg's middle outwards: under the roadway the bracing meets it on the inside.)
        let wide = |y: f32| (0..100).filter(|i| kind_at(GG_TOWER, y, GG_PLANE + 0.05 + *i as f32 * 0.1, 0.1, None) != 0).count();
        let sizes: Vec<usize> = LEG.iter().map(|t| wide((t.0 + t.1) * 0.5)).collect();
        assert!(sizes.windows(2).all(|p| p[1] < p[0]), "{sizes:?}");
        for (y, open) in [(95.0, true), (115.0, false), (140.0, true), (156.0, false), (178.0, true), (190.0, false), (208.0, true), (219.0, false)] {
            assert_eq!(kind_at(GG_TOWER, y, 0.0, 0.1, None) == 0, open, "{y} m up between the legs");
        }
    }

    #[test]
    fn the_whole_bridge_is_a_small_pack() {
        let mut bytes = Vec::new();
        golden_gate().encode(&mut bytes);
        // The 40 cm bricks were 7 MB.
        assert!(bytes.len() < 160_000, "{} bytes", bytes.len());
        assert!(golden_gate().heap_bytes() < 400_000, "{} bytes held", golden_gate().heap_bytes());
    }

    /// Every sector of the bridge in far cells, with its quarter cells and without: none may refuse them (it would show the
    /// coarse bridge beside the fine one), and what they add to the trees is bounded.
    /// A sector asks once which shapes come into it (`quartered_within`); its columns must have of those what they would have
    /// of all the bridge's.
    #[test]
    fn a_sector_leaves_out_no_shape_of_its_own() {
        use village_core::landmark_shapes::Plan;
        let shapes = golden_gate();
        let every: Vec<u16> = (0..shapes.shapes().len() as u16).collect();
        let (mut some, mut near) = (Vec::new(), Vec::new());
        let (mut a, mut b) = (Box::new([[0; 256]; 16]), Box::new([[0; 256]; 16]));
        let turn = -1.6629f32;
        let (cos, sin) = (turn.cos(), turn.sin());
        let (mut held, mut boxes) = (0, 0);
        for lod in 0..=4u32 {
            let s = (1 << lod) as f32 * 0.1;
            let side = 64.0 * s;
            for k in 0..4000u32 {
                // Spread over the bridge's length, breadth and height by steps that share no factor.
                let part = |by: u32, of: u32| (k.wrapping_mul(by) % of) as f32 / of as f32;
                let (u, w) = (-1340.0 + part(797, 3989) * 2860.0, -150.0 + part(1361, 3967) * 190.0);
                let low = (part(2411, 3947) * 240.0 / side).floor() * side;
                shapes.quartered_within(&Plan { u, w, axis: [cos, sin], ground: None }, side * 0.5 * std::f32::consts::SQRT_2, [low, low + side], s, &mut some);
                boxes += usize::from(!some.is_empty());
                for (dx, dz) in [(-0.5, -0.5), (0.5, -0.5), (-0.5, 0.5), (0.5, 0.5), (0.0, 0.0), (0.21, -0.37), (-0.4, 0.13), (0.31, 0.45)].map(|(x, z)| (x * (side - s), z * (side - s))) {
                    let plan = Plan { u: u + dx * cos + dz * sin, w: w + dz * cos - dx * sin, axis: [cos, sin], ground: Some(low + part(311, 97) * 30.0 - 15.0) };
                    let all = shapes.quarters(&every, &plan, low, s, &mut near, &mut a);
                    let own = shapes.quarters(&some, &plan, low, s, &mut near, &mut b);
                    assert_eq!(all, own, "at {plan:?} over {low} in cells of {s}");
                    if !all.is_empty() {
                        held += 1;
                        assert!(a == b, "at {plan:?} over {low} in cells of {s}");
                    }
                }
            }
        }
        assert!(held > 1000 && boxes < 16_000, "{held} columns held something, {boxes} of 20000 boxes");
    }

    #[test]
    fn no_far_sector_of_the_bridge_refuses_its_quarter_cells() {
        use village_core::{bay, landmarks, scratch::Scratch, tree};
        let job = crate::SF_JOBS.iter().find(|j| j.id == crate::heroes::GOLDEN_GATE).expect("a job for every landmark");
        assert_eq!(landmarks::load(&crate::bake_landmark(job).encode_lnd1()), 1);
        let turn = -1.6629f32;
        let foot = bay::ground(0, 0) + 1;
        bay::hero(crate::heroes::GOLDEN_GATE, 0, 0, foot, (turn * 1e6) as i32);
        let (cos, sin) = (turn.cos(), turn.sin());
        for lod in 0..=4u32 {
            let size = (64 << lod) as f32 * 0.1;
            let mut held = std::collections::BTreeSet::new();
            let mut u = -1330.0;
            while u < 1430.0 {
                for w in [-20.0f32, -10.0, 0.0, 10.0, 20.0] {
                    for y in 0..=(235.0 / size) as i32 {
                        let (x, z) = (u * cos - w * sin, u * sin + w * cos);
                        held.insert(((x / size).floor() as i32, foot.div_euclid(64 << lod) + y, (z / size).floor() as i32));
                    }
                }
                u += size * 0.4;
            }
            let mut told = [[0usize; 2]; 2];
            let (mut most, mut blocks, mut took) = (0, 0, [0.0f64; 2]);
            // (All of them is five minutes: some two hundred of each size, spread along it.)
            let some: Vec<_> = held.iter().copied().step_by((held.len() / 199).max(1)).collect();
            for &(x, y, z) in &some {
                for finer in [false, true] {
                    let mut s = Scratch::new();
                    s.finer = finer;
                    s.start(x, y, z, lod);
                    let from = std::time::Instant::now();
                    bay::make(&mut s);
                    took[usize::from(finer)] += from.elapsed().as_secs_f64();
                    assert_eq!(s.refused, 0, "sector {x} {y} {z} at lod {lod} refused its quarter cells");
                    let mut words = Vec::new();
                    tree::encode_fine(&s.cells, &s.fine_of, &s.fine, &mut words);
                    let n = &mut told[usize::from(finer)];
                    *n = [n[0] + words.len(), n[1].max(words.len())];
                    if finer {
                        most = most.max(s.fine_of.len());
                        blocks += s.fine_of.len();
                    }
                }
            }
            assert!(told[1][1] < 100_000, "a sector of {} words at lod {lod}", told[1][1]);
            println!("lod {lod}: {} sectors, {} KB of trees plain, {} KB finer, largest {} and {} KB, {blocks} blocks, most {most}, {:.2} and {:.2} ms a sector",
                some.len(), told[0][0] / 256, told[1][0] / 256, told[0][1] / 256, told[1][1] / 256, took[0] * 1e3 / some.len() as f64, took[1] * 1e3 / some.len() as f64);
        }
    }
}
