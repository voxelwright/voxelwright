//! Conservative 2x2x2 occupancy and deterministic Kind filtering. One parent
//! brick lies entirely inside one child sector, including at negative seams.
use super::{
    Arena, Change, Error, FastMap, Key, Resident, Sector, Store,
    codec::*,
    mutation::{Image, Layer, Retention, read_cold_brick},
    sector, surface,
};
use crate::{
    kinds::FINE,
    tree::{Kind, UNIFORM, most},
};

#[derive(Clone, Copy, PartialEq)]
pub(super) struct Dirty(pub [u64; 64]);
impl Default for Dirty {
    fn default() -> Self {
        Self([0; 64])
    }
}

impl Dirty {
    pub fn bounds(pair: &[u32]) -> Result<Self, Error> {
        let mut out = Self::default();
        if pair[0] >> 24 != 0 || pair[1] >> 24 != 0 {
            return Err(Error::Invalid);
        }
        let range = |shift: usize| {
            let lo = ((pair[0] >> shift) & 255) as usize;
            let hi = ((pair[1] >> shift) & 255) as usize;
            if hi > 64 || lo >= hi {
                return Err(Error::Invalid);
            }
            Ok(lo / 4..hi.div_ceil(4))
        };
        let (xs, ys, zs) = (range(0)?, range(8)?, range(16)?);
        for y in ys {
            for z in zs.clone() {
                for x in xs.clone() {
                    out.add(brick_id([x, y, z]));
                }
            }
        }
        Ok(out)
    }

    pub(super) fn add(&mut self, id: usize) {
        self.0[id / 64] |= 1 << (id & 63);
    }
    pub(super) fn empty(&self) -> bool {
        self.0.iter().all(|&m| m == 0)
    }
    pub fn merge(&mut self, rhs: &Self) {
        for (a, &b) in self.0.iter_mut().zip(&rhs.0) {
            *a |= b;
        }
    }
    pub(super) fn ids(&self) -> impl Iterator<Item = usize> {
        self.0.iter().enumerate().flat_map(|(m, &word)| bits(word).map(move |i| m * 64 + i))
    }
    fn project(&self, key: Key, dest: &mut Self) {
        for id in self.ids() {
            dest.add(key.parent_brick(id));
        }
    }
}

impl Key {
    pub(super) fn parent(self) -> Self {
        Self { x: self.x >> 1, y: self.y >> 1, z: self.z >> 1, level: self.level + 1 }
    }

    pub(super) fn parent_brick(self, id: usize) -> usize {
        let offset = [self.x, self.y, self.z].map(|n| (n as usize & 1) * 8);
        let p = brick_xyz(id);
        brick_id(std::array::from_fn(|a| offset[a] + p[a] / 2))
    }

    fn child(self, offset: [usize; 3]) -> Self {
        let coord = |v: i32, a: usize| v.wrapping_mul(2) + offset[a] as i32;
        Self { x: coord(self.x, 0), y: coord(self.y, 1), z: coord(self.z, 2), level: self.level - 1 }
    }
}

pub(super) struct Job {
    pub key: Key,
    dirty: Dirty,
}

fn child_bricks(id: usize) -> impl Iterator<Item = usize> {
    let [x, y, z] = brick_xyz(id).map(|v| (v & 7) * 2);
    (0..8).map(move |i| brick_id([x + (i & 1), y + (i >> 2), z + ((i >> 1) & 1)]))
}

// A child spans 2x2x2 macros. Visit all eight together even though their
// directory indices interleave with the other seven children.
#[cfg(test)]
fn child_macros() -> impl Iterator<Item = usize> {
    (0..64).map(|i| {
        let spread = |n: usize| (n & 1) | ((n & 2) << 1) | ((n & 4) << 2);
        (spread(i >> 3) << 1) | spread(i)
    })
}

#[derive(Default)]
struct Rebuild {
    cold: Option<crate::Scratch>,
    records: Vec<u32>,
    ordered: Vec<u32>,
}

