//! Surveyed surface transit boarding islands (`TP01`, #3193).
//!
//! Streamed as an optional trailing section of `kerbs.bin` (right before `SW01`)
//! so `core.wasm` stays place-agnostic while every San Francisco Muni light-rail
//! and streetcar stop renders raised concrete boarding decks, safety-yellow
//! trackside tactile warning edges, and traffic-side steel guardrails.
use super::FixtureSpan;
use crate::kinds::{CONCRETE, STEEL, colour, grey, kind};

const MAGIC: &[u8; 4] = b"TP01";
const MAX_PLATFORMS: usize = 4096;
const MAX_VERTS: usize = 64;
const MAX_EDGES: usize = 4;
const MAX_RISE: u8 = 12;
const MAX_COORD: u32 = 10_000_000;
const BUCKET_SHIFT: i32 = 9; // 512 cells = 51.2 m
const MAX_BUCKETS: usize = 4_000_000;
/// Rod radius sentinel (> 3 so never a cable, not in `furniture::is_furniture_rod`
/// {5, 8, 12, 14, 16} so never hidden when mesh street furniture is active).
const PLATFORM_ROD_TAG: i32 = 99;
const LEGACY_SLAB_KIND: i32 = CONCRETE as i32 | (7 << 8);
const LEGACY_POST_KIND: i32 = STEEL as i32 | (10 << 8);

struct Platform {
    lo: [i32; 2],
    hi: [i32; 2],
    v_start: u32,
    v_len: u8,
    rise: u8,
    b_start: u32,
    b_len: u8,
    g_start: u32,
    g_len: u8,
}

#[derive(Default)]
pub(super) struct Platforms {
    items: Vec<Platform>,
    verts: Vec<[i32; 2]>,
    boards: Vec<[i32; 4]>,
    guards: Vec<[i32; 4]>,
    bx0: i32,
    bz0: i32,
    bw: i32,
    bh: i32,
    bucket_offsets: Vec<u32>,
    bucket_items: Vec<u32>,
}

