//! Only removable storefronts and short-lived solver groups keep before
//! images. Ownership is per cell. Releasing one group neither resubmits
//! older operations nor disturbs neighbouring cells in the same brick.
use super::{
    Dirty, Error, FastMap, Key, Store,
    codec::*,
    mutation::{Image, Layer, Retention, TrimWrite},
    surface,
};
use crate::{Edit, Scratch};

type Address = (Key, usize);

#[derive(Clone)]
struct Saved {
    group: u32,
    mask: u64,
    before: Image,
}

#[derive(Default)]
pub(super) struct Removable {
    saved: FastMap<Address, Vec<Saved>>,
    groups: FastMap<u32, FastMap<Address, ()>>,
    sectors: FastMap<Key, usize>,
}

thread_local! {
    static WRITTEN_MASKS: std::cell::RefCell<Box<[u64; 4096]>> = std::cell::RefCell::new(Box::new([0; 4096]));
}

/// Computes per-brick 64-bit masks of cells in sector `key` explicitly written by `Edit::Rows`/`Runs`/`Boxes`.
/// Runs in O(runs_in_sector + bricks_touched) so `Removable::cover` checks overlapping ownership in O(1) per brick.
pub(super) fn fill_written_masks(key: Key, edits: &[Edit], masks: &mut [u64; 4096]) {
    masks.fill(0);
    let ox = 64i64 * key.x as i64;
    let oy = 64i64 * key.y as i64;
    let oz = 64i64 * key.z as i64;
    for e in edits {
        match e {
            Edit::Rows(r) | Edit::Runs(r) => {
                // Linear scan over runs keeps exact ownership even for unsorted solver/streamed chunks (~0.01 ms for 15k runs).
                for b in r {
                    let (by_i, bz_i) = (b.y as i64, b.z as i64);
                    if by_i < oy || by_i >= oy + 64 || bz_i < oz || bz_i >= oz + 64 {
                        continue;
                    }
                    let x0 = (b.x0 as i64).max(ox);
                    let x1 = (b.x1 as i64).min(ox + 64);
                    if x0 >= x1 {
                        continue;
                    }
                    let lx0 = (x0 - ox) as usize;
                    let lx1 = (x1 - ox) as usize;
                    let ly = (by_i - oy) as usize;
                    let lz = (bz_i - oz) as usize;
                    let by = ly >> 2;
                    let bz = lz >> 2;
                    let row_shift = 16 * (ly & 3) + 4 * (lz & 3);
                    let bx0 = lx0 >> 2;
                    let bx1 = (lx1 - 1) >> 2;
                    for bx in bx0..=bx1 {
                        let lo = if bx == bx0 { lx0 & 3 } else { 0 };
                        let hi = if bx == bx1 { (lx1 - 1) & 3 } else { 3 };
                        let x_bits = ((1u64 << (hi - lo + 1)) - 1) << lo;
                        masks[brick_id([bx, by, bz])] |= x_bits << row_shift;
                    }
                }
            }
            Edit::Boxes(boxes) => {
                for b in boxes {
                    let x0 = (b.x0 as i64).max(ox);
                    let x1 = (b.x1 as i64).min(ox + 64);
                    let y0 = (b.y0 as i64).max(oy);
                    let y1 = (b.y1 as i64).min(oy + 64);
                    let z0 = (b.z0 as i64).max(oz);
                    let z1 = (b.z1 as i64).min(oz + 64);
                    if x0 >= x1 || y0 >= y1 || z0 >= z1 {
                        continue;
                    }
                    let (lx0, lx1) = ((x0 - ox) as usize, (x1 - ox) as usize);
                    let (ly0, ly1) = ((y0 - oy) as usize, (y1 - oy) as usize);
                    let (lz0, lz1) = ((z0 - oz) as usize, (z1 - oz) as usize);
                    let (bx0, bx1) = (lx0 >> 2, (lx1 - 1) >> 2);
                    let (by0, by1) = (ly0 >> 2, (ly1 - 1) >> 2);
                    let (bz0, bz1) = (lz0 >> 2, (lz1 - 1) >> 2);
                    for by in by0..=by1 {
                        let y_lo = if by == by0 { ly0 & 3 } else { 0 };
                        let y_hi = if by == by1 { (ly1 - 1) & 3 } else { 3 };
                        for bz in bz0..=bz1 {
                            let z_lo = if bz == bz0 { lz0 & 3 } else { 0 };
                            let z_hi = if bz == bz1 { (lz1 - 1) & 3 } else { 3 };
                            for bx in bx0..=bx1 {
                                let x_lo = if bx == bx0 { lx0 & 3 } else { 0 };
                                let x_hi = if bx == bx1 { (lx1 - 1) & 3 } else { 3 };
                                let x_bits = ((1u64 << (x_hi - x_lo + 1)) - 1) << x_lo;
                                let mut xz = 0u64;
                                for dz in z_lo..=z_hi {
                                    xz |= x_bits << (4 * dz);
                                }
                                let mut xyz_mask = 0u64;
                                for dy in y_lo..=y_hi {
                                    xyz_mask |= xz << (16 * dy);
                                }
                                masks[brick_id([bx, by, bz])] |= xyz_mask;
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
}

#[derive(Default)]
pub(super) struct Writes {
    covers: Vec<(Address, Saved)>,
    hidden: Vec<(Address, usize, Image)>,
}

impl Image {
    pub fn difference(&self, after: &Self) -> u64 {
        let mut mask = 0;
        for (bit, (&old, &new)) in self.cells.iter().zip(&after.cells).enumerate() {
            if old != new {
                mask |= 1 << bit;
            }
        }
        if self.fine != after.fine {
            for (bit, ..) in self.fine.iter().chain(&after.fine) {
                if self.fine.iter().find(|t| t.0 == *bit) != after.fine.iter().find(|t| t.0 == *bit) {
                    mask |= 1 << bit;
                }
            }
        }
        mask
    }

    fn replace(&mut self, mask: u64, other: &Self) {
        let preserve_attrs = self.attrs.is_some() || other.attrs.is_some();
        let mut merged = [0u32; 64];
        if preserve_attrs {
            for bit in 0..64 {
                merged[bit] = self.attr_at(bit);
            }
        }
        for bit in bits(mask) {
            self.cells[bit] = other.cells[bit];
            if preserve_attrs {
                merged[bit] = other.attr_at(bit);
            }
        }
        if preserve_attrs {
            let custom = (0..64).any(|b| self.cells[b] != 0 && merged[b] != surface::surface(self.cells[b]));
            self.attrs = custom.then_some(merged);
        }
        if self.fine.is_empty() && other.fine.is_empty() {
            return;
        }
        self.behind.replace(mask, other.behind);
        self.fine.retain(|(i, ..)| mask & (1 << i) == 0);
        self.fine.extend(other.fine.iter().filter(|(i, ..)| mask & (1 << i) != 0).cloned());
        self.fine.sort_unstable_by_key(|v| v.0);
    }
}

impl Removable {
    // Apply only this intent to the obscured cells, too. A material-sensitive
    // blast over temporary air or a single FINE subcell cannot be handled by
    // simply revoking ownership of the whole visible cell. Batch the saved
    // bricks by depth and defer all replacements until publication succeeds.
    pub fn underlay(&self, key: Key, dirty: &Dirty, s: &mut Scratch, edits: &[Edit], trim: &mut TrimWrite, writes: &mut Writes) -> Result<FastMap<usize, u64>, Error> {
        let mut changed = FastMap::default();
        if self.saved.is_empty() {
            return Ok(changed);
        }
        let mut touched: Vec<_> = dirty.ids().filter_map(|id| self.saved.get(&(key, id)).filter(|stack| !stack.is_empty()).map(|stack| (id, stack))).collect();
        let mut depth = 0;
        while !touched.is_empty() {
            s.start(key.x, key.y, key.z, 0);
            for &(id, stack) in &touched {
                stack[depth].before.load(s, id);
            }
            for e in edits {
                crate::apply_l0(s, e);
            }
            if s.refused != 0 {
                return Err(Error::Refused);
            }
            trim.ask(key, s, touched.iter().map(|&(id, stack)| (id, &stack[depth].before)));
            for &(id, stack) in &touched {
                let saved = &stack[depth];
                let mut after = Image::read(s, id);
                let diff = saved.before.difference(&after);
                after.preserve_untouched(&saved.before, diff);
                let broke = trim.carry(key, id, &saved.before, &mut after, diff);
                let mask = saved.mask & diff;
                // What broke behind trim is not drawn, but it is permanent: the brick is kept and told of for it.
                if mask | saved.mask & broke != 0 {
                    writes.hidden.push(((key, id), depth, after));
                    *changed.entry(id).or_default() |= mask;
                }
            }
            depth += 1;
            touched.retain(|(_, stack)| stack.len() > depth);
        }
        Ok(changed)
    }

    #[inline]
    pub fn has_sector(&self, key: Key) -> bool {
        self.sectors.get(&key).is_some_and(|&n| n > 0)
    }

    pub fn with_written_masks<T>(&self, key: Key, edits: &[Edit], f: impl FnOnce(Option<&[u64; 4096]>) -> T) -> T {
        if !self.has_sector(key) {
            return f(None);
        }
        WRITTEN_MASKS.with_borrow_mut(|masks| {
            fill_written_masks(key, edits, masks);
            f(Some(masks))
        })
    }

    pub fn cover(&self, group: u32, address: Address, before: Image, mut mask: u64, written_mask: u64, writes: &mut Writes) {
        if let Some(stack) = self.saved.get(&address) {
            // A later explicit row or box also takes ownership when its
            // colour happens to match the temporary cell it covers.
            mask |= stack.iter().fold(0, |m, s| m | s.mask) & written_mask;
        }
        if mask != 0 {
            writes.covers.push((address, Saved { group, mask, before }));
        }
    }

    pub fn commit(&mut self, writes: Writes) {
        // `underlay` read these depths from the same stacks in this intent. The write is already
        // published, so one that is gone has nothing left to keep hidden.
        for (key, depth, after) in writes.hidden {
            if let Some(saved) = self.saved.get_mut(&key).and_then(|stack| stack.get_mut(depth)) {
                saved.before = after;
            }
        }
        for (address, saved) in writes.covers {
            self.groups.entry(saved.group).or_default().insert(address, ());
            let entry = self.saved.entry(address).or_default();
            if entry.is_empty() {
                *self.sectors.entry(address.0).or_default() += 1;
            }
            entry.push(saved);
        }
    }
}

impl Store {
    pub(super) fn retire(&mut self, intent: u32, group: u32, packet: &mut Vec<u32>) -> Result<(), Error> {
        self.begin(intent, packet)?;
        if group == 0 {
            return Err(Error::Invalid);
        }
        let mut changes = Vec::new();
        let mut patches = Layer::default();
        if let Some(keys) = self.removable.groups.get(&group) {
            for &address @ (key, id) in keys.keys() {
                let Some(stack) = self.removable.saved.get(&address) else { continue };
                let mut next = stack.clone();
                let current = self.overlay.sectors.get(&key).and_then(|b| b.get(&id)).ok_or(Error::Invalid)?;
                let mut image = current.clone();
                for i in (0..next.len()).rev() {
                    if next[i].group != group {
                        continue;
                    }
                    let saved = next.remove(i);
                    let mut mask = saved.mask;
                    // If a newer group obscures this one, pass the old
                    // value down to its first successor, keeping it hidden.
                    for newer in &mut next[i..] {
                        let covered = mask & newer.mask;
                        if covered == 0 {
                            continue;
                        }
                        newer.before.replace(covered, &saved.before);
                        mask &= !covered;
                    }
                    image.replace(mask, &saved.before);
                }
                let release = next.is_empty() && image.retention == Retention::Temporary;
                if release {
                    image.retention = Retention::Restore;
                }
                if &image != current {
                    patches.entry(key).or_default().insert(id, image);
                }
                changes.push((address, next, release));
            }
        }
        self.publish(intent, patches, packet)?;
        self.removable.groups.remove(&group);
        for (address @ (key, id), next, release) in changes {
            if next.is_empty() {
                if self.removable.saved.remove(&address).is_some()
                    && let Some(count) = self.removable.sectors.get_mut(&key)
                {
                    *count = count.saturating_sub(1);
                    if *count == 0 {
                        self.removable.sectors.remove(&key);
                    }
                }
                if release {
                    self.release_overlay(key, id);
                }
            } else {
                self.removable.saved.insert(address, next);
            }
        }
        Ok(())
    }
}
