//! Exact shapes of a streamed landmark (`LND1` section bit 4, #2325).
//!
//! A brick volume holds a landmark at the cell sizes it was baked at: a 2.7 km bridge in 40 cm bricks took 7 MB in every
//! core and still had 40 cm stairs for a road. A long, thin, regular thing is told better by what it is made of. A pack
//! may hold a list of plain shapes (boxes, bars, curves, rounds), each once with how often it repeats and whether it is
//! mirrored, and the core asks them at whatever cell size it draws: 10 cm near, 1.6 m far.
//!
//! The shapes are painted in order: where several hold a cell the last one is the cell's, and one of kind 0 cuts. Every
//! shape answers a column at a time with the heights it holds there, so a sector's column and a single cell are told by
//! the same rule. Nothing here knows a place: where a shape stands comes from its frame, which can follow a line that
//! bends and climbs (`Guide`: a deck, a cable) or stand on the ground.

use crate::tree::Kind;

/// Also at `-a`, and also at `-o`.
pub const MIRROR_A: u16 = 1 << 0;
pub const MIRROR_O: u16 = 1 << 1;
/// Never thinner than a cell: a rope or a rail stays one unbroken cell thick where cells are coarser than it is. A shape
/// thinner than a cell both ways in plan (a post) stands in the one cell that holds its middle.
pub const THIN: u16 = 1 << 2;
/// What is thinner than a cell in height grows down from its top (a roadway) rather than both ways from its middle.
pub const TOP: u16 = 1 << 3;
/// A bar's or a curve's section is round, `h` its radius.
pub const ROUND: u16 = 1 << 4;
/// A thin curve's cells touch by their faces, not only their edges.
pub const JOINED: u16 = 1 << 5;
/// Told in quarter cells however near (`LandmarkShapes::quarters`); any other shape only from `ALL_QUARTERS` on.
pub const QUARTERED: u16 = 1 << 6;
/// A `THIN` member that is never under two quarter cells where it is told in those: half a far cell is about a pixel, and a
/// rope of less breaks up in the picture.
pub const BOLD: u16 = 1 << 7;
/// A line painted on the roadway, on both sides of its middle: the page draws it where it is and not where its cells are
/// (`LandmarkShapes::mark`).
pub const PAINT: u16 = 1 << 8;
/// A lamp that lights what is round it by night, and does not only glow (`LandmarkShapes::lamp`): a `BOX` or a `TUBE` over
/// its landmark's foot.
pub const LIGHTS: u16 = 1 << 9;
const FLAGS: u16 = (1 << 10) - 1;

/// The cells, metres, from which every shape is told in quarter cells and not only what is `QUARTERED`. In cells of 40 cm one
/// sector of a bridge's truss, floor beams and deck would come to more than a sector may hold (`scratch::FINE_BLOCKS`).
const ALL_QUARTERS: f32 = 0.8;

/// A box standing on `at`: `p` = half its size along and across at the foot, the same at the top, its height, the radius
/// its corners are rounded to in plan, and how far its top is moved along and across.
pub const BOX: u8 = 0;
/// A straight member from `at`: `p` = to its other end (along, up, across), then half its width and half its depth.
pub const BAR: u8 = 1;
/// A parabola about `at`: `p` = half its length along, its slope at `at`, its curve (y = slope a + curve a a), then half
/// its width and half its depth square to it.
pub const CURVE: u8 = 2;
/// A round standing on `at`: `p` = its radii along and across, its wall (0: solid), its height, its size at the top as a
/// part of its foot's, and its wall at the top.
pub const TUBE: u8 = 3;

/// `Frame::height`: what a shape's heights are over.
pub const OVER_FOOT: u8 = 0;
pub const OVER_GUIDE: u8 = 1;
pub const OVER_GROUND: u8 = 2;

const MAX_GUIDES: usize = 8;
const MAX_KNOTS: usize = 32_768;
/// No line starts further than this from its landmark's middle, metres.
const FAR_OFF: f32 = 1e5;
const MAX_FRAMES: usize = 16;
const MAX_SHAPES: usize = 4096;
const SHAPE_WORDS: usize = 17;
/// The shapes are looked up by where they stand along the landmark, this many metres at a time.
const BIN: f32 = 8.0;
const MAX_BINS: usize = 4096;
const MAX_LIGHTS: usize = 96;
/// A bar that runs less than this along the ground for a metre of its length goes straight up.
const UPRIGHT: f32 = 1e-3;
/// The coarsest cells a landmark is drawn in (`landmarks::REALM_MOST`), metres.
const COARSEST: f32 = 1.6;

/// One place on a guide: where its line is across the landmark, how the line turns there (dw/du), how high it is and how
/// it falls across, metres a metre.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct GuideKnot {
    pub centre: f32,
    pub turn: f32,
    pub y: f32,
    pub fall: f32,
}

/// A line along the landmark that shapes may follow, straight from each knot to the next, `du` metres apart.
#[derive(Clone, Debug, PartialEq)]
pub struct Guide {
    pub u0: f32,
    pub du: f32,
    pub knots: Vec<GuideKnot>,
}

impl Guide {
    #[inline]
    fn at(&self, u: f32) -> Option<GuideKnot> {
        let f = (u - self.u0) / self.du;
        let last = self.knots.len().checked_sub(1)?;
        if !(0.0..=last as f32).contains(&f) {
            return None;
        }
        let i = (f as usize).min(last.saturating_sub(1));
        let (a, b) = (self.knots.get(i)?, self.knots.get(i + 1)?);
        let t = f - i as f32;
        let mix = |a: f32, b: f32| a + (b - a) * t;
        Some(GuideKnot { centre: mix(a.centre, b.centre), turn: mix(a.turn, b.turn), y: mix(a.y, b.y), fall: mix(a.fall, b.fall) })
    }
}

/// Where shapes stand: `a` along and `o` across. Either the landmark's own `u` and `w` turned about `origin` by `turn`
/// (cosine, sine), or, where it `follows` its guide, `u` and how far off the guide's line, square to it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Frame {
    pub height: u8,
    pub guide: u8,
    pub follows: bool,
    pub origin: [f32; 2],
    pub turn: [f32; 2],
}

