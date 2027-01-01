//! One ordered intent in, absolute BMD2 brick replacements out. Only current
//! values outlive an edit. Immutable seeds may arrive before or after a write.
use super::{Arena, Dirty, Error, FastMap, Key, MAGIC, MAX_EDIT_SECTORS, Sector, Store, VERSION, codec::*, sector, surface};
use crate::{
    Edit, Scratch,
    kinds::{self, FINE},
    tree::{self, Kind, UNIFORM},
};

// Ordered ids are part of BMD2, including when eviction restores many
// sparse bricks into a newly arrived snapshot.
pub(super) type Blocks = std::collections::BTreeMap<usize, Image>;
pub(super) type Layer = FastMap<Key, Blocks>;

#[derive(Default)]
pub(super) struct Overlay {
    pub live: bool,
    pub sectors: FastMap<Key, SavedBlocks>,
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
    pub behind: Behind,
}

// A permanent empty near brick is a tombstone: an old sector arriving
// tomorrow must still lose these cells. A tower can leave over a million
// of them. Keep one bit per brick instead of a full cell/attribute image.
// Temporary images and L2+ parents can have deferred restores and keep their state.
#[derive(Default, PartialEq)]
pub(super) struct SavedBlocks {
    pub(super) images: Blocks,
    air: Option<Box<Dirty>>,
}

/// What the drawn cells of one brick do not tell of its marked (FINE) cells. The survey's own are trim: physics
/// has no finer cells, so a body finds what the unedited coarse survey has there (#3126). It is a part of the image,
/// so that a cover keeps it, a later blast reaches it there, and a retirement puts it back with the cells.
/// Neither mask has a bit of a cell that is not marked.
#[derive(Clone, Copy, Default, PartialEq)]
pub(super) struct Behind {
    /// Cells a finer edit wrote: not the survey's trim any more.
    placed: u64,
    /// Cells whose coarse survey cell a blast took while the trim stayed drawn.
    broken: u64,
}

impl Behind {
    pub(super) fn replace(&mut self, mask: u64, other: Self) {
        self.placed = self.placed & !mask | other.placed & mask;
        self.broken = self.broken & !mask | other.broken & mask;
    }
}

/// The unedited coarse survey behind the trim of one write, as physics has it. Each cell is asked for once.
#[derive(Default)]
struct Survey(FastMap<(Key, usize), (u64, [Kind; 64])>);

impl Survey {
    /// Asks for the marked cells of each brick, column by column: one cell of a building's column costs near as much
    /// as a run of them. Without a survey nothing is known, and no cell is its trim.
    fn ask(&mut self, key: Key, bricks: impl Iterator<Item = (usize, u64)>) {
        // The cells to ask for of each column of the sector, a bit for each height.
        let mut columns: Option<Box<[u64; 4096]>> = None;
        for (id, mask) in bricks {
            if mask == 0 {
                continue;
            }
            let mask = mask & !self.brick(key, id).map_or(0, |k| k.0);
            let columns = columns.get_or_insert_with(|| Box::new([0; 4096]));
            let [x, y, z] = brick_xyz(id).map(|v| v * 4);
            for bit in bits(mask) {
                let [a, b, c] = xyz(bit);
                columns[(z + c) * 64 + x + a] |= 1 << (y + b);
            }
        }
        let Some(columns) = columns else { return };
        let mut keep = |column: usize, heights: u64, kind: &mut dyn FnMut(i32) -> Kind| {
            let (x, z) = (column % 64, column / 64);
            for y in (0..16).filter(|y| heights >> (4 * y) & 15 != 0) {
                let brick = self.0.entry((key, brick_id([x >> 2, y, z >> 2]))).or_insert((0, [0; 64]));
                for b in bits(heights >> (4 * y) & 15) {
                    let bit = lane([x & 3, b, z & 3]);
                    brick.0 |= 1 << bit;
                    brick.1[bit] = kind((key.y << 6) + (y * 4 + b) as i32);
                }
            }
        };
        let asked = columns.iter().copied().enumerate().filter(|(_, heights)| *heights != 0);
        let at = |column: usize| ((key.x << 6) + (column % 64) as i32, (key.z << 6) + (column / 64) as i32);
        if crate::podium::on() {
            for (column, heights) in asked {
                let (x, z) = at(column);
                keep(column, heights, &mut |y| crate::podium::kind_single(x, y, z));
            }
        } else if crate::bay::on() {
            let ((x0, z0), (x1, z1)) = (at(0), at(4095));
            crate::bay::with_region(x0, z0, x1, z1, |region| {
                for (column, heights) in asked {
                    let (x, z) = at(column);
                    region.eval_column(x, z, |q| {
                        let low = (key.y << 6) + heights.trailing_zeros() as i32;
                        q.only(low, (key.y << 6) + 63 - heights.leading_zeros() as i32);
                        keep(column, heights, &mut |y| q.kind(y));
                    });
                }
            });
        }
    }

    fn brick(&self, key: Key, id: usize) -> Option<&(u64, [Kind; 64])> {
        self.0.get(&(key, id))
    }
}

/// What one write does to the trim it leaves drawn.
pub(super) struct TrimWrite {
    blasts: Vec<crate::scratch::BlastBounds>,
    survey: Survey,
}

impl TrimWrite {
    fn new(edits: &[Edit]) -> Self {
        let blasts = edits
            .iter()
            .filter_map(|e| match e {
                Edit::Ball { centre, radius, kind: 0 } => {
                    Some(crate::scratch::BlastBounds::new(*centre, *radius, crate::scratch::lumps(centre)))
                }
                _ => None,
            })
            .collect();
        Self { blasts, survey: Survey::default() }
    }

    fn near(&self, key: Key, id: usize, bit: usize) -> impl Iterator<Item = (&crate::scratch::BlastBounds, [i64; 3], i64)> {
        let (brick, cell) = (brick_xyz(id), xyz(bit));
        let sector = [key.x, key.y, key.z];
        let at: [i64; 3] = std::array::from_fn(|a| i64::from(sector[a]) * 64 + (brick[a] * 4 + cell[a]) as i64);
        self.blasts.iter().filter_map(move |b| {
            let d2: i64 = (0..3).map(|a| (at[a] - b.centre[a]).pow(2)).sum();
            (d2 <= b.max_reach2).then_some((b, at, d2))
        })
    }

