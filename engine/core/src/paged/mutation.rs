//! One ordered intent in, absolute BMD2 brick replacements out. Only current
//! values outlive an edit. Immutable seeds may arrive before or after a write.
use super::{Arena, Dirty, Error, FastMap, Key, MAGIC, Sector, Store, VERSION, codec::*, sector, surface};
use crate::{
    Edit, Scratch,
    kinds::FINE,
    tree::{self, Kind, UNIFORM},
};

// Ordered ids are part of BMD2, including when eviction restores many
// sparse bricks into a newly arrived snapshot.
type Blocks = std::collections::BTreeMap<usize, Image>;
pub(super) type Layer = FastMap<Key, Blocks>;

#[derive(Default)]
pub(super) struct Overlay {
    pub live: bool,
    pub sectors: Layer,
    pub bricks: usize,
    pub delta_words: usize,
    pub writes: usize,
}

// An absolute image with any permanent change must survive reseeding,
// including a cut hidden under a temporary cover.
#[derive(Clone, Copy, PartialEq)]
pub(super) enum Retention {
    Permanent,
    Temporary,
    Restore,
}

/// The fine cells of a brick's marked cells: the bit, whether in eighths, and the packed block.
pub(super) type Fine = Vec<(usize, bool, Box<[u32]>)>;

#[derive(Clone, PartialEq)]
pub(super) struct Image {
    pub retention: Retention,
    pub cells: [Kind; 64],
    // Preserves authored 32-bit SurfaceAttr words for untouched cells across edits/overlays/undo (#1767).
    // `None` means every occupied cell uses its default `surface::surface(cells[bit])`.
    pub attrs: Option<[u32; 64]>,
    // Keep nested blocks packed. A street has many identical 4³ grades.
    pub fine: Fine,
}

pub(super) fn index(id: usize, bit: usize) -> usize {
    let [x, y, z] = brick_xyz(id);
    let [a, b, c] = xyz(bit);
    tree::at(x * 4 + a, y * 4 + b, z * 4 + c)
}

/// Puts a brick's cells and their fine blocks in the scratch of its sector.
pub(super) fn load(cells: &[Kind; 64], fine: &Fine, s: &mut Scratch, id: usize) {
    for (bit, &k) in cells.iter().enumerate() {
        let i = index(id, bit);
        if s.cells[i] & FINE != 0 {
            s.fine_of.remove(&(i as u32));
        }
        s.cells[i] = k;
    }
    for &(bit, eight, ref words) in fine {
        let mut block = [0; 512];
        let n = if eight { 16 } else { 2 };
        let mut rank = 0;
        for (w, &mask) in words[..n].iter().enumerate() {
            for b in bits(mask as u64) {
                let k = if words[n] & UNIFORM != 0 { words[n] as Kind } else { (words[n + 1 + rank / 2] >> (16 * (rank & 1))) as Kind };
                let at = 32 * w + b;
                if eight {
                    block[at] = k;
                } else {
                    let [x, y, z] = xyz(at);
                    for j in [0, 1, 8, 9, 64, 65, 72, 73] {
                        block[2 * x + 16 * z + 128 * y + j] = k;
                    }
                }
                rank += 1;
            }
        }
        s.restore_fine(index(id, bit) as u32, block, words.len());
    }
}

impl Image {
    pub fn coarse(cells: [Kind; 64]) -> Self {
        Self { retention: Retention::Permanent, cells, attrs: None, fine: Vec::new() }
    }

    pub(super) fn attr_at(&self, bit: usize) -> u32 {
        let k = self.cells[bit];
        if k == 0 {
            return 0;
        }
        self.attrs
            .and_then(|a| (a[bit] != 0).then_some(a[bit]))
            .unwrap_or_else(|| surface::surface(k))
    }

    pub(super) fn preserve_untouched(&mut self, old: &Self, changed: u64) {
        let Some(old_attrs) = old.attrs else {
            return;
        };
        let mut merged = [0u32; 64];
        let mut custom = false;
        for bit in 0..64 {
            let k = self.cells[bit];
            if k == 0 {
                continue;
            }
            let default_a = surface::surface(k);
            let a = if changed & (1 << bit) != 0 {
                default_a
            } else if old_attrs[bit] != 0 {
                old_attrs[bit]
            } else {
                default_a
            };
            merged[bit] = a;
            custom |= a != default_a;
        }
        self.attrs = custom.then_some(merged);
    }

