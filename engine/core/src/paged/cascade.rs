//! Conservative 2x2x2 occupancy and deterministic Kind filtering. One parent
//! brick lies entirely inside one child sector, including at negative seams.
use super::{
    Change, Error, FastMap, Key, Resident, Store,
    codec::*,
    sector::{self, Sector},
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

    fn add(&mut self, id: usize) {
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
    fn ids(&self) -> impl Iterator<Item = usize> {
        self.0.iter().enumerate().flat_map(|(m, &word)| bits(word).map(move |i| m * 64 + i))
    }
    fn project(&self, key: Key, dest: &mut Self) {
        let offset = [key.x, key.y, key.z].map(|n| (n as usize & 1) * 8);
        for id in self.ids() {
            let p = brick_xyz(id);
            dest.add(brick_id(std::array::from_fn(|a| offset[a] + p[a] / 2)));
        }
    }
}

impl Key {
    pub(super) fn parent(self) -> Self {
        Self { x: self.x >> 1, y: self.y >> 1, z: self.z >> 1, level: self.level + 1 }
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

impl Store {
    fn newest<'a>(&'a self, changes: &'a [Change], key: Key) -> Option<&'a Resident> {
        changes.iter().find(|c| c.key == key).map(|c| &c.resident).or_else(|| self.active.get(&key))
    }

    fn filter(&self, source: Sector, p: [usize; 3]) -> [Kind; 64] {
        let mut cells = [0; 64];
        for (i, cell) in cells.iter_mut().enumerate() {
            let c = xyz(i);
            let origin: [usize; 3] = std::array::from_fn(|a| (p[a] & 7) * 8 + c[a] * 2);
            let brick = brick_id(origin.map(|v| v >> 2));
            let first = lane(origin);
            let mut occupied = [0; 8];
            let mut n = 0;
            for bit in [0, 1, 4, 5, 16, 17, 20, 21] {
                let k = source.cell(&self.arena, brick, first + bit) & !FINE;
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

    fn rebuild(&mut self, changes: &mut Vec<Change>, key: Key, dirty: Dirty) -> Result<usize, Error> {
        let Some(mut parent) = self.newest(changes, key).cloned() else { return Ok(0) };
        let mut records = Vec::new();
        let mut count = 0;
        let mut updated = Dirty::default();
        for id in dirty.ids() {
            let p = brick_xyz(id);
            let child = key.child(p.map(|v| v / 8));
            let Some(source) = self.newest(changes, child) else { continue };
            let cells = self.filter(source.sector, p);
            encode_brick(id, &cells, &[0; 64], &[], &mut records);
            updated.add(id);
            count += 1;
        }
        if count == 0 {
            return Ok(0);
        }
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
    pub(super) fn propagate(&mut self, changes: &mut Vec<Change>) -> Result<(), Error> {
        let mut derived = [0; 6];
        let mut next = FastMap::<Key, Dirty>::default();
        for level in 1..=5 {
            next.clear();
            for c in changes.iter() {
                if c.key.level + 1 == level && !c.dirty.empty() {
                    let parent = c.key.parent();
                    if self.newest(changes, parent).is_some() {
                        c.dirty.project(c.key, next.entry(parent).or_default());
                    }
                }
                if c.key.level == level && c.snapshot {
                    // Coarser columns may arrive either before or after a
                    // changed L0 sector. Never let a late seed undo the edit.
                    if level >= 3 {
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
                    derived[level as usize] += self.rebuild(changes, key, dirty)?;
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
        let count = self.rebuild(&mut changes, key, slice)?;
        let job = &mut self.pending[0];
        for (m, remove) in job.dirty.0.iter_mut().zip(slice.0) {
            *m &= !remove;
        }
        if job.dirty.empty() {
            self.pending.pop_front();
        }
        if count != 0 {
            let parent = key.parent();
            if parent.level <= 5 && self.active.contains_key(&parent) {
                let mut dirty = Dirty::default();
                changes[0].dirty.project(key, &mut dirty);
                self.queue(parent, dirty);
            }
            self.derived[key.level as usize] += count;
            self.commit(changes);
        }
        Ok(count)
    }
}