impl Platforms {
    /// Parses an optional `TP01` section at `bytes[*off..]`, advancing `*off`.
    /// Returns `Some(Default)` when no `TP01` header is present, and `None` on malformed bytes.
    pub(super) fn read(bytes: &[u8], off: &mut usize) -> Option<Self> {
        let rest = bytes.get(*off..)?;
        if !rest.starts_with(MAGIC) {
            return Some(Self::default());
        }
        let mut pos = (*off).checked_add(4)?;
        let rd_u32 = |p: &mut usize| -> Option<u32> {
            let end = p.checked_add(4)?;
            let b: [u8; 4] = bytes.get(*p..end)?.try_into().ok()?;
            *p = end;
            Some(u32::from_le_bytes(b))
        };
        let rd_i32 = |p: &mut usize| -> Option<i32> {
            let end = p.checked_add(4)?;
            let b: [u8; 4] = bytes.get(*p..end)?.try_into().ok()?;
            *p = end;
            Some(i32::from_le_bytes(b))
        };
        let count = rd_u32(&mut pos)? as usize;
        if count > MAX_PLATFORMS {
            return None;
        }
        if count == 0 {
            *off = pos;
            return Some(Self::default());
        }
        let mut items = Vec::with_capacity(count);
        let mut verts = Vec::with_capacity(count.saturating_mul(6));
        let mut boards = Vec::with_capacity(count);
        let mut guards = Vec::with_capacity(count);
        let (mut min_bx, mut max_bx) = (i32::MAX, i32::MIN);
        let (mut min_bz, mut max_bz) = (i32::MAX, i32::MIN);

        for _ in 0..count {
            let hdr_end = pos.checked_add(4)?;
            let hdr = bytes.get(pos..hdr_end)?;
            pos = hdr_end;
            let (nv, rise, nb, ng) = (hdr[0] as usize, hdr[1], hdr[2] as usize, hdr[3] as usize);
            if !(3..=MAX_VERTS).contains(&nv)
                || !(1..=MAX_RISE).contains(&rise)
                || nb > MAX_EDGES
                || ng > MAX_EDGES
            {
                return None;
            }
            let v_start = u32::try_from(verts.len()).ok()?;
            let (mut lo_x, mut hi_x) = (i32::MAX, i32::MIN);
            let (mut lo_z, mut hi_z) = (i32::MAX, i32::MIN);
            for _ in 0..nv {
                let x = rd_i32(&mut pos)?;
                let z = rd_i32(&mut pos)?;
                if x.unsigned_abs() > MAX_COORD || z.unsigned_abs() > MAX_COORD {
                    return None;
                }
                lo_x = lo_x.min(x);
                hi_x = hi_x.max(x);
                lo_z = lo_z.min(z);
                hi_z = hi_z.max(z);
                verts.push([x, z]);
            }
            let b_start = u32::try_from(boards.len()).ok()?;
            for _ in 0..nb {
                let seg = [rd_i32(&mut pos)?, rd_i32(&mut pos)?, rd_i32(&mut pos)?, rd_i32(&mut pos)?];
                if seg.iter().any(|c| c.unsigned_abs() > MAX_COORD) {
                    return None;
                }
                boards.push(seg);
            }
            let g_start = u32::try_from(guards.len()).ok()?;
            for _ in 0..ng {
                let seg = [rd_i32(&mut pos)?, rd_i32(&mut pos)?, rd_i32(&mut pos)?, rd_i32(&mut pos)?];
                if seg.iter().any(|c| c.unsigned_abs() > MAX_COORD) {
                    return None;
                }
                lo_x = lo_x.min(seg[0]).min(seg[2]);
                hi_x = hi_x.max(seg[0]).max(seg[2]);
                lo_z = lo_z.min(seg[1]).min(seg[3]);
                hi_z = hi_z.max(seg[1]).max(seg[3]);
                guards.push(seg);
            }
            // Pad indexed bounds by 16 cells (1.6 m) so both guardrails and legacy Dogpatch dedup hit the same bucket.
            let bx0 = (lo_x - 16) >> BUCKET_SHIFT;
            let bx1 = (hi_x + 16) >> BUCKET_SHIFT;
            let bz0 = (lo_z - 16) >> BUCKET_SHIFT;
            let bz1 = (hi_z + 16) >> BUCKET_SHIFT;
            min_bx = min_bx.min(bx0);
            max_bx = max_bx.max(bx1);
            min_bz = min_bz.min(bz0);
            max_bz = max_bz.max(bz1);
            items.push(Platform {
                lo: [lo_x, lo_z],
                hi: [hi_x, hi_z],
                v_start,
                v_len: nv as u8,
                rise,
                b_start,
                b_len: nb as u8,
                g_start,
                g_len: ng as u8,
            });
        }

        let bw = max_bx.checked_sub(min_bx)?.checked_add(1)?;
        let bh = max_bz.checked_sub(min_bz)?.checked_add(1)?;
        let n_buckets = usize::try_from(bw).ok()?.checked_mul(usize::try_from(bh).ok()?)?;
        if bw <= 0 || bh <= 0 || n_buckets > MAX_BUCKETS {
            return None;
        }
        let mut counts = vec![0u32; n_buckets];
        for p in &items {
            let x0 = ((p.lo[0] - 16) >> BUCKET_SHIFT) - min_bx;
            let x1 = ((p.hi[0] + 16) >> BUCKET_SHIFT) - min_bx;
            let z0 = ((p.lo[1] - 16) >> BUCKET_SHIFT) - min_bz;
            let z1 = ((p.hi[1] + 16) >> BUCKET_SHIFT) - min_bz;
            for bz in z0..=z1 {
                let row = (bz * bw) as usize;
                for bx in x0..=x1 {
                    counts[row + bx as usize] += 1;
                }
            }
        }
        let mut bucket_offsets = Vec::with_capacity(n_buckets + 1);
        let mut total = 0u32;
        for &c in &counts {
            bucket_offsets.push(total);
            total = total.checked_add(c)?;
        }
        bucket_offsets.push(total);
        let mut cursor = bucket_offsets[..n_buckets].to_vec();
        let mut bucket_items = vec![0u32; total as usize];
        for (idx, p) in items.iter().enumerate() {
            let x0 = ((p.lo[0] - 16) >> BUCKET_SHIFT) - min_bx;
            let x1 = ((p.hi[0] + 16) >> BUCKET_SHIFT) - min_bx;
            let z0 = ((p.lo[1] - 16) >> BUCKET_SHIFT) - min_bz;
            let z1 = ((p.hi[1] + 16) >> BUCKET_SHIFT) - min_bz;
            for bz in z0..=z1 {
                let row = (bz * bw) as usize;
                for bx in x0..=x1 {
                    let b = row + bx as usize;
                    let slot = cursor[b] as usize;
                    bucket_items[slot] = idx as u32;
                    cursor[b] = (slot + 1) as u32;
                }
            }
        }
        *off = pos;
        Some(Self {
            items,
            verts,
            boards,
            guards,
            bx0: min_bx,
            bz0: min_bz,
            bw,
            bh,
            bucket_offsets,
            bucket_items,
        })
    }