    pub(super) fn read(s: &Scratch, id: usize) -> Self {
        let mut fine = Vec::new();
        let cells = std::array::from_fn(|bit| {
            let i = index(id, bit);
            let k = s.cells[i];
            if k & FINE != 0 {
                let Some(block) = s.fine_of.get(&(i as u32)).and_then(|&b| s.fine.get(b as usize)) else {
                    return k & !FINE;
                };
                let mut buf = [0; 273];
                let (coarse, n) = tree::pack_block(block, &mut buf, &mut [0; 512]);
                fine.push((bit, !coarse, buf[..n].into()));
            }
            k
        });
        Self { retention: Retention::Permanent, cells, attrs: None, fine }
    }

    pub fn load(&self, s: &mut Scratch, id: usize) {
        load(&self.cells, &self.fine, s, id);
    }

    fn encode(&self, id: usize, out: &mut Vec<u32>) -> Result<(), Error> {
        let mut refs = [0; 64];
        let mut words = Vec::new();
        if !self.fine.is_empty() {
            words.push(0);
            for &(bit, eight, ref data) in &self.fine {
                refs[bit] = words.len() as u32 | if eight { UNIFORM } else { 0 };
                words.extend_from_slice(data);
            }
        }
        encode_brick_with_attrs(id, &self.cells, self.attrs.as_ref(), &refs, &words, out)
    }
}

impl Overlay {
    fn insert(&mut self, key: Key, id: usize, image: Image) {
        if self.sectors.entry(key).or_default().insert(id, image).is_none() && key.level == 0 {
            self.bricks += 1;
        }
    }

    pub fn merge(&mut self, staged: Layer) {
        for (key, images) in staged {
            for (id, image) in images {
                self.insert(key, id, image);
            }
        }
    }

    pub fn remember_parent(&mut self, arena: &Arena, key: Key, sector: Sector, dirty: Dirty) {
        for id in dirty.ids() {
            self.insert(key, id, sector.image(arena, id));
        }
    }

    // Replacing a provisional or evicted seed must not resurrect a hole.
    // Overlay only changed bricks. This work is independent of history length.
    pub fn restore(&self, arena: &mut Arena, key: Key, seed: Sector, mut dirty: Dirty) -> Result<(Sector, Dirty), Error> {
        let Some(patches) = self.sectors.get(&key) else { return Ok((seed, dirty)) };
        let mut data = Vec::new();
        let mut count = 0;
        for (&id, image) in patches {
            // A final reduction may still need this old image if evicted.
            // A fresh seed already supplies the current base.
            if image.retention == Retention::Restore {
                continue;
            }
            if let Err(e) = image.encode(id, &mut data) {
                seed.release(arena);
                return Err(e);
            }
            dirty.add(id);
            count += 1;
        }
        if count == 0 {
            return Ok((seed, dirty));
        }
        let result = sector::build(arena, seed, &mut data.as_slice(), count);
        seed.release(arena);
        result.map(|(sector, _)| (sector, dirty))
    }
}

// Map each row separately. Two distant falling pieces do not dirty the
// entire box between them. Cap a transaction at BMD2's sector count.
fn affected(edits: &[Edit]) -> Result<FastMap<Key, Dirty>, Error> {
    let mut keys = FastMap::<Key, Dirty>::default();
    let mut touch = |lo: [i32; 3], hi: [i32; 3]| -> Result<(), Error> {
        if (0..3).any(|a| hi[a] <= lo[a]) {
            return Ok(());
        }
        let high = hi.map(|n| n - 1);
        for y in lo[1] >> 6..=high[1] >> 6 {
            for z in lo[2] >> 6..=high[2] >> 6 {
                for x in lo[0] >> 6..=high[0] >> 6 {
                    let key = Key { x, y, z, level: 0 };
                    if keys.len() == 256 && !keys.contains_key(&key) {
                        return Err(Error::Invalid);
                    }
                    let dirty = keys.entry(key).or_default();
                    let range = |a: usize, base: i32| {
                        let base = base << 6;
                        ((lo[a].saturating_sub(base).max(0) >> 2) as usize)..=((high[a].saturating_sub(base).min(63) >> 2) as usize)
                    };
                    for j in range(1, y) {
                        for k in range(2, z) {
                            for i in range(0, x) {
                                dirty.add(brick_id([i, j, k]));
                            }
                        }
                    }
                }
            }
        }
        Ok(())
    };
    for e in edits {
        match e {
            Edit::Boxes(boxes) => {
                for b in boxes {
                    touch([b.x0, b.y0, b.z0], [b.x1, b.y1, b.z1])?;
                }
            }
            Edit::Runs(rows) | Edit::Rows(rows) | Edit::Fine(rows, _) => {
                let shift = if let Edit::Fine(_, n) = e { *n } else { 0 };
                for r in rows {
                    touch(
                        [r.x0 >> shift, r.y >> shift, r.z >> shift],
                        [
                            ((i64::from(r.x1) + (1 << shift) - 1) >> shift) as i32,
                            (r.y >> shift).saturating_add(1),
                            (r.z >> shift).saturating_add(1),
                        ],
                    )?;
                }
            }
            Edit::Ball { .. } => {
                let (lo, hi) = crate::bodies::reach(e);
                touch(lo, hi)?;
            }
        }
    }
    Ok(keys)
}

