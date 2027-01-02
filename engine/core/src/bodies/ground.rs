use super::*;

const PAGE_GROUP_BIT: usize = 1 << (usize::BITS - 1);

/// How many `Sector::Bits` (172 KB each) are kept for what is asked away from every body (`sector_bits_room`).
const SECTOR_HEADROOM: usize = 96;

/// Takes edit `idx` out of one key's list, and the key out with its last.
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

/// A short-lived read-through for the rubble and sparks of this one blast.
/// Only cold sectors without fine edits are clipped. Bit i says that the corresponding
/// sector of the 3×3×3 neighbourhood was sampled throughout the cached ball.
pub(super) struct BlastPatch {
    centre: [i32; 3],
    radius: i32,
    valid: u32,
    cells: Vec<Kind>,
}

impl BlastPatch {
    fn bit(&self, key: [i32; 3]) -> u32 {
        let [x, y, z] = [0, 1, 2].map(|i| key[i] - (self.centre[i] >> 6) + 1);
        1 << (x + 3 * z + 9 * y)
    }

    pub(super) fn get(&self, x: i32, y: i32, z: i32) -> Option<Kind> {
        let [dx, dy, dz] = [x.wrapping_sub(self.centre[0]), y.wrapping_sub(self.centre[1]), z.wrapping_sub(self.centre[2])];
        let r = self.radius;
        if dx.unsigned_abs() > r as u32 || dy.unsigned_abs() > r as u32 || dz.unsigned_abs() > r as u32
            || dx * dx + dy * dy + dz * dz > r * r || self.valid & self.bit([x >> 6, y >> 6, z >> 6]) == 0 {
            return None;
        }
        let n = 2 * r + 1;
        Some(self.cells[(dx + r + n * (dz + r + n * (dy + r))) as usize])
    }

    fn apply_rows(&mut self, rows: &[Run]) {
        let r = i64::from(self.radius);
        let n = 2 * r + 1;
        let [cx, cy, cz] = self.centre.map(i64::from);
        for row in rows {
            let y = i64::from(row.y) - cy + r;
            let z = i64::from(row.z) - cz + r;
            if !(0..n).contains(&y) || !(0..n).contains(&z) { continue; }
            let x0 = (i64::from(row.x0) - cx + r).max(0);
            let x1 = (i64::from(row.x1) - cx + r).min(n);
            if x0 < x1 {
                let base = n * (z + n * y);
                self.cells[(base + x0) as usize..(base + x1) as usize].fill(crate::scratch::plain(row.kind));
            }
        }
    }

    fn copy(&mut self, key: [i32; 3], cells: &[Kind]) {
        let r = self.radius;
        let n = 2 * r + 1;
        let [x, y, z] = [0, 1, 2].map(|i| key[i] * 64 - self.centre[i] + r);
        let x0 = x.max(0);
        let x1 = (x + 64).min(n);
        if x0 >= x1 { return; }
        self.valid |= self.bit(key);
        let len = (x1 - x0) as usize;
        for iy in y.max(0)..(y + 64).min(n) {
            for iz in z.max(0)..(z + 64).min(n) {
                let from = at_cell((x0 - x) as usize, (iy - y) as usize, (iz - z) as usize);
                let to = (x0 + n * (iz + n * iy)) as usize;
                self.cells[to..to + len].copy_from_slice(&cells[from..from + len]);
            }
        }
    }
}

