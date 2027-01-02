//! Bodies (#146): pieces of the world that have come loose and move. A body is a small box of
//! cells with a place, a turn, a speed and a spin. It falls, strikes the standing world and other
//! bodies, slides and tips, and when it has lain still for a moment it is cells of the world
//! again, as it lies. That last step is what keeps a ruin cheap: a heap is the world, not a
//! thousand bodies, and the next thing to fall lands on it.
//!
//! Lengths are in the finest cells (10 cm) and times in seconds. A body meets things at points:
//! corners of its own cells, a few hundred at most, tried against whatever is solid where they
//! are. Each touch pushes along the way out of the solid and rubs across it; a handful of
//! touches a body, the ones furthest out each way, is enough for it to stand, lean or lie.
//! This is not exact, and it is not the same on every machine to the last bit: what a world
//! process decides is what everyone sees.

use crate::broadphase::{Aabb, Broadphase, IslandSolver};
use crate::hash::hash3;
use crate::kinds::{ASPHALT, BRICK, CONCRETE, EARTH, GLASS, GRASS, LEAVES, PLASTER, ROCK, ROOFING, SAND, WATER, WOOD, breaks_at, burns, charged, gives_way, material, rubble, weighs};
use crate::scratch::{BoxRun, Run, Scratch};
use crate::support::{self, Region};
use crate::tree::{CELLS, Kind, SIDE, at, at as at_cell};
use crate::{Edit, SETTLE, WIDE, city, fill_of};

pub mod ballast;
pub mod carve;
mod hull;
mod fittings;
mod knock;
mod living;
mod mend;
pub use living::Spared;
pub use living::{
    LIVING_DAMAGE_CARVED_WHEELS, LIVING_DAMAGE_DETACHED_PANELS, LIVING_DAMAGE_DETACHED_WHEELS,
    LIVING_DAMAGE_FLAGS, LIVING_DAMAGE_HULL_CRUSH, LIVING_DAMAGE_PANEL_HEALTH,
    LIVING_DAMAGE_TIRE_PRESSURE, LIVING_DAMAGE_TIRE_PUNCTURED, LIVING_DAMAGE_TIRE_SHREDDED,
    LIVING_DAMAGE_WEAR, LIVING_DAMAGE_WHEEL_HEALTH, LIVING_DAMAGE_WORDS,
};
#[cfg(feature = "test-ffi")]
pub use living::LIVING_SPEC_FLOATS;
#[cfg(feature = "test-ffi")]
pub(crate) use living::{SCRAPE_WORDS, WHEELS_WORDS};
mod pilot;
mod sleep;
pub mod anomalies;
pub(crate) mod stats;
pub use stats::StepStats;
#[cfg(any(test, feature = "offline-tools"))] pub mod sim_scenarios;
#[cfg(test)]
mod contacts;
#[cfg(test)]
mod pileup;
#[cfg(test)]
mod sleeping;
mod adrift;
mod breach;
mod breakup;
mod burnt;
mod cleave;
mod domino;
mod drawn;
mod far;
pub(crate) mod float;
mod ground;
mod queries;
mod release;
mod settle;
mod skin;
mod solver_step;
mod systems;
mod timber;
mod trunk;
pub use systems::wrecker::{WreckerRig, WreckerSpec};
mod vehicle;
pub use domino::{
    BREAKAWAY_DEFAULT_DIP, BREAKAWAY_MAX_DIP, BREAKAWAY_MIN_DIP, BreakawaySupport,
    DominoCrushIntent, domino_crush_threshold,
};
use breakup::*;
pub(crate) use burnt::Undercut;
use cleave::*;
use settle::*;
use vehicle::*;
pub use living::{Foot, Live, Struck, panel_local_box};
pub(crate) use living::{crush_cells, impact_severity};

/// How fast things fall faster: cells a second, each second.
pub const G: f32 = 98.0;
/// One step of the solver, seconds. A cell is 10 cm, so a step is short.
pub const STEP: f32 = 1.0 / 120.0;
/// Fixed 60 Hz cadence (`2 * STEP`) for time-sliced queues in `Bodies::advance` and the Cleave's gathering in
/// `Bodies::hang_tick` (#334).
const QUEUE_TICK: f32 = 1.0 / 60.0;
/// The most `QUEUE_TICK` slices of queued work one call runs. Two keep pace at 30 frames a second; what a slower or
/// sped-up call owes beyond them is carried to the next call rather than dropped (#334).
const QUEUE_SLICES: u32 = 2;
/// The most queued time carried from call to call, seconds: past this, what is owed is let go.
const QUEUE_BACKLOG: f32 = 0.5;
/// A support box of up to this many cells is judged at once (a car's dent); one of up to `CRUSH_CELLS` (a wall's fall)
/// only when the queue is nearly full. The difference is the sectors they reach: one to eight, or a dozen.
const AT_ONCE_CELLS: usize = 40_000;
const CRUSH_CELLS: usize = 250_000;
/// A support job that lets this many cells go is the last queued work its call does.
const HEAVY_RELEASE: usize = 8_000;
/// How a blow to a rolling vehicle's chassis is judged (`judge`, #704). Its measure is the speed the vehicle closed
/// on what it met, along that thing's face (cells a second), never more than the speed it lost: a wall grazed at 10
/// degrees and 60 km/h (167 cells a second) is met at 29, the part of the speed that goes into it, not 167. Each
/// threshold is a share of the vehicle's own `tough` (living.rs `Live::tough`, cells a second).
///
/// Under half of `tough` a blow is a scrape: kerb chatter and a wall grazed at speed cost sparks and some speed, and
/// no reserve (a K3's 460 scrapes up to 230 cells a second, 83 km/h into the wall).
pub(crate) const SCRAPE_SHARE: f32 = 0.5;
/// From a scrape to a wreck, a blow spends reserve as the square of how far past `SCRAPE_SHARE` it is over this span,
/// a quarter of the reserve at the span's end: four of the hardest dents in a row wreck a car.
pub(crate) const CRUMPLE_SPAN: f32 = 0.7;
/// Over this share of `tough` one blow wrecks: 1.2 × 460 = 552 cells a second, a K3 head-on into a wall at 200 km/h.
pub(crate) const WRECK_SHARE: f32 = 1.2;
/// The most of its closing speed a touch can take from a vehicle along its face: all of it, and the tenth a vehicle
/// bounces back at over 50 cells a second (solver_step.rs). More than that lost in the step was rubbed off along the
/// face, which slows a car and is no blow to its chassis.
pub(crate) const BLOW_BOUNCE: f32 = 1.1;

/// A vehicle that meets the standing world at under 30 degrees (its speed into it under half its speed there, sine)
/// glances: it scrapes concrete, brick, steel and plaster and breaks none of them (solver_step.rs), nor a fence it could
/// go through (breach.rs). A riser of the walkway that a 20-degree graze broke fell loose before the car that broke it,
/// and the car rammed it at its whole speed. A hedge or glass still breaks when brushed: what a car ploughs through is not
/// a wall to slide along.
pub(crate) const GLANCE_SIN: f32 = 0.5;
/// Along a wall higher than its middle it scrapes at under 50 degrees: at 45 a car caught its nose in the hole it had just
/// made in a house, and stood there or went over (#2590). A lower one gives way from 30 as it did, or the car goes over it.
pub(crate) const SCRAPE_SIN: f32 = 0.77;

/// What a blow is to a rolling vehicle's chassis.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Blow {
    /// Sparks, a scrape sound and some speed; no reserve spent.
    Scrape,
    /// Reserve spent: a dent.
    Dent,
    /// Broken: a kept (racing) car is marked wrecked instead (solver_step.rs).
    Wreck,
}

/// Judges a blow of `knock` (cells a second closed along the face met, `SCRAPE_SHARE`) to a chassis of `tough` with
/// `wear` of its reserve spent (0 whole, 1 spent): what it is and the wear after it.
pub(crate) fn judge(knock: f32, tough: f32, wear: f32) -> (Blow, f32) {
    let severe = ((knock / tough - SCRAPE_SHARE) / CRUMPLE_SPAN).max(0.0);
    let wear = (wear + severe * severe * 0.25).min(1.0);
    if knock > tough * WRECK_SHARE || wear >= 1.0 {
        (Blow::Wreck, wear)
    } else if severe > 0.0 {
        (Blow::Dent, wear)
    } else {
        (Blow::Scrape, wear)
    }
}

/// The most points a body meets things at.
const POINTS: usize = 160;
/// And for a lump that a blast threw out.
const LUMP_POINTS: usize = 36;
/// A body under this many cells does not meet other small bodies: lumps and shards land on the world and on big
/// things, and a heap of them is the world, not bodies on bodies. There is a lot of rubble.
const SMALL: usize = 160;
/// Brittle masonry rubble under this cell count pours back into world cells even when hybrid persistent sleeping
/// debris is enabled (#166).
pub const MASONRY_POUR_THRESHOLD: usize = 250;
/// Number of 120 Hz substeps a recent body-body contact stays linked in the island graph (0.125 s), preventing
/// momentary contact micro-chatter from splitting a resting stack into separate sleeping islands.
const CONTACT_TTL: u8 = 15;
/// Two bodies that touch, or did `CONTACT_TTL` steps ago or less.
#[derive(Clone, Copy)]
struct Meeting {
    /// Steps left until they count as apart.
    left: u8,
    /// Two vehicles whose first touch was not by a round corner of each (`hull::corners`, #2504): until they are apart
    /// they meet as whole boxes.
    end_on: bool,
}
/// The most steps one call takes: when the solver cannot keep up, things move slower, they do not pile up work.
const STEPS: f32 = 3.0;
/// With no more bodies awake than `MANY`, a call takes at most five steps (~41.7 ms catch-up) so a brief stall
/// does not cascade into a multi-substep death spiral.
const FEW_STEPS: f32 = 5.0;
const MANY: usize = 48;
/// How still, for how long, before a body is cells again.
/// How fast a car goes (cells a second) before it tears what gives way to it (#1447): over 14 km/h it breaks through a
/// hedge, leaving the leaves its points went through gone; slower it pushes through and the hedge stays whole.
const TEARS: f32 = 40.0;
/// The most cells of leaves torn in one step, by all bodies: about what one car's front takes at 100 km/h.
const TORN: usize = 512;
/// How often a body moving through leaves rustles and throws a few (seconds of its own time).
const RUSTLE: f32 = 0.12;
const STILL_SPEED: f32 = 4.0;
const STILL_SPIN: f32 = 0.35;
const STILL_FOR: f32 = 0.3;
/// A body that has not come to rest by now is put down where it is.
const OLD: f32 = 8.0;
/// Past this many loose bodies, new small fragments are dust. Living things do not spend this budget.
const DEBRIS: usize = 120;
/// At most this many rigid fragments from one crush, including newly unsupported pieces.
const CRASH_LUMPS: usize = 3;
/// A body under this many cells does not break further.
const WHOLE: usize = 12;
/// How hard a body must strike the standing world to break it: its weight times the speed it loses. A lump of fifty
/// cells of brick falling three metres does; a crumb does not.
const HARD: f32 = 8000.0;
/// A blast this big or bigger is asked about again in a wide box, this many seconds on.
const FAR_FROM: i32 = 12;
const FAR_AFTER: f32 = 0.25;
/// Large charges can start a tower gather immediately. Smaller blasts use
/// the ordinary gather to check how much of the floor remains first.
const TALL_CHARGE: i32 = 20;
const _: () = assert!(FAR_FROM <= TALL_CHARGE);
/// The page and mover can each retain at most one recent impact history.
pub(crate) const DISPLAY_HIT_LIMIT: usize = 48;

/// How far what is awake may be from where places are counted from (`Origin`), in cells, before they are counted
/// from nearer: within it and a little past, a place holds a ten-thousandth of a cell.
const NEAR: f32 = 512.0;

type V = [f32; 3];
type Q = [f32; 4];

use crate::math::{add3 as add, cross3 as cross, dot3 as dot, quat_inv_rotate as back, quat_rotate as turn, scale3 as scale, sub3 as sub};
#[inline]
fn unit(a: V) -> V { let l = dot(a, a).sqrt(); if l > 1e-6 { scale(a, 1.0 / l) } else { [0.0, 1.0, 0.0] } }
fn mul(m: &[V; 3], v: V) -> V { [dot(m[0], v), dot(m[1], v), dot(m[2], v)] }

/// Where what moves is counted from (#321): a whole cell of the world, along x and z. The places a `Bodies` steps
/// (a body's middle, a joint's hold on the world, a ragdoll's bones, what is hung or held) are kept as `f32`s so far
/// from this cell, and every cell it keeps as whole numbers is a cell of the world. Counted from the world's first cell, a place in San
/// Francisco, half a million cells out, held a sixteenth of a cell and no finer: a step of anything slower than 3.75
/// cells a second was rounded away. The origin is kept near what is awake (`Bodies::recentre`), so a place holds a
/// ten-thousandth of a cell wherever the city is. Heights are small and are counted as they are.
///
/// What is not stepped slowly keeps the world's own cells in its `f32`s, as coarse as they are out there: shots and
/// shockwaves (ballistics.rs), beams (beams.rs), the fire on bodies (fire.rs) and the Cleave's sheets. Where one of
/// those meets a body, the body's place is `told` to it and the place it answers with is `heard`.
///
/// Its calls are the only way between the two: a place is never added to the origin's cell as an `f32`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Origin {
    pub x: i32,
    pub z: i32,
}

/// Test-only origin shift hook (`PROBE_SHIFT=dx,dz`, #350): shifts every automatic origin (`Bodies::new`, `recentre`,
/// `aim`) by `(dx, dz)` so CI and tests catch any step whose outcome depends on where places are counted from.
#[cfg(test)]
fn probe_shift(o: Origin) -> Origin {
    static SHIFT: std::sync::OnceLock<Option<(i32, i32)>> = std::sync::OnceLock::new();
    let shift = *SHIFT.get_or_init(|| {
        let v = std::env::var("PROBE_SHIFT").ok()?;
        let mut parts = v.split(',');
        let dx: i32 = parts.next()?.trim().parse().ok()?;
        let dz: i32 = parts.next()?.trim().parse().ok()?;
        Some((dx, dz))
    });
    match shift {
        Some((dx, dz)) => Origin { x: o.x.wrapping_add(dx), z: o.z.wrapping_add(dz) },
        None => o,
    }
}

#[cfg(not(test))]
#[inline]
fn probe_shift(o: Origin) -> Origin {
    o
}

/// Whether this test run shifts its origins (`PROBE_SHIFT`). The few tests whose outcome still turns on where places
/// are counted from return early under it, saying why; they run unshifted as before (#350).
#[cfg(test)]
pub(crate) fn probe_shifted(why: &str) -> bool {
    let shifted = probe_shift(Origin::default()) != Origin::default();
    if shifted {
        eprintln!("skipped under PROBE_SHIFT: {why}");
    }
    shifted
}

impl Origin {
    /// The cell of the world a place is in.
    #[inline]
    pub fn cell(self, p: V) -> [i32; 3] { self.out([p[0].floor() as i32, p[1].floor() as i32, p[2].floor() as i32]) }
    /// A cell counted from the origin, as a cell of the world; and back.
    #[inline]
    pub fn out(self, c: [i32; 3]) -> [i32; 3] { [c[0].wrapping_add(self.x), c[1], c[2].wrapping_add(self.z)] }
    #[inline]
    pub fn within(self, c: [i32; 3]) -> [i32; 3] { [c[0].wrapping_sub(self.x), c[1], c[2].wrapping_sub(self.z)] }
    /// The low corner of a cell of the world, as a place; and its middle.
    #[inline]
    pub fn corner(self, c: [i32; 3]) -> V { let c = self.within(c); [c[0] as f32, c[1] as f32, c[2] as f32] }
    #[inline]
    pub fn middle(self, c: [i32; 3]) -> V { add(self.corner(c), [0.5; 3]) }
    /// A place in the world's own cells, to all the places an `f64` holds; and back.
    #[inline]
    pub fn world(self, p: V) -> [f64; 3] { [p[0] as f64 + self.x as f64, p[1] as f64, p[2] as f64 + self.z as f64] }
    #[inline]
    pub fn local(self, p: [f64; 3]) -> V { [(p[0] - self.x as f64) as f32, p[1] as f32, (p[2] - self.z as f64) as f32] }
    /// A place as whoever is outside the solver says it and hears it: the world's cells in an `f32`, which is what the
    /// words hold (told.ts). It is as coarse out there as it ever was; nothing is worked out from it in here.
    #[inline]
    pub fn told(self, p: V) -> V { self.world(p).map(|v| v as f32) }
    #[inline]
    pub fn heard(self, p: V) -> V { self.local(p.map(|v| v as f64)) }
    /// The same as the words hold it.
    #[inline]
    pub fn words(self, p: V) -> [u32; 3] { self.told(p).map(f32::to_bits) }
    /// Where a body is, as the words hold it: its id, its middle of mass and its turn.
    fn placed(self, b: &Body) -> [u32; 8] {
        self.pose_words(b.id, b.pos, b.rot)
    }

    fn pose_words(self, id: u32, pos: V, rot: Q) -> [u32; 8] {
        let (p, q) = (self.words(pos), rot.map(f32::to_bits));
        [id, p[0], p[1], p[2], q[0], q[1], q[2], q[3]]
    }

    /// The same for the picture, with what the words left out of x and z. Half a million cells from the world's corner
    /// an `f32` goes in steps of 3 to 6 mm, and a car drawn on from two places that coarse shook by a centimetre.
    fn drawn_words(self, id: u32, pos: V, rot: Q) -> [u32; 10] {
        let w = self.pose_words(id, pos, rot);
        let (world, told) = (self.world(pos), self.told(pos));
        let left = |a: usize| ((world[a] - told[a] as f64) as f32).to_bits();
        [w[0], w[1], w[2], w[3], w[4], w[5], w[6], w[7], left(0), left(2)]
    }
}

/// Re-exported fast deterministic hasher and map from [`crate::hash`] (#1499).
pub use crate::hash::FastMix as Mix;
pub(crate) type Map<K, T> = crate::hash::FastMap<K, T>;

/// A sector kept whole: all of one kind (air, or the ground far down), or its cells.
enum Kept {
    Same(Kind),
    Cells(Box<[Kind]>),
}

/// How many sectors are kept as cells (half a megabyte each): a wide box is a hundred, and many of those are air.
const KEEPS: usize = 112;

enum Sector {
    Air,
    Solid,
    /// A bit a cell for whether it is solid, and a bit a cell for whether it can burn; and the sector in blocks.
    Bits(Box<[u64; CELLS / 64]>, Box<[u64; CELLS / 64]>, Box<Coarse>),
}

/// How many blocks a sector is across, and how many it holds (support.rs `BLOCK`, `Blocks`).
const ACROSS: usize = SIDE / support::BLOCK;
const BLOCKS: usize = ACROSS * ACROSS * ACROSS;

/// A sector in blocks, kept as the sector changes, for asking what stands over a box too wide to gather cell by
/// cell (`Bodies::far`): the strongest stuff in each block, how many of its cells are built, and a bit a cell for
/// whether it is built (solid, and not the ground). When cells leave a block, what it is of is not looked for again
/// until none are left: it may be taken for stronger than it is, never for weaker.
struct Coarse {
    /// Which of the four stuffs that burn a cell is of, in two bits (`FUELS`): a fire asks it of every neighbour.
    sort: [[u64; CELLS / 64]; 2],
    built: [u64; CELLS / 64],
    kind: [Kind; BLOCKS],
    count: [u8; BLOCKS],
}

/// The stuffs that burn (kinds.rs `burns`), as `Coarse::sort` numbers them.
const FUELS: [u8; 4] = [LEAVES, GRASS, WOOD, ROOFING];

impl Coarse {
    #[inline]
    fn sorted(&mut self, i: usize, material: u8) {
        let n = FUELS.iter().position(|&f| f == material).unwrap_or(0) as u64;
        for (bit, plane) in self.sort.iter_mut().enumerate() {
            plane[i >> 6] = plane[i >> 6] & !(1 << (i & 63)) | (n >> bit & 1) << (i & 63);
        }
    }
    fn new(kind: Kind) -> Box<Coarse> {
        Box::new(Coarse { sort: [[0; CELLS / 64]; 2], built: [0; CELLS / 64], kind: [kind; BLOCKS], count: [0; BLOCKS] })
    }
    fn reset(&mut self, kind: Kind) {
        self.sort[0].fill(0);
        self.sort[1].fill(0);
        self.built.fill(0);
        self.kind.fill(kind);
        self.count.fill(0);
    }
    #[inline]
    fn block(i: usize) -> usize {
        let (x, y, z) = (i % SIDE, i / (SIDE * SIDE), i / SIDE % SIDE);
        x / support::BLOCK + ACROSS * (z / support::BLOCK + ACROSS * (y / support::BLOCK))
    }
}

/// Explicit device memory tier passed from `bay.ts` (`TIER_CODE`, #255) so Rust never guesses tier from `keep_limit`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Tier {
    Desktop = 0,
    Tablet = 1,
    Phone = 2,
}

impl Tier {
    pub fn from_u32(v: u32) -> Self {
        match v {
            2 => Tier::Phone,
            1 => Tier::Tablet,
            _ => Tier::Desktop,
        }
    }
}

/// Maximum recent `Ground` mutations retained for `SupportJob` gather seam repair and finish revalidation.
/// If a job spans more mutations than this cap, `dropped_mutation_gen` advances and the job falls back to
/// full live revalidation / full-box re-gather (#259, #2855: large enough that multi-sector fire burn-outs
/// do not overflow the log inside 1 s and restart active `Far` jobs).
const MUTATION_LOG_CAP: usize = 4096;
/// Phone-tier mutation log cap stays compact so retired transient edits shrink edit-index storage (#541, #2855).
const PHONE_MUTATION_LOG_CAP: usize = 512;

/// Returns `true` when an edit can add solid cells or overwrite an existing solid cell's kind.
#[inline]
fn edit_is_fill(e: &Edit) -> bool {
    match e {
        Edit::Ball { kind: 0, .. } => false,
        Edit::Runs(runs) | Edit::Rows(runs) if runs.iter().all(|r| r.kind == 0) => false,
        Edit::Boxes(boxes) if boxes.iter().all(|bx| bx.kind == 0) => false,
        _ => true,
    }
}

/// Per-edit lookup accelerator for `Edit::Runs` / `Edit::Rows` single-cell queries.
/// Keeps `world_kind` / `world_solid` / `world_under` / `acoustics_probe_room` O(log N) inside
/// large walk-in or carved edits without building 262,144-cell sectors or linearly scanning 20k+ runs.
enum RunIndex {
    /// Non-runs edit or small (`<= 16` runs): reverse linear scan is cheaper than binary search.
    None,
    /// `runs` is already monotonically ordered by `(y, z)`: binary-search `runs` directly (0 heap bytes).
    Direct,
    /// `runs` is out of `(y, z)` order: indices sorted by `(runs[i].y, runs[i].z, i)` so reverse scan
    /// over the matching `(y, z)` slice preserves exact last-writer-wins order.
    Sorted(Vec<u32>),
}

impl RunIndex {
    fn build(edit: &Edit) -> Self {
        let (Edit::Runs(runs) | Edit::Rows(runs)) = edit else {
            return RunIndex::None;
        };
        if runs.len() <= 16 || runs.len() > u32::MAX as usize {
            return RunIndex::None;
        }
        if runs.windows(2).all(|w| (w[0].y, w[0].z) <= (w[1].y, w[1].z)) {
            return RunIndex::Direct;
        }
        let mut order: Vec<u32> = (0..runs.len() as u32).collect();
        order.sort_unstable_by_key(|&idx| {
            let r = &runs[idx as usize];
            (r.y, r.z, idx)
        });
        RunIndex::Sorted(order)
    }