impl Frame {
    pub const FOOT: Self = Self { height: OVER_FOOT, guide: 0, follows: false, origin: [0.0; 2], turn: [1.0, 0.0] };
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Shape {
    /// 0 cuts.
    pub kind: Kind,
    pub form: u8,
    pub frame: u8,
    pub flags: u16,
    /// The cells it is drawn in, from and to, in 10 cm.
    pub cells: [u16; 2],
    /// How many of it there are, `every` metres apart along `a`.
    pub count: u32,
    pub every: f32,
    /// Along, up, across.
    pub at: [f32; 3],
    pub p: [f32; 8],
}

/// How far a shape reaches in its own frame, before mirroring: along (from, to) and across.
#[derive(Clone, Copy, Debug)]
struct Bounds {
    a: [f32; 2],
    o: [f32; 2],
}

/// A column in one frame: its place, what heights are over, and which way `a` runs in the world's grid.
#[derive(Clone, Copy)]
struct Local {
    a: f32,
    o: f32,
    zero: f32,
    axis: [f32; 2],
    /// How many cells a `THIN` member takes at least.
    least: f32,
}

/// The world's column asked about: its place in the landmark, which way `u` runs in the world's grid (so that a thin
/// member takes one cell however the landmark is turned) and how high the ground under it is, if known.
#[derive(Clone, Copy, Debug)]
pub struct Plan {
    pub u: f32,
    pub w: f32,
    pub axis: [f32; 2],
    pub ground: Option<f32>,
}

#[derive(Clone, Debug, Default)]
pub struct LandmarkShapes {
    guides: Vec<Guide>,
    frames: Vec<Frame>,
    shapes: Vec<Shape>,
    bounds: Vec<Bounds>,
    /// Which shapes stand in each `BIN` metres from `from`: `held[starts[i]..starts[i + 1]]`, in painting order.
    from: f32,
    starts: Vec<u32>,
    held: Vec<u16>,
    /// How it is lit by night, for the page to read (`lights`).
    lights: Vec<f32>,
}

/// Keeps of `t` (from, to) where c0 + c1 t <= 0.
#[inline]
fn clip(t: &mut [f32; 2], c0: f32, c1: f32) {
    if c1.abs() < 1e-6 {
        if c0 > 0.0 {
            t[1] = f32::NEG_INFINITY;
        }
    } else if c1 > 0.0 {
        t[1] = t[1].min(-c0 / c1);
    } else {
        t[0] = t[0].max(-c0 / c1);
    }
}

/// Heights are counted in these to find a cell's row: 1.25 cm, and the middle of every cell there is, a quarter one's too,
/// is a whole number of them over a foot that stands on whole cells.
const GRAIN: f32 = 80.0;

/// The first row whose middle is at `y` or over it, `mid` the middle of row 0. Counted from the foot in whole grains, so
/// that a sector, whose row 0 is far below, and a cell asked for alone have the same answer: what a rounding of `mid` made of
/// it once put a deck's top in the one and not in the other. To a 64th of a grain, so that a surface at a cell's very
/// middle is on the same side of it from column to column.
#[inline]
fn row(y: f32, mid: f32, s: f32) -> i32 {
    let (each, first) = (((s * GRAIN).round() as i32).max(1), (mid * GRAIN).round() as i32);
    let over = (((y * GRAIN * 64.0).round() / 64.0).ceil() as i32).saturating_sub(first);
    over.div_euclid(each) + i32::from(over.rem_euclid(each) != 0)
}

/// The ground's height over the foot from a cell's over both: whole cells, the same whichever cell of a column it is told by.
#[inline]
pub fn ground_under(up: f32, over_g: f32) -> f32 {
    ((up - over_g) * 10.0).round() * 0.1
}

/// Whether a line grown to `half` a cell either way holds what is `off` from it. One that falls on the join of two cells is
/// the lower one's, whichever way the sums round.
#[inline]
fn within(off: f32, half: f32, s: f32) -> bool {
    let off = off + s * 0.001;
    off >= -half && off < half
}

/// Whether what is `half` wide has to be grown to `line`: also where it is only just as wide, for it may then fall between
/// two cells' middles.
#[inline]
fn thinner(half: f32, line: f32) -> bool {
    half < line * 1.05
}

impl Shape {
    fn bounds(&self) -> Bounds {
        let p = &self.p;
        let (a, o) = match self.form {
            BOX => {
                let (ea, eo) = (p[0].max(p[2]), p[1].max(p[3]));
                ([p[6].min(0.0) - ea, p[6].max(0.0) + ea], [p[7].min(0.0) - eo, p[7].max(0.0) + eo])
            }
            BAR => {
                let r = p[3].max(p[4]);
                ([p[0].min(0.0) - r, p[0].max(0.0) + r], [p[2].min(0.0) - r, p[2].max(0.0) + r])
            }
            CURVE => ([-p[0], p[0]], [-p[3], p[3]]),
            _ => {
                let k = p[4].max(1.0);
                ([-p[0] * k, p[0] * k], [-p[1] * k, p[1] * k])
            }
        };
        let run = self.every * self.count.saturating_sub(1) as f32;
        Bounds { a: [self.at[0] + a[0], self.at[0] + a[1] + run], o: [self.at[2] + o[0], self.at[2] + o[1]] }
    }

    fn valid(&self, frames: usize) -> bool {
        self.form <= TUBE
            && (self.frame as usize) < frames
            && self.flags & !FLAGS == 0
            && (self.flags & LIGHTS == 0 || matches!(self.form, BOX | TUBE))
            && self.cells[0] <= self.cells[1]
            && self.count >= 1
            && self.every.is_finite()
            && (self.count == 1 || self.every > 0.01)
            && self.at.iter().chain(&self.p).all(|v| v.is_finite())
            && match self.form {
                BOX => self.p[4] > 0.0,
                // (A square one is told by the way it runs along the ground: straight up it has none, and `rows` holds nothing.)
                BAR if self.flags & ROUND == 0 => self.p[0].hypot(self.p[2]) > UPRIGHT * self.p[0].hypot(self.p[1]).hypot(self.p[2]),
                BAR => self.p[0] != 0.0 || self.p[1] != 0.0 || self.p[2] != 0.0,
                CURVE => self.p[0] > 0.0,
                _ => self.p[0] > 0.0 && self.p[1] > 0.0 && self.p[3] > 0.0,
            }
    }