impl Store {
    /// Public cell query reading resident paged bricks, sparse CoW overlay, or base survey.
    #[inline]
    pub fn sample_kind(&self, x: i32, y: i32, z: i32) -> Kind {
        self.kind(x, y, z)
    }

    /// One directory walk for aligned structural queries. Preserve the cell
    /// path for unaligned crops which can straddle sectors.
    pub(crate) fn sample_brick(&self, origin: [i32; 3]) -> [Kind; 64] {
        let [x, y, z] = origin;
        if (x | y | z) & 3 == 0 {
            let key = Key { x: x >> 6, y: y >> 6, z: z >> 6, level: 0 };
            let id = brick_id(origin.map(|v| (v as usize & 63) >> 2));
            if let Some(r) = self.active.get(&key).filter(|r| !r.provisional) {
                return r.sector.cells(&self.arena, id);
            }
            if let Some(b) = self.overlay.sectors.get(&key).and_then(|m| m.get(&id)) {
                return b.cells;
            }
        }
        std::array::from_fn(|bit| {
            let [a, b, c] = xyz(bit);
            self.kind(x + a as i32, y + b as i32, z + c as i32)
        })
    }

    /// Atomically batch-stamps settled Dynamic SBV rubble `Run`s back into static paged bricks,
    /// advancing `world_rev` and `acked_intent_id = intent`, propagating dirty cascades, and
    /// emitting a single ordered BMD2 delta packet in `packet`. Returns the number of stamped cells.
    pub fn stamp_rubble_batch(
        &mut self,
        intent: u32,
        runs: &[crate::scratch::Run],
        s: &mut Scratch,
        packet: &mut Vec<u32>,
    ) -> Result<usize, Error> {
        let mut cells = 0usize;
        let mut words: Vec<i32> = Vec::with_capacity(2 + runs.len() * 5);
        words.push(1);
        words.push(0);
        let mut count = 0i32;
        for r in runs {
            if r.x1 <= r.x0 || r.kind == 0 {
                continue;
            }
            words.extend_from_slice(&[r.x0, r.x1, r.y, r.z, i32::from(r.kind)]);
            cells = cells.saturating_add((r.x1 - r.x0) as usize);
            count += 1;
        }
        // Even an empty or fully reconciled batch uses the ordinary no-op
        // publication so its ACK, packet length and damage agree.
        words[1] = count;
        self.mutate(intent, 0, s, &words, packet)?;
        Ok(cells)
    }

    pub(super) fn kind(&self, x: i32, y: i32, z: i32) -> Kind {
        self.held_kind(x, y, z).unwrap_or_else(|| Self::survey_kind(x, y, z))
    }

    /// The cell as a resident sector or an earlier write has it. `None` where only the survey knows.
    fn held_kind(&self, x: i32, y: i32, z: i32) -> Option<Kind> {
        let key = Key { x: x >> 6, y: y >> 6, z: z >> 6, level: 0 };
        let p = [x, y, z].map(|n| n as usize & 63);
        let id = brick_id(p.map(|v| v >> 2));
        if let Some(r) = self.active.get(&key).filter(|r| !r.provisional) {
            return Some(r.sector.cell(&self.arena, id, lane(p)));
        }
        self.overlay.sectors.get(&key).and_then(|m| m.get(&id)).map(|b| b.cells[lane(p)])
    }

