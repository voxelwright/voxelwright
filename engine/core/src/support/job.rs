//! Incremental time-sliced `SupportJob` state machine (#1499).

use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SupportPhase {
    Gather,
    SeedPack,
    SeedFrontier,
    Propagate,
    LoadAccum,
    ColumnBearing,
    LoadTear,
    MarkUnreached,
    ToppleEdgeFill,
    ToppleScan,
    AdriftScan,
    ExtractPieces,
    Done,
}

/// Incremental, time-sliced support solver producing bit-exact results identical to [`release`].
///
/// Optionally gathers sectors lazily via [`SupportJob::new_deferred`] + [`SupportJob::gather_step`],
/// then advances through `SeedPack` -> `SeedFrontier` -> `Propagate` -> `LoadAccum` -> `ColumnBearing`
/// -> `LoadTear` -> `MarkUnreached` -> `ToppleEdgeFill` -> `ToppleScan` -> `AdriftScan` -> `ExtractPieces`
/// -> `Done` in bounded work budgets via [`SupportJob::step`]. Uses `loose_bits_pruned`'s active
/// non-vertical bounding box and frees phase buffers early to avoid 50+ MB Wasm spikes (#259, #332).
pub struct SupportJob {
    region: Region,
    shove: Option<([i32; 3], i32)>,
    max_bodies: usize,
    edits_gen_at: u64,
    gather_fill_gen: u64,
    active_ny: usize,
    active_n: usize,
    words_x: usize,
    layer_words: usize,
    total_words: usize,
    pack: bool,
    pruned: bool,
    pub(super) phase: SupportPhase,

    // Deferred sector-gathering cursor (column-major: sz outer, sx mid, sy inner).
    gather_sx0: i32,
    gather_sx1: i32,
    gather_sy0: i32,
    gather_sy1: i32,
    gather_sz0: i32,
    gather_sz1: i32,
    gather_sx: i32,
    gather_sy: i32,
    gather_sz: i32,
    gather_done: usize,
    gather_total: usize,
    // Sectors queued for re-gather when a fill/regrow mutation overlaps an active multi-slice Gather (#259).
    repair_sectors: Vec<[i32; 3]>,
    repair_idx: usize,
    repair_rounds: u8,

    ground_bits: Vec<u64>,
    built_bits: Vec<u64>,
    non_vert_built_bits: Vec<u64>,
    non_ground_bits: Vec<u64>,
    loose_bits: Vec<u64>,
    standing_bits: Vec<u64>,
    edge_bits: Vec<u64>,
    seen_bits: Vec<u64>,
    vert_prev: Vec<u64>,

    // Pruned active non-vertical bounding box (`nx0..nx1`, etc.) and 1-cell padded sub-box (`sx0..sx1`).
    nv_count: usize,
    nx0: usize,
    nx1: usize,
    ny0: usize,
    ny1: usize,
    nz0: usize,
    nz1: usize,
    sx0: usize,
    sx1: usize,
    sy0: usize,
    sy1: usize,
    sz0: usize,
    sz1: usize,
    snx: usize,
    sny: usize,
    snz: usize,
    slayer: usize,

    cost_enc: Vec<u8>,
    join: Vec<u8>,
    load: Vec<u32>,
    sub_out: Vec<u8>,
    order: Vec<u32>,
    anchors: Vec<u32>,
    loaded_cols: Vec<u32>,
    waiting: Vec<std::collections::VecDeque<u32>>,

    seed_y: usize,
    seed_z: usize,
    any_built: bool,
    all_vert_supported: bool,
    built_count: usize,

    frontier_pass: u8,
    frontier_word: usize,
    frontier_steps_done: usize,
    frontier_steps_total: usize,
    frontier_y: usize,
    frontier_z: usize,
    frontier_wx: usize,
    frontier_count: usize,

    cur_cost: usize,
    load_idx: usize,
    col_idx: usize,
    tear_idx: usize,

    mark_word: usize,
    mark_steps_done: usize,
    mark_steps_total: usize,
    mark_y: usize,
    mark_z: usize,
    mark_wx: usize,
    any_loose: bool,

    edge_init_word: usize,
    edge_init_y: usize,
    edge_init_z: usize,
    edge_init_wx: usize,
    edge_init_done: bool,
    any_edge_seed: bool,
    any_interior_standing: bool,
    edge_fill_y: usize,
    edge_fill_forward: bool,
    edge_fill_changed: bool,
    edge_fill_layers_done: usize,

    scan_word: usize,
    scan_y: usize,
    scan_z: usize,
    scan_wx: usize,
    in_component: bool,
    any_freestanding: bool,
    stack: Vec<u32>,
    comp_cells: Vec<u32>,
    comp_edge: bool,
    levels: Vec<(f64, f64, f64, [usize; 2], [usize; 2], f64)>,
    feet: Vec<([usize; 2], [usize; 2])>,
    adrift_hard: usize,
    adrift_near: i64,

    pieces: Vec<Loose>,
    dust: Vec<Run>,
    phone: bool,
    crush_tag: u32,
    /// A rehire can recover missing stock cuts, never release rubble again.
    pub(crate) display_only: bool,
    /// Asks what the house would let go had no shop been opened up in it (`Ground::close_walk_ins`, #2504).
    pub(crate) closed: bool,
}

impl SupportJob {
    fn empty_with(region: Region, shove: Option<([i32; 3], i32)>, max_bodies: usize, edits_gen_at: u64) -> Self {
        SupportJob {
            region,
            shove,
            max_bodies,
            edits_gen_at,
            gather_fill_gen: edits_gen_at,
            active_ny: 0,
            active_n: 0,
            words_x: 0,
            layer_words: 0,
            total_words: 0,
            pack: false,
            pruned: false,
            phase: SupportPhase::Done,
            gather_sx0: 0,
            gather_sx1: -1,
            gather_sy0: 0,
            gather_sy1: -1,
            gather_sz0: 0,
            gather_sz1: -1,
            gather_sx: 0,
            gather_sy: 0,
            gather_sz: 0,
            gather_done: 0,
            gather_total: 0,
            repair_sectors: Vec::new(),
            repair_idx: 0,
            repair_rounds: 0,
            ground_bits: Vec::new(),
            built_bits: Vec::new(),
            non_vert_built_bits: Vec::new(),
            non_ground_bits: Vec::new(),
            loose_bits: Vec::new(),
            standing_bits: Vec::new(),
            edge_bits: Vec::new(),
            seen_bits: Vec::new(),
            vert_prev: Vec::new(),
            nv_count: 0,
            nx0: 0,
            nx1: 0,
            ny0: 0,
            ny1: 0,
            nz0: 0,
            nz1: 0,
            sx0: 0,
            sx1: 0,
            sy0: 0,
            sy1: 0,
            sz0: 0,
            sz1: 0,
            snx: 0,
            sny: 0,
            snz: 0,
            slayer: 0,
            cost_enc: Vec::new(),
            join: Vec::new(),
            load: Vec::new(),
            sub_out: Vec::new(),
            order: Vec::new(),
            anchors: Vec::new(),
            loaded_cols: Vec::new(),
            waiting: Vec::new(),
            seed_y: 0,
            seed_z: 0,
            any_built: false,
            all_vert_supported: true,
            built_count: 0,
            frontier_pass: 0,
            frontier_word: 0,
            frontier_steps_done: 0,
            frontier_steps_total: 0,
            frontier_y: 0,
            frontier_z: 0,
            frontier_wx: 0,
            frontier_count: 0,
            cur_cost: 0,
            load_idx: 0,
            col_idx: 0,
            tear_idx: 0,
            mark_word: 0,
            mark_steps_done: 0,
            mark_steps_total: 0,
            mark_y: 0,
            mark_z: 0,
            mark_wx: 0,
            any_loose: false,
            edge_init_word: 0,
            edge_init_y: 0,
            edge_init_z: 0,
            edge_init_wx: 0,
            edge_init_done: false,
            any_edge_seed: false,
            any_interior_standing: false,
            edge_fill_y: 0,
            edge_fill_forward: true,
            edge_fill_changed: false,
            edge_fill_layers_done: 0,
            scan_word: 0,
            scan_y: 0,
            scan_z: 0,
            scan_wx: 0,
            in_component: false,
            any_freestanding: false,
            stack: Vec::new(),
            comp_cells: Vec::new(),
            comp_edge: false,
            levels: Vec::new(),
            feet: Vec::new(),
            adrift_hard: 0,
            adrift_near: i64::MAX,
            pieces: Vec::new(),
            dust: Vec::new(),
            phone: false,
            crush_tag: 0,
            display_only: false,
            closed: false,
        }
    }

    #[inline]
    pub(crate) fn set_phone(&mut self, phone: bool) {
        self.phone = phone;
    }

    #[inline]
    pub(crate) fn set_crush_tag(&mut self, tag: u32) {
        self.crush_tag = tag;
    }

    #[inline]
    pub(crate) fn crush_tag(&self) -> u32 {
        self.crush_tag
    }

    /// Creates a new incremental support job for an already-gathered `region` with optional blast `shove` `(centre, radius)`.
    pub fn new(region: Region, shove: Option<([i32; 3], i32)>) -> Self {
        let mut job = Self::empty_with(region, shove, usize::MAX, 0);
        job.init_after_gather();
        job
    }

    /// Creates a deferred incremental support job covering `[low, low + size)` without allocating
    /// the `Region` or bitsets until [`SupportJob::gather_step`] begins at the head of the queue (#259).
    pub(crate) fn new_deferred(
        low: [i32; 3],
        size: [usize; 3],
        shove: Option<([i32; 3], i32)>,
        max_bodies: usize,
        edits_gen_at: u64,
    ) -> Self {
        let region = Region { low, size, cells: Vec::new() };
        let mut job = Self::empty_with(region, shove, max_bodies, edits_gen_at);
        if size[0] == 0 || size[1] == 0 || size[2] == 0 {
            job.phase = SupportPhase::Done;
            return job;
        }
        let s = SIDE as i32;
        let high = [low[0] + size[0] as i32, low[1] + size[1] as i32, low[2] + size[2] as i32];
        job.gather_sx0 = low[0].div_euclid(s);
        job.gather_sx1 = (high[0] - 1).div_euclid(s);
        job.gather_sy0 = low[1].div_euclid(s);
        job.gather_sy1 = (high[1] - 1).div_euclid(s);
        job.gather_sz0 = low[2].div_euclid(s);
        job.gather_sz1 = (high[2] - 1).div_euclid(s);
        job.gather_sx = job.gather_sx0;
        job.gather_sy = job.gather_sy0;
        job.gather_sz = job.gather_sz0;
        job.gather_total = (job.gather_sx1 - job.gather_sx0 + 1) as usize
            * (job.gather_sy1 - job.gather_sy0 + 1) as usize
            * (job.gather_sz1 - job.gather_sz0 + 1) as usize;
        job.phase = if job.gather_total == 0 { SupportPhase::Done } else { SupportPhase::Gather };
        job
    }