    #[inline]
    fn find(&self, runs: &[crate::scratch::Run], cx: i32, cy: i32, cz: i32) -> Option<Kind> {
        match self {
            RunIndex::None => runs
                .iter()
                .rev()
                .find(|r| r.y == cy && r.z == cz && r.x0 <= cx && cx < r.x1)
                .map(|r| crate::scratch::plain(r.kind)),
            RunIndex::Direct => {
                let lo = runs.partition_point(|r| (r.y, r.z) < (cy, cz));
                if lo >= runs.len() {
                    return None;
                }
                let hi = lo + runs[lo..].partition_point(|r| (r.y, r.z) == (cy, cz));
                runs[lo..hi]
                    .iter()
                    .rev()
                    .find(|r| r.x0 <= cx && cx < r.x1)
                    .map(|r| crate::scratch::plain(r.kind))
            }
            RunIndex::Sorted(order) => {
                let lo = order.partition_point(|&idx| {
                    let r = &runs[idx as usize];
                    (r.y, r.z) < (cy, cz)
                });
                if lo >= order.len() {
                    return None;
                }
                let hi = lo
                    + order[lo..].partition_point(|&idx| {
                        let r = &runs[idx as usize];
                        (r.y, r.z) == (cy, cz)
                    });
                order[lo..hi].iter().rev().find_map(|&idx| {
                    let r = &runs[idx as usize];
                    (r.x0 <= cx && cx < r.x1).then_some(crate::scratch::plain(r.kind))
                })
            }
        }
    }

    #[inline]
    fn heap_bytes(&self) -> usize {
        match self {
            RunIndex::Sorted(v) => v.capacity() * std::mem::size_of::<u32>(),
            _ => 0,
        }
    }
}

// Walk-in shells change collision like any other edit, but they are expected
// architecture. They do not invalidate the trim above the shop.
#[derive(Clone, Copy, PartialEq, Eq)]
enum EditRole {
    Ordinary,
    Transient,
    WalkIn { stocked: bool },
    DisplayCut,
    /// It gives the world back the cells it was made with (`mend_rows`): nobody's construction.
    GivenBack,
}

fn display_glass(kind: Kind) -> bool {
    material(kind) == GLASS && kind & crate::kinds::POLISHED != 0 && (16..=248).contains(&(kind >> 8))
}

/// The standing world as a body meets it: solid or not at any cell. Sectors are made when first asked for (the
/// city's rules, then every edit, as everywhere) and kept as one bit a cell.
pub struct Ground {
    /// So many of the first edits are a test's town and nobody's work (`changed_by`).
    #[cfg(test)]
    pub(crate) worlds_own: usize,
    blast_patch: Option<ground::BlastPatch>,
    pub(crate) confirmed: crate::paged::Confirmed,
    pub(crate) predicted: crate::paged::PredictedOpenings,
    pub(crate) edits: Vec<Edit>,
    /// Monotonic generation incremented on every mutation to `Ground` (every edit regardless of insertion
    /// index, `undo`, `forget_columns`, `forget_all`) so deferred `SupportJob`s never miss middle-inserted
    /// edits or pack reloads (#259).
    pub(crate) edit_gen: u64,
    /// Bounded log of recent mutations `(gen, is_fill, lo, hi)` for `SupportJob` seam repair and finish
    /// revalidation, pruned once older than every active job's tracked generation.
    pub(crate) recent_mutations: std::collections::VecDeque<(u64, bool, [i32; 3], [i32; 3])>,
    /// Per-tier capacity for `recent_mutations` (`512` on Phone, `4096` on Desktop/Tablet, #2855).
    pub(crate) mutation_log_cap: usize,
    /// Highest mutation generation evicted or pruned from the front of `recent_mutations`. Any job with
    /// `since_gen >= dropped_mutation_gen` has complete history in `recent_mutations`.
    dropped_mutation_gen: u64,
    /// Nonzero, one-based serials for this solver's own edits. Compaction never renumbers them.
    // Solver serials, or page retirement IDs tagged with PAGE_GROUP_BIT. Zero is neither.
    own_edits: Vec<usize>,
    own_count: usize,
    edit_roles: Vec<EditRole>,
    boxes: Vec<([i32; 3], [i32; 3])>,
    /// Parallel `(y, z)` run-lookup index for each entry in `self.edits`.
    run_index: Vec<RunIndex>,
    /// Indices into `self.edits` overlapping each 64³ sector (sorted ascending), for O(1) lookup in `keep`/`make`.
    sector_edits: Map<[i32; 3], Vec<u32>>,
    /// Indices into `self.edits` overlapping each 64×64 `(sx, sz)` sector column, for fast `box_hits_col`.
    col_edits: Map<[i32; 2], Vec<u32>>,
    /// The sectors made, by where each is kept in `slots`; the one last asked about is remembered, for a body's points
    /// are asked about one after another and lie together.
    sectors: Map<[i32; 3], u32>,
    slots: Vec<Sector>,
    sector_stamps: Vec<u32>,
    spare: Vec<u32>,
    last: ([i32; 3], u32),
    /// Sector-key bounding box `(lo_s, hi_s)` inclusive pinned while `ready`/`blocks` builds a wide box (#255).
    pinned_box: Option<([i32; 3], [i32; 3])>,
    /// Sorted, deduplicated sector keys currently under or touching live bodies (#255).
    pinned_body_sectors: Vec<[i32; 3]>,
    pub(crate) scratch: Scratch,
    /// Sectors kept whole, as cells, with when each was last asked for: the ones the solver is at work in. What the
    /// solver does itself (cells out, cells back, a blast put last) changes them where they are, so that a box of
    /// the world is copied out of them and not made again from every edit there has been. Made so, a box 5 m across
    /// took up to 293 ms once a street had burnt and fallen (tens of thousands of edits).
    kept: Map<[i32; 3], (Kept, u32)>,
    /// Recycled 512 KB `Kept::Cells` buffers (`live + pool <= keep_limit`) to eliminate `dlmalloc` fragmentation (#544).
    kept_pool: Vec<Box<[Kind]>>,
    /// Recycled 172 KB `Sector::Bits` triples (`live + pool <= sector_bits_limit()`) to eliminate `dlmalloc` fragmentation (#544).
    bits_pool: Vec<(Box<[u64; CELLS / 64]>, Box<[u64; CELLS / 64]>, Box<Coarse>)>,
    keep_limit: usize,
    asked: u32,
    /// How many times a sector's cells were made again from its edits to be kept whole (`keep`): what a cache too
    /// small for the work thrashes on. For measuring.
    pub(crate) fills: u64,
    /// Whether any cell that goes up when hit (kinds.rs `CHARGED`) has been seen in the world: a fire need not look
    /// for one beside it until then.
    pub(crate) charged: bool,
    /// The boxes of the edits made since the water last asked (water.rs): what flows goes by what stands.
    pub(crate) latest: std::collections::VecDeque<([i32; 3], [i32; 3])>,
    /// Unedited Bay columns `world_columns` read lately. Empty until the first look.
    columns: Vec<(Option<ColumnKey>, [u32; 4])>,
}

/// Which column of the unedited Bay it is, and of which loaded packs: 128 cells up from `low`.
#[derive(Clone, Copy, PartialEq)]
struct ColumnKey {
    x: i32,
    z: i32,
    low: i32,
    packs: u32,
    origin: [i32; 3],
}
/// How many columns `Ground::columns` keeps: some four looks of 72 steps and three lanes. A power of two.
const COLUMNS_KEPT: usize = 1024;

/// The box an edit can change (high corner exclusive). A blast reaches as far as the weakest material gives: under three radii.
/// Whatever numbers the edit holds, the box is worked out without running over: it stops at the ends of the numbers.
pub(crate) fn reach(e: &Edit) -> ([i32; 3], [i32; 3]) {
    match e {
        Edit::Ball { centre, radius, kind } => {
            let r = if *kind == 0 { radius.saturating_mul(3).saturating_add(2) } else { radius.saturating_add(1) };
            (centre.map(|c| c.saturating_sub(r)), centre.map(|c| c.saturating_add(r).saturating_add(1)))
        }
        Edit::Runs(runs) | Edit::Rows(runs) => {
            let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
            for r in runs {
                lo = [lo[0].min(r.x0), lo[1].min(r.y), lo[2].min(r.z)];
                hi = [hi[0].max(r.x1), hi[1].max(r.y.saturating_add(1)), hi[2].max(r.z.saturating_add(1))];
            }
            (lo, hi)
        }
        Edit::Boxes(boxes) => {
            let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
            for b in boxes {
                lo = [lo[0].min(b.x0), lo[1].min(b.y0), lo[2].min(b.z0)];
                hi = [hi[0].max(b.x1), hi[1].max(b.y1), hi[2].max(b.z1)];
            }
            (lo, hi)
        }
        // Rows of quarter cells (#259): the solver is not told of them yet; this is only the box they would reach.
        Edit::Fine(runs, shift) => {
            let (mut lo, mut hi, s) = ([i32::MAX; 3], [i32::MIN; 3], (*shift).min(31));
            for r in runs {
                lo = [lo[0].min(r.x0 >> s), lo[1].min(r.y >> s), lo[2].min(r.z >> s)];
                hi = [hi[0].max(((r.x1 as i64 + (1i64 << s) - 1) >> s) as i32), hi[1].max((r.y >> s).saturating_add(1)), hi[2].max((r.z >> s).saturating_add(1))];
            }
            (lo, hi)
        }
    }
}

pub struct Body {
    pub id: u32,
    pub size: [usize; 3],
    /// Its cells, laid out flat from its own low corner: x + across * (z + deep * y).
    pub cells: Vec<Kind>,
    pub count: usize,
    pub(crate) inv_mass: f32,
    /// Its middle of mass, from its own low corner.
    pub com: V,
    /// What resists its turning, inverted, in its own axes.
    pub(crate) inv_inertia: [V; 3],
    /// Where its middle of mass is, counted from the `Origin` of the `Bodies` it is in, and how it is turned.
    pub pos: V,
    pub rot: Q,
    /// Start of the last fixed step, in the same Origin. None uses the current
    /// pose at both ends, including any placement made after construction.
    prev_pose: Option<(V, Q)>,
    pub vel: V,
    pub spin: V,
    /// Where it meets things: corners of its cells, from its middle of mass.
    pub(crate) points: Vec<V>,
    /// The same as they are turned in this step, from its middle.
    pub(crate) turned: Vec<V>,
    pub(crate) radius: f32,
    pub(crate) still: f32,
    pub(crate) age: f32,
    /// How long since it last touched anything.
    pub(crate) apart: f32,
    /// The stretch its touches cover this step, from its middle of mass: least and most along x and z.
    pub(crate) footing: [f32; 4],
    /// The hardest single knock it took in the last step, as a change of speed; and how many times it has broken already.
    pub(crate) knock: f32,
    pub(crate) broken: u8,
    /// Rolling chassis damage, accumulated from substantial impacts; one means structural collapse.
    pub(crate) wear: f32,
    /// What most of it is made of.
    pub(crate) stuff: u8,
    /// Whether it is a lump a blast threw out: these are many, and are not tried against each other however big.
    pub(crate) lump: bool,
    /// Whether a blast threw it (and not merely let it go).
    pub(crate) thrown: bool,
    /// Whether it passes: come to rest it is gone, and is cells of nothing. A shot is not litter in the street.
    pub passing: bool,
    /// Where its low corner was in the world when it came loose: its cells keep the shades they had.
    pub born: [i32; 3],
    /// Original uncropped low corner (`born` on spawn) kept across repeated carves/splits so `SKIN_CLIP`
    /// offsets and cut primitives always live in the original vehicle's 10 cm local frame (#584).
    pub orig_born: [i32; 3],
    /// Uncropped coarse dimensions at birth so panel cutouts stay anchored across structural cuts (#1151).
    pub orig_size: [usize; 3],
    /// Root skinned vehicle id (`0` for non-skinned bodies; parent vehicle id on carved/detached vehicle pieces, #584).
    pub skin_parent: u32,
    /// What makes it a living thing (living.rs), if it is one: it is then never put down as cells for lying still.
    pub live: Option<Box<Live>>,
    /// Whether it sleeps: a living thing or persistent rigid body left alone is not stepped until something stirs it.
    pub asleep: bool,
    /// When true, this body sleeps in place as an oriented rigid body at rest (0 CPU cost until disturbed) instead
    /// of pouring/snapping back into world cells (#166).
    pub persist_sleep: bool,
    /// Non-zero id of the sleeping simulation island this body belongs to (`0` while awake or unassigned).
    island_id: u32,
    /// Stable leaf proxy handle in `Bodies::broadphase.bvh` (`crate::broadphase::NO_PROXY` when unlinked).
    pub(crate) bvh_proxy: u32,
    /// How many touches it had in the last step it took.
    pub(crate) touched: u32,
    /// What holds it up (sleep.rs).
    pub(crate) hold: sleep::Hold,
    /// A car's weight over its cells, fitted to the mass, middle and moments its maker told it (ballast.rs, #1149):
    /// its cells are weighed with it whenever they are weighed again, and a piece cut from it keeps it.
    pub(crate) ballast: Option<Box<ballast::Ballast>>,
    /// Street furniture and architectural fittings stay whole and share a lying-body cap.
    felled: Option<knock::Felled>,
    /// The surveyed trees this body is (timber.rs): it stays whole and lies as it is, drawn as their meshes.
    timber: Vec<timber::Timber>,
    /// Non-zero [`crate::sbv::RegionHandle`] raw id if detached from a pre-grouped brick region (#1777).
    pub sbv_region_handle: u32,
    /// Paged brick-pool root/slice offset exported in [`crate::sbv::DynamicSbvDesc::pool_root`] (#1777).
    pub sbv_pool_root: u32,
    /// Brick LOD (`0..=15`) exported in [`crate::sbv::DynamicSbvDesc::flags_lod`] (#1777).
    pub sbv_lod: u8,
    /// True when this body is managed as a Dynamic Sparse Brick Volume (#1777).
    pub sbv_dynamic: bool,
    /// Per-body cooldown (seconds) between dynamic-vs-static domino crush triggers (#1778).
    pub(crate) domino_cooldown: f32,
}

impl Body {
    /// Blend in local cells before rounding to world coordinates. Sleepers
    /// stay at rest while the accumulator cycles for other bodies.
    fn draw_pose(&self, alpha: f32) -> (V, Q) {
        match self.prev_pose {
            Some((p, q)) if !self.asleep => (
                add(p, scale(sub(self.pos, p), alpha)),
                sleep::nlerp_short(q, self.rot, alpha),
            ),
            _ => (self.pos, self.rot),
        }
    }

    /// Single eligibility rule for Dynamic SBV accounting, eviction, and descriptor export (#1777).
    #[inline]
    pub(crate) fn is_sbv_tracked(&self) -> bool {
        self.live.is_none() && (self.sbv_dynamic || self.sbv_region_handle != 0 || self.sbv_pool_root != 0)
    }

    #[inline]
    fn at(&self, x: usize, y: usize, z: usize) -> usize { x + self.size[0] * (z + self.size[2] * y) }

    #[inline]
    fn solid(&self, c: [i32; 3]) -> bool {
        (0..3).all(|a| c[a] >= 0 && (c[a] as usize) < self.size[a]) && self.cells[self.at(c[0] as usize, c[1] as usize, c[2] as usize)] != 0
    }

    /// Whether a place (counted as the body's own place is) is in it: within a vehicle's hull, cabin and boot
    /// included, or else in one of its cells. What a ragdoll's bones may not be in (#704).
    pub(crate) fn holds_place(&self, p: V) -> bool {
        let local = back(self.rot, sub(p, self.pos));
        match self.live.as_ref().and_then(|l| l.hull.as_deref()) {
            Some(h) => h.holds(self, local),
            None => self.solid(add(local, self.com).map(|v| v.floor() as i32)),
        }
    }

    /// Enclosed cabin air cells for upright hull buoyancy (shared between `step` and `sleep::wake_in_water`).
    #[inline]
    pub(crate) fn enclosed_air(&self) -> usize {
        if self.live.as_ref().is_some_and(|live| live.hull.is_some()) {
            let hollow = (self.size[0] * self.size[1] * self.size[2]).saturating_sub(self.count);
            (hollow / 3).min(self.count * 2)
        } else {
            0
        }
    }

    /// Keep collision samples distributed over the whole fragment, not just its first face.
    pub(crate) fn limit_points(&mut self, limit: usize) {
        if self.points.len() > limit {
            let all = std::mem::take(&mut self.points);
            self.points = (0..limit).map(|k| all[k * all.len() / limit]).collect();
        }
    }

    /// Rebuilds the vehicle collision hull (`bodies/hull.rs`) after in-place cell edits.
    pub(crate) fn refresh_hull(&mut self) {
        let has_hull = self.live.as_ref().is_some_and(|live| live.hull.is_some());
        if has_hull {
            let next_hull = (self.count > 0).then(|| Box::new(hull::Hull::of(self)));
            self.live.as_mut().unwrap().hull = next_hull;
        }
    }

    /// A chassis crumples before it fails (`judge`). Answers whether this blow broke it.
    fn crumple(&mut self, knock: f32, tough: f32) -> bool {
        let (blow, wear) = judge(knock, tough, self.wear);
        self.wear = wear;
        blow == Blow::Wreck
    }

    /// A body from a box of cells whose low corner is at `low` in the world, placed as counted from the world's first
    /// cell: `seat` counts it from another.
    /// Single-pass mass, CoM, dominant material, and inertia via the Parallel Axis Theorem.
    pub fn new(id: u32, cells: Vec<Kind>, size: [usize; 3], low: [i32; 3]) -> Body {
        let mut b = Body {
            prev_pose: None,
            id, size, cells, count: 0, inv_mass: 0.0, com: [0.0; 3], inv_inertia: [[0.0; 3]; 3], pos: [0.0; 3], rot: [0.0, 0.0, 0.0, 1.0],
            vel: [0.0; 3], spin: [0.0; 3], points: Vec::new(), turned: Vec::new(), radius: 0.0, still: 0.0, age: 0.0, apart: 1.0, footing: [0.0; 4], knock: 0.0, broken: 0, wear: 0.0, stuff: 0, lump: false, thrown: false, passing: false, born: low, orig_born: low, orig_size: size, skin_parent: 0, live: None, asleep: false, persist_sleep: false, island_id: 0, bvh_proxy: crate::broadphase::NO_PROXY, touched: 0, hold: sleep::Hold::default(), ballast: None, felled: None, timber: Vec::new(), sbv_region_handle: 0, sbv_pool_root: 0, sbv_lod: 0, sbv_dynamic: false, domino_cooldown: 0.0,
        };
        let (sx, sy, sz) = (size[0], size[1], size[2]);
        let layer = sx * sz;
        let mut mat_counts = [0u32; 16];
        // Mass, CoM, and dominant material in one pass (exact f32 arithmetic for deterministic rigid-body physics).
        let (mut mass, mut sum) = (0.0f32, [0.0f32; 3]);
        for y in 0..sy {
            let py = y as f32 + 0.5;
            let y_off = y * layer;
            for z in 0..sz {
                let pz = z as f32 + 0.5;
                let row = y_off + z * sx;
                for x in 0..sx {
                    let kind = b.cells[row + x];
                    if kind != 0 {
                        let mat = (material(kind) & 15) as usize;
                        mat_counts[mat] += 1;
                        let m = weighs(mat as u8);
                        mass += m;
                        sum = add(sum, scale([x as f32 + 0.5, py, pz], m));
                        b.count += 1;
                    }
                }
            }
        }
        b.stuff = made_of(&mat_counts);
        b.com = scale(sum, 1.0 / mass);
        b.inv_mass = 1.0 / mass;
        let mut inertia = [[0.0f32; 3]; 3];
        for y in 0..sy {
            let py = y as f32 + 0.5 - b.com[1];
            let y_off = y * layer;
            for z in 0..sz {
                let pz = z as f32 + 0.5 - b.com[2];
                let row = y_off + z * sx;
                for x in 0..sx {
                    let kind = b.cells[row + x];
                    if kind != 0 {
                        let m = weighs(material(kind));
                        let r = [x as f32 + 0.5 - b.com[0], py, pz];
                        let rr = dot(r, r);
                        for a in 0..3 {
                            for c in a..3 {
                                inertia[a][c] += m * (if a == c { rr + 1.0 / 6.0 } else { 0.0 } - r[a] * r[c]);
                            }
                        }
                    }
                }
            }
        }
        // The inertia tensor is symmetric. Keep each sum in cell order.
        inertia[1][0] = inertia[0][1];
        inertia[2][0] = inertia[0][2];
        inertia[2][1] = inertia[1][2];
        b.inv_inertia = invert(&inertia);
        b.pos = add([low[0] as f32, low[1] as f32, low[2] as f32], b.com);
        // Where it meets things. Accumulate 8-corner solid counts in one pass over solid cells instead of 8*(sx+1)*(sy+1)*(sz+1) lookups.
        let (vx, vy, vz) = (sx + 1, sy + 1, sz + 1);
        let v_layer = vx * vz;
        let mut corners = vec![0u8; vx * vy * vz];
        for y in 0..sy {
            let y_off = y * layer;
            let vy0 = y * v_layer;
            let vy1 = vy0 + v_layer;
            for z in 0..sz {
                let row = y_off + z * sx;
                let vz0 = z * vx;
                let vz1 = vz0 + vx;
                for x in 0..sx {
                    if b.cells[row + x] != 0 {
                        corners[vy0 + vz0 + x] += 1;
                        corners[vy0 + vz0 + x + 1] += 1;
                        corners[vy0 + vz1 + x] += 1;
                        corners[vy0 + vz1 + x + 1] += 1;
                        corners[vy1 + vz0 + x] += 1;
                        corners[vy1 + vz0 + x + 1] += 1;
                        corners[vy1 + vz1 + x] += 1;
                        corners[vy1 + vz1 + x + 1] += 1;
                    }
                }
            }
        }
        let (mut sharp, mut flat): (Vec<V>, Vec<V>) = (Vec::new(), Vec::new());
        let mut max_r2 = 0.0f32;
        for y in 0..vy {
            let py = y as f32 - b.com[1];
            let py2 = py * py;
            let vy_off = y * v_layer;
            for z in 0..vz {
                let pz = z as f32 - b.com[2];
                let pyz2 = py2 + pz * pz;
                let vr_off = vy_off + z * vx;
                for x in 0..vx {
                    let n = corners[vr_off + x];
                    if n == 0 || n == 8 {
                        continue;
                    }
                    let px = x as f32 - b.com[0];
                    let r2 = pyz2 + px * px;
                    if r2 > max_r2 {
                        max_r2 = r2;
                    }
                    let p = [px, py, pz];
                    if n == 1 { sharp.push(p) } else { flat.push(p) }
                }
            }
        }
        b.radius = max_r2.sqrt();
        let most = (12 + b.count).min(POINTS);
        thin(&sharp, most * 5 / 8, &mut b.points);
        let room = most - b.points.len();
        thin(&flat, room, &mut b.points);
        b
    }

    #[inline]
    /// Puts it where it was born, counted from `origin`.
    pub(crate) fn seat(mut self, origin: Origin) -> Body {
        self.prev_pose = None;
        self.pos = add(origin.corner(self.born), self.com);
        self
    }

    fn turn_resist(&self, v: V) -> V {
        turn(self.rot, mul(&self.inv_inertia, back(self.rot, v)))
    }

