//! The SF world worker owns a mutable, sparse layer over immutable maker
//! seeds. Resident directories and upload addresses live in the same arena.
mod arena;
mod codec;
mod direct;
mod confirmed;
pub(crate) use confirmed::Confirmed;
mod ffi;
mod mutation;
mod predict;
mod pristine;
pub(crate) use predict::PredictedOpenings;
mod retire;
mod sector;
mod surface;

pub use arena::Upload;
pub use codec::{Bmd2Header, BrickRecord, MAGIC, VERSION};
pub use crate::sbv::{DynamicSbvDesc, RegionHandle};
pub use surface::{emissive, material, metallic, pack_rgb565, pack_surface, roughness, surface, unpack_srgb};

#[derive(Clone, Copy, Default, Debug, Eq, PartialEq, Hash)]
#[repr(C)]
pub struct Key {
    pub x: i32,
    pub y: i32,
    pub z: i32,
    pub level: u32,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(i32)]
pub enum Error {
    Invalid = -1,
    Stale = -2,
    Resync = -3,
    Full = -4,
    Budget = -5,
    Refused = -6,
}

mod cascade;
use crate::{
    hash::FastMap,
    tree::{Kind, UNIFORM},
};
use arena::Arena;
use cascade::{Dirty, Job};
use codec::{COVER, take};
use sector::Sector;
use std::collections::VecDeque;

/// Maximum distinct sectors in one BMD2 mutation and its publication.
pub(crate) const MAX_EDIT_SECTORS: usize = 256;

#[repr(C)]
pub struct Publication {
    pub key: Key,
    pub root: u32,
    pub high: u32,
    pub words: u32,
}

#[derive(Clone, Default)]
struct Resident {
    sector: Sector,
    // A timed-out survey can stand in on screen. It must never become
    // the source of an absolute change when the survey arrives.
    provisional: bool,
    // Only edited bricks override a streamed coarser seed. This also repairs
    // a parent that lands after a finer update, in either upload order.
    // Most sectors have no edits. Avoid 512 bytes per entry (and per
    // unoccupied bucket in the resident map) on a newly streamed street.
    edited: Option<Box<Dirty>>,
}

impl Resident {
    fn mark(&mut self, dirty: &Dirty) {
        if !dirty.empty() {
            self.edited.get_or_insert_with(Box::default).merge(dirty);
        }
    }
}

struct Change {
    key: Key,
    resident: Resident,
    dirty: Dirty,
    snapshot: bool,
}

pub(super) struct FloorDirty {
    pub rev: u64,
    pub key: Key,
    /// Bit `bz * 16 + bx` for each L0 brick column modified at `rev`.
    pub xz: [u64; 4],
}

const FLOOR_LOG_CAP: usize = 512;

thread_local! {
    static NEXT_STORE_ID: std::cell::Cell<u64> = const { std::cell::Cell::new(1) };
}

pub struct Store {
    arena: Arena,
    overlay: mutation::Overlay,
    removable: retire::Removable,
    trims: mutation::Trims,
    active: FastMap<Key, Resident>,
    pending: VecDeque<Job>,
    filter_to: u32,
    pub(super) id: u64,
    pub(super) cell_rev: u64,
    pub(super) oldest_floor_rev: u64,
    pub(super) floor_log: VecDeque<FloorDirty>,
    pub publications: Vec<Publication>,
    pub damage: Vec<u32>,
    pub revision: u32,
    pub ack: u32,
    pub derived: [usize; 6],
}

impl Store {
    pub fn new(words: usize) -> Self {
        let id = NEXT_STORE_ID.with(|c| {
            let n = c.get();
            c.set(n.wrapping_add(1).max(1));
            n
        });
        Self {
            arena: Arena::new(words),
            overlay: Default::default(),
            removable: Default::default(),
            trims: Default::default(),
            active: FastMap::default(),
            pending: VecDeque::new(),
            filter_to: 5,
            id,
            cell_rev: 0,
            oldest_floor_rev: 0,
            floor_log: VecDeque::new(),
            publications: Vec::new(),
            damage: Vec::new(),
            revision: 0,
            ack: 0,
            derived: [0; 6],
        }
    }

    pub(super) fn note_l0_xz(&mut self, key: Key, xz: [u64; 4]) {
        if key.level != 0 || xz == [0; 4] {
            return;
        }
        self.cell_rev = self.cell_rev.wrapping_add(1);
        if self.floor_log.len() >= FLOOR_LOG_CAP
            && let Some(evicted) = self.floor_log.pop_front()
        {
            self.oldest_floor_rev = evicted.rev;
        }
        self.floor_log.push_back(FloorDirty { rev: self.cell_rev, key, xz });
    }

    pub(super) fn invalidate_floor_log(&mut self) {
        self.cell_rev = self.cell_rev.wrapping_add(1);
        self.oldest_floor_rev = self.cell_rev;
        self.floor_log.clear();
    }

    // While new makers come online, the prior build remains visible but can
    // no longer override the new build's first seeds through the cascade.
    fn invalidate_sources(&mut self) {
        self.retain_edit_filters();
        for resident in self.active.values_mut() {
            resident.edited = None;
        }
        self.invalidate_floor_log();
    }

    /// A fallback edit is about to replay this sector from history. Keep the
    /// old image visible, but it can no longer override a fresh ancestor.
    #[cfg(test)]
    fn invalidate_sector(&mut self, key: Key) {
        if let Some(resident) = self.active.get_mut(&key) {
            resident.edited = None;
        }
        self.cancel_filters(key);
    }

    pub fn remove(&mut self, key: Key) -> bool {
        if let Some(prior) = self.active.remove(&key) {
            if key.level == 0 && prior.edited.is_some() {
                self.invalidate_floor_log();
            }
            prior.sector.release(&mut self.arena);
        }
        // An eviction drops a GPU address. A live edit still has its
        // absolute child values, so pending parents must finish.
        !self.overlay.live && self.cancel_filters(key)
    }

