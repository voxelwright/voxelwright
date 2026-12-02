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
use crate::kinds::{ASPHALT, BRICK, CONCRETE, EARTH, GLASS, GRASS, LEAVES, PLASTER, ROCK, ROOFING, SAND, WATER, WOOD, breaks_at, burns, charged, material, rubble, weighs};
use crate::scratch::{BoxRun, Run, Scratch};
use crate::support::{self, Region};
use crate::tree::{CELLS, Kind, SIDE, at, at as at_cell};
use crate::{Edit, SETTLE, WIDE, city, fill_of};
use std::collections::HashMap;
use std::hash::{BuildHasherDefault, Hasher};

pub mod carve;
mod hull;
mod living;
mod sleep;
#[cfg(test)]
mod contacts;
#[cfg(test)]
mod pileup;
#[cfg(test)]
mod sleeping;
pub use living::{Foot, Live, Struck, panel_local_box};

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
/// The most steps one call takes: when the solver cannot keep up, things move slower, they do not pile up work.
const STEPS: f32 = 3.0;
/// With no more bodies awake than `MANY`, a call takes as many steps as a tenth of a second holds.
const FEW_STEPS: f32 = 12.0;
const MANY: usize = 48;
/// How still, for how long, before a body is cells again.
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

/// How far what is awake may be from where places are counted from (`Origin`), in cells, before they are counted
/// from nearer: within it and a little past, a place holds a ten-thousandth of a cell.
const NEAR: f32 = 512.0;

type V = [f32; 3];
type Q = [f32; 4];

#[inline]
fn add(a: V, b: V) -> V { [a[0] + b[0], a[1] + b[1], a[2] + b[2]] }
#[inline]
fn sub(a: V, b: V) -> V { [a[0] - b[0], a[1] - b[1], a[2] - b[2]] }
#[inline]
fn scale(a: V, k: f32) -> V { [a[0] * k, a[1] * k, a[2] * k] }
#[inline]
fn dot(a: V, b: V) -> f32 { a[0] * b[0] + a[1] * b[1] + a[2] * b[2] }
#[inline]
fn cross(a: V, b: V) -> V { [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]] }
#[inline]
fn unit(a: V) -> V { let l = dot(a, a).sqrt(); if l > 1e-6 { scale(a, 1.0 / l) } else { [0.0, 1.0, 0.0] } }
/// Turns a vector by a quaternion (x, y, z, w).
#[inline]
fn turn(q: Q, v: V) -> V {
    let u = [q[0], q[1], q[2]];
    let t = scale(cross(u, v), 2.0);
    add(add(v, scale(t, q[3])), cross(u, t))
}
#[inline]
fn back(q: Q, v: V) -> V { turn([-q[0], -q[1], -q[2], q[3]], v) }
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
        let (p, q) = (self.words(b.pos), b.rot.map(f32::to_bits));
        [b.id, p[0], p[1], p[2], q[0], q[1], q[2], q[3]]
    }
}

/// A hasher for sector places: the standard one is safe against strangers, which these keys are not.
#[derive(Default, Clone, Copy)]
pub struct Mix(u64);
impl Hasher for Mix {
    fn finish(&self) -> u64 { self.0 }
    fn write(&mut self, bytes: &[u8]) { for &b in bytes { self.0 = (self.0 ^ b as u64).wrapping_mul(0x100_0000_01b3) } }
    fn write_i32(&mut self, v: i32) { self.0 = (self.0.rotate_left(23) ^ v as u32 as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15) }
}
pub(crate) type Map<K, T> = HashMap<K, T, BuildHasherDefault<Mix>>;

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
/// full live revalidation / full-box re-gather (#259).
const MUTATION_LOG_CAP: usize = 512;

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

/// The standing world as a body meets it: solid or not at any cell. Sectors are made when first asked for (the
/// city's rules, then every edit, as everywhere) and kept as one bit a cell.
pub struct Ground {
    pub(crate) edits: Vec<Edit>,
    /// Monotonic generation incremented on every mutation to `Ground` (every edit regardless of insertion
    /// index, `undo`, `forget_columns`, `forget_all`) so deferred `SupportJob`s never miss middle-inserted
    /// edits or pack reloads (#259).
    pub(crate) edit_gen: u64,
    /// Bounded log of recent mutations `(gen, is_fill, lo, hi)` for `SupportJob` seam repair and finish
    /// revalidation, pruned once older than every active job's tracked generation.
    recent_mutations: std::collections::VecDeque<(u64, bool, [i32; 3], [i32; 3])>,
    /// Highest mutation generation evicted or pruned from the front of `recent_mutations`. Any job with
    /// `since_gen >= dropped_mutation_gen` has complete history in `recent_mutations`.
    dropped_mutation_gen: u64,
    /// Which edits this solver made itself (pieces taken out, bodies put down), and the box each edit reaches.
    ours: Vec<bool>,
    boxes: Vec<([i32; 3], [i32; 3])>,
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
}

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

impl Ground {
    pub fn new() -> Self {
        Ground {
            edits: Vec::new(),
            edit_gen: 0,
            recent_mutations: std::collections::VecDeque::new(),
            dropped_mutation_gen: 0,
            ours: Vec::new(),
            boxes: Vec::new(),
            sector_edits: Map::default(),
            col_edits: Map::default(),
            sectors: Map::default(),
            slots: Vec::new(),
            sector_stamps: Vec::new(),
            spare: Vec::new(),
            last: ([i32::MIN; 3], 0),
            pinned_box: None,
            pinned_body_sectors: Vec::new(),
            scratch: { let mut s = Scratch::new(); s.fine_detail = false; s },
            kept: Map::default(),
            keep_limit: KEEPS,
            fills: 0,
            asked: 0,
            charged: false,
            latest: std::collections::VecDeque::new(),
        }
    }

    /// Indexes edit `at` into `sector_edits` and `col_edits`. Handles both O(1) appends and rare middle inserts.
    fn index_edit(&mut self, at: usize) {
        let last = at + 1 == self.edits.len();
        if !last {
            let cut = at as u32;
            for list in self.sector_edits.values_mut() {
                for idx in list.iter_mut() {
                    if *idx >= cut {
                        *idx += 1;
                    }
                }
            }
            for list in self.col_edits.values_mut() {
                for idx in list.iter_mut() {
                    if *idx >= cut {
                        *idx += 1;
                    }
                }
            }
        }
        let (lo, hi) = self.boxes[at];
        if lo[0] >= hi[0] || lo[1] >= hi[1] || lo[2] >= hi[2] {
            return;
        }
        let s = SIDE as i32;
        let sx0 = lo[0].div_euclid(s);
        let sx1 = (hi[0] - 1).div_euclid(s);
        let sy0 = lo[1].div_euclid(s);
        let sy1 = (hi[1] - 1).div_euclid(s);
        let sz0 = lo[2].div_euclid(s);
        let sz1 = (hi[2] - 1).div_euclid(s);
        let vol = (sx1 as i64 - sx0 as i64 + 1)
            .saturating_mul(sy1 as i64 - sy0 as i64 + 1)
            .saturating_mul(sz1 as i64 - sz0 as i64 + 1);
        let idx = at as u32;
        let insert_sorted = |list: &mut Vec<u32>, val: u32| {
            if last {
                if list.last() != Some(&val) {
                    list.push(val);
                }
            } else {
                let pos = list.partition_point(|&v| v < val);
                if list.get(pos) != Some(&val) {
                    list.insert(pos, val);
                }
            }
        };
        match &self.edits[at] {
            Edit::Runs(runs) | Edit::Rows(runs) if vol > 512 => {
                for r in runs {
                    let sy = r.y >> 6;
                    let sz = r.z >> 6;
                    for sx in r.x0 >> 6..=(r.x1 - 1) >> 6 {
                        insert_sorted(self.sector_edits.entry([sx, sy, sz]).or_default(), idx);
                        insert_sorted(self.col_edits.entry([sx, sz]).or_default(), idx);
                    }
                }
            }
            _ => {
                for sz in sz0..=sz1 {
                    for sx in sx0..=sx1 {
                        insert_sorted(self.col_edits.entry([sx, sz]).or_default(), idx);
                        for sy in sy0..=sy1 {
                            insert_sorted(self.sector_edits.entry([sx, sy, sz]).or_default(), idx);
                        }
                    }
                }
            }
        }
    }

    /// Empties a `Runs`/`Rows` edit payload in place (preserving `edits`/`boxes`/`ours` index alignment) while
    /// removing its stale references from `sector_edits`/`col_edits`, clearing `boxes[at]` to empty, forgetting
    /// cached `sectors`/`kept` over `(lo, hi)`, and bumping `edit_gen` via `record_mutation` so `solid`/`kind`/
    /// `under`/`live_kind_no_alloc`, `living`'s `surf_gen`, and in-flight `SupportJob`/`Far` stay consistent (#541).
    /// Returns `(freed_bytes, old_box)` where `old_box` is `Some((lo, hi))` when the cleared edit had a non-empty box.
    pub(crate) fn clear_runs_edit(&mut self, at: usize) -> (usize, Option<([i32; 3], [i32; 3])>) {
        let is_nonempty_runs = matches!(
            self.edits.get(at),
            Some(Edit::Runs(r) | Edit::Rows(r)) if !r.is_empty()
        );
        if !is_nonempty_runs {
            return (0, None);
        }
        let (lo, hi) = self.boxes[at];
        let valid_box = lo[0] < hi[0] && lo[1] < hi[1] && lo[2] < hi[2];
        if valid_box {
            let s = SIDE as i32;
            let sx0 = lo[0].div_euclid(s);
            let sx1 = (hi[0] - 1).div_euclid(s);
            let sy0 = lo[1].div_euclid(s);
            let sy1 = (hi[1] - 1).div_euclid(s);
            let sz0 = lo[2].div_euclid(s);
            let sz1 = (hi[2] - 1).div_euclid(s);
            let vol = (sx1 as i64 - sx0 as i64 + 1)
                .saturating_mul(sy1 as i64 - sy0 as i64 + 1)
                .saturating_mul(sz1 as i64 - sz0 as i64 + 1);
            let idx = at as u32;
            fn remove_idx<K: Eq + std::hash::Hash>(map: &mut Map<K, Vec<u32>>, key: &K, idx: u32) {
                let empty = if let Some(list) = map.get_mut(key) {
                    if let Ok(pos) = list.binary_search(&idx) {
                        list.remove(pos);
                    }
                    if !list.is_empty() && list.capacity() > list.len().saturating_mul(4).max(16) {
                        list.shrink_to(list.len().max(4));
                    }
                    list.is_empty()
                } else {
                    false
                };
                if empty {
                    map.remove(key);
                }
            }
            match &self.edits[at] {
                Edit::Runs(runs) | Edit::Rows(runs) if vol > 512 => {
                    for r in runs {
                        let sy = r.y >> 6;
                        let sz = r.z >> 6;
                        for sx in r.x0 >> 6..=(r.x1 - 1) >> 6 {
                            remove_idx(&mut self.sector_edits, &[sx, sy, sz], idx);
                            remove_idx(&mut self.col_edits, &[sx, sz], idx);
                        }
                    }
                }
                _ => {
                    for sz in sz0..=sz1 {
                        for sx in sx0..=sx1 {
                            remove_idx(&mut self.col_edits, &[sx, sz], idx);
                            for sy in sy0..=sy1 {
                                remove_idx(&mut self.sector_edits, &[sx, sy, sz], idx);
                            }
                        }
                    }
                }
            }
        }
        let freed = match &mut self.edits[at] {
            Edit::Runs(r) | Edit::Rows(r) => {
                let bytes = r.capacity() * std::mem::size_of::<crate::scratch::Run>();
                *r = Vec::new();
                bytes
            }
            _ => 0,
        };
        self.boxes[at] = ([i32::MAX; 3], [i32::MIN; 3]);
        if valid_box {
            self.forget((lo, hi));
            let s = SIDE as i32;
            self.kept.retain(|k, _| (0..3).any(|a| (k[a] + 1) * s <= lo[a] || k[a] * s >= hi[a]));
            self.record_mutation(true, (lo, hi));
            (freed, Some((lo, hi)))
        } else {
            (freed, None)
        }
    }

    /// Reclaims excess hash-table capacity in `sector_edits` and `col_edits` after phone edit pruning (#541).
    pub(crate) fn shrink_edit_indices(&mut self) {
        if self.sector_edits.capacity() > self.sector_edits.len().saturating_mul(4).max(128) {
            self.sector_edits.shrink_to(self.sector_edits.len().max(64));
        }
        if self.col_edits.capacity() > self.col_edits.len().saturating_mul(4).max(64) {
            self.col_edits.shrink_to(self.col_edits.len().max(32));
        }
    }

    /// Records a modified world-cell AABB for `Water::flowed()` in a bounded 512-entry ring so non-stepping
    /// page cores that never call `bodies_advance` cannot grow `latest` without bound, while always keeping
    /// the most recent 512 exact individual boxes intact for `Water::changed` tank-breach detection (#541).
    fn push_latest(&mut self, b: ([i32; 3], [i32; 3])) {
        if b.0[0] >= b.1[0] || b.0[1] >= b.1[1] || b.0[2] >= b.1[2] {
            return;
        }
        const LATEST_CAP: usize = 512;
        if self.latest.len() >= LATEST_CAP {
            self.latest.pop_front();
        }
        self.latest.push_back(b);
    }

    #[cfg(test)]
    fn rebuild_edit_index(&mut self) {
        self.sector_edits.clear();
        self.col_edits.clear();
        let len = self.edits.len();
        for at in 0..len {
            let (lo, hi) = self.boxes[at];
            if lo[0] >= hi[0] || lo[1] >= hi[1] || lo[2] >= hi[2] {
                continue;
            }
            let s = SIDE as i32;
            let idx = at as u32;
            for sz in lo[2].div_euclid(s)..=(hi[2] - 1).div_euclid(s) {
                for sx in lo[0].div_euclid(s)..=(hi[0] - 1).div_euclid(s) {
                    self.col_edits.entry([sx, sz]).or_default().push(idx);
                    for sy in lo[1].div_euclid(s)..=(hi[1] - 1).div_euclid(s) {
                        self.sector_edits.entry([sx, sy, sz]).or_default().push(idx);
                    }
                }
            }
        }
    }

    /// Sets how many full 64³ sectors (`Kept::Cells`, 512 KB each) this `Ground` keeps hot in memory,
    /// immediately evicting any excess kept sectors and `Sector::Bits` slots.
    pub fn set_keep_limit(&mut self, limit: usize) {
        self.keep_limit = limit.clamp(4, 256);
        self.evict_kept(None, None);
        self.evict_sectors(None);
    }

    #[inline]
    pub fn keep_limit(&self) -> usize {
        self.keep_limit
    }

    #[inline]
    pub fn kept_cells_count(&self) -> usize {
        self.kept.values().filter(|k| matches!(k.0, Kept::Cells(_))).count()
    }

    fn evict_kept(&mut self, protect: Option<[i32; 3]>, protect_box: Option<([i32; 3], [i32; 3])>) {
        let in_box = |k: &[i32; 3]| {
            protect_box.is_some_and(|(lo, hi)| {
                k[0] >= lo[0] && k[0] <= hi[0] && k[1] >= lo[1] && k[1] <= hi[1] && k[2] >= lo[2] && k[2] <= hi[2]
            })
        };
        while self.kept.values().filter(|k| matches!(k.0, Kept::Cells(_))).count() > self.keep_limit {
            let victim = self
                .kept
                .iter()
                .filter(|(k, v)| Some(**k) != protect && !in_box(k) && matches!(v.0, Kept::Cells(_)))
                .min_by_key(|(_, v)| v.1)
                .or_else(|| {
                    self.kept
                        .iter()
                        .filter(|(k, v)| Some(**k) != protect && matches!(v.0, Kept::Cells(_)))
                        .min_by_key(|(_, v)| v.1)
                })
                .map(|(&k, _)| k);
            let Some(oldest) = victim else { break };
            self.kept.remove(&oldest);
        }
        // Also bound uniform entries so driving across kilometers never grows `self.kept` without bound (#255).
        let uniform_limit = self.keep_limit.saturating_mul(8).max(64);
        while self.kept.len() > uniform_limit {
            let Some(oldest) = self
                .kept
                .iter()
                .filter(|(k, v)| Some(**k) != protect && !in_box(k) && !matches!(v.0, Kept::Cells(_)))
                .min_by_key(|(_, v)| v.1)
                .map(|(&k, _)| k)
            else {
                break;
            };
            self.kept.remove(&oldest);
        }
    }

    #[inline]
    fn sector_bits_limit(&self) -> usize {
        if self.keep_limit <= 8 {
            32
        } else if self.keep_limit <= 16 {
            64
        } else {
            self.keep_limit.saturating_mul(4).clamp(128, 320)
        }
    }

    /// Diagnostic breakdown of `Ground` memory usage (#255): `(edits_bytes, bits_sectors, kept_cells, total_sectors)`.
    pub fn mem_stats(&self) -> (usize, usize, usize, usize) {
        let mut edits_bytes = self.edits.capacity() * std::mem::size_of::<Edit>()
            + self.boxes.capacity() * 24
            + self.latest.capacity() * 24;
        for e in &self.edits {
            match e {
                Edit::Runs(r) | Edit::Rows(r) | Edit::Fine(r, _) => {
                    edits_bytes += r.capacity() * std::mem::size_of::<crate::scratch::Run>();
                }
                Edit::Boxes(b) => {
                    edits_bytes += b.capacity() * std::mem::size_of::<crate::scratch::BoxRun>();
                }
                Edit::Ball { .. } => {}
            }
        }
        let bits = self
            .sectors
            .values()
            .filter(|&&slot| matches!(self.slots[slot as usize], Sector::Bits(_, _, _)))
            .count();
        let kept_cells = self.kept_cells_count();
        (edits_bytes, bits, kept_cells, self.sectors.len())
    }

    /// Heap footprint of the spatial edit indices (`sector_edits`, `col_edits`, `ours`, `recent_mutations`, #541).
    pub fn edit_index_bytes(&self) -> usize {
        let sec_table = self.sector_edits.capacity() * (std::mem::size_of::<([i32; 3], Vec<u32>)>() + 8);
        let sec_vecs: usize = self.sector_edits.values().map(|v| v.capacity() * 4).sum();
        let col_table = self.col_edits.capacity() * (std::mem::size_of::<([i32; 2], Vec<u32>)>() + 8);
        let col_vecs: usize = self.col_edits.values().map(|v| v.capacity() * 4).sum();
        let ours = self.ours.capacity();
        let muts = self.recent_mutations.capacity() * std::mem::size_of::<(u64, bool, [i32; 3], [i32; 3])>();
        sec_table + sec_vecs + col_table + col_vecs + ours + muts
    }

    /// Number of keys currently stored across `sector_edits` and `col_edits` (#541).
    #[inline]
    pub fn edit_index_keys(&self) -> usize {
        self.sector_edits.len() + self.col_edits.len()
    }

    /// Heap footprint of `sectors`, `slots` (`Sector::Bits`), `sector_stamps`, `spare`, and `pinned_body_sectors` (#541).
    pub fn sectors_heap_bytes(&self) -> usize {
        let bits_bytes: usize = self
            .slots
            .iter()
            .filter(|s| matches!(s, Sector::Bits(_, _, _)))
            .count()
            * (2 * (CELLS / 64) * 8 + std::mem::size_of::<Coarse>());
        let map_bytes = self.sectors.capacity() * (std::mem::size_of::<([i32; 3], u32)>() + 4);
        let vecs = self.slots.capacity() * std::mem::size_of::<Sector>()
            + self.sector_stamps.capacity() * 4
            + self.spare.capacity() * 4
            + self.pinned_body_sectors.capacity() * 12;
        bits_bytes + map_bytes + vecs
    }

    /// Heap footprint of `kept` (`Kept::Cells` + map table) and `Ground::scratch` (#541).
    pub fn kept_heap_bytes(&self) -> usize {
        let cells_bytes = self.kept_cells_count() * CELLS * std::mem::size_of::<Kind>();
        let map_bytes = self.kept.capacity() * (std::mem::size_of::<([i32; 3], (Kept, u32))>() + 8);
        let scratch_bytes = self.scratch.cells.capacity() * std::mem::size_of::<Kind>()
            + self.scratch.fine.capacity() * std::mem::size_of::<[Kind; 512]>()
            + self.scratch.fine_of.capacity() * 16;
        cells_bytes + map_bytes + scratch_bytes
    }

    /// Total number of entries in `Ground::kept` (both `Kept::Cells` and `Kept::Same`, #541).
    #[inline]
    pub fn kept_entries_count(&self) -> usize {
        self.kept.len()
    }

    #[inline]
    fn sector_box_of(low: [i32; 3], size: [usize; 3]) -> ([i32; 3], [i32; 3]) {
        let s = SIDE as i32;
        (
            [low[0].div_euclid(s), low[1].div_euclid(s), low[2].div_euclid(s)],
            [
                (low[0] + size[0].max(1) as i32 - 1).div_euclid(s),
                (low[1] + size[1].max(1) as i32 - 1).div_euclid(s),
                (low[2] + size[2].max(1) as i32 - 1).div_euclid(s),
            ],
        )
    }

    #[inline]
    fn is_sector_pinned(&self, k: &[i32; 3]) -> bool {
        if let Some((lo, hi)) = self.pinned_box {
            if k[0] >= lo[0] && k[0] <= hi[0] && k[1] >= lo[1] && k[1] <= hi[1] && k[2] >= lo[2] && k[2] <= hi[2] {
                return true;
            }
        }
        !self.pinned_body_sectors.is_empty() && self.pinned_body_sectors.binary_search(k).is_ok()
    }

    fn unpin_box(&mut self) {
        if self.pinned_box.take().is_some() {
            self.evict_sectors(None);
        }
    }

    fn unpin_box_if(&mut self, low: [i32; 3], size: [usize; 3]) {
        if self.pinned_box == Some(Self::sector_box_of(low, size)) {
            self.pinned_box = None;
            self.evict_sectors(None);
        }
    }

    fn pin_body_sectors(&mut self, bodies: &[Body], origin: Origin) {
        self.pinned_body_sectors.clear();
        let s = SIDE as i32;
        for b in bodies {
            let aabb = b.aabb();
            if !(aabb.min[0].is_finite()
                && aabb.min[1].is_finite()
                && aabb.min[2].is_finite()
                && aabb.max[0].is_finite()
                && aabb.max[1].is_finite()
                && aabb.max[2].is_finite())
            {
                continue;
            }
            let (lo, hi) = (origin.cell(aabb.min), origin.cell(aabb.max));
            let sx0 = (lo[0] - 1).div_euclid(s);
            let sx1 = (hi[0] + 2).div_euclid(s);
            // Include 16 cells (1.6 m) below each body so wheel suspension rays and landing footing stay pinned.
            let sy0 = (lo[1] - 16).div_euclid(s);
            let sy1 = (hi[1] + 2).div_euclid(s);
            let sz0 = (lo[2] - 1).div_euclid(s);
            let sz1 = (hi[2] + 2).div_euclid(s);
            let vol = (sx1 as i64 - sx0 as i64 + 1)
                .saturating_mul(sy1 as i64 - sy0 as i64 + 1)
                .saturating_mul(sz1 as i64 - sz0 as i64 + 1);
            if vol <= 0 || vol > 64 {
                continue;
            }
            for sy in sy0..=sy1 {
                for sz in sz0..=sz1 {
                    for sx in sx0..=sx1 {
                        self.pinned_body_sectors.push([sx, sy, sz]);
                    }
                }
            }
        }
        self.pinned_body_sectors.sort_unstable();
        self.pinned_body_sectors.dedup();
    }

    fn evict_sectors(&mut self, protect: Option<[i32; 3]>) {
        // Keep enough `Sector::Bits` slots for local physics (`32` on phone main keep<=8, `64` on phone mover keep<=16,
        // `128..320` on tablet/desktop), while never evicting sectors pinned by an active `ready`/`blocks` box or live
        // bodies (#255). Steady-state memory drops back under the cap as soon as `blocks()` unpins the box.
        let sector_limit = self.sector_bits_limit();
        let mut bits_count = self
            .sectors
            .values()
            .filter(|&&slot| matches!(self.slots[slot as usize], Sector::Bits(_, _, _)))
            .count();
        while bits_count > sector_limit {
            let Some((&oldest_key, &oldest_slot)) = self
                .sectors
                .iter()
                .filter(|(k, slot)| {
                    Some(**k) != protect
                        && !self.is_sector_pinned(k)
                        && matches!(self.slots[**slot as usize], Sector::Bits(_, _, _))
                })
                .min_by_key(|(_, slot)| self.sector_stamps[**slot as usize])
            else {
                break;
            };
            self.sectors.remove(&oldest_key);
            self.slots[oldest_slot as usize] = Sector::Air;
            self.spare.push(oldest_slot);
            if self.last.0 == oldest_key {
                self.last.0 = [i32::MIN; 3];
            }
            bits_count -= 1;
        }
        let total_limit = sector_limit.saturating_mul(8);
        while self.sectors.len() > total_limit {
            let Some((&oldest_key, &oldest_slot)) = self
                .sectors
                .iter()
                .filter(|(k, slot)| {
                    Some(**k) != protect
                        && !self.is_sector_pinned(k)
                        && !matches!(self.slots[**slot as usize], Sector::Bits(_, _, _))
                })
                .min_by_key(|(_, slot)| self.sector_stamps[**slot as usize])
            else {
                break;
            };
            self.sectors.remove(&oldest_key);
            self.slots[oldest_slot as usize] = Sector::Air;
            self.spare.push(oldest_slot);
            if self.last.0 == oldest_key {
                self.last.0 = [i32::MIN; 3];
            }
        }
    }

    /// Records a mutation to `Ground` (edit push/insert, `undo`, `forget_columns`, `forget_all`) with its
    /// world-cell AABB `(lo, hi)` (high exclusive). `is_fill` is true when cells may have been added,
    /// changed kind, or regenerated by a pack reload / middle-inserted edit.
    pub(crate) fn record_mutation(&mut self, is_fill: bool, (lo, hi): ([i32; 3], [i32; 3])) {
        if lo[0] >= hi[0] || lo[1] >= hi[1] || lo[2] >= hi[2] {
            return;
        }
        self.edit_gen = self.edit_gen.saturating_add(1);
        if self.recent_mutations.len() >= MUTATION_LOG_CAP {
            if let Some((evicted_gen, _, _, _)) = self.recent_mutations.pop_front() {
                self.dropped_mutation_gen = self.dropped_mutation_gen.max(evicted_gen);
            }
        }
        self.recent_mutations.push_back((self.edit_gen, is_fill, lo, hi));
    }

    /// Drops mutation log entries with `gen <= min_gen` once no active `SupportJob` needs them.
    pub(crate) fn prune_mutations_before(&mut self, min_gen: u64) {
        while let Some(&(mgen, _, _, _)) = self.recent_mutations.front() {
            if mgen <= min_gen {
                self.recent_mutations.pop_front();
                self.dropped_mutation_gen = self.dropped_mutation_gen.max(mgen);
            } else {
                break;
            }
        }
    }

    /// Collects the deduplicated column-major `(sz, sx, sy)` sector keys inside `[low, low + size)` that
    /// overlapped any mutation (fill or clear) with `gen > since_gen` (or all sectors in the box if the log
    /// overflowed past `since_gen`), so multi-slice `SupportJob` gathering never tears edits across seams.
    pub(crate) fn collect_fill_repair_sectors(
        &self,
        since_gen: u64,
        low: [i32; 3],
        size: [usize; 3],
        out: &mut Vec<[i32; 3]>,
    ) {
        if self.edit_gen == since_gen || size[0] == 0 || size[1] == 0 || size[2] == 0 {
            return;
        }
        let hi = [low[0] + size[0] as i32, low[1] + size[1] as i32, low[2] + size[2] as i32];
        let s = SIDE as i32;
        if since_gen < self.dropped_mutation_gen {
            let sx0 = low[0].div_euclid(s);
            let sx1 = (hi[0] - 1).div_euclid(s);
            let sy0 = low[1].div_euclid(s);
            let sy1 = (hi[1] - 1).div_euclid(s);
            let sz0 = low[2].div_euclid(s);
            let sz1 = (hi[2] - 1).div_euclid(s);
            for sz in sz0..=sz1 {
                for sx in sx0..=sx1 {
                    for sy in sy0..=sy1 {
                        out.push([sx, sy, sz]);
                    }
                }
            }
            return;
        }
        for &(mgen, is_fill, mlo, mhi) in &self.recent_mutations {
            if mgen <= since_gen {
                continue;
            }
            let ix0 = mlo[0].max(low[0]);
            let iy0 = mlo[1].max(low[1]);
            let iz0 = mlo[2].max(low[2]);
            let ix1 = mhi[0].min(hi[0]);
            let iy1 = mhi[1].min(hi[1]);
            let iz1 = mhi[2].min(hi[2]);
            if ix0 >= ix1 || iy0 >= iy1 || iz0 >= iz1 {
                continue;
            }
            let sx0 = ix0.div_euclid(s);
            let sx1 = (ix1 - 1).div_euclid(s);
            let sy0 = iy0.div_euclid(s);
            let sy1 = (iy1 - 1).div_euclid(s);
            let sz0 = iz0.div_euclid(s);
            let sz1 = (iz1 - 1).div_euclid(s);
            // A clear (`!is_fill`) strictly inside a single sector cannot tear a sector seam (and `revalidate_loose`
            // already drops any cleared cells before spawning); only re-gather clears that straddle a sector boundary.
            if !is_fill && sx0 == sx1 && sy0 == sy1 && sz0 == sz1 {
                continue;
            }
            for sz in sz0..=sz1 {
                for sx in sx0..=sx1 {
                    for sy in sy0..=sy1 {
                        out.push([sx, sy, sz]);
                    }
                }
            }
        }
        if out.len() > 1 {
            out.sort_unstable_by_key(|k| (k[2], k[0], k[1]));
            out.dedup();
        }
    }

    /// Collects linear sector indices (`< sampled_end`) inside the `Far` box `[low, low + [nx, ny, nz] * SIDE)`
    /// that overlapped ANY mutation (both fills/pack reloads AND support-removing clears) with `gen > since_gen`,
    /// or all `0..sampled_end` if `recent_mutations` overflowed past `since_gen` (#541).
    #[allow(clippy::too_many_arguments)]
    fn collect_far_repair_sectors(
        &self,
        since_gen: u64,
        low: [i32; 3],
        nx_sec: usize,
        ny_sec: usize,
        nz_sec: usize,
        sampled_end: usize,
        out: &mut Vec<u16>,
    ) {
        if self.edit_gen == since_gen || sampled_end == 0 {
            return;
        }
        if since_gen < self.dropped_mutation_gen {
            out.extend((0..sampled_end).map(|i| i as u16));
            return;
        }
        let s = SIDE as i32;
        let base = [low[0].div_euclid(s), low[1].div_euclid(s), low[2].div_euclid(s)];
        let hi = [
            low[0].saturating_add((nx_sec * SIDE) as i32),
            low[1].saturating_add((ny_sec * SIDE) as i32),
            low[2].saturating_add((nz_sec * SIDE) as i32),
        ];
        for &(mgen, _is_fill, mlo, mhi) in &self.recent_mutations {
            if mgen <= since_gen {
                continue;
            }
            let ix0 = mlo[0].max(low[0]);
            let iy0 = mlo[1].max(low[1]);
            let iz0 = mlo[2].max(low[2]);
            let ix1 = mhi[0].min(hi[0]);
            let iy1 = mhi[1].min(hi[1]);
            let iz1 = mhi[2].min(hi[2]);
            if ix0 >= ix1 || iy0 >= iy1 || iz0 >= iz1 {
                continue;
            }
            let sx0 = (ix0.div_euclid(s) - base[0]).clamp(0, nx_sec as i32 - 1) as usize;
            let sx1 = ((ix1 - 1).div_euclid(s) - base[0]).clamp(0, nx_sec as i32 - 1) as usize;
            let sy0 = (iy0.div_euclid(s) - base[1]).clamp(0, ny_sec as i32 - 1) as usize;
            let sy1 = ((iy1 - 1).div_euclid(s) - base[1]).clamp(0, ny_sec as i32 - 1) as usize;
            let sz0 = (iz0.div_euclid(s) - base[2]).clamp(0, nz_sec as i32 - 1) as usize;
            let sz1 = ((iz1 - 1).div_euclid(s) - base[2]).clamp(0, nz_sec as i32 - 1) as usize;
            for sy in sy0..=sy1 {
                for sz in sz0..=sz1 {
                    let row = (sy * nz_sec + sz) * nx_sec;
                    for sx in sx0..=sx1 {
                        let lin = row + sx;
                        if lin < sampled_end {
                            out.push(lin as u16);
                        }
                    }
                }
            }
        }
    }

    /// How many edits of this solver's own are in the world.
    pub fn own(&self) -> usize {
        self.ours.iter().filter(|&&o| o).count()
    }

    /// Adds an edit. One of the solver's own goes last. Anyone else's goes where its maker put it: after the first
    /// `after` of the solver's own edits (the ones its maker had heard of), so that the page, its workers and
    /// this solver all apply the same edits in the same order.
    pub fn push(&mut self, e: Edit, ours: bool, after: Option<usize>) {
        let mut at = self.edits.len();
        if let (false, Some(k)) = (ours, after) {
            let mut seen = 0;
            for (i, &o) in self.ours.iter().enumerate() {
                if o {
                    if seen == k {
                        at = i;
                        break;
                    }
                    seen += 1;
                }
            }
        }
        let b = reach(&e);
        let last = at == self.edits.len();
        match (&e, last) {
            // Rows and boxes put last change the sectors already made in place.
            (Edit::Runs(runs) | Edit::Rows(runs), true) => self.rows(runs),
            (Edit::Boxes(boxes), true) => self.boxes_update(boxes),
            _ => self.forget(b),
        }
        let s = SIDE as i32;
        match (&e, last) {
            // Rows put last change the sectors kept whole in place too (O(R) direct lookup instead of O(K*R)).
            (Edit::Runs(runs) | Edit::Rows(runs), true) => {
                if !self.kept.is_empty() {
                    let mut upgraded = false;
                    for r in runs {
                        let sy = r.y >> 6;
                        let sz = r.z >> 6;
                        let ly = (r.y & 63) as usize;
                        let lz = (r.z & 63) as usize;
                        for sx in r.x0 >> 6..=(r.x1 - 1) >> 6 {
                            let Some((kept, _)) = self.kept.get_mut(&[sx, sy, sz]) else { continue };
                            let (x0, x1) = (r.x0.max(sx * s), r.x1.min((sx + 1) * s));
                            if x0 >= x1 {
                                continue;
                            }
                            if let Kept::Same(kind) = *kept {
                                if kind == r.kind {
                                    continue;
                                }
                                *kept = Kept::Cells(vec![kind; CELLS].into_boxed_slice());
                                upgraded = true;
                            }
                            let Kept::Cells(cells) = kept else { unreachable!() };
                            let i = at_cell((x0 & 63) as usize, ly, lz);
                            cells[i..i + (x1 - x0) as usize].fill(r.kind);
                        }
                    }
                    if upgraded {
                        self.evict_kept(None, None);
                    }
                }
            }
            (Edit::Boxes(boxes), true) => {
                if !self.kept.is_empty() {
                    let mut upgraded = false;
                    for bx in boxes {
                        if bx.x0 >= bx.x1 || bx.y0 >= bx.y1 || bx.z0 >= bx.z1 {
                            continue;
                        }
                        for sy in bx.y0 >> 6..=(bx.y1 - 1) >> 6 {
                            let y0 = (bx.y0.max(sy * s) & 63) as usize;
                            let y1 = (bx.y1.min((sy + 1) * s) - sy * s) as usize;
                            for sz in bx.z0 >> 6..=(bx.z1 - 1) >> 6 {
                                let z0 = (bx.z0.max(sz * s) & 63) as usize;
                                let z1 = (bx.z1.min((sz + 1) * s) - sz * s) as usize;
                                for sx in bx.x0 >> 6..=(bx.x1 - 1) >> 6 {
                                    let Some((kept, _)) = self.kept.get_mut(&[sx, sy, sz]) else { continue };
                                    let x0 = (bx.x0.max(sx * s) & 63) as usize;
                                    let x1 = (bx.x1.min((sx + 1) * s) - sx * s) as usize;
                                    if x0 >= x1 || y0 >= y1 || z0 >= z1 {
                                        continue;
                                    }
                                    if x0 == 0 && x1 == SIDE && y0 == 0 && y1 == SIDE && z0 == 0 && z1 == SIDE {
                                        *kept = Kept::Same(bx.kind);
                                        continue;
                                    }
                                    if let Kept::Same(kind) = *kept {
                                        if kind == bx.kind {
                                            continue;
                                        }
                                        *kept = Kept::Cells(vec![kind; CELLS].into_boxed_slice());
                                        upgraded = true;
                                    }
                                    let Kept::Cells(cells) = kept else { unreachable!() };
                                    for ly in y0..y1 {
                                        for lz in z0..z1 {
                                            let i = at_cell(x0, ly, lz);
                                            cells[i..i + (x1 - x0)].fill(bx.kind);
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if upgraded {
                        self.evict_kept(None, None);
                    }
                }
            }
            // A ball or blast put last updates already-kept sectors in place too, avoiding O(N²) rebuilds
            // when repeated charges hit the same building on the main thread (`world_edit(-1)`).
            (Edit::Ball { centre, radius, kind }, true) => {
                let plain_kind = crate::scratch::plain(*kind);
                let seed = crate::hash::hash(centre[0], centre[2], centre[1] as u32);
                let touched: Vec<[i32; 3]> = self
                    .kept
                    .iter()
                    .filter_map(|(&k, (kept, _))| {
                        if (0..3).any(|a| (k[a] + 1) * s <= b.0[a] || k[a] * s >= b.1[a]) {
                            return None;
                        }
                        if *kind == 0 && matches!(kept, Kept::Same(0)) {
                            return None;
                        }
                        if *kind != 0 && matches!(kept, Kept::Same(k0) if *k0 == plain_kind) {
                            return None;
                        }
                        Some(k)
                    })
                    .collect();
                for k in touched {
                    self.scratch.start_raw(k[0], k[1], k[2], 0);
                    match &self.kept[&k].0 {
                        Kept::Same(k0) => self.scratch.cells.fill(*k0),
                        Kept::Cells(cells) => self.scratch.cells.copy_from_slice(cells),
                    }
                    if *kind == 0 {
                        self.scratch.blast(*centre, *radius, seed);
                    } else {
                        self.scratch.ball(*centre, *radius, plain_kind, 0, 0, None);
                    }
                    self.store(k);
                }
            }
            // Kept sectors any other edit reaches are forgotten: asked for again, they are made with it.
            _ => self.kept.retain(|k, _| (0..3).any(|a| (k[a] + 1) * s <= b.0[a] || k[a] * s >= b.1[a])),
        }
        let is_fill = !last || edit_is_fill(&e);
        self.edits.insert(at, e);
        self.ours.insert(at, ours);
        self.boxes.insert(at, b);
        self.index_edit(at);
        self.push_latest(b);
        self.record_mutation(is_fill, b);
    }

    /// Takes back the last edit: the sectors it reached are forgotten again.
    #[cfg(test)]
    fn undo(&mut self) {
        if let (Some(_), Some(_), Some(b)) = (self.edits.pop(), self.ours.pop(), self.boxes.pop()) {
            self.rebuild_edit_index();
            self.forget(b);
            let s = SIDE as i32;
            self.kept.retain(|k, _| (0..3).any(|a| (k[a] + 1) * s <= b.0[a] || k[a] * s >= b.1[a]));
            self.record_mutation(true, b);
        }
    }

    /// Every sector made is forgotten: asked for again, each is made from the edits as they are now read.
    pub(crate) fn forget_all(&mut self) {
        self.forget(([i32::MIN; 3], [i32::MAX; 3]));
        self.kept.clear();
        self.record_mutation(true, ([i32::MIN; 3], [i32::MAX; 3]));
    }

    /// What was made of the columns from (x0, z0) to (x1, z1) is forgotten (#526: a pack of the Bay came there after
    /// it was asked about, when it was water): asked for again, it is made from the packs and the edits as they are now.
    pub(crate) fn forget_columns(&mut self, x0: i32, z0: i32, x1: i32, z1: i32) {
        let (lo, hi) = ([x0, i32::MIN, z0], [x1, i32::MAX, z1]);
        self.forget((lo, hi));
        let s = SIDE as i32;
        self.kept.retain(|k, _| (0..3).any(|a| (k[a] + 1) * s <= lo[a] || k[a] * s >= hi[a]));
        self.record_mutation(true, (lo, hi));
    }

    fn forget(&mut self, (lo, hi): ([i32; 3], [i32; 3])) {
        let s = SIDE as i32;
        let spare = &mut self.spare;
        let slots = &mut self.slots;
        self.sectors.retain(|k, slot| {
            let keeps = (0..3).any(|a| (k[a] + 1) * s <= lo[a] || k[a] * s >= hi[a]);
            if !keeps {
                // Release `Sector::Bits` heap buffers (~172 KB each) immediately when forgotten.
                slots[*slot as usize] = Sector::Air;
                spare.push(*slot);
            }
            keeps
        });
        self.last.0 = [i32::MIN; 3];
    }

    /// Marks a sector known to be 100% air (e.g. cleared by a skyscraper collapse wave) as `Kept::Same(0)` and
    /// `Sector::Air` (zero heap memory) so falling chunks tumbling through emptied sky never trigger `fill_of`.
    fn mark_air(&mut self, key: [i32; 3]) {
        self.asked = self.asked.wrapping_add(1);
        let stamp = self.asked;
        self.kept.insert(key, (Kept::Same(0), stamp));
        if self.kept.len() > self.keep_limit.saturating_mul(8).max(64) {
            self.evict_kept(Some(key), None);
        }
        match self.sectors.get(&key).copied() {
            Some(slot) => {
                self.slots[slot as usize] = Sector::Air;
                self.sector_stamps[slot as usize] = stamp;
            }
            None => {
                let slot = match self.spare.pop() {
                    Some(slot) => {
                        self.slots[slot as usize] = Sector::Air;
                        self.sector_stamps[slot as usize] = stamp;
                        slot
                    }
                    None => {
                        self.slots.push(Sector::Air);
                        self.sector_stamps.push(stamp);
                        self.slots.len() as u32 - 1
                    }
                };
                self.sectors.insert(key, slot);
                if self.sectors.len() > self.sector_bits_limit().saturating_mul(8) {
                    self.evict_sectors(Some(key));
                }
            }
        }
    }

    fn rows(&mut self, runs: &[Run]) {
        let s = SIDE as i32;
        let mut expanded = false;
        let mut cached_key = [i32::MIN; 3];
        let mut cached_slot: Option<usize> = None;
        for r in runs {
            let sy = r.y >> 6;
            let sz = r.z >> 6;
            let ly = (r.y & 63) as usize;
            let lz = (r.z & 63) as usize;
            let word_idx = ly * 64 + lz;
            for sx in r.x0 >> 6..=(r.x1 - 1) >> 6 {
                let key = [sx, sy, sz];
                let slot = if key == cached_key {
                    let Some(sl) = cached_slot else { continue };
                    sl
                } else {
                    cached_key = key;
                    cached_slot = self.sectors.get(&key).map(|&sl| sl as usize);
                    let Some(sl) = cached_slot else { continue };
                    sl
                };
                let sector = &mut self.slots[slot];
                if let Sector::Air | Sector::Solid = sector {
                    if matches!(sector, Sector::Air) && r.kind == 0 {
                        continue;
                    }
                    let solid = matches!(sector, Sector::Solid);
                    *sector = Sector::Bits(Box::new([if solid { u64::MAX } else { 0 }; CELLS / 64]), Box::new([0; CELLS / 64]), Coarse::new(if solid { EARTH as Kind } else { 0 }));
                    expanded = true;
                }
                let Sector::Bits(bits, fuel, coarse) = sector else { unreachable!() };
                let x0 = (r.x0.max(sx * s) & 63) as usize;
                let x1 = (r.x1.min((sx + 1) * s) - sx * s) as usize;
                if x0 >= x1 {
                    continue;
                }
                if r.kind == 0 {
                    // Word-parallel clearing (64x faster on large building collapse waves):
                    // all 64 X cells of `(ly, lz)` live in one contiguous `u64` word!
                    let len = x1 - x0;
                    let mask = if len >= 64 { u64::MAX } else { ((1u64 << len) - 1) << x0 };
                    bits[word_idx] &= !mask;
                    fuel[word_idx] &= !mask;
                    let removed = coarse.built[word_idx] & mask;
                    if removed != 0 {
                        coarse.built[word_idx] &= !mask;
                        let by = ly >> 2;
                        let bz = lz >> 2;
                        let b_row = ACROSS * (bz + ACROSS * by);
                        let bx0 = x0 >> 2;
                        let bx1 = (x1 - 1) >> 2;
                        for bx in bx0..=bx1 {
                            let nib = ((removed >> (bx * 4)) & 0xF) as u32;
                            if nib != 0 {
                                let b = b_row + bx;
                                coarse.count[b] = coarse.count[b].saturating_sub(nib.count_ones() as u8);
                                if coarse.count[b] == 0 {
                                    let (by0, bz0) = (by * 4, bz * 4);
                                    let shift = bx * 4;
                                    let mut any = false;
                                    'scan: for dy in 0..4 {
                                        for dz in 0..4 {
                                            if ((bits[(by0 + dy) * 64 + (bz0 + dz)] >> shift) & 0xF) != 0 {
                                                any = true;
                                                break 'scan;
                                            }
                                        }
                                    }
                                    coarse.kind[b] = if any { EARTH as Kind } else { 0 };
                                }
                            }
                        }
                    } else if bits[word_idx] == 0 {
                        // Ground-only cells may have been cleared in blocks whose `count` was already 0.
                        let by = ly >> 2;
                        let bz = lz >> 2;
                        let b_row = ACROSS * (bz + ACROSS * by);
                        for bx in (x0 >> 2)..=((x1 - 1) >> 2) {
                            let b = b_row + bx;
                            if coarse.count[b] == 0 && coarse.kind[b] != 0 {
                                let (by0, bz0) = (by * 4, bz * 4);
                                let shift = bx * 4;
                                let mut any = false;
                                'scan2: for dy in 0..4 {
                                    for dz in 0..4 {
                                        if ((bits[(by0 + dy) * 64 + (bz0 + dz)] >> shift) & 0xF) != 0 {
                                            any = true;
                                            break 'scan2;
                                        }
                                    }
                                }
                                if !any {
                                    coarse.kind[b] = 0;
                                }
                            }
                        }
                    }
                    continue;
                }
                let burns = burns(material(r.kind)).0 != 0;
                let built = !support::is_ground(r.kind);
                for x in r.x0.max(sx * s)..r.x1.min((sx + 1) * s) {
                    let i = at((x & 63) as usize, ly, lz);
                    bits[i >> 6] |= 1 << (i & 63);
                    if burns { fuel[i >> 6] |= 1 << (i & 63) } else { fuel[i >> 6] &= !(1 << (i & 63)) }
                    if burns {
                        coarse.sorted(i, material(r.kind));
                    }
                    // The same cell in the sector's blocks.
                    let b = Coarse::block(i);
                    let was = coarse.built[i >> 6] >> (i & 63) & 1 != 0;
                    if built { coarse.built[i >> 6] |= 1 << (i & 63) } else { coarse.built[i >> 6] &= !(1 << (i & 63)) }
                    coarse.count[b] = coarse.count[b] + built as u8 - was as u8;
                    if coarse.kind[b] == 0 || support::rank(r.kind) > support::rank(coarse.kind[b]) {
                        coarse.kind[b] = r.kind;
                    }
                }
            }
        }
        if expanded {
            self.evict_sectors(None);
        }
    }

    /// Applies `Edit::Boxes` directly to resident `self.sectors` using word-parallel 64-bit masks.
    fn boxes_update(&mut self, boxes: &[BoxRun]) {
        let s = SIDE as i32;
        let mut expanded = false;
        for bx in boxes {
            if bx.x0 >= bx.x1 || bx.y0 >= bx.y1 || bx.z0 >= bx.z1 {
                continue;
            }
            for sy in bx.y0 >> 6..=(bx.y1 - 1) >> 6 {
                let y0 = (bx.y0.max(sy * s) & 63) as usize;
                let y1 = (bx.y1.min((sy + 1) * s) - sy * s) as usize;
                for sz in bx.z0 >> 6..=(bx.z1 - 1) >> 6 {
                    let z0 = (bx.z0.max(sz * s) & 63) as usize;
                    let z1 = (bx.z1.min((sz + 1) * s) - sz * s) as usize;
                    for sx in bx.x0 >> 6..=(bx.x1 - 1) >> 6 {
                        let Some(&slot) = self.sectors.get(&[sx, sy, sz]) else { continue };
                        let x0 = (bx.x0.max(sx * s) & 63) as usize;
                        let x1 = (bx.x1.min((sx + 1) * s) - sx * s) as usize;
                        if x0 >= x1 || y0 >= y1 || z0 >= z1 {
                            continue;
                        }
                        let sector = &mut self.slots[slot as usize];
                        if bx.kind == 0 && x0 == 0 && x1 == SIDE && y0 == 0 && y1 == SIDE && z0 == 0 && z1 == SIDE {
                            *sector = Sector::Air;
                            continue;
                        }
                        if let Sector::Air | Sector::Solid = sector {
                            if matches!(sector, Sector::Air) && bx.kind == 0 {
                                continue;
                            }
                            let solid = matches!(sector, Sector::Solid);
                            *sector = Sector::Bits(Box::new([if solid { u64::MAX } else { 0 }; CELLS / 64]), Box::new([0; CELLS / 64]), Coarse::new(if solid { EARTH as Kind } else { 0 }));
                            expanded = true;
                        }
                        let Sector::Bits(bits, fuel, coarse) = sector else { unreachable!() };
                        if bx.kind == 0 {
                            let len = x1 - x0;
                            let mask = if len >= 64 { u64::MAX } else { ((1u64 << len) - 1) << x0 };
                            let bx0_4 = x0 >> 2;
                            let bx1_4 = (x1 - 1) >> 2;
                            for ly in y0..y1 {
                                let by = ly >> 2;
                                let by0 = by * 4;
                                for lz in z0..z1 {
                                    let word_idx = ly * 64 + lz;
                                    bits[word_idx] &= !mask;
                                    fuel[word_idx] &= !mask;
                                    let removed = coarse.built[word_idx] & mask;
                                    let bz = lz >> 2;
                                    let bz0 = bz * 4;
                                    let b_row = ACROSS * (bz + ACROSS * by);
                                    if removed != 0 {
                                        coarse.built[word_idx] &= !mask;
                                        for bx4 in bx0_4..=bx1_4 {
                                            let nib = ((removed >> (bx4 * 4)) & 0xF) as u32;
                                            if nib != 0 {
                                                let b = b_row + bx4;
                                                coarse.count[b] = coarse.count[b].saturating_sub(nib.count_ones() as u8);
                                                if coarse.count[b] == 0 {
                                                    let shift = bx4 * 4;
                                                    let mut any = false;
                                                    'scan_b: for dy in 0..4 {
                                                        for dz in 0..4 {
                                                            if ((bits[(by0 + dy) * 64 + (bz0 + dz)] >> shift) & 0xF) != 0 {
                                                                any = true;
                                                                break 'scan_b;
                                                            }
                                                        }
                                                    }
                                                    coarse.kind[b] = if any { EARTH as Kind } else { 0 };
                                                }
                                            }
                                        }
                                    } else if bits[word_idx] == 0 {
                                        for bx4 in bx0_4..=bx1_4 {
                                            let b = b_row + bx4;
                                            if coarse.count[b] == 0 && coarse.kind[b] != 0 {
                                                let shift = bx4 * 4;
                                                let mut any = false;
                                                'scan_b2: for dy in 0..4 {
                                                    for dz in 0..4 {
                                                        if ((bits[(by0 + dy) * 64 + (bz0 + dz)] >> shift) & 0xF) != 0 {
                                                            any = true;
                                                            break 'scan_b2;
                                                        }
                                                    }
                                                }
                                                if !any {
                                                    coarse.kind[b] = 0;
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        } else {
                            let is_burn = burns(material(bx.kind)).0 != 0;
                            let built = !support::is_ground(bx.kind);
                            for ly in y0..y1 {
                                for lz in z0..z1 {
                                    for lx in x0..x1 {
                                        let i = at(lx, ly, lz);
                                        bits[i >> 6] |= 1 << (i & 63);
                                        if is_burn {
                                            fuel[i >> 6] |= 1 << (i & 63);
                                            coarse.sorted(i, material(bx.kind));
                                        } else {
                                            fuel[i >> 6] &= !(1 << (i & 63));
                                        }
                                        let b = Coarse::block(i);
                                        let was = coarse.built[i >> 6] >> (i & 63) & 1 != 0;
                                        if built { coarse.built[i >> 6] |= 1 << (i & 63) } else { coarse.built[i >> 6] &= !(1 << (i & 63)) }
                                        coarse.count[b] = coarse.count[b] + built as u8 - was as u8;
                                        if coarse.kind[b] == 0 || support::rank(bx.kind) > support::rank(coarse.kind[b]) {
                                            coarse.kind[b] = bx.kind;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        if expanded {
            self.evict_sectors(None);
        }
    }

    /// Has a sector kept whole: as the world stands, the city's rules and then the edits that reach it, if it is not
    /// kept already. Uses the per-sector edit index for O(1) lookup instead of scanning all historical edits.
    fn keep(&mut self, key: [i32; 3]) {
        self.keep_with_protect(key, None);
    }

    fn keep_with_protect(&mut self, key: [i32; 3], protect_box: Option<([i32; 3], [i32; 3])>) {
        self.asked += 1;
        if let Some(kept) = self.kept.get_mut(&key) {
            kept.1 = self.asked;
            return;
        }
        self.fills += 1;
        let edits = &self.edits;
        if let Some(indices) = self.sector_edits.get(&key) {
            fill_of(&mut self.scratch, key[0], key[1], key[2], 0, indices.iter().map(|&i| &edits[i as usize]));
        } else {
            fill_of(&mut self.scratch, key[0], key[1], key[2], 0, std::iter::empty());
        }
        self.store_with_protect(key, protect_box);
    }

    /// Keeps what the scratch holds as a sector's cells. The longest unasked for of those kept as cells make room.
    fn store(&mut self, key: [i32; 3]) {
        self.store_with_protect(key, None);
    }

    fn store_with_protect(&mut self, key: [i32; 3], protect_box: Option<([i32; 3], [i32; 3])>) {
        let first = self.scratch.cells[0];
        self.charged |= self.scratch.cells.iter().any(|&k| charged(k));
        let uniform = self.scratch.cells.iter().all(|&k| k == first);
        if !uniform {
            if let Some((Kept::Cells(existing), stamp)) = self.kept.get_mut(&key) {
                existing.copy_from_slice(&self.scratch.cells);
                *stamp = self.asked;
                return;
            }
        }
        let kept = if uniform { Kept::Same(first) } else { Kept::Cells(self.scratch.cells.clone().into_boxed_slice()) };
        self.kept.insert(key, (kept, self.asked));
        self.evict_kept(Some(key), protect_box);
        if self.kept.len() > 4096 {
            // The one just stored stays, whatever it is: whoever asked for it reads it next (a sector all of one
            // kind, asked for after 4,096 others, was dropped here and the read then failed: #264, a survey).
            self.kept.retain(|k, kept| *k == key || matches!(kept.0, Kept::Cells(_)));
        }
    }

    /// One sector as the world stands, in the scratch.
    fn fill(&mut self, key: [i32; 3]) {
        self.keep(key);
        self.scratch.start_raw(key[0], key[1], key[2], 0);
        match &self.kept[&key].0 {
            Kept::Same(kind) => self.scratch.cells.fill(*kind),
            Kept::Cells(cells) => self.scratch.cells.copy_from_slice(cells),
        }
    }

    /// Fills one sector `(sx, sy, sz)` into `region`, returning `true` if a cold `fill_of` ran and `false` on a
    /// `kept` cache hit or unedited `city::span` sky/earth fast-skip.
    ///
    /// Callers iterate `(sz, sx)` outer, `sy` inner and pass a per-column `last_col` slot so `city::span(sx, sz, 0)`
    /// is computed lazily only on unedited `kept` cache misses and reused across vertical `sy` slices in the same
    /// column (zero `city::span` calls on warm `kept` hits or edited sectors).
    /// When `regather` is true, all-air sectors explicitly clear their previous cells in `region`.
    #[allow(clippy::too_many_arguments)]
    fn region_sector(
        &mut self,
        sx: i32,
        sy: i32,
        sz: i32,
        last_col: &mut Option<(i32, i32, (i32, i32))>,
        sbox: ([i32; 3], [i32; 3]),
        avoid_evict: bool,
        regather: bool,
        region: &mut Region,
    ) -> bool {
        let key = [sx, sy, sz];
        self.asked += 1;
        if let Some(kept) = self.kept.get_mut(&key) {
            kept.1 = self.asked;
            match &kept.0 {
                Kept::Same(0) => {
                    if regather {
                        region.take_cells(None, 0, sx, sy, sz);
                    }
                }
                Kept::Same(kind) => region.take_cells(None, *kind, sx, sy, sz),
                Kept::Cells(cells) => region.take_cells(Some(cells), 0, sx, sy, sz),
            }
            return false;
        }
        let edits = &self.edits;
        if let Some(indices) = self.sector_edits.get(&key) {
            fill_of(&mut self.scratch, sx, sy, sz, 0, indices.iter().map(|&i| &edits[i as usize]));
        } else {
            let span = match *last_col {
                Some((cx, cz, sp)) if cx == sx && cz == sz => sp,
                _ => {
                    #[cfg(test)]
                    tests::REGION_SPAN_CALLS.with(|c| c.set(c.get() + 1));
                    let sp = city::span(sx, sz, 0);
                    *last_col = Some((sx, sz, sp));
                    sp
                }
            };
            if sy > span.1 {
                if regather {
                    region.take_cells(None, 0, sx, sy, sz);
                }
                return false;
            }
            if sy < span.0 {
                region.take_cells(None, crate::kinds::kind(EARTH, crate::kinds::OWN), sx, sy, sz);
                return false;
            }
            fill_of(&mut self.scratch, sx, sy, sz, 0, std::iter::empty());
        }
        let first = self.scratch.cells[0];
        self.charged |= self.scratch.cells.iter().any(|&k| charged(k));
        if self.scratch.cells.iter().all(|&c| c == first) {
            self.kept.insert(key, (Kept::Same(first), self.asked));
            if self.kept.len() > self.keep_limit.saturating_mul(8).max(64) {
                self.evict_kept(Some(key), Some(sbox));
            }
            if first != 0 || regather {
                region.take_cells(None, first, sx, sy, sz);
            }
            return true;
        }
        let in_sbox = |k: &[i32; 3]| {
            k[0] >= sbox.0[0] && k[0] <= sbox.1[0]
                && k[1] >= sbox.0[1] && k[1] <= sbox.1[1]
                && k[2] >= sbox.0[2] && k[2] <= sbox.1[2]
        };
        // If the cache is already full of sectors belonging to THIS region (`sbox`), or while another
        // queued support job (`avoid_evict`) is waiting to read sectors `blast_stream` just warmed,
        // copy straight from `self.scratch.cells` instead of evicting hot sectors and thrashing `kept`.
        let cells_in_kept = self.kept.values().filter(|k| matches!(k.0, Kept::Cells(_))).count();
        let can_store = cells_in_kept < self.keep_limit
            || (!avoid_evict && self.kept.iter().any(|(k, v)| !in_sbox(k) && matches!(v.0, Kept::Cells(_))));
        if can_store {
            self.kept.insert(key, (Kept::Cells(self.scratch.cells.clone().into_boxed_slice()), self.asked));
            self.evict_kept(Some(key), Some(sbox));
            if let Some((Kept::Cells(cells), _)) = self.kept.get(&key) {
                region.take_cells(Some(cells), 0, sx, sy, sz);
            }
        } else {
            region.take_cells(Some(&self.scratch.cells), 0, sx, sy, sz);
        }
        true
    }

    /// The world as it stands in a box (see `Region::gather`).
    pub(crate) fn region(&mut self, low: [i32; 3], size: [usize; 3]) -> Region {
        let mut region = Region::new(low, size);
        if size[0] == 0 || size[1] == 0 || size[2] == 0 {
            return region;
        }
        let s = SIDE as i32;
        let sbox = (
            low.map(|v| v.div_euclid(s)),
            [
                (low[0] + size[0] as i32 - 1).div_euclid(s),
                (low[1] + size[1] as i32 - 1).div_euclid(s),
                (low[2] + size[2] as i32 - 1).div_euclid(s),
            ],
        );
        let mut last_col: Option<(i32, i32, (i32, i32))> = None;
        region.sectors(|sx, sy, sz, region| {
            self.region_sector(sx, sy, sz, &mut last_col, sbox, false, false, region);
        });
        region
    }

    /// Returns `true` if an identical blast already exists in `self.edits` with no subsequent filling edit
    /// overlapping `(lo, hi)`, meaning a repeated blast at the exact same spot cannot empty any cell.
    fn is_duplicate_blast(&self, at: [i32; 3], radius: i32, (lo, hi): ([i32; 3], [i32; 3])) -> bool {
        let Some(prev) = self.edits.iter().rposition(|e| {
            matches!(e, Edit::Ball { centre, radius: r, kind: 0 } if *centre == at && *r == radius)
        }) else {
            return false;
        };
        for i in prev + 1..self.edits.len() {
            let (a, b) = self.boxes[i];
            if (0..3).any(|k| a[k] >= hi[k] || b[k] <= lo[k]) {
                continue;
            }
            match &self.edits[i] {
                Edit::Ball { kind: 0, .. } => {}
                Edit::Runs(runs) | Edit::Rows(runs) if runs.iter().all(|r| r.kind == 0) => {}
                _ => return false,
            }
        }
        true
    }

    /// Updates a resident `Sector::Bits` in-place after cells in `key` were cleared to air (`0`),
    /// avoiding `forget()` + full `make()` rebuilds during physics steps and `far()`.
    fn sync_sector_after_clear(&mut self, key: [i32; 3], cells: &[Kind], x0: usize, x1: usize, y0: usize, y1: usize, z0: usize, z1: usize) {
        let Some(&slot) = self.sectors.get(&key) else { return };
        match &mut self.slots[slot as usize] {
            Sector::Air => {}
            Sector::Solid => {
                // Rare transition from uniform solid ground to carved sector: drop just this one slot so `make` rebuilds it lazily.
                self.sectors.remove(&key);
                self.slots[slot as usize] = Sector::Air;
                self.spare.push(slot);
                if self.last.0 == key {
                    self.last.0 = [i32::MIN; 3];
                }
            }
            Sector::Bits(bits, fuel, coarse) => {
                let mut dirty_blocks = [0u64; BLOCKS / 64];
                for y in y0..y1 {
                    for z in z0..z1 {
                        let row = at_cell(0, y, z);
                        for x in x0..x1 {
                            let i = row + x;
                            if cells[i] == 0 && (bits[i >> 6] >> (i & 63)) & 1 != 0 {
                                bits[i >> 6] &= !(1u64 << (i & 63));
                                fuel[i >> 6] &= !(1u64 << (i & 63));
                                if (coarse.built[i >> 6] >> (i & 63)) & 1 != 0 {
                                    coarse.built[i >> 6] &= !(1u64 << (i & 63));
                                    let b = Coarse::block(i);
                                    coarse.count[b] = coarse.count[b].saturating_sub(1);
                                }
                                let b = Coarse::block(i);
                                dirty_blocks[b >> 6] |= 1u64 << (b & 63);
                            }
                        }
                    }
                }
                for (w_idx, &word) in dirty_blocks.iter().enumerate() {
                    let mut m = word;
                    while m != 0 {
                        let bit = m.trailing_zeros() as usize;
                        m &= m - 1;
                        let b = (w_idx << 6) + bit;
                        let bx = (b % ACROSS) * support::BLOCK;
                        let bz = ((b / ACROSS) % ACROSS) * support::BLOCK;
                        let by = (b / (ACROSS * ACROSS)) * support::BLOCK;
                        let mut best: Kind = 0;
                        let mut best_rank = 0u32;
                        for dy in 0..support::BLOCK {
                            for dz in 0..support::BLOCK {
                                let row = at_cell(bx, by + dy, bz + dz);
                                for dx in 0..support::BLOCK {
                                    let k = cells[row + dx];
                                    if k != 0 {
                                        let rk = support::rank(k);
                                        if best == 0 || rk > best_rank {
                                            best = k;
                                            best_rank = rk;
                                        }
                                    }
                                }
                            }
                        }
                        coarse.kind[b] = best;
                    }
                }
            }
        }
    }

    /// Streams a blast directly across intersecting sectors WITHOUT allocating a 15 MB `before: Region` or 1 MB
    /// `emptied` bitset. Blasts cached `Kept::Cells` in-place, skips corner/air sectors, syncs resident `Sector::Bits`
    /// in-place, protects `protect_box` from cache eviction, and feeds every emptied cell directly into `on_hit`.
    /// When `record_at` is `Some(idx)`, inserts the `Edit::Ball` at `idx` and keeps affected sectors up to date.
    #[allow(clippy::too_many_arguments)]
    #[allow(clippy::too_many_arguments)]
    fn blast_stream(
        &mut self,
        at: [i32; 3],
        radius: i32,
        record_at: Option<usize>,
        protect_box: Option<([i32; 3], [i32; 3])>,
        skip_glass_only: bool,
        mut on_charged: impl FnMut([i32; 3]),
        mut on_emptied: impl FnMut([i32; 3], Kind, i64),
    ) {
        if radius <= 0 {
            if let Some(insert_at) = record_at {
                let edit = Edit::Ball { centre: at, radius, kind: 0 };
                let b = reach(&edit);
                let last = insert_at == self.edits.len();
                self.edits.insert(insert_at, edit);
                self.ours.insert(insert_at, false);
                self.boxes.insert(insert_at, b);
                self.index_edit(insert_at);
                self.push_latest(b);
                self.record_mutation(!last, b);
            }
            return;
        }
        let seed = crate::hash::hash(at[0], at[2], at[1] as u32);
        let bb = crate::scratch::BlastBounds::new(at, radius, seed);
        let edit = Edit::Ball { centre: at, radius, kind: 0 };
        let (lo, hi) = reach(&edit);
        let s = SIDE as i32;
        let r2_charged = (radius as i64).saturating_mul(radius as i64);
        let check_charged_r = radius as i64;
        // `Bodies::blast` ignores GLASS in `on_emptied` and records `Edit::Ball` in `self.edits`: uncached outer sectors
        // where only GLASS can break (beyond `max_non_glass_r2`) need zero `fill_of` work (100% bit-exact!).
        let max_non_glass_r2 = (0..crate::kinds::MATERIALS as usize)
            .filter(|&m| m != GLASS as usize)
            .map(|m| bb.max_r2[m])
            .max()
            .unwrap_or(0)
            .max(r2_charged);
        let sx0 = lo[0].div_euclid(s);
        let sx1 = (hi[0] - 1).div_euclid(s);
        let sy0 = lo[1].div_euclid(s);
        let sy1 = (hi[1] - 1).div_euclid(s);
        let sz0 = lo[2].div_euclid(s);
        let sz1 = (hi[2] - 1).div_euclid(s);

        let in_protect = |k: [i32; 3]| {
            protect_box.is_some_and(|(plo, phi)| {
                k[0] >= plo[0] && k[0] <= phi[0] && k[1] >= plo[1] && k[1] <= phi[1] && k[2] >= plo[2] && k[2] <= phi[2]
            })
        };

        for sy in sy0..=sy1 {
            let y_base = sy * s;
            let y0 = (lo[1] - y_base).clamp(0, s) as usize;
            let y1 = (hi[1] - y_base).clamp(0, s) as usize;
            let dy_box = if at[1] < y_base {
                (y_base - at[1]) as i64
            } else if at[1] > y_base + s - 1 {
                (at[1] - (y_base + s - 1)) as i64
            } else {
                0
            };
            let dy_box2 = dy_box * dy_box;
            if dy_box2 > bb.max_reach2 {
                continue;
            }
            for sz in sz0..=sz1 {
                let z_base = sz * s;
                let z0 = (lo[2] - z_base).clamp(0, s) as usize;
                let z1 = (hi[2] - z_base).clamp(0, s) as usize;
                let dz_box = if at[2] < z_base {
                    (z_base - at[2]) as i64
                } else if at[2] > z_base + s - 1 {
                    (at[2] - (z_base + s - 1)) as i64
                } else {
                    0
                };
                let dyz_box2 = dy_box2 + dz_box * dz_box;
                if dyz_box2 > bb.max_reach2 {
                    continue;
                }
                for sx in sx0..=sx1 {
                    let x_base = sx * s;
                    let dx_box = if at[0] < x_base {
                        (x_base - at[0]) as i64
                    } else if at[0] > x_base + s - 1 {
                        (at[0] - (x_base + s - 1)) as i64
                    } else {
                        0
                    };
                    let d2_box = dyz_box2 + dx_box * dx_box;
                    if d2_box > bb.max_reach2 {
                        continue;
                    }
                    let key = [sx, sy, sz];
                    let x0 = (lo[0] - x_base).clamp(0, s) as usize;
                    let x1 = (hi[0] - x_base).clamp(0, s) as usize;
                    if x0 >= x1 || y0 >= y1 || z0 >= z1 {
                        continue;
                    }

                    // Fast skip for known air or uniform out-of-range sectors.
                    if let Some((kept, _)) = self.kept.get(&key) {
                        match *kept {
                            Kept::Same(0) => continue,
                            Kept::Same(k0) => {
                                let m = material(k0) as usize;
                                if d2_box > bb.max_r2[m] && (!charged(k0) || d2_box > r2_charged) {
                                    continue;
                                }
                            }
                            Kept::Cells(_) => {}
                        }
                    } else if skip_glass_only && d2_box > max_non_glass_r2 && !self.sectors.contains_key(&key) {
                        continue;
                    } else if !self.sector_edits.contains_key(&key) {
                        let (first, last) = city::span(sx, sz, 0);
                        if sy > last {
                            continue;
                        }
                        if sy < first && d2_box > bb.max_r2[ROCK as usize].max(bb.max_r2[EARTH as usize]) {
                            continue;
                        }
                    }

                    // Fast path: sector is already `Kept::Cells` -> blast IN-PLACE without copying 512 KB to/from scratch!
                    let already_cells = matches!(self.kept.get(&key), Some((Kept::Cells(_), _)));
                    if already_cells && record_at.is_some() {
                        self.asked += 1;
                        let stamp = self.asked;
                        let mut changed = false;
                        if let Some((Kept::Cells(cells), st)) = self.kept.get_mut(&key) {
                            *st = stamp;
                            for y in y0..y1 {
                                let wy = (y_base + y as i32) as i64;
                                let dy = wy - bb.centre[1];
                                let dy2 = dy * dy;
                                if dy2 > bb.max_reach2 {
                                    continue;
                                }
                                for z in z0..z1 {
                                    let wz = (z_base + z as i32) as i64;
                                    let dz = wz - bb.centre[2];
                                    let dyz2 = dy2 + dz * dz;
                                    if dyz2 > bb.max_reach2 {
                                        continue;
                                    }
                                    let row = at_cell(0, y, z);
                                    for x in x0..x1 {
                                        let kind = cells[row + x];
                                        if kind == 0 {
                                            continue;
                                        }
                                        let wx = (x_base + x as i32) as i64;
                                        let dx = wx - bb.centre[0];
                                        let d2 = dyz2 + dx * dx;
                                        if charged(kind) && d2 <= r2_charged {
                                            on_charged([wx as i32, wy as i32, wz as i32]);
                                        }
                                        if bb.hits(wx, wy, wz, d2, kind) {
                                            cells[row + x] = 0;
                                            changed = true;
                                            on_emptied([wx as i32, wy as i32, wz as i32], kind, d2);
                                        }
                                    }
                                }
                            }
                        }
                        if changed {
                            if let Some((Kept::Cells(cells), _)) = self.kept.get(&key) {
                                // Sync resident Sector::Bits without cloning 512 KB (borrow cells via raw slice copy? No, split borrow!).
                                let all_air = cells.iter().all(|&k| k == 0);
                                if all_air {
                                    self.kept.insert(key, (Kept::Same(0), stamp));
                                    if let Some(&slot) = self.sectors.get(&key) {
                                        self.slots[slot as usize] = Sector::Air;
                                    }
                                } else if self.sectors.contains_key(&key) {
                                    self.scratch.cells.copy_from_slice(cells);
                                    let cells_tmp = std::mem::take(&mut self.scratch.cells);
                                    self.sync_sector_after_clear(key, &cells_tmp, x0, x1, y0, y1, z0, z1);
                                    self.scratch.cells = cells_tmp;
                                }
                            }
                        }
                        continue;
                    }

                    // Otherwise populate `self.scratch.cells` from `kept` or `fill_of`.
                    let was_kept = self.kept.contains_key(&key);
                    if let Some((kept, st)) = self.kept.get_mut(&key) {
                        self.asked += 1;
                        *st = self.asked;
                        self.scratch.start_raw(sx, sy, sz, 0);
                        match kept {
                            Kept::Same(k0) => self.scratch.cells.fill(*k0),
                            Kept::Cells(cells) => self.scratch.cells.copy_from_slice(cells),
                        }
                    } else {
                        let edits = &self.edits;
                        if let Some(indices) = self.sector_edits.get(&key) {
                            fill_of(&mut self.scratch, sx, sy, sz, 0, indices.iter().map(|&i| &edits[i as usize]));
                        } else {
                            fill_of(&mut self.scratch, sx, sy, sz, 0, std::iter::empty());
                        }
                        self.charged |= self.scratch.cells.iter().any(|&k| charged(k));
                    }

                    let mut changed = false;
                    for y in y0..y1 {
                        let wy = (y_base + y as i32) as i64;
                        let dy = wy - bb.centre[1];
                        let dy2 = dy * dy;
                        if dy2 > bb.max_reach2 {
                            continue;
                        }
                        let check_y_ch = dy.abs() <= check_charged_r;
                        for z in z0..z1 {
                            let wz = (z_base + z as i32) as i64;
                            let dz = wz - bb.centre[2];
                            let dyz2 = dy2 + dz * dz;
                            if dyz2 > bb.max_reach2 {
                                continue;
                            }
                            let row = at_cell(0, y, z);
                            for x in x0..x1 {
                                let kind = self.scratch.cells[row + x];
                                if kind == 0 {
                                    continue;
                                }
                                let wx = (x_base + x as i32) as i64;
                                let dx = wx - bb.centre[0];
                                let d2 = dyz2 + dx * dx;
                                if check_y_ch && charged(kind) && d2 <= r2_charged {
                                    on_charged([wx as i32, wy as i32, wz as i32]);
                                }
                                if bb.hits(wx, wy, wz, d2, kind) {
                                    if record_at.is_some() {
                                        self.scratch.cells[row + x] = 0;
                                    }
                                    changed = true;
                                    on_emptied([wx as i32, wy as i32, wz as i32], kind, d2);
                                }
                            }
                        }
                    }

                    if record_at.is_some() {
                        if changed {
                            // Only store in `kept` if already kept, uniform, or inside the upcoming `release_in` box,
                            // so outer glass-only sectors never evict hot inner sectors on phone (`keep_limit = 16`).
                            let first = self.scratch.cells[0];
                            let uniform = self.scratch.cells.iter().all(|&k| k == first);
                            if uniform || was_kept || in_protect(key) {
                                self.store_with_protect(key, protect_box);
                            }
                            if self.sectors.contains_key(&key) {
                                let cells_tmp = std::mem::take(&mut self.scratch.cells);
                                self.sync_sector_after_clear(key, &cells_tmp, x0, x1, y0, y1, z0, z1);
                                self.scratch.cells = cells_tmp;
                            }
                        } else if !was_kept {
                            // Cache uniform (zero-cost) or protected release-box sectors so `release_in` gets cache hits.
                            let first = self.scratch.cells[0];
                            let uniform = self.scratch.cells.iter().all(|&k| k == first);
                            if uniform || in_protect(key) {
                                self.store_with_protect(key, protect_box);
                            }
                        }
                    }
                }
            }
        }
        if let Some(insert_at) = record_at {
            let last = insert_at == self.edits.len();
            self.edits.insert(insert_at, edit);
            self.ours.insert(insert_at, false);
            self.boxes.insert(insert_at, (lo, hi));
            self.index_edit(insert_at);
            self.push_latest((lo, hi));
            self.record_mutation(!last, (lo, hi));
        }
    }

    /// Slow-path blast when an earlier `after` overlaps subsequent solver edits: diffs one 512 KB sector at a time
    /// instead of allocating two simultaneous 15.3 MB `Region`s, skips corner/air sectors, uses a single-pass
    /// fast-path on sectors with no post-`insert_at` edits, and keeps `protect_box` sectors cached for `release_in`.
    #[allow(clippy::too_many_arguments)]
    fn blast_stream_overlap(
        &mut self,
        at: [i32; 3],
        radius: i32,
        after: Option<usize>,
        protect_box: Option<([i32; 3], [i32; 3])>,
        mut on_charged: impl FnMut([i32; 3]),
        mut on_emptied: impl FnMut([i32; 3], Kind, i64),
    ) {
        let seed = crate::hash::hash(at[0], at[2], at[1] as u32);
        let bb = crate::scratch::BlastBounds::new(at, radius, seed);
        let edit = Edit::Ball { centre: at, radius, kind: 0 };
        let (lo, hi) = reach(&edit);
        let s = SIDE as i32;
        let r2_charged = (radius as i64).saturating_mul(radius as i64);
        let max_non_glass_r2 = (0..16)
            .filter(|&m| m != GLASS as usize)
            .map(|m| bb.max_r2[m])
            .max()
            .unwrap_or(0);
        let sx0 = lo[0].div_euclid(s);
        let sx1 = (hi[0] - 1).div_euclid(s);
        let sy0 = lo[1].div_euclid(s);
        let sy1 = (hi[1] - 1).div_euclid(s);
        let sz0 = lo[2].div_euclid(s);
        let sz1 = (hi[2] - 1).div_euclid(s);

        let mut insert_at = self.edits.len();
        if let Some(k) = after {
            let mut seen = 0;
            for (i, &o) in self.ours.iter().enumerate() {
                if o {
                    if seen == k {
                        insert_at = i;
                        break;
                    }
                    seen += 1;
                }
            }
        }
        let in_protect = |k: [i32; 3]| {
            protect_box.is_some_and(|(plo, phi)| {
                k[0] >= plo[0] && k[0] <= phi[0] && k[1] >= plo[1] && k[1] <= phi[1] && k[2] >= plo[2] && k[2] <= phi[2]
            })
        };

        self.push(edit, false, after);
        let mut before_cells: Vec<Kind> = Vec::new();
        for sy in sy0..=sy1 {
            let y_base = sy * s;
            let y0 = (lo[1] - y_base).clamp(0, s) as usize;
            let y1 = (hi[1] - y_base).clamp(0, s) as usize;
            let dy_box = if at[1] < y_base { (y_base - at[1]) as i64 } else if at[1] > y_base + s - 1 { (at[1] - (y_base + s - 1)) as i64 } else { 0 };
            let dy_box2 = dy_box * dy_box;
            if dy_box2 > bb.max_reach2 {
                continue;
            }
            for sz in sz0..=sz1 {
                let z_base = sz * s;
                let z0 = (lo[2] - z_base).clamp(0, s) as usize;
                let z1 = (hi[2] - z_base).clamp(0, s) as usize;
                let dz_box = if at[2] < z_base { (z_base - at[2]) as i64 } else if at[2] > z_base + s - 1 { (at[2] - (z_base + s - 1)) as i64 } else { 0 };
                let dyz_box2 = dy_box2 + dz_box * dz_box;
                if dyz_box2 > bb.max_reach2 {
                    continue;
                }
                for sx in sx0..=sx1 {
                    let x_base = sx * s;
                    let dx_box = if at[0] < x_base { (x_base - at[0]) as i64 } else if at[0] > x_base + s - 1 { (at[0] - (x_base + s - 1)) as i64 } else { 0 };
                    let d2_box = dyz_box2 + dx_box * dx_box;
                    if d2_box > bb.max_reach2 {
                        continue;
                    }
                    let x0 = (lo[0] - x_base).clamp(0, s) as usize;
                    let x1 = (hi[0] - x_base).clamp(0, s) as usize;
                    if x0 >= x1 || y0 >= y1 || z0 >= z1 {
                        continue;
                    }
                    let key = [sx, sy, sz];
                    // Skip uncached outer sectors where only glass is in blast reach (`Bodies::blast` ignores glass lumps).
                    if d2_box > max_non_glass_r2
                        && d2_box > r2_charged
                        && !self.kept.contains_key(&key)
                        && !self.sectors.contains_key(&key)
                    {
                        continue;
                    }
                    let has_later = self
                        .sector_edits
                        .get(&key)
                        .is_some_and(|indices| indices.iter().any(|&i| i as usize > insert_at));
                    let has_other_edits = self
                        .sector_edits
                        .get(&key)
                        .is_some_and(|indices| indices.iter().any(|&i| i as usize != insert_at));
                    if !has_other_edits {
                        let (first, last) = city::span(sx, sz, 0);
                        if sy > last {
                            continue;
                        }
                        if sy < first && d2_box > bb.max_r2[ROCK as usize].max(bb.max_r2[EARTH as usize]) {
                            continue;
                        }
                    }

                    if !has_later {
                        // Sector has no edits after `insert_at`: one single fill_of + direct BlastBounds pass!
                        let edits = &self.edits;
                        if let Some(indices) = self.sector_edits.get(&key) {
                            fill_of(
                                &mut self.scratch,
                                sx,
                                sy,
                                sz,
                                0,
                                indices.iter().filter(|&&i| i as usize != insert_at).map(|&i| &edits[i as usize]),
                            );
                        } else {
                            fill_of(&mut self.scratch, sx, sy, sz, 0, std::iter::empty());
                        }
                        for y in y0..y1 {
                            let wy = (y_base + y as i32) as i64;
                            let dy = wy - bb.centre[1];
                            let dy2 = dy * dy;
                            if dy2 > bb.max_reach2 { continue; }
                            for z in z0..z1 {
                                let wz = (z_base + z as i32) as i64;
                                let dz = wz - bb.centre[2];
                                let dyz2 = dy2 + dz * dz;
                                if dyz2 > bb.max_reach2 { continue; }
                                let row = at_cell(0, y, z);
                                for x in x0..x1 {
                                    let kind = self.scratch.cells[row + x];
                                    if kind == 0 { continue; }
                                    let wx = (x_base + x as i32) as i64;
                                    let dx = wx - bb.centre[0];
                                    let d2 = dyz2 + dx * dx;
                                    if charged(kind) && d2 <= r2_charged {
                                        on_charged([wx as i32, wy as i32, wz as i32]);
                                    }
                                    if bb.hits(wx, wy, wz, d2, kind) {
                                        self.scratch.cells[row + x] = 0;
                                        on_emptied([wx as i32, wy as i32, wz as i32], kind, d2);
                                    }
                                }
                            }
                        }
                        if in_protect(key) {
                            self.store_with_protect(key, protect_box);
                        }
                        continue;
                    }

                    // Sector genuinely has later edits overlapping `insert_at`: diff pre-push vs post-push once.
                    if before_cells.len() != CELLS {
                        before_cells.resize(CELLS, 0);
                    }
                    {
                        let edits = &self.edits;
                        if let Some(indices) = self.sector_edits.get(&key) {
                            fill_of(
                                &mut self.scratch,
                                sx,
                                sy,
                                sz,
                                0,
                                indices.iter().filter(|&&i| i as usize != insert_at).map(|&i| &edits[i as usize]),
                            );
                        } else {
                            fill_of(&mut self.scratch, sx, sy, sz, 0, std::iter::empty());
                        }
                        before_cells.copy_from_slice(&self.scratch.cells);
                    }
                    {
                        let edits = &self.edits;
                        if let Some(indices) = self.sector_edits.get(&key) {
                            fill_of(&mut self.scratch, sx, sy, sz, 0, indices.iter().map(|&i| &edits[i as usize]));
                        } else {
                            fill_of(&mut self.scratch, sx, sy, sz, 0, std::iter::empty());
                        }
                    }
                    for y in y0..y1 {
                        let wy = (y_base + y as i32) as i64;
                        let dy = wy - bb.centre[1];
                        let dy2 = dy * dy;
                        if dy2 > bb.max_reach2 { continue; }
                        for z in z0..z1 {
                            let wz = (z_base + z as i32) as i64;
                            let dz = wz - bb.centre[2];
                            let dyz2 = dy2 + dz * dz;
                            if dyz2 > bb.max_reach2 { continue; }
                            let row = at_cell(0, y, z);
                            for x in x0..x1 {
                                let kind = before_cells[row + x];
                                if kind == 0 {
                                    continue;
                                }
                                let wx = (x_base + x as i32) as i64;
                                let dx = wx - bb.centre[0];
                                let d2 = dyz2 + dx * dx;
                                if charged(kind) && d2 <= r2_charged {
                                    on_charged([wx as i32, wy as i32, wz as i32]);
                                }
                                if self.scratch.cells[row + x] == 0 {
                                    on_emptied([wx as i32, wy as i32, wz as i32], kind, d2);
                                }
                            }
                        }
                    }
                    if in_protect(key) {
                        self.store_with_protect(key, protect_box);
                    }
                }
            }
        }
    }

    /// One block of the world (`support::BLOCK` cells a side, at block coordinates `b`) as its sector's `Coarse` keeps
    /// it: what it is of (its strongest stuff; the ground's own if it is all ground; nothing if it is empty), and how
    /// many of its cells are built. Makes the sector if it is not yet made.
    #[inline]
    fn block(&mut self, b: [i32; 3]) -> (Kind, u8) {
        let slot = self.slot([b[0] >> 4, b[1] >> 4, b[2] >> 4]);
        match &self.slots[slot] {
            Sector::Air => (0, 0),
            Sector::Solid => (EARTH as Kind, 0),
            Sector::Bits(_, _, coarse) => {
                let i = (b[0] & 15) as usize + ACROSS * ((b[2] & 15) as usize + ACROSS * (b[1] & 15) as usize);
                (coarse.kind[i], coarse.count[i])
            }
        }
    }

    /// Makes up to `most` of the sectors a box reaches that are not yet made. Pins the box against
    /// `evict_sectors` until `blocks` consumes it so small phone caps never livelock a 100-sector `WIDE` box (#255).
    /// Returns how many it made, and whether all of the box's are now there.
    #[cfg(test)]
    fn ready(&mut self, low: [i32; 3], size: [usize; 3], most: usize) -> (usize, bool) {
        self.pinned_box = Some(Self::sector_box_of(low, size));
        let s = SIDE as i32;
        let mut made = 0;
        for sy in low[1].div_euclid(s)..=(low[1] + size[1] as i32 - 1).div_euclid(s) {
            for sz in low[2].div_euclid(s)..=(low[2] + size[2] as i32 - 1).div_euclid(s) {
                for sx in low[0].div_euclid(s)..=(low[0] + size[0] as i32 - 1).div_euclid(s) {
                    if let Some(&slot) = self.sectors.get(&[sx, sy, sz]) {
                        self.asked = self.asked.wrapping_add(1);
                        self.sector_stamps[slot as usize] = self.asked;
                        continue;
                    }
                    if made == most {
                        return (made, false);
                    }
                    self.slot([sx, sy, sz]);
                    made += 1;
                }
            }
        }
        (made, true)
    }

    /// A box of whole sectors, all of them made (`ready`), in blocks. Lazily builds any missing sector via `slot()`
    /// so it can never panic, then unpins the box and reclaims excess unpinned sectors back to steady-state caps (#255).
    #[cfg(test)]
    fn blocks(&mut self, low: [i32; 3], size: [usize; 3]) -> support::Blocks {
        self.pinned_box = Some(Self::sector_box_of(low, size));
        let (s, by) = (SIDE as i32, support::BLOCK);
        let mut region = Region::new(low, [size[0] / by, size[1] / by, size[2] / by]);
        let mut count = vec![0u8; region.cells.len()];
        for sy in 0..size[1] / SIDE {
            for sz in 0..size[2] / SIDE {
                for sx in 0..size[0] / SIDE {
                    let key = [low[0].div_euclid(s) + sx as i32, low[1].div_euclid(s) + sy as i32, low[2].div_euclid(s) + sz as i32];
                    let slot = match self.sectors.get(&key).copied() {
                        Some(slot) => slot as usize,
                        None => self.slot(key),
                    };
                    for y in 0..ACROSS {
                        for z in 0..ACROSS {
                            let to = region.at(sx * ACROSS, sy * ACROSS + y, sz * ACROSS + z);
                            let from = ACROSS * (z + ACROSS * y);
                            match &self.slots[slot] {
                                Sector::Air => {}
                                Sector::Solid => region.cells[to..to + ACROSS].fill(EARTH as Kind),
                                Sector::Bits(_, _, coarse) => {
                                    region.cells[to..to + ACROSS].copy_from_slice(&coarse.kind[from..from + ACROSS]);
                                    count[to..to + ACROSS].copy_from_slice(&coarse.count[from..from + ACROSS]);
                                }
                            }
                        }
                    }
                }
            }
        }
        self.pinned_box = None;
        self.evict_sectors(None);
        support::Blocks { region, count, by }
    }

    /// Downsamples one 64³ sector of cells into the `ACROSS × ACROSS × ACROSS` (`16³`) 4-cell block slice
    /// at `(dst_sx, dst_sy, dst_sz)` of `blocks`, matching `Ground::make` + `Ground::blocks` bit-for-bit (#541).
    fn downsample_cells_to_blocks4(
        cells: &[Kind],
        dst_sx: usize,
        dst_sy: usize,
        dst_sz: usize,
        r: &mut Region,
        count: &mut [u8],
    ) {
        let (mut any, mut all, mut any_built) = (false, true, false);
        for by in 0..ACROSS {
            for bz in 0..ACROSS {
                let to = r.at(dst_sx * ACROSS, dst_sy * ACROSS + by, dst_sz * ACROSS + bz);
                for bx in 0..ACROSS {
                    let mut best: Kind = 0;
                    let mut best_rk = 0u32;
                    let mut built = 0u8;
                    for dy in 0..support::BLOCK {
                        for dz in 0..support::BLOCK {
                            let row = at_cell(bx * support::BLOCK, by * support::BLOCK + dy, bz * support::BLOCK + dz);
                            for dx in 0..support::BLOCK {
                                let k = cells[row + dx];
                                if k != 0 {
                                    any = true;
                                    let rk = support::rank(k);
                                    if best == 0 || rk > best_rk {
                                        best = k;
                                        best_rk = rk;
                                    }
                                    if !support::is_ground(k) {
                                        built += 1;
                                        any_built = true;
                                    }
                                } else {
                                    all = false;
                                }
                            }
                        }
                    }
                    r.cells[to + bx] = best;
                    count[to + bx] = built;
                }
            }
        }
        if !any {
            return;
        }
        if all && !any_built {
            for by in 0..ACROSS {
                for bz in 0..ACROSS {
                    let to = r.at(dst_sx * ACROSS, dst_sy * ACROSS + by, dst_sz * ACROSS + bz);
                    r.cells[to..to + ACROSS].fill(EARTH as Kind);
                }
            }
        }
    }

    /// Samples one 64³ sector directly into a `by = 4` `support::Blocks` slice without allocating or pinning
    /// a 172 KB `Sector::Bits` slot (#541). When `overwrite` is true (re-sampling a mutated sector in place),
    /// air/ground branches explicitly clear any stale `cells`/`count` values from the previous sample.
    /// Returns `true` if a cold `fill_of` ran and `false` on a cache or span hit.
    fn sample_sector_blocks4(
        &mut self,
        key: [i32; 3],
        dst_sx: usize,
        dst_sy: usize,
        dst_sz: usize,
        overwrite: bool,
        blocks: &mut support::Blocks,
    ) -> bool {
        let r = &mut blocks.region;
        let count = &mut blocks.count;
        if let Some(&slot) = self.sectors.get(&key) {
            self.asked = self.asked.wrapping_add(1);
            self.sector_stamps[slot as usize] = self.asked;
            for y in 0..ACROSS {
                for z in 0..ACROSS {
                    let to = r.at(dst_sx * ACROSS, dst_sy * ACROSS + y, dst_sz * ACROSS + z);
                    let from = ACROSS * (z + ACROSS * y);
                    match &self.slots[slot as usize] {
                        Sector::Air => {
                            if overwrite {
                                r.cells[to..to + ACROSS].fill(0);
                                count[to..to + ACROSS].fill(0);
                            }
                        }
                        Sector::Solid => {
                            r.cells[to..to + ACROSS].fill(EARTH as Kind);
                            if overwrite {
                                count[to..to + ACROSS].fill(0);
                            }
                        }
                        Sector::Bits(_, _, coarse) => {
                            r.cells[to..to + ACROSS].copy_from_slice(&coarse.kind[from..from + ACROSS]);
                            count[to..to + ACROSS].copy_from_slice(&coarse.count[from..from + ACROSS]);
                        }
                    }
                }
            }
            return false;
        }
        let has_edits = self.sector_edits.contains_key(&key);
        if !has_edits {
            let (first, last) = city::span(key[0], key[2], 0);
            if key[1] > last {
                if overwrite {
                    for y in 0..ACROSS {
                        for z in 0..ACROSS {
                            let to = r.at(dst_sx * ACROSS, dst_sy * ACROSS + y, dst_sz * ACROSS + z);
                            r.cells[to..to + ACROSS].fill(0);
                            count[to..to + ACROSS].fill(0);
                        }
                    }
                }
                return false;
            }
            if key[1] < first {
                for y in 0..ACROSS {
                    for z in 0..ACROSS {
                        let to = r.at(dst_sx * ACROSS, dst_sy * ACROSS + y, dst_sz * ACROSS + z);
                        r.cells[to..to + ACROSS].fill(EARTH as Kind);
                        if overwrite {
                            count[to..to + ACROSS].fill(0);
                        }
                    }
                }
                return false;
            }
        }
        if let Some((kept, stamp)) = self.kept.get_mut(&key) {
            self.asked = self.asked.wrapping_add(1);
            *stamp = self.asked;
            match kept {
                Kept::Same(0) => {
                    if overwrite {
                        for y in 0..ACROSS {
                            for z in 0..ACROSS {
                                let to = r.at(dst_sx * ACROSS, dst_sy * ACROSS + y, dst_sz * ACROSS + z);
                                r.cells[to..to + ACROSS].fill(0);
                                count[to..to + ACROSS].fill(0);
                            }
                        }
                    }
                }
                Kept::Same(k) => {
                    let cell_kind = if support::is_ground(*k) { EARTH as Kind } else { *k };
                    let built = if support::is_ground(*k) { 0u8 } else { 64u8 };
                    for y in 0..ACROSS {
                        for z in 0..ACROSS {
                            let to = r.at(dst_sx * ACROSS, dst_sy * ACROSS + y, dst_sz * ACROSS + z);
                            r.cells[to..to + ACROSS].fill(cell_kind);
                            if built != 0 || overwrite {
                                count[to..to + ACROSS].fill(built);
                            }
                        }
                    }
                }
                Kept::Cells(cells) => {
                    Self::downsample_cells_to_blocks4(cells, dst_sx, dst_sy, dst_sz, r, count);
                }
            }
            return false;
        }
        self.fills += 1;
        let edits = &self.edits;
        if let Some(indices) = self.sector_edits.get(&key) {
            fill_of(&mut self.scratch, key[0], key[1], key[2], 0, indices.iter().map(|&i| &edits[i as usize]));
        } else {
            fill_of(&mut self.scratch, key[0], key[1], key[2], 0, std::iter::empty());
        }
        self.charged |= self.scratch.cells.iter().any(|&k| charged(k));
        Self::downsample_cells_to_blocks4(&self.scratch.cells, dst_sx, dst_sy, dst_sz, r, count);
        true
    }

    /// Samples vertical sectors `start_sy..sy_n` of one `(dst_sx, dst_sz)` column into `blocks` (`by = 8`),
    /// respecting `*budget_fills` strictly so at most `budget_fills` full 262k-cell `fill_of` calls occur per frame.
    /// Returns `(next_sy, did_work)` where `next_sy == sy_n` means the column finished, and `did_work == false`
    /// means the entire column was unedited air above `city::span` (free to skip).
    #[allow(clippy::too_many_arguments)]
    fn sample_col_coarse8(
        &mut self,
        base_sx: i32,
        base_sy: i32,
        base_sz: i32,
        dst_sx: usize,
        dst_sz: usize,
        start_sy: usize,
        sy_n: usize,
        budget_fills: &mut usize,
        blocks: &mut support::Blocks,
    ) -> (usize, bool) {
        const B8: usize = 8; // 64 / 8 blocks per sector axis
        let s = SIDE as i32;
        let r = &mut blocks.region;
        let count = &mut blocks.count;
        let mut unedited_bay_mask = 0u32;
        let mut bay_edits_mask = 0u32;
        let mut did_work = false;
        let mut next_sy = sy_n;
        let (first, last) = city::span(base_sx, base_sz, 0);

        for dst_sy in start_sy..sy_n {
            let key = [base_sx, base_sy + dst_sy as i32, base_sz];
            let indices_opt = self.sector_edits.get(&key);

            // 1. Already in `self.kept`: always exact (even when edited), downsample ignoring RUBBLE.
            if let Some((kept, _)) = self.kept.get(&key) {
                match kept {
                    Kept::Same(0) => {}
                    Kept::Same(k0) => {
                        did_work = true;
                        let built = if !support::is_ground(*k0) && !rubble(*k0) { 64u8 } else { 0u8 };
                        for by in 0..B8 {
                            for bz in 0..B8 {
                                let to = r.at(dst_sx * B8, dst_sy * B8 + by, dst_sz * B8 + bz);
                                r.cells[to..to + B8].fill(*k0);
                                count[to..to + B8].fill(built);
                            }
                        }
                    }
                    Kept::Cells(cells) => {
                        did_work = true;
                        Self::downsample_cells_to_coarse8(cells, dst_sx, dst_sy, dst_sz, r, count);
                    }
                }
                continue;
            }

            // Classify edits on this sector:
            // In Bay mode, blasts (`Edit::Ball { kind: 0 }`), air-clearing `Edit::Runs` (`kind == 0`), and pure
            // `RUBBLE` runs are all applied directly at `8x8x8` block resolution on top of `bay::column_built` with
            // ZERO 262k-cell `fill_of` calls! Only non-rubble solid fills / fine edits fall back to `fill_of`.
            let mut needs_full_fill = false;
            let mut has_bay_edits = false;
            if let Some(indices) = indices_opt {
                let (x0_s, y0_s, z0_s) = (key[0] * s, key[1] * s, key[2] * s);
                let (x1_s, y1_s, z1_s) = (x0_s + s - 1, y0_s + s - 1, z0_s + s - 1);
                for &ei in indices {
                    match &self.edits[ei as usize] {
                        Edit::Ball { centre, radius, kind: 0 } => {
                            let dx = if centre[0] < x0_s { (x0_s - centre[0]) as i64 } else if centre[0] > x1_s { (centre[0] - x1_s) as i64 } else { 0 };
                            let dy = if centre[1] < y0_s { (y0_s - centre[1]) as i64 } else if centre[1] > y1_s { (centre[1] - y1_s) as i64 } else { 0 };
                            let dz = if centre[2] < z0_s { (z0_s - centre[2]) as i64 } else if centre[2] > z1_s { (centre[2] - z1_s) as i64 } else { 0 };
                            let sr = (*radius as i64) * 24 / 16 + 4;
                            if dx * dx + dy * dy + dz * dz <= sr * sr {
                                if crate::bay::on() {
                                    has_bay_edits = true;
                                } else {
                                    needs_full_fill = true;
                                    break;
                                }
                            }
                        }
                        Edit::Runs(runs) | Edit::Rows(runs) if crate::bay::on() && !runs.is_empty() && runs.iter().all(|r| rubble(r.kind)) => {
                            // `TallFar` ignores RUBBLE when computing structural cross-sections.
                        }
                        Edit::Runs(runs) | Edit::Rows(runs) if crate::bay::on() && !runs.is_empty() && runs.iter().all(|r| r.kind == 0) => {
                            has_bay_edits = true;
                        }
                        Edit::Boxes(boxes) if crate::bay::on() && !boxes.is_empty() && boxes.iter().all(|b| b.kind == 0) => {
                            has_bay_edits = true;
                        }
                        _ => {
                            needs_full_fill = true;
                            break;
                        }
                    }
                }
            }

            // 2. Unedited or coarse-edited Bay sector: check span, then batch-sample Bay columns once.
            if !needs_full_fill {
                if key[1] > last {
                    continue;
                }
                if key[1] < first && !has_bay_edits {
                    for by in 0..B8 {
                        for bz in 0..B8 {
                            let to = r.at(dst_sx * B8, dst_sy * B8 + by, dst_sz * B8 + bz);
                            r.cells[to..to + B8].fill(EARTH as Kind);
                        }
                    }
                    continue;
                }
                if crate::bay::on() {
                    unedited_bay_mask |= 1u32 << dst_sy;
                    if has_bay_edits {
                        bay_edits_mask |= 1u32 << dst_sy;
                    }
                    continue;
                }
                if !has_bay_edits {
                    if let Some(&slot) = self.sectors.get(&key) {
                        match &self.slots[slot as usize] {
                            Sector::Air => {}
                            Sector::Solid => {
                                for by in 0..B8 {
                                    for bz in 0..B8 {
                                        let to = r.at(dst_sx * B8, dst_sy * B8 + by, dst_sz * B8 + bz);
                                        r.cells[to..to + B8].fill(EARTH as Kind);
                                    }
                                }
                            }
                            Sector::Bits(_, _, coarse) => {
                                did_work = true;
                                for by in 0..B8 {
                                    for bz in 0..B8 {
                                        let to = r.at(dst_sx * B8, dst_sy * B8 + by, dst_sz * B8 + bz);
                                        for bx in 0..B8 {
                                            let mut best: Kind = 0;
                                            let mut best_rk = 0u32;
                                            let mut built_cells = 0u32;
                                            for dy in 0..2 {
                                                for dz in 0..2 {
                                                    let base = ACROSS * (bz * 2 + dz + ACROSS * (by * 2 + dy));
                                                    for dx in 0..2 {
                                                        let cidx = base + bx * 2 + dx;
                                                        let k = coarse.kind[cidx];
                                                        if k != 0 {
                                                            let rk = support::rank(k);
                                                            if best == 0 || rk > best_rk {
                                                                best = k;
                                                                best_rk = rk;
                                                            }
                                                        }
                                                        built_cells += coarse.count[cidx] as u32;
                                                    }
                                                }
                                            }
                                            r.cells[to + bx] = best;
                                            count[to + bx] = (built_cells.div_ceil(8)).min(64) as u8;
                                        }
                                    }
                                }
                            }
                        }
                        continue;
                    }
                }
            }

            // 3. Structurally edited uncached (or uncached procedural city) sector: respect `budget_fills` strictly!
            if *budget_fills == 0 {
                next_sy = dst_sy;
                break;
            }
            *budget_fills -= 1;
            did_work = true;
            let edits = &self.edits;
            if let Some(indices) = self.sector_edits.get(&key) {
                fill_of(&mut self.scratch, key[0], key[1], key[2], 0, indices.iter().map(|&i| &edits[i as usize]));
            } else {
                fill_of(&mut self.scratch, key[0], key[1], key[2], 0, std::iter::empty());
            }
            Self::downsample_cells_to_coarse8(&self.scratch.cells, dst_sx, dst_sy, dst_sz, r, count);
        }

        // Batch-fill all unedited Bay `sy` layers in this column with fast 1-point center `bay::column_built`
        // (adding 2 extra diagonal corners only on ultra-tall >160 m sky spires so narrow tapered tips are never missed).
        if unedited_bay_mask != 0 {
            did_work = true;
            let spire_band = (base_sy + sy_n as i32) * s >= 1600 && last * s >= 1600;
            for bz in 0..B8 {
                let wz0 = base_sz * s + (bz as i32) * 8;
                for bx in 0..B8 {
                    let wx0 = base_sx * s + (bx as i32) * 8;
                    let (mut g, mut top, mut wall_kind) = crate::bay::column_built(wx0 + 4, wz0 + 4);
                    if spire_band {
                        for &(ox, oz) in &[(0i32, 0i32), (7, 7)] {
                            let (gi, ti, wk) = crate::bay::column_built(wx0 + ox, wz0 + oz);
                            g = g.min(gi);
                            if ti > top {
                                top = ti;
                            }
                            if wall_kind == 0 && wk != 0 {
                                wall_kind = wk;
                            }
                        }
                    }
                    let mut mask = unedited_bay_mask;
                    while mask != 0 {
                        let dst_sy = mask.trailing_zeros() as usize;
                        mask &= mask - 1;
                        let y_lo = (base_sy + dst_sy as i32) * s;
                        for by in 0..B8 {
                            let by0 = y_lo + (by as i32) * 8;
                            let by1 = by0 + 8;
                            let to = r.at(dst_sx * B8 + bx, dst_sy * B8 + by, dst_sz * B8 + bz);
                            if by1 <= g + 2 {
                                r.cells[to] = EARTH as Kind;
                            } else if top > g && by0 <= top {
                                let built_layers = (top.min(by1 - 1) - by0.max(g + 2) + 1).max(0) as u32;
                                if built_layers > 0 {
                                    r.cells[to] = if wall_kind != 0 { wall_kind } else { crate::kinds::kind(CONCRETE, crate::kinds::OWN) };
                                    count[to] = (built_layers * 8).min(64) as u8;
                                } else if by0 <= g + 1 {
                                    r.cells[to] = EARTH as Kind;
                                }
                            } else if by0 <= g + 1 {
                                r.cells[to] = EARTH as Kind;
                            }
                        }
                    }
                }
            }
            // Apply blasts and air-clearing `Edit::Runs` directly at `8x8x8` block resolution (0 `fill_of` calls!).
            let mut emask = bay_edits_mask;
            while emask != 0 {
                let dst_sy = emask.trailing_zeros() as usize;
                emask &= emask - 1;
                let key = [base_sx, base_sy + dst_sy as i32, base_sz];
                let Some(indices) = self.sector_edits.get(&key) else { continue };
                let (x_lo, y_lo, z_lo) = (key[0] * s, key[1] * s, key[2] * s);
                let (x_hi, y_hi, z_hi) = (x_lo + s, y_lo + s, z_lo + s);
                for &ei in indices {
                    match &self.edits[ei as usize] {
                        Edit::Ball { centre, radius, kind: 0 } => {
                            let dx_s = if centre[0] < x_lo { (x_lo - centre[0]) as i64 } else if centre[0] >= x_hi { (centre[0] - x_hi + 1) as i64 } else { 0 };
                            let dy_s = if centre[1] < y_lo { (y_lo - centre[1]) as i64 } else if centre[1] >= y_hi { (centre[1] - y_hi + 1) as i64 } else { 0 };
                            let dz_s = if centre[2] < z_lo { (z_lo - centre[2]) as i64 } else if centre[2] >= z_hi { (centre[2] - z_hi + 1) as i64 } else { 0 };
                            let sr = (*radius as i64) * 24 / 16 + 4;
                            if dx_s * dx_s + dy_s * dy_s + dz_s * dz_s > sr * sr {
                                continue;
                            }
                            let seed = crate::hash::hash(centre[0], centre[2], centre[1] as u32);
                            let bb = crate::scratch::BlastBounds::new(*centre, *radius, seed);
                            for by in 0..B8 {
                                let wy0 = y_lo + (by as i32) * 8;
                                let dy = ((wy0 + 4) as i64 - bb.centre[1]).abs().saturating_sub(4);
                                if dy * dy > bb.max_reach2 {
                                    continue;
                                }
                                for bz in 0..B8 {
                                    let wz0 = z_lo + (bz as i32) * 8;
                                    let dz = ((wz0 + 4) as i64 - bb.centre[2]).abs().saturating_sub(4);
                                    if dy * dy + dz * dz > bb.max_reach2 {
                                        continue;
                                    }
                                    let to = r.at(dst_sx * B8, dst_sy * B8 + by, dst_sz * B8 + bz);
                                    for bx in 0..B8 {
                                        let k = r.cells[to + bx];
                                        if k == 0 {
                                            continue;
                                        }
                                        let m = material(k) as usize;
                                        let wx0 = x_lo + (bx as i32) * 8;
                                        let dx = ((wx0 + 4) as i64 - bb.centre[0]).abs().saturating_sub(4);
                                        if dx * dx + dy * dy + dz * dz > bb.max_r2[m] {
                                            continue;
                                        }
                                        // Sample 8 sub-octant centers (`+2, +6`) for accurate partial block erosion.
                                        let mut kept_oct = 0u32;
                                        for &oy in &[2i32, 6] {
                                            let wy = (wy0 + oy) as i64;
                                            let ddy = wy - bb.centre[1];
                                            let ddy2 = ddy * ddy;
                                            for &oz in &[2i32, 6] {
                                                let wz = (wz0 + oz) as i64;
                                                let ddz = wz - bb.centre[2];
                                                let ddyz2 = ddy2 + ddz * ddz;
                                                for &ox in &[2i32, 6] {
                                                    let wx = (wx0 + ox) as i64;
                                                    let ddx = wx - bb.centre[0];
                                                    let d2 = ddyz2 + ddx * ddx;
                                                    if !bb.hits(wx, wy, wz, d2, k) {
                                                        kept_oct += 1;
                                                    }
                                                }
                                            }
                                        }
                                        if kept_oct == 0 {
                                            r.cells[to + bx] = 0;
                                            count[to + bx] = 0;
                                        } else if kept_oct < 8 {
                                            count[to + bx] = ((count[to + bx] as u32 * kept_oct) / 8) as u8;
                                        }
                                    }
                                }
                            }
                        }
                        Edit::Runs(runs) | Edit::Rows(runs) if !runs.is_empty() && runs.first().is_some_and(|r0| r0.kind == 0) => {
                            let first_i = runs.partition_point(|rr| rr.y < y_lo);
                            let last_i = runs.partition_point(|rr| rr.y < y_hi);
                            let slice = if first_i <= last_i { &runs[first_i..last_i] } else { runs.as_slice() };
                            let coarse_stride = runs.len() >= 64;
                            for rr in slice {
                                if rr.kind != 0 {
                                    continue;
                                }
                                if coarse_stride && ((rr.y & 7) != 4 || (rr.z & 7) != 4) {
                                    continue;
                                }
                                if rr.z < z_lo || rr.z >= z_hi || rr.x1 <= x_lo || rr.x0 >= x_hi {
                                    continue;
                                }
                                let by = ((rr.y - y_lo) >> 3) as usize;
                                let bz = ((rr.z - z_lo) >> 3) as usize;
                                let bx0 = ((rr.x0.max(x_lo) - x_lo) >> 3) as usize;
                                let bx1 = (((rr.x1.min(x_hi) - x_lo + 7) >> 3) as usize).min(B8);
                                let to = r.at(dst_sx * B8, dst_sy * B8 + by, dst_sz * B8 + bz);
                                if coarse_stride {
                                    for bx in bx0..bx1 {
                                        r.cells[to + bx] = 0;
                                        count[to + bx] = 0;
                                    }
                                } else {
                                    for bx in bx0..bx1 {
                                        let rx0 = rr.x0.max(x_lo + (bx as i32) * 8);
                                        let rx1 = rr.x1.min(x_lo + (bx as i32) * 8 + 8);
                                        if rx0 < rx1 {
                                            let sub = (((rx1 - rx0) as u32) + 7) >> 3;
                                            let c = count[to + bx].saturating_sub(sub as u8);
                                            count[to + bx] = c;
                                            if c == 0 && !support::is_ground(r.cells[to + bx]) {
                                                r.cells[to + bx] = 0;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        Edit::Boxes(boxes) => {
                            for b in boxes {
                                if b.kind != 0 || b.x1 <= x_lo || b.x0 >= x_hi || b.y1 <= y_lo || b.y0 >= y_hi || b.z1 <= z_lo || b.z0 >= z_hi {
                                    continue;
                                }
                                let bx0 = ((b.x0.max(x_lo) - x_lo) >> 3) as usize;
                                let bx1 = (((b.x1.min(x_hi) - x_lo + 7) >> 3) as usize).min(B8);
                                let by0 = ((b.y0.max(y_lo) - y_lo) >> 3) as usize;
                                let by1 = (((b.y1.min(y_hi) - y_lo + 7) >> 3) as usize).min(B8);
                                let bz0 = ((b.z0.max(z_lo) - z_lo) >> 3) as usize;
                                let bz1 = (((b.z1.min(z_hi) - z_lo + 7) >> 3) as usize).min(B8);
                                for by in by0..by1 {
                                    let block_y0 = y_lo + (by as i32) * 8;
                                    // Clear block when the box clears its upper portion (including ground-straddling boxes starting at `col_ground + 2`).
                                    if b.y1 < block_y0 + 6 {
                                        continue;
                                    }
                                    for bz in bz0..bz1 {
                                        let to = r.at(dst_sx * B8, dst_sy * B8 + by, dst_sz * B8 + bz);
                                        for bx in bx0..bx1 {
                                            r.cells[to + bx] = 0;
                                            count[to + bx] = 0;
                                        }
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        (next_sy, did_work)
    }

    fn downsample_cells_to_coarse8(
        cells: &[Kind],
        dst_sx: usize,
        dst_sy: usize,
        dst_sz: usize,
        r: &mut Region,
        count: &mut [u8],
    ) {
        const B8: usize = 8;
        for by in 0..B8 {
            for bz in 0..B8 {
                let to = r.at(dst_sx * B8, dst_sy * B8 + by, dst_sz * B8 + bz);
                for bx in 0..B8 {
                    let mut best: Kind = 0;
                    let mut best_rk = 0u32;
                    let mut built = 0u32;
                    // Every cell, not every second one: a floor or a wall one cell thick at an odd place was not seen,
                    // and was left standing in the air when the tower round it came down (#254). The count is the
                    // built cells over eight, as the blocks' own counts are added up (`count` 0..=64).
                    for dy in 0..8 {
                        for dz in 0..8 {
                            let row = at_cell(bx * 8, by * 8 + dy, bz * 8 + dz);
                            for dx in 0..8 {
                                let k = cells[row + dx];
                                if k == 0 {
                                    continue;
                                }
                                let rk = support::rank(k);
                                if best == 0 || rk > best_rk {
                                    best = k;
                                    best_rk = rk;
                                }
                                if !support::is_ground(k) && !rubble(k) {
                                    built += 1;
                                }
                            }
                        }
                    }
                    r.cells[to + bx] = best;
                    count[to + bx] = built.div_ceil(8).min(64) as u8;
                }
            }
        }
    }

    #[inline]
    fn box_hits_col(&self, x: i32, z: i32, y0: i32, y1: i32) -> bool {
        let Some(indices) = self.col_edits.get(&[x >> 6, z >> 6]) else {
            return false;
        };
        indices.iter().any(|&i| {
            let (a, b) = self.boxes[i as usize];
            if !(a[0] <= x && x < b[0] && a[2] <= z && z < b[2] && a[1] <= y1 && y0 < b[1]) {
                return false;
            }
            if let Edit::Ball { centre, radius, kind: 0 } = &self.edits[i as usize] {
                let reach = (*radius as i64) * 44 / 16 + 1;
                let dx = (x - centre[0]) as i64;
                let dz = (z - centre[2]) as i64;
                let dy = if centre[1] < y0 {
                    (y0 - centre[1]) as i64
                } else if centre[1] > y1 {
                    (centre[1] - y1) as i64
                } else {
                    0
                };
                if dx * dx + dy * dy + dz * dz > reach * reach {
                    return false;
                }
            }
            true
        })
    }

    #[inline]
    pub(crate) fn has_edit_in_box(&self, lo: [i32; 3], hi: [i32; 3]) -> bool {
        self.boxes.iter().any(|(a, b)| (0..3).all(|i| a[i] < hi[i] && b[i] > lo[i]))
    }

    #[cfg(test)]
    pub(crate) fn kept_count(&self) -> usize {
        self.kept.len()
    }

    fn make(&mut self, key: [i32; 3]) -> Sector {
        // Far under the ground or over the roofs nothing needs making, unless an edit reached there.
        let (first, last) = city::span(key[0], key[2], 0);
        let has_edits = self.sector_edits.contains_key(&key);
        if (key[1] < first || key[1] > last) && !has_edits {
            return if key[1] < first { Sector::Solid } else { Sector::Air };
        }
        if let Some((kept, _)) = self.kept.get(&key) {
            match kept {
                Kept::Same(0) => return Sector::Air,
                Kept::Same(k) if burns(material(*k)).0 == 0 && support::is_ground(*k) => return Sector::Solid,
                Kept::Same(k) => {
                    self.scratch.start_raw(key[0], key[1], key[2], 0);
                    self.scratch.cells.fill(*k);
                }
                Kept::Cells(cells) => {
                    self.scratch.start_raw(key[0], key[1], key[2], 0);
                    self.scratch.cells.copy_from_slice(cells);
                }
            }
        } else {
            self.fills += 1;
            let edits = &self.edits;
            if let Some(indices) = self.sector_edits.get(&key) {
                fill_of(&mut self.scratch, key[0], key[1], key[2], 0, indices.iter().map(|&i| &edits[i as usize]));
            } else {
                fill_of(&mut self.scratch, key[0], key[1], key[2], 0, std::iter::empty());
            }
            self.charged |= self.scratch.cells.iter().any(|&k| charged(k));
        }
        // Fast pre-check: cleared skyscraper sectors are 100% air — avoid allocating 172 KB of Bits+Fuel+Coarse just to discard it.
        if !self.scratch.cells.iter().any(|&k| k != 0) {
            return Sector::Air;
        }
        let mut bits = Box::new([0u64; CELLS / 64]);
        let mut fuel = Box::new([0u64; CELLS / 64]);
        let mut coarse = Coarse::new(0);
        let (mut any, mut all, mut built) = (false, true, false);
        for (i, &kind) in self.scratch.cells.iter().enumerate() {
            if kind != 0 {
                bits[i >> 6] |= 1 << (i & 63);
                let b = Coarse::block(i);
                if coarse.kind[b] == 0 || support::rank(kind) > support::rank(coarse.kind[b]) {
                    coarse.kind[b] = kind;
                }
                if !support::is_ground(kind) {
                    coarse.built[i >> 6] |= 1 << (i & 63);
                    coarse.count[b] += 1;
                    built = true;
                }
                let mat = material(kind);
                if burns(mat).0 != 0 {
                    coarse.sorted(i, mat);
                    fuel[i >> 6] |= 1 << (i & 63);
                }
                any = true;
            } else {
                all = false;
            }
        }
        // A sector that is all ground is under the ground: nothing there burns. One solid with something built (the
        // inside of a big building filled to its walls) is kept as it is, or every question asked in blocks would take
        // it for earth, and a cut through the building would leave its top held by its own middle.
        if !any { Sector::Air } else if all && !built { Sector::Solid } else { Sector::Bits(bits, fuel, coarse) }
    }

    /// Where a sector is kept, made if it is not yet.
    #[inline]
    fn slot(&mut self, key: [i32; 3]) -> usize {
        if key == self.last.0 {
            return self.last.1 as usize;
        }
        self.asked = self.asked.wrapping_add(1);
        let stamp = self.asked;
        let slot = match self.sectors.get(&key) {
            Some(&slot) => {
                self.sector_stamps[slot as usize] = stamp;
                slot
            }
            None => {
                let made = self.make(key);
                let is_bits = matches!(made, Sector::Bits(_, _, _));
                let slot = match self.spare.pop() {
                    Some(slot) => {
                        self.slots[slot as usize] = made;
                        self.sector_stamps[slot as usize] = stamp;
                        slot
                    }
                    None => {
                        self.slots.push(made);
                        self.sector_stamps.push(stamp);
                        self.slots.len() as u32 - 1
                    }
                };
                self.sectors.insert(key, slot);
                if is_bits || self.sectors.len() > self.sector_bits_limit().saturating_mul(8) {
                    self.evict_sectors(Some(key));
                }
                slot
            }
        };
        self.last = (key, slot);
        slot as usize
    }

    /// Drops `y` quickly through known `Sector::Air` sectors (64 cells at a time) while above `floor`.
    #[inline]
    fn skip_air_down(&mut self, x: i32, mut y: i32, z: i32, floor: i32) -> i32 {
        while y > floor {
            let sy = (y - 1) >> 6;
            let key = [x >> 6, sy, z >> 6];
            if let Some(&slot) = self.sectors.get(&key) {
                if matches!(self.slots[slot as usize], Sector::Air) {
                    let bottom = sy << 6;
                    y = bottom.max(floor);
                    continue;
                }
            } else if crate::bay::on() && !self.box_hits_col(x, z, floor, y - 1) {
                let (_, last) = city::span(key[0], key[2], 0);
                if sy > last {
                    y = ((last + 1) << 6).max(floor);
                    continue;
                }
            }
            break;
        }
        y
    }

    #[inline]
    pub fn solid(&mut self, x: i32, y: i32, z: i32) -> bool {
        let key = [x >> 6, y >> 6, z >> 6];
        let slot = if key == self.last.0 {
            Some(self.last.1 as usize)
        } else if let Some(&s) = self.sectors.get(&key) {
            self.asked = self.asked.wrapping_add(1);
            self.sector_stamps[s as usize] = self.asked;
            self.last = (key, s);
            Some(s as usize)
        } else if crate::bay::on() && !self.box_hits_col(x, z, y, y) {
            return crate::bay::solid_single(x, y, z);
        } else {
            None
        };
        let slot = slot.unwrap_or_else(|| self.slot(key));
        match &self.slots[slot] {
            Sector::Air => false,
            Sector::Solid => true,
            Sector::Bits(bits, _, _) => {
                let i = at((x & 63) as usize, (y & 63) as usize, (z & 63) as usize);
                bits[i >> 6] >> (i & 63) & 1 != 0
            }
        }
    }

    /// Samples a 3D strided grid of solidity flags (`0` air, `1` solid) at world cells
    /// `(ox + ix * step, oy + iy * step, oz + iz * step)` for `ix in 0..nx, iz in 0..nz, iy in 0..ny`,
    /// writing `out[ix + nx * (iz + nz * iy)]`.
    ///
    /// Iterates sector-by-sector (`64³`) so each overlapping sector is visited at most once and never
    /// touches the 512 KB `Ground::kept` cache. Unedited Bay sectors answer directly via `bay::solid_single`
    /// in column-major `(iz, ix, iy)` order to hit `SOLID_CACHE` without allocating `Sector::Bits` slots.
    pub fn sample_solid_box(
        &mut self,
        ox: i32,
        oy: i32,
        oz: i32,
        step: i32,
        nx: usize,
        ny: usize,
        nz: usize,
        out: &mut Vec<u8>,
    ) {
        out.clear();
        if step <= 0 || nx == 0 || ny == 0 || nz == 0 {
            return;
        }
        let Some(total) = nx.checked_mul(ny).and_then(|v| v.checked_mul(nz)) else {
            return;
        };
        if total > 262_144 {
            return;
        }
        if out.capacity() > 65_536 && total <= 32_768 {
            out.shrink_to(32_768);
        }
        out.resize(total, 0);

        let step64 = step as i64;
        let axis_range = |o: i32, n: usize, s: i32| -> Option<(usize, usize)> {
            let o64 = o as i64;
            let lo = (s as i64) << 6;
            let hi = lo + 63;
            if hi < o64 {
                return None;
            }
            let i0 = if lo <= o64 { 0 } else { ((lo - o64 + step64 - 1) / step64) as usize };
            let i1 = (((hi - o64) / step64) as usize).min(n - 1);
            (i0 <= i1).then_some((i0, i1))
        };

        let x_max = (ox as i64 + (nx as i64 - 1) * step64) as i32;
        let y_max = (oy as i64 + (ny as i64 - 1) * step64) as i32;
        let z_max = (oz as i64 + (nz as i64 - 1) * step64) as i32;
        let (sx0, sx1) = (ox >> 6, x_max >> 6);
        let (sy0, sy1) = (oy >> 6, y_max >> 6);
        let (sz0, sz1) = (oz >> 6, z_max >> 6);
        let plane = nx * nz;
        let bay_on = crate::bay::on();

        for sy in sy0..=sy1 {
            let Some((iy0, iy1)) = axis_range(oy, ny, sy) else { continue };
            for sz in sz0..=sz1 {
                let Some((iz0, iz1)) = axis_range(oz, nz, sz) else { continue };
                for sx in sx0..=sx1 {
                    let Some((ix0, ix1)) = axis_range(ox, nx, sx) else { continue };
                    let key = [sx, sy, sz];
                    let existing = if key == self.last.0 {
                        Some(self.last.1 as usize)
                    } else if let Some(&s) = self.sectors.get(&key) {
                        self.asked = self.asked.wrapping_add(1);
                        self.sector_stamps[s as usize] = self.asked;
                        self.last = (key, s);
                        Some(s as usize)
                    } else {
                        None
                    };

                    if existing.is_none() && bay_on && !self.sector_edits.contains_key(&key) {
                        // Column-major order keeps `bay::SOLID_CACHE` hot for every vertical sample.
                        for iz in iz0..=iz1 {
                            let wz = oz + (iz as i32) * step;
                            let z_off = iz * nx;
                            for ix in ix0..=ix1 {
                                let wx = ox + (ix as i32) * step;
                                let col_off = z_off + ix;
                                for iy in iy0..=iy1 {
                                    let wy = oy + (iy as i32) * step;
                                    if crate::bay::solid_single(wx, wy, wz) {
                                        out[iy * plane + col_off] = 1;
                                    }
                                }
                            }
                        }
                        continue;
                    }

                    let slot = existing.unwrap_or_else(|| self.slot(key));
                    match &self.slots[slot] {
                        Sector::Air => {}
                        Sector::Solid => {
                            for iy in iy0..=iy1 {
                                let y_off = iy * plane;
                                for iz in iz0..=iz1 {
                                    let row = y_off + iz * nx;
                                    out[row + ix0..=row + ix1].fill(1);
                                }
                            }
                        }
                        Sector::Bits(bits, _, _) => {
                            for iy in iy0..=iy1 {
                                let ly = ((oy + (iy as i32) * step) & 63) as usize;
                                let y_off = iy * plane;
                                for iz in iz0..=iz1 {
                                    let lz = ((oz + (iz as i32) * step) & 63) as usize;
                                    let row = y_off + iz * nx;
                                    for ix in ix0..=ix1 {
                                        let lx = ((ox + (ix as i32) * step) & 63) as usize;
                                        let i = at(lx, ly, lz);
                                        if (bits[i >> 6] >> (i & 63)) & 1 != 0 {
                                            out[row + ix] = 1;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    /// Whether the cell is there and is of something that burns. As quick as `solid`: a fire asks it of every neighbour.
    #[inline]
    pub fn fuel(&mut self, x: i32, y: i32, z: i32) -> bool {
        let slot = self.slot([x >> 6, y >> 6, z >> 6]);
        match &self.slots[slot] {
            Sector::Bits(_, fuel, _) => {
                let i = at((x & 63) as usize, (y & 63) as usize, (z & 63) as usize);
                fuel[i >> 6] >> (i & 63) & 1 != 0
            }
            _ => false,
        }
    }

    /// What the cell is made of, if it is there and is of something that burns; nothing (0) if not. As quick as
    /// `fuel`. A fire asked `kind` of each neighbour that could burn, and a street on fire burns in more sectors than
    /// are kept whole: while it also came down, every such asking made a sector again from thousands of edits, and
    /// one call of the solver took 9 to 15 s.
    #[inline]
    pub fn fuel_stuff(&mut self, x: i32, y: i32, z: i32) -> u8 {
        if !self.fuel(x, y, z) {
            return 0;
        }
        let slot = self.slot([x >> 6, y >> 6, z >> 6]);
        let Sector::Bits(_, _, coarse) = &self.slots[slot] else { return 0 };
        let i = at((x & 63) as usize, (y & 63) as usize, (z & 63) as usize);
        FUELS[(coarse.sort[0][i >> 6] >> (i & 63) & 1 | (coarse.sort[1][i >> 6] >> (i & 63) & 1) << 1) as usize]
    }

    /// What the cell is made of, without allocating or evicting 512 KB `Ground::kept` sectors (#307).
    /// On unedited procedural town columns, treats the top surface and its unedited 1-cell street riser face (`cy == g - 1`
    /// while `y = g` above it is unedited) as `city::top` so tilted suspension rays never drop to subsurface `EARTH`, while
    /// crater floors exposed by clearing `y = g` read `EARTH` consistently whether `kept` is warm or cold.
    /// Otherwise reads warm `self.kept` when present, or scans only edits in `sector_edits[key]` whose AABB covers
    /// `(cx, cy, cz)` in reverse order before falling back to the procedural surface.
    pub(crate) fn live_kind_no_alloc(&mut self, cx: i32, cy: i32, cz: i32) -> Kind {
        let bay = crate::bay::on();
        let has_col_edit = self.box_hits_col(cx, cz, cy, cy);
        if !has_col_edit {
            if bay {
                let key = [cx >> 6, cy >> 6, cz >> 6];
                if let Some(kept) = self.kept.get_mut(&key) {
                    self.asked = self.asked.wrapping_add(1);
                    kept.1 = self.asked;
                    return match &kept.0 {
                        Kept::Same(kind) => *kind,
                        Kept::Cells(cells) => cells[at((cx & 63) as usize, (cy & 63) as usize, (cz & 63) as usize)],
                    };
                }
                return crate::bay::kind_single(cx, cy, cz);
            }
            let g = crate::city::ground(cx, cz);
            if cy > g + 2 {
                return crate::kinds::kind(CONCRETE, crate::kinds::OWN);
            }
            if cy >= g {
                return crate::city::top(cx, cz);
            }
            // A 1-cell street riser face (`cy == g - 1`) counts as street surface only when the surface cell `(cx, g, cz)`
            // directly above it is still unedited; when an edit or blast clears `y = g`, the exposed crater floor is `EARTH`.
            if cy == g - 1 && !self.box_hits_col(cx, cz, g, g) {
                return crate::city::top(cx, cz);
            }
        }
        let key = [cx >> 6, cy >> 6, cz >> 6];
        if let Some(kept) = self.kept.get_mut(&key) {
            self.asked = self.asked.wrapping_add(1);
            kept.1 = self.asked;
            return match &kept.0 {
                Kept::Same(kind) => *kind,
                Kept::Cells(cells) => cells[at((cx & 63) as usize, (cy & 63) as usize, (cz & 63) as usize)],
            };
        }
        let mut base: Option<(usize, Kind)> = None;
        let mut saw_blast = false;
        if has_col_edit {
            if let Some(indices) = self.sector_edits.get(&key) {
                for (pos, &idx) in indices.iter().enumerate().rev() {
                    let i = idx as usize;
                    let (lo, hi) = self.boxes[i];
                    if cx < lo[0] || cx >= hi[0] || cy < lo[1] || cy >= hi[1] || cz < lo[2] || cz >= hi[2] {
                        continue;
                    }
                    match &self.edits[i] {
                        Edit::Runs(runs) | Edit::Rows(runs) => {
                            if let Some(r) = runs.iter().rev().find(|r| r.y == cy && r.z == cz && r.x0 <= cx && cx < r.x1) {
                                base = Some((pos, crate::scratch::plain(r.kind)));
                                break;
                            }
                        }
                        Edit::Boxes(boxes) => {
                            if let Some(bx) = boxes.iter().rev().find(|b| {
                                b.x0 <= cx && cx < b.x1 && b.y0 <= cy && cy < b.y1 && b.z0 <= cz && cz < b.z1
                            }) {
                                base = Some((pos, crate::scratch::plain(bx.kind)));
                                break;
                            }
                        }
                        Edit::Ball { centre, radius, kind: 0 } => {
                            if *radius > 0 {
                                let reach = (*radius as i64) * 44 / 16 + 1;
                                let dx = (cx as i64).saturating_sub(centre[0] as i64);
                                let dy = (cy as i64).saturating_sub(centre[1] as i64);
                                let dz = (cz as i64).saturating_sub(centre[2] as i64);
                                let d2 = dx.saturating_mul(dx).saturating_add(dy.saturating_mul(dy)).saturating_add(dz.saturating_mul(dz));
                                if d2 <= reach.saturating_mul(reach) {
                                    saw_blast = true;
                                }
                            }
                        }
                        Edit::Ball { centre, radius, kind } => {
                            if *radius >= 0 {
                                let dx = (cx as i64).saturating_sub(centre[0] as i64);
                                let dy = (cy as i64).saturating_sub(centre[1] as i64);
                                let dz = (cz as i64).saturating_sub(centre[2] as i64);
                                let r = *radius as i64;
                                let d2 = dx.saturating_mul(dx).saturating_add(dy.saturating_mul(dy)).saturating_add(dz.saturating_mul(dz));
                                if d2 <= r.saturating_mul(r) {
                                    base = Some((pos, crate::scratch::plain(*kind)));
                                    break;
                                }
                            }
                        }
                        Edit::Fine(..) => {}
                    }
                }
            }
        }
        let (start_pos, mut k) = match base {
            Some((pos, kind)) => (pos + 1, kind),
            None => {
                let proc_kind = if bay {
                    crate::bay::kind_single(cx, cy, cz)
                } else {
                    let g = crate::city::ground(cx, cz);
                    if cy > g + 2 {
                        crate::kinds::kind(CONCRETE, crate::kinds::OWN)
                    } else if cy >= g {
                        crate::city::top(cx, cz)
                    } else {
                        crate::kinds::kind(EARTH, crate::kinds::OWN)
                    }
                };
                (0, proc_kind)
            }
        };
        if saw_blast && k != 0 {
            if let Some(indices) = self.sector_edits.get(&key) {
                for &idx in &indices[start_pos..] {
                    let i = idx as usize;
                    let (lo, hi) = self.boxes[i];
                    if cx < lo[0] || cx >= hi[0] || cy < lo[1] || cy >= hi[1] || cz < lo[2] || cz >= hi[2] {
                        continue;
                    }
                    if let Edit::Ball { centre, radius, kind: 0 } = &self.edits[i] {
                        if *radius > 0 {
                            let bb = crate::scratch::BlastBounds::new(*centre, *radius, crate::scratch::lumps(centre));
                            let dx = (cx as i64).saturating_sub(centre[0] as i64);
                            let dy = (cy as i64).saturating_sub(centre[1] as i64);
                            let dz = (cz as i64).saturating_sub(centre[2] as i64);
                            let d2 = dx.saturating_mul(dx).saturating_add(dy.saturating_mul(dy)).saturating_add(dz.saturating_mul(dz));
                            if bb.hits(cx as i64, cy as i64, cz as i64, d2, k) {
                                k = 0;
                                break;
                            }
                        }
                    }
                }
            }
        }
        k
    }

    /// What the cell is made of. Slower than `solid`: its sector is made whole, and the last few asked about are kept.
    /// In unedited Bay columns, answers directly from the single column without building a 262,144-cell sector (#73).
    pub fn kind(&mut self, x: i32, y: i32, z: i32) -> Kind {
        let key = [x >> 6, y >> 6, z >> 6];
        let i = at((x & 63) as usize, (y & 63) as usize, (z & 63) as usize);
        if let Some(kept) = self.kept.get_mut(&key) {
            self.asked += 1;
            kept.1 = self.asked;
            return match &kept.0 {
                Kept::Same(kind) => *kind,
                Kept::Cells(cells) => cells[i],
            };
        }
        if crate::bay::on() && !self.box_hits_col(x, z, y, y) {
            return crate::bay::kind_single(x, y, z);
        }
        self.keep(key);
        match &self.kept[&key].0 {
            Kept::Same(kind) => *kind,
            Kept::Cells(cells) => cells[i],
        }
    }

    /// Top solid cell + 1 at or below `y` within `depth` cells (edits and all), or `i32::MIN` if none (#73).
    pub fn under(&mut self, x: i32, y: i32, z: i32, depth: i32) -> i32 {
        if crate::bay::on() && !self.box_hits_col(x, z, y - depth, y) {
            return crate::bay::under(x, y, z, depth);
        }
        let end = y - depth;
        let mut at = y;
        while at > end {
            if self.solid(x, at, z) {
                return at + 1;
            }
            at -= 1;
        }
        i32::MIN
    }
}

/// The shortest way out of the solid for a point in a solid cell, and how far that is: straight through one face,
/// to the nearest empty cell within three. A point just under a floor is pushed up, however near a step's edge it is;
/// one that went in through a wall is pushed back out of the wall. Nothing if it is shut in deeper than that.
#[inline]
fn way_out(p: V, cell: [i32; 3], solid: impl FnMut([i32; 3]) -> bool) -> Option<(V, f32)> {
    way_back(p, cell, [0.0; 3], solid)
}

/// As `way_out`, for a point of a living thing that is `r` from its body's middle: never out through a face that
/// looks the way the point itself sticks out. A car's nose went half through what it hit, the short way out of it
/// was onward, and so the car was held by its nose and could not back away.
#[inline]
fn way_back(p: V, cell: [i32; 3], r: V, mut solid: impl FnMut([i32; 3]) -> bool) -> Option<(V, f32)> {
    let mut best: Option<(V, f32)> = None;
    let long = dot(r, r).sqrt() * 0.35;
    for (a, d) in [(1, 1), (0, 1), (0, -1), (2, 1), (2, -1), (1, -1)] {
        if long > 0.0 && r[a] * d as f32 > long {
            continue;
        }
        let inside = p[a] - cell[a] as f32;
        let first = if d > 0 { 1.0 - inside } else { inside };
        for k in 1..=3 {
            let far = first + (k - 1) as f32;
            if best.is_some_and(|(_, d)| d <= far) {
                break;
            }
            let mut c = cell;
            c[a] += d * k;
            if !solid(c) {
                let mut n = [0.0f32; 3];
                n[a] = d as f32;
                best = Some((n, far));
                break;
            }
        }
    }
    best
}

/// Extends `way_back`'s 3-cell search to 4..=8 cells for points that penetrated deeper in one fast step
/// (at 120–150 km/h a car moves 2.8–3.5 cells/step). Called only when `way_back` returns `None`.
#[inline]
fn way_deep(p: V, cell: [i32; 3], r: V, mut solid: impl FnMut([i32; 3]) -> bool) -> Option<(V, f32)> {
    let mut best: Option<(V, f32)> = None;
    let long = dot(r, r).sqrt() * 0.35;
    for (a, d) in [(1, 1), (0, 1), (0, -1), (2, 1), (2, -1), (1, -1)] {
        if long > 0.0 && r[a] * d as f32 > long {
            continue;
        }
        let inside = p[a] - cell[a] as f32;
        let first = if d > 0 { 1.0 - inside } else { inside };
        for k in 4..=8 {
            let far = first + (k - 1) as f32;
            if best.is_some_and(|(_, d)| d <= far + 1e-4) {
                break;
            }
            let mut c = cell;
            c[a] += d * k;
            if !solid(c) {
                let mut n = [0.0f32; 3];
                n[a] = d as f32;
                best = Some((n, far));
                break;
            }
        }
    }
    best
}

/// For a rolling vehicle point `p` inside solid cell `cell`, recovers the smooth outward normal and
/// perpendicular depth of sloped voxel terrain (hills and ramps up to ~2 cells/cell) instead of snapping to
/// an axis-aligned 90° riser or falling back to an inward-pinching `unit(-r)` wedge (#364).
/// Returns `None` for vertical walls, sheer cliffs/barriers (>= 3 cells in 1 cell), ceilings hit from below,
/// or points buried deeper than 8 cells below the surface.
fn ride_slope_contact(p: V, cell: [i32; 3], r: V, origin: Origin, ground: &mut Ground) -> Option<(V, f32)> {
    let at = origin.out(cell);
    // Do not pull an upper-body point upward through a ceiling or bridge underside hit from below.
    if r[1] >= 0.0 && (1..=4).any(|d| !ground.solid(at[0], at[1] - d, at[2])) {
        return None;
    }
    // Find the surface top (first air cell) within 8 cells (0.8 m) above `at`. Tall building walls return None.
    let mut k_top = 0i32;
    for k in 1..=8 {
        if !ground.solid(at[0], at[1] + k, at[2]) {
            k_top = k;
            break;
        }
    }
    if k_top == 0 {
        return None;
    }
    let y0 = at[1] + k_top;
    // Surface top at neighbour column `(x, z)` when continuous within ±2 cells vertically.
    let col_near = |ground: &mut Ground, x: i32, y_ref: i32, z: i32| -> Option<i32> {
        if ground.solid(x, y_ref, z) {
            for d in 1..=2 {
                if !ground.solid(x, y_ref + d, z) {
                    return Some(y_ref + d);
                }
            }
            None
        } else {
            for d in 1..=3 {
                if ground.solid(x, y_ref - d, z) {
                    return Some(y_ref - d + 1);
                }
            }
            None
        }
    };
    // Walk up to 3 cells along each horizontal direction while the surface stays continuous (<= 2 cells/step).
    // If a sheer drop-off (entering a vertical barrier/retaining wall from the side) lies closer horizontally
    // than the top surface, bail out so `way_back` returns the vertical wall normal.
    let mut walk = |dx: i32, dz: i32| -> Option<(i32, i32)> {
        let (mut y, mut span) = (y0, 0i32);
        for s in 1..=3 {
            let (nx, nz) = (at[0] + dx * s, at[2] + dz * s);
            match col_near(ground, nx, y, nz) {
                Some(ny) => {
                    y = ny;
                    span = s;
                }
                None => {
                    if s < k_top && !ground.solid(nx, at[1], nz) {
                        return None;
                    }
                    break;
                }
            }
        }
        Some((y, span))
    };
    let (hx_neg, sx_neg) = walk(-1, 0)?;
    let (hx_pos, sx_pos) = walk(1, 0)?;
    let (hz_neg, sz_neg) = walk(0, -1)?;
    let (hz_pos, sz_pos) = walk(0, 1)?;
    let (sx, sz) = (sx_neg + sx_pos, sz_neg + sz_pos);
    if sx == 0 && sz == 0 {
        return None;
    }
    let gx = if sx > 0 { (hx_pos - hx_neg) as f32 / sx as f32 } else { 0.0 };
    let gz = if sz > 0 { (hz_pos - hz_neg) as f32 / sz as f32 } else { 0.0 };
    let n = unit([-gx, 1.0, -gz]);
    let top_local_y = (cell[1] + k_top) as f32;
    let dy = top_local_y + (p[0] - (cell[0] as f32 + 0.5)) * gx + (p[2] - (cell[2] as f32 + 0.5)) * gz - p[1];
    let deep = (dy * n[1]).clamp(0.05, 8.0);
    Some((n, deep))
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
    /// How many touches it had in the last step it took.
    pub(crate) touched: u32,
    /// What holds it up (sleep.rs).
    pub(crate) hold: sleep::Hold,
}

impl Body {
    #[inline]
    fn at(&self, x: usize, y: usize, z: usize) -> usize { x + self.size[0] * (z + self.size[2] * y) }

    #[inline]
    fn solid(&self, c: [i32; 3]) -> bool {
        (0..3).all(|a| c[a] >= 0 && (c[a] as usize) < self.size[a]) && self.cells[self.at(c[0] as usize, c[1] as usize, c[2] as usize)] != 0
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

    /// A chassis crumples before it fails. `tough` still scales both wear and the catastrophic limit.
    /// Ignore suspension/curb chatter below 50% of tough; repeated substantial blows consume the reserve.
    fn crumple(&mut self, knock: f32, tough: f32) -> bool {
        let severe = ((knock / tough - 0.5) / 0.7).max(0.0);
        self.wear = (self.wear + severe * severe * 0.25).min(1.0);
        knock > tough * 1.2 || self.wear >= 1.0
    }

    /// A body from a box of cells whose low corner is at `low` in the world, placed as counted from the world's first
    /// cell: `seat` counts it from another.
    /// Single-pass mass, CoM, dominant material, and inertia via the Parallel Axis Theorem.
    pub fn new(id: u32, cells: Vec<Kind>, size: [usize; 3], low: [i32; 3]) -> Body {
        let mut b = Body {
            id, size, cells, count: 0, inv_mass: 0.0, com: [0.0; 3], inv_inertia: [[0.0; 3]; 3], pos: [0.0; 3], rot: [0.0, 0.0, 0.0, 1.0],
            vel: [0.0; 3], spin: [0.0; 3], points: Vec::new(), turned: Vec::new(), radius: 0.0, still: 0.0, age: 0.0, apart: 1.0, footing: [0.0; 4], knock: 0.0, broken: 0, wear: 0.0, stuff: 0, lump: false, thrown: false, passing: false, born: low, orig_born: low, skin_parent: 0, live: None, asleep: false, persist_sleep: false, island_id: 0, touched: 0, hold: sleep::Hold::default(),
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
                            for c in 0..3 {
                                inertia[a][c] += m * (if a == c { rr + 1.0 / 6.0 } else { 0.0 } - r[a] * r[c]);
                            }
                        }
                    }
                }
            }
        }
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
        let thin = |from: &[V], most: usize, to: &mut Vec<V>| {
            if from.len() <= most {
                to.extend_from_slice(from);
            } else {
                for k in 0..most {
                    to.push(from[k * from.len() / most]);
                }
            }
        };
        let most = (12 + b.count).min(POINTS);
        thin(&sharp, most * 5 / 8, &mut b.points);
        let room = most - b.points.len();
        thin(&flat, room, &mut b.points);
        b
    }

    #[inline]
    /// Puts it where it was born, counted from `origin`.
    pub(crate) fn seat(mut self, origin: Origin) -> Body {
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
    fn ray_cell(&self, origin: V, dir: V, t_min: f32, t_max: f32) -> Option<(f32, [i32; 3], Kind, V)> {
        if self.count == 0 || self.size[0] == 0 || self.size[1] == 0 || self.size[2] == 0 {
            return None;
        }
        let d_raw = back(self.rot, dir);
        let d_len2 = dot(d_raw, d_raw);
        if !(d_len2 > 1e-12) || !d_len2.is_finite() {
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

    /// Conservative AABB enclosing every solid cell and hull point of this oriented body, counted as its
    /// place is.
    #[inline]
    pub fn aabb(&self) -> Aabb {
        let half = [self.size[0] as f32 * 0.5, self.size[1] as f32 * 0.5, self.size[2] as f32 * 0.5];
        let local_mid = [half[0] - self.com[0], half[1] - self.com[1], half[2] - self.com[2]];
        let mid = add(self.pos, turn(self.rot, local_mid));
        let ax = turn(self.rot, [half[0], 0.0, 0.0]);
        let ay = turn(self.rot, [0.0, half[1], 0.0]);
        let az = turn(self.rot, [0.0, 0.0, half[2]]);
        let ext = [
            ax[0].abs() + ay[0].abs() + az[0].abs() + 0.05,
            ax[1].abs() + ay[1].abs() + az[1].abs() + 0.05,
            ax[2].abs() + ay[2].abs() + az[2].abs() + 0.05,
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
    pushed: f32,
    rubbed: [f32; 2],
    /// How fast the two were closing along `n` before anything was pushed (under zero when they close).
    closing: f32,
}
const NONE: usize = usize::MAX;
/// For a touch: its three ways (the way it pushes and two across it), how hard each is to push along, and the spin a
/// push of one along each gives its two bodies.
type Way = ([V; 3], [f32; 3], [V; 3], [V; 3]);
/// How many times over the touches of a step are pushed; how many times more those of vehicles that met are, at
/// most; and the change of speed in a round (cells a second) under which they have settled.
const ROUNDS: usize = 8;
const PILE_ROUNDS: usize = 56;
const SETTLED: f32 = 0.05;
/// How many pushes of a touch the rounds more for vehicles that met may make in a step, all told. Three cars in a
/// row have 17 touches, and all 56 rounds; 32 driven into one another have 290, and three rounds or four. Without
/// it those 32 cost five times what the eight rounds do, a millisecond a frame and more (pileup.rs
/// `what_a_pile_of_cars_costs`); with it, two fifths more. A car struck between two others needs two rounds more to
/// stay in its lane (with one it ends 95 cells out of it): a pile of more than 512 touches, some 56 cars or fewer
/// with rubble among them, no longer gets those.
const PILE_WORK: usize = 1024;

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

/// Of the touches found between one pair, the few that matter. More than `KEPT` are sorted by the way each pushes
/// (its normal) into faces, and of each face the deepest is kept and the furthest out along the ways across that
/// face: the corners first, then the middles of its edges. Every face that was touched keeps its support, however
/// few its touches: picked by lever arm alone, a wide body's many touches on the floor took every place and the few
/// on a post or a kerb were dropped, so it slid through (#335); and of two cars' touches, all pushed one way, those
/// kept lay to one side, which turned both cars. A tie between touches as far out goes to the one nearest the
/// middle of the face, whichever was found first: what is kept of a face that is the same either side is so too.
/// `frame` is how the first body is turned: the ways across a face are its own, so a box's corners are its corners
/// however it stands.
fn keep(found: &mut Vec<(V, V, V, f32)>, a: usize, b: usize, frame: Q, out: &mut Vec<Touch>) {
    if found.is_empty() {
        return;
    }
    let mut push = |f: &(V, V, V, f32)| out.push(Touch { a, b, ra: f.0, rb: f.1, n: f.2, depth: f.3, pushed: 0.0, rubbed: [0.0; 2], closing: 0.0 });
    if found.len() <= KEPT {
        found.iter().for_each(&mut push);
        found.clear();
        return;
    }
    // The faces: each touch joins the first whose way is within 37 degrees of its own, or the nearest when there
    // are `FACES` already. For each, its way, the sum of its touches' places, and how many they are.
    let mut faces = [([0.0f32; 3], [0.0f32; 3], 0usize); FACES];
    let mut count = 0;
    let mut of: Vec<u8> = Vec::with_capacity(found.len());
    for f in found.iter() {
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
        of.push(best as u8);
    }
    let most = OF_A_FACE[(count > 2) as usize];
    let axes = [turn(frame, [1.0, 0.0, 0.0]), turn(frame, [0.0, 1.0, 0.0]), turn(frame, [0.0, 0.0, 1.0])];
    for (k, &(n, sum, many)) in faces[..count].iter().enumerate() {
        let mine = |i: usize| of[i] == k as u8;
        if many <= most {
            (0..found.len()).filter(|&i| mine(i)).for_each(|i| push(&found[i]));
            continue;
        }
        let mid = scale(sum, 1.0 / many as f32);
        // Two ways across the face: the body's own axis that lies most across it, and the one square to both.
        let flat = |v: V| sub(v, scale(n, dot(v, n)));
        let t1 = axes.iter().map(|&v| flat(v)).max_by(|x, y| dot(*x, *x).total_cmp(&dot(*y, *y))).unwrap();
        let t1 = unit(t1);
        let t2 = cross(n, t1);
        let mut picked = [usize::MAX; 9];
        let mut picks = 0;
        let mut pick = |i: usize| { if !picked[..picks].contains(&i) && picks < most { picked[picks] = i; picks += 1; } };
        // The deepest: it is what the pair is eased apart by. (Two vehicles' touches are all as deep, hull.rs.)
        let (mut deep, mut off) = (usize::MAX, f32::MAX);
        for i in (0..found.len()).filter(|&i| mine(i)) {
            let r = sub(found[i].0, mid);
            let aside = dot(r, r);
            if deep == usize::MAX || found[i].3 > found[deep].3 + 1e-4 || (found[i].3 > found[deep].3 - 1e-4 && aside < off) {
                (deep, off) = (i, aside);
            }
        }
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
        picked[..picks].iter().for_each(|&i| push(&found[i]));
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
pub const STRUCK: u32 = 10; // what struck what (living.rs `Struck`): a, b or 0 for the world, where (3 floats), closing speed, push, a's kind, b's kind, flags
pub const LIVE: u32 = 11; // for each living thing awake: id, speed along its front (float), feet on the ground, how many touches it had in the last step, what it is told (go, turn, rise as floats), flags (1 aloft, 2 boosting, 4 launching, bits 8..15 boost fuel 0..255, bits 16..23 burnout charge 0..255), and its frame (4 floats: the turn from its own upright to the world's, when its down is not the world's)
pub const FIGURE: u32 = 12; // someone's body is born (living.rs `figure`): id, size (3), middle of mass (3 floats). It is in MOVES as every body is, and is drawn by whoever draws people
pub const TOOK: u32 = 13; // a ghost was struck (living.rs `ghost`): id, the speed the blow would have given it (3 floats, cells a second)
pub const EDIT_BOXES: u32 = 15; // low corner (3), high corner (3), then boxes of x0, x1, y0, y1, z0, z1, kind
pub const SKIN_CLIP: u32 = 16; // child_id, parent_id, off_xyz (3 i32), size_xyz (3), cut_kind, p0..p7 (8 f32), then ceil(sx*sy*sz/32) packed occupancy mask words (#584)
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
    edits_at: usize,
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
}

impl ActiveRagdoll {
    fn new(id: u32, ragdoll: crate::ragdoll::Ragdoll) -> Self {
        let prev_pelvis = ragdoll.bones[crate::ragdoll::BoneId::Pelvis.index()].pos;
        let prev_rots = std::array::from_fn(|i| ragdoll.bones[i].rot);
        Self { id, ragdoll, detached: Vec::new(), prev_pelvis, prev_rots, asleep: false, still: 0.0, quiet: 0.0, since_struck: 0.0, marks: Vec::new(), marked: 0.0, went: 0.0 }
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
    touches: Vec<Touch>,
    /// The pairs of vehicles that touch this step, each eased apart as one (hull.rs): the two, the way the first is
    /// pushed, and how far they are into each other.
    parted: Vec<(usize, usize, V, f32)>,
    /// Time owed to the solver that was not a whole step.
    owed: f32,
    /// Fixed 240 Hz ragdoll ceil-accumulator (`ragdoll::RAGDOLL_STEP`, in `(-H, 0.0]` after each call, #334).
    ragdoll_owed: f32,
    /// Fixed 60 Hz accumulator for per-step queue budgets (`far`, `tall_far`, `fuses`, `let_out`, `rest_budget`, #334).
    queue_owed: f32,
    /// Fractional 60 Hz accumulator for time-sliced `support_jobs` slices (follows `dt.min(STEP * FEW_STEPS)`,
    /// reset to `0.0` when `support_jobs` is empty, #259).
    support_owed: f32,
    /// Wall-clock 60 Hz accumulator for Cleave gather work (`lift_step`, `cleave_box`, #334).
    hang_queue_owed: f32,
    /// Persistent per-queue-tick body rest budget carried across frames so slow-motion high-Hz steps never lose it (#334).
    rest_budget: usize,
    /// Clamped simulation `dt` stepped by the last `advance` call (`0.0` after `flush`), for host clock parity (#334).
    pub last_dt: f32,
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
    /// Seconds since a landing last broke the world.
    since_crush: f32,
    /// What burns (fire.rs).
    pub fire: crate::fire::Fire,
    /// What flows (water.rs).
    pub water: crate::water::Water,
    /// Wide boxes waiting to be asked about: see `far`.
    far: Vec<Far>,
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
    /// Spatial broadphase (`SpatialHash` + flat `DynamicBvh`) over active and sleeping bodies (#166).
    broadphase: Broadphase,
    broadphase_stale: bool,
    pairs: Vec<(usize, usize)>,
    query_buf: Vec<usize>,
    /// For the rounds more that vehicles that met are pushed for (`step`): which bodies are of their piles, and
    /// which touches are pushed again. Kept from step to step, so that a step makes neither anew.
    piled: Vec<bool>,
    again: Vec<u32>,
    /// How many pushes of a touch those rounds may make in a step, all told (`PILE_WORK`).
    pile_work: usize,
    /// Union-Find simulation island solver and persistent contact-graph memory for island sleeping.
    islands: IslandSolver,
    recent_contacts: Map<(u32, u32), u8>,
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
    next_island: u32,
    /// Opt-in hybrid rest policy: when true, newly released/shattered bodies qualifying under
    /// `Body::qualifies_for_persist_sleep` sleep in place as oriented rigid bodies while brittle rubble pours.
    pub persist_debris: bool,
    /// 6-DOF joints, hinges, motors, ropes, and winches (`joints.rs`, #166).
    pub joints: crate::joints::JointSet,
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
    #[cfg(test)]
    test_shift: Option<(i32, i32)>,
}

/// A wide box that is to be asked what stands in it (`Bodies::far`): its low corner, how many seconds it still
/// waits, and, once it has been asked, what came loose and is being gathered.
struct Far {
    low: [i32; 3],
    wait: f32,
    blocks: Option<support::Blocks>,
    next_sector: usize,
    edit_gen: u64,
    repair_sectors: Vec<u16>,
    repair_next: usize,
    repair_rounds: u8,
    found: Option<Found>,
}

impl Far {
    fn new(low: [i32; 3], wait: f32) -> Self {
        Self {
            low,
            wait,
            blocks: None,
            next_sector: 0,
            edit_gen: 0,
            repair_sectors: Vec::new(),
            repair_next: 0,
            repair_rounds: 0,
            found: None,
        }
    }
}

/// What a wide box said is loose: the blocks, which of them, and the cells of the box round them, gathered a few
/// sectors a step (the sectors still to come are `keys` from `next` on).
struct Found {
    blocks: support::Blocks,
    loose: Vec<bool>,
    part: Region,
    keys: Vec<[i32; 3]>,
    next: usize,
    clamped_top: bool,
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
        Bodies {
            ground: Ground::new(),
            origin: if fixed { Origin::default() } else { probe_shift(Origin::default()) },
            stepping: false,
            fixed,
            list: Vec::new(),
            next: 1,
            out: Vec::new(),
            touches: Vec::new(),
            parted: Vec::new(),
            owed: 0.0,
            ragdoll_owed: 0.0,
            queue_owed: 0.0,
            support_owed: 0.0,
            hang_queue_owed: 0.0,
            rest_budget: 0,
            last_dt: 0.0,
            steps: 0,
            tried: 0,
            paired: 0,
            crushes: 0,
            rested: Vec::new(),
            spilt: Vec::new(),
            since_crush: 1.0,
            fire: crate::fire::Fire::default(),
            water: crate::water::Water::default(),
            far: Vec::new(),
            tall_far: Vec::new(),
            scars: Vec::new(),
            fuses: Vec::new(),
            since_lit: 0.0,
            struck: Vec::new(),
            spawned: 0,
            broadphase: Broadphase::new(),
            broadphase_stale: true,
            pairs: Vec::new(),
            query_buf: Vec::new(),
            piled: Vec::new(),
            again: Vec::new(),
            pile_work: PILE_WORK,
            islands: IslandSolver::new(),
            recent_contacts: Map::default(),
            id_to_idx: Map::default(),
            held_buf: Vec::new(),
            ghosts_moved: Vec::new(),
            unsupported_at: None,
            unjudged: 0,
            watch: sleep::Watch::default(),
            sleep_scratch: sleep::SleepScratch::default(),
            next_island: 1,
            persist_debris: false,
            joints: crate::joints::JointSet::new(),
            ragdolls: Vec::new(),
            next_ragdoll: 1,
            ballistics: crate::ballistics::BallisticSim::new(),
            shockwaves: crate::ballistics::ShockwaveQueue::new(),
            beams: crate::beams::BeamSystem::new(),
            last_beam: crate::beams::BeamResult::default(),
            support_jobs: Vec::new(),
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
            + self.support_jobs.iter().map(|j| j.heap_bytes()).sum::<usize>();
        let far: usize = self.far.capacity() * std::mem::size_of::<Far>()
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
                    gathering + found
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

    /// Rebuilds both the spatial hash and flat BVH over all bodies in `self.list`.
    pub fn rebuild_broadphase(&mut self) {
        self.broadphase.clear();
        for (i, b) in self.list.iter().enumerate() {
            self.broadphase.insert(i, b.aabb());
        }
        self.broadphase.rebuild();
        self.broadphase_stale = false;
    }

    /// Fast O(N) spatial-hash-only rebuild used inside 120 Hz physics substeps.
    fn rebuild_broadphase_hash(&mut self) {
        self.broadphase.clear_hash_only();
        for (i, b) in self.list.iter().enumerate() {
            self.broadphase.insert_hash_only(i, b.aabb());
        }
        self.broadphase.rebuild_hash();
    }

    /// Queries the broadphase for all body indices whose world AABB intersects `aabb` (sorted, deduplicated).
    pub fn broadphase_query_aabb(&self, aabb: Aabb, out: &mut Vec<usize>) {
        if !self.broadphase_stale && self.broadphase.len() == self.list.len() {
            self.broadphase.query_aabb(aabb, out);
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
        if !self.broadphase_stale && self.broadphase.len() == self.list.len() {
            self.broadphase.raycast(origin, inv_dir, max_t, out);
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
        self.broadphase_stale = true;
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

    /// How many bodies move, and wide boxes/jobs/ragdolls/projectiles still active: while it is not nothing the solver
    /// is to be called on, for what a charge left standing may yet come loose.
    pub fn busy(&self) -> usize {
        // A body alight (asleep or not) burns on, and what a beam heated cools, only while the solver is called (#334).
        // (A ghost put somewhere else is not counted: asked from outside, what it may have woken is woken first and
        // counted for itself, `busy_now` in sleep.rs.)
        self.list.iter().filter(|b| !b.asleep).count()
            + usize::from(!self.spilt.is_empty())
            + self.fire.dynamic.len()
            + self.beams.warm()
            + self.far.len()
            + self.tall_far.len()
            + self.fuses.len()
            + self.support_jobs.len()
            + self.ragdolls.iter().filter(|r| !r.resting()).count()
            + self.ballistics.projectiles.len()
            + self.ballistics.shockwaves.active_waves()
            + self.ballistics.shockwaves.active_shrapnel()
            + self.shockwaves.active_waves()
            + self.shockwaves.active_shrapnel()
    }

    /// Configures environment sea level (`None` disables global sea plane) and rain intensity (`0..=1`).
    pub fn set_env(&mut self, sea_level: Option<f32>, rain_intensity: f32) {
        self.sea_level = sea_level.filter(|v| v.is_finite());
        self.rain_intensity = if rain_intensity.is_finite() { rain_intensity.clamp(0.0, 1.0) } else { 0.0 };
    }

    /// Enqueues an incremental time-sliced `SupportJob` covering `[low, low + size)`.
    /// Sector gathering and region allocation are deferred until the job reaches the front of `support_jobs`,
    /// so enqueuing is O(1) and does not stall the caller or multiply resident Wasm memory (#259, #332).
    pub fn enqueue_support_job(&mut self, low: [i32; 3], size: [usize; 3], shove: Option<([i32; 3], i32)>) {
        self.support_jobs.push(crate::support::SupportJob::new_deferred(
            low,
            size,
            shove,
            usize::MAX,
            self.ground.edit_gen,
        ));
    }

    fn wake_joint_bodies(&mut self, joint_ids: &[u32]) {
        if joint_ids.is_empty() {
            return;
        }
        let mut to_wake: Vec<u32> = Vec::with_capacity(joint_ids.len() * 2);
        for &jid in joint_ids {
            if let Some(j) = self.joints.get(jid) {
                if j.body_a != 0 {
                    to_wake.push(j.body_a);
                }
                if j.body_b != 0 {
                    to_wake.push(j.body_b);
                }
            }
        }
        for bid in to_wake {
            self.wake_body_id(bid);
        }
    }

    /// Cleans up dynamic fire and active joints referencing a body that broke, settled, or was destroyed.
    fn detach_removed_body(&mut self, body_id: u32) {
        self.fire.remove_body(body_id);
        if self.joints.active_count() == 0 {
            return;
        }
        let mut snapped = self.joints.invalidate_body_cells(body_id, |_| false);
        let mut partners: Vec<u32> = Vec::new();
        for j in self.joints.joints() {
            if !j.broken && (j.body_a == body_id || j.body_b == body_id) {
                snapped.push(j.id);
                let other = if j.body_a == body_id { j.body_b } else { j.body_a };
                if other != 0 {
                    partners.push(other);
                }
            }
        }
        for &jid in &snapped {
            if let Some(j) = self.joints.get_mut(jid) {
                j.broken = true;
            }
        }
        self.wake_joint_bodies(&snapped);
        for other in partners {
            self.wake_body_id(other);
        }
        if self.joints.joints().len() > self.joints.active_count().saturating_add(16) {
            self.joints.prune_broken();
        }
    }

    /// Checks all active world-cell joint anchors against `self.ground` and wakes any coupled bodies
    /// whose joint snapped. Returns the snapped joint IDs.
    pub fn invalidate_joint_world_anchors(&mut self) -> Vec<u32> {
        if self.joints.active_count() == 0 {
            return Vec::new();
        }
        let mut checked: Vec<([i32; 3], bool)> = Vec::new();
        for j in self.joints.joints() {
            if j.broken {
                continue;
            }
            for anchor in [j.anchor_a, j.anchor_b] {
                if let crate::joints::VoxelAnchorKind::WorldCell(c) = anchor.kind {
                    if !checked.iter().any(|&(p, _)| p == c) {
                        // (a joint's hold on a cell of the world names the world's own cell)
                        let solid = self.ground.solid(c[0], c[1], c[2]);
                        checked.push((c, solid));
                    }
                }
            }
        }
        if checked.is_empty() || checked.iter().all(|&(_, s)| s) {
            return Vec::new();
        }
        let snapped = self.joints.invalidate_world_cells(|c| {
            checked.iter().find(|&&(p, _)| p == c).is_none_or(|&(_, s)| s)
        });
        self.wake_joint_bodies(&snapped);
        snapped
    }

    /// A place (counted as the bodies' are) from a body's middle in its own axes; for the world (`0`), itself.
    fn world_point_to_body_local(&self, body_id: u32, world: [f32; 3]) -> Option<[f32; 3]> {
        if body_id == 0 {
            return Some(world);
        }
        let b = self.list.iter().find(|b| b.id == body_id)?;
        Some(back(b.rot, sub(world, b.pos)))
    }

    fn world_dir_to_body_local(&self, body_id: u32, dir: [f32; 3]) -> Option<[f32; 3]> {
        let u = unit(dir);
        if body_id == 0 {
            return Some(u);
        }
        let b = self.list.iter().find(|b| b.id == body_id)?;
        Some(unit(back(b.rot, u)))
    }

    /// Adds a 1-DOF revolute hinge between `a` and `b` (`0` = static world) at world `pivot` along world `axis`,
    /// optionally anchored to `world_cell` (pass `[i32::MIN; 3]` for a free world anchor). Returns the joint ID or `0`.
    pub fn add_hinge(
        &mut self,
        a: u32,
        b: u32,
        pivot: [f32; 3],
        axis: [f32; 3],
        world_cell: [i32; 3],
    ) -> u32 {
        if a == 0 && b == 0 {
            return 0;
        }
        let pivot = self.origin.heard(pivot);
        let Some(local_a) = self.world_point_to_body_local(a, pivot) else { return 0 };
        let Some(local_b) = self.world_point_to_body_local(b, pivot) else { return 0 };
        let Some(axis_a) = self.world_dir_to_body_local(a, axis) else { return 0 };
        let Some(axis_b) = self.world_dir_to_body_local(b, axis) else { return 0 };
        let mut joint = crate::joints::Joint::hinge(
            a,
            b,
            local_a,
            local_b,
            crate::joints::HingeJoint::new(axis_a, axis_b),
        );
        if world_cell != [i32::MIN; 3] {
            if a == 0 {
                joint.anchor_a = crate::joints::VoxelAnchor::world_cell(world_cell);
            } else if b == 0 {
                joint.anchor_b = crate::joints::VoxelAnchor::world_cell(world_cell);
            }
        }
        let id = self.joints.add(joint);
        self.wake_body_id(a);
        self.wake_body_id(b);
        id
    }

    /// Adds a breakable weld between `a` and `b` (`0` = static world) anchored at `local_a` on `a` and `local_b` on
    /// `b`, each from that body's middle of mass in its own frame (the world's cells for the static world), holding the
    /// two as they are turned now. `break_force` / `break_torque` (`<= 0` or not finite: unbreakable);
    /// `yield_torque` makes it plastic (it bends past it and stays bent) and `break_bend` is how far it bends before it
    /// snaps (`<= 0` or not finite: never). Returns the joint ID, or `0` if an endpoint body was not found.
    #[allow(clippy::too_many_arguments)]
    pub fn add_fixed(
        &mut self,
        a: u32,
        b: u32,
        local_a: [f32; 3],
        local_b: [f32; 3],
        break_force: f32,
        break_torque: f32,
        yield_torque: f32,
        break_bend: f32,
    ) -> u32 {
        if a == 0 && b == 0 {
            return 0;
        }
        let rot_of = |id: u32| if id == 0 { Some([0.0, 0.0, 0.0, 1.0]) } else { self.list.iter().find(|x| x.id == id).map(|x| x.rot) };
        let (Some(qa), Some(qb)) = (rot_of(a), rot_of(b)) else { return 0 };
        let limit = |v: f32| if v.is_finite() && v > 0.0 { v } else { f32::INFINITY };
        // A hold on the world is a place, said as the world's cells and kept as the bodies' places are.
        let (local_a, local_b) = (if a == 0 { self.origin.heard(local_a) } else { local_a }, if b == 0 { self.origin.heard(local_b) } else { local_b });
        let rel = crate::joints::quat_mul(crate::joints::quat_conj(qa), qb);
        let cfg = crate::joints::FixedJoint::default().with_rel_rot(rel).plastic(limit(yield_torque), limit(break_bend));
        let joint = crate::joints::Joint::fixed(a, b, local_a, local_b, cfg).with_break(limit(break_force), limit(break_torque));
        let id = self.joints.add(joint);
        self.wake_body_id(a);
        self.wake_body_id(b);
        id
    }

    /// How far weld `id` has bent for good (radians), or `-1` if it is gone, broken, or not a weld.
    pub fn joint_bend(&self, id: u32) -> f32 {
        match self.joints.get(id) {
            Some(j) if !j.broken => match j.kind {
                crate::joints::JointKind::Fixed(cfg) => cfg.yielded_angle,
                _ => -1.0,
            },
            _ => -1.0,
        }
    }

    /// Adds a unilateral rope/cable between `a` and `b` (`0` = static world) anchored at world points
    /// `world_a` and `world_b`, with taut length `max_len` (`<= 0` uses initial separation) and optional
    /// `break_force` (`<= 0` or non-finite = unbreakable). Returns the joint ID or `0`.
    pub fn add_rope(
        &mut self,
        a: u32,
        b: u32,
        world_a: [f32; 3],
        world_b: [f32; 3],
        max_len: f32,
        break_force: f32,
    ) -> u32 {
        if a == 0 && b == 0 {
            return 0;
        }
        let (world_a, world_b) = (self.origin.heard(world_a), self.origin.heard(world_b));
        let Some(local_a) = self.world_point_to_body_local(a, world_a) else { return 0 };
        let Some(local_b) = self.world_point_to_body_local(b, world_b) else { return 0 };
        let max_dist = if max_len.is_finite() && max_len > 0.0 {
            max_len
        } else {
            let d = sub(world_b, world_a);
            dot(d, d).sqrt().max(0.1)
        };
        let mut joint = crate::joints::Joint::rope(a, b, local_a, local_b, max_dist);
        if break_force.is_finite() && break_force > 0.0 {
            joint = joint.with_break(break_force, f32::INFINITY);
        }
        let id = self.joints.add(joint);
        self.wake_body_id(a);
        self.wake_body_id(b);
        id
    }

    /// Sets the reel speed (cells/s; positive reels in, negative pays out) on a distance/rope joint.
    /// Returns `true` if `joint_id` exists and is a distance/rope joint.
    pub fn set_winch(&mut self, joint_id: u32, speed: f32) -> bool {
        if !speed.is_finite() {
            return false;
        }
        let bodies = match self.joints.get_mut(joint_id) {
            Some(j) if !j.broken => match &mut j.kind {
                crate::joints::JointKind::Distance(d) => {
                    d.winch_speed = speed;
                    (j.body_a, j.body_b)
                }
                _ => return false,
            },
            _ => return false,
        };
        self.wake_body_id(bodies.0);
        self.wake_body_id(bodies.1);
        true
    }

    /// Spawns an upright standing 13-bone active ragdoll at `feet_pos` facing `yaw`. Returns its non-zero ID.
    pub fn ragdoll_spawn(&mut self, feet_pos: [f32; 3], yaw: f32) -> u32 {
        let id = self.next_ragdoll;
        self.next_ragdoll = self.next_ragdoll.wrapping_add(1).max(1);
        self.aim(feet_pos.map(|v| v.floor() as i32));
        let ragdoll = crate::ragdoll::Ragdoll::standing(self.origin.heard(feet_pos), yaw);
        self.ragdolls.push(ActiveRagdoll::new(id, ragdoll));
        id
    }

    /// Applies an impact impulse (`kg * cells/s`) and optional `cut_energy` (`> 0` enables Tier-A severing)
    /// to bone index `bone` of ragdoll `id`. Returns `true` if the hit was applied.
    pub fn ragdoll_hit(&mut self, id: u32, bone: u32, impulse: [f32; 3], cut_energy: f32) -> bool {
        let Some(bone_id) = crate::ragdoll::BoneId::from_index(bone as usize) else { return false };
        let Some(active) = self.ragdolls.iter_mut().find(|r| r.id == id) else { return false };
        let at = active.ragdoll.bones[bone_id.index()].pos;
        let is_edged = cut_energy.is_finite() && cut_energy > 0.0;
        active.hit(bone_id, at, impulse, cut_energy.max(0.0), is_edged)
    }

    /// Fires a ballistic projectile of `caliber` from `origin` along `dir`. Returns its projectile ID.
    pub fn ballistics_fire(
        &mut self,
        caliber: crate::ballistics::Caliber,
        origin: [f32; 3],
        dir: [f32; 3],
    ) -> u32 {
        self.ballistics.spawn_projectile(caliber, origin, dir)
    }

    /// Spawns an occluded delayed blast shockwave and directional shrapnel against `self.ground`.
    /// Returns the number of active shockwaves in `self.shockwaves`.
    pub fn shockwave_blast(
        &mut self,
        center: [f32; 3],
        radius: f32,
        pressure: f32,
        shrapnel: u32,
    ) -> usize {
        let (shockwaves, ground) = (&mut self.shockwaves, &mut self.ground);
        shockwaves.spawn_blast(center, radius, pressure, shrapnel, |[x, y, z]| {
            if ground.solid(x, y, z) { ground.kind(x, y, z) } else { 0 }
        });
        self.shockwaves.active_waves()
    }

    /// Fires a continuous multi-bounce thermal beam from `origin` along `dir` with thermal `power` for `dt` seconds.
    /// Applies voxel ignition (`Fire`), voxel melting (`EDIT`/`DUST`), and dynamic-body/ragdoll thermal burns.
    /// Returns the number of traced beam segments.
    pub fn beams_fire(
        &mut self,
        origin: [f32; 3],
        dir: [f32; 3],
        power: f32,
        dt: f32,
    ) -> u32 {
        #[derive(Default)]
        struct BeamScratch {
            targets: Vec<crate::beams::BeamTarget>,
            body_indices: Vec<usize>,
            ignite_cells: Vec<[i32; 3]>,
            melted_runs: Vec<Run>,
            dyn_burns: Vec<(u32, [f32; 3], [f32; 3], f32, f32, Option<[i32; 3]>)>,
        }
        thread_local! {
            static BEAM_SCRATCH: std::cell::Cell<BeamScratch> = const {
                std::cell::Cell::new(BeamScratch {
                    targets: Vec::new(),
                    body_indices: Vec::new(),
                    ignite_cells: Vec::new(),
                    melted_runs: Vec::new(),
                    dyn_burns: Vec::new(),
                })
            };
        }

        self.last_beam.segments.clear();
        self.last_beam.events.clear();
        self.last_beam.glows.clear();
        if !dt.is_finite() || dt < 0.0 {
            return 0;
        }
        // A beam is traced in the world's own cells (`Origin`): what it may meet is told to it there, and where it
        // burns a body is heard back.
        let o = self.origin;
        let spec = crate::beams::BeamSpec {
            origin,
            dir,
            power,
            max_range: 512.0,
            max_bounces: crate::beams::MAX_BOUNCES,
            color: 0xFF3322,
        };
        let mut scratch = BEAM_SCRATCH.with(|s| s.take());
        scratch.targets.clear();
        scratch.body_indices.clear();
        scratch.ignite_cells.clear();
        scratch.melted_runs.clear();
        scratch.dyn_burns.clear();

        for (idx, b) in self.list.iter().enumerate() {
            // Not a person's own body, nor whoever it stands for: they are not cut as cells are (#332).
            if b.live.as_ref().is_some_and(|l| l.ghost || l.figure) || b.count == 0 {
                continue;
            }
            let half = [b.size[0] as f32 * 0.5, b.size[1] as f32 * 0.5, b.size[2] as f32 * 0.5];
            let local_mid = [half[0] - b.com[0], half[1] - b.com[1], half[2] - b.com[2]];
            let center = add(b.pos, turn(b.rot, local_mid));
            let rep_kind = crate::kinds::kind(b.stuff, crate::kinds::OWN);
            scratch.targets.push(crate::beams::BeamTarget::obb(b.id, o.told(center), half, b.rot, rep_kind));
            scratch.body_indices.push(idx);
        }
        let body_target_count = scratch.body_indices.len();
        for r in &self.ragdolls {
            for bone in crate::ragdoll::BoneId::ALL {
                if r.ragdoll.is_missing(bone) {
                    continue;
                }
                let bs = &r.ragdoll.bones[bone.index()];
                let (a, b_end) = bs.capsule_endpoints();
                scratch.targets.push(crate::beams::BeamTarget::capsule(
                    encode_ragdoll_target(r.id, bone),
                    o.told(a),
                    o.told(b_end),
                    bs.radius,
                ));
            }
        }
        {
            let (beams, ground, list, last_beam) = (&mut self.beams, &mut self.ground, &self.list, &mut self.last_beam);
            let body_indices = &scratch.body_indices;
            beams.fire_step_into_refined(
                &spec,
                dt,
                |[x, y, z]| if ground.solid(x, y, z) { ground.kind(x, y, z) } else { 0 },
                &scratch.targets,
                |target_idx, target, ray_origin, ray_dir, t_min, t_proxy, normal_proxy, t_max| {
                    if target_idx < body_target_count {
                        let b = &list[body_indices[target_idx]];
                        let (t, cell, kind, normal) = b.ray_cell(o.heard(ray_origin), ray_dir, t_min, t_max)?;
                        Some(crate::beams::RefinedHit { t, normal, kind, cell: Some(cell) })
                    } else {
                        Some(crate::beams::RefinedHit {
                            t: t_proxy,
                            normal: normal_proxy,
                            kind: target.kind,
                            cell: None,
                        })
                    }
                },
                last_beam,
            );
        }
        for i in 0..self.last_beam.events.len() {
            match self.last_beam.events[i] {
                crate::beams::BeamEvent::IgniteVoxel { cell } => {
                    scratch.ignite_cells.push(cell);
                }
                crate::beams::BeamEvent::MeltedVoxel { cell, kind } => {
                    scratch.melted_runs.push(Run { x0: cell[0], x1: cell[0] + 1, y: cell[1], z: cell[2], kind: 0 });
                    self.record(
                        DUST,
                        &[
                            (cell[0] as f32 + 0.5).to_bits(),
                            (cell[1] as f32 + 0.5).to_bits(),
                            (cell[2] as f32 + 0.5).to_bits(),
                            kind as u32,
                            2,
                        ],
                    );
                }
                crate::beams::BeamEvent::DynamicBurn { body_id, pos, normal, energy_delta, sever_power, cell, .. } => {
                    // Convert body-local cell to `born`-anchored coordinates before any carve in this step can crop `born`.
                    let born_cell = cell.and_then(|c| {
                        self.list
                            .iter()
                            .find(|b| b.id == body_id)
                            .map(|b| [b.born[0] + c[0], b.born[1] + c[1], b.born[2] + c[2]])
                    });
                    scratch.dyn_burns.push((body_id, o.heard(pos), normal, energy_delta, sever_power, born_cell));
                }
                crate::beams::BeamEvent::MirrorBounce { .. } => {}
            }
        }
        if !scratch.melted_runs.is_empty() {
            let runs = core::mem::take(&mut scratch.melted_runs);
            self.change(runs);
        }
        if !scratch.ignite_cells.is_empty() {
            self.ignite_ground_cells(&scratch.ignite_cells);
        }
        // A frame's share of the beam is little; held on one place of a body or one limb it adds up, and cools as a
        // wall's cells do (`BeamSystem::targets`), so a beam cuts a crate or a limb at any frame rate (#334).
        for &(body_id, pos, normal, energy_delta, sever_power, born_cell) in &scratch.dyn_burns {
            if let Some((rid, bone)) = decode_ragdoll_target(body_id) {
                // Half a cell in from where it meets the limb's surface.
                let pos = sub(pos, scale(normal, 0.5));
                let cut = self.beams.heat_target(body_id, [0; 3], sever_power * dt, LIMB_CUT);
                if let Some(active) = self.ragdolls.iter_mut().find(|r| r.id == rid) {
                    active.hit(bone, pos, [0.0; 3], cut, true);
                    if active.ragdoll.is_missing(bone) {
                        self.beams.forget_target(body_id, [0; 3]);
                    }
                }
            } else if let Some(idx) = self.list.iter().position(|b| b.id == body_id) {
                let Some(at) = born_cell else { continue };
                let (cell, cell_kind, middle, stuff) = {
                    let b = &self.list[idx];
                    let c = [at[0] - b.born[0], at[1] - b.born[1], at[2] - b.born[2]];
                    if c[0] < 0
                        || c[1] < 0
                        || c[2] < 0
                        || (c[0] as usize) >= b.size[0]
                        || (c[1] as usize) >= b.size[1]
                        || (c[2] as usize) >= b.size[2]
                    {
                        continue;
                    }
                    let k = b.cells[b.at(c[0] as usize, c[1] as usize, c[2] as usize)];
                    if k == 0 {
                        continue;
                    }
                    let middle = add(
                        b.pos,
                        turn(b.rot, sub([c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5], b.com)),
                    );
                    (c, k, middle, b.stuff)
                };
                if burns(material(cell_kind)).0 != 0 && energy_delta > 0.0 {
                    self.fire.ignite_body(body_id, [cell[0] as usize, cell[1] as usize, cell[2] as usize], cell_kind);
                }
                let melts = crate::beams::melt_threshold(stuff);
                if self.beams.heat_target(body_id, at, energy_delta, melts) >= melts {
                    self.beams.forget_target(body_id, at);
                    self.carve_sphere_at(body_id, middle, 0.75);
                }
            }
        }
        BEAM_SCRATCH.with(|s| s.set(scratch));
        self.last_beam.segments.len() as u32
    }

    pub(crate) fn record(&mut self, tag: u32, words: &[u32]) {
        self.out.push(tag);
        self.out.push(words.len() as u32);
        self.out.extend_from_slice(words);
    }

    /// An edit of the solver's own: into its world, and told.
    pub(crate) fn change(&mut self, mut runs: Vec<Run>) {
        if runs.is_empty() {
            return;
        }
        if !runs.is_sorted_by_key(|r| (r.y, r.z, r.x0)) {
            runs.sort_unstable_by_key(|r| (r.y, r.z, r.x0));
        }
        if runs.capacity() > runs.len().saturating_add(256) {
            runs.shrink_to_fit();
        }
        let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
        for r in &runs {
            lo = [lo[0].min(r.x0), lo[1].min(r.y), lo[2].min(r.z)];
            hi = [hi[0].max(r.x1), hi[1].max(r.y.saturating_add(1)), hi[2].max(r.z.saturating_add(1))];
        }
        let mut words: Vec<u32> = Vec::with_capacity(6 + runs.len() * 5);
        words.extend(lo.iter().chain(hi.iter()).map(|&v| v as u32));
        for r in &runs {
            words.extend_from_slice(&[r.x0 as u32, r.x1 as u32, r.y as u32, r.z as u32, r.kind as u32]);
        }
        let emptied = runs.iter().any(|r| r.kind == 0);
        self.record(EDIT, &words);
        self.wake_in_cells(lo, hi, 2);
        self.stir(lo, hi);
        self.ground.push(Edit::Runs(runs), true, None);
        if emptied && self.joints.active_count() > 0 {
            self.invalidate_joint_world_anchors();
        }
    }

    /// Compact 3D box-clearing/fill edit (`EDIT_BOXES = 15`, wire tag `5`): 64-500x smaller than 1-cell `Run`s.
    pub(crate) fn change_boxes(&mut self, boxes: Vec<BoxRun>) {
        if boxes.is_empty() {
            return;
        }
        let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
        for b in &boxes {
            lo = [lo[0].min(b.x0), lo[1].min(b.y0), lo[2].min(b.z0)];
            hi = [hi[0].max(b.x1), hi[1].max(b.y1), hi[2].max(b.z1)];
        }
        let mut words: Vec<u32> = Vec::with_capacity(6 + boxes.len() * 7);
        words.extend(lo.iter().chain(hi.iter()).map(|&v| v as u32));
        for b in &boxes {
            words.extend_from_slice(&[b.x0 as u32, b.x1 as u32, b.y0 as u32, b.y1 as u32, b.z0 as u32, b.z1 as u32, b.kind as u32]);
        }
        let emptied = boxes.iter().any(|b| b.kind == 0);
        self.record(EDIT_BOXES, &words);
        self.wake_in_cells(lo, hi, 2);
        self.stir(lo, hi);
        self.ground.push(Edit::Boxes(boxes), true, None);
        if emptied && self.joints.active_count() > 0 {
            self.invalidate_joint_world_anchors();
        }
    }

    fn emit_born(&mut self, id: u32, count: usize, size: [usize; 3], com: V, born: [i32; 3], faces: Vec<u32>) {
        let carved = self.list.iter().find(|b| b.id == id).and_then(|b| b.live.as_ref()).is_some_and(|l| l.carved);
        let mut words = Vec::with_capacity(11 + faces.len());
        words.extend_from_slice(&[id, count as u32 | (carved as u32) << 31, size[0] as u32, size[1] as u32, size[2] as u32]);
        words.extend(com.iter().map(|v| v.to_bits()));
        words.extend(born.iter().map(|&v| v as u32));
        words.extend(faces);
        self.record(BORN, &words);
    }

    fn born(&mut self, body: &Body) {
        let faces = support::faces_of(&body.cells, body.size);
        self.emit_born(body.id, body.count, body.size, body.com, body.born, faces);
    }

    /// Carves a world-space sphere out of a moving body, updating or splitting it in place.
    /// Returns the number of cells removed. (These four are asked from outside, in the world's cells.)
    pub fn carve_sphere(&mut self, body_id: u32, center: [f32; 3], radius: f32) -> usize {
        self.carve_sphere_at(body_id, self.origin.heard(center), radius)
    }

    /// The same, of a place counted as the bodies' are.
    fn carve_sphere_at(&mut self, body_id: u32, center: V, radius: f32) -> usize {
        self.carve_body(body_id, |b, next| carve::carve_sphere(b, center, radius, next))
    }

    /// Carves a world-space sphere out of a moving body with material-resistance options.
    pub fn carve_sphere_with(&mut self, body_id: u32, center: [f32; 3], radius: f32, opts: carve::CarveOptions) -> usize {
        let center = self.origin.heard(center);
        self.carve_body(body_id, |b, next| carve::carve_sphere_with(b, center, radius, opts, next))
    }

    /// Carves a world-space capsule (swept blade or bullet tunnel) out of a moving body.
    /// Returns the number of cells removed.
    pub fn carve_capsule(&mut self, body_id: u32, a: [f32; 3], b: [f32; 3], radius: f32) -> usize {
        let (a, b) = (self.origin.heard(a), self.origin.heard(b));
        self.carve_body(body_id, |body, next| carve::carve_capsule(body, a, b, radius, next))
    }

    /// Slices a moving body along a world-space plane of given kerf thickness.
    /// Returns the number of cells removed.
    pub fn carve_plane(&mut self, body_id: u32, point: [f32; 3], normal: [f32; 3], thickness: f32) -> usize {
        let point = self.origin.heard(point);
        self.carve_body(body_id, |body, next| carve::carve_plane(body, point, normal, thickness, next))
    }

    fn carve_body(&mut self, body_id: u32, f: impl FnOnce(&mut Body, &mut u32) -> carve::CarveReport) -> usize {
        let Some(idx) = self.list.iter().position(|b| b.id == body_id) else {
            return 0;
        };
        // A person's own body (and whoever it stands for elsewhere) is not cut as cells are (#332).
        if self.list[idx].live.as_ref().is_some_and(|l| l.figure || l.ghost) {
            return 0;
        }
        let (old_pos, old_rot, old_com, old_radius, old_born, orig_born, skin_parent) = {
            let b = &self.list[idx];
            let sp = if b.skin_parent != 0 {
                b.skin_parent
            } else if b.live.as_ref().is_some_and(|l| l.rides()) {
                b.id
            } else {
                0
            };
            (b.pos, b.rot, b.com, b.radius, b.born, b.orig_born, sp)
        };
        let is_skinned = skin_parent != 0;
        let pre_off = [
            old_born[0].wrapping_sub(orig_born[0]) as f32,
            old_born[1].wrapping_sub(orig_born[1]) as f32,
            old_born[2].wrapping_sub(orig_born[2]) as f32,
        ];
        let mut next = self.next;
        let report = f(&mut self.list[idx], &mut next);
        self.next = next;
        if report.removed == 0 {
            return 0;
        }
        let mut orig_params = report.cut_params;
        match report.cut_kind {
            SKIN_CUT_SPHERE | SKIN_CUT_PLANE => {
                orig_params[0] += pre_off[0];
                orig_params[1] += pre_off[1];
                orig_params[2] += pre_off[2];
            }
            SKIN_CUT_CAPSULE => {
                orig_params[0] += pre_off[0];
                orig_params[1] += pre_off[1];
                orig_params[2] += pre_off[2];
                orig_params[3] += pre_off[0];
                orig_params[4] += pre_off[1];
                orig_params[5] += pre_off[2];
            }
            _ => {}
        }
        self.broadphase_stale = true;
        // Its fire is in its old cells: it is taken, and given back to whichever piece each burning cell is now in.
        let burning = self.fire.take_body(body_id);
        let emit_dust_group = |bodies: &mut Bodies, cells: &[([usize; 3], Kind)]| {
            if cells.is_empty() {
                return;
            }
            let n = cells.len();
            let chunks = (n / 16).clamp(1, 8);
            let step = n.div_ceil(chunks);
            for chunk in cells.chunks(step) {
                let mut sum = [0.0f32; 3];
                for &(c, _) in chunk {
                    let local = [c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5];
                    let world = add(old_pos, turn(old_rot, sub(local, old_com)));
                    sum = add(sum, world);
                }
                let p = scale(sum, 1.0 / chunk.len() as f32);
                let kind = chunk[0].1;
                let p = bodies.origin.words(p);
                bodies.record(DUST, &[p[0], p[1], p[2], kind as u32, chunk.len() as u32]);
            }
        };
        if is_skinned {
            // Keep MAT_GLASS dust chunks separate from steel/paint dust on vehicles so the page spawns sparkling glass shards (#584).
            let (glass_cells, other_cells): (Vec<_>, Vec<_>) =
                report.removed_cells.iter().copied().partition(|&(_, k)| material(k) == GLASS);
            emit_dust_group(self, &glass_cells);
            emit_dust_group(self, &other_cells);
        } else {
            emit_dust_group(self, &report.removed_cells);
        }
        let reach = old_radius.ceil() as i32 + 2;
        let center = self.origin.cell(old_pos);
        self.stir(center.map(|c| c - reach), center.map(|c| c + reach));

        if report.destroyed {
            let body = self.take_out(idx, false);
            self.detach_removed_body(body.id);
            if body.live.is_some() {
                // A living thing of which nothing is left is told as no more (`BROKE`, nothing born of it, as
                // `vanish` tells it): what the page's living and the world's records let it go on. Told as `GONE`,
                // its rider and its record stayed (#332).
                self.record(BROKE, &[body.id]);
            } else {
                let words = self.origin.placed(&body);
                self.record(GONE, &words);
            }
            return report.removed;
        }

        self.list[idx].rouse();
        if let Some(live) = self.list[idx].live.as_mut() {
            live.carved = true;
        }
        self.keep_joints_on(idx, old_born, old_com);
        // It lives on, cut: told as born again under its own id (the page draws it anew, and a car keeps its rider and
        // its look). It did not break: `BROKE` would tell the page it is no more (#332).
        let (id, count, size, com, born, faces, skin_words) = {
            let b = &self.list[idx];
            let sw = if is_skinned {
                build_skin_clip_words(b, skin_parent, report.cut_kind, orig_params)
            } else {
                None
            };
            (b.id, b.count, b.size, b.com, b.born, carve::rebuild_faces(b), sw)
        };
        self.emit_born(id, count, size, com, born, faces);
        if let Some(words) = skin_words {
            self.record(SKIN_CLIP, &words);
        }
        let mut placed: Vec<u32> = Vec::with_capacity(8 * (1 + report.split_bodies.len()));
        placed.extend(self.origin.placed(&self.list[idx]));
        let mut kept: Vec<(u32, [i32; 3], [usize; 3])> = vec![(id, born, size)];
        // What it split into is held to the same budgets as what a blast frees: a crumb is dust, and past the device's
        // body budget a piece is dust rather than one more body.
        // The biggest first: when the budget runs short it is the smallest that are dust. Nothing cut here (the body
        // itself, already told as born, or a piece of it) is let go to make room for another (#332).
        let (body_cap, small_cap) = (self.body_limit(), self.debris_small_limit());
        let mut debris = self.list.iter().filter(|b| b.live.is_none() && !b.asleep).count();
        let focus = Some(self.origin.cell(self.list[idx].pos));
        let mut islands = report.split_bodies;
        islands.sort_by_key(|b| std::cmp::Reverse(b.count));
        for mut island in islands {
            let crumb = island.count < 4 || (island.count < SMALL && debris >= small_cap);
            if crumb || (self.list.len() >= body_cap && {
                let spared: Vec<u32> = kept.iter().map(|k| k.0).collect();
                match self.retire_oldest_debris_for(&spared, focus) {
                    sleep::RetireOutcome::Awake => {
                        debris = debris.saturating_sub(1);
                        false
                    }
                    sleep::RetireOutcome::Asleep => false,
                    sleep::RetireOutcome::None => true,
                }
            }) {
                let at = self.origin.words(island.pos);
                let k = island.cells.iter().copied().find(|&k| k != 0).unwrap_or(0);
                self.record(DUST, &[at[0], at[1], at[2], k as u32, island.count as u32]);
                continue;
            }
            island.rouse();
            let faces = carve::rebuild_faces(&island);
            self.emit_born(island.id, island.count, island.size, island.com, island.born, faces);
            if is_skinned {
                if let Some(words) = build_skin_clip_words(&island, skin_parent, report.cut_kind, orig_params) {
                    self.record(SKIN_CLIP, &words);
                }
            }
            placed.extend(self.origin.placed(&island));
            kept.push((island.id, island.born, island.size));
            debris += 1;
            self.list.push(island);
        }
        // Where each piece is, told with its birth: drawn otherwise at its first cell's place, unturned, until the next
        // step says where it is (#332).
        self.record(MOVES, &placed);
        if let Some(cut) = self.cutting.as_mut() {
            cut.extend(kept.iter().map(|k| k.0));
        }
        if let Some(cells) = burning {
            self.give_fire_back(old_born, cells, &kept);
        }
        report.removed
    }

    /// After a body's cells changed (carved, cropped, or charred and weighed again), its joints are kept on the cells
    /// they held: their anchors are counted from its new middle and corner, and those on cells now gone snap.
    /// `old_born` and `old_com` are its corner and middle before. One owner for carving and fire (#332).
    fn keep_joints_on(&mut self, idx: usize, old_born: [i32; 3], old_com: V) {
        if self.joints.active_count() == 0 {
            return;
        }
        let body_id = self.list[idx].id;
        let (new_born, new_com) = (self.list[idx].born, self.list[idx].com);
        let born_delta = [new_born[0] - old_born[0], new_born[1] - old_born[1], new_born[2] - old_born[2]];
        let com_shift = [
            born_delta[0] as f32 + new_com[0] - old_com[0],
            born_delta[1] as f32 + new_com[1] - old_com[1],
            born_delta[2] as f32 + new_com[2] - old_com[2],
        ];
        let body_ref = &self.list[idx];
        let snapped = self.joints.invalidate_body_cells(body_id, |c| {
            let shifted = [
                c[0] as i32 - born_delta[0],
                c[1] as i32 - born_delta[1],
                c[2] as i32 - born_delta[2],
            ];
            body_ref.solid(shifted)
        });
        // Keep surviving joints anchored to the same physical voxels after tight cropping.
        if born_delta != [0, 0, 0] || dot(com_shift, com_shift) > 1e-10 {
            let mut active_ids: Vec<u32> = Vec::new();
            for j in self.joints.joints() {
                if !j.broken && (j.body_a == body_id || j.body_b == body_id) {
                    active_ids.push(j.id);
                }
            }
            for jid in active_ids {
                if let Some(j) = self.joints.get_mut(jid) {
                    if j.body_a == body_id {
                        j.local_a = sub(j.local_a, com_shift);
                        if let crate::joints::VoxelAnchorKind::BodyCell { body_id: bid, cell } = j.anchor_a.kind {
                            if bid == body_id {
                                j.anchor_a = crate::joints::VoxelAnchor::body_cell(
                                    bid,
                                    [
                                        (cell[0] as i32 - born_delta[0]).max(0) as usize,
                                        (cell[1] as i32 - born_delta[1]).max(0) as usize,
                                        (cell[2] as i32 - born_delta[2]).max(0) as usize,
                                    ],
                                );
                            }
                        }
                    }
                    if j.body_b == body_id {
                        j.local_b = sub(j.local_b, com_shift);
                        if let crate::joints::VoxelAnchorKind::BodyCell { body_id: bid, cell } = j.anchor_b.kind {
                            if bid == body_id {
                                j.anchor_b = crate::joints::VoxelAnchor::body_cell(
                                    bid,
                                    [
                                        (cell[0] as i32 - born_delta[0]).max(0) as usize,
                                        (cell[1] as i32 - born_delta[1]).max(0) as usize,
                                        (cell[2] as i32 - born_delta[2]).max(0) as usize,
                                    ],
                                );
                            }
                        }
                    }
                }
            }
        }
        self.wake_joint_bodies(&snapped);
    }

    /// Hands a carved body's fire (`cells`, in its grid before the carve, whose corner was `old_born`) to whichever of
    /// the pieces it left (`kept`: id, corner and size) now holds each burning cell; a cell carved away goes out.
    fn give_fire_back(&mut self, old_born: [i32; 3], cells: Vec<([usize; 3], u8)>, kept: &[(u32, [i32; 3], [usize; 3])]) {
        let mut given: Vec<(u32, Vec<([usize; 3], u8)>)> = Vec::new();
        for (c, ticks) in cells {
            let at = [old_born[0] + c[0] as i32, old_born[1] + c[1] as i32, old_born[2] + c[2] as i32];
            for &(id, born, size) in kept {
                let local = [at[0] - born[0], at[1] - born[1], at[2] - born[2]];
                if (0..3).any(|a| local[a] < 0 || local[a] as usize >= size[a]) {
                    continue;
                }
                let Some(b) = self.list.iter().find(|b| b.id == id) else { continue };
                if !b.solid(local) {
                    continue;
                }
                let local = local.map(|v| v as usize);
                match given.iter_mut().find(|(gid, _)| *gid == id) {
                    Some((_, list)) => list.push((local, ticks)),
                    None => given.push((id, vec![(local, ticks)])),
                }
                break;
            }
        }
        for (id, cells) in given {
            self.fire.put_body(id, cells);
        }
    }

    /// What is no longer held round a point comes loose and is a body. `radius` is how big the blast there was:
    /// what it loosened is thrown from it, small pieces harder than big. Returns how many bodies were made.
    ///
    /// Runs synchronously for explicit `bodies_release` callers (`make/place.mjs` stand checks and world edit checks).
    /// Blasts, secondary fuses, and impact crushes go through the time-sliced `release_box_below` path (#259).
    pub fn release(&mut self, at: [i32; 3], radius: i32) -> usize {
        self.release_box_below_sync(
            at,
            radius,
            [SETTLE[0], SETTLE[1], SETTLE[0]],
            48.min(SETTLE[1] as i32 / 2),
            usize::MAX,
        )
    }

    /// The same, asked of a box `side` cells across (22 m tall, most of it above the point): a small change needs
    /// only a narrow box, which is quick.
    pub fn release_in(&mut self, at: [i32; 3], radius: i32, side: usize) -> usize {
        self.release_box(at, radius, [side, SETTLE[1], side], usize::MAX)
    }

    /// As `release`, asked in a box of a given size round the place. A thing that reaches the box's top is left alone,
    /// so a blast asks in one as tall as ever, however narrow. A landing's dent asks in a small one: it is asked eight
    /// times a second while a house comes down, and the asking is most of what the solver then does.
    fn release_box(&mut self, at: [i32; 3], radius: i32, size: [usize; 3], max_bodies: usize) -> usize {
        self.release_box_below(at, radius, size, 48.min(size[1] as i32 / 2), max_bodies)
    }

    /// Synchronous support release used by `release()` (`bodies_release`).
    fn release_box_below_sync(&mut self, at: [i32; 3], radius: i32, size: [usize; 3], below: i32, max_bodies: usize) -> usize {
        // Phone tier: cap every support-analysis box to 80x112x80 (~716K cells) so mover SupportScratch never blows Wasm linear memory (#255).
        let size = if self.tier == Tier::Phone {
            [size[0].min(80), size[1].min(112), size[2].min(80)]
        } else {
            size
        };
        let side = size[0];
        let low = [at[0] - side as i32 / 2, at[1] - below.min(size[1] as i32 / 2), at[2] - side as i32 / 2];
        let hi = [low[0] + size[0] as i32, low[1] + size[1] as i32, low[2] + size[2] as i32];
        self.wake_in_cells(low, hi, 2);
        #[cfg(test)]
        let t0 = std::time::Instant::now();
        #[cfg(test)]
        let mut sync_cold = 0usize;
        let mut region = {
            let mut region = Region::new(low, size);
            if size[0] > 0 && size[1] > 0 && size[2] > 0 {
                let s = SIDE as i32;
                let sbox = (
                    low.map(|v| v.div_euclid(s)),
                    [
                        (low[0] + size[0] as i32 - 1).div_euclid(s),
                        (low[1] + size[1] as i32 - 1).div_euclid(s),
                        (low[2] + size[2] as i32 - 1).div_euclid(s),
                    ],
                );
                let mut last_col: Option<(i32, i32, (i32, i32))> = None;
                region.sectors(|sx, sy, sz, region| {
                    let _c = self.ground.region_sector(sx, sy, sz, &mut last_col, sbox, false, false, region);
                    #[cfg(test)]
                    if _c { sync_cold += 1; }
                });
            }
            region
        };
        #[cfg(test)]
        let t1 = std::time::Instant::now();
        let (pieces, dust) = support::release(&mut region, Some((at, radius)));
        #[cfg(test)]
        let t2 = std::time::Instant::now();
        #[cfg(test)]
        if std::env::var("TIMES").is_ok() { eprintln!("    release in {size:?}: gathered in {:.0} ms, asked in {:.0} ms, {} pieces", (t1 - t0).as_secs_f32() * 1e3, (t2 - t1).as_secs_f32() * 1e3, pieces.len()) }
        let made = self.take(pieces, dust, Some((at, radius)), max_bodies);
        #[cfg(test)]
        {
            let gms = (t1 - t0).as_secs_f64() * 1e3;
            let sms = (t2 - t1).as_secs_f64() * 1e3;
            let tms = t2.elapsed().as_secs_f64() * 1e3;
            tests::SF_PROF.with(|p| {
                let mut p = p.borrow_mut();
                p.gather_ms += gms;
                p.gather_max_ms = p.gather_max_ms.max(gms);
                p.gather_cold_sectors += sync_cold;
                p.solve_ms += sms;
                p.solve_max_ms = p.solve_max_ms.max(sms);
                p.take_ms += tms;
                p.take_max_ms = p.take_max_ms.max(tms);
                p.jobs_done += 1;
            });
        }
        made
    }

    /// Drops `Ground::recent_mutations` entries older than every started `SupportJob` and streaming `Far`
    /// job (or up to `edit_gen` when none remain) so the bounded mutation log stays empty at rest (#259, #541).
    fn prune_ground_mutations(&mut self) {
        let support_min = self
            .support_jobs
            .iter()
            .filter(|j| !j.is_unstarted())
            .map(|j| j.edits_gen_at().min(j.gather_fill_gen()))
            .min();
        let far_min = self
            .far
            .iter()
            .filter(|f| f.blocks.is_some())
            .map(|f| f.edit_gen)
            .min();
        let min_gen = match (support_min, far_min) {
            (Some(a), Some(b)) => a.min(b),
            (Some(a), None) => a,
            (None, Some(b)) => b,
            (None, None) => self.ground.edit_gen,
        };
        self.ground.prune_mutations_before(min_gen);
    }

    /// Invalidates any `Far` job already in its post-`far_loose` `Found` gathering phase whose horizontal
    /// footprint overlaps newly loaded/regrown columns `[lo, hi)` so a mid-gather pack arrival cannot release
    /// an intact building (#541). Streaming `Far` jobs (`blocks.is_some()`) repair automatically via `recent_mutations`.
    pub(super) fn invalidate_far_found_columns(&mut self, lo: [i32; 2], hi: [i32; 2]) {
        for f in &mut self.far {
            if f.found.is_some()
                && f.low[0] < hi[0]
                && f.low[0].saturating_add(WIDE[0] as i32) > lo[0]
                && f.low[2] < hi[1]
                && f.low[2].saturating_add(WIDE[2] as i32) > lo[1]
            {
                f.found = None;
                f.blocks = None;
                f.next_sector = 0;
                f.repair_sectors.clear();
                f.repair_next = 0;
                f.repair_rounds = 0;
            }
        }
    }

    /// Advances a deferred `SupportJob`'s `Gather` phase by one budgeted slice, repairing any sectors
    /// overlapped by `is_fill` mutations (`Ground::recent_mutations`) before transitioning into `SeedPack`
    /// so multi-slice gathers never tear newly built/rested structures across sector seams (#259).
    fn gather_support_job_slice(
        job: &mut support::SupportJob,
        ground: &mut Ground,
        cold_budget: usize,
        fast_budget: usize,
        finish_column: bool,
        avoid_evict: bool,
    ) -> (bool, bool, usize) {
        let sbox = job.sector_box();
        let mut last_col: Option<(i32, i32, (i32, i32))> = None;
        let mut total_cold = 0usize;
        let mut did_cold = false;
        let (mut pass_done, cold_used, fast_used, pass_cold) = job.gather_pass(
            cold_budget,
            fast_budget,
            finish_column,
            ground.edit_gen,
            |sx, sy, sz, regather, region| {
                let c = ground.region_sector(sx, sy, sz, &mut last_col, sbox, avoid_evict, regather, region);
                if c {
                    total_cold += 1;
                }
                c
            },
        );
        did_cold |= pass_cold;
        if pass_done && job.can_start_repair() && ground.edit_gen != job.gather_fill_gen() {
            let mut repairs = Vec::new();
            ground.collect_fill_repair_sectors(job.gather_fill_gen(), job.low(), job.size(), &mut repairs);
            job.set_repair_sectors(repairs, ground.edit_gen);
            if job.has_repairs() {
                let rem_cold = cold_budget.saturating_sub(cold_used);
                let rem_fast = fast_budget.saturating_sub(fast_used);
                if rem_cold > 0 && rem_fast > 0 {
                    let (rep_done, _, _, rep_cold) = job.gather_pass(
                        rem_cold,
                        rem_fast,
                        false,
                        ground.edit_gen,
                        |sx, sy, sz, regather, region| {
                            let c = ground.region_sector(sx, sy, sz, &mut last_col, sbox, avoid_evict, regather, region);
                            if c {
                                total_cold += 1;
                            }
                            c
                        },
                    );
                    did_cold |= rep_cold;
                    pass_done = rep_done;
                } else {
                    pass_done = false;
                }
            }
        }
        if pass_done && job.is_gather_ready_to_finish() {
            job.finish_gather();
            (true, did_cold, total_cold)
        } else {
            (false, did_cold, total_cold)
        }
    }

    /// Revalidates a completed [`support::SupportJob`] against live `Ground` mutations (including
    /// middle-inserted `after = Some(k)` edits, `world_regrow`/`forget_columns`, and `forget_all`,
    /// dropping cleared cells while preserving solid cells with their current live kind, #259, #332)
    /// and hands the pieces to `take()`.
    fn take_finished_support_job(&mut self, job: support::SupportJob) {
        let shove = job.shove();
        let max_bodies = job.max_bodies();
        let edits_gen_at = job.edits_gen_at();
        let jlow = job.low();
        let jsize = job.size();
        let jhi = [jlow[0] + jsize[0] as i32, jlow[1] + jsize[1] as i32, jlow[2] + jsize[2] as i32];
        let (pieces, dust) = job.finish_pieces();
        if pieces.is_empty() && dust.is_empty() {
            self.prune_ground_mutations();
            #[cfg(test)]
            tests::SF_PROF.with(|p| p.borrow_mut().jobs_done += 1);
            return;
        }
        #[cfg(test)]
        let t_rev = std::time::Instant::now();
        #[cfg(test)]
        let fills_before_rev = self.ground.fills;
        let cur_gen = self.ground.edit_gen;
        let (pieces, dust) = if cur_gen != edits_gen_at {
            let all_fills = edits_gen_at < self.ground.dropped_mutation_gen;
            let mut clear_boxes: Vec<([i32; 3], [i32; 3])> = Vec::new();
            let mut fill_boxes: Vec<([i32; 3], [i32; 3])> = Vec::new();
            if !all_fills {
                for &(mgen, is_fill, lo, hi) in &self.ground.recent_mutations {
                    if mgen <= edits_gen_at {
                        continue;
                    }
                    if lo[0] >= jhi[0]
                        || hi[0] <= jlow[0]
                        || lo[1] >= jhi[1]
                        || hi[1] <= jlow[1]
                        || lo[2] >= jhi[2]
                        || hi[2] <= jlow[2]
                    {
                        continue;
                    }
                    if is_fill {
                        fill_boxes.push((lo, hi));
                    } else {
                        clear_boxes.push((lo, hi));
                    }
                }
            }
            if !all_fills && clear_boxes.is_empty() && fill_boxes.is_empty() {
                (pieces, dust)
            } else {
                let in_any = |boxes: &[([i32; 3], [i32; 3])], x: i32, y: i32, z: i32| -> bool {
                    boxes.iter().any(|&(lo, hi)| {
                        x >= lo[0] && x < hi[0] && y >= lo[1] && y < hi[1] && z >= lo[2] && z < hi[2]
                    })
                };
                support::revalidate_loose(pieces, dust, |x, y, z, k| {
                    let key = [x >> 6, y >> 6, z >> 6];
                    if let Some((kept, _)) = self.ground.kept.get(&key) {
                        return match kept {
                            Kept::Same(k0) => *k0,
                            Kept::Cells(cells) => cells[at_cell((x & 63) as usize, (y & 63) as usize, (z & 63) as usize)],
                        };
                    }
                    if all_fills || in_any(&fill_boxes, x, y, z) {
                        return self.ground.kind(x, y, z);
                    }
                    if in_any(&clear_boxes, x, y, z) {
                        return if self.ground.solid(x, y, z) { k } else { 0 };
                    }
                    k
                })
            }
        } else {
            (pieces, dust)
        };
        #[cfg(test)]
        let rev_ms = t_rev.elapsed().as_secs_f64() * 1e3;
        #[cfg(test)]
        let rev_fills = self.ground.fills.saturating_sub(fills_before_rev) as usize;
        #[cfg(test)]
        let t_take = std::time::Instant::now();
        if !pieces.is_empty() || !dust.is_empty() {
            self.take(pieces, dust, shove, max_bodies);
        }
        self.prune_ground_mutations();
        #[cfg(test)]
        {
            let take_ms = t_take.elapsed().as_secs_f64() * 1e3;
            tests::SF_PROF.with(|p| {
                let mut p = p.borrow_mut();
                p.reval_ms += rev_ms;
                p.reval_max_ms = p.reval_max_ms.max(rev_ms);
                p.reval_fills += rev_fills;
                p.take_ms += take_ms;
                p.take_max_ms = p.take_max_ms.max(take_ms);
                p.jobs_done += 1;
            });
        }
    }

    /// Finishes the front queued `SupportJob` synchronously when `support_jobs` reaches its hard cap so
    /// bursts of non-overlapping blasts never grow the queue without bound or drop releases (#259).
    fn finish_front_support_job(&mut self) {
        if self.support_jobs.is_empty() {
            return;
        }
        #[cfg(test)]
        let tf = std::time::Instant::now();
        let mut job = self.support_jobs.remove(0);
        while job.needs_gather() {
            Self::gather_support_job_slice(&mut job, &mut self.ground, usize::MAX, usize::MAX, false, true);
        }
        while !job.step(usize::MAX / 2) {}
        self.take_finished_support_job(job);
        #[cfg(test)]
        tests::SF_PROF.with(|p| {
            let mut p = p.borrow_mut();
            p.forced_flushes += 1;
            p.forced_flush_ms += tf.elapsed().as_secs_f64() * 1e3;
        });
    }

    /// Like `release_box`, with an explicit downward margin (`below` cells under `at[1]`) so street-level vehicle
    /// impacts bias their scan window upward to catch tall severed tree trunks and canopies without leaving them floating.
    ///
    /// Enqueues a deferred time-sliced [`support::SupportJob`] so neither sector gathering (`Ground::region`) nor
    /// `support::release` stalls the mover on a single call (#259, #332). Overlapping unstarted boxes whose union fits
    /// within the per-tier merged ceiling coalesce into one job; a hard queue cap (`4` phone, `8` desktop/tablet)
    /// bounds worst-case burst depth by finishing the front job.
    fn release_box_below(&mut self, at: [i32; 3], radius: i32, size: [usize; 3], below: i32, max_bodies: usize) -> usize {
        #[cfg(test)]
        if tests::SYNC_RELEASE_FOR_BENCH.with(|c| c.get()) {
            return self.release_box_below_sync(at, radius, size, below, max_bodies);
        }
        // Phone tier: cap every support-analysis box (including secondary fuse blasts and
        // release_in callers) to 80x112x80 (~716K cells) so mover SupportScratch never blows Wasm linear memory (#255).
        let size = if self.tier == Tier::Phone {
            [size[0].min(80), size[1].min(112), size[2].min(80)]
        } else {
            size
        };
        let side = size[0];
        let low = [at[0] - side as i32 / 2, at[1] - below.min(size[1] as i32 / 2), at[2] - side as i32 / 2];
        let hi = [low[0] + size[0] as i32, low[1] + size[1] as i32, low[2] + size[2] as i32];
        // Small impact boxes (`crush()` `[20,32,20]`, `[28,48,28]`, `[48,96,48]`, `<= 250_000` cells) run
        // synchronously ONLY when they do not overlap any queued `SupportJob`: purely deterministic geometry
        // (never gated on LRU `Ground::kept` cache state), and never jumping ahead of a queued blast job (#259).
        let vol = size[0].saturating_mul(size[1]).saturating_mul(size[2]);
        let overlaps_queued = self.support_jobs.iter().any(|j| {
            let jl = j.low();
            let js = j.size();
            let jh = [jl[0] + js[0] as i32, jl[1] + js[1] as i32, jl[2] + js[2] as i32];
            low[0] < jh[0] && jl[0] < hi[0]
                && low[1] < jh[1] && jl[1] < hi[1]
                && low[2] < jh[2] && jl[2] < hi[2]
        });
        if vol <= 250_000 && !overlaps_queued {
            return self.release_box_below_sync(at, radius, size, below, max_bodies);
        }
        self.wake_in_cells(low, hi, 2);
        let edits_gen_at = self.ground.edit_gen;
        // Coalesce with any unstarted queued job whose box overlaps this one and whose union stays within
        // the per-tier merged ceiling; an already-started job must finish and revalidate first.
        let max_merged = if self.tier == Tier::Phone {
            [80, 112, 80]
        } else {
            [SETTLE[0] + 32, SETTLE[1], SETTLE[2] + 32]
        };
        if self.support_jobs.iter_mut().any(|j| {
            j.try_merge_unstarted(low, size, Some((at, radius)), max_bodies, edits_gen_at, max_merged)
        }) {
            return 0;
        }
        let max_jobs = if self.tier == Tier::Phone { 4 } else { 8 };
        if self.support_jobs.len() >= max_jobs {
            self.finish_front_support_job();
        }
        self.support_jobs.push(crate::support::SupportJob::new_deferred(
            low,
            size,
            Some((at, radius)),
            max_bodies,
            edits_gen_at,
        ));
        0
    }

    /// Maximum active bodies allowed simultaneously (single owner: `BUDGET.maxBodies` via `world_budget`, #255).
    #[inline]
    fn body_limit(&self) -> usize {
        self.max_bodies
    }

    /// Small-fragment budget before new small pieces (`< SMALL` cells) turn directly into dust.
    #[inline]
    fn debris_small_limit(&self) -> usize {
        match self.tier {
            Tier::Phone => 32,
            Tier::Tablet => 72,
            Tier::Desktop => DEBRIS,
        }
    }

    /// Retires the oldest/furthest eligible loose debris body to dust so new blasts stay within `body_limit` on phones (#255, #477).
    #[cfg(test)]
    fn retire_oldest_debris(&mut self) -> bool {
        self.retire_oldest_debris_for(&[], None) != sleep::RetireOutcome::None
    }

    /// Retires one eligible loose debris body to dust (never one of `spared`, `cutting`, living, persistent, held,
    /// jointed, burning, or supporting any protected/evicted-Bay body; sleeping loose debris is retired cleanly
    /// without waking unrelated lower bodies in its island such as a parked car, #477).
    fn retire_oldest_debris_for(&mut self, spared: &[u32], focus: Option<[i32; 3]>) -> sleep::RetireOutcome {
        let Some((idx, was_asleep)) = self.pick_retire_debris(spared, focus) else {
            return sleep::RetireOutcome::None;
        };
        let old = if was_asleep {
            self.take_out_retired_sleeper(idx, true)
        } else {
            self.take_out(idx, true)
        };
        self.detach_removed_body(old.id);
        let words = self.origin.placed(&old);
        let at = self.origin.words(old.pos);
        self.record(DUST, &[at[0], at[1], at[2], old.stuff as u32, (old.count as u32).min(6)]);
        self.record(GONE, &words);
        self.broadphase_stale = true;
        if was_asleep {
            sleep::RetireOutcome::Asleep
        } else {
            sleep::RetireOutcome::Awake
        }
    }

    /// Pieces that have come loose leave the world and are bodies; crumbs of them are dust. A blast throws them.
    fn take(&mut self, pieces: Vec<support::Loose>, dust: Vec<Run>, thrown: Option<([i32; 3], i32)>, max_bodies: usize) -> usize {
        if let Some(p) = pieces.first() {
            self.aim(p.low);
        }
        let mut taken: Vec<Run> = Vec::new();
        for r in dust.iter().chain(pieces.iter().flat_map(|p| p.runs.iter())) {
            taken.push(Run { kind: 0, ..*r });
        }
        for r in &dust {
            let words = [(r.x0 as f32 + 0.5).to_bits(), (r.y as f32 + 0.5).to_bits(), (r.z as f32 + 0.5).to_bits(), r.kind as u32, (r.x1 - r.x0) as u32];
            self.record(DUST, &words);
        }
        self.change(taken);
        // What nothing threw (a fire ate what held it, a wide box let it go) and is small comes down as rubble at
        // once, and is told as dust. As bodies, a burning street's crumbs were 500 new ones a second for as long as it
        // burnt (asked once a second, where the fire last ate), and the solver never caught up.
        let quiet = thrown.is_none_or(|(_, radius)| radius == 0);
        let (crumbs, mut pieces): (Vec<support::Loose>, Vec<support::Loose>) = pieces.into_iter().partition(|p| quiet && p.cells < SMALL);
        if !crumbs.is_empty() {
            let mut loose: Vec<([i32; 3], Kind)> = Vec::new();
            for p in &crumbs {
                let words = [((p.low[0] + p.high[0]) as f32 * 0.5).to_bits(), ((p.low[1] + p.high[1]) as f32 * 0.5).to_bits(), ((p.low[2] + p.high[2]) as f32 * 0.5).to_bits(), p.runs[0].kind as u32, p.cells as u32];
                self.record(DUST, &words);
                loose.extend(p.runs.iter().flat_map(|r| (r.x0..r.x1).map(move |x| ([x, r.y, r.z], r.kind))));
            }
            loose.sort_unstable_by_key(|&(c, _)| (c[1], c[2], c[0]));
            self.heap(&loose);
        }
        let body_cap = self.body_limit();
        let small_cap = self.debris_small_limit();
        // When loose pieces would exceed remaining body slots, prioritize the largest structural slabs so giant
        // collapsing sections always become rigid bodies while tiny splinters gracefully become dust.
        if self.list.len().saturating_add(pieces.len()) > body_cap || pieces.len() > max_bodies {
            pieces.sort_unstable_by(|a, b| b.cells.cmp(&a.cells));
        }
        let mut made = 0;
        let mut debris = self.list.iter().filter(|b| b.live.is_none() && !b.asleep).count();
        let retire_on_cap = self.tier == Tier::Phone;
        let focus = thrown.map(|(at, _)| at).or_else(|| pieces.first().map(|p| p.low));
        // Every body made in this call is spared: past the cap, the largest made a moment ago was retired for a smaller
        // one, and told as born and gone in one answer (#332). What does not fit comes down as dust, the smallest last.
        let mut made_here: Vec<u32> = Vec::new();
        for p in pieces {
            if made >= max_bodies || (p.cells < SMALL && debris >= small_cap) {
                let mid = [((p.low[0] + p.high[0]) as f32 * 0.5).to_bits(), ((p.low[1] + p.high[1]) as f32 * 0.5).to_bits(), ((p.low[2] + p.high[2]) as f32 * 0.5).to_bits()];
                self.record(DUST, &[mid[0], mid[1], mid[2], p.runs[0].kind as u32, p.cells as u32]);
                continue;
            }
            if self.list.len() >= body_cap {
                let outcome = if retire_on_cap {
                    self.retire_oldest_debris_for(&made_here, focus)
                } else {
                    sleep::RetireOutcome::None
                };
                match outcome {
                    sleep::RetireOutcome::Awake => debris = debris.saturating_sub(1),
                    sleep::RetireOutcome::Asleep => {}
                    sleep::RetireOutcome::None => {
                        let mid = [((p.low[0] + p.high[0]) as f32 * 0.5).to_bits(), ((p.low[1] + p.high[1]) as f32 * 0.5).to_bits(), ((p.low[2] + p.high[2]) as f32 * 0.5).to_bits()];
                        self.record(DUST, &[mid[0], mid[1], mid[2], p.runs[0].kind as u32, p.cells as u32]);
                        continue;
                    }
                }
            }
            made += 1;
            debris += 1;
            let size = [(p.high[0] - p.low[0]) as usize, (p.high[1] - p.low[1]) as usize, (p.high[2] - p.low[2]) as usize];
            let mut body = Body::new(self.next, support::grid_of(&p.runs, p.low, size), size, p.low).seat(self.origin);
            self.next += 1;
            if max_bodies != usize::MAX {
                body.limit_points(LUMP_POINTS);
                body.lump = true;
                body.passing = body.count < 40;
            } else if thrown.is_none() || self.list.len() > 80 {
                // Wide-box collapsing building chunks and crowded small/medium blast debris use bounded collision
                // hulls; keep large structural panels (`count >= BREAKS`) non-lump so collapsing houses still
                // collide, tip, and shatter into rubble instead of landing flat and re-baking mid-air.
                if body.count < BREAKS {
                    body.limit_points(if body.count < SMALL || self.list.len() > 80 { LUMP_POINTS } else { 64 });
                    if body.count < SMALL || self.list.len() > 80 {
                        body.lump = true;
                    }
                } else {
                    body.limit_points(64);
                }
            }
            if self.persist_debris {
                body.persist_sleep = body.qualifies_for_persist_sleep();
            }
            if let Some((at, radius)) = thrown {
                self.throw(&mut body, at, radius);
            }
            self.born(&body);
            made_here.push(body.id);
            self.list.push(body);
            self.broadphase_stale = true;
        }
        made
    }

    /// Has a wide box round a place asked about in a moment (`far`). Boxes are whole sectors, so charges set near
    /// one another ask about the same box, and one that is waiting waits again from now.
    fn ask_far(&mut self, at: [i32; 3], radius: i32) {
        let s = SIDE as i32;
        let low = [(at[0] - WIDE[0] as i32 / 2 + s / 2).div_euclid(s) * s, (at[1] - s).div_euclid(s) * s, (at[2] - WIDE[2] as i32 / 2 + s / 2).div_euclid(s) * s];
        if self.scars.len() >= 48 {
            self.scars.remove(0);
        }
        self.scars.push((at, radius));
        match self.far.iter_mut().find(|f| f.low == low) {
            Some(waiting) => {
                self.ground.unpin_box_if(waiting.low, WIDE);
                *waiting = Far::new(low, FAR_AFTER);
            }
            None => {
                let far_cap = if self.tier == Tier::Phone { 4 } else { 16 };
                if self.far.len() >= far_cap {
                    let removed = self.far.remove(0);
                    self.ground.unpin_box_if(removed.low, WIDE);
                }
                self.far.push(Far::new(low, FAR_AFTER));
            }
        }
        self.prune_ground_mutations();
    }

    /// What a narrow box could not say: a thing wider than the box round a blast stands on that box's sides, which
    /// are taken for ground, however little is left under it. So a moment after a charge a box twice as wide is asked
    /// about in blocks of four cells (support.rs `far_loose`), and what is loose there, of what a charge reached,
    /// comes out as bodies. The work is spread over the solver's calls, at most `most` cold sectors sampled in each,
    /// streaming directly into `support::Blocks` without pinning 100 × 172 KB `Sector::Bits` slots (#541).
    /// Tall undermined skyscrapers collapse progressively in bounded-memory vertical waves rather than hovering or
    /// allocating a 50+ MB `Region` at once. Returns how many bodies were made.
    fn far(&mut self, mut most: usize) -> usize {
        let Some(k) = self.far.iter().position(|f| f.wait <= 0.0) else {
            self.ground.unpin_box();
            return 0;
        };
        let low = self.far[k].low;
        #[cfg(test)]
        let t0 = std::time::Instant::now();
        if self.far[k].found.is_none() {
            let nx_sec = WIDE[0] / SIDE;
            let ny_sec = WIDE[1] / SIDE;
            let nz_sec = WIDE[2] / SIDE;
            let total_sec = nx_sec * ny_sec * nz_sec;
            let s = SIDE as i32;
            let base = [low[0].div_euclid(s), low[1].div_euclid(s), low[2].div_euclid(s)];
            let (mut blocks, mut next_sector, mut edit_gen, mut repair_sectors, mut repair_next, mut repair_rounds) =
                match self.far[k].blocks.take() {
                    Some(b) => (
                        b,
                        self.far[k].next_sector,
                        self.far[k].edit_gen,
                        std::mem::take(&mut self.far[k].repair_sectors),
                        self.far[k].repair_next,
                        self.far[k].repair_rounds,
                    ),
                    None => {
                        let by = support::BLOCK;
                        let region = Region::new(low, [WIDE[0] / by, WIDE[1] / by, WIDE[2] / by]);
                        let count = vec![0u8; region.cells.len()];
                        (
                            support::Blocks { region, count, by },
                            0,
                            self.ground.edit_gen,
                            Vec::new(),
                            0,
                            0,
                        )
                    }
                };
            let mut made = 0usize;
            // Phase 1: finish the forward scan over `0..total_sec` monotonically so continuous local edits
            // never starve `next_sector` before the bounded post-pass repair phase (#541).
            while next_sector < total_sec {
                let sy = next_sector / (nx_sec * nz_sec);
                let rem = next_sector % (nx_sec * nz_sec);
                let sz = rem / nx_sec;
                let sx = rem % nx_sec;
                let key = [base[0] + sx as i32, base[1] + sy as i32, base[2] + sz as i32];
                let cold = self.ground.sample_sector_blocks4(key, sx, sy, sz, false, &mut blocks);
                next_sector += 1;
                if cold {
                    made += 1;
                    if made >= most && next_sector < total_sec {
                        self.far[k].blocks = Some(blocks);
                        self.far[k].next_sector = next_sector;
                        self.far[k].edit_gen = edit_gen;
                        self.far[k].repair_sectors = repair_sectors;
                        self.far[k].repair_next = repair_next;
                        self.far[k].repair_rounds = repair_rounds;
                        return 0;
                    }
                }
            }
            // Phase 2: once the forward pass completes, drain any queued repairs and re-sample sectors
            // mutated since `edit_gen` (Bay pack loads, regrows, fills, or support-removing clears),
            // bounded to at most 8 post-pass rounds so continuous per-tick edits cannot livelock `Far`.
            loop {
                while repair_next < repair_sectors.len() {
                    if made >= most {
                        self.far[k].blocks = Some(blocks);
                        self.far[k].next_sector = next_sector;
                        self.far[k].edit_gen = edit_gen;
                        self.far[k].repair_sectors = repair_sectors;
                        self.far[k].repair_next = repair_next;
                        self.far[k].repair_rounds = repair_rounds;
                        return 0;
                    }
                    let lin = repair_sectors[repair_next] as usize;
                    let sy = lin / (nx_sec * nz_sec);
                    let rem = lin % (nx_sec * nz_sec);
                    let sz = rem / nx_sec;
                    let sx = rem % nx_sec;
                    let key = [base[0] + sx as i32, base[1] + sy as i32, base[2] + sz as i32];
                    let cold = self.ground.sample_sector_blocks4(key, sx, sy, sz, true, &mut blocks);
                    repair_next += 1;
                    if cold {
                        made += 1;
                    }
                }
                repair_sectors.clear();
                repair_next = 0;
                if self.ground.edit_gen == edit_gen || repair_rounds >= 8 {
                    edit_gen = self.ground.edit_gen;
                    break;
                }
                self.ground.collect_far_repair_sectors(
                    edit_gen,
                    low,
                    nx_sec,
                    ny_sec,
                    nz_sec,
                    total_sec,
                    &mut repair_sectors,
                );
                edit_gen = self.ground.edit_gen;
                if repair_sectors.is_empty() {
                    break;
                }
                if repair_sectors.len() > 1 {
                    repair_sectors.sort_unstable();
                    repair_sectors.dedup();
                }
                repair_rounds = repair_rounds.saturating_add(1);
                if made >= most {
                    self.far[k].blocks = Some(blocks);
                    self.far[k].next_sector = next_sector;
                    self.far[k].edit_gen = edit_gen;
                    self.far[k].repair_sectors = repair_sectors;
                    self.far[k].repair_next = repair_next;
                    self.far[k].repair_rounds = repair_rounds;
                    return 0;
                }
            }
            most = most.saturating_sub(made);
            self.far[k].next_sector = next_sector;
            self.far[k].edit_gen = edit_gen;
            self.far[k].repair_sectors = Vec::new();
            self.far[k].repair_next = 0;
            self.far[k].repair_rounds = repair_rounds;
            let loose = support::far_loose(&blocks, &self.scars);
            let Some((lo, mut hi)) = support::far_box(&blocks, &loose) else {
                self.far.remove(k);
                self.prune_ground_mutations();
                return 0;
            };
            // Bound `part: Region` memory on tall/wide collapses (1.2 MB on phone, 5 MB tablet, 12 MB desktop) by taking
            // the bottom vertical slab first and scheduling a follow-up wave immediately above it.
            let max_far_cells: usize = match self.tier {
                Tier::Phone => 600_000,
                Tier::Tablet => 2_500_000,
                Tier::Desktop => 6_000_000,
            };
            let dx = (hi[0] - lo[0]).max(1) as usize;
            let dz = (hi[2] - lo[2]).max(1) as usize;
            let dy = (hi[1] - lo[1]).max(1) as usize;
            let mut clamped_top = false;
            if dx.saturating_mul(dz).saturating_mul(dy) > max_far_cells {
                let by = support::BLOCK as i32;
                let max_dy = (max_far_cells / dx.saturating_mul(dz).max(1)).max(32) as i32;
                let snapped_dy = ((max_dy / by) * by).max(32);
                if lo[1] + snapped_dy < hi[1] {
                    hi[1] = lo[1] + snapped_dy;
                    clamped_top = true;
                }
            }
            let s = SIDE as i32;
            let mut keys = Vec::new();
            for sy in lo[1].div_euclid(s)..=(hi[1] - 1).div_euclid(s) {
                for sz in lo[2].div_euclid(s)..=(hi[2] - 1).div_euclid(s) {
                    for sx in lo[0].div_euclid(s)..=(hi[0] - 1).div_euclid(s) {
                        keys.push([sx, sy, sz]);
                    }
                }
            }
            let part = Region::new(lo, [(hi[0] - lo[0]) as usize, (hi[1] - lo[1]) as usize, (hi[2] - lo[2]) as usize]);
            #[cfg(test)]
            if std::env::var("TIMES").is_ok() { eprintln!("    far at {low:?}: asked in {:.0} ms ({made} sectors made); loose from {lo:?} to {hi:?} (clamped={clamped_top}), {} sectors to gather", t0.elapsed().as_secs_f32() * 1e3, keys.len()) }
            self.far[k].found = Some(Found { blocks, loose, part, keys, next: 0, clamped_top });
            self.prune_ground_mutations();
        }
        let found = self.far[k].found.as_mut().unwrap();
        while found.next < found.keys.len() {
            if most == 0 {
                return 0;
            }
            let key = found.keys[found.next];
            self.ground.fill(key);
            found.part.take(&self.ground.scratch, key[0], key[1], key[2]);
            found.next += 1;
            most -= 1;
        }
        let Far { found: Some(mut found), .. } = self.far.remove(k) else { unreachable!() };
        // The gathering took several calls: a cell that has left the world since (another charge, a landing) is not taken twice.
        let ground = &mut self.ground;
        let (pieces, dust, waves) = support::release_far_waves(
            &mut found.part,
            &found.blocks,
            &found.loose,
            true,
            found.clamped_top,
            |c| ground.solid(c[0], c[1], c[2]),
        );
        // Drop the multi-megabyte `part` and `blocks` before splitting & creating bodies.
        drop(found);
        // What stands in one piece across several houses is not one stiff thing.
        #[cfg(test)]
        let t1 = std::time::Instant::now();
        let whole = pieces.len();
        let pieces: Vec<support::Loose> = pieces.into_iter().flat_map(parts).collect();
        #[cfg(test)]
        let t2 = std::time::Instant::now();
        let (n, cells, biggest) = (pieces.len(), pieces.iter().map(|p| p.cells).sum::<usize>(), pieces.iter().map(|p| p.cells).max().unwrap_or(0));
        let made = self.take(pieces, dust, None, usize::MAX);
        // Progressive tall-tower collapse: schedule follow-up wide boxes at each sheared upper plane so a
        // 260 m skyscraper (Transamerica Pyramid) pancakes smoothly wave-by-wave to the ground.
        let s = SIDE as i32;
        for w in waves {
            let next_low = [
                (w[0] - WIDE[0] as i32 / 2 + s / 2).div_euclid(s) * s,
                (w[1] - s).div_euclid(s) * s,
                (w[2] - WIDE[2] as i32 / 2 + s / 2).div_euclid(s) * s,
            ];
            if self.scars.len() >= 48 {
                self.scars.remove(0);
            }
            self.scars.push((w, 32));
            if !self.far.iter().any(|f| f.low == next_low) {
                let far_cap = if self.tier == Tier::Phone { 4 } else { 16 };
                if self.far.len() >= far_cap {
                    let removed = self.far.remove(0);
                    self.ground.unpin_box_if(removed.low, WIDE);
                }
                self.far.push(Far::new(next_low, 0.22));
            }
        }
        #[cfg(test)]
        if std::env::var("TIMES").is_ok() { eprintln!("    far at {low:?}: last gather and pieces {:.0} ms, parts {:.0} ms, bodies {:.0} ms; {whole} pieces as {n} bodies of {cells} cells, the biggest {biggest}", (t1 - t0).as_secs_f32() * 1e3, (t2 - t1).as_secs_f32() * 1e3, t2.elapsed().as_secs_f32() * 1e3) }
        let _ = (whole, n, cells, biggest);
        made
    }

    /// A blast at a point. What it empties does not all vanish: away from its middle the stuff comes out in lumps,
    /// which are bodies thrown from it (glass, and the middle, are dust). Then what it left unheld comes loose.
    /// `after` is how many of the solver's own edits the blast's maker had heard of; `spark` is whether it sets things
    /// alight. Returns how many bodies were made.
    pub fn blast(&mut self, at: [i32; 3], radius: i32, after: Option<usize>, spark: bool) -> usize {
        let far = radius * 3 + 2;
        let edit = Edit::Ball { centre: at, radius, kind: 0 };
        let (lo, hi) = reach(&edit);
        let max_side = match self.tier {
            Tier::Phone => 96,
            Tier::Tablet => SETTLE[0].min(128),
            Tier::Desktop => SETTLE[0],
        };
        let max_y = if self.tier == Tier::Phone { 144 } else { SETTLE[1] };
        let rel_side = ((radius.max(4) * 8 + 32) as usize).min(max_side);
        let s = SIDE as i32;

        let mut insert_at = self.ground.edits.len();
        if let Some(k) = after {
            let mut seen = 0;
            for (i, &o) in self.ground.ours.iter().enumerate() {
                if o {
                    if seen == k {
                        insert_at = i;
                        break;
                    }
                    seen += 1;
                }
            }
        }
        let commutes = insert_at == self.ground.edits.len()
            || !self.ground.boxes[insert_at..].iter().any(|(a, b)| (0..3).all(|i| a[i] < hi[i] && b[i] > lo[i]));

        // Duplicate identical blast with no intervening fill in its reach empties zero cells: record and return in O(1).
        if commutes && self.ground.is_duplicate_blast(at, radius, (lo, hi)) {
            let last = insert_at == self.ground.edits.len();
            self.ground.edits.insert(insert_at, edit);
            self.ground.ours.insert(insert_at, false);
            self.ground.boxes.insert(insert_at, (lo, hi));
            self.ground.index_edit(insert_at);
            self.ground.push_latest((lo, hi));
            self.ground.record_mutation(!last, (lo, hi));
            return 0;
        }

        // Tall skyscrapers (> 36 m) are owned exclusively by `TallFar` so `Far` never runs a competing 23 MB pass on them,
        // and local `release_box` stays tight (`<= 96x144x96` on phone, `<= 112x144x112` on desktop/tablet).
        let tall_owned = radius >= FAR_FROM && radius >= 20 && self.ask_tall_far(at, radius);
        let rel_size = if tall_owned {
            let side = rel_side.min(if self.tier == Tier::Phone { 96 } else { 112 });
            [side, max_y.min(144), side]
        } else {
            [rel_side, max_y, rel_side]
        };
        let rel_low = [at[0] - rel_size[0] as i32 / 2, at[1] - 48.min(rel_size[1] as i32 / 2), at[2] - rel_size[2] as i32 / 2];
        let rel_sbox = (
            rel_low.map(|v| v.div_euclid(s)),
            [
                (rel_low[0] + rel_size[0] as i32 - 1).div_euclid(s),
                (rel_low[1] + rel_size[1] as i32 - 1).div_euclid(s),
                (rel_low[2] + rel_size[2] as i32 - 1).div_euclid(s),
            ],
        );

        #[cfg(test)]
        let t0 = std::time::Instant::now();
        let mut caught_seeds: Vec<[i32; 3]> = Vec::new();
        let mut lumps: Map<[i32; 3], Vec<([i32; 3], Kind)>> = Map::default();
        let mut loose: Vec<([i32; 3], Kind)> = Vec::new();
        let (wide, tall) = ((radius / 3).clamp(5, 14), (radius / 4).clamp(4, 11));
        let r2_f = (radius * radius) as f32;
        let inner_r2 = r2_f * 0.45;
        let core_r2 = r2_f * 0.16;
        let wander = |a: i32, b: i32, seed: u32| (hash3(a >> 2, b >> 2, seed as i32, 11) & 3) as i32;

        if commutes {
            self.ground.blast_stream(
                at,
                radius,
                Some(insert_at),
                Some(rel_sbox),
                true,
                |c| caught_seeds.push(c),
                |c, kind, d2| {
                    if material(kind) == GLASS || charged(kind) {
                        return;
                    }
                    let d2f = d2 as f32;
                    if d2f < inner_r2 {
                        loose.push((c, kind));
                    }
                    if d2f < core_r2 {
                        return;
                    }
                    let key = [
                        (c[0] + wander(c[1], c[2], 1)).div_euclid(wide),
                        (c[1] + wander(c[0], c[2], 2)).div_euclid(tall),
                        (c[2] + wander(c[0], c[1], 3)).div_euclid(wide),
                    ];
                    lumps.entry(key).or_default().push((c, kind));
                },
            );
        } else {
            self.ground.blast_stream_overlap(
                at,
                radius,
                after,
                Some(rel_sbox),
                |c| caught_seeds.push(c),
                |c, kind, d2| {
                    if material(kind) == GLASS || charged(kind) {
                        return;
                    }
                    let d2f = d2 as f32;
                    if d2f < inner_r2 {
                        loose.push((c, kind));
                    }
                    if d2f < core_r2 {
                        return;
                    }
                    let key = [
                        (c[0] + wander(c[1], c[2], 1)).div_euclid(wide),
                        (c[1] + wander(c[0], c[2], 2)).div_euclid(tall),
                        (c[2] + wander(c[0], c[1], 3)).div_euclid(wide),
                    ];
                    lumps.entry(key).or_default().push((c, kind));
                },
            );
        }
        #[cfg(test)]
        let t1 = std::time::Instant::now();
        if !caught_seeds.is_empty() {
            self.go_up(&caught_seeds);
        }
        self.invalidate_joint_world_anchors();
        self.wake_in_cells(at, at.map(|c| c + 1), far);
        self.shove(at, radius);
        let made = self.lumps_from_map(lumps, loose, at, radius, usize::MAX);
        #[cfg(test)]
        if std::env::var("TIMES").is_ok() { eprintln!("    blast of {radius}: stream {:.0} ms, lumps {:.0} ms", (t1 - t0).as_secs_f32() * 1e3, t1.elapsed().as_secs_f32() * 1e3) }
        // What can burn round the blast, and is still there, may catch: about one cell in twelve.
        if spark {
            self.ignite(at, radius + radius / 2, true);
        }
        // A hammer blow is asked about in a small box, a charge in the whole one, and then in a wider one.
        if radius >= FAR_FROM && !tall_owned {
            self.ask_far(at, radius);
        }
        made + self.release_box(at, radius, rel_size, usize::MAX)
    }

    /// Schedules a coarse 64 m skyscraper collapse check (`TallFar`, `by = 8`) when a charge strikes a tall building
    /// (`> 36 m` above the blast), auto-centering the 64 m box on the building's actual footprint so 50-60 m wide
    /// skyscrapers like the Transamerica Pyramid sit completely clear of the box's side walls.
    /// Returns `true` when `TallFar` owns this blast so `Bodies::far` skips duplicate wide-box work.
    fn ask_tall_far(&mut self, at: [i32; 3], radius: i32) -> bool {
        let s = SIDE as i32;
        let probe_y = at[1] + 140;
        let (mut cx, mut cz) = (at[0], at[2]);
        let mut tall = false;
        if crate::bay::on() {
            // Find a tall building column near `at` (blast may be on an outer wall or inside a fresh crater).
            let mut seed: Option<[i32; 2]> = None;
            'find: for r in [0i32, 32, 64, 112] {
                for &(dx, dz) in &[(0, 0), (r, 0), (-r, 0), (0, r), (0, -r), (r, r), (-r, r), (r, -r), (-r, -r)] {
                    let (px, pz) = (at[0] + dx, at[2] + dz);
                    let (_, top, _) = crate::bay::column_built(px, pz);
                    if top > at[1] + 360 {
                        seed = Some([px, pz]);
                        break 'find;
                    }
                    if r == 0 {
                        break;
                    }
                }
            }
            if let Some([sx0, sz0]) = seed {
                tall = true;
                let (mut x_lo, mut x_hi) = (sx0, sx0);
                while sx0 - x_lo < 440 && crate::bay::column_built(x_lo - 16, sz0).1 > probe_y { x_lo -= 16; }
                while x_hi - sx0 < 440 && crate::bay::column_built(x_hi + 16, sz0).1 > probe_y { x_hi += 16; }
                let mx = (x_lo + x_hi) / 2;
                let (mut z_lo, mut z_hi) = (sz0, sz0);
                while sz0 - z_lo < 440 && crate::bay::column_built(mx, z_lo - 16).1 > probe_y { z_lo -= 16; }
                while z_hi - sz0 < 440 && crate::bay::column_built(mx, z_hi + 16).1 > probe_y { z_hi += 16; }
                let mz = (z_lo + z_hi) / 2;
                // Second X and Z cross-pass to converge accurately on tapered/L-shaped towers even from a corner blast.
                let (mut x_lo2, mut x_hi2) = (mx, mx);
                while mx - x_lo2 < 440 && crate::bay::column_built(x_lo2 - 16, mz).1 > probe_y { x_lo2 -= 16; }
                while x_hi2 - mx < 440 && crate::bay::column_built(x_hi2 + 16, mz).1 > probe_y { x_hi2 += 16; }
                cx = (x_lo2 + x_hi2) / 2;
                let (mut z_lo2, mut z_hi2) = (mz, mz);
                while mz - z_lo2 < 440 && crate::bay::column_built(cx, z_lo2 - 16).1 > probe_y { z_lo2 -= 16; }
                while z_hi2 - mz < 440 && crate::bay::column_built(cx, z_hi2 + 16).1 > probe_y { z_hi2 += 16; }
                cz = (z_lo2 + z_hi2) / 2;
            }
        } else {
            let (_, last) = city::span(at[0].div_euclid(s), at[2].div_euclid(s), 0);
            if last * s + s > at[1] + 360 {
                tall = true;
            }
        }
        if !tall {
            return false;
        }
        if self.scars.len() >= 48 {
            self.scars.remove(0);
        }
        self.scars.push((at, radius));
        let low = [
            (cx - TALL_WIDE[0] as i32 / 2 + s / 2).div_euclid(s) * s,
            (at[1] - s).div_euclid(s) * s,
            (cz - TALL_WIDE[2] as i32 / 2 + s / 2).div_euclid(s) * s,
        ];
        // Deduplicate overlapping base-blast skyscraper jobs (within 2 horizontal / 1 vertical sector) while never
        // hijacking an in-flight upward progressive-collapse `cascade` wave.
        match self.tall_far.iter_mut().find(|f| {
            !f.cascade
                && (f.low[0] - low[0]).abs() <= 2 * s
                && (f.low[1] - low[1]).abs() <= s
                && (f.low[2] - low[2]).abs() <= 2 * s
        }) {
            Some(waiting) => {
                if waiting.blocks.is_some() {
                    waiting.recheck = true;
                    waiting.recheck_low = Some(low);
                } else {
                    waiting.low = low;
                    waiting.wait = waiting.wait.min(0.25);
                }
            }
            None => {
                let tall_cap = if self.tier == Tier::Phone { 3 } else { 8 };
                if self.tall_far.len() >= tall_cap {
                    // Evict an idle base job first if present, preserving active upward cascades.
                    if let Some(ev) = self.tall_far.iter().position(|f| !f.cascade) {
                        self.tall_far.remove(ev);
                    } else {
                        self.tall_far.remove(0);
                    }
                }
                self.tall_far.push(TallFar { low, wait: 0.25, blocks: None, next_col: 0, next_sy: 0, recheck: false, recheck_low: None, cascade: false, cleave: None });
            }
        }
        true
    }

    /// Advances one queued 64 m skyscraper collapse job (`TallFar`): samples `8x8x8` coarse blocks column-by-column
    /// with strict per-frame work budgets (`<= 1` edited sector fill per frame, skipping empty air columns for free),
    /// runs `support::tall_far_loose` with true overburden weight + horizontal cross-section shear, clears loose slabs
    /// in bounded vertical waves, spawns tumbling facade chunks + billowing dust, and schedules the next upward
    /// wave until the whole tower reaches the ground.
    fn tall_far_step(&mut self, mut budget_fills: usize) -> usize {
        // Prioritize active upward collapse cascades over newly queued base scans so an ongoing collapse never pauses.
        let Some(k) = self
            .tall_far
            .iter()
            .position(|f| f.cascade && f.wait <= 0.0)
            .or_else(|| self.tall_far.iter().position(|f| f.wait <= 0.0))
        else {
            return 0;
        };
        let low = self.tall_far[k].low;
        let s = SIDE as i32;
        let (sx_n, sy_n, sz_n) = (TALL_WIDE[0] / SIDE, TALL_WIDE[1] / SIDE, TALL_WIDE[2] / SIDE);
        let total_cols = sx_n * sz_n;
        if self.tall_far[k].blocks.is_none() {
            let bsize = [TALL_WIDE[0] / TALL_BLOCK, TALL_WIDE[1] / TALL_BLOCK, TALL_WIDE[2] / TALL_BLOCK];
            let region = Region::new(low, bsize);
            let count = vec![0u8; region.cells.len()];
            self.tall_far[k].blocks = Some(support::Blocks { region, count, by: TALL_BLOCK });
            self.tall_far[k].next_col = 0;
            self.tall_far[k].next_sy = 0;
        }
        let base_s = low.map(|v| v.div_euclid(s));
        let mut work_cols = 0usize;
        let max_cols_per_frame = if self.tier == Tier::Desktop { 8 } else { 6 };
        let initial_fills = budget_fills;
        while self.tall_far[k].next_col < total_cols {
            let idx = self.tall_far[k].next_col;
            let start_sy = self.tall_far[k].next_sy;
            let dst_sx = idx % sx_n;
            let dst_sz = idx / sx_n;
            let blocks = self.tall_far[k].blocks.as_mut().unwrap();
            let (next_sy, did_work) = self.ground.sample_col_coarse8(
                base_s[0] + dst_sx as i32,
                base_s[1],
                base_s[2] + dst_sz as i32,
                dst_sx,
                dst_sz,
                start_sy,
                sy_n,
                &mut budget_fills,
                blocks,
            );
            if next_sy < sy_n {
                self.tall_far[k].next_sy = next_sy;
                return 0;
            }
            self.tall_far[k].next_col += 1;
            self.tall_far[k].next_sy = 0;
            if did_work {
                work_cols += 1;
                if work_cols >= max_cols_per_frame {
                    return 0;
                }
            }
        }
        // Defer wave emission to the next frame if this frame already spent time sampling columns/fills,
        // keeping wave-firing latency completely separate from column sampling.
        if work_cols > 0 || budget_fills < initial_fills {
            return 0;
        }

        let TallFar { low, blocks: Some(mut blocks), recheck, recheck_low, cascade, cleave, .. } = self.tall_far.remove(k) else { unreachable!() };
        let [bnx, bny, bnz] = blocks.region.size;
        let blayer = bnx * bnz;
        let top_y = low[1] + TALL_WIDE[1] as i32;
        let mut overburden = vec![0u32; blayer];
        let top_off = (bny - 1) * blayer;
        let top2_off = bny.saturating_sub(2) * blayer;
        const QUINCUNX: [(i32, i32); 5] = [(4, 4), (0, 0), (7, 0), (0, 7), (7, 7)];
        for bz in 0..bnz {
            let wz0 = low[2] + (bz as i32) * TALL_BLOCK as i32;
            for bx in 0..bnx {
                let col = bz * bnx + bx;
                if blocks.count[top_off + col] == 0 && blocks.count[top2_off + col] == 0 {
                    continue;
                }
                let wx0 = low[0] + (bx as i32) * TALL_BLOCK as i32;
                let roof_y = if crate::bay::on() {
                    let mut best = i32::MIN;
                    for &(ox, oz) in &QUINCUNX {
                        best = best.max(crate::bay::column_built(wx0 + ox, wz0 + oz).1);
                    }
                    best
                } else {
                    city::span((wx0 + 4).div_euclid(s), (wz0 + 4).div_euclid(s), 0).1 * s + s
                };
                if roof_y > top_y {
                    overburden[col] = ((roof_y - top_y).min(3200) as u32) * 64;
                }
            }
        }

        // A Cleave's kerf is thinner than a block: the blocks it straddles are taken for air while what is loose is
        // asked, then given back, and those under a block that came loose clear only over the sheet (#254).
        let planes: Vec<CleavePlane> = self.cleaves.iter().copied().chain(cleave.map(|c| c.0)).collect();
        let severed = sever(&mut blocks, &planes);
        let mut loose = support::tall_far_loose(&blocks, &overburden, &self.scars);
        // A cut lets go of the piece it freed, over its sheet: not of whatever else the box's rule finds loose round
        // it or under it.
        if let Some((plane, foot)) = cleave {
            for by in 0..bny {
                for bz in 0..bnz {
                    for bx in 0..bnx {
                        let c = [low[0] + bx as i32 * 8, low[1] + by as i32 * 8, low[2] + bz as i32 * 8];
                        let out = c[0] + 8 <= foot[0] || c[0] >= foot[2] || c[2] + 8 <= foot[1] || c[2] >= foot[3];
                        if out || plane.side(c.map(|v| v as f32 + 4.0)) <= 0.0 {
                            loose[bx + bnx * (bz + bnz * by)] = false;
                        }
                    }
                }
            }
        }
        let clip = unsever(&mut blocks, &severed, &mut loose, &planes);
        let clip_at = |i: usize| if clip.is_empty() { i32::MIN } else { clip.get(&i).copied().unwrap_or(i32::MIN) };
        // Find vertical range of loose non-ground built blocks.
        let (mut lo_by, mut hi_by, mut loose_count) = (bny, 0usize, 0usize);
        for by in 0..bny {
            let y_off = by * blayer;
            for i in y_off..y_off + blayer {
                if loose[i] && blocks.count[i] > 0 && !support::is_ground(blocks.region.cells[i]) {
                    lo_by = lo_by.min(by);
                    hi_by = hi_by.max(by + 1);
                    loose_count += 1;
                }
            }
        }
        if loose_count == 0 {
            let next = recheck_low.unwrap_or(low);
            if recheck && !self.tall_far.iter().any(|f| f.low == next) {
                self.tall_far.push(TallFar { low: next, wait: 0.15, blocks: None, next_col: 0, next_sy: 0, recheck: false, recheck_low: None, cascade, cleave });
            }
            return 0;
        }

        // Collapse in bounded vertical waves (`>= 8` layers = `6.4 m` = 1 full sector tall so `next_low[1]` strictly climbs).
        let avg_blocks_per_layer = loose_count / (hi_by - lo_by).max(1);
        let max_layers = if avg_blocks_per_layer <= 220 {
            16
        } else if avg_blocks_per_layer <= 450 {
            12
        } else {
            8
        };
        let slice_hi_by = (lo_by + max_layers).min(hi_by);
        let top_loose = (0..blayer).any(|col| {
            overburden[col] > 0 && (loose[top_off + col] || loose[top2_off + col])
        });
        #[cfg(test)]
        if std::env::var("TIMES").is_ok() { eprintln!("    tall wave at {low:?}: loose {loose_count} in layers {lo_by}..{hi_by} of {bny}, this wave to {slice_hi_by}; {} blocks severed, {} clipped, cascade {cascade}", severed.len(), clip.len()) }
        // What a cut freed has no plan of the city's over it: it goes on up while it reaches the box's top.
        let hits_top = slice_hi_by < hi_by || (hi_by + 1 >= bny && (top_loose || cleave.is_some()));

        // Compute top-plane centroid (for follow-up wave) and collect outer-perimeter blocks (for facade chunks + dust).
        let (mut top_sx, mut top_sz, mut top_cnt) = (0i64, 0i64, 0i64);
        let (mut mid_sx, mut mid_sy, mut mid_sz, mut mid_cnt) = (0i64, 0i64, 0i64, 0i64);
        let mut perim: Vec<(usize, usize, usize, Kind)> = Vec::new();
        let is_loose_built = |bx: usize, by: usize, bz: usize| -> bool {
            let i = bx + bnx * (bz + bnz * by);
            loose[i] && blocks.count[i] > 0 && !support::is_ground(blocks.region.cells[i])
        };
        for by in lo_by..slice_hi_by {
            let wy = low[1] + (by as i32) * 8 + 4;
            for bz in 0..bnz {
                let wz = low[2] + (bz as i32) * 8 + 4;
                for bx in 0..bnx {
                    let i = bx + bnx * (bz + bnz * by);
                    if !loose[i] || blocks.count[i] == 0 || support::is_ground(blocks.region.cells[i]) {
                        continue;
                    }
                    let wx = low[0] + (bx as i32) * 8 + 4;
                    mid_sx += wx as i64;
                    mid_sy += wy as i64;
                    mid_sz += wz as i64;
                    mid_cnt += 1;
                    if by + 1 == slice_hi_by {
                        top_sx += wx as i64;
                        top_sz += wz as i64;
                        top_cnt += 1;
                    }
                    let on_edge = bx == 0 || bx + 1 == bnx || bz == 0 || bz + 1 == bnz
                        || !is_loose_built(bx - 1, by, bz)
                        || !is_loose_built(bx + 1, by, bz)
                        || !is_loose_built(bx, by, bz - 1)
                        || !is_loose_built(bx, by, bz + 1);
                    if on_edge {
                        perim.push((bx, by, bz, blocks.region.cells[i]));
                    }
                }
            }
        }

        let center = if mid_cnt > 0 {
            [(mid_sx / mid_cnt) as f32, (mid_sy / mid_cnt) as f32, (mid_sz / mid_cnt) as f32]
        } else {
            [low[0] as f32 + 320.0, low[1] as f32 + 128.0, low[2] as f32 + 320.0]
        };

        // Build per-slice clearing mask with a multi-ring air-only halo (`blocks.count == 0`, NEVER touching any
        // non-loose solid block of a neighboring building):
        // - Ring 1 & 2 (1.6 m horizontally + 1 layer up): clears sloped facade edges, `What::By` cornices/ribs, and
        //   coarse 2 m / 4 m LOD 3-4 pack footprints that extend past the fine 0.25 m outline.
        // - Ring 3 (2.4 m horizontally, only > 120 m up in open sky): clears coarse 4 m pack shifts on narrow spires
        //   and high elevator wings (e.g. Transamerica Pyramid y = 120..263 m).
        let slice_ny = slice_hi_by - lo_by;
        let mut clear_mask = vec![false; slice_ny * blayer];
        let mut ring1 = vec![false; slice_ny * blayer];
        let approx_g = city::ground(center[0] as i32, center[2] as i32);
        let is_empty_air = |bx: usize, by: usize, bz: usize| -> bool {
            let ni = bx + bnx * (bz + bnz * by);
            blocks.count[ni] == 0 && !support::is_ground(blocks.region.cells[ni])
        };
        for by in lo_by..slice_hi_by {
            let ly = by - lo_by;
            for bz in 0..bnz {
                for bx in 0..bnx {
                    if !is_loose_built(bx, by, bz) {
                        continue;
                    }
                    clear_mask[ly * blayer + bz * bnx + bx] = true;
                    // Ring 1: air-only 8-connected horizontal halo + 1 layer up within the slice.
                    for dz in -1isize..=1 {
                        let nz_i = bz as isize + dz;
                        if nz_i < 0 || nz_i >= bnz as isize {
                            continue;
                        }
                        let nz = nz_i as usize;
                        for dx in -1isize..=1 {
                            if dx == 0 && dz == 0 {
                                continue;
                            }
                            let nx_i = bx as isize + dx;
                            if nx_i < 0 || nx_i >= bnx as isize {
                                continue;
                            }
                            let nx = nx_i as usize;
                            if is_empty_air(nx, by, nz) {
                                let dst = ly * blayer + nz * bnx + nx;
                                clear_mask[dst] = true;
                                ring1[dst] = true;
                            }
                        }
                    }
                    if by + 1 < slice_hi_by && is_empty_air(bx, by + 1, bz) {
                        let dst = (ly + 1) * blayer + bz * bnx + bx;
                        clear_mask[dst] = true;
                        ring1[dst] = true;
                    }
                }
            }
        }
        // Ring 2+: expand strictly from empty-air frontier blocks into empty air (`blocks.count == 0`, never crossing
        // any non-loose solid building) so coarse LOD 3-5 packs (up to 3.2 m/voxel at >160-200 m spires/wings) clear
        // cleanly without ever clipping neighboring structures.
        for ly in 0..slice_ny {
            let by = lo_by + ly;
            let wy = low[1] + (by as i32) * 8;
            let extra_rings: usize = if wy > approx_g + 2000 {
                7 // total 8 rings (6.4 m) in open sky > 200 m for LOD 5 (3.2 m) spire/wing pack quantization
            } else if wy > approx_g + 1600 {
                5 // total 6 rings (4.8 m) in open sky > 160 m for LOD 5 upper wings
            } else if wy > approx_g + 1200 {
                2 // total 3 rings (2.4 m) in open sky > 120 m for LOD 4
            } else {
                1 // total 2 rings (1.6 m) near surrounding roofs
            };
            let mut frontier: Vec<(usize, usize)> = Vec::new();
            let mut next_frontier: Vec<(usize, usize)> = Vec::new();
            for bz in 0..bnz {
                for bx in 0..bnx {
                    if ring1[ly * blayer + bz * bnx + bx] {
                        frontier.push((bx, bz));
                    }
                }
            }
            for _ in 0..extra_rings {
                if frontier.is_empty() {
                    break;
                }
                next_frontier.clear();
                for &(bx, bz) in &frontier {
                    for (dx, dz) in [(-1isize, 0isize), (1, 0), (0, -1), (0, 1), (-1, -1), (1, -1), (-1, 1), (1, 1)] {
                        let nx_i = bx as isize + dx;
                        let nz_i = bz as isize + dz;
                        if nx_i < 0 || nx_i >= bnx as isize || nz_i < 0 || nz_i >= bnz as isize {
                            continue;
                        }
                        let (nx, nz) = (nx_i as usize, nz_i as usize);
                        let dst = ly * blayer + nz * bnx + nx;
                        if !clear_mask[dst] && is_empty_air(nx, by, nz) {
                            clear_mask[dst] = true;
                            next_frontier.push((nx, nz));
                        }
                    }
                }
                std::mem::swap(&mut frontier, &mut next_frontier);
            }
        }

        // Precompute 4-corner maximum ground height per cleared `(bx, bz)` column so sloped sidewalks/kerbs are never carved.
        let mut col_ground = vec![i32::MIN; blayer];
        for bz in 0..bnz {
            let wz0 = low[2] + (bz as i32) * 8;
            for bx in 0..bnx {
                let col = bz * bnx + bx;
                let mut any_in_col = false;
                for ly in 0..slice_ny {
                    if clear_mask[ly * blayer + col] {
                        any_in_col = true;
                        break;
                    }
                }
                if any_in_col {
                    let wx0 = low[0] + (bx as i32) * 8;
                    let g_max = city::ground(wx0, wz0)
                        .max(city::ground(wx0 + 7, wz0))
                        .max(city::ground(wx0, wz0 + 7))
                        .max(city::ground(wx0 + 7, wz0 + 7));
                    col_ground[col] = g_max;
                }
            }
        }

        // Spawn up to 8-10 dramatic tumbling facade/structural chunks from the outer shell before clearing world cells.
        let body_cap = self.body_limit();
        let mut made = 0usize;
        if !perim.is_empty() && self.list.len() < body_cap {
            let want = (body_cap - self.list.len()).min(if self.tier == Tier::Desktop { 10 } else { 8 });
            let step = (perim.len() / want.max(1)).max(1);
            for idx in (0..perim.len()).step_by(step).take(want) {
                let (bx, by, bz, rep_kind) = perim[idx];
                let wx0 = low[0] + (bx as i32) * 8;
                let wy0 = (low[1] + (by as i32) * 8).max(col_ground[bz * bnx + bx] + 2);
                let wz0 = low[2] + (bz as i32) * 8;
                let (cw, ch, cd) = (8usize, 10usize, 8usize);
                let mut grid = vec![0 as Kind; cw * ch * cd];
                let mut solid_n = 0usize;
                let fallback = if rep_kind != 0 { rep_kind } else { crate::kinds::kind(CONCRETE, crate::kinds::WHITE) };
                for dy in 0..ch {
                    for dz in 0..cd {
                        for dx in 0..cw {
                            // Carve ragged concrete corners deterministically so chunks look fractured, not identical cubes.
                            let edge = (dx == 0 || dx + 1 == cw) as u32 + (dy == 0 || dy + 1 == ch) as u32 + (dz == 0 || dz + 1 == cd) as u32;
                            if edge >= 2 && (hash3(wx0 + dx as i32, wy0 + dy as i32, wz0 + dz as i32, 41) & 3) != 0 {
                                continue;
                            }
                            grid[dx + cw * (dz + cd * dy)] = fallback;
                            solid_n += 1;
                        }
                    }
                }
                if solid_n < 16 {
                    continue;
                }
                let mut body = Body::new(self.next, grid, [cw, ch, cd], [wx0, wy0, wz0]).seat(self.origin);
                self.next += 1;
                body.limit_points(LUMP_POINTS);
                body.lump = true;
                body.broken = 1;
                let from = self.origin.told(body.pos);
                let out = unit([from[0] - center[0], 0.0, from[2] - center[2]]);
                let h = |seed: u32| hash3(wx0, wy0, wz0, seed) as f32 / u32::MAX as f32 - 0.5;
                body.vel = [out[0] * (22.0 + h(1) * 18.0), -20.0 + h(2) * 16.0, out[2] * (22.0 + h(3) * 18.0)];
                body.spin = [h(4) * 3.0, h(5) * 2.5, h(6) * 3.0];
                self.born(&body);
                self.list.push(body);
                self.broadphase_stale = true;
                made += 1;
            }
        }

        // Emit billowing dust clouds along the collapse perimeter.
        if !perim.is_empty() {
            let dust_n = perim.len().min(14);
            let d_step = (perim.len() / dust_n.max(1)).max(1);
            for idx in (0..perim.len()).step_by(d_step).take(dust_n) {
                let (bx, by, bz, kind) = perim[idx];
                let px = (low[0] + (bx as i32) * 8 + 4) as f32;
                let py = (low[1] + (by as i32) * 8 + 4) as f32;
                let pz = (low[2] + (bz as i32) * 8 + 4) as f32;
                self.record(DUST, &[px.to_bits(), py.to_bits(), pz.to_bits(), kind as u32, 240]);
            }
        }

        // Emit greedy 3D-merged `BoxRun`s (400x smaller than 1-cell `Run`s: ~50-150 boxes = 2 KB per wave instead of 1 MB!).
        let mut clear_boxes: Vec<BoxRun> = Vec::with_capacity(256);
        let mut layer_slabs: Vec<BoxRun> = Vec::with_capacity(bnz * 2);
        let mut prev_layer_start = 0usize;
        for by in lo_by..slice_hi_by {
            let ly = by - lo_by;
            let y0 = low[1] + (by as i32) * 8;
            let cap_top = !hits_top && by + 1 == slice_hi_by;
            layer_slabs.clear();
            for bz in 0..bnz {
                let z0 = low[2] + (bz as i32) * 8;
                let z1 = z0 + 8;
                let mut bx = 0usize;
                while bx < bnx {
                    if !clear_mask[ly * blayer + bz * bnx + bx] {
                        bx += 1;
                        continue;
                    }
                    let start_bx = bx;
                    let min_y = (col_ground[bz * bnx + bx] + 2).max(y0).max(clip_at(bx + bnx * (bz + bnz * by)));
                    let all_sky_above = cap_top
                        && (by + 1 >= bny || blocks.count[(by + 1) * blayer + bz * bnx + bx] == 0);
                    bx += 1;
                    while bx < bnx && clear_mask[ly * blayer + bz * bnx + bx] {
                        let col = bz * bnx + bx;
                        let gy = (col_ground[col] + 2).max(y0).max(clip_at(bx + bnx * (bz + bnz * by)));
                        let sky_here = cap_top && (by + 1 >= bny || blocks.count[(by + 1) * blayer + col] == 0);
                        if gy != min_y || sky_here != all_sky_above {
                            break;
                        }
                        bx += 1;
                    }
                    let y1 = if all_sky_above {
                        if y0 > approx_g + 1200 {
                            let (_, span_last) = city::span(
                                (low[0] + (start_bx as i32) * 8).div_euclid(s),
                                z0.div_euclid(s),
                                0,
                            );
                            (y0 + 200).max((span_last + 1) * s)
                        } else {
                            y0 + 40
                        }
                    } else {
                        y0 + 8
                    };
                    if min_y < y1 {
                        let rx0 = low[0] + (start_bx as i32) * 8;
                        let rx1 = low[0] + (bx as i32) * 8;
                        // Merge identical `(x0, x1, y0, y1)` across adjacent `z` strips!
                        if let Some(prev) = layer_slabs.iter_mut().rev().find(|p| p.z1 == z0 && p.x0 == rx0 && p.x1 == rx1 && p.y0 == min_y && p.y1 == y1) {
                            prev.z1 = z1;
                        } else {
                            layer_slabs.push(BoxRun { x0: rx0, x1: rx1, y0: min_y, y1, z0, z1, kind: 0 });
                        }
                    }
                }
            }
            // Merge identical `(x0, x1, z0, z1)` vertically across adjacent `by` layers!
            let next_start = clear_boxes.len();
            for slab in layer_slabs.drain(..) {
                if let Some(below) = clear_boxes[prev_layer_start..next_start]
                    .iter_mut()
                    .find(|p| p.y1 == slab.y0 && p.x0 == slab.x0 && p.x1 == slab.x1 && p.z0 == slab.z0 && p.z1 == slab.z1)
                {
                    below.y1 = slab.y1;
                } else {
                    clear_boxes.push(slab);
                }
            }
            if clear_boxes.len() > next_start {
                prev_layer_start = next_start;
            }
        }
        // Pre-mark sectors wholly above ground that this wave empties to 100% air as `Kept::Same(0)` + `Sector::Air`
        // BEFORE `self.change_boxes(clear_boxes)`: both `Ground::push` and `Ground::boxes_update` skip them in O(1),
        // and falling chunks tumbling through the emptied 260 m of sky never trigger 11 ms `fill_of` rebuilds!
        let max_ground = col_ground.iter().copied().filter(|&g| g != i32::MIN).max().unwrap_or(i32::MIN);
        if max_ground != i32::MIN {
            const B8: usize = 8;
            for dst_sy in 0..sy_n {
                let y_lo = low[1] + (dst_sy as i32) * s;
                if y_lo <= max_ground + 128 {
                    continue;
                }
                let by0 = dst_sy * B8;
                let by1 = by0 + B8;
                if by1 <= lo_by || by0 >= slice_hi_by {
                    continue;
                }
                for dst_sz in 0..sz_n {
                    let bz0 = dst_sz * B8;
                    for dst_sx in 0..sx_n {
                        let bx0 = dst_sx * B8;
                        let mut any_cleared = false;
                        let mut any_remaining = false;
                        'chk: for by in by0..by1 {
                            let in_wave = by >= lo_by && by < slice_hi_by;
                            for bz in bz0..bz0 + B8 {
                                for bx in bx0..bx0 + B8 {
                                    let i = bx + bnx * (bz + bnz * by);
                                    if blocks.region.cells[i] == 0 {
                                        continue;
                                    }
                                    if in_wave && loose[i] && blocks.count[i] > 0 && !support::is_ground(blocks.region.cells[i]) && clip_at(i) == i32::MIN {
                                        any_cleared = true;
                                    } else {
                                        any_remaining = true;
                                        break 'chk;
                                    }
                                }
                            }
                        }
                        if any_cleared && !any_remaining {
                            self.ground.mark_air([base_s[0] + dst_sx as i32, base_s[1] + dst_sy as i32, base_s[2] + dst_sz as i32]);
                        }
                    }
                }
            }
        }
        self.change_boxes(clear_boxes);

        // Schedule the next upward progressive pancake wave if more building remains above this slice.
        if hits_top && top_cnt > 0 {
            let next_cx = (top_sx / top_cnt) as i32;
            let next_cz = (top_sz / top_cnt) as i32;
            let next_y = low[1] + (slice_hi_by as i32) * 8;
            // Keep the horizontal footprint aligned to the tower base unless the upper centroid moved significantly,
            // so narrow side wings (e.g. Transamerica Pyramid elevator wings) stay inside the 64 m box.
            let old_cx = low[0] + TALL_WIDE[0] as i32 / 2;
            let old_cz = low[2] + TALL_WIDE[2] as i32 / 2;
            let use_cx = if (next_cx - old_cx).abs() <= 96 { old_cx } else { next_cx };
            let use_cz = if (next_cz - old_cz).abs() <= 96 { old_cz } else { next_cz };
            let next_low = [
                (use_cx - TALL_WIDE[0] as i32 / 2 + s / 2).div_euclid(s) * s,
                (next_y - 24).div_euclid(s) * s,
                (use_cz - TALL_WIDE[2] as i32 / 2 + s / 2).div_euclid(s) * s,
            ];
            if self.scars.len() >= 48 {
                self.scars.remove(0);
            }
            self.scars.push(([next_cx, next_y, next_cz], 40));
            if !self.tall_far.iter().any(|f| f.low == next_low) {
                let tall_cap = if self.tier == Tier::Phone { 3 } else { 8 };
                if self.tall_far.len() >= tall_cap {
                    if let Some(ev) = self.tall_far.iter().position(|f| !f.cascade) {
                        self.tall_far.remove(ev);
                    } else {
                        self.tall_far.remove(0);
                    }
                }
                self.tall_far.push(TallFar { low: next_low, wait: 0.05, blocks: None, next_col: 0, next_sy: 0, recheck: false, recheck_low: None, cascade: true, cleave });
            }
        } else if recheck && !self.tall_far.iter().any(|f| f.low == low) {
            let next = recheck_low.unwrap_or(low);
            self.tall_far.push(TallFar { low: next, wait: 0.15, blocks: None, next_col: 0, next_sy: 0, recheck: false, recheck_low: None, cascade: false, cleave });
        }
        made
    }

    /// Converts collected blast lumps and inner loose rubble into thrown rigid bodies, rubble heaps, and dust.
    fn lumps_from_map(
        &mut self,
        lumps: Map<[i32; 3], Vec<([i32; 3], Kind)>>,
        mut loose: Vec<([i32; 3], Kind)>,
        at: [i32; 3],
        radius: i32,
        max_lumps: usize,
    ) -> usize {
        let mut keys: Vec<[i32; 3]> = lumps.keys().copied().collect();
        keys.sort_unstable();
        let body_cap = self.body_limit();
        let small_cap = self.debris_small_limit();
        let mut made = 0;
        let mut debris = self.list.iter().filter(|b| b.live.is_none() && !b.asleep).count();
        let retire_on_cap = self.tier == Tier::Phone;
        let mut made_here: Vec<u32> = Vec::new();
        for key in keys {
            let cells = &lumps[&key];
            // What is too small to be a body, or past the active body limit, becomes dust rather than flooding `heap()`.
            if made >= max_lumps || (cells.len() < SMALL && debris >= small_cap) {
                let (p, kind) = cells[0];
                self.record(DUST, &[(p[0] as f32).to_bits(), (p[1] as f32).to_bits(), (p[2] as f32).to_bits(), kind as u32, cells.len() as u32]);
                continue;
            }
            if cells.len() < 3 {
                loose.extend(cells.iter().copied());
                continue;
            }
            if self.list.len() >= body_cap {
                let outcome = if retire_on_cap {
                    self.retire_oldest_debris_for(&made_here, Some(at))
                } else {
                    sleep::RetireOutcome::None
                };
                match outcome {
                    sleep::RetireOutcome::Awake => debris = debris.saturating_sub(1),
                    sleep::RetireOutcome::Asleep => {}
                    sleep::RetireOutcome::None => {
                        let (p, kind) = cells[0];
                        self.record(DUST, &[(p[0] as f32).to_bits(), (p[1] as f32).to_bits(), (p[2] as f32).to_bits(), kind as u32, cells.len() as u32]);
                        continue;
                    }
                }
            }
            let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
            for (c, _) in cells {
                for a in 0..3 {
                    lo[a] = lo[a].min(c[a]);
                    hi[a] = hi[a].max(c[a] + 1);
                }
            }
            let size = [(hi[0] - lo[0]) as usize, (hi[1] - lo[1]) as usize, (hi[2] - lo[2]) as usize];
            let mut grid = vec![0 as Kind; size[0] * size[1] * size[2]];
            for (c, kind) in cells {
                grid[(c[0] - lo[0]) as usize + size[0] * ((c[2] - lo[2]) as usize + size[2] * (c[1] - lo[1]) as usize)] = *kind;
            }
            let mut body = Body::new(self.next, grid, size, lo).seat(self.origin);
            self.next += 1;
            body.lump = true;
            // A lump meets only the world, and lies where it lands: a few points do. With all a body's size allows
            // (112 for a lump of a hundred cells) 1,700 bodies were tried at 150,000 points a call, and in the page
            // the solver ran four times behind.
            body.limit_points(LUMP_POINTS);
            body.passing = max_lumps != usize::MAX && body.count < 40;
            self.throw(&mut body, at, radius);
            self.born(&body);
            made_here.push(body.id);
            self.list.push(body);
            self.broadphase_stale = true;
            made += 1;
            debris += 1;
        }
        if max_lumps == usize::MAX {
            // Solid-core skyscraper craters can vaporize 40,000+ inner concrete cells at once; cap instant heap
            // rubble per blast so the crater stays carved open and `EDIT` runs stay compact, turning the rest to dust.
            const BLAST_HEAP_CAP: usize = 4_000;
            if loose.len() > BLAST_HEAP_CAP {
                let extra = loose.len() - BLAST_HEAP_CAP;
                let step = (loose.len() + BLAST_HEAP_CAP - 1) / BLAST_HEAP_CAP;
                let mut kept = Vec::with_capacity(BLAST_HEAP_CAP);
                for (idx, item) in loose.iter().copied().enumerate() {
                    if idx % step == 0 {
                        kept.push(item);
                    }
                }
                if let Some(&(p, kind)) = loose.first() {
                    self.record(DUST, &[(p[0] as f32).to_bits(), (p[1] as f32).to_bits(), (p[2] as f32).to_bits(), kind as u32, extra.min(4096) as u32]);
                }
                loose = kept;
            }
            loose.sort_unstable_by_key(|&(c, _)| (c[1], c[2], c[0]));
            self.heap(&loose);
        } else if !loose.is_empty() {
            // Crash crumbs cost no solver bodies or subsequent world/GPU sector rebuilds.
            self.record(DUST, &[(at[0] as f32).to_bits(), (at[1] as f32).to_bits(), (at[2] as f32).to_bits(), loose[0].1 as u32, loose.len() as u32]);
        }
        made
    }

    /// A body that lands hard breaks what it lands on: where it struck, the world is emptied as by a small blast (as
    /// far as each material gives), what was there comes out as lumps, and what that leaves unheld comes loose.
    /// `push` is how hard it struck: its weight times the speed it lost.
    fn crush(&mut self, at: [i32; 3], push: f32, fragments: bool) {
        let radius = ((push / 500.0).cbrt() as i32).clamp(2, 6);
        let far = radius * 3 + 4;
        self.wake_in_cells(at, at.map(|c| c + 1), far);
        let hit_mat = material(self.ground.kind(at[0], at[1], at[2]));
        // Detect street/park trees (leaves at impact or canopy above a struck wood trunk) so a severed trunk
        // uses a tall upward-biased support box and does not leave its crown hovering in mid-air, without
        // widening masonry/house collapse crushes.
        let is_tree = hit_mat == LEAVES || (hit_mat == WOOD && {
            let mut has_canopy = false;
            let mut y = at[1] + 6;
            while y <= at[1] + 120 {
                if material(self.ground.kind(at[0], y, at[2])) == LEAVES
                    || material(self.ground.kind(at[0] + 6, y, at[2])) == LEAVES
                    || material(self.ground.kind(at[0] - 6, y, at[2])) == LEAVES
                    || material(self.ground.kind(at[0], y, at[2] + 6)) == LEAVES
                    || material(self.ground.kind(at[0], y, at[2] - 6)) == LEAVES
                {
                    has_canopy = true;
                    break;
                }
                y += 6;
            }
            has_canopy
        });
        // Falling intact structures still need the wider support query and solid rubble to topple correctly.
        // Vehicles and already loose fragments use a bounded, cheap impact path; for trees reserve at least 1
        // body slot for the newly severed upper trunk + canopy so burst() cannot starve release_box.
        let budget = if fragments { CRASH_LUMPS } else { usize::MAX };
        let burst_budget = if fragments && is_tree { budget.saturating_sub(1) } else { budget };
        let before = self.next;
        if self.burst(at, radius, burst_budget) {
            let size = if is_tree {
                [64, 160, 64]
            } else {
                match radius { 0..=3 if fragments => [20, 32, 20], 4..=5 if fragments => [28, 48, 28], _ => [48, 96, 48] }
            };
            let below = if is_tree { 14 } else { 48.min(size[1] as i32 / 2) };
            let remaining = if fragments { budget.saturating_sub((self.next - before) as usize) } else { budget };
            self.release_box_below(at, radius, size, below, remaining);
            if is_tree {
                self.ask_far(at, radius.max(4));
            }
        }
    }

    /// A blast of the solver's own making. It does not go into the world as a blast: what it empties goes in as rows
    /// of the solver's own, which is how the page hears of it, and comes out as lumps and rubble. Whether it emptied
    /// anything.
    fn burst(&mut self, at: [i32; 3], radius: i32, max_lumps: usize) -> bool {
        let mut gone_cells: Vec<[i32; 3]> = Vec::new();
        let mut caught_seeds: Vec<[i32; 3]> = Vec::new();
        let mut lumps: Map<[i32; 3], Vec<([i32; 3], Kind)>> = Map::default();
        let mut loose: Vec<([i32; 3], Kind)> = Vec::new();
        let (wide, tall) = ((radius / 3).clamp(5, 14), (radius / 4).clamp(4, 11));
        let r2_f = (radius * radius) as f32;
        let inner_r2 = r2_f * 0.45;
        let core_r2 = r2_f * 0.16;
        let wander = |a: i32, b: i32, seed: u32| (hash3(a >> 2, b >> 2, seed as i32, 11) & 3) as i32;
        self.ground.blast_stream(
            at,
            radius,
            None,
            None,
            false,
            |c| caught_seeds.push(c),
            |c, kind, d2| {
                gone_cells.push(c);
                if material(kind) == GLASS || charged(kind) {
                    return;
                }
                let d2f = d2 as f32;
                if d2f < inner_r2 {
                    loose.push((c, kind));
                }
                if d2f < core_r2 {
                    return;
                }
                let key = [
                    (c[0] + wander(c[1], c[2], 1)).div_euclid(wide),
                    (c[1] + wander(c[0], c[2], 2)).div_euclid(tall),
                    (c[2] + wander(c[0], c[1], 3)).div_euclid(wide),
                ];
                lumps.entry(key).or_default().push((c, kind));
            },
        );
        if gone_cells.is_empty() {
            return false;
        }
        gone_cells.sort_unstable_by_key(|c| (c[1], c[2], c[0]));
        let mut gone: Vec<Run> = Vec::new();
        for c in gone_cells {
            match gone.last_mut() {
                Some(r) if r.y == c[1] && r.z == c[2] && r.x1 == c[0] => r.x1 += 1,
                _ => gone.push(Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 }),
            }
        }
        self.change(gone);
        if !caught_seeds.is_empty() {
            self.go_up(&caught_seeds);
        }
        self.lumps_from_map(lumps, loose, at, radius, max_lumps);
        true
    }

    /// Things that go up when hit, hit at these cells. Each thing (cells of the kind that touch, the world over) is
    /// gone from the world at once, and a blast of its own, bigger the more of it there was, goes off where its
    /// middle was a moment later: so a row of them goes off one after another, each caught by the last.
    fn go_up(&mut self, seeds: &[[i32; 3]]) {
        let mut seen: std::collections::HashSet<[i32; 3], BuildHasherDefault<Mix>> = Default::default();
        for &seed in seeds {
            if seen.contains(&seed) || !charged(self.ground.kind(seed[0], seed[1], seed[2])) {
                continue;
            }
            let (mut cells, mut stack) = (Vec::new(), vec![seed]);
            seen.insert(seed);
            while let Some(c) = stack.pop() {
                cells.push(c);
                if cells.len() >= 20_000 {
                    break;
                }
                for d in [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] {
                    let n = [c[0] + d[0], c[1] + d[1], c[2] + d[2]];
                    if !seen.contains(&n) && charged(self.ground.kind(n[0], n[1], n[2])) {
                        seen.insert(n);
                        stack.push(n);
                    }
                }
            }
            let n = cells.len() as i64;
            let middle = [0, 1, 2].map(|a| (cells.iter().map(|c| c[a] as i64).sum::<i64>() / n) as i32);
            cells.sort_unstable_by_key(|c| (c[1], c[2], c[0]));
            self.change(cells.iter().map(|c| Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 }).collect());
            // A drum 80 cm across empties 2.5 m round it; a tank as far as the biggest charge there is.
            let radius = (((n as f32).cbrt() * 4.0) as i32).clamp(10, 40);
            let wait = 0.2 + (hash3(middle[0], middle[1], middle[2], 53) % 100) as f32 * 0.002;
            self.fuses.push((middle, radius, wait));
        }
    }

    /// A fuse that has run out: the blast goes off. It sets alight what burns, is told (`BURST`) for its fire and
    /// smoke, and what it leaves unheld comes loose as after any charge.
    fn went_off(&mut self, at: [i32; 3], radius: i32) {
        self.record(BURST, &[(at[0] as f32).to_bits(), (at[1] as f32).to_bits(), (at[2] as f32).to_bits(), radius as u32]);
        self.burst(at, radius, usize::MAX);
        self.ignite(at, radius + radius / 2, true);
        if radius >= FAR_FROM {
            self.ask_far(at, radius);
        }
        self.release_in(at, radius, ((radius.max(4) * 8 + 32) as usize).min(SETTLE[0]));
    }

    /// A ball of one kind, `radius` cells across its half, sent from a place at a speed: a cannon's shot. What it
    /// strikes hard enough breaks (`crush`), and so may it.
    pub fn throw_ball(&mut self, from: V, speed: V, radius: i32, kind: Kind) {
        let side = (2 * radius + 1) as usize;
        let mut grid = vec![0 as Kind; side * side * side];
        for y in -radius..=radius {
            for z in -radius..=radius {
                for x in -radius..=radius {
                    if x * x + y * y + z * z <= radius * radius {
                        grid[(x + radius) as usize + side * ((z + radius) as usize + side * (y + radius) as usize)] = kind;
                    }
                }
            }
        }
        let low = [from[0].round() as i32 - radius, from[1].round() as i32 - radius, from[2].round() as i32 - radius];
        self.aim(low);
        let mut body = Body::new(self.next, grid, [side; 3], low).seat(self.origin);
        self.next += 1;
        body.vel = speed;
        self.born(&body);
        self.list.push(body);
        self.broadphase_stale = true;
    }

    /// A blast's push on a body: stronger near, and on small things, with a little spin.
    fn throw(&self, body: &mut Body, at: [i32; 3], radius: i32) {
        let away = sub(body.pos, self.origin.corner(at));
        let far = dot(away, away).sqrt();
        let r = radius as f32;
        // What a blast throws out lands near: flung as far as it was, a wall lay thinly across the whole street and
        // there was no heap at its foot.
        let push = (30.0 * r * r / (far + r) / (body.count as f32).cbrt()).min(160.0) * if body.lump { 0.45 } else { 1.0 };
        let h = |seed: u32| hash3(body.born[0], body.born[1], body.born[2], seed) as f32 / u32::MAX as f32 - 0.5;
        body.thrown = radius > 0;
        body.vel = add(body.vel, scale(add(unit(away), [h(4) * 0.5, 0.35 + h(5) * 0.3, h(6) * 0.5]), push));
        body.spin = add(body.spin, scale([h(1), h(2), h(3)], (push * 0.12).min(9.0)));
    }

    /// A body knocked harder than it can take comes apart where it is: its cells go to whichever of a few points in
    /// it is nearest, and each share is a body moving as that part of the whole was. Crumbs of it are dust.
    /// Rolling vehicles instead stay one intact charred wreck hulk with glass blown out, lamps extinguished, and
    /// 2–4 breakaway panels ejected (#584).
    fn shatter(&mut self, whole: Body) {
        let from_vehicle = whole.live.as_ref().is_some_and(|l| l.rides());
        if from_vehicle {
            self.shatter_vehicle(whole);
            return;
        }
        let solid: Vec<[usize; 3]> = (0..whole.cells.len()).filter(|&i| whole.cells[i] != 0).map(|i| [i % whole.size[0], i / (whole.size[0] * whole.size[2]), i / whole.size[0] % whole.size[2]]).collect();
        let parts = (whole.count / 40).clamp(2, 5);
        let seeds: Vec<[usize; 3]> = (0..parts).map(|k| solid[hash3(whole.born[0], whole.born[1] + k as i32, whole.born[2], whole.id) as usize % solid.len()]).collect();
        let mut shares: Vec<Vec<[usize; 3]>> = vec![Vec::new(); parts];
        for c in &solid {
            let near = (0..parts).min_by_key(|&k| (0..3).map(|a| (c[a] as i32 - seeds[k][a] as i32).pow(2)).sum::<i32>()).unwrap();
            shares[near].push(*c);
        }
        self.detach_removed_body(whole.id);
        self.record(BROKE, &[whole.id]);
        let body_cap = self.body_limit();
        let small_cap = self.debris_small_limit();
        let mut debris = self.list.iter().filter(|b| b.live.is_none() && !b.asleep).count();
        let retire_on_cap = self.tier == Tier::Phone;
        let focus = Some(self.origin.cell(whole.pos));
        let mut made_here: Vec<u32> = Vec::new();
        for share in shares {
            let (mut lo, mut hi) = ([usize::MAX; 3], [0usize; 3]);
            for c in &share {
                for a in 0..3 {
                    lo[a] = lo[a].min(c[a]);
                    hi[a] = hi[a].max(c[a] + 1);
                }
            }
            // Where the share's middle is in the whole, and so in the world.
            let middle = share.iter().fold([0.0f32; 3], |m, c| add(m, [c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5]));
            let r = turn(whole.rot, sub(scale(middle, 1.0 / share.len().max(1) as f32), whole.com));
            if share.len() < 4 || (share.len() < SMALL && debris >= small_cap) {
                if let Some(c) = share.first() {
                    let p = self.origin.words(add(whole.pos, r));
                    self.record(DUST, &[p[0], p[1], p[2], whole.cells[whole.at(c[0], c[1], c[2])] as u32, share.len() as u32]);
                }
                continue;
            }
            if self.list.len() >= body_cap {
                let outcome = if retire_on_cap {
                    self.retire_oldest_debris_for(&made_here, focus)
                } else {
                    sleep::RetireOutcome::None
                };
                match outcome {
                    sleep::RetireOutcome::Awake => debris = debris.saturating_sub(1),
                    sleep::RetireOutcome::Asleep => {}
                    sleep::RetireOutcome::None => {
                        if let Some(c) = share.first() {
                            let p = self.origin.words(add(whole.pos, r));
                            self.record(DUST, &[p[0], p[1], p[2], whole.cells[whole.at(c[0], c[1], c[2])] as u32, share.len() as u32]);
                        }
                        continue;
                    }
                }
            }
            let size = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
            let mut grid = vec![0 as Kind; size[0] * size[1] * size[2]];
            for c in &share {
                let cell_kind = whole.cells[whole.at(c[0], c[1], c[2])];
                grid[c[0] - lo[0] + size[0] * (c[2] - lo[2] + size[2] * (c[1] - lo[1]))] = cell_kind;
            }
            let born = [whole.born[0] + lo[0] as i32, whole.born[1] + lo[1] as i32, whole.born[2] + lo[2] as i32];
            let mut body = Body::new(self.next, grid, size, born).seat(self.origin);
            self.next += 1;
            // Its own middle of mass, as it sat in the whole.
            let own = turn(whole.rot, sub(add([lo[0] as f32, lo[1] as f32, lo[2] as f32], body.com), whole.com));
            body.pos = add(whole.pos, own);
            body.rot = whole.rot;
            body.vel = add(whole.speed_at(own), scale(unit(r), 6.0));
            body.spin = whole.spin;
            body.broken = whole.broken + 1;
            body.passing = whole.passing || body.count < 40;
            body.lump = whole.lump || body.count < 80;
            body.limit_points(if body.count < 80 { LUMP_POINTS } else { 48 });
            if self.persist_debris || whole.persist_sleep {
                body.persist_sleep = body.qualifies_for_persist_sleep();
            }
            debris += 1;
            self.born(&body);
            made_here.push(body.id);
            self.list.push(body);
            self.broadphase_stale = true;
        }
    }

    /// Fatal vehicle destruction (#584): emits `BROKE` for `whole.id`, spawns 1 intact charred chassis hulk
    /// (glass stripped into explicit `MAT_GLASS` `DUST` bursts, `LAMP` voxels extinguished to dark char `grey(14)`,
    /// `passing = true`, `SKIN_CLIP` `cut_kind = 4`), plus 2–4 deterministically ejected breakaway panels
    /// (`passing = true`, `SKIN_CLIP` `cut_kind = 5`) skipping panels already detached in `detached_panels`.
    fn shatter_vehicle(&mut self, whole: Body) {
        let (front, already_detached) = whole
            .live
            .as_ref()
            .map_or((0u8, 0u8), |l| (l.front, l.detached_panels));
        let parent_id = if whole.skin_parent != 0 { whole.skin_parent } else { whole.id };
        let orig_born = whole.orig_born;
        let char_kind = crate::kinds::kind(crate::kinds::STEEL, crate::kinds::grey(14));

        self.detach_removed_body(whole.id);
        self.record(BROKE, &[whole.id]);

        let body_cap = self.body_limit();
        let small_cap = self.debris_small_limit();
        let mut debris = self.list.iter().filter(|b| b.live.is_none() && !b.asleep).count();
        let retire_on_cap = self.tier == Tier::Phone;
        let focus = Some(self.origin.cell(whole.pos));
        let mut made_here: Vec<u32> = Vec::new();

        // Pick 2–4 breakaway panels deterministically from [hood, frontBumper, rearBumper, doorL, doorR],
        // skipping any already detached before the fatal hit.
        const CANDIDATES: [usize; 5] = [2, 0, 1, 4, 5];
        let mut available = Vec::with_capacity(5);
        for &p in &CANDIDATES {
            if (already_detached & (1u8 << p)) == 0 {
                available.push(p);
            }
        }
        let seed_base = whole.id ^ 0x5041_4E4C;
        let want_panels = 2 + (hash3(whole.born[0], whole.born[1], whole.born[2], seed_base) as usize % 3);
        let mut ejected_panels = Vec::with_capacity(want_panels.min(available.len()));
        if !available.is_empty() {
            let start = hash3(whole.born[0] + 7, whole.born[1], whole.born[2], seed_base.wrapping_add(1)) as usize
                % available.len();
            let count = want_panels.min(available.len());
            for k in 0..count {
                ejected_panels.push(available[(start + k) % available.len()]);
            }
        }
        let mut all_detached_panels = already_detached;
        for &p in &ejected_panels {
            all_detached_panels |= 1u8 << p;
        }

        // Build 1 intact wrecked chassis hulk: strip all GLASS (collect for explicit glass-shard DUST bursts)
        // and extinguish all LAMP voxels to dark char (`grey(14)`).
        let [wx, wy, wz] = whole.size;
        let mut glass_cells: Vec<([usize; 3], Kind)> = Vec::new();
        let mut lo = [usize::MAX; 3];
        let mut hi = [0usize; 3];
        let mut hulk_count = 0usize;
        for y in 0..wy {
            for z in 0..wz {
                for x in 0..wx {
                    let k = whole.cells[whole.at(x, y, z)];
                    if k == 0 {
                        continue;
                    }
                    if material(k) == GLASS {
                        glass_cells.push(([x, y, z], k));
                        continue;
                    }
                    lo[0] = lo[0].min(x);
                    lo[1] = lo[1].min(y);
                    lo[2] = lo[2].min(z);
                    hi[0] = hi[0].max(x + 1);
                    hi[1] = hi[1].max(y + 1);
                    hi[2] = hi[2].max(z + 1);
                    hulk_count += 1;
                }
            }
        }
        if !glass_cells.is_empty() {
            let chunks = (glass_cells.len() / 12).clamp(1, 6);
            let step = glass_cells.len().div_ceil(chunks);
            for chunk in glass_cells.chunks(step) {
                let mut sum = [0.0f32; 3];
                for &(c, _) in chunk {
                    let local = [c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5];
                    let world = add(whole.pos, turn(whole.rot, sub(local, whole.com)));
                    sum = add(sum, world);
                }
                let p = self.origin.words(scale(sum, 1.0 / chunk.len() as f32));
                self.record(DUST, &[p[0], p[1], p[2], chunk[0].1 as u32, chunk.len() as u32]);
            }
        }

        let h_signed = |salt: u32| {
            hash3(whole.born[0], whole.born[1], whole.born[2], whole.id.wrapping_add(salt)) as f32
                / u32::MAX as f32
                - 0.5
        };

        // Spawn the intact wrecked chassis hulk.
        if hulk_count >= 4 {
            let mut can_spawn_hulk = true;
            if self.list.len() >= body_cap {
                let outcome = if retire_on_cap {
                    self.retire_oldest_debris_for(&made_here, focus)
                } else {
                    sleep::RetireOutcome::None
                };
                match outcome {
                    sleep::RetireOutcome::Awake => debris = debris.saturating_sub(1),
                    sleep::RetireOutcome::Asleep => {}
                    sleep::RetireOutcome::None => can_spawn_hulk = false,
                }
            }
            if can_spawn_hulk {
                let size = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
                let mut grid = vec![0 as Kind; size[0] * size[1] * size[2]];
                for y in lo[1]..hi[1] {
                    for z in lo[2]..hi[2] {
                        for x in lo[0]..hi[0] {
                            let mut k = whole.cells[whole.at(x, y, z)];
                            if k == 0 || material(k) == GLASS {
                                continue;
                            }
                            if material(k) == crate::kinds::LAMP {
                                k = char_kind;
                            }
                            grid[x - lo[0] + size[0] * (z - lo[2] + size[2] * (y - lo[1]))] = k;
                        }
                    }
                }
                let born = [
                    whole.born[0] + lo[0] as i32,
                    whole.born[1] + lo[1] as i32,
                    whole.born[2] + lo[2] as i32,
                ];
                let mut hulk = Body::new(self.next, grid, size, born).seat(self.origin);
                self.next += 1;
                let own = turn(
                    whole.rot,
                    sub(add([lo[0] as f32, lo[1] as f32, lo[2] as f32], hulk.com), whole.com),
                );
                hulk.pos = add(whole.pos, own);
                hulk.rot = whole.rot;
                // Deliberate explosion upward/tumble blast kick on the intact wreck hulk.
                let kick_vel = [h_signed(11) * 16.0, 22.0 + h_signed(12).abs() * 14.0, h_signed(13) * 16.0];
                let kick_spin = [h_signed(14) * 3.6, h_signed(15) * 4.2, h_signed(16) * 3.6];
                hulk.vel = add(whole.speed_at(own), kick_vel);
                hulk.spin = add(whole.spin, kick_spin);
                hulk.broken = whole.broken + 1;
                hulk.passing = true;
                hulk.lump = whole.lump || hulk.count < 80;
                hulk.orig_born = orig_born;
                hulk.skin_parent = parent_id;
                hulk.limit_points(if hulk.count < 80 { LUMP_POINTS } else { 48 });
                debris += 1;
                self.born(&hulk);
                if let Some(words) = build_skin_clip_words(
                    &hulk,
                    parent_id,
                    SKIN_CUT_WRECK_HULK,
                    [all_detached_panels as f32, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                ) {
                    self.record(SKIN_CLIP, &words);
                }
                made_here.push(hulk.id);
                self.list.push(hulk);
                self.broadphase_stale = true;
            } else {
                let p = self.origin.words(whole.pos);
                self.record(DUST, &[p[0], p[1], p[2], char_kind as u32, hulk_count as u32]);
            }
        }

        // Spawn 2–4 ejected breakaway panels with outward explosion impulse + SKIN_CLIP (cut_kind = 5).
        for (pi, &panel_idx) in ejected_panels.iter().enumerate() {
            let (p_lo, p_hi) = living::panel_local_box(whole.size, front, panel_idx);
            let mut c_lo = [usize::MAX; 3];
            let mut c_hi = [0usize; 3];
            let mut p_count = 0usize;
            for y in p_lo[1]..p_hi[1].min(wy) {
                for z in p_lo[2]..p_hi[2].min(wz) {
                    for x in p_lo[0]..p_hi[0].min(wx) {
                        let k = whole.cells[whole.at(x, y, z)];
                        if k != 0 && material(k) != GLASS {
                            c_lo[0] = c_lo[0].min(x);
                            c_lo[1] = c_lo[1].min(y);
                            c_lo[2] = c_lo[2].min(z);
                            c_hi[0] = c_hi[0].max(x + 1);
                            c_hi[1] = c_hi[1].max(y + 1);
                            c_hi[2] = c_hi[2].max(z + 1);
                            p_count += 1;
                        }
                    }
                }
            }
            let (use_lo, use_hi, synth) = if p_count >= 4 {
                (c_lo, c_hi, false)
            } else {
                // Fallback compact 2x1x2 charred panel chunk centered in the panel zone when cells were hollow/carved.
                let mx = (p_lo[0] + p_hi[0]) / 2;
                let my = (p_lo[1] + p_hi[1]) / 2;
                let mz = (p_lo[2] + p_hi[2]) / 2;
                let x0 = mx.min(wx.saturating_sub(2));
                let y0 = my.min(wy.saturating_sub(1));
                let z0 = mz.min(wz.saturating_sub(2));
                ([x0, y0, z0], [(x0 + 2).min(wx).max(x0 + 1), (y0 + 1).min(wy).max(y0 + 1), (z0 + 2).min(wz).max(z0 + 1)], true)
            };
            let p_size = [use_hi[0] - use_lo[0], use_hi[1] - use_lo[1], use_hi[2] - use_lo[2]];
            let panel_cells = if synth { p_size[0] * p_size[1] * p_size[2] } else { p_count };
            if panel_cells < SMALL && debris >= small_cap {
                let mid = [
                    (use_lo[0] + use_hi[0]) as f32 * 0.5,
                    (use_lo[1] + use_hi[1]) as f32 * 0.5,
                    (use_lo[2] + use_hi[2]) as f32 * 0.5,
                ];
                let r = turn(whole.rot, sub(mid, whole.com));
                let p = self.origin.words(add(whole.pos, r));
                self.record(DUST, &[p[0], p[1], p[2], char_kind as u32, panel_cells as u32]);
                continue;
            }
            if self.list.len() >= body_cap {
                let outcome = if retire_on_cap {
                    self.retire_oldest_debris_for(&made_here, focus)
                } else {
                    sleep::RetireOutcome::None
                };
                match outcome {
                    sleep::RetireOutcome::Awake => debris = debris.saturating_sub(1),
                    sleep::RetireOutcome::Asleep => {}
                    sleep::RetireOutcome::None => {
                        let p = self.origin.words(whole.pos);
                        self.record(DUST, &[p[0], p[1], p[2], char_kind as u32, panel_cells as u32]);
                        continue;
                    }
                }
            }
            let mut grid = vec![0 as Kind; p_size[0] * p_size[1] * p_size[2]];
            if synth {
                grid.fill(char_kind);
            } else {
                for y in use_lo[1]..use_hi[1] {
                    for z in use_lo[2]..use_hi[2] {
                        for x in use_lo[0]..use_hi[0] {
                            let mut k = whole.cells[whole.at(x, y, z)];
                            if k == 0 || material(k) == GLASS {
                                continue;
                            }
                            if material(k) == crate::kinds::LAMP {
                                k = char_kind;
                            }
                            grid[x - use_lo[0] + p_size[0] * (z - use_lo[2] + p_size[2] * (y - use_lo[1]))] = k;
                        }
                    }
                }
            }
            let born = [
                whole.born[0] + use_lo[0] as i32,
                whole.born[1] + use_lo[1] as i32,
                whole.born[2] + use_lo[2] as i32,
            ];
            let mut panel = Body::new(self.next, grid, p_size, born).seat(self.origin);
            self.next += 1;
            let own = turn(
                whole.rot,
                sub(add([use_lo[0] as f32, use_lo[1] as f32, use_lo[2] as f32], panel.com), whole.com),
            );
            panel.pos = add(whole.pos, own);
            panel.rot = whole.rot;
            let out_dir = if dot(own, own) > 1e-4 { unit(own) } else { [0.0, 1.0, 0.0] };
            let salt = 40 + (pi as u32) * 7;
            // Deliberate outward + upward explosion impulse on each ejected breakaway panel.
            let eject_out = 26.0 + h_signed(salt).abs() * 16.0;
            let eject_up = 24.0 + h_signed(salt + 1).abs() * 14.0;
            panel.vel = add(whole.speed_at(own), add(scale(out_dir, eject_out), [0.0, eject_up, 0.0]));
            let tumble_axis = unit(cross(out_dir, [0.0, 1.0, 0.0]));
            panel.spin = add(
                whole.spin,
                add(
                    scale(tumble_axis, 5.5 + h_signed(salt + 2).abs() * 4.5),
                    [h_signed(salt + 3) * 2.0, h_signed(salt + 4) * 3.0, h_signed(salt + 5) * 2.0],
                ),
            );
            panel.broken = whole.broken + 1;
            panel.passing = true;
            panel.lump = true;
            panel.orig_born = orig_born;
            panel.skin_parent = parent_id;
            panel.limit_points(LUMP_POINTS);
            debris += 1;
            self.born(&panel);
            if let Some(words) = build_skin_clip_words(
                &panel,
                parent_id,
                SKIN_CUT_BREAKAWAY_PANEL,
                [panel_idx as f32, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            ) {
                self.record(SKIN_CLIP, &words);
            }
            made_here.push(panel.id);
            self.list.push(panel);
            self.broadphase_stale = true;
        }
    }

    /// Emits current body poses, live states, and ragdoll poses into `self.out`.
    fn emit_poses(&mut self) {
        let mut words: Vec<u32> = Vec::with_capacity(self.list.len() * 8);
        for b in &self.list {
            // A ghost is where whoever it stands for is: nobody need be told.
            if b.live.as_ref().is_some_and(|live| live.ghost) {
                continue;
            }
            words.extend(self.origin.placed(b));
        }
        self.record(MOVES, &words);
        self.tell_live();
        if !self.ragdolls.is_empty() {
            let alpha = (1.0 + self.ragdoll_owed / crate::ragdoll::RAGDOLL_STEP).clamp(0.0, 1.0);
            let poses: Vec<[u32; 18]> = self.ragdolls.iter().map(|r| pack_pose_words(r, alpha, self.origin)).collect();
            for p in &poses {
                self.record(POSE, p);
            }
        }
    }

    /// Emits current struck events, flame positions, body poses, and ragdoll poses without advancing simulation time
    /// or pumping any queue (`ignite`, `heal`, and stopped-time `hang_tick` callers use this instead of `advance(0)`).
    pub fn flush(&mut self) {
        self.last_dt = 0.0;
        self.tell_struck();
        if !self.fire.alight.is_empty() || !self.fire.dynamic_flames.is_empty() {
            self.tell_fire();
        }
        self.emit_poses();
    }

    /// Moves every body on by `dt` seconds, in whole steps; what is left over is owed to the next call.
    pub fn advance(&mut self, dt: f32) {
        if !dt.is_finite() || dt < 0.0 {
            self.last_dt = 0.0;
            return;
        }
        if dt == 0.0 {
            self.flush();
            return;
        }
        // Single owner for the simulation step cap (#334): compute one shared clamped `world_dt`
        // and feed it to every coupled subsystem (rigid bodies, queues, ballistics, ragdolls, fire, water, cooling).
        // With few bodies awake a step costs next to nothing, and a call is given all the time it is owed up to a tenth
        // of a second (#367): held to three steps, a frame of 33 ms moved everything on by 25, so at thirty frames a
        // second a person walked at three quarters of their pace, and at twenty at half.
        let most = if self.list.iter().filter(|b| !b.asleep).take(MANY + 1).count() > MANY { STEPS } else { FEW_STEPS };
        let cap = STEP * most;
        let world_dt = dt.min(cap);
        self.last_dt = world_dt;
        self.owed = (self.owed + world_dt).min(cap);
        // Queued work runs in 60 Hz slices of simulated time, at most `QUEUE_SLICES` a call so a slow frame never
        // multiplies sector and support cost on a phone; what a call owes beyond that is carried, so 30 frames a second
        // keep pace and a sped-up clock catches up over the next calls.
        self.queue_owed = (self.queue_owed + world_dt).min(QUEUE_BACKLOG);
        let mut slices = 0u32;
        while self.queue_owed >= QUEUE_TICK && slices < QUEUE_SLICES {
            self.queue_owed -= QUEUE_TICK;
            slices += 1;
        }
        self.steps = 0;
        self.tried = 0;
        self.paired = 0;
        // Time-sliced structural support jobs (#259, #332): gather sectors lazily in column-major order,
        // advance the pruned support solver within a per-slice budget, revalidate against live ground edits,
        // and hand detached pieces to `take()` with the original blast shove and body cap.
        // Slices follow frame world time `dt` via a fractional 60 Hz accumulator (`support_owed`, clamped to
        // `STEP * FEW_STEPS = 0.1 s` per call and capped at `6` desktop/tablet, `4` phone, `3` Bay) so routine
        // 59.9 Hz jitter never doubles per-frame work while 20 Hz / 10 Hz still release within ~0.2 s.
        if self.support_jobs.is_empty() {
            self.support_owed = 0.0;
        } else {
            let bay_on = crate::bay::on();
            let support_ops = if self.tier == Tier::Phone { 250_000 } else if bay_on { 800_000 } else { 550_000 };
            let queued_pressure = self.support_jobs.len() >= 2;
            let gather_cold = if bay_on {
                if queued_pressure { 2 } else { 1 }
            } else if self.tier == Tier::Phone {
                4
            } else {
                6
            };
            let gather_fast = 24usize;
            let support_cap: u32 = if bay_on { 3 } else if self.tier == Tier::Phone { 4 } else { 6 };
            let frame_dt = dt.min(STEP * FEW_STEPS);
            let support_backlog = QUEUE_TICK * (support_cap as f32 + 1.0);
            self.support_owed = (self.support_owed + frame_dt).min(support_backlog);
            let mut support_slices = 0u32;
            while self.support_owed + 1e-4 >= QUEUE_TICK && support_slices < support_cap {
                self.support_owed = (self.support_owed - QUEUE_TICK).max(0.0);
                support_slices += 1;
            }
            let cold_bay_cap: usize = if bay_on {
                if queued_pressure {
                    (support_slices as usize + 1).min(3)
                } else {
                    (support_slices as usize).clamp(1, 2)
                }
            } else {
                usize::MAX
            };
            let mut cold_bay_used = 0usize;
            let mut bay_solve_used = 0usize;
            for _ in 0..support_slices {
                if self.support_jobs.is_empty() {
                    break;
                }
                if self.support_jobs[0].needs_gather() {
                    if bay_on && cold_bay_used >= cold_bay_cap {
                        break;
                    }
                    let slice_cold = if bay_on {
                        gather_cold.min(cold_bay_cap - cold_bay_used)
                    } else {
                        gather_cold
                    };
                    let avoid_evict = self.support_jobs.len() >= 2;
                    #[cfg(test)]
                    let tg = std::time::Instant::now();
                    let (gather_done, did_cold, cold_n) = Self::gather_support_job_slice(
                        &mut self.support_jobs[0],
                        &mut self.ground,
                        slice_cold,
                        gather_fast,
                        false,
                        avoid_evict,
                    );
                    #[cfg(test)]
                    {
                        let gms = tg.elapsed().as_secs_f64() * 1e3;
                        tests::SF_PROF.with(|p| {
                            let mut p = p.borrow_mut();
                            p.gather_ms += gms;
                            p.gather_max_ms = p.gather_max_ms.max(gms);
                            p.gather_cold_sectors += cold_n;
                            p.gather_slices += 1;
                        });
                    }
                    if did_cold && bay_on {
                        cold_bay_used += cold_n.max(1);
                        if cold_bay_used >= cold_bay_cap {
                            break;
                        }
                        continue;
                    }
                    if !gather_done || did_cold {
                        continue;
                    }
                }
                // In Bay mode, never stack solve slices onto a call that already paid for cold `bay::make`
                // builds, and cap pure-solve Bay calls at 2 slices so low-FPS calls never stack 2.4M ops.
                if bay_on && (cold_bay_used > 0 || bay_solve_used >= 2) {
                    break;
                }
                #[cfg(test)]
                let phase_before = self.support_jobs[0].phase_name();
                #[cfg(test)]
                let ts = std::time::Instant::now();
                let done = self.support_jobs[0].step(support_ops);
                bay_solve_used += 1;
                #[cfg(test)]
                {
                    let sms = ts.elapsed().as_secs_f64() * 1e3;
                    let phase_after = self.support_jobs[0].phase_name();
                    tests::SF_PROF.with(|p| {
                        let mut p = p.borrow_mut();
                        p.solve_ms += sms;
                        if sms > p.solve_max_ms {
                            p.solve_max_ms = sms;
                            p.solve_max_phase = (phase_before, phase_after);
                        }
                        p.solve_slices += 1;
                    });
                }
                if done {
                    let job = self.support_jobs.remove(0);
                    self.take_finished_support_job(job);
                }
            }
            if self.support_jobs.is_empty() {
                self.support_owed = 0.0;
            }
            self.prune_ground_mutations();
        }
        self.lay_spilt(HEAPS * slices as usize);
        self.recentre();
        // Pin sectors touching or immediately under live bodies before `far()` or `step()` so small phone caps never
        // evict collision sectors mid-use (#255).
        self.ground.pin_body_sectors(&self.list, self.origin);
        // Countdown delay timers by simulated time every call, and pump the queues once a slice (#334).
        // Cleave gathering (`lift_step`/`cleave_box`) lives on the wall clock in `hang_tick(real_dt)`.
        for waiting in &mut self.far {
            waiting.wait -= world_dt;
        }
        for waiting in &mut self.tall_far {
            waiting.wait -= world_dt;
        }
        for fuse in &mut self.fuses {
            fuse.2 -= world_dt;
        }
        for _ in 0..slices {
            self.far(if self.list.len() > 100 { 1 } else { 2 });
            // One coarse 64 m skyscraper collapse box (`TallFar`) advances per tick.
            if self.tall_far_step(1) > 0 {
                // Avoid stacking a world-crush `release_box` onto the same frame a skyscraper collapse wave fires.
                self.since_crush = 0.0;
            }
            // The first fuse that has run out goes off (at most one per tick).
            if let Some(due) = self.fuses.iter().position(|f| f.2 <= 0.0) {
                let (at, radius, _) = self.fuses.remove(due);
                self.went_off(at, radius);
            }
            self.let_out();
        }
        // Wake sleeping bodies attached to an active winch or motorized joint before stepping.
        if self.joints.active_count() > 0 {
            let mut wake_ids: Vec<u32> = Vec::new();
            for j in self.joints.joints() {
                if j.broken {
                    continue;
                }
                let motorized = match j.kind {
                    crate::joints::JointKind::Distance(d) => d.winch_speed != 0.0,
                    crate::joints::JointKind::Hinge(h) => h.motor.max_effort > 0.0,
                    crate::joints::JointKind::Slider(s) => s.motor.max_effort > 0.0,
                    crate::joints::JointKind::Ball(b) => b.drive.is_some(),
                    _ => false,
                };
                if motorized {
                    if j.body_a != 0 {
                        wake_ids.push(j.body_a);
                    }
                    if j.body_b != 0 {
                        wake_ids.push(j.body_b);
                    }
                }
            }
            for bid in wake_ids {
                self.wake_body_id(bid);
            }
        }
        let rest_per_tick: usize = if self.tier != Tier::Desktop {
            if self.list.len() > 160 { 2 } else { 3 }
        } else if self.list.len() > 160 {
            3
        } else {
            6
        };
        if slices > 0 {
            self.rest_budget = rest_per_tick * slices as usize;
        }
        // What is held (hung by the Cleave, in something's grip) is out of the solver while it steps.
        let held = self.take_held();
        if !held.is_empty() {
            self.rebuild_broadphase();
        }
        // A ghost put somewhere else wakes what slept on it and what it is now in (sleep.rs, #370).
        self.stir_about_moved();
        let max_steps = most as u32;
        let mut rest_budget = self.rest_budget;
        while self.owed >= STEP && self.steps < max_steps && self.list.iter().any(|b| !b.asleep) {
            self.owed -= STEP;
            self.step(STEP, &mut rest_budget);
            self.steps += 1;
        }
        self.rest_budget = rest_budget;
        if self.steps == max_steps && self.owed >= STEP {
            self.owed = 0.0;
        }
        if !self.list.iter().any(|b| !b.asleep) {
            self.owed = 0.0;
        }
        let any_held = !held.is_empty();
        self.put_held(held);
        if self.steps > 0 || any_held {
            self.rebuild_broadphase();
        }
        self.step_ballistics(world_dt);
        self.step_ragdolls(world_dt);
        if self.beams.warm() > 0 {
            self.beams.cool(world_dt);
        }
        self.tell_struck();
        let was_burning = !self.fire.alight.is_empty() || !self.fire.dynamic_flames.is_empty();
        self.step_dynamic_fire(world_dt);
        if was_burning && self.fire.alight.is_empty() && self.fire.dynamic_flames.is_empty() {
            self.tell_fire();
        }
        self.burn(world_dt);
        // A fire beside something that goes up sets it off: asked five times a second, of some of what burns, and only
        // once a sector has been made that holds any such thing.
        self.since_lit += world_dt;
        if self.ground.charged && self.since_lit >= 0.2 && !self.fire.alight.is_empty() {
            self.since_lit = 0.0;
            let lit: Vec<[i32; 3]> = self.fire.alight.keys().take(600).copied().collect();
            let mut seeds = Vec::new();
            for c in lit {
                for d in [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] {
                    let n = [c[0] + d[0], c[1] + d[1], c[2] + d[2]];
                    if self.ground.solid(n[0], n[1], n[2]) && !self.ground.fuel(n[0], n[1], n[2]) && charged(self.ground.kind(n[0], n[1], n[2])) {
                        seeds.push(n);
                    }
                }
            }
            self.go_up(&seeds);
        }
        self.flow(world_dt);
        self.emit_poses();
        let has_awake = self.list.iter().any(|b| !b.asleep);
        if !has_awake
            && self.support_jobs.is_empty()
            && self.far.is_empty()
            && self.tall_far.is_empty()
            && self.fuses.is_empty()
            && self.outgoing.is_empty()
            && self.spilt.is_empty()
        {
            self.queue_owed = 0.0;
            self.rest_budget = 0;
        }
    }

    fn step_dynamic_fire(&mut self, dt: f32) {
        let steam_kind = crate::kinds::kind(WATER, crate::kinds::WHITE) as u32;
        // (Rain and water put out the standing world's fire once a turn of it, in `burn`: asked here, once a call, a
        // fire in the rain went out ten times faster at 120 frames a second than at 30, #334.)
        if self.list.is_empty() {
            self.fire.dynamic.clear();
            self.fire.dynamic_flames.clear();
            return;
        }
        if self.fire.dynamic.is_empty() && self.fire.alight.is_empty() {
            // (Its last burning cells gone, the flames go with them: `burn` told them every call after, #332.)
            self.fire.dynamic_flames.clear();
            return;
        }
        let report = {
            // (the fire is worked out in the world's own cells, where what burns in the standing world is: `Origin`)
            // A person, and whoever stands for one elsewhere, is no fuel: their box is of wood cells nobody draws, and
            // is never cut as cells are (`carve_body`), so a fire on it never ended. Left out here, any fire on them
            // goes out at once and none catches (#332).
            let o = self.origin;
            let views: Vec<crate::fire::DynamicFireBodyView<'_>> = self
                .list
                .iter()
                .filter(|b| !b.live.as_ref().is_some_and(|l| l.figure || l.ghost))
                .map(|b| crate::fire::DynamicFireBodyView { pos: o.told(b.pos), ..crate::fire::DynamicFireBodyView::from_body(b) })
                .collect();
            self.fire.step_dynamic_bodies(dt, &views, self.sea_level, &self.water, self.rain_intensity)
        };
        for p in &report.steam_puffs {
            self.record(DUST, &[p[0].to_bits(), p[1].to_bits(), p[2].to_bits(), steam_kind, 4]);
        }
        if !report.burnt_out.is_empty() {
            // What burnt out of a body is carved out of it (#332, #335): it is weighed again, woken, split where it
            // burnt through, gone when nothing is left, and told to the page. Charred cells alone are told as born.
            let mut by_body: Vec<(u32, Vec<([usize; 3], Kind)>)> = Vec::new();
            for burnt in &report.burnt_out {
                match by_body.iter_mut().find(|(id, _)| *id == burnt.body_id) {
                    Some((_, cells)) => cells.push((burnt.cell, burnt.replacement)),
                    None => by_body.push((burnt.body_id, vec![(burnt.cell, burnt.replacement)])),
                }
            }
            for (id, cells) in by_body {
                let Some(before) = self.list.iter().find(|b| b.id == id).map(|b| b.cells.clone()) else { continue };
                if self.carve_body(id, |b, next| carve::burn_cells(b, &cells, next)) > 0 {
                    continue;
                }
                // Only charred: the same cells, of another kind. Weighed again, its middle moves: its joints are kept
                // on the cells they held, and the pairs asked again. Told as born again for its new look; where it is,
                // the step tells after this, so the page draws it on as it went (main.ts keeps its way across).
                let Some(idx) = self.list.iter().position(|b| b.id == id) else { continue };
                if self.list[idx].cells != before {
                    let (old_born, old_com) = (self.list[idx].born, self.list[idx].com);
                    carve::reweigh(&mut self.list[idx]);
                    self.keep_joints_on(idx, old_born, old_com);
                    self.broadphase_stale = true;
                    self.list[idx].rouse();
                    let b = &self.list[idx];
                    let faces = carve::rebuild_faces(b);
                    self.emit_born(b.id, b.count, b.size, b.com, b.born, faces);
                }
            }
        }
        if !report.ignite_ground.is_empty() {
            self.ignite_ground_cells(&report.ignite_ground);
        }
    }

    fn step_ragdolls(&mut self, dt: f32) {
        if self.ragdolls.is_empty() {
            self.ragdoll_owed = 0.0;
            return;
        }
        if !dt.is_finite() || dt <= 0.0 {
            return;
        }
        const H: f32 = crate::ragdoll::RAGDOLL_STEP;
        const MAX_SUBSTEPS: usize = 24;
        let step_dt = dt.min(STEP * FEW_STEPS);
        // When every ragdoll is asleep, clear any leftover substep debt (no stale debt carried into a later strike)
        // while advancing retirement clocks so resting ragdolls still retire after `RAGDOLL_RETIRE`.
        if !self.ragdolls.iter().any(|r| !r.asleep) {
            self.ragdoll_owed = 0.0;
            for active in &mut self.ragdolls {
                active.quiet += step_dt;
                active.since_struck += step_dt;
            }
            let gone: Vec<(V, V)> = self.ragdolls.iter().filter(|r| r.since_struck >= RAGDOLL_RETIRE).map(|r| r.bounds()).collect();
            self.ragdolls.retain(|r| r.since_struck < RAGDOLL_RETIRE);
            for (lo, hi) in gone {
                self.wake_in_aabb(sub(lo, [1.0; 3]), add(hi, [1.0; 3]));
            }
            return;
        }
        // Ceil-accumulator at fixed 240 Hz (`H`): keep `ragdoll_owed` in `(-H, 0.0]` so `emit_poses` interpolates
        // smoothly between `prev` and `curr` at `alpha = 1 + ragdoll_owed / H`. Eliminates 144 Hz 2:1 judder,
        // eliminates the 67 ms startup freeze in 0.05x slow-mo, collides on every substep, and caps at 24 substeps.
        let mut touching: Vec<(usize, usize)> = Vec::new();
        self.ragdoll_owed = (self.ragdoll_owed + step_dt).min(STEP * FEW_STEPS);
        let mut substeps = 0usize;
        while self.ragdoll_owed > 1e-6 && substeps < MAX_SUBSTEPS {
            self.ragdoll_owed -= H;
            substeps += 1;
            let (ragdolls, ground, o) = (&mut self.ragdolls, &mut self.ground, self.origin);
            for active in ragdolls.iter_mut() {
                active.quiet += H;
                active.since_struck += H;
                // What is at rest is left as it lies, as a body asleep is: counted from far off, its bones would
                // be stepped as coarsely as an `f32` holds them there, and stir.
                if active.asleep {
                    continue;
                }
                active.snapshot_prev();
                active.ragdoll.step_substep(H, |c| { let [x, y, z] = o.out(c); ground.solid(x, y, z) });
                for limb in &mut active.detached {
                    limb.step_substep(H, |c| { let [x, y, z] = o.out(c); ground.solid(x, y, z) });
                }
                active.watch(H);
            }
            touching.clear();
            for i in 0..self.ragdolls.len() {
                let (left, right) = self.ragdolls.split_at_mut(i + 1);
                for (k, other) in right.iter_mut().enumerate() {
                    let a = &mut left[i];
                    if a.asleep && other.asleep {
                        continue;
                    }
                    if crate::ragdoll::Ragdoll::collide_ragdolls(&mut a.ragdoll, &mut other.ragdoll) > 0 {
                        // One at rest that is pushed wakes (its bones were moved), and the two rest together.
                        if a.asleep { a.stir() }
                        if other.asleep { other.stir() }
                        touching.push((i, i + 1 + k));
                    }
                }
            }
            // Ragdolls that touched rest when every one of them may: one by one, a heap would wake itself forever.
            let n = self.ragdolls.len();
            let mut group: Vec<usize> = (0..n).collect();
            let top = |g: &mut Vec<usize>, mut i: usize| { while g[i] != i { i = g[i] } i };
            for &(a, b) in &touching {
                let (ta, tb) = (top(&mut group, a), top(&mut group, b));
                group[ta] = tb;
            }
            let tops: Vec<usize> = (0..n).map(|i| top(&mut group, i)).collect();
            let mut unready = vec![false; n];
            for (i, r) in self.ragdolls.iter().enumerate() {
                unready[tops[i]] |= !r.asleep && !r.ready();
            }
            for (i, r) in self.ragdolls.iter_mut().enumerate() {
                if !unready[tops[i]] && !r.asleep {
                    r.asleep = true;
                    for b in r.ragdoll.bones.iter_mut().chain(r.detached.iter_mut().flat_map(|l| l.bones.iter_mut())) {
                        (b.vel, b.ang_vel) = ([0.0; 3], [0.0; 3]);
                    }
                    r.snapshot_prev();
                }
            }
            // Nobody draws a ragdoll this long after it was struck, and nothing else is kept of it. What rests on it or
            // against it wakes, as it would if the ground under it were dug out: it may have held up someone it stood under.
            let gone: Vec<(V, V)> = self.ragdolls.iter().filter(|r| r.since_struck >= RAGDOLL_RETIRE).map(|r| r.bounds()).collect();
            self.ragdolls.retain(|r| r.since_struck < RAGDOLL_RETIRE);
            for (lo, hi) in gone {
                self.wake_in_aabb(sub(lo, [1.0; 3]), add(hi, [1.0; 3]));
            }
            if !self.ragdolls.iter().any(|r| !r.asleep) {
                self.ragdoll_owed = 0.0;
                break;
            }
        }
        if substeps == MAX_SUBSTEPS && self.ragdoll_owed > 0.0 {
            self.ragdoll_owed = 0.0;
        }
    }

    fn step_ballistics(&mut self, dt: f32) {
        if !dt.is_finite() || dt <= 0.0 {
            return;
        }
        let has_projectiles = !self.ballistics.projectiles.is_empty();
        let has_sim_waves = self.ballistics.shockwaves.active_waves() > 0
            || self.ballistics.shockwaves.active_shrapnel() > 0;
        let has_waves = self.shockwaves.active_waves() > 0 || self.shockwaves.active_shrapnel() > 0;
        if !has_projectiles && !has_sim_waves && !has_waves && self.ballistics.events.is_empty() {
            return;
        }

        let mut proj_targets = std::mem::take(&mut self.ballistic_targets_buf);
        let mut shock_targets = std::mem::take(&mut self.shock_targets_buf);
        let mut events = std::mem::take(&mut self.ballistic_events_buf);
        proj_targets.clear();
        shock_targets.clear();
        events.clear();
        events.extend(self.ballistics.events.drain(..));

        // Shots and shockwaves fly in the world's own cells (`Origin`): what they may hit is told to them there.
        let o = self.origin;
        for b in &self.list {
            if b.live.as_ref().is_some_and(|l| l.ghost) || b.count == 0 {
                continue;
            }
            let aabb = b.aabb();
            let tgt = crate::ballistics::DynamicTarget {
                id: b.id,
                min: o.told(aabb.min),
                max: o.told(aabb.max),
                material: b.stuff,
                mass: if b.inv_mass > 0.0 { 1.0 / b.inv_mass } else { 1e9 },
            };
            proj_targets.push(tgt);
            shock_targets.push(tgt);
        }
        for r in &self.ragdolls {
            let (rlo, rhi) = r.ragdoll.aabb();
            shock_targets.push(crate::ballistics::DynamicTarget {
                id: encode_ragdoll_target(r.id, crate::ragdoll::BoneId::Chest),
                min: o.told(rlo),
                max: o.told(rhi),
                material: WOOD,
                mass: r.ragdoll.active_mass().max(1.0),
            });
            for bone in crate::ragdoll::BoneId::ALL {
                if r.ragdoll.is_missing(bone) {
                    continue;
                }
                let bs = &r.ragdoll.bones[bone.index()];
                let (min, max) = bs.aabb();
                proj_targets.push(crate::ballistics::DynamicTarget {
                    id: encode_ragdoll_target(r.id, bone),
                    min: o.told(min),
                    max: o.told(max),
                    material: WOOD,
                    mass: bs.mass,
                });
            }
        }

        let mut detonations: Vec<([f32; 3], crate::ballistics::ProjectileSpec)> = Vec::new();
        if has_projectiles {
            let (ballistics, ground) = (&mut self.ballistics, &mut self.ground);
            for proj in &mut ballistics.projectiles {
                if let Some(det) = crate::ballistics::step_projectile(
                    proj,
                    dt,
                    &proj_targets,
                    &mut |[x, y, z]| if ground.solid(x, y, z) { ground.kind(x, y, z) } else { 0 },
                    &mut events,
                ) {
                    detonations.push(det);
                }
            }
            ballistics.projectiles.retain(|p| p.alive);
        }
        for (pos, spec) in detonations {
            let (shockwaves, ground) = (&mut self.shockwaves, &mut self.ground);
            shockwaves.spawn_blast(
                pos,
                spec.blast_radius,
                spec.blast_pressure,
                spec.blast_shrapnel,
                |[x, y, z]| if ground.solid(x, y, z) { ground.kind(x, y, z) } else { 0 },
            );
        }
        if has_sim_waves {
            self.ballistics.shockwaves.step(dt, &shock_targets, &mut events);
        }
        if self.shockwaves.active_waves() > 0 || self.shockwaves.active_shrapnel() > 0 {
            self.shockwaves.step(dt, &shock_targets, &mut events);
        }

        let mut chip_runs: Vec<Run> = Vec::new();
        for ev in events.drain(..) {
            match ev {
                crate::ballistics::BallisticEvent::VoxelChip { cell, kind, .. } => {
                    chip_runs.push(Run { x0: cell[0], x1: cell[0] + 1, y: cell[1], z: cell[2], kind: 0 });
                    self.record(
                        DUST,
                        &[
                            (cell[0] as f32 + 0.5).to_bits(),
                            (cell[1] as f32 + 0.5).to_bits(),
                            (cell[2] as f32 + 0.5).to_bits(),
                            kind as u32,
                            1,
                        ],
                    );
                }
                crate::ballistics::BallisticEvent::Ricochet { pos, material, .. } => {
                    self.record(
                        DUST,
                        &[pos[0].to_bits(), pos[1].to_bits(), pos[2].to_bits(), material as u32, 2],
                    );
                }
                crate::ballistics::BallisticEvent::BodyHit { body_id, pos, impulse, .. } => {
                    let pos = o.heard(pos);
                    if let Some((rid, bone)) = decode_ragdoll_target(body_id) {
                        if let Some(active) = self.ragdolls.iter_mut().find(|r| r.id == rid) {
                            active.hit(bone, pos, impulse, 0.0, false);
                        }
                    } else if let Some(idx) = self.list.iter().position(|b| b.id == body_id) {
                        self.wake_body_and_island(idx);
                        let b = &mut self.list[idx];
                        if b.inv_mass > 0.0 {
                            let r = sub(pos, b.pos);
                            b.vel = add(b.vel, scale(impulse, b.inv_mass));
                            b.spin = add(b.spin, b.turn_resist(cross(r, impulse)));
                            b.still = 0.0;
                            if let Some(live) = &mut b.live {
                                if live.rides() { live.impact_cool = live.impact_cool.max(0.45); }
                            }
                        }
                    }
                }
                crate::ballistics::BallisticEvent::RocketDetonate { pos, radius, jet_cells, .. } => {
                    self.record(
                        BURST,
                        &[pos[0].to_bits(), pos[1].to_bits(), pos[2].to_bits(), radius.round() as u32],
                    );
                    for c in jet_cells {
                        chip_runs.push(Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 });
                    }
                    let pos = o.heard(pos);
                    self.wake_in_aabb(
                        [pos[0] - radius, pos[1] - radius, pos[2] - radius],
                        [pos[0] + radius, pos[1] + radius, pos[2] + radius],
                    );
                }
                crate::ballistics::BallisticEvent::ShockwaveHit { target_id, impulse, .. } => {
                    if let Some((rid, bone)) = decode_ragdoll_target(target_id) {
                        if let Some(active) = self.ragdolls.iter_mut().find(|r| r.id == rid) {
                            let at = active.ragdoll.bones[bone.index()].pos;
                            active.hit(bone, at, impulse, 0.0, false);
                        }
                    } else if let Some(idx) = self.list.iter().position(|b| b.id == target_id) {
                        self.wake_body_and_island(idx);
                        let b = &mut self.list[idx];
                        if b.inv_mass > 0.0 {
                            b.vel = add(b.vel, scale(impulse, b.inv_mass));
                            b.still = 0.0;
                            if let Some(live) = &mut b.live {
                                if live.rides() { live.impact_cool = live.impact_cool.max(0.5); }
                            }
                        }
                    }
                }
            }
        }

        if !chip_runs.is_empty() {
            chip_runs.sort_unstable_by_key(|r| (r.y, r.z, r.x0));
            chip_runs.dedup_by_key(|r| (r.x0, r.y, r.z));
            self.change(chip_runs);
        }

        self.ballistic_targets_buf = proj_targets;
        self.shock_targets_buf = shock_targets;
        self.ballistic_events_buf = events;
    }

    fn step(&mut self, h: f32, rest_budget: &mut usize) {
        self.stepping = true;
        #[cfg(test)]
        let mut lap = std::time::Instant::now();
        #[cfg(test)]
        let mut mark = |k: usize| { SPENT.with(|s| s.borrow_mut()[k] += lap.elapsed().as_secs_f64()); lap = std::time::Instant::now(); };
        // Propagate any external wake (direct `asleep = false`, `kick`, `drive`, `stir`, `shove`) to its entire island.
        self.solver_step = self.solver_step.wrapping_add(1);
        self.propagate_wakes();
        self.recent_contacts.retain(|_, ttl| {
            *ttl = ttl.saturating_sub(1);
            *ttl > 0
        });
        // What lives is moved by its motor; then what pulls and what touches.
        self.motors(h);
        self.touches.clear();
        self.parted.clear();
        let water_active = self.sea_level.is_some() || self.water.wet() > 0 || self.water.flowing();
        let mut found: Vec<(V, V, V, f32)> = Vec::new();
        let mut ploughed: Vec<[i32; 3]> = Vec::new();
        let origin = self.origin;
        // Body against body via spatial broadphase (#166): eliminates O(N*M) scanning while preserving exact filters
        // (small against small, sleeping pairs, living hull checks, deterministic ordering).
        let is_big = |b: &Body| ((b.count >= SMALL || b.persist_sleep) && !b.lump) || b.live.is_some();
        self.rebuild_broadphase_hash();
        let mut pairs = std::mem::take(&mut self.pairs);
        self.broadphase.query_pairs(&mut pairs);
        // A sleeper that something awake touches wakes, with all that sleeps with it (sleep.rs), and has its turn in
        // this same step: its own pull, its touches on the world, and its touches on the rest of its island. So
        // the two that follow are gone through again for whatever the last time through woke (`turn`), until
        // nothing more wakes. Woken with no turn, a crate struck from above had nothing under it for that step and
        // was driven into the road, and the one on its roof into it (#335, #370).
        let mut turn_of: Vec<bool> = self.list.iter().map(|b| !b.asleep).collect();
        let mut tried_pair = vec![false; pairs.len()];
        loop {
        // (who sleeps as this time through begins: whoever of them is awake at its end was woken in it)
        let slept: Vec<bool> = self.list.iter().map(|b| b.asleep && !b.ghostly()).collect();
        for i in 0..self.list.len() {
            let b = &mut self.list[i];
            // What sleeps is not stepped; and a ghost (living.rs) is where it is put, and meets bodies only.
            if !turn_of[i] || b.asleep || b.ghostly() {
                continue;
            }
            b.vel[1] -= G * h;
            b.spin = scale(b.spin, 1.0 - 0.4 * h);
            if water_active && b.inv_mass > 0.0 {
                let buoy = self.water.compute_buoyancy(
                    self.origin.told(b.pos),
                    b.rot,
                    b.com,
                    b.size,
                    &b.cells,
                    b.vel,
                    b.spin,
                    self.sea_level,
                    b.enclosed_air(),
                );
                if buoy.submerged_cells > 0 {
                    b.vel = add(b.vel, scale(buoy.force, b.inv_mass * h));
                    let other_torque = sub(buoy.torque, buoy.rot_drag_torque);
                    let d_rot = b.turn_resist(scale(buoy.rot_drag_torque, h));
                    // Implicit Rayleigh damping factor p / (p + q) guarantees strict energy dissipation against
                    // the body's real inertia tensor even for slender beams or strided hollow shells (#334).
                    let p = -dot(b.spin, buoy.rot_drag_torque);
                    let q = dot(d_rot, buoy.rot_drag_torque);
                    let spin_drag = if p > 1e-12 && q > 0.0 && p.is_finite() && q.is_finite() {
                        scale(d_rot, p / (p + q))
                    } else {
                        [0.0; 3]
                    };
                    b.spin = add(b.spin, add(b.turn_resist(scale(other_torque, h)), spin_drag));
                }
            }

            b.age += h;
            b.apart += h;
            b.knock = 0.0;
            b.footing = [f32::MAX, f32::MIN, f32::MAX, f32::MIN];
            let (pos, rot) = (b.pos, b.rot);
            self.list[i].turned.clear();
            for k in 0..self.list[i].points.len() {
                let r = turn(rot, self.list[i].points[k]);
                self.list[i].turned.push(r);
                let p = add(pos, r);
                // The cell the point is in, counted as the point is (the way out of it is worked out so), and the
                // cell of the world that is.
                let cell = [p[0].floor() as i32, p[1].floor() as i32, p[2].floor() as i32];
                let at = origin.out(cell);
                self.tried += 1;
                if !self.ground.solid(at[0], at[1], at[2]) {
                    continue;
                }
                // A living thing that is told to go ploughs through loose rubble, from standing too: a car that broke a wall sat on the heap
                // with its belly caught on it, and could go neither on nor back.
                if self.list[i].live.as_ref().is_some_and(|live| live.going() && !live.figure) && ploughed.len() < 48 && rubble(self.ground.kind(at[0], at[1], at[2])) {
                    ploughed.push(at);
                    continue;
                }
                // What rides on feet goes up over the top of a step it meets low down, as a wheel would: pushed back
                // out of the riser's face, a car at 190 km/h that grazed one with a corner was stopped dead and broke.
                let rides = self.list[i].live.as_ref().is_some_and(|live| live.rides());
                if r[1] < 0.0 && rides && !self.ground.solid(at[0], at[1] + 1, at[2]) {
                    found.push((r, [0.0; 3], [0.0, 1.0, 0.0], (cell[1] + 1) as f32 - p[1]));
                    continue;
                }
                // Sloped voxel terrain (hills and ramps): use the continuous surface normal rather than a 90° riser
                // or a deeply-buried radial `unit(-r)` wedge pinch (#364).
                if rides {
                    if let Some((n, deep)) = ride_slope_contact(p, cell, r, origin, &mut self.ground) {
                        found.push((r, [0.0; 3], n, deep));
                        continue;
                    }
                }
                // Shut in deep: search up to 3 cells, then 4..=8 for fast vehicles; if still buried, push coherent
                // opposite velocity for moving vehicles so symmetric corners never pinch inward along Z (#364).
                let vel = self.list[i].vel;
                let ground = &mut self.ground;
                let out_of = if self.list[i].live.is_some() { r } else { [0.0; 3] };
                let (n, deep) = way_back(p, cell, out_of, |c| { let c = origin.out(c); ground.solid(c[0], c[1], c[2]) })
                    .or_else(|| rides.then(|| way_deep(p, cell, out_of, |c| { let c = origin.out(c); ground.solid(c[0], c[1], c[2]) })).flatten())
                    .unwrap_or_else(|| {
                        let fallback = if rides && dot(vel, vel) > 100.0 && dot(r, vel) > 0.0 {
                            unit(scale(vel, -1.0))
                        } else if rides {
                            let a = if r[0].abs() >= r[1].abs() && r[0].abs() >= r[2].abs() { 0 } else if r[1].abs() >= r[2].abs() { 1 } else { 2 };
                            let mut n = [0.0f32; 3];
                            n[a] = if r[a] > 0.0 { -1.0 } else { 1.0 };
                            n
                        } else {
                            unit(scale(r, -1.0))
                        };
                        (fallback, 1.0)
                    });
                found.push((r, [0.0; 3], n, deep));
            }
            if !found.is_empty() {
                self.list[i].apart = 0.0;
            }
            keep(&mut found, i, NONE, rot, &mut self.touches);
        }
        if !ploughed.is_empty() {
            ploughed.sort_unstable();
            ploughed.dedup();
            for c in ploughed.iter().step_by(6) {
                let kind = self.ground.kind(c[0], c[1], c[2]);
                self.record(DUST, &[(c[0] as f32 + 0.5).to_bits(), (c[1] as f32 + 0.5).to_bits(), (c[2] as f32 + 0.5).to_bits(), kind as u32, 6]);
            }
            self.change(ploughed.iter().map(|c| Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 }).collect());
            ploughed.clear();
        }
        #[cfg(test)]
        mark(0);
        for (at, &(p, q)) in pairs.iter().enumerate() {
            if tried_pair[at] {
                continue;
            }
            let big_p = is_big(&self.list[p]);
            let big_q = is_big(&self.list[q]);
            // Small against small is not tried (`SMALL`): a lump lands on the world and on big things.
            if !big_p && !big_q {
                continue;
            }
            // Which of a pair is first: the big one if only one is big; of two big ones, the one with the lower id,
            // whatever their places in the list. Those change when another body is taken out of it, and with them
            // went which was first, the key its touches were kept under, and so the pushes kept for them.
            let (i, j) = if big_p && big_q { if self.list[p].id <= self.list[q].id { (p, q) } else { (q, p) } } else if big_p { (p, q) } else { (q, p) };
            // (a ghost waits where it is put: against a sleeper it is one more sleeper, struck or not)
            if (self.list[i].asleep || self.list[i].ghostly()) && (self.list[j].asleep || self.list[j].ghostly()) {
                continue;
            }
            tried_pair[at] = true;
            let (a, b) = (&self.list[i], &self.list[j]);
            // A detached passing panel/lump copied from a vehicle's own skin must not self-collide with its parent (#584).
            if (b.passing && b.lump && b.skin_parent != 0 && b.skin_parent == a.id)
                || (a.passing && a.lump && a.skin_parent != 0 && a.skin_parent == b.id)
            {
                continue;
            }
            let apart = sub(b.pos, a.pos);
            let reach = a.radius + b.radius;
            if dot(apart, apart) > reach * reach {
                continue;
            }
            // Two rolling vehicles meet as whole hulls, parted one way (hull.rs): cell by cell a car in another's
            // hollow cabin touched nothing, and its shell was pushed the short way, into the cabin or up over the roof.
            let hulls = a.live.as_ref().and_then(|live| live.hull.as_ref()).zip(b.live.as_ref().and_then(|live| live.hull.as_ref()));
            if let Some((ha, hb)) = hulls {
                self.paired += (a.points.len() + b.points.len()) as u32;
                if let Some((n, deep)) = hull::meet(a, ha, b, hb, &mut found) {
                    self.parted.push((i, j, n, deep));
                }
            }
            for (one, other, flip) in [(i, j, false), (j, i, true)].into_iter().take(if hulls.is_some() { 0 } else { 2 }) {
                let (a, b) = (&self.list[one], &self.list[other]);
                self.paired += a.points.len() as u32;
                // Precompute b's inverse rotation matrix (columns of b's rotation = rows of b^T) ONCE per pair
                // instead of doing a full quaternion rotation inside the inner point loop.
                let [qx, qy, qz, qw] = b.rot;
                let (xx, yy, zz) = (qx * qx, qy * qy, qz * qz);
                let (xy, xz, yz) = (qx * qy, qx * qz, qy * qz);
                let (wx, wy, wz) = (qw * qx, qw * qy, qw * qz);
                let r0 = [1.0 - 2.0 * (yy + zz), 2.0 * (xy + wz), 2.0 * (xz - wy)];
                let r1 = [2.0 * (xy - wz), 1.0 - 2.0 * (xx + zz), 2.0 * (yz + wx)];
                let r2 = [2.0 * (xz + wy), 2.0 * (yz - wx), 1.0 - 2.0 * (xx + yy)];
                let b_r2 = b.radius * b.radius;
                let (bsx, bsy, bsz) = (b.size[0] as f32, b.size[1] as f32, b.size[2] as f32);
                let (bcx, bcy, bcz) = (b.com[0], b.com[1], b.com[2]);
                let dpos = sub(a.pos, b.pos);
                for &ra in &a.turned {
                    let rb = [dpos[0] + ra[0], dpos[1] + ra[1], dpos[2] + ra[2]];
                    if rb[0] * rb[0] + rb[1] * rb[1] + rb[2] * rb[2] > b_r2 {
                        continue;
                    }
                    let qx_l = r0[0] * rb[0] + r0[1] * rb[1] + r0[2] * rb[2] + bcx;
                    if qx_l < 0.0 || qx_l >= bsx { continue; }
                    let qy_l = r1[0] * rb[0] + r1[1] * rb[1] + r1[2] * rb[2] + bcy;
                    if qy_l < 0.0 || qy_l >= bsy { continue; }
                    let qz_l = r2[0] * rb[0] + r2[1] * rb[1] + r2[2] * rb[2] + bcz;
                    if qz_l < 0.0 || qz_l >= bsz { continue; }
                    let cell = [qx_l as i32, qy_l as i32, qz_l as i32];
                    if b.cells[b.at(cell[0] as usize, cell[1] as usize, cell[2] as usize)] == 0 {
                        continue;
                    }
                    let q = [qx_l, qy_l, qz_l];
                    let (n, deep) = way_out(q, cell, |c| b.solid(c)).unwrap_or_else(|| (unit([r0[0] * rb[0] + r0[1] * rb[1] + r0[2] * rb[2], r1[0] * rb[0] + r1[1] * rb[1] + r1[2] * rb[2], r2[0] * rb[0] + r2[1] * rb[1] + r2[2] * rb[2]]), 1.0));
                    let n = turn(b.rot, n);
                    // Always told as: the first body of the pair is pushed along n.
                    if flip { found.push((rb, ra, scale(n, -1.0), deep)) } else { found.push((ra, rb, n, deep)) }
                }
            }
            if !found.is_empty() {
                let (id_a, id_b) = (self.list[i].id, self.list[j].id);
                let edge = if id_a < id_b { (id_a, id_b) } else { (id_b, id_a) };
                self.recent_contacts.insert(edge, CONTACT_TTL);
                // A lump on a body that does not live holds neither of the two up: each has touched something, for
                // whether it is at rest (`apart`, and `footing` below), only by the world and by what is not such a
                // pair. Lumps met none of these before #335. With every lump about a storey counted as its footing, a
                // storey that hung out past the wall under it was at rest there, and was put down in the air. And
                // with the body counted as the lump's, a lump that landed on a raft afloat, or on a crate that sleeps
                // where it lies, was at rest on it and was made cells of the world there, in the air over the water
                // or on the crate's roof; the raft, against those, was then at rest too, and was frozen at the
                // waterline. A lump lies on such a body as a body, and is put down when what is under it is the world.
                let loose = self.list[j].lump && self.list[i].live.is_none();
                for k in [i, j] {
                    if !loose {
                        self.list[k].apart = 0.0;
                    }
                    if self.list[k].asleep || self.list[k].island_id != 0 {
                        self.wake_body_and_island(k);
                    }
                }
            }
            keep(&mut found, i, j, self.list[i].rot, &mut self.touches);
        }
        // Whoever that woke has its turn: moved by its motor if it lives, then as everything awake was above.
        let mut woke = false;
        for i in 0..self.list.len() {
            turn_of[i] = slept[i] && !self.list[i].asleep;
            if turn_of[i] {
                woke = true;
                self.motor_of(i, h);
            }
        }
        if !woke {
            break;
        }
        }
        self.pairs = pairs;
        #[cfg(test)]
        mark(1);
        // What each body stands on: the stretch its touches cover.
        for t in &self.touches {
            let loose = t.b != NONE && self.list[t.b].lump && self.list[t.a].live.is_none();
            for (who, r) in [(t.a, t.ra), (t.b, t.rb)] {
                if who != NONE && !loose {
                    let f = &mut self.list[who].footing;
                    *f = [f[0].min(r[0]), f[1].max(r[0]), f[2].min(r[2]), f[3].max(r[2])];
                }
            }
        }
        self.holds();
        // Each touch stops what is closing and rubs against what is sliding, a few times over. How hard each touch
        // is to push along its own way and the two ways across it is worked out once: nothing turns while the pushes
        // are shared out, and worked out at every push it was half of all the solver did.
        // For each touch: the three ways, how hard each is to push, and the spin a push of one along each gives its
        // two bodies.
        // Legs handle figures' traction (0.03 body friction); tyres handle rolling vehicles' traction.
        // Metal bodywork glances at 0.24, while masonry/debris keeps 0.7.
        for b in &mut self.list {
            if let Some(live) = &mut b.live {
                live.given = [0.0; 3];
            }
        }
        let person = |i: usize| i != NONE && self.list[i].live.as_ref().is_some_and(|live| live.figure);
        let rides = |i: usize| i != NONE && self.list[i].live.as_ref().is_some_and(|live| live.rides());
        let vehicles: Vec<bool> = self.touches.iter().map(|t| rides(t.a) || rides(t.b)).collect();
        // Hull against hull (hull.rs): what each of the two loses to the other is kept, for what breaks it below.
        let hulled = |i: usize| i != NONE && self.list[i].live.as_ref().is_some_and(|live| live.hull.is_some());
        let hulls: Vec<bool> = self.touches.iter().map(|t| hulled(t.a) && hulled(t.b)).collect();
        let rubs: Vec<f32> = self.touches.iter().enumerate().map(|(i, t)|
            if person(t.a) || person(t.b) { 0.03 } else if vehicles[i] { 0.24 } else { 0.7 }).collect();
        // Store approach speeds before any contact is solved. Otherwise earlier points hide the hit from later ones.
        for t in &mut self.touches {
            let va = self.list[t.a].speed_at(t.ra);
            let vb = if t.b == NONE { [0.0; 3] } else { self.list[t.b].speed_at(t.rb) };
            t.closing = dot(sub(va, vb), t.n);
        }
        // How fast each touch is to leave its two parting: a tenth of how fast vehicles met, an eighth for what
        // does not live, of what met hard. Worked out here, once, from how they met: worked out in each round from
        // what closing was left, the round after took the bounce back, and a shot landed dead (#335). Nothing for a
        // touch of someone's body or anything else on legs: their legs take a landing up, and with an eighth
        // of it given back as well one who fell ten metres left the ground half as fast again.
        let lives = |i: usize| i != NONE && self.list[i].live.is_some();
        let rebounds: Vec<f32> = self.touches.iter().zip(&vehicles).map(|(t, &vehicle)|
            if vehicle { if t.closing < -50.0 { -t.closing * 0.1 } else { 0.0 } } else if lives(t.a) || lives(t.b) { 0.0 } else if t.closing < -40.0 { -t.closing * 0.12 } else { 0.0 }).collect();
        let ways: Vec<Way> = self.touches.iter().map(|t| {
            let across = if t.n[1].abs() < 0.9 { unit(cross(t.n, [0.0, 1.0, 0.0])) } else { unit(cross(t.n, [1.0, 0.0, 0.0])) };
            let ds = [t.n, across, cross(t.n, across)];
            let spins_a = ds.map(|d| self.list[t.a].turn_resist(cross(t.ra, d)));
            let spins_b = if t.b == NONE { [[0.0; 3]; 3] } else { ds.map(|d| self.list[t.b].turn_resist(cross(t.rb, d))) };
            let weights = [0, 1, 2].map(|k| {
                let mut w = self.list[t.a].inv_mass + dot(cross(spins_a[k], t.ra), ds[k]);
                if t.b != NONE {
                    w += self.list[t.b].inv_mass + dot(cross(spins_b[k], t.rb), ds[k]);
                }
                w
            });
            (ds, weights, spins_a, spins_b)
        }).collect();
        // Warm-start persistent resting rigid contacts from `solver::ManifoldCache` (#166). A key is loaded once a
        // step: where a corner of each of a pair's two bodies is at one place, both touches have the one key, and
        // loaded for each the push of the step before went in twice over.
        let mut manifold_keys: Vec<Option<crate::solver::ManifoldKey>> = Vec::with_capacity(self.touches.len());
        let has_cache = !self.manifold_cache.is_empty();
        for (t_idx, t) in self.touches.iter_mut().enumerate() {
            let live_a = self.list[t.a].live.as_ref();
            let live_b = if t.b != NONE { self.list[t.b].live.as_ref() } else { None };
            let eligible = live_a.is_none() && live_b.is_none();
            if !eligible {
                manifold_keys.push(None);
                continue;
            }
            let id_a = self.list[t.a].id;
            let id_b = if t.b == NONE { crate::solver::WORLD_BODY_ID } else { self.list[t.b].id };
            let local_ra = back(self.list[t.a].rot, t.ra);
            let key = crate::solver::ManifoldKey::new(id_a, id_b, contact_feature_key(local_ra, t.n));
            manifold_keys.push(Some(key));
            if has_cache && t.closing > -40.0 {
                if let Some(cached) = self.manifold_cache.warm(key, self.solver_step) {
                    let s = crate::solver::DEFAULT_WARM_START_SCALE;
                    let jn = (cached.jn * s).max(0.0);
                    let (ds, _, spins_a, spins_b) = &ways[t_idx];
                    let jt_world = add(scale(cached.t1, cached.jt1), scale(cached.t2, cached.jt2));
                    let max_f = rubs[t_idx] * jn;
                    let (mut jt1, mut jt2) = (dot(jt_world, ds[1]) * s, dot(jt_world, ds[2]) * s);
                    let long = (jt1 * jt1 + jt2 * jt2).sqrt();
                    if long > max_f {
                        (jt1, jt2) = (jt1 * max_f / long, jt2 * max_f / long);
                    }
                    t.pushed = jn;
                    t.rubbed = [jt1, jt2];
                    let (a, b) = (t.a, t.b);
                    for (k, by) in [(0usize, jn), (1usize, jt1), (2usize, jt2)] {
                        if by == 0.0 {
                            continue;
                        }
                        self.list[a].vel = add(self.list[a].vel, scale(ds[k], by * self.list[a].inv_mass));
                        self.list[a].spin = add(self.list[a].spin, scale(spins_a[k], by));
                        if b != NONE {
                            self.list[b].vel = sub(self.list[b].vel, scale(ds[k], by * self.list[b].inv_mass));
                            self.list[b].spin = sub(self.list[b].spin, scale(spins_b[k], by));
                        }
                    }
                }
            }
        }
        for _ in 0..ROUNDS {
            for t in 0..self.touches.len() {
                Self::push_touch(&mut self.list, &mut self.touches[t], &ways[t], rubs[t], rebounds[t], hulls[t]);
            }
        }
        // Vehicles that met are pushed on until the pushes settle. Eight rounds do not settle a car between two
        // others: stopped there, what was left over was a turn, a car struck square from behind went on four
        // degrees off its line, and which way hung on the order its touches were pushed in (#335).
        //
        // Pushed on with them is every touch of their pile: of whatever touches one of them, and whatever touches
        // that, the world's touches on each among them. (Pushed on without those, a crate between a struck car and a
        // wall was driven on by the car round after round with nothing of the wall's to stop it, and was left going
        // into the wall as fast as the car.) And no more pushes than `pile_work` in a step, in whole rounds: a
        // pile too big for one round more is left as the eight rounds left it.
        if hulls.iter().any(|&h| h) {
            let (mut piled, mut again) = (std::mem::take(&mut self.piled), std::mem::take(&mut self.again));
            piled.clear();
            piled.resize(self.list.len(), false);
            for (t, _) in self.touches.iter().zip(&hulls).filter(|(_, h)| **h) {
                (piled[t.a], piled[t.b]) = (true, true);
            }
            // Asked again while another body is found to be of a pile: what touches a body of one is of it.
            let mut more = true;
            while more {
                more = false;
                for t in &self.touches {
                    if t.b != NONE && piled[t.a] != piled[t.b] {
                        (piled[t.a], piled[t.b], more) = (true, true, true);
                    }
                }
            }
            again.clear();
            again.extend((0..self.touches.len() as u32).filter(|&t| piled[self.touches[t as usize].a]));
            let rounds = PILE_ROUNDS.min(self.pile_work / again.len().max(1));
            #[cfg(test)]
            let mut ran = 0.0;
            for _ in 0..rounds {
                let mut most = 0.0f32;
                for &t in &again {
                    let t = t as usize;
                    most = most.max(Self::push_touch(&mut self.list, &mut self.touches[t], &ways[t], rubs[t], rebounds[t], hulls[t]));
                }
                #[cfg(test)]
                { ran += 1.0; }
                if most < SETTLED {
                    break;
                }
            }
            #[cfg(test)]
            SPENT.with(|s| { let mut s = s.borrow_mut(); (s[7], s[8], s[9], s[10]) = (s[7] + ran, s[8].max(ran), s[9] + 1.0, s[10].max(ran * again.len() as f64)); });
            (self.piled, self.again) = (piled, again);
        }
        for b in &mut self.list {
            b.touched = 0;
        }
        // How many touches each had, kept for what is told of the living (`tell_live`): by then the list has been
        // shuffled by what broke and what came to rest, and a touch's bodies are no longer where it says.
        for t in &self.touches {
            self.list[t.a].touched += 1;
            if t.b != NONE {
                self.list[t.b].touched += 1;
            }
        }
        // Persist solved contact impulses into `solver::ManifoldCache` and evict stale contacts.
        for (t_idx, key_opt) in manifold_keys.into_iter().enumerate() {
            if let Some(key) = key_opt {
                let t = &self.touches[t_idx];
                if t.pushed > 0.0 {
                    let (ds, _, _, _) = &ways[t_idx];
                    self.manifold_cache.store(
                        key,
                        crate::solver::CachedImpulse {
                            jn: t.pushed,
                            jt1: t.rubbed[0],
                            jt2: t.rubbed[1],
                            t1: ds[1],
                            t2: ds[2],
                            last_step: self.solver_step,
                        },
                    );
                }
            }
        }
        if !self.manifold_cache.is_empty() {
            self.manifold_cache.evict_stale(self.solver_step);
        }
        #[cfg(test)]
        mark(2);
        #[cfg(test)]
        SPENT.with(|s| s.borrow_mut()[6] += self.touches.len() as f64);
        // Pair by pair, and for each pair face by face (the touches that push one way, `keep`):
        //
        // - What overlaps is eased apart, without that becoming speed: once for a face, by the deepest of its
        //   touches. Each touch eased for itself, a small box that landed on eight or sixteen of them was lifted that
        //   many times as far as it was in, and stood in the air over the road (#335).
        // - The hardest knock each body took, as a change of speed: the push of a face in all, over how many places
        //   carry it (`Body::carried`): a blow on one corner is hard, and the same blow spread over a face is not.
        //   (Read touch by touch in each round, as it was, the knock was the first round's, before the rounds after
        //   shared that push out and took back a bounce that was not kept: more than the blow. And shared among
        //   however many touches the face had kept, sixteen of them, a block that landed flat never broke.)
        let mut from = 0;
        let mut of: Vec<u8> = Vec::new();
        while from < self.touches.len() {
            let (a, b) = (self.touches[from].a, self.touches[from].b);
            // For each face: its way (that of its deepest touch), how far it is eased, its push in all, and how deep
            // the deepest of its touches that pushed is.
            let mut faces = [([0.0f32; 3], 0.0f32, 0.0f32, f32::MIN); FACES];
            let mut count = 0;
            let mut to = from;
            of.clear();
            while to < self.touches.len() && self.touches[to].a == a && self.touches[to].b == b {
                let t = &self.touches[to];
                to += 1;
                let ease = ((t.depth - 0.05) * 0.2).clamp(0.0, 0.3);
                let mut face = faces[..count].iter().position(|f| dot(f.0, t.n) >= 0.8);
                if face.is_none() && count == FACES {
                    face = (0..FACES).max_by(|&x, &y| dot(faces[x].0, t.n).total_cmp(&dot(faces[y].0, t.n)));
                }
                let k = face.unwrap_or_else(|| { faces[count].0 = t.n; count += 1; count - 1 });
                if ease > faces[k].1 {
                    (faces[k].0, faces[k].1) = (t.n, ease);
                }
                faces[k].2 += t.pushed;
                if t.pushed > 0.0 {
                    faces[k].3 = faces[k].3.max(t.depth);
                }
                of.push(k as u8);
            }
            for (k, &(n, ease, pushed, deepest)) in faces[..count].iter().enumerate() {
                // Of the face's touches, those that pushed and are in at least half as far as the deepest of them:
                // where the blow fell. (One that came down on an edge is by the end of the step in a little way
                // along the faces either side of it too. And one that lay on the road and was struck down on one
                // corner has the rest of its touches there yet, pushing nothing: counted, they made a blow on a
                // corner one spread over the whole face, and brick knocked at 52 cells a second was whole.)
                let struck = self.touches[from..to].iter().zip(&of).filter(|(t, f)| **f == k as u8 && t.pushed > 0.0 && t.depth >= deepest * 0.5);
                for (who, second) in [(a, false), (b, true)] {
                    // Only what does not live breaks by its knock (what lives, by the speed it lost), and nothing
                    // by less than the weakest stuff takes.
                    if who == NONE || self.list[who].live.is_some() || pushed * self.list[who].inv_mass < FAINT {
                        continue;
                    }
                    let body = &self.list[who];
                    let carried = body.carried(n, struck.clone().map(|(t, _)| if second { t.rb } else { t.ra }));
                    self.list[who].knock = self.list[who].knock.max(pushed * self.list[who].inv_mass / carried);
                }
                if ease <= 0.0 {
                    continue;
                }
                if b == NONE {
                    self.list[a].pos = add(self.list[a].pos, scale(n, ease));
                } else {
                    // A ghost stays where it is put: the other body is eased out of it all the way.
                    let still = |b: &Body| b.live.as_ref().is_some_and(|live| live.ghost);
                    let (ma, mb) = (if still(&self.list[a]) { 0.0 } else { self.list[a].inv_mass }, if still(&self.list[b]) { 0.0 } else { self.list[b].inv_mass });
                    if ma + mb == 0.0 {
                        continue;
                    }
                    self.list[a].pos = add(self.list[a].pos, scale(n, ease * ma / (ma + mb)));
                    self.list[b].pos = sub(self.list[b].pos, scale(n, ease * mb / (ma + mb)));
                }
            }
            from = to;
        }
        for &(a, b, n, deep) in &self.parted {
            let (ma, mb) = (self.list[a].inv_mass, self.list[b].inv_mass);
            let ease = hull::ease(deep);
            self.list[a].pos = add(self.list[a].pos, scale(n, ease * ma / (ma + mb)));
            self.list[b].pos = sub(self.list[b].pos, scale(n, ease * mb / (ma + mb)));
        }
        // What met hard enough to be told of (living.rs), before anything of it is broken.
        let met = self.meetings();
        // Where a big body struck the standing world hardest, the world breaks too: one such place a step, a few a second.
        self.since_crush += h;
        let crush_gap = if self.list.len() > 120 { 0.25 } else { 0.12 };
        if self.since_crush > crush_gap && self.list.len() < self.body_limit() {
            let mut worst: Option<([i32; 3], f32, u32, Option<(V, V)>, bool)> = None;
            for t in &self.touches {
                let body = &self.list[t.a];
                // A living thing may stand on a pavement for an hour: its weight alone breaks nothing, only a blow.
                let vehicle = body.live.as_ref().is_some_and(|live| live.rides());
                if vehicle && (self.since_crush < 0.32 || t.closing >= -35.0) { continue; }
                if t.b == NONE && body.count >= 60 && !(body.lump && body.broken > 0) && t.pushed > HARD && body.live.as_ref().is_none_or(|live| t.closing < -15.0 && !live.figure) && worst.as_ref().is_none_or(|w| t.pushed > w.1) {
                    let p = sub(add(body.pos, t.ra), scale(t.n, 0.5));
                    worst = Some((origin.cell(p), t.pushed, body.id, body.live.is_some().then_some((add(body.pos, t.ra), t.n)), vehicle || body.lump || body.broken > 0));
                }
            }
            // The ground and loose rubble itself are not broken by what lands on it: only intact built structure.
            if let Some((at, push, id, live, fragments)) = worst {
                // A living thing goes fast and what it hits may be thin: the cell it met is looked for.
                let at = live.and_then(|(p, n)| self.met(p, n)).unwrap_or(at);
                let hit_k = self.ground.kind(at[0], at[1], at[2]);
                if !rubble(hit_k) && !matches!(material(hit_k), 0 | EARTH | ROCK | GRASS | SAND | WATER | ASPHALT) {
                    self.since_crush = 0.0;
                    self.crushes += 1;
                    self.broke(id, met);
                    self.crush(at, push, fragments);
                }
            }
        }
        #[cfg(test)]
        mark(3);
        // What was knocked harder than it can take breaks where it is.
        // Defer `shatter()` until after the pass so phone-cap retirement (`self.list.remove(idx)`) cannot shift
        // unvisited bodies at `i..` left past `i` and skip their `crumple()`, `live.jolt`, or breaking (#477).
        let mut i = 0;
        let mut shattered: Vec<Body> = Vec::new();
        while i < self.list.len() {
            let b = &mut self.list[i];
            // Living damage uses total delta-V: a chassis shares its blow across many contact points.
            // Rolling bodies spend their crumple reserve; other motors retain their original threshold.
            let (knock, takes) = match &b.live {
                None => (b.knock, breaks_at(b.stuff) * (1.0 + b.broken as f32)),
                // Bodywork gives against bodywork: of what another vehicle's hull took from it, `hull::YIELDS` is not counted.
                Some(live) => { let lost = sub(sub(b.vel, live.was), scale(live.given, hull::YIELDS)); (if live.hurt { f32::MAX } else { dot(lost, lost).sqrt() }, live.tough) }
            };
            #[cfg(test)]
            if b.live.as_ref().is_some_and(|l| l.rides()) && knock > 30.0 && std::env::var_os("CRASH_TRACE").is_some() {
                let closing = self.touches.iter().filter(|t| t.a == i || t.b == i).map(|t| -t.closing).fold(0.0, f32::max);
                eprintln!("impact id={} knock={knock:.6} closing={closing:.6}", b.id);
            }
            let fails = if b.live.as_ref().is_some_and(|live| live.rides() && !live.hurt) {
                b.crumple(knock, takes)
            } else { knock > takes };
            if let Some(live) = &mut b.live {
                live.jolt = live.jolt.max(knock);
            }
            let b = &self.list[i];
            if b.count >= WHOLE && !b.asleep && fails && !b.live.as_ref().is_some_and(|live| live.figure) {
                let whole = self.take_out(i, false);
                self.broke(whole.id, met);
                shattered.push(whole);
            } else {
                i += 1;
            }
        }
        for whole in shattered {
            self.shatter(whole);
        }
        #[cfg(test)]
        mark(4);
        // Solve 6-DOF joints velocity phase before integrating positions (`joints.rs`, #166).
        let joint_cfg = crate::joints::SolverConfig::default();
        let mut joint_bodies = std::mem::take(&mut self.joint_bodies_buf);
        joint_bodies.clear();
        if self.joints.active_count() > 0 {
            self.invalidate_joint_world_anchors();
            if self.joints.active_count() > 0 {
                let mut ref_ids: Vec<u32> = Vec::new();
                for j in self.joints.joints() {
                    if j.broken {
                        continue;
                    }
                    if j.body_a != 0 && !ref_ids.contains(&j.body_a) {
                        ref_ids.push(j.body_a);
                    }
                    if j.body_b != 0 && !ref_ids.contains(&j.body_b) {
                        ref_ids.push(j.body_b);
                    }
                }
                for &bid in &ref_ids {
                    if let Some(b) = self.list.iter().find(|b| b.id == bid) {
                        joint_bodies.push(crate::joints::SolverBody::from_local_inertia(
                            b.id,
                            b.pos,
                            b.rot,
                            b.vel,
                            b.spin,
                            b.inv_mass,
                            b.inv_inertia,
                            b.asleep,
                        ));
                    }
                }
                if !joint_bodies.is_empty() {
                    let events = self.joints.solve_velocities(&mut joint_bodies, h, &joint_cfg);
                    let mut woken_ids: Vec<u32> = Vec::new();
                    for sb in &joint_bodies {
                        if let Some(b) = self.list.iter_mut().find(|b| b.id == sb.id) {
                            let woke = b.asleep && !sb.asleep;
                            b.vel = sb.vel;
                            b.spin = sb.spin;
                            if woke {
                                woken_ids.push(b.id);
                            }
                        }
                    }
                    for bid in woken_ids {
                        self.wake_body_id(bid);
                    }
                    if !events.is_empty() {
                        let broken_ids: Vec<u32> = events
                            .iter()
                            .map(|&crate::joints::JointEvent::Broken { id, .. }| id)
                            .collect();
                        self.wake_joint_bodies(&broken_ids);
                    }
                }
            }
        }
        // On they go; what has lain still long enough is cells again.
        let mut i = 0;
        while i < self.list.len() {
            let b = &mut self.list[i];
            if b.asleep {
                i += 1;
                continue;
            }
            // A ghost that was struck does not go anywhere: what the blow would have done to it is told, for whoever
            // moves the body it stands for, and it waits where it was put.
            if b.live.as_ref().is_some_and(|live| live.ghost) {
                let (id, took) = (b.id, b.vel);
                b.lie_as_a_ghost();
                if dot(took, took) > 0.01 {
                    self.record(TOOK, &[id, took[0].to_bits(), took[1].to_bits(), took[2].to_bits()]);
                }
                i += 1;
                continue;
            }
            b.pos = add(b.pos, scale(b.vel, h));
            let w = b.spin;
            let q = b.rot;
            let dq = [
                0.5 * h * (w[0] * q[3] + w[1] * q[2] - w[2] * q[1]),
                0.5 * h * (w[1] * q[3] + w[2] * q[0] - w[0] * q[2]),
                0.5 * h * (w[2] * q[3] + w[0] * q[1] - w[1] * q[0]),
                0.5 * h * (-w[0] * q[0] - w[1] * q[1] - w[2] * q[2]),
            ];
            let q = [q[0] + dq[0], q[1] + dq[1], q[2] + dq[2], q[3] + dq[3]];
            let l = (q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]).sqrt();
            b.rot = if l > 1e-8 && l.is_finite() {
                let inv = 1.0 / l;
                [q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv]
            } else {
                [0.0, 0.0, 0.0, 1.0]
            };
            // What it has counted towards being at rest; `settle` decides what becomes of it (sleep.rs).
            b.tally(h);
            i += 1;
        }
        // Post-integration XPBD position projection & zero-bias velocity relaxation for active joints.
        if !joint_bodies.is_empty() && self.joints.active_count() > 0 {
            for sb in &mut joint_bodies {
                if let Some(b) = self.list.iter().find(|b| b.id == sb.id) {
                    sb.pos = b.pos;
                    sb.rot = b.rot;
                    sb.vel = b.vel;
                    sb.spin = b.spin;
                    sb.asleep = b.asleep;
                    sb.refresh_world_inertia(b.inv_inertia);
                }
            }
            // A plastic weld that gave this step holds where it bent before positions are projected.
            let mut yielded = Vec::new();
            self.joints.evaluate_plastic_yield(&joint_bodies, h, &mut yielded);
            if !yielded.is_empty() {
                let ids: Vec<u32> = yielded.iter().map(|&crate::joints::JointEvent::Broken { id, .. }| id).collect();
                self.wake_joint_bodies(&ids);
            }
            self.joints.solve_positions(&mut joint_bodies, h, &joint_cfg);
            for sb in &joint_bodies {
                if let Some(b) = self.list.iter_mut().find(|b| b.id == sb.id) {
                    b.pos = sb.pos;
                    b.rot = sb.rot;
                    b.vel = sb.vel;
                    b.spin = sb.spin;
                }
            }
        }
        self.joint_bodies_buf = joint_bodies;
        self.settle(rest_budget);
        self.broadphase_stale = true;
        self.stepping = false;
        #[cfg(test)]
        mark(5);
    }

    /// One touch's turn in a round: it stops what is closing along its way, up to the speed it is to leave the two
    /// parting at (`rebound`), and rubs against what slides across it, no more than the push allows. Both are kept
    /// as what has been pushed in all, and it is that which is held within its bounds. Returns the most it changed
    /// the speed the two meet at, cells a second.
    fn push_touch(list: &mut [Body], t: &mut Touch, way: &Way, rub: f32, rebound: f32, hull: bool) -> f32 {
        let (a, b) = (t.a, t.b);
        let (ds, weights, spins_a, spins_b) = way;
        // A push of `by` along the touch's way `k`: on the first body, and back on the second.
        let push = |list: &mut [Body], k: usize, by: f32| {
            list[a].vel = add(list[a].vel, scale(ds[k], by * list[a].inv_mass));
            list[a].spin = add(list[a].spin, scale(spins_a[k], by));
            if b != NONE {
                list[b].vel = sub(list[b].vel, scale(ds[k], by * list[b].inv_mass));
                list[b].spin = sub(list[b].spin, scale(spins_b[k], by));
            }
        };
        let rel = |list: &[Body]| {
            let va = list[a].speed_at(t.ra);
            if b == NONE { va } else { sub(va, list[b].speed_at(t.rb)) }
        };
        let closing = dot(rel(list), t.n);
        let was = t.pushed;
        let now = (was - (closing - rebound) / weights[0]).max(0.0);
        t.pushed = now;
        push(list, 0, now - was);
        if hull {
            for (who, by) in [(a, now - was), (b, was - now)] {
                let given = scale(t.n, by * list[who].inv_mass);
                let live = list[who].live.as_mut().unwrap();
                live.given = add(live.given, given);
            }
        }
        // Rubbing, across the touch: the two ways together are held to what the push allows, a circle. Each way
        // held to it by itself is a square, and what slid cornerwise across it was held half as hard again (#335).
        let sliding = rel(list);
        let most = rub * now;
        let rubbed = t.rubbed;
        let mut next = [rubbed[0] - dot(sliding, ds[1]) / weights[1], rubbed[1] - dot(sliding, ds[2]) / weights[2]];
        let long = (next[0] * next[0] + next[1] * next[1]).sqrt();
        if long > most {
            let k = if long > 0.0 { most / long } else { 0.0 };
            next = [next[0] * k, next[1] * k];
        }
        t.rubbed = next;
        push(list, 1, next[0] - rubbed[0]);
        push(list, 2, next[1] - rubbed[1]);
        ((now - was).abs() * weights[0]).max((next[0] - rubbed[0]).abs() * weights[1]).max((next[1] - rubbed[1]).abs() * weights[2])
    }

    /// A body that has come to rest is cells of the world again, as it lies. One lying nearly square to the world is
    /// put down square, cell for cell, provided snapping does not push it into solid ground or cost a stiff body its
    /// support; one lying askew is cut along the world's cells, which changes how many it is.
    fn rest(&mut self, mut body: Body) {
        // What passes leaves nothing where it stops but a little dust.
        if body.passing {
            self.detach_removed_body(body.id);
            let words = self.origin.placed(&body);
            let at = self.origin.words(body.pos);
            self.record(DUST, &[at[0], at[1], at[2], body.stuff as u32, (body.count as u32).min(6)]);
            self.record(GONE, &words);
            return;
        }
        let (snap_rot, mut square) = squared(body.rot);
        let big = body.broken == 0 && body.count >= BREAKS;
        let big_stiff = big && !mostly_masonry(&body);
        let mut stiff_whole = false;
        if square {
            // Its own low corner lands on a whole cell.
            let corner = sub(body.pos, turn(snap_rot, body.com));
            let snapped = [corner[0].round(), corner[1].round(), corner[2].round()];
            let snap_pos = add(body.pos, sub(snapped, corner));
            let max_rot_shift = (0..8).fold(0.0f32, |m, d| {
                let c = [
                    if d & 1 == 0 { 0.0 } else { body.size[0] as f32 },
                    if d & 2 == 0 { 0.0 } else { body.size[1] as f32 },
                    if d & 4 == 0 { 0.0 } else { body.size[2] as f32 },
                ];
                let r = sub(c, body.com);
                let diff = sub(turn(snap_rot, r), turn(body.rot, r));
                m.max(dot(diff, diff).sqrt())
            });
            if max_rot_shift >= 0.25 {
                let (orig_pos, orig_rot) = (body.pos, body.rot);
                let (snap_lo, snap_hi) = body_cell_bounds(self.origin, &body, snap_pos, snap_rot);
                let (orig_lo, orig_hi) = body_cell_bounds(self.origin, &body, orig_pos, orig_rot);
                (body.pos, body.rot) = (snap_pos, snap_rot);
                let snapped_buried = self.buried_cells(&body, snap_lo, snap_hi);
                if snapped_buried > 0 {
                    (body.pos, body.rot) = (orig_pos, orig_rot);
                    let orig_buried = self.buried_cells(&body, orig_lo, orig_hi);
                    if snapped_buried > orig_buried {
                        square = false;
                    } else {
                        (body.pos, body.rot) = (snap_pos, snap_rot);
                    }
                }
                if square && big_stiff {
                    if self.stiff_stays_whole(&body, snap_lo, snap_hi, false) {
                        stiff_whole = true;
                    } else {
                        (body.pos, body.rot) = (orig_pos, orig_rot);
                        if self.stiff_stays_whole(&body, orig_lo, orig_hi, false) {
                            square = false;
                            stiff_whole = true;
                        } else {
                            (body.pos, body.rot) = (snap_pos, snap_rot);
                        }
                    }
                }
            } else {
                (body.pos, body.rot) = (snap_pos, snap_rot);
            }
        }
        // Transfer any dynamic fire on `body` BEFORE `detach_removed_body` clears its fire state.
        self.keep_burning_at_rest(&body);
        self.detach_removed_body(body.id);
        // The box round it in the world (as cells of the world, from here on).
        let (lo, hi) = body_cell_bounds(self.origin, &body, body.pos, body.rot);
        // Every big piece that has stopped is asked what holds it up, whatever it is made of (`sitting`): a house comes
        // loose in pieces of four storeys, of masonry or of wood, and those were put back whole, upright or leaning,
        // with nothing under most of them (#420). What it is made of decides only whether it is one stiff thing.
        let stays = if big && !stiff_whole {
            let (stays, spill) = self.sitting(&body, lo, hi, big_stiff, !square);
            // What of it does not sit and could not be a body again is rubble, laid over the next calls (`lay_spilt`).
            self.spilt.extend(spill);
            stays
        } else {
            None
        };
        let across = (hi[0] - lo[0]) as usize;
        let deep = (hi[2] - lo[2]) as usize;
        if !square && pours(body.stuff) {
            self.pour(&body, lo, hi, stays.as_deref());
            self.fire_laid(None);
            let words = self.origin.placed(&body);
            self.record(GONE, &words);
            return;
        }
        let mut runs: Vec<Run> = Vec::new();
        for y in lo[1]..hi[1] {
            for z in lo[2]..hi[2] {
                let mut open: Option<Run> = None;
                for x in lo[0]..hi[0] {
                    let (cell, _) = body.cell_at(self.origin.middle([x, y, z]));
                    let here = match &stays {
                        Some(stays) => stays[(x - lo[0]) as usize + across * ((z - lo[2]) as usize + deep * (y - lo[1]) as usize)],
                        None => true,
                    };
                    let kind = if here && body.solid(cell) && !self.ground.solid(x, y, z) { body.cells[body.at(cell[0] as usize, cell[1] as usize, cell[2] as usize)] } else { 0 };
                    match &mut open {
                        Some(r) if r.kind == kind && kind != 0 => r.x1 = x + 1,
                        _ => {
                            if let Some(r) = open.take() {
                                runs.push(r);
                            }
                            if kind != 0 {
                                open = Some(Run { x0: x, x1: x + 1, y, z, kind });
                            }
                        }
                    }
                }
                if let Some(r) = open {
                    runs.push(r);
                }
            }
        }
        // What goes up when hit, thrown and come to rest, goes up where it lies: a drum blown across the street by the
        // one beside it was otherwise a drum lying in the street, and the row of them stopped there.
        // Only what a blast threw: a drum that rolls over when it is set down does not.
        let lit: Vec<[i32; 3]> = runs.iter().filter(|r| body.thrown && charged(r.kind)).take(1).map(|r| [r.x0, r.y, r.z]).collect();
        self.fire_laid(Some(&runs));
        self.change(runs);
        self.go_up(&lit);
        // Where it lies is told once more, so that it is drawn there until the cells are in the picture.
        let words = self.origin.placed(&body);
        self.record(GONE, &words);
    }
}

/// Whether a body mostly of this, stopped askew, lies as rubble: masonry and glass do. Steel and wood keep their shape
/// and are cut along the world's cells as they lie.
fn pours(material: u8) -> bool {
    brittle(material) || material == GLASS
}

/// How many cells waiting in `spilt` are laid as rubble in a 60 Hz slice: about 2 ms of `heap`.
const HEAPS: usize = 2048;
/// How far a cell of rubble comes down a heap's side before it stays where it is, in cells sideways.
const SLIDES: usize = 24;
/// How far up a queued rubble cell climbs to emerge from a newer solid build before searching outward sideways.
const HEAP_CLIMB: i32 = 64;
/// The furthest a cell of rubble falls to what is under it.
const FALLS: i32 = 3000;

impl Bodies {
    /// A body of masonry that has stopped askew cannot lie as cells of the world, which are square to it: cut along
    /// them it was a slab of stairs with holes in it. It is rubble. Each of its cells, the lowest first, comes down
    /// its own column onto what is under it, and where the heap beside it is two cells or more lower, on down that
    /// side: so what lies there is a heap with nothing under it empty and sides no steeper than one in one. Most
    /// of it is the grey of its dust; a bit here and there keeps the colour it had. `stays` is `sitting`'s answer, if asked.
    fn pour(&mut self, body: &Body, lo: [i32; 3], hi: [i32; 3], stays: Option<&[bool]>) {
        let (across, deep) = ((hi[0] - lo[0]) as usize, (hi[2] - lo[2]) as usize);
        let mut loose: Vec<([i32; 3], Kind)> = Vec::new();
        for y in lo[1]..hi[1] {
            for z in lo[2]..hi[2] {
                for x in lo[0]..hi[0] {
                    let (cell, _) = body.cell_at(self.origin.middle([x, y, z]));
                    let here = stays.is_none_or(|stays| stays[(x - lo[0]) as usize + across * ((z - lo[2]) as usize + deep * (y - lo[1]) as usize)]);
                    if here && body.solid(cell) {
                        loose.push(([x, y, z], body.cells[body.at(cell[0] as usize, cell[1] as usize, cell[2] as usize)]));
                    }
                }
            }
        }
        self.heap(&loose);
    }

    /// Lays up to `most` of the cells waiting in `spilt` as rubble, the lowest first: each comes down its own column
    /// as `heap` has it. A stopped house can spill 45,000 cells with the list full, and `heap` takes about a
    /// millisecond for 1,200, so they are laid `HEAPS` to a 60 Hz slice and not in the call that spilt them. Until
    /// then they are nowhere, for a few calls, and `busy` counts the pending queue as one active job.
    fn lay_spilt(&mut self, most: usize) {
        if most == 0 || self.spilt.is_empty() {
            return;
        }
        let take = most.min(self.spilt.len());
        if take < self.spilt.len() {
            self.spilt.select_nth_unstable_by_key(take - 1, |c| c.0[1]);
        }
        let mut now: Vec<([i32; 3], Kind)> = self.spilt.drain(..take).collect();
        if self.spilt.is_empty() && self.spilt.capacity() > 4096 {
            self.spilt.shrink_to(1024);
        }
        now.sort_unstable_by_key(|c| c.0[1]);
        self.heap(&now);
    }

    /// Loose cells, the lowest first, each where it was when it came loose, come down as rubble: see `pour`.
    /// Uses a compact 2D `(x, z)` column-bucket grid instead of a giant 3D `FxHashMap`, skips empty `Sector::Air`
    /// sectors 64 cells at a time during vertical drops, deflects clear of active bodies in `self.list` so parked
    /// cars and loose bodies are never encased, and climbs up to `HEAP_CLIMB` cells or searches outward horizontally
    /// when a newer build covers queued cells.
    fn heap(&mut self, loose: &[([i32; 3], Kind)]) {
        if loose.is_empty() {
            // Nothing laid: none of the fire waiting to be laid with it is lit (#332; `rest` lays what is left of it).
            self.carry_settled_fire(&[]);
            return;
        }
        let (mut min_x, mut max_x, mut max_y, mut min_z, mut max_z) = (i32::MAX, i32::MIN, i32::MIN, i32::MAX, i32::MIN);
        for &(at, _) in loose {
            min_x = min_x.min(at[0]);
            max_x = max_x.max(at[0]);
            max_y = max_y.max(at[1]);
            min_z = min_z.min(at[2]);
            max_z = max_z.max(at[2]);
        }
        let (raw_min_x, raw_max_x, raw_min_z, raw_max_z) = (min_x, max_x, min_z, max_z);
        let pad = SLIDES as i32 + 2;
        // Active non-ghostly bodies whose horizontal footprint overlaps this rubble spill: rubble deflects off cars,
        // people, persistent/sleeping props, and stationary unbroken loose crates instead of pouring through and
        // encasing them (#420 r2). Mid-fall debris fragments and collapsing big building slabs (`count >= BREAKS`
        // awake loose pieces) are skipped so rubble during a collapse never drops cells against sibling falling walls.
        let mut body_boxes: Vec<([i32; 3], [i32; 3], usize)> = Vec::new();
        let origin = self.origin;
        let (rx0, rx1, rz0, rz1, ry_max) = (
            (raw_min_x - pad) as f64,
            (raw_max_x + pad) as f64,
            (raw_min_z - pad) as f64,
            (raw_max_z + pad) as f64,
            (max_y + HEAP_CLIMB) as f64,
        );
        for (idx, b) in self.list.iter().enumerate() {
            if b.ghostly() || b.passing {
                continue;
            }
            let protect = b.live.is_some()
                || b.persist_sleep
                || b.asleep
                || (b.broken == 0 && !b.lump && b.count < BREAKS && dot(b.vel, b.vel) < 25.0);
            if !protect {
                continue;
            }
            let pw = origin.world(b.pos);
            let r = b.radius as f64 + 1.0;
            if pw[0] + r < rx0 || pw[0] - r > rx1 || pw[2] + r < rz0 || pw[2] - r > rz1 || pw[1] - r > ry_max {
                continue;
            }
            let a = b.aabb();
            let mut b_lo = origin.out(a.min.map(|v| v.floor() as i32));
            let b_hi = origin.out(a.max.map(|v| v.ceil() as i32));
            if let Some(live) = &b.live {
                if let Some(fy) = live.foot_rays(b).iter().map(|&(from, way, reach)| (from[1] + way[1] * reach).floor() as i32).min() {
                    b_lo[1] = b_lo[1].min(fy);
                }
            }
            if b_lo[1] <= max_y + HEAP_CLIMB
                && b_hi[0] >= raw_min_x - pad
                && b_lo[0] <= raw_max_x + pad
                && b_hi[2] >= raw_min_z - pad
                && b_lo[2] <= raw_max_z + pad
            {
                // Expand the fast grid only for bodies directly beneath the spill footprint (so deflection off a
                // parked car stays inside `cols`, while distant debris lumps never bloat a small `pour()`).
                if b_hi[0] >= raw_min_x && b_lo[0] <= raw_max_x && b_hi[2] >= raw_min_z && b_lo[2] <= raw_max_z {
                    min_x = min_x.min(b_lo[0] - 2);
                    max_x = max_x.max(b_hi[0] + 2);
                    min_z = min_z.min(b_lo[2] - 2);
                    max_z = max_z.max(b_hi[2] + 2);
                }
                body_boxes.push((b_lo, b_hi, idx));
            }
        }
        let (gx0, gz0) = (min_x - pad, min_z - pad);
        let gw = (max_x - min_x + 2 * pad + 1) as usize;
        let gd = (max_z - min_z + 2 * pad + 1) as usize;
        let use_grid = gw.saturating_mul(gd) <= 262_144;
        let mut hit_bodies = vec![false; body_boxes.len()];
        let mut cells: Vec<([i32; 3], Kind)> = Vec::with_capacity(loose.len());
        // (where each landed, if a fire waits to be lit where one was: `carry_settled_fire`, #334)
        let (carry, mut landed) = (!self.fire.laying.is_empty(), Vec::new());
        const DIRS8: [(i32, i32); 8] = [(1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (-1, 1), (1, -1), (-1, -1)];
        const ESCAPE_RADII_BASE: [i32; 11] = [1, 2, 3, 4, 6, 8, 10, 12, 16, 20, 24];
        const ESCAPE_RADII_HIGH: [i32; 6] = [4, 8, 12, 16, 20, 24];
        const MAX_FAILED_ESCAPE_PROBES: usize = 24_576;
        const MAX_TOTAL_ESCAPE_PROBES: usize = 98_304;
        let side_candidates = |b_lo: [i32; 3], b_hi: [i32; 3], c: [i32; 3], h: u32| -> [[i32; 3]; 4] {
            let mut opts = [
                ((c[0] - (b_lo[0] - 1)).max(0), (h + 0) & 3, [b_lo[0] - 1, c[1], c[2]]),
                ((b_hi[0] - c[0]).max(0), (h + 1) & 3, [b_hi[0], c[1], c[2]]),
                ((c[2] - (b_lo[2] - 1)).max(0), (h + 2) & 3, [c[0], c[1], b_lo[2] - 1]),
                ((b_hi[2] - c[2]).max(0), (h + 3) & 3, [c[0], c[1], b_hi[2]]),
            ];
            opts.sort_unstable_by_key(|&(dist, tie, _)| (dist, tie));
            [opts[0].2, opts[1].2, opts[2].2, opts[3].2]
        };
        if use_grid {
            let mut cols: Vec<Vec<(i32, Kind)>> = vec![Vec::new(); gw * gd];
            let mut col_body: Vec<u16> = if body_boxes.is_empty() { Vec::new() } else { vec![0u16; gw * gd] };
            let mut multi_col: Map<usize, Vec<u16>> = Map::default();
            let (gx1, gz1) = (gx0 + gw as i32, gz0 + gd as i32);
            if !body_boxes.is_empty() {
                for (k, &(b_lo, b_hi, _)) in body_boxes.iter().enumerate() {
                    let x0 = b_lo[0].max(gx0);
                    let x1 = b_hi[0].min(gx1);
                    let z0 = b_lo[2].max(gz0);
                    let z1 = b_hi[2].min(gz1);
                    let tag = (k + 1).min(u16::MAX as usize) as u16;
                    for z in z0..z1 {
                        let row = gw * (z - gz0) as usize;
                        for x in x0..x1 {
                            let ci = (x - gx0) as usize + row;
                            let cur = col_body[ci];
                            if cur == 0 {
                                col_body[ci] = tag;
                            } else if cur != u16::MAX {
                                col_body[ci] = u16::MAX;
                                multi_col.insert(ci, vec![cur - 1, k as u16]);
                            } else if let Some(v) = multi_col.get_mut(&ci) {
                                v.push(k as u16);
                            }
                        }
                    }
                }
            }
            let in_grid = |x: i32, z: i32| x >= gx0 && x < gx1 && z >= gz0 && z < gz1;
            let ground = &mut self.ground;
            let col_has = |cols: &[Vec<(i32, Kind)>], x: i32, y: i32, z: i32| -> bool {
                if !in_grid(x, z) {
                    return true;
                }
                let ci = (x - gx0) as usize + gw * (z - gz0) as usize;
                cols[ci].iter().any(|&(py, _)| py == y)
            };
            let body_at = |c: [i32; 3]| -> Option<usize> {
                if col_body.is_empty() || !in_grid(c[0], c[2]) {
                    return None;
                }
                let ci = (c[0] - gx0) as usize + gw * (c[2] - gz0) as usize;
                let tag = col_body[ci];
                if tag == 0 {
                    None
                } else if tag != u16::MAX {
                    let k = tag as usize - 1;
                    let (lo, hi, _) = body_boxes[k];
                    (c[1] >= lo[1] && c[1] < hi[1]).then_some(k)
                } else {
                    multi_col.get(&ci).and_then(|v| {
                        v.iter().map(|&k| k as usize).find(|&k| {
                            let (lo, hi, _) = body_boxes[k];
                            c[1] >= lo[1] && c[1] < hi[1]
                        })
                    })
                }
            };
            let body_top_below = |x: i32, y: i32, z: i32| -> Option<i32> {
                if col_body.is_empty() || !in_grid(x, z) {
                    return None;
                }
                let ci = (x - gx0) as usize + gw * (z - gz0) as usize;
                let tag = col_body[ci];
                if tag == 0 {
                    None
                } else if tag != u16::MAX {
                    let hi_y = body_boxes[tag as usize - 1].1[1];
                    (hi_y <= y).then_some(hi_y)
                } else {
                    multi_col.get(&ci).and_then(|v| {
                        v.iter()
                            .map(|&k| body_boxes[k as usize].1[1])
                            .filter(|&hi_y| hi_y <= y)
                            .max()
                    })
                }
            };
            let full = |cols: &[Vec<(i32, Kind)>], ground: &mut Ground, c: [i32; 3]| -> bool {
                col_has(cols, c[0], c[1], c[2]) || ground.solid(c[0], c[1], c[2]) || body_at(c).is_some()
            };
            let mut buried_col: Vec<i32> = Vec::new();
            let (mut total_escape_probes, mut failed_escape_probes) = (0usize, 0usize);
            for &(at, kind) in loose {
                let ci_at = (at[0] - gx0) as usize + gw * (at[2] - gz0) as usize;
                if !buried_col.is_empty() && at[1] <= buried_col[ci_at] {
                    continue;
                }
                let mut c = at;
                let climb_max = at[1] + HEAP_CLIMB;
                let mut climbed_free = !full(&cols, ground, c);
                if !climbed_free {
                    for _ in 0..4 {
                        c[1] += 1;
                        if !full(&cols, ground, c) {
                            climbed_free = true;
                            break;
                        }
                    }
                    while !climbed_free && c[1] < climb_max {
                        let prev = c[1];
                        c[1] = (c[1] + 4).min(climb_max);
                        if !full(&cols, ground, c) {
                            while c[1] > prev + 1 && !full(&cols, ground, [c[0], c[1] - 1, c[2]]) {
                                c[1] -= 1;
                            }
                            climbed_free = true;
                        }
                    }
                }
                if !climbed_free {
                    if failed_escape_probes >= MAX_FAILED_ESCAPE_PROBES || total_escape_probes >= MAX_TOTAL_ESCAPE_PROBES {
                        continue;
                    }
                    // Column blocked past HEAP_CLIMB (e.g. tall build placed over queued rubble): search outward sideways.
                    let h = hash3(at[0], at[1], at[2], 53) as usize;
                    let mut escaped = false;
                    let mut cell_probes = 0usize;
                    'escape: for &(base_y, radii) in &[
                        (at[1], &ESCAPE_RADII_BASE[..]),
                        (at[1] + 12, &ESCAPE_RADII_HIGH[..]),
                        (at[1] + 24, &ESCAPE_RADII_HIGH[..]),
                    ] {
                        for &r in radii {
                            for d in 0..8 {
                                let (dx, dz) = DIRS8[(h + d) & 7];
                                let cand = [at[0] + dx * r, base_y, at[2] + dz * r];
                                if in_grid(cand[0], cand[2]) {
                                    cell_probes += 1;
                                    if !full(&cols, ground, cand) {
                                        c = cand;
                                        escaped = true;
                                        break 'escape;
                                    }
                                }
                            }
                        }
                    }
                    total_escape_probes += cell_probes;
                    if !escaped {
                        failed_escape_probes += cell_probes;
                        if buried_col.is_empty() {
                            buried_col.resize(gw * gd, i32::MIN);
                        }
                        buried_col[ci_at] = buried_col[ci_at].max(at[1] + 24);
                        continue;
                    }
                }
                let floor = c[1] - FALLS;
                let mut slide = 0usize;
                let mut deflections = 0u8;
                loop {
                    let ci = (c[0] - gx0) as usize + gw * (c[2] - gz0) as usize;
                    let col_max_below = cols[ci].iter().map(|&(py, _)| py).filter(|&py| py < c[1]).max();
                    let mut stop_y = col_max_below.map_or(floor, |py| (py + 1).max(floor));
                    if let Some(by) = body_top_below(c[0], c[1], c[2]) {
                        stop_y = stop_y.max(by);
                    }
                    c[1] = ground.skip_air_down(c[0], c[1], c[2], stop_y);
                    while c[1] > floor && !full(&cols, ground, [c[0], c[1] - 1, c[2]]) {
                        c[1] -= 1;
                    }
                    if let Some(bi) = body_at([c[0], c[1] - 1, c[2]]) {
                        hit_bodies[bi] = true;
                        if deflections < 3 {
                            deflections += 1;
                            let (b_lo, b_hi, _) = body_boxes[bi];
                            let h = hash3(c[0], c[1], c[2], 61);
                            let mut moved = false;
                            for mut cand in side_candidates(b_lo, b_hi, c, h) {
                                if !in_grid(cand[0], cand[2]) {
                                    continue;
                                }
                                let mut lift = 0;
                                while full(&cols, ground, cand) && lift < 6 {
                                    cand[1] += 1;
                                    lift += 1;
                                }
                                if !full(&cols, ground, cand) {
                                    c = cand;
                                    moved = true;
                                    break;
                                }
                            }
                            if moved {
                                continue;
                            }
                        }
                        break;
                    }
                    if slide == SLIDES {
                        break;
                    }
                    let h = hash3(c[0], c[1], c[2], 77);
                    let lazy = h >> 8 & 3 == 0;
                    let mut slid = false;
                    for d in 0..4 {
                        let (dx, dz) = [(1, 0), (-1, 0), (0, 1), (0, -1)][((h + d) % 4) as usize];
                        let s = [c[0] + dx, c[1], c[2] + dz];
                        if in_grid(s[0], s[2])
                            && !full(&cols, ground, s)
                            && !full(&cols, ground, [s[0], s[1] - 1, s[2]])
                            && (lazy || !full(&cols, ground, [s[0], s[1] - 2, s[2]]))
                        {
                            c = [s[0], s[1] - 1, s[2]];
                            slid = true;
                            break;
                        }
                    }
                    if !slid {
                        break;
                    }
                    slide += 1;
                }
                // Never commit rubble inside a solid/body cell, on top of a protected body, or floating in empty air.
                let below = [c[0], c[1] - 1, c[2]];
                if full(&cols, ground, c) || body_at(below).is_some() || !full(&cols, ground, below) {
                    continue;
                }
                let d = hash3(c[0] >> 2, c[1] >> 1, c[2] >> 1, 91);
                let out_kind = crate::kinds::RUBBLE
                    | if d % 100 < 72 {
                        crate::kinds::kind(material(kind), crate::kinds::grey(4 + (d >> 8) as u8 % 3))
                    } else {
                        kind
                    };
                let ci = (c[0] - gx0) as usize + gw * (c[2] - gz0) as usize;
                cols[ci].push((c[1], out_kind));
                cells.push((c, out_kind));
                if carry { landed.push((at, c)); }
            }
        } else {
            let mut put: Map<[i32; 3], Kind> = Map::default();
            let ground = &mut self.ground;
            let body_at = |c: [i32; 3]| -> Option<usize> {
                body_boxes.iter().position(|&(lo, hi, _)| {
                    c[0] >= lo[0] && c[0] < hi[0] && c[1] >= lo[1] && c[1] < hi[1] && c[2] >= lo[2] && c[2] < hi[2]
                })
            };
            let mut full = |put: &Map<[i32; 3], Kind>, c: [i32; 3]| {
                put.contains_key(&c) || ground.solid(c[0], c[1], c[2]) || body_at(c).is_some()
            };
            let mut buried_col: Map<[i32; 2], i32> = Map::default();
            let (mut total_escape_probes, mut failed_escape_probes) = (0usize, 0usize);
            for &(at, kind) in loose {
                if buried_col.get(&[at[0], at[2]]).is_some_and(|&top| at[1] <= top) {
                    continue;
                }
                let mut c = at;
                let climb_max = at[1] + HEAP_CLIMB;
                let mut climbed_free = !full(&put, c);
                if !climbed_free {
                    for _ in 0..4 {
                        c[1] += 1;
                        if !full(&put, c) {
                            climbed_free = true;
                            break;
                        }
                    }
                    while !climbed_free && c[1] < climb_max {
                        let prev = c[1];
                        c[1] = (c[1] + 4).min(climb_max);
                        if !full(&put, c) {
                            while c[1] > prev + 1 && !full(&put, [c[0], c[1] - 1, c[2]]) {
                                c[1] -= 1;
                            }
                            climbed_free = true;
                        }
                    }
                }
                if !climbed_free {
                    if failed_escape_probes >= MAX_FAILED_ESCAPE_PROBES || total_escape_probes >= MAX_TOTAL_ESCAPE_PROBES {
                        continue;
                    }
                    let h = hash3(at[0], at[1], at[2], 53) as usize;
                    let mut escaped = false;
                    let mut cell_probes = 0usize;
                    'escape_map: for &(base_y, radii) in &[
                        (at[1], &ESCAPE_RADII_BASE[..]),
                        (at[1] + 12, &ESCAPE_RADII_HIGH[..]),
                        (at[1] + 24, &ESCAPE_RADII_HIGH[..]),
                    ] {
                        for &r in radii {
                            for d in 0..8 {
                                let (dx, dz) = DIRS8[(h + d) & 7];
                                let cand = [at[0] + dx * r, base_y, at[2] + dz * r];
                                cell_probes += 1;
                                if !full(&put, cand) {
                                    c = cand;
                                    escaped = true;
                                    break 'escape_map;
                                }
                            }
                        }
                    }
                    total_escape_probes += cell_probes;
                    if !escaped {
                        failed_escape_probes += cell_probes;
                        buried_col
                            .entry([at[0], at[2]])
                            .and_modify(|top| *top = (*top).max(at[1] + 24))
                            .or_insert(at[1] + 24);
                        continue;
                    }
                }
                let floor = c[1] - FALLS;
                let mut slide = 0usize;
                let mut deflections = 0u8;
                loop {
                    while c[1] > floor && !full(&put, [c[0], c[1] - 1, c[2]]) {
                        c[1] -= 1;
                    }
                    if let Some(bi) = body_at([c[0], c[1] - 1, c[2]]) {
                        hit_bodies[bi] = true;
                        if deflections < 6 {
                            deflections += 1;
                            let (b_lo, b_hi, _) = body_boxes[bi];
                            let h = hash3(c[0], c[1], c[2], 61);
                            let mut moved = false;
                            for mut cand in side_candidates(b_lo, b_hi, c, h) {
                                let mut lift = 0;
                                while full(&put, cand) && lift < 12 {
                                    cand[1] += 1;
                                    lift += 1;
                                }
                                if !full(&put, cand) {
                                    c = cand;
                                    moved = true;
                                    break;
                                }
                            }
                            if moved {
                                continue;
                            }
                        }
                        break;
                    }
                    if slide == SLIDES {
                        break;
                    }
                    let h = hash3(c[0], c[1], c[2], 77);
                    let lazy = h >> 8 & 3 == 0;
                    let mut slid = false;
                    for d in 0..4 {
                        let (dx, dz) = [(1, 0), (-1, 0), (0, 1), (0, -1)][((h + d) % 4) as usize];
                        let s = [c[0] + dx, c[1], c[2] + dz];
                        if !full(&put, s) && !full(&put, [s[0], s[1] - 1, s[2]]) && (lazy || !full(&put, [s[0], s[1] - 2, s[2]])) {
                            c = [s[0], s[1] - 1, s[2]];
                            slid = true;
                            break;
                        }
                    }
                    if !slid {
                        break;
                    }
                    slide += 1;
                }
                let below = [c[0], c[1] - 1, c[2]];
                if full(&put, c) || body_at(below).is_some() || !full(&put, below) {
                    continue;
                }
                let d = hash3(c[0] >> 2, c[1] >> 1, c[2] >> 1, 91);
                if carry { landed.push((at, c)); }
                put.insert(c, crate::kinds::RUBBLE | if d % 100 < 72 { crate::kinds::kind(material(kind), crate::kinds::grey(4 + (d >> 8) as u8 % 3)) } else { kind });
            }
            cells.extend(put);
        }
        for (bi, &hit) in hit_bodies.iter().enumerate() {
            if hit {
                let idx = body_boxes[bi].2;
                if self.list.get(idx).is_some_and(|b| b.asleep || b.island_id != 0) {
                    self.wake_body_and_island(idx);
                }
            }
        }
        self.carry_settled_fire(&landed);
        cells.sort_unstable_by_key(|&(c, _)| (c[1], c[2], c[0]));
        let mut runs: Vec<Run> = Vec::new();
        for (c, kind) in cells {
            match runs.last_mut() {
                Some(r) if r.y == c[1] && r.z == c[2] && r.x1 == c[0] && r.kind == kind => r.x1 += 1,
                _ => runs.push(Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind }),
            }
        }
        self.change(runs);
    }
}

/// A piece this big that a wide box let go is taken apart as it comes loose, unless it is a tall thin thing.
const APART: usize = 24_000;
/// How far apart the middles of its parts are, in cells: a room's width, so walls and floors come down as panels.
const PART: i32 = 48;

/// Cached 3x3x3 neighborhood of Voronoi fracture centers so `parts()` and `sitting()` avoid recomputing
/// 81 `hash3` calls on every single voxel (~40x faster, bit-exact with `nearest_middle`).
struct VoronoiGrid {
    apart: i32,
    cached_g: [i32; 3],
    valid: bool,
    centers: [([i32; 3], [i32; 3]); 27],
}

impl VoronoiGrid {
    fn new(apart: i32) -> Self {
        VoronoiGrid { apart, cached_g: [0; 3], valid: false, centers: [([0; 3], [0; 3]); 27] }
    }

    #[inline]
    fn nearest(&mut self, c: [i32; 3]) -> [i32; 3] {
        let apart = self.apart;
        let g = [c[0].div_euclid(apart), c[1].div_euclid(apart), c[2].div_euclid(apart)];
        if !self.valid || g != self.cached_g {
            self.cached_g = g;
            self.valid = true;
            let mut k = 0usize;
            for dz in -1..=1 {
                for dy in -1..=1 {
                    for dx in -1..=1 {
                        let b = [g[0] + dx, g[1] + dy, g[2] + dz];
                        let m = [
                            b[0] * apart + (hash3(b[0], b[1], b[2], 31) % apart as u32) as i32,
                            b[1] * apart + (hash3(b[0], b[1], b[2], 32) % apart as u32) as i32,
                            b[2] * apart + (hash3(b[0], b[1], b[2], 33) % apart as u32) as i32,
                        ];
                        self.centers[k] = (b, m);
                        k += 1;
                    }
                }
            }
        }
        let (mut best, mut near) = ([0; 3], i32::MAX);
        for &(b, m) in &self.centers {
            let dx = c[0] - m[0];
            let dy = c[1] - m[1];
            let dz = c[2] - m[2];
            let far = dx * dx + dy * dy + dz * dz;
            if far < near {
                best = b;
                near = far;
            }
        }
        best
    }
}

/// Which building a column is in (`bay::building_at`), or `None` outside every building or off the Bay. A test may
/// lay out buildings of its own (`TEST_BUILDINGS`): the town's are not told apart.
fn building_of(x: i32, z: i32) -> Option<u64> {
    #[cfg(test)]
    if let Some(id) = TEST_BUILDINGS.with_borrow(|b| b.iter().find(|(r, _)| x >= r[0] && x < r[2] && z >= r[1] && z < r[3]).map(|r| r.1)) {
        return Some(id);
    }
    if crate::bay::on() { crate::bay::building_at(x, z) } else { None }
}
#[cfg(test)]
thread_local! { static TEST_BUILDINGS: std::cell::RefCell<Vec<([i32; 4], u64)>> = const { std::cell::RefCell::new(Vec::new()) }; }

/// Whether a Cleave's flood may go from what is in building `a` to what is in `b` (`building_of`): not across the
/// wall of one building into the next. Taking up the first building met, if it has none yet.
#[inline]
fn same_building(whose: &mut Option<u64>, b: Option<u64>) -> bool {
    match (*whose, b) {
        (Some(w), Some(b)) => w == b,
        (None, Some(b)) => {
            *whose = Some(b);
            true
        }
        _ => true,
    }
}

/// Whether a cell is the ground for a Cleave: earth, rock and paving (support.rs `is_ground`), or the concrete of a kerb
/// or a pavement at the ground's own height. A cut follows what it was drawn across through anything else.
fn groundish(c: [i32; 3], kind: Kind) -> bool {
    support::is_ground(kind) || material(kind) == CONCRETE && c[1] <= city::ground(c[0], c[2]) + 3
}

/// A piece that came loose, as the parts that fall: itself, or, if it is big and not a tall thin thing (which goes
/// over whole), its cells shared out among middles scattered one to a box of `PART` cells.
/// Takes for air every built block of `blocks` that straddles a Cleave's kerf (`CleavePlane::straddles`), so that what
/// is loose is asked as if the cut were a block wide: a block that straddles it is built, and what stood over the cut
/// would stand on it (#254). Returns what it took, to be given back (`unsever`): each block, its kind and its count, and
/// the sheet.
fn sever(blocks: &mut support::Blocks, planes: &[CleavePlane]) -> Vec<(usize, Kind, u8, usize)> {
    let mut cut = Vec::new();
    let (r, by) = (&mut blocks.region, blocks.by as i32);
    let [nx, ny, nz] = r.size;
    let reach = by as f32 * 0.87;
    // Only the sheets that pass through the box.
    let mid = [0, 1, 2].map(|a| r.low[a] as f32 + (r.size[a] as i32 * by) as f32 * 0.5);
    let half = [0, 1, 2].map(|a| (r.size[a] as i32 * by) as f32 * 0.5);
    let near: Vec<usize> = (0..planes.len())
        .filter(|&k| {
            let p = &planes[k];
            let spread = half[0] * p.up[0].abs() + half[1] * p.up[1].abs() + half[2] * p.up[2].abs();
            p.side(mid).abs() <= spread + KERF && p.in_cut(mid, (dot(half, half)).sqrt() + reach)
        })
        .collect();
    if near.is_empty() {
        return cut;
    }
    for y in 0..ny {
        for z in 0..nz {
            for x in 0..nx {
                let i = x + nx * (z + nz * y);
                let k = r.cells[i];
                if k == 0 || blocks.count[i] == 0 || support::is_ground(k) {
                    continue;
                }
                let m = [r.low[0] + x as i32 * by, r.low[1] + y as i32 * by, r.low[2] + z as i32 * by].map(|v| v as f32 + by as f32 * 0.5);
                if let Some(&p) = near.iter().find(|&&p| planes[p].straddles(m, by as f32)) {
                    cut.push((i, k, blocks.count[i], p));
                    r.cells[i] = 0;
                    blocks.count[i] = 0;
                }
            }
        }
    }
    cut
}

/// Gives back what `sever` took. A block given back under a block that came loose (by layers, for a sheet that lies
/// flatter than steep) is loose too, but only over the sheet: says, for each such block, the lowest whole cell over its
/// kerf, under which it is not to be cleared. Under a steeper sheet the block stays.
fn unsever(blocks: &mut support::Blocks, cut: &[(usize, Kind, u8, usize)], loose: &mut [bool], planes: &[CleavePlane]) -> Map<usize, i32> {
    let mut clip: Map<usize, i32> = Map::default();
    for &(i, k, n, _) in cut {
        blocks.region.cells[i] = k;
        blocks.count[i] = n;
    }
    let [nx, ny, nz] = blocks.region.size;
    let (layer, by) = (nx * nz, blocks.by as i32);
    // The highest first, so that a block under another given back hears of it.
    let mut order: Vec<&(usize, Kind, u8, usize)> = cut.iter().collect();
    order.sort_unstable_by_key(|c| std::cmp::Reverse(c.0));
    for &&(i, _, _, p) in &order {
        let p = &planes[p];
        if p.up[1] < 0.5 || i / layer + 1 >= ny {
            continue;
        }
        let j = i + layer;
        if !loose[j] || blocks.count[j] == 0 || support::is_ground(blocks.region.cells[j]) {
            continue;
        }
        loose[i] = true;
        let (x, z) = ((i % nx) as i32, (i / nx % nz) as i32);
        let (x0, z0) = (blocks.region.low[0] + x * by, blocks.region.low[2] + z * by);
        let mut top = f32::MIN;
        for (cx, cz) in [(x0, z0), (x0 + by, z0), (x0, z0 + by), (x0 + by, z0 + by)] {
            let h = p.eye[1] - (p.up[0] * (cx as f32 - p.eye[0]) + p.up[2] * (cz as f32 - p.eye[2])) / p.up[1];
            top = top.max(h);
        }
        clip.insert(i, (top + KERF).ceil() as i32);
    }
    clip
}

fn parts(piece: support::Loose) -> Vec<support::Loose> {
    let size = [0, 1, 2].map(|a| piece.high[a] - piece.low[a]);
    if piece.cells < APART || size[1] >= 2 * size[0].max(size[2]) {
        return vec![piece];
    }
    let mut vor = VoronoiGrid::new(PART);
    let mut shares: Map<[i32; 3], support::Loose> = Map::default();
    let mut put = |x0: i32, x1: i32, r: &Run, to: [i32; 3]| {
        let part = shares.entry(to).or_insert_with(|| support::Loose { runs: Vec::new(), cells: 0, low: [i32::MAX; 3], high: [i32::MIN; 3] });
        part.runs.push(Run { x0, x1, ..*r });
        part.cells += (x1 - x0) as usize;
        part.low = [part.low[0].min(x0), part.low[1].min(r.y), part.low[2].min(r.z)];
        part.high = [part.high[0].max(x1), part.high[1].max(r.y + 1), part.high[2].max(r.z + 1)];
    };
    for r in &piece.runs {
        let (mut from, mut of) = (r.x0, vor.nearest([r.x0, r.y, r.z]));
        for x in r.x0 + 1..r.x1 {
            let to = vor.nearest([x, r.y, r.z]);
            if to != of {
                put(from, x, r, of);
                (from, of) = (x, to);
            }
        }
        put(from, r.x1, r, of);
    }
    let mut keys: Vec<[i32; 3]> = shares.keys().copied().collect();
    keys.sort_unstable();
    keys.into_iter().map(|k| shares.remove(&k).unwrap()).collect()
}

/// A body this big, of stuff that breaks, is looked at for what sits when it stops.
const BREAKS: usize = 600;
/// How far apart the middles of its chunks are, in cells.
const CHUNK: i32 = 24;

/// Whether a big body mostly of this breaks up where it is not held up: masonry does, steel and wood hold together.
/// What a body is made of, from how many of its cells are of each material: the commonest, the higher material on a
/// tie. The one rule for every body, born whole (`Body::new`) or left after a carve (`carve::carve_body`), so a body
/// does not change what it is made of because a few of its cells were cut away (#334).
pub(crate) fn made_of(counts: &[u32; 16]) -> u8 {
    (0..16).max_by_key(|&m| counts[m]).unwrap_or(0) as u8
}

fn brittle(material: u8) -> bool {
    matches!(material, BRICK | PLASTER | CONCRETE | ROOFING | ROCK | ASPHALT)
}

/// Whether half or more of a body's cells are masonry (`brittle`), all its kinds of masonry counted together: what
/// `rest` goes by for whether a big body that has stopped is one stiff thing (`sitting`). Masonry is not: what of it
/// has nothing under it comes down in chunks. Wood and steel are. What a body is made of (`Body::stuff`, `made_of`)
/// is its commonest single stuff, which is what it breaks as when knocked and is not changed by this: of a wall of
/// brick, plaster and roofing on a wood frame that is the wood, at two fifths of the cells.
fn mostly_masonry(body: &Body) -> bool {
    brittle(body.stuff) || body.cells.iter().filter(|&&k| k != 0 && brittle(material(k))).count() * 2 >= body.count
}

/// World-space integer cell box `[lo, hi)` enclosing `body` at `(pos, rot)`.
fn body_cell_bounds(origin: Origin, body: &Body, pos: V, rot: Q) -> ([i32; 3], [i32; 3]) {
    let (mut lo, mut hi) = ([f32::MAX; 3], [f32::MIN; 3]);
    for d in 0..8 {
        let c = [
            if d & 1 == 0 { 0.0 } else { body.size[0] as f32 },
            if d & 2 == 0 { 0.0 } else { body.size[1] as f32 },
            if d & 4 == 0 { 0.0 } else { body.size[2] as f32 },
        ];
        let w = add(pos, turn(rot, sub(c, body.com)));
        for a in 0..3 {
            lo[a] = lo[a].min(w[a]);
            hi[a] = hi[a].max(w[a]);
        }
    }
    (origin.out(lo.map(|v| (v + 0.01).floor() as i32)), origin.out(hi.map(|v| (v - 0.01).ceil() as i32)))
}

/// Whether `rot` is genuinely tilted past ~10 deg from every world-vertical axis (independent of yaw around Y).
/// Keeps nearly-flat cantilevers (0.8-1.0 deg, or yawed flat roofs) from using lateral wall grazes as props.
fn tilted_to_lean(rot: Q) -> bool {
    let up = [
        turn(rot, [1.0, 0.0, 0.0])[1].abs(),
        turn(rot, [0.0, 1.0, 0.0])[1].abs(),
        turn(rot, [0.0, 0.0, 1.0])[1].abs(),
    ];
    up[0].max(up[1]).max(up[2]) < 0.985
}

impl Bodies {
    /// Counts how many solid cells of `body` overlap solid standing world cells at its current pose.
    fn buried_cells(&mut self, body: &Body, lo: [i32; 3], hi: [i32; 3]) -> usize {
        let mut buried = 0usize;
        for y in lo[1]..hi[1] {
            for z in lo[2]..hi[2] {
                for x in lo[0]..hi[0] {
                    let (cell, _) = body.cell_at(self.origin.middle([x, y, z]));
                    if body.solid(cell) && self.ground.solid(x, y, z) {
                        buried += 1;
                    }
                }
            }
        }
        buried
    }

    /// Fast early-out for a `stiff` body (wood, steel: `mostly_masonry` is not) before Voronoi chunking: returns
    /// `true` when the body has vertical support under it (standing world or a permanent, non-pouring, grounded loose
    /// body in `self.list`) and its horizontal middle lies within two cells of the eight-sided bound round its
    /// vertical support — or, when genuinely `leaning` (tilted past ~10 deg from vertical), its vertical support
    /// combined with non-pinched upper lateral wall contacts strictly above the foot zone (`y > min_floor_y + 1`).
    /// Scans layer by layer with two 2D slices and returns early as soon as vertical support alone covers the middle.
    fn stiff_stays_whole(&mut self, body: &Body, lo: [i32; 3], hi: [i32; 3], leaning: bool) -> bool {
        let across = (hi[0] - lo[0]).max(0) as usize;
        let deep = (hi[2] - lo[2]).max(0) as usize;
        if across == 0 || deep == 0 || lo[1] >= hi[1] {
            return false;
        }
        let leaning = leaning && tilted_to_lean(body.rot);
        let origin = self.origin;
        let mid = origin.world(body.pos);
        let (mx, mz) = (mid[0].floor() as i32, mid[2].floor() as i32);
        let mid_v = [mx, mz, mx + mz, mx - mz];
        let reach = Aabb::new(origin.corner(lo.map(|v| v - 1)), origin.corner(hi.map(|v| v + 1)));
        // Only count permanent, non-pouring, non-spinning, grounded loose bodies in `self.list` (never freshly broken
        // chunks in mid-air, askew/pouring masonry pillars that collapse to flat rubble on `rest()`, spinning bodies,
        // or un-sat big bodies whose own middle is not squarely over solid ground).
        let mut loose_support: Vec<usize> = Vec::new();
        for (i, b) in self.list.iter().enumerate() {
            if b.live.is_some()
                || b.passing
                || b.ghostly()
                || pours(b.stuff)
                || mostly_masonry(b)
                || dot(b.vel, b.vel) >= 25.0
                || dot(b.spin, b.spin) >= 1.0
                || !reach.intersects(&b.aabb())
            {
                continue;
            }
            let settled_shape = b.asleep || b.persist_sleep || b.count < BREAKS || {
                squared(b.rot).1 && {
                    let a = b.aabb();
                    let blo = origin.out(a.min.map(|v| v.floor() as i32));
                    let bm = origin.world(b.pos);
                    let (bmx, bmz) = (bm[0].floor() as i32, bm[2].floor() as i32);
                    let y = blo[1] - 1;
                    (-2..=2).any(|dz| (-2..=2).any(|dx| self.ground.solid(bmx + dx, y, bmz + dz)))
                }
            };
            if !settled_shape {
                continue;
            }
            let grounded = b.asleep || b.hold.is_on_ground() || {
                // Direct `rest()` without prior steps: accept an unbroken stationary loose body standing on solid ground.
                if b.broken == 0 && b.age == 0.0 {
                    let a = b.aabb();
                    let blo = origin.out(a.min.map(|v| v.floor() as i32));
                    let bhi = origin.out(a.max.map(|v| v.ceil() as i32));
                    let y = blo[1] - 1;
                    (blo[2]..bhi[2]).any(|z| (blo[0]..bhi[0]).any(|x| self.ground.solid(x, y, z)))
                } else {
                    false
                }
            };
            if grounded {
                loose_support.push(i);
            }
        }
        let loose_solid = |list: &[Body], x: i32, y: i32, z: i32| -> bool {
            if loose_support.is_empty() {
                return false;
            }
            let p = origin.middle([x, y, z]);
            loose_support.iter().any(|&i| {
                let b = &list[i];
                b.solid(b.cell_at(p).0)
            })
        };
        let mut prev_layer = vec![false; across * deep];
        let mut curr_layer = vec![false; across * deep];
        let mut min_floor_y: Option<i32> = None;
        let empty_bound = [i32::MAX, i32::MIN, i32::MAX, i32::MIN, i32::MAX, i32::MIN, i32::MAX, i32::MIN];
        let mut held_under = empty_bound;
        let mut held_wx = empty_bound;
        let mut held_wz = empty_bound;
        let (mut wall_xm, mut wall_xp, mut wall_zm, mut wall_zp) = (false, false, false, false);
        let expand = |held: &mut [i32; 8], x: i32, z: i32| {
            for (k, v) in [x, z, x + z, x - z].into_iter().enumerate() {
                held[2 * k] = held[2 * k].min(v);
                held[2 * k + 1] = held[2 * k + 1].max(v);
            }
        };
        let covers = |held: &[i32; 8]| (0..4).all(|k| mid_v[k] >= held[2 * k] - 2 && mid_v[k] <= held[2 * k + 1] + 2);
        let ground = &mut self.ground;
        let list = &self.list;
        for y in lo[1]..hi[1] {
            for zi in 0..deep {
                let z = lo[2] + zi as i32;
                let row = zi * across;
                for xi in 0..across {
                    let x = lo[0] + xi as i32;
                    let (cell, _) = body.cell_at(origin.middle([x, y, z]));
                    curr_layer[row + xi] = body.solid(cell) && !ground.solid(x, y, z);
                }
            }
            // Only count upper lateral wall contacts strictly above the foot zone (`y > min_floor_y + 1`) so neither
            // a horizontal wall graze at floor height nor a 1-2 cell kerb behind a leaning plank's foot counts.
            let upper_lean = leaning && min_floor_y.is_some_and(|fy| y > fy + 1);
            for zi in 0..deep {
                let z = lo[2] + zi as i32;
                let row = zi * across;
                for xi in 0..across {
                    let idx = row + xi;
                    if !curr_layer[idx] {
                        continue;
                    }
                    let x = lo[0] + xi as i32;
                    if (y == lo[1] || !prev_layer[idx]) && (ground.solid(x, y - 1, z) || loose_solid(list, x, y - 1, z)) {
                        min_floor_y.get_or_insert(y);
                        expand(&mut held_under, x, z);
                    }
                    if upper_lean {
                        let xm = (xi == 0 || !curr_layer[idx - 1]) && (ground.solid(x - 1, y, z) || loose_solid(list, x - 1, y, z));
                        let xp = (xi + 1 == across || !curr_layer[idx + 1]) && (ground.solid(x + 1, y, z) || loose_solid(list, x + 1, y, z));
                        if xm {
                            wall_xm = true;
                            expand(&mut held_wx, x, z);
                        }
                        if xp {
                            wall_xp = true;
                            expand(&mut held_wx, x, z);
                        }
                        let zm = (zi == 0 || !curr_layer[idx - across]) && (ground.solid(x, y, z - 1) || loose_solid(list, x, y, z - 1));
                        let zp = (zi + 1 == deep || !curr_layer[idx + across]) && (ground.solid(x, y, z + 1) || loose_solid(list, x, y, z + 1));
                        if zm {
                            wall_zm = true;
                            expand(&mut held_wz, x, z);
                        }
                        if zp {
                            wall_zp = true;
                            expand(&mut held_wz, x, z);
                        }
                    }
                }
            }
            if min_floor_y.is_some() && covers(&held_under) {
                return true;
            }
            std::mem::swap(&mut prev_layer, &mut curr_layer);
        }
        if min_floor_y.is_none() {
            return false;
        }
        let mut combined = held_under;
        let merge = |dst: &mut [i32; 8], src: &[i32; 8]| {
            if src[0] <= src[1] {
                for k in 0..4 {
                    dst[2 * k] = dst[2 * k].min(src[2 * k]);
                    dst[2 * k + 1] = dst[2 * k + 1].max(src[2 * k + 1]);
                }
            }
        };
        if leaning && !(wall_xm && wall_xp) {
            merge(&mut combined, &held_wx);
        }
        if leaning && !(wall_zm && wall_zp) {
            merge(&mut combined, &held_wz);
        }
        covers(&combined)
    }

    /// Which cells of a big body that has stopped stay where it lies: for each cell of the box `lo` to `hi`, x then z
    /// then y. Two storeys of a house that stop on the walls either side of a hole would lie across it like a plank,
    /// so the body is taken as chunks a room's wall across. A chunk stays when half of its underside is on the
    /// world, or on a chunk that stays, with its middle over that. The rest are bodies again, each by itself, and
    /// come down.
    ///
    /// A `stiff` body (wood, steel: `mostly_masonry` is not) checks `stiff_stays_whole` first, skipping Voronoi
    /// partitioning and returning `(None, Vec::new())` when it stays whole. One that is not held so is taken as
    /// chunks like masonry: there is no other way down for a stiff thing that has stopped where it leans or is wedged.
    ///
    /// Also what does not sit and could not be made a body (the list was full, or a chunk of under four cells): cells
    /// for `rest` to have laid as rubble. They were dust, and gone (#420's review).
    fn sitting(&mut self, body: &Body, lo: [i32; 3], hi: [i32; 3], stiff: bool, leaning: bool) -> (Option<Vec<bool>>, Vec<([i32; 3], Kind)>) {
        if stiff && self.stiff_stays_whole(body, lo, hi, leaning) {
            return (None, Vec::new());
        }
        let size = [(hi[0] - lo[0]) as usize, (hi[1] - lo[1]) as usize, (hi[2] - lo[2]) as usize];
        let at = |x: i32, y: i32, z: i32| (x - lo[0]) as usize + size[0] * ((z - lo[2]) as usize + size[2] * (y - lo[1]) as usize);
        // Which chunk each cell is of (one more than its place in `chunks`), and what it is made of.
        let mut chunk_of = vec![0u32; size[0] * size[1] * size[2]];
        let mut kinds = vec![0 as Kind; chunk_of.len()];
        let mut of: Map<[i32; 3], u32> = Map::default();
        let mut chunks: Vec<Vec<[i32; 3]>> = Vec::new();
        let mut vor = VoronoiGrid::new(CHUNK);
        for y in lo[1]..hi[1] {
            for z in lo[2]..hi[2] {
                for x in lo[0]..hi[0] {
                    let (cell, _) = body.cell_at(self.origin.middle([x, y, z]));
                    if !body.solid(cell) || self.ground.solid(x, y, z) {
                        continue;
                    }
                    // The nearest of middles scattered one to a box of CHUNK cells.
                    let c = [x, y, z];
                    let best = vor.nearest(c);
                    let next = chunks.len() as u32 + 1;
                    let id = *of.entry(best).or_insert_with(|| {
                        chunks.push(Vec::new());
                        next
                    });
                    chunk_of[at(x, y, z)] = id;
                    kinds[at(x, y, z)] = body.cells[body.at(cell[0] as usize, cell[1] as usize, cell[2] as usize)];
                    chunks[id as usize - 1].push(c);
                }
            }
        }
        // Asked again while any more are found to sit, for a chunk can sit on a chunk.
        let mut sits = vec![false; chunks.len()];
        loop {
            let mut more = false;
            for k in 0..chunks.len() {
                if sits[k] {
                    continue;
                }
                let (mut under, mut on, mut low, mut high, mut mid) = (0usize, 0usize, [i32::MAX; 2], [i32::MIN; 2], [0i64; 2]);
                for &[x, y, z] in &chunks[k] {
                    mid = [mid[0] + x as i64, mid[1] + z as i64];
                    let below = if y > lo[1] { chunk_of[at(x, y - 1, z)] } else { 0 };
                    if below == k as u32 + 1 {
                        continue;
                    }
                    under += 1;
                    if (below != 0 && sits[below as usize - 1]) || (below == 0 && self.ground.solid(x, y - 1, z)) {
                        on += 1;
                        low = [low[0].min(x), low[1].min(z)];
                        high = [high[0].max(x), high[1].max(z)];
                    }
                }
                let n = chunks[k].len() as i64;
                let mid = [(mid[0] / n) as i32, (mid[1] / n) as i32];
                if on * 2 >= under && on > 0 && mid[0] >= low[0] - 2 && mid[0] <= high[0] + 2 && mid[1] >= low[1] - 2 && mid[1] <= high[1] + 2 {
                    sits[k] = true;
                    more = true;
                }
            }
            if !more {
                break;
            }
        }
        // What does not sit is a body again, where it is, and will not be asked this twice. With the list full it is
        // rubble instead, and so is a chunk too small to be a body: none of it is lost.
        let body_cap = self.body_limit();
        let mut spill: Vec<([i32; 3], Kind)> = Vec::new();
        for (k, cells) in chunks.iter().enumerate() {
            if sits[k] {
                continue;
            }
            if cells.len() < 4 || self.list.len() >= body_cap {
                spill.extend(cells.iter().map(|&c| (c, kinds[at(c[0], c[1], c[2])])));
                continue;
            }
            let (mut low, mut high) = ([i32::MAX; 3], [i32::MIN; 3]);
            for c in cells {
                for a in 0..3 {
                    low[a] = low[a].min(c[a]);
                    high[a] = high[a].max(c[a] + 1);
                }
            }
            let part = [(high[0] - low[0]) as usize, (high[1] - low[1]) as usize, (high[2] - low[2]) as usize];
            let mut grid = vec![0 as Kind; part[0] * part[1] * part[2]];
            for c in cells {
                grid[(c[0] - low[0]) as usize + part[0] * ((c[2] - low[2]) as usize + part[2] * (c[1] - low[1]) as usize)] = kinds[at(c[0], c[1], c[2])];
            }
            let mut chunk = Body::new(self.next, grid, part, low).seat(self.origin);
            self.next += 1;
            chunk.broken = 1;
            chunk.lump = chunk.count < 400;
            chunk.limit_points(if chunk.count < SMALL { LUMP_POINTS } else { 48 });
            self.born(&chunk);
            self.list.push(chunk);
            self.broadphase_stale = true;
        }
        (Some(chunk_of.iter().map(|&k| k != 0 && sits[k as usize - 1]).collect()), spill)
    }
}

// ── The Cleave, holding and letting go, and poses put from outside (#226) ───────────────────────────────────────

impl Bodies {
    fn held(&self, id: u32) -> bool {
        self.hangs.iter().any(|h| h.0 == id) || self.orbits.iter().any(|o| o.0 == id) || self.outgoing.iter().any(|o| o.0 == id)
    }

    /// Whether `id` hangs where the Cleave lifted it.
    pub fn hang_of(&self, id: u32) -> Option<&CleaveHang> {
        self.hangs.iter().find(|h| h.0 == id).map(|h| &h.1)
    }

    /// How many bodies are held in orbit or waiting to be let go.
    pub fn captured(&self) -> usize {
        self.orbits.len() + self.outgoing.len()
    }

    fn jointed(&self, id: u32) -> bool {
        self.joints.active_count() > 0 && self.joints.joints().iter().any(|j| !j.broken && (j.body_a == id || j.body_b == id))
    }

    /// Takes the held bodies out of the list, each with where it was, in order. Holds whose bodies are gone are dropped.
    fn take_held(&mut self) -> Vec<(usize, Body)> {
        if self.hangs.is_empty() && self.orbits.is_empty() && self.outgoing.is_empty() {
            return Vec::new();
        }
        let mut ids: Vec<u32> = self.hangs.iter().map(|h| h.0).chain(self.orbits.iter().map(|o| o.0)).chain(self.outgoing.iter().map(|o| o.0)).collect();
        ids.sort_unstable();
        let mut held = Vec::new();
        let mut kept = Vec::with_capacity(self.list.len());
        for (i, b) in std::mem::take(&mut self.list).into_iter().enumerate() {
            if ids.binary_search(&b.id).is_ok() {
                held.push((i, b));
            } else {
                kept.push(b);
            }
        }
        self.list = kept;
        let mut found: Vec<u32> = held.iter().map(|(_, b)| b.id).collect();
        found.sort_unstable();
        let there = |id: &u32| found.binary_search(id).is_ok();
        self.hangs.retain(|h| there(&h.0));
        self.orbits.retain(|o| there(&o.0));
        self.outgoing.retain(|o| there(&o.0));
        held
    }

    /// Puts what `take_held` took back where it was.
    fn put_held(&mut self, held: Vec<(usize, Body)>) {
        if held.is_empty() {
            return;
        }
        for (i, b) in held {
            let at = i.min(self.list.len());
            self.list.insert(at, b);
        }
        self.broadphase_stale = true;
    }

    /// Lets go of up to `OUT` flung bodies, the outermost first.
    fn let_out(&mut self) {
        for _ in 0..OUT {
            let Some((id, vel, spin, _)) = self.outgoing.pop() else { break };
            if let Some(b) = self.list.iter_mut().find(|b| b.id == id) {
                b.rouse();
                (b.vel, b.spin, b.apart) = (vel, spin, 1.0);
            }
        }
    }

    /// Moves what the Cleave holds on by `real_dt` seconds of the clock on the wall (not the world's, which may be
    /// slowed): lifted off the cut over its `snap_dur`, held, then let go, sliding and tipping. What is held in orbit
    /// is carried round too. Returns how many bodies still hang. Their poses are told in `advance`'s `MOVES`.
    pub fn hang_tick(&mut self, real_dt: f32) -> usize {
        if !real_dt.is_finite() || real_dt <= 0.0 {
            return self.hangs.len();
        }
        self.cleave_clock += real_dt;
        // Gather what a Cleave freed on the wall clock (`real_dt`), so slow motion never stalls the Cleave beat, in 60 Hz
        // slices: at most `QUEUE_SLICES` a call so a slow frame never multiplies sector scans, with the rest carried so
        // 30 frames a second keep pace (#254, #334).
        if !self.lifting.is_empty() || !self.cleave_boxes.is_empty() {
            self.hang_queue_owed = (self.hang_queue_owed + real_dt.min(0.1)).min(QUEUE_BACKLOG);
            let mut slices = 0u32;
            while self.hang_queue_owed >= QUEUE_TICK && slices < QUEUE_SLICES && (!self.lifting.is_empty() || !self.cleave_boxes.is_empty()) {
                self.hang_queue_owed -= QUEUE_TICK;
                if slices == 0 {
                    self.recentre();
                    self.ground.pin_body_sectors(&self.list, self.origin);
                }
                slices += 1;
                if !self.lifting.is_empty() {
                    let tier = (self.tier == Tier::Desktop) as usize;
                    self.lift_step(LIFT_SECTORS[tier][1], LIFT_CELLS[tier][1]);
                } else if !self.cleave_boxes.is_empty() {
                    let (low, size, at) = self.cleave_boxes.remove(0);
                    self.cleave_box(low, size, at);
                }
            }
        } else {
            self.hang_queue_owed = 0.0;
        }
        if self.hangs.is_empty() && self.orbits.is_empty() {
            return 0;
        }
        let index: Map<u32, usize> = self.list.iter().enumerate().map(|(i, b)| (b.id, i)).collect();
        let lifting = !self.lifting.is_empty();
        let mut k = 0;
        while k < self.hangs.len() {
            let (id, h) = &mut self.hangs[k];
            let Some(&i) = index.get(id) else {
                self.hangs.remove(k);
                continue;
            };
            h.elapsed += real_dt;
            let u = (h.elapsed / h.snap_dur.max(1e-4)).min(1.0);
            let e = 1.0 - (1.0 - u) * (1.0 - u) * (1.0 - u);
            let b = &mut self.list[i];
            b.pos = add(h.start_pos, scale(h.lift_vec, e));
            // While a cut is still lifting what it freed, what it lifted already waits for it (a second and a half at most).
            let waits = lifting && h.elapsed < h.snap_dur + h.hang_dur + 1.5;
            if h.elapsed >= h.snap_dur + h.hang_dur && !waits {
                b.rouse();
                (b.vel, b.spin, b.apart) = (h.release_vel, h.release_spin, 1.0);
                self.hangs.remove(k);
            } else {
                (b.vel, b.spin) = ([0.0; 3], [0.0; 3]);
                k += 1;
            }
        }
        let vel_dt = real_dt.max(STEP);
        let mut ok = 0;
        while ok < self.orbits.len() {
            let (id, o) = &mut self.orbits[ok];
            let Some(&i) = index.get(id) else {
                self.orbits.remove(ok);
                continue;
            };
            o.t += real_dt;
            o.angle += real_dt * ORBIT_SPEED / o.dist.max(1.0);
            let round = add(o.center, [o.angle.cos() * o.dist, o.height, o.angle.sin() * o.dist]);
            let e = (o.t / ORBIT_EASE).min(1.0);
            let ease = e * e * (3.0 - 2.0 * e);
            let b = &mut self.list[i];
            let to = add(o.from, scale(sub(round, o.from), ease));
            b.vel = scale(sub(to, b.pos), 1.0 / vel_dt);
            b.pos = to;
            b.spin = o.spin;
            // Orbiting bodies are removed from `Bodies::step()` by `take_held()`, so integrate their orientation here.
            b.rot = crate::joints::quat_integrate(b.rot, o.spin, real_dt);
            ok += 1;
        }
        self.broadphase_stale = true;
        self.hangs.len()
    }

    /// Takes hold of what lies loose within `radius` of `center`, the nearest first and no more than `max_count`
    /// (nor more than `HOLD` in all): each is lifted out of the solver and carried round the middle by `hang_tick`.
    /// Living things and jointed bodies are left alone. Returns how many were taken.
    pub fn capture_orbit(&mut self, center: V, radius: f32, max_count: usize) -> usize {
        let center = self.origin.heard(center);
        let room = HOLD.saturating_sub(self.captured()).min(max_count);
        if room == 0 || radius <= 0.0 {
            return 0;
        }
        let mut near: Vec<(f32, u32)> = Vec::new();
        for b in &self.list {
            if b.live.is_some() || b.count == 0 {
                continue;
            }
            let d = sub(b.pos, center);
            let d2 = dot(d, d);
            if d2 <= radius * radius {
                near.push((d2, b.id));
            }
        }
        near.retain(|&(_, id)| !self.held(id) && !self.jointed(id));
        near.sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
        near.truncate(room);
        for &(_, id) in &near {
            let Some(i) = self.list.iter().position(|b| b.id == id) else { continue };
            // What rested on it is woken before it is taken away: what slept with it, and on it (sleep.rs, #370).
            self.lets_go(i);
            self.wake_body_and_island(i);
            let b = &self.list[i];
            let d = sub(b.pos, center);
            let h = |seed: u32| hash3(id as i32, b.born[0], b.born[2], seed) as f32 / u32::MAX as f32 - 0.5;
            let flat = (d[0] * d[0] + d[2] * d[2]).sqrt();
            let angle = if flat > 1e-3 { d[2].atan2(d[0]) } else { h(1) * std::f32::consts::TAU };
            let orbit = CaptureOrbit {
                center,
                dist: flat.clamp(4.0, radius.max(4.0)),
                height: d[1] * 0.3,
                angle,
                from: b.pos,
                t: 0.0,
                spin: [h(2) * 4.0, h(3) * 4.0, h(4) * 4.0],
            };
            self.orbits.push((id, orbit));
        }
        near.len()
    }

    /// Flings what is held in orbit: each goes out from the middle (and along `dir`, if it is not zero) at about
    /// `speed`, a quarter of its speed round kept. They are let go `OUT` a call of `advance`, the outermost first, so
    /// they are never all in one place at once. Returns how many were flung.
    pub fn capture_fling(&mut self, dir: V, speed: f32) -> usize {
        if self.orbits.is_empty() {
            return 0;
        }
        let along = if dot(dir, dir) > 1e-12 { unit(dir) } else { [0.0; 3] };
        let index: Map<u32, usize> = self.list.iter().enumerate().map(|(i, b)| (b.id, i)).collect();
        let orbits = std::mem::take(&mut self.orbits);
        let n = orbits.len();
        for (id, o) in orbits {
            let Some(&i) = index.get(&id) else { continue };
            let b = &self.list[i];
            let h = |seed: u32| hash3(id as i32, b.born[0], b.born[1], seed) as f32 / u32::MAX as f32;
            let d = sub(b.pos, o.center);
            let flat = (d[0] * d[0] + d[2] * d[2]).sqrt();
            let out = if flat > 0.3 { [d[0] / flat, 0.0, d[2] / flat] } else { let a = h(1) * std::f32::consts::TAU; [a.cos(), 0.0, a.sin()] };
            let sp = speed * (0.6 + 0.8 * h(2));
            let mut vel = add(scale(b.vel, 0.25), scale(add(out, along), sp));
            vel[1] += sp * (0.1 + 0.3 * h(3));
            self.outgoing.push((id, vel, o.spin, dot(d, d)));
        }
        // The outermost last: `let_out` pops it first.
        self.outgoing.sort_by(|a, b| a.3.total_cmp(&b.3).then(a.0.cmp(&b.0)));
        n
    }

    /// Puts a body where it was (a rewind, resumed): its place, turn, speed and spin, awake. A hold on it is let go.
    /// Returns false if there is no such body.
    pub fn set_pose(&mut self, id: u32, pos: V, rot: Q, vel: V, spin: V) -> bool {
        let pos = self.origin.heard(pos);
        let Some(i) = self.list.iter().position(|b| b.id == id) else { return false };
        let l = (rot[0] * rot[0] + rot[1] * rot[1] + rot[2] * rot[2] + rot[3] * rot[3]).sqrt();
        let rot = if l > 1e-8 && l.is_finite() {
            let inv = 1.0 / l;
            [rot[0] * inv, rot[1] * inv, rot[2] * inv, rot[3] * inv]
        } else {
            [0.0, 0.0, 0.0, 1.0]
        };
        let b = &mut self.list[i];
        (b.pos, b.rot, b.vel, b.spin, b.still, b.apart) = (pos, rot, vel, spin, 0.0, 1.0);
        // Its contact points are turned afresh from its turn on the next step; the joints read its inertia from it.
        b.turned.clear();
        self.hangs.retain(|h| h.0 != id);
        self.orbits.retain(|o| o.0 != id);
        self.outgoing.retain(|o| o.0 != id);
        // What slept with it or on it where it was wakes (sleep.rs), and it is awake where it is put.
        self.lets_go(i);
        self.list[i].rouse();
        self.broadphase_stale = true;
        true
    }

    /// The Cleave: everything in the wedge of the sheet through `eye` with normal `normal`, between the ways `e1` and
    /// `e1` turned by `theta` toward `e2`, within `reach` cells, comes apart along it.
    ///
    /// Moving bodies the sheet crosses are sliced (`carve_plane`). In the world every solid cell whose middle is within
    /// `KERF` of the sheet goes (water stays), told as `EDIT` and `DUST`: the sheet is walked only through the sectors it
    /// crosses that may hold something (`kerf_cells`). What the cut left standing on nothing is found by blocks from
    /// just over the kerf (`cleave_flood`), however wide or tall it is: what is no taller than `LIFT_TALL` over the cut
    /// is gathered out of the world a few sectors a call (`lift_step`) and comes away whole; what is taller comes down
    /// as a skyscraper does (`TallFar`). Where what stands over the cut is still held, a fine box asks what the cut
    /// left unheld there (`support::release`), a few at once and the rest one a call of `advance`. Every piece over the
    /// sheet that this cut made (and every sliced half over it) is lifted off the cut and held in the air
    /// (`CleaveHang`), then let go sliding along `slide` and tipping over its far edge; what comes loose later is held
    /// too, and let go with it. The sheet is kept (`CleavePlane`), so that later questions asked in blocks do not
    /// join across its kerf. Returns how many pieces it lifted at once.
    pub fn cleave_wedge(&mut self, eye: V, normal: V, e1: V, e2: V, theta: f32, reach: f32, slide: V) -> usize {
        self.cutting = Some(Vec::new());
        let lifted = self.cleave_wedge_in(eye, normal, e1, e2, theta, reach, slide);
        self.cutting = None;
        lifted
    }

    fn cleave_wedge_in(&mut self, eye: V, normal: V, e1: V, e2: V, theta: f32, reach: f32, slide: V) -> usize {
        if !(theta > 0.0) || !(reach > 0.0) || dot(normal, normal) < 1e-12 || dot(e1, e1) < 1e-12 || dot(e2, e2) < 1e-12 {
            return 0;
        }
        let n = unit(normal);
        let up = if n[1] < 0.0 { scale(n, -1.0) } else { n };
        let (e1, e2) = (unit(e1), unit(e2));
        let theta = theta.min(std::f32::consts::TAU);
        let reach = reach.min(CLEAVE_REACH);
        let (ct, st) = (theta.cos(), theta.sin());
        let first = self.next;
        let tier = (self.tier == Tier::Desktop) as usize;
        // How what is over the cut goes: down the sheet if it slopes, along the stroke if it lies flat; lifted straight
        // off the cut, never down (a steep cut parts its halves by less); turning over toward the slide.
        let slide = if dot(slide, slide) > 1e-12 {
            unit(slide)
        } else {
            let down = add([0.0, -1.0, 0.0], scale(up, up[1]));
            if dot(down, down) > 0.09 { unit(down) } else { unit(sub(add(scale(e1, ct), scale(e2, st)), e1)) }
        };
        let lift_dir = unit([up[0], up[1].max(0.0), up[2]]);
        let lift = scale(lift_dir, CLEAVE_LIFT * (0.35 + 0.65 * up[1].abs()));
        let spin = scale(cross(up, slide), CLEAVE_TIP);
        let mut plane = CleavePlane { eye, up, e1, e2, theta, ct, st, reach, at: self.cleave_clock, lift, slide, spin, boxes: [[0.0; 4]; CLEAVE_TARGETS], nbox: 0 };
        // What the stroke was drawn across, through and through, and where on the sheet that is.
        #[cfg(test)]
        let ts = std::time::Instant::now();
        let (struck, boxes) = self.cleave_targets(&plane, tier);
        #[cfg(test)]
        let target_ms = ts.elapsed().as_secs_f32() * 1e3;
        plane.nbox = boxes.len() as u8;
        plane.boxes[..boxes.len()].copy_from_slice(&boxes);
        if self.cleaves.len() >= 8 {
            self.cleaves.remove(0);
        }
        self.cleaves.push(plane);
        self.cleave_fine_boxes = 0;
        self.cleft_cells = 0;

        // 1. Moving bodies the sheet crosses under the stroke, as near as the ground is cut, are sliced along it.
        let near = CleavePlane { reach: reach.min(CLEAVE_GROUND), ..plane };
        let crossed: Vec<u32> = self
            .list
            .iter()
            .filter(|b| b.live.is_none() && b.count > 0 && !self.held(b.id))
            .map(|b| (b, self.origin.told(b.pos)))
            .filter(|(b, at)| dot(n, sub(*at, eye)).abs() <= b.radius + KERF && near.in_wedge(*at, b.radius))
            .map(|(b, _)| b.id)
            .collect();
        if let Some(cut) = self.cutting.as_mut() {
            cut.extend_from_slice(&crossed);
        }
        for &id in &crossed {
            self.carve_plane(id, eye, n, KERF * 2.0);
        }

        // 2. The world's kerf, in sector order, so that what each cell is made of is asked of few sectors at a time.
        #[cfg(test)]
        let (t0, fills0) = (std::time::Instant::now(), self.ground.fills);
        // The ground under the stroke near the eye is cut where the sheet meets it; of all else, only what the stroke
        // was drawn across.
        let kerf = self.kerf_cells(&near);
        #[cfg(test)]
        let t1 = std::time::Instant::now();
        let mut cut: Vec<([i32; 3], Kind)> = struck;
        for c in kerf {
            let kind = self.ground.kind(c[0], c[1], c[2]);
            if kind != 0 && material(kind) != WATER && groundish(c, kind) {
                cut.push((c, kind));
            }
        }
        if !cut.is_empty() {
            let chunks = (cut.len() / 16).clamp(1, 8);
            let per = cut.len().div_ceil(chunks);
            for chunk in cut.chunks(per) {
                // Cells of the world, summed in an `f64`: in San Francisco an `f32` sum of a few thousand of them is
                // out by tens of cells.
                let mut sum = [0.0f64; 3];
                for (c, _) in chunk {
                    (0..3).for_each(|a| sum[a] += c[a] as f64 + 0.5);
                }
                let p = sum.map(|v| (v / chunk.len() as f64) as f32);
                self.record(DUST, &[p[0].to_bits(), p[1].to_bits(), p[2].to_bits(), chunk[0].1 as u32, chunk.len() as u32]);
            }
            let mut runs: Vec<Run> = Vec::new();
            cut.sort_unstable_by_key(|(c, _)| (c[1], c[2], c[0]));
            for (c, _) in &cut {
                match runs.last_mut() {
                    Some(r) if r.y == c[1] && r.z == c[2] && r.x1 == c[0] => r.x1 += 1,
                    _ => runs.push(Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 }),
                }
            }
            self.change(runs);

            // 3. The cut's cells in tiles a fine box across, each with the blocks just over the kerf there (the
            // nearest the eye first): what the flood starts from, and where a fine box may be asked.
            let side = if tier == 0 { CLEAVE_PHONE_SIDE.min(SETTLE[0]) } else { SETTLE[0] } as i32;
            let tile = side - 32;
            let mut tiles: Vec<([i32; 2], [i32; 3], [i32; 3], Vec<[i32; 3]>)> = Vec::new();
            let mut seeded: Map<[i32; 3], ()> = Map::default();
            for (c, _) in &cut {
                let key = [c[0].div_euclid(tile), c[2].div_euclid(tile)];
                let t = match tiles.iter().position(|t| t.0 == key) {
                    Some(t) => t,
                    None => {
                        tiles.push((key, *c, [c[0] + 1, c[1] + 1, c[2] + 1], Vec::new()));
                        tiles.len() - 1
                    }
                };
                for a in 0..3 {
                    tiles[t].1[a] = tiles[t].1[a].min(c[a]);
                    tiles[t].2[a] = tiles[t].2[a].max(c[a] + 1);
                }
                let mid = [c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5];
                for d in [2.5f32, 5.0] {
                    let q = add(mid, scale(up, d));
                    let b = [(q[0].floor() as i32) >> 2, (q[1].floor() as i32) >> 2, (q[2].floor() as i32) >> 2];
                    if plane.side(block_mid(b)) > 0.0 && seeded.insert(b, ()).is_none() {
                        tiles[t].3.push(b);
                    }
                }
            }
            let near = |t: &([i32; 2], [i32; 3], [i32; 3], Vec<[i32; 3]>)| {
                let m = [(t.1[0] + t.2[0]) as f32 * 0.5 - eye[0], (t.1[2] + t.2[2]) as f32 * 0.5 - eye[2]];
                m[0] * m[0] + m[1] * m[1]
            };
            tiles.sort_by(|a, b| near(a).total_cmp(&near(b)).then(a.0.cmp(&b.0)));

            // 4. What stands over the cut on nothing: gathered and let go, or brought down as a skyscraper.
            let seeds: Vec<[i32; 3]> = tiles.iter().flat_map(|t| t.3.iter().copied()).collect();
            #[cfg(test)]
            let t2 = std::time::Instant::now();
            let (marks, found) = self.cleave_flood(&seeds, tier);
            #[cfg(test)]
            let (t3, flooded, pieces) = (std::time::Instant::now(), marks.len(), found.len());
            let planes = self.cleaves.clone();
            let this = planes.len() - 1;
            for piece in found {
                self.cleft_cells += piece.blocks.len() * support::BLOCK.pow(3);
                if piece.tall {
                    self.cleave_tall(&plane, piece.lo, piece.hi);
                } else {
                    self.lifting.push(lifting(piece, &marks, planes.clone(), this));
                }
            }
            self.lift_step(LIFT_SECTORS[tier][0], LIFT_CELLS[tier][0]);
            #[cfg(test)]
            let t4 = std::time::Instant::now();

            // 5. Where what stands over the cut is still held (or nothing stands over it), a fine box asks what the cut
            // left unheld: the nearest few now, the rest one a call.
            let held: Vec<([i32; 3], [usize; 3])> = tiles
                .iter()
                .filter(|t| t.3.iter().any(|b| marks.get(b) == Some(&0)))
                .map(|(_, tlo, thi, _)| {
                    let mid = [(tlo[0] + thi[0]) / 2, (tlo[2] + thi[2]) / 2];
                    ([mid[0] - side / 2, tlo[1] - 48, mid[1] - side / 2], [side as usize, SETTLE[1], side as usize])
                })
                .collect();
            for (k, (low, size)) in held.into_iter().enumerate() {
                if k < CLEAVE_NOW[tier] {
                    self.cleave_fine_boxes += 1;
                    self.cleave_box(low, size, plane.at);
                } else if self.cleave_boxes.len() < 16 {
                    self.cleave_boxes.push((low, size, plane.at));
                }
            }
            #[cfg(test)]
            if std::env::var("TIMES").is_ok() {
                let ms = |a: std::time::Instant, b: std::time::Instant| (b - a).as_secs_f32() * 1e3;
                eprintln!(
                    "    cleave: targets {target_ms:.0} ms, kerf {:.0} ms ({} cells), kinds {:.0} ms, flood {:.0} ms ({flooded} blocks, {pieces} pieces), first gather {:.0} ms, {} fine boxes {:.0} ms ({} queued); {} sectors made or kept again",
                    ms(t0, t1), cut.len(), ms(t1, t2), ms(t2, t3), ms(t3, t4), self.cleave_fine_boxes, t4.elapsed().as_secs_f32() * 1e3, self.cleave_boxes.len(), self.ground.fills - fills0
                );
            }
        }

        // 6. Every piece over the sheet that this cut made is lifted off it and held, every one by the same amount.
        self.hang_above(&plane, first, &crossed, None)
    }

    /// What a Cleave's stroke was drawn across, and its slice of each through and through: the cells to cut, and the
    /// box round each slice on the sheet (`CleavePlane::boxes`).
    ///
    /// Rays are cast from the eye along the sheet across the stroke, out to the cut's reach, as the eye saw it: the
    /// first thing each meets is something the stroke passed over (the ground, or what stands behind what it struck,
    /// it did not). From there the sheet is followed through that thing, cell by cell within `KERF` of it, wherever it
    /// goes: past the reach (to `CLEAVE_REACH`), past the stroke's ends, all of it, but not into the ground, nor across the wall it shares with
    /// another of the Bay's buildings. A thing is cut if the stroke crossed `CLEAVE_SHARE` of it as the eye sees it,
    /// or its middle third lay over it; one only touched by the stroke's end is left whole.
    fn cleave_targets(&mut self, p: &CleavePlane, tier: usize) -> (Vec<([i32; 3], Kind)>, Vec<[f32; 4]>) {
        let half = p.theta * 0.5;
        let mid = add(scale(p.e1, half.cos()), scale(p.e2, half.sin()));
        let across = sub(scale(p.e2, half.cos()), scale(p.e1, half.sin()));
        // How far round from the stroke's middle a point is, as the eye sees it on the sheet.
        let angle = |c: [i32; 3]| {
            let v = sub([c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5], p.eye);
            dot(v, across).atan2(dot(v, mid))
        };
        let rays = ((p.theta / 0.003).ceil() as usize).clamp(24, 720);
        let step = p.theta / rays as f32;
        let ids = crate::bay::on() || cfg!(test);

        // 1. The first thing each ray meets, and which rays met it. A sector that may hold nothing is crossed at once.
        let mut maybe: Map<[i32; 3], bool> = Map::default();
        let mut hits: Vec<([i32; 3], Kind, f32)> = Vec::with_capacity(rays);
        for k in 0..rays {
            let a = step * (k as f32 + 0.5);
            let d = add(scale(p.e1, a.cos()), scale(p.e2, a.sin()));
            let mut t = 0.5f32;
            while t < p.reach {
                let q = add(p.eye, scale(d, t));
                let c = q.map(|v| v.floor() as i32);
                let key = c.map(|v| v >> 6);
                let holds = *maybe.entry(key).or_insert_with(|| match self.ground.sectors.get(&key) {
                    Some(&slot) => !matches!(self.ground.slots[slot as usize], Sector::Air),
                    None => self.ground.sector_edits.contains_key(&key) || key[1] <= city::span(key[0], key[2], 0).1,
                });
                if !holds {
                    // (on to where the ray leaves the sector)
                    let mut out = f32::INFINITY;
                    for i in 0..3 {
                        if d[i].abs() > 1e-6 {
                            let wall = if d[i] > 0.0 { ((key[i] + 1) << 6) as f32 } else { (key[i] << 6) as f32 };
                            out = out.min((wall - q[i]) / d[i]);
                        }
                    }
                    t += out.max(0.0) + 0.01;
                    continue;
                }
                if self.ground.solid(c[0], c[1], c[2]) {
                    let kind = self.ground.kind(c[0], c[1], c[2]);
                    if kind != 0 && material(kind) != WATER && !groundish(c, kind) {
                        hits.push((c, kind, a - half));
                    }
                    if kind != 0 {
                        break;
                    }
                }
                t += 0.5;
            }
        }

        #[cfg(test)]
        let (rays_ms, n_hits, t_rays, fills0) = (0.0f32, hits.len(), std::time::Instant::now(), self.ground.fills);
        // 2. Each thing met, followed along the sheet from where it was met: its cells in the kerf, joined face to face.
        struct Slice {
            from: usize,
            to: usize,
            lo: f32,
            hi: f32,
            hit_lo: f32,
            hit_hi: f32,
            middle: bool,
        }
        let mut owner: Map<[i32; 3], u32> = Map::default();
        let mut cells: Vec<([i32; 3], Kind)> = Vec::new();
        let mut slices: Vec<Slice> = Vec::new();
        let mut columns: Map<[i32; 2], Option<u64>> = Map::default();
        let mut building = |x: i32, z: i32| if ids { *columns.entry([x, z]).or_insert_with(|| building_of(x, z)) } else { None };
        let far = (CLEAVE_REACH + 64.0) * (CLEAVE_REACH + 64.0);
        let budget = CLEAVE_SLICE[tier];
        let mut used = 0usize;
        // (what the stroke's middle met first, so that it is followed whole: anything else is given up once it is
        // too wide for the stroke to have crossed `CLEAVE_SHARE` of it)
        hits.sort_by(|a, b| a.2.abs().total_cmp(&b.2.abs()));
        let widest = (p.theta + step) / CLEAVE_SHARE;
        const NOT: u32 = u32::MAX;
        for (seed, seed_kind, a) in hits {
            let middle = a.abs() <= p.theta / 6.0;
            if let Some(&o) = owner.get(&seed) {
                if o != NOT {
                    let s = &mut slices[o as usize];
                    (s.hit_lo, s.hit_hi, s.middle) = (s.hit_lo.min(a), s.hit_hi.max(a), s.middle || middle);
                }
                continue;
            }
            // (what was followed and given up counts toward the work, not toward what is cut)
            if cells.len() >= 2 * budget {
                continue;
            }
            let id = slices.len() as u32;
            let from = cells.len();
            let mut whose = building(seed[0], seed[2]);
            owner.insert(seed, id);
            cells.push((seed, seed_kind));
            let (mut lo, mut hi) = (angle(seed), angle(seed));
            let mut next = from;
            let mut whole = true;
            'flood: while next < cells.len() {
                let c = cells[next].0;
                next += 1;
                for o in [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] {
                    let n = [c[0] + o[0], c[1] + o[1], c[2] + o[2]];
                    if owner.contains_key(&n) {
                        continue;
                    }
                    let m = [n[0] as f32 + 0.5, n[1] as f32 + 0.5, n[2] as f32 + 0.5];
                    let v = sub(m, p.eye);
                    if p.side(m).abs() > KERF || dot(v, v) > far || !self.ground.solid(n[0], n[1], n[2]) {
                        continue;
                    }
                    let kind = self.ground.kind(n[0], n[1], n[2]);
                    if kind == 0 || material(kind) == WATER || groundish(n, kind) {
                        owner.insert(n, NOT);
                        continue;
                    }
                    // (the next building's cells are left for its own flood)
                    if !same_building(&mut whose, building(n[0], n[2])) {
                        continue;
                    }
                    owner.insert(n, id);
                    cells.push((n, kind));
                    let an = angle(n);
                    (lo, hi) = (lo.min(an), hi.max(an));
                    if (!middle && hi - lo > widest) || used + (cells.len() - from) > budget {
                        whole = false;
                        break 'flood;
                    }
                }
            }
            if !whole {
                // (too wide for this stroke to have meant it, or too big for one cut: never cut part of a thing, which
                // would free nothing. Its cells stay known, so that the rays that meet them later are not followed
                // again.)
                #[cfg(test)]
                if middle {
                    self.cleave_too_big += 1;
                }
                slices.push(Slice { from, to: from, lo: 0.0, hi: std::f32::consts::TAU, hit_lo: a, hit_hi: a, middle: false });
                continue;
            }
            used += cells.len() - from;
            slices.push(Slice { from, to: cells.len(), lo, hi, hit_lo: a, hit_hi: a, middle });
        }

        // 3. What the stroke was drawn across: cut through, and boxed on the sheet.
        let mut struck: Vec<([i32; 3], Kind)> = Vec::new();
        let mut boxes: Vec<[f32; 4]> = Vec::new();
        for s in &slices {
            let span = s.hi - s.lo;
            let share = (s.hit_hi - s.hit_lo + step) / span.max(step);
            if !(s.middle || share >= CLEAVE_SHARE) {
                continue;
            }
            let mut b = [f32::INFINITY, f32::NEG_INFINITY, f32::INFINITY, f32::NEG_INFINITY];
            for &(c, kind) in &cells[s.from..s.to] {
                let v = sub([c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5], p.eye);
                let (x, y) = (dot(v, p.e1), dot(v, p.e2));
                b = [b[0].min(x), b[1].max(x), b[2].min(y), b[3].max(y)];
                struck.push((c, kind));
            }
            let pad = support::BLOCK as f32;
            let b = [b[0] - pad, b[1] + pad, b[2] - pad, b[3] + pad];
            if boxes.len() < CLEAVE_TARGETS {
                boxes.push(b);
            } else {
                let l = boxes.last_mut().unwrap();
                *l = [l[0].min(b[0]), l[1].max(b[1]), l[2].min(b[2]), l[3].max(b[3])];
            }
        }
        #[cfg(test)]
        if std::env::var("TIMES").is_ok() {
            let _ = rays_ms;
            eprintln!("    targets: {rays} rays, {n_hits} hits; floods {:.0} ms, {} sectors filled", t_rays.elapsed().as_secs_f32() * 1e3, self.ground.fills - fills0);
            for s in &slices {
                eprintln!("    slice: {} cells, seen over {:.3}..{:.3} rad, struck over {:.3}..{:.3}, middle {}", s.to - s.from, s.lo, s.hi, s.hit_lo, s.hit_hi, s.middle);
                let mut mats = [0usize; 16];
                let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
                for &(c, k) in &cells[s.from..s.to] {
                    mats[material(k) as usize] += 1;
                    for i in 0..3 { lo[i] = lo[i].min(c[i]); hi[i] = hi[i].max(c[i]); }
                }
                eprintln!("      materials {mats:?}, box {lo:?}..{hi:?}");
            }
        }
        (struck, boxes)
    }

    /// The cells in a Cleave's kerf (#254): every solid cell whose middle is within `KERF` of the sheet and in its
    /// wedge, in sector order. The sheet is walked sector by sector, only through those it crosses that may hold
    /// something: a sector over the roofs that no edit reached is neither made nor looked in. In each, every column
    /// along the sheet's steepest way is asked only of the few cells the kerf crosses in it, each once (a fan of
    /// samples from the eye asked a million and a half, most of them of the sky, on every cut).
    fn kerf_cells(&mut self, p: &CleavePlane) -> Vec<[i32; 3]> {
        let s = SIDE as i32;
        // The wedge's box: the eye and points round its arc, with what the arc bulges past its chords.
        const ARC: usize = 32;
        let (mut lo, mut hi) = (p.eye, p.eye);
        for k in 0..=ARC {
            let a = p.theta * k as f32 / ARC as f32;
            let q = add(p.eye, scale(add(scale(p.e1, a.cos()), scale(p.e2, a.sin())), p.reach));
            for i in 0..3 {
                lo[i] = lo[i].min(q[i]);
                hi[i] = hi[i].max(q[i]);
            }
        }
        let bulge = p.reach * (1.0 - (p.theta / (2.0 * ARC as f32)).cos()) + KERF + 2.0;
        let slo = lo.map(|v| ((v - bulge).floor() as i32).div_euclid(s));
        let shi = hi.map(|v| ((v + bulge).floor() as i32).div_euclid(s));
        // Down the sheet's steepest way (`a`) a column crosses the kerf in a few cells; the other two ways are `u`, `v`.
        let a = if p.up[0].abs() >= p.up[1].abs() && p.up[0].abs() >= p.up[2].abs() { 0 } else if p.up[1].abs() >= p.up[2].abs() { 1 } else { 2 };
        let (u, v) = ((a + 1) % 3, (a + 2) % 3);
        let thick = KERF / p.up[a].abs();
        let half = 32.0 * (p.up[0].abs() + p.up[1].abs() + p.up[2].abs());
        let mut cells: Vec<[i32; 3]> = Vec::new();
        for sy in slo[1]..=shi[1] {
            for sz in slo[2]..=shi[2] {
                for sx in slo[0]..=shi[0] {
                    let key = [sx, sy, sz];
                    let mid = [(sx * s + 32) as f32, (sy * s + 32) as f32, (sz * s + 32) as f32];
                    if p.side(mid).abs() > half + KERF + 1.0 || !p.in_wedge(mid, 56.0) {
                        continue;
                    }
                    // Whether it may hold anything, asked without making it.
                    let all_solid = match self.ground.sectors.get(&key) {
                        Some(&slot) => match self.ground.slots[slot as usize] {
                            Sector::Air => continue,
                            Sector::Solid => true,
                            Sector::Bits(..) => false,
                        },
                        None => {
                            let (lowest, highest) = city::span(sx, sz, 0);
                            let edited = self.ground.sector_edits.contains_key(&key);
                            if !edited && sy > highest {
                                continue;
                            }
                            !edited && sy < lowest
                        }
                    };
                    let slot = if all_solid { usize::MAX } else { self.ground.slot(key) };
                    let bits = match slot {
                        usize::MAX => None,
                        slot => match &self.ground.slots[slot] {
                            Sector::Air => continue,
                            Sector::Solid => None,
                            Sector::Bits(bits, _, _) => Some(bits),
                        },
                    };
                    let base = [sx * s, sy * s, sz * s];
                    for cv in 0..s {
                        for cu in 0..s {
                            let (mu, mv) = ((base[u] + cu) as f32 + 0.5, (base[v] + cv) as f32 + 0.5);
                            let t0 = p.eye[a] - (p.up[u] * (mu - p.eye[u]) + p.up[v] * (mv - p.eye[v])) / p.up[a];
                            let from = ((t0 - thick - 0.5).ceil() as i32).max(base[a]);
                            let to = ((t0 + thick - 0.5).floor() as i32).min(base[a] + s - 1);
                            for ca in from..=to {
                                let mut c = [0; 3];
                                (c[a], c[u], c[v]) = (ca, base[u] + cu, base[v] + cv);
                                let m = [c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5];
                                if p.side(m).abs() > KERF || !p.in_wedge(m, 0.0) {
                                    continue;
                                }
                                let solid = bits.is_none_or(|bits| {
                                    let i = at((c[0] & 63) as usize, (c[1] & 63) as usize, (c[2] & 63) as usize);
                                    bits[i >> 6] >> (i & 63) & 1 != 0
                                });
                                if solid {
                                    cells.push(c);
                                }
                            }
                        }
                    }
                }
            }
        }
        cells.sort_unstable_by_key(|c| ([c[1] >> 6, c[2] >> 6, c[0] >> 6], c[1], c[2], c[0]));
        cells
    }

    /// What a Cleave left standing on nothing (#254): from each block (`support::BLOCK` a side) just over its kerf, every
    /// block joined to it, breadth first, until one is the ground (a block all ground, or a sector all solid) or a block
    /// already found held. A cut is thinner than a block, so two blocks either side of a sheet where it was cut are not
    /// joined (`CleavePlane::parts`); and leaves join only leaves, wood and the ground (a crown that brushes a wall
    /// neither holds it up nor is held by it). No box bounds it, so whatever is wider or taller than a box is asked
    /// whole; but a piece of more than `LIFT_BLOCKS` blocks, or taller than `LIFT_TALL` over its cut, is let be as
    /// `tall` once found so (the skyscraper collapse's), and the flood stops after `FLOOD_BLOCKS` in all. Returns each
    /// block's mark (0 held, else one more than its piece's place in the list) and the pieces held by nothing.
    fn cleave_flood(&mut self, seeds: &[[i32; 3]], tier: usize) -> (Map<[i32; 3], u32>, Vec<Flooded>) {
        let planes = self.cleaves.clone();
        let mut marks: Map<[i32; 3], u32> = Map::default();
        let mut found: Vec<Flooded> = Vec::new();
        let mut queue: std::collections::VecDeque<([i32; 3], Kind)> = std::collections::VecDeque::new();
        let mut spent = 0usize;
        // What stands over a cut through one building and leans on the next is not held by it, nor holds it up.
        let ids = crate::bay::on() || cfg!(test);
        let mut columns: Map<[i32; 2], Option<u64>> = Map::default();
        let mut building = |b: [i32; 3]| if ids { *columns.entry([b[0], b[2]]).or_insert_with(|| building_of(b[0] * 4 + 2, b[2] * 4 + 2)) } else { None };
        for &seed in seeds {
            if spent >= FLOOD_BLOCKS[tier] {
                break;
            }
            if marks.contains_key(&seed) {
                continue;
            }
            // A tall piece's flood stops early, so the rest of it is known by where it stands.
            let c = [seed[0] * 4, seed[1] * 4, seed[2] * 4];
            if let Some(t) = found.iter().position(|f| {
                f.tall && (f.lo[0] - 8..f.hi[0] + 8).contains(&c[0]) && (f.lo[2] - 8..f.hi[2] + 8).contains(&c[2]) && (f.lo[1] - 8..f.lo[1] + LIFT_TALL + 8).contains(&c[1])
            }) {
                marks.insert(seed, t as u32 + 1);
                continue;
            }
            let (k, count) = self.ground.block(seed);
            if count == 0 {
                continue;
            }
            let id = found.len() as u32 + 1;
            let lo = [seed[0] * 4, seed[1] * 4, seed[2] * 4];
            let mut piece = Flooded { blocks: Vec::new(), across: Vec::new(), lo, hi: lo.map(|v| v + 4), tall: false };
            let mut held = false;
            let mut whose = building(seed);
            marks.insert(seed, id);
            queue.clear();
            queue.push_back((seed, k));
            'flood: while let Some((b, kb)) = queue.pop_front() {
                piece.blocks.push(b);
                let mb = block_mid(b);
                for d in [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]] {
                    let nb = [b[0] + d[0], b[1] + d[1], b[2] + d[2]];
                    if let Some(&m) = marks.get(&nb) {
                        if m == 0 {
                            held = true;
                            break 'flood;
                        }
                        continue;
                    }
                    let (kn, cn) = self.ground.block(nb);
                    if kn == 0 {
                        continue;
                    }
                    let mn = block_mid(nb);
                    if let Some(p) = planes.iter().position(|p| p.side(mb).abs() < 6.0 && p.parts(mb, mn, 4.0)) {
                        if cn > 0 {
                            piece.across.push((nb, p as u8, planes[p].side(mb) > 0.0));
                        }
                        continue;
                    }
                    if cn == 0 {
                        held = true;
                        break 'flood;
                    }
                    if !joins(kb, kn) || !same_building(&mut whose, building(nb)) {
                        continue;
                    }
                    marks.insert(nb, id);
                    queue.push_back((nb, kn));
                    for a in 0..3 {
                        piece.lo[a] = piece.lo[a].min(nb[a] * 4);
                        piece.hi[a] = piece.hi[a].max(nb[a] * 4 + 4);
                    }
                }
                if piece.blocks.len() + queue.len() > LIFT_BLOCKS[tier] || piece.hi[1] - piece.lo[1] > LIFT_TALL {
                    piece.tall = true;
                    break;
                }
            }
            piece.blocks.extend(queue.drain(..).map(|(b, _)| b));
            spent += piece.blocks.len();
            if held {
                for b in &piece.blocks {
                    marks.insert(*b, 0);
                }
                continue;
            }
            found.push(piece);
        }
        (marks, found)
    }

    /// Gathers what cuts freed (`Lifting`) out of the world, `most` sectors at most, and lets go of what is gathered,
    /// about `cells` cells' worth of parts at most (at least one part): the first piece waiting, then the next. Each
    /// part leaves the world and is a body held in the air with what its cut lifted. Returns how many bodies were made.
    fn lift_step(&mut self, mut most: usize, mut cells: usize) -> usize {
        let mut made = 0;
        while !self.lifting.is_empty() {
            let job = &mut self.lifting[0];
            if job.next < job.sectors.len() {
                if most == 0 {
                    break;
                }
                most -= 1;
                let (key, blocks) = std::mem::take(&mut job.sectors[job.next]);
                job.next += 1;
                self.ground.fill(key);
                let job = &mut self.lifting[0];
                let world = &self.ground.scratch.cells;
                for (b, near) in blocks {
                    let part = job.vor.nearest([b[0] * 4 + 2, b[1] * 4 + 2, b[2] * 4 + 2]);
                    let l = [(b[0] & 15) as usize * 4, (b[1] & 15) as usize * 4, (b[2] & 15) as usize * 4];
                    for dy in 0..4 {
                        for dz in 0..4 {
                            for dx in 0..4 {
                                let k = world[at(l[0] + dx, l[1] + dy, l[2] + dz)];
                                if k == 0 || material(k) == WATER {
                                    continue;
                                }
                                let c = [b[0] * 4 + dx as i32, b[1] * 4 + dy as i32, b[2] * 4 + dz as i32];
                                if let Some((p, over)) = near {
                                    let m = [c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5];
                                    if (job.planes[p as usize].side(m) > 0.0) != over {
                                        continue;
                                    }
                                }
                                for a in 0..3 {
                                    job.low[a] = job.low[a].min(c[a]);
                                    job.high[a] = job.high[a].max(c[a] + 1);
                                }
                                job.cells += 1;
                                job.parts.entry(part).or_default().push((c, k));
                            }
                        }
                    }
                }
                continue;
            }
            // All of it gathered: a small piece, or one standing taller than twice its width, comes away whole.
            if !job.parts.is_empty() {
                let size = [0, 1, 2].map(|a| job.high[a] - job.low[a]);
                let mut keys: Vec<[i32; 3]> = job.parts.keys().copied().collect();
                keys.sort_unstable_by_key(|k| std::cmp::Reverse((k[1], k[2], k[0])));
                let mut parts: Vec<Vec<([i32; 3], Kind)>> = keys.iter().map(|k| job.parts.remove(k).unwrap()).collect();
                if job.cells < APART || size[1] >= 2 * size[0].max(size[2]) {
                    parts = vec![parts.concat()];
                }
                let plane = job.planes[job.plane];
                let (mut sum, mut n) = ([0.0f64; 3], 0usize);
                for &(c, _) in parts.iter().flatten() {
                    let m = [c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5];
                    if plane.side(m) < 12.0 {
                        (sum, n) = ([sum[0] + m[0] as f64, sum[1] + m[1] as f64, sum[2] + m[2] as f64], n + 1);
                    }
                }
                job.pivot = (n > 0).then(|| sum.map(|v| (v / n as f64) as f32));
                job.ready = parts;
                job.edits_at = self.ground.edits.len();
            }
            if job.ready.is_empty() {
                self.lifting.remove(0);
                continue;
            }
            if cells == 0 {
                break;
            }
            // Let go of parts, the lowest first, as many as the call has room for.
            let mut batch: Vec<support::Loose> = Vec::new();
            while cells > 0 {
                let job = &mut self.lifting[0];
                let Some(mut part) = job.ready.pop() else { break };
                part.sort_unstable_by_key(|(c, _)| (c[1], c[2], c[0]));
                let (mut low, mut high) = ([i32::MAX; 3], [i32::MIN; 3]);
                for &(c, _) in &part {
                    for a in 0..3 {
                        low[a] = low[a].min(c[a]);
                        high[a] = high[a].max(c[a] + 1);
                    }
                }
                // A cell that has left the world since it was gathered (another piece, a blast) is not taken twice.
                let at = job.edits_at;
                if self.ground.boxes[at..].iter().any(|(a, b)| (0..3).all(|i| a[i] < high[i] && b[i] > low[i])) {
                    part.retain(|(c, _)| self.ground.solid(c[0], c[1], c[2]));
                }
                let mut runs: Vec<Run> = Vec::new();
                for &(c, k) in &part {
                    match runs.last_mut() {
                        Some(r) if r.y == c[1] && r.z == c[2] && r.x1 == c[0] && r.kind == k => r.x1 += 1,
                        _ => runs.push(Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: k }),
                    }
                }
                cells = cells.saturating_sub(part.len());
                if !runs.is_empty() {
                    batch.push(support::Loose { runs, cells: part.len(), low, high });
                }
            }
            let (low, high) = batch.iter().fold(([i32::MAX; 3], [i32::MIN; 3]), |(l, h), p| ([0, 1, 2].map(|a| l[a].min(p.low[a])), [0, 1, 2].map(|a| h[a].max(p.high[a]))));
            let first = self.next;
            let (plane, pivot) = (self.lifting[0].planes[self.lifting[0].plane], self.lifting[0].pivot);
            if !batch.is_empty() {
                self.wake_in_cells(low, high, 2);
                made += self.take(batch, Vec::new(), None, usize::MAX);
                self.hang_above(&plane, first, &[], pivot);
            }
        }
        made
    }

    /// A fine box a cut asked about (`cleave_wedge`): what is unheld in it comes loose, and what of that is over the
    /// cut (`at`, if it is still kept) is held in the air with what the cut lifted.
    fn cleave_box(&mut self, low: [i32; 3], size: [usize; 3], at: f32) -> usize {
        let top = [low[0] + size[0] as i32, low[1] + size[1] as i32, low[2] + size[2] as i32];
        self.wake_in_cells(low, top, 2);
        let first = self.next;
        let mut region = self.ground.region(low, size);
        let (pieces, dust) = support::release(&mut region, None);
        let made = self.take(pieces, dust, None, usize::MAX);
        if let Some(plane) = self.cleaves.iter().rev().find(|p| p.at == at).copied() {
            self.hang_above(&plane, first, &[], None);
        }
        made
    }

    /// A piece a cut freed that is too tall to come away whole (`cleave_flood`): a skyscraper's coarse collapse
    /// (`TallFar`) is asked of a box round where it stands on the cut, with the cut's sheet, at once.
    fn cleave_tall(&mut self, plane: &CleavePlane, lo: [i32; 3], hi: [i32; 3]) {
        let s = SIDE as i32;
        let (cx, cz) = ((lo[0] + hi[0]) / 2, (lo[2] + hi[2]) / 2);
        let low = [
            (cx - TALL_WIDE[0] as i32 / 2 + s / 2).div_euclid(s) * s,
            (lo[1] - s).div_euclid(s) * s,
            (cz - TALL_WIDE[2] as i32 / 2 + s / 2).div_euclid(s) * s,
        ];
        if self.scars.len() >= 48 {
            self.scars.remove(0);
        }
        self.scars.push(([cx, lo[1] + 8, cz], ((hi[0] - lo[0]).max(hi[2] - lo[2]) / 4 + 4).clamp(12, 160)));
        let foot = [lo[0] - 24, lo[2] - 24, hi[0] + 24, hi[2] + 24];
        // Another piece of the same tower (its flood stopped early, so it was found in parts) widens the footprint.
        if let Some(f) = self.tall_far.iter_mut().find(|f| f.low == low) {
            if let Some((_, have)) = &mut f.cleave {
                *have = [have[0].min(foot[0]), have[1].min(foot[1]), have[2].max(foot[2]), have[3].max(foot[3])];
            }
            return;
        }
        if self.tall_far.len() >= 8 {
            if let Some(ev) = self.tall_far.iter().position(|f| !f.cascade) {
                self.tall_far.remove(ev);
            } else {
                self.tall_far.remove(0);
            }
        }
        self.tall_far.push(TallFar { low, wait: 0.0, blocks: None, next_col: 0, next_sy: 0, recheck: false, recheck_low: None, cascade: false, cleave: Some((*plane, foot)) });
    }

    /// Lifts off the cut and holds every body over `plane` that was made since `first` (and those of `crossed`), by
    /// the same amount, turning as one about `pivot` (or the middle of what of them lies on the cut). What comes loose
    /// after the cut is held for what is left of the cut's hold, at least a third of a second; whatever is held
    /// already is held as long, so that all of it is let go at once. Returns how many it held.
    fn hang_above(&mut self, plane: &CleavePlane, first: u32, crossed: &[u32], pivot: Option<V>) -> usize {
        // (the sheet and the pivot are in the world's own cells, `Origin`: each body's place is told to them)
        let o = self.origin;
        let upper: Vec<usize> = (0..self.list.len())
            .filter(|&i| {
                let b = &self.list[i];
                (b.id >= first || crossed.contains(&b.id)) && b.live.is_none() && plane.side(o.told(b.pos)) > 0.0
            })
            .collect();
        if upper.is_empty() {
            return 0;
        }
        // What it turns about is counted as the bodies' places are: from the origin, not the world's first cell.
        let near_cut: Vec<V> = upper.iter().map(|&i| self.list[i].pos).filter(|&p| plane.side(o.told(p)) < 12.0).collect();
        let pool: Vec<V> = if near_cut.is_empty() { upper.iter().map(|&i| self.list[i].pos).collect() } else { near_cut };
        let pivot = pivot.map(|p| o.heard(p)).unwrap_or_else(|| scale(pool.iter().fold([0.0; 3], |s, p| add(s, *p)), 1.0 / pool.len() as f32));
        let age = self.cleave_clock - plane.at;
        let hold = if age <= 0.0 { 1.0 } else { (1.0 - age).max(0.35) };
        let due = 0.2 + hold;
        for (_, h) in &mut self.hangs {
            let left = h.snap_dur + h.hang_dur - h.elapsed;
            if left < due {
                h.hang_dur += due - left;
            }
        }
        for &i in &upper {
            // What sleeps with it or on it wakes before it is lifted from under it (sleep.rs, #370): it is out of the
            // list while it hangs (`take_held`), where no step would wake the rest of its island.
            self.lets_go(i);
            let b = &mut self.list[i];
            let r = sub(b.pos, pivot);
            let mut vel = add(scale(plane.slide, CLEAVE_SLIDE), cross(plane.spin, r));
            vel[1] += CLEAVE_HOP;
            b.rouse();
            (b.vel, b.spin) = ([0.0; 3], [0.0; 3]);
            let hang = CleaveHang { hang_dur: hold, ..CleaveHang::new(b.pos, plane.lift, vel, plane.spin) };
            let id = b.id;
            self.hangs.retain(|h| h.0 != id);
            self.hangs.push((id, hang));
        }
        upper.len()
    }

    /// How much a cut still has to do: pieces being gathered, and fine boxes waiting.
    pub fn cleave_waiting(&self) -> usize {
        self.lifting.len() + self.cleave_boxes.len()
    }

    /// What still needs the wall's clock (`hang_tick`): bodies held in the air or in orbit, and what a cut has yet to lift.
    pub fn hanging(&self) -> usize {
        self.hangs.len() + self.orbits.len() + self.cleave_waiting()
    }
}

/// What a flood from a cut found held by nothing (`Bodies::cleave_flood`): its blocks, the blocks across a kerf from
/// it (each with the sheet and the side the piece is on), the box of cells round it, and whether it is too big or too
/// tall to come away whole.
struct Flooded {
    blocks: Vec<[i32; 3]>,
    across: Vec<([i32; 3], u8, bool)>,
    lo: [i32; 3],
    hi: [i32; 3],
    tall: bool,
}

/// The middle of a block (`support::BLOCK` cells a side) at block coordinates `b`.
#[inline]
fn block_mid(b: [i32; 3]) -> V {
    [(b[0] * 4 + 2) as f32, (b[1] * 4 + 2) as f32, (b[2] * 4 + 2) as f32]
}

/// Whether two touching blocks of these kinds hold one another: leaves only to leaves, wood and the ground.
#[inline]
fn joins(a: Kind, b: Kind) -> bool {
    let leafy = |k: Kind| material(k) == LEAVES;
    let carries_leaves = |k: Kind| leafy(k) || material(k) == WOOD || support::is_ground(k);
    !(leafy(a) && !carries_leaves(b) || leafy(b) && !carries_leaves(a))
}

/// A piece a flood found (`Flooded`), as it is to be gathered: its blocks by sector, each with the sheet whose kerf it
/// straddles (if any) and the side of it the piece is on; the blocks across a kerf from it, for their cells on its side.
fn lifting(piece: Flooded, marks: &Map<[i32; 3], u32>, planes: Vec<CleavePlane>, plane: usize) -> Lifting {
    let id = marks.get(&piece.blocks[0]).copied().unwrap_or(u32::MAX);
    let mut by_sector: Map<[i32; 3], Vec<([i32; 3], Option<(u8, bool)>)>> = Map::default();
    for &b in &piece.blocks {
        let m = block_mid(b);
        let near = planes.iter().position(|p| p.straddles(m, 4.0)).map(|p| (p as u8, planes[p].side(m) > 0.0));
        by_sector.entry([b[0] >> 4, b[1] >> 4, b[2] >> 4]).or_default().push((b, near));
    }
    let mut across = piece.across;
    across.sort_unstable();
    across.dedup_by_key(|a| a.0);
    for (b, p, over) in across {
        if marks.get(&b) != Some(&id) {
            by_sector.entry([b[0] >> 4, b[1] >> 4, b[2] >> 4]).or_default().push((b, Some((p, over))));
        }
    }
    let mut sectors: Vec<([i32; 3], Vec<([i32; 3], Option<(u8, bool)>)>)> = by_sector.into_iter().collect();
    sectors.sort_unstable_by_key(|s| (s.0[1], s.0[2], s.0[0]));
    Lifting {
        planes,
        plane,
        sectors,
        next: 0,
        parts: Map::default(),
        vor: VoronoiGrid::new(LIFT_PART),
        cells: 0,
        low: [i32::MAX; 3],
        high: [i32::MIN; 3],
        ready: Vec::new(),
        edits_at: 0,
        pivot: None,
    }
}

/// The turn nearest to `q` that keeps the world's axes on the body's, and whether `q` was within a few degrees of it.
pub(crate) fn squared(q: Q) -> (Q, bool) {
    // Where the body's axes point, each snapped to the nearest of the world's.
    let axes = [turn(q, [1.0, 0.0, 0.0]), turn(q, [0.0, 1.0, 0.0]), turn(q, [0.0, 0.0, 1.0])];
    let snap = |v: V| {
        let a = if v[0].abs() >= v[1].abs() && v[0].abs() >= v[2].abs() { 0 } else if v[1].abs() >= v[2].abs() { 1 } else { 2 };
        let mut s = [0.0f32; 3];
        s[a] = v[a].signum();
        (s, v[a].abs())
    };
    let (x, cx) = snap(axes[0]);
    let (y, cy) = snap(axes[1]);
    let z = cross(x, y);
    // Within about eight degrees on both, and the two snapped axes square to one another.
    if cx < 0.99 || cy < 0.99 || dot(z, z) < 0.5 {
        return (q, false);
    }
    // The quaternion of the matrix whose columns are x, y, z.
    let m = [[x[0], y[0], z[0]], [x[1], y[1], z[1]], [x[2], y[2], z[2]]];
    let trace = m[0][0] + m[1][1] + m[2][2];
    let out = if trace > 0.0 {
        let s = (trace + 1.0).sqrt() * 2.0;
        [(m[2][1] - m[1][2]) / s, (m[0][2] - m[2][0]) / s, (m[1][0] - m[0][1]) / s, s / 4.0]
    } else if m[0][0] > m[1][1] && m[0][0] > m[2][2] {
        let s = (1.0 + m[0][0] - m[1][1] - m[2][2]).sqrt() * 2.0;
        [s / 4.0, (m[0][1] + m[1][0]) / s, (m[0][2] + m[2][0]) / s, (m[2][1] - m[1][2]) / s]
    } else if m[1][1] > m[2][2] {
        let s = (1.0 + m[1][1] - m[0][0] - m[2][2]).sqrt() * 2.0;
        [(m[0][1] + m[1][0]) / s, s / 4.0, (m[1][2] + m[2][1]) / s, (m[0][2] - m[2][0]) / s]
    } else {
        let s = (1.0 + m[2][2] - m[0][0] - m[1][1]).sqrt() * 2.0;
        [(m[0][2] + m[2][0]) / s, (m[1][2] + m[2][1]) / s, s / 4.0, (m[1][0] - m[0][1]) / s]
    };
    (out, true)
}

#[cfg(test)]
mod tests {
    /// The box of rows of finer cells that end at the last whole number: its high corner is past its low one.
    #[test]
    fn the_box_of_fine_rows_at_the_end_of_the_numbers() {
        let edits = crate::read_edits(&[3, 1, 2147483646, 2147483647, 0, 0, 0x0509, 4, 1, i32::MIN, i32::MIN + 9, i32::MAX, i32::MIN, 1]);
        assert_eq!(super::reach(&edits[0]), ([536870911, 0, 0], [536870912, 1, 1]));
        assert_eq!(super::reach(&edits[1]), ([-268435456, 268435455, -268435456], [-268435454, 268435456, -268435455]));
    }

    use super::*;
    use crate::kinds::{BRICK, CONCRETE, OWN, kind};

    /// A street: flat, hard, nothing over it.
    const X: i32 = 700;
    const Z: i32 = 4070;

    fn block(size: [usize; 3], k: Kind) -> Vec<Kind> {
        vec![k; size[0] * size[1] * size[2]]
    }

    fn has_record(out: &[u32], tag: u32, id: u32) -> bool {
        let mut i = 0;
        while i < out.len() {
            if out[i] == tag && out[i + 2] == id { return true; }
            i += 2 + out[i + 1] as usize;
        }
        false
    }

    #[test]
    fn car_survives_oblique_wall_scrape_and_moderate_bump() {
        for glance in [true, false] {
            let mut bodies = Bodies::new();
            let low = living::tests::level(&mut bodies);
            if glance {
                let z = low[2] + 22;
                let wall: Vec<Run> = (2400..2432).map(|y|
                    Run { x0: low[0] - 20, x1: low[0] + 200, y, z, kind: kind(crate::kinds::STEEL, OWN) }).collect();
                bodies.ground.push(Edit::Runs(wall), false, None);
            } else {
                living::tests::car(&mut bodies, [low[0] + 52, low[1], low[2]]);
            }
            let id = living::tests::car(&mut bodies, low);
            // 76 km/h oblique scrape, or a 54 km/h bump into another car that can give way.
            bodies.kick(id, if glance { [195.0, 0.0, 80.0] } else { [150.0, 0.0, 0.0] });
            let out = living::tests::run(&mut bodies, 0.25, id, [1.0, 0.0, 0.0]);
            assert!(has_record(&out, STRUCK, id) || (!glance && has_record(&out, STRUCK, 1)), "collision must be told");
            assert!(!has_record(&out, BROKE, id));
            let b = living::tests::the(&bodies, id);
            eprintln!("glance={glance}: velocity={:?}, wear={}, jolt={}", b.vel, b.wear, b.live.as_ref().unwrap().jolt);
            assert!(b.live.is_some() && b.wear < 1.0);
            assert!(b.wear > 0.0, "a substantial bump consumes some chassis integrity");
            if glance { assert!(b.vel[0] > 160.0, "a glance keeps forward momentum: {:?}", b.vel); }
            assert!(bodies.drive(id, -1.0, 0.5, 0.0, false, false), "still drivable");
        }
    }

    #[test]
    fn chassis_wear_accumulates_but_curb_chatter_does_not() {
        let mut b = Body::new(1, block([4, 4, 4], kind(crate::kinds::STEEL, OWN)), [4, 4, 4], [0; 3]);
        for _ in 0..1000 { assert!(!b.crumple(30.0, 120.0)); }
        assert_eq!(b.wear, 0.0);
        assert!(!b.crumple(125.0, 120.0), "one blow above the former binary threshold is survivable");
        let mut failed = false;
        for _ in 0..10 { failed |= b.crumple(125.0, 120.0); }
        assert!(failed && b.wear == 1.0, "repeated severe blows exhaust the chassis");
        b.wear = 0.0;
        assert!(b.crumple(145.0, 120.0), "a catastrophic blow fails a fresh chassis");
    }

    #[test]
    fn repeated_survivable_collisions_eventually_break_the_chassis() {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let id = living::tests::car(&mut bodies, low);
        let origin = living::tests::spot(&bodies, id);
        let mut previous = 0.0;
        for hit in 0..20 {
            let x = low[0] + 50;
            let wall: Vec<Run> = (2400..2432).flat_map(|y| (low[2] - 8..low[2] + 30)
                .map(move |z| Run { x0: x, x1: x + 2, y, z, kind: kind(crate::kinds::STEEL, OWN) })).collect();
            bodies.ground.push(Edit::Runs(wall), false, None);
            assert!(bodies.place(id, origin, [0.0, 0.0, 0.0, 1.0]));
            bodies.kick(id, [100.0, 0.0, 0.0]);
            let out = living::tests::run(&mut bodies, 0.25, id, [1.0, 0.0, 0.0]);
            if has_record(&out, BROKE, id) {
                assert!(hit > 0, "a fresh chassis survives this blow");
                return;
            }
            let b = living::tests::the(&bodies, id);
            assert!(b.wear > previous && b.live.as_ref().unwrap().jolt < 144.0);
            previous = b.wear;
        }
        panic!("repeated collisions never exhausted chassis integrity");
    }

    #[test]
    fn overturned_car_recovers_onto_wheels_with_steering_input() {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let id = living::tests::car(&mut bodies, low);
        let pos = living::tests::spot(&bodies, id);
        // Flip the car completely upside down (180 degrees around X) resting on the road.
        assert!(bodies.place(id, [pos[0], low[1] as f32 + 5.5, pos[2]], [1.0, 0.0, 0.0, 0.0]));
        let _ = living::tests::run(&mut bodies, 0.5, id, [0.0, 0.0, 0.0]);
        let before_up = turn(living::tests::the(&bodies, id).rot, [0.0, 1.0, 0.0])[1];
        assert!(before_up < -0.5, "car should start resting upside down (up.y={before_up})");
        // Steer to right the overturned car.
        let _ = living::tests::run(&mut bodies, 2.5, id, [0.0, 1.0, 0.0]);
        let after = living::tests::the(&bodies, id);
        let after_up = turn(after.rot, [0.0, 1.0, 0.0])[1];
        assert!(after_up > 0.85, "overturned car must roll back onto its wheels when steered (up.y={after_up})");
        assert!(after.live.as_ref().unwrap().on >= 2, "recovered car should land on its wheels");
    }

    #[test]
    fn shattered_vehicle_shards_pass_to_dust_and_extinguish_lamps() {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let id = living::tests::car(&mut bodies, low);
        // Put glowing headlight LAMP voxels on the car chassis before shattering.
        let idx = bodies.list.iter().position(|b| b.id == id).unwrap();
        let mut lit = 0;
        for cell in &mut bodies.list[idx].cells {
            if *cell != 0 && lit < 8 {
                *cell = kind(crate::kinds::LAMP, OWN);
                lit += 1;
            }
        }
        let edits_before = bodies.ground.edits.len();
        let whole = bodies.list.remove(idx);
        bodies.shatter(whole);
        assert!(!bodies.list.is_empty(), "shattered vehicle should spawn tumbling shards");
        for shard in &bodies.list {
            assert!(shard.passing, "vehicle wreck shards must be marked passing so they never bake into roads");
            assert!(
                !shard.cells.iter().any(|&c| material(c) == crate::kinds::LAMP),
                "vehicle wreck shards must extinguish LAMP voxels"
            );
        }
        // Advance until all shards come to rest and verify zero permanent road edits were baked.
        for _ in 0..400 {
            bodies.advance(0.05);
            if bodies.list.is_empty() {
                break;
            }
        }
        assert!(bodies.list.is_empty(), "passing vehicle shards should settle into dust and clear");
        assert_eq!(
            bodies.ground.edits.len(),
            edits_before,
            "shattered vehicle shards must not bake static voxel debris into the road"
        );
    }

    #[test]
    fn crash_fragments_have_bounded_points_and_small_debris_becomes_dust() {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let id = living::tests::car(&mut bodies, low);
        let whole = bodies.list.pop().unwrap();
        bodies.shatter(whole);
        assert!(has_record(&bodies.out, BROKE, id));
        assert!(bodies.list.iter().all(|b| b.points.len() <= 48 && (b.count >= 80 || b.lump)));
        while bodies.list.len() < DEBRIS {
            bodies.list.push(Body::new(bodies.next, block([4, 4, 4], kind(BRICK, OWN)), [4, 4, 4], low));
            bodies.next += 1;
        }
        let whole = Body::new(bodies.next, block([5, 5, 5], kind(BRICK, OWN)), [5, 5, 5], low);
        bodies.out.clear();
        bodies.shatter(whole);
        assert_eq!(bodies.list.len(), DEBRIS, "small pieces do not expand a crowded debris field");
        assert!(bodies.out.windows(2).any(|w| w == [DUST, 5]));
    }

    #[test]
    fn crush_release_reaches_above_impact_and_respects_total_fragment_budget() {
        let mut bodies = Bodies::new();
        // A floating brick block entirely above the hit. A short box with the old -48 y offset misses it.
        let at = [760, 2410, 4055];
        let rows: Vec<Run> = (at[1]..at[1] + 5).flat_map(|y| (at[2] - 4..at[2] + 5)
            .map(move |z| Run { x0: at[0] - 4, x1: at[0] + 5, y, z, kind: kind(BRICK, OWN) })).collect();
        bodies.ground.push(Edit::Runs(rows), false, None);
        bodies.crush(at, 9000.0, true); // radius two, smallest support scan
        for _ in 0..12 {
            if bodies.support_jobs.is_empty() { break; }
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        assert!(bodies.support_jobs.is_empty(), "crush release job must finish within 0.2 s");
        assert!(!bodies.ground.solid(at[0], at[1] + 4, at[2]), "unsupported brick above the crater releases");
        assert!(bodies.list.len() <= CRASH_LUMPS);
        assert!(bodies.list.iter().all(|b| b.points.len() <= LUMP_POINTS && (b.count >= 40 || b.passing)));
    }

    #[test]
    fn crush_severing_tall_street_tree_releases_upper_trunk_and_canopy() {
        let mut bodies = Bodies::new();
        // Ground slab at y = 2400 with a 10 m tall street tree (trunk y = 2401..2475, canopy y = 2470..2500).
        let cx = 760;
        let cz = 4055;
        let mut rows: Vec<Run> = Vec::new();
        for z in cz - 20..=cz + 20 {
            rows.push(Run { x0: cx - 20, x1: cx + 21, y: 2400, z, kind: kind(CONCRETE, OWN) });
        }
        for y in 2401..2476 {
            for z in cz - 1..=cz + 1 {
                rows.push(Run { x0: cx - 1, x1: cx + 2, y, z, kind: kind(WOOD, OWN) });
            }
        }
        for y in 2470..2500 {
            for z in cz - 8..=cz + 8 {
                rows.push(Run { x0: cx - 8, x1: cx + 9, y, z, kind: kind(LEAVES, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(rows), false, None);
        // Vehicle hits the base of the trunk at y = 2410.
        bodies.crush([cx, 2410, cz], 500_000.0, true);
        for _ in 0..12 {
            if bodies.support_jobs.is_empty() { break; }
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        assert!(bodies.support_jobs.is_empty(), "tree crush release job must finish within 0.2 s");
        assert!(!bodies.ground.solid(cx, 2450, cz), "severed upper tree trunk must not remain floating in mid-air");
        assert!(!bodies.ground.solid(cx, 2485, cz), "severed tree canopy must not remain floating in mid-air");
        assert!(bodies.list.len() <= CRASH_LUMPS);
    }

    /// Run alone on the target machine: cargo test --release car_crash_step_time -- --ignored --nocapture.
    /// Wall rebuilds/spawns are outside the timer; every advance, including collision and settlement, is inside.
    #[test]
    #[ignore = "wall-clock budget: run alone, not beside the rest of the suite"]
    fn car_crash_step_time_stays_within_60fps_budget() {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let mut times = Vec::new();
        let (mut peak, mut hits, mut broken) = (0, 0, 0);
        for crash in 0..12 {
            let x = low[0] + 110;
            let wall: Vec<Run> = (2399..2432).flat_map(|y| (low[2] - 8..low[2] + 30)
                .map(move |z| Run { x0: x, x1: x + 2, y, z, kind: kind(BRICK, OWN) })).collect();
            bodies.ground.push(Edit::Runs(wall), false, None);
            if crash % 2 == 1 {
                living::tests::car(&mut bodies, [low[0] + 60, low[1], low[2]]);
            }
            let id = living::tests::car(&mut bodies, low);
            bodies.kick(id, [if crash % 3 == 0 { 110.0 } else { 220.0 }, 0.0, 0.0]);
            for _ in 0..90 {
                bodies.drive(id, 1.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                let start = std::time::Instant::now();
                bodies.advance(1.0 / 60.0);
                times.push(start.elapsed().as_secs_f64() * 1000.0);
                peak = peak.max(bodies.list.len());
                let mut i = 0;
                while i < bodies.out.len() {
                    hits += (bodies.out[i] == STRUCK) as usize;
                    broken += (bodies.out[i] == BROKE) as usize;
                    i += 2 + bodies.out[i + 1] as usize;
                }
            }
            bodies.vanish(id);
        }
        times.sort_by(f64::total_cmp);
        let (p50, p95, max) = (times[times.len() / 2], times[times.len() * 95 / 100], times[times.len() - 1]);
        eprintln!("crash advance ms p50={p50:.3} p95={p95:.3} max={max:.3}; peak bodies={peak}, hits={hits}, broke={broken}, crushes={}", bodies.crushes);
        assert!(hits >= 12 && broken > 0 && bodies.crushes > 0, "must exercise collisions and destruction");
        assert!(peak <= 128, "pileup has {peak} bodies");
        assert!(p95 < 5.0 && max < 16.0, "crash advance exceeded the 60 FPS budget");
    }

    /// A sector all of one kind is still there to read when 4,096 others have been asked about since the last
    /// clearing out: the clearing out dropped the very sector that was being read (#264).
    /// Where a body's middle of mass is in the world, to more places than an `f32` of the world's cells holds.
    fn place(bodies: &Bodies, id: u32) -> [f64; 3] {
        bodies.place_of(bodies.list.iter().find(|b| b.id == id).unwrap())
    }

    /// How far a block in the air goes along x and z in one second of steps, let go at `low` going `speed` along both.
    fn flown(low: [i32; 3], speed: f32) -> [f64; 2] {
        // Explicitly sets/tests automatic origin centering itself (#350).
        let mut bodies = Bodies::with_unshifted_origin();
        // Free whatever `ORIGIN_HELD` says: this is about where it goes.
        bodies.fixed = false;
        let size = [2, 2, 2];
        let mut body = Body::new(1, block(size, kind(CONCRETE, OWN)), size, low).seat(bodies.origin);
        body.vel = [speed, 0.0, speed];
        bodies.list.push(body);
        let from = place(&bodies, 1);
        let mut steps = 0;
        for _ in 0..120 {
            bodies.advance(STEP);
            steps += bodies.steps;
        }
        assert_eq!(steps, 120, "a second is 120 steps");
        let to = place(&bodies, 1);
        assert!((from[1] - to[1] - 49.4).abs() < 0.5, "it fell freely, and met nothing: {} cells", from[1] - to[1]);
        [to[0] - from[0], to[2] - from[2]]
    }

    /// Slow things move as far in San Francisco as they do by the world's first cell (#321). The city stands half a
    /// million cells out along x and z, where an `f32` of the world's cells holds a sixteenth of a cell along z and a
    /// thirty-second along x: a step of anything slower than 3.75 cells a second was rounded away there, and what was
    /// faster went in jumps of 7.5.
    #[test]
    fn slow_things_move_as_far_in_san_francisco_as_at_the_first_cell() {
        // Where someone arrives (engine/sf/realm.json), and high enough over it to fall for a second.
        let (sf, near) = ([516_466, 3000, 664_022], [8, 3000, 8]);
        for speed in [2.0, 3.0, 5.0, 10.0] {
            let (there, here) = (flown(sf, speed), flown(near, speed));
            if std::env::var("WATCH").is_ok() {
                eprintln!("{speed} cells/s: in San Francisco {there:?}, by the first cell {here:?}");
            }
        }
        for speed in [2.0, 3.0, 5.0, 10.0] {
            let (there, here) = (flown(sf, speed), flown(near, speed));
            for (a, name) in ["x", "z"].into_iter().enumerate() {
                assert!((here[a] - speed as f64).abs() < 1e-3, "at {speed} cells/s by the first cell it went {} along {name}", here[a]);
                assert!((there[a] - here[a]).abs() < 1e-3, "at {speed} cells/s in San Francisco it went {} along {name}, and {} by the first cell", there[a], here[a]);
            }
        }
    }

    /// A ragdoll at rest no more holds the origin than a body asleep does (#321). Someone struck down by the arrival
    /// cell lies still; then what is awake is 140,000 cells away along the street, and there a ball going 0.2 cells a
    /// second goes 0.2 cells in a second. While every ragdoll counted as awake, the origin stayed halfway between,
    /// where an `f32` holds a 128th of a cell, and the ball went nowhere.
    #[test]
    fn a_ragdoll_at_rest_does_not_hold_the_origin() {
        use crate::ragdoll::BoneId;
        let sf = [516_466, 664_022];
        let g = city::ground(sf[0], sf[1]);
        // Struck as a blow knocks someone down, and as a blade cuts a limb off.
        for (impulse, cut) in [([900.0, 500.0, 300.0], 0.0), ([700.0, 400.0, -300.0], 400.0)] {
            // Explicitly sets/tests automatic origin centering itself (#350).
            let mut bodies = Bodies::with_unshifted_origin();
            // Free whatever `ORIGIN_HELD` says: this is about where it goes.
            bodies.fixed = false;
            let limp = bodies.ragdoll_spawn([sf[0] as f32, (g + 1) as f32, sf[1] as f32], 0.0);
            assert!(bodies.ragdoll_hit(limp, BoneId::Chest.index() as u32, impulse, cut));
            for _ in 0..600 {
                bodies.advance(1.0 / 60.0);
            }
            let far = [(sf[0] + 140_000) as f32, 3000.0, sf[1] as f32];
            bodies.throw_ball(far, [0.2, 0.0, 0.2], 1, kind(CONCRETE, OWN));
            let id = bodies.list.last().unwrap().id;
            let from = place(&bodies, id);
            for _ in 0..60 {
                bodies.advance(1.0 / 60.0);
            }
            let to = place(&bodies, id);
            let went = [to[0] - from[0], to[2] - from[2]];
            assert!(went.iter().all(|w| (w - 0.2).abs() < 1e-3), "cut {cut}: at 0.2 cells/s it went {went:?}, counted from {:?}", bodies.origin);
        }
    }

    /// The dust a cut through the street throws up rises from the cut (#321): each puff is the middle of a chunk of
    /// the kerf's cells, which in San Francisco an `f32` summed tens of cells off.
    #[test]
    fn a_cut_in_san_francisco_throws_its_dust_up_from_the_cut() {
        let (x, z) = (516_466, 664_022);
        let g = city::ground(x, z);
        let mut bodies = Bodies::new();
        // Free whatever `ORIGIN_HELD` says: this is about where it goes.
        bodies.fixed = false;
        let eye = [x as f32 + 0.5, (g + 4) as f32, z as f32 + 0.5];
        // A sheet across x, from the eye along the street and down into the ground.
        bodies.out.clear();
        bodies.cleave_wedge(eye, [1.0, 0.0, 0.0], [0.0, 0.0, 1.0], [0.0, -1.0, 0.0], 1.2, 300.0, [0.0; 3]);
        let (mut i, out, mut puffs, mut worst) = (0, &bodies.out, 0, 0.0f32);
        while i < out.len() {
            let (tag, n) = (out[i], out[i + 1] as usize);
            if tag == DUST {
                for k in (i + 2..i + 2 + n).step_by(5) {
                    worst = worst.max((f32::from_bits(out[k]) - eye[0]).abs());
                    puffs += 1;
                }
            }
            i += 2 + n;
        }
        assert!(puffs > 0, "the cut threw up dust");
        assert!(worst <= KERF + 0.5, "a puff rose {worst} cells from the sheet; the kerf is {} across", 2.0 * KERF);
    }

    /// A ragdoll at rest wakes when it is struck, and when the ground under it is blown away (and falls); two that
    /// lie on each other rest together; and each is let go `RAGDOLL_RETIRE` after it was last struck, when nobody
    /// draws it any more.
    #[test]
    fn ragdolls_at_rest_wake_rest_together_and_are_let_go() {
        use crate::ragdoll::BoneId;
        let (x, z) = (X + 20, Z + 40);
        let g = city::ground(x, z);
        let mut bodies = Bodies::new();
        let feet = [x as f32, (g + 1) as f32, z as f32];
        let (a, b) = (bodies.ragdoll_spawn(feet, 0.0), bodies.ragdoll_spawn(add(feet, [3.0, 0.0, 0.0]), 0.0));
        let chest = BoneId::Chest.index() as u32;
        assert!(bodies.ragdoll_hit(a, chest, [600.0, 300.0, 0.0], 0.0) && bodies.ragdoll_hit(b, chest, [-600.0, 300.0, 0.0], 0.0));
        let run = |bodies: &mut Bodies, s: f32| for _ in 0..(s * 60.0) as usize { bodies.advance(1.0 / 60.0) };
        run(&mut bodies, 8.0);
        assert!(bodies.ragdolls.iter().all(|r| r.resting()), "the two came to rest");
        assert_eq!(bodies.busy(), 0, "nothing at rest keeps the solver going");
        // Struck again, the first wakes and the second sleeps on.
        assert!(bodies.ragdoll_hit(a, chest, [0.0, 400.0, 0.0], 0.0));
        assert!(!bodies.ragdolls[0].resting() && bodies.ragdolls[1].resting());
        run(&mut bodies, 8.0);
        assert!(bodies.ragdolls.iter().all(|r| r.resting()), "the two came to rest again");
        // The street under the second is dug out 21 s after it was struck, past `RAGDOLL_QUIET_MOST`: it wakes,
        // and falls.
        run(&mut bodies, 5.0);
        let pelvis = |bodies: &Bodies, i: usize| bodies.origin.world(bodies.ragdolls[i].ragdoll.bones[BoneId::Pelvis.index()].pos);
        let before = pelvis(&bodies, 1);
        let c = bodies.origin.cell(bodies.ragdolls[1].ragdoll.bones[BoneId::Pelvis.index()].pos);
        let hole = (c[1] - 12..c[1]).flat_map(|y| (c[2] - 14..c[2] + 14).map(move |z| Run { x0: c[0] - 14, x1: c[0] + 14, y, z, kind: 0 }));
        bodies.change(hole.collect());
        assert!(!bodies.ragdolls[1].resting(), "what it lay on was dug out");
        run(&mut bodies, 1.0);
        assert!(before[1] - pelvis(&bodies, 1)[1] > 1.0, "it fell into the hole: {before:?} to {:?}", pelvis(&bodies, 1));
        // Each is let go 30 s after it was last struck: the second, struck first, at 30 s, and the first at 38.
        run(&mut bodies, 8.5);
        assert_eq!(bodies.ragdolls.iter().map(|r| r.id).collect::<Vec<_>>(), vec![a], "the second was let go 30 s after it was struck");
        run(&mut bodies, 8.0);
        assert!(bodies.ragdolls.is_empty(), "and so was the first");
        assert!(!bodies.ragdoll_hit(a, chest, [0.0, 400.0, 0.0], 0.0), "a ragdoll let go is not there to strike");
    }

    /// A blow on a bone already cut off is no blow (#321): it does not wake the ragdoll, nor put off its being let go.
    /// A shockwave aims at the chest, which a blade has often taken, and kept everyone it cut awake 30 s more.
    #[test]
    fn a_blow_on_a_bone_cut_off_neither_wakes_nor_keeps_a_ragdoll() {
        use crate::ragdoll::BoneId;
        let (x, z) = (X + 20, Z + 40);
        let mut bodies = Bodies::new();
        let id = bodies.ragdoll_spawn([x as f32, (city::ground(x, z) + 1) as f32, z as f32], 0.0);
        let chest = BoneId::Chest.index() as u32;
        assert!(bodies.ragdoll_hit(id, chest, [700.0, 400.0, -300.0], 400.0), "the blade cuts the chest away");
        let run = |bodies: &mut Bodies, s: f32| for _ in 0..(s * 60.0) as usize { bodies.advance(1.0 / 60.0) };
        run(&mut bodies, 25.0);
        assert!(bodies.ragdolls[0].resting(), "it came to rest");
        assert!(!bodies.ragdoll_hit(id, chest, [0.0, 400.0, 0.0], 0.0), "the chest is not there to strike");
        assert!(bodies.ragdolls[0].resting() && bodies.busy() == 0, "and it rests on");
        run(&mut bodies, 5.5);
        assert!(bodies.ragdolls.is_empty(), "it is let go 30 s after the blade, not 30 s after the blow that missed");
    }

    /// A ragdoll let go wakes what rests on it or against it (#321): someone who got up from a light blow left their
    /// standing ragdoll behind, and one knocked onto it slept in the air when it went.
    #[test]
    fn a_ragdoll_let_go_wakes_the_one_resting_against_it() {
        use crate::ragdoll::BoneId;
        let (x, z) = (X + 20, Z + 40);
        let g = city::ground(x, z);
        let mut bodies = Bodies::new();
        let feet = [x as f32, (g + 1) as f32, z as f32];
        let (a, b) = (bodies.ragdoll_spawn(feet, 0.0), bodies.ragdoll_spawn(add(feet, [3.0, 0.0, 0.0]), 0.0));
        let chest = BoneId::Chest.index() as u32;
        assert!(bodies.ragdoll_hit(a, chest, [600.0, 300.0, 0.0], 0.0) && bodies.ragdoll_hit(b, chest, [-600.0, 300.0, 0.0], 0.0));
        for _ in 0..8 * 60 {
            bodies.advance(1.0 / 60.0);
        }
        assert!(bodies.ragdolls.iter().all(|r| r.resting()), "the two came to rest");
        let ((alo, ahi), (blo, bhi)) = (bodies.ragdolls[0].bounds(), bodies.ragdolls[1].bounds());
        assert!((0..3).all(|k| alo[k] <= bhi[k] + 1.0 && ahi[k] + 1.0 >= blo[k]), "the two lie against each other");
        // The second is let go now: the first, which lay against it, wakes.
        bodies.ragdolls[1].since_struck = RAGDOLL_RETIRE;
        bodies.advance(1.0 / 60.0);
        assert_eq!(bodies.ragdolls.iter().map(|r| r.id).collect::<Vec<_>>(), vec![a], "the second was let go");
        assert!(!bodies.ragdolls[0].resting(), "and the first, which lay against it, woke");
    }

    /// A ragdoll still falling is not stopped in the air when `RAGDOLL_QUIET_MOST` has gone by (#321): one knocked
    /// off a height that takes longer than that to fall is still falling, not frozen where it was.
    #[test]
    fn a_ragdoll_still_falling_is_not_stopped_in_the_air() {
        use crate::ragdoll::BoneId;
        let (x, z) = (X + 20, Z + 40);
        let mut bodies = Bodies::new();
        let id = bodies.ragdoll_spawn([x as f32, (city::ground(x, z) + 6000) as f32, z as f32], 0.0);
        assert!(bodies.ragdoll_hit(id, BoneId::Chest.index() as u32, [600.0, 300.0, 0.0], 0.0));
        for _ in 0..21 * 60 {
            bodies.advance(1.0 / 60.0);
        }
        let r = &bodies.ragdolls[0];
        let fall = -r.ragdoll.bones[BoneId::Pelvis.index()].vel[1];
        assert!(!r.resting() && fall > 100.0, "21 s on it is still falling: resting {}, {fall} cells a second", r.resting());
    }

    /// A ball that bounces on and stays whole goes the same wherever places are counted from, as nearly as it goes the
    /// same at one origin when it is started a hair off (#335, #354's review). A steel ball is thrown at a car that
    /// is driving, comes off its side and its roof, and goes on down the street corner over corner: eight times it
    /// lands and leaves again in two and a half seconds, and it does not break.
    ///
    /// What was found. Two runs of one scene differ between origins by rounding and nothing else: a place is as
    /// coarse as an `f32` is at its distance from the origin. That is a start a hair off, and every landing of a small
    /// body on its corners makes it more: at one origin, a ball started 0.0001 cells along z ends 0.02 cells away,
    /// one started 0.001 ends 0.09 away (back) or 0.2 (on), and one started 0.001 higher ends nine cells away. So the
    /// bound is not one on rounding. It is: no origin that the solver may be at moves the ball as far as a
    /// thousandth of a cell along its way does (within `NEAR` and as far again a place is 0.00006 cells coarse;
    /// measured, such origins end 0.0007 to 0.017 cells apart), and none by a tenth of a cell.
    ///
    /// With the origin held at the world's first cell, 4,100 cells off, as only a test can have it, places are
    /// 0.0005 cells coarse: a ball in flight at 160 cells a second is put 0.33 of that too far at every step (0.02
    /// cells a second), is 0.005 cells off after a second, and ends half a cell away. That is held to the cell and a
    /// half everything in the scene below is.
    ///
    /// Not this, and not mended: a ball thrown from a whole cell at four thirds of a cell a step, not turning, has
    /// its points on the faces of cells every third step, and which cell such a point is in is the last bit of its
    /// place. With no car in its way this ball first lands in such a step, and it then ends 13 cells away for a
    /// start 0.00001 cells off, or for an origin 64 cells off (measured). That is #390, and the test after this one
    /// is its bar. A touch is found only once a point is in a cell, a step at a time, 1.3 cells apart at this speed:
    /// nothing sweeps the way between (rigid-bodies, rule 11).
    #[test]
    fn a_ball_that_bounces_and_stays_whole_goes_the_same_wherever_places_are_counted_from() {
        // `origin`: where places are counted from throughout, or nothing for wherever the solver puts it. `hops`: it
        // is moved before every call. `nudge`: how far off the ball is started.
        let scene = |origin: Option<[i32; 2]>, hops: bool, nudge: V| {
            let ground = city::ground(X, Z);
            let mut bodies = Bodies::new();
            if let Some(o) = origin {
                bodies.fixed = true;
                bodies.recentre_on(Origin { x: o[0], z: o[1] });
            }
            bodies.next = 4;
            let car = living::tests::car(&mut bodies, [X - 10, ground + 1, Z + 30]);
            let (mut landings, mut touching) = (0, false);
            for frame in 0..150 {
                if hops {
                    let to = [[X + 300, Z - 400], [X, Z], [X - 500, Z + 500], [X + 64, Z + 64]][frame % 4];
                    bodies.recentre_on(Origin { x: to[0], z: to[1] });
                }
                if frame == 10 {
                    bodies.throw_ball([(X - 4) as f32, (ground + 8) as f32, (Z + 60) as f32], [0.0, 0.0, -160.0], 2, kind(crate::kinds::STEEL, OWN));
                    let b = bodies.list.last_mut().unwrap();
                    b.pos = add(b.pos, nudge);
                }
                bodies.drive(car, 1.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                if let Some(b) = bodies.list.iter().find(|b| b.id == 5) {
                    landings += (b.touched > 0 && !touching) as usize;
                    touching = b.touched > 0;
                }
            }
            let ball = bodies.list.iter().find(|b| b.id == 5).expect("the ball is whole at the end");
            assert_eq!(ball.count, 33, "and has lost none of its cells");
            (bodies.place_of(ball), landings)
        };
        let apart = |a: [f64; 3], b: [f64; 3]| (0..3).map(|k| (a[k] - b[k]).powi(2)).sum::<f64>().sqrt();
        let (free, landings) = scene(None, false, [0.0; 3]);
        assert!(landings >= 6, "the ball landed and left again {landings} times");
        // What a start a thousandth of a cell off along the way it is thrown comes to, at one origin.
        let hair = apart(free, scene(None, false, [0.0, 0.0, 1e-3]).0).min(apart(free, scene(None, false, [0.0, 0.0, -1e-3]).0));
        assert!(hair > 0.02, "started a thousandth of a cell off, the ball ends {hair:.4} cells away: it no longer makes a hair more at each landing, and the bounds below can be tighter");
        for (what, origin, hops) in [("held 64 cells off", Some([X + 64, Z + 64]), false), ("held 500 cells off", Some([X + 300, Z - 400]), false), ("held 700 cells off", Some([X - 500, Z + 500]), false), ("moved before every call", None, true)] {
            let (at, _) = scene(origin, hops, [0.0; 3]);
            let by = apart(free, at);
            assert!(by < 0.1 && by < hair, "with the origin {what} the ball ends {by:.4} cells from where it does with the origin free ({at:?} and {free:?}); a start a thousandth of a cell off ends {hair:.4} away");
        }
        let (at, _) = scene(Some([0, 0]), false, [0.0; 3]);
        assert!(apart(free, at) < 1.5, "with the origin held at the first cell the ball ends {:.3} cells from where it does with the origin free", apart(free, at));
    }

    /// The same ball with no car in its way: thrown from a whole cell at four thirds of a cell a step and not
    /// turning, its points are on the faces of cells every third step, and it first lands in such a step. Which cell
    /// a point on a face is in is the last bit of its place, which the origin changes: with the origin 64 cells off
    /// it ends three cells from where it does with the origin free (#390's bar: it fails today).
    #[test]
    #[ignore = "#390: a point on an exact cell face goes by the last bit of its place, so a ball thrown from a whole cell ends 3 cells apart between origins 64 cells apart"]
    fn a_ball_thrown_from_a_whole_cell_goes_the_same_wherever_places_are_counted_from() {
        let scene = |origin: Option<[i32; 2]>| {
            let ground = city::ground(X, Z);
            let mut bodies = Bodies::new();
            if let Some(o) = origin {
                bodies.fixed = true;
                bodies.recentre_on(Origin { x: o[0], z: o[1] });
            }
            // The car is made and taken away again: with the origin free, places are counted from where it was.
            bodies.next = 4;
            let car = living::tests::car(&mut bodies, [X - 10, ground + 1, Z + 30]);
            assert!(bodies.vanish(car));
            for frame in 0..150 {
                if frame == 10 {
                    bodies.throw_ball([(X - 4) as f32, (ground + 8) as f32, (Z + 60) as f32], [0.0, 0.0, -160.0], 2, kind(crate::kinds::STEEL, OWN));
                }
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
            }
            bodies.list.iter().find(|b| b.id == 5).map(|b| bodies.place_of(b)).expect("the ball is whole at the end")
        };
        let (free, held) = (scene(None), scene(Some([X + 64, Z + 64])));
        let apart = (0..3).map(|k| (free[k] - held[k]).powi(2)).sum::<f64>().sqrt();
        assert!(apart < 0.1, "with the origin held 64 cells off the ball ends {apart:.3} cells from where it does with the origin free ({held:?} and {free:?})");
    }

    /// What the solver tells of a scene, and where its bodies end, are the same wherever places are counted from
    /// (#321): the same scene is run with the origin left at the world's first cell, and with it moved before every
    /// call, near and far (which every place kept has to follow, and every cell asked of the world has to allow for).
    /// A block is dropped on the street and lies down as cells; a car is driven, and struck by a ball; a plank hangs
    /// from the world by a rope; a ragdoll stands and is shot at; and something is held in orbit.
    #[test]
    fn a_scene_goes_the_same_wherever_places_are_counted_from() {
        let scene = |free: bool, hops: bool| {
            let ground = city::ground(X, Z);
            // Explicitly sets/tests Origin::default() vs free vs hopped origins itself (#350).
            let mut bodies = Bodies::with_unshifted_origin();
            bodies.fixed = !free;
            // The car first: with the origin free it is born with nothing awake, and places are counted from it.
            bodies.next = 4;
            let car = living::tests::car(&mut bodies, [X - 10, ground + 1, Z + 30]);
            assert_eq!((car, bodies.origin != Origin::default()), (4, free), "the origin goes to the first thing made, if it is free");
            let origin = bodies.origin;
            let size = [8, 4, 6];
            bodies.list.push(Body::new(1, block(size, kind(CONCRETE, OWN)), size, [X, ground + 12, Z]).seat(origin));
            let plank = [6, 1, 2];
            bodies.list.push(Body::new(2, block(plank, kind(crate::kinds::WOOD, OWN)), plank, [X + 40, ground + 60, Z]).seat(origin));
            bodies.list.push(Body::new(3, block([3, 3, 3], kind(crate::kinds::STEEL, OWN)), [3, 3, 3], [X - 30, ground + 1, Z + 8]).seat(origin));
            let hook = [(X + 43) as f32, (ground + 80) as f32, Z as f32 + 1.0];
            assert_ne!(bodies.add_rope(0, 2, hook, [(X + 43) as f32, (ground + 60) as f32 + 0.5, Z as f32 + 1.0], 20.0, 0.0), 0);
            let limp = bodies.ragdoll_spawn([(X + 20) as f32, (ground + 1) as f32, (Z + 40) as f32], 0.0);
            let (mut put, mut struck, mut ball) = (Vec::new(), 0, [0.0f64; 3]);
            for frame in 0..150 {
                if hops {
                    // Here, a few hundred metres off, and back by the first cell: every place kept has to follow.
                    // (No further: counted from across the city a place is coarse, which is what the origin is for.)
                    let to = [[X + 3000, Z - 2000], [X, Z], [0, 0], [X - 700, Z + 900]][frame % 4];
                    bodies.recentre_on(Origin { x: to[0], z: to[1] });
                }
                match frame {
                    5 => assert_eq!(bodies.capture_orbit([(X - 30) as f32, (ground + 2) as f32, (Z + 8) as f32], 6.0, 4), 1, "the steel is taken hold of"),
                    10 => bodies.throw_ball([(X - 4) as f32, (ground + 8) as f32, (Z + 60) as f32], [0.0, 0.0, -160.0], 2, kind(BRICK, OWN)),
                    20 => { bodies.ballistics_fire(crate::ballistics::Caliber::Rifle556, [(X + 20) as f32, (ground + 12) as f32, (Z + 90) as f32], [0.0, 0.0, -1.0]); }
                    _ => {}
                }
                bodies.drive(car, 1.0, 0.0, 0.0, false, false);
                bodies.hang_tick(1.0 / 60.0);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                if frame == 50 {
                    ball = bodies.list.iter().find(|b| b.id == 5).map(|b| bodies.place_of(b)).expect("the ball is still about");
                }
                let (mut i, out) = (0, &bodies.out);
                while i < out.len() {
                    let (tag, n) = (out[i], out[i + 1] as usize);
                    if tag == EDIT {
                        put.extend(out[i + 8..i + 2 + n].iter().copied());
                    }
                    struck += (tag == STRUCK) as usize;
                    i += 2 + n;
                }
            }
            let places: Vec<(u32, [f64; 3])> = bodies.list.iter().map(|b| (b.id, bodies.place_of(b))).collect();
            let pelvis = bodies.ragdolls.iter().find(|r| r.id == limp).map(|r| bodies.origin.world(r.ragdoll.bones[crate::ragdoll::BoneId::Pelvis.index()].pos)).unwrap();
            // What the last call told whoever draws is where things are in the world, as near as an `f32` of its cells is.
            let (mut i, out, mut told) = (0, &bodies.out, 0);
            while i < out.len() {
                let (tag, n) = (out[i], out[i + 1] as usize);
                let said = |k: usize| [0, 1, 2].map(|a| f32::from_bits(out[k + a]) as f64);
                if tag == MOVES {
                    for k in (i + 2..i + 2 + n).step_by(8) {
                        let at = places.iter().find(|p| p.0 == out[k]).expect("a body told of is there").1;
                        assert!((0..3).all(|a| (said(k + 1)[a] - at[a]).abs() < 1e-3), "body {} is told at {:?} and is at {at:?}", out[k], said(k + 1));
                        told += 1;
                    }
                } else if tag == POSE && out[i + 2] == limp {
                    assert!((0..3).all(|a| (said(i + 3)[a] - pelvis[a]).abs() < 1e-3), "the ragdoll is told at {:?} and is at {pelvis:?}", said(i + 3));
                    told += 1;
                }
                i += 2 + n;
            }
            assert_eq!(told, places.len() + 1, "every body and the ragdoll are told of");
            (put, struck, places, pelvis, hook, ground, ball)
        };
        // Held at the first cell; free, as the page and a world process run it; and moved about by hand.
        let (held, free, hopped) = (scene(false, false), scene(true, false), scene(false, true));
        for (a, b) in held.2.iter().zip(&free.2) {
            let apart = (0..3).map(|k| (a.1[k] - b.1[k]).powi(2)).sum::<f64>().sqrt();
            assert!(a.0 == b.0 && apart < 1.5, "body {} ends at {:?} with the origin held and body {} at {:?} with it free", a.0, a.1, b.0, b.1);
        }
        // The ball (5) bounces off the car (#335: a shot no longer lands dead) and breaks where it next comes down, on
        // a corner at six metres a second: a knock of 51 cells a second, where brick takes 48 (`FLAT` and `EDGE` do
        // not come into it, a corner's push is carried by one place). It is held to a tighter bound where it is in
        // the air between the two. A ball that stays whole and goes on bouncing is the test above.
        let apart = (0..3).map(|k| (held.6[k] - free.6[k]).powi(2)).sum::<f64>().sqrt();
        assert!(apart < 0.05, "after it struck the car the ball is at {:?} with the origin held and at {:?} with it free", held.6, free.6);
        assert!(!held.2.iter().any(|p| p.0 == 5) && !free.2.iter().any(|p| p.0 == 5), "and it has broken on the street by the end");
        assert_eq!(held.2.len(), free.2.len(), "the same bodies are left with the origin free");
        let apart = (0..3).map(|k| (held.3[k] - free.3[k]).powi(2)).sum::<f64>().sqrt();
        assert!(apart < 1.5 && free.1 > 0, "with the origin free the ragdoll's pelvis ends at {:?}, and held at {:?}; the car was struck {} times", free.3, held.3, free.1);
        // What is put into the world: the same cells, but for the few that a heap's last grains fall one way or the other.
        let cells = |put: &[u32]| put.chunks_exact(5).filter(|r| r[4] != 0).map(|r| (r[1] - r[0]) as i32).sum::<i32>();
        let low = |put: &[u32]| put.chunks_exact(5).filter(|r| r[4] != 0).map(|r| r[2] as i32).min();
        assert!(cells(&held.0) >= 8 * 4 * 6 / 2, "the block lay down as cells: {}", cells(&held.0));
        assert!((cells(&held.0) - cells(&hopped.0)).abs() <= cells(&held.0) / 10 && low(&held.0) == low(&hopped.0), "as many cells are put into the world, on the same ground: {} from {:?} and {} from {:?}", cells(&held.0), low(&held.0), cells(&hopped.0), low(&hopped.0));
        assert_eq!(low(&held.0), Some(held.5 + 1), "on the street");
        assert!(held.1 > 0 && hopped.1 > 0, "the ball struck the car: {} and {}", held.1, hopped.1);
        assert_eq!(held.2.iter().map(|p| p.0).collect::<Vec<_>>(), hopped.2.iter().map(|p| p.0).collect::<Vec<_>>(), "the same bodies are left");
        for (a, b) in held.2.iter().zip(&hopped.2) {
            let apart = (0..3).map(|k| (a.1[k] - b.1[k]).powi(2)).sum::<f64>().sqrt();
            assert!(apart < 1.5, "body {} ends at {:?} with the origin held and {:?} with it moved", a.0, a.1, b.1);
        }
        let apart = (0..3).map(|k| (held.3[k] - hopped.3[k]).powi(2)).sum::<f64>().sqrt();
        assert!(apart < 1.5, "the ragdoll's pelvis ends at {:?} and {:?}", held.3, hopped.3);
        // And each is where it should be in the world: the car went up the street, the plank still hangs from its hook.
        for run in [&held, &free, &hopped] {
            let car = run.2.iter().find(|p| p.0 == 4).expect("the car is whole").1;
            assert!(car[0] > (X - 10) as f64 + 40.0 && (car[2] - (Z + 30) as f64).abs() < 40.0, "the car drove along x: {car:?}");
            let plank = run.2.iter().find(|p| p.0 == 2).expect("the plank hangs").1;
            let from_hook = (0..3).map(|k| (plank[k] - run.4[k] as f64).powi(2)).sum::<f64>().sqrt();
            assert!(from_hook < 26.0 && plank[1] > run.5 as f64 + 30.0, "the plank hangs from its hook: {plank:?}, {from_hook} from it");
        }
    }

    #[test]
    fn a_sector_asked_for_after_thousands_is_read() {
        let mut b = Bodies::new();
        for i in 0..4200 {
            assert_eq!(b.ground.kind(X + i * 64, 60_000, Z), 0);
        }
    }

    fn run(bodies: &mut Bodies, seconds: f32) -> Vec<Run> {
        let mut put: Vec<Run> = Vec::new();
        let mut t = 0.0;
        let mut n = 0;
        while t < seconds && (!bodies.list.is_empty() || !bodies.support_jobs.is_empty() || !bodies.spilt.is_empty()) {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            t += 1.0 / 60.0;
            n += 1;
            if std::env::var("WATCH").is_ok() && n % 6 == 0 {
                eprintln!("{t:.2}: {:?}", bodies.list.iter().map(|b| (b.id, b.pos.map(|v| (v * 10.0).round() / 10.0), b.vel.map(|v| v.round()), b.apart, (b.still * 100.0).round())).collect::<Vec<_>>());
            }
            let (mut i, out) = (0, &bodies.out);
            while i < out.len() {
                let (tag, n) = (out[i], out[i + 1] as usize);
                if tag == EDIT {
                    for r in out[i + 8..i + 2 + n].chunks_exact(5) {
                        put.push(Run { x0: r[0] as i32, x1: r[1] as i32, y: r[2] as i32, z: r[3] as i32, kind: r[4] as Kind });
                    }
                }
                i += 2 + n;
            }
        }
        put
    }

    #[test]
    fn a_dropped_block_lies_on_the_street_cell_for_cell() {
        // Over a level stretch of the street. At `X`, `Z` a riser one cell high crosses it cornerwise, and a block
        // that lands across a riser lies tilted as a real one would, seven to nine degrees: at the edge of what
        // `squared` takes for square, so which it was hung on how it bounced.
        let level = |x: i32, z: i32| (-3..11).all(|dx| (-3..9).all(|dz| city::ground(x + dx, z + dz) == city::ground(x, z)));
        let z = (Z..Z + 400).find(|&z| level(X, z)).expect("a level stretch of the street");
        let ground = city::ground(X, z);
        let mut bodies = Bodies::new();
        let size = [8, 4, 6];
        bodies.list.push(Body::new(1, block(size, kind(CONCRETE, OWN)), size, [X, ground + 40, z]).seat(bodies.origin));
        let put = run(&mut bodies, 6.0);
        assert!(bodies.list.is_empty(), "the block did not come to rest in six seconds");
        let cells: i32 = put.iter().map(|r| r.x1 - r.x0).sum();
        assert_eq!(cells, 8 * 4 * 6, "a block lying square is put down cell for cell");
        let low = put.iter().map(|r| r.y).min().unwrap();
        assert_eq!(low, ground + 1, "it lies on the street, not in it or over it (street at {ground}): {:?}", put.iter().map(|r| r.y).collect::<std::collections::BTreeSet<_>>());
        assert!(put.iter().all(|r| r.y < ground + 10), "it lies flat or on its side, not on end in the air");
    }

    /// Across the riser at `X`, `Z` (two cells of it, one cell high, under one corner of the block) a block lies
    /// tilted eight to ten degrees whether it is let fall 30 cm or 4 m: propped on the riser, not thrown askew by its
    /// bounce (from 4 m it lands at 87 cells a second and leaves at 10, a hop of half a cell). That is more than
    /// `squared` takes for square, so it is put down as it lies, a heap: whole but for the few cells cut along the
    /// world's, on the street, with nothing of it left over air.
    #[test]
    fn a_block_dropped_across_a_riser_is_put_down_as_it_lies_with_nothing_under_it_empty() {
        if probe_shifted("#350: from some origins (0, 150; -300, 150) the block from 4 m rests flat on the riser, a cell high: its touches on exact cell faces go by the last bit of a place (#390)") {
            return;
        }
        let ground = city::ground(X, Z);
        assert!((0..8).any(|dx| (0..6).any(|dz| city::ground(X + dx, Z + dz) == ground + 1)), "a riser crosses under the block");
        for drop in [3, 40] {
            let mut bodies = Bodies::new();
            let size = [8, 4, 6];
            bodies.list.push(Body::new(1, block(size, kind(CONCRETE, OWN)), size, [X, ground + drop, Z]).seat(bodies.origin));
            let mut broke = false;
            let mut put: Vec<Run> = Vec::new();
            for _ in 0..360 {
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                broke |= has_record(&bodies.out, BROKE, 1);
                let (mut i, out) = (0, &bodies.out);
                while i < out.len() {
                    let (tag, n) = (out[i], out[i + 1] as usize);
                    if tag == EDIT {
                        put.extend(out[i + 8..i + 2 + n].chunks_exact(5).filter(|r| r[4] != 0).map(|r| Run { x0: r[0] as i32, x1: r[1] as i32, y: r[2] as i32, z: r[3] as i32, kind: r[4] as Kind }));
                    }
                    i += 2 + n;
                }
            }
            assert!(bodies.list.is_empty() && !broke, "let fall {drop} cells: the block came to rest in six seconds ({} bodies are left), whole (broke: {broke})", bodies.list.len());
            let cells: i32 = put.iter().map(|r| r.x1 - r.x0).sum();
            assert!((cells - 8 * 4 * 6).abs() <= 8 * 4 * 6 / 10, "let fall {drop} cells: {cells} cells of its 192 are put down");
            let (low, high) = (put.iter().map(|r| r.y).min().unwrap(), put.iter().map(|r| r.y).max().unwrap());
            assert!(low == ground + 1 && high <= ground + 6, "let fall {drop} cells: it lies on the street (at {ground}), from {low} to {high}");
            for r in &put {
                for x in r.x0..r.x1 {
                    assert!(bodies.ground.solid(x, r.y - 1, r.z), "let fall {drop} cells: the cell at {x}, {}, {} has nothing under it", r.y, r.z);
                }
            }
        }
    }

    /// A wall of brick six metres long that stops leaning a third of the way over lies as a heap: nothing under any
    /// cell of it is empty, no side of it is steeper than one in one, and little of it is lost.
    #[test]
    fn masonry_that_stops_askew_lies_as_a_heap() {
        use std::time::Instant;
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        let size = [60, 30, 6];
        let mut wall = Body::new(1, block(size, kind(BRICK, OWN)), size, [X - 30, ground + 1, Z]).seat(bodies.origin);
        // Turned about its length, and a little about the way up, with its lowest corner on the street.
        let (a, b) = (0.3f32, 0.1f32);
        wall.rot = [a.sin(), b.sin(), 0.0, a.cos() * b.cos()];
        let l = wall.rot.iter().map(|v| v * v).sum::<f32>().sqrt();
        wall.rot = wall.rot.map(|v| v / l);
        let low = (0..8).map(|d| add(wall.pos, turn(wall.rot, sub([if d & 1 == 0 { 0.0 } else { 60.0 }, if d & 2 == 0 { 0.0 } else { 30.0 }, if d & 4 == 0 { 0.0 } else { 6.0 }], wall.com)))[1]).fold(f32::MAX, f32::min);
        wall.pos[1] += (ground + 1) as f32 - low;
        // It has been looked at for what sits (`sitting`) already: this is what did.
        wall.broken = 1;
        let t0 = Instant::now();
        bodies.rest(wall);
        let ms = t0.elapsed().as_secs_f32() * 1000.0;
        let (mut top, mut cells): (Map<[i32; 2], i32>, i32) = (Map::default(), 0);
        let (mut i, out) = (0, bodies.out.clone());
        while i < out.len() {
            let (tag, n) = (out[i], out[i + 1] as usize);
            if tag == EDIT {
                for r in out[i + 8..i + 2 + n].chunks_exact(5) {
                    for x in r[0] as i32..r[1] as i32 {
                        let (y, z) = (r[2] as i32, r[3] as i32);
                        cells += 1;
                        let t = top.entry([x, z]).or_insert(i32::MIN);
                        *t = (*t).max(y);
                        assert!(bodies.ground.solid(x, y - 1, z), "a cell of the heap at {x}, {y}, {z} has nothing under it");
                    }
                }
            }
            i += 2 + n;
        }
        let high = top.values().max().unwrap() - ground;
        eprintln!("{cells} cells of {} lie over {} columns, the highest {high} over the street, put down in {ms:.1} ms", 60 * 30 * 6, top.len());
        assert!(cells as f32 > 60.0 * 30.0 * 6.0 * 0.9 && (cells as f32) < 60.0 * 30.0 * 6.0 * 1.1, "{cells} cells of {} lie down", 60 * 30 * 6);
        assert!(high < 20, "a wall three metres high lying as rubble is a heap {high} cells high");
        let steep = top.iter().filter(|&(&[x, z], &y)| [[1, 0], [-1, 0], [0, 1], [0, -1]].iter().any(|d| y - top.get(&[x + d[0], z + d[1]]).copied().unwrap_or_else(|| city::ground(x + d[0], z + d[1])) > 2)).count();
        assert_eq!(steep, 0, "{steep} of {} columns stand more than two cells over the one beside them", top.len());
        // About 10 ms by itself. Beside the page checks, which share the machine, it has taken 50: the bound is for a
        // rule gone wrong (every cell asking the world hundreds of times), not for a busy machine.
        assert!(ms < 250.0, "putting it down took {ms:.1} ms");
    }

    /// A heap is loose: a stub of wall that touches its side, with nothing under it, is not held up by it.
    #[test]
    fn a_heap_holds_up_nothing_beside_it() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        // A heap: a block of brick eight cells each way, poured where it stands.
        let loose: Vec<([i32; 3], Kind)> = (1..=8).flat_map(|y| (0..8).flat_map(move |z| (0..8).map(move |x| ([X + x, ground + y, Z + z], kind(BRICK, OWN))))).collect();
        bodies.heap(&loose);
        bodies.out.clear();
        // A place on its side where a cell of it has air beside it and under that air: a step two cells high.
        let (x, y) = (1..12).rev().flat_map(|y| (0..40).map(move |x| (x, y))).find(|&(x, y)| {
            let g = &mut bodies.ground;
            g.solid(X + x - 1, ground + y, Z + 4) && !g.solid(X + x, ground + y, Z + 4) && !g.solid(X + x, ground + y - 1, Z + 4) && (0..4).all(|k| !g.solid(X + x + k, ground + y - 1, Z + 4) && !g.solid(X + x + k, ground + y, Z + 4))
        }).expect("the heap has a step on its side");
        // The stub: four cells of brick out from that cell, level, with nothing under any of them.
        bodies.change(vec![Run { x0: X + x, x1: X + x + 4, y: ground + y, z: Z + 4, kind: kind(BRICK, OWN) }]);
        let made = bodies.release([X + x + 2, ground + y, Z + 4], 4);
        let left = (0..4).filter(|&k| bodies.ground.solid(X + x + k, ground + y, Z + 4)).count();
        eprintln!("a stub at {x}, {y} over the street: release made {made} bodies and left {left} of its four cells in the air");
        assert_eq!(left, 0, "{left} cells of a stub beside a heap, with nothing under them, stay in the air");
    }

    #[test]
    fn a_leaning_tower_goes_over() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        let size = [6, 60, 6];
        let mut tower = Body::new(1, block(size, kind(BRICK, OWN)), size, [X, ground, Z]);
        // Leant a quarter of the way over about z, standing on its edge.
        let lean = 0.35f32;
        tower.rot = [0.0, 0.0, -(lean / 2.0).sin(), (lean / 2.0).cos()];
        tower.pos = add([X as f32 + 3.0, ground as f32 + 0.5, Z as f32 + 3.0], turn(tower.rot, [0.0, 30.0, 0.0]));
        bodies.list.push(tower);
        let put = run(&mut bodies, 12.0);
        assert!(bodies.list.is_empty(), "the tower did not come to rest in twelve seconds");
        let top = put.iter().map(|r| r.y).max().unwrap();
        assert!(top < ground + 14, "the tower lies down (its top is {} cells over the street)", top - ground);
        let cells: i32 = put.iter().map(|r| r.x1 - r.x0).sum();
        assert!((cells - 6 * 60 * 6).abs() < 6 * 60 * 6 / 10, "it is about as many cells lying as standing ({cells} of 2160)");
    }

    #[test]
    fn one_block_comes_to_rest_on_another() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        let size = [10, 4, 10];
        bodies.list.push(Body::new(1, block(size, kind(CONCRETE, OWN)), size, [X, ground + 2, Z]).seat(bodies.origin));
        bodies.list.push(Body::new(2, block(size, kind(BRICK, OWN)), size, [X + 2, ground + 30, Z + 1]).seat(bodies.origin));
        let put = run(&mut bodies, 8.0);
        assert!(bodies.list.is_empty(), "the blocks did not come to rest in eight seconds: {:?}", bodies.list.iter().map(|b| (b.id, b.pos, b.vel, b.spin, b.rot, b.apart, b.still)).collect::<Vec<_>>());
        let cells: i32 = put.iter().map(|r| r.x1 - r.x0).sum();
        // The second, landing from three metres, chips the first: lumps of it are thrown and lie about.
        let lying: i32 = put.iter().map(|r| if r.kind == 0 { -(r.x1 - r.x0) } else { r.x1 - r.x0 }).sum();
        assert!((lying - 800).abs() <= 40, "about as many cells lie as fell ({lying} of 800; {cells} rows' worth told)");
        // The street climbs a tread under the first, so heights are told from where it lies.
        let (low, top) = (put.iter().map(|r| r.y).min().unwrap(), put.iter().filter(|r| r.kind != 0).map(|r| r.y).max().unwrap());
        assert!(low <= ground + 2, "the first lies on the street");
        assert!(top >= low + 5 && top <= low + 9, "the second lies on the first (its top is {} cells over the first's foot)", top - low);
    }

    #[test]
    fn what_a_blast_empties_comes_out_as_lumps_that_lie_down_soon() {
        // A charge in a house front: the wall it empties is thrown out in lumps, and most of them lie still within three seconds.
        use crate::city::{BLOCK_X, BLOCK_Z, Block, block as what};
        let (bx, bz) = (-12..12).flat_map(|bz| (-12..12).map(move |bx| (bx, bz))).find(|&(bx, bz)| what(bx, bz) == Block::Homes && city::ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80).unwrap();
        let (x, z) = (bx * BLOCK_X + 140 + 76 * 4 + 38, bz * BLOCK_Z + 150);
        let at = [x, city::ground(x, z) + 40, z + 30];
        let mut bodies = Bodies::new();
        let made = bodies.blast(at, 16, None, false);
        assert!(made > 20, "a charge in a wall threw out {made} lumps");
        let loose: usize = bodies.list.iter().map(|b| b.count).sum();
        let put = run(&mut bodies, 12.0);
        assert!(bodies.list.is_empty(), "{} bodies never came to rest", bodies.list.len());
        let down: i32 = put.iter().filter(|r| r.kind != 0).map(|r| r.x1 - r.x0).sum();
        assert!(down as f32 > loose as f32 * 0.75, "{loose} cells were thrown out and {down} lie down");
        let mut ages = bodies.rested.clone();
        ages.sort_unstable();
        let (half, most, last) = (ages[ages.len() / 2], ages[ages.len() * 9 / 10], ages[ages.len() - 1]);
        eprintln!("{} bodies of {loose} cells: half at rest by {:.1} s, nine in ten by {:.1} s, the last at {:.1} s; {down} cells lie down", ages.len(), half as f32 / 10.0, most as f32 / 10.0, last as f32 / 10.0);
        assert!(most <= 40, "nine lumps in ten lie still within four seconds (it took {:.1} s)", most as f32 / 10.0);
    }

    #[test]
    fn a_water_tower_with_two_legs_cut_goes_over() {
        use crate::city::{BLOCK_X, BLOCK_Z, YARD, YARD_TOWER};
        let (x, z) = (YARD.0 * BLOCK_X + YARD_TOWER.0, YARD.1 * BLOCK_Z + YARD_TOWER.1);
        let g = city::ground(x, z);
        let mut bodies = Bodies::new();
        // Untouched, nothing comes loose.
        let made = bodies.release([x, g + 10, z], 0);
        assert_eq!(made, 0, "the tower stands by itself: {:?}", bodies.list.iter().map(|b| (b.count, b.size, [b.born[0] - x, b.born[1] - g, b.born[2] - z], b.stuff)).collect::<Vec<_>>());
        // The two legs on its low-x side are cut through near the ground.
        for dz in [-19, 19] {
            // Steel gives a quarter as far as the blast is wide: this cuts a leg two cells thick.
            bodies.blast([x - 19, g + 12, z + dz], 14, None, false);
        }
        for _ in 0..24 {
            if bodies.support_jobs.is_empty() { break; }
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        assert!(bodies.support_jobs.is_empty(), "water tower release jobs must finish within 0.4 s");
        let big = bodies.list.iter().map(|b| b.count).max().unwrap_or(0);
        assert!(big > 8000, "the tank, its platform and what is left of the legs came loose as one body ({big} cells)");
        let put = run(&mut bodies, 25.0);
        assert!(bodies.list.is_empty(), "{} bodies never came to rest", bodies.list.len());
        let top = put.iter().filter(|r| r.kind != 0).map(|r| r.y).max().unwrap();
        assert!(top < g + 100, "the tank is down (the highest cell put back is {} over the ground; it stood 170)", top - g);
    }

    #[test]
    fn a_chimney_with_its_foot_blown_out_on_one_side_goes_over() {
        use crate::city::{BLOCK_X, BLOCK_Z, YARD, YARD_CHIMNEY};
        let (x, z) = (YARD.0 * BLOCK_X + YARD_CHIMNEY.0, YARD.1 * BLOCK_Z + YARD_CHIMNEY.1);
        let g = city::ground(x, z);
        let mut bodies = Bodies::new();
        bodies.blast([x + 6, g + 10, z], 18, None, false);
        for _ in 0..12 {
            if bodies.support_jobs.is_empty() { break; }
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        assert!(bodies.support_jobs.is_empty(), "chimney release job must finish within 0.2 s");
        let big = bodies.list.iter().map(|b| b.count).max().unwrap_or(0);
        assert!(big > 5000, "the chimney came loose as one body ({big} cells)");
        let put = run(&mut bodies, 25.0);
        assert!(bodies.list.is_empty(), "{} bodies never came to rest", bodies.list.len());
        // Where it stood nothing is put back high up (a lump thrown by the blast may land on a roof down the street).
        let top = put.iter().filter(|r| r.kind != 0 && (r.x0 - x).abs() < 12 && (r.z - z).abs() < 12).map(|r| r.y).max().unwrap_or(g);
        assert!(top < g + 60, "the chimney lies down (the highest cell put back where it stood is {} over the ground; it stood 178)", top - g);
        let far = put.iter().filter(|r| r.kind != 0).map(|r| ((r.x0 - x).abs()).max((r.z - z).abs())).max().unwrap();
        assert!(far > 60, "it lies along the ground: cells are put back {far} cells from where it stood");
    }

    #[test]
    fn what_the_solver_keeps_is_the_world() {
        // Charges with fire along a row of houses, and what they bring down left to fall for a while: then every
        // sector the solver keeps (as cells, as bits, in blocks) must be what the rules and all the edits make.
        use crate::city::{BLOCK_X, BLOCK_Z, Block, block as what};
        let (bx, bz) = (-12..12).flat_map(|bz| (-12..12).map(move |bx| (bx, bz))).find(|&(bx, bz)| what(bx, bz) == Block::Homes && city::ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80).unwrap();
        let (x, z) = (bx * BLOCK_X + 140 + 76 * 4 + 38, bz * BLOCK_Z + 150);
        let mut bodies = Bodies::new();
        for k in 0..3 {
            bodies.blast([x - 60 + k * 60, city::ground(x, z) + 15, z + 10 + k * 25], 32, None, true);
            for _ in 0..90 { bodies.out.clear(); bodies.advance(1.0 / 60.0) }
        }
        for _ in 0..240 { bodies.out.clear(); bodies.advance(1.0 / 60.0) }
        let ground = &mut bodies.ground;
        let mut fresh = Scratch::new();
        let (mut cells, mut bits) = (0, 0);
        let keys: Vec<[i32; 3]> = ground.kept.keys().copied().collect();
        assert!(keys.len() > 40, "{} sectors are kept", keys.len());
        for key in keys {
            crate::fill(&mut fresh, key[0], key[1], key[2], 0, &ground.edits);
            match &ground.kept[&key].0 {
                Kept::Same(kind) => assert!(fresh.cells.iter().all(|k| k == kind), "the sector {key:?} is kept as all {kind} and is not"),
                Kept::Cells(kept) => {
                    let wrong = (0..CELLS).filter(|&i| kept[i] != fresh.cells[i]).count();
                    assert_eq!(wrong, 0, "{wrong} cells of the sector {key:?} are not kept as they are");
                    cells += 1;
                }
            }
            if let Some(Sector::Bits(solid, fuel, coarse)) = ground.sectors.get(&key).map(|&slot| &ground.slots[slot as usize]) {
                let mut count = [0u8; BLOCKS];
                for (i, &k) in fresh.cells.iter().enumerate() {
                    assert_eq!(solid[i >> 6] >> (i & 63) & 1 != 0, k != 0, "the sector {key:?}: a cell's solid bit");
                    assert_eq!(fuel[i >> 6] >> (i & 63) & 1 != 0, k != 0 && burns(material(k)).0 != 0, "the sector {key:?}: a cell's fuel bit");
                    let built = k != 0 && !support::is_ground(k);
                    assert_eq!(coarse.built[i >> 6] >> (i & 63) & 1 != 0, built, "the sector {key:?}: a cell's built bit");
                    count[Coarse::block(i)] += built as u8;
                }
                assert!(count == coarse.count, "the sector {key:?}: its blocks' counts");
                bits += 1;
            }
        }
        assert!(cells > 10 && bits > 10, "{cells} sectors kept as cells and {bits} as bits were looked at");
    }

    /// A house in a row, 7.6 m wide and about 19 m deep: charges at the feet of both its side walls, from the front
    /// back. The box round each charge is 16 m across and takes its own sides for ground, so by that alone the
    /// storeys above stand on the neighbours; asked again in a wide box they come down.
    ///
    /// The scene is chaotic: from one origin, a `dt` a ten-millionth of a second off moves how much stands as much as
    /// another origin does, so one run cannot tell a step that depends on the origin from chaos
    /// (`a_shoved_slab_between_walls_goes_the_same_from_every_origin` does that). Each of two houses is run from
    /// twelve origins, at 1/60 s and a hair under, and judged on what holds across them all: the house two doors off
    /// stands every time, less than half of the charged one stands in any run, and more than 40% of each house
    /// beside it. On average under 15% of the masonry house stands, and under 30% of the wood one.
    ///
    /// What was left up was never wedged (#420). A house comes loose in a few pieces of 10,000 to 78,000 cells, and
    /// `rest` put each back whole where it stopped, upright or leaning, with nothing under most of it: it asked
    /// `sitting` only of a piece whose commonest stuff is masonry, and then (`1025f6f6`) of one half or more masonry.
    /// The first house is about three fifths masonry with wood its commonest stuff; the second (block -7, -12, lot
    /// 6) is two thirds wood, and its pieces are 14% to 48% masonry. Standing, on average and at most over these 24
    /// runs, rubble not counted:
    ///
    /// | | the masonry house | the wood house |
    /// |---|---|---|
    /// | asked of masonry by `stuff` (main, `4d09b30e`, rubble counted) | 25.2%, 51% | |
    /// | asked of half or more masonry (`1025f6f6`) | 9.0%, 16% | 47.4%, 62% |
    /// | asked of every big piece | 8.9%, 14% | 19.9%, 39% |
    ///
    /// The wood house stands more because wood is stiff: a piece of it whose middle is over what holds it is put
    /// back whole (`sitting`). The charges are on the walls a house shares with the ones either side, and a storey
    /// whose wall on that side is gone has lost what held it: those stand 54% (52.5% at least) and 52.6% (48.7%)
    /// beside the masonry house, and 63% (58.1%) and 55% (50.3%) beside the wood one, over 48 runs each.
    #[test]
    fn a_house_with_its_walls_charged_comes_down_and_the_one_two_doors_off_stands() {
        use crate::city::{BLOCK_X, BLOCK_Z, Block, block as what};
        let (bx, bz) = (-12..12).flat_map(|bz| (-12..12).map(move |bx| (bx, bz))).find(|&(bx, bz)| what(bx, bz) == Block::Homes && city::ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80).unwrap();
        // The houses, by block and lot: one about three fifths masonry, and one two thirds wood.
        // (and what each may leave standing on average)
        let houses = [("the masonry house", [bx, bz, 4], 0.15), ("the wood house", [-7, -12, 6], 0.3)];
        // How much of what was built 3.5 m or more over the street still stands, rubble not counted: in the charged
        // lot, two lots along, and the lots either side.
        const LOTS: [i32; 4] = [0, 2, -1, 1];
        let run = |[bx, bz, lot]: [i32; 3], (dx, dz): (i32, i32), dt: f32| -> [f64; 4] {
            let (x, z) = (bx * BLOCK_X + 140 + 76 * lot + 38, bz * BLOCK_Z + 150);
            let ground = city::ground(x, z);
            let mut bodies = Bodies::with_origin_shift(dx, dz);
            let up = |bodies: &mut Bodies, lot: i32| {
                let r = bodies.ground.region([x - 38 + lot * 76, ground + 35, z - 10], [76, 140, 220]);
                r.cells.iter().filter(|&&k| k != 0 && !support::is_ground(k) && !rubble(k)).count()
            };
            let before = LOTS.map(|lot| up(&mut bodies, lot));
            for dz in [20, 70, 120, 170] {
                for dx in [-38, 38] {
                    bodies.blast([x + dx, ground + 15, z + dz], 32, None, false);
                    for _ in 0..30 { bodies.out.clear(); bodies.advance(dt) }
                }
            }
            let mut t = 0.0;
            while bodies.busy() > 0 && t < 60.0 { bodies.out.clear(); bodies.advance(dt); t += dt }
            assert_eq!(bodies.busy(), 0, "from origin ({dx}, {dz}) at {dt} s a call, bodies still move after a minute");
            let after = LOTS.map(|lot| up(&mut bodies, lot));
            [0, 1, 2, 3].map(|i| after[i] as f64 / before[i].max(1) as f64)
        };
        const ORIGINS: [(i32, i32); 12] = [(0, 0), (37, -23), (-300, 150), (11, 57), (150, -7), (-64, 90), (-5, -200), (233, 41), (-411, -97), (380, 260), (-150, 333), (90, -350)];
        let cases: Vec<((i32, i32), f32)> = ORIGINS.iter().flat_map(|&o| [(o, 1.0 / 60.0), (o, 1.0 / 60.0 - 1e-7)]).collect();
        for (name, house, most) in houses {
            // Each run holds about 130 MB, so eight at a time.
            let mut shares: Vec<[f64; 4]> = Vec::new();
            for chunk in cases.chunks(8) {
                let got: Vec<[f64; 4]> = std::thread::scope(|s| {
                    let handles: Vec<_> = chunk.iter().map(|&(o, dt)| s.spawn(move || run(house, o, dt))).collect();
                    handles.into_iter().map(|h| h.join().unwrap()).collect()
                });
                shares.extend(got);
            }
            let mean = shares.iter().map(|s| s[0]).sum::<f64>() / shares.len() as f64;
            let line = shares.iter().zip(&cases).map(|(s, (o, dt))| format!("{o:?}@{dt}: {:.0}%", 100.0 * s[0])).collect::<Vec<_>>().join(", ");
            eprintln!("{name} standing, of {} runs: mean {:.1}%; {line}", shares.len(), 100.0 * mean);
            for i in [1, 2, 3] {
                let of: Vec<f64> = shares.iter().map(|s| s[i]).collect();
                eprintln!("the house {} {name} standing: mean {:.1}%, least {:.1}%, most {:.1}%", ["", "two doors after", "before", "after"][i], 100.0 * of.iter().sum::<f64>() / of.len() as f64, 100.0 * of.iter().cloned().fold(1.0, f64::min), 100.0 * of.iter().cloned().fold(0.0, f64::max));
            }
            for (s, (o, dt)) in shares.iter().zip(&cases) {
                // The house two doors off: its front and back walls are held by the neighbours' walls, within three
                // metres either side.
                assert!(s[1] > 0.97, "from origin {o:?} at {dt} s a call, {:.1}% of the house two doors off {name} still stands", 100.0 * s[1]);
                assert!(s[0] < 0.5, "from origin {o:?} at {dt} s a call, {:.1}% of {name} still stands: {line}", 100.0 * s[0]);
                // The houses either side: the charges are on the walls they share, so each loses what stood on its one.
                assert!(s[2] > 0.4 && s[3] > 0.4, "from origin {o:?} at {dt} s a call, {:.1}% and {:.1}% of the houses either side of {name} still stand", 100.0 * s[2], 100.0 * s[3]);
            }
            assert!(mean < most, "on average {:.1}% of {name} still stands: {line}", 100.0 * mean);
        }
    }

    /// A body of 1000 cells (`BREAKS` is 600), or of 4000, stopped in the air with nothing under it, its stuffs mixed
    /// through it by their shares out of 50, and put through `rest`: what it is made of, how many bodies there are
    /// after, how many cells were put back where it stopped, and the bodies.
    fn rests_in_the_air(mix: &[(u8, usize)], max_bodies: usize, size: [usize; 3]) -> (u8, usize, usize, Bodies) {
        let (ground, n) = (city::ground(X, Z), size[0] * size[1] * size[2]);
        let mut bodies = Bodies::new();
        bodies.max_bodies = max_bodies;
        let cells: Vec<Kind> = (0..n).map(|i| {
            let at = i * 7919 % n % 50;
            let mut upto = 0;
            kind(mix.iter().find(|&&(_, share)| { upto += share; at < upto }).unwrap().0, OWN)
        }).collect();
        let body = Body::new(1, cells, size, [X, ground + 60, Z]).seat(bodies.origin);
        let stuff = body.stuff;
        bodies.next = 2;
        bodies.rest(body);
        let put = bodies.ground.region([X - 20, ground + 50, Z - 20], [60, 30, 50]).cells.iter().filter(|&&k| k != 0).count();
        (stuff, bodies.list.len(), put, bodies)
    }

    /// Every big body that has stopped is asked what holds it up, whatever it is made of (#420): a piece of a house
    /// that is two thirds masonry, one that is half wood, and one all of wood, each stopped with nothing under it.
    /// None is put back in the air. Main put the first back whole, and `1025f6f6` the last. The wood comes down and
    /// lies on the street.
    #[test]
    fn a_big_piece_stopped_with_nothing_under_it_comes_down_whatever_it_is_made_of() {
        for mix in [&[(WOOD, 17), (BRICK, 15), (ROOFING, 10), (PLASTER, 8)][..], &[(WOOD, 26), (BRICK, 12), (PLASTER, 12)], &[(WOOD, 50)]] {
            let (_, loose, put, mut bodies) = rests_in_the_air(mix, 320, [20, 5, 10]);
            assert!(loose > 0 && put == 0, "a piece that is {mix:?} out of 50, stopped in the air: {loose} bodies fall again and {put} of its 1000 cells were put back there");
            let ground = city::ground(X, Z);
            let mut t = 0.0;
            while bodies.busy() > 0 && t < 20.0 { bodies.out.clear(); bodies.advance(1.0 / 60.0); t += 1.0 / 60.0 }
            assert_eq!(bodies.busy(), 0, "it has come to rest");
            let high = bodies.ground.region([X - 20, ground + 30, Z - 20], [60, 50, 50]).cells.iter().filter(|&&k| k != 0).count();
            let low = bodies.ground.region([X - 60, ground - 10, Z - 60], [140, 40, 130]).cells.iter().filter(|&&k| k != 0 && !support::is_ground(k)).count();
            assert!(high == 0 && low > 800, "{mix:?}: {high} cells are left in the air and {low} of the 1000 lie on the street");
        }
    }

    /// The other side of that: wood is stiff, and a beam of it (720 cells) lying across two posts is put down whole,
    /// its middle over what holds it. With one post under one end it is not: it stopped there by leaning or by
    /// being wedged, and comes down.
    #[test]
    fn a_wood_beam_across_two_posts_stays_and_one_held_at_an_end_does_not() {
        let ground = city::ground(X, Z);
        let lies = |posts: &[i32]| -> (usize, usize) {
            let mut bodies = Bodies::new();
            let rows: Vec<Run> = posts.iter().flat_map(|&x| (ground + 40..ground + 50).flat_map(move |y| (Z..Z + 3).map(move |z| Run { x0: x, x1: x + 4, y, z, kind: kind(CONCRETE, OWN) }))).collect();
            bodies.ground.push(Edit::Runs(rows), false, None);
            let size = [80, 3, 3];
            let beam = Body::new(1, block(size, kind(WOOD, OWN)), size, [X, ground + 50, Z]).seat(bodies.origin);
            bodies.next = 2;
            bodies.rest(beam);
            let put = bodies.ground.region([X, ground + 50, Z], size).cells.iter().filter(|&&k| k != 0).count();
            (put, bodies.list.len())
        };
        assert_eq!(lies(&[X, X + 76]), (720, 0), "across two posts the beam is put down whole");
        assert_eq!(lies(&[X + 30, X + 46]), (720, 0), "and across two posts that are in from its ends");
        let (put, loose) = lies(&[X]);
        assert!(put < 360 && loose > 0, "on one post under one end, {put} of its 720 cells were put down and {loose} bodies come down");
    }

    /// With the list of bodies full, what does not sit was dust and its cells were gone: 45,000 of one house's. It
    /// is rubble now, laid over the next calls, and every cell is somewhere.
    #[test]
    fn with_the_list_full_what_does_not_sit_is_laid_as_rubble_and_no_cell_is_lost() {
        for (mix, full) in [(&[(BRICK, 30), (PLASTER, 20)][..], 0), (&[(BRICK, 30), (PLASTER, 20)], 2), (&[(WOOD, 50)], 0)] {
            let (_, loose, put, mut bodies) = rests_in_the_air(mix, full, [20, 10, 20]);
            assert!(loose <= full && put == 0, "{mix:?} with room for {full} bodies: {loose} bodies, {put} cells put back in the air");
            let waiting = bodies.spilt.len();
            let in_bodies: usize = bodies.list.iter().map(|b| b.count).sum();
            assert_eq!(waiting + in_bodies, 4000, "{mix:?}: {waiting} cells wait to be laid and {in_bodies} are bodies");
            assert!(waiting > 1000 && bodies.busy() == loose + 1, "{waiting} cells wait, counted as 1 active spill queue ({loose} awake + 1), got {}", bodies.busy());
            // Laid, not all in one call.
            let ground = city::ground(X, Z);
            bodies.list.clear();
            assert_eq!(bodies.busy(), 1, "pending spill queue alone counts as 1");
            bodies.advance(1.0 / 60.0);
            assert_eq!(bodies.spilt.len(), waiting.saturating_sub(HEAPS), "{HEAPS} are laid in a 60 Hz slice and no more");
            let mut t = 0.0;
            while !bodies.spilt.is_empty() && t < 5.0 { bodies.advance(1.0 / 60.0); t += 1.0 / 60.0 }
            assert_eq!(bodies.busy(), 0, "busy() clears once spilt drains");
            let laid = bodies.ground.region([X - 40, ground - 10, Z - 40], [100, 90, 100]).cells.iter().filter(|&&k| rubble(k)).count();
            assert_eq!(laid, waiting, "{mix:?}: of {waiting} cells that waited, {laid} lie as rubble");
        }
    }

    /// #420 r2 flag 1: queued `spilt` rubble must still drain and clear `busy()` when `advance(dt)` is called at
    /// sub-60 Hz `dt` (16 ms server loop, 120 Hz) with no awake bodies left.
    #[test]
    fn spilt_rubble_drains_and_clears_busy_at_sub_60hz_dt() {
        for dt in [0.016f32, 1.0 / 120.0] {
            let (_, loose, _, mut bodies) = rests_in_the_air(&[(BRICK, 50)], 0, [20, 10, 20]);
            assert_eq!(loose, 0);
            assert_eq!(bodies.spilt.len(), 4000);
            assert!(bodies.busy() > 0, "pending spilt rubble keeps busy() non-zero");
            let mut t = 0.0f32;
            while bodies.busy() > 0 && t < 5.0 {
                bodies.out.clear();
                bodies.advance(dt);
                t += dt;
            }
            assert!(bodies.spilt.is_empty(), "dt={dt}: {} spilt cells wedged after {t:.2}s", bodies.spilt.len());
            assert_eq!(bodies.busy(), 0, "dt={dt}: busy() did not clear after spilt drained");
        }
    }

    /// #420 r2 flag 2: `busy()` counts pending `spilt` rubble as 1 active queue job, not raw cell count, so a large
    /// spill under phone budget (`max_bodies = 48`) never blows the `BUDGET.bodies = 64` gate or pegs audio rumble.
    #[test]
    fn busy_stays_bounded_under_phone_cap_during_large_spill() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        bodies.set_budget(Tier::Phone, 64, 48, 200);
        // Fill the phone body cap (48 bodies) so the big brick slab spills straight to `spilt`.
        for i in 0..48u32 {
            let mut b = Body::new(i + 1, block([2, 2, 2], kind(BRICK, OWN)), [2, 2, 2], [X + 100 + (i as i32) * 4, ground + 1, Z]).seat(bodies.origin);
            b.asleep = true;
            bodies.list.push(b);
        }
        let size = [40, 20, 20];
        let body = Body::new(49, block(size, kind(BRICK, OWN)), size, [X, ground + 60, Z]).seat(bodies.origin);
        bodies.next = 50;
        bodies.rest(body);
        assert!(bodies.spilt.len() > 10_000, "expected large spill, got {}", bodies.spilt.len());
        let peak_busy = bodies.busy();
        assert!(peak_busy > 0 && peak_busy <= 49, "phone busy() blew cap: {peak_busy} (spilt={})", bodies.spilt.len());
        bodies.list.clear();
        assert_eq!(bodies.busy(), 1, "spilt queue alone counts as 1 active job");
        let mut t = 0.0f32;
        while bodies.busy() > 0 && t < 10.0 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            t += 1.0 / 60.0;
        }
        assert!(bodies.spilt.is_empty() && bodies.busy() == 0);
    }

    /// #420 r2 flag 3: an 80x3x10 wood ramp resting across 2 m and 3 m posts (~7.5 deg, within `squared`'s 8.11 deg
    /// angle threshold) must not snap flat into the taller post and shatter on `rest()`.
    #[test]
    fn a_wood_ramp_across_uneven_posts_stays_whole_on_rest() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        let mut posts: Vec<Run> = Vec::new();
        for y in ground + 1..ground + 21 {
            for z in Z..Z + 10 {
                posts.push(Run { x0: X, x1: X + 4, y, z, kind: kind(CONCRETE, OWN) });
            }
        }
        for y in ground + 1..ground + 31 {
            for z in Z..Z + 10 {
                posts.push(Run { x0: X + 76, x1: X + 80, y, z, kind: kind(CONCRETE, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(posts), false, None);
        let size = [80, 3, 10];
        let mut ramp = Body::new(1, block(size, kind(WOOD, OWN)), size, [X, ground + 21, Z]).seat(bodies.origin);
        let angle = (10.0f32).atan2(76.0);
        let rot = [0.0, 0.0, (angle * 0.5).sin(), (angle * 0.5).cos()];
        assert!(squared(rot).1, "7.5 deg ramp must fall inside squared()'s angle threshold");
        ramp.rot = rot;
        let corner = bodies.origin.corner([X, ground + 21, Z]);
        ramp.pos = add(corner, turn(rot, ramp.com));
        bodies.next = 2;
        bodies.rest(ramp);
        assert!(bodies.list.is_empty() && bodies.spilt.is_empty(), "7.5 deg wood ramp shattered into {} bodies and {} spilt cells", bodies.list.len(), bodies.spilt.len());
        let laid = bodies.ground.region([X - 2, ground + 20, Z - 1], [86, 18, 12]).cells.iter().filter(|&&k| material(k) == WOOD).count();
        assert!(laid > 2000, "expected wood ramp laid whole (~2400 cells), got {laid}");
    }

    /// #420 r2 flag 4: a stiff wood plank leaning at 45 deg against a wall, or spanning a post and a resting loose
    /// crate in `self.list`, must stay whole instead of being Voronoi-chunked.
    #[test]
    fn leaning_wood_plank_and_plank_spanning_loose_crate_stay_whole() {
        let ground = city::ground(X, Z);
        // 4a: 50x3x10 wood plank leaning at 45 deg with foot on the street and top against a concrete wall.
        {
            let mut bodies = Bodies::new();
            let mut wall: Vec<Run> = Vec::new();
            for y in ground + 1..ground + 60 {
                for z in Z - 2..Z + 12 {
                    wall.push(Run { x0: X + 40, x1: X + 44, y, z, kind: kind(CONCRETE, OWN) });
                }
            }
            // Level floor under the plank's foot so street slope does not interfere.
            for z in Z - 2..Z + 12 {
                wall.push(Run { x0: X - 10, x1: X + 44, y: ground, z, kind: kind(CONCRETE, OWN) });
            }
            bodies.ground.push(Edit::Runs(wall), false, None);
            let size = [50, 3, 10];
            let mut plank = Body::new(1, block(size, kind(WOOD, OWN)), size, [X, ground + 1, Z]).seat(bodies.origin);
            let angle = std::f32::consts::FRAC_PI_4;
            let rot = [0.0, 0.0, (angle * 0.5).sin(), (angle * 0.5).cos()];
            plank.rot = rot;
            let foot_x = (X + 40) as f32 - (size[0] as f32) * angle.cos();
            let corner = [foot_x - bodies.origin.x as f32, (ground + 1) as f32, (Z - bodies.origin.z) as f32];
            plank.pos = add(corner, turn(rot, plank.com));
            bodies.next = 2;
            bodies.rest(plank);
            assert!(bodies.list.is_empty() && bodies.spilt.is_empty(), "45 deg leaning plank shattered into {} bodies and {} spilt cells", bodies.list.len(), bodies.spilt.len());
            let laid = bodies.ground.region([X - 10, ground + 1, Z - 1], [55, 50, 12]).cells.iter().filter(|&&k| material(k) == WOOD).count();
            assert!(laid > 1200, "expected leaning plank laid whole (~1500 cells), got {laid}");
        }
        // 4b: 80x3x6 wood plank spanning a concrete post and a resting loose crate still in `self.list`.
        {
            let mut bodies = Bodies::new();
            let mut post: Vec<Run> = Vec::new();
            for y in ground + 1..ground + 11 {
                for z in Z..Z + 6 {
                    post.push(Run { x0: X, x1: X + 4, y, z, kind: kind(CONCRETE, OWN) });
                }
            }
            bodies.ground.push(Edit::Runs(post), false, None);
            let crate_size = [8, 10, 8];
            let crate_body = Body::new(1, block(crate_size, kind(WOOD, OWN)), crate_size, [X + 72, ground + 1, Z]).seat(bodies.origin);
            bodies.list.push(crate_body);
            let plank_size = [80, 3, 6];
            let plank = Body::new(2, block(plank_size, kind(WOOD, OWN)), plank_size, [X, ground + 11, Z]).seat(bodies.origin);
            bodies.next = 3;
            bodies.rest(plank);
            assert_eq!(bodies.list.len(), 1, "plank spanning post + loose crate shattered into {} extra bodies", bodies.list.len().saturating_sub(1));
            assert!(bodies.spilt.is_empty());
            let laid = bodies.ground.region([X, ground + 11, Z], plank_size).cells.iter().filter(|&&k| material(k) == WOOD).count();
            assert_eq!(laid, 1440, "expected all 1440 cells of plank laid whole, got {laid}");
        }
    }

    /// #420 r2 flag 5a: 2,520 brick cells spilled 1.5 m above a parked car must deflect clear of the car's AABB
    /// rather than pouring through and encasing the car.
    #[test]
    fn spilt_rubble_above_parked_car_does_not_encase_car_aabb() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        // Flat concrete apron so the parked car sits level with room around it for deflected rubble.
        let apron: Vec<Run> = (Z - 40..Z + 80).map(|z| Run { x0: X - 40, x1: X + 90, y: ground + 20, z, kind: kind(CONCRETE, OWN) }).collect();
        bodies.ground.push(Edit::Runs(apron), false, None);
        let car_id = living::tests::car(&mut bodies, [X, ground + 21, Z]);
        for _ in 0..180 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        let car_aabb = bodies.list.iter().find(|b| b.id == car_id).unwrap().aabb();
        let b_lo = bodies.origin.out(car_aabb.min.map(|v| v.floor() as i32));
        let b_hi = bodies.origin.out(car_aabb.max.map(|v| v.ceil() as i32));
        let cx = (b_lo[0] + b_hi[0]) / 2;
        let cz = (b_lo[2] + b_hi[2]) / 2;
        // 30 * 6 * 14 = 2,520 brick cells spilled 1.5 m (15 cells) above the car roof.
        for dy in 0..6 {
            for dz in -7..7 {
                for dx in -15..15 {
                    bodies.spilt.push(([cx + dx, b_hi[1] + 15 + dy, cz + dz], kind(BRICK, OWN)));
                }
            }
        }
        assert_eq!(bodies.spilt.len(), 2520);
        let mut t = 0.0f32;
        while !bodies.spilt.is_empty() && t < 5.0 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            t += 1.0 / 60.0;
        }
        assert!(bodies.spilt.is_empty(), "spilt rubble drained");
        let sz = [(b_hi[0] - b_lo[0]) as usize, (b_hi[1] - b_lo[1]) as usize, (b_hi[2] - b_lo[2]) as usize];
        let overlap = bodies.ground.region(b_lo, sz).cells.iter().filter(|&&k| rubble(k)).count();
        assert_eq!(overlap, 0, "spilt rubble placed {overlap} solid cells inside parked car AABB {b_lo:?}..{b_hi:?}");
        let laid = bodies.ground.region([b_lo[0] - 40, ground + 20, b_lo[2] - 40], [sz[0] + 80, 60, sz[2] + 80]).cells.iter().filter(|&&k| rubble(k)).count();
        assert!(laid > 2000, "expected spilt rubble deflected beside the car (>2000 cells), got {laid}");
    }

    /// #420 r2 flag 5b: queued `spilt` cells covered by a new concrete build taller than 12 cells must not silently
    /// drop 100% — they emerge above (up to `CLIMB`) or around the build (outward search).
    #[test]
    fn spilt_rubble_under_tall_concrete_build_is_not_all_dropped() {
        let ground = city::ground(X, Z);
        for build_h in [25i32, 90] {
            let mut bodies = Bodies::new();
            for y in ground + 1..ground + 11 {
                for z in Z..Z + 10 {
                    for x in X..X + 10 {
                        bodies.spilt.push(([x, y, z], kind(BRICK, OWN)));
                    }
                }
            }
            let mut build: Vec<Run> = Vec::new();
            for y in ground + 1..ground + 1 + build_h {
                for z in Z..Z + 10 {
                    build.push(Run { x0: X, x1: X + 10, y, z, kind: kind(CONCRETE, OWN) });
                }
            }
            bodies.ground.push(Edit::Runs(build), false, None);
            let mut t = 0.0f32;
            while !bodies.spilt.is_empty() && t < 5.0 {
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                t += 1.0 / 60.0;
            }
            assert!(bodies.spilt.is_empty());
            let laid = bodies.ground.region([X - 40, ground, Z - 40], [90, (build_h + 40) as usize, 90]).cells.iter().filter(|&&k| rubble(k)).count();
            assert_eq!(laid, 1000, "build_h={build_h}: expected all 1000 spilt cells laid around/over build, got {laid}");
        }
    }

    /// #420 r2 flag 6: one 30 Hz `advance()` call must not pile multiple expensive big `sitting()` rests together.
    #[test]
    fn single_30hz_advance_caps_big_sitting_rests_to_one() {
        let ground = city::ground(X, Z);
        let floor_y = ground + 20;
        let mut bodies = Bodies::new();
        let mut floor: Vec<Run> = Vec::new();
        for z in Z - 5..Z + 25 {
            floor.push(Run { x0: X - 5, x1: X + 90, y: floor_y, z, kind: kind(CONCRETE, OWN) });
        }
        bodies.ground.push(Edit::Runs(floor), false, None);
        let size = [20, 4, 20];
        for i in 0..3u32 {
            let mut b = Body::new(i + 1, block(size, kind(WOOD, OWN)), size, [X + (i as i32) * 25, floor_y + 1, Z]).seat(bodies.origin);
            b.still = STILL_FOR + 1.0;
            bodies.list.push(b);
        }
        bodies.next = 4;
        // Let the three slabs settle onto the flat concrete floor first so all three have ground contact.
        for _ in 0..8 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        assert_eq!(bodies.list.len(), 3, "slabs should still be in list before STILL_FOR");
        for b in &mut bodies.list {
            b.still = STILL_FOR + 1.0;
        }
        bodies.advance(1.0 / 30.0);
        assert_eq!(bodies.list.len(), 2, "one 30 Hz advance must run at most 1 big sitting() rest, left {} of 3", bodies.list.len());
        bodies.advance(1.0 / 30.0);
        assert_eq!(bodies.list.len(), 1);
        bodies.advance(1.0 / 30.0);
        assert_eq!(bodies.list.len(), 0);
    }

    /// #420 r3 fix 1: a rubble cell deflected off a parked vehicle AABB on the final slide (`slide == SLIDES`) must
    /// still drop to solid ground (or be dropped cleanly) and never commit floating rubble in empty air (both grid and
    /// map paths).
    #[test]
    fn spilt_rubble_deflection_on_final_slide_never_commits_floating_cells() {
        let ground = city::ground(X, Z);
        let floor_y = ground + 20;
        for force_map in [false, true] {
            let mut bodies = Bodies::new();
            let mut build: Vec<Run> = Vec::new();
            // Wide concrete apron under the channel and parked car so deflected cells have solid ground to land on.
            for z in Z - 30..Z + 30 {
                build.push(Run { x0: X - 10, x1: X + 80, y: floor_y, z, kind: kind(CONCRETE, OWN) });
            }
            // Back wall at X - 1 and side walls at Z - 1 / Z + 1 along the 24-step descending chute (X..X+24) so
            // rubble slides strictly +X for all 24 slides before landing on the parked car at X + 24.
            for y in floor_y + 1..floor_y + 80 {
                build.push(Run { x0: X - 1, x1: X, y, z: Z, kind: kind(CONCRETE, OWN) });
                build.push(Run { x0: X - 1, x1: X + SLIDES as i32, y, z: Z - 1, kind: kind(CONCRETE, OWN) });
                build.push(Run { x0: X - 1, x1: X + SLIDES as i32, y, z: Z + 1, kind: kind(CONCRETE, OWN) });
            }
            // 24 descending steps (2 cells drop per step so every step satisfies the 2-cell slide clearance).
            for step in 0..SLIDES as i32 {
                let top_y = floor_y + 60 - 2 * step;
                for y in floor_y + 1..=top_y {
                    build.push(Run { x0: X + step, x1: X + step + 1, y, z: Z, kind: kind(CONCRETE, OWN) });
                }
            }
            bodies.ground.push(Edit::Runs(build), false, None);
            // Parked vehicle directly at the exit of the 24-step channel (`X + SLIDES`), sitting on `floor_y + 1`.
            let car_id = living::tests::car(&mut bodies, [X + SLIDES as i32, floor_y + 1, Z - 6]);
            for _ in 0..180 {
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
            }
            let car_aabb = bodies.list.iter().find(|b| b.id == car_id).unwrap().aabb();
            let b_lo = bodies.origin.out(car_aabb.min.map(|v| v.floor() as i32));
            let b_hi = bodies.origin.out(car_aabb.max.map(|v| v.ceil() as i32));
            // Verify the channel exit sits over the car's horizontal footprint and above its roof.
            let exit_x = X + SLIDES as i32;
            assert!(
                exit_x >= b_lo[0] && exit_x < b_hi[0] && Z >= b_lo[2] && Z < b_hi[2],
                "force_map={force_map}: channel exit ({exit_x}, {Z}) missed car AABB {b_lo:?}..{b_hi:?}"
            );
            assert!(floor_y + 60 - 2 * (SLIDES as i32 - 1) > b_hi[1], "channel exit must clear car roof");
            for dy in 0..8 {
                bodies.spilt.push(([X, floor_y + 61 + dy, Z], kind(BRICK, OWN)));
            }
            if force_map {
                // One distant cell forces `gw * gd > 262_144` so `heap()` takes the HashMap fallback path.
                bodies.spilt.push(([X + 600, ground + 40, Z + 600], kind(BRICK, OWN)));
            }
            bodies.lay_spilt(HEAPS);
            assert!(bodies.spilt.is_empty());
            let mut laid = 0usize;
            let mut floating = 0usize;
            let mut in_car = 0usize;
            for y in floor_y + 1..floor_y + 75 {
                for z in Z - 30..Z + 30 {
                    for x in X - 10..X + 80 {
                        if rubble(bodies.ground.kind(x, y, z)) {
                            laid += 1;
                            if !bodies.ground.solid(x, y - 1, z) {
                                floating += 1;
                            }
                            if x >= b_lo[0] && x < b_hi[0] && y >= b_lo[1] && y < b_hi[1] && z >= b_lo[2] && z < b_hi[2] {
                                in_car += 1;
                            }
                        }
                    }
                }
            }
            assert!(laid > 0, "force_map={force_map}: expected deflected rubble laid beside car");
            assert_eq!(in_car, 0, "force_map={force_map}: {in_car} rubble cells committed inside car AABB");
            assert_eq!(floating, 0, "force_map={force_map}: {floating} floating rubble cells committed after final-slide deflection");
        }
    }

    /// #420 r3 fix 2: a 40x3x20 nearly-flat wood roof (1.0 deg tilt) resting on a 4-cell left stub wall and grazing
    /// a vertical wall at `X + 40` must NOT bake whole across 3.6 m of empty air.
    #[test]
    fn nearly_flat_cantilevered_wood_roof_grazing_wall_does_not_stay_whole() {
        let ground = city::ground(X, Z);
        let floor_y = ground + 10;
        let mut bodies = Bodies::new();
        let mut build: Vec<Run> = Vec::new();
        for z in Z - 4..Z + 24 {
            build.push(Run { x0: X - 4, x1: X + 48, y: floor_y, z, kind: kind(CONCRETE, OWN) });
        }
        // 4-cell left stub wall supporting only the left edge of the 40-cell roof.
        for y in floor_y + 1..floor_y + 21 {
            for z in Z..Z + 20 {
                build.push(Run { x0: X, x1: X + 4, y, z, kind: kind(CONCRETE, OWN) });
            }
        }
        // Vertical wall at X + 40 that the roof's right tip grazes horizontally.
        for y in floor_y + 1..floor_y + 40 {
            for z in Z..Z + 20 {
                build.push(Run { x0: X + 40, x1: X + 44, y, z, kind: kind(CONCRETE, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(build), false, None);
        let size = [40, 3, 20];
        let mut roof = Body::new(1, block(size, kind(WOOD, OWN)), size, [X, floor_y + 21, Z]).seat(bodies.origin);
        let angle = 1.0_f32.to_radians();
        let rot = [0.0, 0.0, (angle * 0.5).sin(), (angle * 0.5).cos()];
        assert!(squared(rot).1, "1.0 deg roof must be inside squared()'s threshold");
        roof.rot = rot;
        let corner = bodies.origin.corner([X, floor_y + 21, Z]);
        roof.pos = add(corner, turn(rot, roof.com));
        bodies.next = 2;
        bodies.rest(roof);
        assert!(
            !bodies.list.is_empty(),
            "1.0 deg cantilevered roof grazing a vertical wall at X+40 must chunk/fall rather than baking whole"
        );
        let unsupported = bodies
            .ground
            .region([X + 16, floor_y + 20, Z], [24, 6, 20])
            .cells
            .iter()
            .filter(|&&k| material(k) == WOOD)
            .count();
        assert_eq!(unsupported, 0, "baked {unsupported} cantilevered wood roof cells over 2.4+ m of empty air");
    }

    /// #420 r3 fix 3: a 50x3x10 wood plank leaning at 45 deg on a floor with a 1-cell kerb behind its foot and a wall
    /// at its top stays whole, while a tilted slab pinched between two tall opposing walls at upper height still chunks.
    #[test]
    fn leaning_wood_plank_with_foot_kerb_stays_whole() {
        let ground = city::ground(X, Z);
        // 3a: 45 deg leaning plank with a 1-cell kerb directly behind its foot (`x = min_foot_x - 1, y = ground + 1`).
        {
            let mut bodies = Bodies::new();
            let mut build: Vec<Run> = Vec::new();
            for y in ground + 1..ground + 60 {
                for z in Z - 2..Z + 12 {
                    build.push(Run { x0: X + 40, x1: X + 44, y, z, kind: kind(CONCRETE, OWN) });
                }
            }
            for z in Z - 2..Z + 12 {
                build.push(Run { x0: X - 10, x1: X + 44, y: ground, z, kind: kind(CONCRETE, OWN) });
            }
            let size = [50, 3, 10];
            let mut plank = Body::new(1, block(size, kind(WOOD, OWN)), size, [X, ground + 1, Z]).seat(bodies.origin);
            let angle = std::f32::consts::FRAC_PI_4;
            let rot = [0.0, 0.0, (angle * 0.5).sin(), (angle * 0.5).cos()];
            plank.rot = rot;
            let foot_x = (X + 40) as f32 - (size[0] as f32) * angle.cos();
            let corner = [foot_x - bodies.origin.x as f32, (ground + 1) as f32, (Z - bodies.origin.z) as f32];
            plank.pos = add(corner, turn(rot, plank.com));
            // Find the plank's exact leftmost cell on the foot layer (`y = ground + 1`) and put a 1-cell kerb behind it.
            let (lo, hi) = body_cell_bounds(bodies.origin, &plank, plank.pos, plank.rot);
            let min_foot_x = (lo[0]..hi[0])
                .find(|&x| (lo[2]..hi[2]).any(|z| plank.solid(plank.cell_at(bodies.origin.middle([x, ground + 1, z])).0)))
                .expect("plank must have solid foot cells at y = ground + 1");
            for z in Z - 2..Z + 12 {
                build.push(Run { x0: min_foot_x - 1, x1: min_foot_x, y: ground + 1, z, kind: kind(CONCRETE, OWN) });
            }
            bodies.ground.push(Edit::Runs(build), false, None);
            bodies.next = 2;
            bodies.rest(plank);
            assert!(
                bodies.list.is_empty() && bodies.spilt.is_empty(),
                "45 deg leaning plank with 1-cell foot kerb shattered into {} bodies and {} spilt cells",
                bodies.list.len(),
                bodies.spilt.len()
            );
            let laid = bodies.ground.region([X - 10, ground + 1, Z - 1], [55, 50, 12]).cells.iter().filter(|&&k| material(k) == WOOD).count();
            assert!(laid > 1200, "expected leaning plank with foot kerb laid whole (~1500 cells), got {laid}");
        }
        // 3b: a tilted slab truly pinched between two tall opposing walls above the foot zone still chunks.
        {
            let mut bodies = Bodies::new();
            let mut build: Vec<Run> = Vec::new();
            for z in Z - 2..Z + 12 {
                build.push(Run { x0: X - 12, x1: X + 52, y: ground, z, kind: kind(CONCRETE, OWN) });
            }
            // A 40x10x10 slab tilted +20 deg rests its bottom-left corner on the floor (`y = ground + 1`), while its
            // global leftmost solid cell (top-left corner, ~y + 10) and rightmost solid cell (bottom-right corner,
            // ~y + 14) both sit well above the foot zone and wedge against tall opposing vertical walls.
            let size = [40, 10, 10];
            let mut slab = Body::new(1, block(size, kind(WOOD, OWN)), size, [X, ground + 1, Z]).seat(bodies.origin);
            let angle = 20.0_f32.to_radians();
            let rot = [0.0, 0.0, (angle * 0.5).sin(), (angle * 0.5).cos()];
            slab.rot = rot;
            let corner = bodies.origin.corner([X, ground + 1, Z]);
            slab.pos = add(corner, turn(rot, slab.com));
            let (lo, hi) = body_cell_bounds(bodies.origin, &slab, slab.pos, slab.rot);
            let mut actual_min_x = i32::MAX;
            let mut actual_max_x = i32::MIN;
            for y in lo[1]..hi[1] {
                for z in lo[2]..hi[2] {
                    for x in lo[0]..hi[0] {
                        if slab.solid(slab.cell_at(bodies.origin.middle([x, y, z])).0) {
                            actual_min_x = actual_min_x.min(x);
                            actual_max_x = actual_max_x.max(x);
                        }
                    }
                }
            }
            for y in ground + 1..hi[1] + 5 {
                for z in Z - 2..Z + 12 {
                    build.push(Run { x0: actual_min_x - 4, x1: actual_min_x, y, z, kind: kind(CONCRETE, OWN) });
                    build.push(Run { x0: actual_max_x + 1, x1: actual_max_x + 5, y, z, kind: kind(CONCRETE, OWN) });
                }
            }
            bodies.ground.push(Edit::Runs(build), false, None);
            bodies.next = 2;
            bodies.rest(slab);
            assert!(!bodies.list.is_empty(), "slab pinched between tall opposing walls above the foot zone must chunk");
        }
    }

    /// #420 r3 fix 4: an 80x3x6 wood plank spanning a 1.5 m concrete post and an askew 20 deg 6x15x6 brick pillar
    /// must NOT treat the pouring brick pillar as permanent support and bake floating wood over empty air.
    #[test]
    fn plank_spanning_post_and_askew_pouring_brick_pillar_does_not_bake_floating() {
        let ground = city::ground(X, Z);
        let floor_y = ground + 10;
        let mut bodies = Bodies::new();
        let mut build: Vec<Run> = Vec::new();
        for z in Z - 20..Z + 26 {
            build.push(Run { x0: X - 20, x1: X + 110, y: floor_y, z, kind: kind(CONCRETE, OWN) });
        }
        // 1.5 m (15 cells) concrete post on the left end (`floor_y + 1 .. floor_y + 16`).
        for y in floor_y + 1..floor_y + 16 {
            for z in Z..Z + 6 {
                build.push(Run { x0: X, x1: X + 4, y, z, kind: kind(CONCRETE, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(build), false, None);
        // Askew 20 deg 6x15x6 brick pillar (`pours(BRICK) == true`, `!squared`) grounded on `floor_y` under the right
        // end of the plank.
        let pillar_size = [6, 15, 6];
        let mut pillar = Body::new(1, block(pillar_size, kind(BRICK, OWN)), pillar_size, [X + 74, floor_y + 1, Z]).seat(bodies.origin);
        let angle = 20.0_f32.to_radians();
        let rot = [0.0, 0.0, (angle * 0.5).sin(), (angle * 0.5).cos()];
        assert!(!squared(rot).1, "20 deg brick pillar must be askew so it pours on rest()");
        pillar.rot = rot;
        // Seat the rotated pillar so its lowest corner sits directly on `floor_y + 1`.
        let (p_lo, _) = body_cell_bounds(bodies.origin, &pillar, pillar.pos, pillar.rot);
        pillar.pos[1] += (floor_y + 1 - p_lo[1]) as f32;
        let (p_lo, p_hi) = body_cell_bounds(bodies.origin, &pillar, pillar.pos, pillar.rot);
        assert_eq!(p_lo[1], floor_y + 1, "pillar must rest on floor_y");
        // Verify the askew brick pillar touches directly beneath the plank at `y = floor_y + 15`.
        let touches_plank_bottom = (p_lo[2]..p_hi[2])
            .any(|z| (X + 60..X + 80).any(|x| pillar.solid(pillar.cell_at(bodies.origin.middle([x, floor_y + 15, z])).0)));
        assert!(touches_plank_bottom, "test setup: askew brick pillar must reach under the plank at y={}", floor_y + 15);
        bodies.list.push(pillar);
        // 80x3x6 wood plank resting across the 1.5 m post and the askew 20 deg brick pillar.
        let plank_size = [80, 3, 6];
        let plank = Body::new(2, block(plank_size, kind(WOOD, OWN)), plank_size, [X, floor_y + 16, Z]).seat(bodies.origin);
        bodies.next = 3;
        bodies.rest(plank);
        // The plank must NOT bake whole over the pouring pillar: unsupported span must chunk into falling bodies.
        assert!(
            bodies.list.len() > 1,
            "plank spanning post + askew pouring brick pillar baked permanently whole instead of chunking"
        );
        // Now rest the askew brick pillar so it pours to flat rubble, and settle all falling wood chunks.
        let pillar_body = bodies.list.remove(0);
        bodies.rest(pillar_body);
        let mut t = 0.0f32;
        while bodies.busy() > 0 && t < 10.0 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            t += 1.0 / 60.0;
        }
        assert_eq!(bodies.busy(), 0, "chunks and poured rubble must finish settling");
        // Zero floating wood cells left at plank height above the poured pillar.
        let floating_wood = bodies
            .ground
            .region([X + 20, floor_y + 15, Z - 2], [64, 6, 10])
            .cells
            .iter()
            .filter(|&&k| material(k) == WOOD)
            .count();
        assert_eq!(floating_wood, 0, "left {floating_wood} floating wood cells over the poured brick pillar");
    }

    /// #420 r3 fix 5: 4,096 brick cells buried inside a 100x100x100 concrete block must run `lay_spilt(HEAPS * 2)`
    /// in under 5 ms native (was 40-48 ms before climb striding, buried-column memoization, and escape probe caps).
    #[test]
    fn buried_spilt_rubble_inside_massive_concrete_block_stays_under_5ms() {
        let ground = city::ground(X, Z);
        let base_y = ground + 1;
        for (label, shape) in [("16x16x16", [16i32, 16, 16]), ("64x1x64", [64i32, 1, 64])] {
            let mut bodies = Bodies::new();
            let mut block_runs: Vec<Run> = Vec::new();
            for y in base_y..base_y + 100 {
                for z in Z..Z + 100 {
                    block_runs.push(Run { x0: X, x1: X + 100, y, z, kind: kind(CONCRETE, OWN) });
                }
            }
            bodies.ground.push(Edit::Runs(block_runs), false, None);
            // Warm overlapping sectors so the timer measures `lay_spilt`, not first-touch city sector generation.
            for sy in (base_y - 64..=base_y + 164).step_by(64) {
                for sz in (Z - 64..=Z + 164).step_by(64) {
                    for sx in (X - 64..=X + 164).step_by(64) {
                        let _ = bodies.ground.solid(sx, sy, sz);
                    }
                }
            }
            let ox = X + (100 - shape[0]) / 2;
            let oy = base_y + 10;
            let oz = Z + (100 - shape[2]) / 2;
            for dy in 0..shape[1] {
                for dz in 0..shape[2] {
                    for dx in 0..shape[0] {
                        bodies.spilt.push(([ox + dx, oy + dy, oz + dz], kind(BRICK, OWN)));
                    }
                }
            }
            assert_eq!(bodies.spilt.len(), HEAPS * 2);
            let t0 = std::time::Instant::now();
            bodies.lay_spilt(HEAPS * 2);
            let ms = t0.elapsed().as_secs_f64() * 1000.0;
            eprintln!("buried 4096-cell lay_spilt ({label}): {ms:.2} ms");
            assert!(bodies.spilt.is_empty());
            // Unoptimized debug CI runs ~10-20x slower than release (0.6-1.6 ms release vs ~400+ ms unbudgeted debug).
            let budget_ms = if cfg!(debug_assertions) { 100.0 } else { 5.0 };
            assert!(
                ms < budget_ms,
                "buried 4096-cell lay_spilt ({label}) took {ms:.2} ms (budget < {budget_ms:.0} ms)"
            );
        }
    }

    /// #350's bar: newly released bodies adjacent to standing walls on both faces must not flip `floor(pos + r)` into
    /// either wall across shifted origins, and equidistant corner tie-breaks in `way_back` must not flip normals under
    /// a 1-ULP origin shift. It fails on main and on #355, which took out the corner inset and the tie guard that
    /// made it pass; it is ignored until #350's contact unit lands them again.
    #[test]
    #[ignore = "#350: needs the corner inset in Body::new and the way_back tie guard, which moved out of #355 to #350's unit"]
    fn fresh_body_contacts_and_way_back_are_origin_invariant() {
        let ground = city::ground(X, Z);
        let base_y = ground + 20;
        let run_step0 = |ox: i32, oz: i32| {
            let mut bodies = Bodies::with_unshifted_origin();
            bodies.fixed = true;
            bodies.recentre_on(Origin { x: X + ox, z: Z + oz });
            // Standing walls flush against BOTH `z = Z - 1` and `z = Z + 10` around `[X..X+10, base_y..base_y+12, Z..Z+10]`.
            let mut walls: Vec<Run> = Vec::new();
            for z_wall in [Z - 1, Z + 10] {
                for y in base_y - 4..base_y + 16 {
                    walls.push(Run { x0: X - 2, x1: X + 12, y, z: z_wall, kind: kind(CONCRETE, OWN) });
                }
            }
            bodies.ground.push(Edit::Runs(walls), false, None);
            // Non-symmetric L-shaped body so `b.com` is non-integer (triggering exact-integer `born + com - com` ULP flips
            // if corners are not inset into their solid octant).
            let size = [10, 12, 10];
            let mut cells = vec![0 as Kind; size[0] * size[1] * size[2]];
            for y in 0..size[1] {
                for z in 0..size[2] {
                    for x in 0..size[0] {
                        if x < 7 || z < 6 {
                            cells[x + size[0] * (z + size[2] * y)] = kind(BRICK, OWN);
                        }
                    }
                }
            }
            let body = Body::new(1, cells, size, [X, base_y, Z]).seat(bodies.origin);
            bodies.list.push(body);
            let mut rb = 16usize;
            bodies.step(STEP, &mut rb);
            (bodies.touches.len(), bodies.place_of(&bodies.list[0]), bodies.list[0].vel)
        };
        let (t0, p0, v0) = run_step0(0, 0);
        assert_eq!(t0, 0, "freshly cut body adjacent to standing walls must not snag them on step 0");
        for (ox, oz) in [(36, -23), (37, -23), (37, 23), (-300, 150), (300, -150)] {
            let (t, p, v) = run_step0(ox, oz);
            assert_eq!(t, 0, "shift ({ox},{oz}) snagged adjacent standing wall with {t} step-0 touches");
            let dp = (0..3).map(|a| (p[a] - p0[a]).abs()).fold(0.0f64, f64::max);
            let dv = (0..3).map(|a| (v[a] - v0[a]).abs()).fold(0.0f32, f32::max);
            assert!(dp < 1e-3 && dv < 1e-3, "shift ({ox},{oz}) diverged on step 0: dp={dp} dv={dv}");
        }

        // Direct `way_back` equidistant tie-break check: a point at `(x + 0.7, y + 0.7, z + 0.5)` with both +Y and +X
        // open is equidistant (0.3 cells) from both faces, so +Y must win consistently even when `x` is shifted by
        // 300 cells (`300.7f32 - 300.0 = 0.7000122`, which makes `first_x = 0.2999878 < 0.3` without the 1e-4 tie guard).
        let (n0, _) = way_back([0.7, 0.7, 0.5], [0, 0, 0], [0.0; 3], |c| c == [0, 0, 0]).unwrap();
        assert_eq!(n0, [0.0, 1.0, 0.0], "unshifted equidistant corner should prefer +Y");
        for shift_x in [37i32, -37, 300, -300, 1024] {
            let p = [shift_x as f32 + 0.7, 0.7, 0.5];
            let cell = [shift_x, 0, 0];
            let (n, _) = way_back(p, cell, [0.0; 3], |c| c == cell).unwrap();
            assert_eq!(n, n0, "way_back flipped normal at shift_x={shift_x}: got {n:?}, expected {n0:?}");
        }
    }

    /// #350: a whole run must not depend on where places are counted from. A wood slab cut free flush between two
    /// walls, a floor and a storey, shoved up as the charges throw the house test's storeys (11.6 cells a second),
    /// comes to rest as the same cells from origins up to 13,600 cells off, as far as the house's first bodies are born
    /// from the origin. It is small and goes the same way each time, so unlike the house a difference is a step that
    /// depends on the origin rather than chaos. It passes with and without #350's corner inset and `way_back` tie
    /// guard (the snag they prevent is at rest here); `fresh_body_contacts_and_way_back_are_origin_invariant` is the
    /// check that needs them.
    #[test]
    fn a_shoved_slab_between_walls_goes_the_same_from_every_origin() {
        let ground = city::ground(X, Z);
        let base_y = ground + 30;
        // What a run leaves: the cells of the world round the walls, and where each body still about is.
        let run = |dx: i32, dz: i32| {
            let mut bodies = Bodies::with_origin_shift(dx, dz);
            let mut walls: Vec<Run> = Vec::new();
            for z_wall in [Z - 1, Z + 10] {
                for y in base_y - 6..base_y + 18 {
                    walls.push(Run { x0: X - 2, x1: X + 12, y, z: z_wall, kind: kind(CONCRETE, OWN) });
                }
            }
            // A floor a little under it, and the storey over it, flush on its top.
            for z in Z - 1..Z + 11 {
                walls.push(Run { x0: X - 2, x1: X + 12, y: base_y - 3, z, kind: kind(CONCRETE, OWN) });
                walls.push(Run { x0: X - 2, x1: X + 12, y: base_y + 12, z, kind: kind(CONCRETE, OWN) });
            }
            bodies.ground.push(Edit::Runs(walls), false, None);
            // A wood L, so its middle is not on a whole cell, and it lands whole.
            let size = [10, 12, 10];
            let cells: Vec<Kind> = (0..1200).map(|i| { let (x, z) = (i % 10, (i / 10) % 10); if x < 7 || z < 6 { kind(WOOD, OWN) } else { 0 } }).collect();
            bodies.aim([X, base_y, Z]);
            let mut slab = Body::new(1, cells, size, [X, base_y, Z]).seat(bodies.origin);
            slab.vel = [0.0, 11.6, 0.0];
            bodies.list.push(slab);
            bodies.next = 2;
            let mut t = 0.0;
            while !bodies.list.is_empty() && t < 4.0 {
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                t += 1.0 / 60.0;
            }
            let mut left: Vec<(usize, [f64; 3])> = bodies.list.iter().map(|b| (b.count, bodies.place_of(b))).collect();
            left.sort_by(|a, b| a.partial_cmp(b).unwrap());
            (bodies.ground.region([X - 12, ground - 4, Z - 12], [36, 64, 36]).cells, left)
        };
        let (cells, left) = run(0, 0);
        let wood = cells.iter().filter(|&&k| k != 0 && material(k) == WOOD).count();
        assert!(wood > 1000, "the slab came to rest as {wood} cells of its 1,056");
        assert!(left.is_empty(), "something is still about after four seconds");
        for (dx, dz) in [(36, -23), (37, -23), (37, 23), (-300, 150), (300, -150), (-500, 480), (511, -511), (4000, -4000), (-13600, -9400)] {
            let (c, l) = run(dx, dz);
            assert!(c == cells, "from an origin ({dx}, {dz}) cells off, the slab came to rest as other cells");
            assert_eq!(l.len(), left.len(), "from an origin ({dx}, {dz}) cells off, other bodies are still about");
            for (a, b) in l.iter().zip(&left) {
                let off = (0..3).map(|k| (a.1[k] - b.1[k]).abs()).fold(0.0, f64::max);
                assert!(a.0 == b.0 && off < 1e-3, "from an origin ({dx}, {dz}) cells off, a body of {} cells is {off} cells from where it is otherwise", a.0);
            }
        }
    }

    #[test]
    fn what_goes_up_when_hit_sets_off_the_next() {
        // Three drums of the kind that goes up, put on the street by an edit, 2.5 m apart along a house front. A
        // charge catches the first and no other. Each goes off a moment after it is caught, and catches the next.
        use crate::city::{BLOCK_X, BLOCK_Z, Block, block as what};
        use crate::kinds::{CHARGED, STEEL, colour, kind};
        let (bx, bz) = (-12..12).flat_map(|bz| (-12..12).map(move |bx| (bx, bz))).find(|&(bx, bz)| what(bx, bz) == Block::Homes && city::ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80).unwrap();
        let (x, z) = (bx * BLOCK_X + 140 + 76 * 4 + 38, bz * BLOCK_Z + 150 - 30);
        let y = (0..3).map(|k| city::ground(x + 25 * k, z)).max().unwrap() + 6;
        let mut bodies = Bodies::new();
        let drums: Vec<[i32; 3]> = (0..3).map(|k| [x + 25 * k, y, z]).collect();
        for at in &drums {
            bodies.ground.push(Edit::Ball { centre: *at, radius: 4, kind: kind(STEEL, colour(0, 4)) | CHARGED }, false, None);
        }
        let left = |bodies: &mut Bodies, at: [i32; 3]| bodies.ground.region(at.map(|c| c - 4), [9; 3]).cells.iter().filter(|&&k| charged(k)).count();
        assert!(drums.iter().all(|at| left(&mut bodies, *at) > 200), "the drums are there");
        let wall = |bodies: &mut Bodies| bodies.ground.region([x - 20, y, z + 20], [110, 30, 30]).cells.iter().filter(|&&k| k != 0 && !crate::kinds::rubble(k)).count();
        let wall_before = wall(&mut bodies);
        // A charge of 12, 10 cells short of the first drum: the second is 35 off.
        let bursts = |bodies: &Bodies| { let (mut n, mut i) = (0, 0); while i < bodies.out.len() { n += (bodies.out[i] == BURST) as usize; i += 2 + bodies.out[i + 1] as usize } n };
        bodies.blast([x - 10, y, z], 12, None, false);
        assert_eq!(bursts(&bodies), 0, "nothing goes off in the same breath as the charge");
        assert_eq!([left(&mut bodies, drums[0]) > 0, left(&mut bodies, drums[1]) > 200, left(&mut bodies, drums[2]) > 200], [false, true, true], "the first drum is gone and the others stand");
        // When each went off, in sixtieths of a second.
        let mut went: Vec<i32> = Vec::new();
        for tick in 0..150 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            for _ in 0..bursts(&bodies) { went.push(tick) }
        }
        assert_eq!(went.len(), 3, "three drums went off, at {went:?}");
        assert!(went[0] >= 6 && went.windows(2).all(|w| w[1] - w[0] >= 6), "each a moment after the last: {went:?}");
        assert!(drums.iter().all(|at| left(&mut bodies, *at) == 0), "no drum is left");
        let wall_after = wall(&mut bodies);
        assert!(wall_after + 500 < wall_before, "the house front beside them is broken into: {wall_before} cells before, {wall_after} after");
        let mut t = 0.0;
        while bodies.busy() > 0 && t < 40.0 { bodies.out.clear(); bodies.advance(1.0 / 60.0); t += 1.0 / 60.0 }
        assert_eq!(bodies.busy(), 0, "all is at rest");
    }

    /// Not a check: how long the solver's calls take when big charges go off along a row of houses. `cargo test --release big_charges -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn big_charges_timed() {
        use crate::city::{BLOCK_X, BLOCK_Z, Block, block as what};
        use std::time::Instant;
        let (bx, bz) = (-12..12).flat_map(|bz| (-12..12).map(move |bx| (bx, bz))).find(|&(bx, bz)| what(bx, bz) == Block::Homes && city::ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80).unwrap();
        let (x, z) = (bx * BLOCK_X + 140 + 76 * 4 + 38, bz * BLOCK_Z + 150);
        let mut bodies = Bodies::new();
        let mut t = 0.0f32;
        let mut worst = (0.0f32, 0usize, 0.0f32);
        for k in 0..5 {
            let at = [x - 150 + k * 76, city::ground(x, z) + 20, z + 20];
            let t0 = Instant::now();
            let made = bodies.blast(at, 40, None, false);
            eprintln!("{t:5.1} s: blast {k} made {made} bodies in {:.0} ms; {} moving", t0.elapsed().as_secs_f32() * 1000.0, bodies.list.len());
            for _ in 0..54 {
                bodies.out.clear();
                let (n, t0) = (bodies.list.len(), Instant::now());
                bodies.advance(1.0 / 60.0);
                let ms = t0.elapsed().as_secs_f32() * 1000.0;
                if ms > worst.0 { worst = (ms, n, t) }
                if ms > 30.0 { eprintln!("{t:5.1} s: a call took {ms:.0} ms with {n} bodies ({} cells), {} points tried, {} pair points, {} crushes, {} put down", bodies.list.iter().map(|b| b.count).sum::<usize>(), bodies.tried, bodies.paired, bodies.crushes, bodies.rested.len()) }
                t += 1.0 / 60.0;
            }
        }
        while !bodies.list.is_empty() && t < 40.0 {
            bodies.out.clear();
            let (n, t0) = (bodies.list.len(), Instant::now());
            bodies.advance(1.0 / 60.0);
            let ms = t0.elapsed().as_secs_f32() * 1000.0;
            if ms > worst.0 { worst = (ms, n, t) }
            if ms > 30.0 { eprintln!("{t:5.1} s: a call took {ms:.0} ms with {n} bodies, {} points tried, {} pair points, {} crushes", bodies.tried, bodies.paired, bodies.crushes) }
            t += 1.0 / 60.0;
        }
        eprintln!("all at rest at {t:.1} s; the longest call took {:.0} ms with {} bodies at {:.1} s; {} bodies in all", worst.0, worst.1, worst.2, bodies.rested.len());
    }

    /// Not a check: where the stuff goes when the board's rubble and ruin rows are acted on the houses across from the
    /// start (#160). `cargo test --release where_the_stuff_goes -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn where_the_stuff_goes() {
        use crate::kinds::*;
        let home = [700, city::ground(700, 4070), 4070];
        let (low, size) = ([380, home[1] - 60, 3820], [640usize, 300, 320]);
        let built = |k: Kind| !matches!(material(k), 0 | EARTH | ROCK | GRASS | SAND | ASPHALT);
        // The rows as rows.mjs had them on November 12 (ruin has since used six charges of 32): where the eye is, how
        // it is turned and tilted, the charges' turns and size.
        let rows: [(&str, [i32; 3], f32, f32, [f32; 5], i32); 2] = [
            ("rubble", [home[0], home[1] + 35, home[2] + 40], 9f32.to_radians(), 12.6f32.to_radians(), [-0.22, 0.0, 0.22, -0.11, 0.11], 16),
            ("ruin", [home[0] + 80, home[1] + 170, home[2] + 130], 0.0, -0.62, [-0.5, -0.25, 0.0, 0.25, 0.5], 40),
        ];
        for (name, eye, yaw, pitch, turns, radius) in rows {
            // With fire too when asked: SPARKS=1.
            for spark in if std::env::var("SPARKS").is_ok() { vec![false, true] } else { vec![false] } {
                let mut bodies = Bodies::new();
                let before = Region::gather(low, size, &bodies.ground.edits, &mut bodies.ground.scratch);
                let solid = |r: &Region, p: [f32; 3]| {
                    let c = [p[0].floor() as i32 - low[0], p[1].floor() as i32 - low[1], p[2].floor() as i32 - low[2]];
                    c.iter().zip(size).all(|(&v, n)| v >= 0 && (v as usize) < n) && r.cells[r.at(c[0] as usize, c[1] as usize, c[2] as usize)] != 0
                };
                let (mut emptied, mut middle, mut glass, mut born_small, mut born_big, mut biggest, mut t) = (0usize, 0usize, 0usize, 0usize, 0usize, 0usize, 0.0f32);
                for turn in turns {
                    let (y, p) = (yaw + turn, pitch);
                    let f = [y.sin() * p.cos(), p.sin(), -y.cos() * p.cos()];
                    let now = Region::gather(low, size, &bodies.ground.edits, &mut bodies.ground.scratch);
                    let mut d = 0.0f32;
                    while d < 900.0 && !solid(&now, [eye[0] as f32 + f[0] * d, eye[1] as f32 + f[1] * d, eye[2] as f32 + f[2] * d]) { d += 0.5 }
                    let reach = d + radius as f32 * 0.3;
                    let at = [(eye[0] as f32 + f[0] * reach).round() as i32, (eye[1] as f32 + f[1] * reach).round() as i32, (eye[2] as f32 + f[2] * reach).round() as i32];
                    bodies.ground.push(Edit::Ball { centre: at, radius, kind: 0 }, false, None);
                    let left = Region::gather(low, size, &bodies.ground.edits, &mut bodies.ground.scratch);
                    bodies.ground.undo();
                    for i in 0..now.cells.len() {
                        if now.cells[i] != 0 && left.cells[i] == 0 {
                            emptied += 1;
                            let (x, yy, z) = ((i % size[0]) as i32 + low[0], (i / (size[0] * size[2])) as i32 + low[1], ((i / size[0]) % size[2]) as i32 + low[2]);
                            let dd = (x - at[0]).pow(2) + (yy - at[1]).pow(2) + (z - at[2]).pow(2);
                            if material(now.cells[i]) == GLASS { glass += 1 } else if (dd as f32) < (radius * radius) as f32 * 0.16 { middle += 1 }
                        }
                    }
                    let first = bodies.next;
                    bodies.blast(at, radius, None, spark);
                    for b in bodies.list.iter().filter(|b| b.id >= first) {
                        if b.count <= 100 { born_small += b.count } else { born_big += b.count }
                        biggest = biggest.max(b.count);
                    }
                    eprintln!("  {name} spark {spark}: charge at {at:?}, {d:.0} cells off; {} bodies now", bodies.list.len());
                    for _ in 0..40 { bodies.out.clear(); bodies.advance(1.0 / 60.0); t += 1.0 / 60.0 }
                }
                while (!bodies.list.is_empty() || !bodies.fire.alight.is_empty()) && t < 200.0 { bodies.out.clear(); bodies.advance(1.0 / 60.0); t += 1.0 / 60.0 }
                let after = Region::gather(low, size, &bodies.ground.edits, &mut bodies.ground.scratch);
                let (s0, s1) = (before.cells.iter().filter(|&&k| built(k)).count(), after.cells.iter().filter(|&&k| built(k)).count());
                // What is where nothing was: by height over the ground there, and street side or house side of the fronts.
                let (mut gone, mut new, mut by_height, mut street, mut wood0, mut wood1) = (0usize, 0usize, [0usize; 4], 0usize, 0usize, 0usize);
                for i in 0..before.cells.len() {
                    let (b, a) = (before.cells[i], after.cells[i]);
                    if matches!(material(b), WOOD | ROOFING | LEAVES) { wood0 += 1 }
                    if matches!(material(a), WOOD | ROOFING | LEAVES) { wood1 += 1 }
                    if b != 0 && a == 0 { gone += 1 }
                    if b == 0 && a != 0 {
                        new += 1;
                        let (x, y, z) = ((i % size[0]) as i32 + low[0], (i / (size[0] * size[2])) as i32 + low[1], ((i / size[0]) % size[2]) as i32 + low[2]);
                        let h = y - city::ground(x, z);
                        by_height[if h < 5 { 0 } else if h < 15 { 1 } else if h < 40 { 2 } else { 3 }] += 1;
                        if z >= 4000 { street += 1 }
                    }
                }
                eprintln!("{name}, sparks {spark}: at rest after {t:.0} s. Built cells {s0} before, {s1} after ({} lost).", s0 as i64 - s1 as i64);
                eprintln!("  the charges emptied {emptied}: {middle} in their middles (dust), {glass} glass (dust); bodies born of {born_small} cells in lumps of 100 or fewer, {born_big} in bigger (the biggest {biggest})");
                eprintln!("  cells gone from where they were {gone}; cells now where nothing was {new}: {} under 0.5 m over the ground, {} to 1.5 m, {} to 4 m, {} higher; {street} of them on the street side of the fronts", by_height[0], by_height[1], by_height[2], by_height[3]);
                eprintln!("  what burns (wood, roofing, leaves): {wood0} before, {wood1} after\n");
            }
        }
    }

    /// Not a check: what holds up what still stands when the board's ruin row has been acted (#160): for every built
    /// cell over the street's first metre, where the path that holds it reaches the ground (the box's floor or one
    /// of its sides) and what the path cost. `cargo test --release what_holds_a_gutted_front -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn what_holds_a_gutted_front() {
        use crate::kinds::*;
        let home = [700, city::ground(700, 4070), 4070];
        let eye = [home[0] + 80, home[1] + 170, home[2] + 130];
        let mut bodies = Bodies::new();
        let (low, size) = ([380, home[1] - 60, 3820], [640usize, 300, 320]);
        let mut struck: Vec<[i32; 3]> = Vec::new();
        for turn in [-0.9f32, -0.7, -0.5, -0.3, -0.1, 0.1, 0.3, 0.5, 0.7, 0.9] {
            let (y, p) = (turn, -0.62f32);
            let f = [y.sin() * p.cos(), p.sin(), -y.cos() * p.cos()];
            let mut d = 0.0f32;
            while d < 900.0 && !bodies.ground.solid((eye[0] as f32 + f[0] * d).floor() as i32, (eye[1] as f32 + f[1] * d).floor() as i32, (eye[2] as f32 + f[2] * d).floor() as i32) { d += 0.5 }
            let reach = d + 32.0 * 0.3;
            let at = [(eye[0] as f32 + f[0] * reach).round() as i32, (eye[1] as f32 + f[1] * reach).round() as i32, (eye[2] as f32 + f[2] * reach).round() as i32];
            bodies.blast(at, 32, None, std::env::var("SPARKS").is_ok());
            struck.push(at);
            for _ in 0..42 { bodies.out.clear(); let (n, big, t0) = (bodies.list.len(), bodies.list.iter().map(|b| b.count).max().unwrap_or(0), std::time::Instant::now()); bodies.advance(1.0 / 60.0); let ms = t0.elapsed().as_secs_f32() * 1e3; if ms > 80.0 { eprintln!("    a call took {ms:.0} ms with {n} bodies (the biggest {big} cells), {} after; {} words told", bodies.list.len(), bodies.out.len()) } }
        }
        // GRID=1: charges set through the houses as well, at the feet of the walls that carry them, every 5 m.
        if std::env::var("GRID").is_ok() {
            for z in [3850, 3900, 3950] {
                for x in (600..=950).step_by(50) {
                    let at = [x, city::ground(x, z) + 15, z];
                    let n = bodies.blast(at, 32, None, std::env::var("SPARKS").is_ok());
                    struck.push(at);
                    eprintln!("  charge at {at:?} made {n} bodies; {} moving", bodies.list.len());
                    for _ in 0..42 { bodies.out.clear(); let (n, big, t0) = (bodies.list.len(), bodies.list.iter().map(|b| b.count).max().unwrap_or(0), std::time::Instant::now()); bodies.advance(1.0 / 60.0); let ms = t0.elapsed().as_secs_f32() * 1e3; if ms > 80.0 { eprintln!("    a call took {ms:.0} ms with {n} bodies (the biggest {big} cells), {} after; {} words told", bodies.list.len(), bodies.out.len()) } }
                }
            }
        }
        let mut t = 0.0;
        while (!bodies.list.is_empty() || !bodies.far.is_empty()) && t < 120.0 { bodies.out.clear(); let (n, big, t0) = (bodies.list.len(), bodies.list.iter().map(|b| b.count).max().unwrap_or(0), std::time::Instant::now()); bodies.advance(1.0 / 60.0); let ms = t0.elapsed().as_secs_f32() * 1e3; if ms > 80.0 { eprintln!("    a call took {ms:.0} ms with {n} bodies (the biggest {big} cells), {} after; {} words told", bodies.list.len(), bodies.out.len()) } t += 1.0 / 60.0; if ((t * 60.0) as i32) % 120 == 0 { eprintln!("  {t:.0} s on: {} bodies moving of {} cells, {} born so far; lumps {}, broken {}, other under 160 cells {}, other bigger {}; points {}; oldest {:.0} s", bodies.list.len(), bodies.list.iter().map(|b| b.count).sum::<usize>(), bodies.next, bodies.list.iter().filter(|b| b.lump).count(), bodies.list.iter().filter(|b| !b.lump && b.broken > 0).count(), bodies.list.iter().filter(|b| !b.lump && b.broken == 0 && b.count < 160).count(), bodies.list.iter().filter(|b| !b.lump && b.broken == 0 && b.count >= 160).count(), bodies.list.iter().map(|b| b.points.len()).sum::<usize>(), bodies.list.iter().map(|b| b.age).fold(0.0, f32::max)) } }
        eprintln!("at rest {t:.0} s after the last charge; {} bodies in all, {} still moving, {} crushes", bodies.next, bodies.list.len(), bodies.crushes);
        SPENT.with(|s| { let s = s.borrow(); eprintln!("the steps spent: points against the world {:.1} s, bodies against bodies {:.1} s, the touches' pushes {:.1} s ({:.0} touches in all), easing and crushing {:.1} s, breaking {:.1} s, moving on and lying down {:.1} s", s[0], s[1], s[2], s[6], s[3], s[4], s[5]) });
        if std::env::var("FAST").is_ok() { return }
        let tell = |name: &str, r: &Region| {
            let (out, join, cost) = support::loose_how(r, None);
            let [nx, _, nz] = r.size;
            let layer = nx * nz;
            // Where each cell's path ends: 1 the floor, 2 to 5 the sides -x, +x, -z, +z; 0 not followed yet.
            let mut root = vec![0u8; r.cells.len()];
            let (mut by_root, mut by_cost, mut by_stuff, mut unheld) = ([0usize; 6], [0usize; 6], std::collections::BTreeMap::<(u8, u8), usize>::new(), 0usize);
            let mut path: Vec<usize> = Vec::new();
            for i in 0..r.cells.len() {
                let k = r.cells[i];
                if k == 0 || support::is_ground(k) { continue }
                let (x, y, z) = (i % nx, i / layer, i / nx % nz);
                if (r.low[1] + y as i32) < city::ground(r.low[0] + x as i32, r.low[2] + z as i32) + 10 { continue }
                if out[i] { unheld += 1; continue }
                path.clear();
                let mut j = i;
                while root[j] == 0 {
                    path.push(j);
                    let (jx, jy, jz) = (j % nx, j / layer, j / nx % nz);
                    match join[j] & 127 {
                        1 => { root[j] = if jx == 0 { 2 } else if jx == nx - 1 { 3 } else if jz == 0 { 4 } else if jz == nz - 1 { 5 } else if jy == 0 { 1 } else { 1 }; }
                        2 => j -= layer,
                        3 => j -= 1,
                        4 => j += 1,
                        5 => j -= nx,
                        6 => j += nx,
                        7 => j += layer,
                        _ => { root[j] = 1 }
                    }
                }
                let at = root[j];
                for &p in &path { root[p] = at }
                by_root[at as usize] += 1;
                let c = cost[i];
                let b = if c == 0 { 0 } else if c <= 10 { 1 } else if c <= 30 { 2 } else if c <= 50 { 3 } else if c <= 90 { 4 } else { 5 };
                by_cost[b] += 1;
                if c > 0 { *by_stuff.entry((material(k), b as u8)).or_insert(0) += 1 }
            }
            eprintln!("{name}: paths end at the floor {}, the sides -x {}, +x {}, -z {}, +z {}; not held {unheld}", by_root[1], by_root[2], by_root[3], by_root[4], by_root[5]);
            eprintln!("  by cost: resting all the way {}, 1 to 10 {}, to 30 {}, to 50 {}, to 90 {}, more {}", by_cost[0], by_cost[1], by_cost[2], by_cost[3], by_cost[4], by_cost[5]);
            eprintln!("  not resting, by (material, cost band): {by_stuff:?}");
            // The pieces the unheld cells make, and why each is or is not let go.
            let unreached = (0..r.cells.len()).filter(|&i| out[i] && cost[i] == 255).count();
            eprintln!("  of all unheld cells {} were never reached, {} were on a join that tore", unreached, out.iter().filter(|&&l| l).count() - unreached);
            let mut seen = vec![false; r.cells.len()];
            let mut pieces: Vec<(usize, [usize; 3], [usize; 3], usize)> = Vec::new();
            for start in 0..r.cells.len() {
                if !out[start] || seen[start] { continue }
                let (mut n, mut lo, mut hi, mut torn, mut stack) = (0usize, [usize::MAX; 3], [0usize; 3], 0usize, vec![start]);
                seen[start] = true;
                while let Some(i) = stack.pop() {
                    n += 1;
                    if cost[i] != 255 { torn += 1 }
                    let c = [i % nx, i / layer, i / nx % nz];
                    for a in 0..3 { lo[a] = lo[a].min(c[a]); hi[a] = hi[a].max(c[a]) }
                    let mut go = |j: usize| if out[j] && !seen[j] { seen[j] = true; stack.push(j) };
                    if c[0] > 0 { go(i - 1) }
                    if c[0] + 1 < nx { go(i + 1) }
                    if c[2] > 0 { go(i - nx) }
                    if c[2] + 1 < nz { go(i + nx) }
                    if c[1] > 0 { go(i - layer) }
                    if c[1] + 1 < r.size[1] { go(i + layer) }
                }
                pieces.push((n, lo, hi, torn));
            }
            pieces.sort_unstable_by_key(|p| std::cmp::Reverse(p.0));
            for (n, lo, hi, torn) in pieces.iter().take(8) {
                let edge = lo[0] == 0 || lo[2] == 0 || hi[0] == nx - 1 || hi[2] == nz - 1 || hi[1] == r.size[1] - 1;
                eprintln!("    a piece of {n} cells ({torn} on torn joins) from {:?} to {:?} in the world{}", [0, 1, 2].map(|a| r.low[a] + lo[a] as i32), [0, 1, 2].map(|a| r.low[a] + hi[a] as i32), if edge { ": at the box's edge, left alone" } else { "" });
            }
            eprintln!("    {} pieces in all", pieces.len());
        };
        let untouched = Region::gather(low, size, &[], &mut bodies.ground.scratch);
        tell("the whole row before anything, in one box", &untouched);
        let t0 = std::time::Instant::now();
        let whole = Region::gather(low, size, &bodies.ground.edits, &mut bodies.ground.scratch);
        let t1 = std::time::Instant::now();
        support::loose(&whole);
        eprintln!("gathering the whole row ({} edits) took {:.0} ms, asking what is loose in it {:.0} ms", bodies.ground.edits.len(), (t1 - t0).as_secs_f32() * 1e3, t1.elapsed().as_secs_f32() * 1e3);
        tell("the whole row in one box", &whole);
        // Asked again where each charge went off, round after round, until nothing more comes loose.
        let census = |bodies: &mut Bodies| {
            let r = Region::gather(low, size, &bodies.ground.edits, &mut bodies.ground.scratch);
            let (mut high, mut street) = (0usize, 0usize);
            for i in 0..r.cells.len() {
                let k = r.cells[i];
                if k == 0 || support::is_ground(k) { continue }
                let (x, y, z) = (low[0] + (i % size[0]) as i32, low[1] + (i / (size[0] * size[2])) as i32, low[2] + (i / size[0] % size[2]) as i32);
                let h = y - city::ground(x, z);
                if z < 4000 && h >= 30 && x >= 560 && x < 980 { high += 1 }
                if z >= 4012 && h >= 2 { street += 1 }
            }
            (high, street)
        };
        eprintln!("built cells 3 m or more up behind the fronts, and cells over the street: {:?}", census(&mut bodies));
        if std::env::var("AGAIN").is_ok() {
            for round in 0..8 {
                let (mut made, t0) = (0, std::time::Instant::now());
                for at in &struck { made += bodies.release(*at, 0) }
                let ms = t0.elapsed().as_secs_f32() * 1e3;
                let cells: usize = bodies.list.iter().map(|b| b.count).sum();
                let biggest = bodies.list.iter().map(|b| (b.count, b.stuff)).max().unwrap_or((0, 0));
                let mut t = 0.0;
                while (!bodies.list.is_empty() || !bodies.far.is_empty()) && t < 120.0 { bodies.out.clear(); bodies.advance(1.0 / 60.0); t += 1.0 / 60.0 }
                eprintln!("round {round}: asking again made {made} bodies of {cells} cells (the biggest {biggest:?}) in {ms:.0} ms, at rest in {t:.0} s; {:?}", census(&mut bodies));
                if made == 0 { break }
            }
        }
        for at in [struck[4], struck[5]] {
            let r = Region::gather([at[0] - 80, at[1] - 48, at[2] - 80], SETTLE, &bodies.ground.edits, &mut bodies.ground.scratch);
            let t0 = std::time::Instant::now();
            support::loose(&r);
            eprintln!("asking what is loose in the box round a charge took {:.0} ms", t0.elapsed().as_secs_f32() * 1e3);
            tell(&format!("the box round the charge at {at:?}"), &r);
        }
    }

    #[test]
    fn what_a_blast_loosens_becomes_bodies_and_lies_down() {
        // The house front the support rule's own check breaks: a street's edge in a block of homes, blasted along its ground floor.
        use crate::city::{BLOCK_X, BLOCK_Z, Block, block as what};
        let (bx, bz) = (-12..12).flat_map(|bz| (-12..12).map(move |bx| (bx, bz))).find(|&(bx, bz)| what(bx, bz) == Block::Homes && city::ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80).unwrap();
        let (x, z) = (bx * BLOCK_X + 140 + 76 * 4 + 38, bz * BLOCK_Z + 150);
        let y = city::ground(x, z) + 14;
        let mut bodies = Bodies::new();
        for i in 0..5 {
            for j in 0..3 {
                bodies.ground.push(Edit::Ball { centre: [x - 40 + i * 20, y, z + j * 30], radius: 16, kind: 0 }, false, None);
            }
        }
        let at = [x, y, z];
        // What is built in a box well round the house, before anything moves and when all is still again.
        let (low, size) = ([x - 200, y - 80, z - 200], [400usize, 320, 400]);
        let built = |bodies: &mut Bodies| Region::gather(low, size, &bodies.ground.edits, &mut bodies.ground.scratch).cells.iter().filter(|&&k| k != 0 && !crate::support::is_ground(k)).count();
        let before = built(&mut bodies);
        let made = bodies.release(at, 16);
        assert!(made > 0, "nothing came loose");
        let loose: usize = bodies.list.iter().map(|b| b.count).sum();
        run(&mut bodies, 40.0);
        assert!(bodies.list.is_empty(), "{} bodies never came to rest", bodies.list.len());
        // No cell is made by falling, and under a tenth are lost: what lands hard breaks, and the smallest bits of that are dust.
        let after = built(&mut bodies);
        assert!(after <= before && (before - after) * 10 < loose, "{before} cells were built before {loose} of them came loose, and {after} when they lay down")
    }

    #[test]
    fn island_stack_of_three_persistent_bodies_sleeps_and_wakes_together() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        let size = [10, 4, 10];
        for level in 0..3 {
            let mut b = Body::new(level + 1, block(size, kind(crate::kinds::WOOD, OWN)), size, [X, ground + 1 + level as i32 * 4, Z]).seat(bodies.origin);
            b.persist_sleep = true;
            bodies.list.push(b);
        }
        // Let the stack settle and fall asleep together as one island.
        let mut t = 0.0f32;
        while bodies.busy() > 0 && t < 8.0 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            t += 1.0 / 60.0;
        }
        assert_eq!(bodies.list.len(), 3, "persistent bodies must stay as oriented rigid bodies rather than converting to world cells");
        assert!(bodies.list.iter().all(|b| b.asleep), "all 3 stacked bodies must sleep together: {:?}", bodies.list.iter().map(|b| (b.id, b.asleep, b.vel, b.still, b.island_id)).collect::<Vec<_>>());
        let island_id = bodies.list[0].island_id;
        assert_ne!(island_id, 0, "sleeping stack must have a non-zero island id");
        assert!(bodies.list.iter().all(|b| b.island_id == island_id), "all 3 stacked bodies must share one island id: {:?}", bodies.list.iter().map(|b| b.island_id).collect::<Vec<_>>());
        assert_eq!(bodies.busy(), 0);

        // Verify 0 velocity/position updates while asleep, even when an unrelated awake body elsewhere forces `step()` to run.
        // Read in the world's cells, and the distant body seated by the origin the stack is counted from (#321).
        let saved_origin = bodies.origin;
        let saved: Vec<([f64; 3], Q)> = bodies.list.iter().map(|b| (bodies.place_of(b), b.rot)).collect();
        let mut distant = Body::new(99, block([6, 6, 6], kind(crate::kinds::WOOD, OWN)), [6, 6, 6], [X + 400, ground + 80, Z + 400]).seat(bodies.origin);
        distant.persist_sleep = true;
        bodies.list.push(distant);
        for _ in 0..30 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            for (k, &(pos, rot)) in saved.iter().enumerate() {
                assert!(bodies.list[k].asleep, "sleeping stack body {k} must stay asleep");
                assert_eq!(bodies.list[k].vel, [0.0; 3], "sleeping stack body {k} must have 0 velocity updates");
                assert_eq!(bodies.list[k].spin, [0.0; 3], "sleeping stack body {k} must have 0 spin updates");
                let now = bodies.place_of(&bodies.list[k]);
                if bodies.origin == saved_origin {
                    assert_eq!(now, pos, "sleeping stack body {k} must not drift while asleep");
                } else {
                    assert!((0..3).all(|a| (now[a] - pos[a]).abs() < 1e-4), "sleeping stack body {k} drifted across origin recentre: {now:?} vs {pos:?}");
                }
                assert_eq!(bodies.list[k].rot, rot, "sleeping stack body {k} must not rotate while asleep");
            }
        }
        bodies.list.pop();

        // Wake ONLY the bottom body via `wake_in_aabb` covering strictly the bottom half of body 0 (well below body 1 & 2).
        let bottom_aabb = bodies.list[0].aabb();
        let bottom_lo = bottom_aabb.min;
        let bottom_hi = [bottom_aabb.max[0], bottom_aabb.min[1] + 1.0, bottom_aabb.max[2]];
        assert!(!bodies.list[1].aabb().intersects(&Aabb::new(bottom_lo, bottom_hi)), "query box must not touch middle body");
        assert!(!bodies.list[2].aabb().intersects(&Aabb::new(bottom_lo, bottom_hi)), "query box must not touch top body");
        bodies.wake_in_aabb(bottom_lo, bottom_hi);
        assert!(bodies.list.iter().all(|b| !b.asleep), "waking the bottom body must wake all 3 bodies in its island immediately");

        // Let them sleep again, then verify direct wake (`list[0].asleep = false`) wakes all 3 in the exact same step.
        t = 0.0;
        while bodies.busy() > 0 && t < 8.0 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            t += 1.0 / 60.0;
        }
        assert!(bodies.list.iter().all(|b| b.asleep));
        bodies.list[0].asleep = false;
        let mut rest_budget = 4;
        bodies.step(STEP, &mut rest_budget);
        assert!(bodies.list.iter().all(|b| !b.asleep), "waking the bottom body must wake all 3 in the same step");
    }

    #[test]
    fn hybrid_persist_policy_keeps_structural_bodies_and_pours_brittle_rubble() {
        let ground = city::ground(X, Z);
        // Unit policy checks on `qualifies_for_persist_sleep`.
        let wood_prop = Body::new(1, block([6, 6, 6], kind(crate::kinds::WOOD, OWN)), [6, 6, 6], [X, ground + 10, Z]); // 216 cells wood
        assert!(wood_prop.qualifies_for_persist_sleep());

        let small_brick = Body::new(2, block([6, 6, 6], kind(BRICK, OWN)), [6, 6, 6], [X, ground + 10, Z]); // 216 cells brittle < 250
        assert!(!small_brick.qualifies_for_persist_sleep());

        let big_brick = Body::new(3, block([8, 6, 6], kind(BRICK, OWN)), [8, 6, 6], [X, ground + 10, Z]); // 288 cells brittle >= 250
        assert!(big_brick.qualifies_for_persist_sleep());

        let mut lump = Body::new(4, block([8, 6, 6], kind(crate::kinds::WOOD, OWN)), [8, 6, 6], [X, ground + 10, Z]);
        lump.lump = true;
        assert!(!lump.qualifies_for_persist_sleep());

        let mut passing = Body::new(5, block([8, 6, 6], kind(crate::kinds::WOOD, OWN)), [8, 6, 6], [X, ground + 10, Z]);
        passing.passing = true;
        assert!(!passing.qualifies_for_persist_sleep());

        let tiny = Body::new(6, block([4, 4, 4], kind(crate::kinds::WOOD, OWN)), [4, 4, 4], [X, ground + 10, Z]); // 64 < SMALL
        assert!(!tiny.qualifies_for_persist_sleep());

        // End-to-end check: structural prop sleeps in place while small brittle masonry converts back to world cells.
        let mut bodies = Bodies::new();
        bodies.persist_debris = true;
        let mut prop = wood_prop;
        prop.persist_sleep = prop.qualifies_for_persist_sleep();
        let mut rubble_block = Body::new(7, block([6, 6, 6], kind(BRICK, OWN)), [6, 6, 6], [X + 30, ground + 10, Z]);
        rubble_block.persist_sleep = rubble_block.qualifies_for_persist_sleep();
        bodies.list.push(prop);
        bodies.list.push(rubble_block);

        let mut t = 0.0f32;
        while bodies.busy() > 0 && t < 8.0 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            t += 1.0 / 60.0;
        }
        assert_eq!(bodies.list.len(), 1, "brittle masonry < 250 cells must pour into world cells while structural prop persists");
        assert_eq!(bodies.list[0].id, 1);
        assert!(bodies.list[0].asleep);
    }

    #[test]
    fn bodies_broadphase_query_and_raycast_find_expected_bodies() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        bodies.list.push(Body::new(1, block([8, 8, 8], kind(crate::kinds::WOOD, OWN)), [8, 8, 8], [X, ground + 10, Z]));
        bodies.list.push(Body::new(2, block([8, 8, 8], kind(crate::kinds::WOOD, OWN)), [8, 8, 8], [X + 40, ground + 10, Z]));
        bodies.list.push(Body::new(3, block([8, 8, 8], kind(crate::kinds::WOOD, OWN)), [8, 8, 8], [X + 20, ground + 50, Z]));
        bodies.rebuild_broadphase();

        let mut hits = Vec::new();
        bodies.broadphase_query_aabb(
            Aabb::new([X as f32 - 2.0, (ground + 8) as f32, Z as f32 - 2.0], [X as f32 + 12.0, (ground + 20) as f32, Z as f32 + 12.0]),
            &mut hits,
        );
        assert_eq!(hits, vec![0]);

        let origin = [X as f32 - 10.0, (ground + 14) as f32, (Z + 4) as f32];
        let inv_dir = [1.0, f32::INFINITY, f32::INFINITY];
        bodies.broadphase_raycast(origin, inv_dir, 100.0, &mut hits);
        assert_eq!(hits, vec![0, 1], "horizontal +X ray must hit bodies 0 and 1 and skip elevated body 2");
    }

    #[test]
    fn systemic_hinge_anchor_destruction_drops_door() {
        let ground = city::ground(X, Z);
        let y0 = ground + 90;
        let mut bodies = Bodies::new();

        // Build a solid concrete doorframe post high above the street so the door hangs over open air.
        let post: Vec<Run> = (y0..y0 + 16)
            .map(|y| Run { x0: X, x1: X + 1, y, z: Z, kind: kind(CONCRETE, OWN) })
            .collect();
        bodies.ground.push(Edit::Runs(post), false, None);
        assert!(bodies.ground.solid(X, y0 + 8, Z), "anchor voxel must start solid");

        // Spawn a wooden door panel beside the post with open air underneath it.
        let door_size = [8, 12, 2];
        let door = Body::new(1, block(door_size, kind(WOOD, OWN)), door_size, [X + 2, y0 + 2, Z]).seat(bodies.origin);
        let initial_y = door.pos[1];
        bodies.list.push(door);
        bodies.next = 2;

        // Hinge the door to the world doorframe voxel `(X, y0 + 8, Z)`.
        let pivot = [(X + 2) as f32, (y0 + 8) as f32, Z as f32 + 1.0];
        let jid = bodies.add_hinge(0, 1, pivot, [0.0, 1.0, 0.0], [X, y0 + 8, Z]);
        assert_ne!(jid, 0, "hinge creation must return a non-zero joint id");
        assert_eq!(bodies.joints.active_count(), 1);

        // Hold for 0.6 s: the hinge supports the door against gravity and prevents solidification.
        for _ in 0..36 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        assert_eq!(bodies.joints.active_count(), 1, "hinge must stay intact while its world voxel stands");
        assert_eq!(bodies.list.len(), 1, "hinged door must remain a dynamic body");
        let y_held = bodies.list[0].pos[1];
        assert!(
            (y_held - initial_y).abs() < 1.5,
            "hinged door must stay suspended near initial_y={initial_y:.2} (got {y_held:.2})"
        );

        // Destroy the world voxel anchoring the hinge via `blast`: the joint must snap automatically.
        bodies.blast([X, y0 + 8, Z], 4, None, false);
        assert!(!bodies.ground.solid(X, y0 + 8, Z), "blast must clear the hinge anchor voxel");
        assert_eq!(bodies.joints.active_count(), 0, "destroying the anchor voxel must snap the hinge automatically");

        // Step another 0.5 s: the unhinged door falls freely under gravity.
        for _ in 0..30 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        let door_after = bodies.list.iter().find(|b| b.id == 1).expect("door should still be falling in air");
        assert!(
            door_after.pos[1] < initial_y - 6.0 && door_after.vel[1] < -20.0,
            "unhinged door must fall under gravity (initial_y={initial_y:.2}, pos_y={:.2}, vel_y={:.2})",
            door_after.pos[1],
            door_after.vel[1]
        );
    }

    #[test]
    fn systemic_burning_wood_floats_and_extinguishes_in_water() {
        let ground = city::ground(X, Z);
        let sea_y = (ground + 70) as f32;
        let mut bodies = Bodies::new();
        bodies.set_env(Some(sea_y), 0.0);

        // Drop a burning wooden crate from above the sea plane so it plunges underwater,
        // quenches with steam puffs, and floats near its hydrostatic equilibrium waterline.
        let wood = kind(WOOD, OWN);
        let size = [6, 4, 6];
        let mut crate_body = Body::new(1, block(size, wood), size, [X, sea_y as i32 + 10, Z]);
        crate_body.persist_sleep = true;
        bodies.list.push(crate_body);
        bodies.next = 2;

        // Ignite bottom and middle cells of the wooden crate.
        assert!(bodies.fire.ignite_body(1, [2, 0, 2], wood));
        assert!(bodies.fire.ignite_body(1, [3, 1, 3], wood));
        assert!(bodies.fire.ignite_body(1, [2, 2, 2], wood));
        assert!(bodies.fire.dynamic_cell_count() >= 3);

        let steam_kind = kind(WATER, crate::kinds::WHITE) as u32;
        let mut saw_steam = false;
        let mut min_y = f32::MAX;
        for _ in 0..240 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            if let Some(b) = bodies.list.iter().find(|b| b.id == 1) {
                min_y = min_y.min(b.pos[1]);
            }
            let mut i = 0;
            while i < bodies.out.len() {
                let tag = bodies.out[i];
                let len = bodies.out[i + 1] as usize;
                if tag == DUST && len >= 5 && bodies.out[i + 5] == steam_kind {
                    saw_steam = true;
                }
                i += 2 + len;
            }
        }

        let b = bodies.list.iter().find(|b| b.id == 1).expect("wooden body must remain afloat");
        assert!(saw_steam, "water quenching dynamic fire must emit steam DUST puffs");
        assert_eq!(
            bodies.fire.dynamic_cell_count(),
            0,
            "plunging burning wood into water must extinguish its flames"
        );
        // Equilibrium COM of a 4-cell wood block (rho=0.6 vs 1.025) sits ~0.34 cells below sea_y.
        assert!(
            b.pos[1] > sea_y - 3.0 && b.pos[1] < sea_y + 3.0,
            "wooden crate must float near sea_y={sea_y:.1} (got pos_y={:.2}, min_y={min_y:.2}, ground={ground})",
            b.pos[1]
        );
    }

    #[test]
    fn systemic_bullet_penetrates_wood_and_hits_ragdoll() {
        use crate::ragdoll::{BoneId, POSE_WIRE_BYTES, RagdollMode, unpack_pose};

        let ground = city::ground(X, Z);
        let base_y = ground + 90;
        let mut bodies = Bodies::new();

        // Build a concrete floor platform and a 1-cell wooden wall panel in front of the ragdoll.
        let mut runs: Vec<Run> = Vec::new();
        for z in Z - 12..=Z + 12 {
            runs.push(Run { x0: X - 10, x1: X + 40, y: base_y - 1, z, kind: kind(CONCRETE, OWN) });
        }
        for y in base_y..base_y + 22 {
            for z in Z - 6..=Z + 6 {
                runs.push(Run { x0: X + 10, x1: X + 11, y, z, kind: kind(WOOD, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);

        // Spawn a standing active ragdoll behind the wood wall.
        let rid = bodies.ragdoll_spawn([(X + 22) as f32, base_y as f32, Z as f32], 0.0);
        assert_eq!(bodies.ragdolls.len(), 1);
        assert_eq!(bodies.ragdolls[0].ragdoll.mode, RagdollMode::Locomotion);

        let chest = bodies.origin.told(bodies.ragdolls[0].ragdoll.bones[BoneId::Chest.index()].pos);
        let panel_cell = [X + 10, chest[1].floor() as i32, chest[2].floor() as i32];
        assert!(bodies.ground.solid(panel_cell[0], panel_cell[1], panel_cell[2]), "wood panel must stand before shot");

        // Fire a 5.56mm rifle bullet straight through the wood panel into the ragdoll's chest.
        let pid = bodies.ballistics_fire(
            crate::ballistics::Caliber::Rifle556,
            [(X + 2) as f32, chest[1], chest[2]],
            [1.0, 0.0, 0.0],
        );
        assert_ne!(pid, 0);

        bodies.out.clear();
        bodies.advance(1.0 / 60.0);

        // 1. Wood panel was penetrated and chipped out.
        assert!(
            !bodies.ground.solid(panel_cell[0], panel_cell[1], panel_cell[2]),
            "rifle bullet must punch through and chip wood panel cell {panel_cell:?}"
        );
        // 2. Ragdoll behind panel took the chest impact and entered HitReaction.
        assert_eq!(
            bodies.ragdolls[0].ragdoll.mode,
            RagdollMode::HitReaction,
            "penetrating rifle bullet must trigger ragdoll HitReaction"
        );
        assert!(
            bodies.ragdolls[0].ragdoll.bones[BoneId::Chest.index()].vel[0] > 0.1,
            "chest bone must gain forward +X velocity from bullet momentum transfer"
        );

        // 3. `POSE` (tag 14) record emitted with 1 + 17 = 18 payload words unpacking cleanly to 67 bytes.
        let mut unpacked_pose = None;
        let mut i = 0;
        while i < bodies.out.len() {
            let tag = bodies.out[i];
            let len = bodies.out[i + 1] as usize;
            if tag == POSE {
                assert_eq!(len, 18, "POSE record payload must be ragdoll_id + 17 packed u32 words");
                assert_eq!(bodies.out[i + 2], rid);
                let mut padded = [0u8; 68];
                for k in 0..17 {
                    padded[k * 4..k * 4 + 4].copy_from_slice(&bodies.out[i + 3 + k].to_le_bytes());
                }
                let raw: [u8; POSE_WIRE_BYTES] = padded[..POSE_WIRE_BYTES].try_into().unwrap();
                unpacked_pose = Some(unpack_pose(&raw));
            }
            i += 2 + len;
        }
        let pose = unpacked_pose.expect("Bodies::advance must emit a POSE (tag 14) wire record");
        assert_eq!(pose.mode, RagdollMode::HitReaction);
        assert!(pose.pelvis_pos.iter().all(|v| v.is_finite()));
    }

    #[test]
    fn systemic_mirror_laser_ignites_wood_around_corner() {
        let ground = city::ground(X, Z);
        let y0 = ground + 95;
        let mut bodies = Bodies::new();

        // Build:
        // - A concrete baffle wall between `(X, y0, Z)` and `(X + 40, y0, Z)` blocking direct sight.
        // - A `POLISHED | STEEL` mirror wall at `z = Z + 20` (facing `-Z`).
        // - A flammable `WOOD` wall around the corner at `x = X + 40`.
        let mut runs: Vec<Run> = Vec::new();
        for y in y0 - 2..=y0 + 2 {
            for z in Z - 5..=Z + 5 {
                runs.push(Run { x0: X + 20, x1: X + 21, y, z, kind: kind(CONCRETE, OWN) });
                runs.push(Run { x0: X + 40, x1: X + 41, y, z, kind: kind(WOOD, OWN) });
            }
            runs.push(Run {
                x0: X + 14,
                x1: X + 28,
                y,
                z: Z + 20,
                kind: kind(crate::kinds::STEEL, OWN) | crate::kinds::POLISHED,
            });
        }
        bodies.ground.push(Edit::Runs(runs), false, None);

        // Fire a 45-degree laser toward `(1, 0, 1)`: bounces off the polished mirror at `z = Z + 20`
        // into `(1, 0, -1)` around the concrete corner and strikes the wood wall at `x = X + 40`.
        let origin = [X as f32 + 0.5, y0 as f32 + 0.5, Z as f32 + 0.5];
        let segs = bodies.beams_fire(origin, [1.0, 0.0, 1.0], 200.0, 0.1);
        assert!(segs >= 2, "laser must bounce off the POLISHED mirror (segments={segs})");
        assert!(
            bodies
                .last_beam
                .events
                .iter()
                .any(|e| matches!(e, crate::beams::BeamEvent::MirrorBounce { .. })),
            "expected a MirrorBounce event off POLISHED steel"
        );
        assert!(
            bodies
                .last_beam
                .events
                .iter()
                .any(|e| matches!(e, crate::beams::BeamEvent::IgniteVoxel { cell } if cell[0] == X + 40)),
            "expected reflected beam to ignite the wood wall at x={} (events={:?})",
            X + 40,
            bodies.last_beam.events
        );
        assert!(
            !bodies.fire.alight.is_empty(),
            "ignited wood voxel around the corner must be live in `Bodies.fire.alight`"
        );
        assert!(
            bodies.fire.alight.keys().any(|c| c[0] == X + 40),
            "alight cell must lie on the around-the-corner wood wall"
        );

        // Advance simulation: fire emits `FIRE` record and thermal map cools smoothly.
        bodies.out.clear();
        bodies.advance(0.1);
        let mut saw_fire = false;
        let mut i = 0;
        while i < bodies.out.len() {
            if bodies.out[i] == FIRE {
                saw_fire = true;
            }
            i += 2 + bodies.out[i + 1] as usize;
        }
        assert!(saw_fire, "burning wood wall ignited by reflected laser must emit FIRE output");
    }

    #[test]
    fn systemic_timesliced_support_job_no_stall() {
        let ground = city::ground(X, Z);
        let y0 = ground + 80;
        let mut bodies = Bodies::new();

        // Place an unsupported 10x6x10 (600 cells >= SMALL) floating brick slab well inside a 160x128x160 box.
        let mut runs: Vec<Run> = Vec::new();
        for y in y0..y0 + 6 {
            for z in Z - 5..Z + 5 {
                runs.push(Run { x0: X - 5, x1: X + 5, y, z, kind: kind(BRICK, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);
        assert!(bodies.ground.solid(X, y0 + 2, Z));

        // Enqueue a time-sliced SupportJob onto Bodies.
        bodies.enqueue_support_job([X - 80, y0 - 32, Z - 80], [160, 128, 160], None);
        assert_eq!(bodies.support_jobs.len(), 1);

        let mut slices = 0usize;
        let mut prev_progress = 0.0f32;
        let mut max_slice_ms = 0.0f64;
        while !bodies.support_jobs.is_empty() && slices < 500 {
            let p = bodies.support_jobs[0].progress();
            assert!(p >= prev_progress - 1e-6, "SupportJob progress must be monotonic ({p} < {prev_progress})");
            prev_progress = p;
            bodies.out.clear();
            let t0 = std::time::Instant::now();
            bodies.advance(1.0 / 60.0);
            let ms = t0.elapsed().as_secs_f64() * 1000.0;
            max_slice_ms = max_slice_ms.max(ms);
            slices += 1;
        }
        eprintln!(
            "systemic SupportJob(160x128x160, budget=50_000): {slices} slices, max_slice={max_slice_ms:.2} ms, spawned_bodies={}",
            bodies.list.len()
        );
        assert!(bodies.support_jobs.is_empty(), "SupportJob must finish within 500 slices");
        assert!(slices > 1, "160x128x160 SupportJob must advance incrementally across multiple frames (slices={slices})");
        assert!(
            !bodies.ground.solid(X, y0 + 2, Z),
            "finished SupportJob must remove unsupported slab cells from Ground"
        );
        assert!(
            !bodies.list.is_empty() && bodies.list.iter().map(|b| b.count).sum::<usize>() == 600,
            "finished SupportJob must spawn the 600-cell unsupported slab as a dynamic body via `take()`"
        );
        #[cfg(not(debug_assertions))]
        assert!(
            max_slice_ms < 25.0,
            "time-sliced SupportJob per-frame step must stay bounded (got max={max_slice_ms:.2} ms)"
        );
    }

    /// A concrete pillar 10 by 60 by 10 cells stood on the street at (X, Z), as cells of the world.
    fn pillar(bodies: &mut Bodies) -> i32 {
        let ground = city::ground(X, Z);
        let mut runs = Vec::new();
        for y in ground + 1..ground + 61 {
            for z in Z..Z + 10 {
                runs.push(Run { x0: X, x1: X + 10, y, z, kind: kind(CONCRETE, OWN) });
            }
        }
        bodies.change(runs);
        ground
    }

    #[test]
    fn the_cleave_cuts_a_pillar_and_lifts_holds_and_lets_go_of_its_top() {
        let mut bodies = Bodies::new();
        let ground = pillar(&mut bodies);
        assert_eq!(bodies.release([X + 5, ground + 30, Z + 5], 0), 0, "the pillar stands by itself");
        // A sheet tipped a little about x, through the pillar 30 cells up, swept across it from 40 cells off.
        let cut_y = (ground + 30) as f32;
        let n = unit([0.0, 1.0, 0.2]);
        let along = [1.0, 0.0, 0.0];
        let across = cross(n, along);
        let (c, s) = (0.3f32.cos(), 0.3f32.sin());
        let e1 = sub(scale(along, c), scale(across, s));
        let e2 = add(scale(along, s), scale(across, c));
        let eye = [(X - 40) as f32, cut_y, (Z + 5) as f32];
        bodies.out.clear();
        let hung = bodies.cleave_wedge(eye, n, e1, e2, 0.6, 50.0, [1.0, 0.0, 0.0]);
        assert!(hung >= 1, "the pillar's top is lifted off the cut");
        let out = bodies.out.clone();
        let (mut tags, mut i) = (Vec::new(), 0);
        while i < out.len() {
            tags.push(out[i]);
            i += 2 + out[i + 1] as usize;
        }
        assert!(tags.contains(&EDIT) && tags.contains(&DUST) && tags.contains(&BORN), "the cut is told as an edit, dust and a body born: {tags:?}");
        let top_cells = bodies.list.iter().find(|b| b.id == bodies.hangs[0].0).unwrap().count;
        assert!(top_cells > 2000, "the whole top comes away as one ({top_cells} cells)");
        // The kerf: the pillar's middle at the sheet is empty, a few cells off it is not.
        let mid = [X + 5, Z + 5];
        let on_sheet = |x: i32, z: i32| (cut_y - (dot(n, [x as f32 + 0.5 - eye[0], 0.0, z as f32 + 0.5 - eye[2]]) / n[1]) - 0.5).round() as i32;
        let y = on_sheet(mid[0], mid[1]);
        assert!(!bodies.ground.solid(mid[0], y, mid[1]), "the kerf is cut");
        assert!(bodies.ground.solid(mid[0], y - 4, mid[1]), "below the kerf the pillar stands");
        // The top hangs, out of the solver: lifted over 0.2 s of real time, held till 1.2 s, then let go.
        let id = bodies.hangs[0].0;
        let start = bodies.hang_of(id).unwrap().start_pos;
        let lift = bodies.hang_of(id).unwrap().lift_vec;
        assert!(bodies.list.iter().find(|b| b.id == id).unwrap().born[1] > ground + 25, "what hangs is the top");
        let pos = |b: &Bodies| b.list.iter().find(|b| b.id == id).unwrap().pos;
        for _ in 0..10 {
            bodies.advance(1.0 / 60.0);
        }
        assert_eq!(pos(&bodies), start, "nothing pulls on what hangs");
        assert_eq!(bodies.hang_tick(0.1), 1);
        let up = dot(sub(pos(&bodies), start), unit(lift)) / dot(lift, lift).sqrt();
        assert!((up - 0.875).abs() < 1e-3, "eased out: half the time, seven eighths of the way ({up})");
        bodies.hang_tick(0.1);
        let top = add(start, lift);
        assert!(dot(sub(pos(&bodies), top), sub(pos(&bodies), top)) < 1e-6, "all the way up at 0.2 s");
        for _ in 0..30 {
            bodies.advance(1.0 / 60.0);
        }
        assert!(dot(sub(pos(&bodies), top), sub(pos(&bodies), top)) < 1e-6, "held where it was lifted");
        assert_eq!(bodies.hang_tick(0.5), 1, "still held at 0.7 s");
        assert_eq!(bodies.hang_tick(0.6), 0, "let go at 1.2 s");
        let b = bodies.list.iter().find(|b| b.id == id).unwrap();
        assert!(b.vel[0] > 3.0 && b.vel[1] > 3.0 && !b.asleep, "let go sliding along and up off the cut: {:?}", b.vel);
        assert!(dot(b.spin, b.spin) > 0.01, "and tipping");
        bodies.advance(1.0 / 60.0);
        assert!(pos(&bodies) != top, "once let go it moves");
    }

    #[test]
    fn a_long_sloping_cleave_lifts_the_top_off_the_yard_chimney() {
        use crate::city::{BLOCK_X, BLOCK_Z, YARD, YARD_CHIMNEY};
        let (x, z) = (YARD.0 * BLOCK_X + YARD_CHIMNEY.0, YARD.1 * BLOCK_Z + YARD_CHIMNEY.1);
        let g = city::ground(x, z);
        let mut bodies = Bodies::new();
        // A pillar 25 m to one side, so the cut is wider than one box: each tile of it must get its own.
        let (px, pz) = (x, z - 250);
        let gp = city::ground(px, pz);
        assert!(gp < g + 50);
        let mut runs = Vec::new();
        for y in gp + 1..g + 150 {
            for dz in 0..10 {
                runs.push(Run { x0: px, x1: px + 10, y, z: pz + dz, kind: kind(CONCRETE, OWN) });
            }
        }
        bodies.change(runs);
        // From 30 m off, a sheet sloping down away from the eye that crosses the chimney 60 cells up, reaching 45 m,
        // swept from past the pillar to past the chimney.
        let eye = [(x - 300) as f32, (g + 90) as f32, z as f32];
        let along = unit([300.0, -30.0, 0.0]);
        let n = unit(cross([0.0, 0.0, 1.0], along));
        let across = cross(n, along);
        // `across` is the sheet's own +z or -z: start the fan on the pillar's side of it.
        let toward_pillar = if across[2] < 0.0 { across } else { scale(across, -1.0) };
        let (c, s) = (0.85f32.cos(), 0.85f32.sin());
        let e1 = add(scale(along, c), scale(toward_pillar, s));
        let e2 = cross(n, e1);
        let e2 = if dot(e2, along) > 0.0 { e2 } else { scale(e2, -1.0) };
        let hung = bodies.cleave_wedge(eye, n, e1, e2, 1.0, 450.0, [0.0; 3]);
        let biggest = |cx: i32, cz: i32| bodies.list.iter().filter(|b| bodies.hang_of(b.id).is_some() && { let p = bodies.place_of(b); (p[0] - cx as f64).abs() < 20.0 && (p[2] - cz as f64).abs() < 20.0 }).map(|b| b.count).max();
        let chimney = biggest(x, z);
        assert!(chimney.is_some_and(|n| n > 2000), "the chimney's top hangs ({hung} hung, biggest over it {chimney:?})");
        // The pillar (it may come away joined to what stands beside it): gone from the world above the cut, standing below.
        let column: Vec<bool> = (g + 70..g + 140).map(|y| bodies.ground.solid(px + 5, y, pz + 5)).collect();
        assert!(column.iter().all(|s| !s), "the pillar's top came away");
        assert!(bodies.ground.solid(px + 5, g + 45, pz + 5), "below the cut the pillar stands");
    }

    #[test]
    fn the_cleave_slices_a_moving_body_and_lifts_its_upper_half() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        let size = [8, 12, 8];
        bodies.list.push(Body::new(1, block(size, kind(WOOD, OWN)), size, [X, ground + 300, Z]).seat(bodies.origin));
        bodies.next = 2;
        let eye = [(X - 30) as f32, (ground + 306) as f32, (Z + 4) as f32];
        let (c, s) = (0.2f32.cos(), 0.2f32.sin());
        bodies.out.clear();
        let hung = bodies.cleave_wedge(eye, [0.0, 1.0, 0.0], [c, 0.0, s], [s, 0.0, -c], 0.4, 60.0, [0.0; 3]);
        assert_eq!(bodies.list.len(), 2, "the block is cut in two");
        // Both halves are born, the cut one under its own id; neither broke (#332).
        assert!(!bodies.out.contains(&BROKE));
        assert!(bodies.list.iter().all(|b| has_record(&bodies.out, BORN, b.id)));
        assert_eq!(hung, 1, "its upper half is lifted");
        let up = bodies.list.iter().find(|b| bodies.hang_of(b.id).is_some()).unwrap();
        let down = bodies.list.iter().find(|b| bodies.hang_of(b.id).is_none()).unwrap();
        assert!(up.pos[1] > eye[1] && down.pos[1] < eye[1]);
    }

    #[test]
    fn capture_holds_the_nearest_and_lets_them_go_a_few_at_a_time() {
        let ground = city::ground(X, Z);
        let y = ground + 200;
        let mut bodies = Bodies::new();
        let mut id = 1;
        for i in 0..14 {
            for k in 0..12 {
                bodies.list.push(Body::new(id, block([2, 2, 2], kind(WOOD, OWN)), [2, 2, 2], [X + i * 6, y, Z + k * 6]).seat(bodies.origin));
                id += 1;
            }
        }
        let center = [X as f32 + 40.0, y as f32, Z as f32 + 33.0];
        assert_eq!(bodies.capture_orbit(center, 10.0, 3), 3, "no more than asked");
        let taken: Vec<u32> = bodies.orbits.iter().map(|o| o.0).collect();
        let nearest = |b: &Body| {
            let d = sub(bodies.origin.told(b.pos), center);
            dot(d, d)
        };
        let worst_taken = taken.iter().map(|t| nearest(bodies.list.iter().find(|b| b.id == *t).unwrap())).fold(0.0, f32::max);
        let closer_left = bodies.list.iter().filter(|b| !taken.contains(&b.id)).any(|b| nearest(b) < worst_taken - 1e-3);
        assert!(!closer_left, "the nearest are taken first");
        let y_before: Vec<f32> = taken.iter().map(|t| bodies.list.iter().find(|b| b.id == *t).unwrap().pos[1]).collect();
        for _ in 0..6 {
            bodies.advance(1.0 / 60.0);
        }
        let y_after: Vec<f32> = taken.iter().map(|t| bodies.list.iter().find(|b| b.id == *t).unwrap().pos[1]).collect();
        assert_eq!(y_before, y_after, "what is held does not fall");
        // All of them, then flung: OUT go each call, the outermost first.
        let all = bodies.capture_orbit(center, 1000.0, 10_000);
        assert_eq!(all + 3, 168, "everything in reach is taken");
        assert_eq!(bodies.captured(), 168);
        bodies.hang_tick(0.2);
        assert_eq!(bodies.capture_fling([0.0, 0.0, 0.0], 50.0), 168);
        let first_out = bodies.outgoing.last().unwrap().3;
        assert!(bodies.outgoing.iter().all(|o| o.3 <= first_out), "the outermost goes first");
        bodies.advance(1.0 / 60.0);
        assert_eq!(bodies.captured(), 168 - OUT, "no more than OUT let go in one call");
        bodies.advance(1.0 / 60.0);
        assert_eq!(bodies.captured(), 0);
        let moving = bodies.list.iter().filter(|b| b.vel[0].abs() + b.vel[2].abs() > 20.0).count();
        assert!(moving >= 160, "what was flung goes ({moving} of 168 moving)");
    }

    #[test]
    fn set_pose_puts_a_body_back_awake_and_lets_go_of_a_hold() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        bodies.list.push(Body::new(1, block([4, 4, 4], kind(WOOD, OWN)), [4, 4, 4], [X, ground + 100, Z]).seat(bodies.origin));
        bodies.list[0].asleep = true;
        let world_pos = bodies.origin.told(bodies.list[0].pos);
        assert_eq!(bodies.capture_orbit(world_pos, 20.0, 1), 1);
        let to = [X as f32, (ground + 120) as f32, Z as f32];
        let l = (0.7f32 * 0.7 + 1.7 * 1.7).sqrt();
        let q = [0.0, 0.7 / l, 0.0, 1.7 / l];
        assert!(bodies.set_pose(1, to, [0.0, 0.7, 0.0, 1.7], [1.0, 2.0, 3.0], [0.0, 0.5, 0.0]));
        let b = &bodies.list[0];
        assert_eq!((bodies.origin.told(b.pos), b.vel, b.spin, b.asleep), (to, [1.0, 2.0, 3.0], [0.0, 0.5, 0.0], false));
        assert!(b.rot.iter().zip(q).all(|(a, b)| (a - b).abs() < 1e-5), "its turn is put, made whole: {:?}", b.rot);
        assert_eq!(bodies.captured(), 0, "a body put from outside is let go");
        assert!(!bodies.set_pose(99, to, q, [0.0; 3], [0.0; 3]));
    }

    #[test]
    fn a_plastic_weld_bends_in_the_live_solver() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        let size = [20, 4, 4];
        bodies.list.push(Body::new(1, block(size, kind(WOOD, OWN)), size, [X, ground + 100, Z]));
        let root = [X as f32, (ground + 102) as f32, Z as f32 + 2.0];
        let local = back(bodies.list[0].rot, sub(root, bodies.list[0].pos));
        let id = bodies.add_fixed(0, 1, root, local, 0.0, 0.0, 5_000.0, 0.15);
        assert!(id > 0 && bodies.joint_bend(id) == 0.0);
        let mut broke = false;
        for _ in 0..240 {
            bodies.advance(1.0 / 60.0);
            if bodies.joint_bend(id) < 0.0 {
                broke = true;
                break;
            }
        }
        assert!(broke, "an overloaded plastic weld bends to its limit and breaks in Bodies::advance");
    }

    #[test]
    fn world_memory_budget_and_inplace_ball_push_parity() {
        let mut g_warm = Ground::new();
        let mut g_cold = Ground::new();
        g_warm.set_keep_limit(8);
        assert_eq!(g_warm.keep_limit(), 8);

        let gy = city::ground(X, Z);
        // Touch 16 distinct non-uniform surface sectors so `g_warm` exercises LRU eviction.
        for dx in 0..4 {
            for dz in 0..4 {
                let _ = g_warm.kind(X + dx * 64, gy, Z + dz * 64);
            }
        }
        assert!(
            g_warm.kept_cells_count() <= 8,
            "set_keep_limit(8) must cap Kept::Cells to <= 8 (got {})",
            g_warm.kept_cells_count()
        );

        // Warm the target sector in `g_warm`, then push a blast and a solid ball onto both `g_warm` and `g_cold`.
        let _ = g_warm.kind(X, gy, Z);
        let edits = [
            Edit::Ball { centre: [X, gy, Z], radius: 12, kind: 0 },
            Edit::Ball { centre: [X + 8, gy + 4, Z + 6], radius: 6, kind: kind(BRICK, OWN) },
            Edit::Ball { centre: [X + 5, gy + 2, Z + 3], radius: 9, kind: 0 },
        ];
        for e in edits {
            g_warm.push(e.clone(), false, None);
            g_cold.push(e, false, None);
        }

        // Every cell around the blast must match identically between in-place `Kept` update and cold rebuild.
        let r_warm = g_warm.region([X - 40, gy - 24, Z - 40], [80, 48, 80]);
        let r_cold = g_cold.region([X - 40, gy - 24, Z - 40], [80, 48, 80]);
        assert_eq!(r_warm.cells, r_cold.cells, "in-place Edit::Ball push must match cold sector rebuild cell-for-cell");
    }

    /// A hollow masonry building `size` cells (walls two thick, a floor every 35 cells) with its low corner at
    /// `low`: as runs of the world.
    fn cleave_building(bodies: &mut Bodies, low: [i32; 3], size: [i32; 3]) {
        let [x0, y0, z0] = low;
        let [x1, y1, z1] = [x0 + size[0], y0 + size[1], z0 + size[2]];
        let wall = kind(BRICK, OWN);
        let mut rows: Vec<Run> = Vec::new();
        for y in y0..y1 {
            let floor = (y - y0) % 35 < 2 || y + 2 >= y1;
            for z in z0..z1 {
                if floor || z < z0 + 2 || z >= z1 - 2 {
                    rows.push(Run { x0, x1, y, z, kind: wall });
                } else {
                    rows.push(Run { x0, x1: x0 + 2, y, z, kind: wall });
                    rows.push(Run { x0: x1 - 2, x1, y, z, kind: wall });
                }
            }
        }
        bodies.ground.push(Edit::Runs(rows), false, None);
    }

    /// How many cells of the world are there in the box from `lo` to `hi` (high corner not in it).
    fn cells_in(bodies: &mut Bodies, lo: [i32; 3], hi: [i32; 3]) -> usize {
        let mut n = 0;
        for y in lo[1]..hi[1] {
            for z in lo[2]..hi[2] {
                for x in lo[0]..hi[0] {
                    n += bodies.ground.solid(x, y, z) as usize;
                }
            }
        }
        n
    }

    /// Ticks a world after a cut as the page does (the solver by the world's clock, what hangs by the wall's) until
    /// nothing the cut started is still waiting (and, unless `work_only`, nothing it lifted still hangs), at most
    /// `most` frames. Returns the frames it took, the ids of everything that hung at some time with its cells and
    /// where it was born, and whether a skyscraper's coarse collapse (`TallFar`) ever ran.
    fn tick_out_a_cut(bodies: &mut Bodies, most: usize, work_only: bool) -> (usize, Vec<(u32, usize, [i32; 3], Option<usize>)>, bool) {
        let mut hung: Vec<(u32, usize, [i32; 3], Option<usize>)> = Vec::new();
        let mut tall = !bodies.tall_far.is_empty();
        // Each that hangs, and the frame it was let go in.
        let seen = |b: &Bodies, hung: &mut Vec<(u32, usize, [i32; 3], Option<usize>)>, frame: usize| {
            for (id, _) in &b.hangs {
                if !hung.iter().any(|h| h.0 == *id) {
                    let body = b.list.iter().find(|x| x.id == *id).unwrap();
                    hung.push((*id, body.count, body.born, None));
                }
            }
            for h in hung.iter_mut() {
                if h.3.is_none() && !b.hangs.iter().any(|k| k.0 == h.0) {
                    h.3 = Some(frame);
                }
            }
        };
        seen(bodies, &mut hung, 0);
        let (mut frames, mut worst, mut words) = (0, 0f32, 0usize);
        while frames < most {
            bodies.out.clear();
            let t = std::time::Instant::now();
            bodies.advance(1.0 / 60.0);
            bodies.hang_tick(1.0 / 60.0);
            let ms = t.elapsed().as_secs_f32() * 1e3;
            if ms > 100.0 && std::env::var("TIMES").is_ok() { eprintln!("    frame {frames}: {ms:.0} ms, {} bodies, {} hangs, {} lifting, {} tall", bodies.list.len(), bodies.hangs.len(), bodies.lifting.len(), bodies.tall_far.len()); }
            (worst, words) = (worst.max(ms), words.max(bodies.out.len()));
            frames += 1;
            tall |= !bodies.tall_far.is_empty();
            seen(bodies, &mut hung, frames);
            let worked = bodies.far.is_empty() && bodies.tall_far.is_empty() && bodies.cleave_waiting() == 0;
            if worked && (work_only || frames >= 90 && bodies.hangs.is_empty()) {
                break;
            }
        }
        if std::env::var("TIMES").is_ok() {
            eprintln!("    after the cut: {frames} frames, the worst {worst:.1} ms, at most {words} words in one");
        }
        (frames, hung, tall)
    }

    /// Issue #254: a Cleave through a six-storey building wider and taller than one `SETTLE` box, and through the
    /// street tree beside it whose crown leans on its face, left the whole top of both standing in the air.
    #[test]
    fn cleave_tall_wide_building_and_tree_detach_with_hang() {
        let mut bodies = Bodies::new();
        bodies.set_budget(Tier::Tablet, 36, 240, 12_000);
        let g = city::ground(X, Z);
        let (low, size) = ([X, g + 1, Z], [220, 260, 220]);
        let natural_above = cells_in(&mut bodies, [X, g + 70, Z], [X + 220, g + 261, Z + 220]);
        cleave_building(&mut bodies, low, size);
        // The tree: a trunk 30 cells off the +x face, its crown from the face out, 12 m across.
        let (tx, tz) = (X + 250, Z + 110);
        let mut rows: Vec<Run> = Vec::new();
        for y in g + 1..g + 120 {
            for z in tz - 2..tz + 2 {
                rows.push(Run { x0: tx - 2, x1: tx + 2, y, z, kind: kind(WOOD, OWN) });
            }
        }
        for y in g + 100..g + 170 {
            for z in tz - 60..tz + 60 {
                rows.push(Run { x0: X + 220, x1: tx + 60, y, z, kind: kind(LEAVES, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(rows), false, None);
        let tree_box = ([X + 220, g + 70, tz - 60], [tx + 60, g + 170, tz + 60]);
        let natural_tree = 0;
        let before = cells_in(&mut bodies, [X, g + 70, Z], [X + 220, g + 261, Z + 220]);
        assert!(before > 600_000, "the building stands ({before} cells over the cut)");

        // A level cut 6.7 m up, swept from 10 m off the building's +x face across the tree before it and all of the
        // building behind. (From its -x face the tree stands hidden behind the building: a stroke there is not drawn
        // across it, and leaves it whole.)
        let cut_y = (g + 67) as f32;
        let eye = [(X + 320) as f32, cut_y, (Z + 110) as f32];
        let (e1, e2, theta) = stroke([0.0, 1.0, 0.0], [-1.0, 0.0, 0.0], 0.9);
        bodies.out.clear();
        let t0 = std::time::Instant::now();
        let hung_now = bodies.cleave_wedge(eye, [0.0, 1.0, 0.0], e1, e2, theta, 450.0, [0.0; 3]);
        let cut_ms = t0.elapsed().as_secs_f32() * 1e3;
        let fine_boxes = bodies.cleave_fine_boxes;
        // The cut says at once how much it freed, though most comes loose on later calls: the page's hit is that hard.
        assert!(bodies.cleft_cells > 500_000, "the cut freed the building and its tree: {} cells by its blocks", bodies.cleft_cells);
        // CLEAVE_FRAMES=1: what each call after the cut costs, instead of what the cut leaves (the frames run on).
        if std::env::var("CLEAVE_FRAMES").is_ok() {
            let (mut worst, mut words, mut worst_words, mut sum) = (0f32, 0usize, 0usize, 0f32);
            for f in 0..120 {
                bodies.out.clear();
                let t = std::time::Instant::now();
                bodies.advance(1.0 / 60.0);
                bodies.hang_tick(1.0 / 60.0);
                let ms = t.elapsed().as_secs_f32() * 1e3;
                sum += ms;
                if ms > worst { worst = ms; eprintln!("    frame {f}: {ms:.1} ms, {} words, {} bodies, waiting {}", bodies.out.len(), bodies.list.len(), bodies.cleave_waiting()); }
                words += bodies.out.len();
                worst_words = worst_words.max(bodies.out.len());
            }
            eprintln!("    120 frames after the cut: {sum:.0} ms in all, worst {worst:.1} ms; {words} words told, at most {worst_words} in one");
        }
        // What the cut left over it is counted once its work is done, while what it lifted is still held off the cut
        // (nothing has come down yet to lie on the stump).
        let (frames, mut hung, _) = tick_out_a_cut(&mut bodies, 900, true);
        let building_left = cells_in(&mut bodies, [X, g + 70, Z], [X + 220, g + 261, Z + 220]);
        let tree_left = cells_in(&mut bodies, tree_box.0, tree_box.1);
        let stump = cells_in(&mut bodies, [X, g + 60, Z], [X + 220, g + 64, Z + 220]);
        let held_then = bodies.hangs.len();
        let (_, later, _) = tick_out_a_cut(&mut bodies, 900, false);
        for h in &mut hung {
            if let Some(l) = later.iter().find(|l| l.0 == h.0) {
                h.3 = l.3.map(|f| f + frames);
            }
        }
        let new: Vec<_> = later.into_iter().filter(|h| !hung.iter().any(|k| k.0 == h.0)).map(|h| (h.0, h.1, h.2, h.3.map(|f| f + frames))).collect();
        hung.extend(new);
        let hung_cells: usize = hung.iter().filter(|h| h.2[1] >= g + 60).map(|h| h.1).sum();
        if std::env::var("TIMES").is_ok() {
            for y in (g + 70..g + 261).step_by(4) {
                let n = cells_in(&mut bodies, [X, y, Z], [X + 220, y + 4, Z + 220]);
                if n > 0 { eprintln!("  left y {}..{}: {n}", y - g, y - g + 4); }
            }
        }
        let let_go: Vec<usize> = hung.iter().filter(|h| h.1 >= 2000).filter_map(|h| h.3).collect();
        let spread = let_go.iter().max().copied().unwrap_or(0) - let_go.iter().min().copied().unwrap_or(0);
        eprintln!(
            "#254 building: cut in {cut_ms:.0} ms ({fine_boxes} fine boxes), {hung_now} hung at once, {} hung in all ({hung_cells} cells), \
             {frames} frames to free it all ({held_then} still held then, let go within {spread} frames); over the cut {before} -> {building_left} cells (natural {natural_above}), tree {tree_left}, stump {stump}",
            hung.len()
        );
        // (a) Nothing of the building stands over its cut, (b) nor of the tree.
        assert!(building_left <= natural_above, "{building_left} cells of the building still stand in the air over the cut");
        assert_eq!(tree_left, natural_tree, "{tree_left} cells of the tree still stand in the air over the cut");
        // Below the kerf the building stands as it was.
        assert!(stump >= 4 * (4 * 220 - 4) * 2, "the stump under the kerf is not eaten ({stump})");
        // (c) The top went as Small Magic's does: lifted off the cut, held, then let go.
        assert!(hung_cells * 2 >= before, "the top of the building was lifted and held ({hung_cells} of {before} cells)");
        assert!(hung.iter().any(|h| h.2[0] >= X + 220 && h.2[1] >= g + 60), "the tree's top was lifted and held with it");
        assert!(bodies.hangs.is_empty(), "everything held was let go");
        // And all at once: what the cut lifted late is not let go after what it lifted first.
        assert!(spread <= 1, "the big parts were let go over {spread} frames");
        // (d) On a phone's budget the cut asks only a few fine boxes at once.
        assert!(fine_boxes <= 2, "{fine_boxes} fine boxes asked in the cut's own call on a phone");
    }

    /// A stroke drawn from `eye` across `half` radians either side of `mid` (along the sheet with normal `n`): the
    /// cut's `e1`, `e2` and `theta`.
    fn stroke(n: V, mid: V, half: f32) -> (V, V, f32) {
        let n = unit(n);
        let m = unit(sub(mid, scale(n, dot(mid, n))));
        let a = unit(cross(n, m));
        let (c, s) = (half.cos(), half.sin());
        (sub(scale(m, c), scale(a, s)), add(scale(m, s), scale(a, c)), 2.0 * half)
    }

    /// How many cells of the world in the box from `lo` to `hi` lie over the sheet through `eye` facing `n` by more
    /// than `by` cells (`by` negative: under it by more than `-by`). With `standing`, rubble that came down on it is
    /// not counted.
    fn cells_over_of(bodies: &mut Bodies, lo: [i32; 3], hi: [i32; 3], eye: V, n: V, by: f32, standing: bool) -> usize {
        let n = unit(n);
        let mut count = 0;
        // (a sector at a time: a box wider than the sectors kept would make each again for every row)
        for sy in lo[1] >> 6..=(hi[1] - 1) >> 6 {
            for sz in lo[2] >> 6..=(hi[2] - 1) >> 6 {
                for sx in lo[0] >> 6..=(hi[0] - 1) >> 6 {
                    for y in lo[1].max(sy << 6)..hi[1].min((sy + 1) << 6) {
                        for z in lo[2].max(sz << 6)..hi[2].min((sz + 1) << 6) {
                            for x in lo[0].max(sx << 6)..hi[0].min((sx + 1) << 6) {
                                let s = dot(n, sub([x as f32 + 0.5, y as f32 + 0.5, z as f32 + 0.5], eye));
                                if (if by >= 0.0 { s > by } else { s < by }) && bodies.ground.solid(x, y, z) && (!standing || !rubble(bodies.ground.kind(x, y, z))) {
                                    count += 1;
                                }
                            }
                        }
                    }
                }
            }
        }
        count
    }

    fn cells_over(bodies: &mut Bodies, lo: [i32; 3], hi: [i32; 3], eye: V, n: V, by: f32) -> usize {
        cells_over_of(bodies, lo, hi, eye, n, by, false)
    }

    /// The Cleave goes all the way through what it was drawn across, in the sheet it was drawn in, however far off
    /// and however deep (#226): a building 30 m deep whose far face is 70 m off (past the page's old 45 m reach) is
    /// cut through whole by a level stroke and by a sloped one, everything over the sheet goes and nothing under it
    /// does; and the building beside it, which only the stroke's end touched, is left whole.
    #[test]
    fn cleave_cuts_through_what_it_was_drawn_across() {
        for (tier, slope) in [(Tier::Tablet, 0.0f32), (Tier::Desktop, 0.0), (Tier::Tablet, 0.1), (Tier::Desktop, 0.1)] {
            let mut bodies = Bodies::new();
            bodies.set_budget(tier, 36, 240, 12_000);
            let g = city::ground(X, Z);
            // A: 30 m deep (along x), 22 m wide, 20 m tall. B: beside it across a 4 m gap.
            let (a_lo, a_hi) = ([X, g + 1, Z], [X + 300, g + 201, Z + 220]);
            let (b_lo, b_hi) = ([X, g + 1, Z + 260], [X + 300, g + 201, Z + 480]);
            let eye = [(X - 400) as f32, (g + 100) as f32 + slope * 400.0 - 30.0 * slope, (Z + 110) as f32];
            let n = [slope, 1.0, 0.0];
            let mut empty = Bodies::new();
            let natural = [cells_over(&mut empty, a_lo, a_hi, eye, n, 2.0), cells_over(&mut empty, a_lo, a_hi, eye, n, -2.0), cells_in(&mut empty, b_lo, b_hi)];
            cleave_building(&mut bodies, a_lo, [300, 200, 220]);
            cleave_building(&mut bodies, b_lo, [300, 200, 220]);
            let (over, under, b_all) = (cells_over(&mut bodies, a_lo, a_hi, eye, n, 2.0), cells_over(&mut bodies, a_lo, a_hi, eye, n, -2.0), cells_in(&mut bodies, b_lo, b_hi));
            assert!(over > natural[0] + 100_000 && b_all > natural[2] + 100_000, "A and B stand ({over}, {b_all})");
            // From 0.35 rad on A's -z side to 0.30 on its +z side: past A's near corners (0.27), just into B (from 0.27).
            let (e1, e2, theta) = stroke(n, [1.0, 0.0, 0.0], 0.325);
            let turn = -0.025f32;
            let (e1, e2) = (add(scale(e1, turn.cos()), scale(e2, turn.sin())), add(scale(e2, turn.cos()), scale(e1, -turn.sin())));
            bodies.out.clear();
            let t0 = std::time::Instant::now();
            bodies.cleave_wedge(eye, n, e1, e2, theta, 1024.0, [0.0; 3]);
            let cut_ms = t0.elapsed().as_secs_f32() * 1e3;
            let (frames, _, tall) = tick_out_a_cut(&mut bodies, 900, true);
            let (over_after, under_after, b_after) = (cells_over(&mut bodies, a_lo, a_hi, eye, n, 2.0), cells_over(&mut bodies, a_lo, a_hi, eye, n, -2.0), cells_in(&mut bodies, b_lo, b_hi));
            eprintln!("{tier:?} slope {slope}: cut in {cut_ms:.0} ms, {frames} frames (tall {tall}); A over {over} -> {over_after} (natural {}), under {under} -> {under_after}; B {b_all} -> {b_after}", natural[0]);
            assert!(over_after <= natural[0], "{} cells of A still stand over the sheet", over_after - natural[0]);
            // (what fell from over it may lie on it: none of it went)
            assert!(under_after >= under && under_after - under < under / 200, "A under the sheet is as it was: {under} -> {under_after}");
            assert_eq!(b_after, b_all, "B, which the stroke's end only touched, is whole");
        }
    }

    /// A building filled to its walls, as the Bay's are, 50 m across and 12 m tall: sectors inside it are solid through,
    /// and were taken for earth, so a cut through it freed nothing. On a desktop's budget all of it over the sheet is
    /// lifted off. On a phone's its top (13 million cells) is past `LIFT_BLOCKS` and comes down as a skyscraper does
    /// (`TallFar`), whose coarse rule leaves about a tenth of it standing in scattered pieces: still to do.
    #[test]
    fn cleave_cuts_through_a_filled_building() {
        for tier in [Tier::Desktop, Tier::Tablet] {
            let mut bodies = Bodies::new();
            bodies.set_budget(tier, 36, 240, 12_000);
            let g = city::ground(X, Z);
            let w = 500;
            let (lo, hi) = ([X, g + 1, Z], [X + w, g + 121, Z + w]);
            let mut rows = Vec::new();
            for y in lo[1]..hi[1] {
                for z in Z..Z + w {
                    rows.push(Run { x0: X, x1: X + w, y, z, kind: kind(CONCRETE, OWN) });
                }
            }
            bodies.ground.push(Edit::Runs(rows), false, None);
            let eye = [(X - 300) as f32, (g + 67) as f32, (Z + w / 2) as f32];
            let n = [0.0, 1.0, 0.0];
            let natural = cells_over(&mut Bodies::new(), lo, hi, eye, n, 2.0);
            let (over, under) = (cells_over(&mut bodies, lo, hi, eye, n, 2.0), cells_over(&mut bodies, lo, hi, eye, n, -2.0));
            let (e1, e2, theta) = stroke(n, [1.0, 0.0, 0.0], 0.5);
            let t0 = std::time::Instant::now();
            bodies.cleave_wedge(eye, n, e1, e2, theta, 1024.0, [0.0; 3]);
            let ms = t0.elapsed().as_secs_f32() * 1e3;
            let (frames, _, _) = tick_out_a_cut(&mut bodies, 900, true);
            let (left, under_after) = (cells_over_of(&mut bodies, lo, hi, eye, n, 2.0, true), cells_over(&mut bodies, lo, hi, eye, n, -2.0));
            eprintln!("{tier:?} filled 50 m building: cut in {ms:.0} ms, {frames} frames; over the sheet {left} left (natural {natural}), under {under} -> {under_after}");
            let most = if tier == Tier::Desktop { natural } else { natural + (over - natural) / 10 };
            assert!(left <= most, "{} cells of the filled building's {over} still stand over the sheet", left - natural);
            assert!(under_after.abs_diff(under) < under / 200, "under the sheet it stands as it was: {under} -> {under_after}");
        }
    }

    /// Two buildings wall to wall (as the Bay's are, told apart by `building_of`), a stroke drawn across the first at
    /// 35 degrees to its face: it is cut through and its top goes, though it leans on the next, which stands whole.
    /// (The first's cells in the blocks across their wall, 4 cells deep at most, are taken for the next's and stay
    /// with it, as its wall.)
    #[test]
    fn cleave_parts_a_building_from_the_one_it_shares_a_wall_with() {
        let mut bodies = Bodies::new();
        bodies.set_budget(Tier::Tablet, 36, 240, 12_000);
        let g = city::ground(X, Z);
        let (a_lo, a_hi) = ([X, g + 1, Z], [X + 220, g + 201, Z + 220]);
        let (b_lo, b_hi) = ([X, g + 1, Z + 220], [X + 220, g + 201, Z + 440]);
        // (A short of the blocks that straddle its wall with B)
        let a_hi = [a_hi[0], a_hi[1], (a_hi[2] + 3) / 4 * 4 - 4];
        TEST_BUILDINGS.with_borrow_mut(|b| *b = vec![([X, Z, X + 220, Z + 220], 1), ([X, Z + 220, X + 220, Z + 440], 2)]);
        // From in front of A's -x face, off to B's side: looking at A 35 degrees off square, B's face beside it.
        let (a35, dist) = (35f32.to_radians(), 380.0);
        let mid = [X as f32 + 110.0, (g + 67) as f32, Z as f32 + 110.0];
        let eye = [mid[0] - dist * a35.cos(), mid[1], mid[2] + dist * a35.sin()];
        let n = [0.0, 1.0, 0.0];
        let natural = [cells_over(&mut Bodies::new(), a_lo, a_hi, eye, n, 2.0), cells_in(&mut Bodies::new(), b_lo, b_hi)];
        cleave_building(&mut bodies, a_lo, [220, 200, 220]);
        cleave_building(&mut bodies, b_lo, [220, 200, 220]);
        let (over, under, b_all) = (cells_over(&mut bodies, a_lo, a_hi, eye, n, 2.0), cells_over(&mut bodies, a_lo, a_hi, eye, n, -2.0), cells_in(&mut bodies, b_lo, b_hi));
        // A's face spans 0.53 rad as the eye sees it, from 1.02 to 0.49 right of B's side: the stroke 0.56 round the
        // way to A's middle, its end 0.16 onto B's face.
        let (e1, e2, theta) = stroke(n, sub(mid, eye), 0.28);
        bodies.cleave_wedge(eye, n, e1, e2, theta, 1024.0, [0.0; 3]);
        tick_out_a_cut(&mut bodies, 900, true);
        let (over_after, under_after, b_after) = (cells_over(&mut bodies, a_lo, a_hi, eye, n, 2.0), cells_over(&mut bodies, a_lo, a_hi, eye, n, -2.0), cells_in(&mut bodies, b_lo, b_hi));
        TEST_BUILDINGS.with_borrow_mut(|b| b.clear());
        eprintln!("wall to wall: A over {over} -> {over_after} (natural {}), under {under} -> {under_after}; B {b_all} -> {b_after} (natural {})", natural[0], natural[1]);
        assert!(over_after <= natural[0], "{} cells of A still stand over the sheet", over_after - natural[0]);
        assert!(under_after.abs_diff(under) < under / 200, "A under the sheet is as it was: {under} -> {under_after}");
        assert!(b_all - b_after < 50, "B, its neighbour, is whole: {b_all} -> {b_after}");
    }

    /// What the stroke's middle met that is too big for one cut (`CLEAVE_SLICE`) is not cut at all: a slice cut part
    /// of the way frees nothing and leaves a scar.
    #[test]
    fn cleave_leaves_whole_what_is_too_big_to_cut() {
        let mut bodies = Bodies::new();
        bodies.set_budget(Tier::Tablet, 36, 240, 12_000);
        let g = city::ground(X, Z);
        let w = 640;
        let (lo, hi) = ([X, g + 60, Z], [X + w, g + 74, Z + w]);
        let mut rows = Vec::new();
        for y in lo[1]..hi[1] {
            for z in Z..Z + w {
                rows.push(Run { x0: X, x1: X + w, y, z, kind: kind(CONCRETE, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(rows), false, None);
        let before = cells_in(&mut bodies, lo, hi);
        let eye = [(X - 200) as f32, (g + 67) as f32, (Z + w / 2) as f32];
        let n = [0.0, 1.0, 0.0];
        let (e1, e2, theta) = stroke(n, [1.0, 0.0, 0.0], 0.4);
        bodies.cleave_wedge(eye, n, e1, e2, theta, 1024.0, [0.0; 3]);
        let after = cells_in(&mut bodies, lo, hi);
        eprintln!("too big: {before} -> {after}, {} too big", bodies.cleave_too_big);
        assert_eq!(bodies.cleave_too_big, 1, "the slab was met and found too big");
        assert_eq!(after, before, "and not cut at all");
    }

    /// A stroke that crosses only the middle of a wide building's face still cuts all of it, out past its ends; and
    /// one from 70 m off still reaches it.
    #[test]
    fn cleave_short_far_stroke_cuts_the_whole_building() {
        let mut bodies = Bodies::new();
        bodies.set_budget(Tier::Tablet, 36, 240, 12_000);
        let g = city::ground(X, Z);
        let (lo, hi) = ([X, g + 1, Z], [X + 200, g + 161, Z + 400]);
        let eye = [(X - 700) as f32, (g + 67) as f32, (Z + 200) as f32];
        let n = [0.0, 1.0, 0.0];
        let natural = cells_over(&mut Bodies::new(), lo, hi, eye, n, 2.0);
        cleave_building(&mut bodies, lo, [200, 160, 400]);
        let over = cells_over(&mut bodies, lo, hi, eye, n, 2.0);
        // The face spans 0.55 rad as the eye sees it; the stroke 0.1 of its middle.
        let (e1, e2, theta) = stroke(n, [1.0, 0.0, 0.0], 0.05);
        bodies.cleave_wedge(eye, n, e1, e2, theta, 1024.0, [0.0; 3]);
        tick_out_a_cut(&mut bodies, 900, true);
        let left = cells_over(&mut bodies, lo, hi, eye, n, 2.0);
        eprintln!("short far stroke: over {over} -> {left} (natural {natural})");
        assert!(left <= natural, "{} cells still stand over the sheet", left - natural);
    }

    /// Issue #254: a tower taller than a `TallFar` box over its cut comes down in the skyscraper's progressive
    /// collapse, and nothing of it is left in the air.
    #[test]
    fn cleave_skyscraper_cascades_smoothly() {
        let mut bodies = Bodies::new();
        bodies.set_budget(Tier::Tablet, 36, 240, 12_000);
        let g = city::ground(X, Z);
        // 48 m across: wider than a flood that stops at `LIFT_TALL` reaches from where it starts.
        let w = 480;
        let (low, size) = ([X, g + 1, Z], [w, 470, w]);
        let natural_above = cells_in(&mut Bodies::new(), [X, g + 66, Z], [X + w, g + 471, Z + w]);
        cleave_building(&mut bodies, low, size);
        let before = cells_in(&mut bodies, [X, g + 66, Z], [X + w, g + 471, Z + w]);
        let cut_y = (g + 60) as f32;
        // From inside it, all the way round: from outside its far side would be past the cut's reach.
        let eye = [(X + w / 2) as f32, cut_y, (Z + w / 2) as f32];
        bodies.out.clear();
        let t0 = std::time::Instant::now();
        bodies.cleave_wedge(eye, [0.0, 1.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0], std::f32::consts::TAU, 450.0, [0.0; 3]);
        let cut_ms = t0.elapsed().as_secs_f32() * 1e3;
        let (frames, _, tall) = tick_out_a_cut(&mut bodies, 12000, true);
        let left = cells_in(&mut bodies, [X, g + 66, Z], [X + w, g + 471, Z + w]);
        let stump = cells_in(&mut bodies, [X, g + 50, Z], [X + w, g + 56, Z + w]);
        eprintln!("#254 tower (ground {g}): cut in {cut_ms:.0} ms, {frames} frames, coarse collapse ran: {tall}; over the cut {before} -> {left} (natural {natural_above}), stump {stump}");
        assert!(tall, "the tower over the cut is the skyscraper collapse's to bring down");
        assert!(left <= natural_above, "{left} cells of the tower still stand in the air over the cut");
        assert!(stump >= 6 * (4 * w as usize - 4) * 2, "the stump under the kerf is not eaten ({stump})");
    }

    /// B2 (#255): placed and cut edits must survive a full sector rebuild even past 600 edits at phone keep limits.
    #[test]
    fn phone_edits_survive_sector_rebuild_past_600() {
        use crate::kinds::{OWN, STEEL, kind};
        for keeps in [8usize, 16] {
            let mut bodies = Bodies::new();
            bodies.set_budget(Tier::Phone, keeps, 48, 1_200);
            let (x, z) = (700, 4070);
            let y = crate::city::ground(x, z).max(crate::city::SEA) + 20;
            // Placed steel slab (Runs solid) and a cut hole inside an adjacent slab (Runs kind 0).
            bodies.ground.push(Edit::Runs(vec![Run { x0: x, x1: x + 6, y, z, kind: kind(STEEL, OWN) }]), true, None);
            bodies.ground.push(Edit::Runs(vec![Run { x0: x + 2, x1: x + 4, y, z, kind: 0 }]), true, None);
            assert!(bodies.ground.solid(x + 1, y, z), "placed slab present before rebuild");
            assert!(!bodies.ground.solid(x + 2, y, z), "cut hole open before rebuild");
            // 650 distant edits (well past old 400/600 pruning threshold).
            for i in 0..650 {
                bodies.ground.push(Edit::Runs(vec![Run { x0: 5000 + i, x1: 5001 + i, y, z: 9000, kind: kind(STEEL, OWN) }]), true, None);
            }
            bodies.ground.forget_all();
            assert!(bodies.ground.solid(x + 1, y, z), "keep={keeps}: placed slab disappeared after sector rebuild");
            assert!(!bodies.ground.solid(x + 2, y, z), "keep={keeps}: cut hole refilled after sector rebuild");
        }
    }

    /// S1 (#255): `retire_oldest_debris` on phone tier must skip bodies held in orbit/cleave hang or attached to active joints.
    #[test]
    fn retire_oldest_debris_skips_held_and_jointed() {
        use crate::kinds::{BRICK, OWN, kind};
        let mut bodies = Bodies::new();
        bodies.set_budget(Tier::Phone, 16, 4, 1_200);
        let g = crate::city::ground(700, 4070).max(crate::city::SEA);
        let mk = |id: u32, x: i32| Body::new(id, vec![kind(BRICK, OWN); 8], [2, 2, 2], [x, g + 20, 4070]).seat(bodies.origin);
        let b1 = mk(1, 700);
        let b2 = mk(2, 710);
        let b3 = mk(3, 720);
        let b4 = mk(4, 730);
        let b1_world = bodies.origin.told(b1.pos);
        let b2_local = b2.pos;
        let b3_world = bodies.origin.told(b3.pos);
        bodies.list.extend([b1, b2, b3, b4]);
        bodies.next = 5;
        // b1 is held in orbit, b2 is held in a cleave hang, b3 is hinged to the world, b4 is plain loose debris.
        assert_eq!(bodies.capture_orbit(b1_world, 4.0, 1), 1, "body 1 captured in orbit");
        bodies.hangs.push((2, CleaveHang::new(b2_local, [0.0, 2.0, 0.0], [0.0; 3], [0.0; 3])));
        let jid = bodies.add_hinge(3, 0, b3_world, [0.0, 1.0, 0.0], [720, g + 19, 4070]);
        assert!(jid > 0, "hinge joint attached to body 3");

        assert!(bodies.retire_oldest_debris(), "should retire the plain loose body (id=4)");
        let ids: Vec<u32> = bodies.list.iter().map(|b| b.id).collect();
        assert_eq!(ids, vec![1, 2, 3], "orbit, cleave-hang, and jointed bodies must survive retirement");
        assert!(!bodies.retire_oldest_debris(), "must refuse to retire when all remaining bodies are held or jointed");
        assert_eq!(bodies.list.len(), 3);
    }

    /// S3 & N2 (#255): explicit tier and caps passed via `set_budget` are honored regardless of `keep_limit`.
    #[test]
    fn explicit_tier_and_budget_caps_ignore_keep_limit() {
        let mut tablet = Bodies::new();
        // Tablet main core uses keep_limit=24; previously `<= 24` misclassified it as Phone.
        tablet.set_budget(Tier::Tablet, 24, 240, 12_000);
        assert_eq!(tablet.tier, Tier::Tablet);
        assert_eq!(tablet.ground.keep_limit(), 24);
        assert_eq!(tablet.body_limit(), 240);
        assert_eq!(tablet.fire_cap(), 12_000);

        let mut custom = Bodies::new();
        custom.set_budget(Tier::Phone, 16, 37, 777);
        assert_eq!(custom.tier, Tier::Phone);
        assert_eq!(custom.body_limit(), 37);
        assert_eq!(custom.fire_cap(), 777);
    }

    /// B1 (#255): a 5x4x5 (100-sector) `WIDE` far-collapse box must complete `ready` and `blocks`
    /// without livelocking or panicking under phone `Sector::Bits` caps (`keeps=16` -> 64, `keeps=8` -> 32),
    /// then return to steady-state memory after `blocks()`, while also never evicting sectors touching live bodies.
    #[test]
    fn far_ready_and_blocks_under_phone_sector_caps() {
        use crate::kinds::{BRICK, OWN, kind};
        use crate::scratch::Run;

        fn lattice(g: &mut Ground, low: [i32; 3], n: usize) {
            let s = SIDE as i32;
            let mut runs = Vec::new();
            for sy in 0..(WIDE[1] / SIDE) as i32 {
                for sz in 0..(WIDE[2] / SIDE) as i32 {
                    for sx in 0..(WIDE[0] / SIDE) as i32 {
                        if runs.len() < n {
                            runs.push(Run {
                                x0: low[0] + sx * s + 10,
                                x1: low[0] + sx * s + 20,
                                y: low[1] + sy * s + 10,
                                z: low[2] + sz * s + 10,
                                kind: kind(BRICK, OWN),
                            });
                        }
                    }
                }
            }
            g.push(Edit::Runs(runs), false, None);
        }

        let low = [640, 6400, 4032];
        for (keeps, n) in [
            (16, 64),
            (16, 65),
            (16, 66),
            (16, 67),
            (16, 100),
            (8, 33),
            (8, 34),
            (8, 40),
            (8, 100),
            (24, 100),
        ] {
            let mut b = Bodies::new();
            b.set_budget(if keeps <= 16 { Tier::Phone } else { Tier::Desktop }, keeps, 0, 0);
            lattice(&mut b.ground, low, n);
            let mut completed_in = None;
            for call in 1..=200 {
                let (_, all) = b.ground.ready(low, WIDE, 2);
                if all {
                    completed_in = Some(call);
                    break;
                }
            }
            assert!(
                completed_in.is_some(),
                "keeps={keeps} n={n}: ready() livelocked (never completed within 200 calls)"
            );
            let blocks = b.ground.blocks(low, WIDE);
            let built_blocks = blocks.count.iter().filter(|&&c| c > 0).count();
            assert!(
                built_blocks >= n,
                "keeps={keeps} n={n}: expected at least {n} built blocks across WIDE box, got {built_blocks}"
            );
            let (_, bits_after, _, _) = b.ground.mem_stats();
            assert!(
                bits_after <= b.ground.sector_bits_limit(),
                "keeps={keeps} n={n}: steady-state Sector::Bits ({bits_after}) should return to <= cap ({}) after blocks()",
                b.ground.sector_bits_limit()
            );
        }

        // Guard test: calling `blocks()` when a sector is missing (without `ready()`) must never panic.
        let mut unready = Bodies::new();
        unready.set_budget(Tier::Phone, 8, 0, 0);
        lattice(&mut unready.ground, low, 40);
        let blocks = unready.ground.blocks(low, WIDE);
        assert!(blocks.count.iter().filter(|&&c| c > 0).count() >= 40);

        // Live-body sector pinning test: a `Sector::Bits` under/touching a live body outside the `WIDE` box must
        // never be evicted while a 100-sector `WIDE` box is readied and consumed under phone caps (`keeps=8`).
        let mut live = Bodies::new();
        live.set_budget(Tier::Phone, 8, 0, 0);
        let body_pos = [low[0] - 512, low[1] + 20, low[2] - 512];
        let body_sector = [
            body_pos[0].div_euclid(SIDE as i32),
            body_pos[1].div_euclid(SIDE as i32),
            body_pos[2].div_euclid(SIDE as i32),
        ];
        // Make `body_sector` a `Sector::Bits` and place a live body touching it.
        live.ground.push(
            Edit::Runs(vec![Run {
                x0: body_pos[0],
                x1: body_pos[0] + 10,
                y: body_pos[1] - 4,
                z: body_pos[2],
                kind: kind(BRICK, OWN),
            }]),
            false,
            None,
        );
        let body = Body::new(1, vec![kind(BRICK, OWN); 8], [2, 2, 2], body_pos).seat(live.origin);
        live.list.push(body);
        live.ground.pin_body_sectors(&live.list, live.origin);
        assert!(live.ground.solid(body_pos[0], body_pos[1] - 4, body_pos[2]));
        assert!(live.ground.sectors.contains_key(&body_sector));

        // Now build a 100-sector `WIDE` box (far over the 32-sector cap) and consume it with `blocks()`.
        lattice(&mut live.ground, low, 100);
        let mut done = false;
        for _ in 0..200 {
            let (_, all) = live.ground.ready(low, WIDE, 2);
            assert!(
                live.ground.sectors.contains_key(&body_sector),
                "sector touching live body was evicted during ready()"
            );
            if all {
                done = true;
                break;
            }
        }
        assert!(done, "ready() with pinned live body must complete within 200 calls");
        let _ = live.ground.blocks(low, WIDE);
        assert!(
            live.ground.sectors.contains_key(&body_sector),
            "sector touching live body was evicted during blocks() cleanup"
        );
    }

    #[test]
    fn sample_solid_box_parity_and_zero_kept_allocations() {
        let mut bodies = Bodies::new();
        bodies.set_budget(Tier::Phone, 8, 48, 1_200);
        // Apply a blast cut and a solid placement across sector boundaries, including negative coords.
        let g = crate::city::ground(700, 4070).max(crate::city::SEA);
        bodies.ground.push(
            Edit::Ball { centre: [700, g + 8, 4070], radius: 24, kind: 0 },
            false,
            None,
        );
        bodies.ground.push(
            Edit::Ball { centre: [-20, 12, -20], radius: 14, kind: crate::kinds::kind(crate::kinds::BRICK, crate::kinds::OWN) },
            false,
            None,
        );

        let mut out = Vec::new();
        for (ox, oy, oz, step, nx, ny, nz) in [
            (636, g - 28, 4006, 8, 16, 12, 16),
            (-60, -20, -60, 8, 14, 10, 14),
        ] {
            bodies.ground.sample_solid_box(ox, oy, oz, step, nx, ny, nz, &mut out);
            assert_eq!(out.len(), nx * ny * nz);
            assert_eq!(bodies.ground.kept_cells_count(), 0, "sample_solid_box must not allocate 512 KB Ground::kept sectors");
            let plane = nx * nz;
            for iy in 0..ny {
                let wy = oy + (iy as i32) * step;
                for iz in 0..nz {
                    let wz = oz + (iz as i32) * step;
                    for ix in 0..nx {
                        let wx = ox + (ix as i32) * step;
                        let got = out[iy * plane + iz * nx + ix] != 0;
                        let want = bodies.ground.solid(wx, wy, wz);
                        assert_eq!(got, want, "mismatch at ({wx},{wy},{wz})");
                    }
                }
            }
        }
    }

    /// A body of `size` cells of `k`, its low corner at `low` in the world, asleep where it was made (#332, #334).
    fn put_asleep(bodies: &mut Bodies, id: u32, size: [usize; 3], k: Kind, low: [i32; 3]) {
        let origin = bodies.origin;
        let mut b = Body::new(id, block(size, k), size, low).seat(origin);
        b.asleep = true;
        bodies.next = bodies.next.max(id + 1);
        bodies.list.push(b);
    }

    #[test]
    fn fire_that_burns_through_a_body_splits_it_reweighs_it_and_tells_the_page() {
        // #332/#335: burnt-out cells were cleared in the core alone: no new mass or points, no wake, an empty body
        // never went, and the page drew it whole.
        let ground = city::ground(X, Z);
        let leaves = kind(crate::kinds::LEAVES, OWN);
        let mut bodies = Bodies::new();
        put_asleep(&mut bodies, 1, [9, 1, 1], leaves, [X, ground + 40, Z]);
        let inv_mass = bodies.list[0].inv_mass;
        bodies.fire.dynamic.push(crate::fire::BodyFire { body_id: 1, cells: vec![([4, 0, 0], 1)] });
        bodies.out.clear();
        bodies.step_dynamic_fire(crate::fire::TICK);
        assert_eq!(bodies.list.len(), 2, "burnt through, it is two");
        for b in &bodies.list {
            assert_eq!(b.count, 4);
            assert!(!b.asleep, "woken");
            assert!(b.inv_mass > inv_mass * 1.5, "weighed again: {} against {inv_mass}", b.inv_mass);
            assert!(has_record(&bodies.out, BORN, b.id), "told to the page");
        }

        let mut bodies = Bodies::new();
        put_asleep(&mut bodies, 1, [1, 1, 1], leaves, [X, ground + 40, Z]);
        bodies.fire.dynamic.push(crate::fire::BodyFire { body_id: 1, cells: vec![([0, 0, 0], 1)] });
        bodies.out.clear();
        bodies.step_dynamic_fire(crate::fire::TICK);
        assert!(bodies.list.is_empty(), "burnt away, it is gone");
        assert!(has_record(&bodies.out, GONE, 1));
    }

    /// A block of wood 8 cells each way, 30 cells over the street, set alight in the middle.
    fn wood_alight(bodies: &mut Bodies) -> usize {
        let ground = city::ground(X, Z);
        let runs: Vec<Run> = (0..8).flat_map(|y| (0..8).map(move |z| Run { x0: X, x1: X + 8, y: ground + 30 + y, z: Z + z, kind: kind(crate::kinds::WOOD, OWN) })).collect();
        bodies.ground.push(Edit::Runs(runs), false, None);
        bodies.ignite([X + 4, ground + 34, Z + 4], 6, false)
    }

    #[test]
    fn rain_puts_fire_out_a_turn_at_a_time_not_a_call_at_a_time() {
        // #334: rain quenched once per `advance` call: a fire went out at 120 Hz in a second that burnt on at 30 Hz,
        // and calls of no time at all put it out.
        let lit = |calls: usize, dt: f32| {
            let mut bodies = Bodies::new();
            let caught = wood_alight(&mut bodies);
            bodies.set_env(None, 1.0);
            for _ in 0..calls {
                bodies.advance(dt);
            }
            (caught, bodies.fire.alight.len())
        };
        let (caught, still) = lit(20, 0.0);
        assert!(caught > 100, "the wood caught: {caught}");
        assert_eq!(still, caught, "with no time passing, the rain puts nothing out");
        let ((_, slow), (_, fast)) = (lit(30, 1.0 / 30.0), lit(120, 1.0 / 120.0));
        assert!(slow > 20 && (slow as f32 - fast as f32).abs() <= 0.25 * slow as f32, "a second of rain at 30 and 120 frames a second: {slow} and {fast} burn on");
    }

    #[test]
    fn a_burning_body_asleep_burns_on_and_is_counted() {
        // #334: `bodies_burning` counted the world's fire alone (the page then threw the body's flames away), and
        // `busy` nothing alight, so a body asleep and burning was never stepped again.
        let ground = city::ground(X, Z);
        let wood = kind(crate::kinds::WOOD, OWN);
        let mut bodies = Bodies::new();
        put_asleep(&mut bodies, 1, [4, 4, 4], wood, [X, ground + 40, Z]);
        assert_eq!(bodies.busy(), 0);
        assert!(bodies.fire.ignite_body(1, [0, 0, 0], wood));
        assert!(bodies.busy() > 0, "a body alight keeps the solver called");
        assert!(bodies.fire.burning() > 0, "and its fire is counted as burning");
        let mut flames = 0;
        for _ in 0..300 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            flames = flames.max(bodies.fire.dynamic_cell_count());
        }
        assert!(flames > 1, "it burns on, asleep: {flames} cells alight at most");
    }

    #[test]
    fn a_wall_a_beam_warmed_cools_while_nothing_else_moves() {
        // #334: `busy` left out what a beam heated, so once nothing moved it was never cooled, and a tap minutes later
        // melted a half-melted wall at once.
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        let runs: Vec<Run> = (0..6).flat_map(|y| (0..6).map(move |z| Run { x0: X + 20, x1: X + 22, y: ground + 30 + y, z: Z + z, kind: kind(BRICK, OWN) })).collect();
        bodies.ground.push(Edit::Runs(runs), false, None);
        bodies.beams_fire([X as f32, (ground + 33) as f32, (Z + 3) as f32], [1.0, 0.0, 0.0], 150.0, 0.1);
        assert!(!bodies.beams.thermal.is_empty(), "the wall was warmed");
        assert!(bodies.busy() > 0, "and the solver is called while it cools");
        let mut t = 0.0;
        while bodies.busy() > 0 && t < 60.0 {
            bodies.advance(1.0 / 30.0);
            t += 1.0 / 30.0;
        }
        assert!(bodies.beams.thermal.is_empty(), "it cooled in {t:.0} s");
    }

    #[test]
    fn a_beam_held_on_a_crate_bores_through_it_at_any_frame_rate() {
        // #334: a body was melted only by one frame's share of the beam, which never reached what melts a cell. And
        // once the first cell it met had gone, the beam still met the body's box there, heated the empty cell and cut
        // nothing more: a crate lost one cell and kept the rest.
        let ground = city::ground(X, Z);
        for hz in [30.0f32, 60.0, 120.0] {
            let mut bodies = Bodies::new();
            put_asleep(&mut bodies, 1, [4, 4, 4], kind(BRICK, OWN), [X, ground + 40, Z]);
            // Aimed at the middle of the row of cells y 1, z 1.
            let (y, z) = (ground + 41, Z + 1);
            let from = [(X - 20) as f32, y as f32 + 0.5, z as f32 + 0.5];
            let row = |b: &Bodies| (X..X + 4).filter(|&x| b.list.iter().any(|b| b.solid([x - b.born[0], y - b.born[1], z - b.born[2]]))).count();
            let mut t = 0.0;
            while row(&bodies) > 0 && t < 30.0 {
                bodies.beams_fire(from, [1.0, 0.0, 0.0], 150.0, 1.0 / hz);
                bodies.beams.cool(1.0 / hz);
                t += 1.0 / hz;
            }
            assert_eq!(row(&bodies), 0, "at {hz} Hz, 30 s of the beam left {} of the row's 4 cells", row(&bodies));
            let left: usize = bodies.list.iter().map(|b| b.count).sum();
            assert!(left >= 64 - 4 - 8, "at {hz} Hz it bored a hole, not a trench: {left} cells left");
        }
    }

    #[test]
    fn a_beam_passes_through_a_bored_crate_and_melts_the_wall_behind_it() {
        // #356: once a laser has bored a 1-cell tunnel through a body, the body's OBB still ended the ray at its
        // outer face with a glow in empty air, leaving a wall behind the tunnel untouched.
        let ground = city::ground(X, Z);
        let brick = kind(BRICK, OWN);
        let mut bodies = Bodies::new();
        put_asleep(&mut bodies, 1, [4, 4, 4], brick, [X, ground + 40, Z]);
        // Bore a 1-cell tunnel along row y = 1, z = 1 through the 4x4x4 crate without shrinking its box.
        {
            let b = &mut bodies.list[0];
            for cx in 0..4 {
                let idx = b.at(cx, 1, 1);
                b.cells[idx] = 0;
                b.count -= 1;
            }
        }
        // Brick wall 6 cells behind the crate (crate spans X..X+4, wall starts at X+10).
        let (y, z) = (ground + 41, Z + 1);
        let wall_runs: Vec<Run> = (-2..=2)
            .flat_map(|dy| (-2..=2).map(move |dz| Run { x0: X + 10, x1: X + 12, y: y + dy, z: z + dz, kind: brick }))
            .collect();
        bodies.ground.push(Edit::Runs(wall_runs), false, None);

        let from = [(X - 20) as f32, y as f32 + 0.5, z as f32 + 0.5];
        let dt = 1.0 / 60.0;
        bodies.beams_fire(from, [1.0, 0.0, 0.0], 150.0, dt);
        let end_x = bodies.last_beam.segments.iter().map(|s| s.end[0]).fold(f32::MIN, f32::max);
        assert!(
            end_x >= (X + 10) as f32 - 0.1,
            "beam must pass through the crate's tunnel to the wall at x={}, stopped at x={end_x:.2}",
            X + 10
        );
        assert!(
            !bodies.last_beam.glows.iter().any(|g| (g.pos[0] - X as f32).abs() < 0.5),
            "must not emit a glow in empty air at the crate's tunnel mouth"
        );

        // Hold for 4 s total (240 steps at 60 Hz) as in #356's probe: the wall cell behind the tunnel must melt.
        for _ in 1..240 {
            bodies.beams.cool(dt);
            bodies.beams_fire(from, [1.0, 0.0, 0.0], 150.0, dt);
        }
        assert_eq!(
            bodies.ground.kind(X + 10, y, z),
            0,
            "4 s of beam through the bored crate must melt the wall cell at x={} behind it",
            X + 10
        );
        assert_eq!(bodies.list[0].count, 60, "tunnel cells remain clear and the crate's remaining 60 cells stay intact");
    }

    #[test]
    fn a_beam_through_a_cavity_stops_at_a_solid_cell_inside_the_box() {
        // #356: a beam entering a carved cavity must stop at the first solid cell inside the body (not at the
        // outer OBB face, and not passing through to a wall behind it) until it bores all the way through.
        let ground = city::ground(X, Z);
        let brick = kind(BRICK, OWN);
        let mut bodies = Bodies::new();
        put_asleep(&mut bodies, 1, [4, 4, 4], brick, [X, ground + 40, Z]);
        // Carve only the front two cells of row y = 1, z = 1; cells x = 2, 3 remain solid.
        {
            let b = &mut bodies.list[0];
            for cx in 0..2 {
                let idx = b.at(cx, 1, 1);
                b.cells[idx] = 0;
                b.count -= 1;
            }
        }
        let (y, z) = (ground + 41, Z + 1);
        let wall_runs: Vec<Run> = (-2..=2)
            .flat_map(|dy| (-2..=2).map(move |dz| Run { x0: X + 10, x1: X + 12, y: y + dy, z: z + dz, kind: brick }))
            .collect();
        bodies.ground.push(Edit::Runs(wall_runs), false, None);

        let from = [(X - 20) as f32, y as f32 + 0.5, z as f32 + 0.5];
        let dt = 1.0 / 60.0;
        bodies.beams_fire(from, [1.0, 0.0, 0.0], 150.0, dt);

        let end_x = bodies.last_beam.segments.iter().map(|s| s.end[0]).fold(f32::MIN, f32::max);
        assert!(
            (end_x - (X + 2) as f32).abs() < 0.1,
            "beam must stop at solid cell x={} inside the cavity, got x={end_x:.2}",
            X + 2
        );
        assert!(
            bodies.last_beam.glows.iter().any(|g| (g.pos[0] - (X + 2) as f32).abs() < 0.5),
            "glow must sit on the solid cell inside the cavity, not at the empty box face"
        );
        assert!(bodies.beams.thermal.is_empty(), "wall behind the solid cell must stay cold");
        assert!(
            bodies.beams.targets.keys().any(|(id, c)| *id == 1 && *c == [X + 2, y, z]),
            "solid cell [2, 1, 1] inside the box must receive heat"
        );

        // Continue firing for 4 s: the remaining two solid cells bore through and then the wall behind melts.
        for _ in 1..240 {
            bodies.beams.cool(dt);
            bodies.beams_fire(from, [1.0, 0.0, 0.0], 150.0, dt);
        }
        assert_eq!(
            bodies.ground.kind(X + 10, y, z),
            0,
            "once the last solid cells bore through, the beam must reach and melt the wall behind"
        );
    }

    #[test]
    fn a_beam_held_on_a_limb_cuts_it_off_at_any_frame_rate() {
        // #334: a limb was cut only by one frame's share of the beam, never enough.
        use crate::ragdoll::BoneId;
        let ground = city::ground(X, Z);
        for hz in [30.0f32, 60.0, 120.0] {
            let mut bodies = Bodies::new();
            let id = bodies.ragdoll_spawn([X as f32, (ground + 1) as f32, Z as f32], 0.0);
            let r = &bodies.ragdolls.iter().find(|r| r.id == id).unwrap().ragdoll;
            let mid = |b: BoneId| {
                let (a, e) = r.bones[b.index()].capsule_endpoints();
                [(a[0] + e[0]) * 0.5, (a[1] + e[1]) * 0.5, (a[2] + e[2]) * 0.5]
            };
            let (arm, chest) = (mid(BoneId::ForearmL), mid(BoneId::Chest));
            let side = unit([arm[0] - chest[0], 0.0, arm[2] - chest[2]]);
            let from = bodies.origin.told(add(arm, scale(side, 20.0)));
            let dir = scale(side, -1.0);
            let mut t = 0.0;
            let cut = |b: &Bodies| b.ragdolls.iter().find(|r| r.id == id).unwrap().ragdoll.is_missing(BoneId::ForearmL);
            while !cut(&bodies) && t < 5.0 {
                bodies.beams_fire(from, dir, 150.0, 1.0 / hz);
                bodies.beams.cool(1.0 / hz);
                t += 1.0 / hz;
            }
            assert!(cut(&bodies), "at {hz} Hz, 5 s of the beam did not take the forearm off");
        }
    }

    #[test]
    fn a_burning_crate_that_comes_to_rest_burns_on() {
        // #334: `rest` laid a body's cells in the world and dropped its fire.
        let low = living::tests::level(&mut Bodies::new());
        let mut bodies = Bodies::new();
        living::tests::level(&mut bodies);
        let wood = kind(crate::kinds::WOOD, OWN);
        let origin = bodies.origin;
        bodies.list.push(Body::new(1, block([6, 6, 6], wood), [6, 6, 6], [low[0], low[1] + 3, low[2]]).seat(origin));
        bodies.next = 2;
        for c in [[2, 2, 2], [3, 3, 3], [0, 0, 0]] {
            assert!(bodies.fire.ignite_body(1, c, wood));
        }
        let mut t = 0.0;
        while !bodies.list.is_empty() && t < 20.0 {
            bodies.advance(1.0 / 60.0);
            t += 1.0 / 60.0;
        }
        assert!(bodies.list.is_empty(), "the crate came to rest in {t:.1} s");
        assert!(bodies.fire.burning() > 0 && !bodies.fire.alight.is_empty(), "and burns on where it lies");
    }

    #[test]
    fn a_beam_of_no_time_burns_nothing_and_wakes_nobody() {
        // #334: a beam fired for no time still told its burns, and a burn struck the limb it met: a ragdoll at rest
        // was woken into a hit reaction, and its clock since it was struck set back.
        use crate::ragdoll::{BoneId, RagdollMode};
        let (x, z) = (X + 20, Z + 40);
        let g = city::ground(x, z);
        let mut bodies = Bodies::new();
        let id = bodies.ragdoll_spawn([x as f32, (g + 1) as f32, z as f32], 0.0);
        for _ in 0..(8 * 60) {
            bodies.advance(1.0 / 60.0);
        }
        let r = bodies.ragdolls.iter().find(|r| r.id == id).unwrap();
        assert!(r.resting(), "it came to rest");
        let (since, mode) = (r.since_struck, r.ragdoll.mode);
        let (a, e) = r.ragdoll.bones[BoneId::Chest.index()].capsule_endpoints();
        let chest = bodies.origin.told([(a[0] + e[0]) * 0.5, (a[1] + e[1]) * 0.5, (a[2] + e[2]) * 0.5]);
        let from = [chest[0] - 20.0, chest[1], chest[2]];
        let segs = bodies.beams_fire(from, [1.0, 0.0, 0.0], 150.0, 0.0);
        assert!(segs > 0, "the beam is still drawn");
        let r = bodies.ragdolls.iter().find(|r| r.id == id).unwrap();
        assert!(r.resting(), "it rests on");
        assert_eq!(r.since_struck, since, "it was not struck");
        assert_eq!(r.ragdoll.mode, mode);
        assert_ne!(r.ragdoll.mode, RagdollMode::HitReaction);
        assert!(bodies.beams.targets.is_empty(), "nothing was heated");
    }

    #[test]
    fn a_beam_passes_through_a_person_unharmed() {
        // #332: a laser cut the player's own body box. (`carve_body` turns a person away too: what is asked here is
        // that the beam does not meet them at all.)
        let ground = city::ground(X, Z);
        let wood = kind(crate::kinds::WOOD, OWN);
        let mut bodies = Bodies::new();
        put_asleep(&mut bodies, 1, [2, 4, 2], wood, [X, ground + 40, Z]);
        let mut live = living::Live::new();
        live.figure = true;
        bodies.list[0].live = Some(Box::new(live));
        let from = [(X - 20) as f32, (ground + 41) as f32 + 0.5, Z as f32 + 0.5];
        for _ in 0..120 {
            bodies.beams_fire(from, [1.0, 0.0, 0.0], 150.0, 1.0 / 60.0);
        }
        assert!(bodies.fire.body_fire(1).is_none(), "the person is not set alight");
        assert!(!bodies.beams.targets.keys().any(|(id, _)| *id == 1), "nor heated");
        let far = bodies.last_beam.segments.iter().map(|s| s.end[0]).fold(f32::MIN, f32::max);
        assert!(far > (X + 2) as f32 + 1.0, "the beam goes on past them: it ends at x {far}");
    }

    #[test]
    fn a_living_body_carved_away_is_told_as_broken() {
        // #332: a living body carved to nothing was told as `GONE` (cells again, where it lay), which neither the
        // page's living nor the world's record reads: its rider and its record stayed.
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let id = living::tests::car(&mut bodies, low);
        bodies.out.clear();
        let at = bodies.origin.told(bodies.list.iter().find(|b| b.id == id).unwrap().pos);
        assert!(bodies.carve_sphere(id, at, 200.0) > 0);
        assert!(!bodies.list.iter().any(|b| b.id == id), "nothing is left of it");
        assert!(has_record(&bodies.out, BROKE, id), "told as broken");
        assert!(!has_record(&bodies.out, GONE, id), "not as cells lying somewhere");
    }
    #[test]
    fn charring_a_body_keeps_its_joints_where_they_were() {
        // #332: a char-only fire turn weighed the body again, which moved its middle, and left its joints' anchors
        // counted from the old middle: a rope's end crept along the body, and the pairs were not asked again.
        let ground = city::ground(X, Z);
        let wood = kind(crate::kinds::WOOD, OWN);
        let mut bodies = Bodies::new();
        put_asleep(&mut bodies, 1, [8, 2, 2], wood, [X, ground + 40, Z]);
        // A cell at the far end that chars (to rock, which is heavier) rather than burning away.
        let c = (0..2usize)
            .flat_map(|y| (0..2usize).map(move |z| [7usize, y, z]))
            .find(|c| hash3(c[0] as i32, c[1] as i32, c[2] as i32, 1u32.wrapping_mul(37).wrapping_add(33)) % 5 < 2)
            .expect("a cell that chars");
        let end = {
            let b = &bodies.list[0];
            add(b.pos, turn(b.rot, sub([0.5, 1.0, 1.0], b.com)))
        };
        let top = add(end, [0.0, 10.0, 0.0]);
        let (end_w, top_w) = (bodies.origin.told(end), bodies.origin.told(top));
        let rope = bodies.add_rope(1, 0, end_w, top_w, 10.0, 0.0);
        assert!(rope > 0);
        let anchor = |b: &Bodies| {
            let j = b.joints.get(rope).unwrap();
            let body = b.list.iter().find(|x| x.id == 1).unwrap();
            add(body.pos, turn(body.rot, j.local_a))
        };
        let before = anchor(&bodies);
        let com0 = bodies.list[0].com;
        bodies.fire.dynamic.push(crate::fire::BodyFire { body_id: 1, cells: vec![(c, 1)] });
        bodies.broadphase_stale = false;
        bodies.step_dynamic_fire(crate::fire::TICK);
        let b = &bodies.list[0];
        assert_eq!(b.count, 32, "charred, not burnt away");
        assert!(dot(sub(b.com, com0), sub(b.com, com0)) > 1e-4, "its middle moved: {:?} to {:?}", com0, b.com);
        let after = anchor(&bodies);
        let drift = dot(sub(after, before), sub(after, before)).sqrt();
        assert!(drift < 1e-3, "the rope's end stays on the same cell: it moved {drift} cells");
        assert!(bodies.broadphase_stale, "and the pairs are asked again");
    }

    #[test]
    fn an_askew_burning_body_that_pours_keeps_its_fire_where_its_cells_land() {
        // #334: `keep_burning_at_rest` set alight the world's cells where the burning cells were, but a body of
        // masonry come to rest askew pours (`pour`, `heap`): its cells land elsewhere, and the fire lit air.
        let low = living::tests::level(&mut Bodies::new());
        let mut bodies = Bodies::new();
        living::tests::level(&mut bodies);
        let (brick, wood) = (kind(BRICK, OWN), kind(crate::kinds::WOOD, OWN));
        let size = [6usize, 6, 6];
        let mut cells = block(size, brick);
        // A patch of wood on its top.
        for (x, z) in [(2, 2), (3, 2), (2, 3), (3, 3)] {
            cells[x + size[0] * (z + size[2] * 5)] = wood;
        }
        let origin = bodies.origin;
        let mut body = Body::new(1, cells, size, [low[0], low[1] + 8, low[2]]).seat(origin);
        body.rot = [0.0, 0.0, (35f32.to_radians() * 0.5).sin(), (35f32.to_radians() * 0.5).cos()];
        for (x, z) in [(2, 2), (3, 2), (2, 3), (3, 3)] {
            assert!(bodies.fire.ignite_body(1, [x, 5, z], wood));
        }
        bodies.rest(body);
        bodies.burn(crate::fire::TICK);
        let lit = bodies.fire.alight.len();
        assert!(lit >= 3, "of 4 burning cells, {lit} burn on where they lie");
        let lit: Vec<[i32; 3]> = bodies.fire.alight.keys().copied().collect();
        for c in lit {
            assert!(bodies.ground.fuel(c[0], c[1], c[2]), "the fire at {c:?} is on a cell that burns");
        }
    }

    /// Every record of a tag in the words told, each its words after the tag and length.
    fn told_records(out: &[u32], tag: u32) -> Vec<Vec<u32>> {
        let (mut all, mut i) = (Vec::new(), 0);
        while i + 1 < out.len() {
            let n = out[i + 1] as usize;
            if out[i] == tag { all.push(out[i + 2..i + 2 + n].to_vec()); }
            i += 2 + n;
        }
        all
    }

    #[test]
    fn a_person_set_alight_is_no_fuel_and_the_fire_ends() {
        // #332 review: a figure is a box of wood cells that nobody draws. Alight, its cells burnt out but were never
        // carved away (a person is not cut as cells are), so its burning cells lit each other again for ever, and lit
        // the ground beside it every turn.
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let wood = kind(crate::kinds::WOOD, OWN);
        let id = bodies.figure(living::tests::PERSON, low);
        let crate_id = bodies.next;
        put_asleep(&mut bodies, crate_id, [2, 2, 2], wood, [low[0] + 4, low[1], low[2]]);
        bodies.list.iter_mut().for_each(|b| b.asleep = true);
        for c in [[1, 1, 1], [1, 5, 1], [2, 10, 1]] {
            bodies.fire.ignite_body(id, c, wood);
        }
        for c in [[0, 0, 0], [1, 1, 1]] {
            assert!(bodies.fire.ignite_body(crate_id, c, wood));
        }
        for _ in 0..1200 {
            bodies.step_dynamic_fire(crate::fire::TICK);
        }
        assert!(bodies.fire.body_fire(id).is_none(), "the person does not burn: {:?}", bodies.fire.body_fire(id).map(|f| f.cells.len()));
        assert_eq!(bodies.fire.dynamic_cell_count(), 0, "and the crate's fire has burnt out");
        let fig = bodies.list.iter().find(|b| b.id == id).expect("the person is still there");
        assert_eq!(fig.count, 4 * 14 * 3, "whole");
    }

    #[test]
    fn fire_resting_in_one_call_stays_with_its_own_body() {
        // #334 review: the fire waiting to be lit where bodies came to rest was one list for every body. A lump of
        // masonry poured after a burning crate of wood in the same call moved the crate's fire with its own rubble,
        // which does not burn: the wood lay there whole and unlit.
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let (brick, wood) = (kind(BRICK, OWN), kind(crate::kinds::WOOD, OWN));
        let at = [low[0], 2400, low[2]];
        let origin = bodies.origin;
        let w = Body::new(1, block([2, 2, 2], wood), [2, 2, 2], at).seat(origin);
        for y in 0..2 { for z in 0..2 { for x in 0..2 { assert!(bodies.fire.ignite_body(1, [x, y, z], wood)); } } }
        // The lump's middle on the crate's, askew.
        let mut m = Body::new(2, block([4, 4, 4], brick), [4, 4, 4], [at[0] - 1, at[1] - 1, at[2] - 1]).seat(origin);
        m.rot = [0.0, 0.0, (35f32.to_radians() * 0.5).sin(), (35f32.to_radians() * 0.5).cos()];
        bodies.next = 3;
        bodies.rest(w);
        bodies.rest(m);
        bodies.burn(crate::fire::TICK);
        let lit: Vec<[i32; 3]> = bodies.fire.alight.keys().copied().collect();
        assert!(lit.len() >= 6, "of the crate's 8 burning cells, {} burn on where it lies", lit.len());
        for c in lit {
            assert!(bodies.ground.fuel(c[0], c[1], c[2]), "the fire at {c:?} is on a cell that burns");
        }
    }

    #[test]
    fn a_passing_body_leaves_no_fire_where_it_stops() {
        // #334 review: `rest` took a passing body's fire before it let the body go as dust, and lit where it was.
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let wood = kind(crate::kinds::WOOD, OWN);
        let mut b = Body::new(1, block([2, 2, 1], wood), [2, 2, 1], [low[0], 2400, low[2]]).seat(bodies.origin);
        b.passing = true;
        bodies.next = 2;
        for (x, y) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
            assert!(bodies.fire.ignite_body(1, [x, y, 0], wood));
        }
        bodies.rest(b);
        assert!(bodies.fire.settled.is_empty(), "no fire waits where it stopped: {:?}", bodies.fire.settled);
        assert_eq!(bodies.fire.burning(), 0);
    }

    #[test]
    fn a_cleave_never_retires_what_it_has_just_cut() {
        // #332 review: the Cleave cut each body it crossed on its own, and each cut spared only its own pieces: past
        // the budget, the second body's cut retired the first body, cut and told as born a moment before.
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        bodies.max_bodies = 3;
        let size = [8, 12, 8];
        let wood = kind(WOOD, OWN);
        bodies.list.push(Body::new(1, block(size, wood), size, [X, ground + 300, Z]).seat(bodies.origin));
        bodies.list.push(Body::new(2, block(size, wood), size, [X + 10, ground + 300, Z]).seat(bodies.origin));
        bodies.next = 3;
        let eye = [(X - 30) as f32, (ground + 306) as f32, (Z + 4) as f32];
        let (c, s) = (0.2f32.cos(), 0.2f32.sin());
        bodies.out.clear();
        bodies.cleave_wedge(eye, [0.0, 1.0, 0.0], [c, 0.0, s], [s, 0.0, -c], 0.4, 60.0, [0.0; 3]);
        let born: Vec<u32> = told_records(&bodies.out, BORN).iter().map(|r| r[0]).collect();
        let gone: Vec<u32> = told_records(&bodies.out, GONE).iter().map(|r| r[0]).collect();
        assert!(born.contains(&1) && born.contains(&2), "both are cut: born {born:?}");
        assert!(gone.iter().all(|g| !born.contains(g)), "nothing it cut is retired: born {born:?}, gone {gone:?}");
        assert!(born.iter().all(|b| bodies.list.iter().any(|x| x.id == *b)), "everything told as born is there");
    }

    #[test]
    fn a_phone_never_retires_a_piece_made_in_the_same_call() {
        // #332 third review: `take` sorted pieces largest first and, past the phone's cap, each later one retired the
        // oldest debris: the largest piece it had just made and told as born. It is spared; the smallest goes as dust.
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        bodies.set_budget(Tier::Phone, 16, 2, 1_200);
        let brick = kind(BRICK, OWN);
        let y = ground + 200;
        let mut runs = Vec::new();
        for (x0, side) in [(X, 10), (X + 20, 8), (X + 40, 6)] {
            for dy in 0..side { for z in Z..Z + side { runs.push(Run { x0, x1: x0 + side, y: y + dy, z, kind: brick }); } }
        }
        bodies.change(runs);
        bodies.out.clear();
        let made = bodies.cleave_box([X - 4, y - 4, Z - 4], [64, 20, 20], f32::NAN);
        let born: Vec<u32> = told_records(&bodies.out, BORN).iter().map(|r| r[0]).collect();
        let gone: Vec<u32> = told_records(&bodies.out, GONE).iter().map(|r| r[0]).collect();
        assert_eq!(made, 2, "two bodies, the phone's cap: born {born:?}, gone {gone:?}");
        assert!(gone.iter().all(|g| !born.contains(g)), "nothing made in the call is retired: born {born:?}, gone {gone:?}");
        assert!(born.iter().all(|b| bodies.list.iter().any(|x| x.id == *b)), "everything told as born is there: born {born:?}");
        let counts: Vec<usize> = bodies.list.iter().map(|b| b.count).collect();
        assert!(counts.contains(&1000) && counts.contains(&512), "the two largest are kept: {counts:?}");
        assert!(told_records(&bodies.out, DUST).iter().any(|r| r[4] == 216), "the smallest comes down as dust");
    }

    #[test]
    fn flames_go_when_the_last_burning_cells_of_bodies_go() {
        // #332 third review: once no body cell burnt and none of the world's, `step_dynamic_fire` returned before
        // clearing the flames, and `burn` told the last ones every call, which `world.mjs` kept to light on a swap.
        let ground = city::ground(X, Z);
        let wood = kind(crate::kinds::WOOD, OWN);
        let mut bodies = Bodies::new();
        put_asleep(&mut bodies, 1, [4, 2, 2], wood, [X, ground + 40, Z]);
        put_asleep(&mut bodies, 2, [2, 2, 2], wood, [X + 20, ground + 40, Z]);
        assert!(bodies.fire.ignite_body(1, [3, 0, 0], wood));
        bodies.step_dynamic_fire(crate::fire::TICK);
        bodies.burn(crate::fire::TICK);
        assert!(!bodies.fire.dynamic_flames.is_empty(), "it burns");
        assert!(told_records(&bodies.out, FIRE).iter().any(|r| r[0] > 0), "and where is told");
        // The burning cells go (carved off), and the other body is still there.
        bodies.fire.dynamic.clear();
        let (mut fires, mut told) = (Vec::new(), 0);
        for _ in 0..10 {
            bodies.out.clear();
            bodies.step_dynamic_fire(crate::fire::TICK);
            bodies.burn(crate::fire::TICK);
            let all = told_records(&bodies.out, FIRE);
            told += all.iter().filter(|r| r == &&vec![0]).count();
            fires.extend(all.into_iter().filter(|r| r[0] > 0));
        }
        assert!(bodies.fire.dynamic_flames.is_empty(), "no flames are left: {:?}", bodies.fire.dynamic_flames);
        assert!(fires.is_empty(), "no fire is told where nothing burns: {} records", fires.len());
        assert_eq!(told, 1, "that none burns is told once, for whoever kept the last flames told");

        // A fire that burns out by itself, another body beside it: its end is told once too.
        let mut bodies = Bodies::new();
        put_asleep(&mut bodies, 1, [1, 1, 1], wood, [X, ground + 40, Z]);
        put_asleep(&mut bodies, 2, [2, 2, 2], wood, [X + 20, ground + 40, Z]);
        assert!(bodies.fire.ignite_body(1, [0, 0, 0], wood));
        let (mut last, mut empties) = (None, 0);
        for _ in 0..2400 {
            bodies.out.clear();
            bodies.step_dynamic_fire(crate::fire::TICK);
            bodies.burn(crate::fire::TICK);
            for r in told_records(&bodies.out, FIRE) { if r[0] == 0 { empties += 1 } last = Some(r[0]); }
            if bodies.fire.burning() == 0 && last == Some(0) { break; }
        }
        assert_eq!(bodies.fire.burning(), 0, "it burnt out");
        assert_eq!(last, Some(0), "and the last fire told is none");
        assert_eq!(empties, 1, "told once");
    }

    #[test]
    fn rubble_with_nothing_laid_lights_no_fire() {
        // #332 third review: an askew masonry body that `sitting` let go of whole (every chunk of it falls on) heaped
        // nothing, and `rest` laid its fire where it stopped all the same: on whatever burns there.
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let (brick, wood) = (kind(BRICK, OWN), kind(crate::kinds::WOOD, OWN));
        let mut cells = block([9, 9, 9], brick);
        for x in 0..9 { cells[x] = wood; cells[x + 9] = wood; }
        let mut b = Body::new(1, cells, [9, 9, 9], [low[0], 2600, low[2]]).seat(bodies.origin);
        b.rot = [0.0, 0.0, (35f32.to_radians() * 0.5).sin(), (35f32.to_radians() * 0.5).cos()];
        bodies.next = 2;
        for x in 0..9 { assert!(bodies.fire.ignite_body(1, [x, 0, 0], wood)); }
        bodies.rest(b);
        let laid: Vec<[i32; 3]> = bodies.fire.settled.clone();
        assert!(laid.iter().all(|c| bodies.ground.fuel(c[0], c[1], c[2])), "fire waits only on what was laid and burns: {laid:?}");
        assert!(laid.iter().all(|c| bodies.ground.solid(c[0], c[1], c[2])), "and only where something was laid: {laid:?}");
        bodies.burn(crate::fire::TICK);
        for c in bodies.fire.alight.keys() {
            assert!(bodies.ground.solid(c[0], c[1], c[2]), "the fire at {c:?} is on a cell");
        }
    }

    #[test]
    fn a_burning_body_is_told_born_at_most_once_a_second() {
        // #332 review: every fire turn that burnt a cell out of a body, or charred one, told it as born again with all
        // its faces, up to ten times a second; a shared world keeps every one of those in its file.
        let ground = city::ground(X, Z);
        let wood = kind(crate::kinds::WOOD, OWN);
        let mut bodies = Bodies::new();
        put_asleep(&mut bodies, 1, [12, 2, 2], wood, [X, ground + 40, Z]);
        for y in 0..2 { for z in 0..2 { for x in 0..12 { assert!(bodies.fire.ignite_body(1, [x, y, z], wood)); } } }
        let mut turns = Vec::new();
        for turn in 0..300 {
            bodies.out.clear();
            bodies.step_dynamic_fire(crate::fire::TICK);
            if told_records(&bodies.out, BORN).iter().any(|r| r[0] == 1) { turns.push(turn); }
        }
        assert!(turns.len() >= 2, "it burns down in more than one turn: {turns:?}");
        assert!(turns.windows(2).all(|w| w[1] - w[0] >= 10), "told as born at most once a second: on turns {turns:?}");
    }

    #[test]
    fn a_carved_car_keeps_its_wheels_off_the_road() {
        // #332 review: a car's points under its wheels are taken away when it is given its motor (the wheels ride on
        // its feet); a cut weighed it again from all its cells and gave them back, and the cut car caught on a kerb.
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let id = living::tests::car(&mut bodies, low);
        let under = |bodies: &Bodies| {
            let b = bodies.list.iter().find(|b| b.id == id).unwrap();
            let feet: Vec<(V, f32)> = b.live.as_ref().unwrap().feet.iter().map(|f| (f.at, f.reach)).collect();
            b.points.iter().filter(|p| { let q = add(**p, b.com); feet.iter().any(|(at, r)| q[1] < at[1] && (q[0] - at[0]).abs() <= *r && (q[2] - at[2]).abs() <= *r) }).count()
        };
        assert_eq!(under(&bodies), 0);
        let roof = { let b = bodies.list.iter().find(|b| b.id == id).unwrap(); add(b.pos, turn(b.rot, sub([20.5, 9.5, 8.5], b.com))) };
        assert!(bodies.carve_sphere(id, bodies.origin.told(roof), 1.0) > 0, "the roof is cut");
        assert_eq!(under(&bodies), 0, "no point under a wheel came back");
    }

    #[test]
    fn a_living_body_cut_is_told_as_carved_on_every_birth() {
        // #332 review: whether a car was cut was guessed by each page from a birth with fewer cells, which a page
        // that joins later never sees with its car: it wore the uncut look. The core says it on each birth of it.
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let id = living::tests::car(&mut bodies, low);
        let carved = |out: &[u32]| told_records(out, BORN).iter().filter(|r| r[0] == id).map(|r| r[1] >> 31 == 1).collect::<Vec<bool>>();
        let reborn = |bodies: &mut Bodies| {
            let b = bodies.list.iter().find(|b| b.id == id).unwrap();
            let (count, size, com, born, faces) = (b.count, b.size, b.com, b.born, support::faces_of(&b.cells, b.size));
            bodies.emit_born(id, count, size, com, born, faces);
        };
        bodies.out.clear();
        reborn(&mut bodies);
        assert_eq!(carved(&bodies.out), vec![false], "a car not cut is not told as carved");
        bodies.out.clear();
        let roof = { let b = bodies.list.iter().find(|b| b.id == id).unwrap(); add(b.pos, turn(b.rot, sub([20.5, 9.5, 8.5], b.com))) };
        assert!(bodies.carve_sphere(id, bodies.origin.told(roof), 1.0) > 0);
        assert_eq!(carved(&bodies.out), vec![true], "cut, it is told as carved");
        let r = told_records(&bodies.out, BORN).into_iter().find(|r| r[0] == id).unwrap();
        assert_eq!((r[1] & 0x7fff_ffff) as usize, bodies.list.iter().find(|b| b.id == id).unwrap().count, "with its count of cells under the flag");
        // Born again for any other reason (charred), it is still carved.
        bodies.out.clear();
        reborn(&mut bodies);
        assert_eq!(carved(&bodies.out), vec![true], "and stays so");
    }

    #[test]
    fn slender_bodies_in_water_decay_spin_without_runaway() {
        let g = city::ground(X, Z);
        let sea = (g + 250) as f32;
        for (size, mat) in [
            ([1, 1, 16], WOOD),
            ([1, 1, 16], crate::kinds::STEEL),
            ([2, 2, 16], crate::kinds::STEEL),
            ([2, 2, 24], CONCRETE),
        ] {
            let mut bodies = Bodies::new();
            bodies.set_env(Some(sea), 0.0);
            let y0 = g + 160;
            let mut b = Body::new(1, block(size, kind(mat, crate::kinds::OWN)), size, [X, y0, Z]);
            b.pos = bodies.origin.heard([X as f32, y0 as f32, Z as f32]);
            b.persist_sleep = true;
            b.spin = [0.5, 0.5, 5.0];
            let init_mag = dot(b.spin, b.spin).sqrt();
            bodies.list.push(b);
            let mut peak = init_mag;
            for _ in 0..60 {
                bodies.advance(1.0 / 60.0);
                let s = bodies.list[0].spin;
                let m = dot(s, s).sqrt();
                assert!(m.is_finite(), "slender {size:?} (mat {mat}) spin became non-finite: {s:?}");
                peak = peak.max(m);
            }
            let spin = bodies.list[0].spin;
            let mag = dot(spin, spin).sqrt();
            assert!(
                peak <= init_mag * 1.15 && mag < 1.0,
                "slender {size:?} (mat {mat}) must damp spin monotonically in water (peak={peak}, final={mag}, spin={spin:?})"
            );
        }
    }

    #[test]
    fn non_finite_or_negative_dt_guards_do_not_poison_state() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        // Spawn a body, light a static fire, pour water, and spawn a ragdoll.
        let id = bodies.spawn(block([4, 4, 4], kind(WOOD, crate::kinds::OWN)), [4, 4, 4], [X, ground + 40, Z], false);
        bodies.water.pour_at(&mut bodies.ground, X + 20, ground + 2, Z + 20, 12.0, crate::water::FRESH);
        bodies.fire.alight.insert([X, ground, Z], 50);
        let rid = bodies.ragdoll_spawn([X as f32 + 12.0, (ground + 1) as f32, Z as f32], 0.0);
        let pos_before = bodies.list.iter().find(|b| b.id == id).unwrap().pos;

        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, -0.5] {
            bodies.advance(bad);
        }
        assert!(bodies.owed.is_finite() && bodies.owed >= 0.0, "owed poisoned: {}", bodies.owed);
        assert_eq!(bodies.list.iter().find(|b| b.id == id).unwrap().pos, pos_before, "bad dt moved body");

        // A valid step after bad dts must still emit FLOW (not permanently silenced by NaN water.untold).
        bodies.out.clear();
        bodies.advance(0.06);
        assert!(has_record(&bodies.out, FLOW, 0) || {
            let mut found = false;
            let mut i = 0;
            while i < bodies.out.len() {
                if bodies.out[i] == FLOW { found = true; break; }
                i += 2 + bodies.out[i + 1] as usize;
            }
            found
        }, "FLOW was permanently silenced after NaN dt");

        // +Inf dt on beams_fire aimed at the ragdoll must not sever bones.
        let rpos = bodies.origin.told(bodies.ragdolls.iter().find(|r| r.id == rid).unwrap().ragdoll.bones[crate::ragdoll::BoneId::Chest.index()].pos);
        for bad in [f32::NAN, f32::INFINITY, -0.1] {
            bodies.beams_fire([rpos[0] - 10.0, rpos[1], rpos[2]], [1.0, 0.0, 0.0], 200.0, bad);
        }
        let r = bodies.ragdolls.iter().find(|r| r.id == rid).unwrap();
        assert!(r.detached.is_empty(), "non-finite/negative beam dt severed ragdoll limbs");
        assert!(r.ragdoll.is_finite(), "ragdoll became non-finite");
    }

    #[test]
    fn quaternion_renormalisation_guards_zero_and_infinite_inputs() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        let id = bodies.spawn(block([4, 4, 4], kind(WOOD, crate::kinds::OWN)), [4, 4, 4], [X, ground + 80, Z], false);
        bodies.list.iter_mut().find(|b| b.id == id).unwrap().rot = [0.0, 0.0, 0.0, 0.0];
        bodies.advance(STEP);
        let rot = bodies.list.iter().find(|b| b.id == id).unwrap().rot;
        assert!(rot.iter().all(|v| v.is_finite()), "zero quaternion turned into NaN in step(): {rot:?}");
        assert!((dot([rot[0], rot[1], rot[2]], [rot[0], rot[1], rot[2]]) + rot[3] * rot[3] - 1.0).abs() < 1e-4);

        let pos = [X as f32, (ground + 80) as f32, Z as f32];
        assert!(bodies.set_pose(id, pos, [f32::INFINITY, 0.0, 0.0, 1.0], [0.0; 3], [0.0; 3]));
        let rot2 = bodies.list.iter().find(|b| b.id == id).unwrap().rot;
        assert_eq!(rot2, [0.0, 0.0, 0.0, 1.0], "infinite rot in set_pose must fall back to identity, got {rot2:?}");
    }

    #[test]
    fn ragdoll_microsecond_remainder_does_not_launch_and_slowmo_matches_60hz() {
        let ground = city::ground(X, Z);
        let feet = [X as f32 + 0.5, ground as f32, Z as f32 + 0.5];

        // Part A: microsecond remainder after 1/30 s must not launch a settled ragdoll or exceed 40 rad/s.
        let mut bodies = Bodies::new();
        let rid = bodies.ragdoll_spawn(feet, 0.0);
        bodies.ragdoll_hit(rid, crate::ragdoll::BoneId::Chest.index() as u32, [60.0, 5.0, 0.0], 0.0);
        // Settle onto the street while still awake.
        for _ in 0..90 {
            bodies.advance(1.0 / 60.0);
        }
        assert!(!bodies.ragdolls[0].resting(), "ragdoll should still be awake at 1.5 s");
        bodies.advance(0.033336);
        let r = &bodies.ragdolls[0].ragdoll;
        let max_v = r.bones.iter().map(|b| dot(b.vel, b.vel).sqrt()).fold(0.0f32, f32::max);
        let max_w = r.bones.iter().map(|b| dot(b.ang_vel, b.ang_vel).sqrt()).fold(0.0f32, f32::max);
        assert!(
            max_v < 30.0 && max_w <= 40.0 + 1e-3,
            "microsecond remainder launched ragdoll: max_v={max_v:.2}, max_w={max_w:.2}"
        );

        // Part B: 2 s slow-motion drop (rate = 0.05) must match 60 Hz without skating.
        let run_drop = |steps: usize, dt: f32| {
            let mut b = Bodies::new();
            let id = b.ragdoll_spawn(feet, 0.0);
            b.ragdoll_hit(id, crate::ragdoll::BoneId::Chest.index() as u32, [40.0, 0.0, 0.0], 0.0);
            for _ in 0..steps {
                b.advance(dt);
            }
            b.origin.told(b.ragdolls[0].ragdoll.bones[crate::ragdoll::BoneId::Pelvis.index()].pos)
        };
        let p_60 = run_drop(120, 1.0 / 60.0);
        let p_slow = run_drop(2400, (1.0 / 60.0) * 0.05);
        let drift = dot(sub(p_slow, p_60), sub(p_slow, p_60)).sqrt();
        assert!(
            drift < 0.25,
            "slow-motion ragdoll skated away from 60 Hz: drift={drift:.3} (60hz={p_60:?}, slow={p_slow:?})"
        );
    }

    #[test]
    fn hang_tick_guards_non_finite_dt_rotates_orbits_and_hanging_counts_orbits() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        let mut b = Body::new(1, block([4, 4, 4], kind(WOOD, crate::kinds::OWN)), [4, 4, 4], [X, ground + 40, Z]);
        b.pos = bodies.origin.heard(b.pos);
        let id = b.id;
        bodies.list.push(b);
        let center = bodies.origin.told(bodies.list[0].pos);
        assert_eq!(bodies.capture_orbit([center[0] + 10.0, center[1], center[2]], 30.0, 4), 1);
        assert!(bodies.hanging() >= 1, "hanging() must include active orbits so main.ts keeps ticking");

        // Non-finite and negative real_dt must not poison cleave_clock or body pose.
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, -0.5] {
            let _ = bodies.hang_tick(bad);
        }
        assert!(bodies.cleave_clock.is_finite(), "cleave_clock poisoned: {}", bodies.cleave_clock);
        let b0 = bodies.list.iter().find(|b| b.id == id).unwrap();
        assert!(b0.pos.iter().all(|v| v.is_finite()) && b0.rot.iter().all(|v| v.is_finite()));

        // Orbiting body must integrate orientation during hang_tick.
        let rot_before = b0.rot;
        bodies.hang_tick(0.2);
        let b1 = bodies.list.iter().find(|b| b.id == id).unwrap();
        let rot_diff = (0..4).map(|k| (b1.rot[k] - rot_before[k]).abs()).fold(0.0f32, f32::max);
        assert!(rot_diff > 1e-3, "orbiting body orientation froze during hang_tick: before={rot_before:?} after={:?}", b1.rot);

        // Very short real_dt must floor the velocity divisor to STEP instead of spiking velocity.
        bodies.hang_tick(1e-6);
        let b2 = bodies.list.iter().find(|b| b.id == id).unwrap();
        let speed = dot(b2.vel, b2.vel).sqrt();
        assert!(speed.is_finite() && speed < 50.0, "short hang_tick spiked orbit velocity to {speed}");
    }

    #[test]
    fn coupled_subsystems_share_one_step_cap_under_heavy_load() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        // Spawn MANY + 2 (50) awake bodies so the shared step cap is STEPS * STEP = 0.025 s.
        for i in 0..(MANY + 2) {
            let mut b = Body::new(
                (i + 1) as u32,
                block([2, 2, 2], kind(WOOD, crate::kinds::OWN)),
                [2, 2, 2],
                [X + (i as i32) * 4, ground + 200, Z],
            );
            b.pos = bodies.origin.heard(b.pos);
            bodies.list.push(b);
        }
        bodies.fuses.push(([X, ground + 10, Z], 6, 0.10));
        let rid = bodies.ragdoll_spawn([X as f32, (ground + 1) as f32, Z as f32 + 20.0], 0.0);
        bodies.ragdoll_hit(rid, crate::ragdoll::BoneId::Chest.index() as u32, [40.0, 0.0, 0.0], 0.0);

        // One large dt = 0.20 s call must advance EVERY coupled subsystem by the same 0.025 s cap.
        bodies.advance(0.20);
        assert_eq!(bodies.steps, STEPS as u32, "bodies must take exactly STEPS steps");
        assert_eq!(bodies.fuses.len(), 1, "fuse with 0.10 s timer must not detonate under 0.025 s cap");
        assert!(
            (bodies.fuses[0].2 - 0.075).abs() < 0.02,
            "fuse timer must advance by shared ~0.025 s cap, remaining={}",
            bodies.fuses[0].2
        );
        assert!(
            (bodies.ragdolls[0].since_struck - 0.025).abs() < 0.005,
            "ragdoll clock must match shared 0.025 s cap, got {}",
            bodies.ragdolls[0].since_struck
        );
    }

    #[test]
    fn advance_zero_flushes_without_pumping_queues_and_queues_scale_with_sim_time() {
        let ground = city::ground(X, Z);
        // Part A: advance(0.0) must emit FIRE + MOVES without advancing any queue.
        {
            let mut bodies = Bodies::new();
            let mut b = Body::new(1, block([4, 4, 4], kind(WOOD, crate::kinds::OWN)), [4, 4, 4], [X, ground + 40, Z]);
            b.pos = bodies.origin.heard(b.pos);
            bodies.list.push(b);
            bodies.outgoing.push((1, [10.0, 0.0, 0.0], [0.0; 3], 1.0));
            bodies.fuses.push(([X, ground + 10, Z], 6, 0.0));
            bodies.enqueue_support_job([X - 40, ground, Z - 40], [80, 64, 80], None);
            bodies.fire.alight.insert([X, ground, Z], 50);

            for _ in 0..10 {
                bodies.out.clear();
                bodies.advance(0.0);
            }
            assert_eq!(bodies.support_jobs.len(), 1);
            assert_eq!(bodies.support_jobs[0].progress(), 0.0, "advance(0) stepped support_jobs");
            assert_eq!(bodies.fuses.len(), 1, "advance(0) detonated fuses");
            assert_eq!(bodies.outgoing.len(), 1, "advance(0) popped outgoing via let_out");
            let mut saw_moves = false;
            let mut saw_fire = false;
            let mut i = 0;
            while i < bodies.out.len() {
                if bodies.out[i] == MOVES { saw_moves = true; }
                if bodies.out[i] == FIRE { saw_fire = true; }
                i += 2 + bodies.out[i + 1] as usize;
            }
            assert!(saw_moves && saw_fire, "advance(0) must still flush MOVES and FIRE records");
        }

        // Part B: 0.1 s of simulated time must advance support_jobs and fuses identically at 60, 120, and 240 Hz
        // (slow frames are bounded to `QUEUE_SLICES` a call and carry the rest: `slow_frames_keep_pace_with_bounded_calls`).
        let run_rate = |hz: usize| {
            let mut bodies = Bodies::new();
            bodies.enqueue_support_job([X - 80, ground, Z - 80], [160, 128, 160], None);
            for k in 0..10 {
                bodies.fuses.push(([X + k * 2, ground + 20, Z], 2, 0.01));
            }
            let steps = hz / 10; // exact 0.1 s for 60, 120, 240 Hz
            let dt = 1.0 / hz as f32;
            for _ in 0..steps {
                bodies.advance(dt);
            }
            let prog = bodies.support_jobs.first().map_or(1.0, |j| j.progress());
            (prog, bodies.fuses.len())
        };
        let r60 = run_rate(60);
        let r120 = run_rate(120);
        let r240 = run_rate(240);
        assert!(
            (r120.0 - r60.0).abs() < 1e-4 && (r240.0 - r60.0).abs() < 1e-4,
            "support_job progress must not scale with high refresh rate: 60Hz={} 120Hz={} 240Hz={}",
            r60.0, r120.0, r240.0
        );
        assert_eq!(
            (r120.1, r240.1),
            (r60.1, r60.1),
            "due fuse detonations must not scale with high refresh rate: 60Hz={} 120Hz={} 240Hz={}",
            r60.1, r120.1, r240.1
        );
    }

    /// #334: queued work and water keep the pace of simulated time at 30 frames a second and on a sped-up clock, while
    /// one call still does a bounded amount: `QUEUE_SLICES` slices of queued work and six water ticks at most, with what
    /// is owed beyond that carried to the next call. Held to one slice and three ticks a call, at 30 frames a second
    /// collapses settled at half pace, and water flowed at half pace on calls of a tenth of a second.
    #[test]
    fn slow_frames_keep_pace_with_bounded_calls() {
        let ground = city::ground(X, Z);
        // Due fuses go off one a slice.
        let fuses_after = |dt: f32, calls: usize| {
            let mut bodies = Bodies::new();
            for k in 0..40 {
                bodies.fuses.push(([X + k * 4, ground + 30, Z], 1, 0.0));
            }
            let mut most = 0;
            for _ in 0..calls {
                let before = bodies.fuses.len();
                bodies.advance(dt);
                most = most.max(before - bodies.fuses.len());
            }
            (40 - bodies.fuses.len(), most)
        };
        assert_eq!(fuses_after(0.1, 1), (QUEUE_SLICES as usize, QUEUE_SLICES as usize), "one call of a tenth of a second");
        let (at60, _) = fuses_after(1.0 / 60.0, 30);
        assert_eq!(at60, 30, "half a second at 60 frames a second");
        assert_eq!(fuses_after(1.0 / 30.0, 15), (at60, 2), "half a second at 30 frames a second");
        // Behind after slow calls, `queue_owed` carries what `QUEUE_SLICES` held back and catches up on the next calls.
        let mut slow_fuses = Bodies::new();
        let mut paced_fuses = Bodies::new();
        for k in 0..40 {
            slow_fuses.fuses.push(([X + k * 4, ground + 30, Z], 1, 0.0));
            paced_fuses.fuses.push(([X + k * 4, ground + 30, Z], 1, 0.0));
        }
        for _ in 0..3 {
            slow_fuses.advance(0.1);
        }
        for _ in 0..18 {
            paced_fuses.advance(1.0 / 60.0);
        }
        assert!(40 - slow_fuses.fuses.len() < 40 - paced_fuses.fuses.len(), "three calls of a tenth of a second ran more than six fuse slices");
        for _ in 0..12 {
            slow_fuses.advance(1.0 / 60.0);
            paced_fuses.advance(1.0 / 60.0);
        }
        assert_eq!(slow_fuses.fuses.len(), paced_fuses.fuses.len(), "what three slow calls owed was not made up");

        // `support_jobs` follows world time at 10 Hz (`dt = 0.1` matches 6 calls of `1/60`) while enforcing a per-call
        // ceiling of 6 slices so a larger stall (`dt = 0.2`) remains bounded against 12 calls of `1/60` (#259).
        let progress = |b: &Bodies| b.support_jobs.first().map_or(1.0, |j| j.progress());
        let mut at_10hz = Bodies::new();
        at_10hz.enqueue_support_job([X - 80, ground, Z - 80], [160, 128, 160], None);
        let mut at_60hz = Bodies::new();
        at_60hz.enqueue_support_job([X - 80, ground, Z - 80], [160, 128, 160], None);
        at_10hz.advance(0.1);
        for _ in 0..6 {
            at_60hz.advance(1.0 / 60.0);
        }
        assert!(
            (progress(&at_10hz) - progress(&at_60hz)).abs() < 1e-4,
            "support_jobs at 10 Hz must match 60 Hz world-time pace ({} vs {})",
            progress(&at_10hz),
            progress(&at_60hz)
        );
        let mut stalled = Bodies::new();
        stalled.enqueue_support_job([X - 80, ground, Z - 80], [160, 128, 160], None);
        let mut steady = Bodies::new();
        steady.enqueue_support_job([X - 80, ground, Z - 80], [160, 128, 160], None);
        stalled.advance(0.2);
        for _ in 0..12 {
            steady.advance(1.0 / 60.0);
        }
        assert!(
            progress(&stalled) < progress(&steady),
            "a 0.2 s stall call must be bounded by the 6-slice per-call ceiling ({} vs {})",
            progress(&stalled),
            progress(&steady)
        );

        // Water steps the ticks its time holds, whatever the frame rate or the clock's rate, and six a call at most.
        let water_after = |dt: f32, calls: usize| {
            let mut wb = Bodies::new();
            wb.water.pour_at(&mut wb.ground, X + 20, ground + 2, Z + 20, 12.0, crate::water::FRESH);
            let mut most = 0;
            for _ in 0..calls {
                let before = wb.water.steps;
                wb.advance(dt);
                most = most.max(wb.water.steps - before);
            }
            (wb.water.steps, most)
        };
        let (at60, _) = water_after(1.0 / 60.0, 60);
        assert_eq!(at60, 60, "a second of water at 60 frames a second");
        for (dt, calls, what) in [(1.0 / 30.0, 30, "30 frames a second"), (4.0 / 60.0, 15, "a clock four times as fast"), (0.1, 10, "calls of a tenth of a second")] {
            let (ticks, most) = water_after(dt, calls);
            eprintln!("water at {what}: {ticks} ticks in a second against {at60} at 60 frames a second, at most {most} a call");
            assert!(ticks + 1 >= at60 && ticks <= at60, "a second of water at {what} stepped {ticks} ticks, against {at60}");
            assert!(most <= 6, "a call at {what} stepped {most} water ticks");
        }
    }

    /// Probe (#334): what each call costs after the Cleave through a six-storey building on a phone's budgets, at
    /// `CLEAVE_HZ` calls a second (60 when unset): the worst call in milliseconds and in words told, from the cut until
    /// everything it freed is gathered (two seconds at least, ten at most), and how long that took.
    #[test]
    #[ignore]
    fn probe_cleave_call_cost() {
        let hz: f32 = std::env::var("CLEAVE_HZ").ok().and_then(|v| v.parse().ok()).unwrap_or(60.0);
        let mut bodies = Bodies::new();
        bodies.set_budget(Tier::Phone, 16, 120, 1200);
        let g = city::ground(X, Z);
        cleave_building(&mut bodies, [X, g + 1, Z], [220, 260, 220]);
        let cut_y = (g + 67) as f32;
        let eye = [(X - 100) as f32, cut_y, (Z + 110) as f32];
        let (c, s) = (0.9f32.cos(), 0.9f32.sin());
        bodies.out.clear();
        bodies.cleave_wedge(eye, [0.0, 1.0, 0.0], [c, 0.0, -s], [s, 0.0, c], 1.8, 450.0, [0.0; 3]);
        let dt = 1.0 / hz;
        // The worst call (hang_tick and advance together, ms), its share in `hang_tick`, and the words it told.
        let (mut worst, mut worst_hang, mut worst_words, mut gathered) = (0f32, 0f32, 0usize, None);
        let mut f = 0;
        while f < (10.0 * hz) as usize && (f < (2.0 * hz) as usize || gathered.is_none()) {
            bodies.out.clear();
            let t = std::time::Instant::now();
            bodies.hang_tick(dt);
            let hang = t.elapsed().as_secs_f32() * 1e3;
            bodies.advance(dt);
            let ms = t.elapsed().as_secs_f32() * 1e3;
            if ms > worst {
                (worst, worst_hang) = (ms, hang);
            }
            worst_words = worst_words.max(bodies.out.len());
            f += 1;
            if gathered.is_none() && bodies.cleave_waiting() == 0 {
                gathered = Some(f);
            }
        }
        eprintln!("CLEAVE {hz} Hz phone: worst call {worst:.1} ms ({worst_hang:.1} in hang_tick), {worst_words} words; gathered after {:?} calls = {:?} s", gathered, gathered.map(|f| f as f32 / hz));
    }

    /// Flag 2 (#334): gathering a Cleave's freed pieces belongs on the wall clock (`hang_tick(real_dt)`),
    /// not simulated time, so slow motion (0.3 -> 0.16) or stopped world time never stalls the Cleave beat.
    #[test]
    fn cleave_gather_runs_on_wall_clock_under_slow_motion() {
        let setup = || {
            let mut bodies = Bodies::with_unshifted_origin();
            bodies.set_budget(Tier::Tablet, 36, 240, 12_000);
            let g = city::ground(X, Z);
            cleave_building(&mut bodies, [X, g + 1, Z], [220, 260, 220]);
            let cut_y = (g + 67) as f32;
            let eye = [(X - 100) as f32, cut_y, (Z + 110) as f32];
            let (c, s) = (0.9f32.cos(), 0.9f32.sin());
            bodies.out.clear();
            bodies.cleave_wedge(eye, [0.0, 1.0, 0.0], [c, 0.0, -s], [s, 0.0, c], 1.8, 450.0, [0.0; 3]);
            bodies
        };

        // Part A: real cleave.ts rate schedule (0.3 for 0.30 s, then 0.16 until 0.80 s, ramping to 1.0 over 0.45 s).
        let mut bodies = setup();
        let dt = 1.0f32 / 60.0;
        let mut since = 0.0f32;
        let mut frames_sched = 0usize;
        while bodies.cleave_waiting() > 0 && frames_sched < 300 {
            let rate = if since < 9.0 / 30.0 {
                0.3
            } else if since < 0.8 + 0.45 {
                let u = ((since - 0.8).max(0.0)) / 0.45;
                0.16 + 0.84 * u * u
            } else {
                1.0
            };
            bodies.out.clear();
            bodies.advance(dt * rate);
            bodies.hang_tick(dt);
            since += dt;
            frames_sched += 1;
        }
        let sec_sched = frames_sched as f32 / 60.0;
        assert!(
            bodies.cleave_waiting() == 0 && sec_sched <= 1.05,
            "Cleave gather under real slow-mo schedule took {sec_sched:.2} s ({frames_sched} frames; expected <= 1.05 s)"
        );

        // Part B: constant 0.16 slow motion must gather in the same wall-clock frames (~50, not 313).
        let mut bodies = setup();
        let mut frames_016 = 0usize;
        while bodies.cleave_waiting() > 0 && frames_016 < 300 {
            bodies.out.clear();
            bodies.advance(dt * 0.16);
            bodies.hang_tick(dt);
            frames_016 += 1;
        }
        assert!(
            bodies.cleave_waiting() == 0 && frames_016 <= 65,
            "Cleave gather at constant 0.16 took {frames_016} frames (expected <= 65)"
        );

        // Part C: stopped world time (`advance(0.0)`) must still gather via `hang_tick(1/60)`.
        let mut bodies = setup();
        let mut frames_zero = 0usize;
        while bodies.cleave_waiting() > 0 && frames_zero < 120 {
            bodies.out.clear();
            bodies.hang_tick(dt);
            bodies.advance(0.0);
            frames_zero += 1;
        }
        assert!(
            bodies.cleave_waiting() == 0 && frames_zero <= 65,
            "Cleave gather with world time stopped took {frames_zero} frames (waiting={})",
            bodies.cleave_waiting()
        );
    }

    /// #334: a body is made of the commonest material among its cells, by one rule (`made_of`) whether it was born
    /// whole or is what a carve left. A 1,000-cell chunk of 34% wood, 30% brick, 20% roofing and 16% plaster was born
    /// brick (a masonry vote in `Body::new`) and turned wood when a carve took three cells out of it. A wood slab still
    /// holds together where it stops, on a floor: stopped in the air with nothing under it, as this had it until
    /// #420, it comes down like anything else (`a_big_piece_stopped_with_nothing_under_it_comes_down_whatever_it_is_made_of`).
    #[test]
    fn a_body_is_made_of_the_same_stuff_born_and_carved() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        let slab_size = [40, 20, 22];
        let slab = Body::new(1, block(slab_size, kind(WOOD, OWN)), slab_size, [X, ground + 60, Z]).seat(bodies.origin);
        assert_eq!(slab.stuff, WOOD);
        let floor: Vec<Run> = (Z..Z + 22).map(|z| Run { x0: X, x1: X + 40, y: ground + 59, z, kind: kind(CONCRETE, OWN) }).collect();
        bodies.ground.push(Edit::Runs(floor), false, None);
        bodies.next = 2;
        bodies.rest(slab);
        assert!(bodies.list.is_empty(), "a wood slab came apart into {} bodies where it stopped", bodies.list.len());

        let size = [10, 10, 10];
        let cells: Vec<Kind> = (0..1000)
            .map(|i| if i < 340 { kind(WOOD, OWN) } else if i < 640 { kind(BRICK, OWN) } else if i < 840 { kind(ROOFING, OWN) } else { kind(PLASTER, OWN) })
            .collect();
        let mut chunk = Body::new(1, cells, size, [X, ground + 60, Z]);
        assert_eq!(chunk.stuff, WOOD, "born of 34% wood, 30% brick, 20% roofing and 16% plaster");
        // A few cells off one top corner (plaster), well short of changing which material is commonest.
        let corner = add(sub(chunk.pos, chunk.com), [10.0, 10.0, 10.0]);
        let mut next = 2;
        let report = carve::carve_sphere(&mut chunk, corner, 1.7, &mut next);
        assert!(report.removed > 0 && report.removed < 10 && !report.destroyed, "the carve took {} cells", report.removed);
        assert_eq!(chunk.stuff, WOOD, "a carve that took {} cells changed what the body is made of", report.removed);
    }

    /// Flag 5 (#334): published ragdoll `POSE` motion at 144 Hz must interpolate smoothly across the 240 Hz
    /// substep accumulator without 2:1 frame-to-frame judder.
    #[test]
    fn ragdoll_144hz_pose_is_smooth_without_two_to_one_judder() {
        let ground = city::ground(X, Z);
        let feet = [X as f32 + 0.5, (ground + 80) as f32, Z as f32 + 0.5];
        let mut bodies = Bodies::new();
        let rid = bodies.ragdoll_spawn(feet, 0.0);
        bodies.ragdoll_hit(rid, crate::ragdoll::BoneId::Chest.index() as u32, [450.0, 120.0, 0.0], 0.0);
        let read_pelvis = |out: &[u32]| -> Option<V> {
            let mut i = 0;
            while i + 2 <= out.len() {
                let (tag, n) = (out[i], out[i + 1] as usize);
                if tag == POSE && n >= 18 && out[i + 2] == rid {
                    return Some([f32::from_bits(out[i + 3]), f32::from_bits(out[i + 4]), f32::from_bits(out[i + 5])]);
                }
                i += 2 + n;
            }
            None
        };
        let mut prev = bodies.origin.told(bodies.ragdolls[0].ragdoll.bones[0].pos);
        let mut deltas = Vec::new();
        for _ in 0..24 {
            bodies.out.clear();
            bodies.advance(1.0 / 144.0);
            let p = read_pelvis(&bodies.out).expect("POSE record emitted");
            deltas.push(dot(sub(p, prev), sub(p, prev)).sqrt());
            prev = p;
        }
        // Skip frame 0 (initial impulse settling); adjacent airborne frames must not jump by 2:1.
        let mut worst_ratio = 1.0f32;
        for w in deltas[1..18].windows(2) {
            let hi = w[0].max(w[1]);
            let lo = w[0].min(w[1]).max(1e-6);
            worst_ratio = worst_ratio.max(hi / lo);
        }
        assert!(
            worst_ratio < 1.25,
            "144 Hz ragdoll POSE judders with {worst_ratio:.2}x adjacent-frame step ratio: deltas={:?}",
            &deltas[..18]
        );
    }

    /// Flag 6 (#334): rest budget must persist across calls when solver steps and 60 Hz queue ticks fall on
    /// different frames (e.g. 120/165 Hz in 0.05x slow motion), and sleeping bodies must not desync `owed`/`queue_owed`.
    #[test]
    fn dropped_block_rests_in_slow_motion_at_high_hz_and_sleeper_keeps_clocks_synced() {
        let ground = city::ground(X, Z);
        // Part A: sleeping body present must not desync owed and queue_owed.
        {
            let mut bodies = Bodies::new();
            let mut sleeper = Body::new(1, block([4, 4, 4], kind(WOOD, OWN)), [4, 4, 4], [X + 40, ground + 1, Z]).seat(bodies.origin);
            sleeper.persist_sleep = true;
            sleeper.asleep = true;
            bodies.list.push(sleeper);
            bodies.next = 2;
            bodies.advance(0.01);
            assert_eq!(bodies.owed, 0.0);
            assert_eq!(bodies.queue_owed, 0.0, "sleeping body must not leave stale queue_owed ({})", bodies.queue_owed);
        }

        // Part B: dropped non-persistent brick block at 120 Hz and 165 Hz in 0.05x slow motion must rest within 12 s.
        for hz in [120usize, 165] {
            let mut bodies = Bodies::new();
            // Include a sleeping body to mirror a street with a parked car.
            let mut sleeper = Body::new(1, block([4, 4, 4], kind(WOOD, OWN)), [4, 4, 4], [X + 60, ground + 1, Z]).seat(bodies.origin);
            sleeper.persist_sleep = true;
            sleeper.asleep = true;
            bodies.list.push(sleeper);
            // Offset phase slightly via one idle tick if desynced, then drop block 2 cells above street.
            let dropped = Body::new(2, block([4, 4, 4], kind(BRICK, OWN)), [4, 4, 4], [X, ground + 3, Z]).seat(bodies.origin);
            bodies.list.push(dropped);
            bodies.next = 3;
            let dt = (1.0 / hz as f32) * 0.05;
            let max_frames = (12.0 / dt).ceil() as usize;
            let mut rested = false;
            for _ in 0..max_frames {
                bodies.out.clear();
                bodies.advance(dt);
                if !bodies.list.iter().any(|b| b.id == 2) {
                    rested = true;
                    break;
                }
            }
            assert!(rested, "dropped block at {hz} Hz in 0.05x slow motion never rested within 12 s of sim time");
        }
    }

    /// Flag 9 (#334): ragdoll clock clears debt when all ragdolls sleep, moves immediately on a first slow-mo
    /// frame (`dt < 1/240`), and resolves inter-ragdoll collisions on every substep (no `% 4` delay).
    #[test]
    fn ragdoll_clock_clears_asleep_debt_moves_first_slowmo_frame_and_collides_every_substep() {
        use crate::ragdoll::BoneId;
        let ground = city::ground(X, Z);
        let feet = [X as f32 + 0.5, (ground + 1) as f32, Z as f32 + 0.5];

        // 1. All-asleep ragdoll must clear ragdoll_owed (no stale debt carried into a later strike).
        {
            let mut bodies = Bodies::new();
            let rid = bodies.ragdoll_spawn(feet, 0.0);
            bodies.ragdolls[0].asleep = true;
            bodies.ragdoll_owed = 0.003;
            bodies.advance(0.002);
            assert_eq!(bodies.ragdoll_owed, 0.0, "all-asleep ragdoll retained stale ragdoll_owed={}", bodies.ragdoll_owed);
            assert!(bodies.ragdoll_hit(rid, BoneId::Chest.index() as u32, [50.0, 0.0, 0.0], 0.0));
        }

        // 2. First frame in 0.05x slow-motion at 60 Hz (`dt = 1/1200 < 1/240`) must move immediately (no 67 ms freeze).
        {
            let mut bodies = Bodies::new();
            let rid = bodies.ragdoll_spawn([feet[0], feet[1] + 40.0, feet[2]], 0.0);
            bodies.ragdoll_hit(rid, BoneId::Chest.index() as u32, [600.0, 0.0, 0.0], 0.0);
            let p0 = bodies.origin.told(bodies.ragdolls[0].ragdoll.bones[0].pos);
            bodies.out.clear();
            bodies.advance((1.0 / 60.0) * 0.05);
            let mut p1 = None;
            let mut i = 0;
            while i + 2 <= bodies.out.len() {
                if bodies.out[i] == POSE && bodies.out[i + 1] >= 18 && bodies.out[i + 2] == rid {
                    p1 = Some([f32::from_bits(bodies.out[i + 3]), f32::from_bits(bodies.out[i + 4]), f32::from_bits(bodies.out[i + 5])]);
                    break;
                }
                i += 2 + bodies.out[i + 1] as usize;
            }
            let p1 = p1.expect("POSE emitted on frame 1");
            let disp = dot(sub(p1, p0), sub(p1, p0)).sqrt();
            assert!(disp > 1e-3, "first 0.05x slow-mo frame froze ragdoll (disp={disp})");
        }

        // 3. An awake ragdoll overlapping a sleeping ragdoll must collide and wake it on substep 1 (no `% 4` lag).
        {
            let mut bodies = Bodies::new();
            let a = bodies.ragdoll_spawn([feet[0], feet[1] + 20.0, feet[2]], 0.0);
            let _b = bodies.ragdoll_spawn([feet[0] + 0.5, feet[1] + 20.0, feet[2]], 0.0);
            bodies.ragdolls[1].asleep = true;
            bodies.ragdoll_hit(a, BoneId::Chest.index() as u32, [50.0, 0.0, 0.0], 0.0);
            bodies.advance(crate::ragdoll::RAGDOLL_STEP);
            assert!(
                !bodies.ragdolls[1].asleep,
                "overlapping ragdoll must collide and wake on substep 1 instead of publishing 3 uncollided substeps"
            );
        }
    }

    /// Flag 10 (#334): carry-over in accumulators must never allow `STEPS + 1` rigid steps (4 vs 3)
    /// or `25` ragdoll substeps (25 vs 24) in a single call.
    #[test]
    fn carry_over_never_exceeds_max_steps_per_call() {
        let ground = city::ground(X, Z);
        // 1. Rigid bodies with > MANY awake: carry-over + large dt must take at most STEPS (3), never 4.
        let mut bodies = Bodies::new();
        for i in 0..(MANY + 2) {
            let b = Body::new(
                (i + 1) as u32,
                block([2, 2, 2], kind(WOOD, OWN)),
                [2, 2, 2],
                [X + (i as i32) * 4, ground + 200, Z],
            ).seat(bodies.origin);
            bodies.list.push(b);
        }
        bodies.advance(f32::from_bits(STEP.to_bits() - 1)); // 1 ULP below STEP: `owed + cap` rounds up to `4 * STEP` under `min(cap + STEP)`
        bodies.advance(0.10);
        assert!(
            bodies.steps <= STEPS as u32,
            "rigid body carry-over ran {} steps (must not exceed STEPS={})",
            bodies.steps, STEPS as u32
        );

        // 2. Ragdolls: carry-over + large dt must run at most 24 substeps (0.1 s), never 25.
        let mut rb = Bodies::new();
        let rid = rb.ragdoll_spawn([X as f32, (ground + 20) as f32, Z as f32], 0.0);
        rb.ragdoll_hit(rid, crate::ragdoll::BoneId::Chest.index() as u32, [50.0, 0.0, 0.0], 0.0);
        rb.advance(f32::from_bits(crate::ragdoll::RAGDOLL_STEP.to_bits() - 1)); // 1 ULP below H: `owed + 24*H` rounds up to `25 * H`
        let t_before = rb.ragdolls[0].since_struck;
        rb.advance(0.20);
        let advanced = rb.ragdolls[0].since_struck - t_before;
        assert!(
            advanced <= STEP * FEW_STEPS + 1e-5,
            "ragdoll carry-over advanced {advanced:.6} s (> 24 substeps = {:.6} s)",
            STEP * FEW_STEPS
        );

        // 3. Standalone Ragdoll::step: carry-over + large dt must run at most 8 substeps (1/30 s), never 9.
        let mut solo = crate::ragdoll::Ragdoll::standing([0.0, 100.0, 0.0], 0.0);
        let mut calls = 0usize;
        solo.step(f32::from_bits(crate::ragdoll::RAGDOLL_STEP.to_bits() - 1), |_| false);
        let vy_before = solo.bones[0].vel[1];
        solo.step(0.20, |_| { calls += 1; false });
        // Each substep adds `-G * RAGDOLL_STEP` to free-falling pelvis vy; 8 substeps vs 9 differs by `G * H` (~0.409 cells/s).
        let dv_y = (vy_before - solo.bones[0].vel[1]).abs();
        let max_dv_8 = 98.1 * crate::ragdoll::RAGDOLL_STEP * 8.0 + 0.05;
        assert!(
            dv_y <= max_dv_8,
            "standalone Ragdoll::step ran >8 substeps on carry-over (dv_y={dv_y:.3}, 8-step bound={max_dv_8:.3}, solid calls={calls})"
        );
    }

    /// #259: A blast's release box on fresh city sectors must be time-sliced across `advance()` calls so
    /// no single call stalls doing `Ground::region` + `support::release` at once, while still releasing
    /// the exact same pieces within ~0.2 s of world time. Fails on main (where `release_box_below` ran
    /// synchronously in one call and left `support_jobs` empty).
    #[test]
    fn blast_release_slices_fresh_sectors_without_stall_and_finishes_within_200ms() {
        use crate::city::{BLOCK_X, BLOCK_Z, Block, block as what};
        let (bx, bz) = (-12..12)
            .flat_map(|bz| (-12..12).map(move |bx| (bx, bz)))
            .find(|&(bx, bz)| what(bx, bz) == Block::Homes && city::ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80)
            .unwrap();
        let (x, z) = (bx * BLOCK_X + 140 + 76 * 4 + 38, bz * BLOCK_Z + 150);
        let y = city::ground(x, z) + 14;
        let at = [x, y, z];
        let low = [at[0] - SETTLE[0] as i32 / 2, at[1] - 48, at[2] - SETTLE[2] as i32 / 2];

        let seed_blasts = |bodies: &mut Bodies| {
            for i in 0..5 {
                for j in 0..3 {
                    bodies.ground.push(
                        Edit::Ball { centre: [x - 40 + i * 20, y, z + j * 30], radius: 16, kind: 0 },
                        false,
                        None,
                    );
                }
            }
        };

        // 1. Synchronous baseline on completely fresh sectors (split between Ground::region, support::release, and take).
        let mut sync_bodies = Bodies::new();
        seed_blasts(&mut sync_bodies);
        let t0 = std::time::Instant::now();
        let mut region = sync_bodies.ground.region(low, SETTLE);
        let gather_ms = t0.elapsed().as_secs_f64() * 1e3;
        let t1 = std::time::Instant::now();
        let (pieces, dust) = support::release(&mut region, Some((at, 16)));
        let solve_ms = t1.elapsed().as_secs_f64() * 1e3;
        let sync_pieces = pieces.len();
        let sync_cells: usize = pieces.iter().map(|p| p.cells).sum();
        let t2 = std::time::Instant::now();
        sync_bodies.take(pieces, dust, Some((at, 16)), usize::MAX);
        let take_ms = t2.elapsed().as_secs_f64() * 1e3;
        let sync_release_ms = gather_ms + solve_ms;
        let sync_call_ms = sync_release_ms + take_ms;
        assert!(sync_pieces > 0 && sync_cells > 1000, "test house must actually detach pieces ({sync_pieces} pieces, {sync_cells} cells)");
        // Advance one tick so `sync_bodies` runs the same post-`take()` physics step as the final slice of `sliced`.
        sync_bodies.out.clear();
        sync_bodies.advance(1.0 / 60.0);
        let sync_after_step_bodies = sync_bodies.list.len();
        let sync_after_step_cells: usize = sync_bodies.list.iter().map(|b| b.count).sum();

        // 2. Time-sliced `release_box_below` on completely fresh sectors.
        let mut sliced = Bodies::new();
        seed_blasts(&mut sliced);
        let te = std::time::Instant::now();
        sliced.release_box_below(at, 16, SETTLE, 48, usize::MAX);
        let enqueue_ms = te.elapsed().as_secs_f64() * 1e3;
        assert_eq!(
            sliced.support_jobs.len(),
            1,
            "release_box_below must enqueue a deferred SupportJob instead of stalling synchronously"
        );
        let mut slices = 0usize;
        let mut gather_slices = 0usize;
        let mut solve_slices = 0usize;
        let mut max_work_slice_ms = enqueue_ms;
        let mut max_slice_ms = enqueue_ms;
        let mut total_slice_ms = enqueue_ms;
        // Stop once Job 1 has detached its pieces (a falling piece may enqueue a secondary crush job on that final tick).
        while sliced.list.is_empty() && !sliced.support_jobs.is_empty() && slices < 60 {
            let was_gather = sliced.support_jobs[0].progress() < 0.20;
            sliced.out.clear();
            let ts = std::time::Instant::now();
            sliced.advance(1.0 / 60.0);
            let ms = ts.elapsed().as_secs_f64() * 1e3;
            if was_gather { gather_slices += 1 } else { solve_slices += 1 }
            if sliced.list.is_empty() {
                max_work_slice_ms = max_work_slice_ms.max(ms);
            }
            max_slice_ms = max_slice_ms.max(ms);
            total_slice_ms += ms;
            slices += 1;
        }
        let sliced_cells: usize = sliced.list.iter().map(|b| b.count).sum();
        eprintln!(
            "[#259 fresh 160x224x160] sync: gather={gather_ms:.2}ms solve={solve_ms:.2}ms take={take_ms:.2}ms (release={sync_release_ms:.2}ms, call={sync_call_ms:.2}ms, {sync_pieces} pcs, {sync_cells} cells) | \
             sliced: enqueue={enqueue_ms:.3}ms, {slices} slices ({gather_slices} gather + {solve_slices} solve), max_work_slice={max_work_slice_ms:.2}ms, max_slice={max_slice_ms:.2}ms, total={total_slice_ms:.2}ms, bodies={} ({sliced_cells} cells)",
            sliced.list.len()
        );
        assert!(!sliced.list.is_empty(), "time-sliced release must detach pieces");
        assert!(slices > 1, "fresh-sector release must span multiple slices (got {slices})");
        assert!(slices <= 12, "pieces must detach within 0.2 s of world time (took {slices} slices = {:.3} s)", slices as f32 / 60.0);
        assert_eq!(sliced.list.len(), sync_after_step_bodies, "time-sliced release must match sync body count");
        assert_eq!(sliced_cells, sync_after_step_cells, "time-sliced release must match sync cell count");
        #[cfg(not(debug_assertions))]
        assert!(
            max_slice_ms < sync_call_ms * 0.5,
            "worst single-call release time ({max_slice_ms:.2} ms) must drop well below synchronous release ({sync_call_ms:.2} ms)"
        );

        // 3. End-to-end `Bodies::blast` on fresh sectors also defers release into `support_jobs` and finishes within 0.2 s.
        let mut live = Bodies::new();
        let _ = live.blast(at, 32, None, false);
        assert!(
            !live.support_jobs.is_empty(),
            "Bodies::blast must defer its release box into support_jobs"
        );
        let mut blast_slices = 0usize;
        let mut max_blast_adv_ms = 0.0f64;
        while !live.support_jobs.is_empty() && blast_slices < 60 {
            live.out.clear();
            let ts = std::time::Instant::now();
            live.advance(1.0 / 60.0);
            max_blast_adv_ms = max_blast_adv_ms.max(ts.elapsed().as_secs_f64() * 1e3);
            blast_slices += 1;
        }
        eprintln!(
            "[#259 live blast r=32] {blast_slices} slices ({:.3} s), max_advance={max_blast_adv_ms:.2}ms, bodies={}",
            blast_slices as f32 / 60.0,
            live.list.len()
        );
        assert!(live.support_jobs.is_empty() && blast_slices <= 12, "live blast release must finish within 0.2 s (took {blast_slices} slices)");
    }

    /// #259 / #332: A second blast (or clearing edit) hitting cells already snapshotted by an in-flight
    /// `SupportJob` must neither duplicate destroyed cells into phantom bodies nor lose surviving cells,
    /// and `SupportJob`'s `shove` impulse must be forwarded to `take()`. Fails on main (which passed stale
    /// cells to `take()` without revalidating against `ground.solid` and dropped `job.shove`).
    #[test]
    fn overlapping_blast_before_first_release_finishes_makes_no_phantom_bodies() {
        let ground = city::ground(X, Z);
        let y0 = ground + 120;

        // Part A: Exact cell conservation + split revalidation + shove forwarding when a mid-flight job's
        // already-snapshotted slab is carved in half before the job finishes.
        {
            let mut bodies = Bodies::new();
            let mut runs = Vec::new();
            for y in y0..y0 + 12 {
                for z in Z - 3..Z + 3 {
                    runs.push(Run { x0: X - 12, x1: X + 12, y, z, kind: kind(BRICK, OWN) });
                }
            }
            let initial_cells = 24 * 12 * 6; // 1728 cells
            bodies.ground.push(Edit::Runs(runs), false, None);

            // Blast centre offset to -X so shove imparts +X horizontal velocity to detached bodies.
            let shove_at = [X - 40, y0 + 6, Z];
            bodies.enqueue_support_job([X - 80, y0 - 32, Z - 80], [160, 128, 160], Some((shove_at, 24)));
            assert_eq!(bodies.support_jobs.len(), 1);

            // Advance until Gather has snapshotted the full 1728-cell slab, while the job is still in-flight.
            let mut guard = 0;
            while !bodies.support_jobs.is_empty() && bodies.support_jobs[0].progress() < 0.20 && guard < 40 {
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                guard += 1;
            }
            assert!(
                !bodies.support_jobs.is_empty() && bodies.support_jobs[0].progress() >= 0.20,
                "job must be mid-solve after Gather with the slab snapshotted"
            );

            // Carve a 6-cell-wide gap (432 cells) right through the middle of the snapshotted slab.
            let mut carve = Vec::new();
            for y in y0..y0 + 12 {
                for z in Z - 3..Z + 3 {
                    carve.push(Run { x0: X - 3, x1: X + 3, y, z, kind: 0 });
                }
            }
            let carved_cells = 6 * 12 * 6; // 432 cells
            bodies.ground.push(Edit::Runs(carve), false, None);

            // Finish the in-flight job.
            let mut finish_ticks = 0;
            while !bodies.support_jobs.is_empty() && finish_ticks < 60 {
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                finish_ticks += 1;
            }
            assert!(bodies.support_jobs.is_empty(), "job must finish cleanly");

            let remaining_ground = (y0..y0 + 12)
                .flat_map(|y| (Z - 3..Z + 3).flat_map(move |z| (X - 12..X + 12).map(move |x| (x, y, z))))
                .filter(|&(x, y, z)| bodies.ground.solid(x, y, z))
                .count();
            let spawned_cells: usize = bodies.list.iter().map(|b| b.count).sum();
            assert_eq!(remaining_ground, 0, "no surviving unsupported slab cells may be left in Ground");
            assert_eq!(
                spawned_cells,
                initial_cells - carved_cells,
                "cell count must be conserved with zero phantom cells (got {spawned_cells}, expected {})",
                initial_cells - carved_cells
            );
            assert_eq!(bodies.list.len(), 2, "mid-flight cut must split the surviving slab into two bodies");
            assert!(
                bodies.list.iter().all(|b| b.vel[0] > 1.0),
                "SupportJob shove must be forwarded to take() (velocities: {:?})",
                bodies.list.iter().map(|b| b.vel).collect::<Vec<_>>()
            );
        }

        // Part B: Two back-to-back overlapping `Bodies::blast()` calls on an anchored brick wall while Job 1
        // has already snapshotted the wall: every cell spawned by Job 1/Job 2 must actually exist in live
        // `Ground` after Blast 2 (zero phantom cells from cells Blast 2 cleared), zero cells may be claimed
        // twice across jobs, and no upper-wall cells may remain floating.
        {
            let mut bodies = Bodies::new();
            let base_y = ground + 1;
            let mut runs = Vec::new();
            // Ground-anchored concrete plinth (`base_y..base_y + 4`), narrow brick leg (`base_y + 4..base_y + 12`),
            // and 28x18x4 brick upper wall (`base_y + 12..base_y + 30`).
            for y in base_y..base_y + 4 {
                for z in Z - 10..Z + 10 {
                    runs.push(Run { x0: X - 18, x1: X + 18, y, z, kind: kind(CONCRETE, OWN) });
                }
            }
            for y in base_y + 4..base_y + 12 {
                for z in Z - 2..Z + 2 {
                    runs.push(Run { x0: X - 2, x1: X + 2, y, z, kind: kind(BRICK, OWN) });
                }
            }
            for y in base_y + 12..base_y + 30 {
                for z in Z - 2..Z + 2 {
                    runs.push(Run { x0: X - 14, x1: X + 14, y, z, kind: kind(BRICK, OWN) });
                }
            }
            bodies.ground.push(Edit::Runs(runs), false, None);

            // Blast 1 severs the narrow leg, enqueueing Job 1.
            bodies.blast([X, base_y + 8, Z], 6, None, false);
            assert!(!bodies.support_jobs.is_empty(), "Blast 1 must enqueue a time-sliced SupportJob");

            // Advance until Job 1 has completed Gather (snapshotting the whole unblasted upper wall) and is mid-solve.
            let mut guard = 0;
            while !bodies.support_jobs.is_empty() && bodies.support_jobs[0].progress() < 0.20 && guard < 30 {
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                guard += 1;
            }
            assert!(
                !bodies.support_jobs.is_empty() && bodies.support_jobs[0].progress() >= 0.20,
                "Job 1 must be mid-solve when Blast 2 hits the upper wall"
            );

            // Blast 2 blows out the middle of the upper wall that Job 1 already snapshotted.
            bodies.blast([X, base_y + 21, Z], 8, None, false);

            // Record every upper-wall cell that is genuinely solid in live `Ground` right after Blast 2.
            let mut solid_after_blast2: std::collections::HashSet<[i32; 3]> = std::collections::HashSet::new();
            for y in base_y + 12..base_y + 30 {
                for z in Z - 2..Z + 2 {
                    for x in X - 14..X + 14 {
                        if bodies.ground.solid(x, y, z) {
                            solid_after_blast2.insert([x, y, z]);
                        }
                    }
                }
            }
            let total_upper = 28 * 18 * 4;
            assert!(
                solid_after_blast2.len() < total_upper - 200,
                "Blast 2 must clear a substantial hole in the upper wall (remaining {} of {total_upper})",
                solid_after_blast2.len()
            );

            // Track only bodies newly spawned by Job 1 / Job 2 during drain.
            let mut seen_ids: std::collections::HashSet<u32> = bodies.list.iter().map(|b| b.id).collect();
            let mut claimed: std::collections::HashSet<[i32; 3]> = std::collections::HashSet::new();
            let mut phantom_cells = 0usize;
            let mut duplicate_claims = 0usize;

            let mut ticks = 0;
            while !bodies.support_jobs.is_empty() && ticks < 60 {
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                for b in &bodies.list {
                    if !seen_ids.insert(b.id) {
                        continue;
                    }
                    let [nx, ny, nz] = b.size;
                    for ly in 0..ny {
                        for lz in 0..nz {
                            for lx in 0..nx {
                                if b.cells[lx + nx * (lz + nz * ly)] != 0 {
                                    let wc = [b.born[0] + lx as i32, b.born[1] + ly as i32, b.born[2] + lz as i32];
                                    if wc[0] >= X - 14 && wc[0] < X + 14
                                        && wc[1] >= base_y + 12 && wc[1] < base_y + 30
                                        && wc[2] >= Z - 2 && wc[2] < Z + 2
                                    {
                                        if !solid_after_blast2.contains(&wc) {
                                            phantom_cells += 1;
                                        }
                                        if !claimed.insert(wc) {
                                            duplicate_claims += 1;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                ticks += 1;
            }
            assert!(bodies.support_jobs.is_empty(), "all queued support jobs must finish");
            assert_eq!(phantom_cells, 0, "Job 1 must not spawn cells already destroyed by Blast 2 as phantom bodies");
            assert_eq!(duplicate_claims, 0, "overlapping blasts must never duplicate cells across support jobs");

            let remaining_upper: Vec<[i32; 3]> = (base_y + 12..base_y + 30)
                .flat_map(|y| (Z - 2..Z + 2).flat_map(move |z| (X - 14..X + 14).map(move |x| [x, y, z])))
                .filter(|c| bodies.ground.solid(c[0], c[1], c[2]))
                .collect();
            // Count unsupported cells directly (not `bodies.release(..., 0)`, whose `quiet` mode turns `< SMALL`
            // pieces into heaps and returns 0 bodies even when floating remnants exist).
            let check_low = [X - 24, base_y - 4, Z - 24];
            let check_size = [48usize, 48, 48];
            let check_region = bodies.ground.region(check_low, check_size);
            let mut check_loose = support::loose(&check_region);
            support::topple(&check_region, &mut check_loose);
            let mut floating_cells = 0usize;
            for y in base_y..base_y + 32 {
                for z in Z - 10..Z + 10 {
                    for x in X - 18..X + 18 {
                        let idx = check_region.at(
                            (x - check_low[0]) as usize,
                            (y - check_low[1]) as usize,
                            (z - check_low[2]) as usize,
                        );
                        if check_loose[idx] {
                            floating_cells += 1;
                        }
                    }
                }
            }
            assert_eq!(
                floating_cells, 0,
                "no unsupported cells (including < SMALL remnants) may remain floating in Ground after both blasts finish"
            );
            // Any upper cell still in Ground must be grounded rubble heaped by Blast 2, never floating;
            // and every cell in `solid_after_blast2` is accounted for as either claimed by a body, grounded, or dust (<= 3 cells per crumb).
            assert!(
                remaining_upper.iter().all(|c| solid_after_blast2.contains(c)),
                "remaining cells must come from solid_after_blast2"
            );
            assert!(
                claimed.len() + remaining_upper.len() <= solid_after_blast2.len()
                    && claimed.len() + remaining_upper.len() + 32 >= solid_after_blast2.len(),
                "surviving upper-wall cells must be conserved without loss or duplication (claimed={}, grounded={}, dust={}, solid_after_blast2={})",
                claimed.len(),
                remaining_upper.len(),
                solid_after_blast2.len().saturating_sub(claimed.len() + remaining_upper.len()),
                solid_after_blast2.len()
            );
        }
    }

    /// #529 review item 1: A loose cell whose kind changes mid-job (e.g. fire charring wood -> char,
    /// or a build overwrite) must still detach with its current live kind instead of being dropped by
    /// revalidation and left floating in `Ground`. Fails on 7411f340.
    #[test]
    fn kind_change_on_loose_cell_mid_job_detaches_with_live_kind_and_leaves_nothing_floating() {
        let ground = city::ground(X, Z);
        let y0 = ground + 120;
        let changed_at = [X, y0 + 6, Z];
        let concrete = kind(CONCRETE, OWN);
        let brick = kind(BRICK, OWN);

        let mut b = Bodies::new();
        let mut runs = Vec::new();
        for y in y0..y0 + 12 {
            for z in Z - 3..Z + 3 {
                runs.push(Run { x0: X - 12, x1: X + 12, y, z, kind: brick });
            }
        }
        b.ground.push(Edit::Runs(runs.clone()), false, None);
        b.enqueue_support_job([X - 80, y0 - 32, Z - 80], [160, 128, 160], Some(([X - 40, y0 + 6, Z], 24)));
        let mut g = 0;
        while !b.support_jobs.is_empty() && b.support_jobs[0].progress() < 0.20 && g < 40 {
            b.out.clear();
            b.advance(1.0 / 60.0);
            g += 1;
        }
        assert!(!b.support_jobs.is_empty(), "job must still be in flight after Gather");
        // Overwrite one cell inside the already-snapshotted loose slab (same edit shape as fire char).
        b.ground.push(
            Edit::Runs(vec![Run { x0: changed_at[0], x1: changed_at[0] + 1, y: changed_at[1], z: changed_at[2], kind: concrete }]),
            false,
            None,
        );
        let mut ticks = 0;
        while !b.support_jobs.is_empty() && ticks < 60 {
            b.out.clear();
            b.advance(1.0 / 60.0);
            ticks += 1;
        }
        assert!(b.support_jobs.is_empty(), "job must finish");

        let left = (y0..y0 + 12)
            .flat_map(|y| (Z - 3..Z + 3).flat_map(move |z| (X - 12..X + 12).map(move |x| (x, y, z))))
            .filter(|&(x, y, z)| b.ground.solid(x, y, z))
            .count();
        let sliced_cells: usize = b.list.iter().map(|body| body.count).sum();

        // Sync reference on the same world.
        let mut s = Bodies::new();
        s.ground.push(Edit::Runs(runs), false, None);
        s.ground.push(
            Edit::Runs(vec![Run { x0: changed_at[0], x1: changed_at[0] + 1, y: changed_at[1], z: changed_at[2], kind: concrete }]),
            false,
            None,
        );
        s.release_box_below_sync([X - 40, y0 + 6, Z], 24, [160, 128, 160], 38, usize::MAX);
        let sync_cells: usize = s.list.iter().map(|body| body.count).sum();

        assert_eq!(left, 0, "a loose cell whose kind changed mid-job must not be left floating in Ground");
        assert_eq!(b.list.len(), s.list.len(), "sliced body count must match sync");
        assert_eq!(sliced_cells, sync_cells, "sliced cell count must match sync ({sliced_cells} vs {sync_cells})");
        let body = &b.list[0];
        let local = [
            (changed_at[0] - body.born[0]) as usize,
            (changed_at[1] - body.born[1]) as usize,
            (changed_at[2] - body.born[2]) as usize,
        ];
        assert_eq!(
            body.cells[body.at(local[0], local[1], local[2])],
            concrete,
            "detached body must carry the cell's updated live kind"
        );
    }

    /// #529 review item 2: Release enqueue-to-completion must follow world time (`dt`) so low frame rates
    /// (20 Hz, 10 Hz) finish within ~0.25 s of world time even under five charges 0.2 s apart, and the
    /// queue must stay bounded under bursts. Fails on 7411f340 (0.50 s at 20 Hz, 1.60 s / maxq=5 at 10 Hz).
    #[test]
    fn release_latency_follows_world_time_at_low_frame_rates_and_bounds_queue() {
        use crate::city::{BLOCK_X, BLOCK_Z, Block, block as what};
        let (bx, bz) = (-12..12)
            .flat_map(|bz| (-12..12).map(move |bx| (bx, bz)))
            .find(|&(bx, bz)| what(bx, bz) == Block::Homes && city::ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80)
            .unwrap();
        let (x, z) = (bx * BLOCK_X + 140 + 76 * 4 + 38, bz * BLOCK_Z + 150);
        let at = [x, city::ground(x, z) + 14, z];

        let mut lat_10hz_5 = 0.0f32;
        let mut lat_20hz_5 = 0.0f32;
        let mut maxq_10hz_5 = 0usize;
        for &(phone, dt) in &[
            (false, 1.0f32 / 60.0),
            (false, 1.0 / 20.0),
            (false, 1.0 / 10.0),
            (true, 1.0 / 30.0),
            (true, 1.0 / 20.0),
        ] {
            for &charges in &[1usize, 5] {
                let mut b = Bodies::new();
                if phone {
                    b.set_budget(Tier::Phone, 48, 48, 1_200);
                }
                let mut t = 0.0f32;
                let mut fired = 0usize;
                let mut seen: std::collections::HashMap<([i32; 3], [usize; 3]), f32> = std::collections::HashMap::new();
                let mut lat: Vec<f32> = Vec::new();
                let (mut maxq, mut worst_ms) = (0usize, 0.0f64);
                let mut calls = 0usize;
                while (fired < charges || !b.support_jobs.is_empty()) && calls < 4000 {
                    while fired < charges && t >= fired as f32 * 0.2 - 1e-4 {
                        let px = at[0] - 240 + fired as i32 * 120;
                        let p = [px, city::ground(px, at[2]) + 14, at[2]];
                        b.blast(p, 16, None, false);
                        fired += 1;
                    }
                    for j in &b.support_jobs {
                        seen.entry((j.low(), j.size())).or_insert(t);
                    }
                    maxq = maxq.max(b.support_jobs.len());
                    b.out.clear();
                    let ts = std::time::Instant::now();
                    b.advance(dt);
                    worst_ms = worst_ms.max(ts.elapsed().as_secs_f64() * 1e3);
                    t += dt;
                    calls += 1;
                    let live: std::collections::HashSet<_> = b.support_jobs.iter().map(|j| (j.low(), j.size())).collect();
                    seen.retain(|k, t0| if live.contains(k) { true } else { lat.push(t - *t0); false });
                    for j in &b.support_jobs {
                        seen.entry((j.low(), j.size())).or_insert(t);
                    }
                }
                let maxlat = lat.iter().cloned().fold(0.0f32, f32::max);
                eprintln!(
                    "[#529 latency] phone={phone} dt=1/{:.0} charges={charges}: done={} maxq={maxq} max_lat={maxlat:.3}s worst_advance={worst_ms:.2}ms",
                    1.0 / dt,
                    lat.len()
                );
                if !phone && charges == 5 && (dt - 0.1).abs() < 1e-4 {
                    lat_10hz_5 = maxlat;
                    maxq_10hz_5 = maxq;
                }
                if !phone && charges == 5 && (dt - 0.05).abs() < 1e-4 {
                    lat_20hz_5 = maxlat;
                }
            }
        }
        assert!(
            lat_10hz_5 <= 0.25 + 1e-4,
            "enqueue-to-release at dt=1/10 with 5 charges must stay within 0.25 s of world time (got {lat_10hz_5:.3} s, maxq={maxq_10hz_5})"
        );
        assert!(
            lat_20hz_5 <= 0.25 + 1e-4,
            "enqueue-to-release at dt=1/20 with 5 charges must stay within 0.25 s of world time (got {lat_20hz_5:.3} s)"
        );

        // Part B: Queue bounds — overlapping nearby unstarted blasts merge into one job, and a burst of
        // non-overlapping blasts stays strictly bounded by the per-tier cap (`8` desktop, `4` phone).
        {
            let mut b = Bodies::new();
            b.release_box_below(at, 16, SETTLE, 48, usize::MAX);
            b.release_box_below([at[0] + 20, at[1], at[2] + 12], 16, SETTLE, 48, usize::MAX);
            assert_eq!(
                b.support_jobs.len(),
                1,
                "overlapping nearby unstarted release boxes within the merged ceiling must coalesce into one job"
            );
            assert!(b.support_jobs[0].size()[0] == SETTLE[0] + 20 && b.support_jobs[0].size()[2] == SETTLE[2] + 12);

            for k in 0..12 {
                let px = at[0] + k * 400;
                b.release_box_below([px, city::ground(px, at[2]) + 14, at[2]], 16, SETTLE, 48, usize::MAX);
                assert!(b.support_jobs.len() <= 8, "desktop support_jobs queue exceeded hard cap 8 (len={})", b.support_jobs.len());
            }

            let mut p = Bodies::new();
            p.set_budget(Tier::Phone, 48, 48, 1_200);
            for k in 0..8 {
                let px = at[0] + k * 400;
                p.release_box_below([px, city::ground(px, at[2]) + 14, at[2]], 16, SETTLE, 48, usize::MAX);
                assert!(p.support_jobs.len() <= 4, "phone support_jobs queue exceeded hard cap 4 (len={})", p.support_jobs.len());
            }
        }
    }

    #[derive(Default, Clone, Debug)]
    pub(super) struct SfProf {
        pub gather_ms: f64,
        pub gather_max_ms: f64,
        pub gather_cold_sectors: usize,
        pub gather_slices: usize,
        pub solve_ms: f64,
        pub solve_max_ms: f64,
        pub solve_max_phase: (&'static str, &'static str),
        pub solve_slices: usize,
        pub reval_ms: f64,
        pub reval_max_ms: f64,
        pub reval_fills: usize,
        pub take_ms: f64,
        pub take_max_ms: f64,
        pub jobs_done: usize,
        pub forced_flushes: usize,
        pub forced_flush_ms: f64,
    }

    thread_local! {
        pub(super) static SF_PROF: std::cell::RefCell<SfProf> = std::cell::RefCell::new(SfProf::default());
        pub(super) static SYNC_RELEASE_FOR_BENCH: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    }

    /// SF-like Bay barrage benchmark: Salesforce Tower + Transamerica Pyramid heroes plus dense tall/medium
    /// mapped Bay buildings, 48 overlapping r=40 rockets fired at 4/s sweeping foot faces and neighboring
    /// buildings with Desktop sector cache budget (64). Measures sync (`main`) vs queued (`SupportJob`) at
    /// both 60 Hz (`dt = 1/60`) and stressed 25 Hz (`dt = 1/25`, matching headless WebGPU frame gaps) with
    /// an exact per-phase `advance()` split (gather, solve, revalidate, take, other).
    #[test]
    fn sf_like_bay_barrage_profile_and_worst_step() {
        struct ClearBay;
        impl Drop for ClearBay {
            fn drop(&mut self) {
                crate::bay::clear();
            }
        }
        let _guard = ClearBay;
        crate::bay::clear();

        // Build a 1280x1280 cell (128 m x 128 m) fine Bay pack with dense mapped medium (28-34 m,
        // `tall_owned = false` -> 160x224x160 boxes) and tall (46-58 m) buildings around two SF landmarks
        // (Salesforce Tower 326 m and Transamerica Pyramid 260 m).
        let (gstep, gw, tstep, tw) = (10i32, 129i32, 10i32, 129i32);
        let mut b_defs: Vec<(Vec<[i32; 3]>, i32)> = Vec::new();
        for gz in 0..4i32 {
            for gx in 0..4i32 {
                if (gx <= 1 && gz <= 1) || (gx >= 2 && gz == 0) {
                    continue; // Reserve (0..640, 0..640) for Salesforce Tower and (640..1280, 0..380) for Transamerica.
                }
                let x0 = 40 + gx * 300;
                let z0 = 40 + gz * 300;
                // Mix of 28-34 m (below 36 m TallFar cutoff -> full 160x224x160 release box) and 48-58 m towers.
                let roof = match (gx + gz * 3) % 4 {
                    0 => 300,
                    1 => 340,
                    2 => 480,
                    _ => 580,
                };
                // 8-vertex stepped-L footprint so `bay::make` building polygon tests mirror real SF lots.
                let verts = vec![
                    [x0, z0, 3 | 4],
                    [x0 + 240, z0, 3 | 4],
                    [x0 + 240, z0 + 110, 3 | 4],
                    [x0 + 180, z0 + 110, 3 | 4],
                    [x0 + 180, z0 + 240, 3 | 4],
                    [x0, z0 + 240, 3 | 4],
                ];
                b_defs.push((verts, roof));
            }
        }
        let nb = b_defs.len() as i32;
        let nv: i32 = b_defs.iter().map(|(v, _)| v.len() as i32).sum();
        let mut bytes: Vec<u8> = Vec::new();
        for w in [0x3159_4142i32, 0, 0, 1280, gstep, gw, 0, 0, tstep, tw, 0, 0, nb, nv, 0, 0] {
            bytes.extend(w.to_le_bytes());
        }
        for _ in 0..(gw * gw) { bytes.extend(20i16.to_le_bytes()); }
        for r in 0..tw {
            for c in 0..tw {
                let (wx, wz) = (c * tstep, r * tstep);
                let mut top = 20i16;
                for (verts, roof) in &b_defs {
                    if wx >= verts[0][0] && wx <= verts[1][0] && wz >= verts[0][1] && wz <= verts[4][1] {
                        top = *roof as i16;
                        break;
                    }
                }
                bytes.extend(top.to_le_bytes());
            }
        }
        for _ in 0..(tw * tw) { bytes.push(1u8); }
        bytes.extend(vec![1u8; (tw * tw) as usize]);
        let wall = kind(CONCRETE, OWN) as i32;
        let trim = kind(PLASTER, OWN) as i32;
        let style = (30u32 | (30u32 << 8)) as i32;
        let mut off = 0i32;
        for (verts, _) in &b_defs {
            for w in [off, verts.len() as i32, wall, trim, style, 20] {
                bytes.extend(w.to_le_bytes());
            }
            off += verts.len() as i32;
        }
        for (verts, _) in &b_defs {
            for v in verts {
                for c in v { bytes.extend(c.to_le_bytes()); }
            }
        }
        crate::bay::begin();
        let ptr = crate::bay::room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
        assert_eq!(crate::bay::load(), 1);
        crate::bay::hero(crate::heroes::SALESFORCE, 320, 320, 20, 0);
        crate::bay::hero(crate::heroes::TRANSAMERICA, 960, 220, 20, 0);
        assert!(crate::bay::on());

        // 48 rockets at 4/s:
        // - 20 sweeping Salesforce Tower's foot (-240..+240 wide, y = 35..55 so upper hero sectors sy=2,3 are cold),
        // - 12 sweeping Transamerica Pyramid's foot (y = 35..55),
        // - 16 sweeping the dense medium & tall buildings behind them (mixing 160x224x160 and 112x144x112 boxes).
        let mut targets: Vec<[i32; 3]> = Vec::new();
        for i in 0..20usize {
            let s = ((i as f32) * 0.618) % 1.0;
            let row = ((i as f32) * 0.381) % 1.0;
            let x = 320 + ((s - 0.5) * 480.0) as i32;
            let y = 35 + (row * 20.0) as i32;
            let z = 110 + ((i % 3) as i32) * 35;
            targets.push([x, y, z]);
        }
        for i in 0..12usize {
            let s = ((i as f32) * 0.618) % 1.0;
            let row = ((i as f32) * 0.381) % 1.0;
            let x = 960 + ((s - 0.5) * 380.0) as i32;
            let y = 35 + (row * 20.0) as i32;
            let z = 90 + ((i % 3) as i32) * 35;
            targets.push([x, y, z]);
        }
        for i in 0..16usize {
            let b_idx = i % b_defs.len();
            let v0 = b_defs[b_idx].0[0];
            let s = ((i as f32) * 0.618) % 1.0;
            let x = v0[0] + 20 + (s * 180.0) as i32;
            let y = 40 + ((i % 3) as i32) * 20;
            let z = v0[1] + 20 + (((i / 2) % 3) as i32) * 60;
            targets.push([x, y, z]);
        }

        // In debug builds (`cargo test --locked` on CI), run a fast 4-rocket smoke pass so CI stays quick;
        // in release builds, run the full 48-rocket barrage at both 60 Hz and 25 Hz and enforce the #259 bar.
        #[cfg(debug_assertions)]
        targets.truncate(4);

        let pct = |xs: &[f64], f: f64| -> f64 {
            if xs.is_empty() { return 0.0; }
            let mut s = xs.to_vec();
            s.sort_by(|a, b| a.total_cmp(b));
            s[((s.len() - 1) as f64 * f).round() as usize]
        };

        let run_barrage = |sync_mode: bool, dt: f32| {
            struct ResetSync;
            impl Drop for ResetSync {
                fn drop(&mut self) {
                    SYNC_RELEASE_FOR_BENCH.with(|c| c.set(false));
                }
            }
            let _reset_sync = ResetSync;
            SYNC_RELEASE_FOR_BENCH.with(|c| c.set(sync_mode));
            SF_PROF.with(|p| *p.borrow_mut() = SfProf::default());
            let mut b = Bodies::new();
            b.set_budget(Tier::Desktop, 64, 320, 2_000);
            let mut blast_times = Vec::new();
            let mut adv_times = Vec::new();
            let mut worst_sup_call = (0.0f64, 0.0f64, 0usize, 0.0f64, 0.0f64, 0usize, 0.0f64);
            let mut worst_nosup_ms = 0.0f64;
            let mut max_sup_in_call = 0.0f64;
            let frames_per_rocket = ((0.25 / dt).round() as usize).max(1);

            let mut step_once = |b: &mut Bodies| {
                b.out.clear();
                let before = SF_PROF.with(|p| p.borrow().clone());
                let ta = std::time::Instant::now();
                b.advance(dt);
                let ams = ta.elapsed().as_secs_f64() * 1e3;
                let after = SF_PROF.with(|p| p.borrow().clone());
                let dg = after.gather_ms - before.gather_ms;
                let dcold = after.gather_cold_sectors - before.gather_cold_sectors;
                let ds = after.solve_ms - before.solve_ms;
                let dr = after.reval_ms - before.reval_ms;
                let drf = after.reval_fills - before.reval_fills;
                let dtake = after.take_ms - before.take_ms;
                let sup_ms = dg + ds + dr + dtake;
                let did_sup = after.gather_slices > before.gather_slices
                    || after.solve_slices > before.solve_slices
                    || after.jobs_done > before.jobs_done;
                if did_sup {
                    max_sup_in_call = max_sup_in_call.max(sup_ms);
                    if ams > worst_sup_call.0 {
                        worst_sup_call = (ams, dg, dcold, ds, dr, drf, dtake);
                    }
                } else {
                    worst_nosup_ms = worst_nosup_ms.max(ams);
                }
                adv_times.push(ams);
            };

            let mut max_q = 0usize;
            for &at in &targets {
                let tb = std::time::Instant::now();
                b.blast(at, 40, None, false);
                blast_times.push(tb.elapsed().as_secs_f64() * 1e3);
                max_q = max_q.max(b.support_jobs.len());
                for _ in 0..frames_per_rocket {
                    step_once(&mut b);
                    max_q = max_q.max(b.support_jobs.len());
                }
            }
            // Equal watch tail (2.0 s of world time) in BOTH sync and queued, plus drain any leftover jobs.
            let watch_frames = ((2.0 / dt).round() as usize).max(1);
            for _ in 0..watch_frames {
                step_once(&mut b);
                max_q = max_q.max(b.support_jobs.len());
            }
            let mut extra_drain = 0usize;
            while !b.support_jobs.is_empty() {
                step_once(&mut b);
                extra_drain += 1;
            }
            let prof = SF_PROF.with(|p| p.borrow().clone());
            let b_tot: f64 = blast_times.iter().sum();
            let a_tot: f64 = adv_times.iter().sum();
            let b_max = blast_times.iter().copied().fold(0.0f64, f64::max);
            let a_max = adv_times.iter().copied().fold(0.0f64, f64::max);
            let b_p50 = pct(&blast_times, 0.5);
            let b_p90 = pct(&blast_times, 0.9);
            let a_p90 = pct(&adv_times, 0.9);
            (b_tot, b_p50, b_p90, b_max, a_tot, a_p90, a_max, max_sup_in_call, worst_sup_call, worst_nosup_ms, adv_times.len(), extra_drain, max_q, b.ground.fills, prof)
        };

        #[cfg(debug_assertions)]
        let schedules: &[(&str, f32)] = &[("60Hz", 1.0f32 / 60.0)];
        #[cfg(not(debug_assertions))]
        let schedules: &[(&str, f32)] = &[("60Hz", 1.0f32 / 60.0), ("25Hz", 1.0f32 / 25.0)];

        for &(label, dt) in schedules {
            let (sb_tot, sb_p50, sb_p90, sb_max, sa_tot, sa_p90, sa_max, _, _, _, s_calls, _, _, s_fills, sprof) = run_barrage(true, dt);
            let (qb_tot, qb_p50, qb_p90, qb_max, qa_tot, qa_p90, qa_max, qsup_max, wsup, wnosup, q_calls, q_drain, q_maxq, q_fills, qprof) = run_barrage(false, dt);
            let q_other = qa_tot - (qprof.gather_ms + qprof.solve_ms + qprof.reval_ms + qprof.take_ms);
            eprintln!(
                "[SF {label} SYNC  ] blast p50/p90/max={sb_p50:.1}/{sb_p90:.1}/{sb_max:.1}ms tot={sb_tot:.1}ms | adv({s_calls}) p90/max={sa_p90:.1}/{sa_max:.1}ms tot={sa_tot:.1}ms | TOTAL={:.1}ms | jobs={} cold={} gfills={s_fills} gather={:.1}ms solve={:.1}ms take={:.1}ms",
                sb_tot + sa_tot, sprof.jobs_done, sprof.gather_cold_sectors, sprof.gather_ms, sprof.solve_ms, sprof.take_ms
            );
            eprintln!(
                "[SF {label} QUEUED] blast p50/p90/max={qb_p50:.1}/{qb_p90:.1}/{qb_max:.1}ms tot={qb_tot:.1}ms | adv({q_calls},drain={q_drain}) p90/max={qa_p90:.1}/{qa_max:.1}ms tot={qa_tot:.1}ms | TOTAL={:.1}ms | jobs={} maxq={q_maxq} flush={}({:.1}ms) cold={} gfills={q_fills} gather={:.1}ms(max={:.1}ms,{}sl) solve={:.1}ms(max={:.1}ms {:?},{}sl) reval={:.1}ms(max={:.1}ms,fills={}) take={:.1}ms(max={:.1}ms) other={q_other:.1}ms",
                qb_tot + qa_tot, qprof.jobs_done, qprof.forced_flushes, qprof.forced_flush_ms, qprof.gather_cold_sectors, qprof.gather_ms, qprof.gather_max_ms, qprof.gather_slices, qprof.solve_ms, qprof.solve_max_ms, qprof.solve_max_phase, qprof.solve_slices, qprof.reval_ms, qprof.reval_max_ms, qprof.reval_fills, qprof.take_ms, qprof.take_max_ms
            );
            let ratio = (qb_tot + qa_tot) / (sb_tot + sa_tot).max(1.0);
            eprintln!(
                "[SF {label} SPLIT ] worst_adv={qa_max:.1}ms (sup_call={:.1}ms [g={:.1}({}cold) s={:.1} r={:.1}({}f) t={:.1} rest={:.1}], nosup_call={wnosup:.1}ms, max_sup_only={qsup_max:.1}ms) vs sync_blast_max={sb_max:.1}ms | total_ratio={ratio:.2}x",
                wsup.0, wsup.1, wsup.2, wsup.3, wsup.4, wsup.5, wsup.6, (wsup.0 - (wsup.1 + wsup.3 + wsup.4 + wsup.6)).max(0.0)
            );
            assert_eq!(qprof.forced_flushes, 0, "SF {label} 4/s barrage must not hit queue-cap synchronous flushes");
            assert_eq!(q_drain, 0, "SF {label} support queue must finish within the watch tail");
            #[cfg(not(debug_assertions))]
            {
                assert!(
                    qa_max <= sb_max,
                    "SF {label} worst queued advance ({qa_max:.1} ms) must not exceed sync worst blast ({sb_max:.1} ms)"
                );
                assert!(
                    ratio <= 1.20,
                    "SF {label} total queued work ({:.1} ms) must stay within 20% of sync ({:.1} ms), got {ratio:.2}x",
                    qb_tot + qa_tot,
                    sb_tot + sa_tot
                );
            }
        }
    }

    /// #529 round-3 fix 1: Middle-inserted edits (`after = Some(0)`) and `forget_columns`/`world_regrow`
    /// mid-solve must revalidate in-flight `SupportJob` pieces via `Ground::edit_gen` + `recent_mutations`
    /// rather than assuming `Ground::edits` is append-only. Fails on `e5d64311` (spawns 1,200-cell phantom
    /// body on mid-inserted clear, carries stale `BRICK` on mid-inserted `CONCRETE`, and misses `forget_columns`).
    #[test]
    fn middle_inserted_edit_and_regrow_revalidate_in_flight_support_job() {
        let ground = city::ground(X, Z);
        let y0 = ground + 120;
        let brick = kind(BRICK, OWN);
        let concrete = kind(CONCRETE, OWN);
        let make_slab = |k: Kind| {
            let mut runs = Vec::new();
            for y in y0..y0 + 12 {
                for z in Z - 2..Z + 3 {
                    runs.push(Run { x0: X - 10, x1: X + 10, y, z, kind: k });
                }
            }
            runs // 20 * 12 * 5 = 1,200 cells
        };
        let marker = || vec![Run { x0: X + 220, x1: X + 221, y: y0, z: Z, kind: brick }];

        // Part A: Mid-solve clear inserted with `after = Some(0)` must produce 0 phantom bodies.
        {
            let mut b = Bodies::new();
            b.ground.push(Edit::Runs(make_slab(brick)), false, None);
            b.ground.push(Edit::Runs(marker()), true, None);
            b.enqueue_support_job([X - 80, y0 - 32, Z - 80], [160, 128, 160], None);

            let mut guard = 0;
            while !b.support_jobs.is_empty() && b.support_jobs[0].progress() < 0.20 && guard < 40 {
                b.out.clear();
                b.advance(1.0 / 60.0);
                guard += 1;
            }
            assert!(
                !b.support_jobs.is_empty() && b.support_jobs[0].progress() >= 0.20,
                "job must be mid-solve after Gather"
            );

            // Insert clear BEFORE the `ours = true` marker (`after = Some(0)` inserts at index 1, shifting
            // the non-overlapping marker into index 2 = old `edits_at`).
            b.ground.push(Edit::Runs(make_slab(0)), false, Some(0));

            let mut ticks = 0;
            while !b.support_jobs.is_empty() && ticks < 60 {
                b.out.clear();
                b.advance(1.0 / 60.0);
                ticks += 1;
            }
            assert!(b.support_jobs.is_empty());
            assert_eq!(
                b.list.len(),
                0,
                "middle-inserted clear (after = Some(0)) mid-solve must produce 0 phantom bodies (got {} bodies, {} cells)",
                b.list.len(),
                b.list.iter().map(|x| x.count).sum::<usize>()
            );
        }

        // Part B: Mid-solve kind-change (`BRICK` -> `CONCRETE`) inserted with `after = Some(0)` must be
        // reflected in the detached body instead of carrying stale `BRICK`.
        {
            let mut b = Bodies::new();
            b.ground.push(Edit::Runs(make_slab(brick)), false, None);
            b.ground.push(Edit::Runs(marker()), true, None);
            b.enqueue_support_job([X - 80, y0 - 32, Z - 80], [160, 128, 160], None);

            let mut guard = 0;
            while !b.support_jobs.is_empty() && b.support_jobs[0].progress() < 0.20 && guard < 40 {
                b.out.clear();
                b.advance(1.0 / 60.0);
                guard += 1;
            }
            assert!(!b.support_jobs.is_empty() && b.support_jobs[0].progress() >= 0.20);

            // Drop `kept` so revalidation cannot mask the missed edit via the warm cache shortcut.
            b.ground.push(Edit::Runs(make_slab(concrete)), false, Some(0));
            b.ground.kept.clear();

            let mut ticks = 0;
            while !b.support_jobs.is_empty() && ticks < 60 {
                b.out.clear();
                b.advance(1.0 / 60.0);
                ticks += 1;
            }
            assert!(b.support_jobs.is_empty());
            assert_eq!(b.list.len(), 1, "slab must detach as 1 body");
            let body = &b.list[0];
            assert_eq!(body.count, 1200);
            let sample_kind = body.cells.iter().copied().find(|&k| k != 0).unwrap_or(0);
            assert_eq!(
                sample_kind, concrete,
                "middle-inserted CONCRETE kind change must carry live CONCRETE instead of stale BRICK"
            );
        }

        // Part C: `forget_columns` (as called by `world_regrow` / `ground_came`) mid-solve mutates Ground
        // without changing `edits.len()`, and must still trigger revalidation cleanly.
        {
            let mut b = Bodies::new();
            b.ground.push(Edit::Runs(make_slab(brick)), false, None);
            b.enqueue_support_job([X - 80, y0 - 32, Z - 80], [160, 128, 160], None);

            let mut guard = 0;
            while !b.support_jobs.is_empty() && b.support_jobs[0].progress() < 0.20 && guard < 40 {
                b.out.clear();
                b.advance(1.0 / 60.0);
                guard += 1;
            }
            assert!(!b.support_jobs.is_empty() && b.support_jobs[0].progress() >= 0.20);

            // Simulate underlying column data changing (e.g. Bay pack reload via `world_regrow`) with
            // `edits.len()` unchanged, followed by `forget_columns`.
            b.ground.edits[0] = Edit::Runs(Vec::new());
            b.ground.forget_columns(X - 24, Z - 24, X + 24, Z + 24);

            let mut ticks = 0;
            while !b.support_jobs.is_empty() && ticks < 60 {
                b.out.clear();
                b.advance(1.0 / 60.0);
                ticks += 1;
            }
            assert!(b.support_jobs.is_empty());
            assert_eq!(
                b.list.len(),
                0,
                "forget_columns / world_regrow mid-solve must revalidate and spawn 0 phantom bodies"
            );
        }
    }

    /// #529 round-3 fix 2: `release_box_below` must NEVER depend on LRU `Ground::kept` warmth (`is_box_warm`)
    /// or jump ahead of an overlapping queued blast `SupportJob`. An identical blast + `crush(..., 120_000.0, true)`
    /// must yield the exact same rigid body wall (not dust) whether `kept` is warm or freshly cleared.
    /// Fails on `e5d64311` (warm `kept` runs `crush`'s `remaining = 0` sync fast-path ahead of the blast's
    /// `SupportJob`, vaporizing the ~979-cell wall to dust, while cleared `kept` keeps the rigid body).
    #[test]
    fn crush_near_queued_blast_is_cache_independent_and_preserves_rigid_body() {
        let ground = city::ground(X, Z);
        let base_y = ground + 1;
        let run_case = |clear_kept_before_crush: bool| -> (usize, usize, usize) {
            let mut b = Bodies::new();
            // Clear a clean envelope above the ground so city geometry never interferes.
            let mut clear = Vec::new();
            for y in base_y..base_y + 44 {
                for z in Z - 24..Z + 24 {
                    clear.push(Run { x0: X - 28, x1: X + 28, y, z, kind: 0 });
                }
            }
            b.ground.push(Edit::Runs(clear), false, None);

            let mut wall = Vec::new();
            // Ground-anchored concrete plinth (`base_y..base_y + 4`).
            for y in base_y..base_y + 4 {
                for z in Z - 10..Z + 10 {
                    wall.push(Run { x0: X - 20, x1: X + 20, y, z, kind: kind(CONCRETE, OWN) });
                }
            }
            // Narrow brick leg (`base_y + 4..base_y + 10`) that Blast 1 severs.
            for y in base_y + 4..base_y + 10 {
                for z in Z - 2..Z + 2 {
                    wall.push(Run { x0: X - 2, x1: X + 2, y, z, kind: kind(BRICK, OWN) });
                }
            }
            // Upper brick wall: 30 x 14 x 4 = 1,680 cells (~1,000+ surviving after crush burst) standing on the leg.
            for y in base_y + 10..base_y + 24 {
                for z in Z - 2..Z + 2 {
                    wall.push(Run { x0: X - 15, x1: X + 15, y, z, kind: kind(BRICK, OWN) });
                }
            }
            b.ground.push(Edit::Runs(wall), false, None);

            // Blast severs the narrow leg and enqueues a deferred `SupportJob` (`max_bodies = usize::MAX`),
            // and warm the local sectors in `Ground::kept` as a real rocket barrage does.
            b.blast([X, base_y + 6, Z], 5, None, false);
            assert!(!b.support_jobs.is_empty(), "blast must enqueue a deferred SupportJob");
            let _ = b.ground.region([X - 48, base_y - 48, Z - 48], [96, 128, 96]);

            if clear_kept_before_crush {
                b.ground.kept.clear();
            }

            // Fragmenting impact (`push = 120_000.0`, `fragments = true` -> `radius = 6`, `size = [48, 96, 48]`,
            // `vol = 221_184 <= 250_000`, `remaining = 0`) hitting the undermined upper wall while the blast's
            // `SupportJob` is still queued.
            b.crush([X + 6, base_y + 17, Z], 120_000.0, true);

            let mut ticks = 0;
            while !b.support_jobs.is_empty() && ticks < 120 {
                b.out.clear();
                b.advance(1.0 / 60.0);
                ticks += 1;
            }
            assert!(b.support_jobs.is_empty(), "support jobs must drain");

            let max_body = b.list.iter().map(|x| x.count).max().unwrap_or(0);
            let total_cells: usize = b.list.iter().map(|x| x.count).sum();
            (b.list.len(), max_body, total_cells)
        };

        let warm = run_case(false);
        let cold = run_case(true);
        assert_eq!(
            warm, cold,
            "warm kept ({warm:?}) and cleared kept ({cold:?}) must produce identical physics outcomes"
        );
        assert!(
            warm.1 >= 700,
            "undermined wall must survive as a large rigid body, not be vaporized to dust by crush (got max_body={}, total_cells={})",
            warm.1,
            warm.2
        );
    }

    /// #529 round-3 fix 3: A `fill` edit (player build, `rest()`, `heap()`) landing between multi-slice
    /// `Gather` slices straddling a sector seam (`x_seam = 768`, `sx 11 -> 12`) must repair the already-gathered
    /// sector before `Gather -> Solve` so a 100%-grounded structure is never sheared and falsely detached.
    /// Fails on `e5d64311` (falsely detaches the `sx = 12` cantilever half of a 192-cell grounded L-beam).
    #[test]
    fn multi_slice_gather_repairs_mid_gather_fill_across_sector_seam() {
        let mut b = Bodies::new();
        let x_seam = 768i32; // exact boundary between sx = 11 (`704..768`) and sx = 12 (`768..832`)
        let sz0 = Z.div_euclid(64);
        let z_pad_lo = sz0 * 64;
        let z_beam = (sz0 + 1) * 64 + 12; // inside `sz1 = sz0 + 1`
        let ground_y = city::ground(x_seam, z_beam).max(city::ground(x_seam - 8, z_beam)).max(city::ground(x_seam + 8, z_beam));
        let sy0 = (ground_y - 64).div_euclid(64);
        let y_low = sy0 * 64;

        // Place a clean ground pad at `y = ground_y` and touch all 4 `sy` layers across `(sz0..=sz0+1, 11..=12)`
        // with a benign edit so every sector in the 2x4x2 box is cold after `kept.clear()` (16 cold sectors total).
        let mut clear = Vec::new();
        for y in ground_y + 1..ground_y + 40 {
            for z in z_beam - 8..z_beam + 12 {
                clear.push(Run { x0: x_seam - 16, x1: x_seam + 16, y, z, kind: 0 });
            }
        }
        b.ground.push(Edit::Runs(clear), false, None);

        let mut pad = Vec::new();
        for z in z_beam - 8..z_beam + 12 {
            pad.push(Run { x0: x_seam - 16, x1: x_seam + 16, y: ground_y, z, kind: kind(EARTH, OWN) });
        }
        b.ground.push(Edit::Runs(pad), false, None);

        let mut cold_markers = Vec::new();
        for sy in sy0..=sy0 + 3 {
            for sz in sz0..=sz0 + 1 {
                for sx in 11..=12 {
                    let wx = sx * 64 + 1;
                    let wy = sy * 64 + 1;
                    let wz = sz * 64 + 1;
                    if !(wx >= x_seam - 16 && wx < x_seam + 16 && wz >= z_beam - 8 && wz < z_beam + 12) {
                        cold_markers.push(Run { x0: wx, x1: wx + 1, y: wy, z: wz, kind: 0 });
                    }
                }
            }
        }
        cold_markers.sort_unstable_by_key(|r| (r.y, r.z, r.x0));
        b.ground.push(Edit::Runs(cold_markers), false, None);
        b.ground.kept.clear();

        // Enqueue a 128x224x128 job spanning `sx = 11..=12`, `sy = sy0..=sy0+3` (4 layers), `sz = sz0..=sz0+1`
        // (16 cold sectors). At Desktop `gather_cold = 6`:
        // - Slice 1 gathers 6 sectors: `(sz0, 11)` (4) + half of `(sz0, 12)` (2).
        // - Slice 2 gathers 6 sectors: rest of `(sz0, 12)` (2) + ALL of `(sz1, 11)` (4).
        // Right after Slice 2, `(sz1, 11)` is already gathered while `(sz1, 12)` has NOT been gathered yet!
        b.enqueue_support_job([x_seam - 64, y_low, z_pad_lo], [128, 224, 128], None);
        b.advance(1.0 / 60.0);
        b.advance(1.0 / 60.0);
        assert!(
            !b.support_jobs.is_empty() && b.support_jobs[0].needs_gather(),
            "job must still be mid-Gather right across the sx=11 -> sx=12 seam"
        );

        // Add a 100%-grounded 192-cell brick L-beam straddling `x_seam = 768`:
        // - Vertical grounded leg in `sx = 11`: 4 x 8 x 4 = 128 cells (`y = ground_y + 1..ground_y + 9`).
        // - Attached horizontal arm in `sx = 12`: 4 x 4 x 4 = 64 cells (`y = ground_y + 5..ground_y + 9`).
        let mut beam = Vec::new();
        for y in ground_y + 1..ground_y + 5 {
            for z in z_beam..z_beam + 4 {
                beam.push(Run { x0: x_seam - 4, x1: x_seam, y, z, kind: kind(BRICK, OWN) });
            }
        }
        for y in ground_y + 5..ground_y + 9 {
            for z in z_beam..z_beam + 4 {
                beam.push(Run { x0: x_seam - 4, x1: x_seam + 4, y, z, kind: kind(BRICK, OWN) });
            }
        }
        b.ground.push(Edit::Runs(beam), false, None);

        let mut ticks = 0;
        while !b.support_jobs.is_empty() && ticks < 80 {
            b.out.clear();
            b.advance(1.0 / 60.0);
            ticks += 1;
        }
        assert!(b.support_jobs.is_empty(), "job must finish cleanly");

        let mut beam_remaining = 0usize;
        for y in ground_y + 1..ground_y + 9 {
            for z in z_beam..z_beam + 4 {
                for x in x_seam - 4..x_seam {
                    if b.ground.solid(x, y, z) {
                        beam_remaining += 1;
                    }
                }
            }
        }
        for y in ground_y + 5..ground_y + 9 {
            for z in z_beam..z_beam + 4 {
                for x in x_seam..x_seam + 4 {
                    if b.ground.solid(x, y, z) {
                        beam_remaining += 1;
                    }
                }
            }
        }
        let falsely_detached_cells = 192usize.saturating_sub(beam_remaining);
        assert_eq!(
            falsely_detached_cells, 0,
            "100%-grounded L-beam across sx 11->12 seam must stay intact (beam_remaining={beam_remaining}, falsely_detached_cells={falsely_detached_cells})"
        );
        assert_eq!(beam_remaining, 192);
    }

    /// #529 round-3 re-check: a symmetric clear (`is_fill == false`) straddling a sector seam mid-`Gather` must also
    /// re-gather its affected sectors so a balanced T-tower never becomes lopsided in a torn `Region` and falsely topples.
    #[test]
    fn multi_slice_gather_repairs_mid_gather_clear_across_sector_seam() {
        let mut b = Bodies::new();
        let x_seam = 768i32; // exact boundary between sx = 11 (`704..768`) and sx = 12 (`768..832`)
        let sz0 = Z.div_euclid(64);
        let z_pad_lo = sz0 * 64;
        let z_t = (sz0 + 1) * 64 + 12;
        let ground_y = city::ground(x_seam, z_t).max(city::ground(x_seam - 16, z_t)).max(city::ground(x_seam + 16, z_t));
        let sy0 = (ground_y - 64).div_euclid(64);
        let y_low = sy0 * 64;

        let mut clear = Vec::new();
        for y in ground_y + 1..ground_y + 44 {
            for z in z_t - 8..z_t + 12 {
                clear.push(Run { x0: x_seam - 20, x1: x_seam + 20, y, z, kind: 0 });
            }
        }
        b.ground.push(Edit::Runs(clear), false, None);

        let mut pad = Vec::new();
        for z in z_t - 8..z_t + 12 {
            pad.push(Run { x0: x_seam - 20, x1: x_seam + 20, y: ground_y, z, kind: kind(EARTH, OWN) });
        }
        b.ground.push(Edit::Runs(pad), false, None);

        // Grounded symmetric brick T-tower centered on `x_seam = 768`:
        // - Vertical stem: 4 x 16 x 4 = 256 cells (`x = x_seam - 2 .. x_seam + 2`, `y = ground_y + 1 .. + 17`)
        // - Two symmetric arms: 10 x 4 x 4 = 160 cells each (`x = x_seam - 12 .. x_seam - 2` and `x_seam + 2 .. x_seam + 12`, `y = ground_y + 13 .. + 17`)
        let mut tower = Vec::new();
        for y in ground_y + 1..ground_y + 13 {
            for z in z_t..z_t + 4 {
                tower.push(Run { x0: x_seam - 2, x1: x_seam + 2, y, z, kind: kind(BRICK, OWN) });
            }
        }
        for y in ground_y + 13..ground_y + 17 {
            for z in z_t..z_t + 4 {
                tower.push(Run { x0: x_seam - 12, x1: x_seam + 12, y, z, kind: kind(BRICK, OWN) });
            }
        }
        b.ground.push(Edit::Runs(tower), false, None);

        let mut cold_markers = Vec::new();
        for sy in sy0..=sy0 + 3 {
            for sz in sz0..=sz0 + 1 {
                for sx in 11..=12 {
                    let wx = sx * 64 + 1;
                    let wy = sy * 64 + 1;
                    let wz = sz * 64 + 1;
                    if !(wx >= x_seam - 20 && wx < x_seam + 20 && wz >= z_t - 8 && wz < z_t + 12) {
                        cold_markers.push(Run { x0: wx, x1: wx + 1, y: wy, z: wz, kind: 0 });
                    }
                }
            }
        }
        cold_markers.sort_unstable_by_key(|r| (r.y, r.z, r.x0));
        b.ground.push(Edit::Runs(cold_markers), false, None);
        b.ground.kept.clear();

        // Advance 2 slices so `(sz1, 11)` is gathered while `(sz1, 12)` is NOT yet gathered.
        b.enqueue_support_job([x_seam - 64, y_low, z_pad_lo], [128, 224, 128], None);
        b.advance(1.0 / 60.0);
        b.advance(1.0 / 60.0);
        assert!(!b.support_jobs.is_empty() && b.support_jobs[0].needs_gather());

        // Symmetrically clear both arms mid-Gather across `x_seam` (`is_fill == false`).
        let mut arm_clear = Vec::new();
        for y in ground_y + 13..ground_y + 17 {
            for z in z_t..z_t + 4 {
                arm_clear.push(Run { x0: x_seam - 12, x1: x_seam - 2, y, z, kind: 0 });
                arm_clear.push(Run { x0: x_seam + 2, x1: x_seam + 12, y, z, kind: 0 });
            }
        }
        b.ground.push(Edit::Runs(arm_clear), false, None);

        let mut ticks = 0;
        while !b.support_jobs.is_empty() && ticks < 80 {
            b.out.clear();
            b.advance(1.0 / 60.0);
            ticks += 1;
        }
        assert!(b.support_jobs.is_empty());

        let mut stem_remaining = 0usize;
        for y in ground_y + 1..ground_y + 17 {
            for z in z_t..z_t + 4 {
                for x in x_seam - 2..x_seam + 2 {
                    if b.ground.solid(x, y, z) {
                        stem_remaining += 1;
                    }
                }
            }
        }
        assert_eq!(
            stem_remaining, 256,
            "symmetric T-tower stem must stay 100% standing after symmetric mid-gather clear (stem_remaining={stem_remaining}, bodies={})",
            b.list.len()
        );
        assert_eq!(b.list.len(), 0, "no false topple bodies should spawn from intact stem");
    }

    /// #529 round-3 fix 4: `SupportJob::try_merge_unstarted` must preserve the stronger/wider blast `shove`
    /// (by radius) and the larger `max_bodies` so a `radius = 2` crush merging into an unstarted `radius = 40`
    /// rocket job never overwrites `shove` or strands a 480-cell steel car 30 cells away.
    /// Fails on `e5d64311` (`shove.or(self.shove)` overwrote `radius = 40` with `radius = 2`, leaving `car_rem == 480`).
    #[test]
    fn try_merge_unstarted_preserves_stronger_shove_and_detaches_car() {
        let mut b = Bodies::new();
        let blast_at = [700, 164, 4070];
        let gy = 160;
        // Clear above `gy` and place a solid flat `EARTH` road pad at `y = gy` around `[700, 160, 4070]`.
        let mut clear = Vec::new();
        for y in gy + 1..gy + 40 {
            for z in blast_at[2] - 48..blast_at[2] + 48 {
                clear.push(Run { x0: blast_at[0] - 48, x1: blast_at[0] + 56, y, z, kind: 0 });
            }
        }
        b.ground.push(Edit::Runs(clear), false, None);

        let mut pad = Vec::new();
        for z in blast_at[2] - 48..blast_at[2] + 48 {
            pad.push(Run { x0: blast_at[0] - 48, x1: blast_at[0] + 56, y: gy, z, kind: kind(EARTH, OWN) });
        }
        b.ground.push(Edit::Runs(pad), false, None);

        // 480-cell freestanding steel car (`12 x 5 x 8 = 480`) standing on the road 30 cells away from `blast_at`.
        let (cx0, cx1) = (blast_at[0] + 24, blast_at[0] + 36);
        let (cy0, cy1) = (gy + 1, gy + 6);
        let (cz0, cz1) = (blast_at[2] - 4, blast_at[2] + 4);
        let mut car = Vec::new();
        for y in cy0..cy1 {
            for z in cz0..cz1 {
                car.push(Run { x0: cx0, x1: cx1, y, z, kind: kind(crate::kinds::STEEL, OWN) });
            }
        }
        b.ground.push(Edit::Runs(car), false, None);
        b.ground.kept.clear();

        // Enqueue an unstarted `radius = 40` rocket release box (`max_bodies = usize::MAX`), then merge an
        // overlapping `radius = 2` fragmenting crush (`max_bodies = 1`).
        b.release_box_below(blast_at, 40, SETTLE, 48, usize::MAX);
        b.release_box_below([blast_at[0] + 2, blast_at[1], blast_at[2]], 2, [20, 32, 20], 16, 1);

        assert_eq!(b.support_jobs.len(), 1, "overlapping crush must coalesce into the unstarted rocket job");
        assert_eq!(
            b.support_jobs[0].shove(),
            Some((blast_at, 40)),
            "merging a radius=2 crush must preserve the stronger radius=40 shove"
        );
        assert_eq!(
            b.support_jobs[0].max_bodies(),
            usize::MAX,
            "merging a fragmenting crush must not downgrade max_bodies"
        );

        let mut ticks = 0;
        while !b.support_jobs.is_empty() && ticks < 80 {
            b.out.clear();
            b.advance(1.0 / 60.0);
            ticks += 1;
        }
        assert!(b.support_jobs.is_empty());

        let car_rem = (cy0..cy1)
            .flat_map(|y| (cz0..cz1).flat_map(move |z| (cx0..cx1).map(move |x| (x, y, z))))
            .filter(|&(x, y, z)| b.ground.solid(x, y, z))
            .count();
        assert_eq!(car_rem, 0, "480-cell steel car 30 cells away must detach under preserved radius=40 shove");
        assert!(
            !b.list.is_empty(),
            "detached 480-cell steel car must spawn as a rigid body (bodies={})",
            b.list.len()
        );
    }

    /// #529 round-3 fix 5: Support-job slice pacing must use a fractional accumulator (`support_owed`) rather
    /// than per-call `ceil`, so routine 59.9 Hz `rAF` jitter (`dt = 16.700 ms`) runs 1 slice (same as `16.667 ms`)
    /// and 10 frames at 50 Hz (`dt = 20.0 ms`) run 12 slices total (not 20). Fails on `e5d64311`.
    #[test]
    fn support_slices_accumulator_handles_60hz_jitter_and_50hz_pacing() {
        let ground = city::ground(X, Z);
        let base_y = ground + 1;

        let gather_slices_for_one_frame = |dt: f32| -> usize {
            let mut b = Bodies::new();
            b.enqueue_support_job([X - 80, base_y - 32, Z - 80], SETTLE, None);
            SF_PROF.with(|p| *p.borrow_mut() = SfProf::default());
            b.advance(dt);
            SF_PROF.with(|p| p.borrow().gather_slices)
        };

        let slices_exact_60 = gather_slices_for_one_frame(1.0 / 60.0);
        let slices_jitter_60 = gather_slices_for_one_frame(0.0167);
        assert_eq!(slices_exact_60, 1, "1 frame at 16.667 ms must run 1 gather slice");
        assert_eq!(
            slices_jitter_60, 1,
            "1 frame at 16.700 ms (+0.033 ms jitter) must run 1 gather slice, not 2 (got {slices_jitter_60})"
        );

        // 10 frames at 50 Hz (`dt = 20.0 ms` = 0.200 s total) must execute exactly `0.200 / (1/60) = 12`
        // total support slices (NOT `20` from per-frame `ceil`).
        let mut b = Bodies::new();
        for k in 0..4 {
            let px = X + k * 256;
            let py = city::ground(px, Z) + 1;
            b.enqueue_support_job([px - 80, py - 32, Z - 80], SETTLE, None);
        }
        SF_PROF.with(|p| *p.borrow_mut() = SfProf::default());
        for _ in 0..10 {
            b.out.clear();
            b.advance(0.020);
            assert!(!b.support_jobs.is_empty(), "test queue must stay non-empty across all 10 50 Hz frames");
        }
        let total_50hz_slices = SF_PROF.with(|p| {
            let p = p.borrow();
            p.gather_slices + p.solve_slices
        });
        assert_eq!(
            total_50hz_slices, 12,
            "10 frames at dt = 20.0 ms (50 Hz) must run 12 support slices total, not 20 (got {total_50hz_slices})"
        );

        // Draining the queue resets `support_owed` to 0.0 so a later blast starts cleanly.
        let mut guard = 0;
        while !b.support_jobs.is_empty() && guard < 200 {
            b.out.clear();
            b.advance(1.0 / 60.0);
            guard += 1;
        }
        assert!(b.support_jobs.is_empty());
        assert_eq!(b.support_owed, 0.0, "support_owed must reset to 0.0 when support_jobs drains");
    }

    #[test]
    fn far_streams_blocks_without_pinning_or_exceeding_sector_bits_cap() {
        // 1. Bit-exact parity between `sample_sector_blocks4` and `ready` + `blocks` on a mixed edited/unedited box.
        let s = SIDE as i32;
        let low = [(X - s).div_euclid(s) * s, 0, (Z - s).div_euclid(s) * s];
        let size = [SIDE * 2, SIDE * 2, SIDE * 2];
        let mut g_ref = Ground::new();
        let mut g_stream = Ground::new();
        let edit = Edit::Ball { centre: [low[0] + 40, 24, low[2] + 40], radius: 10, kind: 0 };
        g_ref.push(edit.clone(), false, None);
        g_stream.push(edit, false, None);
        let (_, all) = g_ref.ready(low, size, 100);
        assert!(all);
        let ref_blocks = g_ref.blocks(low, size);

        let by = support::BLOCK;
        let region = Region::new(low, [size[0] / by, size[1] / by, size[2] / by]);
        let count = vec![0u8; region.cells.len()];
        let mut stream_blocks = support::Blocks { region, count, by };
        let base = [low[0].div_euclid(s), low[1].div_euclid(s), low[2].div_euclid(s)];
        for sy in 0..2 {
            for sz in 0..2 {
                for sx in 0..2 {
                    let key = [base[0] + sx as i32, base[1] + sy as i32, base[2] + sz as i32];
                    g_stream.sample_sector_blocks4(key, sx, sy, sz, false, &mut stream_blocks);
                }
            }
        }
        assert_eq!(stream_blocks.region.cells, ref_blocks.region.cells, "streamed Blocks::region.cells must match ready+blocks bit-for-bit");
        assert_eq!(stream_blocks.count, ref_blocks.count, "streamed Blocks::count must match ready+blocks bit-for-bit");
        assert_eq!(g_stream.mem_stats().1, 0, "sample_sector_blocks4 must not allocate Sector::Bits slots");

        // 1b. Kept::Same(kind(GRASS, OWN)) must emit EARTH with count=0 (matching downsample_cells_to_blocks4 & make+blocks, #541).
        {
            let grass = kind(GRASS, OWN);
            let mut g_grass = Ground::new();
            let k_grass = [base[0], base[1], base[2]];
            g_grass.kept.insert(k_grass, (Kept::Same(grass), 1));
            // Add a dummy edit on k_grass so sample_sector_blocks4 enters the `self.kept` path rather than `city::span`.
            g_grass.sector_edits.insert(k_grass, Vec::new());
            let mut grass_blocks = support::Blocks {
                region: Region::new(low, [SIDE / by, SIDE / by, SIDE / by]),
                count: vec![99u8; (SIDE / by) * (SIDE / by) * (SIDE / by)],
                by,
            };
            let cold = g_grass.sample_sector_blocks4(k_grass, 0, 0, 0, true, &mut grass_blocks);
            assert!(!cold, "Kept::Same(GRASS) must be a warm cache hit");
            assert!(
                grass_blocks.region.cells.iter().all(|&c| c == EARTH as Kind),
                "Kept::Same(GRASS) must emit EARTH, not GRASS"
            );
            assert!(
                grass_blocks.count.iter().all(|&c| c == 0),
                "Kept::Same(GRASS) with overwrite=true must zero count"
            );
            let mut ref_grass = support::Blocks {
                region: Region::new(low, [SIDE / by, SIDE / by, SIDE / by]),
                count: vec![0u8; (SIDE / by) * (SIDE / by) * (SIDE / by)],
                by,
            };
            let full_grass = vec![grass; SIDE * SIDE * SIDE];
            Ground::downsample_cells_to_blocks4(&full_grass, 0, 0, 0, &mut ref_grass.region, &mut ref_grass.count);
            assert_eq!(grass_blocks.region.cells, ref_grass.region.cells);
            assert_eq!(grass_blocks.count, ref_grass.count);
        }

        // 2. Running `Bodies::far()` on Phone tier must never set `pinned_box` or exceed `sector_bits_limit()`.
        let mut b = Bodies::new();
        b.set_budget(Tier::Phone, 16, 48, 1200);
        let gy = city::ground(X, Z);
        b.ask_far([X, gy + 20, Z], 20);
        b.far[0].wait = 0.0;
        let limit = b.ground.sector_bits_limit();
        for _ in 0..120 {
            b.far(4);
            let (_, bits, _, _) = b.ground.mem_stats();
            assert!(
                bits <= limit,
                "Bodies::far() must never exceed phone sector_bits_limit ({limit}), got {bits}"
            );
            assert!(b.ground.pinned_box.is_none(), "Bodies::far() must not pin 100-sector boxes");
            if b.far.is_empty() {
                break;
            }
        }
        assert!(b.far.is_empty(), "Far job should complete within 120 ticks");
    }

    #[test]
    fn kept_uniform_mark_air_and_latest_stay_bounded() {
        let mut g = Ground::new();
        g.set_keep_limit(16);
        let kept_cap = g.keep_limit() * 8;
        let sec_cap = g.sector_bits_limit() * 8;
        for i in 0..1_000 {
            g.mark_air([i, 2, i % 17]);
        }
        assert!(
            g.kept.len() <= kept_cap,
            "mark_air must keep Ground::kept bounded <= {kept_cap} (got {})",
            g.kept.len()
        );
        assert!(
            g.sectors.len() <= sec_cap,
            "mark_air must keep Ground::sectors bounded <= {sec_cap} (got {})",
            g.sectors.len()
        );
        for i in 0..1_000 {
            g.push(
                Edit::Runs(vec![Run { x0: i * 10, x1: i * 10 + 2, y: 12, z: 0, kind: 0 }]),
                false,
                None,
            );
        }
        assert!(
            g.latest.len() <= 512,
            "Ground::latest must stay bounded <= 512 on non-stepping cores (got {})",
            g.latest.len()
        );
    }

    #[test]
    fn empty_edit_does_not_wrap_or_wake_distant_sleepers() {
        let mut b = Bodies::new();
        b.fixed = true;
        b.origin = Origin { x: 500_000, z: 600_000 };
        let body_cells = vec![kind(WOOD, OWN); 8];
        let mut body = Body::new(1, body_cells, [2, 2, 2], [500_010, 20, 600_010]).seat(b.origin);
        body.asleep = true;
        body.island_id = 1;
        b.list.push(body);
        b.broadphase_stale = true;

        // Empty edit reach `([i32::MAX; 3], [i32::MIN; 3])` must never wrap with positive SF origin or wake sleepers.
        let empty = Edit::Rows(Vec::new());
        let (lo, hi) = reach(&empty);
        b.wake_in_cells(lo, hi, 2);
        b.stir_edit(&empty);
        assert!(b.list[0].asleep, "empty PRUNED_WORDS edit must not wake sleeping bodies at SF origins");
    }

    thread_local! {
        pub(super) static REGION_SPAN_CALLS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    }

    /// QA batch 8 (#259 / #431): `region_sector` must compute `city::span` lazily on unedited cache misses only:
    /// - 0 calls on warm `self.kept` hits (keeping `world_warm_sector` and warm `Ground::region` O(1))
    /// - 0 calls on edited sectors (`sector_edits`)
    /// - at most 1 call per `(sx, sz)` column across multiple cold `sy` slices in both `Ground::region` and
    ///   `SupportJob` gather (`Bodies::gather_support_job_slice`).
    #[test]
    fn region_sector_city_span_is_lazy_on_warm_kept_and_memoized_per_column() {
        let s = SIDE as i32;
        let g = city::ground(700, 4070);
        let (sx, sy, sz) = (700_i32.div_euclid(s), g.div_euclid(s), 4070_i32.div_euclid(s));
        let low = [sx * s, sy * s, sz * s];

        // 1. Cold single-sector `Ground::region` calls `city::span` once; warm repeat calls it 0 times with 0 fills.
        let mut ground = Ground::new();
        REGION_SPAN_CALLS.with(|c| c.set(0));
        let _ = ground.region(low, [1, 1, 1]);
        assert_eq!(REGION_SPAN_CALLS.with(|c| c.get()), 1, "cold unedited sector must call city::span once");
        assert_eq!(ground.kept_cells_count(), 1, "mixed ground-crossing sector must be kept");

        let fills_before = ground.fills;
        REGION_SPAN_CALLS.with(|c| c.set(0));
        let _ = ground.region(low, [1, 1, 1]);
        assert_eq!(
            REGION_SPAN_CALLS.with(|c| c.get()),
            0,
            "warm kept sector hit must NOT call city::span"
        );
        assert_eq!(ground.fills, fills_before, "warm kept sector hit must do 0 fills");

        // 2. Cold edited sector (`sector_edits`) must NOT call `city::span`.
        let mut edited_ground = Ground::new();
        edited_ground.push(
            Edit::Ball {
                centre: [sx * s + 8, sy * s + 8, sz * s + 8],
                radius: 2,
                kind: crate::kinds::kind(crate::kinds::BRICK, 1),
            },
            true,
            None,
        );
        REGION_SPAN_CALLS.with(|c| c.set(0));
        let _ = edited_ground.region(low, [1, 1, 1]);
        assert_eq!(
            REGION_SPAN_CALLS.with(|c| c.get()),
            0,
            "cold edited sector must NOT call city::span"
        );

        // 3. Cold multi-`sy` column in `Ground::region` (3 vertical sectors in 1 `(sx, sz)` column) computes
        //    `city::span` once via `last_col` memoization.
        let mut col_ground = Ground::new();
        REGION_SPAN_CALLS.with(|c| c.set(0));
        let _ = col_ground.region([sx * s, (sy - 1) * s, sz * s], [1, (SIDE * 3), 1]);
        assert_eq!(
            REGION_SPAN_CALLS.with(|c| c.get()),
            1,
            "3 cold sy slices in 1 (sx, sz) column must memoize city::span to 1 call"
        );

        // 4. Cold multi-`sy` column in `SupportJob` gather (`Bodies::gather_support_job_slice`) also memoizes
        //    `city::span` to 1 call for the column, and a second gather over the same kept sectors calls it 0 times
        //    for kept slices.
        let mut job_ground = Ground::new();
        let mut job = support::SupportJob::new_deferred(
            [sx * s, (sy - 1) * s, sz * s],
            [SIDE, SIDE * 3, SIDE],
            None,
            64,
            job_ground.edit_gen,
        );
        REGION_SPAN_CALLS.with(|c| c.set(0));
        let (done, _, _) = Bodies::gather_support_job_slice(&mut job, &mut job_ground, 16, 16, true, false);
        assert!(done, "3-sector single-column SupportJob gather must finish within budget=16");
        assert_eq!(
            REGION_SPAN_CALLS.with(|c| c.get()),
            1,
            "SupportJob cold multi-sy column gather must memoize city::span to 1 call"
        );
    }

    struct BayClearGuard;
    impl Drop for BayClearGuard {
        fn drop(&mut self) {
            crate::bay::clear();
        }
    }

    fn make_test_bay_pack(gstep: i32, ground_y: i16, building: Option<([i32; 4], i16)>) -> Vec<u8> {
        let span = 640i32;
        let gw = span / gstep + 1;
        let tstep = gstep;
        let tw = gw;
        let (nb, nv) = if building.is_some() { (1i32, 4i32) } else { (0i32, 0i32) };
        let mut bytes: Vec<u8> = Vec::new();
        for w in [0x3159_4142i32, 0, 0, span, gstep, gw, 0, 0, tstep, tw, 0, 0, nb, nv, 0, 0] {
            bytes.extend(w.to_le_bytes());
        }
        for _ in 0..(gw * gw) {
            bytes.extend(ground_y.to_le_bytes());
        }
        for r in 0..tw {
            for c in 0..tw {
                let (wx, wz) = (c * tstep, r * tstep);
                let mut top = ground_y;
                if let Some(([x0, z0, x1, z1], roof)) = building {
                    if wx >= x0 && wx <= x1 && wz >= z0 && wz <= z1 {
                        top = roof;
                    }
                }
                bytes.extend(top.to_le_bytes());
            }
        }
        for _ in 0..(tw * tw) {
            bytes.push(1u8);
        }
        bytes.extend(vec![1u8; (tw * tw) as usize]);
        if let Some(([x0, z0, x1, z1], _)) = building {
            let wall = kind(CONCRETE, OWN) as i32;
            let trim = kind(PLASTER, OWN) as i32;
            let style = (30u32 | (30u32 << 8)) as i32;
            for w in [0i32, 4, wall, trim, style, ground_y as i32] {
                bytes.extend(w.to_le_bytes());
            }
            for v in [[x0, z0, 7], [x1, z0, 7], [x1, z1, 7], [x0, z1, 7]] {
                for c in v {
                    bytes.extend(c.to_le_bytes());
                }
            }
        }
        bytes
    }

    /// Finding 1a (#541): An L0 Bay pack arriving mid-`Far` streaming (after `sy = 0` was sampled under coarse L1
    /// flat ground without buildings) must repair already-sampled sectors via `recent_mutations` and NEVER
    /// spuriously collapse an intact building.
    #[test]
    fn far_mid_stream_bay_pack_arrival_does_not_collapse_intact_building() {
        let _guard = BayClearGuard;
        crate::bay::clear();
        crate::bay::begin();

        // Load coarse L1 pack (gstep=20, flat ground at y=20, no buildings) first so sy=0 has 25 cold sectors.
        let l1_bytes = make_test_bay_pack(20, 20, None);
        let ptr = crate::bay::room(l1_bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(l1_bytes.as_ptr(), ptr, l1_bytes.len()) };
        assert_eq!(crate::bay::load(), 1);
        let _ = crate::bay::came();

        let mut b = Bodies::new();
        b.set_budget(Tier::Phone, 16, 48, 1200);
        b.ask_far([200, 80, 200], 24);
        b.far[0].wait = 0.0;

        // Stream all 25 sectors of `sy = 0` under L1 (no building foundation in sy=0 yet) and stop before sy=1..3.
        let mut ticks = 0;
        while !b.far.is_empty() && b.far[0].next_sector < 25 && ticks < 40 {
            b.far(1);
            ticks += 1;
        }
        assert!(
            !b.far.is_empty() && b.far[0].blocks.is_some() && b.far[0].next_sector == 25,
            "expected Far paused right after sy=0 (next_sector={:?})",
            b.far.first().map(|f| f.next_sector)
        );

        // Now an L0 Bay pack arrives with ground at y=20 and an intact concrete building at x=120..260, z=120..260, y=20..180.
        let l0_bytes = make_test_bay_pack(10, 20, Some(([120, 120, 260, 260], 180)));
        let ptr = crate::bay::room(l0_bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(l0_bytes.as_ptr(), ptr, l0_bytes.len()) };
        assert_eq!(crate::bay::load(), 2);
        let (lo, hi, gstep) = crate::bay::came().expect("bay::came present");
        b.ground_came(lo, hi, Some(gstep));

        // Finish streaming `Far`: sy=0 must be re-sampled from L0 so the intact building does NOT collapse.
        let mut made = 0usize;
        for _ in 0..120 {
            made += b.far(4);
            if b.far.is_empty() {
                break;
            }
        }
        assert!(b.far.is_empty(), "Far job must finish cleanly");
        assert_eq!(made, 0, "intact L0 Bay building arriving mid-Far must not collapse (made={made})");
        assert!(b.list.is_empty(), "no bodies should spawn from an intact building");
    }

    /// Finding 1b (#541): A support-removing clear edit (`is_fill == false`, even inside a single already-sampled
    /// sector) arriving mid-`Far` streaming must be re-sampled in place so the unsupported upper slab still drops.
    #[test]
    fn far_mid_stream_pillar_cut_still_drops_unsupported_slab() {
        let _guard = BayClearGuard;
        crate::bay::clear();
        crate::bay::begin();

        let bytes = make_test_bay_pack(10, 20, None);
        let ptr = crate::bay::room(bytes.len());
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
        assert_eq!(crate::bay::load(), 1);
        let _ = crate::bay::came();

        let mut b = Bodies::new();
        b.set_budget(Tier::Phone, 16, 48, 1200);
        // Grounded brick pillar (y=20..136, spanning sy=0,1,2) holding up a brick slab in sy=2 (y=136..160).
        let brick = kind(BRICK, OWN);
        b.ground.push(
            Edit::Boxes(vec![
                crate::scratch::BoxRun { x0: 152, x1: 168, y0: 20, y1: 136, z0: 152, z1: 168, kind: brick },
                crate::scratch::BoxRun { x0: 136, x1: 184, y0: 136, y1: 160, z0: 136, z1: 184, kind: brick },
            ]),
            false,
            None,
        );
        assert!(b.ground.solid(160, 148, 160), "upper slab must be solid before Far");

        // Start Far covering [0, 0, 0]..[320, 256, 320] with scar near the pillar cut at y=96 (sy=1).
        b.ask_far([160, 96, 160], 24);
        b.far[0].wait = 0.0;
        // Pillar sector in sy=1 is (sx=2, sy=1, sz=2) -> lin = 25 + 2*5 + 2 = 37; slab sector in sy=2 is lin = 62.
        // Stream until sector 37 (sy=1 pillar) has been sampled, while sector 62 (sy=2 slab) is still unsampled.
        let mut ticks = 0;
        while !b.far.is_empty() && b.far[0].next_sector <= 37 && ticks < 80 {
            b.far(1);
            ticks += 1;
        }
        assert!(
            !b.far.is_empty() && b.far[0].blocks.is_some() && b.far[0].next_sector > 37 && b.far[0].next_sector <= 62,
            "expected Far paused after sy=1 pillar (lin=37) and before sy=2 slab (lin=62), got next_sector={:?}",
            b.far.first().map(|f| f.next_sector)
        );

        // Now sever the pillar strictly inside already-sampled sector sy=1 (x=128..192, y=64..128, z=128..192).
        b.ground.push(
            Edit::Boxes(vec![crate::scratch::BoxRun {
                x0: 148,
                x1: 172,
                y0: 84,
                y1: 108,
                z0: 148,
                z1: 172,
                kind: 0,
            }]),
            false,
            None,
        );

        // Complete Far: the severed pillar in sy=1 must be re-sampled and the unsupported slab must release.
        let mut made = 0usize;
        for _ in 0..120 {
            made += b.far(4);
            if b.far.is_empty() {
                break;
            }
        }
        assert!(b.far.is_empty(), "Far job must complete");
        assert!(made > 0 && !b.list.is_empty(), "severed pillar mid-Far must still drop the unsupported slab");
        assert!(!b.ground.solid(160, 148, 160), "unsupported upper slab cells must be removed from Ground");
    }

    /// Finding 3 (#541): `Ground::clear_runs_edit` must forget cached `sectors`/`kept` over `(lo, hi)` and bump
    /// `edit_gen` so `solid`, `kind`, `live_kind_no_alloc`, and `under` agree 100% after pruning a resident sector.
    #[test]
    fn clear_runs_edit_keeps_ground_queries_consistent() {
        let mut g = Ground::new();
        let px = 40;
        let pz = 40;
        let base_under = g.under(px, 800, pz, 800);
        let py = base_under + 30;
        let concrete = kind(CONCRETE, OWN);
        assert!(!g.solid(px, py, pz), "platform height {py} must start as air above base_under {base_under}");

        g.push(
            Edit::Runs(vec![Run { x0: px - 2, x1: px + 3, y: py, z: pz, kind: concrete }]),
            false,
            None,
        );
        // Populate both `sectors` (via `solid`) and `kept` (via `kind` / `region`) on the resident sector.
        let _ = g.region([px - 2, py - 2, pz - 2], [5, 5, 5]);
        assert!(g.solid(px, py, pz));
        assert_eq!(g.kind(px, py, pz), concrete);
        assert_eq!(g.live_kind_no_alloc(px, py, pz), concrete);
        assert_eq!(g.under(px, py + 4, pz, 800), py + 1);

        let gen_before = g.edit_gen;
        let (freed, old_box) = g.clear_runs_edit(0);
        assert!(freed > 0 && old_box.is_some());
        assert!(g.edit_gen > gen_before, "clear_runs_edit must bump Ground::edit_gen");

        // All queries on the elevated platform must agree 100% after pruning.
        assert!(!g.solid(px, py, pz), "solid must not return stale cached 1 after clear_runs_edit");
        assert_eq!(g.kind(px, py, pz), 0, "kind must not return stale cached concrete after clear_runs_edit");
        assert_eq!(
            g.under(px, py + 4, pz, 800),
            base_under,
            "under must match underlying ground and agree with solid/kind"
        );

        // Also verify grounded surface parity between `kind` and `live_kind_no_alloc` (used by `living.rs` wheels):
        let gy = base_under - 1;
        let orig_kind = g.kind(px, gy, pz);
        let wood = kind(WOOD, OWN);
        assert_ne!(orig_kind, wood);
        g.push(
            Edit::Runs(vec![Run { x0: px - 2, x1: px + 3, y: gy, z: pz, kind: wood }]),
            false,
            None,
        );
        let _ = g.region([px - 2, gy - 2, pz - 2], [5, 5, 5]);
        assert_eq!(g.kind(px, gy, pz), wood);
        assert_eq!(g.live_kind_no_alloc(px, gy, pz), wood);
        let _ = g.clear_runs_edit(1);
        assert_eq!(g.kind(px, gy, pz), orig_kind, "kind must revert to underlying ground after clear_runs_edit");
        assert_eq!(
            g.live_kind_no_alloc(px, gy, pz),
            orig_kind,
            "live_kind_no_alloc must agree with kind after clear_runs_edit"
        );
    }

    /// Finding 4 (#541): `Ground::push_latest` ring cap (512 exact boxes) must preserve recent tank-breach AABBs
    /// after >512 distant edits so `Water::changed` still detects and flows from procedural water tanks.
    #[test]
    fn water_tank_breach_detected_after_520_distant_edits() {
        let _guard = BayClearGuard;
        crate::bay::clear();

        // Locate a procedural town Yard water tank.
        let mut tank_at = None;
        'find: for bz in -4..=4 {
            for bx in -4..=4 {
                let x = bx * city::BLOCK_X + city::YARD_TOWER.0;
                let z = bz * city::BLOCK_Z + city::YARD_TOWER.1;
                if let Some(at) = city::tank_near(x, z) {
                    tank_at = Some(at);
                    break 'find;
                }
            }
        }
        let at = tank_at.expect("expected a Yard water tank in town");

        let mut b = Bodies::new();
        // Push 520 distant edits without stepping so `Ground::latest` hits and wraps its 512 cap.
        for i in 0..520i32 {
            b.ground.push(
                Edit::Runs(vec![Run {
                    x0: at[0] + 50_000 + i * 16,
                    x1: at[0] + 50_000 + i * 16 + 4,
                    y: 20,
                    z: at[2] + 50_000,
                    kind: 0,
                }]),
                false,
                None,
            );
        }
        // Now breach the tank wall (edit #521): exact AABB must survive in the ring.
        b.ground.push(
            Edit::Ball { centre: [at[0] + 10, at[1] + 6, at[2]], radius: 8, kind: 0 },
            false,
            None,
        );
        assert!(b.ground.latest.len() <= 512, "Ground::latest must stay capped <= 512");

        let mut saw_flow = false;
        for _ in 0..45 {
            b.out.clear();
            b.advance(1.0 / 60.0);
            if b.water.wet() > 0 || b.water.flowing() {
                saw_flow = true;
            }
        }
        assert!(
            saw_flow && b.water.wet() > 0,
            "water tank breached after 520 distant edits must still detect and flow (wet={}, flowing={})",
            b.water.wet(),
            b.water.flowing()
        );
    }

    /// Round-2 review fix (#541): continuous per-tick local edits inside an active `Far` box must never
    /// starve `next_sector` or livelock the post-pass `repair_rounds` cap (`most = 1` and `most = 2`).
    #[test]
    fn far_repair_rounds_bound_prevents_livelock_under_continuous_edits() {
        let _guard = BayClearGuard;
        crate::bay::clear();

        for most in [1usize, 2usize] {
            let mut b = Bodies::new();
            let low = [0, 0, 0];
            b.scars.push(([160, 80, 160], 12));
            b.far.push(Far {
                low,
                wait: 0.0,
                found: None,
                blocks: None,
                next_sector: 0,
                edit_gen: 0,
                repair_sectors: Vec::new(),
                repair_next: 0,
                repair_rounds: 0,
            });
            // Pump one small edit per tick into already-sampled cold sectors inside `low..low+WIDE`.
            let mut finished = false;
            for tick in 0..240 {
                let x_base = 128 + (tick % 2) * 64;
                b.ground.push(
                    Edit::Runs(vec![
                        Run { x0: x_base, x1: x_base + 2, y: 70, z: 128, kind: kind(WOOD, OWN) },
                        Run { x0: x_base + 64, x1: x_base + 66, y: 70, z: 128, kind: kind(WOOD, OWN) },
                    ]),
                    false,
                    None,
                );
                let _ = b.far(most);
                if b.far.is_empty() || b.far[0].found.is_some() {
                    finished = true;
                    break;
                }
            }
            assert!(
                finished,
                "Bodies::far(most={most}) livelocked under continuous per-tick edits (next_sector={:?}, repair_rounds={:?})",
                b.far.first().map(|f| f.next_sector),
                b.far.first().map(|f| f.repair_rounds),
            );
        }
    }

    /// Helper to parse all `SKIN_CLIP = 16` records from `bodies.out`.
    fn collect_skin_clips(out: &[u32]) -> Vec<(u32, u32, [i32; 3], [u32; 3], u32, [f32; 8], Vec<u32>)> {
        let mut res = Vec::new();
        let mut i = 0;
        while i + 2 <= out.len() {
            let tag = out[i];
            let n = out[i + 1] as usize;
            let at = i + 2;
            if at + n > out.len() {
                break;
            }
            if tag == SKIN_CLIP {
                assert!(n >= 17, "SKIN_CLIP header must be >= 17 words");
                let child_id = out[at];
                let parent_id = out[at + 1];
                let off = [out[at + 2] as i32, out[at + 3] as i32, out[at + 4] as i32];
                let size = [out[at + 5], out[at + 6], out[at + 7]];
                let cut_kind = out[at + 8];
                let mut params = [0.0f32; 8];
                for p in 0..8 {
                    params[p] = f32::from_bits(out[at + 9 + p]);
                }
                let expected_mask = (size[0] as usize * size[1] as usize * size[2] as usize).div_ceil(32);
                assert_eq!(n, 17 + expected_mask, "SKIN_CLIP length must equal 17 + ceil(sx*sy*sz/32)");
                res.push((child_id, parent_id, off, size, cut_kind, params, out[at + 17..at + n].to_vec()));
            }
            i = at + n;
        }
        res
    }

    /// Helper to parse all `DUST = 4` records `(kind, amount)` from `bodies.out`.
    fn collect_dust(out: &[u32]) -> Vec<(Kind, u32)> {
        let mut res = Vec::new();
        let mut i = 0;
        while i + 2 <= out.len() {
            let tag = out[i];
            let n = out[i + 1] as usize;
            let at = i + 2;
            if at + n > out.len() {
                break;
            }
            if tag == DUST && n == 5 {
                res.push((out[at + 3] as Kind, out[at + 4]));
            }
            i = at + n;
        }
        res
    }

    #[test]
    fn skin_clip_emitted_on_vehicle_carve_split_and_repeat_carve() {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let id = living::tests::car(&mut bodies, low);
        let orig_born = bodies.list.iter().find(|b| b.id == id).unwrap().orig_born;
        assert_eq!(orig_born, low);

        // 1. Slice the car cleanly across X = 20 (cuts through both steel body and glass cabin).
        let cut_world = {
            let b = bodies.list.iter().find(|b| b.id == id).unwrap();
            bodies.origin.told(carve::local_to_world(b, [20.0, 5.0, 9.0]))
        };
        bodies.out.clear();
        let removed = bodies.carve_plane(id, cut_world, [1.0, 0.0, 0.0], 2.2);
        assert!(removed > 0, "plane cut must remove cells");

        let clips = collect_skin_clips(&bodies.out);
        assert!(clips.len() >= 2, "plane split must emit SKIN_CLIP for surviving car and split island: got {}", clips.len());
        let dust = collect_dust(&bodies.out);
        assert!(
            dust.iter().any(|&(k, _)| material(k) == GLASS),
            "carving vehicle glass must emit explicit MAT_GLASS DUST: {dust:?}"
        );
        assert!(
            dust.iter().any(|&(k, _)| material(k) != GLASS),
            "carving vehicle steel must keep non-glass DUST separate: {dust:?}"
        );

        let mut island_id = 0u32;
        for &(cid, pid, off, sz, ck, params, ref mask) in &clips {
            assert_eq!(pid, id, "all split SKIN_CLIPs must reference original vehicle id");
            assert_eq!(ck, SKIN_CUT_PLANE);
            assert!((params[0] - 20.0).abs() < 0.2, "plane point X must be in orig_born coords: {}", params[0]);
            let b = bodies.list.iter().find(|b| b.id == cid).expect("child body exists");
            assert_eq!(b.orig_born, orig_born, "orig_born must be preserved across split");
            assert_eq!(b.skin_parent, id, "skin_parent must track root vehicle id");
            assert_eq!(off, [b.born[0] - orig_born[0], b.born[1] - orig_born[1], b.born[2] - orig_born[2]]);
            assert_eq!(sz, [b.size[0] as u32, b.size[1] as u32, b.size[2] as u32]);
            // Verify occupancy bitmask matches body.cells bit-for-bit.
            for (ci, &cell_k) in b.cells.iter().enumerate() {
                let bit = (mask[ci >> 5] >> (ci & 31)) & 1;
                assert_eq!(bit != 0, cell_k != 0, "bitmask mismatch at cell {ci}");
            }
            if cid != id {
                island_id = cid;
            }
        }
        assert_ne!(island_id, 0, "split must spawn at least one skinned island");

        // 2. Repeated carve on the already-skinned island (off != [0,0,0] or shifted) must emit SKIN_CLIP
        //    with `parent_id == id` and capsule endpoints in `orig_born` 10 cm cell coordinates.
        let (cap_a_w, cap_b_w, expected_a_orig, expected_b_orig) = {
            let isl = bodies.list.iter().find(|b| b.id == island_id).unwrap();
            let off = [
                (isl.born[0] - orig_born[0]) as f32,
                (isl.born[1] - orig_born[1]) as f32,
                (isl.born[2] - orig_born[2]) as f32,
            ];
            let la = [isl.size[0] as f32 * 0.5, 2.0, 2.0];
            let lb = [isl.size[0] as f32 * 0.5, 5.0, (isl.size[2].saturating_sub(2)) as f32];
            (
                bodies.origin.told(carve::local_to_world(isl, la)),
                bodies.origin.told(carve::local_to_world(isl, lb)),
                [la[0] + off[0], la[1] + off[1], la[2] + off[2]],
                [lb[0] + off[0], lb[1] + off[1], lb[2] + off[2]],
            )
        };
        bodies.out.clear();
        let rem2 = bodies.carve_capsule(island_id, cap_a_w, cap_b_w, 1.8);
        assert!(rem2 > 0, "capsule carve on skinned island must remove cells");
        let clips2 = collect_skin_clips(&bodies.out);
        assert!(!clips2.is_empty(), "carving an already-skinned vehicle chunk must emit SKIN_CLIP");
        for &(_, pid, _, _, ck, params, _) in &clips2 {
            assert_eq!(pid, id, "repeat carve on island must keep root vehicle parent_id");
            assert_eq!(ck, SKIN_CUT_CAPSULE);
            for a in 0..3 {
                assert!(
                    (params[a] - expected_a_orig[a]).abs() < 0.25,
                    "capsule A[{a}] must be in orig_born space: got {} vs {}",
                    params[a],
                    expected_a_orig[a]
                );
                assert!(
                    (params[3 + a] - expected_b_orig[a]).abs() < 0.25,
                    "capsule B[{a}] must be in orig_born space: got {} vs {}",
                    params[3 + a],
                    expected_b_orig[a]
                );
            }
        }
    }

    #[test]
    fn fatal_vehicle_shatter_spawns_intact_hulk_and_breakaway_panels_not_voronoi() {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let id = living::tests::car(&mut bodies, low);
        let idx = bodies.list.iter().position(|b| b.id == id).unwrap();
        // Pre-mark frontBumper (panel 0) as already detached so shatter skips it.
        bodies.list[idx].live.as_mut().unwrap().detached_panels = 1 << 0;
        let total_non_glass = bodies.list[idx]
            .cells
            .iter()
            .filter(|&&c| c != 0 && material(c) != GLASS)
            .count();
        let total_glass = bodies.list[idx]
            .cells
            .iter()
            .filter(|&&c| c != 0 && material(c) == GLASS)
            .count();
        assert!(total_glass > 0, "test car must contain glass cells");

        let whole = bodies.list.remove(idx);
        bodies.out.clear();
        bodies.shatter(whole);

        assert!(has_record(&bodies.out, BROKE, id), "fatal shatter must emit BROKE for vehicle");
        let dust = collect_dust(&bodies.out);
        assert!(
            dust.iter().any(|&(k, _)| material(k) == GLASS),
            "fatal vehicle shatter must emit MAT_GLASS DUST bursts for stripped glass"
        );

        let clips = collect_skin_clips(&bodies.out);
        let hulks: Vec<_> = clips.iter().filter(|c| c.4 == SKIN_CUT_WRECK_HULK).collect();
        let panels: Vec<_> = clips.iter().filter(|c| c.4 == SKIN_CUT_BREAKAWAY_PANEL).collect();

        assert_eq!(hulks.len(), 1, "fatal vehicle shatter must spawn exactly 1 intact wreck hulk, not Voronoi chunks");
        assert!(
            (2..=4).contains(&panels.len()),
            "fatal vehicle shatter must eject 2-4 breakaway panels (got {})",
            panels.len()
        );

        let hulk_clip = hulks[0];
        assert_eq!(hulk_clip.1, id, "hulk parent_id must be vehicle id");
        let hulk = bodies.list.iter().find(|b| b.id == hulk_clip.0).expect("hulk body exists");
        assert!(hulk.passing, "wreck hulk must be passing = true");
        assert_eq!(hulk.count, total_non_glass, "wreck hulk must preserve all non-glass chassis cells intact");
        assert!(!hulk.cells.iter().any(|&c| material(c) == GLASS), "wreck hulk must strip all GLASS cells");
        assert!(!hulk.cells.iter().any(|&c| material(c) == crate::kinds::LAMP), "wreck hulk must extinguish all LAMP cells");
        assert!(hulk.vel[1] > 15.0, "wreck hulk must receive upward blast kick (vy={})", hulk.vel[1]);
        for (ci, &cell_k) in hulk.cells.iter().enumerate() {
            let bit = (hulk_clip.6[ci >> 5] >> (ci & 31)) & 1;
            assert_eq!(bit != 0, cell_k != 0, "hulk SKIN_CLIP mask mismatch at {ci}");
        }

        let mut seen_panels = 0u8;
        for p_clip in panels {
            assert_eq!(p_clip.1, id, "ejected panel parent_id must be vehicle id");
            let p_idx = p_clip.5[0].round() as u8;
            assert_ne!(p_idx, 0, "already-detached panel 0 (frontBumper) must be skipped");
            assert_eq!(seen_panels & (1 << p_idx), 0, "ejected panels must be distinct");
            seen_panels |= 1 << p_idx;
            let p_body = bodies.list.iter().find(|b| b.id == p_clip.0).expect("panel body exists");
            assert!(p_body.passing, "ejected panel must be passing = true");
            assert!(p_body.vel[1] > 15.0, "ejected panel must have upward blast impulse (vy={})", p_body.vel[1]);
        }
    }
}
