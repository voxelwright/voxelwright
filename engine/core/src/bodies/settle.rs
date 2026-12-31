use super::*;

/// Whether a body mostly of this, stopped askew, lies as rubble: masonry and glass do. Steel and wood keep their shape
/// and are cut along the world's cells as they lie.
pub(super) fn pours(material: u8) -> bool {
    brittle(material) || material == GLASS
}

/// How many cells waiting in `spilt` are laid as rubble in a 60 Hz slice: about 2 ms of `heap`.
pub(super) const HEAPS: usize = 2048;
/// How far a cell of rubble comes down a heap's side before it stays where it is, in cells sideways.
pub(super) const SLIDES: usize = 24;
/// How far up a queued rubble cell climbs to emerge from a newer solid build before searching outward sideways.
pub(super) const HEAP_CLIMB: i32 = 64;
/// The furthest a cell of rubble falls to what is under it.
pub(super) const FALLS: i32 = 3000;

/// One resting slab, in bottom-up order. Keep its fire with it until each
/// slice lands. Separate pours can have burning cells at identical coordinates.
pub(super) struct Pour {
    cells: Vec<([i32; 3], Kind)>,
    next: usize,
    fire: Vec<[i32; 3]>,
    sbv: bool,
}

impl Pour {
    /// The cells of it still to be laid.
    pub(super) fn left(&self) -> usize {
        self.cells.len() - self.next
    }
}

impl Pour {
    pub(super) fn bytes(&self) -> usize {
        self.cells.capacity() * size_of::<([i32; 3], Kind)>() + self.fire.capacity() * size_of::<[i32; 3]>()
    }
}

/// Of every hundred cells a pour lays, how many are the grey of dust rather than the colour they had (#2268: 72
/// made every heap one flat grey, navy under the night sky, whatever the building's colour).
const DUST_GREY_PERCENT: u32 = 15;

/// Roll down even a single cell. Two-cell steps can catch a walker's leading corners (#2268).
/// Keep rolling in the same direction where possible, turning only when blocked.
fn downhill(
    [x, y, z]: [i32; 3], direction: &mut usize, slide: &mut usize,
    mut full: impl FnMut([i32; 3]) -> bool, mut blocked_below: impl FnMut([i32; 3]) -> bool,
) -> Option<[i32; 3]> {
    // Directions are paired by axis. Try either side before reversing, breaking ties by position.
    let forward = *direction;
    let side = ((forward & 2) ^ 2) | (hash3(x, y, z, 77) & 1) as usize;
    let mut best = None;
    let mut reach = SLIDES - *slide;
    for next in [forward, side, side ^ 1, forward ^ 1] {
        let (dx, dz) = [(1, 0), (-1, 0), (0, 1), (0, -1)][next];
        // A fragment below a ledge rules out a landing, but the air above it
        // is still open. Find the nearest drop without crossing solid cells.
        for distance in 1..=reach {
            let (px, pz) = (x + dx * distance as i32, z + dz * distance as i32);
            let step = [px, y - 1, pz];
            if full([px, y, pz]) || full(step) { break; }
            if blocked_below(step) { continue; }
            best = Some((next, step, distance));
            reach = distance - 1;
            break;
        }
        if reach == 0 { break; }
    }
    let (next, step, distance) = best?;
    *direction = next;
    *slide += distance;
    Some(step)
}

/// A pour needs the heights already filled in each column. One index per
/// column and one link per brick avoid allocating a Vec for every column.
struct HeapColumns {
    heads: Vec<usize>,
    heights: Vec<(i32, usize)>,
}

impl HeapColumns {
    fn add(&mut self, column: usize, y: i32) {
        let next = self.heads[column];
        self.heads[column] = self.heights.len();
        self.heights.push((y, next));
    }

    fn in_column(&self, column: usize) -> impl Iterator<Item = i32> + '_ {
        let mut i = self.heads[column];
        std::iter::from_fn(move || {
            let &(y, next) = self.heights.get(i)?;
            i = next;
            Some(y)
        })
    }
}

enum DropCell {
    Blocked,
    Occupied,
    Pile,
    Clear,
}

