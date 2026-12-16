//! Conservative 2x2x2 occupancy and deterministic Kind filtering. One parent
//! brick lies entirely inside one child sector, including at negative seams.
use super::{
    Change, Error, FastMap, Key, Resident, Store,
    codec::*,
    mutation::{Image, Layer, Retention, index},
    sector,
};
use crate::{
    kinds::FINE,
    tree::{Kind, most},
};

#[derive(Clone, Copy)]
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

    fn parent_brick(self, id: usize) -> usize {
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
            if let Some(image) = self.overlay.sectors.get_mut(&key).and_then(|b| b.get_mut(&id)) {
                image.retention = Retention::Restore;
            }
        } else {
            self.forget_overlay(key, id);
        }
    }

    fn forget_overlay(&mut self, key: Key, id: usize) {
        let Some(blocks) = self.overlay.sectors.get_mut(&key) else { return };
        if blocks.remove(&id).is_none() {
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
        if !keep && key.level < self.filter_to {
            self.release_overlay(key.parent(), parent_id);
        }
    }

    fn newest<'a>(&'a self, changes: &'a [Change], key: Key) -> Option<&'a Resident> {
        changes.iter().find(|c| c.key == key).map(|c| &c.resident).or_else(|| self.active.get(&key))
    }

    fn filter(p: [usize; 3], read: impl Fn(usize, usize) -> Kind) -> [Kind; 64] {
        let mut cells = [0; 64];
        for (i, cell) in cells.iter_mut().enumerate() {
            let c = xyz(i);
            let origin: [usize; 3] = std::array::from_fn(|a| (p[a] & 7) * 8 + c[a] * 2);
            let brick = brick_id(origin.map(|v| v >> 2));
            let first = lane(origin);
            let mut occupied = [0; 8];
            let mut n = 0;
            for bit in [0, 1, 4, 5, 16, 17, 20, 21] {
                let k = read(brick, first + bit) & !FINE;
                if k != 0 {
                    occupied[n] = k;
                    n += 1;
                }
            }
            if n != 0 {
                *cell = most(&occupied[..n]);
            }
        }
        cells
    }

    fn rebuild(&mut self, changes: &mut Vec<Change>, staged: &mut Layer, key: Key, dirty: Dirty) -> Result<usize, Error> {
        let parent = self.newest(changes, key).cloned();
        let mut scratch = None;
        let mut loaded = None;
        let mut records = Vec::new();
        let mut count = 0;
        let mut updated = Dirty::default();
        for id in dirty.ids() {
            let p = brick_xyz(id);
            let child = key.child(p.map(|v| v / 8));
            let cells = if let Some(source) = self.newest(changes, child).filter(|r| !r.provisional) {
                Self::filter(p, |id, bit| source.sector.cell(&self.arena, id, bit))
            } else {
                // A child may be provisional, already evicted, or
                // have been edited before its first seed. Sample a pristine
                // sector plus absolute changes, never the operation log.
                if !staged.contains_key(&child) && !self.overlay.sectors.contains_key(&child) {
                    continue;
                }
                let s = scratch.get_or_insert_with(crate::Scratch::new);
                if loaded != Some(child) {
                    crate::fill(s, child.x, child.y, child.z, child.level, &[]);
                    for layer in [&self.overlay.sectors, &*staged] {
                        if let Some(blocks) = layer.get(&child) {
                            for (&id, image) in blocks {
                                for (bit, &k) in image.cells.iter().enumerate() {
                                    s.cells[index(id, bit)] = k;
                                }
                            }
                        }
                    }
                    loaded = Some(child);
                }
                Self::filter(p, |id, bit| s.cells[index(id, bit)])
            };
            if parent.is_some() {
                encode_brick(id, &cells, &[0; 64], &[], &mut records)?;
            } else {
                staged.entry(key).or_default().insert(id, Image::coarse(cells));
            }
            updated.add(id);
            count += 1;
        }
        if count == 0 {
            return Ok(0);
        }
        let Some(mut parent) = parent else { return Ok(count as usize) };
        let (next, _) = sector::build(&mut self.arena, parent.sector, &mut records.as_slice(), count)?;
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
            for &id in blocks.keys() {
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
            blocks.retain(|&id, _| keep.0[id / 64] & (1 << (id & 63)) != 0);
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
    pub(super) fn propagate(&mut self, changes: &mut Vec<Change>, staged: &mut Layer) -> Result<(), Error> {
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
                    derived[level as usize] += self.rebuild(changes, staged, key, dirty)?;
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
        let count = self.rebuild(&mut changes, &mut staged, key, slice)?;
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
