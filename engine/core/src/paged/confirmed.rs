//! Read-only projection for synchronous eye, audio and picking queries.
//! No arena, seeds, history, LODs or GPU pointers on the page.
//! Only the last confirmed Kind of touched L0 bricks overrides the survey.
//! A marked cell keeps its packed fine cells, for the local edits that cut them.
//! Every query here is of what stops a body, and physics has none of the survey's own fine cells (trim). So such a
//! cell answers with what the worker says physics has there (#3126), and its drawn kind is kept aside.
use super::{
    Error, FastMap, Kind, MAGIC, VERSION,
    codec::*,
    mutation::{self, Fine, Image},
    surface,
};
use crate::{Scratch, kinds::FINE, scratch::Run, tree};

// Optional suffix after all damage masks: tag, count, sorted record indices.
// Only the last temporary owner of an otherwise untouched brick can release it.
pub(super) const RELEASE: u32 = u32::from_le_bytes(*b"REL1");

// Optional suffix after those: tag, count, then for each record with trim its index, the mask of its trim cells and
// what a body finds in each, two to a word.
pub(super) const TRIM: u32 = u32::from_le_bytes(*b"TRM1");

enum Cells {
    Same(Kind),
    Mixed(Box<[Kind; 64]>),
}

impl Cells {
    /// A record's cells, and the fine cells of those it marks.
    fn read(r: Record<'_>) -> Option<(Self, Fine)> {
        let mut fine = Fine::new();
        if r.occ == 0 {
            return Some((Self::Same(0), fine));
        }
        if r.side.is_empty() && r.mode == 0 && r.occ == u64::MAX {
            return Some((Self::Same(r.meta as Kind), fine));
        }
        let mut blocks = r.fine;
        let mut cells = Box::new([0; 64]);
        let side = if r.side.is_empty() { 0 } else { mask(r.side) };
        let mut nth = 2;
        for i in bits(r.occ) {
            let k = surface::kind(surface::read(r.mode, r.mip, r.attrs, i));
            cells[i] = if side & (1 << i) != 0 {
                let word = r.side[nth];
                nth += 1;
                if word & SUB != 0 {
                    let eight = word & EIGHT != 0;
                    let n = fine_len(blocks, eight)?;
                    fine.push((i, eight, take(&mut blocks, n)?.into()));
                }
                add_side(k, word)
            } else {
                k
            };
        }
        Some((Self::Mixed(cells), fine))
    }

    fn of(cells: [Kind; 64]) -> Self {
        if cells.iter().all(|&k| k == cells[0]) { Self::Same(cells[0]) } else { Self::Mixed(Box::new(cells)) }
    }

    fn all(&self) -> [Kind; 64] {
        match self {
            Self::Same(k) => [*k; 64],
            Self::Mixed(k) => **k,
        }
    }

    fn get(&self, i: usize) -> Kind {
        match self {
            Self::Same(k) => *k,
            Self::Mixed(k) => k[i],
        }
    }

    fn set(&mut self, i: usize, kind: Kind) {
        match self {
            Self::Same(old) if *old == kind => {}
            Self::Same(old) => {
                let mut arr = Box::new([*old; 64]);
                arr[i] = kind;
                *self = Self::Mixed(arr);
            }
            Self::Mixed(arr) => {
                arr[i] = kind;
            }
        }
    }
}

struct Projected {
    cells: Cells,
    damage: u64,
    // A coarse edit leaves the block of a cell it unmarks: only a marked cell's is read.
    fine: Fine,
    /// The survey's own marked cells, as they are drawn. `cells` has what a body finds there.
    trim: Vec<(usize, Kind)>,
}

impl Projected {
    fn new(cells: Cells, fine: Fine, damage: u64, bodies: &[(usize, Kind)]) -> Self {
        if bodies.is_empty() {
            return Self { cells, damage, fine, trim: Vec::new() };
        }
        let mut all = cells.all();
        let trim = bodies.iter().map(|&(bit, body)| (bit, std::mem::replace(&mut all[bit], body))).collect();
        Self { cells: Cells::of(all), damage, fine, trim }
    }