    fn survey_kind(x: i32, y: i32, z: i32) -> Kind {
        if crate::podium::on() {
            return crate::podium::kind_single(x, y, z);
        }
        crate::bay::kind_single(x, y, z)
    }

    pub(super) fn begin(&mut self, intent: u32, packet: &mut Vec<u32>) -> Result<(), Error> {
        self.publications.clear();
        self.damage.clear();
        if intent <= self.ack {
            return Err(Error::Stale);
        }
        if intent != self.ack + 1 {
            return Err(Error::Resync);
        }
        packet.clear();
        packet.extend([MAGIC, VERSION, self.revision.checked_add(1).ok_or(Error::Resync)?, intent, 0]);
        Ok(())
    }

    // A legitimate refusal consumes the intent, but none of its sectors.
    // The next write can proceed without a resync.
    fn refuse(&mut self, packet: &mut Vec<u32>) -> Result<(), Error> {
        self.revision = packet[2];
        self.ack = packet[3];
        self.overlay.delta_words = 0;
        packet.clear();
        Err(Error::Refused)
    }

    pub(crate) fn mutate(&mut self, intent: u32, group: u32, s: &mut Scratch, words: &[i32], packet: &mut Vec<u32>) -> Result<(), Error> {
        self.begin(intent, packet)?;
        if words.is_empty()
            || crate::edit_records(words).map(|(tag, w)| w.len() + if tag == 0 { 1 } else { 2 }).sum::<usize>() != words.len()
        {
            return Err(Error::Invalid);
        }
        let edits = crate::read_edits(words);
        let keys = affected(&edits)?;
        let fine = edits.iter().any(|e| matches!(e, Edit::Fine(..)));
        let blast = match edits.as_slice() {
            [Edit::Ball { centre, radius, kind: 0 }] => {
                Some(crate::scratch::BlastBounds::new(*centre, *radius, crate::scratch::lumps(centre)))
            }
            _ => None,
        };
        let mut patches = Layer::default();
        let mut damage = FastMap::<Key, Vec<u64>>::default();
        let mut undo = super::retire::Writes::default();
        let mut cold_l1 = FastMap::<(Key, usize), [Kind; 64]>::default();
        for (key, dirty) in keys {
            let hidden = if group == 0 {
                match self.removable.underlay(key, &dirty, s, &edits, &mut undo) {
                    Ok(masks) => masks,
                    Err(Error::Refused) => return self.refuse(packet),
                    Err(e) => return Err(e),
                }
            } else {
                FastMap::default()
            };
            let resident = self.active.get(&key).filter(|r| !r.provisional);
            let mut prior = Vec::new();
            if let Some(r) = resident {
                if blast.is_some() && r.sector.root == 0 && hidden.is_empty() {
                    continue;
                }
                s.start_raw(key.x, key.y, key.z, 0);
                if fine {
                    r.sector.fine_bricks(&self.arena, |id| {
                        if dirty.0[id / 64] & (1 << (id & 63)) == 0 {
                            r.sector.image(&self.arena, id).load(s, id);
                        }
                    });
                }
                for id in dirty.ids() {
                    if let Some(bb) = &blast {
                        let p = brick_xyz(id);
                        let mut d2 = 0i64;
                        for (a, &v) in p.iter().enumerate() {
                            let low = i64::from(s.low[a]) + 4 * v as i64;
                            let d = bb.centre[a] - bb.centre[a].clamp(low, low + 3);
                            d2 = d2.saturating_add(d.saturating_mul(d));
                        }
                        if d2 > bb.max_reach2 {
                            continue;
                        }
                    }
                    let image = r.sector.image(&self.arena, id);
                    if blast.is_some() && image.cells == [0; 64] && !hidden.contains_key(&id) {
                        continue;
                    }
                    image.load(s, id);
                    prior.push((id, image));
                }
            } else {
                // A cold or provisional sector needs the real survey. No
                // maker request or old edit stream is required.
                super::pristine::fill(s, key);
                let saved = self.overlay.sectors.get(&key);
                if let Some(saved) = saved {
                    for (&id, image) in saved {
                        image.load(s, id);
                    }
                }
                prior.extend(dirty.ids().map(|id| {
                    let mut img = Image::read(s, id);
                    if let Some(prev) = saved.and_then(|m| m.get(&id)) {
                        img.attrs = prev.attrs;
                    }
                    (id, img)
                }));
            }
            if prior.is_empty() {
                continue;
            }
            for e in &edits {
                crate::apply_l0(s, e);
            }
            if s.refused != 0 {
                return self.refuse(packet);
            }
            let mut sector_dirty = Dirty::default();
            if group != 0 {
                self.removable.with_written_masks(key, &edits, |written_masks| {
                    for (id, old) in prior {
                        let mut after = Image::read(s, id);
                        let cell_diff = old.difference(&after);
                        after.preserve_untouched(&old, cell_diff);
                        let changed = cell_diff | hidden.get(&id).copied().unwrap_or(0);
                        let previous = self.overlay.sectors.get(&key).and_then(|b| b.get(&id));
                        if previous.is_none_or(|b| b.retention == Retention::Temporary) {
                            after.retention = Retention::Temporary;
                        }
                        let written = written_masks.map_or(0, |m| m[id]);
                        self.removable.cover(group, (key, id), old, changed, written, &mut undo);
                        if changed != 0 {
                            sector_dirty.add(id);
                            patches.entry(key).or_default().insert(id, after);
                        }
                    }
                });
            } else {
                for (id, old) in prior {
                    let mut after = Image::read(s, id);
                    let cell_diff = old.difference(&after);
                    after.preserve_untouched(&old, cell_diff);
                    let changed = cell_diff | hidden.get(&id).copied().unwrap_or(0);
                    if changed != 0 {
                        // dirty.ids() and the patch map both enumerate ascending
                        // brick ids. A removable layer is support, not damage.
                        damage.entry(key).or_default().push(changed);
                        sector_dirty.add(id);
                        patches.entry(key).or_default().insert(id, after);
                    }
                }
            }
            // Reuse the post-edit `Scratch` already filled for a cold L0 sector to pre-filter its dirty
            // L1 parent bricks directly, avoiding a second full `crate::fill()` in `Store::propagate`.
            if resident.is_none() && self.filter_to >= 1 && !sector_dirty.empty() {
                let parent = key.parent();
                let mut parent_dirty = Dirty::default();
                for id in sector_dirty.ids() {
                    parent_dirty.add(key.parent_brick(id));
                }
                for p_id in parent_dirty.ids() {
                    let cells = Self::filter(p_id, |b| std::array::from_fn(|bit| s.cells[index(b, bit)]));
                    cold_l1.insert((parent, p_id), cells);
                }
            }
        }
        self.publish_with_prefiltered(intent, patches, damage, packet, &cold_l1)?;
        self.removable.commit(undo);
        Ok(())
    }