/// Who changed a cell (`changed_by`).
pub(super) const BUILT: u8 = 1;
pub(super) const GIVEN: u8 = 2;
#[cfg(test)]
thread_local! {
    /// So many of the first edits are a test's town and nobody's work (`changed_by`).
    pub(super) static WORLDS_OWN: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

impl Ground {
    /// Conservative overlay invalidation. A fitted front must yield to the
    /// actual edited cells, even for a hole between its mounting points.
    pub(crate) fn edited_box(&self, lo: [i32; 3], hi: [i32; 3]) -> bool {
        self.edits_touch(lo, hi, false)
    }

    /// Glazing can break further from the impact than its timber surround.
    /// Keep the broad conservative test for other street panels.
    pub(crate) fn trim_edited(&self, lo: [i32; 3], hi: [i32; 3]) -> bool {
        self.edits_touch(lo, hi, true)
    }

    /// Who last changed each cell from `lo` up to `hi`, by x, then z, then y: 0 nobody, `BUILT` someone, `GIVEN` the solver or
    /// the world putting itself back. Nothing if nobody changed any. What the paged world has confirmed it tells of no one:
    /// that is someone's too, as anything is that cannot be told from what was built. Cuts are left out: they put nothing there.
    pub(crate) fn changed_by(&self, lo: [i32; 3], hi: [i32; 3]) -> Option<Vec<u8>> {
        let size: [usize; 3] = std::array::from_fn(|a| (hi[a] - lo[a]).max(0) as usize);
        let mut who = Vec::new();
        let mut mark = |from: [i32; 3], to: [i32; 3], by: u8| {
            let (from, to): ([i32; 3], [i32; 3]) = (std::array::from_fn(|a| from[a].max(lo[a]) - lo[a]), std::array::from_fn(|a| to[a].min(hi[a]) - lo[a]));
            if (0..3).any(|a| from[a] >= to[a]) {
                return;
            }
            who.resize(size[0] * size[1] * size[2], 0);
            for y in from[1]..to[1] {
                for z in from[2]..to[2] {
                    let row = (y as usize * size[2] + z as usize) * size[0];
                    who[row + from[0] as usize..row + to[0] as usize].fill(by);
                }
            }
        };
        if self.confirmed.touches(lo, hi.map(|v| v - 1), true) {
            // (Eight cells a side at a time: most of them nobody touched.)
            let blocks = |a: usize| (lo[a]..hi[a]).step_by(8).map(move |from| (from, (from + 8).min(hi[a])));
            for ((y0, y1), (z0, z1), (x0, x1)) in blocks(1).flat_map(|y| blocks(2).flat_map(move |z| blocks(0).map(move |x| (y, z, x)))) {
                if !self.confirmed.touches([x0, y0, z0], [x1 - 1, y1 - 1, z1 - 1], true) {
                    continue;
                }
                for (y, z, x) in (y0..y1).flat_map(|y| (z0..z1).flat_map(move |z| (x0..x1).map(move |x| (y, z, x)))) {
                    if self.confirmed.touches([x, y, z], [x, y, z], true) {
                        mark([x, y, z], [x + 1, y + 1, z + 1], BUILT);
                    }
                }
            }
        }
        let s = SIDE as i32;
        let mut near: Vec<u32> = Vec::new();
        for x in lo[0].div_euclid(s)..=(hi[0] - 1).div_euclid(s) {
            for z in lo[2].div_euclid(s)..=(hi[2] - 1).div_euclid(s) {
                near.extend(self.col_edits.get(&[x, z]).into_iter().flatten().filter(|&&i| {
                    let (a, b) = self.boxes[i as usize];
                    (0..3).all(|k| a[k] < hi[k] && b[k] > lo[k])
                }));
            }
        }
        near.sort_unstable();
        near.dedup();
        #[cfg(test)]
        near.retain(|&i| i >= WORLDS_OWN.with(|n| n.get()));
        for i in near {
            let by = if self.edit_roles[i as usize] == EditRole::Ordinary { BUILT } else { GIVEN };
            match &self.edits[i as usize] {
                Edit::Runs(rows) | Edit::Rows(rows) => rows.iter().filter(|r| r.kind != 0).for_each(|r| mark([r.x0, r.y, r.z], [r.x1, r.y + 1, r.z + 1], by)),
                Edit::Boxes(boxes) => boxes.iter().filter(|b| b.kind != 0).for_each(|b| mark([b.x0, b.y0, b.z0], [b.x1, b.y1, b.z1], by)),
                Edit::Fine(rows, shift) => {
                    let n = (*shift).min(31);
                    // (One with no length would be rounded out to the cell it lies in.)
                    rows.iter().filter(|r| r.kind != 0 && r.x0 < r.x1).for_each(|r| mark([r.x0 >> n, r.y >> n, r.z >> n], [((r.x1 - 1) >> n) + 1, (r.y >> n) + 1, (r.z >> n) + 1], by));
                }
                // (A blast leaves nothing of what it takes.)
                Edit::Ball { kind: 0, .. } => {}
                Edit::Ball { centre, radius, .. } => {
                    let r = i64::from(*radius);
                    for y in (centre[1] - radius).max(lo[1])..(centre[1] + radius + 1).min(hi[1]) {
                        for z in (centre[2] - radius).max(lo[2])..(centre[2] + radius + 1).min(hi[2]) {
                            let left = r * r - i64::from(y - centre[1]).pow(2) - i64::from(z - centre[2]).pow(2);
                            if left >= 0 {
                                let w = left.isqrt() as i32;
                                mark([centre[0] - w, y, z], [centre[0] + w + 1, y + 1, z + 1], by);
                            }
                        }
                    }
                }
            }
        }
        (!who.is_empty()).then_some(who)
    }

    fn edits_touch(&self, lo: [i32; 3], hi: [i32; 3], trim: bool) -> bool {
        if (0..3).any(|i| lo[i] > hi[i]) { return false; }
        if self.confirmed.touches(lo, hi, true) || self.predicted.touches_box(lo, hi) { return true; }
        if self.edits.is_empty() { return false; }
        let s = SIDE as i32;
        for x in lo[0].div_euclid(s)..=hi[0].div_euclid(s) {
            for z in lo[2].div_euclid(s)..=hi[2].div_euclid(s) {
                if let Some(indices) = self.col_edits.get(&[x, z]) {
                    for &index in indices {
                        if matches!(self.edit_roles[index as usize], EditRole::WalkIn { .. }) { continue; }
                        let (a, b) = self.boxes[index as usize];
                        if (0..3).any(|i| a[i] > hi[i] || b[i] <= lo[i]) { continue; }
                        // The column index and union box only find candidates.
                        // Empty space between rows in a stroke is not damage.
                        let touches = |r: &Run, shift: u32| {
                            r.x0 < r.x1 && (r.x0 >> shift) <= hi[0] && ((r.x1 - 1) >> shift) >= lo[0]
                                && (lo[1]..=hi[1]).contains(&(r.y >> shift))
                                && (lo[2]..=hi[2]).contains(&(r.z >> shift))
                        };
                        let hit = match &self.edits[index as usize] {
                            Edit::Boxes(boxes) => boxes.iter().any(|r| {
                                r.x0 < r.x1 && r.y0 < r.y1 && r.z0 < r.z1
                                    && r.x0 <= hi[0] && r.x1 > lo[0] && r.y0 <= hi[1] && r.y1 > lo[1]
                                    && r.z0 <= hi[2] && r.z1 > lo[2]
                            }),
                            Edit::Runs(rows) | Edit::Rows(rows) => rows.iter().any(|r| touches(r, 0)),
                            Edit::Fine(rows, shift) => rows.iter().any(|r| touches(r, (*shift).min(31))),
                            Edit::Ball { centre, radius, kind: 0 } if trim => {
                                let bounds = crate::scratch::BlastBounds::new(*centre, *radius, crate::scratch::lumps(centre));
                                let nearest = [0, 1, 2].map(|i| centre[i].clamp(lo[i], hi[i]));
                                let distance = |p: [i32; 3]| (0..3).fold(0i64, |sum, i| {
                                    let d = i64::from(p[i]) - bounds.centre[i];
                                    sum.saturating_add(d.saturating_mul(d))
                                });
                                let hits = |p: [i32; 3]| bounds.hits(p[0].into(), p[1].into(), p[2].into(), distance(p), WOOD.into());
                                if distance(nearest) > bounds.max_r2[WOOD as usize] { continue; }
                                if hits(nearest) { return true; }
                                // At the ragged edge the nearest cell can survive while
                                // its neighbour breaks. Clip the scan to the blast box.
                                (lo[1].max(a[1])..=hi[1].min(b[1] - 1)).any(|y|
                                    (lo[2].max(a[2])..=hi[2].min(b[2] - 1)).any(|z|
                                        (lo[0].max(a[0])..=hi[0].min(b[0] - 1)).any(|x| hits([x, y, z]))))
                            }
                            Edit::Ball { .. } => true,
                        };
                        if hit { return true; }
                    }
                }
            }
        }
        false
    }

    pub fn new() -> Self {
        Ground {
            blast_patch: None,
            confirmed: Default::default(),
            predicted: Default::default(),
            edits: Vec::new(),
            edit_gen: 0,
            recent_mutations: std::collections::VecDeque::new(),
            mutation_log_cap: MUTATION_LOG_CAP,
            dropped_mutation_gen: 0,
            own_edits: Vec::new(),
            own_count: 0,
            edit_roles: Vec::new(),
            boxes: Vec::new(),
            run_index: Vec::new(),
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
            kept_pool: Vec::new(),
            bits_pool: Vec::new(),
            keep_limit: KEEPS,
            fills: 0,
            asked: 0,
            charged: false,
            latest: std::collections::VecDeque::new(),
            columns: Vec::new(),
        }
    }

    /// Inserts an edit into the parallel metadata vectors (`edits`, `ours`, `boxes`, `run_index`) and spatial indices.
    pub(super) fn insert_edit_record(&mut self, at: usize, edit: Edit, ours: bool, b: ([i32; 3], [i32; 3])) {
        let idx = RunIndex::build(&edit);
        self.edits.insert(at, edit);
        if ours {
            self.own_count += 1;
        }
        self.own_edits.insert(at, if ours { self.own_count } else { 0 });
        self.edit_roles.insert(at, if ours { EditRole::Transient } else { EditRole::Ordinary });
        self.boxes.insert(at, b);
        self.run_index.insert(at, idx);
        self.index_edit(at);
    }

    /// Indexes edit `at` into `sector_edits` and `col_edits`. Handles both O(1) appends and rare middle inserts.
    pub(super) fn index_edit(&mut self, at: usize) {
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

    /// Removes this edit's payload and spatial references. Compact the resulting holes once per batch.
    pub(crate) fn clear_edit(&mut self, at: usize) -> Option<([i32; 3], [i32; 3])> {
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
        self.edits[at] = Edit::Runs(Vec::new());
        self.run_index[at] = RunIndex::None;
        self.boxes[at] = ([i32::MAX; 3], [i32::MIN; 3]);
        if valid_box {
            self.forget((lo, hi));
            self.forget_kept(lo, hi);
            self.push_latest((lo, hi));
            self.record_mutation(true, (lo, hi));
        }
        valid_box.then_some((lo, hi))
    }

    #[cfg(test)]
    pub(crate) fn clear_runs_edit(&mut self, at: usize) -> (usize, Option<([i32; 3], [i32; 3])>) {
        let freed = match &self.edits[at] {
            Edit::Runs(runs) | Edit::Rows(runs) => runs.capacity() * std::mem::size_of::<Run>(),
            _ => return (0, None),
        };
        let freed = freed + self.run_index[at].heap_bytes();
        (freed, self.clear_edit(at))
    }

    pub(crate) fn edit_is_transient(&self, at: usize) -> bool {
        self.edit_roles[at] == EditRole::Transient
    }

    pub(crate) fn edit_is_walk_in(&self, at: usize) -> bool {
        matches!(self.edit_roles.get(at), Some(EditRole::WalkIn { .. }))
    }

    pub(crate) fn edit_group(&self, at: usize) -> Option<u32> {
        let order = self.own_edits[at];
        (order & PAGE_GROUP_BIT != 0).then_some((order & !PAGE_GROUP_BIT) as u32)
    }

    pub(crate) fn edit_serial(&self, at: usize) -> u32 {
        let order = self.own_edits[at];
        if order & PAGE_GROUP_BIT == 0 { order as u32 } else { 0 }
    }

    pub(crate) fn edit_box(&self, at: usize) -> ([i32; 3], [i32; 3]) {
        self.boxes[at]
    }

    /// All invalidated entries have already been unindexed. Remap the survivors in place.
    pub(crate) fn compact_edits(&mut self) {
        let mut remap = Vec::with_capacity(self.edits.len());
        let mut keep = 0;
        for at in 0..self.edits.len() {
            remap.push(keep as u32);
            let (lo, hi) = self.boxes[at];
            if (0..3).any(|axis| lo[axis] >= hi[axis]) {
                continue;
            }
            if at != keep {
                self.edits.swap(at, keep);
                self.own_edits.swap(at, keep);
                self.edit_roles.swap(at, keep);
                self.boxes.swap(at, keep);
                self.run_index.swap(at, keep);
            }
            keep += 1;
        }
        self.edits.truncate(keep);
        self.own_edits.truncate(keep);
        self.edit_roles.truncate(keep);
        self.boxes.truncate(keep);
        self.run_index.truncate(keep);
        let reindex = |list: &mut Vec<u32>| {
            for at in list {
                *at = remap[*at as usize];
            }
        };
        self.sector_edits.values_mut().for_each(reindex);
        self.col_edits.values_mut().for_each(reindex);
        self.shrink_edit_indices();
    }

    /// Reclaims excess hash-table and parallel-vec capacity in edit storage after phone edit pruning (#541, #544).
    pub(crate) fn shrink_edit_indices(&mut self) {
        if self.sector_edits.capacity() > self.sector_edits.len().saturating_mul(2).max(64) {
            self.sector_edits.shrink_to(self.sector_edits.len().max(32));
        }
        if self.col_edits.capacity() > self.col_edits.len().saturating_mul(2).max(32) {
            self.col_edits.shrink_to(self.col_edits.len().max(16));
        }
        let target = self.edits.len().max(64);
        if self.edits.capacity() > target.saturating_mul(4) {
            self.edits.shrink_to(target);
            self.own_edits.shrink_to(target);
            self.edit_roles.shrink_to(target);
            self.boxes.shrink_to(target);
            self.run_index.shrink_to(target);
        }
        let mut_target = self.recent_mutations.len().max(64);
        if self.recent_mutations.capacity() > mut_target.saturating_mul(2) {
            self.recent_mutations.shrink_to(mut_target);
        }
    }

    pub(crate) fn set_mutation_log_cap(&mut self, cap: usize) {
        self.mutation_log_cap = cap.max(64);
        while self.recent_mutations.len() > self.mutation_log_cap {
            if let Some((evicted_gen, _, _, _)) = self.recent_mutations.pop_front() {
                self.dropped_mutation_gen = self.dropped_mutation_gen.max(evicted_gen);
            }
        }
        if self.recent_mutations.capacity() > self.mutation_log_cap.saturating_mul(2) {
            self.recent_mutations.shrink_to(self.recent_mutations.len().max(64));
        }
    }

    /// Records a modified world-cell AABB for `Water::flowed()` in a bounded 512-entry ring so non-stepping
    /// page cores that never call `bodies_advance` cannot grow `latest` without bound, while always keeping
    /// the most recent 512 exact individual boxes intact for `Water::changed` tank-breach detection (#541).
    pub(super) fn push_latest(&mut self, b: ([i32; 3], [i32; 3])) {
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
    pub(super) fn rebuild_edit_index(&mut self) {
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
        self.trim_pools();
    }

    #[inline]
    pub(super) fn trim_pools(&mut self) {
        let kept_live = self.kept_cells_count();
        self.kept_pool.truncate(self.keep_limit.saturating_sub(kept_live));
        let bits_live = self.slots.iter().filter(|s| matches!(s, Sector::Bits(_, _, _))).count();
        self.bits_pool.truncate(self.sector_bits_limit().saturating_sub(bits_live));
    }

    #[inline]
    pub(super) fn recycle_kept(&mut self, kept: Kept) {
        if let Kept::Cells(buf) = kept {
            let kept_live = self.kept_cells_count();
            if kept_live + self.kept_pool.len() < self.keep_limit {
                self.kept_pool.push(buf);
            }
        }
    }

    #[inline]
    pub(super) fn recycle_sector(&mut self, sector: Sector) {
        if let Sector::Bits(bits, fuel, coarse) = sector {
            let bits_live = self.slots.iter().filter(|s| matches!(s, Sector::Bits(_, _, _))).count();
            if bits_live + self.bits_pool.len() < self.sector_bits_limit() {
                self.bits_pool.push((bits, fuel, coarse));
            }
        }
    }

    #[inline]
    pub(super) fn take_bits_buf(
        &mut self,
        fill_bits: u64,
        fill_coarse: Kind,
    ) -> (Box<[u64; CELLS / 64]>, Box<[u64; CELLS / 64]>, Box<Coarse>) {
        if let Some((mut bits, mut fuel, mut coarse)) = self.bits_pool.pop() {
            bits.fill(fill_bits);
            fuel.fill(0);
            coarse.reset(fill_coarse);
            (bits, fuel, coarse)
        } else {
            (Box::new([fill_bits; CELLS / 64]), Box::new([0; CELLS / 64]), Coarse::new(fill_coarse))
        }
    }

    /// Evicts `Kept::Cells` down to `target` (recycling evicted 512 KB buffers into `kept_pool`) so callers about to
    /// insert a new `Kept::Cells` reuse an existing slab with zero `dlmalloc` allocation (#544).
    pub(super) fn evict_kept_to(
        &mut self,
        target: usize,
        protect: Option<[i32; 3]>,
        protect_box: Option<([i32; 3], [i32; 3])>,
    ) {
        let in_box = |k: &[i32; 3]| {
            protect_box.is_some_and(|(lo, hi)| {
                k[0] >= lo[0] && k[0] <= hi[0] && k[1] >= lo[1] && k[1] <= hi[1] && k[2] >= lo[2] && k[2] <= hi[2]
            })
        };
        while self.kept.values().filter(|k| matches!(k.0, Kept::Cells(_))).count() > target {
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
            if let Some((removed, _)) = self.kept.remove(&oldest) {
                self.recycle_kept(removed);
            }
        }
    }

    #[inline]
    pub fn keep_limit(&self) -> usize {
        self.keep_limit
    }

    #[inline]
    pub fn kept_cells_count(&self) -> usize {
        self.kept.values().filter(|k| matches!(k.0, Kept::Cells(_))).count()
    }

    pub(super) fn evict_kept(&mut self, protect: Option<[i32; 3]>, protect_box: Option<([i32; 3], [i32; 3])>) {
        self.evict_kept_to(self.keep_limit, protect, protect_box);
        let in_box = |k: &[i32; 3]| {
            protect_box.is_some_and(|(lo, hi)| {
                k[0] >= lo[0] && k[0] <= hi[0] && k[1] >= lo[1] && k[1] <= hi[1] && k[2] >= lo[2] && k[2] <= hi[2]
            })
        };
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
    pub(crate) fn sector_bits_limit(&self) -> usize {
        if self.keep_limit <= 4 {
            8
        } else if self.keep_limit <= 8 {
            16
        } else if self.keep_limit <= 12 {
            24
        } else if self.keep_limit <= 16 {
            32
        } else {
            self.keep_limit.saturating_mul(4).clamp(128, 320)
        }
    }

    /// How many `Sector::Bits` may be held now. A pinned sector (`pin_body_sectors`, `pinned_box`) is never evicted, so
    /// once the pinned ones filled the cap every other question evicted the sector the last one made: a cut or a step
    /// asking back and forth over two sectors made both again each time (#1924). Off a phone there is always room for
    /// `SECTOR_HEADROOM` more than are pinned, up to twice the cap.
    pub(crate) fn sector_bits_room(&self) -> usize {
        let limit = self.sector_bits_limit();
        if self.keep_limit <= 16 {
            return limit;
        }
        let pinned = self
            .sectors
            .iter()
            .filter(|(k, slot)| matches!(self.slots[**slot as usize], Sector::Bits(_, _, _)) && self.is_sector_pinned(k))
            .count();
        limit.max((pinned + SECTOR_HEADROOM).min(limit * 2))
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
        let ours = self.own_edits.capacity() * std::mem::size_of::<usize>() + self.edit_roles.capacity();
        let run_idx = self.run_index.capacity() * std::mem::size_of::<RunIndex>()
            + self.run_index.iter().map(RunIndex::heap_bytes).sum::<usize>();
        let muts = self.recent_mutations.capacity() * std::mem::size_of::<(u64, bool, [i32; 3], [i32; 3])>();
        sec_table + sec_vecs + col_table + col_vecs + ours + run_idx + muts
    }

    /// Number of keys currently stored across `sector_edits` and `col_edits` (#541).
    #[inline]
    pub fn edit_index_keys(&self) -> usize {
        self.sector_edits.len() + self.col_edits.len()
    }

    /// Heap footprint of `sectors`, `slots` (`Sector::Bits`), `bits_pool`, `sector_stamps`, `spare`, and `pinned_body_sectors` (#541, #544).
    pub fn sectors_heap_bytes(&self) -> usize {
        let bits_bytes: usize = (self
            .slots
            .iter()
            .filter(|s| matches!(s, Sector::Bits(_, _, _)))
            .count()
            + self.bits_pool.len())
            * (2 * (CELLS / 64) * 8 + std::mem::size_of::<Coarse>());
        let map_bytes = self.sectors.capacity() * (std::mem::size_of::<([i32; 3], u32)>() + 4);
        let vecs = self.slots.capacity() * std::mem::size_of::<Sector>()
            + self.sector_stamps.capacity() * 4
            + self.spare.capacity() * 4
            + self.pinned_body_sectors.capacity() * 12;
        bits_bytes + map_bytes + vecs
    }

    /// Heap footprint of `kept` (`Kept::Cells` + `kept_pool` + map table) and `Ground::scratch` (#541, #544).
    pub fn kept_heap_bytes(&self) -> usize {
        let cells_bytes = (self.kept_cells_count() + self.kept_pool.len()) * CELLS * std::mem::size_of::<Kind>();
        let map_bytes = self.kept.capacity() * (std::mem::size_of::<([i32; 3], (Kept, u32))>() + 8);
        let scratch_bytes = self.scratch.cells.capacity() * std::mem::size_of::<Kind>()
            + self.scratch.fine.capacity() * std::mem::size_of::<[Kind; 512]>()
            + self.scratch.fine_of.capacity() * 16;
        cells_bytes + map_bytes + scratch_bytes + self.blast_patch.as_ref().map_or(0, |p| p.cells.capacity() * size_of::<Kind>())
    }

    /// Total number of entries in `Ground::kept` (both `Kept::Cells` and `Kept::Same`, #541).
    #[inline]
    pub fn kept_entries_count(&self) -> usize {
        self.kept.len()
    }

    #[inline]
    pub(super) fn sector_box_of(low: [i32; 3], size: [usize; 3]) -> ([i32; 3], [i32; 3]) {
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
    pub(super) fn is_sector_pinned(&self, k: &[i32; 3]) -> bool {
        if let Some((lo, hi)) = self.pinned_box {
            if k[0] >= lo[0] && k[0] <= hi[0] && k[1] >= lo[1] && k[1] <= hi[1] && k[2] >= lo[2] && k[2] <= hi[2] {
                return true;
            }
        }
        !self.pinned_body_sectors.is_empty() && self.pinned_body_sectors.binary_search(k).is_ok()
    }

    pub(super) fn unpin_box(&mut self) {
        if self.pinned_box.take().is_some() {
            self.evict_sectors(None);
        }
    }

    pub(super) fn unpin_box_if(&mut self, low: [i32; 3], size: [usize; 3]) {
        if self.pinned_box == Some(Self::sector_box_of(low, size)) {
            self.pinned_box = None;
            self.evict_sectors(None);
        }
    }

    pub(super) fn pin_body_sectors(&mut self, bodies: &[Body], origin: Origin) {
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

    pub(super) fn evict_sectors_to(&mut self, bits_target: usize, protect: Option<[i32; 3]>) {
        let mut bits_count = self
            .sectors
            .values()
            .filter(|&&slot| matches!(self.slots[slot as usize], Sector::Bits(_, _, _)))
            .count();
        while bits_count > bits_target {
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
            let old = std::mem::replace(&mut self.slots[oldest_slot as usize], Sector::Air);
            self.recycle_sector(old);
            self.spare.push(oldest_slot);
            if self.last.0 == oldest_key {
                self.last.0 = [i32::MIN; 3];
            }
            bits_count -= 1;
        }
    }

    pub(super) fn evict_sectors(&mut self, protect: Option<[i32; 3]>) {
        // Keep enough `Sector::Bits` slots for local physics (`16` on phone main keep<=8, `32` on phone mover
        // keep<=16, `128..320` on tablet/desktop), recycling evicted 172 KB triples into `bits_pool` (#255, #544).
        let sector_limit = self.sector_bits_limit();
        self.evict_sectors_to(self.sector_bits_room(), protect);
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
        self.blast_patch = None;
        self.edit_gen = self.edit_gen.saturating_add(1);
        if self.recent_mutations.len() >= self.mutation_log_cap {
            if let Some((evicted_gen, _, _, _)) = self.recent_mutations.pop_front() {
                self.dropped_mutation_gen = self.dropped_mutation_gen.max(evicted_gen);
            }
        }
        self.recent_mutations.push_back((self.edit_gen, is_fill, lo, hi));
    }

    /// Whether cached cells may have changed since a job sampled them.
    pub(super) fn changed_since(&self, generation: u64, low: [i32; 3], high: [i32; 3]) -> bool {
        generation < self.dropped_mutation_gen
            || self.recent_mutations.iter().rev().take_while(|m| m.0 > generation).any(|&(_, _, lo, hi)| {
                (0..3).all(|axis| lo[axis] < high[axis] && hi[axis] > low[axis])
            })
    }

    /// Whether any cell of a box may have been put there, or made again, since.
    pub(super) fn filled_since(&self, generation: u64, low: [i32; 3], high: [i32; 3]) -> bool {
        generation < self.dropped_mutation_gen
            || self.recent_mutations.iter().rev().take_while(|m| m.0 > generation).any(|&(_, fills, lo, hi)| {
                fills && (0..3).all(|axis| lo[axis] < high[axis] && hi[axis] > low[axis])
            })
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
    pub(super) fn collect_far_repair_sectors(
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

    /// Total edits this solver has sent, including retired ground records.
    pub fn own(&self) -> usize {
        self.own_count
    }

    /// The first retained solver edit the author had not yet heard.
    pub(super) fn edit_insert_at(&self, after: Option<usize>) -> usize {
        let Some(heard) = after else { return self.edits.len() };
        if heard >= self.own_count { return self.edits.len(); }
        self.own_edits.iter().position(|&order| order & PAGE_GROUP_BIT == 0 && order > heard)
            .unwrap_or(self.edits.len())
    }

    /// Preserve the original order of every unheard rubble edit. Only the
    /// single-row display cuts yield their repaired cells, just as on the
    /// page. Keep the original serial and conservative spatial index even
    /// when the repair covers the entire cut. The middle insertion below
    /// invalidates the cached sectors containing the changed spans.
    fn clip_display_cuts(&mut self, first: usize, repair: &Edit, (lo, hi): ([i32; 3], [i32; 3])) {
        for i in first..self.edits.len() {
            if self.edit_roles[i] != EditRole::DisplayCut { continue; }
            let (a, b) = self.boxes[i];
            if (0..3).any(|k| a[k] >= hi[k] || b[k] <= lo[k]) { continue; }
            let Edit::Boxes(cuts) = &mut self.edits[i] else { unreachable!() };
            let mut laid = crate::scratch::Laid::within(a, b);
            let rows: Vec<_> = cuts.iter().map(|c| Run { x0: c.x0, x1: c.x1, y: c.y0, z: c.z0, kind: 0 }).collect();
            laid.take(&rows, false);
            match repair {
                Edit::Ball { centre, radius, kind: 0 } => laid.blast(*centre, *radius, crate::scratch::lumps(centre)),
                Edit::Ball { centre, radius, .. } => laid.ball(*centre, *radius),
                Edit::Boxes(boxes) => laid.boxes(boxes),
                Edit::Runs(rows) | Edit::Rows(rows) | Edit::Fine(rows, _) => {
                    let shift = match repair { Edit::Fine(_, shift) => (*shift).min(31), _ => 0 };
                    for r in rows {
                        if r.x0 >= r.x1 { continue; }
                        let (y, z) = (r.y >> shift, r.z >> shift);
                        if y < a[1] || y >= b[1] || z < a[2] || z >= b[2] { continue; }
                        laid.boxes(&[BoxRun { x0: r.x0 >> shift, x1: ((r.x1 - 1) >> shift) + 1, y0: y, y1: y + 1, z0: z, z1: z + 1, kind: 0 }]);
                    }
                }
            }
            *cuts = laid.rows().into_iter().map(|r| BoxRun {
                x0: r.x0, x1: r.x1, y0: r.y, y1: r.y + 1, z0: r.z, z1: r.z + 1, kind: 0,
            }).collect();
        }
    }

    #[cfg(test)]
    pub(crate) fn push_walk_in(&mut self, edit: Edit, after: Option<usize>) {
        self.push_grouped_walk_in(edit, after, 0);
    }

    pub(crate) fn push_grouped_walk_in(&mut self, edit: Edit, after: Option<usize>, group: u32) {
        let at = self.edit_insert_at(after);
        let stocked = match &edit {
            Edit::Ball { kind, .. } => display_glass(*kind),
            Edit::Boxes(boxes) => boxes.iter().any(|b| display_glass(b.kind)),
            Edit::Rows(rows) | Edit::Runs(rows) | Edit::Fine(rows, _) => rows.iter().any(|r| display_glass(r.kind)),
        };
        self.push(edit, false, after);
        self.edit_roles[at] = EditRole::WalkIn { stocked };
        if group != 0 {
            self.own_edits[at] = PAGE_GROUP_BIT | group as usize;
        }
    }

    /// Check the exact stroke at the impact, not the bounding box of a rotated room.
    pub(super) fn walk_in_kind(&self, [x, y, z]: [i32; 3]) -> Option<Kind> {
        let key = [x, y, z].map(|v| v.div_euclid(SIDE as i32));
        let (pos, kind) = self.eval_edits_at(x, y, z, key, false)?.0?;
        matches!(self.edit_roles[self.sector_edits[&key][pos] as usize], EditRole::WalkIn { .. }).then_some(kind)
    }

    pub(super) fn overlaps_display(&self, low: [i32; 3], size: [usize; 3]) -> bool {
        self.edit_roles.iter().zip(&self.boxes).any(|(role, (lo, hi))| {
            matches!(role, EditRole::WalkIn { stocked: true }) && (0..3).all(|i| lo[i] < low[i] + size[i] as i32 && hi[i] > low[i])
        })
    }

    /// Whether a cell was emptied to build there, by boxes the page laid, as a garage's bay is, and not by the solver or a
    /// blast. None where nothing has touched the cell, or only a shop's room: that is no damage to the front (`edits_touch`),
    /// and what hangs over the shop stays. (What the solver cut is told again without its mark when a world is replayed.
    /// Then it counts as built, and what hung there goes without falling a second time.)
    pub(super) fn cleared_to_build(&self, at: [i32; 3]) -> Option<bool> {
        let key = at.map(|v| v.div_euclid(SIDE as i32));
        let (found, blast) = self.eval_edits_at(at[0], at[1], at[2], key, false)?;
        let Some((pos, kind)) = found else { return blast.then_some(false) };
        let i = self.sector_edits[&key][pos] as usize;
        if self.edit_is_walk_in(i) { return None; }
        Some(kind == 0 && matches!(self.edits[i], Edit::Boxes(_)) && self.edit_roles[i] != EditRole::Transient)
    }

    /// Whether a shop's room put its own air, glass or wood here. What has broken since is looked through: splinters
    /// that came to lie in the hole of one shot made the next one there a hit on the house (#2504).
    pub(super) fn walk_in_fitting(&self, at: [i32; 3]) -> bool {
        let key = at.map(|v| v.div_euclid(SIDE as i32));
        let mut before = usize::MAX;
        while let Some((Some((pos, kind)), _)) = self.eval_edits_before(at[0], at[1], at[2], key, before, false) {
            if self.edit_is_walk_in(self.sector_edits[&key][pos] as usize) {
                return matches!(material(kind), 0 | GLASS | WOOD);
            }
            if kind != 0 && !crate::kinds::rubble(kind) {
                return false;
            }
            before = pos;
        }
        false
    }

    /// Whether a shop's room opened up any of the box.
    pub(super) fn overlaps_walk_in(&self, low: [i32; 3], high: [i32; 3]) -> bool {
        self.edit_roles.iter().zip(&self.boxes).any(|(role, (lo, hi))| {
            matches!(role, EditRole::WalkIn { .. }) && (0..3).all(|a| lo[a] < high[a] && hi[a] > low[a])
        })
    }

    /// Whether any of a loose piece is a house's own: neither a shop's room nor rubble.
    pub(super) fn of_house(&self, runs: &[Run]) -> bool {
        runs.iter().any(|r| !crate::kinds::rubble(r.kind) && self.walk_in_kind([r.x0, r.y, r.z]).is_none())
    }

    /// Makes one sector of `region` what it would be had no shop been opened up there: every other edit is in it, so
    /// what a blast took is gone (#2504). None of the shop is, for its posts and its awning take load too.
    pub(super) fn close_walk_ins(&mut self, key: [i32; 3], region: &mut Region) {
        let Some(indices) = self.sector_edits.get(&key) else { return };
        if !indices.iter().any(|&i| self.edit_is_walk_in(i as usize)) {
            return;
        }
        let (edits, roles) = (&self.edits, &self.edit_roles);
        let others = indices.iter().filter(|&&i| !matches!(roles[i as usize], EditRole::WalkIn { .. }));
        fill_of(&mut self.scratch, key[0], key[1], key[2], 0, others.map(|&i| &edits[i as usize]));
        region.take_cells(Some(&self.scratch.cells), 0, key[0], key[1], key[2]);
        region.leave_fittings(key);
    }

    /// An edit of rows that `mend_rows` told.
    pub(crate) fn push_given_back(&mut self, edit: Edit, after: Option<usize>) {
        let at = self.edit_insert_at(after);
        self.push(edit, false, after);
        self.edit_roles[at] = EditRole::GivenBack;
    }

    pub(crate) fn push_transient(&mut self, edit: Edit, after: Option<usize>, group: u32) {
        let at = self.edit_insert_at(after);
        self.push(edit, false, after);
        self.edit_roles[at] = EditRole::Transient;
        if group != 0 {
            self.own_edits[at] = PAGE_GROUP_BIT | group as usize;
        }
    }

    /// Opens a resident sector for a partial write, recycling a slab before upgrading a uniform sector.
    fn kept_for_write(&mut self, key: [i32; 3], value: Kind) -> Option<&mut [Kind]> {
        let (kept, _) = self.kept.get(&key)?;
        if let Kept::Same(kind) = *kept {
            if kind == value {
                return None;
            }
            if self.kept_pool.is_empty() && self.kept_cells_count() >= self.keep_limit {
                self.evict_kept_to(self.keep_limit - 1, Some(key), None);
            }
            let cells = if let Some(mut cells) = self.kept_pool.pop() {
                cells.fill(kind);
                cells
            } else {
                vec![kind; CELLS].into_boxed_slice()
            };
            self.kept.get_mut(&key).unwrap().0 = Kept::Cells(cells);
        }
        match &mut self.kept.get_mut(&key)?.0 {
            Kept::Cells(cells) => Some(cells),
            Kept::Same(_) => unreachable!(),
        }
    }

    /// Adds an edit. One of the solver's own goes last. Anyone else's goes where its maker put it: after the first
    /// `after` of the solver's own edits (the ones its maker had heard of), so that the page, its workers and
    /// this solver all apply the same edits in the same order.
    pub fn push(&mut self, e: Edit, ours: bool, after: Option<usize>) {
        let at = if ours { self.edits.len() } else { self.edit_insert_at(after) };
        let b = reach(&e);
        let last = at == self.edits.len();
        if !last { self.clip_display_cuts(at, &e, b); }
        let mut refused = Vec::new();
        if last {
            let (edits, index) = (&self.edits, &self.sector_edits);
            refused = self.confirmed.apply_edit(&e, &mut self.scratch, |s, key| {
                let reaching = index.get(&key).into_iter().flatten();
                fill_of(s, key[0], key[1], key[2], 0, reaching.map(|&i| &edits[i as usize]));
            });
        }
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
                    for r in runs {
                        let sy = r.y >> 6;
                        let sz = r.z >> 6;
                        let ly = (r.y & 63) as usize;
                        let lz = (r.z & 63) as usize;
                        for sx in r.x0 >> 6..=(r.x1 - 1) >> 6 {
                            let (x0, x1) = (r.x0.max(sx * s), r.x1.min((sx + 1) * s));
                            if x0 >= x1 {
                                continue;
                            }
                            let Some(cells) = self.kept_for_write([sx, sy, sz], r.kind) else { continue };
                            let i = at_cell((x0 & 63) as usize, ly, lz);
                            cells[i..i + (x1 - x0) as usize].fill(r.kind);
                        }
                    }
                }
            }
            (Edit::Boxes(boxes), true) => {
                if !self.kept.is_empty() {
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
                                    let key = [sx, sy, sz];
                                    let x0 = (bx.x0.max(sx * s) & 63) as usize;
                                    let x1 = (bx.x1.min((sx + 1) * s) - sx * s) as usize;
                                    if x0 >= x1 || y0 >= y1 || z0 >= z1 {
                                        continue;
                                    }
                                    if x0 == 0 && x1 == SIDE && y0 == 0 && y1 == SIDE && z0 == 0 && z1 == SIDE {
                                        if let Some((kept, _)) = self.kept.get_mut(&key) {
                                            let old = std::mem::replace(kept, Kept::Same(bx.kind));
                                            self.recycle_kept(old);
                                        }
                                        continue;
                                    }
                                    let Some(cells) = self.kept_for_write(key, bx.kind) else { continue };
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
            _ => self.forget_kept(b.0, b.1),
        }
        let is_fill = !last || edit_is_fill(&e);
        // The immediate heap can put rows back before ignition.
        let patch = self.blast_patch.take().filter(|_| last).and_then(|mut patch| {
            let (Edit::Rows(rows) | Edit::Runs(rows)) = &e else { return None };
            patch.apply_rows(rows);
            Some(patch)
        });
        self.insert_edit_record(at, e, ours, b);
        // Sectors are made again from this index, without what is confirmed in them. One that refused the edit for
        // what it holds would take it then, so it is not told of it.
        for key in refused {
            remove_idx(&mut self.sector_edits, &key, at as u32);
        }
        self.push_latest(b);
        self.record_mutation(is_fill, b);
        self.blast_patch = patch;
    }

    /// Takes back the last edit: the sectors it reached are forgotten again.
    #[cfg(test)]
    pub(super) fn undo(&mut self) {
        if let (Some(_), Some(serial), Some(b), Some(_)) =
            (self.edits.pop(), self.own_edits.pop(), self.boxes.pop(), self.run_index.pop())
        {
            self.edit_roles.pop();
            self.own_count -= usize::from(serial != 0 && serial & PAGE_GROUP_BIT == 0);
            self.rebuild_edit_index();
            self.forget(b);
            self.forget_kept(b.0, b.1);
            self.record_mutation(true, b);
        }
    }

    /// Invalidate only derived query caches. Survey eviction must keep
    /// absolute edits, while a worker epoch change drops the projection.
    pub(crate) fn confirm(&mut self, packet: &[u32], damage: &[u32]) -> Result<(), crate::paged::Error> {
        if packet.is_empty() {
            self.confirmed = Default::default();
            self.predicted.clear();
            self.forget_all();
            return Ok(());
        }
        for key in self.confirmed.accept(packet, damage)? {
            let lo = key.map(|n| n * 64);
            let hi = lo.map(|n| n.saturating_add(64));
            self.forget_kept(lo, hi);
            self.forget((lo, hi));
            self.record_mutation(true, (lo, hi));
        }
        Ok(())
    }

    /// Every sector made is forgotten: asked for again, each is made from the edits as they are now read.
    pub(crate) fn forget_all(&mut self) {
        self.forget(([i32::MIN; 3], [i32::MAX; 3]));
        self.kept.clear();
        self.kept_pool.clear();
        self.bits_pool.clear();
        self.record_mutation(true, ([i32::MIN; 3], [i32::MAX; 3]));
    }

    /// What was made of the columns from (x0, z0) to (x1, z1) is forgotten (#526: a pack of the Bay came there after
    /// it was asked about, when it was water): asked for again, it is made from the packs and the edits as they are now.
    pub(crate) fn forget_columns(&mut self, x0: i32, z0: i32, x1: i32, z1: i32) {
        let (lo, hi) = ([x0, i32::MIN, z0], [x1, i32::MAX, z1]);
        self.forget((lo, hi));
        self.forget_kept(lo, hi);
        self.record_mutation(true, (lo, hi));
    }

    fn forget_kept(&mut self, lo: [i32; 3], hi: [i32; 3]) {
        let s = SIDE as i32;
        let kept_pool = &mut self.kept_pool;
        let keep_limit = self.keep_limit;
        let mut live_cells = self.kept.values().filter(|v| matches!(v.0, Kept::Cells(_))).count();
        self.kept.retain(|k, v| {
            let keeps = (0..3).any(|a| (k[a] + 1) * s <= lo[a] || k[a] * s >= hi[a]);
            if !keeps && matches!(v.0, Kept::Cells(_)) {
                live_cells = live_cells.saturating_sub(1);
                if live_cells + kept_pool.len() < keep_limit {
                    if let Kept::Cells(buf) = std::mem::replace(&mut v.0, Kept::Same(0)) {
                        kept_pool.push(buf);
                    }
                }
            }
            keeps
        });
    }

    pub(super) fn forget(&mut self, (lo, hi): ([i32; 3], [i32; 3])) {
        let s = SIDE as i32;
        let bits_limit = self.sector_bits_limit();
        let spare = &mut self.spare;
        let slots = &mut self.slots;
        let bits_pool = &mut self.bits_pool;
        let mut live_bits = slots.iter().filter(|s| matches!(s, Sector::Bits(_, _, _))).count();
        self.sectors.retain(|k, slot| {
            let keeps = (0..3).any(|a| (k[a] + 1) * s <= lo[a] || k[a] * s >= hi[a]);
            if !keeps {
                // Recycle `Sector::Bits` heap buffers (~172 KB each) into `bits_pool` to avoid `dlmalloc` churn (#544).
                let old = std::mem::replace(&mut slots[*slot as usize], Sector::Air);
                if let Sector::Bits(bits, fuel, coarse) = old {
                    live_bits = live_bits.saturating_sub(1);
                    if live_bits + bits_pool.len() < bits_limit {
                        bits_pool.push((bits, fuel, coarse));
                    }
                }
                spare.push(*slot);
            }
            keeps
        });
        self.last.0 = [i32::MIN; 3];
    }

    /// Marks a sector known to be 100% air (e.g. cleared by a skyscraper collapse wave) as `Kept::Same(0)` and
    /// `Sector::Air` (zero heap memory) so falling chunks tumbling through emptied sky never trigger `fill_of`.
    pub(super) fn mark_air(&mut self, key: [i32; 3]) {
        self.asked = self.asked.wrapping_add(1);
        let stamp = self.asked;
        if let Some((old, _)) = self.kept.insert(key, (Kept::Same(0), stamp)) {
            self.recycle_kept(old);
        }
        if self.kept.len() > self.keep_limit.saturating_mul(8).max(64) {
            self.evict_kept(Some(key), None);
        }
        match self.sectors.get(&key).copied() {
            Some(slot) => {
                let old = std::mem::replace(&mut self.slots[slot as usize], Sector::Air);
                self.recycle_sector(old);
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

    pub(super) fn rows(&mut self, runs: &[Run]) {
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
                    let (bits, fuel, coarse) = if let Some((mut b, mut f, mut c)) = self.bits_pool.pop() {
                        b.fill(if solid { u64::MAX } else { 0 });
                        f.fill(0);
                        c.reset(if solid { EARTH as Kind } else { 0 });
                        (b, f, c)
                    } else {
                        (Box::new([if solid { u64::MAX } else { 0 }; CELLS / 64]), Box::new([0; CELLS / 64]), Coarse::new(if solid { EARTH as Kind } else { 0 }))
                    };
                    *sector = Sector::Bits(bits, fuel, coarse);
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
    pub(super) fn boxes_update(&mut self, boxes: &[BoxRun]) {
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
                            let (bits, fuel, coarse) = if let Some((mut b, mut f, mut c)) = self.bits_pool.pop() {
                                b.fill(if solid { u64::MAX } else { 0 });
                                f.fill(0);
                                c.reset(if solid { EARTH as Kind } else { 0 });
                                (b, f, c)
                            } else {
                                (Box::new([if solid { u64::MAX } else { 0 }; CELLS / 64]), Box::new([0; CELLS / 64]), Coarse::new(if solid { EARTH as Kind } else { 0 }))
                            };
                            *sector = Sector::Bits(bits, fuel, coarse);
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
    pub(super) fn keep(&mut self, key: [i32; 3]) {
        self.keep_with_protect(key, None);
    }

    pub(super) fn keep_with_protect(&mut self, key: [i32; 3], protect_box: Option<([i32; 3], [i32; 3])>) {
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
        self.confirmed.project(key, &mut self.scratch.cells);
        self.store_with_protect(key, protect_box);
    }

    /// Keeps what the scratch holds as a sector's cells. The longest unasked for of those kept as cells make room.
    pub(super) fn store(&mut self, key: [i32; 3]) {
        self.store_with_protect(key, None);
    }

    // A cold blast visits dozens of 64³ sectors. A bitwise reduction lets
    // Wasm scan several cells at once, without a branch on every cell.
    pub(super) fn note_charges(&mut self) {
        if !self.charged {
            self.charged = charged(self.scratch.cells.iter().fold(0, |bits, k| bits | k));
        }
    }

    pub(super) fn store_with_protect(&mut self, key: [i32; 3], protect_box: Option<([i32; 3], [i32; 3])>) {
        self.note_charges();
        self.store_scanned(key, protect_box);
    }

    fn store_scanned(&mut self, key: [i32; 3], protect_box: Option<([i32; 3], [i32; 3])>) {
        let first = self.scratch.cells[0];
        let uniform = self.scratch.cells.iter().all(|&k| k == first);
        if !uniform {
            if let Some((Kept::Cells(existing), stamp)) = self.kept.get_mut(&key) {
                existing.copy_from_slice(&self.scratch.cells);
                *stamp = self.asked;
                return;
            }
        }
        let kept = if uniform {
            Kept::Same(first)
        } else {
            if self.kept_pool.is_empty() && self.kept_cells_count() >= self.keep_limit {
                self.evict_kept_to(self.keep_limit.saturating_sub(1), Some(key), protect_box);
            }
            let buf = if let Some(mut b) = self.kept_pool.pop() {
                b.copy_from_slice(&self.scratch.cells);
                b
            } else {
                self.scratch.cells.clone().into_boxed_slice()
            };
            Kept::Cells(buf)
        };
        if let Some((old, _)) = self.kept.insert(key, (kept, self.asked)) {
            self.recycle_kept(old);
        }
        self.evict_kept(Some(key), protect_box);
        if self.kept.len() > 4096 {
            // The one just stored stays, whatever it is: whoever asked for it reads it next (a sector all of one
            // kind, asked for after 4,096 others, was dropped here and the read then failed: #264, a survey).
            self.kept.retain(|k, kept| *k == key || matches!(kept.0, Kept::Cells(_)));
        }
    }

    /// One sector as the world stands, in the scratch.
    pub(super) fn fill(&mut self, key: [i32; 3]) {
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
    pub(super) fn region_sector(&mut self, sx: i32, sy: i32, sz: i32, last_col: &mut Option<(i32, i32, (i32, i32))>, sbox: ([i32; 3], [i32; 3]), avoid_evict: bool, regather: bool, region: &mut Region) -> bool {
        let cold = self.sector_into(sx, sy, sz, last_col, sbox, avoid_evict, regather, region);
        // (All who ask here ask what holds what.)
        region.leave_fittings([sx, sy, sz]);
        cold
    }

    #[allow(clippy::too_many_arguments)]
    fn sector_into(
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
        self.note_charges();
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
            if self.kept_pool.is_empty() && cells_in_kept >= self.keep_limit {
                self.evict_kept_to(self.keep_limit.saturating_sub(1), Some(key), Some(sbox));
            }
            let buf = if let Some(mut b) = self.kept_pool.pop() {
                b.copy_from_slice(&self.scratch.cells);
                b
            } else {
                self.scratch.cells.clone().into_boxed_slice()
            };
            if let Some((old, _)) = self.kept.insert(key, (Kept::Cells(buf), self.asked)) {
                self.recycle_kept(old);
            }
            self.evict_kept(Some(key), Some(sbox));
            if let Some((Kept::Cells(cells), _)) = self.kept.get(&key) {
                region.take_cells(Some(cells), 0, sx, sy, sz);
            }
        } else {
            region.take_cells(Some(&self.scratch.cells), 0, sx, sy, sz);
        }
        true
    }

    /// Fills one sector-aligned vertical slab `[y0..y1)` of an existing `region` in-place (zero temporary slab
    /// allocation, #544). Used by `nav::heightfield::TileExtract` during sliced `nav_upkeep`.
    pub(crate) fn region_slab_into(&mut self, sx: i32, sy: i32, sz: i32, region: &mut Region) {
        let s = SIDE as i32;
        let sbox = (
            region.low.map(|v| v.div_euclid(s)),
            [
                (region.low[0] + region.size[0] as i32 - 1).div_euclid(s),
                (region.low[1] + region.size[1] as i32 - 1).div_euclid(s),
                (region.low[2] + region.size[2] as i32 - 1).div_euclid(s),
            ],
        );
        let mut last_col: Option<(i32, i32, (i32, i32))> = None;
        // (With its fittings, as `region` has them: who walks there ducks under a fire escape.)
        self.sector_into(sx, sy, sz, &mut last_col, sbox, false, false, region);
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
            self.sector_into(sx, sy, sz, &mut last_col, sbox, false, false, region);
        });
        region
    }

    /// Returns `true` if an identical blast already exists in `self.edits` with no subsequent filling edit
    /// overlapping `(lo, hi)`, meaning a repeated blast at the exact same spot cannot empty any cell.
    pub(super) fn is_duplicate_blast(&self, at: [i32; 3], radius: i32, (lo, hi): ([i32; 3], [i32; 3])) -> bool {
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
    pub(super) fn sync_sector_after_clear(&mut self, key: [i32; 3], cells: &[Kind], x0: usize, x1: usize, y0: usize, y1: usize, z0: usize, z1: usize) {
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
    pub(super) fn blast_stream(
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
                self.insert_edit_record(insert_at, edit, false, b);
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

        let mut patch: Option<BlastPatch> = None;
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
                                    if let Some((old, _)) = self.kept.insert(key, (Kept::Same(0), stamp)) {
                                        self.recycle_kept(old);
                                    }
                                    if let Some(&slot) = self.sectors.get(&key) {
                                        let old = std::mem::replace(&mut self.slots[slot as usize], Sector::Air);
                                        self.recycle_sector(old);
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
                    let clipped = !was_kept && skip_glass_only && (6..=32).contains(&radius)
                        && crate::bay::on() && !crate::podium::on() && !self.sectors.contains_key(&key)
                        && !self.confirmed.holds(&key) && !self.scratch.fine_detail
                        && record_at == Some(self.edits.len())
                        && self.sector_edits.get(&key).is_none_or(|ids| {
                            ids.iter().all(|&i| !matches!(self.edits[i as usize], Edit::Fine(..)))
                        });
                    if clipped {
                        self.scratch.start(sx, sy, sz, 0);
                        super::stats::built_a_sector();
                        crate::bay::make_clipped(&mut self.scratch, Some((at, max_non_glass_r2 as i32)));
                        if let Some(ids) = self.sector_edits.get(&key) {
                            for &i in ids { crate::apply_l0(&mut self.scratch, &self.edits[i as usize]); }
                            self.note_charges();
                        }
                    } else if let Some((kept, st)) = self.kept.get_mut(&key) {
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
                        self.note_charges();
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
                            let (start, end) = if clipped {
                                let left = max_non_glass_r2 - dyz2;
                                if left < 0 { continue; }
                                let dx = (left as f32).sqrt() as i32;
                                let mid = at[0] - x_base;
                                ((mid - dx).max(0) as usize, (mid + dx + 1).clamp(0, s) as usize)
                            } else {
                                (x0, x1)
                            };
                            for x in start..end {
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

                    // Smaller blasts get a brick check immediately after the carve.
                    // Retain the whole sampled ball there, falling back to a scalar
                    // query only at the corners of the brick crop. Large charges
                    // need just the ignition ball. Neither radius exceeds 48.
                    let patch_radius = if radius <= 24 { (max_non_glass_r2 as f32).sqrt() as i32 } else { radius.saturating_mul(3) / 2 };
                    if clipped && d2_box <= i64::from(patch_radius).pow(2) {
                        let r = patch_radius;
                        patch.get_or_insert_with(|| BlastPatch {
                            centre: at, radius: r, valid: 0, cells: vec![0; (2 * r + 1).pow(3) as usize],
                        }).copy(key, &self.scratch.cells);
                    }
                    if record_at.is_some() && !clipped {
                        // Cold cells were scanned for charges before clearing.
                        // Keep outer glass-only sectors only if uniform, so they
                        // cannot evict the upcoming support box on a phone.
                        if !was_kept || changed {
                            let first = self.scratch.cells[0];
                            if was_kept || in_protect(key) || self.scratch.cells.iter().all(|&k| k == first) {
                                self.store_scanned(key, protect_box);
                            }
                        }
                        if changed && self.sectors.contains_key(&key) {
                            let cells_tmp = std::mem::take(&mut self.scratch.cells);
                            self.sync_sector_after_clear(key, &cells_tmp, x0, x1, y0, y1, z0, z1);
                            self.scratch.cells = cells_tmp;
                        }
                    }
                }
            }
        }
        if let Some(insert_at) = record_at {
            let last = insert_at == self.edits.len();
            self.insert_edit_record(insert_at, edit, false, (lo, hi));
            self.push_latest((lo, hi));
            self.record_mutation(!last, (lo, hi));
            self.blast_patch = patch;
        }
    }

    /// Slow-path blast when an earlier `after` overlaps subsequent solver edits: diffs one 512 KB sector at a time
    /// instead of allocating two simultaneous 15.3 MB `Region`s, skips corner/air sectors, uses a single-pass
    /// fast-path on sectors with no post-`insert_at` edits, and keeps `protect_box` sectors cached for `release_in`.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn blast_stream_overlap(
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

        let insert_at = self.edit_insert_at(after);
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
                    // A one-cell chip also needs cold glass for the support decision in Bodies::blast.
                    if radius != 1
                        && d2_box > max_non_glass_r2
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
}

impl Default for Ground {
    fn default() -> Self {
        Self::new()
    }
}

#[test]
fn fitted_faces_ignore_gaps_in_compound_edits() {
    let mut ground = Ground::new();
    let valid = BoxRun { x0: 9, x1: 10, y0: 0, y1: 1, z0: 0, z1: 1, kind: 0 };
    for empty in [BoxRun { x0: 0, x1: 0, ..valid }, BoxRun { x0: 0, x1: 1, y1: 0, ..valid },
                      BoxRun { x0: 0, x1: 1, z1: 0, ..valid }] {
        ground.push(Edit::Boxes(vec![empty, valid]), false, None);
        assert!(!ground.edited_box([-1; 3], [1; 3]));
        assert!(ground.edited_box([9, 0, 0], [9, 0, 0]));
    }
    for shift in [0, 2, 3] {
        let rows = [-5, 5].map(|x| Run { x0: x << shift, x1: (x << shift) + 1, y: 0, z: 0, kind: 0 });
        let edit = if shift == 0 { Edit::Runs(rows.to_vec()) } else { Edit::Fine(rows.to_vec(), shift) };
        ground.push(edit, false, None);
        assert!(!ground.edited_box([-4, 0, 0], [4, 0, 0]));
        assert!(ground.edited_box([-5, 0, 0], [-5, 0, 0]));
    }
}