/// Find the nearest column clear of chunks. Search opposite directions in
/// pairs to avoid favouring one face. Stop at intact walls or other bodies.
/// A short lift lets gravel leave an open crater through the air above it.
fn blast_drop(at: [i32; 3], probes: &mut usize, limit: usize, mut check: impl FnMut([i32; 3]) -> DropCell) -> Option<[i32; 3]> {
    let mut inspect = |p| {
        if *probes >= limit { return DropCell::Blocked; }
        *probes += 1;
        check(p)
    };
    let toss = hash3(at[0], at[1], at[2], 61);
    let start = (toss & 3) as usize;
    let mut y = at[1];
    for lift in [0, 6] {
        while y < at[1] + lift {
            y += 1;
            if matches!(inspect([at[0], y, at[2]]), DropCell::Blocked) { return None; }
        }
        let mut blocked = [false; 4];
        for distance in 1..=SLIDES as i32 {
            for (d, stopped) in blocked.iter_mut().enumerate() {
                if *stopped { continue; }
                let (dx, dz) = [(1, 0), (-1, 0), (0, 1), (0, -1)][start ^ d];
                let mut p = [at[0] + dx * distance, y, at[2] + dz * distance];
                match inspect(p) {
                    DropCell::Blocked => *stopped = true,
                    DropCell::Occupied => (),
                    DropCell::Clear => return Some(p),
                    DropCell::Pile => {
                        // Cross a lip that has already caught rubble before
                        // building it higher. Stay within the spill radius.
                        for _ in distance..SLIDES as i32 {
                            let next = [p[0] + dx, y, p[2] + dz];
                            match inspect(next) {
                                DropCell::Clear => return Some(next),
                                DropCell::Pile => p = next,
                                _ => break,
                            }
                        }
                        return Some(p);
                    }
                }
            }
            if blocked.iter().all(|&b| b) { break; }
        }
    }
    None
}

impl Bodies {
    /// A body of masonry that has stopped askew cannot lie as cells of the world, which are square to it: cut along
    /// them it was a slab of stairs with holes in it. It is rubble. Each of its cells, the lowest first, comes down
    /// its own column onto what is under it, and where the heap beside it is two cells or more lower, on down that
    /// side: so what lies there is a heap with nothing under it empty and sides no steeper than one in one. Most
    /// of it keeps the colour it had; a cell here and there (`DUST_GREY_PERCENT`) is the grey of its dust. `stays` is `sitting`'s answer, if asked.
    pub(super) fn pour(&mut self, body: &Body, lo: [i32; 3], hi: [i32; 3], stays: Option<&[Kind]>) {
        let (across, deep) = ((hi[0] - lo[0]) as usize, (hi[2] - lo[2]) as usize);
        let mut loose: Vec<([i32; 3], Kind)> = Vec::new();
        for y in lo[1]..hi[1] {
            for z in lo[2]..hi[2] {
                for x in lo[0]..hi[0] {
                    let k = if let Some(stays) = stays {
                        stays[(x - lo[0]) as usize + across * ((z - lo[2]) as usize + deep * (y - lo[1]) as usize)]
                    } else {
                        let (cell, _) = body.cell_at(self.origin.middle([x, y, z]));
                        if !body.solid(cell) { continue; }
                        body.cells[body.at(cell[0] as usize, cell[1] as usize, cell[2] as usize)]
                    };
                    if k != 0 { loose.push(([x, y, z], k)); }
                }
            }
        }
        if !crate::bay::on() || loose.len() <= HEAPS {
            self.heap(&loose);
        } else {
            // The streamed city can drop a whole tower in one call. The
            // smaller procedural worlds retain immediate placement.
            self.pours.push_back(Pour {
                cells: loose,
                next: 0,
                fire: std::mem::take(&mut self.fire.laying),
                sbv: self.capturing_sbv_rubble,
            });
        }
    }