thread_local! {
    static REBUILD: std::cell::RefCell<Rebuild> = Default::default();
    static PRE_FILTERED_ATTRS: std::cell::RefCell<FastMap<(Key, usize), [u32; 64]>> = Default::default();
}

/// Temporarily exposes sparse authored attrs computed alongside `cold_l1` to `Store::propagate`
/// without bloating untinted `cold_l1` entries or retaining allocations across intents.
pub(super) fn with_prefiltered_attrs<R>(
    attrs: FastMap<(Key, usize), [u32; 64]>,
    f: impl FnOnce() -> R,
) -> R {
    if attrs.is_empty() {
        return f();
    }
    struct Reset(FastMap<(Key, usize), [u32; 64]>);
    impl Drop for Reset {
        fn drop(&mut self) {
            PRE_FILTERED_ATTRS.with_borrow_mut(|slot| {
                *slot = std::mem::take(&mut self.0);
            });
        }
    }
    let prev = PRE_FILTERED_ATTRS.with_borrow_mut(|slot| std::mem::replace(slot, attrs));
    let _guard = Reset(prev);
    f()
}

/// Decodes a resident brick's cells and optional authored `SurfaceAttr`s in one directory lookup
/// without allocating fine subcell blocks. Returns `attrs = None` for all untinted/default bricks.
pub(super) fn read_sector_brick(sector: Sector, arena: &Arena, id: usize) -> ([Kind; 64], Option<[u32; 64]>) {
    if sector.root & UNIFORM != 0 {
        return ([sector.root as Kind; 64], None);
    }
    let ptr = sector.address(arena, id);
    let mut cells = [0; 64];
    if ptr == 0 {
        return (cells, None);
    }
    let b = arena.read(ptr);
    let occ = mask(b);
    let attr = b[2] & OFFSET;
    let extras = (b[5] & 0x03ff_ffff) << 2;
    if attr == 0 && extras == 0 {
        let k = b[3] as Kind;
        for bit in bits(occ) {
            cells[bit] = k;
        }
        let a = b[4];
        if a != surface::surface(k) {
            let mut attrs = [0u32; 64];
            for bit in bits(occ) {
                attrs[bit] = a;
            }
            return (cells, Some(attrs));
        }
        return (cells, None);
    }
    let mode = b[2] >> 28;
    let block = if attr == 0 { &[] } else { arena.read(attr) };
    let side = if extras == 0 { &[] } else { arena.read(extras) };
    let special_mask = if extras == 0 { 0 } else { mask(side) };
    let mut attrs = [0u32; 64];
    let mut custom = false;
    let mut rank = 2;
    for bit in bits(occ) {
        let a = surface::read(mode, b[4], block, bit);
        attrs[bit] = a;
        let mut k = surface::kind(a);
        if special_mask & (1 << bit) != 0 {
            k = add_side(k, side[rank]);
            rank += 1;
        }
        cells[bit] = k;
        custom |= a != surface::surface(k);
    }
    (cells, custom.then_some(attrs))
}

/// Majority `SurfaceAttr` among child lanes matching `winner`, tie-breaking in lane order (matching `tree::most`).
fn winning_attr(occupied: &[Kind], occ_attrs: &[u32], winner: Kind, default_a: u32) -> u32 {
    let mut uniq = [(0u32, 0u8); 8];
    let mut ulen = 0usize;
    for (&k, &raw_a) in occupied.iter().zip(occ_attrs) {
        if k != winner {
            continue;
        }
        let a = if raw_a != 0 { raw_a } else { default_a };
        let mut found = false;
        for slot in &mut uniq[..ulen] {
            if slot.0 == a {
                slot.1 += 1;
                found = true;
                break;
            }
        }
        if !found {
            uniq[ulen] = (a, 1);
            ulen += 1;
        }
    }
    let (mut best, mut best_n) = (default_a, 0u8);
    for &(a, cnt) in &uniq[..ulen] {
        if cnt > best_n {
            best = a;
            best_n = cnt;
        }
    }
    best
}