    /// The heights it holds in a column, over what its frame's heights are over: from, and up to but not including.
    #[inline]
    fn rows(&self, at: &Local, s: f32) -> Option<(f32, f32)> {
        let p = &self.p;
        let a = if self.flags & MIRROR_A != 0 { at.a.abs() } else { at.a };
        let o = if self.flags & MIRROR_O != 0 { at.o.abs() } else { at.o };
        let mut da = a - self.at[0];
        let across = o - self.at[2];
        if self.count > 1 {
            let middle = if self.form == BAR { p[0] * 0.5 } else { 0.0 };
            da -= ((da - middle) / self.every).round().clamp(0.0, (self.count - 1) as f32) * self.every;
        }
        let [gx, gz] = [at.axis[0].abs(), at.axis[1].abs()];
        // Half as wide as a line along or across this frame must be to have a cell in every row it crosses.
        let line = if self.flags & THIN != 0 { s * 0.5 * self.least(at) * gx.max(gz) } else { 0.0 };
        let (lo, hi, high) = match self.form {
            BOX => {
                let [mut a0, mut o0, mut a1, mut o1, high, corner, move_a, move_o] = *p;
                let (thin_a, thin_o) = (thinner(a0.max(a1), line), thinner(o0.max(o1), line));
                if thin_a && thin_o {
                    if !self.holds(at, da, across, s) {
                        return None;
                    }
                    return Some(self.grown(self.at[1], self.at[1] + high, high, s));
                }
                if thin_a {
                    if !within(da, line, s) {
                        return None;
                    }
                    (a0, a1) = (s, s);
                }
                if thin_o {
                    if !within(across, line, s) {
                        return None;
                    }
                    (o0, o1) = (s, s);
                }
                if corner > 0.0 {
                    let (qa, qo) = (da.abs() - (a0 - corner), across.abs() - (o0 - corner));
                    if qa > 0.0 && qo > 0.0 && qa * qa + qo * qo > corner * corner {
                        return None;
                    }
                }
                let mut t = [0.0, 1.0];
                clip(&mut t, da - a0, a0 - a1 - move_a);
                clip(&mut t, -da - a0, a0 - a1 + move_a);
                clip(&mut t, across - o0, o0 - o1 - move_o);
                clip(&mut t, -across - o0, o0 - o1 + move_o);
                (t[0] * high, t[1] * high, high)
            }
            BAR => {
                let long = (p[0] * p[0] + p[1] * p[1] + p[2] * p[2]).sqrt();
                let d = [p[0] / long, p[1] / long, p[2] / long];
                let level = d[0].hypot(d[2]);
                let m = da * d[0] + across * d[2];
                let mut t = [f32::NEG_INFINITY, f32::INFINITY];
                // Between its ends: 0 <= m + d1 y <= long.
                clip(&mut t, -m, -d[1]);
                clip(&mut t, m - long, d[1]);
                if self.flags & ROUND != 0 {
                    let r = if line > 0.0 { p[3].max(s * 0.5) } else { p[3] };
                    let off = da * da + across * across - m * m - r * r;
                    if level < UPRIGHT {
                        if off > 0.0 {
                            return None;
                        }
                    } else {
                        let root = m * m * d[1] * d[1] - level * level * off;
                        if root < 0.0 {
                            return None;
                        }
                        let (mid, half) = (m * d[1] / (level * level), root.sqrt() / (level * level));
                        t = [t[0].max(mid - half), t[1].min(mid + half)];
                    }
                } else {
                    if level < UPRIGHT {
                        return None;
                    }
                    let (ga, go) = (d[0] / level, d[2] / level);
                    // Its own run in the grid, mirrored back.
                    let (ma, mo) = (if self.flags & MIRROR_A != 0 && at.a < 0.0 { -ga } else { ga }, if self.flags & MIRROR_O != 0 && at.o < 0.0 { -go } else { go });
                    let (rx, rz) = (ma * at.axis[0] - mo * at.axis[1], ma * at.axis[1] + mo * at.axis[0]);
                    let (off, own) = (across * ga - da * go, s * 0.5 * self.least(at) * rx.abs().max(rz.abs()));
                    if if line > 0.0 && thinner(p[3], own) { !within(off, own, s) } else { off.abs() > p[3] } {
                        return None;
                    }
                    let deep = if line > 0.0 { p[4].max(s * 0.5 * d[1].abs().max(level)) } else { p[4] };
                    let mid = d[1] * m / level;
                    t = [t[0].max((mid - deep) / level), t[1].min((mid + deep) / level)];
                }
                (t[0], t[1], f32::INFINITY)
            }
            CURVE => {
                if da.abs() > p[0] || if thinner(p[3], line) { !within(across, line, s) } else { across.abs() > p[3] } {
                    return None;
                }
                let steep = p[1] + 2.0 * p[2] * da;
                let mid = (p[1] + p[2] * da) * da;
                let stretch = (1.0 + steep * steep).sqrt();
                let deep = if self.flags & ROUND != 0 { p[3] } else { p[4] };
                let mut half = deep * stretch;
                if self.flags & ROUND != 0 && !thinner(p[3], line) {
                    half = (p[3] * p[3] - across * across).max(0.0).sqrt() * stretch;
                }
                if line > 0.0 && deep < s * 0.5 {
                    half = half.max(s * 0.5 * if self.flags & JOINED != 0 { 1.0 + steep.abs() } else { steep.abs().max(1.0) });
                }
                (mid - half, mid + half, f32::INFINITY)
            }
            _ => {
                let [ra, ro, wall, high, top, wall_top, ..] = *p;
                if thinner(ra.max(ro), line) {
                    if !self.holds(at, da, across, s) {
                        return None;
                    }
                    return Some(self.grown(self.at[1], self.at[1] + high, high, s));
                }
                let ring = (da / ra).hypot(across / ro);
                let mut t = [0.0, 1.0];
                clip(&mut t, ring - 1.0, 1.0 - top);
                if wall > 0.0 {
                    let thick = |wall: f32| wall.max(line * 2.0) / ra.min(ro);
                    let (foot, head) = (1.0 - thick(wall), top - thick(wall_top));
                    clip(&mut t, foot - ring, head - foot);
                }
                (t[0] * high, t[1] * high, high)
            }
        };
        (lo < hi).then(|| self.grown(self.at[1] + lo, self.at[1] + hi, high, s))
    }

    /// The least and the most its heights can be, over what its frame's are over, within `reach` of `a` along it (`a` is
    /// mirrored already). Before a thin one is grown.
    fn heights(&self, a: f32, reach: f32) -> [f32; 2] {
        let p = &self.p;
        let [lo, hi] = match self.form {
            BOX => [0.0, p[4]],
            BAR => {
                let r = p[3].max(p[4]) * 1.5;
                [p[1].min(0.0) - r, p[1].max(0.0) + r]
            }
            CURVE => {
                let from = (a - reach - self.at[0]).clamp(-p[0], p[0]);
                let to = (a + reach - self.at[0]).clamp(-p[0], p[0]);
                let y = |a: f32| (p[1] + p[2] * a) * a;
                let turn = if p[2] != 0.0 { (-p[1] / (2.0 * p[2])).clamp(from, to) } else { from };
                let steep = [from, to].map(|a| (p[1] + 2.0 * p[2] * a).abs()).into_iter().fold(0.0, f32::max);
                let r = p[3].max(p[4]) * (1.0 + steep);
                [y(from).min(y(to)).min(y(turn)) - r, y(from).max(y(to)).max(y(turn)) + r]
            }
            _ => [0.0, p[3]],
        };
        [self.at[1] + lo, self.at[1] + hi]
    }

    /// Whether the cell at `(da, across)` from the shape's middle is the one that holds it.
    #[inline]
    fn holds(&self, at: &Local, da: f32, across: f32, s: f32) -> bool {
        // (Mirrored back, so that the two halves are asked in the same grid.)
        let da = if self.flags & MIRROR_A != 0 && at.a < 0.0 { -da } else { da };
        let across = if self.flags & MIRROR_O != 0 && at.o < 0.0 { -across } else { across };
        let (x, z) = (da * at.axis[0] - across * at.axis[1], da * at.axis[1] + across * at.axis[0]);
        let half = s * 0.5 * self.least(at);
        within(x, half, s) && within(z, half, s)
    }

    #[inline]
    fn least(&self, at: &Local) -> f32 {
        if self.flags & BOLD != 0 { at.least } else { 1.0 }
    }

    #[inline]
    fn grown(&self, lo: f32, hi: f32, high: f32, s: f32) -> (f32, f32) {
        if high >= s || self.flags & (THIN | TOP) == 0 {
            (lo, hi)
        } else if self.flags & TOP != 0 {
            (hi - s, hi)
        } else {
            let mid = (lo + hi) * 0.5;
            (mid - s * 0.5, mid + s * 0.5)
        }
    }
}

impl LandmarkShapes {
    /// None where a shape names a frame or a guide there is not, or has no size.
    pub fn new(guides: Vec<Guide>, frames: Vec<Frame>, shapes: Vec<Shape>) -> Option<Self> {
        let sized = guides.len() <= MAX_GUIDES && frames.len() <= MAX_FRAMES && !shapes.is_empty() && shapes.len() <= MAX_SHAPES;
        let guided = guides.iter().all(|g| {
            g.u0.abs() <= FAR_OFF && (0.01..=1000.0).contains(&g.du) && (2..=MAX_KNOTS).contains(&g.knots.len())
                && g.knots.iter().all(|k| [k.centre, k.turn, k.y, k.fall].iter().all(|v| v.is_finite()))
        });
        let framed = frames.iter().all(|f| {
            f.height <= OVER_GROUND
                && ((f.height != OVER_GUIDE && !f.follows) || (f.guide as usize) < guides.len())
                && f.origin.iter().chain(&f.turn).all(|v| v.is_finite())
                && (f.turn[0].hypot(f.turn[1]) - 1.0).abs() < 1e-3
        });
        let on_foot = |s: &Shape| frames.get(s.frame as usize).is_some_and(|f| !f.follows && f.height == OVER_FOOT);
        // A lamp in the middle of what mirrors it would be told twice.
        let one_place = |s: &Shape| {
            let b = s.bounds();
            on_foot(s) && (s.flags & MIRROR_A == 0 || b.a[0] > 0.0) && (s.flags & MIRROR_O == 0 || b.o[0] > 0.0)
        };
        if !sized || !guided || !framed || !shapes.iter().all(|s| s.valid(frames.len()) && (s.flags & LIGHTS == 0 || one_place(s))) {
            return None;
        }
        let bounds: Vec<Bounds> = shapes.iter().map(Shape::bounds).collect();
        let mut spans: Vec<Vec<[f32; 2]>> = Vec::with_capacity(shapes.len());
        for (shape, b) in shapes.iter().zip(&bounds) {
            let frame = frames.get(shape.frame as usize)?;
            let grow = COARSEST.min(f32::from(shape.cells[1]) * 0.1) * 0.75 + 0.1;
            let mut own = Vec::with_capacity(4);
            for flip_a in [1.0f32, -1.0] {
                if flip_a < 0.0 && shape.flags & MIRROR_A == 0 {
                    continue;
                }
                let a = [flip_a * b.a[0], flip_a * b.a[1]];
                if frame.follows {
                    own.push([a[0].min(a[1]) - grow, a[0].max(a[1]) + grow]);
                    continue;
                }
                for flip_o in [1.0f32, -1.0] {
                    if flip_o < 0.0 && shape.flags & MIRROR_O == 0 {
                        continue;
                    }
                    let mut span = [f32::INFINITY, f32::NEG_INFINITY];
                    for a in a {
                        for o in b.o {
                            let u = frame.origin[0] + a * frame.turn[0] - flip_o * o * frame.turn[1];
                            span = [span[0].min(u), span[1].max(u)];
                        }
                    }
                    own.push([span[0] - grow, span[1] + grow]);
                }
            }
            spans.push(own);
        }
        let (low, high) = spans.iter().flatten().fold((f32::INFINITY, f32::NEG_INFINITY), |(l, h), s| (l.min(s[0]), h.max(s[1])));
        let bins = ((high - low) / BIN).ceil().max(1.0) as usize;
        if bins > MAX_BINS {
            return None;
        }
        let mut lists: Vec<Vec<u16>> = vec![Vec::new(); bins];
        for (i, own) in spans.iter().enumerate() {
            for s in own {
                let (from, to) = (((s[0] - low) / BIN) as usize, ((s[1] - low) / BIN) as usize);
                for list in lists.iter_mut().take(to + 1).skip(from) {
                    if list.last() != Some(&(i as u16)) {
                        list.push(i as u16);
                    }
                }
            }
        }
        let (mut starts, mut held) = (vec![0u32], Vec::new());
        for list in lists {
            held.extend(list);
            starts.push(held.len() as u32);
        }
        held.shrink_to_fit();
        Some(Self { guides, frames, shapes, bounds, from: low, starts, held, lights: Vec::new() })
    }