    #[cfg(test)]
    pub(crate) fn phase_name(&self) -> &'static str {
        match self.phase {
            SupportPhase::Gather => "Gather",
            SupportPhase::SeedPack => "SeedPack",
            SupportPhase::SeedFrontier => "SeedFrontier",
            SupportPhase::Propagate => "Propagate",
            SupportPhase::LoadAccum => "LoadAccum",
            SupportPhase::ColumnBearing => "ColumnBearing",
            SupportPhase::LoadTear => "LoadTear",
            SupportPhase::MarkUnreached => "MarkUnreached",
            SupportPhase::ToppleEdgeFill => "ToppleEdgeFill",
            SupportPhase::ToppleScan => "ToppleScan",
            SupportPhase::AdriftScan => "AdriftScan",
            SupportPhase::ExtractPieces => "ExtractPieces",
            SupportPhase::Done => "Done",
        }
    }

    #[inline]
    pub(crate) fn needs_gather(&self) -> bool {
        self.phase == SupportPhase::Gather
    }

    #[inline]
    pub(crate) fn is_unstarted(&self) -> bool {
        self.phase == SupportPhase::Gather && self.gather_done == 0
    }

    #[inline]
    pub(crate) fn low(&self) -> [i32; 3] {
        self.region.low
    }

    #[inline]
    pub(crate) fn size(&self) -> [usize; 3] {
        self.region.size
    }

    #[inline]
    pub(crate) fn shove(&self) -> Option<([i32; 3], i32)> {
        self.shove
    }

    /// Approximate heap footprint of this incremental support job in bytes (#541).
    pub(crate) fn heap_bytes(&self) -> usize {
        self.region.cells.capacity() * std::mem::size_of::<Kind>()
            + self.repair_sectors.capacity() * 12
            + (self.ground_bits.capacity()
                + self.built_bits.capacity()
                + self.non_vert_built_bits.capacity()
                + self.non_ground_bits.capacity()
                + self.loose_bits.capacity()
                + self.standing_bits.capacity()
                + self.edge_bits.capacity()
                + self.seen_bits.capacity()
                + self.vert_prev.capacity())
                * 8
            + self.cost_enc.capacity()
            + self.join.capacity()
            + self.load.capacity() * 4
            + self.sub_out.capacity()
            + (self.order.capacity() + self.anchors.capacity() + self.loaded_cols.capacity() + self.stack.capacity() + self.comp_cells.capacity()) * 4
            + self.waiting.capacity() * std::mem::size_of::<std::collections::VecDeque<u32>>()
            + self.waiting.iter().map(|q| q.capacity() * 4).sum::<usize>()
            + self.pieces.capacity() * std::mem::size_of::<Loose>()
            + self.pieces.iter().map(|p| p.runs.capacity() * std::mem::size_of::<Run>()).sum::<usize>()
            + self.dust.capacity() * std::mem::size_of::<Run>()
    }

    /// Merges an overlapping incoming release box into this job if it has not yet started gathering
    /// (`is_unstarted`) and the union fits within `max_dims`. Returns `true` when merged (#259).
    pub(crate) fn try_merge_unstarted(
        &mut self,
        low: [i32; 3],
        size: [usize; 3],
        shove: Option<([i32; 3], i32)>,
        max_bodies: usize,
        edits_gen_at: u64,
        max_dims: [usize; 3],
        crush_tag: u32,
        closed: bool,
    ) -> bool {
        if self.display_only || self.closed != closed || !self.is_unstarted() || self.crush_tag != crush_tag || size[0] == 0 || size[1] == 0 || size[2] == 0 {
            return false;
        }
        let a0 = self.region.low;
        let a1 = [
            a0[0] + self.region.size[0] as i32,
            a0[1] + self.region.size[1] as i32,
            a0[2] + self.region.size[2] as i32,
        ];
        let b0 = low;
        let b1 = [low[0] + size[0] as i32, low[1] + size[1] as i32, low[2] + size[2] as i32];
        if a0[0] >= b1[0] || b0[0] >= a1[0] || a0[1] >= b1[1] || b0[1] >= a1[1] || a0[2] >= b1[2] || b0[2] >= a1[2] {
            return false;
        }
        let u0 = [a0[0].min(b0[0]), a0[1].min(b0[1]), a0[2].min(b0[2])];
        let u1 = [a1[0].max(b1[0]), a1[1].max(b1[1]), a1[2].max(b1[2])];
        let usize_box = [(u1[0] - u0[0]) as usize, (u1[1] - u0[1]) as usize, (u1[2] - u0[2]) as usize];
        if usize_box[0] > max_dims[0] || usize_box[1] > max_dims[1] || usize_box[2] > max_dims[2] {
            return false;
        }
        // Only merge when the union genuinely saves volume (at least half of the smaller box lies inside the
        // overlap), so corner-grazing boxes never bloat a 112x144x112 box into a 192x224x192 box of cold sectors.
        let a_vol = self.region.size[0].saturating_mul(self.region.size[1]).saturating_mul(self.region.size[2]);
        let b_vol = size[0].saturating_mul(size[1]).saturating_mul(size[2]);
        let u_vol = usize_box[0].saturating_mul(usize_box[1]).saturating_mul(usize_box[2]);
        if u_vol > a_vol.max(b_vol).saturating_add(a_vol.min(b_vol) / 2) {
            return false;
        }
        // Preserve the stronger/wider blast shove (by radius) and the larger body budget so a small
        // fragmenting crush never downgrades a full rigid-body rocket blast (#259).
        let merged_shove = match (self.shove, shove) {
            (Some(a), Some(b)) => Some(if b.1 > a.1 { b } else { a }),
            (a, b) => a.or(b),
        };
        let merged_max = self.max_bodies.max(max_bodies);
        let was_phone = self.phone;
        let was_tag = self.crush_tag;
        *self = Self::new_deferred(u0, usize_box, merged_shove, merged_max, edits_gen_at);
        self.phone = was_phone;
        self.crush_tag = was_tag;
        self.closed = closed;
        true
    }

    #[inline]
    pub(crate) fn max_bodies(&self) -> usize {
        self.max_bodies
    }

    #[inline]
    pub(crate) fn edits_gen_at(&self) -> u64 {
        self.edits_gen_at
    }

    #[inline]
    pub(crate) fn gather_fill_gen(&self) -> u64 {
        self.gather_fill_gen
    }

    #[inline]
    pub(crate) fn can_start_repair(&self) -> bool {
        self.phase == SupportPhase::Gather
            && self.gather_done >= self.gather_total
            && self.repair_idx >= self.repair_sectors.len()
            && self.repair_rounds < 2
    }

    #[inline]
    pub(crate) fn has_repairs(&self) -> bool {
        self.repair_idx < self.repair_sectors.len()
    }

    pub(crate) fn set_repair_sectors(&mut self, sectors: Vec<[i32; 3]>, fill_gen: u64) {
        self.gather_fill_gen = fill_gen;
        if sectors.is_empty() {
            self.repair_sectors.clear();
            self.repair_idx = 0;
        } else {
            self.repair_sectors = sectors;
            self.repair_idx = 0;
            self.repair_rounds = self.repair_rounds.saturating_add(1);
        }
    }

    #[inline]
    pub(crate) fn is_gather_ready_to_finish(&self) -> bool {
        self.phase == SupportPhase::Gather
            && self.gather_done >= self.gather_total
            && self.repair_idx >= self.repair_sectors.len()
    }

    pub(crate) fn finish_gather(&mut self) {
        if self.phase != SupportPhase::Gather {
            return;
        }
        self.repair_sectors = Vec::new();
        self.repair_idx = 0;
        self.init_after_gather();
    }

    #[inline]
    pub(crate) fn sector_box(&self) -> ([i32; 3], [i32; 3]) {
        ([self.gather_sx0, self.gather_sy0, self.gather_sz0], [self.gather_sx1, self.gather_sy1, self.gather_sz1])
    }

    /// Runs one budgeted pass of sector gathering (main column-major pass, plus any queued seam-repair
    /// sectors) into `self.region`, without calling `init_after_gather()` so the caller can inspect
    /// `Ground::recent_mutations` for overlapping fills before transitioning `Gather -> SeedPack` (#259).
    ///
    /// `fill_sector(sx, sy, sz, regather, region)` returns `true` when it performed a cold `fill_of` and
    /// `false` on warm `kept` hits or unedited sky/earth fast-skips. Returns `(pass_complete, cold_used,
    /// fast_used, did_cold_work)`.
    pub(crate) fn gather_pass(
        &mut self,
        cold_budget: usize,
        fast_budget: usize,
        finish_column: bool,
        edit_gen: u64,
        mut fill_sector: impl FnMut(i32, i32, i32, bool, &mut Region) -> bool,
    ) -> (bool, usize, usize, bool) {
        if self.phase != SupportPhase::Gather {
            return (true, 0, 0, false);
        }
        if self.gather_done == 0 {
            let [nx, ny, nz] = self.region.size;
            let need = nx * ny * nz;
            self.region.cells = SUPPORT_SCRATCH.with_borrow_mut(|s| take_zeroed(&mut s.region_cells, need, 0));
            self.edits_gen_at = edit_gen;
            self.gather_fill_gen = edit_gen;
        }
        let cold_cap = cold_budget.max(1);
        let fast_cap = fast_budget.max(1);
        let mut cold_used = 0usize;
        let mut fast_used = 0usize;
        let mut col_was_cold = false;
        while self.gather_done < self.gather_total {
            let (sx, sy, sz) = (self.gather_sx, self.gather_sy, self.gather_sz);
            let is_cold = fill_sector(sx, sy, sz, false, &mut self.region);
            self.gather_done += 1;
            let mut col_done = false;
            self.gather_sy += 1;
            if self.gather_sy > self.gather_sy1 {
                self.gather_sy = self.gather_sy0;
                col_done = true;
                self.gather_sx += 1;
                if self.gather_sx > self.gather_sx1 {
                    self.gather_sx = self.gather_sx0;
                    self.gather_sz += 1;
                }
            }
            if is_cold {
                if finish_column {
                    col_was_cold = true;
                    if col_done {
                        cold_used += 1;
                        col_was_cold = false;
                        if cold_used >= cold_cap {
                            break;
                        }
                    }
                } else {
                    cold_used += 1;
                    if cold_used >= cold_cap {
                        break;
                    }
                }
            } else {
                fast_used += 1;
                if finish_column && col_done && col_was_cold {
                    cold_used += 1;
                    col_was_cold = false;
                    if cold_used >= cold_cap {
                        break;
                    }
                }
                if !col_was_cold && fast_used >= fast_cap {
                    break;
                }
            }
        }
        while self.gather_done >= self.gather_total
            && self.repair_idx < self.repair_sectors.len()
            && cold_used < cold_cap
            && !col_was_cold
            && fast_used < fast_cap
        {
            let [sx, sy, sz] = self.repair_sectors[self.repair_idx];
            let is_cold = fill_sector(sx, sy, sz, true, &mut self.region);
            self.repair_idx += 1;
            if is_cold {
                cold_used += 1;
            } else {
                fast_used += 1;
            }
        }
        let pass_complete = self.gather_done >= self.gather_total && self.repair_idx >= self.repair_sectors.len();
        (pass_complete, cold_used, fast_used, cold_used > 0 || col_was_cold)
    }

    fn init_after_gather(&mut self) {
        let [nx, ny, nz] = self.region.size;
        let layer = nx * nz;
        let active_ny = active_layers(&self.region);
        let active_n = active_ny * layer;
        let words_x = nx.div_ceil(64);
        let layer_words = words_x * nz;
        let total_words = layer_words * active_ny;
        self.active_ny = active_ny;
        self.active_n = active_n;
        self.words_x = words_x;
        self.layer_words = layer_words;
        self.total_words = total_words;
        self.pack = nx <= 1024 && ny <= 4096 && nz <= 1024;
        self.pruned = false;
        if active_n == 0 {
            self.phase = SupportPhase::Done;
            return;
        }
        SUPPORT_SCRATCH.with_borrow_mut(|s| {
            self.ground_bits = take_zeroed(&mut s.ground_bits, total_words, 0);
            self.built_bits = take_zeroed(&mut s.built_bits, total_words, 0);
            self.non_vert_built_bits = take_zeroed(&mut s.non_vert_built_bits, total_words, 0);
            self.non_ground_bits = take_zeroed(&mut s.non_ground_bits, total_words, 0);
            self.loose_bits = take_zeroed(&mut s.loose_bits, total_words, 0);
            self.vert_prev = take_zeroed(&mut s.vert_prev, layer_words, 0);
        });
        self.nv_count = 0;
        self.nx0 = nx;
        self.nx1 = 0;
        self.ny0 = active_ny;
        self.ny1 = 0;
        self.nz0 = nz;
        self.nz1 = 0;
        self.seed_y = 0;
        self.seed_z = 0;
        self.any_built = false;
        self.all_vert_supported = true;
        self.built_count = 0;
        self.phase = SupportPhase::SeedPack;
    }

    #[inline]
    fn to_sub(&self, x: usize, y: usize, z: usize) -> usize {
        (x - self.sx0) + self.snx * ((z - self.sz0) + self.snz * (y - self.sy0))
    }

    // A sparse building can span a five-million-cell box. Only the reached cells
    // and their anchors ever carry weight. For large sparse boxes prefix the
    // load buffer with a mask and a base offset per 32 cells. The rank within
    // the mask gives each cell its own exact u32 load and tear flag.
    fn prepare_loads(&mut self, scratch: &mut Vec<u32>) {
        let volume = self.slayer * self.sny;
        let header = volume.div_ceil(32) * 2;
        let words = header + self.order.len() + self.anchors.len();
        if self.phone || volume <= SCRATCH_U32_CAP || words >= volume {
            self.load = take_zeroed(scratch, volume, 0);
            return;
        }
        self.load = take_zeroed(scratch, words, 0);
        for &raw in self.order.iter().chain(&self.anchors) {
            let (x, y, z) = unpack_xyz(raw);
            let i = self.to_sub(x, y, z);
            self.load[2 * (i >> 5)] |= 1 << (i & 31);
        }
        let mut base = header as u32;
        for pair in self.load[..header].as_chunks_mut::<2>().0 {
            pair[1] = base;
            base += pair[0].count_ones();
        }
        debug_assert_eq!(base as usize, words);
    }

    #[cfg(test)]
    pub(super) fn packed_loads(&self) -> bool {
        self.pruned && !self.load.is_empty() && self.load.len() < self.slayer * self.sny
    }

    #[inline]
    fn load_index(&self, i: usize) -> usize {
        if self.load.len() == self.slayer * self.sny { return i; }
        let block = 2 * (i >> 5);
        let bit = 1u32 << (i & 31);
        debug_assert_ne!(self.load[block] & bit, 0);
        (self.load[block + 1] + (self.load[block] & (bit - 1)).count_ones()) as usize
    }

    #[inline]
    fn advance_word_cursor(word: &mut usize, y: &mut usize, z: &mut usize, wx: &mut usize, words_x: usize, nz: usize) {
        *word += 1;
        *wx += 1;
        if *wx == words_x {
            *wx = 0;
            *z += 1;
            if *z == nz {
                *z = 0;
                *y += 1;
            }
        }
    }

    fn release_solver_buffers(&mut self) {
        if !self.phone {
            let _ = SUPPORT_SCRATCH.try_with(|cell| {
                if let Ok(mut s) = cell.try_borrow_mut() {
                    return_buf(&mut s.vert_prev, std::mem::take(&mut self.vert_prev), bits_cap());
                    return_buf(&mut s.ground_bits, std::mem::take(&mut self.ground_bits), bits_cap());
                    return_buf(&mut s.built_bits, std::mem::take(&mut self.built_bits), bits_cap());
                    return_buf(&mut s.non_vert_built_bits, std::mem::take(&mut self.non_vert_built_bits), bits_cap());
                    return_buf(&mut s.cost_enc, std::mem::take(&mut self.cost_enc), u8_cap());
                    return_buf(&mut s.join, std::mem::take(&mut self.join), u8_cap());
                    return_buf(&mut s.load, std::mem::take(&mut self.load), SCRATCH_U32_CAP);
                    return_buf(&mut s.sub_out, std::mem::take(&mut self.sub_out), u8_cap());
                    return_buf(&mut s.order, std::mem::take(&mut self.order), SCRATCH_U32_CAP);
                    return_buf(&mut s.anchors, std::mem::take(&mut self.anchors), SCRATCH_U32_CAP);
                    return_waiting(&mut s.waiting, std::mem::take(&mut self.waiting));
                }
            });
        }
        self.vert_prev = Vec::new();
        self.ground_bits = Vec::new();
        self.built_bits = Vec::new();
        self.non_vert_built_bits = Vec::new();
        self.cost_enc = Vec::new();
        self.join = Vec::new();
        self.load = Vec::new();
        self.sub_out = Vec::new();
        self.order = Vec::new();
        self.anchors = Vec::new();
        self.loaded_cols = Vec::new();
        self.waiting = Vec::new();
    }

    fn return_all_buffers_to_pool(&mut self) {
        self.release_solver_buffers();
        if !self.phone {
            let _ = SUPPORT_SCRATCH.try_with(|cell| {
                if let Ok(mut s) = cell.try_borrow_mut() {
                    return_buf(&mut s.region_cells, std::mem::take(&mut self.region.cells), region_cap());
                    return_buf(&mut s.non_ground_bits, std::mem::take(&mut self.non_ground_bits), bits_cap());
                    return_buf(&mut s.loose_bits, std::mem::take(&mut self.loose_bits), bits_cap());
                    return_buf(&mut s.standing_bits, std::mem::take(&mut self.standing_bits), bits_cap());
                    return_buf(&mut s.edge_bits, std::mem::take(&mut self.edge_bits), bits_cap());
                    return_buf(&mut s.seen_bits, std::mem::take(&mut self.seen_bits), bits_cap());
                    return_buf(&mut s.stack, std::mem::take(&mut self.stack), SCRATCH_U32_CAP);
                    return_buf(&mut s.cells, std::mem::take(&mut self.comp_cells), SCRATCH_U32_CAP);
                    return_buf(&mut s.levels, std::mem::take(&mut self.levels), 1024);
                    return_buf(&mut s.feet, std::mem::take(&mut self.feet), 4096);
                }
            });
        } else {
            self.region.cells = Vec::new();
            self.non_ground_bits = Vec::new();
            self.loose_bits = Vec::new();
            self.standing_bits = Vec::new();
            self.edge_bits = Vec::new();
            self.seen_bits = Vec::new();
            self.stack = Vec::new();
            self.comp_cells = Vec::new();
            self.levels = Vec::new();
            self.feet = Vec::new();
        }
    }

    fn prepare_topple_edge_fill(&mut self) {
        self.release_solver_buffers();
        SUPPORT_SCRATCH.with_borrow_mut(|s| {
            self.standing_bits = take_zeroed(&mut s.standing_bits, self.total_words, 0);
            self.edge_bits = take_zeroed(&mut s.edge_bits, self.total_words, 0);
        });
        self.edge_init_word = 0;
        self.edge_init_y = 0;
        self.edge_init_z = 0;
        self.edge_init_wx = 0;
        self.edge_init_done = false;
        self.any_edge_seed = false;
        self.any_interior_standing = false;
        self.edge_fill_layers_done = 0;
        self.phase = SupportPhase::ToppleEdgeFill;
    }

    fn prepare_topple_scan(&mut self) {
        let pool = !self.phone;
        SUPPORT_SCRATCH.with_borrow_mut(|s| {
            return_buf_if(pool, &mut s.non_ground_bits, std::mem::take(&mut self.non_ground_bits), bits_cap());
            if self.seen_bits.len() < self.total_words {
                self.seen_bits = take_zeroed(&mut s.seen_bits, self.total_words, 0);
            } else {
                self.seen_bits[..self.total_words].fill(0);
            }
            if self.stack.capacity() == 0 {
                self.stack = std::mem::take(&mut s.stack);
            }
            if self.comp_cells.capacity() == 0 {
                self.comp_cells = std::mem::take(&mut s.cells);
            }
            if self.levels.capacity() == 0 {
                self.levels = std::mem::take(&mut s.levels);
            }
            if self.feet.capacity() == 0 {
                self.feet = std::mem::take(&mut s.feet);
            }
        });
        self.scan_word = 0;
        self.scan_y = 0;
        self.scan_z = 0;
        self.scan_wx = 0;
        self.in_component = false;
        self.any_freestanding = false;
        self.stack.clear();
        self.comp_cells.clear();
        self.levels.clear();
        self.feet.clear();
        self.phase = SupportPhase::ToppleScan;
    }

    fn prepare_extract_pieces(&mut self) {
        let pool = !self.phone;
        SUPPORT_SCRATCH.with_borrow_mut(|s| {
            return_buf_if(pool, &mut s.standing_bits, std::mem::take(&mut self.standing_bits), bits_cap());
            return_buf_if(pool, &mut s.edge_bits, std::mem::take(&mut self.edge_bits), bits_cap());
            return_buf_if(pool, &mut s.non_ground_bits, std::mem::take(&mut self.non_ground_bits), bits_cap());
            return_buf_if(pool, &mut s.levels, std::mem::take(&mut self.levels), 1024);
            return_buf_if(pool, &mut s.feet, std::mem::take(&mut self.feet), 4096);
            if !self.any_loose {
                return_buf_if(pool, &mut s.loose_bits, std::mem::take(&mut self.loose_bits), bits_cap());
                return_buf_if(pool, &mut s.seen_bits, std::mem::take(&mut self.seen_bits), bits_cap());
                return_buf_if(pool, &mut s.stack, std::mem::take(&mut self.stack), SCRATCH_U32_CAP);
                return_buf_if(pool, &mut s.cells, std::mem::take(&mut self.comp_cells), SCRATCH_U32_CAP);
            } else {
                if self.seen_bits.len() < self.total_words {
                    self.seen_bits = take_zeroed(&mut s.seen_bits, self.total_words, 0);
                } else {
                    self.seen_bits[..self.total_words].fill(0);
                }
                if self.stack.capacity() == 0 {
                    self.stack = std::mem::take(&mut s.stack);
                }
                if self.comp_cells.capacity() == 0 {
                    self.comp_cells = std::mem::take(&mut s.cells);
                }
            }
        });
        if !self.any_loose {
            self.phase = SupportPhase::Done;
            return;
        }
        self.scan_word = 0;
        self.scan_y = 0;
        self.scan_z = 0;
        self.scan_wx = 0;
        self.in_component = false;
        self.stack.clear();
        self.comp_cells.clear();
        self.phase = SupportPhase::ExtractPieces;
    }

    /// Advances the job by at most `budget_ops` work units. Returns `true` when finished.
    pub fn step(&mut self, budget_ops: usize) -> bool {
        #[cfg(test)]
        let _stage = crate::bodies::stats::stages::stage("support job: solve");
        if self.phase == SupportPhase::Done {
            return true;
        }
        if self.phase == SupportPhase::Gather {
            return false;
        }
        let mut remaining = budget_ops.max(1);
        let [nx, ny, nz] = self.region.size;
        let layer = nx * nz;
        let words_x = self.words_x;
        let layer_words = self.layer_words;
        let active_ny = self.active_ny;
        let pack = self.pack;

        while remaining > 0 && self.phase != SupportPhase::Done {
            match self.phase {
                SupportPhase::Gather => break,
                SupportPhase::SeedPack => {
                    let row_cost = nx.div_ceil(16).max(1);
                    let mut solid_stack = [0u64; 16];
                    let mut solid_heap: Vec<u64> = if words_x > 16 { vec![0u64; words_x] } else { Vec::new() };
                    let solid_row: &mut [u64] = if words_x <= 16 { &mut solid_stack[..words_x] } else { &mut solid_heap[..words_x] };
                    while self.seed_y < active_ny && remaining > 0 {
                        let y = self.seed_y;
                        let z = self.seed_z;
                        let yz_edge = y == 0 || z == 0 || z + 1 == nz;
                        let row = y * layer + z * nx;
                        let rw = z * words_x;
                        let yw_off = y * layer_words;
                        let w_off = yw_off + rw;
                        let (ab, av, bc) = if y == 0 {
                            pack_row_bits(
                                &self.region.cells[row..row + nx],
                                nx,
                                true,
                                None,
                                &mut self.vert_prev[rw..rw + words_x],
                                solid_row,
                                &mut self.ground_bits[w_off..w_off + words_x],
                                &mut self.built_bits[w_off..w_off + words_x],
                                &mut self.non_vert_built_bits[w_off..w_off + words_x],
                                Some(&mut self.non_ground_bits[w_off..w_off + words_x]),
                            )
                        } else {
                            let (prev_g, cur_g) = self.ground_bits.split_at_mut(yw_off);
                            let prev_row_g = &prev_g[yw_off - layer_words + rw..yw_off - layer_words + rw + words_x];
                            pack_row_bits(
                                &self.region.cells[row..row + nx],
                                nx,
                                yz_edge,
                                Some(prev_row_g),
                                &mut self.vert_prev[rw..rw + words_x],
                                solid_row,
                                &mut cur_g[rw..rw + words_x],
                                &mut self.built_bits[w_off..w_off + words_x],
                                &mut self.non_vert_built_bits[w_off..w_off + words_x],
                                Some(&mut self.non_ground_bits[w_off..w_off + words_x]),
                            )
                        };
                        self.any_built |= ab;
                        self.all_vert_supported &= av;
                        self.built_count += bc;
                        if y > 0 && !av {
                            for wx in 0..words_x {
                                let nv = self.non_vert_built_bits[w_off + wx];
                                if nv != 0 {
                                    self.nv_count += nv.count_ones() as usize;
                                    self.ny0 = self.ny0.min(y);
                                    self.ny1 = self.ny1.max(y + 1);
                                    self.nz0 = self.nz0.min(z);
                                    self.nz1 = self.nz1.max(z + 1);
                                    let lo_x = (wx << 6) + nv.trailing_zeros() as usize;
                                    let hi_x = (wx << 6) + 64 - nv.leading_zeros() as usize;
                                    self.nx0 = self.nx0.min(lo_x);
                                    self.nx1 = self.nx1.max(hi_x);
                                }
                            }
                        }
                        remaining = remaining.saturating_sub(row_cost);
                        self.seed_z += 1;
                        if self.seed_z == nz {
                            self.seed_z = 0;
                            self.seed_y += 1;
                        }
                    }
                    if self.seed_y == active_ny {
                        let pool = !self.phone;
                        SUPPORT_SCRATCH.with_borrow_mut(|s| {
                            return_buf_if(pool, &mut s.vert_prev, std::mem::take(&mut self.vert_prev), bits_cap());
                        });
                        if !self.any_built {
                            self.release_solver_buffers();
                            SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                return_buf_if(pool, &mut s.non_ground_bits, std::mem::take(&mut self.non_ground_bits), bits_cap());
                                return_buf_if(pool, &mut s.loose_bits, std::mem::take(&mut self.loose_bits), bits_cap());
                            });
                            self.phase = SupportPhase::Done;
                        } else if self.all_vert_supported && active_ny <= MIN_BEARS {
                            self.prepare_topple_edge_fill();
                        } else if pack && self.nv_count > 0 && active_ny <= MIN_BEARS {
                            // Pruned active bounding-box path matching `loose_bits_pruned` bit-for-bit (#332).
                            self.pruned = true;
                            self.sx0 = self.nx0.saturating_sub(1);
                            self.sx1 = (self.nx1 + 1).min(nx);
                            self.sy0 = self.ny0.saturating_sub(1);
                            self.sy1 = (self.ny1 + 1).min(active_ny);
                            self.sz0 = self.nz0.saturating_sub(1);
                            self.sz1 = (self.nz1 + 1).min(nz);
                            self.snx = self.sx1 - self.sx0;
                            self.sny = self.sy1 - self.sy0;
                            self.snz = self.sz1 - self.sz0;
                            self.slayer = self.snx * self.snz;
                            let sub_n = self.slayer * self.sny;
                            SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                self.cost_enc = take_zeroed(&mut s.cost_enc, sub_n, 0);
                                self.join = take_zeroed(&mut s.join, sub_n, NONE);
                                self.waiting = take_waiting(&mut s.waiting);
                                self.anchors = std::mem::take(&mut s.anchors);
                                self.anchors.clear();
                                self.order = std::mem::take(&mut s.order);
                                self.order.clear();
                            });
                            let wx_lo = self.sx0 >> 6;
                            let wx_hi = (self.sx1 - 1) >> 6;
                            self.frontier_pass = 0;
                            self.frontier_y = self.sy0;
                            self.frontier_z = self.sz0;
                            self.frontier_wx = wx_lo;
                            self.frontier_steps_done = 0;
                            self.frontier_steps_total = 2 * self.sny * self.snz * (wx_hi - wx_lo + 1);
                            self.phase = SupportPhase::SeedFrontier;
                        } else {
                            // Full-region fallback (only for regions > 300 m tall or > 1024 wide).
                            self.pruned = false;
                            SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                self.cost_enc = take_zeroed(&mut s.cost_enc, self.active_n, 0);
                                self.join = take_zeroed(&mut s.join, self.active_n, NONE);
                                self.waiting = take_waiting(&mut s.waiting);
                                self.order = std::mem::take(&mut s.order);
                                self.order.clear();
                            });
                            self.frontier_word = 0;
                            self.frontier_y = 0;
                            self.frontier_z = 0;
                            self.frontier_wx = 0;
                            self.frontier_count = 0;
                            self.phase = SupportPhase::SeedFrontier;
                        }
                    }
                }
                SupportPhase::SeedFrontier => {
                    if self.pruned {
                        let wx_lo = self.sx0 >> 6;
                        let wx_hi = (self.sx1 - 1) >> 6;
                        let (sx0, sx1, sy0, sy1, sz0, sz1) = (self.sx0, self.sx1, self.sy0, self.sy1, self.sz0, self.sz1);
                        let (nx0, nx1, ny0, nz0, nz1) = (self.nx0, self.nx1, self.ny0, self.nz0, self.nz1);
                        let (snx, snz) = (self.snx, self.snz);
                        while self.frontier_pass < 2 && remaining > 0 {
                            let pass = self.frontier_pass;
                            let y = self.frontier_y;
                            let z = self.frontier_z;
                            let wx = self.frontier_wx;
                            let idx = y * layer_words + z * words_x + wx;
                            remaining = remaining.saturating_sub(1);
                            let vg = if pass == 0 {
                                self.ground_bits[idx]
                            } else {
                                self.built_bits[idx] & !self.non_vert_built_bits[idx]
                            };
                            if vg != 0 {
                                let nv = self.non_vert_built_bits[idx];
                                let nv_prev = if wx > 0 { self.non_vert_built_bits[idx - 1] } else { 0 };
                                let nv_next = if wx + 1 < words_x { self.non_vert_built_bits[idx + 1] } else { 0 };
                                let mut adj = ((nv << 1) | (nv_prev >> 63)) | ((nv >> 1) | (nv_next << 63));
                                if y > 0 {
                                    adj |= self.non_vert_built_bits[idx - layer_words];
                                }
                                if z > 0 {
                                    adj |= self.non_vert_built_bits[idx - words_x];
                                }
                                if z + 1 < nz {
                                    adj |= self.non_vert_built_bits[idx + words_x];
                                }
                                let mut seeds = vg & adj;
                                if seeds != 0 {
                                    let x_base = wx << 6;
                                    if x_base < sx0 {
                                        seeds &= !((1u64 << (sx0 - x_base)) - 1);
                                    }
                                    if x_base + 64 > sx1 {
                                        let keep = sx1 - x_base;
                                        if keep < 64 {
                                            seeds &= (1u64 << keep) - 1;
                                        }
                                    }
                                    let row = y * layer + z * nx;
                                    while seeds != 0 {
                                        let bit = seeds.trailing_zeros() as usize;
                                        seeds &= seeds - 1;
                                        let x = x_base + bit;
                                        let fi = row + x;
                                        let si = (x - sx0) + snx * ((z - sz0) + snz * (y - sy0));
                                        self.cost_enc[si] = 1; // cost 0
                                        self.join[si] = GROUND | 128;
                                        self.anchors.push(pack_xyz(x, y, z));
                                        remaining = remaining.saturating_sub(2);

                                        let src_kind = self.region.cells[fi];
                                        if rubble(src_kind) {
                                            continue;
                                        }
                                        let src_leaves = material(src_kind) == LEAVES;
                                        let cells = &self.region.cells;
                                        let non_vert_built_bits = &self.non_vert_built_bits;
                                        let cost_enc = &mut self.cost_enc;
                                        let join = &mut self.join;
                                        let waiting = &mut self.waiting;
                                        let mut seed_n = |nx_c: usize, ny_c: usize, nz_c: usize, more: usize, how: u8| {
                                            let bw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                            if (non_vert_built_bits[bw] & (1u64 << (nx_c & 63))) == 0 {
                                                return;
                                            }
                                            let fj = nx_c + nx * (nz_c + nz * ny_c);
                                            let kind = cells[fj];
                                            if rubble(kind) || (material(kind) == LEAVES) != src_leaves {
                                                return;
                                            }
                                            if more > spans(material(kind)) as usize {
                                                return;
                                            }
                                            let sj = (nx_c - sx0) + snx * ((nz_c - sz0) + snz * (ny_c - sy0));
                                            if more >= cost_enc[sj].wrapping_sub(1) as usize {
                                                return;
                                            }
                                            cost_enc[sj] = (more + 1) as u8;
                                            join[sj] = how;
                                            waiting[more].push_back(pack_xyz(nx_c, ny_c, nz_c));
                                        };
                                        if x > nx0 { seed_n(x - 1, y, z, 1, LEANS + 1) }
                                        if x + 1 < nx1 { seed_n(x + 1, y, z, 1, LEANS) }
                                        if z > nz0 { seed_n(x, y, z - 1, 1, LEANS + 3) }
                                        if z + 1 < nz1 { seed_n(x, y, z + 1, 1, LEANS + 2) }
                                        if y > ny0 { seed_n(x, y - 1, z, 2, HANGS) }
                                    }
                                }
                            }
                            self.frontier_steps_done += 1;
                            self.frontier_wx += 1;
                            if self.frontier_wx > wx_hi {
                                self.frontier_wx = wx_lo;
                                self.frontier_z += 1;
                                if self.frontier_z == sz1 {
                                    self.frontier_z = sz0;
                                    self.frontier_y += 1;
                                    if self.frontier_y == sy1 {
                                        self.frontier_y = sy0;
                                        self.frontier_pass += 1;
                                    }
                                }
                            }
                        }
                        if self.frontier_pass == 2 {
                            let pool = !self.phone;
                            SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                return_buf_if(pool, &mut s.ground_bits, std::mem::take(&mut self.ground_bits), bits_cap());
                            });
                            if self.anchors.is_empty() {
                                self.loose_bits.copy_from_slice(&self.non_vert_built_bits);
                                self.any_loose = true;
                                self.prepare_topple_edge_fill();
                            } else {
                                if self.order.capacity() < self.nv_count {
                                    self.order.reserve(self.nv_count - self.order.len());
                                }
                                self.cur_cost = 1;
                                self.phase = SupportPhase::Propagate;
                            }
                        }
                    } else {
                        while self.frontier_word < self.total_words && remaining > 0 {
                            let idx = self.frontier_word;
                            let y = self.frontier_y;
                            let z = self.frontier_z;
                            let wx = self.frontier_wx;
                            let mut seeds = frontier_seed_mask(
                                &self.ground_bits,
                                &self.built_bits,
                                active_ny,
                                nz,
                                words_x,
                                layer_words,
                                y,
                                z,
                                wx,
                                idx,
                            );
                            remaining = remaining.saturating_sub(1);
                            if seeds != 0 {
                                let row = y * layer + z * nx;
                                let x_base = wx << 6;
                                while seeds != 0 {
                                    let bit = seeds.trailing_zeros() as usize;
                                    seeds &= seeds - 1;
                                    let x = x_base + bit;
                                    let i = row + x;
                                    self.cost_enc[i] = 1; // cost 0
                                    self.join[i] = GROUND;
                                    self.waiting[0].push_back(if pack { pack_xyz(x, y, z) } else { i as u32 });
                                    self.frontier_count += 1;
                                    remaining = remaining.saturating_sub(1);
                                }
                            }
                            Self::advance_word_cursor(&mut self.frontier_word, &mut self.frontier_y, &mut self.frontier_z, &mut self.frontier_wx, words_x, nz);
                        }
                        if self.frontier_word == self.total_words {
                            let pool = !self.phone;
                            SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                return_buf_if(pool, &mut s.ground_bits, std::mem::take(&mut self.ground_bits), bits_cap());
                            });
                            if self.waiting[0].is_empty() {
                                self.mark_word = 0;
                                self.mark_y = 0;
                                self.mark_z = 0;
                                self.mark_wx = 0;
                                self.phase = SupportPhase::MarkUnreached;
                            } else {
                                let max_order = (self.built_count + self.waiting[0].len()).min(self.active_n);
                                if self.order.capacity() < max_order {
                                    self.order.reserve(max_order - self.order.len());
                                }
                                self.cur_cost = 0;
                                self.phase = SupportPhase::Propagate;
                            }
                        }
                    }
                }
                SupportPhase::Propagate => {
                    if self.pruned {
                        let (sx0, sy0, sz0, snx, snz) = (self.sx0, self.sy0, self.sz0, self.snx, self.snz);
                        let (nx0, nx1, ny0, ny1, nz0, nz1) = (self.nx0, self.nx1, self.ny0, self.ny1, self.nz0, self.nz1);
                        while self.cur_cost < 255 && remaining > 0 {
                            let c = self.cur_cost;
                            let Some(raw) = self.waiting[c].pop_front() else {
                                self.waiting[c] = std::collections::VecDeque::new();
                                self.cur_cost += 1;
                                continue;
                            };
                            let c_enc = (c + 1) as u8;
                            remaining = remaining.saturating_sub(3);
                            let (x, y, z) = unpack_xyz(raw);
                            let si = (x - sx0) + snx * ((z - sz0) + snz * (y - sy0));
                            if self.cost_enc[si] != c_enc || self.join[si] & 128 != 0 {
                                continue;
                            }
                            self.join[si] |= 128;
                            self.order.push(raw);
                            let fi = x + nx * (z + nz * y);
                            let src_kind = self.region.cells[fi];
                            let src_rubble = rubble(src_kind);
                            let src_leaves = material(src_kind) == LEAVES;
                            let cells = &self.region.cells;
                            let non_vert_built_bits = &self.non_vert_built_bits;
                            let cost_enc = &mut self.cost_enc;
                            let join = &mut self.join;
                            let waiting = &mut self.waiting;
                            let mut reach = |nx_c: usize, ny_c: usize, nz_c: usize, more: usize, how: u8| {
                                let bw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                if (non_vert_built_bits[bw] & (1u64 << (nx_c & 63))) == 0 {
                                    return;
                                }
                                let fj = nx_c + nx * (nz_c + nz * ny_c);
                                let kind = cells[fj];
                                let to = c + more;
                                let sj = (nx_c - sx0) + snx * ((nz_c - sz0) + snz * (ny_c - sy0));
                                if to >= cost_enc[sj].wrapping_sub(1) as usize || to > spans(material(kind)) as usize {
                                    return;
                                }
                                if more != 0 && (rubble(kind) || src_rubble) {
                                    return;
                                }
                                if more != 0 && (material(kind) == LEAVES) != src_leaves {
                                    return;
                                }
                                cost_enc[sj] = (to + 1) as u8;
                                join[sj] = how;
                                waiting[to].push_back(pack_xyz(nx_c, ny_c, nz_c));
                            };
                            if y + 1 < ny1 { reach(x, y + 1, z, 0, RESTS) }
                            if x > nx0 { reach(x - 1, y, z, 1, LEANS + 1) }
                            if x + 1 < nx1 { reach(x + 1, y, z, 1, LEANS) }
                            if z > nz0 { reach(x, y, z - 1, 1, LEANS + 3) }
                            if z + 1 < nz1 { reach(x, y, z + 1, 1, LEANS + 2) }
                            if y > ny0 { reach(x, y - 1, z, 2, HANGS) }
                        }
                        if self.cur_cost == 255 {
                            SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                return_waiting_if(!self.phone, &mut s.waiting, std::mem::take(&mut self.waiting));
                                self.prepare_loads(&mut s.load);
                            });
                            self.load_idx = self.order.len();
                            self.phase = SupportPhase::LoadAccum;
                        }
                    } else {
                        while self.cur_cost < 255 && remaining > 0 {
                            let c = self.cur_cost;
                            let Some(raw) = self.waiting[c].pop_front() else {
                                self.waiting[c] = std::collections::VecDeque::new();
                                self.cur_cost += 1;
                                continue;
                            };
                            let c_enc = (c + 1) as u8;
                            remaining = remaining.saturating_sub(3);

                            let (x, y, z, i) = if pack {
                                let (x, y, z) = unpack_xyz(raw);
                                (x, y, z, x + nx * (z + nz * y))
                            } else {
                                let i = raw as usize;
                                let (x, y, z) = self.region.place(i);
                                (x, y, z, i)
                            };
                            if self.cost_enc[i] != c_enc || self.join[i] & 128 != 0 {
                                continue;
                            }
                            self.join[i] |= 128;
                            self.order.push(i as u32);
                            let src_kind = self.region.cells[i];
                            let src_rubble = rubble(src_kind);
                            let src_leaves = material(src_kind) == LEAVES;
                            let cells = &self.region.cells;
                            let built_bits = &self.built_bits;
                            let non_vert_built_bits = &self.non_vert_built_bits;
                            let cost_enc = &mut self.cost_enc;
                            let join = &mut self.join;
                            let waiting = &mut self.waiting;
                            let mut reach = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize, more: usize, how: u8| {
                                let bw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                let mask_bits = if more != 0 { non_vert_built_bits } else { built_bits };
                                if (mask_bits[bw] & (1u64 << (nx_c & 63))) == 0 {
                                    return;
                                }
                                let kind = cells[j];
                                let to = c + more;
                                if to >= cost_enc[j].wrapping_sub(1) as usize || to > spans(material(kind)) as usize {
                                    return;
                                }
                                if more != 0 && (rubble(kind) || src_rubble) {
                                    return;
                                }
                                if more != 0 && (material(kind) == LEAVES) != src_leaves {
                                    return;
                                }
                                cost_enc[j] = (to + 1) as u8;
                                join[j] = how;
                                let entry = if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 };
                                waiting[to].push_back(entry);
                            };
                            if y + 1 < active_ny { reach(i + layer, x, y + 1, z, 0, RESTS) }
                            if x > 0 { reach(i - 1, x - 1, y, z, 1, LEANS + 1) }
                            if x + 1 < nx { reach(i + 1, x + 1, y, z, 1, LEANS) }
                            if z > 0 { reach(i - nx, x, y, z - 1, 1, LEANS + 3) }
                            if z + 1 < nz { reach(i + nx, x, y, z + 1, 1, LEANS + 2) }
                            if y > 0 { reach(i - layer, x, y - 1, z, 2, HANGS) }
                        }
                        if self.cur_cost == 255 {
                            let pool = !self.phone;
                            SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                return_waiting_if(pool, &mut s.waiting, std::mem::take(&mut self.waiting));
                                self.load = take_zeroed(&mut s.load, self.active_n, 0);
                            });
                            self.load_idx = self.order.len();
                            self.phase = SupportPhase::LoadAccum;
                        }
                    }
                }
                SupportPhase::LoadAccum => {
                    if self.pruned {
                        let (snx, slayer) = (self.snx, self.slayer);
                        while self.load_idx > 0 && remaining > 0 {
                            self.load_idx -= 1;
                            remaining -= 1;
                            let raw = self.order[self.load_idx];
                            let (x, y, z) = unpack_xyz(raw);
                            let si = self.to_sub(x, y, z);
                            let index = self.load_index(si);
                            self.load[index] += 1;
                            let how = self.join[si] & 127;
                            let parent = self.load_index(holder_of(si, how, snx, slayer));
                            self.load[parent] += self.load[index];
                        }
                        if self.load_idx == 0 {
                            self.sub_out = SUPPORT_SCRATCH.with_borrow_mut(|s| take_zeroed(&mut s.sub_out, self.load.len(), 0));
                            self.loaded_cols.clear();
                            for &raw in &self.anchors {
                                let (x, y, z) = unpack_xyz(raw);
                                let si = self.to_sub(x, y, z);
                                if self.load[self.load_index(si)] > 0 {
                                    let bw = y * layer_words + z * words_x + (x >> 6);
                                    if (self.built_bits[bw] & (1u64 << (x & 63))) != 0 {
                                        self.loaded_cols.push((x as u32) | ((z as u32) << 16));
                                    }
                                }
                            }
                            let pool = !self.phone;
                            SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                return_buf_if(pool, &mut s.anchors, std::mem::take(&mut self.anchors), SCRATCH_U32_CAP);
                            });
                            if self.loaded_cols.is_empty() {
                                SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                    return_buf_if(pool, &mut s.built_bits, std::mem::take(&mut self.built_bits), bits_cap());
                                });
                                self.tear_idx = 0;
                                self.phase = SupportPhase::LoadTear;
                            } else {
                                self.loaded_cols.sort_unstable();
                                self.loaded_cols.dedup();
                                self.col_idx = 0;
                                self.phase = SupportPhase::ColumnBearing;
                            }
                        }
                    } else {
                        while self.load_idx > 0 && remaining > 0 {
                            self.load_idx -= 1;
                            remaining -= 1;
                            let i = self.order[self.load_idx] as usize;
                            self.load[i] += 1;
                            let how = self.join[i] & 127;
                            if how != GROUND {
                                let h = holder_of(i, how, nx, layer);
                                self.load[h] += self.load[i];
                            }
                        }
                        if self.load_idx == 0 {
                            self.tear_idx = 0;
                            self.phase = SupportPhase::LoadTear;
                        }
                    }
                }
                SupportPhase::ColumnBearing => {
                    let col_cost = (active_ny / 4).max(1);
                    let (sx0, sx1, sy0, sy1, sz0, sz1) = (self.sx0, self.sx1, self.sy0, self.sy1, self.sz0, self.sz1);
                    while self.col_idx < self.loaded_cols.len() && remaining > 0 {
                        let col = self.loaded_cols[self.col_idx];
                        self.col_idx += 1;
                        remaining = remaining.saturating_sub(col_cost);
                        let x = (col & 0xFFFF) as usize;
                        let z = (col >> 16) as usize;
                        let wx = x >> 6;
                        let bit = 1u64 << (x & 63);
                        let mut in_v = false;
                        let mut run_top = 0usize;
                        let mut running_load = 0u32;
                        let mut tear_y: Option<usize> = None;
                        for y in (0..active_ny).rev() {
                            let bw = y * layer_words + z * words_x + wx;
                            let is_v = ((self.built_bits[bw] & !self.non_vert_built_bits[bw]) & bit) != 0;
                            if is_v {
                                if !in_v {
                                    in_v = true;
                                    run_top = y;
                                    running_load = 0;
                                    tear_y = None;
                                }
                                running_load += 1;
                                if x >= sx0 && x < sx1 && y >= sy0 && y < sy1 && z >= sz0 && z < sz1 {
                                    let si = self.to_sub(x, y, z);
                                    if self.join[si] == (GROUND | 128) {
                                        running_load += self.load[self.load_index(si)];
                                    }
                                }
                                let fi = x + nx * (z + nz * y);
                                let below = self.region.cells[fi - layer];
                                if running_load > bears(material(below)) {
                                    tear_y = Some(y);
                                }
                            } else if in_v {
                                if let Some(ty) = tear_y {
                                    self.any_loose = true;
                                    for cy in ty..=run_top {
                                        self.loose_bits[cy * layer_words + z * words_x + wx] |= bit;
                                        if x >= sx0 && x < sx1 && cy >= sy0 && cy < sy1 && z >= sz0 && z < sz1 {
                                            let si = self.to_sub(x, cy, z);
                                            if self.join[si] == (GROUND | 128) {
                                                let index = self.load_index(si);
                                                self.sub_out[index] = 1;
                                            }
                                        }
                                    }
                                }
                                in_v = false;
                            }
                        }
                    }
                    if self.col_idx == self.loaded_cols.len() {
                        self.loaded_cols = Vec::new();
                        let pool = !self.phone;
                        SUPPORT_SCRATCH.with_borrow_mut(|s| {
                            return_buf_if(pool, &mut s.built_bits, std::mem::take(&mut self.built_bits), bits_cap());
                        });
                        self.tear_idx = 0;
                        self.phase = SupportPhase::LoadTear;
                    }
                }
                SupportPhase::LoadTear => {
                    if self.pruned {
                        let (snx, slayer) = (self.snx, self.slayer);
                        while self.tear_idx < self.order.len() && remaining > 0 {
                            let raw = self.order[self.tear_idx];
                            self.tear_idx += 1;
                            remaining -= 1;
                            let (x, y, z) = unpack_xyz(raw);
                            let si = self.to_sub(x, y, z);
                            let fi = x + nx * (z + nz * y);
                            let how = self.join[si] & 127;
                            let index = self.load_index(si);
                            let parent = self.load_index(holder_of(si, how, snx, slayer));
                            let fh = holder_of(fi, how, nx, layer);
                            let over = if how == RESTS {
                                self.load[index] > bears(material(self.region.cells[fh]))
                            } else {
                                self.load[index] > join_carries(material(self.region.cells[fi]), material(self.region.cells[fh]))
                            };
                            if self.sub_out[parent] != 0 || over {
                                self.sub_out[index] = 1;
                                self.loose_bits[y * layer_words + z * words_x + (x >> 6)] |= 1u64 << (x & 63);
                                self.any_loose = true;
                            }
                        }
                        if self.tear_idx == self.order.len() {
                            let pool = !self.phone;
                            SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                return_buf_if(pool, &mut s.join, std::mem::take(&mut self.join), u8_cap());
                                return_buf_if(pool, &mut s.load, std::mem::take(&mut self.load), SCRATCH_U32_CAP);
                                return_buf_if(pool, &mut s.sub_out, std::mem::take(&mut self.sub_out), u8_cap());
                                return_buf_if(pool, &mut s.order, std::mem::take(&mut self.order), SCRATCH_U32_CAP);
                            });
                            let nwx_lo = self.nx0 >> 6;
                            let nwx_hi = (self.nx1 - 1) >> 6;
                            self.mark_y = self.ny0;
                            self.mark_z = self.nz0;
                            self.mark_wx = nwx_lo;
                            self.mark_steps_done = 0;
                            self.mark_steps_total = (self.ny1 - self.ny0) * (self.nz1 - self.nz0) * (nwx_hi - nwx_lo + 1);
                            self.phase = SupportPhase::MarkUnreached;
                        }
                    } else {
                        while self.tear_idx < self.order.len() && remaining > 0 {
                            let i = self.order[self.tear_idx] as usize;
                            self.tear_idx += 1;
                            remaining -= 1;
                            let how = self.join[i] & 127;
                            if how == GROUND {
                                continue;
                            }
                            let h = holder_of(i, how, nx, layer);
                            let over = if how == RESTS {
                                self.load[i] > bears(material(self.region.cells[h]))
                            } else {
                                self.load[i] > join_carries(material(self.region.cells[i]), material(self.region.cells[h]))
                            };
                            let h_loose = if !over && self.any_loose {
                                let (hx, hy, hz) = self.region.place(h);
                                (self.loose_bits[hy * layer_words + hz * words_x + (hx >> 6)] & (1u64 << (hx & 63))) != 0
                            } else {
                                false
                            };
                            if over || h_loose {
                                let (ix, iy, iz) = self.region.place(i);
                                self.loose_bits[iy * layer_words + iz * words_x + (ix >> 6)] |= 1u64 << (ix & 63);
                                self.any_loose = true;
                            }
                        }
                        if self.tear_idx == self.order.len() {
                            let pool = !self.phone;
                            SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                return_buf_if(pool, &mut s.join, std::mem::take(&mut self.join), u8_cap());
                                return_buf_if(pool, &mut s.load, std::mem::take(&mut self.load), SCRATCH_U32_CAP);
                                return_buf_if(pool, &mut s.order, std::mem::take(&mut self.order), SCRATCH_U32_CAP);
                            });
                            self.mark_word = 0;
                            self.mark_y = 0;
                            self.mark_z = 0;
                            self.mark_wx = 0;
                            self.phase = SupportPhase::MarkUnreached;
                        }
                    }
                }
                SupportPhase::MarkUnreached => {
                    if self.pruned {
                        let nwx_lo = self.nx0 >> 6;
                        let nwx_hi = (self.nx1 - 1) >> 6;
                        while self.mark_y < self.ny1 && remaining > 0 {
                            let y = self.mark_y;
                            let z = self.mark_z;
                            let wx = self.mark_wx;
                            let idx = y * layer_words + z * words_x + wx;
                            let mut b = self.non_vert_built_bits[idx];
                            remaining = remaining.saturating_sub(1);
                            if b != 0 {
                                let x_base = wx << 6;
                                let mut add_mask = 0u64;
                                while b != 0 {
                                    let bit = b.trailing_zeros() as usize;
                                    b &= b - 1;
                                    let x = x_base + bit;
                                    if self.cost_enc[self.to_sub(x, y, z)] == 0 {
                                        add_mask |= 1u64 << bit;
                                    }
                                    remaining = remaining.saturating_sub(1);
                                }
                                if add_mask != 0 {
                                    self.loose_bits[idx] |= add_mask;
                                    self.any_loose = true;
                                }
                            }
                            self.mark_steps_done += 1;
                            self.mark_wx += 1;
                            if self.mark_wx > nwx_hi {
                                self.mark_wx = nwx_lo;
                                self.mark_z += 1;
                                if self.mark_z == self.nz1 {
                                    self.mark_z = self.nz0;
                                    self.mark_y += 1;
                                }
                            }
                        }
                        if self.mark_y == self.ny1 {
                            self.prepare_topple_edge_fill();
                        }
                    } else {
                        while self.mark_word < self.total_words && remaining > 0 {
                            let w = self.mark_word;
                            let mut b = self.built_bits[w];
                            remaining = remaining.saturating_sub(1);
                            if b != 0 {
                                if self.cost_enc.is_empty() {
                                    self.loose_bits[w] |= b;
                                    self.any_loose = true;
                                } else {
                                    let base = self.mark_y * layer + self.mark_z * nx + (self.mark_wx << 6);
                                    let mut unreached = 0u64;
                                    while b != 0 {
                                        let bit = b.trailing_zeros() as usize;
                                        b &= b - 1;
                                        if self.cost_enc[base + bit] == 0 {
                                            unreached |= 1u64 << bit;
                                        }
                                        remaining = remaining.saturating_sub(1);
                                    }
                                    if unreached != 0 {
                                        self.loose_bits[w] |= unreached;
                                        self.any_loose = true;
                                    }
                                }
                            }
                            Self::advance_word_cursor(&mut self.mark_word, &mut self.mark_y, &mut self.mark_z, &mut self.mark_wx, words_x, nz);
                        }
                        if self.mark_word == self.total_words {
                            self.prepare_topple_edge_fill();
                        }
                    }
                }
                SupportPhase::ToppleEdgeFill => {
                    if !self.edge_init_done {
                        while self.edge_init_word < self.total_words && remaining > 0 {
                            let w = self.edge_init_word;
                            let s = self.non_ground_bits[w] & !self.loose_bits[w];
                            let e = s & border_word_mask(nx, ny, nz, self.edge_init_y, self.edge_init_z, self.edge_init_wx, words_x);
                            self.standing_bits[w] = s;
                            self.edge_bits[w] = e;
                            if e != 0 {
                                self.any_edge_seed = true;
                            }
                            if (s & !e) != 0 {
                                self.any_interior_standing = true;
                            }
                            remaining -= 1;
                            Self::advance_word_cursor(&mut self.edge_init_word, &mut self.edge_init_y, &mut self.edge_init_z, &mut self.edge_init_wx, words_x, nz);
                        }
                        if self.edge_init_word == self.total_words {
                            self.edge_init_done = true;
                            if !self.any_interior_standing {
                                self.prepare_extract_pieces();
                            } else if !self.any_edge_seed {
                                self.prepare_topple_scan();
                            } else {
                                self.edge_fill_y = 0;
                                self.edge_fill_forward = true;
                                self.edge_fill_changed = false;
                            }
                        }
                    } else {
                        let layer_cost = (layer_words / 4).max(1);
                        while remaining > 0 && self.phase == SupportPhase::ToppleEdgeFill {
                            if self.edge_fill_forward {
                                self.edge_fill_changed |= bit_reach_layer_raw(&self.standing_bits, &mut self.edge_bits, active_ny, nz, words_x, self.edge_fill_y, true);
                                self.edge_fill_y += 1;
                                if self.edge_fill_y == active_ny {
                                    self.edge_fill_forward = false;
                                }
                            } else {
                                self.edge_fill_y -= 1;
                                self.edge_fill_changed |= bit_reach_layer_raw(&self.standing_bits, &mut self.edge_bits, active_ny, nz, words_x, self.edge_fill_y, false);
                                if self.edge_fill_y == 0 {
                                    if self.edge_fill_changed {
                                        self.edge_fill_changed = false;
                                        self.edge_fill_forward = true;
                                    } else {
                                        self.prepare_topple_scan();
                                    }
                                }
                            }
                            self.edge_fill_layers_done += 1;
                            remaining = remaining.saturating_sub(layer_cost);
                        }
                    }
                }
                SupportPhase::ToppleScan => {
                    while remaining > 0 {
                        if !self.in_component {
                            if self.scan_word >= self.total_words {
                                if self.shove.is_some() && self.any_freestanding {
                                    self.seen_bits[..self.total_words].fill(0);
                                    self.scan_word = 0;
                                    self.scan_y = 0;
                                    self.scan_z = 0;
                                    self.scan_wx = 0;
                                    self.in_component = false;
                                    self.stack.clear();
                                    self.comp_cells.clear();
                                    self.phase = SupportPhase::AdriftScan;
                                } else {
                                    self.prepare_extract_pieces();
                                }
                                break;
                            }
                            let w = self.scan_word;
                            let cand = self.standing_bits[w] & !self.edge_bits[w] & !self.seen_bits[w];
                            if cand == 0 {
                                remaining -= 1;
                                Self::advance_word_cursor(&mut self.scan_word, &mut self.scan_y, &mut self.scan_z, &mut self.scan_wx, words_x, nz);
                                continue;
                            }
                            self.any_freestanding = true;
                            let bit = cand.trailing_zeros() as usize;
                            self.seen_bits[w] |= 1u64 << bit;
                            let sx = (self.scan_wx << 6) + bit;
                            let start = self.scan_y * layer + self.scan_z * nx + sx;
                            self.comp_cells.clear();
                            self.levels.clear();
                            self.levels.resize(active_ny, (0.0, 0.0, 0.0, [usize::MAX; 2], [0; 2], 0.0));
                            self.feet.clear();
                            self.feet.resize(active_ny, ([usize::MAX; 2], [0; 2]));
                            self.stack.clear();
                            self.stack.push(if pack { pack_xyz(sx, self.scan_y, self.scan_z) } else { start as u32 });
                            self.in_component = true;
                        }
                        while let Some(raw) = self.stack.pop() {
                            remaining = remaining.saturating_sub(2);
                            let (x, cy, cz, i) = if pack {
                                let (x, cy, cz) = unpack_xyz(raw);
                                (x, cy, cz, x + nx * (cz + nz * cy))
                            } else {
                                let i = raw as usize;
                                let (x, cy, cz) = self.region.place(i);
                                (x, cy, cz, i)
                            };
                            self.comp_cells.push(i as u32);
                            let stuff = material(self.region.cells[i]);
                            let m = weighs(stuff) as f64;
                            let l = &mut self.levels[cy];
                            l.0 += m;
                            l.1 += m * (x as f64 + 0.5);
                            l.2 += m * (cz as f64 + 0.5);
                            l.3 = [l.3[0].min(x), l.3[1].min(cz)];
                            l.4 = [l.4[0].max(x), l.4[1].max(cz)];
                            l.5 = l.5.max(leans(stuff) as f64);
                            if cy > 0 && is_ground(self.region.cells[i - layer]) {
                                let f = &mut self.feet[cy];
                                *f = ([f.0[0].min(x), f.0[1].min(cz)], [f.1[0].max(x), f.1[1].max(cz)]);
                            }
                            let standing_bits = &self.standing_bits;
                            let seen_bits = &mut self.seen_bits;
                            let stack = &mut self.stack;
                            let mut join = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize| {
                                let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                let jbit = 1u64 << (nx_c & 63);
                                if (standing_bits[jw] & jbit) != 0 && (seen_bits[jw] & jbit) == 0 {
                                    seen_bits[jw] |= jbit;
                                    stack.push(if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 });
                                }
                            };
                            if x > 0 { join(i - 1, x - 1, cy, cz) }
                            if x + 1 < nx { join(i + 1, x + 1, cy, cz) }
                            if cz > 0 { join(i - nx, x, cy, cz - 1) }
                            if cz + 1 < nz { join(i + nx, x, cy, cz + 1) }
                            if cy > 0 { join(i - layer, x, cy - 1, cz) }
                            if cy + 1 < active_ny { join(i + layer, x, cy + 1, cz) }
                            if remaining == 0 {
                                break;
                            }
                        }
                        if self.stack.is_empty() {
                            let (mut mass, mut mx, mut mz) = (0.0f64, 0.0f64, 0.0f64);
                            let mut hinge: Option<usize> = None;
                            let (mut low, mut high) = ([usize::MAX; 2], [0usize; 2]);
                            for ly in (0..active_ny).rev() {
                                let l = &self.levels[ly];
                                if l.0 == 0.0 {
                                    continue;
                                }
                                mass += l.0;
                                mx += l.1;
                                mz += l.2;
                                let (cx, cz_m) = (mx / mass, mz / mass);
                                let (lo, hi) = ([l.3[0].min(low[0]), l.3[1].min(low[1])], [l.4[0].max(high[0]), l.4[1].max(high[1])]);
                                if cx < lo[0] as f64 - l.5 || cx > hi[0] as f64 + 1.0 + l.5 || cz_m < lo[1] as f64 - l.5 || cz_m > hi[1] as f64 + 1.0 + l.5 {
                                    hinge = Some(ly);
                                }
                                (low, high) = ([low[0].min(self.feet[ly].0[0]), low[1].min(self.feet[ly].0[1])], [high[0].max(self.feet[ly].1[0]), high[1].max(self.feet[ly].1[1])]);
                            }
                            if let Some(from) = hinge {
                                let min_idx = from * layer;
                                for &i in self.comp_cells.iter() {
                                    let iu = i as usize;
                                    if iu >= min_idx {
                                        let (cx, cy, cz) = self.region.place(iu);
                                        let cw = cy * layer_words + cz * words_x + (cx >> 6);
                                        let cbit = 1u64 << (cx & 63);
                                        self.loose_bits[cw] |= cbit;
                                        self.standing_bits[cw] &= !cbit;
                                        self.any_loose = true;
                                    }
                                }
                                let ops = detach_unreached_below_hinge_bits(
                                    &self.region,
                                    active_ny,
                                    words_x,
                                    layer_words,
                                    from,
                                    &self.comp_cells,
                                    false,
                                    pack,
                                    &mut self.standing_bits,
                                    &mut self.loose_bits,
                                    &mut self.stack,
                                );
                                remaining = remaining.saturating_sub(ops);
                            }
                            self.in_component = false;
                        }
                    }
                }
                SupportPhase::AdriftScan => {
                    let Some((at, radius)) = self.shove else {
                        self.prepare_extract_pieces();
                        continue;
                    };
                    let centre = [at[0] - self.region.low[0], at[1] - self.region.low[1], at[2] - self.region.low[2]];
                    let reach = (2 * radius as i64).pow(2);
                    while remaining > 0 {
                        if !self.in_component {
                            if self.scan_word >= self.total_words {
                                self.prepare_extract_pieces();
                                break;
                            }
                            let w = self.scan_word;
                            let cand = self.standing_bits[w] & !self.edge_bits[w] & !self.seen_bits[w];
                            if cand == 0 {
                                remaining -= 1;
                                Self::advance_word_cursor(&mut self.scan_word, &mut self.scan_y, &mut self.scan_z, &mut self.scan_wx, words_x, nz);
                                continue;
                            }
                            let bit = cand.trailing_zeros() as usize;
                            self.seen_bits[w] |= 1u64 << bit;
                            let sx = (self.scan_wx << 6) + bit;
                            let start = self.scan_y * layer + self.scan_z * nx + sx;
                            self.comp_cells.clear();
                            self.adrift_hard = 0;
                            self.adrift_near = i64::MAX;
                            self.stack.clear();
                            self.stack.push(if pack { pack_xyz(sx, self.scan_y, self.scan_z) } else { start as u32 });
                            self.in_component = true;
                        }
                        while let Some(raw) = self.stack.pop() {
                            remaining = remaining.saturating_sub(2);
                            let (x, cy, cz, i) = if pack {
                                let (x, cy, cz) = unpack_xyz(raw);
                                (x, cy, cz, x + nx * (cz + nz * cy))
                            } else {
                                let i = raw as usize;
                                let (x, cy, cz) = self.region.place(i);
                                (x, cy, cz, i)
                            };
                            self.comp_cells.push(i as u32);
                            self.adrift_hard += matches!(material(self.region.cells[i]), STEEL | GLASS | LAMP) as usize;
                            self.adrift_near = self.adrift_near.min(
                                (x as i64 - centre[0] as i64).pow(2)
                                    + (cy as i64 - centre[1] as i64).pow(2)
                                    + (cz as i64 - centre[2] as i64).pow(2),
                            );
                            let standing_bits = &self.standing_bits;
                            let seen_bits = &mut self.seen_bits;
                            let stack = &mut self.stack;
                            let mut join = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize| {
                                let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                let jbit = 1u64 << (nx_c & 63);
                                if (standing_bits[jw] & jbit) != 0 && (seen_bits[jw] & jbit) == 0 {
                                    seen_bits[jw] |= jbit;
                                    stack.push(if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 });
                                }
                            };
                            if x > 0 { join(i - 1, x - 1, cy, cz) }
                            if x + 1 < nx { join(i + 1, x + 1, cy, cz) }
                            if cz > 0 { join(i - nx, x, cy, cz - 1) }
                            if cz + 1 < nz { join(i + nx, x, cy, cz + 1) }
                            if cy > 0 { join(i - layer, x, cy - 1, cz) }
                            if cy + 1 < active_ny { join(i + layer, x, cy + 1, cz) }
                            if remaining == 0 {
                                break;
                            }
                        }
                        if self.stack.is_empty() {
                            if self.adrift_near <= reach && self.comp_cells.len() <= 20_000 && self.adrift_hard * 10 >= self.comp_cells.len() * 7 {
                                for &i in self.comp_cells.iter() {
                                    let (cx, cy, cz) = self.region.place(i as usize);
                                    let cw = cy * layer_words + cz * words_x + (cx >> 6);
                                    self.loose_bits[cw] |= 1u64 << (cx & 63);
                                    self.any_loose = true;
                                }
                            }
                            self.in_component = false;
                        }
                    }
                }
                SupportPhase::ExtractPieces => {
                    while remaining > 0 {
                        if !self.in_component {
                            if self.scan_word >= self.total_words {
                                let pool = !self.phone;
                                SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                    return_buf_if(pool, &mut s.loose_bits, std::mem::take(&mut self.loose_bits), bits_cap());
                                    return_buf_if(pool, &mut s.seen_bits, std::mem::take(&mut self.seen_bits), bits_cap());
                                    return_buf_if(pool, &mut s.stack, std::mem::take(&mut self.stack), SCRATCH_U32_CAP);
                                    return_buf_if(pool, &mut s.cells, std::mem::take(&mut self.comp_cells), SCRATCH_U32_CAP);
                                });
                                self.phase = SupportPhase::Done;
                                break;
                            }
                            let w = self.scan_word;
                            let cand = self.loose_bits[w] & !self.seen_bits[w];
                            if cand == 0 {
                                remaining -= 1;
                                Self::advance_word_cursor(&mut self.scan_word, &mut self.scan_y, &mut self.scan_z, &mut self.scan_wx, words_x, nz);
                                continue;
                            }
                            let bit = cand.trailing_zeros() as usize;
                            self.seen_bits[w] |= 1u64 << bit;
                            let sx = (self.scan_wx << 6) + bit;
                            let start = self.scan_y * layer + self.scan_z * nx + sx;
                            self.comp_cells.clear();
                            self.comp_edge = false;
                            self.stack.clear();
                            self.stack.push(if pack { pack_xyz(sx, self.scan_y, self.scan_z) } else { start as u32 });
                            self.in_component = true;
                        }
                        while let Some(raw) = self.stack.pop() {
                            remaining = remaining.saturating_sub(2);
                            let (x, cy, cz, i) = if pack {
                                let (x, cy, cz) = unpack_xyz(raw);
                                (x, cy, cz, x + nx * (cz + nz * cy))
                            } else {
                                let i = raw as usize;
                                let (x, cy, cz) = self.region.place(i);
                                (x, cy, cz, i)
                            };
                            self.comp_cells.push(i as u32);
                            self.comp_edge |= x == 0 || x + 1 == nx || cz == 0 || cz + 1 == nz || cy + 1 == ny;
                            let loose_bits = &self.loose_bits;
                            let seen_bits = &mut self.seen_bits;
                            let stack = &mut self.stack;
                            let mut join = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize| {
                                let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                let jbit = 1u64 << (nx_c & 63);
                                if (loose_bits[jw] & jbit) != 0 && (seen_bits[jw] & jbit) == 0 {
                                    seen_bits[jw] |= jbit;
                                    stack.push(if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 });
                                }
                            };
                            if x > 0 { join(i - 1, x - 1, cy, cz) }
                            if x + 1 < nx { join(i + 1, x + 1, cy, cz) }
                            if cz > 0 { join(i - nx, x, cy, cz - 1) }
                            if cz + 1 < nz { join(i + nx, x, cy, cz + 1) }
                            if cy > 0 { join(i - layer, x, cy - 1, cz) }
                            if cy + 1 < active_ny { join(i + layer, x, cy + 1, cz) }
                            if remaining == 0 {
                                break;
                            }
                        }
                        if self.stack.is_empty() {
                            if !self.comp_edge && !self.comp_cells.is_empty() {
                                let runs = rows(&self.region, &mut self.comp_cells);
                                for &i in &self.comp_cells {
                                    self.region.cells[i as usize] = 0;
                                }
                                if self.comp_cells.len() < 4 {
                                    self.dust.extend(runs);
                                } else {
                                    let (mut low, mut high) = ([i32::MAX; 3], [i32::MIN; 3]);
                                    for run in &runs {
                                        low = [low[0].min(run.x0), low[1].min(run.y), low[2].min(run.z)];
                                        high = [high[0].max(run.x1), high[1].max(run.y + 1), high[2].max(run.z + 1)];
                                    }
                                    self.pieces.push(Loose { runs, cells: self.comp_cells.len(), low, high });
                                }
                                remaining = remaining.saturating_sub(self.comp_cells.len());
                            }
                            self.in_component = false;
                        }
                    }
                }
                SupportPhase::Done => break,
            }
        }
        self.phase == SupportPhase::Done
    }

    /// Monotonic progress estimate in `0.0..=1.0`.
    pub fn progress(&self) -> f32 {
        if self.phase == SupportPhase::Done {
            return 1.0;
        }
        if self.phase == SupportPhase::Gather {
            return 0.20 * (self.gather_done as f32 / self.gather_total.max(1) as f32).clamp(0.0, 1.0);
        }
        let total_words = self.total_words.max(1) as f32;
        let p = match self.phase {
            SupportPhase::Gather | SupportPhase::Done => unreachable!(),
            SupportPhase::SeedPack => {
                let total_rows = (self.active_ny * self.region.size[2]).max(1) as f32;
                let done_rows = (self.seed_y * self.region.size[2] + self.seed_z) as f32;
                0.20 * (done_rows / total_rows).clamp(0.0, 1.0)
            }
            SupportPhase::SeedFrontier => {
                let frac = if self.pruned {
                    self.frontier_steps_done as f32 / self.frontier_steps_total.max(1) as f32
                } else {
                    self.frontier_word as f32 / total_words
                };
                0.20 + 0.05 * frac.clamp(0.0, 1.0)
            }
            SupportPhase::Propagate => {
                let denom = if self.pruned { self.nv_count } else { self.built_count + self.frontier_count }.max(1) as f32;
                0.25 + 0.30 * (self.order.len() as f32 / denom).clamp(0.0, 1.0)
            }
            SupportPhase::LoadAccum => {
                let denom = self.order.len().max(1) as f32;
                0.55 + 0.10 * ((self.order.len() - self.load_idx) as f32 / denom).clamp(0.0, 1.0)
            }
            SupportPhase::ColumnBearing => {
                let denom = self.loaded_cols.len().max(1) as f32;
                0.65 + 0.05 * (self.col_idx as f32 / denom).clamp(0.0, 1.0)
            }
            SupportPhase::LoadTear => {
                let denom = self.order.len().max(1) as f32;
                0.70 + 0.08 * (self.tear_idx as f32 / denom).clamp(0.0, 1.0)
            }
            SupportPhase::MarkUnreached => {
                let frac = if self.pruned {
                    self.mark_steps_done as f32 / self.mark_steps_total.max(1) as f32
                } else {
                    self.mark_word as f32 / total_words
                };
                0.78 + 0.04 * frac.clamp(0.0, 1.0)
            }
            SupportPhase::ToppleEdgeFill => {
                if !self.edge_init_done {
                    0.82 + 0.02 * (self.edge_init_word as f32 / total_words).clamp(0.0, 1.0)
                } else {
                    let passes = self.edge_fill_layers_done as f32 / (self.active_ny.max(1) as f32 * 2.0);
                    0.84 + 0.03 * (1.0 - 1.0 / (1.0 + passes))
                }
            }
            SupportPhase::ToppleScan => 0.87 + 0.05 * (self.scan_word as f32 / total_words).clamp(0.0, 1.0),
            SupportPhase::AdriftScan => 0.92 + 0.03 * (self.scan_word as f32 / total_words).clamp(0.0, 1.0),
            SupportPhase::ExtractPieces => 0.95 + 0.05 * (self.scan_word as f32 / total_words).clamp(0.0, 1.0),
        };
        if self.gather_total > 0 { 0.20 + 0.80 * p } else { p }
    }

    /// Consumes the job (completing any remaining work if called early) and returns the updated
    /// region, detached pieces, and dust runs.
    pub fn finish(mut self) -> (Region, Vec<Loose>, Vec<Run>) {
        debug_assert!(self.phase != SupportPhase::Gather, "SupportJob::finish called before Gather completed");
        while self.phase != SupportPhase::Gather && !self.step(usize::MAX / 2) {}
        let region = Region {
            low: self.region.low,
            size: self.region.size,
            cells: std::mem::take(&mut self.region.cells),
        };
        let pieces = std::mem::take(&mut self.pieces);
        let dust = std::mem::take(&mut self.dust);
        (region, pieces, dust)
    }

    /// Consumes a completed job, returning its multi-megabyte `Region` to `SUPPORT_SCRATCH` before returning `(pieces, dust)`.
    pub(crate) fn finish_pieces(mut self) -> (Vec<Loose>, Vec<Run>) {
        debug_assert!(self.phase == SupportPhase::Done, "SupportJob::finish_pieces called before Done");
        self.return_all_buffers_to_pool();
        let pieces = std::mem::take(&mut self.pieces);
        let dust = std::mem::take(&mut self.dust);
        (pieces, dust)
    }
}