    /// Lays up to `most` of the cells waiting in `spilt` as rubble, the lowest first: each comes down its own column
    /// as `heap` has it. A stopped house can spill 45,000 cells with the list full, and `heap` takes about a
    /// millisecond for 1,200, so they are laid `HEAPS` to a 60 Hz slice and not in the call that spilt them. Until
    /// then they are nowhere, for a few calls, and `busy` counts the pending queue as one active job.
    pub(super) fn lay_spilt(&mut self, most: usize) {
        if most == 0 { return; }
        // A slow frame can owe several slices. Never compound the stall by
        // heaping a whole collapsed slab on the catch-up call.
        let mut rem = most;
        if let Some(mut pour) = self.pours.pop_front() {
            rem = rem.min(HEAPS);
            let end = (pour.next + rem).min(pour.cells.len());
            let batch = &pour.cells[pour.next..end];
            // carry_settled_fire keeps only the cells that actually landed
            // in this batch. Preserve the original sources for later batches.
            self.fire.laying.clone_from(&pour.fire);
            let prev = std::mem::replace(&mut self.capturing_sbv_rubble, pour.sbv);
            self.heap(batch);
            self.capturing_sbv_rubble = prev;
            self.fire_laid(None);
            rem -= batch.len();
            if end < pour.cells.len() {
                pour.next = end;
                self.pours.push_front(pour);
            }
        }
        if rem == 0 { return; }
        if !self.spilt.is_empty() {
            let take = rem.min(self.spilt.len());
            if take < self.spilt.len() {
                self.spilt.select_nth_unstable_by_key(take - 1, |c| c.0[1]);
            }
            let mut now: Vec<([i32; 3], Kind)> = self.spilt.drain(..take).collect();
            if self.spilt.is_empty() && self.spilt.capacity() > 4096 {
                self.spilt.shrink_to(1024);
            }
            now.sort_unstable_by_key(|c| c.0[1]);
            rem = rem.saturating_sub(now.len());
            self.heap(&now);
        }
        if rem > 0 && !self.spilt_sbv.is_empty() {
            let take = rem.min(self.spilt_sbv.len());
            if take < self.spilt_sbv.len() {
                self.spilt_sbv.select_nth_unstable_by_key(take - 1, |c| c.0[1]);
            }
            let mut now: Vec<([i32; 3], Kind)> = self.spilt_sbv.drain(..take).collect();
            if self.spilt_sbv.is_empty() && self.spilt_sbv.capacity() > 4096 {
                self.spilt_sbv.shrink_to(1024);
            }
            now.sort_unstable_by_key(|c| c.0[1]);
            let prev_capture = self.capturing_sbv_rubble;
            self.capturing_sbv_rubble = true;
            self.heap(&now);
            self.capturing_sbv_rubble = prev_capture;
        }
    }

    /// Loose cells, the lowest first, each where it was when it came loose, come down as rubble: see `pour`.
    /// Uses a compact 2D `(x, z)` column-bucket grid instead of a giant 3D `FxHashMap`, skips empty `Sector::Air`
    /// sectors 64 cells at a time during vertical drops, deflects clear of active bodies in `self.list` so parked
    /// cars and loose bodies are never encased, and climbs up to `HEAP_CLIMB` cells or searches outward horizontally
    /// when a newer build covers queued cells.
    pub(super) fn heap(&mut self, loose: &[([i32; 3], Kind)]) {
        self.heap_around(loose, &[]);
    }