    /// The same with its lights by night: numbers the page lights it by (`page/march/span-light.ts` says which). None where
    /// one is no number or there are too many.
    pub fn lit(mut self, lights: Vec<f32>) -> Option<Self> {
        if lights.len() > MAX_LIGHTS || !lights.iter().all(|v| v.is_finite()) {
            return None;
        }
        self.lights = lights;
        Some(self)
    }

    pub fn lights(&self) -> &[f32] {
        &self.lights
    }

    /// The line its first guide draws, at `u`: how far across its middle is, and how high.
    pub fn line(&self, u: f32) -> Option<[f32; 2]> {
        self.guides.first()?.at(u).map(|k| [k.centre, k.y])
    }

    /// How high the roadway along that line is at (u, w), with its fall across, and how far square to the line that is.
    pub fn road_at(&self, u: f32, w: f32) -> Option<[f32; 2]> {
        let k = self.guides.first()?.at(u)?;
        let off = (w - k.centre) / (1.0 + k.turn * k.turn).sqrt();
        Some([k.y + k.fall * off, off])
    }

    /// From where to where that line runs.
    pub fn line_ends(&self) -> Option<[f32; 2]> {
        let guide = self.guides.first()?;
        Some([guide.u0, guide.u0 + guide.du * guide.knots.len().checked_sub(1)? as f32])
    }

    /// The `i`th line painted on the roadway the first guide draws: how far from its middle, half its width, its middle
    /// along, half its length, metres; then how far on the next one like it is, how many there are, and its kind.
    pub fn mark(&self, i: usize) -> Option<[f32; 7]> {
        let on_road = |s: &&Shape| {
            let frame = self.frames.get(s.frame as usize);
            s.flags & (PAINT | MIRROR_O) == PAINT | MIRROR_O && s.form == BOX && frame.is_some_and(|f| f.follows && f.guide == 0)
        };
        let s = self.shapes.iter().filter(on_road).nth(i)?;
        Some([s.at[2], s.p[1], s.at[0], s.p[0], s.every, s.count as f32, s.kind as f32])
    }

    /// The middle of the `i`th lamp that lights what is round it (`LIGHTS`), in the landmark's own metres (u, y, w), and
    /// whether the landmark has a roof over it: 1, or 0. Each of a row and each mirror image is a lamp of its own. None past
    /// the last.
    pub fn lamp(&self, i: usize) -> Option<[f32; 4]> {
        let mut left = i;
        for s in self.shapes.iter().filter(|s| s.flags & LIGHTS != 0) {
            let images = |mirror: u16| if s.flags & mirror != 0 { 2 } else { 1 };
            let (along, across) = (images(MIRROR_A), images(MIRROR_O));
            let all = (s.count as usize).saturating_mul(along * across);
            if left >= all {
                left -= all;
                continue;
            }
            let (which, image) = (left / (along * across), left % (along * across));
            let side = |second: bool| if second { -1.0 } else { 1.0 };
            // Half way up a box whose top is moved, its middle is moved half as far.
            let (high, moved) = if s.form == BOX { (s.p[4], [s.p[6] * 0.5, s.p[7] * 0.5]) } else { (s.p[3], [0.0; 2]) };
            let a = (s.at[0] + moved[0] + which as f32 * s.every) * side(image % along == 1);
            let o = (s.at[2] + moved[1]) * side(image / along == 1);
            let Frame { origin, turn: [cos, sin], .. } = *self.frames.get(s.frame as usize)?;
            let (u, y, w) = (origin[0] + a * cos - o * sin, s.at[1] + high * 0.5, origin[1] + a * sin + o * cos);
            // (A cord it hangs by is no roof: thinner than a cell of 40 cm.)
            let plan = Plan { u, w, axis: [1.0, 0.0], ground: None };
            let roofed = (2..75).any(|k| self.kind_at(&plan, y + k as f32 * 0.4, 0.4) != 0);
            return Some([u, y, w, f32::from(u8::from(roofed))]);
        }
        None
    }

    pub fn heap_bytes(&self) -> usize {
        self.guides.iter().map(|g| g.knots.capacity() * size_of::<GuideKnot>()).sum::<usize>()
            + self.frames.capacity() * size_of::<Frame>()
            + self.shapes.capacity() * (size_of::<Shape>() + size_of::<Bounds>())
            + self.starts.capacity() * 4
            + self.held.capacity() * 2
            + self.lights.capacity() * 4
    }

    pub fn shapes(&self) -> &[Shape] {
        &self.shapes
    }

    fn near(&self, u: f32) -> &[u16] {
        let f = (u - self.from) / BIN;
        if f < 0.0 {
            return &[];
        }
        let i = f as usize;
        match (self.starts.get(i), self.starts.get(i + 1)) {
            (Some(&from), Some(&to)) => self.held.get(from as usize..to as usize).unwrap_or(&[]),
            _ => &[],
        }
    }

    fn local(&self, frame: &Frame, plan: &Plan) -> Option<Local> {
        let guide = if frame.follows || frame.height == OVER_GUIDE { Some(self.guides.get(frame.guide as usize)?.at(plan.u)?) } else { None };
        // `a` runs along (du, dw) in the landmark's frame.
        let (a, o, [du, dw]) = match (frame.follows, guide) {
            (true, Some(g)) => {
                let long = (1.0 + g.turn * g.turn).sqrt();
                (plan.u, (plan.w - g.centre) / long, [1.0 / long, g.turn / long])
            }
            _ => {
                let (u, w, [c, s]) = (plan.u - frame.origin[0], plan.w - frame.origin[1], frame.turn);
                (u * c + w * s, w * c - u * s, [c, s])
            }
        };
        let zero = match frame.height {
            OVER_GUIDE => guide.map(|g| g.y + g.fall * if frame.follows { o } else { 0.0 })?,
            OVER_GROUND => plan.ground?,
            _ => 0.0,
        };
        let [c, s] = plan.axis;
        Some(Local { a, o, zero, axis: [du * c - dw * s, du * s + dw * c], least: 1.0 })
    }