impl Drop for SupportJob {
    fn drop(&mut self) {
        self.return_all_buffers_to_pool();
    }
}

/// Revalidates detached pieces and dust from an incremental [`SupportJob`] against the live world
/// (`live_kind(x, y, z, snap_kind) -> Kind`, returning `0` if cleared or the cell's current non-zero kind
/// if still solid). Cells already cleared by an overlapping blast are dropped (preventing phantom bodies);
/// solid cells whose kind changed mid-job (e.g. fire charring wood -> char) stay detached with their live
/// kind instead of being left floating; pieces partially eaten by a later edit are split into 6-connected
/// surviving components, with `< 4`-cell remnants downgraded to dust (#259, #332).
pub(crate) fn revalidate_loose(
    pieces: Vec<Loose>,
    dust: Vec<Run>,
    mut live_kind: impl FnMut(i32, i32, i32, Kind) -> Kind,
) -> (Vec<Loose>, Vec<Run>) {
    let mut out_dust: Vec<Run> = Vec::with_capacity(dust.len());
    for r in dust {
        let mut cur_k: Kind = 0;
        let mut cur_s = r.x0;
        for x in r.x0..r.x1 {
            let lk = live_kind(x, r.y, r.z, r.kind);
            if lk != cur_k {
                if cur_k != 0 {
                    out_dust.push(Run { x0: cur_s, x1: x, y: r.y, z: r.z, kind: cur_k });
                }
                cur_k = lk;
                cur_s = x;
            }
        }
        if cur_k != 0 {
            out_dust.push(Run { x0: cur_s, x1: r.x1, y: r.y, z: r.z, kind: cur_k });
        }
    }

    let mut out_pieces: Vec<Loose> = Vec::with_capacity(pieces.len());
    for p in pieces {
        let mut surv_runs: Vec<Run> = Vec::with_capacity(p.runs.len());
        let mut surv_cells = 0usize;
        let mut kind_changed = false;
        let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
        for r in &p.runs {
            let mut cur_k: Kind = 0;
            let mut cur_s = r.x0;
            for x in r.x0..r.x1 {
                let lk = live_kind(x, r.y, r.z, r.kind);
                if lk != 0 {
                    surv_cells += 1;
                    if lk != r.kind {
                        kind_changed = true;
                    }
                }
                if lk != cur_k {
                    if cur_k != 0 {
                        lo = [lo[0].min(cur_s), lo[1].min(r.y), lo[2].min(r.z)];
                        hi = [hi[0].max(x), hi[1].max(r.y + 1), hi[2].max(r.z + 1)];
                        surv_runs.push(Run { x0: cur_s, x1: x, y: r.y, z: r.z, kind: cur_k });
                    }
                    cur_k = lk;
                    cur_s = x;
                }
            }
            if cur_k != 0 {
                lo = [lo[0].min(cur_s), lo[1].min(r.y), lo[2].min(r.z)];
                hi = [hi[0].max(r.x1), hi[1].max(r.y + 1), hi[2].max(r.z + 1)];
                surv_runs.push(Run { x0: cur_s, x1: r.x1, y: r.y, z: r.z, kind: cur_k });
            }
        }
        if surv_cells == 0 {
            continue;
        }
        if surv_cells == p.cells {
            if !kind_changed {
                out_pieces.push(p);
            } else {
                out_pieces.push(Loose { runs: surv_runs, cells: p.cells, low: p.low, high: p.high });
            }
            continue;
        }
        if surv_cells < 4 {
            out_dust.extend(surv_runs);
            continue;
        }
        // Piece lost cells to an overlapping edit: split into 6-connected components so a blast through
        // the middle cannot leave two disconnected halves welded across air.
        let size = [(hi[0] - lo[0]) as usize, (hi[1] - lo[1]) as usize, (hi[2] - lo[2]) as usize];
        let [nx, ny, nz] = size;
        let layer = nx * nz;
        let mut grid = grid_of(&surv_runs, lo, size);
        let mut stack: Vec<usize> = Vec::new();
        let mut comp: Vec<(usize, Kind)> = Vec::new();
        for start in 0..grid.len() {
            let k0 = grid[start];
            if k0 == 0 {
                continue;
            }
            comp.clear();
            grid[start] = 0;
            comp.push((start, k0));
            stack.push(start);
            while let Some(i) = stack.pop() {
                let x = i % nx;
                let y = i / layer;
                let z = (i % layer) / nx;
                let mut visit = |j: usize| {
                    let kj = grid[j];
                    if kj != 0 {
                        grid[j] = 0;
                        comp.push((j, kj));
                        stack.push(j);
                    }
                };
                if x > 0 { visit(i - 1); }
                if x + 1 < nx { visit(i + 1); }
                if z > 0 { visit(i - nx); }
                if z + 1 < nz { visit(i + nx); }
                if y > 0 { visit(i - layer); }
                if y + 1 < ny { visit(i + layer); }
            }
            comp.sort_unstable_by_key(|&(i, _)| i);
            let mut runs: Vec<Run> = Vec::new();
            let (mut clo, mut chi) = ([i32::MAX; 3], [i32::MIN; 3]);
            for &(i, k) in &comp {
                let wx = lo[0] + (i % nx) as i32;
                let wy = lo[1] + (i / layer) as i32;
                let wz = lo[2] + ((i % layer) / nx) as i32;
                clo = [clo[0].min(wx), clo[1].min(wy), clo[2].min(wz)];
                chi = [chi[0].max(wx + 1), chi[1].max(wy + 1), chi[2].max(wz + 1)];
                match runs.last_mut() {
                    Some(last) if last.y == wy && last.z == wz && last.x1 == wx && last.kind == k => last.x1 += 1,
                    _ => runs.push(Run { x0: wx, x1: wx + 1, y: wy, z: wz, kind: k }),
                }
            }
            if comp.len() < 4 {
                out_dust.extend(runs);
            } else {
                out_pieces.push(Loose { runs, cells: comp.len(), low: clo, high: chi });
            }
        }
    }
    (out_pieces, out_dust)
}