    #[inline]
    fn bucket(&self, x: i32, z: i32) -> &[u32] {
        if self.items.is_empty() {
            return &[];
        }
        let bx = (x >> BUCKET_SHIFT) - self.bx0;
        let bz = (z >> BUCKET_SHIFT) - self.bz0;
        if bx < 0 || bz < 0 || bx >= self.bw || bz >= self.bh {
            return &[];
        }
        let b = (bz * self.bw + bx) as usize;
        &self.bucket_items[self.bucket_offsets[b] as usize..self.bucket_offsets[b + 1] as usize]
    }

    /// True if `(x, z)` lies within 2 cells of any surveyed transit platform (O(1) bucket + AABB).
    #[inline]
    pub(super) fn near(&self, x: i32, z: i32) -> bool {
        for &idx in self.bucket(x, z) {
            let p = &self.items[idx as usize];
            if x >= p.lo[0] - 2 && x <= p.hi[0] + 2 && z >= p.lo[1] - 2 && z <= p.hi[1] + 2 {
                return true;
            }
        }
        false
    }

    /// True if `(x + size / 2, z + size / 2)` lies within `size.max(2)` cells of any surveyed
    /// transit platform AABB (O(1) bucket + AABB early-out before querying `Pack::ground`).
    #[inline]
    pub(super) fn near_sized(&self, x: i32, z: i32, size: i32) -> bool {
        if size > 8 || self.items.is_empty() {
            return false;
        }
        let cx = x + size / 2;
        let cz = z + size / 2;
        let pad = size.max(2);
        for &idx in self.bucket(cx, cz) {
            let p = &self.items[idx as usize];
            if cx >= p.lo[0] - pad && cx <= p.hi[0] + pad && cz >= p.lo[1] - pad && cz <= p.hi[1] + pad {
                return true;
            }
        }
        false
    }

    /// True if `(x, z)` is near a `TP01` platform and legacy tile-baked cylinder platform rods
    /// (`r=18` concrete or `r=7` orphan posts from old Dogpatch tiles) should be suppressed.
    #[inline]
    pub(super) fn covers_legacy(&self, x: i32, z: i32) -> bool {
        for &idx in self.bucket(x, z) {
            let p = &self.items[idx as usize];
            if x >= p.lo[0] - 15 && x <= p.hi[0] + 15 && z >= p.lo[1] - 15 && z <= p.hi[1] + 15 {
                return true;
            }
        }
        false
    }

    /// Whether a legacy `SFST` rod is an old tile-baked Dogpatch platform slab or orphan railing post.
    #[inline]
    pub(super) fn is_legacy_platform_rod(r: &[i32; 8]) -> bool {
        (r[6] == 18 && r[7] == LEGACY_SLAB_KIND) || (r[6] == 7 && r[7] == LEGACY_POST_KIND)
    }