    /// Each shape that holds something of a column, in painting order: its kind and the heights it holds.
    #[inline]
    fn each(&self, plan: &Plan, s: f32, take: impl FnMut(&Shape, f32, f32)) {
        self.each_of(self.near(plan.u).iter().copied(), plan, s, s * 0.75, |_, shape, at| shape.rows(at, s), take);
    }

    /// `each` of some of the shapes: those that come within `grow` of the column, by what `rows` says each holds there.
    #[inline]
    fn each_of(&self, some: impl Iterator<Item = u16>, plan: &Plan, s: f32, grow: f32, mut rows: impl FnMut(u16, &Shape, &Local) -> Option<(f32, f32)>, mut take: impl FnMut(&Shape, f32, f32)) {
        let dm = ((s * 10.0).round() as u16).max(1);
        let mut locals: [Option<Option<Local>>; MAX_FRAMES] = [None; MAX_FRAMES];
        for i in some {
            let (Some(shape), Some(b)) = (self.shapes.get(i as usize), self.bounds.get(i as usize)) else { continue };
            if dm < shape.cells[0] || dm > shape.cells[1] {
                continue;
            }
            let Some(slot) = locals.get_mut(shape.frame as usize) else { continue };
            let Some(at) = *slot.get_or_insert_with(|| self.frames.get(shape.frame as usize).and_then(|f| self.local(f, plan))) else { continue };
            let o = if shape.flags & MIRROR_O != 0 { at.o.abs() } else { at.o };
            let a = if shape.flags & MIRROR_A != 0 { at.a.abs() } else { at.a };
            if o < b.o[0] - grow || o > b.o[1] + grow || a < b.a[0] - grow || a > b.a[1] + grow {
                continue;
            }
            if let Some((lo, hi)) = rows(i, shape, &at) {
                take(shape, at.zero + lo, at.zero + hi);
            }
        }
    }

    /// The shapes that may hold anything of a round of columns `reach` about `plan`, between the heights `rows` over the foot,
    /// in cells of `s` metres told in quarters: what `quarters` has to ask there. None where no shape there is told in
    /// quarter cells. A sector asks this once: nearly every column of one beside a rope has nothing of it, and asking each
    /// what stands near it took longer than all the rest of the sector's making. The ground under them differs, so what
    /// stands on it is taken at any height.
    pub fn quartered_within(&self, plan: &Plan, reach: f32, rows: [f32; 2], s: f32, out: &mut Vec<u16>) {
        out.clear();
        let all = s > ALL_QUARTERS * 0.9;
        // (A line that bends within the round takes its shapes a little nearer than they stand from its middle.)
        let grow = reach * 1.25 + s * 2.0;
        let mut locals: [Option<(Option<Local>, [f32; 2])>; MAX_FRAMES] = [None; MAX_FRAMES];
        let (dm, whole) = (((s * 2.5).round() as u16).max(1), ((s * 10.0).round() as u16).max(1));
        let mut any = false;
        let bins = [plan.u - reach, plan.u + reach].map(|u| ((u - self.from) / BIN).floor().clamp(0.0, self.starts.len().saturating_sub(2) as f32) as usize);
        for bin in bins[0]..=bins[1] {
            let (Some(&from), Some(&to)) = (self.starts.get(bin), self.starts.get(bin + 1)) else { continue };
            for &i in self.held.get(from as usize..to as usize).unwrap_or(&[]) {
                let (Some(shape), Some(b)) = (self.shapes.get(i as usize), self.bounds.get(i as usize)) else { continue };
                let in_quarters = all || shape.flags & QUARTERED != 0;
                let sizes = shape.cells[0]..=shape.cells[1];
                if !(sizes.contains(&dm) || in_quarters && sizes.contains(&whole)) || out.contains(&i) {
                    continue;
                }
                let Some(slot) = locals.get_mut(shape.frame as usize) else { continue };
                let (at, zero) = *slot.get_or_insert_with(|| {
                    let mut zero = [f32::INFINITY, f32::NEG_INFINITY];
                    let Some(f) = self.frames.get(shape.frame as usize) else { return (None, zero) };
                    let [mid, near, far] = [0.0, -reach, reach].map(|du| self.local(f, &Plan { u: plan.u + du, ground: Some(0.0), ..*plan }));
                    for l in [mid, near, far].iter().flatten() {
                        zero = if f.height == OVER_GROUND { [f32::NEG_INFINITY, f32::INFINITY] } else { [zero[0].min(l.zero), zero[1].max(l.zero)] };
                    }
                    (mid, zero)
                });
                if zero[0] > zero[1] {
                    continue;
                }
                // (A guide that ends within the round, short of its middle, says nothing of where its shapes are: they are taken.)
                if let Some(at) = at {
                    let o = if shape.flags & MIRROR_O != 0 { at.o.abs() } else { at.o };
                    let a = if shape.flags & MIRROR_A != 0 { at.a.abs() } else { at.a };
                    if o < b.o[0] - grow || o > b.o[1] + grow || a < b.a[0] - grow || a > b.a[1] + grow {
                        continue;
                    }
                    let [lo, hi] = shape.heights(a, grow);
                    // A guide climbs between where it was asked, and falls across.
                    let slack = s * 2.0 + reach * 0.1;
                    if zero[1] + hi + slack < rows[0] || zero[0] + lo - slack > rows[1] {
                        continue;
                    }
                }
                any |= in_quarters;
                out.push(i);
            }
        }
        if !any {
            out.clear();
        }
        // Painting order.
        out.sort_unstable();
    }

    /// What the shapes make of a column of cells `s` metres wide in cells a quarter of that, `foot` the height of row 0's
    /// lower side: `out` has the 4 x 4 thinner columns, x first, of 256 rows. Answers which rows to take from it: where any
    /// shape is, or in smaller cells than `ALL_QUARTERS` where one that is `QUARTERED` is. In either size of cell: a hanger is
    /// one post in whole cells and its two ropes in quarter ones, and where those are in the columns beside, the post goes.
    /// `some` is what `quartered_within` found round it.
    /// A far cell can hold finer ones (`Scratch::sector_fine_runs`), so a rope is drawn as thin there as two levels nearer.
    pub fn quarters(&self, some: &[u16], plan: &Plan, foot: f32, s: f32, near: &mut Vec<u16>, out: &mut [[Kind; 256]; 16]) -> std::ops::Range<usize> {
        near.clear();
        let fine = s * 0.25;
        let all = s > ALL_QUARTERS * 0.9;
        let told = |shape: &Shape| all || shape.flags & QUARTERED != 0;
        let (mut first, mut end) = (256, 0);
        self.each_of(some.iter().copied(), plan, s, s * 0.75, |_, shape, at| if told(shape) { shape.rows(at, s) } else { None }, |_, lo, hi| {
            let mid = foot + s * 0.5;
            let (from, to) = (row(lo, mid, s).max(0), row(hi, mid, s).min(64));
            if from < to {
                (first, end) = (first.min(from as usize * 4), end.max(to as usize * 4));
            }
        });
        let mut any = end > 0;
        self.each_of(some.iter().copied(), plan, fine, s, |i, shape, _| { near.push(i); any |= told(shape); None }, |_, _, _| {});
        if !any {
            return 0..0;
        }
        out.fill([0; 256]);
        let [c, n] = plan.axis;
        for (i, column) in out.iter_mut().enumerate() {
            let (x, z) = (((i % 4) as f32 - 1.5) * fine, ((i / 4) as f32 - 1.5) * fine);
            let own = Plan { u: plan.u + x * c + z * n, w: plan.w + z * c - x * n, ..*plan };
            self.each_of(near.iter().copied(), &own, fine, fine * 1.5, |_, shape, at| shape.rows(&Local { least: 2.0, ..*at }, fine), |shape, lo, hi| {
                let mid = foot + fine * 0.5;
                let (from, to) = (row(lo, mid, fine).max(0), row(hi, mid, fine).min(256));
                if from < to {
                    let (from, to) = (from as usize, to as usize);
                    if told(shape) {
                        (first, end) = (first.min(from), end.max(to));
                    }
                    column[from..to].fill(shape.kind);
                }
            });
        }
        first.min(end)..end
    }