    fn drawn(&self) -> [Kind; 64] {
        let mut all = self.cells.all();
        for &(bit, k) in &self.trim {
            all[bit] = k;
        }
        all
    }
}

#[derive(Default)]
pub(crate) struct Confirmed {
    sectors: FastMap<[i32; 3], FastMap<usize, Projected>>,
    revision: u32,
    ack: u32,
}

impl Confirmed {
    pub(crate) fn is_empty(&self) -> bool {
        self.sectors.is_empty()
    }

    /// Unchanged intents and ordinary streaming revisions have no payload.
    /// The single worker port orders packets. Validate before replacing any
    /// cells, and reject stale packets even if a caller resends one.
    pub fn accept(&mut self, p: &[u32], mut damage: &[u32]) -> Result<Vec<[i32; 3]>, Error> {
        let (h, mut data) = p.split_at_checked(5).ok_or(Error::Invalid)?;
        if h[0] != MAGIC || h[1] != VERSION || !(1..=256).contains(&h[4]) {
            return Err(Error::Invalid);
        }
        if h[2] <= self.revision || h[3] <= self.ack {
            return Err(Error::Stale);
        }
        let mut incoming = Vec::new();
        let mut keys = Vec::new();
        for _ in 0..h[4] {
            let d = take(&mut data, 6).ok_or(Error::Invalid)?;
            let key = [d[0] as i32, d[1] as i32, d[2] as i32];
            if d[3] != 0
                || d[4] != 0
                || !(1..=4096).contains(&d[5])
                || keys.contains(&key)
                || key.iter().any(|v| v.unsigned_abs() >= 1 << 25)
            {
                return Err(Error::Invalid);
            }
            keys.push(key);
            let mut seen = [0u64; 64];
            for _ in 0..d[5] {
                let r = Record::parse(&mut data).ok_or(Error::Invalid)?;
                let bit = 1 << (r.id & 63);
                if r.repeat || seen[r.id / 64] & bit != 0 {
                    return Err(Error::Invalid);
                }
                seen[r.id / 64] |= bit;
                let affected = mask(take(&mut damage, 2).ok_or(Error::Invalid)?);
                let id = r.id;
                incoming.push((key, id, Some(Cells::read(r).ok_or(Error::Invalid)?), affected));
            }
        }
        if !data.is_empty() {
            return Err(Error::Invalid);
        }
        if let [RELEASE, count, rest @ ..] = damage {
            let (indices, rest) = rest.split_at_checked(*count as usize).ok_or(Error::Invalid)?;
            if indices.is_empty() || indices.windows(2).any(|pair| pair[0] >= pair[1]) {
                return Err(Error::Invalid);
            }
            for &index in indices {
                let (key, id, cells, mask) = incoming.get_mut(index as usize).ok_or(Error::Invalid)?;
                if *mask != 0 || self.sectors.get(key).and_then(|b| b.get(id)).is_some_and(|p| p.damage != 0) {
                    return Err(Error::Invalid);
                }
                *cells = None;
            }
            damage = rest;
        }
        let mut trims = Vec::new();
        if let [TRIM, count, rest @ ..] = damage {
            damage = rest;
            if *count == 0 {
                return Err(Error::Invalid);
            }
            for _ in 0..*count {
                let d = take(&mut damage, 3).ok_or(Error::Invalid)?;
                let (index, marked) = (d[0] as usize, mask(&d[1..]));
                let words = take(&mut damage, (marked.count_ones() as usize).div_ceil(2)).ok_or(Error::Invalid)?;
                let (.., Some((cells, _)), _) = incoming.get(index).ok_or(Error::Invalid)? else { return Err(Error::Invalid) };
                let bodies: Vec<_> = bits(marked).enumerate().map(|(n, bit)| (bit, (words[n / 2] >> (16 * (n & 1))) as Kind)).collect();
                let padded = bodies.len() % 2 == 1 && words.last().is_some_and(|w| w >> 16 != 0);
                if bodies.is_empty()
                    || padded
                    || trims.last().is_some_and(|(last, _)| *last >= index)
                    || bodies.iter().any(|&(bit, k)| k & FINE != 0 || cells.get(bit) & FINE == 0)
                {
                    return Err(Error::Invalid);
                }
                trims.push((index, bodies));
            }
        }
        if !damage.is_empty() {
            return Err(Error::Invalid);
        }
        let mut trims = trims.into_iter().peekable();
        for (index, (key, id, cells, mut damage)) in incoming.into_iter().enumerate() {
            let bodies = trims.next_if(|(i, _)| *i == index).map_or(Vec::new(), |(_, b)| b);
            let Some((cells, fine)) = cells else {
                if let Some(bricks) = self.sectors.get_mut(&key) {
                    bricks.remove(&id);
                    if bricks.is_empty() {
                        self.sectors.remove(&key);
                    }
                }
                continue;
            };
            let bricks = self.sectors.entry(key).or_default();
            if let Some(prior) = bricks.get(&id) {
                damage |= prior.damage;
            }
            bricks.insert(id, Projected::new(cells, fine, damage, &bodies));
        }
        (self.revision, self.ack) = (h[2], h[3]);
        Ok(keys)
    }