impl Store {
    // A restored image cannot override a new seed. Retain it only until
    // its queued parent consumes it, in case the source is evicted first.
    pub(super) fn release_overlay(&mut self, key: Key, id: usize) {
        if let Some(resident) = self.active.get_mut(&key)
            && let Some(dirty) = &mut resident.edited
        {
            dirty.0[id / 64] &= !(1 << (id & 63));
            if dirty.empty() {
                resident.edited = None;
            }
        }
        if key.level >= 2 && key.level < self.filter_to {
            if let Some(image) = self.overlay.sectors.get_mut(&key).and_then(|b| b.images.get_mut(&id)) {
                image.retention = Retention::Restore;
            }
        } else {
            self.forget_overlay(key, id);
        }
    }

    fn forget_overlay(&mut self, key: Key, id: usize) {
        let Some(blocks) = self.overlay.sectors.get_mut(&key) else { return };
        if !blocks.remove(id) {
            return;
        }
        if key.level == 0 {
            self.overlay.bricks -= 1;
        }
        let parent_id = key.parent_brick(id);
        // A permanent or still-covered sibling keeps the filtered parent.
        let keep = child_bricks(parent_id).any(|b| blocks.contains_key(&b));
        if blocks.is_empty() {
            self.overlay.sectors.remove(&key);
            self.overlay.live = !self.overlay.sectors.is_empty();
        }
        if key.level == 0 {
            self.invalidate_floor_log();
        }
        if !keep && key.level < self.filter_to {
            self.release_overlay(key.parent(), parent_id);
        }
    }

    fn newest<'a>(&'a self, changes: &'a [Change], key: Key) -> Option<&'a Resident> {
        changes.iter().find(|c| c.key == key).map(|c| &c.resident).or_else(|| self.active.get(&key))
    }

    pub(super) fn filter(
        id: usize,
        read: impl Fn(usize) -> ([Kind; 64], Option<[u32; 64]>),
    ) -> ([Kind; 64], Option<[u32; 64]>) {
        let mut cells = [0; 64];
        let mut attrs = [0u32; 64];
        let mut custom = false;
        // Each child brick contributes eight parent cells. Decode its
        // directory once, preserving lane order for ties in most().
        const STARTS: [usize; 8] = [0, 2, 8, 10, 32, 34, 40, 42];
        for (brick, base) in child_bricks(id).zip(STARTS) {
            let (source, src_attrs) = read(brick);
            for first in STARTS {
                let mut occupied = [0 as Kind; 8];
                let mut occ_attrs = [0u32; 8];
                let mut n = 0;
                for bit in [0, 1, 4, 5, 16, 17, 20, 21] {
                    let idx = first + bit;
                    let k = source[idx] & !FINE;
                    if k != 0 {
                        occupied[n] = k;
                        if let Some(a) = &src_attrs {
                            occ_attrs[n] = a[idx];
                        }
                        n += 1;
                    }
                }
                if n != 0 {
                    let out = base + first / 2;
                    let winner = most(&occupied[..n]);
                    cells[out] = winner;
                    if src_attrs.is_some() {
                        let default_a = surface::surface(winner);
                        let a = winning_attr(&occupied[..n], &occ_attrs[..n], winner, default_a);
                        if a != default_a {
                            if !custom {
                                for (prev, &pk) in cells.iter().enumerate() {
                                    if pk != 0 && prev != out {
                                        attrs[prev] = surface::surface(pk);
                                    }
                                }
                                custom = true;
                            }
                            attrs[out] = a;
                        } else if custom {
                            attrs[out] = default_a;
                        }
                    } else if custom {
                        attrs[out] = surface::surface(winner);
                    }
                }
            }
        }
        (cells, custom.then_some(attrs))
    }

    fn rebuild(
        &mut self,
        changes: &mut Vec<Change>,
        staged: &mut Layer,
        key: Key,
        dirty: Dirty,
        pre_filtered: &FastMap<(Key, usize), [Kind; 64]>,
    ) -> Result<usize, Error> {
        REBUILD.with_borrow_mut(|work| {
            PRE_FILTERED_ATTRS.with_borrow(|pre_attrs| {
                self.rebuild_with(changes, staged, key, dirty, work, pre_filtered, pre_attrs)
            })
        })
    }