    /// What the shapes make of the cells `rows` of a column, `mid` the middle of cell 0 over the foot, `s` their size in
    /// metres. A cell none of them holds is left as it is.
    pub fn column(&self, plan: &Plan, mid: f32, s: f32, rows: std::ops::Range<usize>, out: &mut [Kind; 64]) {
        let (first, end) = (rows.start as i32, rows.end.min(64) as i32);
        self.each(plan, s, |shape, lo, hi| {
            let (from, to) = (row(lo, mid, s).max(first), row(hi, mid, s).min(end));
            if from < to {
                if let Some(cells) = out.get_mut(from as usize..to as usize) {
                    cells.fill(shape.kind);
                }
            }
        });
    }

    /// What the shapes make of the one cell whose middle is `mid` over the foot.
    pub fn kind_at(&self, plan: &Plan, mid: f32, s: f32) -> Kind {
        let mut made = 0;
        self.each(plan, s, |shape, lo, hi| {
            if row(lo, mid, s) <= 0 && row(hi, mid, s) > 0 {
                made = shape.kind;
            }
        });
        made
    }

    pub fn encode(&self, out: &mut Vec<u8>) {
        let mut word = |w: u32| out.extend_from_slice(&w.to_le_bytes());
        word(self.guides.len() as u32);
        word(self.frames.len() as u32);
        word(self.shapes.len() as u32);
        for g in &self.guides {
            word(g.u0.to_bits());
            word(g.du.to_bits());
            word(g.knots.len() as u32);
            for k in &g.knots {
                for v in [k.centre, k.turn, k.y, k.fall] {
                    word(v.to_bits());
                }
            }
        }
        for f in &self.frames {
            word(u32::from(f.height) | (u32::from(f.guide) << 8) | (u32::from(f.follows) << 16));
            for v in f.origin.iter().chain(&f.turn) {
                word(v.to_bits());
            }
        }
        for s in &self.shapes {
            word(u32::from(s.kind) | (u32::from(s.form) << 16) | (u32::from(s.frame) << 24));
            word(u32::from(s.flags));
            word(u32::from(s.cells[0]) | (u32::from(s.cells[1]) << 16));
            word(s.count);
            word(s.every.to_bits());
            for v in s.at.iter().chain(&s.p) {
                word(v.to_bits());
            }
            word(0);
        }
        word(self.lights.len() as u32);
        for v in &self.lights {
            word(v.to_bits());
        }
    }