    /// Over how many places a push on one of its faces is carried, for how hard a knock that push is (`step`): one
    /// for a blow on a corner, `EDGE` for one along a whole edge, and `FLAT` for one spread over a whole face. `n` is the
    /// way the face pushes and `at` where its touches are, from the body's middle. It goes by how much of the
    /// body's breadth the touches span, along its own two ways across the face, and not by how many they are: that
    /// is how many of its points were tried and kept (`keep`), which is nothing to do with the blow.
    fn carried(&self, n: V, at: impl Iterator<Item = V>) -> f32 {
        // The body's own axis that lies most across the face, and the way square to it and to the face (as `keep`).
        let flat = |v: V| sub(v, scale(n, dot(v, n)));
        let t1 = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]].map(|v| flat(turn(self.rot, v))).into_iter().max_by(|x, y| dot(*x, *x).total_cmp(&dot(*y, *y))).unwrap();
        let t1 = unit(t1);
        let ways = [t1, cross(n, t1)];
        let mut span = [[f32::MAX, f32::MIN]; 2];
        for r in at {
            for k in 0..2 {
                let along = dot(r, ways[k]);
                span[k] = [span[k][0].min(along), span[k][1].max(along)];
            }
        }
        // How much of its breadth along each way: none for a point, all of it for a face from side to side.
        let covers = [0, 1].map(|k| {
            let own = back(self.rot, ways[k]);
            let breadth = own[0].abs() * self.size[0] as f32 + own[1].abs() * self.size[1] as f32 + own[2].abs() * self.size[2] as f32;
            ((span[k][1] - span[k][0]) / breadth).clamp(0.0, 1.0)
        });
        1.0 + (EDGE - 1.0) * (covers[0] + covers[1]) + (FLAT - 2.0 * EDGE + 1.0) * covers[0] * covers[1]
    }

    /// How fast a point of the body moves, `r` from its middle.
    #[inline]
    fn speed_at(&self, r: V) -> V { add(self.vel, cross(self.spin, r)) }

    /// A place (counted as the body's is) as the body's own cell, if it is in one.
    #[inline]
    fn cell_at(&self, world: V) -> ([i32; 3], V) {
        let q = add(back(self.rot, sub(world, self.pos)), self.com);
        ([q[0].floor() as i32, q[1].floor() as i32, q[2].floor() as i32], q)
    }

    /// Marches a ray `(origin, dir)` (in `Origin`-relative cells, with unit `dir`) through this body's local voxel
    /// grid over `[t_min, t_max]`. Returns `(t, cell, kind, world_normal)` for the first solid cell hit, or `None`
    /// when the ray passes only through empty cells (such as a bored tunnel or carved cavity, #356).
    pub(super) fn ray_cell(&self, origin: V, dir: V, t_min: f32, t_max: f32) -> Option<(f32, [i32; 3], Kind, V)> {
        if self.count == 0 || self.size[0] == 0 || self.size[1] == 0 || self.size[2] == 0 {
            return None;
        }
        let d_raw = back(self.rot, dir);
        let d_len2 = dot(d_raw, d_raw);
        if !d_len2.is_finite() || d_len2 <= 1e-12 {
            return None;
        }
        let rd = scale(d_raw, 1.0 / d_len2.sqrt());
        let ro = add(back(self.rot, sub(origin, self.pos)), self.com);
        if !ro[0].is_finite() || !ro[1].is_finite() || !ro[2].is_finite() {
            return None;
        }

        // Slab intersection against the body's local grid box [0, size].
        let mut t_enter = f32::NEG_INFINITY;
        let mut t_exit = t_max;
        let mut enter_n = [0.0f32; 3];
        for a in 0..3 {
            let hi = self.size[a] as f32;
            if rd[a].abs() < 1e-12 {
                if ro[a] < 0.0 || ro[a] > hi {
                    return None;
                }
            } else {
                let inv = 1.0 / rd[a];
                let mut t0 = -ro[a] * inv;
                let mut t1 = (hi - ro[a]) * inv;
                let mut n_sign = -1.0f32;
                if t0 > t1 {
                    core::mem::swap(&mut t0, &mut t1);
                    n_sign = 1.0;
                }
                if t0 > t_enter {
                    t_enter = t0;
                    enter_n = [0.0; 3];
                    enter_n[a] = n_sign;
                }
                if t1 < t_exit {
                    t_exit = t1;
                }
                if t_enter > t_exit {
                    return None;
                }
            }
        }
        if t_exit <= t_min || t_enter > t_max {
            return None;
        }

        let (t_start, mut hit_n) = if t_enter >= t_min {
            (t_enter, enter_n)
        } else {
            let (ax, ay, az) = (rd[0].abs(), rd[1].abs(), rd[2].abs());
            let n = if ax >= ay && ax >= az {
                [if rd[0] >= 0.0 { -1.0 } else { 1.0 }, 0.0, 0.0]
            } else if ay >= az {
                [0.0, if rd[1] >= 0.0 { -1.0 } else { 1.0 }, 0.0]
            } else {
                [0.0, 0.0, if rd[2] >= 0.0 { -1.0 } else { 1.0 }]
            };
            (t_min, n)
        };
        let t_end = t_exit.min(t_max);
        let p = add(ro, scale(rd, t_start));

        let mut c = [0i32; 3];
        let mut step = [0i32; 3];
        let mut next = [f32::INFINITY; 3];
        let mut each = [f32::INFINITY; 3];
        for a in 0..3 {
            let max_c = self.size[a] as i32 - 1;
            let ci = (p[a].floor() as i32).clamp(0, max_c);
            c[a] = ci;
            if rd[a] > 1e-12 {
                let inv = 1.0 / rd[a];
                step[a] = 1;
                next[a] = t_start + ((ci as f32 + 1.0) - p[a]) * inv;
                each[a] = inv;
            } else if rd[a] < -1e-12 {
                let inv = 1.0 / rd[a];
                step[a] = -1;
                next[a] = t_start + (ci as f32 - p[a]) * inv;
                each[a] = -inv;
            }
        }

        let mut t_cur = t_start;
        let max_steps = self.size[0] + self.size[1] + self.size[2] + 4;
        for _ in 0..max_steps {
            let k = self.cells[self.at(c[0] as usize, c[1] as usize, c[2] as usize)];
            if k != 0 {
                let wn = turn(self.rot, hit_n);
                let wl = dot(wn, wn).sqrt();
                let world_n = if wl > 1e-6 { scale(wn, 1.0 / wl) } else { scale(dir, -1.0) };
                return Some((t_cur.max(t_min), c, k, world_n));
            }
            let a = if next[0] <= next[1] && next[0] <= next[2] {
                0
            } else if next[1] <= next[2] {
                1
            } else {
                2
            };
            t_cur = next[a];
            if t_cur > t_end {
                return None;
            }
            c[a] += step[a];
            if c[a] < 0 || (c[a] as usize) >= self.size[a] {
                return None;
            }
            next[a] += each[a];
            hit_n = [0.0; 3];
            hit_n[a] = -step[a] as f32;
        }
        None
    }

    /// Whether this body qualifies for Teardown-style persistent rigid sleeping under the hybrid rest policy:
    /// non-lump structural/prop bodies with `count >= SMALL`, not `passing`, and not small brittle masonry rubble
    /// under `MASONRY_POUR_THRESHOLD` (250) cells.
    #[inline]
    pub fn qualifies_for_persist_sleep(&self) -> bool {
        !self.lump
            && !self.passing
            && self.count >= SMALL
            && !(brittle(self.stuff) && self.count < MASONRY_POUR_THRESHOLD)
    }

    /// Whether any of its own cells is inside the box of another body, however either is turned.
    pub(in crate::bodies) fn in_the_box_of(&self, other: &Body) -> bool {
        let [rx, ry, rz] = crate::math::quat_to_inv_rot_mat(other.rot);
        let by = sub(self.pos, other.pos);
        self.turned.iter().any(|&p| {
            let p = add(by, p);
            let q = [dot(rx, p) + other.com[0], dot(ry, p) + other.com[1], dot(rz, p) + other.com[2]];
            (0..3).all(|k| q[k] > -0.5 && q[k] < other.size[k] as f32 + 0.5)
        })
    }

    /// Conservative AABB enclosing every solid cell and hull point of this oriented body, counted as its
    /// place is. Uses one 3x3 rotation matrix instead of four quaternion rotations (#1496).
    #[inline]
    pub fn aabb(&self) -> Aabb {
        let half = [self.size[0] as f32 * 0.5, self.size[1] as f32 * 0.5, self.size[2] as f32 * 0.5];
        let lm = [half[0] - self.com[0], half[1] - self.com[1], half[2] - self.com[2]];
        let [rx, ry, rz] = crate::math::quat_to_inv_rot_mat(self.rot);
        let mid = [
            self.pos[0] + rx[0] * lm[0] + ry[0] * lm[1] + rz[0] * lm[2],
            self.pos[1] + rx[1] * lm[0] + ry[1] * lm[1] + rz[1] * lm[2],
            self.pos[2] + rx[2] * lm[0] + ry[2] * lm[1] + rz[2] * lm[2],
        ];
        let ext = [
            rx[0].abs() * half[0] + ry[0].abs() * half[1] + rz[0].abs() * half[2] + 0.05,
            rx[1].abs() * half[0] + ry[1].abs() * half[1] + rz[1].abs() * half[2] + 0.05,
            rx[2].abs() * half[0] + ry[2].abs() * half[1] + rz[2].abs() * half[2] + 0.05,
        ];
        Aabb::new(
            [mid[0] - ext[0], mid[1] - ext[1], mid[2] - ext[2]],
            [mid[0] + ext[0], mid[1] + ext[1], mid[2] + ext[2]],
        )
    }
}

fn invert(m: &[V; 3]) -> [V; 3] {
    let c = [cross(m[1], m[2]), cross(m[2], m[0]), cross(m[0], m[1])];
    let det = dot(m[0], c[0]);
    let k = if det.abs() > 1e-9 { 1.0 / det } else { 0.0 };
    [[c[0][0] * k, c[1][0] * k, c[2][0] * k], [c[0][1] * k, c[1][1] * k, c[2][1] * k], [c[0][2] * k, c[1][2] * k, c[2][2] * k]]
}

/// A touch between a body and the standing world (`b` is NONE) or another body.
struct Touch {
    a: usize,
    b: usize,
    ra: V,
    rb: V,
    /// The way `a` is pushed.
    n: V,
    depth: f32,
    /// For one of the world's cells that `a` has not come to yet and will in this step: from `a`'s middle to the cell's.
    ahead: Option<V>,
    pushed: f32,
    rubbed: [f32; 2],
    /// How fast the two were closing along `n` before anything was pushed (under zero when they close).
    closing: f32,
}
const NONE: usize = usize::MAX;
/// For a touch: its three ways (the way it pushes and two across it), how hard each is to push along, and the spin a
/// push of one along each gives its two bodies.
type Way = ([V; 3], [f32; 3], [V; 3], [V; 3]);
/// Velocity change threshold (cells/s) below which an island's TGS-Soft contact pass has converged.
const SETTLED: f32 = 1e-3;
/// Penetration deadband (cells = 5 mm) matching the discrete easing slop so stacked bodies keep a clean
/// vertical overlap without flipping `way_out` onto side walls.
const CONTACT_SLOP: f32 = 0.05;

/// Over how many places the push on a whole face is carried, and that along a whole edge, for the knock it gives
/// (`Body::carried`). Set by how fast masonry has to land to break (`breaks_at` times this, over the speed it lands
/// at and an eighth more for the bounce): flat, 15 m/s for brick and 22 for concrete, and on an edge 11 and 16. That
/// is what the solver did before #335, when a face's knock was whatever its first touches took in the first round,
/// between a quarter and two fifths of the blow.
const FLAT: f32 = 3.5;
const EDGE: f32 = 2.5;
/// A push that changes a body's speed by less than this (cells a second) is no knock: less than glass takes.
const FAINT: f32 = 12.0;

/// How many touches a pair may have and all be kept; and, of more, how many faces they are sorted into at most, and
/// how many are kept of each face when there are one or two faces, and when there are more.
const KEPT: usize = 16;
const FACES: usize = 6;
const OF_A_FACE: [usize; 2] = [9, 5];
/// And of a face of what drives so many more, for the places across from those (`thin_in_pairs`).
const TWINS: usize = 3;

/// `most` of some places on a body, spread over all of them.
fn thin(from: &[V], most: usize, to: &mut Vec<V>) {
    if from.len() <= most {
        to.extend_from_slice(from);
    } else {
        to.extend((0..most).map(|k| from[k * from.len() / most]));
    }
}

/// The same for what drives: each place with the one across from it, where there is one. Picked one by one, a car whose
/// two sides are alike was not alike to what it met: coming down dead straight it touched with one side of its nose, and
/// was thrown over (#2017). `from` goes by y, then z, then x; `com` and `size` are the body's and `side` its way across.
fn thin_in_pairs(from: &[V], most: usize, com: V, size: [usize; 3], side: usize, to: &mut Vec<V>) {
    if from.len() <= most {
        to.extend_from_slice(from);
        return;
    }
    let corner = |p: &V| [1, 2, 0].map(|a| (p[a] + com[a]).round() as i32);
    let (across, wide) = ((side + 2) % 3, size[side] as i32);
    let mut pairs: Vec<(usize, Option<usize>)> = Vec::with_capacity(from.len());
    for (i, p) in from.iter().enumerate() {
        let mut other = corner(p);
        let here = other[across];
        other[across] = wide - here;
        match from.binary_search_by_key(&other, corner) {
            Ok(_) if 2 * here > wide => {}
            Ok(twin) if twin != i => pairs.push((i, Some(twin))),
            _ => pairs.push((i, None)),
        }
    }
    let (few, full) = (most * pairs.len() / from.len(), to.len() + most);
    for k in 0..few {
        let (one, other) = pairs[k * pairs.len() / few];
        if to.len() + 1 + other.is_some() as usize <= full {
            to.push(from[one]);
            to.extend(other.map(|i| from[i]));
        }
    }
}

/// Of the touches found between one pair, the few that matter. More than `KEPT` are sorted by the way each pushes
/// (its normal) into faces, and of each face the deepest is kept and the furthest out along the ways across that
/// face: the corners first, then the middles of its edges. Every face that was touched keeps its support, however
/// few its touches: picked by lever arm alone, a wide body's many touches on the floor took every place and the few
/// on a post or a kerb were dropped, so it slid through (#335); and of two cars' touches, all pushed one way, those
/// kept lay to one side, which turned both cars. A tie between touches as far out goes to the one nearest the
/// middle of the face, whichever was found first: what is kept of a face that is the same either side is so too.
/// `frame` is how the first body is turned: the ways across a face are its own, so a box's corners are its corners
/// however it stands.
fn keep(found: &mut Vec<(V, V, V, f32)>, a: usize, b: usize, frame: Q, side: Option<usize>, out: &mut Vec<Touch>) {
    if found.is_empty() {
        return;
    }
    // (The world has no arm of its own: for it the second place is that of the cell a fast body is about to meet.)
    let mut push = |f: &(V, V, V, f32)| {
        let (rb, ahead) = if b == NONE { ([0.0; 3], (f.1 != [0.0; 3]).then_some(f.1)) } else { (f.1, None) };
        out.push(Touch { a, b, ra: f.0, rb, n: f.2, depth: f.3, ahead, pushed: 0.0, rubbed: [0.0; 2], closing: 0.0 });
    };
    if found.len() <= KEPT {
        found.iter().for_each(&mut push);
        found.clear();
        return;
    }
    // The faces: each touch joins the first whose way is within 37 degrees of its own, or the nearest when there
    // are `FACES` already. For each, its way, the sum of its touches' places, and how many they are.
    let mut faces = [([0.0f32; 3], [0.0f32; 3], 0usize); FACES];
    let mut count = 0;
    let mut of_stack = [0u8; 256];
    let mut of_heap: Vec<u8> = Vec::new();
    let of: &mut [u8] = if found.len() <= of_stack.len() {
        &mut of_stack[..found.len()]
    } else {
        of_heap.resize(found.len(), 0);
        &mut of_heap
    };
    for (idx, f) in found.iter().enumerate() {
        let (mut best, mut near) = (usize::MAX, 0.8);
        for (k, face) in faces[..count].iter().enumerate() {
            let d = dot(face.0, f.2);
            if d >= near {
                (best, near) = (k, d + 1e-6);
            }
        }
        if best == usize::MAX {
            if count < FACES {
                faces[count].0 = f.2;
                best = count;
                count += 1;
            } else {
                best = (0..FACES).max_by(|&x, &y| dot(faces[x].0, f.2).total_cmp(&dot(faces[y].0, f.2))).unwrap();
            }
        }
        faces[best].1 = add(faces[best].1, f.0);
        faces[best].2 += 1;
        of[idx] = best as u8;
    }
    let most = OF_A_FACE[(count > 2) as usize] + if side.is_some() { TWINS } else { 0 };
    let axes = crate::math::quat_to_inv_rot_mat(frame);
    for (k, &(n, sum, many)) in faces[..count].iter().enumerate() {
        let any_real = (0..found.len()).any(|i| of[i] == k as u8 && found[i].3 >= 0.0);
        let mine = |i: usize| of[i] == k as u8 && (!any_real || found[i].3 >= 0.0);
        let real_many = if any_real { (0..found.len()).filter(|&i| mine(i)).count() } else { many };
        let mut kept_real = [usize::MAX; OF_A_FACE[0] + TWINS];
        let mut kept_real_n = 0usize;
        if real_many <= most {
            for i in (0..found.len()).filter(|&i| mine(i)) {
                push(&found[i]);
                if any_real && kept_real_n < kept_real.len() {
                    kept_real[kept_real_n] = i;
                    kept_real_n += 1;
                }
            }
        } else {
            let mid = if any_real && real_many != many {
                let s = (0..found.len()).filter(|&i| mine(i)).fold([0.0f32; 3], |acc, i| add(acc, found[i].0));
                scale(s, 1.0 / real_many as f32)
            } else {
                scale(sum, 1.0 / many as f32)
            };
            // Two ways across the face: the body's own axis that lies most across it, and the one square to both.
            let flat = |v: V| sub(v, scale(n, dot(v, n)));
            let t1 = axes.iter().map(|&v| flat(v)).max_by(|x, y| dot(*x, *x).total_cmp(&dot(*y, *y))).unwrap();
            let t1 = unit(t1);
            let t2 = cross(n, t1);
            let mut picked = [usize::MAX; OF_A_FACE[0] + TWINS];
            let mut picks = 0;
            // The deepest: it is what the pair is eased apart by. (Two vehicles' touches are all as deep, hull.rs.)
            let (mut deep, mut off) = (usize::MAX, f32::MAX);
            for i in (0..found.len()).filter(|&i| mine(i)) {
                let r = sub(found[i].0, mid);
                let aside = dot(r, r);
                if deep == usize::MAX || found[i].3 > found[deep].3 + 1e-4 || (found[i].3 > found[deep].3 - 1e-4 && aside < off) {
                    (deep, off) = (i, aside);
                }
            }
            // The place across a car from one that is kept, where that touches too: with the deepest of two sides that came
            // down alike kept on one of them only, a car that nobody steered turned off its way (#2017).
            let twin = |i: usize| {
                let (side, here) = (side?, back(frame, found[i].0));
                (0..found.len()).filter(|&k| k != i && mine(k)).find(|&k| {
                    let there = back(frame, found[k].0);
                    (0..3).all(|a| (there[a] - if a == side { -here[a] } else { here[a] }).abs() < 0.02)
                })
            };
            // (With room left for one of the two, neither is.)
            let mut pick = |i: usize| {
                let new = [Some(i), twin(i)].map(|i| i.filter(|i| !picked[..picks].contains(i)));
                if picks + new.iter().flatten().count() <= most {
                    for i in new.into_iter().flatten() {
                        picked[picks] = i;
                        picks += 1;
                    }
                }
            };
            pick(deep);
            for (u, v) in [(1.0, 1.0), (-1.0, 1.0), (1.0, -1.0), (-1.0, -1.0), (1.0, 0.0), (-1.0, 0.0), (0.0, 1.0), (0.0, -1.0)] {
                let (w, side) = (add(scale(t1, u), scale(t2, v)), sub(scale(t2, u), scale(t1, v)));
                let (mut best, mut far, mut off) = (usize::MAX, f32::MIN, f32::MAX);
                for i in (0..found.len()).filter(|&i| mine(i)) {
                    let r = sub(found[i].0, mid);
                    let (along, aside) = (dot(r, w), dot(r, side).abs());
                    if along > far + 0.01 || (along > far - 0.01 && aside < off) {
                        (best, far, off) = (i, far.max(along), aside);
                    }
                }
                pick(best);
            }
            for &i in &picked[..picks] {
                push(&found[i]);
                if any_real && kept_real_n < kept_real.len() {
                    kept_real[kept_real_n] = i;
                    kept_real_n += 1;
                }
            }
        }
        // When a face mixes real touches (e.g. rear wheels on a flat floor) with speculative swept touches
        // at the far end of the body (e.g. a diving nose), retain the most-imminent far-end speculative
        // touch (> 2 cells from every kept real contact) without ever displacing real corner support.
        if any_real && real_many < many {
            let mut best_spec = usize::MAX;
            let mut best_depth = f32::NEG_INFINITY;
            for i in 0..found.len() {
                if of[i] != k as u8 || found[i].3 >= 0.0 {
                    continue;
                }
                let p = found[i].0;
                let far_from_real = kept_real[..kept_real_n].iter().all(|&j| {
                    let d = sub(p, found[j].0);
                    dot(d, d) > 4.0
                });
                if far_from_real && found[i].3 > best_depth {
                    best_depth = found[i].3;
                    best_spec = i;
                }
            }
            if best_spec != usize::MAX {
                push(&found[best_spec]);
            }
        }
    }
    found.clear();
}

// What the steps of this thread's tests spent, for those that measure: seconds in each part of a step (0 to 5), how
// many touches there were (6), and of the rounds more for vehicles that met: the rounds in all (7), the most in a
// step (8), the steps that had any (9) and the most pushes in a step (10).
#[cfg(test)]
thread_local! { pub static SPENT: std::cell::RefCell<[f64; 11]> = const { std::cell::RefCell::new([0.0; 11]) }; }

/// What the solver tells whoever draws: a stream of records, each a tag, how many words follow, and the words.
pub const EDIT: u32 = 1; // low corner (3), high corner (3), then rows of x0, x1, y, z, kind
pub const BORN: u32 = 2; // id, cells (its top bit set: a living thing cut, `Live::carved`, #332), size (3), middle of mass (3, as floats), where it was (3), then faces (two words each)
pub const GONE: u32 = 3; // id
pub const DUST: u32 = 4; // where (3, as floats), kind, how much
pub const MOVES: u32 = 5; // for each body: id, place (3 floats), turn (4 floats)
pub const FIRE: u32 = 7; // how many cells are alight, then where some of them are (3 floats each)
pub const BROKE: u32 = 6; // id: the body is no more, and the pieces it broke into have been born
pub const FLOW: u32 = 8; // water that flows, as heights over a window of columns (water.rs `tell`)
pub const STRUCK: u32 = 10; // what struck what (living.rs `Struck`): a, b or 0 for the world, where (3 floats), closing speed, push, a's kind, b's kind, flags, what each took of its speed, the way a was pushed (3 floats)
pub const LIVE: u32 = 11; // for each living thing awake: id, speed along its front (float), feet on the ground, how many touches it had in the last step, what it is told (go, turn, rise as floats), flags (1 aloft, 2 boosting, 4 launching, 64 rolling with steering, horizontal speed and road pulse in frame words 0 to 2, bits 8..15 boost fuel 0..255, bits 16..23 burnout charge 0..255), and its frame (4 floats: the turn from its own upright to the world's, when its down is not the world's)
pub const FIGURE: u32 = 12; // someone's body is born (living.rs `figure`): id, size (3), middle of mass (3 floats). It is in MOVES as every body is, and is drawn by whoever draws people
pub const TOOK: u32 = 13; // a ghost was struck (living.rs `ghost`): id, the speed the blow would have given it (3 floats, cells a second)
pub const EDIT_BOXES: u32 = 15; // low corner (3), high corner (3), then boxes of x0, x1, y0, y1, z0, z1, kind
pub const DISPLAY_CUT: u32 = 17; // same layout as EDIT_BOXES, permanent cuts from walk-in stock only
pub const SKIN_CLIP: u32 = 16; // child_id, parent_id, off_xyz (3 i32), size_xyz (3), cut_kind, p0..p7 (8 f32), then ceil(sx*sy*sz/32) packed occupancy mask words (#584)
/// For architectural fittings, how also includes FITTING and what is the stable fitting ID. For surveyed trees, how includes
/// TREE, what is the tree's ID (`bay_trees`), and in place of a heading are how high over its foot the tree was parted and how
/// much of its stem stands (timber.rs).
pub const FELLED: u32 = 18; // a street lamp, sign or pole came down whole (knock.rs): its body's id, what it was (bay/furniture.rs), its foot (3 i32), its heading (2 floats), how (1 a car, 2 a blast, 4 cut)
pub const PLOUGH: u32 = 19; // loose cells driven through, before their EDIT: [body id, world x, y, z, original kind] per cell
pub const EDIT_SKIP: u32 = 20; // 0-word marker emitted in stream order when batched SBV rubble absorbs an owned Ground serial (#1778)
pub const WHEELS: u32 = 21; // for each rolling vehicle awake that someone has driven: id, how many wheels | on the ground << 8, then three words for each of four wheels (vehicle.rs `WheelDyn::told`)
pub const SCRAPE: u32 = 22; // for each car someone drives whose body rubs along something: id, where (3 floats), how fast it slides there, how much speed the rubbing takes (cells/s²), what kind it rubs on (vehicle.rs `Rub`)
pub const DRAWN: u32 = 23; // for the picture alone (`Bodies::draw_moves`), for each body: id, place (3 floats), turn (4 floats) as in MOVES, then what an `f32` left out of the place's x and z (2 floats)
pub const SKIN_CUT_MASK_ONLY: u32 = 0;
pub const SKIN_CUT_SPHERE: u32 = 1;
pub const SKIN_CUT_PLANE: u32 = 2;
pub const SKIN_CUT_CAPSULE: u32 = 3;
pub const SKIN_CUT_WRECK_HULK: u32 = 4;
pub const SKIN_CUT_BREAKAWAY_PANEL: u32 = 5;
pub const BURST: u32 = 9; // where (3, as floats), radius: a blast the solver set off itself (something went up), for its fire and smoke
pub const POSE: u32 = 14; // ragdoll pose: ragdoll_id, followed by 17 u32 words packing the 67-byte ragdoll::pack_pose buffer (padded to 68 bytes)