    fn rebuild_with(
        &mut self,
        changes: &mut Vec<Change>,
        staged: &mut Layer,
        key: Key,
        dirty: Dirty,
        work: &mut Rebuild,
        pre_filtered: &FastMap<(Key, usize), [Kind; 64]>,
        pre_attrs: &FastMap<(Key, usize), [u32; 64]>,
    ) -> Result<usize, Error> {
        let parent = self.newest(changes, key).cloned();
        let Rebuild { cold, records, ordered } = work;
        records.clear();
        let mut spans = [(0, 0); 64];
        let mut count = 0;
        let mut updated = Dirty::default();
        // Group the 64 macros into their 8 child octants ordered by (x, z, y) so vertical children share
        // bay's per-(sx, sz) column cache and each cold child calls `with_sector_columns` at most once (#2443).
        const OCTANTS: [[usize; 3]; 8] = [
            [0, 0, 0], [0, 1, 0], [0, 0, 1], [0, 1, 1],
            [1, 0, 0], [1, 1, 0], [1, 0, 1], [1, 1, 1],
        ];
        for octant in OCTANTS {
            let mut oct_macros = [0usize; 8];
            let mut oct_n = 0usize;
            for my in 0..2 {
                for mz in 0..2 {
                    for mx in 0..2 {
                        let m = lane([octant[0] * 2 + mx, octant[1] * 2 + my, octant[2] * 2 + mz]);
                        if dirty.0[m] != 0 {
                            oct_macros[oct_n] = m;
                            oct_n += 1;
                        }
                    }
                }
            }
            if oct_n == 0 {
                continue;
            }
            let child = key.child(octant);
            let source = self.newest(changes, child).filter(|r| !r.provisional);
            let all_prefiltered = source.is_none()
                && !pre_filtered.is_empty()
                && oct_macros[..oct_n].iter().all(|&m| {
                    bits(dirty.0[m]).all(|bit| pre_filtered.contains_key(&(key, m * 64 + bit)))
                });
            if source.is_none() && !all_prefiltered {
                if !staged.contains_key(&child) && !self.overlay.sectors.contains_key(&child) {
                    continue;
                }
                let staged_child = staged.get(&child);
                let overlay_child = self.overlay.sectors.get(&child);
                let mut need_xz = [0u64; 4];
                for &m in &oct_macros[..oct_n] {
                    for bit in bits(dirty.0[m]) {
                        let id = m * 64 + bit;
                        if pre_filtered.contains_key(&(key, id)) {
                            continue;
                        }
                        for b in child_bricks(id) {
                            if staged_child.is_some_and(|map| map.contains_key(&b))
                                || overlay_child.is_some_and(|map| map.contains_key(&b))
                            {
                                continue;
                            }
                            let [bx, _, bz] = brick_xyz(b);
                            let col = bz * 16 + bx;
                            need_xz[col >> 6] |= 1u64 << (col & 63);
                        }
                    }
                }
                let mut err = Ok(());
                let mut pending_staged = Vec::new();
                if need_xz == [0; 4] {
                    for &m in &oct_macros[..oct_n] {
                        let start = records.len();
                        for bit in bits(dirty.0[m]) {
                            let id = m * 64 + bit;
                            let (cells, attrs) = if let Some(&pre) = pre_filtered.get(&(key, id)) {
                                (pre, pre_attrs.get(&(key, id)).copied())
                            } else {
                                Self::filter(id, |b| read_cold_brick(staged_child, overlay_child, None, b))
                            };
                            if parent.is_some() {
                                encode_brick_with_attrs(id, &cells, attrs.as_ref(), &[0; 64], &[], records)?;
                            } else {
                                pending_staged.push((id, Image::coarse_with_attrs(cells, attrs)));
                            }
                            updated.add(id);
                            count += 1;
                        }
                        spans[m] = (start, records.len());
                    }
                } else {
                    let s = cold.get_or_insert_with(crate::Scratch::new);
                    super::pristine::with_sector_columns(s, child, need_xz, |kept, _| {
                        for &m in &oct_macros[..oct_n] {
                            let start = records.len();
                            for bit in bits(dirty.0[m]) {
                                let id = m * 64 + bit;
                                let (cells, attrs) = if let Some(&pre) = pre_filtered.get(&(key, id)) {
                                    (pre, pre_attrs.get(&(key, id)).copied())
                                } else {
                                    Self::filter(id, |b| read_cold_brick(staged_child, overlay_child, Some(kept), b))
                                };
                                if parent.is_some() {
                                    if let Err(e) = encode_brick_with_attrs(id, &cells, attrs.as_ref(), &[0; 64], &[], records) {
                                        err = Err(e);
                                        return;
                                    }
                                } else {
                                    pending_staged.push((id, Image::coarse_with_attrs(cells, attrs)));
                                }
                                updated.add(id);
                                count += 1;
                            }
                            spans[m] = (start, records.len());
                        }
                    });
                    err?;
                }
                if !pending_staged.is_empty() {
                    let entry = staged.entry(key).or_default();
                    for (id, img) in pending_staged {
                        entry.insert(id, img);
                    }
                }
            } else {
                for &m in &oct_macros[..oct_n] {
                    let start = records.len();
                    for bit in bits(dirty.0[m]) {
                        let id = m * 64 + bit;
                        let (cells, attrs) = if let Some(r) = source {
                            Self::filter(id, |b| read_sector_brick(r.sector, &self.arena, b))
                        } else if let Some(&pre) = pre_filtered.get(&(key, id)) {
                            (pre, pre_attrs.get(&(key, id)).copied())
                        } else {
                            continue;
                        };
                        if parent.is_some() {
                            encode_brick_with_attrs(id, &cells, attrs.as_ref(), &[0; 64], &[], records)?;
                        } else {
                            staged.entry(key).or_default().insert(id, Image::coarse_with_attrs(cells, attrs));
                        }
                        updated.add(id);
                        count += 1;
                    }
                    spans[m] = (start, records.len());
                }
            }
        }
        if count == 0 {
            return Ok(0);
        }
        let Some(mut parent) = parent else { return Ok(count as usize) };
        // BMD2 must still be strictly ordered. Sparse edits usually need no reordering.
        let mut end = 0;
        let sorted = spans.iter().all(|&(a, b)| {
            if a == b { return true; }
            let ok = a == end;
            end = b;
            ok
        });
        let mut data = if sorted {
            records.as_slice()
        } else {
            ordered.clear();
            for (a, b) in spans {
                ordered.extend_from_slice(&records[a..b]);
            }
            ordered.as_slice()
        };
        let (next, _) = sector::build(&mut self.arena, parent.sector, &mut data, count)?;
        parent.sector = next;
        parent.mark(&updated);
        if let Some(prior) = changes.iter_mut().find(|c| c.key == key) {
            prior.resident.sector.release(&mut self.arena);
            prior.resident = parent;
            prior.dirty.merge(&updated);
        } else {
            changes.push(Change { key, resident: parent, dirty: updated, snapshot: false });
        }
        Ok(count as usize)
    }