    /// True if any surveyed transit platform intersects `[x0..=x1] x [z0..=z1]` (with 2-cell margin).
    pub(super) fn sector_near(&self, x0: i32, z0: i32, x1: i32, z1: i32) -> bool {
        if self.items.is_empty() {
            return false;
        }
        let bx0 = ((x0 - 2) >> BUCKET_SHIFT) - self.bx0;
        let bx1 = ((x1 + 2) >> BUCKET_SHIFT) - self.bx0;
        let bz0 = ((z0 - 2) >> BUCKET_SHIFT) - self.bz0;
        let bz1 = ((z1 + 2) >> BUCKET_SHIFT) - self.bz0;
        if bx1 < 0 || bz1 < 0 || bx0 >= self.bw || bz0 >= self.bh {
            return false;
        }
        let (bx0, bx1) = (bx0.max(0), bx1.min(self.bw - 1));
        let (bz0, bz1) = (bz0.max(0), bz1.min(self.bh - 1));
        for bz in bz0..=bz1 {
            let row = (bz * self.bw) as usize;
            for bx in bx0..=bx1 {
                let b = row + bx as usize;
                let slice = &self.bucket_items
                    [self.bucket_offsets[b] as usize..self.bucket_offsets[b + 1] as usize];
                for &idx in slice {
                    let p = &self.items[idx as usize];
                    if p.hi[0] + 2 >= x0 && p.lo[0] - 2 <= x1 && p.hi[1] + 2 >= z0 && p.lo[1] - 2 <= z1 {
                        return true;
                    }
                }
            }
        }
        false
    }

    /// Platform deck rise above street ground when `(x + 0.5, z + 0.5)` is inside a boarding island.
    pub(super) fn deck_rise(&self, x: i32, z: i32) -> Option<i32> {
        let px = x as f32 + 0.5;
        let pz = z as f32 + 0.5;
        let mut best: Option<i32> = None;
        for &idx in self.bucket(x, z) {
            let p = &self.items[idx as usize];
            if x < p.lo[0] || x > p.hi[0] || z < p.lo[1] || z > p.hi[1] {
                continue;
            }
            let poly = &self.verts[p.v_start as usize..p.v_start as usize + p.v_len as usize];
            if point_in_poly(px, pz, poly) {
                let rise = i32::from(p.rise);
                best = Some(best.map_or(rise, |b| b.max(rise)));
            }
        }
        best
    }

    /// Appends exact polygonal slab, safety-yellow boarding edge, and steel guardrail spans at `(x, z)`.
    pub(super) fn spans(&self, x: i32, z: i32, g: i32, size: i32, out: &mut Vec<FixtureSpan>) {
        if size > 8 || self.items.is_empty() {
            return;
        }
        let cx = x + size / 2;
        let cz = z + size / 2;
        let pad = size.max(2);
        let px = x as f32 + size as f32 * 0.5;
        let pz = z as f32 + size as f32 * 0.5;
        for &idx in self.bucket(cx, cz) {
            let p = &self.items[idx as usize];
            if cx < p.lo[0] - pad || cx > p.hi[0] + pad || cz < p.lo[1] - pad || cz > p.hi[1] + pad {
                continue;
            }
            let poly = &self.verts[p.v_start as usize..p.v_start as usize + p.v_len as usize];
            let rise = i32::from(p.rise);
            let top_y = g + rise;
            let inside = point_in_poly(px, pz, poly);
            if inside {
                let riser_kind = kind(CONCRETE, grey(6)) as i32;
                let boards = &self.boards[p.b_start as usize..p.b_start as usize + p.b_len as usize];
                let near_board = boards.iter().any(|s| seg_dist_sq(px, pz, *s) <= 2.5 * 2.5);
                let top_kind = if near_board {
                    // Muni safety-yellow tactile detectable-warning strip along trackside boarding edge.
                    kind(CONCRETE, colour(4, 3)) as i32
                } else if poly_edge_dist_sq(px, pz, poly) <= 1.6 * 1.6 {
                    kind(CONCRETE, grey(6)) as i32
                } else {
                    kind(CONCRETE, grey(5)) as i32
                };
                if rise > 1 {
                    out.push(FixtureSpan {
                        low: g + 1,
                        high: top_y - 1,
                        rod: [x, g + 1, z, x, top_y - 1, z, PLATFORM_ROD_TAG, riser_kind],
                    });
                }
                out.push(FixtureSpan {
                    low: top_y,
                    high: top_y,
                    rod: [x, top_y, z, x, top_y, z, PLATFORM_ROD_TAG, top_kind],
                });
            }
            let guards = &self.guards[p.g_start as usize..p.g_start as usize + p.g_len as usize];
            let hit_r = 0.65_f32.max(size as f32 * 0.55);
            let hit_r2 = hit_r * hit_r;
            let rail_h = if p.rise >= 4 { 9 } else { 10 };
            let steel = kind(STEEL, grey(10)) as i32;
            for seg in guards {
                let Some((along, len)) = seg_hit(px, pz, *seg, hit_r2) else {
                    continue;
                };
                let post_tol = 0.75 * size as f32;
                let is_post = along <= 1.2
                    || len - along <= 1.2
                    || ((along / 20.0).round() * 20.0 - along).abs() <= post_tol;
                if is_post {
                    let post_base = if inside { top_y + 1 } else { g + 1 };
                    out.push(FixtureSpan {
                        low: post_base,
                        high: top_y + rail_h,
                        rod: [x, post_base, z, x, top_y + rail_h, z, PLATFORM_ROD_TAG, steel],
                    });
                } else {
                    let mid_y = top_y + rail_h / 2;
                    let hi_y = top_y + rail_h;
                    out.push(FixtureSpan {
                        low: mid_y,
                        high: mid_y,
                        rod: [x, mid_y, z, x, mid_y, z, PLATFORM_ROD_TAG, steel],
                    });
                    out.push(FixtureSpan {
                        low: hi_y,
                        high: hi_y,
                        rod: [x, hi_y, z, x, hi_y, z, PLATFORM_ROD_TAG, steel],
                    });
                }
            }
        }
    }
}