/// Builds the payload words for a `SKIN_CLIP = 16` wire record: 17-word fixed header plus packed
/// `ceil((sx * sy * sz) / 32)` occupancy bitmask (`bit x + sx * (z + sz * y)` = 1 when solid).
pub(crate) fn build_skin_clip_words(child: &Body, parent_id: u32, cut_kind: u32, params: [f32; 8]) -> Option<Vec<u32>> {
    let [sx, sy, sz] = child.size;
    if sx == 0 || sy == 0 || sz == 0 || sx > 256 || sy > 256 || sz > 256 {
        return None;
    }
    let total = sx * sy * sz;
    let mask_words = total.div_ceil(32);
    let off = [
        child.born[0].wrapping_sub(child.orig_born[0]),
        child.born[1].wrapping_sub(child.orig_born[1]),
        child.born[2].wrapping_sub(child.orig_born[2]),
    ];
    let mut words = Vec::with_capacity(17 + mask_words);
    words.extend_from_slice(&[
        child.id,
        parent_id,
        off[0] as u32,
        off[1] as u32,
        off[2] as u32,
        sx as u32,
        sy as u32,
        sz as u32,
        cut_kind,
    ]);
    for p in params {
        words.push(p.to_bits());
    }
    let mask_start = words.len();
    words.resize(mask_start + mask_words, 0);
    for (i, &k) in child.cells.iter().enumerate() {
        if k != 0 {
            words[mask_start + (i >> 5)] |= 1u32 << (i & 31);
        }
    }
    Some(words)
}

/// High-bit tag identifying a ragdoll bone target in `ballistics::DynamicTarget` / `beams::BeamTarget`.
const RAGDOLL_TARGET_BIT: u32 = 1 << 31;

/// What a beam's held heat in a limb is reckoned against while it cools (`BeamSystem::targets`): the least a joint
/// takes to cut (`ragdoll.rs` sever thresholds run 55 to 120).
const LIMB_CUT: f32 = 55.0;

#[inline]
fn encode_ragdoll_target(ragdoll_id: u32, bone: crate::ragdoll::BoneId) -> u32 {
    RAGDOLL_TARGET_BIT | ((ragdoll_id & 0x07FF_FFFF) << 4) | (bone.index() as u32 & 0xF)
}

#[inline]
fn decode_ragdoll_target(target_id: u32) -> Option<(u32, crate::ragdoll::BoneId)> {
    if target_id & RAGDOLL_TARGET_BIT == 0 {
        return None;
    }
    let rid = (target_id & !RAGDOLL_TARGET_BIT) >> 4;
    let bone = crate::ragdoll::BoneId::from_index((target_id & 0xF) as usize)?;
    Some((rid, bone))
}

#[inline]
fn pack_pose_words(active: &ActiveRagdoll, alpha: f32, origin: Origin) -> [u32; 18] {
    let curr_pel = active.ragdoll.bones[crate::ragdoll::BoneId::Pelvis.index()].pos;
    let interp = !active.asleep && alpha < 1.0 - 1e-5;
    let (bytes, pel) = if interp {
        let a = alpha.clamp(0.0, 1.0);
        let b = 1.0 - a;
        let pel = [
            active.prev_pelvis[0] * b + curr_pel[0] * a,
            active.prev_pelvis[1] * b + curr_pel[1] * a,
            active.prev_pelvis[2] * b + curr_pel[2] * a,
        ];
        (active.ragdoll.pack_pose_interp(active.prev_pelvis, &active.prev_rots, a), pel)
    } else {
        (active.ragdoll.pack_pose(), curr_pel)
    };
    let mut padded = [0u8; 68];
    padded[..crate::ragdoll::POSE_WIRE_BYTES].copy_from_slice(&bytes);
    let mut words = [0u32; 18];
    words[0] = active.id;
    for k in 0..17 {
        let o = k * 4;
        words[1 + k] = u32::from_le_bytes([padded[o], padded[o + 1], padded[o + 2], padded[o + 3]]);
    }
    // The pose begins with where the pelvis is (ragdoll.rs `pack_pose`): told as the world's cells.
    words[1..4].copy_from_slice(&origin.words(pel));
    words
}

#[inline]
fn face_tag(n: V) -> u8 {
    let (ax, ay, az) = (n[0].abs(), n[1].abs(), n[2].abs());
    if ax >= ay && ax >= az {
        if n[0] >= 0.0 { 0 } else { 1 }
    } else if ay >= az {
        if n[1] >= 0.0 { 2 } else { 3 }
    } else if n[2] >= 0.0 {
        4
    } else {
        5
    }
}

#[inline]
fn contact_feature_key(local_ra: V, n: V) -> u64 {
    let qx = (local_ra[0] * 2.0).round() as i32;
    let qy = (local_ra[1] * 2.0).round() as i32;
    let qz = (local_ra[2] * 2.0).round() as i32;
    let pt_hash = hash3(qx, qy, qz, 0x4D41_4E49);
    crate::solver::make_feature_key(pt_hash, face_tag(n))
}

/// One active articulated ragdoll tracked by `Bodies` with its stable non-zero ID
/// and any severed independent limbs (`ragdoll::DetachedLimb`).
/// What the Cleave lifted off its cut (`Bodies::cleave_wedge`): carried up off the cut by `lift_vec` over `snap_dur`
/// seconds of real time (eased out, `1 - (1 - t)^3`), held there still until `snap_dur + hang_dur`, then let go
/// with `release_vel` and `release_spin` (`Bodies::hang_tick`). While it hangs the solver neither pulls nor
/// touches it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CleaveHang {
    pub elapsed: f32,
    pub snap_dur: f32,
    pub hang_dur: f32,
    pub start_pos: V,
    pub lift_vec: V,
    pub release_vel: V,
    pub release_spin: V,
}

impl CleaveHang {
    /// A hang from `start_pos`, lifted by `lift_vec`, with Small Magic's timing (0.2 s up, 1.0 s held).
    pub fn new(start_pos: V, lift_vec: V, release_vel: V, release_spin: V) -> Self {
        CleaveHang { elapsed: 0.0, snap_dur: 0.2, hang_dur: 1.0, start_pos, lift_vec, release_vel, release_spin }
    }
}

/// A Cleave's sheet as it was cut (`Bodies::cleave_wedge`), kept for the last few cuts. Questions asked of the world in
/// blocks (four or eight cells a side) would otherwise join across its kerf, which is thinner than a block: a block that
/// straddles the cut still counts as built, and what stood over the cut stood on it (#254).
#[derive(Clone, Copy, Debug)]
struct CleavePlane {
    eye: V,
    /// The sheet's normal, facing up: what is on its positive side is over the cut.
    up: V,
    e1: V,
    e2: V,
    theta: f32,
    /// The cosine and sine of `theta`, so that no sine is asked per block.
    ct: f32,
    st: f32,
    reach: f32,
    /// When it was cut (`Bodies::cleave_clock`), and how what it lifts goes: lifted by `lift`, let go sliding along
    /// `slide` and turning at `spin`.
    at: f32,
    lift: V,
    slide: V,
    spin: V,
    /// Where the sheet was cut, in it: round each thing it was drawn across (`Bodies::cleave_targets`), the box of
    /// that thing's cells along `e1` and `e2` from the eye, a block wider each way. Only there do questions asked in
    /// blocks part across it: what the stroke passed by, or hid behind what it struck, was not cut.
    boxes: [[f32; 4]; CLEAVE_TARGETS],
    nbox: u8,
}

impl CleavePlane {
    /// How far over the sheet a point is.
    #[inline]
    fn side(&self, p: V) -> f32 {
        dot(self.up, sub(p, self.eye))
    }

    /// Whether a point lies in the wedge, `slack` cells either side of its edges (half-planes, no angles).
    #[inline]
    fn in_wedge(&self, p: V, slack: f32) -> bool {
        let v = sub(p, self.eye);
        let r = self.reach + slack;
        if dot(v, v) > r * r {
            return false;
        }
        let (x, y) = (dot(v, self.e1), dot(v, self.e2));
        let past_start = y >= -slack;
        let before_end = x * self.st - y * self.ct >= -slack;
        if self.theta <= std::f32::consts::PI { past_start && before_end } else { past_start || before_end }
    }

    /// Whether a point lies where the sheet was cut through something (`boxes`), `slack` cells either side.
    #[inline]
    fn in_cut(&self, p: V, slack: f32) -> bool {
        let v = sub(p, self.eye);
        let (x, y) = (dot(v, self.e1), dot(v, self.e2));
        self.boxes[..self.nbox as usize].iter().any(|b| x >= b[0] - slack && x <= b[1] + slack && y >= b[2] - slack && y <= b[3] + slack)
    }

    /// Whether the cut lies between the middles of two neighbouring blocks `a` and `b`: they are either side of the
    /// sheet, and the sheet was cut there.
    #[inline]
    fn parts(&self, a: V, b: V, slack: f32) -> bool {
        let (sa, sb) = (self.side(a), self.side(b));
        (sa > 0.0) != (sb > 0.0) && self.in_cut(scale(add(a, b), 0.5), slack)
    }

    /// Whether a block `by` cells a side with its middle at `mid` straddles the kerf: some of its cells are either side.
    #[inline]
    fn straddles(&self, mid: V, by: f32) -> bool {
        let half = by * 0.5 * (self.up[0].abs() + self.up[1].abs() + self.up[2].abs());
        self.side(mid).abs() <= half + KERF && self.in_cut(mid, by)
    }
}

/// A piece the Cleave left on nothing (`Bodies::cleave_flood`), gathered out of the world a few sectors a call and
/// then let go a few parts a call, as bodies held in the air with what the cut lifted (`Bodies::lift_step`, #254).
struct Lifting {
    /// The sheets near it when it was found: which side of each its cells are on decides whether they are its.
    planes: Vec<CleavePlane>,
    /// The cut that freed it, of `planes`.
    plane: usize,
    /// Its blocks, by sector: each with the sheet whose kerf it straddles, if one does, and which side of it the
    /// piece is on. The blocks across a kerf whose cells over it are the piece's are among them.
    sectors: Vec<([i32; 3], Vec<([i32; 3], Option<(u8, bool)>)>)>,
    next: usize,
    /// What is gathered, by the part each block's middle is nearest (`LIFT_PART` apart), and the box round all of it.
    parts: Map<[i32; 3], Vec<([i32; 3], Kind)>>,
    vor: VoronoiGrid,
    cells: usize,
    low: [i32; 3],
    high: [i32; 3],
    /// Once all is gathered, the parts still to be let go (the last first); and how many edits the world had when
    /// they were gathered (a part an edit has reached since is asked of the world again).
    ready: Vec<Vec<([i32; 3], Kind)>>,
    edit_gen: u64,
    /// The middle of what of it lies on the cut: all its parts turn about it as one when let go.
    pivot: Option<V>,
}

/// How many blocks a flood from a cut may cross for one piece (a phone, then other machines), and in all for one cut:
/// past that a piece is the skyscraper collapse's (`TallFar`).
const LIFT_BLOCKS: [usize; 2] = [120_000, 320_000];
const FLOOD_BLOCKS: [usize; 2] = [240_000, 800_000];
/// A piece that stands more than this over its cut (cells) comes down as a skyscraper does, in waves (`TallFar`), not
/// as a hundred and more bodies held in the air at once.
const LIFT_TALL: i32 = 360;
/// How many sectors a call gathers of what a cut freed, and how many of its cells it lets go as bodies (a phone, then
/// other machines; in the cut's own call, then in each of `advance`): the top of a building let go in one call was 170
/// bodies, 200 ms and a megabyte and a half told to the page at once.
const LIFT_SECTORS: [[usize; 2]; 2] = [[6, 3], [24, 6]];
const LIFT_CELLS: [[usize; 2]; 2] = [[40_000, 60_000], [200_000, 200_000]];
/// How far apart the middles of the parts a lifted piece comes away in are (cells): wider than a wide box's (`PART`),
/// since all of them are let go at the same moment, and the solver pays for every one.
const LIFT_PART: i32 = 64;
/// The most cells that wait to be laid as rubble in each queue, stopped slabs and loose cells (a phone, then other machines;
/// `Bodies::bound_rubble`): 16 bytes each, and 4 to 9 s of laying on the larger.
const RUBBLE_WAITS: [usize; 2] = [1 << 18, 1 << 19];
/// How many fine boxes (`support::release`) a cut asks at once (a phone, then other machines), and how wide they are
/// on a phone: the rest wait, one a call of `advance`.
const CLEAVE_NOW: [usize; 2] = [2, 4];
const CLEAVE_PHONE_SIDE: usize = 112;

/// A body something has taken hold of (`Bodies::capture_orbit`): carried round `center` by hand, out of the solver,
/// until it is flung (`Bodies::capture_fling`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CaptureOrbit {
    pub center: V,
    /// How far out it goes round, and its height over the middle.
    pub dist: f32,
    pub height: f32,
    pub angle: f32,
    /// Where it was taken from, and how long it has been held (it is eased onto its round).
    pub from: V,
    pub t: f32,
    pub spin: V,
}

/// The most bodies held in orbit at once, and the most let go in one call of `advance`: with thousands taken and
/// given back in one frame, the solver paid 33 ms a frame for it (Small Magic's `HOLD` and `OUT`).
pub const HOLD: usize = 1000;
pub const OUT: usize = 150;
/// How long a captured body takes to be eased onto its round, and its speed round it (cells a second).
const ORBIT_EASE: f32 = 0.6;
const ORBIT_SPEED: f32 = 60.0;
/// The Cleave's kerf: cells whose middle is this near the cut's sheet are cut (2.5 cells across).
const KERF: f32 = 1.25;
/// How far a cut reaches at most (cells): what the stroke was drawn across is looked for this far off and cut through
/// whole, wherever it ends.
const CLEAVE_REACH: f32 = 1024.0;
/// How far from the eye the ground under a stroke is cut (cells): a seam in the road before what was struck, as far
/// as a cut walked every sector of its wedge before it looked for what it was drawn across.
const CLEAVE_GROUND: f32 = 450.0;
/// How many things one cut is drawn across at most (more are merged into the last's box), and how many cells of
/// their slices it cuts in all (a phone, then other machines).
const CLEAVE_TARGETS: usize = 8;
/// (A level cut through a solid block 50 m on a side is 520,000 cells: about 0.3 s native.)
const CLEAVE_SLICE: [usize; 2] = [700_000, 2_000_000];
/// A thing the stroke passed over is one it was drawn across if the stroke crossed at least this share of it as the
/// eye sees it, or the middle third of the stroke lay over it: one it only touched with its end is left whole.
const CLEAVE_SHARE: f32 = 0.3;
/// What is lifted off a cut is lifted this far straight off it (cells, scaled down for a steep cut), slides off at
/// this speed (cells a second) with this much lift, and tips over at this rate (radians a second).
const CLEAVE_LIFT: f32 = 24.0;
const CLEAVE_SLIDE: f32 = 6.5;
const CLEAVE_HOP: f32 = 9.0;
const CLEAVE_TIP: f32 = 0.32;

/// How a ragdoll comes to rest (#321). Its bones never stop stirring (its muscles' tone works against the ground at a
/// few tenths of a cell a second), so it is watched over `RAGDOLL_LOOK`: when no bone has gone further than
/// `RAGDOLL_STIRS` in one look, for `RAGDOLL_STILL_FOR`, it may rest. One that keeps stirring may rest anyway
/// `RAGDOLL_QUIET_MOST` after it was last struck or woken, unless a bone went further than `RAGDOLL_GOES` in the last
/// look: then it is falling or sliding, not stirring, and is not stopped where it is. Ragdolls that touch rest
/// together, or not at all.
const RAGDOLL_LOOK: f32 = 0.5;
const RAGDOLL_STIRS: f32 = 1.0;
const RAGDOLL_GOES: f32 = 4.0;
const RAGDOLL_STILL_FOR: f32 = 1.0;
const RAGDOLL_QUIET_MOST: f32 = 20.0;
/// A ragdoll is let go this long after it was last struck. The page draws someone as their ragdoll lies for 25 s
/// at most (main.ts `LIMP_LONGEST`), and strikes them afresh after that.
const RAGDOLL_RETIRE: f32 = 30.0;
/// How far round a ragdoll's box (cells) a vehicle is one its bones may meet, and how fast (cells a second) a car under
/// one at rest may move before it wakes (#704).
const RAGDOLL_CAR_REACH: f32 = 4.0;
/// How far under a figure's body what its feet may stand on is looked for (cells).
const FIGURE_REACH: f32 = 7.0;
const RAGDOLL_CAR_STIRS: f32 = 2.0;

pub struct ActiveRagdoll {
    pub id: u32,
    pub ragdoll: crate::ragdoll::Ragdoll,
    pub detached: Vec<crate::ragdoll::DetachedLimb>,
    /// Previous 240 Hz substep pelvis position and bone rotations for smooth pose interpolation (#334).
    prev_pelvis: V,
    prev_rots: [Q; crate::ragdoll::BONE_COUNT],
    /// Whether it is at rest: it is not stepped, and does not keep the origin near it, as a body asleep does not.
    asleep: bool,
    /// How long it has been still (`RAGDOLL_STIRS`), how long since it was woken, struck or made, how long since it
    /// was struck or made, and where its bones were when it was last looked at, and how long ago that was.
    still: f32,
    quiet: f32,
    since_struck: f32,
    marks: Vec<V>,
    marked: f32,
    /// How far its furthest bone went in the last look.
    went: f32,
    /// At rest: the cars near it when it lay down, and where each was from its pelvis (#704). One gone or moved (a
    /// race putting its car back on the course, a car taken away) wakes it, as ground dug out from under it would.
    under: Option<Vec<(u32, V)>>,
}

impl ActiveRagdoll {
    fn new(id: u32, ragdoll: crate::ragdoll::Ragdoll) -> Self {
        let prev_pelvis = ragdoll.bones[crate::ragdoll::BoneId::Pelvis.index()].pos;
        let prev_rots = std::array::from_fn(|i| ragdoll.bones[i].rot);
        Self { id, ragdoll, detached: Vec::new(), prev_pelvis, prev_rots, asleep: false, still: 0.0, quiet: 0.0, since_struck: 0.0, marks: Vec::new(), marked: 0.0, went: 0.0, under: None }
    }

    fn snapshot_prev(&mut self) {
        self.prev_pelvis = self.ragdoll.bones[crate::ragdoll::BoneId::Pelvis.index()].pos;
        for i in 0..crate::ragdoll::BONE_COUNT {
            self.prev_rots[i] = self.ragdoll.bones[i].rot;
        }
    }

    pub fn resting(&self) -> bool {
        self.asleep
    }

    /// Whether it may rest. A blow's reaction and a getting up never may: their clocks have to run.
    fn ready(&self) -> bool {
        use crate::ragdoll::RagdollMode::{GetUp, HitReaction};
        !matches!(self.ragdoll.mode, HitReaction | GetUp) && (self.still >= RAGDOLL_STILL_FOR || (self.quiet >= RAGDOLL_QUIET_MOST && self.went <= RAGDOLL_GOES))
    }

    /// Something awake touched it, or what it lies on changed: it wakes, and is watched afresh.
    fn stir(&mut self) {
        self.asleep = false;
        self.under = None;
        self.still = 0.0;
        self.quiet = 0.0;
        self.marks.clear();
        self.marked = 0.0;
        self.snapshot_prev();
    }

    /// A blow on a bone (`Ragdoll::apply_hit`): what it cuts off is kept, and it is struck as of now. A blow on a bone
    /// already cut off is no blow: it neither wakes it nor puts off its being let go (a shockwave aims at the chest,
    /// which a blade has often taken).
    fn hit(&mut self, bone: crate::ragdoll::BoneId, at: V, impulse: V, cut: f32, edged: bool) -> bool {
        let res = self.ragdoll.apply_hit(bone, at, impulse, cut, edged);
        if let Some(limb) = res.detached {
            self.detached.push(limb);
        }
        if res.applied {
            self.stir();
            self.since_struck = 0.0;
        }
        res.applied
    }

    /// The box round all of it: its body and every limb cut from it.
    fn bounds(&self) -> (V, V) {
        let (mut lo, mut hi) = self.ragdoll.aabb();
        for (blo, bhi) in self.detached.iter().flat_map(|l| l.bones.iter()).map(|b| b.aabb()) {
            (lo, hi) = (std::array::from_fn(|a| lo[a].min(blo[a])), std::array::from_fn(|a| hi[a].max(bhi[a])));
        }
        (lo, hi)
    }

    /// Every place it keeps, for whoever counts places from somewhere else (`Origin`).
    fn each_place(&mut self, mut f: impl FnMut(&mut V)) {
        self.ragdoll.each_place(&mut f);
        f(&mut self.prev_pelvis);
        for limb in &mut self.detached {
            limb.each_place(&mut f);
        }
        self.marks.iter_mut().for_each(&mut f);
    }

    /// After it is stepped `dt`: every `RAGDOLL_LOOK`, how far its bones went since the last look.
    fn watch(&mut self, dt: f32) {
        self.marked += dt;
        if self.marked < RAGDOLL_LOOK {
            return;
        }
        let now: Vec<V> = self.ragdoll.bones.iter().chain(self.detached.iter().flat_map(|l| l.bones.iter())).map(|b| b.pos).collect();
        self.went = if now.len() == self.marks.len() { now.iter().zip(&self.marks).map(|(a, b)| crate::ragdoll::v_len(sub(*a, *b))).fold(0.0, f32::max) } else { f32::INFINITY };
        let stirred = self.went > RAGDOLL_STIRS;
        self.still = if stirred { 0.0 } else { self.still + self.marked };
        self.marks = now;
        self.marked = 0.0;
    }
}

/// Upper-floor impact pancaking / heavy detached-chunk crush event (#601).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PancakeEvent {
    pub pos: [i32; 3],
    pub stages: usize,
    pub crushed_cells: usize,
    pub target_body_id: u32,
}