    pub fn flush(&mut self) -> &[Upload] {
        self.arena.flush();
        &self.arena.uploads
    }

    fn commit(&mut self, changes: Vec<Change>) {
        for Change { key, resident, dirty, .. } in changes {
            if key.level > 0 && self.overlay.live {
                self.overlay.remember_parent(&self.arena, key, resident.sector, dirty);
            }
            let Sector { root, high, words } = resident.sector;
            if let Some(old) = self.active.insert(key, resident) {
                old.sector.release(&mut self.arena);
            }
            self.publications.push(Publication { key, root, high, words });
        }
    }

    fn prepare(&mut self, mut data: &[u32], n: u32, changes: &mut Vec<Change>) -> Result<(), Error> {
        for _ in 0..n {
            let d = take(&mut data, 6).ok_or(Error::Invalid)?;
            let key = Key { x: d[0] as i32, y: d[1] as i32, z: d[2] as i32, level: d[3] };
            if key.level >= 16 || changes.iter().any(|c| c.key == key) || d[5] > 4096 {
                return Err(Error::Invalid);
            }
            let snapshot = d[4] & UNIFORM != 0;
            let prior = if snapshot {
                let k = d[4] as Kind;
                if d[4] & !(UNIFORM | COVER | 0xffff) != 0 || k & crate::kinds::FINE != 0 || k != 0 && crate::kinds::material(k) == 0 {
                    return Err(Error::Invalid);
                }
                Resident { sector: Sector::uniform(k), ..Resident::default() }
            } else {
                if d[4] != 0 || d[5] == 0 {
                    return Err(Error::Invalid);
                }
                self.active.get(&key).ok_or(Error::Resync)?.clone()
            };
            let cover = if d[4] & COVER != 0 { Dirty::bounds(take(&mut data, 2).ok_or(Error::Invalid)?)? } else { Dirty::default() };
            let (sector, dirty) = if d[5] == 0 {
                (prior.sector, cover)
            } else {
                let (sector, bits) = sector::build(&mut self.arena, prior.sector, &mut data, d[5])?;
                (sector, if snapshot { cover } else { Dirty(bits) })
            };
            let (sector, dirty) = if snapshot { self.overlay.restore(&mut self.arena, key, sector, dirty)? } else { (sector, dirty) };
            let mut resident = Resident { sector, ..prior };
            resident.mark(&dirty);
            changes.push(Change { key, resident, dirty, snapshot });
        }
        if !data.is_empty() {
            return Err(Error::Invalid);
        }
        Ok(())
    }

    /// Validate and prepare every sector and both near parents before retiring
    /// any live address. A stale packet or failed allocation advances neither
    /// revision, and leaves no half-applied cross-sector edit behind.
    pub fn apply(&mut self, packet: &[u32]) -> Result<(), Error> {
        self.apply_changes(packet, mutation::Layer::default(), false)
    }

    fn apply_changes(&mut self, packet: &[u32], staged: mutation::Layer, provisional: bool) -> Result<(), Error> {
        self.apply_changes_with_prefiltered(packet, staged, provisional, &FastMap::default())
    }

    fn apply_changes_with_prefiltered(
        &mut self,
        packet: &[u32],
        mut staged: mutation::Layer,
        provisional: bool,
        pre_filtered: &FastMap<(Key, usize), [Kind; 64]>,
    ) -> Result<(), Error> {
        self.publications.clear();
        let (h, data) = packet.split_at_checked(5).ok_or(Error::Invalid)?;
        if h[0] != MAGIC || h[1] != VERSION || h[4] as usize > MAX_EDIT_SECTORS || (h[4] == 0 && staged.is_empty()) {
            return Err(Error::Invalid);
        }
        if h[2] <= self.revision || h[3] < self.ack {
            return Err(Error::Stale);
        }
        if h[2] != self.revision + 1 {
            return Err(Error::Resync);
        }
        let mut changes = Vec::with_capacity(h[4] as usize);
        let result = self.prepare(data, h[4], &mut changes).and_then(|_| {
            // A late preview may already have overlaid edits. Mark it
            // before reducing or its untouched cells leak into real LODs.
            if provisional {
                for c in &mut changes {
                    if c.key.level == 0 && c.snapshot {
                        c.resident.provisional = true;
                    }
                }
            }
            self.propagate(&mut changes, &mut staged, pre_filtered)
        });
        if let Err(e) = result {
            for change in changes {
                change.resident.sector.release(&mut self.arena);
            }
            return Err(e);
        }
        for (&key, blocks) in &staged {
            if key.level == 0 && !blocks.is_empty() {
                let mut xz = [0u64; 4];
                for &id in blocks.keys() {
                    let [bx, _, bz] = codec::brick_xyz(id);
                    let col = bz * 16 + bx;
                    xz[col >> 6] |= 1u64 << (col & 63);
                }
                self.note_l0_xz(key, xz);
            }
        }
        for c in &changes {
            if c.key.level == 0 && !c.snapshot && !c.dirty.empty() && !staged.contains_key(&c.key) {
                let mut xz = [0u64; 4];
                for id in c.dirty.ids() {
                    let [bx, _, bz] = codec::brick_xyz(id);
                    let col = bz * 16 + bx;
                    xz[col >> 6] |= 1u64 << (col & 63);
                }
                self.note_l0_xz(c.key, xz);
            }
        }
        self.overlay.live |= !staged.is_empty();
        self.overlay.merge(staged);
        self.commit(changes);
        self.revision = h[2];
        self.ack = h[3];
        Ok(())
    }
}

#[cfg(test)]
mod tests;
