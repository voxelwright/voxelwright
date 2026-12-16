//! Only removable storefronts and short-lived solver groups keep before
//! images. Ownership is per cell. Releasing one group neither resubmits
//! older operations nor disturbs neighbouring cells in the same brick.
use super::{
    Dirty, Error, FastMap, Key, Store,
    codec::*,
    mutation::{Image, Layer, Retention},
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
    pub fn underlay(&self, key: Key, dirty: &Dirty, s: &mut Scratch, edits: &[Edit], writes: &mut Writes) -> Result<FastMap<usize, u64>, Error> {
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
            for &(id, stack) in &touched {
                let saved = &stack[depth];
                let mut after = Image::read(s, id);
                let diff = saved.before.difference(&after);
                after.preserve_untouched(&saved.before, diff);
                let mask = saved.mask & diff;
                if mask != 0 {
                    writes.hidden.push(((key, id), depth, after));
                    *changed.entry(id).or_default() |= mask;
                }
            }
            depth += 1;
            touched.retain(|(_, stack)| stack.len() > depth);
        }
        Ok(changed)
    }

    pub fn cover(&self, group: u32, address: Address, before: Image, mut mask: u64, edits: &[Edit], writes: &mut Writes) {
        if let Some(stack) = self.saved.get(&address) {
            // A later explicit row or box also takes ownership when its
            // colour happens to match the temporary cell it covers.
            let (key, id) = address;
            let [bx, by, bz] = brick_xyz(id).map(|c| 4 * c as i32);
            for i in bits(stack.iter().fold(0, |m, s| m | s.mask) & !mask) {
                let [dx, dy, dz] = xyz(i).map(|c| c as i32);
                let (x, y, z) = (64 * key.x + bx + dx, 64 * key.y + by + dy, 64 * key.z + bz + dz);
                if edits.iter().any(|e| match e {
                    Edit::Rows(r) | Edit::Runs(r) => r.iter().any(|b| b.y == y && b.z == z && x >= b.x0 && x < b.x1),
                    Edit::Boxes(r) => r.iter().any(|b| x >= b.x0 && x < b.x1 && y >= b.y0 && y < b.y1 && z >= b.z0 && z < b.z1),
                    _ => false,
                }) {
                    mask |= 1 << i;
                }
            }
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
        for (key, saved) in writes.covers {
            self.groups.entry(saved.group).or_default().insert(key, ());
            self.saved.entry(key).or_default().push(saved);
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
        self.publish(intent, patches, FastMap::default(), packet)?;
        self.removable.groups.remove(&group);
        for (address @ (key, id), next, release) in changes {
            if next.is_empty() {
                self.removable.saved.remove(&address);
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