pub struct Bodies {
    pub ground: Ground,
    /// Where every place kept here is counted from (#321): moved by `recentre` and `aim`, between steps.
    pub origin: Origin,
    /// Whether a step is being taken: the origin stays where it is until it is done.
    stepping: bool,
    /// Whether the origin is left where it is, whatever is awake (`recentre_on` still moves it). It is free, as it
    /// ships, in this crate's tests too, which read places as the world's cells (`place_of`, `origin.world`); a test
    /// about the origin itself sets it. (`ORIGIN_HELD=1 cargo test` holds it at the world's first cell in every other test,
    /// as they once ran.)
    pub fixed: bool,
    pub list: Vec<Body>,
    next: u32,
    pub out: Vec<u32>,
    /// Render-only DRAWN record. Gameplay reads the whole-step poses in out.
    pub draw_moves: Vec<u32>,
    touches: Vec<Touch>,
    /// The pairs of vehicles that touch this step, each eased apart as one (hull.rs): the two, the way the first is
    /// pushed, and how far they are into each other.
    parted: Vec<(usize, usize, V, f32)>,
    /// Time owed to the solver that was not a whole step.
    owed: f32,
    /// Fixed 240 Hz ragdoll ceil-accumulator (`ragdoll::RAGDOLL_STEP`, in `(-H, 0.0]` after each call, #334).
    ragdoll_owed: f32,
    /// The cars the page draws near a ragdoll, solid to its bones and under its feet though nothing here steps them (drawn.rs, #1405).
    drawn: drawn::DrawnCars,
    /// Which of those are not in the solver as well (`step_drawn`), and what heavy things a figure is beside: kept to use again.
    drawn_alone: Vec<usize>,
    deck_things: Vec<usize>,
    /// Fixed 60 Hz accumulator for per-step queue budgets (`far`, `tall_far`, `fuses`, `let_out`, `rest_budget`, #334).
    queue_owed: f32,
    /// Fractional 60 Hz accumulator for time-sliced `support_jobs` slices (follows `dt.min(STEP * FEW_STEPS)`,
    /// reset to `0.0` when `support_jobs` is empty, #259).
    support_owed: f32,
    /// How many calls in a row the support jobs waited out for a wide box (#1924): two at most.
    support_waited: u8,
    /// Wall-clock 60 Hz accumulator for Cleave gather work (`lift_step`, `cleave_box`, #334).
    hang_queue_owed: f32,
    /// Persistent per-queue-tick body rest budget carried across frames so slow-motion high-Hz steps never lose it (#334).
    rest_budget: usize,
    /// Clamped simulation `dt` stepped by the last `advance` call (`0.0` after `flush`), for host clock parity (#334).
    pub last_dt: f32,
    /// Simulation seconds dropped by the `world_dt` cap in the last `advance` call (`dt - world_dt`, #2268).
    pub last_dropped_dt: f32,
    /// Cumulative simulation seconds dropped by the `world_dt` cap across all `advance` calls (#2268).
    pub dropped_seconds: f64,
    /// Seconds between the two most recent interpolated rigid-body samples.
    pub last_pose_dt: f32,
    /// How many steps the last call took, and what was counted in them: for measuring.
    pub steps: u32,
    pub tried: u32,
    pub paired: u32,
    pub crushes: u32,
    /// How old each body was when it came to rest, in tenths of a second: for measuring.
    pub rested: Vec<u32>,
    /// Cells that came loose at rest and could not be bodies again (`sitting`), waiting to be laid as rubble
    /// (`lay_spilt`): where each was, and its kind.
    spilt: Vec<([i32; 3], Kind)>,
    /// Delayed spilled cells originating from Dynamic SBV bodies so `lay_spilt` captures them into `rubble_stamp_pending` (#1777).
    spilt_sbv: Vec<([i32; 3], Kind)>,
    pours: std::collections::VecDeque<Pour>,
    /// Seconds since a landing last broke the world.
    since_crush: f32,
    /// What burns (fire.rs).
    pub fire: crate::fire::Fire,
    /// What flows (water.rs).
    pub water: crate::water::Water,
    /// Wide boxes waiting to be asked about: see `far`.
    far: Vec<Far>,
    /// The crater fixes the scan bounds. The first step after rehire
    /// can start gathering once the rest of the edits are in place.
    display_locals: std::collections::VecDeque<DisplayLocal>,
    /// Wide checks touching fitted rooms. Eviction can discard the scratch
    /// space, but not the location or impacts needed for the display cut.
    display_passes: Vec<DisplayPass>,
    /// What only the faces of a wide box held, to be followed to the earth (`adrift`).
    followed: Vec<adrift::Followed>,
    display_overflow: bool,
    /// Coarse 64 m skyscraper collapse boxes (`by = 8` blocks, with vertical overburden): see `tall_far_step`.
    tall_far: Vec<TallFar>,
    /// The last charges, each a place and a radius: a wide box lets go only of what one of them reached.
    scars: Vec<([i32; 3], i32)>,
    /// Blasts that are to go off of themselves: where, how big, and in how many seconds (`go_up`).
    fuses: Vec<([i32; 3], i32, f32)>,
    /// Seconds since the fire was last asked whether it has reached something that goes up.
    since_lit: f32,
    /// What struck what since it was last told (living.rs).
    struck: Vec<Struck>,
    /// The id of the living thing last made, 0 if the last asked for could not be.
    pub spawned: u32,
    /// Spatial broadphase (incremental `DynamicBvh` + legacy `SpatialHash`) over active and sleeping bodies (#166, #1496).
    broadphase: Broadphase,
    broadphase_stale: bool,
    broadphase_origin: Origin,
    pairs: Vec<(usize, usize)>,
    query_buf: Vec<usize>,
    /// Union-Find simulation island solver and persistent contact-graph memory for island solving & sleeping.
    islands: IslandSolver,
    recent_contacts: Map<(u32, u32), Meeting>,
    id_to_idx: Map<u32, usize>,
    /// Who is held, as `settle` last found it (kept between steps for its room).
    held_buf: Vec<bool>,
    /// The ghosts put somewhere else since the last call of `advance`, each with its swept pose and boxes (sleep.rs).
    ghosts_moved: Vec<sleep::GhostMove>,
    /// The first body `asleep_unsupported` last found asleep with nothing under it, and where it is in the world.
    pub unsupported_at: Option<(u32, [f64; 3])>,
    /// How many sleepers it could not judge (sleep.rs): on a joint that may or may not be at rest, or over a column
    /// of the Bay whose fine pack is not held.
    pub unjudged: usize,
    /// Where a look at a few sleepers at a time has got to (`asleep_unsupported_some`).
    watch: sleep::Watch,
    /// Reusable scratch buffers for `sleep.rs` (wake queues, `lies`, and O(V+E) `asleep_unsupported` search).
    sleep_scratch: sleep::SleepScratch,
    /// Reusable per-substep scratch buffers for `solver_step.rs` (`step()` at 120 Hz and `step_ragdolls()` at 240 Hz, #1489).
    step_scratch: StepScratch,
    next_island: u32,
    /// Opt-in hybrid rest policy: when true, newly released/shattered bodies qualifying under
    /// `Body::qualifies_for_persist_sleep` sleep in place as oriented rigid bodies while brittle rubble pours.
    pub persist_debris: bool,
    /// 6-DOF joints, hinges, motors, ropes, winches, cables, thrusters, and sensors (`joints.rs`, #166, #601).
    pub joints: crate::joints::JointSet,
    /// Drainable structural stress-creak events from `analyze_structural_stress` (#601).
    stress_creaks: Vec<crate::support::StressCreakEvent>,
    /// Drainable upper-floor / detached-chunk pancaking crush events (#601).
    pancake_events: Vec<PancakeEvent>,
    /// Drainable tension-breakable cable snap/spark events (#601).
    cable_snaps: Vec<crate::joints::CableSnapEvent>,
    /// Where cells were taken out since the last step, for what of the street's furniture they were part of (knock.rs).
    pub(crate) cut_boxes: Vec<([i32; 3], [i32; 3])>,
    /// Last confirmed ground generation and registry revision checked for wall support.
    fitting_check: (u64, u64),
    /// Sectors (x, z) somebody built a room into since the last look: the houses there have to say what they hang on that
    /// wall before it can be asked about.
    rooms_built: std::collections::BTreeSet<[i32; 2]>,
    /// The tree each car has come to, by the car's id (`meet_trunks`): worked out again as it moves.
    stems: Vec<(u32, trunk::Trunk)>,
    /// What is about to come down over the stems that cars broke.
    crowns: Vec<trunk::Crown>,
    /// Where cells that were taken out are back, as a phone let go of the edit that had taken them (knock.rs).
    pub(crate) given_back: Vec<([i32; 3], [i32; 3])>,
    /// Live electrical wire bindings mapping `(chain_id, node_idx, water_wire_id)` for snapped energized cables (#601).
    cable_live_wires: Vec<(u32, usize, u32)>,
    /// Active 13-bone articulated ragdolls (`ragdoll.rs`, #166).
    pub ragdolls: Vec<ActiveRagdoll>,
    next_ragdoll: u32,
    /// Active ballistic projectiles and guided shaped-charge rockets (`ballistics.rs`, #166).
    pub ballistics: crate::ballistics::BallisticSim,
    /// Active occluded blast shockwaves and directional shrapnel (`ballistics.rs`, #166).
    pub shockwaves: crate::ballistics::ShockwaveQueue,
    /// Continuous multi-bounce thermal laser/beam system (`beams.rs`, #166).
    pub beams: crate::beams::BeamSystem,
    /// Last traced beam result (segments, events, thermal glows) from `beams_fire`.
    pub last_beam: crate::beams::BeamResult,
    /// Incremental time-sliced structural support jobs (`support.rs`, #166).
    pub support_jobs: Vec<crate::support::SupportJob>,
    /// Shared fragment allowances & spared body IDs across multi-job tree crushes `(tag, remaining, made)` (#930).
    next_crush_tag: u32,
    crush_groups: Vec<(u32, usize, Vec<u32>)>,
    /// Active rain intensity in `0.0..=1.0` for extinguishing static and dynamic flames.
    pub rain_intensity: f32,
    /// Optional global sea-level plane Y in cells (`None` by default so dry-town tests are unaffected).
    pub sea_level: Option<f32>,
    /// Persistent contact manifold impulse cache for warm-starting resting rigid contacts (`solver.rs`, #166).
    pub manifold_cache: crate::solver::ManifoldCache,
    solver_step: u64,
    /// Reusable per-step scratch buffers for joint and ballistic coupling.
    joint_bodies_buf: Vec<crate::joints::SolverBody>,
    ballistic_targets_buf: Vec<crate::ballistics::DynamicTarget>,
    shock_targets_buf: Vec<crate::ballistics::DynamicTarget>,
    ballistic_events_buf: Vec<crate::ballistics::BallisticEvent>,
    /// What the Cleave holds in the air, by body id (`cleave_wedge`, `hang_tick`).
    hangs: Vec<(u32, CleaveHang)>,
    /// What is held in orbit, by body id (`capture_orbit`).
    orbits: Vec<(u32, CaptureOrbit)>,
    /// Flung bodies still held, waiting to be let go `OUT` a call: id, velocity, spin, distance out. The outermost is
    /// last, and goes first.
    outgoing: Vec<(u32, V, V, f32)>,
    /// The last few Cleaves' sheets (`CleavePlane`), and the clock on the wall they are timed by (`hang_tick`).
    cleaves: Vec<CleavePlane>,
    cleave_clock: f32,
    /// What cuts freed that is still being gathered out of the world (`lift_step`).
    lifting: Vec<Lifting>,
    /// Fine boxes a cut asked about that wait their turn (`cleave_box`): low corner, size, and the cut's `at`.
    cleave_boxes: Vec<([i32; 3], [usize; 3], f32)>,
    /// How many things the stroke's middle met that were too big to cut (`CLEAVE_SLICE`), since made.
    #[cfg(test)]
    cleave_too_big: usize,
    /// How many fine boxes the last cut asked in its own call: for measuring.
    pub cleave_fine_boxes: usize,
    /// How many cells the last cut freed, by the blocks it flooded (whether lifted now, later, or brought down as a
    /// skyscraper): how hard it lands (#254, the page's `stats.much`).
    pub cleft_cells: usize,
    /// Explicit device tier and play caps passed from `bay.ts` via `world_budget` (#255).
    pub(crate) tier: Tier,
    pub(crate) max_bodies: usize,
    pub(crate) max_fires: usize,
    /// While one cut is under way (`cleave_wedge`): every body it has cut or made, none of which is retired to make
    /// room for another (`retire_oldest_debris_but`). Each body's own cut spared only its own pieces (#332).
    cutting: Option<Vec<u32>>,
    /// The shift a test gives every origin this counts places from, in place of `PROBE_SHIFT`'s: `(0, 0)` for the
    /// few tests that set and assert the origin itself, or any other to sweep origins in one process (#350).
    /// World-space safe poses (`origin.world(pos)`, `rot`) captured for living bodies outside active
    /// speculative predicted openings so rollback/rejection never traps a player or car in solid voxels (#1765).
    predict_safe_poses: Map<u32, ([f64; 3], Q)>,
    /// Pre-grouped brick region registry for `O(1)` detach into Dynamic SBVs (#1777).
    pub regions: crate::sbv::RegionRegistry,
    /// Bounded active Dynamic SBV cap (~32–64 desktop, ~16–32 phone, #1777).
    pub active_sbv_limit: usize,
    /// Strict `O(1)` count of active Dynamic SBV bodies currently in `self.list` (#1777).
    active_sbv_count: usize,
    /// Strict `O(1)` map from active Dynamic SBV `body_id` to its current index in `self.list` (#1777).
    sbv_slot_of: Map<u32, usize>,
    /// Strict `O(1)` doubly-linked FIFO queue of live, unjointed active Dynamic SBV `body_id`s (zero stale/jointed entries, #1777).
    sbv_elig: Map<u32, SbvEligNode>,
    sbv_elig_head: u32,
    sbv_elig_tail: u32,
    /// Resting/grounded evicted SBVs whose expensive voxel-resampling `rest()` is deferred out of `detach_region` (#1777).
    sbv_pending_rest: Vec<Body>,
    /// Detached static region world boxes whose sleeper/joint wakes are deferred out of `detach_region` (#1777).
    sbv_pending_wakes: Vec<([i32; 3], [i32; 3])>,
    /// Sleeping/island SBVs evicted in `O(1)` from `detach_region` whose dependents wake on next `advance()` (#1777).
    sbv_pending_departures: Vec<(u32, u32)>,
    /// Exported 64-byte Dynamic SBV descriptors synced for GPU/host consumption (#1777).
    pub sbv_descs: Vec<crate::sbv::DynamicSbvDesc>,
    /// Authoritative f64 world positions (`3 * sbv_descs.len()` metres) matching `sbv_descs` order
    /// for sub-millimetre UTM-scale precision in Phase 4A's `setRawDescriptors(..., { positionsF64 })` (#1778).
    pub sbv_pos_f64: Vec<f64>,
    /// Pending batched settled rubble `Run`s collected when Dynamic SBVs come to rest (#1777).
    pub(crate) rubble_stamp_pending: Vec<Run>,
    /// When true (behind `?brickmap=paged`), settled Dynamic SBV rubble is delivered exclusively via
    /// `bodies_rubble_stamp_drain` -> `paged_stamp_rubble` instead of duplicating `EDIT` records (#1778).
    pub sbv_rubble_batched: bool,
    /// Count of owned `Ground::push(..., true, None)` edits absorbed into batched SBV rubble since last query (#1778).
    pub(crate) rubble_stamp_serial_delta: u32,
    /// True while `rest()` is converting a Dynamic SBV back into static world rubble (#1777).
    pub(crate) capturing_sbv_rubble: bool,
    /// Tagged breakaway prop/trap support legs for high-speed swept vehicle shear (#1778).
    pub(crate) breakaway_supports: Vec<BreakawaySupport>,
    next_breakaway_id: u32,
    /// Recent dynamic-vs-static domino crush carving intents (#1778).
    pub(crate) domino_crushes: Vec<DominoCrushIntent>,
    /// Who on foot goes through thin walls, and the pieces they are among (#2969).
    strength: living::Strength,
    #[cfg(test)]
    test_shift: Option<(i32, i32)>,
}

/// Doubly-linked node for the strict `O(1)` FIFO queue of eligible unjointed active Dynamic SBVs (#1777).
#[derive(Clone, Copy, Debug)]
struct SbvEligNode {
    prev: u32,
    next: u32,
}

/// Per-touch transient state tracked across substeps inside one `Bodies::step` (#1496).
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct SubTouch {
    /// Current signed separation (`> 0` speculative gap, `< 0` penetration); updated each substep.
    pub(super) sep: f32,
    /// Current substep's accumulated normal impulse (clamped `>= 0`).
    pub(super) sub_jn: f32,
    /// Current substep's accumulated tangent impulses.
    pub(super) sub_jt: [f32; 2],
    /// Maximum penetration depth reached during this step (`>= 0`, for face knock distribution).
    pub(super) max_pen: f32,
    /// Whether this touch was initially speculative (`depth < 0.0`) at detection time.
    pub(super) speculative: bool,
    /// Whether restitution has already fired on this touch during this step.
    pub(super) bounced: bool,
}

/// Reusable per-substep scratch buffers owned by `Bodies` so 120 Hz `step()` and 240 Hz `step_ragdolls()`
/// avoid heap allocations on active substeps (#1489, #1496).
#[derive(Default)]
pub(super) struct StepScratch {
    pub(super) found: Vec<(V, V, V, f32)>,
    pub(super) turn_of: Vec<bool>,
    pub(super) tried_pair: Vec<bool>,
    pub(super) slept: Vec<bool>,
    pub(super) vehicles: Vec<bool>,
    pub(super) hulls: Vec<bool>,
    pub(super) rubs: Vec<f32>,
    pub(super) rebounds: Vec<f32>,
    pub(super) ways: Vec<Way>,
    pub(super) manifold_keys: Vec<Option<crate::solver::ManifoldKey>>,
    pub(super) of: Vec<u8>,
    pub(super) ragdoll_cars: Vec<usize>,
    pub(super) ragdoll_near: Vec<usize>,
    pub(super) ragdoll_drawn: Vec<usize>,
    pub(super) ragdoll_near_drawn: Vec<usize>,
    pub(super) ragdoll_touching: Vec<(usize, usize)>,
    pub(super) ragdoll_group: Vec<usize>,
    pub(super) ragdoll_tops: Vec<usize>,
    pub(super) ragdoll_unready: Vec<bool>,
    /// Reusable active-body swept query buffer for incremental `DynamicBvh::query_active_pairs` (#1496).
    pub(super) active_queries: Vec<(usize, Aabb)>,
    /// Reusable O(1) pair deduplication set and cascade query buffer for wake passes (#1496).
    pub(super) seen_pairs: crate::hash::FastSet<(usize, usize)>,
    pub(super) extra_pairs: Vec<(usize, usize)>,
    /// Per-touch substep state parallel to `Bodies::touches`.
    pub(super) sub_touches: Vec<SubTouch>,
    /// Per-body solver island slot (`usize::MAX` if sleeping/unassigned).
    pub(super) island_of: Vec<usize>,
    /// Per-island member body indices (reused across steps).
    pub(super) island_members: Vec<Vec<usize>>,
    /// Per-island touch indices into `Bodies::touches`.
    pub(super) island_touches: Vec<Vec<usize>>,
    /// Per-island joint indices into `Bodies::joints.joints()`.
    pub(super) island_joints: Vec<Vec<usize>>,
    /// Per-island hull-hull separation indices into `Bodies::parted`.
    pub(super) island_parted: Vec<Vec<usize>>,
    /// Per-body substep position & angular deltas for O(1) separation updates and position projection.
    pub(super) body_dp: Vec<V>,
    pub(super) body_dtheta: Vec<V>,
    /// Per-body origin-invariant accumulated position delta across substeps (added once to `pos_start` per step).
    pub(super) pos_start: Vec<V>,
    pub(super) accum_dp: Vec<V>,
    /// Per-body groundedness mask for bottom-up shock-propagation position projection in high mass-ratio stacks.
    pub(super) grounded: Vec<bool>,
    /// Direct slot -> `Bodies::list` index mapping for an island's `SolverBody` slice (eliminates O(N) finds).
    pub(super) island_joint_slots: Vec<usize>,
    /// Per-body list-index -> slot index in `joint_bodies_buf` (`usize::MAX` if not present).
    pub(super) list_to_joint_slot: Vec<usize>,
    /// Precomputed inverse contact weights `[1/w0, 1/w1, 1/w2]` parallel to `ways` (eliminates inner-loop divs, #1496).
    pub(super) inv_weights: Vec<[f32; 3]>,
    /// Precomputed per-body world inverse inertia `R * I_local^-1 * R^T` (computed once per body, not 6x/touch, #1496).
    pub(super) world_inv_i: Vec<[V; 3]>,
    pub(super) world_inv_i_ready: Vec<bool>,
    /// Compact 32-byte L1-resident body velocity/spin/inv_mass buffer for the contact solver (#1496).
    pub(super) solver_vels: Vec<crate::simd::SolverVel>,
    /// Per-body 64-color bitmask for O(T) greedy graph coloring into disjoint 4-wide SIMD contact batches (#1496).
    pub(super) color_used: Vec<u64>,
    pub(super) color_buckets: Vec<Vec<usize>>,
    /// Graph-colored 4-wide SoA static-world contact batches (zero B-body overhead, native `v128`, #1496).
    pub(super) world_batches: Vec<crate::simd::WorldContactBatch4>,
    /// Graph-colored 4-wide SoA body-body contact batches (native `v128`, #1496).
    pub(super) contact_batches: Vec<crate::simd::ContactBatch4>,
    /// Remainder touches (0..3 per color or >64 degree) solved on L1-resident `solver_vels` (#1496).
    pub(super) contact_tail: Vec<usize>,
    /// Precomputed substep normal target velocity per touch (hoisted out of velocity iterations, #1496).
    pub(super) touch_targets: Vec<f32>,
    /// Independent single-body static-world islands batched together for 4-wide SIMD solving (#1496).
    pub(super) simple_world_islands: Vec<usize>,
    pub(super) simple_world_touches: Vec<usize>,
}

struct DisplayLocal {
    low: [i32; 3],
    size: [usize; 3],
    impact: ([i32; 3], i32),
}

struct DisplayPass {
    low: [i32; 3],
    from_y: i32,
    impacts: Vec<([i32; 3], i32)>,
}

/// A wide box that is to be asked what stands in it (`Bodies::far`): its low corner, how many seconds it still
/// waits, and, once it has been asked, what came loose and is being gathered.
struct Far {
    // An evicted or replayed pass can only cut glass. Retain the
    // impacts and the first unprocessed layer if it loses its slot.
    display_only: bool,
    impacts: Vec<([i32; 3], i32)>,
    // Recent impacts withdrawn from shared history while this ordinary
    // scan was already waiting. Keep them across same-box restarts
    // until this scan finishes or leaves the queue.
    inherited: Vec<([i32; 3], i32)>,
    from_y: i32,
    /// Where it was told of, if what is left for it is known to be loose: pushed out, it is asked about again (`ask_later`).
    rest_at: Option<[i32; 3]>,
    low: [i32; 3],
    wait: f32,
    blocks: Option<support::Blocks>,
    next_sector: usize,
    edit_gen: u64,
    repair_sectors: Vec<u16>,
    repair_next: usize,
    repair_rounds: u8,
    found: Option<Found>,
    solved: Option<Solved>,
    /// How many calls in a row it was held back for a support job letting a building's worth go (#1924).
    held: u8,
    /// Decided and let go in the same call: one whose decision went stale before it could let go (#1924).
    at_once: bool,
    /// How many times it was asked again at deciding because what stands had changed since (#1924).
    restarts: u8,
}

impl Far {
    fn new(low: [i32; 3], wait: f32, display_only: bool) -> Self {
        Self {
            display_only,
            impacts: Vec::new(),
            inherited: Vec::new(),
            from_y: low[1],
            rest_at: None,
            low,
            wait,
            blocks: None,
            next_sector: 0,
            edit_gen: 0,
            repair_sectors: Vec::new(),
            repair_next: 0,
            repair_rounds: 0,
            found: None,
            solved: None,
            held: 0,
            at_once: false,
            restarts: 0,
        }
    }
}