    pub fn decode(bytes: &[u8], cursor: &mut usize) -> Option<Self> {
        fn next(bytes: &[u8], cursor: &mut usize) -> Option<u32> {
            let w = bytes.get(*cursor..cursor.checked_add(4)?)?;
            *cursor += 4;
            Some(u32::from_le_bytes(w.try_into().ok()?))
        }
        let mut word = || next(bytes, cursor);
        let (guide_n, frame_n, shape_n) = (word()? as usize, word()? as usize, word()? as usize);
        if guide_n > MAX_GUIDES || frame_n > MAX_FRAMES || shape_n > MAX_SHAPES || shape_n * SHAPE_WORDS * 4 > bytes.len() {
            return None;
        }
        let mut guides = Vec::with_capacity(guide_n);
        for _ in 0..guide_n {
            let (u0, du, knot_n) = (f32::from_bits(word()?), f32::from_bits(word()?), word()? as usize);
            if knot_n > MAX_KNOTS || knot_n * 16 > bytes.len() {
                return None;
            }
            let mut knots = Vec::with_capacity(knot_n);
            for _ in 0..knot_n {
                let mut v = || Some(f32::from_bits(word()?));
                knots.push(GuideKnot { centre: v()?, turn: v()?, y: v()?, fall: v()? });
            }
            guides.push(Guide { u0, du, knots });
        }
        let mut frames = Vec::with_capacity(frame_n);
        for _ in 0..frame_n {
            let head = word()?;
            let mut v = || Some(f32::from_bits(word()?));
            let (origin, turn) = ([v()?, v()?], [v()?, v()?]);
            frames.push(Frame { height: head as u8, guide: (head >> 8) as u8, follows: head & (1 << 16) != 0, origin, turn });
        }
        let mut shapes = Vec::with_capacity(shape_n);
        for _ in 0..shape_n {
            let (head, flags, cells, count, every) = (word()?, word()?, word()?, word()?, f32::from_bits(word()?));
            let mut at = [0.0; 3];
            for v in &mut at {
                *v = f32::from_bits(word()?);
            }
            let mut p = [0.0; 8];
            for v in &mut p {
                *v = f32::from_bits(word()?);
            }
            word()?;
            shapes.push(Shape {
                kind: head as u16,
                form: (head >> 16) as u8,
                frame: (head >> 24) as u8,
                flags: u16::try_from(flags).ok()?,
                cells: [cells as u16, (cells >> 16) as u16],
                count,
                every,
                at,
                p,
            });
        }
        // (A record written before landmarks had lights ends here: it has none.)
        let light_n = if *cursor == bytes.len() { 0 } else { next(bytes, cursor)? as usize };
        if light_n > MAX_LIGHTS {
            return None;
        }
        let mut lights = Vec::with_capacity(light_n);
        for _ in 0..light_n {
            lights.push(f32::from_bits(next(bytes, cursor)?));
        }
        Self::new(guides, frames, shapes)?.lit(lights)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LEVEL: [f32; 2] = [1.0, 0.0];

    fn shape(form: u8, flags: u16, at: [f32; 3], p: &[f32]) -> Shape {
        let mut all = [0.0; 8];
        all[..p.len()].copy_from_slice(p);
        Shape { kind: 7, form, frame: 0, flags, cells: [1, 16], count: 1, every: 0.0, at, p: all }
    }

    fn of(shapes: Vec<Shape>) -> LandmarkShapes {
        LandmarkShapes::new(vec![], vec![Frame::FOOT], shapes).expect("valid shapes")
    }

    fn at(s: &LandmarkShapes, u: f32, y: f32, w: f32, cell: f32) -> Kind {
        s.kind_at(&Plan { u, w, axis: LEVEL, ground: None }, y, cell)
    }

    #[test]
    fn a_column_and_its_single_cells_agree_for_every_form_and_cell_size() {
        let deck = Guide { u0: -40.0, du: 10.0, knots: (0..9).map(|i| GuideKnot { centre: i as f32, turn: 0.1, y: 10.0 + i as f32 * 0.35, fall: 0.03 }).collect() };
        let on_deck = Frame { height: OVER_GUIDE, guide: 0, follows: true, ..Frame::FOOT };
        let turned = Frame { height: OVER_GROUND, origin: [3.0, -2.0], turn: [0.8, -0.6], ..Frame::FOOT };
        let mut shapes = vec![
            shape(BOX, 0, [0.0, 0.0, 0.0], &[6.0, 4.0, 5.0, 2.0, 12.0, 0.0, 0.5, 0.0]),
            shape(BOX, 0, [0.0, 2.0, 0.0], &[4.0, 3.0, 4.0, 3.0, 2.0, 1.5]),
            shape(BAR, THIN, [-20.0, 1.0, 5.0], &[15.0, 9.0, -3.0, 0.2, 0.3]),
            shape(BAR, THIN | ROUND, [-20.0, 1.0, -5.0], &[15.0, 9.0, 3.0, 0.3]),
            shape(CURVE, THIN | ROUND | JOINED, [0.0, 14.0, 6.0], &[30.0, 0.1, 0.01, 0.4]),
            shape(TUBE, 0, [20.0, 0.0, 0.0], &[8.0, 5.0, 1.0, 6.0, 0.8, 0.6]),
            shape(BOX, THIN | MIRROR_O, [-35.0, 0.0, 4.0], &[0.05, 0.05, 0.05, 0.05, 3.0]),
            shape(BOX, THIN | TOP, [0.0, -0.3, 0.0], &[40.0, 5.0, 40.0, 5.0, 0.3]),
            shape(BOX, THIN, [2.0, 0.0, 1.0], &[2.0, 0.1, 2.0, 0.1, 0.5]),
        ];
        shapes[6].count = 9;
        shapes[6].every = 7.5;
        shapes[7].frame = 1;
        shapes[8].frame = 2;
        for (i, s) in shapes.iter_mut().enumerate() {
            s.kind = i as Kind + 1;
        }
        let all = LandmarkShapes::new(vec![deck], vec![Frame::FOOT, on_deck, turned], shapes).and_then(|s| s.lit(vec![3.5, -7.0])).expect("valid shapes");
        let (mut held, mut bytes) = (0, Vec::new());
        all.encode(&mut bytes);
        let mut cursor = 0;
        let read = LandmarkShapes::decode(&bytes, &mut cursor).expect("reads its own bytes");
        assert_eq!((all.line_ends(), read.line(0.0), all.line(1e6)), (read.line_ends(), all.line(0.0), None));
        assert!(all.line(all.line_ends().expect("a line")[1]).is_some(), "the line is told to its very end");
        assert_eq!((cursor, &read.shapes, &read.held, read.lights()), (bytes.len(), &all.shapes, &all.held, &[3.5, -7.0][..]));
        assert!(of(vec![shape(BOX, 0, [0.0; 3], &[1.0, 1.0, 1.0, 1.0, 1.0])]).lit(vec![f32::NAN]).is_none());
        // A record from before landmarks had lights (#2325) ends with its last shape: the same landmark, unlit. One cut short
        // in its lights, or that says there are more than there may be, is no record.
        let (old, mut cursor) = (bytes.len() - 12, 0);
        let unlit = LandmarkShapes::decode(&bytes[..old], &mut cursor).expect("reads a record without lights");
        assert_eq!((cursor, &unlit.shapes, unlit.lights()), (old, &all.shapes, &[][..]));
        assert!(LandmarkShapes::decode(&bytes[..old + 8], &mut 0).is_none());
        let many = [&bytes[..old], &u32::MAX.to_le_bytes(), &bytes[old + 4..]].concat();
        assert!(LandmarkShapes::decode(&many, &mut 0).is_none());
        for s in [0.1f32, 0.2, 0.4, 0.8, 1.6] {
            for k in 0..900 {
                let (u, w) = ((k % 30) as f32 * 2.77 - 41.0, (k / 30) as f32 * 0.61 - 9.0);
                let plan = Plan { u, w, axis: [0.92388, 0.382_683], ground: Some(1.3) };
                let mut cells = [0; 64];
                all.column(&plan, -1.0 + s * 0.5, s, 3..61, &mut cells);
                for (i, &made) in cells.iter().enumerate() {
                    let want = if (3..61).contains(&i) { read.kind_at(&plan, -1.0 + s * 0.5 + i as f32 * s, s) } else { 0 };
                    assert_eq!(made, want, "cell {i} of {s} m at ({u}, {w})");
                    held += usize::from(made != 0);
                }
            }
        }
        assert!(held > 10_000, "{held} cells held");
    }

    #[test]
    fn a_lamp_that_lights_is_told_where_its_cells_are() {
        let turned = Frame { origin: [3.0, -2.0], turn: [0.8, -0.6], ..Frame::FOOT };
        let mut row = shape(BOX, LIGHTS | MIRROR_O, [1.0, 4.0, 6.0], &[0.3, 0.3, 0.3, 0.3, 0.6]);
        (row.frame, row.count, row.every) = (1, 3, 5.0);
        let dark = shape(BOX, 0, [0.0, 0.0, 0.0], &[0.3, 0.3, 0.3, 0.3, 0.6]);
        let ring = shape(TUBE, LIGHTS | MIRROR_A, [30.0, 8.0, 1.0], &[0.4, 0.4, 0.0, 0.5, 1.0]);
        let roof = shape(BOX, 0, [-30.0, 12.0, 1.0], &[2.0, 2.0, 2.0, 2.0, 0.5]);
        let all = LandmarkShapes::new(vec![], vec![Frame::FOOT, turned], vec![row, dark, ring, roof]).expect("valid shapes");
        let lamps: Vec<_> = (0..).map_while(|i| all.lamp(i)).collect();
        assert_eq!(lamps.len(), 3 * 2 + 2, "each of a row and each mirror image, and none that only glows");
        for (i, &[u, y, w, _]) in lamps.iter().enumerate() {
            assert_eq!(at(&all, u, y, w, 0.1), 7, "lamp {i} hangs at ({u}, {y}, {w})");
            assert!(lamps[..i].iter().all(|l| (l[0] - u).hypot(l[2] - w) > 1.0), "lamp {i} is told once");
        }
        assert_eq!(lamps.iter().filter(|l| l[3] != 0.0).map(|l| l[0]).collect::<Vec<_>>(), [-30.0], "one hangs under a roof");
        let deck = Guide { u0: -40.0, du: 40.0, knots: vec![GuideKnot::default(); 3] };
        let on_deck = Frame { height: OVER_GUIDE, guide: 0, follows: true, ..Frame::FOOT };
        assert!(LandmarkShapes::new(vec![deck], vec![on_deck], vec![Shape { frame: 0, ..row }]).is_none(), "a lamp on a guide has no one place");
        assert!(LandmarkShapes::new(vec![], vec![Frame::FOOT], vec![shape(BAR, LIGHTS, [0.0; 3], &[1.0, 0.0, 0.0, 0.1, 0.1])]).is_none());
        let alone = |lamp: Shape| LandmarkShapes::new(vec![], vec![Frame::FOOT], vec![lamp]);
        let leaning = alone(shape(BOX, LIGHTS | MIRROR_A, [5.0, 0.0, 2.0], &[0.3, 0.3, 0.3, 0.3, 2.0, 0.0, 4.0, 1.0])).expect("a valid shape");
        for i in 0..2 {
            let [u, y, w, _] = leaning.lamp(i).expect("two of them");
            assert_eq!((u.abs(), y, w, at(&leaning, u, y, w, 0.1)), (7.0, 1.0, 2.5, 7));
        }
        assert!(alone(shape(BOX, LIGHTS | MIRROR_O, [5.0, 0.0, 0.0], &[0.3, 0.3, 0.3, 0.3, 0.6])).is_none(), "one in its own mirror is one lamp, not two");
        assert!(alone(shape(TUBE, LIGHTS | MIRROR_A, [0.2, 0.0, 9.0], &[0.4, 0.4, 0.0, 0.5, 1.0])).is_none());
    }

    #[test]
    fn a_square_bar_straight_up_is_refused_and_a_round_one_is_there() {
        let up = |flags: u16| LandmarkShapes::new(vec![], vec![Frame::FOOT], vec![shape(BAR, flags, [0.0; 3], &[0.0, 5.0, 0.0, 0.2, 0.2])]);
        assert!(up(THIN).is_none(), "it would hold nothing, and nobody would be told");
        assert_eq!(at(&up(THIN | ROUND).expect("a post"), 0.0, 2.5, 0.0, 0.1), 7);
    }

    /// A sector asks for a column from its floor up, a shot or a wheel for one cell alone: both by the world's own sums.
    #[test]
    fn a_cell_asked_for_alone_is_its_sectors_wherever_a_decks_top_falls() {
        let mut held = 0;
        for (size, foot) in [1i32, 2, 4, 8, 16].into_iter().flat_map(|size| [0i32, -3, 1007].map(|foot| (size, foot))) {
            let s = size as f32 * 0.1;
            let low = (750 + foot).div_euclid(64 * size) * 64 * size;
            let mid = |y: i32| (y - foot) as f32 * 0.1 + size as f32 * 0.05;
            let plan = Plan { u: 0.0, w: 0.0, axis: LEVEL, ground: None };
            // Every height there is within a millimetre of a cell's middle: where one sum may say over it and another under.
            let at_mid = mid((750 + foot).div_euclid(size) * size);
            for top in ((at_mid - 1e-3).to_bits()..(at_mid + 1e-3).to_bits()).map(f32::from_bits) {
                let road = of(vec![shape(BOX, 0, [0.0; 3], &[50.0, 10.0, 50.0, 10.0, top])]);
                let mut cells = [0; 64];
                road.column(&plan, mid(low), s, 0..64, &mut cells);
                for (i, &made) in cells.iter().enumerate() {
                    assert_eq!(made, road.kind_at(&plan, mid(low + i as i32 * size), s), "cell {i} of {s} m, a deck at {top} over a foot at {foot}");
                    held += usize::from(made != 0);
                }
            }
        }
        assert!(held > 10_000, "{held} cells held");
        // And the ground under them is as high whichever cell of the column says so.
        for g in -40..40 {
            assert!((-300..900).all(|y| ground_under(y as f32 * 0.1 + 0.05, (y - g) as f32 * 0.1 + 0.05) == ground_under(0.05, -g as f32 * 0.1 + 0.05)));
        }
    }

    #[test]
    fn a_post_is_one_cell_and_a_rail_one_unbroken_line_however_the_landmark_is_turned() {
        let post = of(vec![shape(BOX, THIN, [0.0, 0.0, 0.0], &[0.05, 0.05, 0.05, 0.05, 9.0])]);
        let rail = of(vec![shape(BOX, THIN, [0.0, 0.0, 0.0], &[20.0, 0.03, 20.0, 0.03, 0.05])]);
        for degrees in [0.0f32, 13.0, 22.5, 45.0, 71.0] {
            let (sin, cos) = degrees.to_radians().sin_cos();
            for s in [0.2f32, 0.8, 1.6] {
                let plan = |x: i32, z: i32, off: f32| {
                    let (x, z) = ((x as f32 + 0.5) * s + off, (z as f32 + 0.5) * s - off * 0.3);
                    Plan { u: x * cos + z * sin, w: z * cos - x * sin, axis: [cos, sin], ground: None }
                };
                for off in [0.0, 0.13, 0.41] {
                    let count = (-4..4).flat_map(|x| (-4..4).map(move |z| (x, z))).filter(|&(x, z)| post.kind_at(&plan(x, z, off), 3.0, s) != 0).count();
                    assert_eq!(count, 1, "a post in cells of {s} m turned {degrees}");
                    // One row or column after another along the rail's own steeper way, one cell in each.
                    for k in -5..5 {
                        let cells = (-14..14).filter(|&j| {
                            let (x, z) = if cos >= sin { (k, j) } else { (j, k) };
                            (-3..3).any(|y| rail.kind_at(&plan(x, z, off), (y as f32 + 0.5) * s, s) != 0)
                        });
                        assert_eq!(cells.count(), 1, "a rail in cells of {s} m turned {degrees}");
                    }
                }
            }
        }
    }

    #[test]
    fn a_roadway_keeps_its_top_and_one_cell_in_coarse_cells() {
        let road = of(vec![shape(BOX, THIN | TOP, [0.0, 77.35, 0.0], &[50.0, 10.0, 50.0, 10.0, 0.3])]);
        for s in [0.4f32, 0.8, 1.6] {
            let held: Vec<f32> = (0..400).map(|i| (i as f32 + 0.5) * s).filter(|&y| at(&road, 0.0, y, 0.0, s) != 0).collect();
            assert_eq!(held.len(), 1, "{held:?}");
            assert!((held[0] + s * 0.5 - 77.65).abs() <= s * 0.5 + 1e-3, "its top at {} in cells of {s} m", held[0] + s * 0.5);
        }
    }

    #[test]
    fn the_last_shape_painted_is_the_cell_and_kind_0_cuts() {
        let mut cut = shape(BOX, 0, [0.0, 0.0, 0.0], &[1.0, 1.0, 1.0, 1.0, 4.0]);
        cut.kind = 0;
        let mut paint = shape(BOX, 0, [3.0, 0.0, 0.0], &[1.0, 1.0, 1.0, 1.0, 1.0]);
        paint.kind = 9;
        let all = of(vec![shape(BOX, 0, [0.0, 0.0, 0.0], &[5.0, 5.0, 5.0, 5.0, 10.0]), cut, paint]);
        assert_eq!([at(&all, 0.05, 1.0, 0.05, 0.1), at(&all, 3.0, 0.5, 0.0, 0.1), at(&all, 3.0, 1.5, 0.0, 0.1), at(&all, 0.0, 5.0, 0.0, 0.1)], [0, 9, 7, 7]);
    }

    #[test]
    fn malformed_bytes_and_shapes_are_refused() {
        let all = of(vec![shape(BOX, 0, [0.0; 3], &[1.0, 1.0, 1.0, 1.0, 1.0])]);
        let mut bytes = Vec::new();
        all.encode(&mut bytes);
        // (Its last word says how many lights it has: a record that ends before that one is an older one, and has none.)
        for cut in 0..bytes.len() {
            assert_eq!(LandmarkShapes::decode(&bytes[..cut], &mut 0).is_some(), cut == bytes.len() - 4, "cut at {cut}");
        }
        for (word, value) in [(0, u32::MAX), (2, u32::MAX), (2, 0), (8, 9 << 16), (8, 7 << 24), (9, u32::MAX), (11, 0), (13, f32::NAN.to_bits())] {
            let mut bad = bytes.clone();
            bad[word * 4..word * 4 + 4].copy_from_slice(&value.to_le_bytes());
            assert!(LandmarkShapes::decode(&bad, &mut 0).is_none(), "word {word} as {value:x}");
        }
        let far = shape(BOX, 0, [1e9, 0.0, 0.0], &[1.0, 1.0, 1.0, 1.0, 1.0]);
        assert!(LandmarkShapes::new(vec![], vec![Frame::FOOT], vec![far, shape(BOX, 0, [0.0; 3], &[1.0, 1.0, 1.0, 1.0, 1.0])]).is_none());
        // A line of no length or without an end would be asked for its height for ever.
        let along = |u0: f32, du: f32| {
            let line = Guide { u0, du, knots: vec![GuideKnot::default(); 2] };
            LandmarkShapes::new(vec![line], vec![Frame::FOOT], vec![shape(BOX, 0, [0.0; 3], &[1.0, 1.0, 1.0, 1.0, 1.0])]).is_some()
        };
        assert_eq!([along(0.0, 10.0), along(1e9, 10.0), along(0.0, 1e-20), along(0.0, 1e30), along(f32::NAN, 1.0), along(0.0, f32::NAN)], [true, false, false, false, false, false]);
        let unguided = Frame { height: OVER_GUIDE, ..Frame::FOOT };
        assert!(LandmarkShapes::new(vec![], vec![unguided], vec![shape(BOX, 0, [0.0; 3], &[1.0, 1.0, 1.0, 1.0, 1.0])]).is_none());
    }
}