    #[inline]
    pub fn holds(&self, key: &[i32; 3]) -> bool {
        !self.sectors.is_empty() && self.sectors.contains_key(key)
    }

    #[inline]
    pub fn get(&self, x: i32, y: i32, z: i32) -> Option<Kind> {
        if self.sectors.is_empty() {
            return None;
        }
        let blocks = self.sectors.get(&[x >> 6, y >> 6, z >> 6])?;
        let p = [x, y, z].map(|c| c as usize & 63);
        Some(blocks.get(&brick_id(p.map(|v| v >> 2)))?.cells.get(lane(p)))
    }

    pub fn touches(&self, lo: [i32; 3], hi: [i32; 3], damage_only: bool) -> bool {
        if self.sectors.is_empty() {
            return false;
        }
        let low = lo.map(|n| n >> 6);
        let high = hi.map(|n| n >> 6);
        let hit = |key: &[i32; 3], blocks: &FastMap<usize, Projected>| {
            let range = |a: usize| ((lo[a] >> 2) - key[a] * 16).max(0) as usize..=((hi[a] >> 2) - key[a] * 16).min(15) as usize;
            for by in range(1) {
                for bz in range(2) {
                    for bx in range(0) {
                        let Some(b) = blocks.get(&brick_id([bx, by, bz])) else { continue };
                        if !damage_only {
                            return true;
                        }
                        let base = [key[0] * 64 + bx as i32 * 4, key[1] * 64 + by as i32 * 4, key[2] * 64 + bz as i32 * 4];
                        if bits(b.damage).any(|i| {
                            let p = xyz(i);
                            (0..3).all(|a| (lo[a]..=hi[a]).contains(&(base[a] + p[a] as i32)))
                        }) {
                            return true;
                        }
                    }
                }
            }
            false
        };
        // A wide box looks through the few sectors held, a narrow one looks its own few up.
        let span = (0..3).fold(1i64, |a, i| a.saturating_mul(i64::from(high[i] - low[i] + 1)));
        if span > 256 {
            return self.sectors.iter().any(|(key, blocks)| (0..3).all(|i| key[i] >= low[i] && key[i] <= high[i]) && hit(key, blocks));
        }
        for y in low[1]..=high[1] {
            for z in low[2]..=high[2] {
                for x in low[0]..=high[0] {
                    let key = [x, y, z];
                    if self.sectors.get(&key).is_some_and(|blocks| hit(&key, blocks)) {
                        return true;
                    }
                }
            }
        }
        false
    }