    fn queue(&mut self, key: Key, dirty: Dirty) {
        if let Some(job) = self.pending.iter_mut().find(|job| job.key == key) {
            job.dirty.merge(&dirty);
        } else {
            self.pending.push_back(Job { key, dirty });
        }
    }

    // When the survey changes, a queued restoration belongs to the old
    // ground. Only ancestors of extant L0 edits can override fresh seeds.
    // Reconstruct ownership once at fallback, including jobs shared with
    // permanent edits and cold bricks with no resident maker to retry them.
    pub(super) fn retain_edit_filters(&mut self) {
        if !self.overlay.live {
            self.pending.clear();
            return;
        }
        let mut owned = FastMap::<Key, Dirty>::default();
        for (&key, blocks) in &self.overlay.sectors {
            if key.level != 0 {
                continue;
            }
            for id in blocks.occupied().ids() {
                let (mut child, mut brick) = (key, id);
                while child.level < self.filter_to {
                    brick = child.parent_brick(brick);
                    child = child.parent();
                    owned.entry(child).or_default().add(brick);
                }
            }
        }
        self.overlay.sectors.retain(|key, blocks| {
            if key.level == 0 {
                return true;
            }
            let Some(keep) = owned.get(key) else { return false };
            blocks.images.retain(|&id, _| keep.0[id / 64] & (1 << (id & 63)) != 0);
            !blocks.is_empty()
        });
        self.overlay.live = !self.overlay.sectors.is_empty();
        self.pending.retain_mut(|job| {
            let Some(keep) = owned.get(&job.key) else { return false };
            for (word, mask) in job.dirty.0.iter_mut().zip(&keep.0) {
                *word &= mask;
            }
            !job.dirty.empty()
        });
    }