    pub(super) fn publish(
        &mut self,
        intent: u32,
        patches: Layer,
        damage: FastMap<Key, Vec<u64>>,
        packet: &mut Vec<u32>,
    ) -> Result<(), Error> {
        self.publish_with_prefiltered(intent, patches, damage, packet, &FastMap::default())
    }

    fn publish_with_prefiltered(
        &mut self,
        intent: u32,
        patches: Layer,
        damage: FastMap<Key, Vec<u64>>,
        packet: &mut Vec<u32>,
        pre_filtered: &FastMap<(Key, usize), [Kind; 64]>,
    ) -> Result<(), Error> {
        let mut cold = Vec::new();
        let mut cold_damage = Vec::new();
        let mut releases = Vec::new();
        let mut cold_releases = Vec::new();
        let mut absent = 0;
        if patches.len() > 256 {
            return Err(Error::Invalid);
        }
        for (key, images) in &patches {
            let (records, masks, release) = if self.active.contains_key(key) {
                packet[4] += 1;
                (&mut *packet, &mut self.damage, &mut releases)
            } else {
                absent += 1;
                (&mut cold, &mut cold_damage, &mut cold_releases)
            };
            records.extend([key.x as u32, key.y as u32, key.z as u32, 0, 0, images.len() as u32]);
            // BMD2 stays unchanged. The page's fitted panels also need
            // one 64-bit damage mask per record, in the same order.
            let changed = damage.get(key);
            for (i, (&id, image)) in images.iter().enumerate() {
                image.encode(id, records)?;
                if image.retention == Retention::Restore {
                    release.push((masks.len() / 2) as u32);
                }
                let m = changed.map_or(0, |v| v[i]);
                masks.extend([m as u32, (m >> 32) as u32]);
            }
        }
        if !patches.is_empty() {
            // Only the resident subset needs GPU slots. The staging layer
            // also supplies changes beyond the box to the near reductions.
            self.apply_changes_with_prefiltered(packet, patches, false, pre_filtered)?;
        } else {
            // Even a no-op (e.g. a second cut in air) acknowledges its
            // sequence. There is no empty sector on the BMD2 wire.
            self.revision = packet[2];
            self.ack = intent;
        }
        // The page's sparse read projection also needs off-screen writes.
        // No GPU slot is allocated for them until a seed arrives.
        packet[4] += absent;
        packet.extend(cold);
        let resident_count = (self.damage.len() / 2) as u32;
        self.damage.extend(cold_damage);
        // The private page sidecar follows packet order (resident, then cold).
        // BMD2 itself always carries the full restored image.
        if !releases.is_empty() || !cold_releases.is_empty() {
            self.damage.extend([super::confirmed::RELEASE, (releases.len() + cold_releases.len()) as u32]);
            self.damage.extend(releases);
            self.damage.extend(cold_releases.into_iter().map(|i| i + resident_count));
        }
        if packet[4] == 0 {
            packet.clear();
        }
        self.overlay.writes += 1;
        self.overlay.delta_words = packet.len();
        Ok(())
    }
}

