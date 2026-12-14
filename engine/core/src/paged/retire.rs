//! Only removable storefronts and short-lived solver groups keep before
//! images. Ownership is per cell. Releasing one group neither resubmits
//! older operations nor disturbs neighbouring cells in the same brick.
use super::{
    Error, FastMap, Key, Store,
    codec::*,
    mutation::{Image, Layer},
};
use crate::Edit;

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

pub(super) struct Write {
    key: Address,
    mask: u64,
    before: Image,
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
        for bit in bits(mask) {
            self.cells[bit] = other.cells[bit];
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
    pub fn stage(&self, group: u32, address: Address, before: Image, mut mask: u64, edits: &[Edit]) -> Option<Write> {
        let previous = self.saved.get(&address);
        if group == 0 && previous.is_none() {
            return None;
        }
        if let Some(stack) = previous {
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
        (mask != 0).then_some(Write { key: address, mask, before })
    }

    pub fn commit(&mut self, group: u32, changes: Vec<Write>) {
        for Write { key, mask, before } in changes {
            if group != 0 {
                self.groups.entry(group).or_default().insert(key, ());
                self.saved.entry(key).or_default().push(Saved { group, mask, before });
            } else if let Some(stack) = self.saved.get_mut(&key) {
                // A permanent change supersedes every temporary owner.
                stack.retain_mut(|v| {
                    v.mask &= !mask;
                    v.mask != 0
                });
                if stack.is_empty() {
                    self.saved.remove(&key);
                }
            }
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
                let current = &self.overlay.sectors[&key][&id];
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
                if &image != current {
                    patches.entry(key).or_default().insert(id, image);
                }
                changes.push((address, next));
            }
        }
        self.publish(intent, patches, FastMap::default(), packet)?;
        self.removable.groups.remove(&group);
        for (key, next) in changes {
            if next.is_empty() {
                self.removable.saved.remove(&key);
            } else {
                self.removable.saved.insert(key, next);
            }
        }
        Ok(())
    }
}