    /// Reads the survey behind the trim the write left in reach of its blasts.
    pub(super) fn ask<'i>(&mut self, key: Key, s: &Scratch, before: impl Iterator<Item = (usize, &'i Image)>) {
        if self.blasts.is_empty() {
            return;
        }
        let mut survey = std::mem::take(&mut self.survey);
        survey.ask(key, before.map(|(id, old)| {
            let whole = old.marked() & !(old.behind.placed | old.behind.broken);
            let near = bits(whole).any(|bit| s.cells[index(id, bit)] & FINE != 0 && self.near(key, id, bit).next().is_some());
            // All of the brick: where one of its cells breaks, the page is told of the others.
            (id, if near { bits(whole).filter(|&bit| s.cells[index(id, bit)] & FINE != 0).fold(0, |m, bit| m | 1 << bit) } else { 0 })
        }));
        self.survey = survey;
    }

    /// Carries what a body finds from the image before the write to the one after. `drawn` is what differs in the
    /// picture: a marked cell there is the finer edit's, for no other write leaves one. Returns the cells that are
    /// drawn as before and now answer a body otherwise.
    pub(super) fn carry(&self, key: Key, id: usize, old: &Image, after: &mut Image, drawn: u64) -> u64 {
        let marked = after.marked();
        if marked == 0 {
            return 0;
        }
        let placed = marked & (old.behind.placed | drawn);
        let mut broken = marked & !placed & old.behind.broken;
        if let Some((known, kinds)) = self.survey.brick(key, id) {
            for bit in bits(marked & known & !(placed | broken)).filter(|&bit| kinds[bit] != 0) {
                if self.near(key, id, bit).any(|(b, [x, y, z], d2)| b.hits(x, y, z, d2, kinds[bit])) {
                    broken |= 1 << bit;
                }
            }
        }
        after.behind = Behind { placed, broken };
        broken & !old.behind.broken
    }
}

static AIR: Image = Image { retention: Retention::Permanent, cells: [0; 64], attrs: None, fine: Vec::new(), behind: Behind { placed: 0, broken: 0 } };

impl SavedBlocks {
    fn cleared(&self, id: usize) -> bool {
        self.air.as_ref().is_some_and(|mask| mask.0[id / 64] & (1 << (id & 63)) != 0)
    }

    pub(super) fn get(&self, &id: &usize) -> Option<&Image> {
        if self.cleared(id) { Some(&AIR) } else { self.images.get(&id) }
    }

    pub(super) fn contains_key(&self, id: &usize) -> bool {
        self.get(id).is_some()
    }

    pub(super) fn is_empty(&self) -> bool {
        self.images.is_empty() && self.air.is_none()
    }

    // BMD2 emits ids in increasing order, including interleaved holes.
    pub(super) fn occupied(&self) -> Dirty {
        let mut ids = self.air.as_deref().copied().unwrap_or_default();
        for &id in self.images.keys() {
            ids.add(id);
        }
        ids
    }

    pub(super) fn retain_ids(&mut self, keep: &Dirty) {
        self.images.retain(|&id, _| keep.0[id / 64] & (1 << (id & 63)) != 0);
        if let Some(mask) = &mut self.air {
            for (word, bits) in mask.0.iter_mut().zip(&keep.0) {
                *word &= bits;
            }
            if mask.empty() {
                self.air = None;
            }
        }
    }

    pub(super) fn remove(&mut self, id: usize) -> bool {
        if !self.cleared(id) {
            return self.images.remove(&id).is_some();
        }
        let mask = self.air.as_mut().unwrap();
        mask.0[id / 64] &= !(1 << (id & 63));
        if mask.empty() {
            self.air = None;
        }
        true
    }

    /// True for a new brick, including one cleared on its first edit.
    fn insert(&mut self, level: u32, id: usize, image: Image) -> bool {
        if level <= 1 && image == AIR {
            if self.cleared(id) {
                return false;
            }
            self.air.get_or_insert_with(Default::default).add(id);
            return self.images.remove(&id).is_none();
        }
        let cleared = self.cleared(id);
        if cleared {
            self.remove(id);
        }
        self.images.insert(id, image).is_none() && !cleared
    }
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

#[inline]
pub(super) fn is_window(k: Kind) -> bool {
    kinds::material(k) == kinds::GLASS && (k >> 8) >= 248
}

/// Returns the authored `SurfaceAttr` for a tinted glass cell (`GLASS` with room lit code
/// `248..=255` and daytime tint swatch `1..=241`), preserving `RUBBLE`/`POLISHED` finish flags on `k`. Returns `None` for
/// untinted or non-glass cells. A cell cut finer keeps its light codes in its quarter cells, and the tint of them all here.
/// All glass is as smooth and no metal, so where those are told of another surface a coat tells which way its wall looks
/// (`scratch::coat`), turned so that plain glass says it is not known.
#[inline]
pub(super) fn glass_tint_attr(k: Kind, coat: u16) -> Option<u32> {
    let tint = coat & 255;
    if !is_window(k) || coat == 0 || tint >= 242 {
        return None;
    }
    // Clear glass has no coat, and tells its wall all the same.
    let own = if tint == 0 { k } else { (k & 0xff) | (tint << 8) };
    Some(surface::surface(own) ^ u32::from(coat >> 8) << 20)
}

pub(super) fn attrs_from_tints(cells: &[Kind; 64], tints: Option<&[u16; 64]>) -> Option<[u32; 64]> {
    let tints = tints?;
    let mut attrs = [0u32; 64];
    let mut custom = false;
    for (bit, (&k, &tint)) in cells.iter().zip(tints).enumerate() {
        if let Some(a) = glass_tint_attr(k, tint) {
            if !custom {
                for (prev, &pk) in cells[..bit].iter().enumerate() {
                    if pk != 0 {
                        attrs[prev] = surface::surface(pk);
                    }
                }
                custom = true;
            }
            attrs[bit] = a;
        } else if custom && k != 0 {
            attrs[bit] = surface::surface(k);
        }
    }
    custom.then_some(attrs)
}

pub(super) fn attrs_from_scratch(s: &Scratch, id: usize, cells: &[Kind; 64]) -> Option<[u32; 64]> {
    if !s.has_glass_tints() || (s.glass_tint_mid_mask(id >> 6) >> (id & 63)) & 1 == 0 {
        return None;
    }
    let mut attrs = [0u32; 64];
    let mut custom = false;
    for (bit, &k) in cells.iter().enumerate() {
        let tinted = if is_window(k) {
            glass_tint_attr(k, s.coat(index(id, bit)))
        } else {
            None
        };
        if let Some(a) = tinted {
            if !custom {
                for (prev, &pk) in cells[..bit].iter().enumerate() {
                    if pk != 0 {
                        attrs[prev] = surface::surface(pk);
                    }
                }
                custom = true;
            }
            attrs[bit] = a;
        } else if custom && k != 0 {
            attrs[bit] = surface::surface(k);
        }
    }
    custom.then_some(attrs)
}

#[inline]
pub(super) fn read_cold_brick(
    staged: Option<&Blocks>,
    overlay: Option<&SavedBlocks>,
    kept: Option<&super::pristine::Kept>,
    id: usize,
) -> ([Kind; 64], Option<[u32; 64]>) {
    if let Some(img) = staged.and_then(|map| map.get(&id)) {
        (img.cells, img.attrs)
    } else if let Some(img) = overlay.and_then(|map| map.get(&id)) {
        (img.cells, img.attrs)
    } else if let Some(kept) = kept {
        kept.brick_cells_and_attrs(id)
    } else {
        ([0; 64], None)
    }
}

impl Image {
    pub fn coarse(cells: [Kind; 64]) -> Self {
        Self { retention: Retention::Permanent, cells, attrs: None, fine: Vec::new(), behind: Behind::default() }
    }

    pub(super) fn coarse_with_attrs(cells: [Kind; 64], attrs: Option<[u32; 64]>) -> Self {
        Self { retention: Retention::Permanent, cells, attrs, fine: Vec::new(), behind: Behind::default() }
    }