    /// Only the initial pile must clear the chunks from its own blast. Their IDs
    /// are in birth order and their grids have not moved or turned yet.
    pub(super) fn heap_around(&mut self, loose: &[([i32; 3], Kind)], released: &[u32]) {
        #[cfg(test)]
        let _stage = crate::bodies::stats::stages::stage("rubble");
        let _asking = crate::bodies::stats::asking(crate::bodies::stats::Asker::Rest);
        super::stats::tally(|t| t.rubble_cells = t.rubble_cells.saturating_add(super::stats::count(loose.len())));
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
            let fresh = b.lump && released.binary_search(&b.id).is_ok();
            let protect = fresh || b.live.is_some()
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
            let (mut b_lo, b_hi) = if fresh {
                // The solver's padded box would reserve an extra cell on every side.
                (b.born, std::array::from_fn(|i| b.born[i] + b.size[i] as i32))
            } else {
                let a = b.aabb();
                (origin.out(a.min.map(|v| v.floor() as i32)), origin.out(a.max.map(|v| v.ceil() as i32)))
            };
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
                ((c[0] - (b_lo[0] - 1)).max(0), h & 3, [b_lo[0] - 1, c[1], c[2]]),
                ((b_hi[0] - c[0]).max(0), (h + 1) & 3, [b_hi[0], c[1], c[2]]),
                ((c[2] - (b_lo[2] - 1)).max(0), (h + 2) & 3, [c[0], c[1], b_lo[2] - 1]),
                ((b_hi[2] - c[2]).max(0), (h + 3) & 3, [c[0], c[1], b_hi[2]]),
            ];
            opts.sort_unstable_by_key(|&(dist, tie, _)| (dist, tie));
            [opts[0].2, opts[1].2, opts[2].2, opts[3].2]
        };
        if use_grid {
            let mut cols = HeapColumns {
                heads: vec![usize::MAX; gw * gd],
                heights: Vec::with_capacity(loose.len()),
            };
            let mut col_body: Vec<u16> = if body_boxes.is_empty() { Vec::new() } else { vec![0u16; gw * gd] };
            let mut multi_col: Map<usize, Vec<u16>> = Map::default();
            let (gx1, gz1) = (gx0 + gw as i32, gz0 + gd as i32);
            if !body_boxes.is_empty() {
                for (k, &(b_lo, b_hi, idx)) in body_boxes.iter().enumerate() {
                    let b = &self.list[idx];
                    // Chunks are still grid aligned. Check their actual footprint
                    // except on phones, which reserve the whole box to bound debris work.
                    let check_gaps = self.tier != Tier::Phone && b.lump && b.count < b.cells.len()
                        && released.binary_search(&b.id).is_ok();
                    let x0 = b_lo[0].max(gx0);
                    let x1 = b_hi[0].min(gx1);
                    let z0 = b_lo[2].max(gz0);
                    let z1 = b_hi[2].min(gz1);
                    let tag = (k + 1).min(u16::MAX as usize) as u16;
                    for z in z0..z1 {
                        let row = gw * (z - gz0) as usize;
                        for x in x0..x1 {
                            if check_gaps {
                                let (bx, bz) = ((x - b_lo[0]) as usize, (z - b_lo[2]) as usize);
                                if !(0..b.size[1]).any(|y| b.cells[b.at(bx, y, bz)] != 0) { continue; }
                            }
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
            let col_has = |cols: &HeapColumns, x: i32, y: i32, z: i32| -> bool {
                if !in_grid(x, z) {
                    return true;
                }
                let ci = (x - gx0) as usize + gw * (z - gz0) as usize;
                cols.in_column(ci).any(|py| py == y)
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
            let full = |cols: &HeapColumns, ground: &mut Ground, c: [i32; 3]| -> bool {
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
                // A blocked blast must not climb through an intact lintel or
                // roof. Look through the hole and, in a crater, over its rim.
                // An earlier grain can also have fallen into this starting cell.
                if !released.is_empty() && (col_has(&cols, at[0], at[1], at[2])
                    || body_at(at).is_some() || body_top_below(at[0], at[1], at[2]).is_some())
                {
                    let Some(drop) = blast_drop(at, &mut total_escape_probes, MAX_TOTAL_ESCAPE_PROBES, |p| {
                        let [x, y, z] = p;
                        if !in_grid(x, z) || ground.solid(x, y, z) {
                            return DropCell::Blocked;
                        }
                        let ci = (x - gx0) as usize + gw * (z - gz0) as usize;
                        if col_body[ci] == 0 && !col_has(&cols, x, y, z) {
                            return if cols.in_column(ci).any(|py| py < y) { DropCell::Pile } else { DropCell::Clear };
                        }
                        if let Some(bi) = body_at(p) {
                            let id = self.list[body_boxes[bi].2].id;
                            if released.binary_search(&id).is_err() { return DropCell::Blocked; }
                        }
                        DropCell::Occupied
                    }) else { continue };
                    c = drop;
                }
                let climb_max = at[1] + HEAP_CLIMB;
                let mut climbed_free = !full(&cols, ground, c);
                if !climbed_free && !released.is_empty() { continue; }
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
                let mut direction = (hash3(at[0], at[1], at[2], 77) & 3) as usize;
                let mut deflections = 0u8;
                loop {
                    let ci = (c[0] - gx0) as usize + gw * (c[2] - gz0) as usize;
                    let col_max_below = cols.in_column(ci).filter(|&py| py < c[1]).max();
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
                    let Some(next) = downhill(c, &mut direction, &mut slide,
                        |s| full(&cols, ground, s),
                        |[x, y, z]| !released.is_empty() && body_top_below(x, y, z).is_some(),
                    ) else { break };
                    c = next;
                }
                // Never commit rubble inside a solid/body cell, on top of a protected body, or floating in empty air.
                let below = [c[0], c[1] - 1, c[2]];
                if full(&cols, ground, c) || body_at(below).is_some() || !full(&cols, ground, below) {
                    continue;
                }
                let d = hash3(c[0] >> 2, c[1] >> 1, c[2] >> 1, 91);
                let out_kind = crate::kinds::RUBBLE
                    | if d % 100 < DUST_GREY_PERCENT {
                        crate::kinds::kind(material(kind), crate::kinds::grey(4 + (d >> 8) as u8 % 3))
                    } else {
                        kind
                    };
                let ci = (c[0] - gx0) as usize + gw * (c[2] - gz0) as usize;
                cols.add(ci, c[1]);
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
            // Rubble heaps on leaves, not into them (`solid`, not `stops`, #1447): laid in a crown it cut the crown
            // apart, whose pieces fell, were laid, and cut it again, and a tower felled into a tree never came to rest.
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
                let mut direction = (hash3(at[0], at[1], at[2], 77) & 3) as usize;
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
                    let Some(next) = downhill(c, &mut direction, &mut slide, |s| full(&put, s), |_| false) else { break };
                    c = next;
                }
                let below = [c[0], c[1] - 1, c[2]];
                if full(&put, c) || body_at(below).is_some() || !full(&put, below) {
                    continue;
                }
                let d = hash3(c[0] >> 2, c[1] >> 1, c[2] >> 1, 91);
                if carry { landed.push((at, c)); }
                put.insert(c, crate::kinds::RUBBLE | if d % 100 < DUST_GREY_PERCENT { crate::kinds::kind(material(kind), crate::kinds::grey(4 + (d >> 8) as u8 % 3)) } else { kind });
            }
            cells.extend(put);
        }
        // Confined craters and the bounded search can leave no supported
        // landing. Account for those crumbs by material, including on the
        // sparse path, without adding them back inside moving bodies.
        if !released.is_empty() && cells.len() < loose.len() {
            let mut missed = [(0u32, [0; 3], 0); 16];
            for &(p, k) in loose {
                let m = &mut missed[material(k) as usize];
                *m = (m.0 + 1, p, k);
            }
            for &(_, k) in &cells {
                missed[material(k) as usize].0 -= 1;
            }
            for (n, p, k) in missed {
                if n != 0 {
                    self.record(DUST, &[(p[0] as f32).to_bits(), (p[1] as f32).to_bits(), (p[2] as f32).to_bits(), k as u32, n]);
                }
            }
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
        let is_sbv = self.capturing_sbv_rubble;
        self.deliver_settled_runs(runs, is_sbv);
    }
}

impl Bodies {
    /// Counts how many solid cells of `body` overlap solid standing world cells at its current pose.
    /// A tie keeps the snapped pose, so stop comparing once the original reaches that count.
    pub(super) fn buried_cells(&mut self, body: &Body, lo: [i32; 3], hi: [i32; 3], limit: usize) -> usize {
        let mut buried = 0usize;
        for y in lo[1]..hi[1] {
            for z in lo[2]..hi[2] {
                let mut x = lo[0];
                while x < hi[0] {
                    let end = (x | 63).min(hi[0] - 1) + 1;
                    let row = self.ground.stopping_row(x, y, z);
                    let mut bits = row.unwrap_or(u64::MAX) >> (x & 63);
                    while bits != 0 {
                        let cx = x + bits.trailing_zeros() as i32;
                        if cx >= end { break; }
                        bits &= bits - 1;
                        let (cell, _) = body.cell_at(self.origin.middle([cx, y, z]));
                        if body.solid(cell) && (row.is_some() || self.ground.stops(cx, y, z)) {
                            buried += 1;
                            if buried == limit { return buried; }
                        }
                    }
                    x = end;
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
    pub(super) fn stiff_stays_whole(&mut self, body: &Body, lo: [i32; 3], hi: [i32; 3], leaning: bool) -> bool {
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
                    (-2..=2).any(|dz| (-2..=2).any(|dx| self.ground.stops(bmx + dx, y, bmz + dz)))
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
                    (blo[2]..bhi[2]).any(|z| (blo[0]..bhi[0]).any(|x| self.ground.stops(x, y, z)))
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
                    curr_layer[row + xi] = body.solid(cell) && !ground.stops(x, y, z);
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
                    if (y == lo[1] || !prev_layer[idx]) && (ground.stops(x, y - 1, z) || loose_solid(list, x, y - 1, z)) {
                        min_floor_y.get_or_insert(y);
                        expand(&mut held_under, x, z);
                    }
                    if upper_lean {
                        let xm = (xi == 0 || !curr_layer[idx - 1]) && (ground.stops(x - 1, y, z) || loose_solid(list, x - 1, y, z));
                        let xp = (xi + 1 == across || !curr_layer[idx + 1]) && (ground.stops(x + 1, y, z) || loose_solid(list, x + 1, y, z));
                        if xm {
                            wall_xm = true;
                            expand(&mut held_wx, x, z);
                        }
                        if xp {
                            wall_xp = true;
                            expand(&mut held_wx, x, z);
                        }
                        let zm = (zi == 0 || !curr_layer[idx - across]) && (ground.stops(x, y, z - 1) || loose_solid(list, x, y, z - 1));
                        let zp = (zi + 1 == deep || !curr_layer[idx + across]) && (ground.stops(x, y, z + 1) || loose_solid(list, x, y, z + 1));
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
    pub(super) fn sitting(&mut self, body: &Body, lo: [i32; 3], hi: [i32; 3], stiff: bool, leaning: bool) -> (Option<Vec<Kind>>, Vec<([i32; 3], Kind)>) {
        #[cfg(test)]
        let sample = stats::stages::stage("rest: sample and partition");
        if stiff && self.stiff_stays_whole(body, lo, hi, leaning) {
            return (None, Vec::new());
        }
        let size = [(hi[0] - lo[0]) as usize, (hi[1] - lo[1]) as usize, (hi[2] - lo[2]) as usize];
        let at = |x: i32, y: i32, z: i32| (x - lo[0]) as usize + size[0] * ((z - lo[2]) as usize + size[2] * (y - lo[1]) as usize);
        // A cell of a chunk is its place in the box (`at`), four bytes rather than twelve: a stopped tower's chunks had
        // held 6 MB of `[x, y, z]`s grown by doubling beside the box's own maps (#1924).
        let place = |i: u32| {
            let i = i as usize;
            [lo[0] + (i % size[0]) as i32, lo[1] + (i / (size[0] * size[2])) as i32, lo[2] + (i / size[0] % size[2]) as i32]
        };
        // Which chunk each cell is of (one more than its place in `chunks`), and what it is made of.
        let mut chunk_of = vec![0u32; size[0] * size[1] * size[2]];
        let mut kinds = vec![0 as Kind; chunk_of.len()];
        let mut of: Map<[i32; 3], u32> = Map::default();
        let mut chunks: Vec<Vec<u32>> = Vec::new();
        // Keep the 27 centres for each horizontal box across adjacent
        // rows. Otherwise every new row hashes the same neighbourhood again.
        let first = lo[0].div_euclid(CHUNK);
        let mut grids: Vec<_> = (first..=(hi[0] - 1).div_euclid(CHUNK)).map(|_| VoronoiGrid::new(CHUNK)).collect();
        for y in lo[1]..hi[1] {
            for z in lo[2]..hi[2] {
                let mut end = lo[0];
                let mut id = 0;
                let mut row = None;
                for x in lo[0]..hi[0] {
                    if x == lo[0] || x & 63 == 0 {
                        row = self.ground.stopping_row(x, y, z);
                    }
                    let (cell, _) = body.cell_at(self.origin.middle([x, y, z]));
                    if !body.solid(cell) || row.map_or_else(|| self.ground.stops(x, y, z), |bits| bits >> (x & 63) & 1 != 0) {
                        continue;
                    }
                    // The nearest of middles scattered one to a box of CHUNK cells.
                    let c = [x, y, z];
                    if x >= end {
                        let vor = &mut grids[(x.div_euclid(CHUNK) - first) as usize];
                        let (best, next_x) = vor.run(c, hi[0]);
                        end = next_x;
                        id = *of.entry(best).or_insert_with(|| {
                            chunks.push(Vec::new());
                            chunks.len() as u32
                        });
                    }
                    let i = at(x, y, z);
                    chunk_of[i] = id;
                    kinds[i] = body.cells[body.at(cell[0] as usize, cell[1] as usize, cell[2] as usize)];
                    chunks[id as usize - 1].push(i as u32);
                }
            }
        }
        #[cfg(test)]
        drop(sample);
        #[cfg(test)]
        let support = stats::stages::stage("rest: support");
        // Asked again while any more are found to sit, for a chunk can sit on a chunk.
        let mut sits = vec![false; chunks.len()];
        loop {
            let mut more = false;
            for k in 0..chunks.len() {
                if sits[k] {
                    continue;
                }
                let (mut under, mut on, mut low, mut high, mut mid) = (0usize, 0usize, [i32::MAX; 2], [i32::MIN; 2], [0i64; 2]);
                for &i in &chunks[k] {
                    let [x, y, z] = place(i);
                    mid = [mid[0] + x as i64, mid[1] + z as i64];
                    let below = if y > lo[1] { chunk_of[at(x, y - 1, z)] } else { 0 };
                    if below == k as u32 + 1 {
                        continue;
                    }
                    under += 1;
                    if (below != 0 && sits[below as usize - 1]) || (below == 0 && self.ground.stops(x, y - 1, z)) {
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
        #[cfg(test)]
        drop(support);
        #[cfg(test)]
        let _convert = stats::stages::stage("rest: bodies and spill");
        // What does not sit is a body again, where it is, and will not be asked this twice. With the list full it is
        // rubble instead, and so is a chunk too small to be a body: none of it is lost.
        let body_cap = self.body_limit();
        let parent_is_sbv = body.is_sbv_tracked();
        let parent_sbv_lod = body.sbv_lod;
        let mut spill: Vec<([i32; 3], Kind)> = Vec::new();
        for (k, cells) in chunks.iter().enumerate() {
            if sits[k] {
                continue;
            }
            if self.list.len() >= body_cap {
                // No slots can open in the remaining loop. Count the overflow once
                // and keep chunk order for the bottom-first HEAPS slices.
                let overflow = || chunks[k..].iter().zip(&sits[k..]).filter_map(|(c, &held)| (!held).then_some(c));
                spill.reserve_exact(overflow().map(Vec::len).sum());
                for &i in overflow().flatten() {
                    spill.push((place(i), kinds[i as usize]));
                }
                break;
            }
            if cells.len() < 4 {
                spill.extend(cells.iter().map(|&i| (place(i), kinds[i as usize])));
                continue;
            }
            if parent_is_sbv && self.active_sbv_count() >= self.active_sbv_limit
                && !self.evict_one_sbv_fast(false, &[])
            {
                spill.extend(cells.iter().map(|&i| (place(i), kinds[i as usize])));
                continue;
            }
            let (mut low, mut high) = ([i32::MAX; 3], [i32::MIN; 3]);
            for c in cells.iter().map(|&i| place(i)) {
                for a in 0..3 {
                    low[a] = low[a].min(c[a]);
                    high[a] = high[a].max(c[a] + 1);
                }
            }
            let part = [(high[0] - low[0]) as usize, (high[1] - low[1]) as usize, (high[2] - low[2]) as usize];
            let mut grid = vec![0 as Kind; part[0] * part[1] * part[2]];
            for &i in cells {
                let c = place(i);
                grid[(c[0] - low[0]) as usize + part[0] * ((c[2] - low[2]) as usize + part[2] * (c[1] - low[1]) as usize)] = kinds[i as usize];
            }
            let mut chunk = Body::new(self.next, grid, part, low).seat(self.origin);
            self.next += 1;
            chunk.broken = 1;
            chunk.sbv_dynamic = parent_is_sbv;
            chunk.sbv_lod = if parent_is_sbv { parent_sbv_lod } else { 0 };
            chunk.lump = chunk.count < 400;
            chunk.limit_points(if chunk.count < SMALL { LUMP_POINTS } else { 48 });
            self.born(&chunk);
            if parent_is_sbv {
                self.push_sbv_body(chunk);
            } else {
                self.list.push(chunk);
                self.broadphase_stale = true;
            }
        }
        // Keep the already transformed materials, so stamping or pouring
        // the resting slab does not repeat the inverse rotation for every voxel.
        for (kind, &k) in kinds.iter_mut().zip(&chunk_of) {
            if k == 0 || !sits[k as usize - 1] { *kind = 0; }
        }
        (Some(kinds), spill)
    }
}