/// What of a wide box comes loose, decided in one call and let go in the next (#1924). Nothing has left the world yet.
struct Solved {
    pieces: Vec<support::Loose>,
    dust: Vec<Run>,
    /// Where the boxes above it are asked about next.
    waves: Vec<[i32; 3]>,
    /// The top of the slab, where it was only the lowest of what is loose: those boxes start there.
    over: i32,
    /// What only the box's own faces hold, next to what it lets go.
    hung: Vec<[i32; 3]>,
    /// What stays against that (`support::edge`).
    edge: Vec<[i32; 3]>,
    low: [i32; 3],
    size: [usize; 3],
    /// The box round every cell it found loose.
    reach: ([i32; 3], [i32; 3]),
    edits_gen_at: u64,
}

/// What a wide box said is loose: the blocks, which of them, and the cells of the box round them, gathered a few
/// sectors a step (the sectors still to come are `keys` from `next` on).
struct Found {
    blocks: support::Blocks,
    loose: Vec<bool>,
    /// Where what only the box's own faces hold lies against what is loose.
    hung: Vec<[i32; 3]>,
    /// What stays against that (`support::edge`).
    edge: Vec<[i32; 3]>,
    part: Region,
    keys: Vec<[i32; 3]>,
    next: usize,
    top: i32,
    edits_gen_at: u64,
    /// When which blocks stand was asked: a fill after it is not in `loose` (#1924).
    asked_at: u64,
}

/// A 76.8 m x 25.6 m x 76.8 m coarse skyscraper collapse job (`by = 8` blocks, `96x32x96`).
/// Samples sectors incrementally without allocating 400 `Sector::Bits`, then clears loose slabs in bounded
/// 8 m waves and spawns tumbling facade chunks so 50-60 m x 260 m skyscrapers collapse smoothly to the ground.
const TALL_WIDE: [usize; 3] = [768, 256, 768];
const TALL_BLOCK: usize = 8;

struct TallFar {
    low: [i32; 3],
    wait: f32,
    blocks: Option<support::Blocks>,
    next_col: usize,
    next_sy: usize,
    recheck: bool,
    /// Updated horizontal center from later blasts while this job is mid-scan, applied if `recheck` re-queues it.
    recheck_low: Option<[i32; 3]>,
    /// True for upward progressive-collapse cascade waves so new base blasts never hijack or reset them.
    cascade: bool,
    /// The Cleave that started it, if one did (#254): its kerf parts the blocks either side, only what stands in the
    /// cut piece's own footprint (`x0, z0, x1, z1`, cells) is let go, and the waves go on up while what is loose
    /// reaches the box's top, whatever the city's own plan says stands over it.
    cleave: Option<(CleavePlane, [i32; 4])>,
}

impl Bodies {
    pub fn new() -> Self {
        let fixed = cfg!(test) && std::env::var_os("ORIGIN_HELD").is_some();
        let origin = if fixed { Origin::default() } else { probe_shift(Origin::default()) };
        Bodies {
            ground: Ground::new(),
            origin,
            stepping: false,
            fixed,
            list: Vec::new(),
            next: 1,
            out: Vec::new(),
            draw_moves: Vec::new(),
            touches: Vec::new(),
            parted: Vec::new(),
            owed: 0.0,
            ragdoll_owed: 0.0,
            drawn: drawn::DrawnCars::default(),
            drawn_alone: Vec::new(),
            deck_things: Vec::new(),
            queue_owed: 0.0,
            support_owed: 0.0,
            support_waited: 0,
            hang_queue_owed: 0.0,
            rest_budget: 0,
            last_dt: 0.0,
            last_dropped_dt: 0.0,
            dropped_seconds: 0.0,
            last_pose_dt: 0.0,
            steps: 0,
            tried: 0,
            paired: 0,
            crushes: 0,
            rested: Vec::new(),
            spilt: Vec::new(),
            spilt_sbv: Vec::new(),
            pours: Default::default(),
            since_crush: 1.0,
            fire: crate::fire::Fire::default(),
            water: crate::water::Water::default(),
            far: Vec::new(),
            display_passes: Vec::new(),
            followed: Vec::new(),
            display_locals: std::collections::VecDeque::new(),
            display_overflow: false,
            tall_far: Vec::new(),
            scars: Vec::new(),
            fuses: Vec::new(),
            since_lit: 0.0,
            struck: Vec::new(),
            spawned: 0,
            broadphase: Broadphase::new(),
            broadphase_stale: true,
            broadphase_origin: origin,
            pairs: Vec::new(),
            query_buf: Vec::new(),
            islands: IslandSolver::new(),
            recent_contacts: Map::default(),
            id_to_idx: Map::default(),
            held_buf: Vec::new(),
            ghosts_moved: Vec::new(),
            unsupported_at: None,
            unjudged: 0,
            watch: sleep::Watch::default(),
            sleep_scratch: sleep::SleepScratch::default(),
            step_scratch: StepScratch::default(),
            next_island: 1,
            persist_debris: false,
            joints: crate::joints::JointSet::new(),
            stress_creaks: Vec::new(),
            pancake_events: Vec::new(),
            cable_snaps: Vec::new(),
            cut_boxes: Vec::new(), fitting_check: (0, 0), rooms_built: Default::default(), stems: Vec::new(), crowns: Vec::new(), given_back: Vec::new(),
            cable_live_wires: Vec::new(),
            ragdolls: Vec::new(),
            next_ragdoll: 1,
            ballistics: crate::ballistics::BallisticSim::new(),
            shockwaves: crate::ballistics::ShockwaveQueue::new(),
            beams: crate::beams::BeamSystem::new(),
            last_beam: crate::beams::BeamResult::default(),
            support_jobs: Vec::new(),
            next_crush_tag: 1,
            crush_groups: Vec::new(),
            rain_intensity: 0.0,
            sea_level: None,
            manifold_cache: crate::solver::ManifoldCache::new(),
            solver_step: 0,
            joint_bodies_buf: Vec::new(),
            ballistic_targets_buf: Vec::new(),
            shock_targets_buf: Vec::new(),
            ballistic_events_buf: Vec::new(),
            hangs: Vec::new(),
            orbits: Vec::new(),
            outgoing: Vec::new(),
            cleaves: Vec::new(),
            cleave_clock: 0.0,
            lifting: Vec::new(),
            cleave_boxes: Vec::new(),
            #[cfg(test)]
            cleave_too_big: 0,
            cleave_fine_boxes: 0,
            cleft_cells: 0,
            tier: Tier::Desktop,
            max_bodies: 320,
            max_fires: crate::fire::MOST,
            cutting: None,
            predict_safe_poses: Map::default(),
            regions: crate::sbv::RegionRegistry::new(),
            active_sbv_limit: crate::sbv::DEFAULT_SBV_LIMIT_DESKTOP,
            active_sbv_count: 0,
            sbv_slot_of: Map::default(),
            sbv_elig: Map::default(),
            sbv_elig_head: 0,
            sbv_elig_tail: 0,
            sbv_pending_rest: Vec::new(),
            sbv_pending_wakes: Vec::new(),
            sbv_pending_departures: Vec::new(),
            sbv_descs: Vec::new(),
            sbv_pos_f64: Vec::new(),
            rubble_stamp_pending: Vec::new(),
            sbv_rubble_batched: false,
            rubble_stamp_serial_delta: 0,
            capturing_sbv_rubble: false,
            breakaway_supports: Vec::new(),
            next_breakaway_id: 1,
            domino_crushes: Vec::new(),
            strength: living::Strength::default(),
            #[cfg(test)]
            test_shift: None,
        }
    }

    /// Test-only constructor for tests that explicitly set or assert `origin` itself and therefore opt out of `PROBE_SHIFT` (#350).
    #[cfg(test)]
    pub(crate) fn with_unshifted_origin() -> Self {
        Self::with_origin_shift(0, 0)
    }

    /// Test-only: every origin this counts places from is shifted by `(dx, dz)` cells, whatever `PROBE_SHIFT` says, so
    /// one test can run a scene from several origins at once (#350).
    #[cfg(test)]
    pub(crate) fn with_origin_shift(dx: i32, dz: i32) -> Self {
        let mut b = Self::new();
        b.test_shift = Some((dx, dz));
        b.origin = if b.fixed { Origin::default() } else { Origin { x: dx, z: dz } };
        b
    }

    /// Where an origin this counts from is moved to by a test's shift (`PROBE_SHIFT`, or `with_origin_shift`).
    #[cfg(test)]
    fn shift(&self, o: Origin) -> Origin {
        match self.test_shift {
            Some((dx, dz)) => Origin { x: o.x.wrapping_add(dx), z: o.z.wrapping_add(dz) },
            None => probe_shift(o),
        }
    }

    #[cfg(not(test))]
    #[inline]
    fn shift(&self, o: Origin) -> Origin {
        o
    }

    /// Sets the explicit device tier, sector cache budget, loose body cap, and static fire cap (#255).
    pub fn set_budget(&mut self, tier: Tier, keeps: usize, max_bodies: usize, max_fires: usize) {
        self.ground.set_keep_limit(keeps);
        self.tier = tier;
        let is_phone = tier == Tier::Phone;
        self.ground.set_mutation_log_cap(if is_phone { PHONE_MUTATION_LOG_CAP } else { MUTATION_LOG_CAP });
        for job in &mut self.support_jobs {
            job.set_phone(is_phone);
        }
        if tier != Tier::Desktop {
            // A desktop's kept region (`bodies_keep_settle_region`) is let go by any other budget.
            crate::support::keep_settle_region(false);
        }
        if is_phone {
            crate::support::trim_phone_scratch();
        }
        self.max_bodies = if max_bodies > 0 {
            max_bodies
        } else {
            match tier {
                Tier::Phone => 48,
                Tier::Tablet => 240,
                Tier::Desktop => 320,
            }
        };
        self.max_fires = if max_fires > 0 {
            max_fires
        } else {
            match tier {
                Tier::Phone => 1_200,
                Tier::Tablet => 12_000,
                Tier::Desktop => crate::fire::MOST,
            }
        };
        self.active_sbv_limit = match tier {
            Tier::Phone => crate::sbv::DEFAULT_SBV_LIMIT_PHONE,
            Tier::Tablet => crate::sbv::DEFAULT_SBV_LIMIT_TABLET,
            Tier::Desktop => crate::sbv::DEFAULT_SBV_LIMIT_DESKTOP,
        };
        self.enforce_sbv_budget(0);
    }

    /// Sets the active Dynamic SBV cap (clamped to `1..=256`) and returns the applied limit (#1777).
    pub fn set_sbv_budget(&mut self, max_active: usize) -> usize {
        self.active_sbv_limit = max_active.clamp(1, 256);
        self.enforce_sbv_budget(0);
        self.active_sbv_limit
    }

    /// Strict `O(1)` count of currently active Dynamic SBV rigid bodies in `self.list` (#1777).
    #[inline]
    pub fn active_sbv_count(&self) -> usize {
        self.active_sbv_count
    }

    /// Strict `O(1)` push of an eligible unjointed SBV `id` onto the tail of `self.sbv_elig` (#1777).
    #[inline]
    fn sbv_elig_push_back(&mut self, id: u32) {
        if id == 0 || self.sbv_elig.contains_key(&id) {
            return;
        }
        let prev = self.sbv_elig_tail;
        if prev != 0 {
            if let Some(tail) = self.sbv_elig.get_mut(&prev) {
                tail.next = id;
            }
        } else {
            self.sbv_elig_head = id;
        }
        self.sbv_elig.insert(id, SbvEligNode { prev, next: 0 });
        self.sbv_elig_tail = id;
    }

    /// Strict `O(1)` unlink of `id` from `self.sbv_elig` (#1777).
    #[inline]
    fn sbv_elig_remove(&mut self, id: u32) {
        let Some(node) = self.sbv_elig.remove(&id) else {
            return;
        };
        if node.prev != 0 {
            if let Some(p) = self.sbv_elig.get_mut(&node.prev) {
                p.next = node.next;
            }
        } else {
            self.sbv_elig_head = node.next;
        }
        if node.next != 0 {
            if let Some(n) = self.sbv_elig.get_mut(&node.next) {
                n.prev = node.prev;
            }
        } else {
            self.sbv_elig_tail = node.prev;
        }
    }

    /// Pushes an active Dynamic SBV body into `self.list` and updates `O(1)` SBV accounting (#1777).
    #[inline]
    pub(crate) fn push_sbv_body(&mut self, body: Body) {
        let id = body.id;
        let idx = self.list.len();
        self.list.push(body);
        self.active_sbv_count += 1;
        self.sbv_slot_of.insert(id, idx);
        if !self.joints.body_has_active_joint(id) {
            self.sbv_elig_push_back(id);
        }
        self.broadphase_stale = true;
    }

    /// Updates `O(1)` SBV accounting after a body was removed from `self.list` at `idx` (#1777).
    #[inline]
    pub(crate) fn on_body_removed_sbv(&mut self, removed: &Body, idx: usize, in_order: bool) {
        if removed.is_sbv_tracked() {
            self.active_sbv_count = self.active_sbv_count.saturating_sub(1);
            self.sbv_slot_of.remove(&removed.id);
            self.sbv_elig_remove(removed.id);
        }
        if self.active_sbv_count == 0 {
            return;
        }
        if in_order {
            for (k, b) in self.list.iter().enumerate().skip(idx) {
                if b.is_sbv_tracked() {
                    self.sbv_slot_of.insert(b.id, k);
                }
            }
        } else if let Some(swapped) = self.list.get(idx) {
            if swapped.is_sbv_tracked() {
                self.sbv_slot_of.insert(swapped.id, idx);
            }
        }
    }

    /// Applies incremental `0 -> 1` and `1 -> 0` joint-state transitions to `self.sbv_elig` in `O(1)`
    /// per transition (zero work when no joint changed) (#1777).
    #[inline]
    pub(crate) fn sync_sbv_joint_eligibility(&mut self) {
        let changes = self.joints.take_joint_state_changes();
        for id in changes {
            if !self.sbv_slot_of.contains_key(&id) {
                continue;
            }
            if self.joints.body_has_active_joint(id) {
                self.sbv_elig_remove(id);
            } else {
                self.sbv_elig_push_back(id);
            }
        }
    }

    /// Strict `O(1)` eviction of one eligible (non-living, unjointed, not in `spare_ids`) active Dynamic SBV.
    /// When `defer_rest` is true (during `detach_region`), skips synchronous `rest()` voxel resampling
    /// and sleeper-list scans, queueing them for `flush_pending_sbv_work()` on the next tick (#1777).
    pub(crate) fn evict_one_sbv_fast(&mut self, defer_rest: bool, spare_ids: &[u32]) -> bool {
        self.sync_sbv_joint_eligibility();
        let mut cur = self.sbv_elig_head;
        let mut victim_id = 0u32;
        while cur != 0 {
            if !spare_ids.contains(&cur) {
                victim_id = cur;
                break;
            }
            cur = self.sbv_elig.get(&cur).map_or(0, |n| n.next);
        }
        if victim_id == 0 {
            return false;
        }
        let Some(&idx) = self.sbv_slot_of.get(&victim_id) else {
            self.sbv_elig_remove(victim_id);
            return false;
        };
        if defer_rest {
            let mut removed = self.list.swap_remove(idx);
            if removed.bvh_proxy != crate::broadphase::NO_PROXY {
                self.broadphase.bvh.destroy_proxy(removed.bvh_proxy);
                removed.bvh_proxy = crate::broadphase::NO_PROXY;
                if let Some(swapped) = self.list.get(idx) {
                    if swapped.bvh_proxy != crate::broadphase::NO_PROXY {
                        self.broadphase.bvh.update_user_index(swapped.bvh_proxy, idx);
                    }
                }
            } else {
                self.broadphase_stale = true;
            }
            self.on_body_removed_sbv(&removed, idx, false);
            if removed.sbv_region_handle != 0 {
                self.regions.mark_settled(crate::sbv::RegionHandle(removed.sbv_region_handle));
            }
            if removed.asleep || removed.island_id != 0 {
                self.sbv_pending_departures.push((removed.id, removed.island_id));
            }
            if removed.asleep || removed.hold.is_on_ground() {
                self.sbv_pending_rest.push(removed);
            } else {
                self.fire.remove_body(removed.id);
                let words = self.origin.placed(&removed);
                self.record(GONE, &words);
            }
            true
        } else {
            let body = self.take_out(idx, false);
            if body.asleep || body.hold.is_on_ground() {
                self.rest(body);
            } else {
                self.detach_removed_body(body.id);
                let words = self.origin.placed(&body);
                self.record(GONE, &words);
            }
            self.broadphase_stale = true;
            true
        }
    }

    /// Flushes evicted resting SBVs deferred out of `detach_region` into `rest()` so their rubble is
    /// captured before draining or stepping (#1777).
    pub(crate) fn flush_pending_sbv_rest(&mut self) {
        if self.sbv_pending_rest.is_empty() {
            return;
        }
        let pending = std::mem::take(&mut self.sbv_pending_rest);
        for body in pending {
            self.rest(body);
        }
    }

    /// Flushes all deferred work queued by strict `O(1)` `detach_region` calls (waking sleepers in
    /// cleared static boxes, waking dependents of evicted sleeping SBVs, resting deferred evicted
    /// SBVs, and enforcing `active_sbv_limit` if previously-jointed SBVs became unjointed) (#1777).
    pub(crate) fn flush_pending_sbv_work(&mut self) {
        self.sync_sbv_joint_eligibility();
        if self.active_sbv_count > self.active_sbv_limit {
            self.enforce_sbv_budget(0);
        }
        if !self.sbv_pending_wakes.is_empty() {
            let wakes = std::mem::take(&mut self.sbv_pending_wakes);
            let mut need_joint_check = false;
            for (lo, hi) in wakes {
                self.wake_in_cells(lo, hi, 2);
                self.stir(lo, hi);
                self.was_cut(lo, hi);
                need_joint_check = true;
            }
            if need_joint_check && self.joints.active_count() > 0 {
                self.invalidate_joint_world_anchors();
            }
        }
        if !self.sbv_pending_departures.is_empty() {
            let deps = std::mem::take(&mut self.sbv_pending_departures);
            for (dep_id, dep_island) in deps {
                for b in &mut self.list {
                    if !b.asleep || b.ghostly() {
                        continue;
                    }
                    let same_island = dep_island != 0 && b.island_id == dep_island;
                    if same_island || b.hold.is_against(dep_id) {
                        b.rouse();
                        b.island_id = 0;
                    }
                }
            }
        }
        self.flush_pending_sbv_rest();
    }

    /// Precomputes compact clearing `BoxRun`s (`kind: 0`) for a region's occupied cells once at
    /// registration time so `detach_region` transfers static `Ground` ownership in `O(1)` (#1777).
    fn build_region_clear_boxes(
        cells: &[Kind],
        size: [usize; 3],
        low: [i32; 3],
        hi: [i32; 3],
    ) -> Vec<BoxRun> {
        let total = cells.len();
        if cells.iter().all(|&k| k != 0) {
            return vec![BoxRun {
                x0: low[0],
                x1: hi[0],
                y0: low[1],
                y1: hi[1],
                z0: low[2],
                z1: hi[2],
                kind: 0,
            }];
        }
        let mut boxes = Vec::new();
        let (sx, sy, sz) = (size[0], size[1], size[2]);
        debug_assert_eq!(total, sx * sy * sz);
        for ly in 0..sy {
            let wy = low[1] + ly as i32;
            for lz in 0..sz {
                let wz = low[2] + lz as i32;
                let row = sx * (lz + sz * ly);
                let mut open_x0: Option<i32> = None;
                for lx in 0..sx {
                    let solid = cells[row + lx] != 0;
                    let wx = low[0] + lx as i32;
                    match (open_x0, solid) {
                        (None, true) => open_x0 = Some(wx),
                        (Some(x0), false) => {
                            boxes.push(BoxRun { x0, x1: wx, y0: wy, y1: wy + 1, z0: wz, z1: wz + 1, kind: 0 });
                            open_x0 = None;
                        }
                        _ => {}
                    }
                }
                if let Some(x0) = open_x0 {
                    boxes.push(BoxRun { x0, x1: hi[0], y0: wy, y1: wy + 1, z0: wz, z1: wz + 1, kind: 0 });
                }
            }
        }
        boxes
    }

    /// Registers a pre-grouped brick region for strict `O(1)` detach into a Dynamic SBV (#1777).
    /// Mass properties, center of mass, inertia tensor, contact points, and static-clear boxes are
    /// computed once here. Rejects invalid or `i32`-overflowing world bounds.
    pub fn register_region(
        &mut self,
        cells: Vec<Kind>,
        size: [usize; 3],
        low: [i32; 3],
        pool_root: u32,
        lod: u8,
    ) -> Option<crate::sbv::RegionHandle> {
        let total = size[0].checked_mul(size[1])?.checked_mul(size[2])?;
        if total == 0 || cells.len() != total || !cells.iter().any(|&k| k != 0) {
            return None;
        }
        let mut hi = [0i32; 3];
        for a in 0..3 {
            let span = i32::try_from(size[a]).ok()?;
            hi[a] = low[a].checked_add(span)?;
        }
        let clear_boxes = Self::build_region_clear_boxes(&cells, size, low, hi);
        let mut clear_edit_words: Vec<u32> = Vec::with_capacity(8 + clear_boxes.len() * 7);
        if !clear_boxes.is_empty() {
            clear_edit_words.push(EDIT_BOXES);
            clear_edit_words.push((6 + clear_boxes.len() * 7) as u32);
            clear_edit_words.extend(low.iter().chain(hi.iter()).map(|&v| v as u32));
            for b in &clear_boxes {
                clear_edit_words.extend_from_slice(&[
                    b.x0 as u32,
                    b.x1 as u32,
                    b.y0 as u32,
                    b.y1 as u32,
                    b.z0 as u32,
                    b.z1 as u32,
                    b.kind as u32,
                ]);
            }
        }
        let template = Body::new(0, cells, size, low);
        self.regions.register(template, pool_root, lod, clear_boxes, clear_edit_words, (low, hi))
    }

    /// Queues an attached [`crate::sbv::RegionHandle`] for `O(1)` detach on the next `advance()` tick (#1777).
    pub fn queue_region_detach(&mut self, handle: crate::sbv::RegionHandle, vel: V, spin: V) -> bool {
        self.regions.queue_detach(handle, vel, spin)
    }

    /// Strict `O(1)` detach of a pre-grouped [`crate::sbv::RegionHandle`] into an active Dynamic SBV (#1777).
    /// Reserves active-SBV capacity before consuming the handle, transfers static `Ground` ownership
    /// via precomputed clearing boxes/words, and performs zero body/joint/brick scans and zero face meshing.
    pub fn detach_region(&mut self, handle: crate::sbv::RegionHandle, vel: V, spin: V) -> Option<u32> {
        if !vel.iter().all(|v| v.is_finite()) || !spin.iter().all(|v| v.is_finite()) {
            return None;
        }
        if !self.regions.can_detach(handle) {
            return None;
        }
        // Reserve capacity BEFORE consuming `handle`: if all active SBVs are jointed and no
        // eligible victim exists, reject cleanly without consuming the handle (#1777).
        if self.active_sbv_count >= self.active_sbv_limit && !self.evict_one_sbv_fast(true, &[]) {
            return None;
        }
        let id = self.next;
        let payload = self.regions.take_for_detach(handle, id)?;
        self.next = self.next.wrapping_add(1).max(1);
        // Transfer static world ownership immediately using pre-encoded wire words so `world_solid` clears on detach.
        if !payload.clear_boxes.is_empty() {
            let (lo, hi) = payload.clear_bounds;
            self.out.extend_from_slice(&payload.clear_edit_words);
            self.ground.push(Edit::Boxes(payload.clear_boxes), true, None);
            self.sbv_pending_wakes.push((lo, hi));
        }
        let mut body = payload.body.seat(self.origin);
        body.vel = vel;
        body.spin = spin;
        body.sbv_region_handle = handle.raw();
        body.sbv_pool_root = payload.pool_root;
        body.sbv_lod = payload.lod;
        body.sbv_dynamic = true;
        let fallback_born = if body.sbv_pool_root == 0 {
            Some((body.count, body.size, body.com, body.born, support::faces_of(&body.cells, body.size)))
        } else {
            None
        };
        self.push_sbv_body(body);
        if let Some((count, size, com, born, faces)) = fallback_born {
            self.emit_born(id, count, size, com, born, faces);
        }
        Some(id)
    }

