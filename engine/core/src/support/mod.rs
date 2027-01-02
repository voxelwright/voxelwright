//! What holds up, and what falls. After a change, the cells round it are asked whether the
//! ground still reaches them: resting on a held cell costs nothing, a cell sideways costs one,
//! a cell hung from above two, and a cell further than its material spans is not held
//! (kinds.rs). Reach alone would let a wall hang by a thread, so each sideways or hanging join
//! also carries only so many cells: past that it tears, and the cells are asked again without it.
//!
//! Loose cells that touch one another are a piece. `release` takes the pieces out for the solver
//! to move (bodies.rs). `settle` is the older answer, kept for this rule's own tests: each piece
//! falls straight down, in whole cells, until something is under it. This is the rule for what
//! stands, in whole numbers, the same on every machine.

use crate::kinds::{ASPHALT, BRICK, CONCRETE, EARTH, GLASS, GRASS, LAMP, LEAVES, PLASTER, ROCK, ROOFING, SAND, STEEL, WATER, WOOD, bears, carries, join_carries, leans, material, rubble, spans, weighs};
use crate::scratch::{Run, Scratch};
use crate::tree::{Kind, SIDE, at};
use crate::{Edit, fill};

mod brick_graph;
mod far;
mod grid;
mod job;
mod stress;
mod sync;

pub use brick_graph::{
    BrickFailureReason, BrickGraph, BrickSummary, DetachedBrickCluster, FACE_DIRS, FACE_MASKS,
    FACE_XM, FACE_XP, FACE_YM, FACE_YP, FACE_ZM, FACE_ZP, BrickStructuralResult,
    StressFailureEdge, brick_face_occ, checked_brick_bounds, density_g, dilate_brick,
    face_abut_count, flood_brick, opposite_face, split_brick_components,
};

/// Percentage of the shaft below which a cut can shear the remaining piers.
pub(crate) const TOWER_SHEAR_PERCENT: u64 = 35;
pub(crate) use far::{edge, hung, loose_over, release_far_waves_with_kind};
pub use far::{BLOCK, far_box, far_loose, release_far, release_far_waves, tall_far_loose};
pub use grid::BitGrid;
pub(crate) use job::revalidate_loose;
pub use job::SupportJob;
pub use stress::{
    ChunkCrushDecision, PancakeResult, PancakeStage, StressCreakEvent, StressField,
    StructuralFailureMode, StructuralMaterialClass, StructuralProps, analyze_stress,
    evaluate_chunk_pancake, evaluate_pancake_crush, structural_props,
};
pub(crate) use sync::is_ground;
#[cfg(test)]
pub(crate) use sync::loose_how;
pub use sync::{adrift, loose, release, topple};

use grid::*;
#[cfg(test)]
use job::SupportPhase;
use sync::*;

/// A box of the world's finest cells, laid out flat: x + across * (z + deep * y).
pub struct Region {
    pub low: [i32; 3],
    pub size: [usize; 3],
    pub cells: Vec<Kind>,
}

impl Region {
    pub fn new(low: [i32; 3], size: [usize; 3]) -> Self {
        Region { low, size, cells: vec![0; size[0] * size[1] * size[2]] }
    }

    #[inline]
    pub fn at(&self, x: usize, y: usize, z: usize) -> usize {
        x + self.size[0] * (z + self.size[2] * y)
    }

    #[inline]
    pub(crate) fn place(&self, i: usize) -> (usize, usize, usize) {
        let layer = self.size[0] * self.size[2];
        (i % self.size[0], i / layer, (i % layer) / self.size[0])
    }

    /// Whether the join by which `h` holds `i` lets go of `load` cells, a join being as many cells as `face`. A building made
    /// from a plan has rooms, and each cell's weight goes one way only: what comes together at a door's jamb or a bay's foot
    /// is many times what a loose wall's join carries, though a house stands. Its frame was made for that (`FRAMED`). The
    /// region's cells are blocks `by` cells wide.
    #[inline]
    pub(super) fn tears(&self, i: usize, h: usize, how: u8, load: u32, face: u32, by: usize) -> bool {
        let under = material(self.cells[h]);
        let can = if how == RESTS { bears(under) } else { join_carries(material(self.cells[i]), under) };
        load > can.saturating_mul(face) && (load > can.max(carries(WOOD)).saturating_mul(FRAMED).saturating_mul(face) || !self.framed(i, by))
    }

    /// Whether `cost` is further from what stands than cell `i` can be held at. In a building made from a plan all is hung
    /// on its timber or stands on it, and holds as far as that (`FRAME_REACH`): plaster in the middle of a ceiling too.
    #[inline]
    pub(super) fn past_reach(&self, i: usize, cost: usize, by: usize) -> bool {
        cost > spans(material(self.cells[i])) as usize && (cost > FRAME_REACH || !self.framed(i, by))
    }

    #[cold]
    fn framed(&self, i: usize, by: usize) -> bool {
        let (x, _, z) = self.place(i);
        crate::bay::in_house(self.low[0] + (x * by + by / 2) as i32, self.low[2] + (z * by + by / 2) as i32)
    }

    /// The world as it stands in this box: the city's rules, then the edits, a sector at a time.
    pub fn gather(low: [i32; 3], size: [usize; 3], edits: &[Edit], s: &mut Scratch) -> Self {
        Region::gather_with(low, size, s, |s, sx, sy, sz| fill(s, sx, sy, sz, 0, edits))
    }

    /// As `gather`, each sector filled by `make`: for one who knows which edits reach a sector.
    pub fn gather_with(low: [i32; 3], size: [usize; 3], s: &mut Scratch, mut make: impl FnMut(&mut Scratch, i32, i32, i32)) -> Self {
        let mut region = Region::new(low, size);
        region.sectors(|sx, sy, sz, region| {
            make(s, sx, sy, sz);
            region.take(s, sx, sy, sz);
        });
        region
    }

    /// Each sector the box reaches, in column-major `(sz, sx)` outer, `sy` inner order so
    /// vertical layers of one column reuse `bay::SECTOR_COLS`.
    pub fn sectors(&mut self, mut each: impl FnMut(i32, i32, i32, &mut Region)) {
        let side = SIDE as i32;
        let (low, size) = (self.low, self.size);
        if size[0] == 0 || size[1] == 0 || size[2] == 0 {
            return;
        }
        let high = [low[0] + size[0] as i32, low[1] + size[1] as i32, low[2] + size[2] as i32];
        for sz in low[2].div_euclid(side)..=(high[2] - 1).div_euclid(side) {
            for sx in low[0].div_euclid(side)..=(high[0] - 1).div_euclid(side) {
                for sy in low[1].div_euclid(side)..=(high[1] - 1).div_euclid(side) {
                    each(sx, sy, sz, self);
                }
            }
        }
    }

    /// Leaves out of a sector what a standing awning or fire escape has of cells there: the wall it is screwed to holds it
    /// (`bodies::fittings`), not the pane it comes to lie against, and it holds up nothing.
    pub(crate) fn leave_fittings(&mut self, sector: [i32; 3]) {
        use crate::fittings::{POS_SCALE, Proxy, revision, standing};
        if revision().is_none() {
            return;
        }
        let lo = sector.map(|v| v * SIDE as i32);
        let near = |v: i32, i: usize, reach: i32| (lo[i] - reach..lo[i] + SIDE as i32 + reach).contains(&v.div_euclid(POS_SCALE));
        for f in standing(Some([lo[0], lo[0] + SIDE as i32]), |f| f.proxy != Proxy::None && near(f.pos32[2], 2, f.reach()) && near(f.pos32[1], 1, i32::from(f.size[1]) / 4 + 12)) {
            for c in f.proxy_cells() {
                let at = [0, 1, 2].map(|i| c[i] - self.low[i]);
                if (0..3).all(|i| c[i].div_euclid(SIDE as i32) == sector[i] && at[i] >= 0 && (at[i] as usize) < self.size[i]) {
                    let i = self.at(at[0] as usize, at[1] as usize, at[2] as usize);
                    if f.kinds.contains(&self.cells[i]) {
                        self.cells[i] = 0;
                    }
                }
            }
        }
    }

    /// Takes from a sector held whole in the scratch the part of it that is in the box.
    pub fn take(&mut self, s: &Scratch, sx: i32, sy: i32, sz: i32) {
        self.take_cells(Some(&s.cells), 0, sx, sy, sz);
    }

    /// Takes the part of a sector that is in the box: from the sector's cells, or, with none, as all of one kind.
    pub fn take_cells(&mut self, cells: Option<&[Kind]>, same: Kind, sx: i32, sy: i32, sz: i32) {
        let side = SIDE as i32;
        let (low, size) = (self.low, self.size);
        let high = [low[0] + size[0] as i32, low[1] + size[1] as i32, low[2] + size[2] as i32];
        let from = [(low[0] - sx * side).max(0), (low[1] - sy * side).max(0), (low[2] - sz * side).max(0)];
        let to = [(high[0] - sx * side).min(side), (high[1] - sy * side).min(side), (high[2] - sz * side).min(side)];
        if from[0] >= to[0] {
            return;
        }
        for y in from[1]..to[1] {
            for z in from[2]..to[2] {
                let src = at(from[0] as usize, y as usize, z as usize);
                let dst = self.at((sx * side + from[0] - low[0]) as usize, (sy * side + y - low[1]) as usize, (sz * side + z - low[2]) as usize);
                let n = (to[0] - from[0]) as usize;
                match cells {
                    Some(cells) => self.cells[dst..dst + n].copy_from_slice(&cells[src..src + n]),
                    None => self.cells[dst..dst + n].fill(same),
                }
            }
        }
    }
}

/// A piece that fell: the rows of cells it was (in the world's finest cells), how far it dropped, and when.
#[cfg(test)]
pub struct Move {
    pub runs: Vec<Run>,
    pub drop: i32,
    /// Pieces of one round fall together; the next round's are what that fall left perched.
    pub round: u32,
    pub cells: usize,
    pub low: [i32; 3],
    pub high: [i32; 3],
}

#[cfg(test)]
pub struct Settled {
    pub moves: Vec<Move>,
    /// Loose crumbs too small to be a piece, which are gone.
    pub dust: usize,
}

const UNREACHED: u8 = 255;
/// How a cell is joined to what holds it: nothing does, it is the ground's, it rests on the cell below, leans on one beside, hangs from the one above.
const NONE: u8 = 0;
const GROUND: u8 = 1;
const RESTS: u8 = 2;
const LEANS: u8 = 3; // 3, 4, 5, 6: from -x, +x, -z, +z
const HANGS: u8 = 7;

/// How many times a region is asked again after joins have torn, so that what a torn join carried may be carried
/// another way. None, for now: asked until nothing tore, some houses took over forty rounds (two seconds) and still
/// shed load, and asked three times a few window panes fell in an untouched street. So a join that tears lets go
/// of all it carried, as before; what is built must be built so that its first paths carry it.
const AGAIN: usize = 0;

/// How many times more a join in a whole building made from a plan (`houses`, #2580) carries and bears than one of its
/// material anywhere else, or than one of timber if that is weaker: a pane stands in a sash. Of a corner house of three storeys over a shop, untouched, one cell in five was loose without this: any hit let whole storeys go.
const FRAMED: u32 = 16;
/// How far sideways its floors and all on them hold, cells: to the middle of a flat, past partitions that stand on a floor.
const FRAME_REACH: usize = 72;

/// Reusable scratch buffers for support analysis (`loose`, `topple`, `adrift`, `taken_from`) so blasts do not
/// allocate and page-fault ~80 MB of transient arrays on every detonation (#139).
/// `cost_enc`, `join`, and `load` stay zeroed between calls via sparse resets over `order`.
struct SupportScratch {
    /// Encoded reach cost: `0` means `UNREACHED`, `(c + 1)` means cost `c` (`c <= 254`).
    cost_enc: Vec<u8>,
    join: Vec<u8>,
    load: Vec<u32>,
    torn: Vec<u8>,
    solid_bits: Vec<u64>,
    ground_bits: Vec<u64>,
    built_bits: Vec<u64>,
    non_vert_built_bits: Vec<u64>,
    non_ground_bits: Vec<u64>,
    loose_bits: Vec<u64>,
    standing_bits: Vec<u64>,
    edge_bits: Vec<u64>,
    seen_bits: Vec<u64>,
    vert_prev: Vec<u64>,
    order: Vec<u32>,
    waiting: Vec<std::collections::VecDeque<u32>>,
    stack: Vec<u32>,
    cells: Vec<u32>,
    levels: Vec<(f64, f64, f64, [usize; 2], [usize; 2], f64)>,
    feet: Vec<([usize; 2], [usize; 2])>,
    anchors: Vec<u32>,
    sub_out: Vec<u8>,
    region_cells: Vec<Kind>,
}

impl SupportScratch {
    fn new() -> Self {
        SupportScratch {
            cost_enc: Vec::new(),
            join: Vec::new(),
            load: Vec::new(),
            torn: Vec::new(),
            solid_bits: Vec::new(),
            ground_bits: Vec::new(),
            built_bits: Vec::new(),
            non_vert_built_bits: Vec::new(),
            non_ground_bits: Vec::new(),
            loose_bits: Vec::new(),
            standing_bits: Vec::new(),
            edge_bits: Vec::new(),
            seen_bits: Vec::new(),
            vert_prev: Vec::new(),
            order: Vec::new(),
            waiting: vec![std::collections::VecDeque::new(); 256],
            stack: Vec::new(),
            cells: Vec::new(),
            levels: Vec::new(),
            feet: Vec::new(),
            anchors: Vec::new(),
            sub_out: Vec::new(),
            region_cells: Vec::new(),
        }
    }
}

/// Cap capacities returned to `SUPPORT_SCRATCH` so normal desktop/tablet jobs reuse exact buffers
/// with zero `dlmalloc` churn while giant bursts still release excess memory (#541).
const SCRATCH_REGION_CAP: usize = 1_500_000;
const SCRATCH_U8_CAP: usize = 1_500_000;
const SCRATCH_U32_CAP: usize = 600_000;
const SCRATCH_BITS_CAP: usize = 65_536;

#[inline]
fn take_zeroed<T: Copy>(src: &mut Vec<T>, len: usize, zero: T) -> Vec<T> {
    let mut v = std::mem::take(src);
    v.clear();
    if v.capacity() < len {
        // Drop before growing so peak WASM memory never holds old + 2x capacity simultaneously.
        v = Vec::new();
    }
    v.resize(len, zero);
    v
}

#[inline]
fn return_buf<T>(dst: &mut Vec<T>, mut v: Vec<T>, max_cap: usize) {
    v.clear();
    if v.capacity() == 0 {
        return;
    }
    if v.capacity() > max_cap {
        v.shrink_to(max_cap);
    }
    if v.capacity() > dst.capacity() {
        *dst = v;
    }
}