    fn marked(&self) -> u64 {
        self.fine.iter().fold(0, |m, (bit, ..)| m | 1 << bit)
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
            self.attrs = None;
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

    pub(super) fn read_plain(s: &Scratch, id: usize) -> Self {
        let mut fine = Vec::new();
        let cells = std::array::from_fn(|bit| {
            let i = index(id, bit);
            let k = s.cells[i];
            if k & FINE != 0 {
                let mut buf = [0; 273];
                let Some((eight, n)) = s.pack_fine(i as u32, &mut buf) else { return k & !FINE };
                fine.push((bit, eight, buf[..n].into()));
            }
            k
        });
        Self { retention: Retention::Permanent, cells, attrs: None, fine, behind: Behind::default() }
    }

    pub(super) fn read(s: &Scratch, id: usize) -> Self {
        let mut img = Self::read_plain(s, id);
        if s.has_glass_tints() {
            img.attrs = attrs_from_scratch(s, id, &img.cells);
        }
        img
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
        if self.sectors.entry(key).or_default().insert(key.level, id, image) && key.level == 0 {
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
        for id in patches.occupied().ids() {
            let image = patches.get(&id).unwrap();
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
// When all edits are `Runs`/`Rows` with many rows across multiple sectors,
// also bucket runs per sector in O(runs) to avoid O(sectors * runs) scans (#2443).
fn affected(edits: &[Edit]) -> Result<(FastMap<Key, Dirty>, Option<FastMap<Key, Vec<crate::scratch::Run>>>), Error> {
    let mut keys = FastMap::<Key, Dirty>::default();
    fn touch(keys: &mut FastMap<Key, Dirty>, lo: [i32; 3], hi: [i32; 3], sphere: Option<([i64; 3], i64)>) -> Result<(), Error> {
        if (0..3).any(|a| hi[a] <= lo[a]) {
            return Ok(());
        }
        let high = hi.map(|n| n - 1);
        for y in lo[1] >> 6..=high[1] >> 6 {
            for z in lo[2] >> 6..=high[2] >> 6 {
                for x in lo[0] >> 6..=high[0] >> 6 {
                    if let Some((centre, max_r2)) = sphere {
                        let s0 = [i64::from(x) << 6, i64::from(y) << 6, i64::from(z) << 6];
                        let mut d2 = 0i64;
                        for a in 0..3 {
                            let d = centre[a] - centre[a].clamp(s0[a], s0[a] + 63);
                            d2 = d2.saturating_add(d.saturating_mul(d));
                        }
                        if d2 > max_r2 {
                            continue;
                        }
                    }
                    let key = Key { x, y, z, level: 0 };
                    let range = |a: usize, base: i32| {
                        let base = base << 6;
                        ((lo[a].saturating_sub(base).max(0) >> 2) as usize)..=((high[a].saturating_sub(base).min(63) >> 2) as usize)
                    };
                    if let Some((centre, max_r2)) = sphere {
                        let mut local = Dirty::default();
                        let s0 = [i64::from(x) << 6, i64::from(y) << 6, i64::from(z) << 6];
                        for j in range(1, y) {
                            let dy = centre[1] - centre[1].clamp(s0[1] + 4 * j as i64, s0[1] + 4 * j as i64 + 3);
                            let dy2 = dy.saturating_mul(dy);
                            if dy2 > max_r2 {
                                continue;
                            }
                            for k in range(2, z) {
                                let dz = centre[2] - centre[2].clamp(s0[2] + 4 * k as i64, s0[2] + 4 * k as i64 + 3);
                                let dyz2 = dy2.saturating_add(dz.saturating_mul(dz));
                                if dyz2 > max_r2 {
                                    continue;
                                }
                                for i in range(0, x) {
                                    let dx = centre[0] - centre[0].clamp(s0[0] + 4 * i as i64, s0[0] + 4 * i as i64 + 3);
                                    if dyz2.saturating_add(dx.saturating_mul(dx)) <= max_r2 {
                                        local.add(brick_id([i, j, k]));
                                    }
                                }
                            }
                        }
                        if local.empty() {
                            continue;
                        }
                        if keys.len() == MAX_EDIT_SECTORS && !keys.contains_key(&key) {
                            return Err(Error::Invalid);
                        }
                        keys.entry(key).or_default().merge(&local);
                    } else {
                        if keys.len() == MAX_EDIT_SECTORS && !keys.contains_key(&key) {
                            return Err(Error::Invalid);
                        }
                        let dirty = keys.entry(key).or_default();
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
        }
        Ok(())
    }
    let mut only_runs = true;
    let mut total_runs = 0usize;
    for e in edits {
        match e {
            Edit::Runs(rows) | Edit::Rows(rows) => {
                total_runs += rows.len();
                let mut last_key: Option<Key> = None;
                let mut last_dirty = Dirty::default();
                for r in rows {
                    if r.x1 <= r.x0 {
                        continue;
                    }
                    let high_x = r.x1 - 1;
                    let sy = r.y >> 6;
                    let sz = r.z >> 6;
                    let by = ((r.y as usize) & 63) >> 2;
                    let bz = ((r.z as usize) & 63) >> 2;
                    for sx in r.x0 >> 6..=high_x >> 6 {
                        let key = Key { x: sx, y: sy, z: sz, level: 0 };
                        let base = sx << 6;
                        let bx0 = (r.x0.saturating_sub(base).max(0) >> 2) as usize;
                        let bx1 = (high_x.saturating_sub(base).min(63) >> 2) as usize;
                        if last_key != Some(key) {
                            if let Some(prev) = last_key {
                                keys.entry(prev).or_default().merge(&last_dirty);
                                last_dirty = Dirty::default();
                            }
                            if keys.len() == MAX_EDIT_SECTORS && !keys.contains_key(&key) {
                                return Err(Error::Invalid);
                            }
                            last_key = Some(key);
                        }
                        for bx in bx0..=bx1 {
                            last_dirty.add(brick_id([bx, by, bz]));
                        }
                    }
                }
                if let Some(prev) = last_key {
                    keys.entry(prev).or_default().merge(&last_dirty);
                }
            }
            Edit::Boxes(boxes) => {
                only_runs = false;
                for b in boxes {
                    touch(&mut keys, [b.x0, b.y0, b.z0], [b.x1, b.y1, b.z1], None)?;
                }
            }
            Edit::Fine(rows, shift) => {
                only_runs = false;
                let shift = *shift;
                for r in rows {
                    touch(
                        &mut keys,
                        [r.x0 >> shift, r.y >> shift, r.z >> shift],
                        [
                            ((i64::from(r.x1) + (1 << shift) - 1) >> shift) as i32,
                            (r.y >> shift).saturating_add(1),
                            (r.z >> shift).saturating_add(1),
                        ],
                        None,
                    )?;
                }
            }
            Edit::Ball { centre, radius, kind: 0 } => {
                only_runs = false;
                if *radius <= 0 {
                    continue;
                }
                let bb = crate::scratch::BlastBounds::new(*centre, *radius, crate::scratch::lumps(centre));
                let r = bb.max_reach.min(i32::MAX as i64) as i32;
                let lo = centre.map(|c| c.saturating_sub(r));
                let hi = centre.map(|c| c.saturating_add(r).saturating_add(1));
                touch(&mut keys, lo, hi, Some((bb.centre, bb.max_reach2)))?;
            }
            Edit::Ball { .. } => {
                only_runs = false;
                let (lo, hi) = crate::bodies::reach(e);
                touch(&mut keys, lo, hi, None)?;
            }
        }
    }
    let buckets = if only_runs && total_runs > 128 && keys.len() > 1 {
        let mut map = FastMap::<Key, Vec<crate::scratch::Run>>::default();
        for e in edits {
            let (Edit::Runs(rows) | Edit::Rows(rows)) = e else { continue };
            for r in rows {
                if r.x1 <= r.x0 {
                    continue;
                }
                let high_x = r.x1 - 1;
                let sy = r.y >> 6;
                let sz = r.z >> 6;
                for sx in r.x0 >> 6..=high_x >> 6 {
                    let key = Key { x: sx, y: sy, z: sz, level: 0 };
                    let s_lo = sx << 6;
                    let s_hi = s_lo.saturating_add(64);
                    map.entry(key).or_default().push(crate::scratch::Run {
                        x0: r.x0.max(s_lo),
                        x1: r.x1.min(s_hi),
                        y: r.y,
                        z: r.z,
                        kind: r.kind,
                    });
                }
            }
        }
        Some(map)
    } else {
        None
    };
    Ok((keys, buckets))
}

enum SurveyColumn<'a, 'b, 'c> {
    Podium { x: i32, z: i32 },
    Bay(&'a mut crate::bay::ColumnQuery<'b, 'c>),
}

impl SurveyColumn<'_, '_, '_> {
    #[inline]
    fn solid_with_slab(&mut self, y: i32) -> (bool, Option<(i32, u64, u64)>) {
        match self {
            Self::Podium { x, z } => (crate::podium::kind_single(*x, y, *z) != 0, None),
            Self::Bay(col) => col.solid_with_slab(y),
        }
    }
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
        self.held_kind(x, y, z)
            .or_else(|| super::pristine::coarse_kind(x, y, z))
            .unwrap_or_else(|| Self::survey_kind(x, y, z))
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
        crate::bay::kind_single_paged(x, y, z)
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
        let (keys, sector_runs) = affected(&edits)?;
        // A generated L1 wall can span rooms which already read as air at L0.
        // An aligned permanent clear covers whole L1 bricks. Even if none of
        // the eight children changed, their parent must be reduced once.
        const PARENT_SIDE: i32 = 8;
        let clear_parents = group == 0 && self.filter_to > 0 && edits.iter().all(|e| {
            matches!(e, Edit::Boxes(boxes) if boxes.iter().all(|b|
                b.kind == 0 && (b.x0 | b.x1 | b.y0 | b.y1 | b.z0 | b.z1) & (PARENT_SIDE - 1) == 0))
        });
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
        let mut trim = TrimWrite::new(&edits);
        let mut cold_l1 = FastMap::<(Key, usize), [Kind; 64]>::default();
        let mut cold_l1_attrs = FastMap::<(Key, usize), [u32; 64]>::default();
        // Group vertically stacked sectors together so cold fills share bay's per-(sx, sz) column cache (#2443).
        let mut ordered_keys: Vec<(Key, Dirty)> = keys.into_iter().collect();
        ordered_keys.sort_unstable_by_key(|(k, _)| (k.x, k.z, k.y));
        for (key, dirty) in ordered_keys {
            let hidden = if group == 0 {
                match self.removable.underlay(key, &dirty, s, &edits, &mut trim, &mut undo) {
                    Ok(masks) => masks,
                    Err(Error::Refused) => return self.refuse(packet),
                    Err(e) => return Err(e),
                }
            } else {
                FastMap::default()
            };
            let parent = if clear_parents { self.overlay.sectors.get(&key.parent()) } else { None };
            let needs_parent = |id: usize, dirty: &Dirty| {
                // Visit in increasing id order. The low x,z,y bits select
                // the last sibling. A changed sibling already owns the
                // reduction. Otherwise save one empty child with zero
                // damage to carry the clear through eviction and fallback.
                const LAST: usize = 1 | 4 | 16;
                const SIBLINGS: u64 = 0x0033_0033;
                clear_parents && id & LAST == LAST
                    && dirty.0[id / 64] & (SIBLINGS << ((id & 63) - LAST)) == 0
                    && !parent.is_some_and(|p| p.cleared(key.parent_brick(id)))
            };
            let resident = self.active.get(&key).filter(|r| !r.provisional);
            if resident.is_none() && !fine {
                let filter_to = self.filter_to;
                let overlay = &self.overlay;
                let removable = &mut self.removable;
                let saved = overlay.sectors.get(&key);
                // Phase 1: build only the exact dirty brick columns not already in `overlay` (#2443).
                let mut dirty_xz = [0u64; 4];
                for id in dirty.ids() {
                    if saved.is_some_and(|m| m.contains_key(&id)) {
                        continue;
                    }
                    let [bx, _, bz] = brick_xyz(id);
                    let col = bz * 16 + bx;
                    dirty_xz[col >> 6] |= 1u64 << (col & 63);
                }
                let mut sector_dirty = Dirty::default();
                let apply_for_sector = |s: &mut Scratch| {
                    if let Some(buckets) = &sector_runs {
                        if let Some(runs) = buckets.get(&key) {
                            s.run_slice(runs);
                        }
                    } else {
                        for e in &edits {
                            crate::apply_l0(s, e);
                        }
                    }
                };
                let mut finish_cold = |s: &mut Scratch, prior: Vec<(usize, Image)>| -> bool {
                    if prior.is_empty() {
                        return false;
                    }
                    apply_for_sector(s);
                    if s.refused != 0 {
                        return true;
                    }
                    trim.ask(key, s, prior.iter().map(|(id, old)| (*id, old)));
                    if group != 0 {
                        removable.with_written_masks(key, &edits, |written_masks| {
                            for (id, old) in prior {
                                let mut after = Image::read_plain(s, id);
                                let cell_diff = old.difference(&after);
                                after.preserve_untouched(&old, cell_diff);
                                let changed = cell_diff | hidden.get(&id).copied().unwrap_or(0);
                                // The same picture, but a body no longer stops there: the page is told all the same.
                                let broke = trim.carry(key, id, &old, &mut after, cell_diff);
                                let previous = saved.and_then(|b| b.get(&id));
                                if previous.is_none_or(|b| b.retention == Retention::Temporary) {
                                    after.retention = Retention::Temporary;
                                }
                                let written = written_masks.map_or(0, |m| m[id]);
                                removable.cover(group, (key, id), old, changed | broke, written, &mut undo);
                                if changed | broke != 0 {
                                    sector_dirty.add(id);
                                    patches.entry(key).or_default().insert(id, after);
                                }
                            }
                        });
                    } else {
                        for (id, old) in prior {
                            let mut after = Image::read_plain(s, id);
                            let cell_diff = old.difference(&after);
                            after.preserve_untouched(&old, cell_diff);
                            let changed = cell_diff | hidden.get(&id).copied().unwrap_or(0);
                            // The same picture, but a body no longer stops there: the page is told all the same.
                            let broke = trim.carry(key, id, &old, &mut after, cell_diff);
                            if changed | broke != 0 || hidden.contains_key(&id) || needs_parent(id, &sector_dirty) {
                                damage.entry(key).or_default().push(changed);
                                sector_dirty.add(id);
                                patches.entry(key).or_default().insert(id, after);
                            }
                        }
                    }
                    false
                };
                let refused = if dirty_xz == [0; 4] {
                    s.start_raw(key.x, key.y, key.z, 0);
                    let mut prior = Vec::new();
                    for id in dirty.ids() {
                        if let Some(prev) = saved.and_then(|m| m.get(&id)) {
                            if blast.is_some() && prev.cells == [0; 64] && !hidden.contains_key(&id) {
                                continue;
                            }
                            prev.load(s, id);
                            prior.push((id, prev.clone()));
                        }
                    }
                    finish_cold(s, prior)
                } else {
                    super::pristine::with_sector_columns(s, key, dirty_xz, |kept, s| {
                        s.start_raw(key.x, key.y, key.z, 0);
                        let mut prior = Vec::new();
                        for id in dirty.ids() {
                            if let Some(prev) = saved.and_then(|m| m.get(&id)) {
                                if blast.is_some() && prev.cells == [0; 64] && !hidden.contains_key(&id) {
                                    continue;
                                }
                                prev.load(s, id);
                                prior.push((id, prev.clone()));
                            } else {
                                if blast.is_some() && kept.is_air(id) && !hidden.contains_key(&id) {
                                    continue;
                                }
                                let img = kept.load_brick(s, id);
                                prior.push((id, img));
                            }
                        }
                        finish_cold(s, prior)
                    })
                };
                if refused {
                    return self.refuse(packet);
                }
                // Phase 2: only for bricks that actually changed, fetch any missing sibling columns needed to pre-filter L1.
                if filter_to >= 1 && !sector_dirty.empty() {
                    let parent = key.parent();
                    let mut parent_dirty = Dirty::default();
                    for id in sector_dirty.ids() {
                        parent_dirty.add(key.parent_brick(id));
                    }
                    let sector_patches = patches.get(&key);
                    let mut sib_xz = [0u64; 4];
                    for p_id in parent_dirty.ids() {
                        let [cx, cy, cz] = brick_xyz(p_id).map(|v| (v & 7) * 2);
                        for dz in 0..2 {
                            for dx in 0..2 {
                                let col_needed = (0..2).any(|dy| {
                                    let b = brick_id([cx + dx, cy + dy, cz + dz]);
                                    sector_patches.is_none_or(|m| !m.contains_key(&b))
                                        && saved.is_none_or(|m| !m.contains_key(&b))
                                });
                                if col_needed {
                                    let col = (cz + dz) * 16 + (cx + dx);
                                    sib_xz[col >> 6] |= 1u64 << (col & 63);
                                }
                            }
                        }
                    }
                    if sib_xz == [0; 4] {
                        for p_id in parent_dirty.ids() {
                            let (cells, attrs) = Self::filter(p_id, |b| read_cold_brick(sector_patches, saved, None, b));
                            cold_l1.insert((parent, p_id), cells);
                            if let Some(a) = attrs {
                                cold_l1_attrs.insert((parent, p_id), a);
                            }
                        }
                    } else {
                        super::pristine::with_sector_columns(s, key, sib_xz, |kept, _| {
                            for p_id in parent_dirty.ids() {
                                let (cells, attrs) = Self::filter(p_id, |b| read_cold_brick(sector_patches, saved, Some(kept), b));
                                cold_l1.insert((parent, p_id), cells);
                                if let Some(a) = attrs {
                                    cold_l1_attrs.insert((parent, p_id), a);
                                }
                            }
                        });
                    }
                }
                continue;
            }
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
                    let mut image = r.sector.image(&self.arena, id);
                    if !image.fine.is_empty()
                        && let Some(held) = self.overlay.sectors.get(&key).and_then(|m| m.get(&id))
                    {
                        image.behind = held.behind;
                    }
                    if blast.is_some() && image.cells == [0; 64] && !hidden.contains_key(&id) {
                        continue;
                    }
                    image.load(s, id);
                    prior.push((id, image));
                }
            } else {
                // A cold or provisional sector with fine edits needs the full sector fine count.
                super::pristine::fill(s, key);
                let saved = self.overlay.sectors.get(&key);
                if let Some(saved) = saved {
                    for id in saved.occupied().ids() {
                        let image = saved.get(&id).unwrap();
                        image.load(s, id);
                    }
                }
                prior.extend(dirty.ids().map(|id| {
                    if let Some(prev) = saved.and_then(|m| m.get(&id)) {
                        let mut img = Image::read_plain(s, id);
                        img.attrs = prev.attrs;
                        img.behind = prev.behind;
                        (id, img)
                    } else {
                        (id, Image::read(s, id))
                    }
                }));
            }
            if prior.is_empty() {
                continue;
            }
            if let Some(buckets) = &sector_runs {
                if let Some(runs) = buckets.get(&key) {
                    s.run_slice(runs);
                }
            } else {
                for e in &edits {
                    crate::apply_l0(s, e);
                }
            }
            if s.refused != 0 {
                return self.refuse(packet);
            }
            trim.ask(key, s, prior.iter().map(|(id, old)| (*id, old)));
            let mut sector_dirty = Dirty::default();
            if group != 0 {
                self.removable.with_written_masks(key, &edits, |written_masks| {
                    for (id, old) in prior {
                        let mut after = Image::read_plain(s, id);
                        let cell_diff = old.difference(&after);
                        after.preserve_untouched(&old, cell_diff);
                        let changed = cell_diff | hidden.get(&id).copied().unwrap_or(0);
                        // The same picture, but a body no longer stops there: the page is told all the same.
                        let broke = trim.carry(key, id, &old, &mut after, cell_diff);
                        let previous = self.overlay.sectors.get(&key).and_then(|b| b.get(&id));
                        if previous.is_none_or(|b| b.retention == Retention::Temporary) {
                            after.retention = Retention::Temporary;
                        }
                        let written = written_masks.map_or(0, |m| m[id]);
                        self.removable.cover(group, (key, id), old, changed | broke, written, &mut undo);
                        if changed | broke != 0 {
                            sector_dirty.add(id);
                            patches.entry(key).or_default().insert(id, after);
                        }
                    }
                });
            } else {
                for (id, old) in prior {
                    let mut after = Image::read_plain(s, id);
                    let cell_diff = old.difference(&after);
                    after.preserve_untouched(&old, cell_diff);
                    let changed = cell_diff | hidden.get(&id).copied().unwrap_or(0);
                    // The same picture, but a body no longer stops there: the page is told all the same.
                    let broke = trim.carry(key, id, &old, &mut after, cell_diff);
                    if changed | broke != 0 || hidden.contains_key(&id) || needs_parent(id, &sector_dirty) {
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
                let sector_patches = patches.get(&key);
                let saved = self.overlay.sectors.get(&key);
                for p_id in parent_dirty.ids() {
                    let (cells, attrs) = Self::filter(p_id, |b| {
                        if let Some(img) = sector_patches.and_then(|m| m.get(&b)) {
                            (img.cells, img.attrs)
                        } else if let Some(prev) = saved.and_then(|m| m.get(&b)) {
                            (prev.cells, prev.attrs)
                        } else {
                            let c = std::array::from_fn(|bit| s.cells[index(b, bit)]);
                            let a = attrs_from_scratch(s, b, &c);
                            (c, a)
                        }
                    });
                    cold_l1.insert((parent, p_id), cells);
                    if let Some(a) = attrs {
                        cold_l1_attrs.insert((parent, p_id), a);
                    }
                }
            }
        }
        self.publish_with_prefiltered(intent, patches, damage, packet, &cold_l1, cold_l1_attrs, trim.survey)?;
        self.removable.commit(undo);
        Ok(())
    }

    pub(super) fn publish(
        &mut self,
        intent: u32,
        patches: Layer,
        packet: &mut Vec<u32>,
    ) -> Result<(), Error> {
        self.publish_with_prefiltered(intent, patches, FastMap::default(), packet, &FastMap::default(), FastMap::default(), Survey::default())
    }

    fn publish_with_prefiltered(
        &mut self,
        intent: u32,
        patches: Layer,
        damage: FastMap<Key, Vec<u64>>,
        packet: &mut Vec<u32>,
        pre_filtered: &FastMap<(Key, usize), [Kind; 64]>,
        pre_filtered_attrs: FastMap<(Key, usize), [u32; 64]>,
        mut survey: Survey,
    ) -> Result<(), Error> {
        let mut cold = Vec::new();
        let mut cold_damage = Vec::new();
        let mut releases = Vec::new();
        let mut cold_releases = Vec::new();
        let (mut trimmed, mut cold_trimmed) = (Vec::new(), Vec::new());
        let mut absent = 0;
        if patches.len() > MAX_EDIT_SECTORS {
            return Err(Error::Invalid);
        }
        for (key, images) in &patches {
            let (records, masks, release, bodies) = if self.active.contains_key(key) {
                packet[4] += 1;
                (&mut *packet, &mut self.damage, &mut releases, &mut trimmed)
            } else {
                absent += 1;
                (&mut cold, &mut cold_damage, &mut cold_releases, &mut cold_trimmed)
            };
            records.extend([key.x as u32, key.y as u32, key.z as u32, 0, 0, images.len() as u32]);
            // BMD2 stays unchanged. The page's fitted panels also need
            // one 64-bit damage mask per record, in the same order.
            let changed = damage.get(key);
            survey.ask(*key, images.iter().filter(|(_, i)| i.retention != Retention::Restore).map(|(&id, i)| (id, i.marked() & !(i.behind.placed | i.behind.broken))));
            for (i, (&id, image)) in images.iter().enumerate() {
                image.encode(id, records)?;
                if image.retention == Retention::Restore {
                    release.push((masks.len() / 2) as u32);
                } else if !image.fine.is_empty() {
                    let (known, found) = survey.brick(*key, id).copied().unwrap_or((0, [0; 64]));
                    let broken = image.behind.broken;
                    let mask = image.marked() & !image.behind.placed & (known | broken);
                    let kinds: Vec<Kind> = bits(mask).map(|bit| if broken & (1 << bit) != 0 { 0 } else { found[bit] }).collect();
                    if mask != 0 {
                        bodies.push(((masks.len() / 2) as u32, mask, kinds));
                    }
                }
                let m = changed.map_or(0, |v| v[i]);
                masks.extend([m as u32, (m >> 32) as u32]);
            }
        }
        if !patches.is_empty() {
            // Only the resident subset needs GPU slots. The staging layer
            // also supplies changes beyond the box to the near reductions.
            super::cascade::with_prefiltered_attrs(pre_filtered_attrs, || {
                self.apply_changes_with_prefiltered(packet, patches, false, pre_filtered)
            })?;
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
        cold_trimmed.iter_mut().for_each(|t| t.0 += resident_count);
        trimmed.append(&mut cold_trimmed);
        if !trimmed.is_empty() {
            self.damage.extend([super::confirmed::TRIM, trimmed.len() as u32]);
            for (index, mask, kinds) in trimmed {
                self.damage.extend([index, mask as u32, (mask >> 32) as u32]);
                self.damage.extend(kinds.chunks(2).map(|k| u32::from(k[0]) | u32::from(k.get(1).copied().unwrap_or(0)) << 16));
            }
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
    /// Column-batched solid grid sampler for `paged_solid_box`: resolves resident/overlay sectors
    /// once per `(x, z)` column and hoists Bay pack/hero/bridge/kerb filters across the whole box (#2443).
    pub(super) fn fill_solid_box(&self, ox: i32, oy: i32, oz: i32, step: i32, side: usize, out: &mut Vec<u8>) {
        out.resize(side * side * side, 0);
        let at = |o: i32, t: usize| o.wrapping_add(step.wrapping_mul(t as i32));
        let y0 = oy;
        let y1 = at(oy, side - 1);
        let sy_lo = y0 >> 6;
        let sy_hi = y1 >> 6;
        let fast_span = y0 <= y1 && (i64::from(sy_hi) - i64::from(sy_lo)) < 8;
        let span_secs = if fast_span { (sy_hi - sy_lo + 1) as usize } else { 0 };
        let mut any_survey = false;
        let mut survey_cols = Vec::new();
        super::pristine::with_kept_lookup(|kept_map| {
            for z in 0..side {
                let wz = at(oz, z);
                let sz = wz >> 6;
                let lz = (wz as usize) & 63;
                let bz = lz >> 2;
                let pz = lz & 3;
                for x in 0..side {
                    let wx = at(ox, x);
                    let sx = wx >> 6;
                    let lx = (wx as usize) & 63;
                    let bx = lx >> 2;
                    let px = lx & 3;
                    let mut need_survey = false;
                    if fast_span {
                        let mut active_secs: [Option<&super::Resident>; 8] = [None; 8];
                        let mut overlay_secs: [Option<&SavedBlocks>; 8] = [None; 8];
                        let mut kept_secs: [Option<&super::pristine::Kept>; 8] = [None; 8];
                        for k in 0..span_secs {
                            let key = Key { x: sx, y: sy_lo + k as i32, z: sz, level: 0 };
                            active_secs[k] = self.active.get(&key).filter(|r| !r.provisional);
                            overlay_secs[k] = self.overlay.sectors.get(&key);
                            if active_secs[k].is_none() {
                                kept_secs[k] = kept_map.sector(key);
                            }
                        }
                        for y in 0..side {
                            let wy = at(oy, y);
                            let sy_idx = ((wy >> 6) - sy_lo) as usize;
                            let ly = (wy as usize) & 63;
                            let id = brick_id([bx, ly >> 2, bz]);
                            let ln = lane([px, ly & 3, pz]);
                            let held = if let Some(r) = active_secs[sy_idx] {
                                Some(r.sector.cell(&self.arena, id, ln))
                            } else {
                                overlay_secs[sy_idx]
                                    .and_then(|m| m.get(&id))
                                    .map(|b| b.cells[ln])
                                    .or_else(|| kept_secs[sy_idx].and_then(|k| k.coarse_cell(id, ln)))
                            };
                            match held {
                                Some(k) => out[x + side * (z + side * y)] = u8::from(k != 0),
                                None => {
                                    out[x + side * (z + side * y)] = 2;
                                    need_survey = true;
                                }
                            }
                        }
                    } else {
                        for y in 0..side {
                            let wy = at(oy, y);
                            let held = self.held_kind(wx, wy, wz).or_else(|| {
                                let key = Key { x: wx >> 6, y: wy >> 6, z: wz >> 6, level: 0 };
                                let p = [wx, wy, wz].map(|n| n as usize & 63);
                                kept_map.sector(key).and_then(|k| k.coarse_cell(brick_id(p.map(|v| v >> 2)), lane(p)))
                            });
                            match held {
                                Some(k) => out[x + side * (z + side * y)] = u8::from(k != 0),
                                None => {
                                    out[x + side * (z + side * y)] = 2;
                                    need_survey = true;
                                }
                            }
                        }
                    }
                    if need_survey {
                        any_survey = true;
                        survey_cols.push((x, z, wx, wz));
                    }
                }
            }
        });
        if !any_survey {
            return;
        }
        if crate::podium::on() {
            for (x, z, wx, wz) in survey_cols {
                for y in 0..side {
                    let slot = &mut out[x + side * (z + side * y)];
                    if *slot == 2 {
                        *slot = u8::from(crate::podium::kind_single(wx, at(oy, y), wz) != 0);
                    }
                }
            }
        } else {
            let (mut x_lo, mut x_hi, mut z_lo, mut z_hi) = (i32::MAX, i32::MIN, i32::MAX, i32::MIN);
            for &(_, _, wx, wz) in &survey_cols {
                x_lo = x_lo.min(wx);
                x_hi = x_hi.max(wx);
                z_lo = z_lo.min(wz);
                z_hi = z_hi.max(wz);
            }
            crate::bay::with_region(x_lo, z_lo, x_hi, z_hi, |region| {
                for (x, z, wx, wz) in survey_cols {
                    region.eval_column(wx, wz, |col| {
                        for y in 0..side {
                            let slot = &mut out[x + side * (z + side * y)];
                            if *slot == 2 {
                                *slot = u8::from(col.kind(at(oy, y)) != 0);
                            }
                        }
                    });
                }
            });
        }
    }

    fn walk_floor_columns(
        &self,
        x0: i32,
        z0: i32,
        from: i32,
        dirty: [u64; 64],
        survey: &mut super::pristine::SurveyCols,
        base: Option<&[f32; 4096]>,
        out: &mut [f32],
    ) {
        let low = from - 96;
        let high = from + 64;
        let sy0 = low >> 6;
        let sy1 = high >> 6;
        let n_sec = (sy1 - sy0 + 1) as usize;
        let mut misses: Vec<(usize, usize)> = Vec::new();
        super::pristine::with_kept_lookup(|kept_map| {
            for (j, mask) in dirty.into_iter().enumerate() {
                for i in bits(mask) {
                    let x = x0 + 4 * i as i32;
                    let z = z0 + 4 * j as i32;
                    let sx = x >> 6;
                    let sz = z >> 6;
                    let lx = (x as usize) & 63;
                    let lz = (z as usize) & 63;
                    let bx = lx >> 2;
                    let bz = lz >> 2;
                    let px = lx & 3;
                    let pz = lz & 3;
                    let mut active_secs: [Option<&super::Resident>; 4] = [None; 4];
                    let mut overlay_secs: [Option<&SavedBlocks>; 4] = [None; 4];
                    let mut kept_secs: [Option<&super::pristine::Kept>; 4] = [None; 4];
                    for k in 0..n_sec {
                        let key = Key { x: sx, y: sy0 + k as i32, z: sz, level: 0 };
                        active_secs[k] = self.active.get(&key).filter(|r| !r.provisional);
                        overlay_secs[k] = self.overlay.sectors.get(&key);
                        if active_secs[k].is_none() {
                            kept_secs[k] = kept_map.sector(key);
                        }
                    }
                    let col_idx = j * 64 + i;
                    let base_h = base.map_or(out[col_idx], |b| b[col_idx]);
                    let mut last_key = usize::MAX;
                    let mut last_brick: Option<[Kind; 64]> = None;
                    let mut held = |y: i32| -> Option<bool> {
                        let sy_idx = ((y >> 6) - sy0) as usize;
                        let ly = (y as usize) & 63;
                        let by = ly >> 2;
                        let bkey = (sy_idx << 4) | by;
                        if bkey != last_key {
                            last_key = bkey;
                            let id = brick_id([bx, by, bz]);
                            last_brick = if let Some(r) = active_secs[sy_idx] {
                                Some(r.sector.cells(&self.arena, id))
                            } else {
                                overlay_secs[sy_idx]
                                    .and_then(|m| m.get(&id))
                                    .map(|b| b.cells)
                                    .or_else(|| kept_secs[sy_idx].and_then(|k| k.coarse_brick_cells(id)))
                            };
                        }
                        last_brick.map(|cells| cells[lane([px, ly & 3, pz])] != 0)
                    };
                    // Fast path: resolve using held cells, cached pristine sectors, and shared SurveyCols without touching Bay packs.
                    let cached_h = match held(from).or_else(|| survey.asked_solid(x, z, from)) {
                        Some(true) => {
                            let mut found = Some((from + 1000) as f32);
                            for y in from + 1..=high {
                                match held(y).or_else(|| survey.asked_solid(x, z, y)) {
                                    Some(false) => { found = Some(y as f32); break; }
                                    Some(true) => {}
                                    None => { found = None; break; }
                                }
                            }
                            found
                        }
                        Some(false) => {
                            let mut found = Some(base_h.min(low as f32));
                            for y in (low..from).rev() {
                                match held(y).or_else(|| survey.asked_solid(x, z, y)) {
                                    Some(true) => { found = Some((y + 1) as f32); break; }
                                    Some(false) => {}
                                    None => { found = None; break; }
                                }
                            }
                            found
                        }
                        None => None,
                    };
                    if let Some(h) = cached_h {
                        out[col_idx] = h;
                    } else {
                        misses.push((i, j));
                    }
                }
            }
        });
        if misses.is_empty() {
            return;
        }
        super::pristine::with_kept_lookup(|kept_map| {
            let resolve_col = |i: usize, j: usize, survey: &mut super::pristine::SurveyCols, out: &mut [f32], col: &mut SurveyColumn<'_, '_, '_>| {
                let x = x0 + 4 * i as i32;
                let z = z0 + 4 * j as i32;
                let sx = x >> 6;
                let sz = z >> 6;
                let lx = (x as usize) & 63;
                let lz = (z as usize) & 63;
                let bx = lx >> 2;
                let bz = lz >> 2;
                let px = lx & 3;
                let pz = lz & 3;
                let mut active_secs: [Option<&super::Resident>; 4] = [None; 4];
                let mut overlay_secs: [Option<&SavedBlocks>; 4] = [None; 4];
                let mut kept_secs: [Option<&super::pristine::Kept>; 4] = [None; 4];
                for k in 0..n_sec {
                    let key = Key { x: sx, y: sy0 + k as i32, z: sz, level: 0 };
                    active_secs[k] = self.active.get(&key).filter(|r| !r.provisional);
                    overlay_secs[k] = self.overlay.sectors.get(&key);
                    if active_secs[k].is_none() {
                        kept_secs[k] = kept_map.sector(key);
                    }
                }
                let col_idx = j * 64 + i;
                let base_h = base.map_or(out[col_idx], |b| b[col_idx]);
                let mut last_key = usize::MAX;
                let mut last_brick: Option<[Kind; 64]> = None;
                let mut solid = |y: i32| -> bool {
                    let sy_idx = ((y >> 6) - sy0) as usize;
                    let ly = (y as usize) & 63;
                    let by = ly >> 2;
                    let bkey = (sy_idx << 4) | by;
                    if bkey != last_key {
                        last_key = bkey;
                        let id = brick_id([bx, by, bz]);
                        last_brick = if let Some(r) = active_secs[sy_idx] {
                            Some(r.sector.cells(&self.arena, id))
                        } else {
                            overlay_secs[sy_idx]
                                .and_then(|m| m.get(&id))
                                .map(|b| b.cells)
                                .or_else(|| kept_secs[sy_idx].and_then(|k| k.coarse_brick_cells(id)))
                        };
                    }
                    match last_brick {
                        Some(cells) => cells[lane([px, ly & 3, pz])] != 0,
                        None => survey.solid(x, z, y, low, || col.solid_with_slab(y)),
                    }
                };
                out[col_idx] = if solid(from) {
                    (from + 1..=high).find(|&y| !solid(y)).unwrap_or(from + 1000) as f32
                } else {
                    (low..from).rev().find(|&y| solid(y)).map_or_else(|| base_h.min(low as f32), |y| (y + 1) as f32)
                };
            };
            if crate::podium::on() {
                for (i, j) in misses {
                    let mut col = SurveyColumn::Podium { x: x0 + 4 * i as i32, z: z0 + 4 * j as i32 };
                    resolve_col(i, j, survey, out, &mut col);
                }
            } else {
                let (mut x_lo, mut x_hi, mut z_lo, mut z_hi) = (i32::MAX, i32::MIN, i32::MAX, i32::MIN);
                for &(i, j) in &misses {
                    let x = x0 + 4 * i as i32;
                    let z = z0 + 4 * j as i32;
                    x_lo = x_lo.min(x);
                    x_hi = x_hi.max(x);
                    z_lo = z_lo.min(z);
                    z_hi = z_hi.max(z);
                }
                crate::bay::with_region(x_lo, z_lo, x_hi, z_hi, |region| {
                    for (i, j) in misses {
                        region.eval_column(x0 + 4 * i as i32, z0 + 4 * j as i32, |col| {
                            let mut sc = SurveyColumn::Bay(col);
                            resolve_col(i, j, survey, out, &mut sc);
                        });
                    }
                });
            }
        });
    }

    fn overlay_floor_dirty(&self, x0: i32, z0: i32, low: i32, high: i32) -> [u64; 64] {
        let mut dirty = [0u64; 64];
        for y in low >> 6..=high >> 6 {
            for z in z0 >> 6..=(z0 + 252) >> 6 {
                for x in x0 >> 6..=(x0 + 252) >> 6 {
                    let key = Key { x, y, z, level: 0 };
                    let Some(blocks) = self.overlay.sectors.get(&key) else { continue };
                    for id in blocks.occupied().ids() {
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
        dirty
    }

    /// Cached base + incremental patched rubble floor for `paged_rubble_tile` (#2443).
    pub(super) fn rubble_floor_cached(
        &self,
        x0: i32,
        z0: i32,
        from: i32,
        cols: &mut Vec<crate::RubbleCol>,
        out: &mut [f32],
    ) {
        let low = from - 96;
        let high = from + 64;
        super::pristine::with_floor(x0, z0, low, |floor, survey_cols| {
            let base = floor.base.take().unwrap_or_else(|| {
                let mut b = Box::new([0.0f32; 4096]);
                crate::ffi::rubble_tile_base(x0, z0, from, cols, &mut b);
                b
            });
            if let Some(patched) = &floor.patched
                && floor.patched_store == self.id
                && floor.patched_rev == self.cell_rev
            {
                out[..4096].copy_from_slice(&patched[..]);
                floor.base = Some(base);
                return;
            }
            let incremental = floor.patched.is_some()
                && floor.patched_store == self.id
                && floor.patched_rev >= self.oldest_floor_rev;
            let (mut patched, dirty) = if incremental
                && let Some(patched) = floor.patched.take()
            {
                let mut dirty = [0u64; 64];
                let (sx0, sx1) = (x0 >> 6, (x0 + 252) >> 6);
                let (sz0, sz1) = (z0 >> 6, (z0 + 252) >> 6);
                let (sy0, sy1) = (low >> 6, high >> 6);
                for entry in &self.floor_log {
                    if entry.rev <= floor.patched_rev {
                        continue;
                    }
                    let k = entry.key;
                    if k.x < sx0 || k.x > sx1 || k.z < sz0 || k.z > sz1 || k.y < sy0 || k.y > sy1 {
                        continue;
                    }
                    for (word_idx, &word) in entry.xz.iter().enumerate() {
                        for bit in bits(word) {
                            let col = word_idx * 64 + bit;
                            let bx = (col & 15) as i32;
                            let bz = (col >> 4) as i32;
                            let i = k.x * 16 + bx - (x0 >> 2);
                            let j = k.z * 16 + bz - (z0 >> 2);
                            if (0..64).contains(&i) && (0..64).contains(&j) {
                                dirty[j as usize] |= 1 << i;
                            }
                        }
                    }
                }
                (patched, dirty)
            } else {
                let mut patched = floor.patched.take().unwrap_or_else(|| base.clone());
                patched.copy_from_slice(&base[..]);
                (patched, self.overlay_floor_dirty(x0, z0, low, high))
            };
            if dirty.iter().any(|&m| m != 0) {
                self.walk_floor_columns(x0, z0, from, dirty, survey_cols, Some(&base), &mut patched[..]);
            }
            out[..4096].copy_from_slice(&patched[..]);
            floor.base = Some(base);
            floor.patched = Some(patched);
            floor.patched_store = self.id;
            floor.patched_rev = self.cell_rev;
        });
    }

    /// The analytic survey supplies untouched columns. Walk only columns
    /// intersecting changed bricks, against the same cells as the renderer.
    pub(super) fn patch_floor(&self, x0: i32, z0: i32, from: i32, out: &mut [f32]) {
        let low = from - 96;
        let high = from + 64;
        let dirty = self.overlay_floor_dirty(x0, z0, low, high);
        if dirty.iter().all(|&m| m == 0) {
            return;
        }
        super::pristine::with_floor(x0, z0, low, |_, survey| {
            self.walk_floor_columns(x0, z0, from, dirty, survey, None, out);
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