    /// Enforces `self.active_sbv_limit` (reserving `reserve_slots` free slots) by retiring or
    /// re-stamping the oldest eligible non-living unjointed Dynamic SBVs in deterministic FIFO order (#1777).
    pub(crate) fn enforce_sbv_budget(&mut self, reserve_slots: usize) {
        self.sync_sbv_joint_eligibility();
        let target = self.active_sbv_limit.saturating_sub(reserve_slots);
        while self.active_sbv_count > target {
            if !self.evict_one_sbv_fast(false, &[]) {
                break;
            }
        }
    }

    /// Synchronizes `self.sbv_descs` and `self.sbv_pos_f64` with all active Dynamic SBVs using the single
    /// `is_sbv_tracked()` rule, sorted deterministically by `body_id`, with 4A-compatible COM-relative
    /// `local_origin`, sub-voxel-exact world positions in metres, and unit quaternions (#1777, #1778).
    pub fn sync_dynamic_sbvs(&mut self) -> &[crate::sbv::DynamicSbvDesc] {
        self.sbv_descs.clear();
        self.sbv_pos_f64.clear();
        let origin = self.origin;
        let alpha = (self.owed / STEP).clamp(0.0, 1.0);
        let mut entries: Vec<(crate::sbv::DynamicSbvDesc, [f64; 3])> = Vec::with_capacity(self.active_sbv_count);
        for b in &self.list {
            if !b.is_sbv_tracked() {
                continue;
            }
            // Paged debris uses these descriptors instead of the MOVES mesh.
            let (pos, rot) = b.draw_pose(alpha);
            let world_cells = origin.world(pos);
            let scale_m = crate::sbv::L0_VOXEL_SCALE_M * (1u32 << (b.sbv_lod & 0x0f).min(6)) as f32;
            let cell_scale = (1u32 << (b.sbv_lod & 0x0f).min(6)) as f32;
            let mut flags = crate::sbv::SBV_FLAG_ACTIVE | crate::sbv::SBV_FLAG_CAST_SHADOW;
            if b.asleep {
                flags |= crate::sbv::SBV_FLAG_SLEEPING;
            }
            if b.sbv_region_handle != 0 {
                flags |= crate::sbv::SBV_FLAG_REGION_DETACHED;
            }
            let has_glass = b.cells.iter().any(|&k| k != 0 && material(k) == GLASS);
            if has_glass {
                flags |= crate::sbv::SBV_FLAG_TRANSLUCENT;
            }
            let q = crate::ragdoll::q_norm(rot);
            // Phase 4A's WGSL shaders evaluate `world = pos + rot * (local_origin + v) * scale`.
            // Express `local_origin` as signed COM-relative voxels `[-round(com)]` and fold the
            // sub-voxel remainder `delta = com + local_origin` into `pos` so every voxel aligns to 0.0 mm.
            let lo = [
                (-b.com[0]).round() as i32,
                (-b.com[1]).round() as i32,
                (-b.com[2]).round() as i32,
            ];
            let delta_local = [
                (b.com[0] + lo[0] as f32) * cell_scale,
                (b.com[1] + lo[1] as f32) * cell_scale,
                (b.com[2] + lo[2] as f32) * cell_scale,
            ];
            let delta_world = turn(q, delta_local);
            let pos_m = [
                (world_cells[0] - f64::from(delta_world[0])) * 0.1_f64,
                (world_cells[1] - f64::from(delta_world[1])) * 0.1_f64,
                (world_cells[2] - f64::from(delta_world[2])) * 0.1_f64,
            ];
            // Preserve exact `sbv_pool_root` (`0` when no paged brick directory exists yet, e.g.
            // after dynamic carving or `BrickGraph` release) so 4A never renders an irregular body as a
            // solid filled bounding box and `physics-bridge.ts` keeps the accurate piece mesh active (#1778).
            let pool_root = b.sbv_pool_root;
            entries.push((
                crate::sbv::DynamicSbvDesc {
                    body_id: b.id,
                    region_handle: b.sbv_region_handle,
                    pool_root,
                    flags_lod: crate::sbv::pack_flags_lod(u32::from(b.sbv_lod), flags),
                    pos_x: pos_m[0] as f32,
                    pos_y: pos_m[1] as f32,
                    pos_z: pos_m[2] as f32,
                    voxel_scale: scale_m,
                    quat_x: q[0],
                    quat_y: q[1],
                    quat_z: q[2],
                    quat_w: q[3],
                    local_origin_x: lo[0],
                    local_origin_y: lo[1],
                    local_origin_z: lo[2],
                    extents_packed: crate::sbv::pack_extents([
                        b.size[0] as u32,
                        b.size[1] as u32,
                        b.size[2] as u32,
                    ]),
                },
                pos_m,
            ));
        }
        entries.sort_unstable_by_key(|(d, _)| d.body_id);
        for (desc, pos_m) in entries {
            self.sbv_descs.push(desc);
            self.sbv_pos_f64.extend_from_slice(&pos_m);
        }
        &self.sbv_descs
    }

    /// Reconciles pending settled rubble runs against current authoritative `ground` so cells
    /// cleared or overwritten by subsequent `world_edit`/`bodies_blast` edits are never resurrected (#1777).
    pub(crate) fn reconcile_rubble_runs(ground: &mut Ground, runs: &[Run]) -> Vec<Run> {
        if runs.is_empty() {
            return Vec::new();
        }
        let mut sorted: Vec<Run> = runs.iter().copied().filter(|r| r.x1 > r.x0 && r.kind != 0).collect();
        if sorted.len() > 1 {
            sorted.sort_unstable_by_key(|r| (r.y, r.z, r.x0));
        }
        let mut out: Vec<Run> = Vec::with_capacity(sorted.len());
        let mut last_cell: Option<[i32; 3]> = None;
        for r in sorted {
            let mut open: Option<Run> = None;
            for x in r.x0..r.x1 {
                let pos = [x, r.y, r.z];
                if last_cell == Some(pos) {
                    continue;
                }
                let live = ground.kind_unpredicted_no_alloc(x, r.y, r.z);
                if live != 0 && live == r.kind {
                    last_cell = Some(pos);
                    match &mut open {
                        Some(cur) if cur.x1 == x && cur.kind == live => cur.x1 = x + 1,
                        _ => {
                            if let Some(cur) = open.take() {
                                out.push(cur);
                            }
                            open = Some(Run { x0: x, x1: x + 1, y: r.y, z: r.z, kind: live });
                        }
                    }
                } else if let Some(cur) = open.take() {
                    out.push(cur);
                }
            }
            if let Some(cur) = open {
                out.push(cur);
            }
        }
        out
    }

    /// Splits `runs` into `(batch, remaining)` such that `batch` touches at most `max_sectors`
    /// unique 64³ L0 sectors (`BMD2` caps each transaction at 256 sectors, #1777).
    pub(crate) fn partition_runs_by_sector_limit(runs: Vec<Run>, max_sectors: usize) -> (Vec<Run>, Vec<Run>) {
        if runs.is_empty() {
            return (Vec::new(), Vec::new());
        }
        let mut sectors: crate::hash::FastSet<[i32; 3]> = crate::hash::FastSet::default();
        let mut batch = Vec::with_capacity(runs.len());
        let mut remaining = Vec::new();
        for r in runs {
            if r.x1 <= r.x0 || r.kind == 0 {
                continue;
            }
            let sy = r.y >> 6;
            let sz = r.z >> 6;
            let sx0 = r.x0 >> 6;
            let sx1 = (r.x1 - 1) >> 6;
            let mut new_needed = 0usize;
            for sx in sx0..=sx1 {
                if !sectors.contains(&[sx, sy, sz]) {
                    new_needed += 1;
                }
            }
            if sectors.len() + new_needed <= max_sectors {
                for sx in sx0..=sx1 {
                    sectors.insert([sx, sy, sz]);
                }
                batch.push(r);
            } else {
                remaining.push(r);
            }
        }
        (batch, remaining)
    }

    /// Encodes `runs` into wire `Edit::Runs` format (`[1, n, x0, x1, y, z, kind, ...]`).
    pub(crate) fn encode_runs_words(runs: &[Run]) -> Vec<i32> {
        if runs.is_empty() {
            return Vec::new();
        }
        let mut words = Vec::with_capacity(2 + runs.len() * 5);
        words.push(1);
        words.push(runs.len() as i32);
        for &r in runs {
            words.extend_from_slice(&[r.x0, r.x1, r.y, r.z, i32::from(r.kind)]);
        }
        words
    }

    /// Centralized delivery for settled rubble runs from `rest()`, `pour()`, and `lay_spilt()` (#1778).
    /// When `is_sbv && self.sbv_rubble_batched`, updates local `Ground` directly, records the owned-edit
    /// serial delta (keeping page `heard` in exact lockstep with `Ground::edits`), and routes the runs
    /// exclusively through `rubble_stamp_pending` -> `paged_stamp_rubble` without duplicate `EDIT` records.
    pub(super) fn deliver_settled_runs(&mut self, runs: Vec<Run>, is_sbv: bool) {
        if runs.is_empty() {
            return;
        }
        self.laid(&runs);
        if is_sbv {
            self.rubble_stamp_pending.extend(runs.iter().copied());
        }
        if is_sbv && self.sbv_rubble_batched {
            let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
            for r in &runs {
                lo = [lo[0].min(r.x0), lo[1].min(r.y), lo[2].min(r.z)];
                hi = [hi[0].max(r.x1), hi[1].max(r.y + 1), hi[2].max(r.z + 1)];
            }
            self.ground.push(Edit::Runs(runs), true, None);
            self.rubble_stamp_serial_delta = self.rubble_stamp_serial_delta.saturating_add(1);
            // Emit a 0-payload serial bump in exact stream order so interleaved ordinary edits keep
            // exact retirement serials (`heard`) on the page (#1778).
            self.record(EDIT_SKIP, &[]);
            self.wake_in_cells(lo, hi, 2);
            self.invalidate_joint_world_anchors();
        } else {
            self.change(runs);
        }
    }

    /// Returns and clears the count of owned `Ground` edits absorbed into batched SBV rubble since the last query (#1778).
    pub fn take_rubble_stamp_serials(&mut self) -> u32 {
        std::mem::take(&mut self.rubble_stamp_serial_delta)
    }

    /// Drains and reconciles pending batched settled rubble `Run`s produced when Dynamic SBVs came to rest (#1777).
    pub fn drain_rubble_stamp_runs(&mut self) -> Vec<Run> {
        self.flush_pending_sbv_rest();
        let raw = std::mem::take(&mut self.rubble_stamp_pending);
        Self::reconcile_rubble_runs(&mut self.ground, &raw)
    }

    /// Drains pending settled rubble `Run`s and encodes them in the wire `Edit::Runs` format (`[1, n, ...]`).
    pub fn encode_rubble_stamp_words(&mut self) -> Vec<i32> {
        let runs = self.drain_rubble_stamp_runs();
        Self::encode_runs_words(&runs)
    }

    /// Atomically batch-stamps pending settled Dynamic SBV rubble back into `store` (updating
    /// `world_rev` and `acked_intent_id`) and confirms the resulting BMD2 delta into `self.ground`
    /// so static collision immediately sees the settled rubble (#1777).
    ///
    /// Preserves all pending runs on error, reconciles against subsequent authoritative edits so
    /// destroyed cells are never resurrected, and respects the 256-sector BMD2 transaction limit.
    pub fn stamp_settled_rubble_into_paged(
        &mut self,
        store: &mut crate::paged::Store,
        intent: u32,
        scratch: &mut Scratch,
        packet: &mut Vec<u32>,
    ) -> Result<usize, crate::paged::Error> {
        self.flush_pending_sbv_rest();
        let reconciled = Self::reconcile_rubble_runs(&mut self.ground, &self.rubble_stamp_pending);
        let (batch, remaining) = Self::partition_runs_by_sector_limit(reconciled, 256);
        let cells = store.stamp_rubble_batch(intent, &batch, scratch, packet)?;
        if !packet.is_empty() {
            self.ground.confirm(packet, &store.damage)?;
        }
        self.rubble_stamp_pending = remaining;
        Ok(cells)
    }

    /// Evaluates deterministic brick-level 6-face connectivity and coarse load-bearing stress over
    /// `brick_dims` (`4³` bricks) starting at `low_cell` in `self.ground` (#1777).
    pub fn evaluate_brick_structure(
        &mut self,
        low_cell: [i32; 3],
        brick_dims: [usize; 3],
        ground_bottom: bool,
    ) -> support::BrickStructuralResult {
        let graph = support::BrickGraph::from_ground(&mut self.ground, low_cell, brick_dims, ground_bottom);
        graph.evaluate()
    }

    /// Evaluates brick-level 6-face connectivity + stress propagation over `brick_dims` starting at
    /// `low_cell`, clears each detached cluster from `self.ground`, and releases it into an active
    /// Dynamic SBV rigid body (obeying `active_sbv_limit`, falling back to `DUST` only if every
    /// active SBV slot is locked by joints). Returns `(detached_cluster_count, spawned_body_ids)` (#1777).
    pub fn release_brick_structure(
        &mut self,
        low_cell: [i32; 3],
        brick_dims: [usize; 3],
        ground_bottom: bool,
    ) -> (usize, Vec<u32>) {
        let res = self.evaluate_brick_structure(low_cell, brick_dims, ground_bottom);
        if res.detached.is_empty() {
            return (0, Vec::new());
        }
        let mut clear_runs: Vec<Run> = Vec::new();
        let mut pending_clusters: Vec<(Vec<Kind>, [usize; 3], [i32; 3], usize)> = Vec::new();
        let mut spawned: Vec<u32> = Vec::new();
        let detached_count = res.detached.len();

        for cluster in &res.detached {
            let sx = (cluster.high_cell[0] - cluster.low_cell[0]) as usize;
            let sy = (cluster.high_cell[1] - cluster.low_cell[1]) as usize;
            let sz = (cluster.high_cell[2] - cluster.low_cell[2]) as usize;
            let Some(total) = sx.checked_mul(sy).and_then(|v| v.checked_mul(sz)) else {
                continue;
            };
            if total == 0 || total > 262_144 {
                continue;
            }
            let mut cells = vec![0 as Kind; total];
            let mut any_solid = false;
            for &(origin, occ) in &cluster.bricks {
                let mut bits = occ;
                while bits != 0 {
                    let bit = bits.trailing_zeros() as usize;
                    bits &= bits - 1;
                    let lx = bit & 3;
                    let lz = (bit >> 2) & 3;
                    let ly = (bit >> 4) & 3;
                    let wx = origin[0] + lx as i32;
                    let wy = origin[1] + ly as i32;
                    let wz = origin[2] + lz as i32;
                    let k = self.ground.kind_no_alloc(wx, wy, wz);
                    if k != 0 {
                        let gx = (wx - cluster.low_cell[0]) as usize;
                        let gy = (wy - cluster.low_cell[1]) as usize;
                        let gz = (wz - cluster.low_cell[2]) as usize;
                        cells[gx + sx * (gz + sz * gy)] = k;
                        any_solid = true;
                        clear_runs.push(Run { x0: wx, x1: wx + 1, y: wy, z: wz, kind: 0 });
                    }
                }
            }
            if any_solid {
                pending_clusters.push((cells, [sx, sy, sz], cluster.low_cell, cluster.cell_count));
            }
        }

        if !clear_runs.is_empty() {
            self.change(clear_runs);
        }

        for (cells, size, low, cell_count) in pending_clusters {
            if self.active_sbv_count >= self.active_sbv_limit && !self.evict_one_sbv_fast(false, &spawned) {
                let mid = [
                    low[0] as f32 + size[0] as f32 * 0.5,
                    low[1] as f32 + size[1] as f32 * 0.5,
                    low[2] as f32 + size[2] as f32 * 0.5,
                ];
                let p = self.origin.words(self.origin.heard(mid));
                let sample_k = cells.iter().copied().find(|&k| k != 0).unwrap_or(0);
                self.record(DUST, &[p[0], p[1], p[2], sample_k as u32, cell_count as u32]);
                continue;
            }
            let id = self.next;
            self.next = self.next.wrapping_add(1).max(1);
            let mut body = Body::new(id, cells, size, low).seat(self.origin);
            body.sbv_dynamic = true;
            body.sbv_lod = 0;
            let (count, bsize, com, born) = (body.count, body.size, body.com, body.born);
            let faces = support::faces_of(&body.cells, body.size);
            self.push_sbv_body(body);
            // BrickGraph clusters start with `sbv_pool_root == 0`, so emit a standard `BORN` record
            // for `pieces.ts` fallback rendering until a GPU paged brick directory is bound (#1778).
            self.emit_born(id, count, bsize, com, born, faces);
            spawned.push(id);
        }
        (detached_count, spawned)
    }

    /// Approximate heap footprint of live/sleeping bodies in `self.list` (#541).
    pub fn list_heap_bytes(&self) -> usize {
        let base = self.list.capacity() * std::mem::size_of::<Body>();
        let inner: usize = self
            .list
            .iter()
            .map(|b| {
                b.cells.capacity() * std::mem::size_of::<Kind>()
                    + b.points.capacity() * std::mem::size_of::<V>()
            })
            .sum();
        base + inner
    }

    /// Approximate heap footprint of solver queues, output buffers, and deferred collapse jobs (#541).
    pub fn queues_heap_bytes(&self) -> usize {
        let support_jobs: usize = self.support_jobs.capacity() * std::mem::size_of::<crate::support::SupportJob>()
            + self.display_locals.capacity() * std::mem::size_of::<DisplayLocal>()
            + self.support_jobs.iter().map(|j| j.heap_bytes()).sum::<usize>();
        let far: usize = self.far.capacity() * std::mem::size_of::<Far>()
            + self.display_passes.capacity() * std::mem::size_of::<DisplayPass>()
            + self.followed.iter().map(adrift::Followed::heap_bytes).sum::<usize>()
            + self.display_passes.iter().map(|p| p.impacts.capacity() * std::mem::size_of::<([i32; 3], i32)>()).sum::<usize>()
            + self
                .far
                .iter()
                .map(|f| {
                    let gathering = f.blocks.as_ref().map_or(0, |b| {
                        b.region.cells.capacity() * std::mem::size_of::<Kind>() + b.count.capacity()
                    }) + f.repair_sectors.capacity() * std::mem::size_of::<u16>();
                    let found = f.found.as_ref().map_or(0, |fd| {
                        fd.blocks.region.cells.capacity() * std::mem::size_of::<Kind>()
                            + fd.blocks.count.capacity()
                            + fd.loose.capacity()
                            + fd.part.cells.capacity() * std::mem::size_of::<Kind>()
                            + fd.keys.capacity() * 12
                    });
                    let solved = f.solved.as_ref().map_or(0, |sv| {
                        sv.pieces.capacity() * std::mem::size_of::<support::Loose>()
                            + sv.pieces.iter().map(|p| p.runs.capacity() * std::mem::size_of::<Run>()).sum::<usize>()
                            + sv.dust.capacity() * std::mem::size_of::<Run>()
                            + sv.waves.capacity() * 12
                    });
                    gathering + found + solved + (f.impacts.capacity() + f.inherited.capacity()) * std::mem::size_of::<([i32; 3], i32)>()
                })
                .sum::<usize>();
        let tall_far: usize = self.tall_far.capacity() * std::mem::size_of::<TallFar>()
            + self
                .tall_far
                .iter()
                .filter_map(|t| t.blocks.as_ref())
                .map(|b| b.region.cells.capacity() * std::mem::size_of::<Kind>() + b.count.capacity())
                .sum::<usize>();
        support_jobs
            + far
            + tall_far
            + self.out.capacity() * 4
            + self.touches.capacity() * std::mem::size_of::<Touch>()
            + self.pours.iter().map(Pour::bytes).sum::<usize>()
            + self.spilt.capacity() * std::mem::size_of::<([i32; 3], Kind)>()
            + self.rested.capacity() * 4
            + self.scars.capacity() * 16
            + self.fuses.capacity() * 20
            + self.pairs.capacity() * 16
            + self.query_buf.capacity() * std::mem::size_of::<usize>()
    }

    /// Approximate heap footprint of auxiliary solver subsystems (fire, water, contacts, ragdolls, ballistics, #541).
    pub fn subsystems_heap_bytes(&self) -> usize {
        let fire = self.fire.alight.capacity() * 24
            + self.fire.dynamic.capacity() * std::mem::size_of::<crate::fire::BodyFire>()
            + self.fire.dynamic.iter().map(|bf| bf.cells.capacity() * 32).sum::<usize>()
            + self.fire.dynamic_flames.capacity() * 12
            + self.fire.settled.capacity() * 12
            + self.fire.laying.capacity() * 12;
        let contacts = self.recent_contacts.capacity() * 16
            + self.id_to_idx.capacity() * 16
            + self.manifold_cache.len() * 64;
        let ragdolls = self.ragdolls.capacity() * std::mem::size_of::<ActiveRagdoll>();
        let ballistics = self.ballistics.projectiles.capacity() * std::mem::size_of::<crate::ballistics::Projectile>()
            + self.ballistics.events.capacity() * std::mem::size_of::<crate::ballistics::BallisticEvent>();
        fire + contacts + ragdolls + ballistics
    }

    /// Returns incremental `DynamicBvh` performance counters (`proxy_moves`, `leaf_reinsertions`, `active_queries`).
    #[inline]
    pub fn bvh_stats(&self) -> crate::broadphase::BvhStats {
        self.broadphase.bvh.stats()
    }

    /// Resets incremental `DynamicBvh` performance counters (used in benchmarks and zero-cost sleeping tests).
    #[inline]
    pub fn reset_bvh_stats(&mut self) {
        self.broadphase.bvh.reset_stats();
    }

    /// Rebuilds the incremental `DynamicBvh` cleanly from all bodies in `self.list`.
    pub fn rebuild_broadphase(&mut self) {
        self.broadphase.clear();
        for (i, b) in self.list.iter_mut().enumerate() {
            b.bvh_proxy = self.broadphase.bvh.create_proxy(i, b.id, b.aabb(), [0.0; 3]);
        }
        self.broadphase_origin = self.origin;
        self.broadphase_stale = false;
    }

    /// Incrementally synchronizes `self.broadphase.bvh` with `self.list` (#1496).
    ///
    /// On steady-state 120 Hz substeps (`!broadphase_stale && bvh.len() == list.len()`), only awake
    /// bodies are touched — sleeping bodies perform zero AABB computations and zero BVH updates.
    pub(super) fn sync_broadphase_incremental(&mut self, h: f32) {
        if self.broadphase_origin != self.origin {
            let dx = (self.origin.x as f64 - self.broadphase_origin.x as f64) as f32;
            let dz = (self.origin.z as f64 - self.broadphase_origin.z as f64) as f32;
            self.broadphase.bvh.shift_xz(-dx, -dz);
            self.broadphase_origin = self.origin;
        }
        if self.broadphase.bvh.len() > self.list.len() {
            self.rebuild_broadphase();
            return;
        }
        if self.broadphase_stale || self.broadphase.bvh.len() != self.list.len() {
            // Verify existing proxy handles still match body IDs (guards direct Vec mutations in tests).
            let valid = self.list.iter().all(|b| {
                b.bvh_proxy == crate::broadphase::NO_PROXY
                    || self.broadphase.bvh.leaf_body_id(b.bvh_proxy) == Some(b.id)
            });
            if !valid {
                self.rebuild_broadphase();
                return;
            }
            for (i, b) in self.list.iter_mut().enumerate() {
                if b.bvh_proxy == crate::broadphase::NO_PROXY {
                    let disp = if b.asleep { [0.0; 3] } else { scale(b.vel, h) };
                    b.bvh_proxy = self.broadphase.bvh.create_proxy(i, b.id, b.aabb(), disp);
                } else {
                    self.broadphase.bvh.update_user_index(b.bvh_proxy, i);
                    let aabb = b.aabb();
                    if !b.asleep || self.broadphase.bvh.leaf_tight_aabb(b.bvh_proxy) != Some(aabb) {
                        let disp = if b.asleep { [0.0; 3] } else { scale(b.vel, h) };
                        self.broadphase.bvh.move_proxy(b.bvh_proxy, aabb, disp);
                    }
                }
            }
            self.broadphase_stale = false;
            return;
        }
        // Fast steady-state path: update ONLY awake bodies; sleeping bodies have 0 cost.
        for (i, b) in self.list.iter_mut().enumerate() {
            if b.asleep {
                continue;
            }
            let disp = scale(b.vel, h);
            if b.bvh_proxy == crate::broadphase::NO_PROXY {
                b.bvh_proxy = self.broadphase.bvh.create_proxy(i, b.id, b.aabb(), disp);
            } else {
                self.broadphase.bvh.move_proxy(b.bvh_proxy, b.aabb(), disp);
            }
        }
    }