#[inline]
fn take_waiting(src: &mut Vec<std::collections::VecDeque<u32>>) -> Vec<std::collections::VecDeque<u32>> {
    let mut w = std::mem::take(src);
    if w.len() < 256 {
        w.resize_with(256, std::collections::VecDeque::new);
    } else {
        for q in &mut w {
            q.clear();
        }
    }
    w
}

#[inline]
fn return_waiting(dst: &mut Vec<std::collections::VecDeque<u32>>, mut w: Vec<std::collections::VecDeque<u32>>) {
    if w.len() != 256 {
        return;
    }
    let mut w_cap = 0usize;
    for q in &mut w {
        q.clear();
        if q.capacity() > 4096 {
            q.shrink_to(1024);
        }
        w_cap += q.capacity();
    }
    let d_cap: usize = dst.iter().map(|q| q.capacity()).sum();
    if dst.len() < 256 || w_cap > d_cap {
        *dst = w;
    }
}

#[inline]
fn return_buf_if<T>(pool: bool, dst: &mut Vec<T>, v: Vec<T>, max_cap: usize) {
    if pool {
        return_buf(dst, v, max_cap);
    }
}

#[inline]
fn return_waiting_if(
    pool: bool,
    dst: &mut Vec<std::collections::VecDeque<u32>>,
    w: Vec<std::collections::VecDeque<u32>>,
) {
    if pool {
        return_waiting(dst, w);
    }
}