    // A lost or invalidated source contributes one octant of its parent.
    // Other children must still get their pending reductions.
    pub(super) fn cancel_filters(&mut self, key: Key) -> bool {
        let mut lost = false;
        self.pending.retain_mut(|job| {
            if job.key == key {
                lost = true;
                return false;
            }
            if job.key == key.parent() {
                let octant = [key.x, key.y, key.z].map(|n| (n & 1) as usize);
                for (m, bits) in job.dirty.0.iter_mut().enumerate() {
                    if *bits != 0 && xyz(m).map(|c| c / 2) == octant {
                        lost = true;
                        *bits = 0;
                    }
                }
                return !job.dirty.empty();
            }
            true
        });
        lost
    }

    // The pending queue is changed only after both synchronous stages succeed.
    pub(super) fn propagate(
        &mut self,
        changes: &mut Vec<Change>,
        staged: &mut Layer,
        pre_filtered: &FastMap<(Key, usize), [Kind; 64]>,
    ) -> Result<(), Error> {
        let live = self.overlay.live || !staged.is_empty();
        let mut derived = [0; 6];
        let mut next = FastMap::<Key, Dirty>::default();
        for level in 1..=self.filter_to {
            next.clear();
            for (&key, blocks) in staged.iter() {
                if key.level + 1 != level || self.active.contains_key(&key) {
                    continue;
                }
                let mut dirty = Dirty::default();
                for &id in blocks.keys() {
                    dirty.add(id);
                }
                dirty.project(key, next.entry(key.parent()).or_default());
            }
            for c in changes.iter() {
                if c.key.level + 1 == level && !c.dirty.empty() {
                    let parent = c.key.parent();
                    if live || self.newest(changes, parent).is_some() {
                        c.dirty.project(c.key, next.entry(parent).or_default());
                    }
                }
                if c.key.level == level && c.snapshot {
                    // Coarser columns may arrive either before or after a
                    // changed L0 sector. Never let a late seed undo the edit.
                    if level >= 3 && !live {
                        // Supersede the old job only once both synchronous
                        // stages have succeeded. Reproject current sources.
                        self.pending.retain(|j| j.key != c.key);
                    }
                    for o in 0..8 {
                        let child = c.key.child([o & 1, o >> 2, (o >> 1) & 1]);
                        if let Some(edited) = self.newest(changes, child).and_then(|r| r.edited.as_ref()) {
                            edited.project(child, next.entry(c.key).or_default());
                        }
                    }
                }
            }
            for (key, dirty) in next.drain() {
                if level <= 2 {
                    derived[level as usize] += self.rebuild(changes, staged, key, dirty, pre_filtered)?;
                } else {
                    self.queue(key, dirty);
                }
            }
        }
        for (sum, n) in self.derived.iter_mut().zip(derived) {
            *sum += n;
        }
        Ok(())
    }