    /// Updates BVH proxies for only the currently awake bodies (called after substep integration).
    pub(super) fn update_awake_broadphase(&mut self, h: f32) {
        if self.broadphase_stale || self.broadphase.bvh.len() != self.list.len() {
            self.sync_broadphase_incremental(h);
            return;
        }
        for (i, b) in self.list.iter_mut().enumerate() {
            if b.asleep {
                continue;
            }
            let disp = scale(b.vel, h);
            if b.bvh_proxy == crate::broadphase::NO_PROXY {
                b.bvh_proxy = self.broadphase.bvh.create_proxy(i, b.id, b.aabb(), disp);
            } else {
                self.broadphase.bvh.move_proxy(b.bvh_proxy, b.aabb(), disp);
            }
        }
    }

    /// Queries the broadphase for all body indices whose world AABB intersects `aabb` (sorted, deduplicated).
    pub fn broadphase_query_aabb(&self, aabb: Aabb, out: &mut Vec<usize>) {
        if !self.broadphase_stale
            && self.broadphase_origin == self.origin
            && self.broadphase.bvh.len() == self.list.len()
        {
            self.broadphase.bvh.query_aabb(aabb, out);
        } else {
            out.clear();
            for (i, b) in self.list.iter().enumerate() {
                if b.aabb().intersects(&aabb) {
                    out.push(i);
                }
            }
        }
    }

    /// Raycasts against all body world AABBs via the broadphase BVH (sorted, deduplicated indices).
    pub fn broadphase_raycast(&self, origin: [f32; 3], inv_dir: [f32; 3], max_t: f32, out: &mut Vec<usize>) {
        if !self.broadphase_stale
            && self.broadphase_origin == self.origin
            && self.broadphase.bvh.len() == self.list.len()
        {
            self.broadphase.bvh.raycast(origin, inv_dir, max_t, out);
        } else {
            out.clear();
            for (i, b) in self.list.iter().enumerate() {
                if b.aabb().ray_hit(origin, inv_dir, max_t).is_some() {
                    out.push(i);
                }
            }
        }
    }

    /// Where a body's middle of mass is in the world's own cells, to all the places an `f64` holds.
    pub fn place_of(&self, body: &Body) -> [f64; 3] {
        self.origin.world(body.pos)
    }

    /// Counts every place kept here from `to` instead: each is moved by the whole cells between the two, which loses
    /// nothing of a place that ends nearer the origin than it began. What sleeps far off is left as coarse as an
    /// `f32` holds it out there, and is no coarser for being counted from somewhere else again.
    pub fn recentre_on(&mut self, to: Origin) {
        let to = if self.fixed { to } else { self.shift(to) };
        let (dx, dz) = (to.x as f64 - self.origin.x as f64, to.z as f64 - self.origin.z as f64);
        if (dx == 0.0 && dz == 0.0) || self.stepping {
            return;
        }
        self.origin = to;
        let moved = |p: &mut V| *p = [(p[0] as f64 - dx) as f32, p[1], (p[2] as f64 - dz) as f32];
        for b in &mut self.list {
            moved(&mut b.pos);
            if let Some((p, _)) = &mut b.prev_pose {
                moved(p);
            }
        }
        // And what sleep.rs keeps of where ghosts were (#370): where each last woke anything, and the boxes they left.
        self.each_place_a_ghost_was(moved);
        self.joints.each_hold_on_the_world(moved);
        for r in &mut self.ragdolls {
            r.each_place(moved);
        }
        for (_, h) in &mut self.hangs {
            moved(&mut h.start_pos);
        }
        for (_, o) in &mut self.orbits {
            moved(&mut o.center);
            moved(&mut o.from);
        }
        for s in &mut self.struck {
            moved(&mut s.at);
        }
        self.broadphase.bvh.shift_xz(-dx as f32, -dz as f32);
        self.broadphase_origin = to;
    }

    /// Keeps the origin near what is awake: when the middle of it is more than `NEAR` away, places are counted from
    /// there. Asked before a call's steps, never in one. With things awake far apart (a world process with people
    /// across the city) the origin is between them, and each is as coarse as its distance from it makes it.
    fn recentre(&mut self) {
        if self.fixed {
            return;
        }
        let (mut lo, mut hi) = ([f32::MAX; 2], [f32::MIN; 2]);
        let awake = self.list.iter().filter(|b| !b.asleep).map(|b| b.pos);
        let limp = self.ragdolls.iter().filter(|r| !r.resting()).map(|r| r.ragdoll.bones[crate::ragdoll::BoneId::Pelvis.index()].pos);
        for p in awake.chain(limp).filter(|p| p[0].is_finite() && p[2].is_finite()) {
            (lo, hi) = ([lo[0].min(p[0]), lo[1].min(p[2])], [hi[0].max(p[0]), hi[1].max(p[2])]);
        }
        if lo[0] > hi[0] {
            return;
        }
        let mid = [lo[0] * 0.5 + hi[0] * 0.5, 0.0, lo[1] * 0.5 + hi[1] * 0.5];
        if mid[0].abs() > NEAR || mid[2].abs() > NEAR {
            let at = self.origin.cell(mid);
            self.recentre_on(Origin { x: at[0], z: at[2] });
        }
    }

    /// Before something is made at a cell of the world: with nothing awake, places are counted from there, so that
    /// what is made is placed as finely as it can be.
    pub(crate) fn aim(&mut self, at: [i32; 3]) {
        if self.fixed || self.list.iter().any(|b| !b.asleep) || self.ragdolls.iter().any(|r| !r.resting()) {
            return;
        }
        let far = |a: i32, b: i32| (a as i64 - b as i64).abs() as f32 > NEAR;
        if far(at[0], self.origin.x) || far(at[2], self.origin.z) {
            self.recentre_on(Origin { x: at[0], z: at[2] });
        }
    }

    /// Records safe world-space poses for living bodies that are not overlapping any active
    /// speculative predicted opening, so rollback/rejection can eject a body cleanly (#1765).
    pub(crate) fn record_predict_safe_poses(&mut self) {
        if self.ground.predicted.is_empty() {
            self.predict_safe_poses.clear();
            return;
        }
        let origin = self.origin;
        for b in &self.list {
            if b.live.is_none() || b.ghostly() {
                continue;
            }
            let aabb = b.aabb();
            let lo = origin.cell(aabb.min);
            let hi = origin.cell(aabb.max);
            if !self.ground.predicted.touches_box(lo, hi) {
                self.predict_safe_poses.insert(b.id, (origin.world(b.pos), b.rot));
            }
        }
    }

    /// Registers one speculative resident-L0 predicted blast for collision so high-speed vehicles
    /// and players moving into the opening do not snag before authoritative commit (#1765).
    pub fn predict_blast(&mut self, intent: u32, centre: [i32; 3], radius: i32) -> bool {
        if self.ground.predicted.is_empty() {
            // Capture every living body's confirmed-safe pose before the first speculative opening.
            let origin = self.origin;
            self.predict_safe_poses.clear();
            for b in &self.list {
                if b.live.is_some() && !b.ghostly() {
                    self.predict_safe_poses.insert(b.id, (origin.world(b.pos), b.rot));
                }
            }
        } else {
            self.record_predict_safe_poses();
        }
        self.ground.predicted.push(intent, centre, radius)
    }

    /// Evicts predicted blasts up to `acked_intent` once the authoritative crater has been applied.
    pub fn ack_predicted_blasts(&mut self, acked_intent: u32) {
        self.ground.predicted.ack(acked_intent);
        if self.ground.predicted.is_empty() {
            self.predict_safe_poses.clear();
        }
    }

    /// Tests whether `body` placed at `(pos, rot)` overlaps any stopping world cell.
    fn body_overlaps_solid(ground: &mut Ground, origin: Origin, b: &Body, pos: V, rot: Q) -> bool {
        let c0 = origin.cell(pos);
        if ground.stops(c0[0], c0[1], c0[2]) {
            return true;
        }
        for &p in &b.points {
            let wp = add(pos, turn(rot, p));
            let c = origin.cell(wp);
            if ground.stops(c[0], c[1], c[2]) {
                return true;
            }
        }
        false
    }

    /// Rolls back a rejected predicted blast (`intent`, or `0` to clear all) and rescues any living
    /// body that moved inside the speculative opening so rollback never traps a player or car (#1765).
    /// Returns the number of rescued bodies.
    pub fn rollback_predicted_blast(&mut self, intent: u32) -> u32 {
        let Some((lo, hi)) = self.ground.predicted.rollback(intent) else {
            return 0;
        };
        let origin = self.origin;
        let mut rescued = 0u32;
        let pad_lo = [lo[0].saturating_sub(2), lo[1].saturating_sub(2), lo[2].saturating_sub(2)];
        let pad_hi = [hi[0].saturating_add(2), hi[1].saturating_add(2), hi[2].saturating_add(2)];
        let n = self.list.len();
        for idx in 0..n {
            if self.list[idx].live.is_none() || self.list[idx].ghostly() {
                continue;
            }
            let aabb = self.list[idx].aabb();
            let b_lo = origin.cell(aabb.min);
            let b_hi = origin.cell(aabb.max);
            if b_hi[0] < pad_lo[0] || b_lo[0] > pad_hi[0]
                || b_hi[1] < pad_lo[1] || b_lo[1] > pad_hi[1]
                || b_hi[2] < pad_lo[2] || b_lo[2] > pad_hi[2]
            {
                continue;
            }
            let (id, cur_pos, cur_rot, cur_vel) = {
                let b = &self.list[idx];
                (b.id, b.pos, b.rot, b.vel)
            };
            if !Self::body_overlaps_solid(&mut self.ground, origin, &self.list[idx], cur_pos, cur_rot) {
                continue;
            }
            // Candidate 1: last confirmed-safe pose captured before entering the predicted opening.
            let mut escape: Option<(V, Q)> = None;
            if let Some(&(world_pos, saved_rot)) = self.predict_safe_poses.get(&id) {
                let cand = origin.local(world_pos);
                if !Self::body_overlaps_solid(&mut self.ground, origin, &self.list[idx], cand, saved_rot) {
                    escape = Some((cand, saved_rot));
                }
            }
            // Candidate 2: step backward along velocity, upward, or along cardinal axes until clear.
            if escape.is_none() {
                let speed = dot(cur_vel, cur_vel).sqrt();
                let back_dir = if speed > 1.0 {
                    [-cur_vel[0] / speed, -cur_vel[1] / speed, -cur_vel[2] / speed]
                } else {
                    [0.0, 1.0, 0.0]
                };
                let dirs: [V; 7] = [
                    back_dir,
                    [0.0, 1.0, 0.0],
                    [1.0, 0.0, 0.0],
                    [-1.0, 0.0, 0.0],
                    [0.0, 0.0, 1.0],
                    [0.0, 0.0, -1.0],
                    [0.0, -1.0, 0.0],
                ];
                let box_span = (hi[0].saturating_sub(lo[0]))
                    .max(hi[1].saturating_sub(lo[1]))
                    .max(hi[2].saturating_sub(lo[2]))
                    .saturating_add(8)
                    .clamp(32, 96);
                'search: for step in 1..=box_span {
                    let dist = step as f32;
                    for &d in &dirs {
                        let cand = add(cur_pos, scale(d, dist));
                        if !Self::body_overlaps_solid(&mut self.ground, origin, &self.list[idx], cand, cur_rot) {
                            escape = Some((cand, cur_rot));
                            break 'search;
                        }
                    }
                }
            }
            // Candidate 3 (verified open-air ascent): ascend exponentially then linearly above the solid
            // column so even a body spawned inside an arbitrarily tall/wide block is only placed at a
            // verified non-overlapping pose (never accepts an unchecked solid pose, #1765).
            if escape.is_none() {
                let b_aabb = self.list[idx].aabb();
                let b_half_y = f64::from(b_aabb.max[1] - b_aabb.min[1]) * 0.5;
                let w_pos = origin.world(cur_pos);
                let base_y = w_pos[1].max(f64::from(hi[1]) + b_half_y + 1.0);
                let mut dy = 0.0f64;
                let mut step = 2.0f64;
                while dy <= 65_536.0 {
                    let cand = origin.local([w_pos[0], base_y + dy, w_pos[2]]);
                    if !Self::body_overlaps_solid(&mut self.ground, origin, &self.list[idx], cand, cur_rot) {
                        // Refine downward to rest just above the solid roof rather than overshooting high.
                        let mut best = cand;
                        let mut lo_y = (dy - step).max(0.0);
                        let mut hi_y = dy;
                        for _ in 0..8 {
                            if hi_y - lo_y <= 1.0 {
                                break;
                            }
                            let mid_y = (lo_y + hi_y) * 0.5;
                            let mid_cand = origin.local([w_pos[0], base_y + mid_y, w_pos[2]]);
                            if !Self::body_overlaps_solid(&mut self.ground, origin, &self.list[idx], mid_cand, cur_rot) {
                                best = mid_cand;
                                hi_y = mid_y;
                            } else {
                                lo_y = mid_y;
                            }
                        }
                        escape = Some((best, cur_rot));
                        break;
                    }
                    dy += step;
                    if dy >= 64.0 && step < 1024.0 {
                        step *= 2.0;
                    }
                }
            }
            if let Some((safe_pos, safe_rot)) = escape {
                let b = &mut self.list[idx];
                b.prev_pose = None;
                b.pos = safe_pos;
                b.rot = safe_rot;
                b.vel = [0.0; 3];
                b.spin = [0.0; 3];
                b.turned = b.points.iter().map(|&p| turn(safe_rot, p)).collect();
                b.rouse();
                if let Some(live) = b.live.as_mut() {
                    if let Some(veh) = live.vehicle_mut() {
                        veh.reset_on_place();
                    }
                    if let Some(wk) = live.walker_mut() {
                        wk.reset_on_place();
                    }
                    for foot in &mut live.feet {
                        (foot.road, foot.rise, foot.surf) = (f32::NAN, 0.0, 1.0);
                        foot.surf_cell = [i32::MIN; 3];
                    }
                }
                self.broadphase_stale = true;
                rescued += 1;
            }
        }
        if self.ground.predicted.is_empty() {
            self.predict_safe_poses.clear();
        }
        rescued
    }

    /// Whether any enabled contraption sensor is mounted on a live body in this world.
    pub(super) fn has_enabled_sensor(&self) -> bool {
        self.joints
            .sensors()
            .iter()
            .any(|s| s.enabled && self.list.iter().any(|b| b.id == s.body_id))
    }

    /// How many bodies move, and wide boxes/jobs/ragdolls/projectiles still active: while it is not nothing the solver
    /// is to be called on, for what a charge left standing may yet come loose.
    pub fn busy(&self) -> usize {
        // A body alight (asleep or not) burns on, and what a beam heated cools, only while the solver is called (#334).
        // (A ghost put somewhere else is not counted: asked from outside, what it may have woken is woken first and
        // counted for itself, `busy_now` in sleep.rs.)
        self.list.iter().filter(|b| !b.asleep).count()
            + usize::from(!self.pours.is_empty() || !self.spilt.is_empty() || !self.spilt_sbv.is_empty() || !self.sbv_pending_rest.is_empty() || self.regions.pending_count() > 0)
            + usize::from(self.has_enabled_sensor())
            + self.fire.dynamic.len()
            + self.beams.warm()
            + self.far.len()
            + self.followed.len()
            + usize::from(self.fire.undercut.waiting())
            + self.tall_far.len()
            // (What an edit cut a post of, or gave back, is seen to by the next step: `tend_the_fallen`, #1450.)
            + self.cut_boxes.len()
            + usize::from(self.fittings_pending())
            + self.given_back.len()
            + self.fuses.len()
            + self.support_jobs.len()
            + self.display_locals.len()
            + self.ragdolls.iter().filter(|r| !r.resting()).count()
            + self.ballistics.projectiles.len()
            + self.ballistics.shockwaves.active_waves()
            + self.ballistics.shockwaves.active_shrapnel()
            + self.shockwaves.active_waves()
            + self.shockwaves.active_shrapnel()
    }
}

impl Default for Bodies {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(feature = "test-ffi")]
impl Bodies {
    /// Emits a deterministic sentinel `bodies.out` stream through the real Rust encoders (`change`,
    /// `change_boxes`, `record_boxes`, `figure`, `born`, `build_skin_clip_words`, `ragdoll_spawn`,
    /// `flush` [`STRUCK`/`MOVES`/`LIVE`/`POSE`], and `Water::tell` [`FLOW`]) so `engine/test/ffi-abi.mjs`
    /// decodes real encoded records through `engine/page/told.ts` instead of checking handwritten tables (#1499).
    pub(crate) fn abi_stream_probe() -> Vec<u32> {
        let mut bodies = Bodies::new();
        bodies.origin = Origin::default();
        bodies.fixed = true;

        // 1. EDIT (single run)
        bodies.change(vec![Run { x0: -12, x1: -7, y: 34, z: -56, kind: 0x0123 }]);
        // 2. EDIT_BOXES (single box)
        bodies.change_boxes(vec![BoxRun { x0: 10, x1: 14, y0: 20, y1: 25, z0: 30, z1: 36, kind: 0x0456 }]);
        // 3. DISPLAY_CUT (single box)
        bodies.record_boxes(vec![BoxRun { x0: 2, x1: 5, y0: 4, y1: 9, z0: 6, z1: 12, kind: 0 }], DISPLAY_CUT);

        // 4. FIGURE (walker body, id = 1)
        let fig_id = bodies.figure([2, 3, 4], [100, 200, 300]);
        assert_eq!(fig_id, 1);
        assert!(bodies.drive(fig_id, 0.75, -0.25, 0.5, false, false));
        if let Some(fig) = bodies.list.iter_mut().find(|b| b.id == fig_id) {
            fig.pos = [101.25, 201.5, 302.75];
            fig.rot = [0.0, 0.0, 0.0, 1.0];
            fig.vel = [5.0, 0.0, 0.0];
            fig.touched = 3;
            if let Some(live) = fig.live.as_mut() {
                live.front = 0;
                live.on = 2;
                let mut fl = living::FlyerState::new(0.0, 1.0);
                fl.aloft = true;
                let mut wc = living::WallClingerState::default();
                wc.walker.flight = Some(fl);
                wc.base = Some([0.0, 0.6, 0.0, 0.8]);
                wc.frame = Some([0.0, 0.6, 0.0, 0.8]);
                live.archetype = living::Archetype::WallClinger(wc);
            }
        }

        // 5. BORN + SKIN_CLIP + rolling vehicle LIVE/MOVES (body id = 2)
        let k_steel = crate::kinds::kind(crate::kinds::STEEL, crate::kinds::OWN);
        let mut cells = vec![0; 2 * 2 * 3];
        // Solid at (0,0,0), (1,0,0), (0,1,0), (1,1,1), (0,0,2) -> 5 solid cells
        for &(x, y, z) in &[(0usize, 0usize, 0usize), (1, 0, 0), (0, 1, 0), (1, 1, 1), (0, 0, 2)] {
            cells[x + 2 * (z + 3 * y)] = k_steel;
        }
        let mut car = Body::new(bodies.next, cells, [2, 2, 3], [12, 22, 32]).seat(bodies.origin);
        bodies.next += 1;
        car.orig_born = [10, 20, 30];
        car.pos = [14.5, 23.25, 35.75];
        car.rot = [0.0, 0.0, 0.0, 1.0];
        car.vel = [12.0, 0.0, 16.0];
        car.touched = 7;
        car.wear = 0.6;
        let mut car_live = Live::new();
        assert!(car_live.set(&[
            0.0, 1.0, 100.0, 200.0, 0.5, 0.0, 0.0, 0.0, 0.0, 0.0, 100.0,
            0.0, 0.0, 0.0, 2.0, 1.0, 1.0,
        ]));
        car_live.carved = true;
        car_live.on = 4;
        car_live.wrecked = true;
        {
            let veh = car_live.vehicle_mut().unwrap();
            veh.steer_rad = 0.375;
            veh.road_pulse = 3;
            veh.boost_on = true;
            veh.launch_timer = 0.5;
            veh.boost_fuel = 153.0 / 255.0;
            veh.burnout_charge = 102.0 / 255.0;
            veh.detached_wheels = 5;
            (veh.driven, veh.untold) = (true, true);
            let wheel = &mut veh.wheels[0];
            (wheel.was_grounded, wheel.abs_active, wheel.load) = (true, true, 2.0);
            (wheel.omega, wheel.radius) = (-50.0, 2.0);
            wheel.peak = living::WheelPeaks { ratio: -1.0, angle: 0.5, over: 4.0, slide: 120.0, land: 33.0, cut: 0.6 };
            veh.rub = living::Rub { at: [12.5, 34.25, -56.75], slid: 150.0, drag: 45.0, kind: 0x33 };
        }
        car_live.feet[0].pressed = 1.2;
        car.live = Some(Box::new(car_live));
        let clip_words = build_skin_clip_words(&car, 77, SKIN_CUT_SPHERE, [1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5, 8.5])
            .expect("probe skin clip words");
        let car_id = car.id;
        bodies.list.push(car);
        assert!(bodies.drive(car_id, 0.5, -0.5, 0.25, false, false));
        // Call real `born` after pushing to `self.list` so `emit_born` reads `live.carved == true`.
        let car_idx = bodies.list.iter().position(|b| b.id == car_id).unwrap();
        let faces = support::faces_of(&bodies.list[car_idx].cells, bodies.list[car_idx].size);
        let (count, size, com, born_at) = (
            bodies.list[car_idx].count,
            bodies.list[car_idx].size,
            bodies.list[car_idx].com,
            bodies.list[car_idx].born,
        );
        bodies.emit_born(car_id, count, size, com, born_at, faces);
        bodies.record(SKIN_CLIP, &clip_words);

        // 6. STRUCK (flushed via real `tell_struck`)
        bodies.struck.push(Struck {
            a: car_id,
            b: fig_id,
            at: [40.5, 50.25, -60.75],
            speed: 42.5,
            push: 123.25,
            kinds: [0x11, 0x22],
            flags: 13,
            took: [31.5, 7.25],
            way: [-0.5, 0.25, 0.75],
        });

        // 7. POSE (flushed via real `emit_poses` -> `pack_pose_words`)
        let rid = bodies.ragdoll_spawn([12.5, 34.5, -56.5], 0.5);
        assert_eq!(rid, 1);
        if let Some(active) = bodies.ragdolls.iter_mut().find(|r| r.id == rid) {
            active.ragdoll.missing_limbs = (1 << 4) | (1 << 11);
            active.ragdoll.mode = crate::ragdoll::RagdollMode::HitReaction;
        }

        // 8. Real flush: emits STRUCK, MOVES, LIVE (walker + rolling vehicle), and POSE
        bodies.flush();

        // 9. FLOW via real `Water::pour_at` + `Water::tell`
        let mut water = crate::water::Water::default();
        let gy = crate::city::ground(80, -40);
        assert!(water.pour_at(&mut bodies.ground, 80, gy + 10, -40, 12.0, 0));
        let flow_words = water.tell();
        bodies.record(FLOW, &flow_words);

        bodies.out
    }
}

#[cfg(test)]
pub(crate) mod tests;