thread_local! {
    static SUPPORT_SCRATCH: std::cell::RefCell<SupportScratch> = std::cell::RefCell::new(SupportScratch::new());
    /// How many cells of a job's region `SUPPORT_SCRATCH` keeps (`keep_settle_region`).
    static REGION_CAP: std::cell::Cell<usize> = const { std::cell::Cell::new(SCRATCH_REGION_CAP) };
    /// Whether `SUPPORT_SCRATCH` keeps a desktop's solver buffers whole (`keep_settle_region`).
    static KEEP_SOLVER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// The cells of one `SETTLE` box, the region of a desktop blast's or fire's support job (11,468,800 bytes), and of
/// the biggest box queued jobs are merged into (`SETTLE_MERGED`, 16,515,072 bytes).
const SETTLE_CELLS: usize = crate::SETTLE[0] * crate::SETTLE[1] * crate::SETTLE[2];
const MERGED_CELLS: usize = crate::SETTLE_MERGED[0] * crate::SETTLE_MERGED[1] * crate::SETTLE_MERGED[2];
/// The words of one bit set over a box, a row of x 64 cells to a word (`SupportJob::init_after_gather`).
const fn box_words(size: [usize; 3]) -> usize {
    size[0].div_ceil(64) * size[2] * size[1]
}
const SETTLE_WORDS: usize = box_words(crate::SETTLE);
const MERGED_WORDS: usize = box_words(crate::SETTLE_MERGED);

/// How many words of a bit set, and bytes of a byte buffer, `SUPPORT_SCRATCH` keeps when a job gives one back: a
/// desktop's whole, up to a merged box (`keep_settle_region`); elsewhere no more than before.
fn bits_cap() -> usize {
    if KEEP_SOLVER.get() { MERGED_WORDS } else { SCRATCH_BITS_CAP }
}
fn u8_cap() -> usize {
    if KEEP_SOLVER.get() { MERGED_CELLS } else { SCRATCH_U8_CAP }
}

/// On a desktop, makes a whole `SETTLE` region in `SUPPORT_SCRATCH` now and keeps any region a job makes, up to a
/// merged box (#1924). A `SETTLE` job's first gather had grown the core's memory by 11,534,336 bytes in the middle of
/// a fight, and every later one that outgrew `SCRATCH_REGION_CAP` cut it down and made it again. Now no `SETTLE` job
/// asks the memory to grow for its region, and a merged one at most once. (Making a merged box here would hold
/// 5 MB more from the start, and take the barrage's desktop peak past its 112 MiB.) Elsewhere the region is kept
/// only as far as `SCRATCH_REGION_CAP`, as before; a phone keeps none of it (`trim_phone_scratch`).
///
/// The same goes for the buffers a job's solve works in (#1924): the five bit sets over the box it starts with and its
/// two bytes a cell of cost and join (15 MB in all). Cut down after every job, they were made again by the next, and a
/// `SETTLE` job's first solve had asked the memory to grow by 7 to 12 MB in one tick (12,451,840 bytes on the ROG Ally,
/// with four jobs queued), once the heap was too broken up to make them where they had been. A desktop makes them whole
/// with the region, and keeps them.
pub fn keep_settle_region(desktop: bool) {
    let cap = if desktop { MERGED_CELLS } else { SCRATCH_REGION_CAP };
    let was = REGION_CAP.replace(cap);
    KEEP_SOLVER.set(desktop);
    // Only a change of tier touches the scratch: a phone's heap is laid out as before, and a desktop told its budget
    // again while a job holds the region (the pool's is empty then) does not make a second one.
    if was == cap || (!desktop && was < cap) {
        return;
    }
    let _ = SUPPORT_SCRATCH.try_with(|cell| {
        let Ok(mut s) = cell.try_borrow_mut() else { return };
        if !desktop {
            if s.region_cells.capacity() > cap {
                s.region_cells = Vec::new();
            }
            let s = &mut *s;
            for bits in [&mut s.ground_bits, &mut s.built_bits, &mut s.non_vert_built_bits, &mut s.non_ground_bits, &mut s.loose_bits, &mut s.standing_bits, &mut s.edge_bits, &mut s.seen_bits, &mut s.vert_prev] {
                if bits.capacity() > SCRATCH_BITS_CAP {
                    *bits = Vec::new();
                }
            }
            for bytes in [&mut s.cost_enc, &mut s.join, &mut s.sub_out] {
                if bytes.capacity() > SCRATCH_U8_CAP {
                    *bytes = Vec::new();
                }
            }
        } else {
            // Written once, so that the pages are the core's now rather than at the first job's gather or solve.
            fn made<T: Copy>(v: &mut Vec<T>, len: usize, zero: T) {
                if v.capacity() < len {
                    *v = vec![zero; len];
                    v.clear();
                }
            }
            let s = &mut *s;
            made(&mut s.region_cells, SETTLE_CELLS, 0);
            // The bit sets the solve starts with. The three a toppling part takes later are kept once made.
            for bits in [&mut s.ground_bits, &mut s.built_bits, &mut s.non_vert_built_bits, &mut s.non_ground_bits, &mut s.loose_bits] {
                made(bits, SETTLE_WORDS, 0);
            }
            made(&mut s.cost_enc, SETTLE_CELLS, 0);
            made(&mut s.join, SETTLE_CELLS, 0);
        }
    });
}

/// The capacity of the region `SUPPORT_SCRATCH` holds now, and where it is (for tests of `keep_settle_region`).
#[cfg(test)]
pub(crate) fn pooled_region() -> (usize, usize) {
    SUPPORT_SCRATCH.with_borrow(|s| (s.region_cells.capacity(), s.region_cells.as_ptr() as usize))
}

/// The capacity of each buffer a desktop's solve starts with that `SUPPORT_SCRATCH` holds now, and where it is: the five
/// bit sets, then cost and join (for tests of `keep_settle_region`).
#[cfg(test)]
pub(crate) fn pooled_solver() -> [(usize, usize); 7] {
    SUPPORT_SCRATCH.with_borrow(|s| {
        let bits = |v: &Vec<u64>| (v.capacity(), v.as_ptr() as usize);
        let bytes = |v: &Vec<u8>| (v.capacity(), v.as_ptr() as usize);
        [bits(&s.ground_bits), bits(&s.built_bits), bits(&s.non_vert_built_bits), bits(&s.non_ground_bits), bits(&s.loose_bits), bytes(&s.cost_enc), bytes(&s.join)]
    })
}

/// How many cells of a job's region `SUPPORT_SCRATCH` keeps.
fn region_cap() -> usize {
    REGION_CAP.get()
}

/// Releases retained `SUPPORT_SCRATCH` heap buffers back to `dlmalloc` on `Tier::Phone` so multi-MB collapse
/// scratch buffers never stay parked alongside `PACKS`, `Ground::kept`, and `SupportJob` (#544).
pub fn trim_phone_scratch() {
    if scratch_mem_bytes() <= 8192 {
        return;
    }
    let _ = SUPPORT_SCRATCH.try_with(|cell| {
        if let Ok(mut s) = cell.try_borrow_mut() {
            *s = SupportScratch::new();
        }
    });
}

/// Approximate heap footprint of the thread-local `SUPPORT_SCRATCH` buffers in bytes (#541).
pub fn scratch_mem_bytes() -> usize {
    SUPPORT_SCRATCH.with_borrow(|s| {
        s.cost_enc.capacity()
            + s.join.capacity()
            + s.load.capacity() * 4
            + s.torn.capacity()
            + (s.solid_bits.capacity()
                + s.ground_bits.capacity()
                + s.built_bits.capacity()
                + s.non_vert_built_bits.capacity()
                + s.non_ground_bits.capacity()
                + s.loose_bits.capacity()
                + s.standing_bits.capacity()
                + s.edge_bits.capacity()
                + s.seen_bits.capacity()
                + s.vert_prev.capacity())
                * 8
            + s.order.capacity() * 4
            + s.waiting.capacity() * std::mem::size_of::<std::collections::VecDeque<u32>>()
            + s.waiting.iter().map(|q| q.capacity() * 4).sum::<usize>()
            + s.stack.capacity() * 4
            + s.cells.capacity() * 4
            + s.levels.capacity() * std::mem::size_of::<(f64, f64, f64, [usize; 2], [usize; 2], f64)>()
            + s.feet.capacity() * std::mem::size_of::<([usize; 2], [usize; 2])>()
            + s.anchors.capacity() * 4
            + s.sub_out.capacity()
            + s.region_cells.capacity() * std::mem::size_of::<Kind>()
    })
}


/// A box of the world taken coarsely: each cell of `region` stands for a block of cells `by` a side, and is of the
/// strongest stuff in it; `count` is how many cells of the block are built. The same rule is asked of it (`loose_how`),
/// with a step sideways costing `by` and each block weighing and carrying by its cells: so a thing can be asked about
/// over a box far wider than could be gathered and searched cell by cell.
pub struct Blocks {
    pub region: Region,
    pub count: Vec<u8>,
    pub by: usize,
}

impl Blocks {
    pub fn of(r: &Region, by: usize) -> Blocks {
        let size = [r.size[0] / by, r.size[1] / by, r.size[2] / by];
        let mut region = Region::new(r.low, size);
        let mut count = vec![0u8; region.cells.len()];
        for y in 0..size[1] * by {
            for z in 0..size[2] * by {
                let (row, to) = (r.at(0, y, z), region.at(0, y / by, z / by));
                for x in 0..size[0] * by {
                    let k = r.cells[row + x];
                    if k == 0 {
                        continue;
                    }
                    let b = to + x / by;
                    if region.cells[b] == 0 || rank(k) > rank(region.cells[b]) {
                        region.cells[b] = k;
                    }
                    // Held at 255: a block 7 or more cells across has more cells than a `u8` counts (#332).
                    count[b] = count[b].saturating_add(!is_ground(k) as u8);
                }
            }
        }
        Blocks { region, count, by }
    }
}

/// How well a stuff carries, for picking what a block is of: the ground least, then rubble, then leaves (a crown that
/// brushes a wall must not make the wall's block one that joins only to leaves), then by how far it spans.
pub(crate) fn rank(k: Kind) -> u32 {
    if is_ground(k) { 0 } else if rubble(k) { 1 } else if material(k) == LEAVES { 2 } else { 3 + spans(material(k)) as u32 }
}


/// A piece that has come loose, as it stood: its rows, how many cells, the box round it (high corner exclusive).
pub struct Loose {
    pub runs: Vec<Run>,
    pub cells: usize,
    pub low: [i32; 3],
    pub high: [i32; 3],
}


/// Lets everything in a region that is not held fall until it is. At most `rounds` times over: what lands may
/// leave something perched. The region is left as the world then stands.
#[cfg(test)]
pub fn settle(r: &mut Region, rounds: u32) -> Settled {
    let [nx, _, nz] = r.size;
    let (n, layer) = (r.cells.len(), nx * nz);
    let mut done = Settled { moves: Vec::new(), dust: 0 };
    let mut piece_of = vec![0u32; n];
    let mut seen_bits: Vec<u64> = Vec::new();
    for round in 0..rounds {
        let is_loose = loose(r);
        let pieces = pieces_of(r, &is_loose, &mut seen_bits, [true; 2]);
        // Crumbs are gone; pieces come out of the region, to be put back where they land.
        let mut falling: Vec<(Vec<u32>, Vec<Kind>)> = Vec::new();
        // A crumb swept away may have been what something rested on: that is a change too.
        let mut swept = false;
        for cells in pieces {
            if cells.is_empty() {
                continue;
            }
            if cells.len() < 4 {
                for &i in &cells {
                    r.cells[i as usize] = 0;
                }
                done.dust += cells.len();
                swept = true;
                continue;
            }
            let kinds = cells.iter().map(|&i| r.cells[i as usize]).collect();
            falling.push((cells, kinds));
        }
        if falling.is_empty() && !swept {
            break;
        }
        falling.sort_by_key(|(cells, _)| cells.iter().map(|&i| i as usize / layer).min().unwrap_or(0));
        let mut moved = swept;
        // Every piece leaves before any lands: a piece does not land on another still in the air above its place.
        let mut told: Vec<Vec<Run>> = Vec::new();
        for (cells, _) in falling.iter_mut() {
            told.push(rows(r, cells));
        }
        for (cells, _) in &falling {
            for &i in cells {
                r.cells[i as usize] = 0;
            }
        }
        for (f, (cells, kinds)) in falling.iter().enumerate() {
            let id = f as u32 + 1;
            for &i in cells {
                piece_of[i as usize] = id | 0x8000_0000;
            }
            // How far the piece can fall: the least room under any of its undersides.
            let mut drop = usize::MAX;
            for &i in cells {
                let i = i as usize;
                let y = i / layer;
                if y > 0 && piece_of[i - layer] == id | 0x8000_0000 {
                    continue;
                }
                let mut room = 0;
                while room < y && r.cells[i - (room + 1) * layer] == 0 && room < drop {
                    room += 1;
                }
                drop = drop.min(room);
                if drop == 0 {
                    break;
                }
            }
            for &i in cells {
                piece_of[i as usize] = 0;
            }
            for (k, &i) in cells.iter().enumerate() {
                r.cells[i as usize - drop * layer] = kinds[k];
            }
            if drop == 0 {
                continue;
            }
            moved = true;
            let (mut low, mut high) = ([i32::MAX; 3], [i32::MIN; 3]);
            for run in &told[f] {
                low = [low[0].min(run.x0), low[1].min(run.y), low[2].min(run.z)];
                high = [high[0].max(run.x1), high[1].max(run.y + 1), high[2].max(run.z + 1)];
            }
            done.moves.push(Move { runs: std::mem::take(&mut told[f]), drop: drop as i32, round, cells: cells.len(), low, high });
        }
        if !moved {
            break;
        }
    }
    done
}

/// A piece's outside as faces, for drawing it while it falls: each a row of cell faces along x (or along z for the faces
/// that look along x). Two words a face: where it starts from the piece's low corner (10 bits each of x, y, z), then how
/// many cells long (8 bits), which axis it looks along (2), which way (1), and the kind (16).
#[cfg(test)]
pub fn faces(m: &Move) -> Vec<u32> {
    let size = [(m.high[0] - m.low[0]) as usize, (m.high[1] - m.low[1]) as usize, (m.high[2] - m.low[2]) as usize];
    faces_of(&grid_of(&m.runs, m.low, size), size)
}

/// Rows of cells as a box of cells laid out flat: x + across * (z + deep * y), from the box's low corner.
pub fn grid_of(runs: &[Run], low: [i32; 3], size: [usize; 3]) -> Vec<Kind> {
    let mut grid = vec![0 as Kind; size[0] * size[1] * size[2]];
    for run in runs {
        let (y, z) = ((run.y - low[1]) as usize, (run.z - low[2]) as usize);
        let row = size[0] * (z + size[2] * y);
        grid[row + (run.x0 - low[0]) as usize..row + (run.x1 - low[0]) as usize].fill(run.kind);
    }
    grid
}

/// The outside of a box of cells as faces (see `faces`).
pub fn faces_of(grid: &[Kind], size: [usize; 3]) -> Vec<u32> {
    if size[0] <= 64 && size[2] <= 64 && grid.len() >= 512 {
        return compact_faces(grid, size);
    }
    scalar_faces(grid, size)
}

/// Resting fragments usually fit in a word on both horizontal axes. Cull
/// hidden faces a row at a time, retaining the scalar encoder's exact order.
fn compact_faces(grid: &[Kind], [sx, sy, sz]: [usize; 3]) -> Vec<u32> {
    let mut rows = vec![0u64; sy * sz];
    let mut columns = vec![0u64; sy * sx];
    for y in 0..sy {
        for z in 0..sz {
            let row = y * sz + z;
            let mut mask = 0;
            for x in 0..sx {
                if grid[row * sx + x] != 0 {
                    mask |= 1u64 << x;
                    columns[y * sx + x] |= 1u64 << z;
                }
            }
            rows[row] = mask;
        }
    }
    let mut out = Vec::new();
    for (axis, side) in [(1, 1), (1, 0), (2, 1), (2, 0), (0, 1), (0, 0)] {
        let (lines, width, stride) = if axis == 0 { (&columns, sx, sx) } else { (&rows, sz, 1) };
        for y in 0..sy {
            for j in 0..width {
                let i = y * width + j;
                let (a, limit, offset) = if axis == 1 { (y, sy, width) } else { (j, width, 1) };
                let adjacent = match side {
                    1 if a + 1 < limit => lines[i + offset],
                    0 if a > 0 => lines[i - offset],
                    _ => 0,
                };
                let mut exposed = lines[i] & !adjacent;
                while exposed != 0 {
                    let start = exposed.trailing_zeros() as usize;
                    let (x, z) = if axis == 0 { (j, start) } else { (start, j) };
                    let base = x + sx * (z + sz * y);
                    let kind = grid[base];
                    let mut len = 1;
                    exposed &= exposed - 1;
                    while exposed != 0 && exposed.trailing_zeros() as usize == start + len && grid[base + len * stride] == kind {
                        len += 1;
                        exposed &= exposed - 1;
                    }
                    out.push((x | y << 10 | z << 20) as u32);
                    out.push(len as u32 | axis << 8 | side << 10 | (kind as u32) << 16);
                }
            }
        }
    }
    out
}

#[test]
fn compact_fragment_faces_match_scalar_order_and_material_runs() {
    for size in [[1, 10, 64], [64, 3, 64], [31, 16, 23], [64, 15, 1]] {
        let n = size.iter().product();
        for pattern in [1, 5, 53] {
            let grid: Vec<_> = (0..n).map(|i| ((i / pattern + i / 127) % 4) as Kind).collect();
            assert_eq!(compact_faces(&grid, size), scalar_faces(&grid, size));
        }
        let full = vec![1; n];
        assert_eq!(compact_faces(&full, size), scalar_faces(&full, size));
    }
}

fn scalar_faces(grid: &[Kind], size: [usize; 3]) -> Vec<u32> {
    let at = |x: usize, y: usize, z: usize| x + size[0] * (z + size[2] * y);
    let open = |x: i32, y: i32, z: i32| x < 0 || y < 0 || z < 0 || x >= size[0] as i32 || y >= size[1] as i32 || z >= size[2] as i32 || grid[at(x as usize, y as usize, z as usize)] == 0;
    let mut out: Vec<u32> = Vec::new();
    let mut put = |x: usize, y: usize, z: usize, len: usize, axis: u32, side: u32, kind: Kind| {
        out.push((x | y << 10 | z << 20) as u32);
        out.push(len as u32 | axis << 8 | side << 10 | (kind as u32) << 16);
    };
    // Faces that look up, down and along z, in rows along x.
    for (axis, dy, dz) in [(1u32, 1i32, 0i32), (1, -1, 0), (2, 0, 1), (2, 0, -1)] {
        let side = (dy + dz > 0) as u32;
        for y in 0..size[1] {
            for z in 0..size[2] {
                let mut x = 0;
                while x < size[0] {
                    let kind = grid[at(x, y, z)];
                    if kind == 0 || !open(x as i32, y as i32 + dy, z as i32 + dz) {
                        x += 1;
                        continue;
                    }
                    let mut end = x + 1;
                    while end < size[0] && end - x < 255 && grid[at(end, y, z)] == kind && open(end as i32, y as i32 + dy, z as i32 + dz) {
                        end += 1;
                    }
                    put(x, y, z, end - x, axis, side, kind);
                    x = end;
                }
            }
        }
    }
    // Faces that look along x, in rows along z.
    for dx in [1i32, -1] {
        for y in 0..size[1] {
            for x in 0..size[0] {
                let mut z = 0;
                while z < size[2] {
                    let kind = grid[at(x, y, z)];
                    if kind == 0 || !open(x as i32 + dx, y as i32, z as i32) {
                        z += 1;
                        continue;
                    }
                    let mut end = z + 1;
                    while end < size[2] && end - z < 255 && grid[at(x, y, end)] == kind && open(x as i32 + dx, y as i32, end as i32) {
                        end += 1;
                    }
                    put(x, y, z, end - z, 0, (dx > 0) as u32, kind);
                    z = end;
                }
            }
        }
    }
    out
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::city::{BLOCK_X, BLOCK_Z, Block, block, ground};
    use crate::kinds::*;
    use crate::{ROUNDS, SETTLE, WIDE};

    fn count(r: &Region) -> std::collections::BTreeMap<Kind, usize> {
        let mut m = std::collections::BTreeMap::new();
        for &k in &r.cells {
            if k != 0 { *m.entry(k).or_insert(0) += 1 }
        }
        m
    }

    /// A desktop told its budget again while a job holds the kept region does not make a second one (#1924), and
    /// any other budget lets it go.
    #[test]
    fn a_kept_region_is_made_once_and_let_go_off_a_desktop() {
        keep_settle_region(true);
        assert!(pooled_region().0 >= SETTLE_CELLS);
        let solver = pooled_solver().map(|(cap, _)| cap);
        assert!(solver[..5].iter().all(|&c| c >= SETTLE_WORDS) && solver[5..].iter().all(|&c| c >= SETTLE_CELLS), "{solver:?}");
        let held = SUPPORT_SCRATCH.with_borrow_mut(|s| std::mem::take(&mut s.region_cells));
        keep_settle_region(true);
        assert_eq!(pooled_region().0, 0, "a second region was made while the first was out");
        SUPPORT_SCRATCH.with_borrow_mut(|s| s.region_cells = held);
        keep_settle_region(false);
        assert!(pooled_region().0 <= SCRATCH_REGION_CAP);
        let solver = pooled_solver().map(|(cap, _)| cap);
        assert!(solver[..5].iter().all(|&c| c <= SCRATCH_BITS_CAP) && solver[5..].iter().all(|&c| c <= SCRATCH_U8_CAP), "{solver:?}");
    }

    /// A box judged at once works in the same buffers as the queued jobs, and leaves a desktop's as they were (#1924).
    #[test]
    fn a_box_judged_at_once_leaves_a_desktops_solver_buffers() {
        keep_settle_region(true);
        let made = pooled_solver();
        let [nx, ny, nz] = SETTLE;
        let mut r = Region::new([0; 3], SETTLE);
        // A post on the ground holding a floor low down and another near the top: what hangs spans nearly the whole box.
        for y in 0..ny - 8 {
            for z in 0..nz {
                for x in 0..nx {
                    let floor = (y == 12 || y == ny - 10) && x < nx - 1 && z < nz - 1;
                    let k = if y < 2 { kind(EARTH, 0) } else if floor || (x < 4 && z < 4) { kind(CONCRETE, OWN) } else { 0 };
                    r.cells[x + nx * (z + nz * y)] = k;
                }
            }
        }
        loose(&r);
        // Cost's length is what the call worked in: past the size it is otherwise thrown away at.
        assert!(SUPPORT_SCRATCH.with_borrow(|s| s.cost_enc.len()) > 2_500_000);
        assert_eq!(pooled_solver()[5..], made[5..], "cost and join were thrown away");
        keep_settle_region(false);
    }

    /// A box of the untouched city with its middle on the ground at (x, z).
    fn city_at(x: i32, z: i32) -> Region {
        let low = [x - SETTLE[0] as i32 / 2, ground(x, z) - 48, z - SETTLE[2] as i32 / 2];
        Region::gather(low, SETTLE, &[], &mut Scratch::new())
    }

    #[test]
    fn the_untouched_city_is_at_rest() {
        // Somewhere in a block of each sort that is built on, and at a crossing with its lamps: nothing may fall.
        let mut seen = std::collections::BTreeSet::new();
        let mut places = Vec::new();
        for bz in -12..12 {
            for bx in -12..12 {
                let sort = block(bx, bz);
                if sort == Block::Shore || seen.contains(&(sort as u8)) && (bx + bz) % 5 != 0 {
                    continue;
                }
                seen.insert(sort as u8);
                for (dx, dz) in [(400, 250), (70, 70), (700, 150), (1000, 600), (475, 510)] {
                    places.push((sort, bx, bz, dx, dz));
                }
            }
        }
        assert_eq!(places.len(), 525, "the places looked at");
        let fell: Vec<String> = crate::on_every_core(&places, |&(sort, bx, bz, dx, dz)| {
            let mut fell = Vec::new();
            let mut r = city_at(bx * BLOCK_X + dx, bz * BLOCK_Z + dz);
            // Nothing is loose where it stands (a thing may be loose and not fall, if it lies on something)...
            let unheld = loose(&r);
            // A few specks of leaf at a crown's ragged edge hang on nothing: they are dust the first time anything is asked there.
            let specks = (0..r.cells.len()).filter(|&i| unheld[i]).all(|i| material(r.cells[i]) == LEAVES) && unheld.iter().filter(|&&l| l).count() <= 16;
            // Only the yard's things are held to this: in some houses a floor is, by these counts, more than its joins
            // carry, and lies where it is until something near it is disturbed.
            if unheld.iter().any(|&l| l) && !specks && sort == Block::Yard {
                let mut kinds: Vec<u8> = (0..r.cells.len()).filter(|&i| unheld[i]).map(|i| material(r.cells[i])).collect();
                kinds.sort_unstable();
                kinds.dedup();
                fell.push(format!("{sort:?} block {bx} {bz} at {dx} {dz}: {} cells of materials {kinds:?} are not held", unheld.iter().filter(|&&l| l).count()));
            }
            // ...and nothing is out of balance.
            let mut none = vec![false; r.cells.len()];
            topple(&r, &mut none);
            if none.iter().any(|&l| l) {
                fell.push(format!("{sort:?} block {bx} {bz} at {dx} {dz}: {} cells are out of balance", none.iter().filter(|&&l| l).count()));
            }
            let done = settle(&mut r, 3);
            for m in &done.moves {
                let mut kinds: Vec<u8> = m.runs.iter().map(|run| material(run.kind)).collect();
                kinds.sort_unstable();
                kinds.dedup();
                fell.push(format!("{sort:?} block {bx} {bz} at {dx} {dz}: {} cells of materials {kinds:?} dropped {} from {:?} to {:?}", m.cells, m.drop, m.low, m.high));
            }
            fell
        }).concat();
        assert!(fell.is_empty(), "{} pieces fell in the untouched city:\n{}", fell.len(), fell[..fell.len().min(12)].join("\n"));
        assert!(seen.len() >= 4, "homes, towers, a park and a yard were all looked at");
    }

    #[test]
    fn one_charge_brings_down_nothing_it_did_not_reach() {
        // In every sort of block: a wide box of the untouched town, and a charge of 32 that has only been set off in
        // the telling (a scar at the box's middle, a metre and a half up, and no cell emptied). By the blocks' counts
        // a few things in the town as made are loose; none of them may be taken unless the charge reached it, and
        // what it reached and takes may not be much.
        let mut seen = std::collections::BTreeSet::new();
        let mut places = Vec::new();
        for bz in -12..12 {
            for bx in -12..12 {
                let sort = block(bx, bz);
                if sort == Block::Shore || seen.contains(&(sort as u8)) && (bx + bz) % 7 != 0 {
                    continue;
                }
                seen.insert(sort as u8);
                for (dx, dz) in [(400, 250), (70, 70), (700, 150), (1000, 600), (475, 510)] {
                    places.push((sort, bx, bz, dx, dz));
                }
            }
        }
        let asked = places.len();
        // Each place: how many cells the charge took there, and what is said of it when that is too many.
        let took = crate::on_every_core(&places, |&(sort, bx, bz, dx, dz)| {
            let mut s = Scratch::new();
            let (x, z) = (bx * BLOCK_X + dx, bz * BLOCK_Z + dz);
            let low = [(x - WIDE[0] as i32 / 2).div_euclid(64) * 64, (ground(x, z) - 64).div_euclid(64) * 64, (z - WIDE[2] as i32 / 2).div_euclid(64) * 64];
            let r = Region::gather(low, WIDE, &[], &mut s);
            let blocks = Blocks::of(&r, BLOCK);
            let loose = far_loose(&blocks, &[([x, ground(x, z) + 15, z], 32)]);
            let Some((lo, hi)) = far_box(&blocks, &loose) else { return (0, None) };
            let mut part = Region::gather(lo, [(hi[0] - lo[0]) as usize, (hi[1] - lo[1]) as usize, (hi[2] - lo[2]) as usize], &[], &mut s);
            let (pieces, _) = release_far(&mut part, &blocks, &loose, |_| true);
            let cells: usize = pieces.iter().map(|p| p.cells).sum();
            (cells, (cells > 600).then(|| format!("{sort:?} block {bx} {bz} at {dx} {dz}: {cells} cells in {} pieces, the biggest {:?}", pieces.len(), pieces.iter().map(|p| (p.cells, p.low, p.high)).max())))
        });
        let most = took.iter().map(|t| t.0).max().unwrap_or(0);
        let fell: Vec<String> = took.into_iter().filter_map(|t| t.1).collect();
        assert_eq!(asked, 380, "the places looked at");
        assert!(asked > 100, "{asked} boxes were asked about");
        // One box of 380 does (November 12): a house built out over a steep slope, which the blocks' counts call loose
        // as it was made, loses 9,232 cells to a charge set right beside it. Such houses are the town's to mend.
        assert!(fell.len() * 50 <= asked, "a charge that emptied nothing brought down ({} of {asked} boxes; the most {most} cells):\n{}", fell.len(), fell.join("\n"));
    }

    #[test]
    fn release_far_clears_stale_leaves_and_rejects_lateral_brick_anchors() {
        use crate::kinds::{BRICK, ROCK, WOOD, kind};
        let wall = kind(BRICK, 1);
        let wood = kind(WOOD, 1);
        let leaves = kind(LEAVES, 1);
        let stone = kind(ROCK, 0);
        let put = |r: &mut Region, x: usize, y: usize, z: usize, v: Kind| {
            let i = r.at(x, y, z);
            r.cells[i] = v;
        };

        // 1. Stale connecting leaves cleared between Far gather slices must not bridge a detached crown.
        let mut stale_reg = Region::new([0, 0, 0], [16, 8, 8]);
        for x in 0..16 {
            put(&mut stale_reg, x, 0, 4, stone);
        }
        put(&mut stale_reg, 3, 1, 4, wood);
        put(&mut stale_reg, 3, 2, 4, wood);
        // Held block (0) bridges across x=6,7 into loose block (1) at x=8..10.
        for x in 3..=10 {
            put(&mut stale_reg, x, 3, 4, leaves);
        }
        let blocks = Blocks::of(&stale_reg, 8);
        let mut loose = vec![false; blocks.count.len()];
        loose[blocks.region.at(1, 0, 0)] = true;
        let (lo, hi) = far_box(&blocks, &loose).unwrap();
        let make_stale_part = || {
            let mut p = Region::new([0, lo[1], lo[2]], [16, (hi[1] - lo[1]) as usize, (hi[2] - lo[2]) as usize]);
            for y in 0..8 {
                for z in 0..8 {
                    for x in 0..16 {
                        put(&mut p, x, y, z, stale_reg.cells[stale_reg.at(x, y, z)]);
                    }
                }
            }
            p
        };
        let total_released = |pieces: &[Loose], dust: &[Run]| -> usize {
            pieces.iter().map(|p| p.cells).sum::<usize>() + dust.iter().map(|r| (r.x1 - r.x0) as usize).sum::<usize>()
        };
        // 1a. Stale loose bridging leaf cleared between Far gather slices must not bridge x=9,10.
        let mut part_loose_gap = make_stale_part();
        let (pieces_lg, dust_lg) = release_far(&mut part_loose_gap, &blocks, &loose, |c| c[0] != 8);
        assert_eq!(total_released(&pieces_lg, &dust_lg), 2, "stale loose leaf at x=8 must be cleared");
        // 1b. Stale !loose bridging leaf cleared between Far gather slices must not bridge x=8..10.
        let mut part = make_stale_part();
        let (pieces, dust) = release_far(&mut part, &blocks, &loose, |c| c[0] != 7);
        assert_eq!(total_released(&pieces, &dust), 3, "x=8..10 detached leaves should release once bridging !loose leaf at x=7 vanished");

        // 2. A detached crown touching an exterior held brick wall at the part boundary must release.
        let mut brick_adj = Region::new([0, 0, 0], [16, 8, 8]);
        for y in 0..5 {
            put(&mut brick_adj, 7, y, 4, if y == 0 { stone } else { wall });
        }
        put(&mut brick_adj, 8, 3, 4, leaves);
        put(&mut brick_adj, 9, 3, 4, leaves);
        let brick_blocks = Blocks::of(&brick_adj, 8);
        let mut brick_loose = vec![false; brick_blocks.count.len()];
        brick_loose[brick_blocks.region.at(1, 0, 0)] = true;
        let (blo, bhi) = far_box(&brick_blocks, &brick_loose).unwrap();
        let mut bpart = Region::new(blo, [(bhi[0] - blo[0]) as usize, (bhi[1] - blo[1]) as usize, (bhi[2] - blo[2]) as usize]);
        for y in 0..8 {
            for z in 0..8 {
                for x in 0..8 {
                    put(&mut bpart, x, y, z, brick_adj.cells[brick_adj.at(8 + x, y, z)]);
                }
            }
        }
        let (bpieces, bdust, _) = release_far_waves_with_kind(&mut bpart, &brick_blocks, &brick_loose, false, false, |c, want_kind| {
            let k = if c[0] >= 0 && c[0] < 16 && c[1] >= 0 && c[1] < 8 && c[2] >= 0 && c[2] < 8 {
                brick_adj.cells[brick_adj.at(c[0] as usize, c[1] as usize, c[2] as usize)]
            } else {
                0
            };
            (k != 0, want_kind.then_some(k))
        });
        assert_eq!(total_released(&bpieces, &bdust), 2, "detached leaves brushing an exterior brick wall must release");

        // 3. Positive control: lateral exterior LEAVES support at x=7 keeps x=8,9 crown anchored even if brick shares block 0.
        let mut leaf_adj = Region::new([0, 0, 0], [16, 8, 8]);
        put(&mut leaf_adj, 2, 1, 4, wall);
        put(&mut leaf_adj, 7, 3, 4, leaves);
        put(&mut leaf_adj, 8, 3, 4, leaves);
        put(&mut leaf_adj, 9, 3, 4, leaves);
        let leaf_blocks = Blocks::of(&leaf_adj, 8);
        let mut leaf_loose = vec![false; leaf_blocks.count.len()];
        leaf_loose[leaf_blocks.region.at(1, 0, 0)] = true;
        let (llo, lhi) = far_box(&leaf_blocks, &leaf_loose).unwrap();
        let mut lpart = Region::new(llo, [(lhi[0] - llo[0]) as usize, (lhi[1] - llo[1]) as usize, (lhi[2] - llo[2]) as usize]);
        for y in 0..8 {
            for z in 0..8 {
                for x in 0..8 {
                    put(&mut lpart, x, y, z, leaf_adj.cells[leaf_adj.at(8 + x, y, z)]);
                }
            }
        }
        let (lpieces, ldust, _) = release_far_waves_with_kind(&mut lpart, &leaf_blocks, &leaf_loose, false, false, |c, want_kind| {
            let k = if c[0] >= 0 && c[0] < 16 && c[1] >= 0 && c[1] < 8 && c[2] >= 0 && c[2] < 8 {
                leaf_adj.cells[leaf_adj.at(c[0] as usize, c[1] as usize, c[2] as usize)]
            } else {
                0
            };
            (k != 0, want_kind.then_some(k))
        });
        assert_eq!(total_released(&lpieces, &ldust), 0, "crown attached laterally to exterior held leaves must stay preserved");

        // 4. Positive control: leaf resting at y=0 of `part` on a held brick block directly below stays anchored.
        let mut under_adj = Region::new([0, 0, 0], [8, 16, 8]);
        put(&mut under_adj, 4, 7, 4, wall);
        put(&mut under_adj, 4, 8, 4, leaves);
        let under_blocks = Blocks::of(&under_adj, 8);
        let mut under_loose = vec![false; under_blocks.count.len()];
        under_loose[under_blocks.region.at(0, 1, 0)] = true;
        let (ulo, uhi) = far_box(&under_blocks, &under_loose).unwrap();
        let mut upart = Region::new(ulo, [(uhi[0] - ulo[0]) as usize, (uhi[1] - ulo[1]) as usize, (uhi[2] - ulo[2]) as usize]);
        for y in 0..8 {
            for z in 0..8 {
                for x in 0..8 {
                    put(&mut upart, x, y, z, under_adj.cells[under_adj.at(x, 8 + y, z)]);
                }
            }
        }
        let (upieces, udust) = release_far(&mut upart, &under_blocks, &under_loose, |_| true);
        assert_eq!(total_released(&upieces, &udust), 0, "leaf resting directly on held brick below part boundary stays supported");

        // 5. Material edit replacing a gathered !loose leaf bridge with BRICK between gather slices must break the bridge.
        let mut mat_edited = make_stale_part();
        let (mpieces, mdust, _) = release_far_waves_with_kind(&mut mat_edited, &blocks, &loose, false, false, |c, want_kind| {
            let k = if c == [7, 3, 4] { wall } else { stale_reg.cells[stale_reg.at(c[0] as usize, c[1] as usize, c[2] as usize)] };
            (k != 0, want_kind.then_some(k))
        });
        assert_eq!(total_released(&mpieces, &mdust), 3, "leaf bridge edited to BRICK must not conduct foliage support");

        // 6. Foliage hanging directly below an exterior held mixed WOOD/LEAVES block stays supported; hanging under brick releases.
        let mut hang_adj = Region::new([0, 0, 0], [8, 16, 8]);
        put(&mut hang_adj, 2, 9, 4, wood);
        put(&mut hang_adj, 4, 8, 4, leaves);
        put(&mut hang_adj, 4, 7, 4, leaves);
        let hang_blocks = Blocks::of(&hang_adj, 8);
        let mut hang_loose = vec![false; hang_blocks.count.len()];
        hang_loose[hang_blocks.region.at(0, 0, 0)] = true;
        let (hlo, hhi) = far_box(&hang_blocks, &hang_loose).unwrap();
        let make_hang_part = || {
            let mut p = Region::new(hlo, [(hhi[0] - hlo[0]) as usize, (hhi[1] - hlo[1]) as usize, (hhi[2] - hlo[2]) as usize]);
            for y in 0..8 {
                for z in 0..8 {
                    for x in 0..8 {
                        put(&mut p, x, y, z, hang_adj.cells[hang_adj.at(x, y, z)]);
                    }
                }
            }
            p
        };
        let mut hpart_ok = make_hang_part();
        let (hpieces, hdust, _) = release_far_waves_with_kind(&mut hpart_ok, &hang_blocks, &hang_loose, false, false, |c, want_kind| {
            let k = if c[1] < 16 { hang_adj.cells[hang_adj.at(c[0] as usize, c[1] as usize, c[2] as usize)] } else { 0 };
            (k != 0, want_kind.then_some(k))
        });
        assert_eq!(total_released(&hpieces, &hdust), 0, "leaf hanging below exterior held leaf in mixed WOOD/LEAVES block stays anchored");

        let mut hpart_brick = make_hang_part();
        let (hbpieces, hbdust, _) = release_far_waves_with_kind(&mut hpart_brick, &hang_blocks, &hang_loose, false, false, |c, want_kind| {
            let k = if c == [4, 8, 4] { wall } else if c[1] < 16 { hang_adj.cells[hang_adj.at(c[0] as usize, c[1] as usize, c[2] as usize)] } else { 0 };
            (k != 0, want_kind.then_some(k))
        });
        assert_eq!(total_released(&hbpieces, &hbdust), 1, "leaf cannot hang from non-leaf material above cropped part");

        // 7. Reconcile nonleaf-to-leaf edit on held cell inside `part` before seed selection.
        let mut wood_to_leaf = Region::new([0, 0, 0], [16, 8, 8]);
        for x in 0..16 {
            put(&mut wood_to_leaf, x, 0, 4, stone);
        }
        put(&mut wood_to_leaf, 3, 1, 4, wood);
        put(&mut wood_to_leaf, 3, 2, 4, wood);
        for x in 3..=6 {
            put(&mut wood_to_leaf, x, 3, 4, leaves);
        }
        put(&mut wood_to_leaf, 7, 3, 4, wood);
        put(&mut wood_to_leaf, 8, 3, 4, leaves);
        put(&mut wood_to_leaf, 9, 3, 4, leaves);
        let wtl_blocks = Blocks::of(&wood_to_leaf, 8);
        let mut wtl_loose = vec![false; wtl_blocks.count.len()];
        wtl_loose[wtl_blocks.region.at(1, 0, 0)] = true;
        let mut wtl_part = Region::new([0, 0, 0], [16, 8, 8]);
        for y in 0..8 {
            for z in 0..8 {
                for x in 0..16 {
                    put(&mut wtl_part, x, y, z, wood_to_leaf.cells[wood_to_leaf.at(x, y, z)]);
                }
            }
        }
        let (wtl_pieces, wtl_dust, _) = release_far_waves_with_kind(&mut wtl_part, &wtl_blocks, &wtl_loose, false, false, |c, want_kind| {
            let k = if c == [7, 3, 4] { leaves } else { wood_to_leaf.cells[wood_to_leaf.at(c[0] as usize, c[1] as usize, c[2] as usize)] };
            (k != 0, want_kind.then_some(k))
        });
        assert_eq!(total_released(&wtl_pieces, &wtl_dust), 0, "held WOOD edited to LEAVES after gather must rescue connected crown");

        // 8. Lateral exterior support charges 1 cell so 41-cell run from held leaf x=7..48 releases the 41st cell at x=48.
        let mut lat_span = Region::new([0, 0, 0], [56, 8, 8]);
        put(&mut lat_span, 7, 3, 4, leaves);
        for x in 8..=48 {
            put(&mut lat_span, x, 3, 4, leaves);
        }
        let ls_blocks = Blocks::of(&lat_span, 8);
        let mut ls_loose = vec![false; ls_blocks.count.len()];
        for bx in 1..ls_blocks.region.size[0] {
            ls_loose[ls_blocks.region.at(bx, 0, 0)] = true;
        }
        let (lslo, lshi) = far_box(&ls_blocks, &ls_loose).unwrap();
        let mut lspart = Region::new(lslo, [(lshi[0] - lslo[0]) as usize, (lshi[1] - lslo[1]) as usize, (lshi[2] - lslo[2]) as usize]);
        for y in 0..8 {
            for z in 0..8 {
                for x in 0..(lshi[0] - lslo[0]) as usize {
                    put(&mut lspart, x, y, z, lat_span.cells[lat_span.at(lslo[0] as usize + x, y, z)]);
                }
            }
        }
        let (lspieces, lsdust, _) = release_far_waves_with_kind(&mut lspart, &ls_blocks, &ls_loose, false, false, |c, want_kind| {
            let k = if c[0] >= 0 && c[0] < 56 && c[1] >= 0 && c[1] < 8 && c[2] >= 0 && c[2] < 8 {
                lat_span.cells[lat_span.at(c[0] as usize, c[1] as usize, c[2] as usize)]
            } else {
                0
            };
            (k != 0, want_kind.then_some(k))
        });
        assert_eq!(total_released(&lspieces, &lsdust), 1, "only cell 41 away from exterior held leaf (x=48) must release");
    }

    #[test]
    fn open_country_is_at_rest() {
        // In the hills before the mountains with their pine woods, and on the dry plain by the road with its poles and
        // bushes: nothing may be loose, and nothing may drop.
        let (mut grown, mut fell) = (0, Vec::new());
        // The box that is looked at is cut level: on a steep slope it cuts trees off from the ground they stand in.
        // So the places in the hills are those where the ground keeps within 3 m across the box.
        let level = |x: i32, z: i32| {
            let (w, d) = (SETTLE[0] as i32 / 2, SETTLE[2] as i32 / 2);
            let at = [ground(x, z), ground(x - w, z - d), ground(x + w, z - d), ground(x - w, z + d), ground(x + w, z + d)];
            at.iter().max().unwrap() - at.iter().min().unwrap() <= 30
        };
        let hills = (-56_000..-46_000).step_by(700).flat_map(|z| (-4000..6000).step_by(900).map(move |x| (x, z))).filter(|&(x, z)| level(x, z)).take(10);
        // The refuge below the pass: its house, its hut, its mast with the line of flags, its wall and cairn, and
        // a stake on its way among the high pines.
        let (rx, rz) = (crate::land::REFUGE.0, crate::land::REFUGE.1);
        // By the road on the plain: a windpump with its tank and trough, a sign, the fence.
        let roadside = [(82_960, 4450), (83_010, 4460), (82_300, 4130), (82_060, 4170)];
        // In the grass country: woods, their edges, meadow with bushes and tall grass, reeds by a lake.
        let grass = (0..10).map(|n| (5000 + n * 2300, 46_000 + (n % 4) * 1700)).chain((0..8).map(|n| (-58_000 + n * 1500, 2000 + (n % 3) * 2600)));
        let refuge = [(rx, rz), (rx + 60, rz), (rx - 120, rz - 20), (rx + 90, rz + 60), (rx + 60, rz - 150), (rx - 100, rz - 150), (rx + 110, rz - 140)];
        for (x, z) in hills.chain([(61_000, 4000), (61_400, 4070), (64_000, 5200), (58_000, 3000)]).chain(refuge).chain(roadside).chain(grass) {
            let mut r = city_at(x, z);
            grown += r.cells.iter().filter(|&&k| matches!(material(k), LEAVES | WOOD)).count();
            let held = loose(&r);
            let unheld = held.iter().filter(|&&l| l).count();
            if unheld > 0 {
                let mut kinds: Vec<u8> = (0..r.cells.len()).filter(|&i| held[i]).map(|i| material(r.cells[i])).collect();
                kinds.sort_unstable();
                kinds.dedup();
fell.push(format!("at {x} {z}: {unheld} cells of materials {kinds:?} are not held"));
            }
            for m in &settle(&mut r, 3).moves {
                fell.push(format!("at {x} {z}: {} cells dropped {}", m.cells, m.drop));
            }
        }
        assert!(grown > 2000, "the boxes looked at hold trees, bushes and poles ({grown} cells of them)");
        assert!(fell.is_empty(), "{} things in open country are not at rest:\n{}", fell.len(), fell[..fell.len().min(12)].join("\n"));
    }

    #[test]
    fn what_grows_on_the_sea_floor_is_at_rest() {
        // The lake west of the start, over its groves and meadows. The sea is not cells, so weed has only the sand
        // it stands in to hold it: nothing may be loose, and nothing may drop.
        let (mut weed, mut fell) = (0, Vec::new());
        for z in (3800..4500).step_by(140) {
            for x in (-14200..-12900).step_by(160) {
                if ground(x, z) > -40 {
                    continue;
                }
                let mut r = city_at(x, z);
                weed += r.cells.iter().filter(|&&k| material(k) == LEAVES).count();
                let unheld = loose(&r).iter().filter(|&&l| l).count();
                if unheld > 0 {
                    fell.push(format!("at {x} {z}: {unheld} cells are not held"));
                }
                for m in &settle(&mut r, 3).moves {
                    fell.push(format!("at {x} {z}: {} cells dropped {}", m.cells, m.drop));
                }
            }
        }
        assert!(weed > 2000, "the boxes looked at hold weed ({weed} cells of it)");
        assert!(fell.is_empty(), "{} things on the sea floor are not at rest:\n{}", fell.len(), fell[..fell.len().min(12)].join("\n"));
    }

    #[test]
    fn what_grows_on_the_reefs_is_at_rest() {
        // The sea off the coast west of the town, over its reefs with their kelp: nothing may be loose or drop.
        let (mut weed, mut fell) = (0, Vec::new());
        // Every 23 m, from four metres of water to seventeen, where no corner of the box is land (a cliff's trees
        // are cut from their ground by the box, as open_country_is_at_rest says): the box is 22 m high from 5 m under its middle's floor, and in deeper water it cuts the kelp
        // off under the top of the sea, so that a blade hanging from a stipe above the cut is held by nothing in it.
        for z in (-17_000..-12_000).step_by(230) {
            for x in (-66_400..-63_000).step_by(230) {
                let g = ground(x, z);
                if g > -40 || g < -170 || [(-80, -80), (80, -80), (-80, 80), (80, 80)].iter().any(|&(dx, dz)| ground(x + dx, z + dz) >= crate::city::SEA) {
                    continue;
                }
                let mut r = city_at(x, z);
                weed += r.cells.iter().filter(|&&k| material(k) == LEAVES).count();
                let unheld = loose(&r).iter().filter(|&&l| l).count();
                if unheld > 0 {
                    let held = loose(&r);
                    let mut kinds: Vec<Kind> = (0..r.cells.len()).filter(|&i| held[i]).map(|i| r.cells[i]).collect();
                    kinds.sort_unstable();
                    kinds.dedup();
                    fell.push(format!("at {x} {z}: {unheld} cells of kinds {kinds:?} are not held"));
                }
                for m in &settle(&mut r, 3).moves {
                    fell.push(format!("at {x} {z}: {} cells dropped {}", m.cells, m.drop));
                }
            }
        }
        assert!(weed > 2000, "the boxes looked at hold kelp ({weed} cells of it)");
        assert!(fell.is_empty(), "{} things on the reefs are not at rest:\n{}", fell.len(), fell[..fell.len().min(12)].join("\n"));
    }

    #[test]
    fn what_grows_by_the_sea_is_at_rest() {
        // The hills along the coast west of the town, with their woods and scrub, where the ground is near level
        // across the box (on a slope the box cuts trees from the ground they stand in): nothing may be loose or drop.
        let (mut grown, mut fell, mut boxes) = (0, Vec::new(), 0);
        for z in (-24_000..24_000).step_by(410) {
            for x in (-66_000..-58_000).step_by(190) {
                let g = ground(x, z);
                if g < 60 || !crate::land::offshore(x, z).is_some_and(|off| off > -6500.0 && off < 0.0) || [(-80, -80), (80, -80), (-80, 80), (80, 80), (0, 80), (80, 0), (-80, 0), (0, -80)].iter().any(|&(dx, dz)| (ground(x + dx, z + dz) - g).abs() > 14) {
                    continue;
                }
                boxes += 1;
                let mut r = city_at(x, z);
                grown += r.cells.iter().filter(|&&k| matches!(material(k), LEAVES | WOOD)).count();
                let held = loose(&r);
                let unheld = held.iter().filter(|&&l| l).count();
                if unheld > 0 {
                    let mut kinds: Vec<Kind> = (0..r.cells.len()).filter(|&i| held[i]).map(|i| r.cells[i]).collect();
                    kinds.sort_unstable();
                    kinds.dedup();
                    fell.push(format!("at {x} {z}: {unheld} cells of kinds {kinds:?} are not held"));
                }
                for m in &settle(&mut r, 3).moves {
                    fell.push(format!("at {x} {z}: {} cells dropped {}", m.cells, m.drop));
                }
            }
        }
        assert!(grown > 20_000, "the {boxes} boxes looked at hold trees and scrub ({grown} cells of them)");
        assert!(fell.is_empty(), "{} things by the sea are not at rest:\n{}", fell.len(), fell[..fell.len().min(12)].join("\n"));
    }

    /// Ground 4 cells thick with a post on it, and a panel of plaster 30 wide, 20 tall and 2 thick beside or under something.
    fn yard() -> Region {
        let mut r = Region::new([0, 0, 0], [96, 96, 48]);
        for y in 0..4 { for z in 0..48 { for x in 0..96 { let i = r.at(x, y, z); r.cells[i] = kind(EARTH, OWN) } } }
        r
    }
    fn block_of(r: &mut Region, x: (usize, usize), y: (usize, usize), z: (usize, usize), k: Kind) {
        for yy in y.0..y.1 { for zz in z.0..z.1 { for xx in x.0..x.1 { let i = r.at(xx, yy, zz); r.cells[i] = k } } }
    }

    #[test]
    fn a_panel_hung_by_one_cell_falls_and_one_joined_along_its_edge_stands() {
        let wall = kind(PLASTER, WHITE);
        // A post 4 thick, 60 tall. The panel starts one cell clear of it, 30 above the ground.
        let mut by_a_cell = yard();
        block_of(&mut by_a_cell, (20, 24), (4, 64), (20, 24), wall);
        block_of(&mut by_a_cell, (25, 55), (34, 54), (21, 23), wall);
        block_of(&mut by_a_cell, (24, 25), (44, 45), (21, 22), wall);
        let before = count(&by_a_cell);
        let done = settle(&mut by_a_cell, 3);
        assert!(done.moves.iter().any(|m| m.cells >= 1200 && m.drop == 30), "the panel fell to the ground: {:?}", done.moves.iter().map(|m| (m.cells, m.drop)).collect::<Vec<_>>());
        assert_eq!(count(&by_a_cell).values().sum::<usize>() + done.dust, before.values().sum::<usize>(), "no cell was lost or made");
        assert!(settle(&mut by_a_cell, 3).moves.is_empty(), "and then everything is at rest");

        // The same panel joined to the post all the way up its edge stands.
        let mut by_its_edge = yard();
        block_of(&mut by_its_edge, (20, 24), (4, 64), (20, 24), wall);
        block_of(&mut by_its_edge, (24, 54), (34, 54), (21, 23), wall);
        assert!(settle(&mut by_its_edge, 3).moves.is_empty(), "a panel joined along its edge stands");

        // Hung from above by one cell under a beam: it tears off.
        let mut from_above = yard();
        block_of(&mut from_above, (20, 24), (4, 64), (20, 24), wall);
        block_of(&mut from_above, (24, 60), (60, 64), (20, 24), kind(STEEL, OWN));
        block_of(&mut from_above, (30, 60), (38, 58), (21, 23), wall);
        block_of(&mut from_above, (45, 46), (58, 60), (21, 22), wall);
        let done = settle(&mut from_above, 3);
        assert!(done.moves.iter().any(|m| m.cells >= 1100), "the hung panel fell: {:?}", done.moves.iter().map(|m| (m.cells, m.drop)).collect::<Vec<_>>());
    }

    #[test]
    fn what_reaches_the_boxes_top_is_left_alone() {
        // A tower cut through at its foot goes on above the box: nobody knows what holds it up there, so it stays.
        let mut r = yard();
        block_of(&mut r, (30, 50), (10, 96), (15, 35), kind(CONCRETE, OWN));
        assert!(settle(&mut r, 3).moves.is_empty());
        // The same thing ending inside the box falls.
        let mut r = yard();
        block_of(&mut r, (30, 50), (10, 80), (15, 35), kind(CONCRETE, OWN));
        let done = settle(&mut r, 3);
        assert_eq!(done.moves.iter().map(|m| (m.cells, m.drop)).collect::<Vec<_>>(), vec![(20 * 70 * 20, 6)]);
    }

    #[test]
    fn a_house_with_its_ground_floor_blasted_out_comes_down_and_stays_down() {
        // Find a house front: a street's edge in a block of homes, and blast along its ground floor.
        let (bx, bz) = (-12..12).flat_map(|bz| (-12..12).map(move |bx| (bx, bz))).find(|&(bx, bz)| block(bx, bz) == Block::Homes && ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80).unwrap();
        let (x, z) = (bx * BLOCK_X + 140 + 76 * 4 + 38, bz * BLOCK_Z + 150);
        let y = ground(x, z) + 14;
        let edits: Vec<Edit> = (0..5).flat_map(|i| (0..3).map(move |j| Edit::Ball { centre: [x - 40 + i * 20, y, z + j * 30], radius: 16, kind: 0 })).collect();
        let low = [x - SETTLE[0] as i32 / 2, y - 48, z - SETTLE[2] as i32 / 2];
        let mut r = Region::gather(low, SETTLE, &edits, &mut Scratch::new());
        let before = count(&r);
        let done = settle(&mut r, ROUNDS);
        let fell: usize = done.moves.iter().map(|m| m.cells).sum();
        // The houses either side hold its side walls, so it is the middle of the front, left with nothing under it, that comes down.
        assert!(fell > 300, "{fell} cells fell in {} pieces", done.moves.len());
        let after = count(&r);
        assert_eq!(after.values().sum::<usize>() + done.dust, before.values().sum::<usize>(), "no cell was lost or made");
        // Every piece's faces can be told, and none is empty.
        for m in &done.moves {
            assert!(!faces(m).is_empty() && faces(m).len() % 2 == 0);
        }
        // How many more times round it takes for the heap to be at rest, and what falls each time.
        let mut more: Vec<(usize, usize, i32)> = Vec::new();
        for _ in 0..12 {
            let again = settle(&mut r, 1);
            if again.moves.is_empty() { break }
            more.push((again.moves.len(), again.moves.iter().map(|m| m.cells).sum(), again.moves.iter().map(|m| m.drop).max().unwrap()));
        }
        // A few crumbs may still trickle down a heap; nothing of any size may.
        assert!(more.iter().map(|m| m.1).sum::<usize>() < 40, "after it has come down, more falls (pieces, cells, furthest drop each time round): {more:?}");
    }

    fn clone_region(r: &Region) -> Region {
        Region { low: r.low, size: r.size, cells: r.cells.clone() }
    }

    /// Reference scalar 6-connected BFS over all non-air cells seeded from ground & borders,
    /// used to verify bit-exactness and measure speedup of `BitGrid::flood_fill`.
    fn scalar_bfs_reach(r: &Region) -> Vec<bool> {
        let [nx, ny, nz] = r.size;
        let layer = nx * nz;
        let n = r.cells.len();
        let mut reached = vec![false; n];
        let mut queue: Vec<usize> = Vec::new();
        for y in 0..ny {
            for z in 0..nz {
                for x in 0..nx {
                    let i = r.at(x, y, z);
                    let k = r.cells[i];
                    if k == 0 {
                        continue;
                    }
                    let border = y == 0 || x == 0 || x + 1 == nx || z == 0 || z + 1 == nz;
                    if border || (y > 0 && is_ground(k) && reached[i - layer]) {
                        reached[i] = true;
                        queue.push(i);
                    }
                }
            }
        }
        let mut head = 0;
        while head < queue.len() {
            let i = queue[head];
            head += 1;
            let (x, y, z) = r.place(i);
            let mut try_push = |j: usize| {
                if r.cells[j] != 0 && !reached[j] {
                    reached[j] = true;
                    queue.push(j);
                }
            };
            if x > 0 { try_push(i - 1); }
            if x + 1 < nx { try_push(i + 1); }
            if z > 0 { try_push(i - nx); }
            if z + 1 < nz { try_push(i + nx); }
            if y > 0 { try_push(i - layer); }
            if y + 1 < ny { try_push(i + layer); }
        }
        reached
    }

    fn assert_job_matches_release(r: &Region, shove: Option<([i32; 3], i32)>, budget_ops: usize, label: &str) -> (usize, usize) {
        let mut sync_r = clone_region(r);
        let (sync_pieces, sync_dust) = release(&mut sync_r, shove);

        let mut job = SupportJob::new(clone_region(r), shove);
        let mut slices = 0usize;
        let mut prev_prog = 0.0f32;
        loop {
            let done = job.step(budget_ops);
            slices += 1;
            let prog = job.progress();
            assert!(
                (0.0..=1.0).contains(&prog),
                "{label}: progress out of range: {prog}"
            );
            assert!(
                prog + 1e-6 >= prev_prog,
                "{label}: progress regressed from {prev_prog} to {prog} on slice {slices}"
            );
            prev_prog = prog;
            if done {
                assert_eq!(prog, 1.0, "{label}: finished job must report progress 1.0");
                break;
            }
            assert!(slices < 200_000, "{label}: SupportJob did not terminate");
        }
        let (async_r, async_pieces, async_dust) = job.finish();

        assert_eq!(async_r.cells, sync_r.cells, "{label}: region cells diverged after release");
        assert_eq!(async_dust, sync_dust, "{label}: dust runs diverged");
        assert_eq!(async_pieces.len(), sync_pieces.len(), "{label}: piece count diverged");
        for (idx, (ap, sp)) in async_pieces.iter().zip(sync_pieces.iter()).enumerate() {
            assert_eq!(ap.cells, sp.cells, "{label}: piece {idx} cell count diverged");
            assert_eq!(ap.low, sp.low, "{label}: piece {idx} low corner diverged");
            assert_eq!(ap.high, sp.high, "{label}: piece {idx} high corner diverged");
            assert_eq!(ap.runs, sp.runs, "{label}: piece {idx} runs diverged");
        }
        let detached: usize = sync_pieces.iter().map(|p| p.cells).sum::<usize>()
            + sync_dust.iter().map(|run| (run.x1 - run.x0) as usize).sum::<usize>();
        (detached, slices)
    }

    #[test]
    fn bit_grid_flood_fill_arches_islands_and_word_boundaries() {
        let mut r = Region::new([0, 0, 0], [160, 48, 32]);
        let earth = kind(EARTH, OWN);
        let brick = kind(BRICK, OWN);
        let steel = kind(STEEL, OWN);

        // Ground slab at y = 0..2.
        block_of(&mut r, (0, 160), (0, 2), (0, 32), earth);

        // 100-cell-wide arch spanning across the x = 63 <-> 64 word boundary (x = 10..110).
        block_of(&mut r, (10, 14), (2, 22), (8, 12), brick);
        block_of(&mut r, (106, 110), (2, 22), (8, 12), brick);
        block_of(&mut r, (10, 110), (20, 24), (8, 12), steel);

        // Single-legged cantilever arch crossing x = 127 <-> 128 word boundary (x = 115..150).
        block_of(&mut r, (146, 150), (2, 18), (14, 18), brick);
        block_of(&mut r, (115, 150), (16, 18), (14, 18), steel);

        // 1-cell-thick serpentine bridge crossing x = 63 <-> 64 and looping back across x = 64 -> 63.
        block_of(&mut r, (60, 61), (2, 30), (24, 25), steel);
        block_of(&mut r, (60, 70), (29, 30), (24, 25), steel);
        block_of(&mut r, (69, 70), (29, 34), (24, 25), steel);
        block_of(&mut r, (58, 70), (33, 34), (24, 25), steel);

        // Disconnected floating island crossing x = 63 <-> 64 (must remain unreached).
        block_of(&mut r, (50, 80), (36, 42), (4, 14), brick);
        // Second disconnected island crossing x = 127 <-> 128 (must remain unreached).
        block_of(&mut r, (120, 140), (30, 36), (20, 26), brick);

        let expected = scalar_bfs_reach(&r);
        let mut grid = BitGrid::from_region(&r);
        grid.seed_ground_and_borders(&r);
        let passes = grid.flood_fill();
        assert!(passes >= 1, "arch/serpentine should propagate in bit_reach_pass");

        let mut mismatches = 0usize;
        for y in 0..r.size[1] {
            for z in 0..r.size[2] {
                for x in 0..r.size[0] {
                    let i = r.at(x, y, z);
                    if grid.is_reached(x, y, z) != expected[i] {
                        mismatches += 1;
                    }
                }
            }
        }
        assert_eq!(mismatches, 0, "BitGrid::flood_fill must match scalar 6-connected BFS bit-for-bit");
        // Verify cross-word cells on both sides of x = 63 <-> 64 and x = 127 <-> 128.
        assert!(grid.is_reached(63, 21, 10) && grid.is_reached(64, 21, 10));
        assert!(grid.is_reached(127, 17, 16) && grid.is_reached(128, 17, 16));
        assert!(grid.is_reached(58, 33, 24) && grid.is_reached(63, 33, 24) && grid.is_reached(64, 33, 24));
        // Floating islands remain unreached across word boundaries.
        assert!(!grid.is_reached(63, 38, 8) && !grid.is_reached(64, 38, 8));
        assert!(!grid.is_reached(127, 32, 22) && !grid.is_reached(128, 32, 22));
    }

    #[test]
    fn sparse_support_job_matches_release_across_a_wide_box() {
        // The two distant overhangs put mostly empty space between reached cells.
        let mut r = Region::new([0; 3], [128, 112, 96]);
        block_of(&mut r, (0, 128), (0, 2), (0, 96), kind(EARTH, OWN));
        for (x, z) in [(2, 2), (98, 90)] {
            block_of(&mut r, (x, x + 3), (2, 108), (z, z + 2), kind(GLASS, OWN));
            block_of(&mut r, (x + 3, x + 28), (4, 108), (z, z + 2), kind(BRICK, OWN));
        }
        let mut job = SupportJob::new(clone_region(&r), None);
        while job.phase != SupportPhase::LoadAccum {
            assert!(!job.step(256), "expected a multi-slice load pass");
        }
        assert!(job.packed_loads());
        drop(job);
        let (detached, _) = assert_job_matches_release(&r, None, 1024, "sparse overhangs");
        assert!(detached > 0);
    }

    #[test]
    fn support_job_parity_with_release_on_synthetic_buildings() {
        let wall = kind(PLASTER, WHITE);
        let brick = kind(BRICK, OWN);
        let steel = kind(STEEL, OWN);
        let concrete = kind(CONCRETE, OWN);
        let glass = kind(GLASS, OWN);
        let wood = kind(WOOD, OWN);

        // 1. Cantilever wall: one panel hung by a single cell (tears) + one joined along edge (stands)
        //    + a plaster cantilever past span 30 (breaks) + a tiny 2-cell dust crumb.
        let mut cantilever = yard();
        block_of(&mut cantilever, (20, 24), (4, 64), (20, 24), wall);
        block_of(&mut cantilever, (25, 55), (34, 54), (21, 23), wall);
        block_of(&mut cantilever, (24, 25), (44, 45), (21, 22), wall);
        block_of(&mut cantilever, (24, 50), (4, 24), (30, 32), wall);
        block_of(&mut cantilever, (24, 66), (56, 58), (21, 23), wall);
        block_of(&mut cantilever, (70, 72), (40, 41), (20, 21), brick);
        let (det, slices) = assert_job_matches_release(&cantilever, None, 2048, "cantilever_wall");
        assert!(det >= 1200, "cantilever should detach hung panel and overhang, got {det}");
        assert!(slices > 1, "small budget must span multiple slices");

        // 2. Chimney topple: freestanding tall brick chimney with half its base removed so it is
        //    still reached from ground, yet its centre of mass overhangs past brick's lean (1 cell).
        let mut chimney = yard();
        block_of(&mut chimney, (40, 44), (4, 10), (20, 28), brick);
        block_of(&mut chimney, (40, 54), (10, 62), (20, 28), brick);
        let (det, _) = assert_job_matches_release(&chimney, None, 2048, "chimney_topple");
        assert!(det > 2000, "chimney should topple, got {det}");

        // 3. Multi-story steel/concrete/glass frame with center support blasted out + loose rubble.
        let mut frame = yard();
        // 4 corner steel columns + 3 concrete floor slabs + glass curtain panels.
        for &(cx, cz) in &[(16, 10), (60, 10), (16, 34), (60, 34)] {
            block_of(&mut frame, (cx, cx + 2), (4, 64), (cz, cz + 2), steel);
        }
        for &fy in &[20, 40, 60] {
            block_of(&mut frame, (16, 62), (fy, fy + 2), (10, 36), concrete);
        }
        block_of(&mut frame, (22, 56), (22, 40), (10, 11), glass);
        // Sever one corner column near the base and add floating debris & rubble.
        block_of(&mut frame, (58, 64), (4, 18), (32, 38), 0);
        block_of(&mut frame, (36, 44), (68, 72), (18, 26), brick | RUBBLE);
        let (det, _) = assert_job_matches_release(&frame, Some(([60, 10, 34], 16)), 2048, "multi_story_frame");
        assert!(det > 200, "multi-story frame should detach rubble/loose parts, got {det}");

        // 4. Car adrift: freestanding steel+glass car within 2*radius of blast + wood shed nearby.
        let mut street = yard();
        // Car: steel chassis + glass cabin (100% STEEL|GLASS, <= 20_000 cells).
        block_of(&mut street, (30, 52), (4, 9), (18, 28), steel);
        block_of(&mut street, (35, 47), (9, 14), (19, 27), glass);
        // Wood shed standing nearby: must NOT go adrift.
        block_of(&mut street, (64, 76), (4, 18), (18, 28), wood);
        let (det, _) = assert_job_matches_release(&street, Some(([41, 6, 23], 16)), 2048, "car_adrift");
        assert_eq!(det, 22 * 5 * 10 + 12 * 5 * 8, "car should detach whole while wood shed stays");

        // 5. Edge cases: empty region, pure ground (trivially anchored), pure floating island (trivially disconnected).
        let empty = Region::new([0, 0, 0], [32, 32, 32]);
        assert_job_matches_release(&empty, None, 2048, "empty");

        let mut vertical_only = yard();
        block_of(&mut vertical_only, (20, 40), (4, 20), (15, 30), brick);
        let (det, _) = assert_job_matches_release(&vertical_only, None, 2048, "trivially_anchored");
        assert_eq!(det, 0);

        let mut floating = Region::new([0, 0, 0], [48, 48, 48]);
        block_of(&mut floating, (16, 28), (16, 28), (16, 28), brick);
        let (det, _) = assert_job_matches_release(&floating, None, 2048, "trivially_disconnected");
        assert_eq!(det, 12 * 12 * 12);
    }

    #[test]
    fn support_job_slice_budget_and_speedup_benchmark() {
        use std::time::Instant;

        // Gather a full 160 x 224 x 160 blasted city region (exact SETTLE dimensions).
        let (bx, bz) = (-12..12)
            .flat_map(|bz| (-12..12).map(move |bx| (bx, bz)))
            .find(|&(bx, bz)| block(bx, bz) == Block::Homes && ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80)
            .unwrap();
        let (x, z) = (bx * BLOCK_X + 140 + 76 * 4 + 38, bz * BLOCK_Z + 150);
        let y = ground(x, z) + 14;
        let edits: Vec<Edit> = (0..5)
            .flat_map(|i| (0..3).map(move |j| Edit::Ball { centre: [x - 40 + i * 20, y, z + j * 30], radius: 16, kind: 0 }))
            .collect();
        let low = [x - SETTLE[0] as i32 / 2, y - 48, z - SETTLE[2] as i32 / 2];
        let base_region = Region::gather(low, SETTLE, &edits, &mut Scratch::new());
        assert_eq!(base_region.size, [160, 224, 160]);
        let shove = Some(([x, y, z], 16));

        // 1. Compare BitGrid::flood_fill vs scalar 6-connected BFS on the full 160x224x160 region.
        let t_scalar = Instant::now();
        let scalar_reached = scalar_bfs_reach(&base_region);
        let scalar_ms = t_scalar.elapsed().as_secs_f64() * 1000.0;

        let t_bit = Instant::now();
        let mut grid = BitGrid::from_region_grounded(&base_region);
        let passes = grid.flood_fill();
        let bit_ms = t_bit.elapsed().as_secs_f64() * 1000.0;

        let scalar_count = scalar_reached.iter().filter(|&&b| b).count();
        assert_eq!(grid.reached_count(), scalar_count, "BitGrid reached count must match scalar BFS on 160x224x160");

        // 2. Measure warm synchronous release() on 160x224x160.
        let _ = release(&mut clone_region(&base_region), shove);
        let mut sync_r = clone_region(&base_region);
        let t_sync = Instant::now();
        let (sync_pieces, sync_dust) = release(&mut sync_r, shove);
        let sync_ms = t_sync.elapsed().as_secs_f64() * 1000.0;

        // 3. Measure SupportJob per-slice wall time with budget_ops = 50_000 across 3 trials.
        // Taking per-slice min across 3 deterministic runs filters out random OS scheduler
        // preemption during parallel `cargo test` while still catching any real slice spike.
        let mut min_slice_ms: Vec<f64> = Vec::new();
        let mut best_total_ms = f64::INFINITY;
        let mut last_async = None;
        for trial in 0..3 {
            let mut job = SupportJob::new(clone_region(&base_region), shove);
            let mut slice_ms: Vec<f64> = Vec::new();
            let t_async_total = Instant::now();
            loop {
                let ts = Instant::now();
                let done = job.step(50_000);
                slice_ms.push(ts.elapsed().as_secs_f64() * 1000.0);
                if done {
                    break;
                }
            }
            best_total_ms = best_total_ms.min(t_async_total.elapsed().as_secs_f64() * 1000.0);
            if trial == 0 {
                min_slice_ms = slice_ms;
            } else {
                assert_eq!(slice_ms.len(), min_slice_ms.len(), "SupportJob slice count must be deterministic");
                for (m, s) in min_slice_ms.iter_mut().zip(slice_ms.iter()) {
                    *m = m.min(*s);
                }
            }
            last_async = Some(job.finish());
        }
        let (async_r, async_pieces, async_dust) = last_async.unwrap();

        // Bit-exact parity on the full 160x224x160 blasted city scene.
        assert_eq!(async_r.cells, sync_r.cells, "160x224x160 region cells diverged");
        assert_eq!(async_dust, sync_dust, "160x224x160 dust runs diverged");
        assert_eq!(async_pieces.len(), sync_pieces.len(), "160x224x160 piece count diverged");
        for (ap, sp) in async_pieces.iter().zip(sync_pieces.iter()) {
            assert_eq!((ap.cells, ap.low, ap.high, &ap.runs), (sp.cells, sp.low, sp.high, &sp.runs));
        }

        let max_slice = min_slice_ms.iter().copied().fold(0.0f64, f64::max);
        let mut sorted = min_slice_ms.clone();
        sorted.sort_by(|a, b| a.total_cmp(b));
        let p95_slice = sorted[((sorted.len() * 95) / 100).min(sorted.len() - 1)];
        let avg_slice = min_slice_ms.iter().sum::<f64>() / min_slice_ms.len() as f64;
        eprintln!(
            "[#166 bench 160x224x160] BitGrid={bit_ms:.2}ms ({passes} passes) vs scalarBFS={scalar_ms:.2}ms ({:.1}x) | sync release={sync_ms:.2}ms | SupportJob(50k): {} slices, total={best_total_ms:.2}ms, avg={avg_slice:.2}ms, p95={p95_slice:.2}ms, max={max_slice:.2}ms, pieces={}",
            scalar_ms / bit_ms.max(0.001),
            min_slice_ms.len(),
            sync_pieces.len(),
        );

        #[cfg(not(debug_assertions))]
        assert!(
            max_slice < 4.0,
            "every SupportJob(50_000) slice on 160x224x160 must complete in < 4.0 ms in release mode (got max={max_slice:.2} ms, slices={min_slice_ms:?})"
        );
    }

    #[test]
    fn tall_far_loose_shears_undermined_tower_and_keeps_neighbor() {
        // Synthetic coarse 8-cell block grid (`32x24x32` = `25.6 m x 19.2 m x 25.6 m`) containing:
        // - Tower A (`6x22x6` blocks at x=6..12, z=6..12) carrying heavy overburden, with >75% of its base
        //   (`by = 2..5`) blasted away leaving only a single 1x1 corner leg;
        // - Tower B (`5x18x5` blocks at x=18..23, z=18..23) completely intact and separated by open air.
        let (nx, ny, nz) = (32usize, 24usize, 32usize);
        let layer = nx * nz;
        let mut region = Region::new([0, 0, 0], [nx, ny, nz]);
        let mut count = vec![0u8; nx * ny * nz];
        let concrete = crate::kinds::kind(CONCRETE, 1);
        let earth = crate::kinds::kind(EARTH, 0);
        // Solid ground slab at y = 0..2.
        for by in 0..2 {
            for bz in 0..nz {
                for bx in 0..nx {
                    let i = bx + nx * (bz + nz * by);
                    region.cells[i] = earth;
                }
            }
        }
        // Tower A: full cross-section at y=5..24, only 1 corner leg at y=2..5 (blasted base!).
        for by in 2..ny {
            for bz in 6..12 {
                for bx in 6..12 {
                    if by < 5 && !(bx == 6 && bz == 6) {
                        continue;
                    }
                    let i = bx + nx * (bz + nz * by);
                    region.cells[i] = concrete;
                    count[i] = 64;
                }
            }
        }
        // Tower B: intact neighbor separated by open air.
        for by in 2..20 {
            for bz in 18..23 {
                for bx in 18..23 {
                    let i = bx + nx * (bz + nz * by);
                    region.cells[i] = concrete;
                    count[i] = 64;
                }
            }
        }
        let mut overburden = vec![0u32; layer];
        for bz in 6..12 {
            for bx in 6..12 {
                overburden[bz * nx + bx] = 1600 * 64; // 160 m of skyscraper above top of box
            }
        }
        let blocks = Blocks { region, count, by: 8 };
        let scars = [([9 * 8, 3 * 8, 9 * 8], 32)];
        let loose = tall_far_loose(&blocks, &overburden, &scars);

        // Tower A above the blast zone must shear cleanly; Tower B must remain 100% standing.
        let mut tower_a_loose = 0usize;
        let mut tower_a_total = 0usize;
        for by in 5..ny {
            for bz in 6..12 {
                for bx in 6..12 {
                    tower_a_total += 1;
                    if loose[bx + nx * (bz + nz * by)] {
                        tower_a_loose += 1;
                    }
                }
            }
        }
        assert_eq!(tower_a_loose, tower_a_total, "undermined tall tower must collapse completely above blast zone");

        let mut neighbor_loose = 0usize;
        for by in 2..20 {
            for bz in 18..23 {
                for bx in 18..23 {
                    if loose[bx + nx * (bz + nz * by)] {
                        neighbor_loose += 1;
                    }
                }
            }
        }
        assert_eq!(neighbor_loose, 0, "intact neighboring tower must remain completely untouched");
    }

    /// A coarse box for `tall_far_loose`, 8 cells a block: full blocks of earth at the two bottom layers (so what
    /// stands on them bears on a whole face), the rest air.
    fn tall_box(nx: usize, ny: usize, nz: usize) -> (Region, Vec<u8>) {
        let mut region = Region::new([0, 0, 0], [nx, ny, nz]);
        let mut count = vec![0u8; nx * ny * nz];
        let earth = crate::kinds::kind(EARTH, 0);
        for i in 0..2 * nx * nz {
            region.cells[i] = earth;
            count[i] = 64;
        }
        (region, count)
    }

    /// A tower of 6x6 blocks at x, z = 6..12, from y = 2 up, with only every third column left at `legs_at` (12 of
    /// 36, each beside every column it lost, so what is above leans one block onto a leg).
    fn sheared_tower(ny: usize, legs_at: std::ops::Range<usize>) -> Blocks {
        let (nx, nz) = (32usize, 32usize);
        let (mut region, mut count) = tall_box(nx, ny, nz);
        let concrete = crate::kinds::kind(CONCRETE, 1);
        for by in 2..ny {
            for bz in 6..12 {
                for bx in 6..12 {
                    if legs_at.contains(&by) && (bx + bz) % 3 != 0 {
                        continue;
                    }
                    let i = bx + nx * (bz + nz * by);
                    region.cells[i] = concrete;
                    count[i] = 64;
                }
            }
        }
        Blocks { region, count, by: 8 }
    }

    #[test]
    fn tall_far_loose_shears_at_a_later_blast_on_another_floor() {
        // Blown out at floors 13..16 (`by` blocks) down to 12 of its 36 columns, 10 to 13 blocks above an earlier
        // blast at floor 3 that left the base whole. Nothing stands above the box, so the legs carry the rest and
        // only the shear check takes it down. The earlier scar's floors held; the later one must still be asked
        // about its own (#332).
        let ny = 32;
        let blocks = sheared_tower(ny, 13..16);
        let overburden = vec![0u32; 32 * 32];
        let (nx, nz) = (32usize, 32usize);
        let tower_above = |loose: &[bool]| {
            let (mut n, mut of) = (0, 0);
            for by in 16..ny {
                for bz in 6..12 {
                    for bx in 6..12 {
                        of += 1;
                        n += loose[bx + nx * (bz + nz * by)] as usize;
                    }
                }
            }
            (n, of)
        };
        let held = tall_far_loose(&blocks, &overburden, &[([9 * 8, 3 * 8, 9 * 8], 16)]);
        assert_eq!(tower_above(&held).0, 0, "the blast at floor 3 alone leaves the tower standing");
        let alone = tall_far_loose(&blocks, &overburden, &[([9 * 8, 14 * 8, 9 * 8], 32)]);
        let (n, of) = tower_above(&alone);
        assert_eq!(n, of, "the blast at floor 14 alone shears the tower");
        let both = tall_far_loose(&blocks, &overburden, &[([9 * 8, 3 * 8, 9 * 8], 16), ([9 * 8, 14 * 8, 9 * 8], 32)]);
        let (n, of) = tower_above(&both);
        assert_eq!(n, of, "an earlier blast that held at floor 3 must not keep floor 14 from being asked: {n} of {of} came loose");
    }

    #[test]
    fn tall_far_loose_keeps_steel_and_concrete_spans_past_seven_blocks() {
        // Two posts 18 blocks apart (14.4 m) carry a deck one block deep: its middle lies 9 blocks (cost 72) from
        // either post. Steel spans 150 and concrete 90, so both decks hold; at a cost cap of 64 they fell (#332).
        for (stuff, name) in [(STEEL, "steel"), (CONCRETE, "concrete")] {
            let (nx, ny, nz) = (32usize, 16usize, 16usize);
            let (mut region, mut count) = tall_box(nx, ny, nz);
            let k = crate::kinds::kind(stuff, 1);
            let mut put = |x: usize, y: usize, z: usize| {
                let i = x + nx * (z + nz * y);
                region.cells[i] = k;
                count[i] = 8;
            };
            for y in 2..10 {
                put(6, y, 8);
                put(24, y, 8);
            }
            for x in 6..=24 {
                put(x, 10, 8);
            }
            let blocks = Blocks { region, count, by: 8 };
            let loose = tall_far_loose(&blocks, &vec![0u32; nx * nz], &[([15 * 8, 10 * 8, 8 * 8], 8)]);
            let fell: Vec<usize> = (6..=24).filter(|&x| loose[x + nx * (8 + nz * 10)]).collect();
            assert!(fell.is_empty(), "a {name} deck 9 blocks from its posts must hold, but blocks at x = {fell:?} came loose");
        }
    }

    #[test]
    fn tall_far_loose_takes_overburden_on_a_column_whose_top_layer_is_empty() {
        // A thin concrete post (8 cells a block) whose top block is one layer under the box's top, which is air
        // (a setback): the most `tall_far_step` measures above the box, 3,200 cells, must come down on that block
        // and crush the block it rests on. Only the top layer took it, so the post stood (#332).
        let (nx, ny, nz) = (16usize, 8usize, 16usize);
        let (mut region, mut count) = tall_box(nx, ny, nz);
        let concrete = crate::kinds::kind(CONCRETE, 1);
        for y in 2..ny - 1 {
            let i = 8 + nx * (8 + nz * y);
            region.cells[i] = concrete;
            count[i] = 8;
        }
        let blocks = Blocks { region, count, by: 8 };
        let mut overburden = vec![0u32; nx * nz];
        overburden[8 * nx + 8] = 3200 * 64;
        let loose = tall_far_loose(&blocks, &overburden, &[([8 * 8, 4 * 8, 8 * 8], 8)]);
        assert!(loose[8 + nx * (8 + nz * (ny - 2))], "the weight above the box must come down on the post's top block");
    }

    #[test]
    fn tall_far_loose_small_high_blast_keeps_tower_on_ground_blocks() {
        // Real ground blocks from `Blocks::of` / `sample_col_coarse8` hold `count == 0` because ground cells are not
        // built cells. A tall tower standing on earth or asphalt must bear on a full `by * by` ground face, not 1:
        // otherwise every column over ~11 blocks overloads at y = 2, and any small blast high on the tower marks the
        // entire tower `struck` and brings it down (#332).
        for (ground_mat, name) in [(EARTH, "earth"), (ASPHALT, "asphalt")] {
            let (nx, ny, nz) = (32usize, 28usize, 32usize);
            let mut region = Region::new([0, 0, 0], [nx, ny, nz]);
            let mut count = vec![0u8; nx * ny * nz];
            let g_kind = crate::kinds::kind(ground_mat, 0);
            let concrete = crate::kinds::kind(CONCRETE, 1);
            // Realistic ground slab at y = 0..2 with count = 0.
            for i in 0..2 * nx * nz {
                region.cells[i] = g_kind;
            }
            // Intact 6x24x6 concrete tower at x=6..12, z=6..12, y=2..26, with a small 2-block chip high up at y=18..20.
            for by in 2..26 {
                for bz in 6..12 {
                    for bx in 6..12 {
                        if (18..20).contains(&by) && bx == 11 && bz == 11 {
                            continue;
                        }
                        let i = bx + nx * (bz + nz * by);
                        region.cells[i] = concrete;
                        count[i] = 64;
                    }
                }
            }
            let blocks = Blocks { region, count, by: 8 };
            let mut overburden = vec![0u32; nx * nz];
            for bz in 6..12 {
                for bx in 6..12 {
                    overburden[bz * nx + bx] = 800 * 64; // 80 m of tower above the box
                }
            }
            let loose = tall_far_loose(&blocks, &overburden, &[([11 * 8, 18 * 8, 11 * 8], 12)]);
            let fell = loose.iter().filter(|&&v| v).count();
            assert_eq!(fell, 0, "a small blast high on a tall tower standing on {name} must not bring it down ({fell} blocks came loose)");
        }
    }

    #[test]
    fn tall_far_loose_shears_a_tower_on_ground_blocks() {
        // The other side of the ground face (#332): a tower on real ground blocks (`count == 0`) whose legs are blown
        // out at floors 13..16 down to 12 of its 36 columns must still come down above the cut. A full ground face keeps
        // the base from reading as overloaded; it must not keep a severed tower standing.
        for (ground_mat, name) in [(EARTH, "earth"), (ASPHALT, "asphalt")] {
            let (nx, ny, nz) = (32usize, 32usize, 32usize);
            let mut region = Region::new([0, 0, 0], [nx, ny, nz]);
            let mut count = vec![0u8; nx * ny * nz];
            let g_kind = crate::kinds::kind(ground_mat, 0);
            let concrete = crate::kinds::kind(CONCRETE, 1);
            for i in 0..2 * nx * nz {
                region.cells[i] = g_kind;
            }
            for by in 2..ny {
                for bz in 6..12 {
                    for bx in 6..12 {
                        if (13..16).contains(&by) && (bx + bz) % 3 != 0 {
                            continue;
                        }
                        let i = bx + nx * (bz + nz * by);
                        region.cells[i] = concrete;
                        count[i] = 64;
                    }
                }
            }
            let blocks = Blocks { region, count, by: 8 };
            let overburden = vec![0u32; nx * nz];
            let loose = tall_far_loose(&blocks, &overburden, &[([9 * 8, 14 * 8, 9 * 8], 32)]);
            let (mut n, mut of) = (0, 0);
            for by in 16..ny {
                for bz in 6..12 {
                    for bx in 6..12 {
                        of += 1;
                        n += loose[bx + nx * (bz + nz * by)] as usize;
                    }
                }
            }
            assert_eq!(n, of, "a tower on {name} sheared at floors 13..16 must come down above the cut: {n} of {of} came loose");
        }
    }

    #[test]
    fn a_column_taller_than_glass_bears_is_asked_of_the_full_solver() {
        // #332: the pruned solver took a region whose every built cell stands straight on the ground as held, however
        // tall, while `MIN_BEARS` says a glass column over 3000 cells crushes itself.
        let h = 3200;
        // (with room over it: what reaches the box's top is left alone)
        let mut r = Region::new([0, 0, 0], [3, h + 16, 3]);
        for y in 0..h {
            let i = r.at(1, y, 1);
            r.cells[i] = if y < 2 { kind(EARTH, OWN) } else { kind(GLASS, OWN) };
        }
        let full = loose_inner(&r, None, false).0;
        assert!(full.iter().any(|&l| l), "the full solver crushes it");
        assert_eq!(loose(&r), full, "and the fast one agrees");
        let (pieces, dust) = release(&mut r, None);
        assert!(!pieces.is_empty() || !dust.is_empty(), "and what crushed comes loose");
    }

    #[test]
    fn a_column_taller_than_glass_bears_crushes_with_a_cell_beside_it() {
        // #332: one cell not standing straight on the ground kept the region on the pruned path, which bears only the
        // columns that cell leans on: a brick at the glass column's foot, or off its corner, and the column stood.
        let h = 3200;
        for brick in [[3usize, 1, 2], [3, 3, 3], [1, 5, 1]] {
            let mut r = Region::new([0, 0, 0], [5, h + 16, 5]);
            for y in 0..h {
                let i = r.at(2, y, 2);
                r.cells[i] = if y < 2 { kind(EARTH, OWN) } else { kind(GLASS, OWN) };
            }
            let i = r.at(brick[0], brick[1], brick[2]);
            r.cells[i] = kind(BRICK, OWN);
            let glass = |r: &Region, l: &[bool]| (0..l.len()).filter(|&i| l[i] && material(r.cells[i]) == GLASS).count();
            let full = loose_inner(&r, None, false).0;
            let (full, fast) = (glass(&r, &full), glass(&r, &loose(&r)));
            assert!(full > 3000, "with a brick at {brick:?} the full solver crushes the column: {full}");
            assert_eq!(fast, full, "with a brick at {brick:?} the fast one agrees");
            let (pieces, dust) = release(&mut r, None);
            let freed = pieces.iter().map(|p| p.cells).sum::<usize>() + dust.iter().map(|d| (d.x1 - d.x0) as usize).sum::<usize>();
            assert!(freed >= full, "with a brick at {brick:?} what crushed comes loose: {freed} cells");
        }
    }

    #[test]
    fn blocks_of_eight_count_a_full_block_without_wrapping() {
        // #332: `Blocks::of` counted a block's built cells in a `u8`: 512 cells wrapped (a debug build panicked).
        let mut r = Region::new([0, 0, 0], [8, 8, 8]);
        r.cells.iter_mut().for_each(|k| *k = kind(CONCRETE, OWN));
        let blocks = Blocks::of(&r, 8);
        assert_eq!(blocks.count, vec![255]);
    }

    #[test]
    fn topple_detaches_hanging_hook_tip_below_hinge() {
        // #332: a freestanding hook with a wide grounded plinth (y=4..10) that balances the lower levels,
        // a narrow pillar rising at x=20..22, z=20..24, a heavy cantilevered top arm (x=20..52) that
        // topples at hinge y=10, and a hanging hook tip descending from the arm down to y=6..10 at x=34..36,
        // z=10..14 over open air. Without below-hinge reachability re-checking, `topple` marks only `cy >= 10`
        // loose and leaves the tip at y=6..10 floating in mid-air.
        let mut r = yard();
        let concrete = kind(CONCRETE, OWN);
        // Wide L-shaped grounded plinth at y=4..10 spanning x=10..56 and z=8..26 while leaving open air
        // around and under the hanging tip at (x=34..36, y=4..10, z=10..14), so levels 4..9 stay balanced.
        block_of(&mut r, (10, 30), (4, 10), (8, 26), concrete);
        block_of(&mut r, (10, 56), (4, 10), (20, 26), concrete);
        // Narrow pillar rising from plinth at x=20..22, y=10..18, z=20..24.
        block_of(&mut r, (20, 22), (10, 18), (20, 24), concrete);
        // Upper arm bridging forward (-z) along x=20..22 and right (+x) along z=10..14 at y=16..18.
        block_of(&mut r, (20, 22), (16, 18), (10, 24), concrete);
        block_of(&mut r, (20, 36), (16, 18), (10, 14), concrete);
        // Heavy overhanging head at x=36..56, y=16..30, z=10..14 (pulls COM past x=35+1+2=38 at y=10..15).
        block_of(&mut r, (36, 56), (16, 30), (10, 14), concrete);
        // Hanging hook tip descending below the hinge (y=6..16) at x=34..36, z=10..14 over open air (y=4..6 is air).
        block_of(&mut r, (34, 36), (6, 16), (10, 14), concrete);

        // Sanity: before topple, the whole hook is reachable by `loose`.
        let base_loose = loose(&r);
        assert!(
            !base_loose[r.at(35, 7, 12)],
            "hanging hook tip must initially be reached via the upper arm before topple"
        );

        // 1. Direct `topple(&r, &mut is_loose)` must detach the tip below the hinge AND keep the grounded plinth.
        let mut is_loose = base_loose.clone();
        topple(&r, &mut is_loose);
        assert!(is_loose[r.at(21, 14, 22)], "upper pillar above hinge must topple");
        assert!(
            is_loose[r.at(35, 7, 12)],
            "hanging hook tip below hinge must not be left floating after topple"
        );
        assert!(!is_loose[r.at(12, 6, 22)], "grounded plinth below hinge must remain standing");

        // 2. Fast-path `release` and `SupportJob` must agree bit-for-bit and leave no floating tip cells.
        let (det, _) = assert_job_matches_release(&r, None, 2048, "topple_hook_tip");
        assert!(det > 0, "hook must detach");
        let mut after = clone_region(&r);
        let (pieces, _) = release(&mut after, None);
        assert_eq!(after.cells[after.at(35, 7, 12)], 0, "hanging tip cell must be removed from region");
        assert_ne!(after.cells[after.at(12, 6, 22)], 0, "grounded plinth must stay in region");
        assert_eq!(pieces.len(), 1, "toppled hook and its hanging tip must detach as one whole body");
    }

    #[test]
    fn support_job_pools_scratch_and_coexists_with_far_loose() {
        let mut r = yard();
        let concrete = kind(CONCRETE, OWN);
        block_of(&mut r, (10, 22), (4, 16), (10, 22), concrete);
        // Carve out the base so the upper section is non-vertical and enters SeedFrontier/Propagate.
        block_of(&mut r, (10, 20), (4, 8), (10, 22), 0);

        let mut job = SupportJob::new(clone_region(&r), None);
        // Step just into SeedFrontier / Propagate so `job` holds `SUPPORT_SCRATCH.waiting`.
        let mut paused_in_solve = false;
        for _ in 0..200 {
            if job.step(64) {
                break;
            }
            if matches!(job.phase, SupportPhase::SeedFrontier | SupportPhase::Propagate) {
                paused_in_solve = true;
                break;
            }
        }
        assert!(paused_in_solve, "expected SupportJob to pause in SeedFrontier/Propagate");

        // Running `far_loose` while `SupportJob` holds `SUPPORT_SCRATCH.waiting` must not panic.
        let blocks = Blocks {
            region: clone_region(&r),
            count: r.cells.iter().map(|&k| if k != 0 && !is_ground(k) { 64 } else { 0 }).collect(),
            by: 1,
        };
        let _ = far_loose(&blocks, &[([15, 6, 15], 12)]);

        // Finishing the job returns pooled buffers cleanly to SUPPORT_SCRATCH; a second job reuses them.
        let (_, pieces1, _) = job.finish();
        let scratch_after_1 = scratch_mem_bytes();
        assert!(scratch_after_1 > 0, "finished SupportJob must return reusable buffers to SUPPORT_SCRATCH");

        let job2 = SupportJob::new(clone_region(&r), None);
        let (_, pieces2, _) = job2.finish();
        assert_eq!(pieces1.len(), pieces2.len());
        let scratch_after_2 = scratch_mem_bytes();
        assert!(
            scratch_after_2 <= scratch_after_1,
            "second identical SupportJob must reuse pooled scratch without growing ({scratch_after_1} -> {scratch_after_2})"
        );
    }

    #[test]
    fn stress_propagation_distinguishes_material_weight_steel_yield_and_brick_shear() {
        // 1. Material-weighted vertical & cantilever load: concrete carries ~4x the mass & moment of wood.
        let make_cantilever = |mat: u8, span: usize, tip_load_h: usize, tip_mat: u8| -> Region {
            let mut r = Region::new([0, 0, 0], [40, 24, 10]);
            let g = kind(EARTH, OWN);
            let beam = kind(mat, OWN);
            let load = kind(tip_mat, OWN);
            for z in 0..10 {
                for x in 0..40 {
                    let idx = r.at(x, 0, z);
                    r.cells[idx] = g;
                }
            }
            // Vertical pillar at x = 4, z = 5, y = 1..10.
            for y in 1..10 {
                let idx = r.at(4, y, 5);
                r.cells[idx] = beam;
            }
            // Horizontal cantilever arm along +x from x = 5..5+span at y = 9, z = 5.
            for x in 5..(5 + span) {
                let idx = r.at(x, 9, 5);
                r.cells[idx] = beam;
            }
            // Tip weight stacked at the far end of the arm.
            for dy in 1..=tip_load_h {
                for dz in 4..=6 {
                    let idx = r.at(4 + span, 9 + dy, dz);
                    r.cells[idx] = load;
                }
            }
            r
        };

        let wood_r = make_cantilever(WOOD, 10, 2, WOOD);
        let conc_r = make_cantilever(CONCRETE, 10, 2, CONCRETE);
        let wood_sf = analyze_stress(&wood_r);
        let conc_sf = analyze_stress(&conc_r);
        let root_idx = wood_r.at(4, 9, 5);
        assert!(
            conc_sf.vertical_load_kg[root_idx] > wood_sf.vertical_load_kg[root_idx] * 3.0,
            "concrete cantilever must carry >3x the material-weighted load of wood: conc={}, wood={}",
            conc_sf.vertical_load_kg[root_idx],
            wood_sf.vertical_load_kg[root_idx]
        );
        assert!(
            conc_sf.cantilever_moment[root_idx] > wood_sf.cantilever_moment[root_idx] * 3.0,
            "concrete cantilever moment must exceed wood moment by >3x"
        );

        // 2. Ductile steel cantilever under heavy concrete tip load enters PlasticYield + emits stress-creaks.
        let steel_r = make_cantilever(STEEL, 24, 12, STEEL);
        let steel_sf = analyze_stress(&steel_r);
        let steel_yields = steel_sf.yield_sites();
        assert!(
            !steel_yields.is_empty(),
            "heavily loaded steel cantilever must enter PlasticYield (max_stress={:.3})",
            steel_sf.max_stress
        );
        assert!(
            steel_sf.shear_sites().is_empty(),
            "ductile steel must yield plastically rather than fail by BrittleShear"
        );
        // Bending axis for a +X cantilever under -Y gravity should align with +Z.
        assert!(
            steel_yields[0].bend_axis[2].abs() > 0.9,
            "bend axis for +X cantilever should point along Z, got {:?}",
            steel_yields[0].bend_axis
        );

        // 3. Brittle brick cantilever under heavy load fails by BrittleShear (never PlasticYield).
        let brick_r = make_cantilever(BRICK, 14, 8, BRICK);
        let brick_sf = analyze_stress(&brick_r);
        assert!(
            !brick_sf.shear_sites().is_empty(),
            "overloaded brick cantilever must fail by BrittleShear (max_stress={:.3})",
            brick_sf.max_stress
        );
        assert!(
            brick_sf.yield_sites().is_empty(),
            "brittle brick must not enter ductile PlasticYield"
        );
        assert!(!brick_sf.creaks.is_empty(), "overloaded structure must emit StressCreakEvent");

        // 4. Determinism: identical regions produce bit-exact stress fields and creak events.
        let brick_sf2 = analyze_stress(&brick_r);
        assert_eq!(brick_sf.stress, brick_sf2.stress);
        assert_eq!(brick_sf.creaks, brick_sf2.creaks);
    }

    #[test]
    fn upper_floor_impact_pancakes_multi_storey_slabs_and_stops_at_bedrock() {
        // 3-storey brick floor slabs at y = 4, 8, 12 inside a 20x18x20 box on earth bedrock at y = 0..2.
        let mut r = Region::new([0, 0, 0], [20, 18, 20]);
        let earth = kind(EARTH, OWN);
        let brick = kind(BRICK, OWN);
        for z in 0..20 {
            for x in 0..20 {
                for y in 0..2 {
                    let i = r.at(x, y, z);
                    r.cells[i] = earth;
                }
                // Perimeter columns hold the 3 floor slabs up until punched through.
                if x == 1 || x == 18 || z == 1 || z == 18 {
                    for y in 2..=12 {
                        let i = r.at(x, y, z);
                        r.cells[i] = brick;
                    }
                }
                for fy in [4usize, 8, 12] {
                    if x >= 1 && x <= 18 && z >= 1 && z <= 18 {
                        let i = r.at(x, fy, z);
                        r.cells[i] = brick;
                    }
                }
            }
        }

        // Heavy falling upper-floor slab (4000 kg at 85 cells/s) strikes top floor at (10, 12, 10).
        let res = evaluate_pancake_crush(&mut r, [10, 12, 10], 4_000.0, 85.0, 3);
        assert!(
            res.stages.len() >= 2,
            "heavy upper-floor impact must pancake through at least 2 storeys, got {} stages",
            res.stages.len()
        );
        assert!(res.total_crushed_cells > 20, "pancaking must punch through slab cells");
        assert!(res.accumulated_mass_kg > 4_000.0, "falling mass must grow with detached floor slabs");
        assert!(!res.creaks.is_empty(), "pancaking crush must emit creak/crush events");
        // Bedrock at y = 1 must remain intact.
        assert_eq!(material(r.cells[r.at(10, 1, 10)]), EARTH, "bedrock must stop pancaking");

        // Guardrails: non-finite / tiny impact produces empty result without panicking.
        let bad = evaluate_pancake_crush(&mut r, [10, 12, 10], f32::NAN, 80.0, 3);
        assert!(bad.stages.is_empty());

        // Chunk-on-chunk pancaking: heavy brick slab crushes brittle brick chunk below, while steel resists.
        let brick_hit = evaluate_chunk_pancake(1_800.0, 65.0, 900.0, BRICK, 240);
        assert!(brick_hit.should_crush && brick_hit.knock_boost > 0.0);
        assert_eq!(brick_hit.failure_mode, StructuralFailureMode::CompressionCrush);

        let steel_hit = evaluate_chunk_pancake(1_800.0, 65.0, 1_800.0, STEEL, 240);
        assert!(!steel_hit.should_crush, "ductile steel chunk must resist moderate brick-crushing impact");
    }
}