#[inline]
fn point_in_poly(px: f32, pz: f32, poly: &[[i32; 2]]) -> bool {
    let mut inside = false;
    let mut j = poly.len() - 1;
    for (i, &[xi, zi]) in poly.iter().enumerate() {
        let [xj, zj] = poly[j];
        let (xi, zi, xj, zj) = (xi as f32, zi as f32, xj as f32, zj as f32);
        if (zi > pz) != (zj > pz) && px < xi + (pz - zi) * (xj - xi) / (zj - zi) {
            inside = !inside;
        }
        j = i;
    }
    inside
}

#[inline]
fn seg_dist_sq(px: f32, pz: f32, s: [i32; 4]) -> f32 {
    let (ax, az) = (s[0] as f32, s[1] as f32);
    let (dx, dz) = ((s[2] - s[0]) as f32, (s[3] - s[1]) as f32);
    let l2 = dx * dx + dz * dz;
    let t = if l2 > 0.0 { (((px - ax) * dx + (pz - az) * dz) / l2).clamp(0.0, 1.0) } else { 0.0 };
    let rx = px - (ax + dx * t);
    let rz = pz - (az + dz * t);
    rx * rx + rz * rz
}

#[inline]
fn poly_edge_dist_sq(px: f32, pz: f32, poly: &[[i32; 2]]) -> f32 {
    let mut best = f32::MAX;
    let mut j = poly.len() - 1;
    for (i, &[xi, zi]) in poly.iter().enumerate() {
        let [xj, zj] = poly[j];
        best = best.min(seg_dist_sq(px, pz, [xj, zj, xi, zi]));
        j = i;
    }
    best
}

#[inline]
fn seg_hit(px: f32, pz: f32, s: [i32; 4], max_d2: f32) -> Option<(f32, f32)> {
    let (ax, az) = (s[0] as f32, s[1] as f32);
    let (dx, dz) = ((s[2] - s[0]) as f32, (s[3] - s[1]) as f32);
    let l2 = dx * dx + dz * dz;
    if l2 <= 0.0 {
        return None;
    }
    let t = (((px - ax) * dx + (pz - az) * dz) / l2).clamp(0.0, 1.0);
    let rx = px - (ax + dx * t);
    let rz = pz - (az + dz * t);
    if rx * rx + rz * rz > max_d2 {
        return None;
    }
    let len = l2.sqrt();
    Some((t * len, len))
}