impl Store {
    /// The analytic survey supplies untouched columns. Walk only columns
    /// intersecting changed bricks, against the same cells as the renderer.
    pub(super) fn patch_floor(&self, x0: i32, z0: i32, from: i32, out: &mut [f32]) {
        let low = from - 96;
        let high = from + 64;
        let mut dirty = [0u64; 64];
        for y in low >> 6..=high >> 6 {
            for z in z0 >> 6..=(z0 + 252) >> 6 {
                for x in x0 >> 6..=(x0 + 252) >> 6 {
                    let key = Key { x, y, z, level: 0 };
                    let Some(blocks) = self.overlay.sectors.get(&key) else { continue };
                    for &id in blocks.keys() {
                        let [bx, _, bz] = brick_xyz(id);
                        let i = x * 16 + bx as i32 - (x0 >> 2);
                        let j = z * 16 + bz as i32 - (z0 >> 2);
                        if (0..64).contains(&i) && (0..64).contains(&j) {
                            dirty[j as usize] |= 1 << i;
                        }
                    }
                }
            }
        }
        super::pristine::with_floor(x0, z0, low, |survey| {
            for (j, mask) in dirty.into_iter().enumerate() {
                for i in bits(mask) {
                    let x = x0 + 4 * i as i32;
                    let z = z0 + 4 * j as i32;
                    let height = &mut out[j * 64 + i];
                    let mut solid = |y| match self.held_kind(x, y, z) {
                        Some(k) => k != 0,
                        None => survey.solid(j * 64 + i, y, || Self::survey_kind(x, y, z) != 0),
                    };
                    *height = if solid(from) {
                        (from + 1..=high).find(|&y| !solid(y)).unwrap_or(from + 1000) as f32
                    } else {
                        (low..from).rev().find(|&y| solid(y)).map_or_else(|| height.min(low as f32), |y| (y + 1) as f32)
                    };
                }
            }
        });
    }
}

#[test]
fn edit_image_and_structural_brick_each_resolve_the_directory_once() {
    let mut store = Store::new(1 << 20);
    let mut cells = [8; 64];
    cells[12] = 0;
    cells[13] = 7 | crate::kinds::POLISHED;
    let mut records = Vec::new();
    encode_brick(0, &cells, &[0; 64], &[], &mut records).unwrap();
    let (sector, _) = sector::build(&mut store.arena, Sector::default(), &mut records.as_slice(), 1).unwrap();
    store.active.insert(Key::default(), super::Resident { sector, ..Default::default() });
    sector::DIRECTORY_LOOKUPS.set(0);
    assert_eq!(sector.image(&store.arena, 0).cells, cells);
    assert_eq!(sector::DIRECTORY_LOOKUPS.get(), 1);
    sector::DIRECTORY_LOOKUPS.set(0);
    let graph = crate::support::BrickGraph::from_paged_store(&store, [0; 3], [1; 3], false);
    assert_eq!(graph.bricks[0].occ, !(1 << 12));
    assert_eq!(sector::DIRECTORY_LOOKUPS.get(), 1);
}