    /// One bounded asynchronous slice. Each job reads the latest child and
    /// leaves its bits pending on allocation failure. Repeated edits coalesce.
    pub fn advance(&mut self, budget: usize) -> Result<usize, Error> {
        self.publications.clear();
        if budget == 0 || self.pending.is_empty() {
            return Ok(0);
        }
        let job = &self.pending[0];
        let key = job.key;
        let mut slice = Dirty::default();
        for id in job.dirty.ids().take(budget) {
            slice.add(id);
        }
        let mut changes = Vec::new();
        let mut staged = Layer::default();
        let count = self.rebuild(&mut changes, &mut staged, key, slice, &FastMap::default())?;
        let job = &mut self.pending[0];
        for (m, remove) in job.dirty.0.iter_mut().zip(slice.0) {
            *m &= !remove;
        }
        if job.dirty.empty() {
            self.pending.pop_front();
        }
        if count != 0 {
            let parent = key.parent();
            if parent.level <= self.filter_to && (self.overlay.live || self.active.contains_key(&parent)) {
                let mut dirty = Dirty::default();
                changes.first().map_or(&slice, |change| &change.dirty).project(key, &mut dirty);
                self.queue(parent, dirty);
            }
            self.derived[key.level as usize] += count;
            self.overlay.merge(staged);
            self.commit(changes);
        }
        // Only after a successful slice. A later edit to the same brick
        // replaces the restoration, so its value stays live.
        if self.overlay.live {
            for id in slice.ids() {
                let child = key.child(brick_xyz(id).map(|v| v / 8));
                for b in child_bricks(id) {
                    if self.overlay.sectors.get(&child).and_then(|m| m.get(&b)).is_some_and(|i| i.retention == Retention::Restore) {
                        self.forget_overlay(child, b);
                    }
                }
            }
        }
        Ok(count)
    }
}

#[test]
fn cold_octants_are_contiguous_and_reuse_one_sector() {
    let mut seen = [false; 64];
    let mut runs = 0;
    let mut last = None;
    for m in child_macros() {
        assert!(!seen[m]);
        seen[m] = true;
        let child = xyz(m).map(|v| v / 2);
        runs += usize::from(last != Some(child));
        last = Some(child);
    }
    assert_eq!(runs, 8);
    let key = Key { level: 1, y: 30, ..Key::default() };
    let mut store = Store::new(1 << 20);
    let mut staged = Layer::default();
    let mut dirty = Dirty::default();
    for m in 0..64 {
        let id = 64 * m;
        dirty.add(id);
        let child = key.child(xyz(m).map(|v| v / 2));
        staged.entry(child).or_default().insert(child_bricks(id).next().unwrap(), Image::coarse([8; 64]));
    }
    let mut changes = Vec::new();
    let run = |s: &mut Store, layer: &mut Layer, changes: &mut Vec<Change>| {
        assert_eq!(s.rebuild(changes, layer, key, dirty, &FastMap::default()), Ok(64));
        REBUILD.with_borrow(|w| w.cold.as_ref().unwrap().cells.as_ptr())
    };
    let first = run(&mut store, &mut staged, &mut changes);
    assert_eq!(staged[&key].len(), 64);
    store.active.insert(key, Resident::default());
    assert_eq!(first, run(&mut store, &mut staged, &mut changes));
    let parent = changes[0].resident.sector;
    for id in dirty.ids() {
        assert_eq!(parent.cell(&store.arena, id, 0), 8);
    }
}

#[test]
fn resident_filter_decodes_eight_bricks_in_lane_order() {
    let mut arena = super::Arena::new(1 << 20);
    let mut data = Vec::new();
    let mut want = [0; 64];
    for id in child_bricks(0) {
        let [x, y, z] = brick_xyz(id);
        let cells = std::array::from_fn(|bit| {
            let [a, b, c] = xyz(bit);
            let out = lane([2 * x + a / 2, 2 * y + b / 2, 2 * z + c / 2]);
            want[out] = ((out as Kind + 1) << 8) | 8;
            want[out]
        });
        encode_brick(id, &cells, &[0; 64], &[], &mut data).unwrap();
    }
    let (child, _) = sector::build(&mut arena, super::Sector::default(), &mut data.as_slice(), 8).unwrap();
    sector::DIRECTORY_LOOKUPS.set(0);
    assert_eq!(Store::filter(0, |b| read_sector_brick(child, &arena, b)), (want, None));
    assert_eq!(sector::DIRECTORY_LOOKUPS.get(), 8);
}

#[cfg(test)]
#[path = "glass_tint_tests.rs"]
mod glass_tint_tests;
