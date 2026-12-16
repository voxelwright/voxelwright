//! Read-only projection for synchronous eye, audio and picking queries.
//! No arena, seeds, history, fine tables, LODs or GPU pointers on the page.
//! Only the last confirmed Kind of touched L0 bricks overrides the survey.
use super::{Error, FastMap, Kind, MAGIC, VERSION, codec::*, surface};
use crate::tree;

// Optional suffix after all damage masks: tag, count, sorted record indices.
// Only the last temporary owner of an otherwise untouched brick can release it.
pub(super) const RELEASE: u32 = u32::from_le_bytes(*b"REL1");

enum Cells {
    Same(Kind),
    Mixed(Box<[Kind; 64]>),
}

impl Cells {
    fn read(r: Record<'_>) -> Self {
        if r.occ == 0 {
            return Self::Same(0);
        }
        if r.side.is_empty() && r.mode == 0 && r.occ == u64::MAX {
            return Self::Same(r.meta as Kind);
        }
        let mut cells = Box::new([0; 64]);
        let side = if r.side.is_empty() { 0 } else { mask(r.side) };
        let mut nth = 2;
        for i in bits(r.occ) {
            let k = surface::kind(surface::read(r.mode, r.mip, r.attrs, i));
            cells[i] = if side & (1 << i) != 0 {
                nth += 1;
                add_side(k, r.side[nth - 1])
            } else {
                k
            };
        }
        Self::Mixed(cells)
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
}

#[derive(Default)]
pub(crate) struct Confirmed {
    sectors: FastMap<[i32; 3], FastMap<usize, Projected>>,
    revision: u32,
    ack: u32,
}

impl Confirmed {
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
                incoming.push((key, r.id, Some(Cells::read(r)), affected));
            }
        }
        if !data.is_empty() {
            return Err(Error::Invalid);
        }
        if !damage.is_empty() {
            let [RELEASE, count, indices @ ..] = damage else { return Err(Error::Invalid) };
            if indices.is_empty() || *count as usize != indices.len() || indices.windows(2).any(|pair| pair[0] >= pair[1]) {
                return Err(Error::Invalid);
            }
            for &index in indices {
                let (key, id, cells, mask) = incoming.get_mut(index as usize).ok_or(Error::Invalid)?;
                if *mask != 0 || self.sectors.get(key).and_then(|b| b.get(id)).is_some_and(|p| p.damage != 0) {
                    return Err(Error::Invalid);
                }
                *cells = None;
            }
        }
        for (key, id, cells, mut damage) in incoming {
            let Some(cells) = cells else {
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
            bricks.insert(id, Projected { cells, damage });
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
        let span = (0..3).fold(1i64, |a, i| a.saturating_mul(i64::from(high[i] - low[i] + 1)));
        if span > 256 {
            return self.sectors.keys().any(|key| (0..3).all(|i| key[i] >= low[i] && key[i] <= high[i]));
        }
        for y in low[1]..=high[1] {
            for z in low[2]..=high[2] {
                for x in low[0]..=high[0] {
                    let key = [x, y, z];
                    if let Some(blocks) = self.sectors.get(&key) {
                        let range = |a: usize| ((lo[a] >> 2) - key[a] * 16).max(0) as usize..=((hi[a] >> 2) - key[a] * 16).min(15) as usize;
                        for by in range(1) {
                            for bz in range(2) {
                                for bx in range(0) {
                                    let Some(b) = blocks.get(&brick_id([bx, by, bz])) else { continue };
                                    if !damage_only {
                                        return true;
                                    }
                                    let base = [x * 64 + bx as i32 * 4, y * 64 + by as i32 * 4, z * 64 + bz as i32 * 4];
                                    if bits(b.damage).any(|i| {
                                        let p = xyz(i);
                                        (0..3).all(|a| (lo[a]..=hi[a]).contains(&(base[a] + p[a] as i32)))
                                    }) {
                                        return true;
                                    }
                                }
                            }
                        }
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
    pub fn apply_edit(&mut self, edit: &crate::Edit) {
        if self.sectors.is_empty() {
            return;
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
                                        continue;
                                    }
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
                    return;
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
            crate::Edit::Fine(_, _) => {}
        }
    }
}