    pub fn project(&self, key: [i32; 3], cells: &mut [Kind]) {
        if let Some(blocks) = self.sectors.get(&key) {
            for (&id, image) in blocks {
                let [x, y, z] = brick_xyz(id);
                for bit in 0..64 {
                    let [a, b, c] = xyz(bit);
                    cells[tree::at(x * 4 + a, y * 4 + b, z * 4 + c)] = image.cells.get(bit);
                }
            }
        }
    }

    /// Applies a newer authoritative local `Edit` to any already-projected L0 bricks in `self.sectors`
    /// so subsequent local edits (such as `detach_region`, `release_brick_structure`, or `world_edit`)
    /// are never shadowed by stale earlier `paged_confirm` projections (#1777).
    /// Finer cells are tried in `s`, where `fill` puts a sector as it stands without what is confirmed here.
    /// Returns the sectors that refused the edit: it must not be replayed in them.
    #[must_use]
    pub fn apply_edit(&mut self, edit: &crate::Edit, s: &mut Scratch, fill: impl FnMut(&mut Scratch, [i32; 3])) -> Vec<[i32; 3]> {
        if self.sectors.is_empty() {
            return Vec::new();
        }
        let mut set_box = |lo: [i32; 3], hi: [i32; 3], kind: Kind| {
            if lo[0] >= hi[0] || lo[1] >= hi[1] || lo[2] >= hi[2] {
                return;
            }
            let high = [hi[0] - 1, hi[1] - 1, hi[2] - 1];
            for sy in (lo[1] >> 6)..=(high[1] >> 6) {
                for sz in (lo[2] >> 6)..=(high[2] >> 6) {
                    for sx in (lo[0] >> 6)..=(high[0] >> 6) {
                        let Some(blocks) = self.sectors.get_mut(&[sx, sy, sz]) else {
                            continue;
                        };
                        let y0 = lo[1].max(sy << 6);
                        let y1 = hi[1].min((sy + 1) << 6);
                        let z0 = lo[2].max(sz << 6);
                        let z1 = hi[2].min((sz + 1) << 6);
                        let x0 = lo[0].max(sx << 6);
                        let x1 = hi[0].min((sx + 1) << 6);
                        let by0 = ((y0 & 63) >> 2) as usize;
                        let by1 = (((y1 - 1) & 63) >> 2) as usize;
                        let bz0 = ((z0 & 63) >> 2) as usize;
                        let bz1 = (((z1 - 1) & 63) >> 2) as usize;
                        let bx0 = ((x0 & 63) >> 2) as usize;
                        let bx1 = (((x1 - 1) & 63) >> 2) as usize;
                        for by in by0..=by1 {
                            let cy_lo = (y0 - (sy << 6)).max((by as i32) * 4) as usize;
                            let cy_hi = (y1 - (sy << 6)).min((by as i32) * 4 + 4) as usize;
                            for bz in bz0..=bz1 {
                                let cz_lo = (z0 - (sz << 6)).max((bz as i32) * 4) as usize;
                                let cz_hi = (z1 - (sz << 6)).min((bz as i32) * 4 + 4) as usize;
                                for bx in bx0..=bx1 {
                                    let Some(proj) = blocks.get_mut(&brick_id([bx, by, bz])) else {
                                        continue;
                                    };
                                    let cx_lo = (x0 - (sx << 6)).max((bx as i32) * 4) as usize;
                                    let cx_hi = (x1 - (sx << 6)).min((bx as i32) * 4 + 4) as usize;
                                    if cx_lo == bx * 4
                                        && cx_hi == bx * 4 + 4
                                        && cy_lo == by * 4
                                        && cy_hi == by * 4 + 4
                                        && cz_lo == bz * 4
                                        && cz_hi == bz * 4 + 4
                                    {
                                        proj.cells = Cells::Same(kind);
                                        proj.trim.clear();
                                        continue;
                                    }
                                    proj.trim.retain(|&(bit, _)| {
                                        let [x, y, z] = xyz(bit);
                                        !((cx_lo..cx_hi).contains(&(bx * 4 + x))
                                            && (cy_lo..cy_hi).contains(&(by * 4 + y))
                                            && (cz_lo..cz_hi).contains(&(bz * 4 + z)))
                                    });
                                    for cy in cy_lo..cy_hi {
                                        for cz in cz_lo..cz_hi {
                                            for cx in cx_lo..cx_hi {
                                                proj.cells.set(lane([cx, cy, cz]), kind);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        };
        match edit {
            crate::Edit::Boxes(boxes) => {
                for b in boxes {
                    set_box([b.x0, b.y0, b.z0], [b.x1, b.y1, b.z1], crate::scratch::plain(b.kind));
                }
            }
            crate::Edit::Runs(runs) | crate::Edit::Rows(runs) => {
                for r in runs {
                    set_box(
                        [r.x0, r.y, r.z],
                        [r.x1, r.y.saturating_add(1), r.z.saturating_add(1)],
                        crate::scratch::plain(r.kind),
                    );
                }
            }
            crate::Edit::Ball { centre, radius, kind } => {
                if *radius <= 0 {
                    return Vec::new();
                }
                let fill_k = crate::scratch::plain(*kind);
                let reach = if fill_k == 0 {
                    crate::scratch::blast_max_reach_i32(*radius).max(*radius)
                } else {
                    *radius
                };
                let lo = [
                    centre[0].saturating_sub(reach),
                    centre[1].saturating_sub(reach),
                    centre[2].saturating_sub(reach),
                ];
                let hi = [
                    centre[0].saturating_add(reach).saturating_add(1),
                    centre[1].saturating_add(reach).saturating_add(1),
                    centre[2].saturating_add(reach).saturating_add(1),
                ];
                let high = [hi[0] - 1, hi[1] - 1, hi[2] - 1];
                let r2 = i64::from(*radius) * i64::from(*radius);
                let seed = crate::scratch::lumps(centre);
                for sy in (lo[1] >> 6)..=(high[1] >> 6) {
                    for sz in (lo[2] >> 6)..=(high[2] >> 6) {
                        for sx in (lo[0] >> 6)..=(high[0] >> 6) {
                            let Some(blocks) = self.sectors.get_mut(&[sx, sy, sz]) else {
                                continue;
                            };
                            for (&bid, proj) in blocks.iter_mut() {
                                let [bx, by, bz] = brick_xyz(bid);
                                let bx0 = (sx << 6) + (bx as i32) * 4;
                                let by0 = (sy << 6) + (by as i32) * 4;
                                let bz0 = (sz << 6) + (bz as i32) * 4;
                                if bx0 + 4 <= lo[0] || bx0 >= hi[0] || by0 + 4 <= lo[1] || by0 >= hi[1] || bz0 + 4 <= lo[2] || bz0 >= hi[2] {
                                    continue;
                                }
                                let brick_origin = [bx0, by0, bz0];
                                let rel = [
                                    bx0.saturating_sub(centre[0]),
                                    by0.saturating_sub(centre[1]),
                                    bz0.saturating_sub(centre[2]),
                                ];
                                // Drawn trim goes by its own material, what a body finds there by that one's, below.
                                proj.trim.retain(|&(bit, k)| {
                                    let p = xyz(bit).map(|v| v as i32);
                                    if fill_k == 0 {
                                        return !crate::scratch::blast_hits_i32(brick_origin, p, crate::kinds::material(k), rel, *radius, seed);
                                    }
                                    (0..3).map(|a| (i64::from(brick_origin[a]) + i64::from(p[a]) - i64::from(centre[a])).pow(2)).sum::<i64>() > r2
                                });
                                for bit in 0..64 {
                                    let [lx, ly, lz] = xyz(bit);
                                    if fill_k == 0 {
                                        let cur = proj.cells.get(bit);
                                        if cur != 0
                                            && crate::scratch::blast_hits_i32(
                                                brick_origin,
                                                [lx as i32, ly as i32, lz as i32],
                                                crate::kinds::material(cur),
                                                rel,
                                                *radius,
                                                seed,
                                            )
                                        {
                                            proj.cells.set(bit, 0);
                                        }
                                    } else {
                                        let dx = i64::from(bx0 + lx as i32 - centre[0]);
                                        let dy = i64::from(by0 + ly as i32 - centre[1]);
                                        let dz = i64::from(bz0 + lz as i32 - centre[2]);
                                        if dx * dx + dy * dy + dz * dz <= r2 {
                                            proj.cells.set(bit, fill_k);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            crate::Edit::Fine(runs, shift) => return self.apply_fine(runs, *shift, crate::bodies::reach(edit), s, fill),
        }
        Vec::new()
    }

    /// Rows of finer cells, in each sector held that they reach, projected brick or not. The sector's own scratch
    /// takes or refuses them (`Scratch::sector_fine_runs`), holding all it holds, so its limits are the ones here.
    fn apply_fine(
        &mut self,
        runs: &[Run],
        shift: u32,
        (lo, hi): ([i32; 3], [i32; 3]),
        s: &mut Scratch,
        mut fill: impl FnMut(&mut Scratch, [i32; 3]),
    ) -> Vec<[i32; 3]> {
        let mut refused = Vec::new();
        if !s.finer || !(2..=3).contains(&shift) || (0..3).any(|a| lo[a] >= hi[a]) {
            return refused;
        }
        for (&key, bricks) in &mut self.sectors {
            if (0..3).any(|a| key[a] < lo[a] >> 6 || key[a] > (hi[a] - 1) >> 6) {
                continue;
            }
            let (mut any, mut reached) = (false, [0u64; 64]);
            for r in runs.iter().filter(|r| r.x0 < r.x1) {
                let (y, z) = (r.y >> shift, r.z >> shift);
                let (x0, x1) = ((r.x0 >> shift).max(key[0] * 64), ((r.x1 - 1) >> shift).min(key[0] * 64 + 63));
                if y >> 6 != key[1] || z >> 6 != key[2] || x0 > x1 {
                    continue;
                }
                any = true;
                for bx in (x0 & 63) >> 2..=(x1 & 63) >> 2 {
                    let id = brick_id([bx as usize, (y & 63) as usize >> 2, (z & 63) as usize >> 2]);
                    if bricks.contains_key(&id) {
                        reached[id / 64] |= 1 << (id & 63);
                    }
                }
            }
            if !any {
                continue;
            }
            fill(s, key);
            for (&id, brick) in bricks.iter() {
                mutation::load(&brick.drawn(), &brick.fine, s, id);
            }
            if !s.sector_fine_runs(runs, shift) {
                refused.push(key);
                continue;
            }
            for (m, &mids) in reached.iter().enumerate() {
                for b in bits(mids) {
                    let id = m * 64 + b;
                    let now = Image::read(s, id);
                    if let Some(brick) = bricks.get_mut(&id) {
                        // Trim the rows did not change is still trim. What they wrote is a piece of its own.
                        let kept: Vec<_> = brick.trim.iter().filter(|(bit, k)| {
                            let block = |fine: &Fine| fine.iter().position(|t| t.0 == *bit);
                            now.cells[*bit] == *k && matches!((block(&brick.fine), block(&now.fine)), (Some(a), Some(b)) if brick.fine[a] == now.fine[b])
                        }).map(|&(bit, _)| (bit, brick.cells.get(bit))).collect();
                        *brick = Projected::new(Cells::of(now.cells), now.fine, brick.damage, &kept);
                    }
                }
            }
        }
        refused
    }
}
