//! Generic voxel-pack storage, binary `BAY1`/`BAYC` codecs, kerb/bridge overlays, and tile lifecycle (#1499).

use super::*;

/// Reach in 10 cm cells around a surveyed kerb polyline within which its exact signed distance overrides the
/// 50 cm road/pavement raster (1.8 m, wide enough to straighten every 0.5-1.0 m raster step without crossing a lane).
pub(super) const KERB_REACH: f32 = 18.0;
/// The palette grey of every measured asphalt (1 white to 15 black): the city's median of the aerial's road brightness
/// (#1114: 70% of measured road samples). The aerial's per-50 cm brightness, stepped to greys 8 to 12 as it was before,
/// laid blotches across every lane from shadows, cars and patching (a grey apart is 40% of the light the road sends
/// back), 8.8% of lane samples off their street's grey (sf/check-streets.ts). The road's wear is the shading's
/// (page/asphalt-look.ts, #1082), in continuous values, not a cell's colour byte.
pub(super) const MEASURED_ASPHALT: u8 = 9;
/// Maximum reach (6.5 m) to strip continuous raster ROAD bleed past a surveyed kerb into an adjoining sidewalk.
pub(super) const KERB_BLEED_REACH: f32 = 65.0;
/// A kerb with no walk behind it: the stone's width, how far off its line the 50 cm samples of road and lot may be
/// drawn (cells), and how many samples round one are read for it.
pub(super) const LOT_KERB: f32 = 2.0;
pub(super) const LOT_KERB_REACH: f32 = 9.0;
pub(super) const LOT_KERB_SAMPLES: i32 = 2;
/// Spatial bucket size for surveyed kerb segments: 512 cells (51.2 m) in a compact CSR grid.
pub(super) const KERB_BUCKET_SHIFT: i32 = 9;
pub(super) const KERB_POLY_CLOSED: u32 = 1 << 31;
pub(super) const KERB_MAX_POLYS: usize = (1 << 17) - 1;
pub(super) const KERB_MAX_VERTS_PER_POLY: usize = (1 << 15) - 1;

/// Oriented surveyed kerb polylines for San Francisco (`sf/kerbs.ts`, #150), indexed in a compact CSR bucket grid.
/// Every segment is oriented so LEFT of `a -> b` in `(x east, z south)` is PAVEMENT (`sdf >= 0`) and RIGHT is ROAD (`sdf < 0`).
#[derive(Default)]
pub(super) struct Kerbs {
    /// Identity of the installed survey for reuse within this core build.
    pub(super) survey: u64,
    /// Optional DataSF sidewalk width in 10 cm cells for each outgoing edge.
    pub(super) widths: Vec<u8>,
    pub(super) openings: landings::Openings,
    pub(super) seams: walk_seams::Seams,
    pub(super) platforms: platforms::Platforms,
    /// Quarter-cell coordinates (`x * 4, z * 4`, 2.5 cm precision).
    pub(super) verts: Vec<[i32; 2]>,
    /// Per polyline: `(first_vert, len | (closed << 31))`.
    pub(super) polys: Vec<(u32, u32)>,
    pub(super) bx0: i32,
    pub(super) bz0: i32,
    pub(super) bw: i32,
    pub(super) bh: i32,
    pub(super) bucket_offsets: Vec<u32>,
    /// Packed `(poly_idx << 15) | seg_idx`.
    pub(super) bucket_segs: Vec<u32>,
}

/// Precomputed kerb segment hoisted for one sector column so per-column and 8x8 sub-cell SDF queries stay cheap.
#[derive(Clone, Copy)]
pub(super) struct KerbEval {
    pub(super) ax: f32,
    pub(super) az: f32,
    pub(super) dx: f32,
    pub(super) dz: f32,
    pub(super) len2: f32,
    pub(super) nx: f32,
    pub(super) nz: f32,
    pub(super) anx: f32,
    pub(super) anz: f32,
    pub(super) bnx: f32,
    pub(super) bnz: f32,
    pub(super) open_a: bool,
    pub(super) open_b: bool,
}

#[derive(Clone, Copy)]
pub(super) struct KerbHit {
    pub(super) d2: f32,
    pub(super) signed: f32,
    pub(super) cx: f32,
    pub(super) cz: f32,
    pub(super) open_end: bool,
}

impl KerbHit {
    const NONE: Self = Self { d2: f32::MAX, signed: 0.0, cx: 0.0, cz: 0.0, open_end: true };
}

#[inline]
pub(super) fn eval_kerb_seg(e: &KerbEval, px: f32, pz: f32, reach: f32, best: &mut KerbHit) {
    let vx = px - e.ax;
    let vz = pz - e.az;
    let raw_t = (vx * e.dx + vz * e.dz) / e.len2;
    if (e.open_a && raw_t < 0.0) || (e.open_b && raw_t > 1.0) {
        let over = if raw_t < 0.0 { -raw_t } else { raw_t - 1.0 };
        if over * over * e.len2 > 1.0 {
            return;
        }
    }
    let t = raw_t.clamp(0.0, 1.0);
    let cx = e.ax + e.dx * t;
    let cz = e.az + e.dz * t;
    let rx = px - cx;
    let rz = pz - cz;
    let d2 = rx * rx + rz * rz;
    if d2 > reach * reach {
        return;
    }
    let open_end = (e.open_a && raw_t <= 0.0) || (e.open_b && raw_t >= 1.0);
    if best.d2 < f32::MAX {
        if open_end && !best.open_end && d2 >= best.d2 - 0.0625 {
            return;
        }
        if !open_end && best.open_end {
            if d2 > best.d2 + 0.0625 {
                return;
            }
        } else if d2 >= best.d2 - 1e-6 {
            return;
        }
    }
    let (pnx, pnz) = if raw_t <= 0.0 {
        (e.anx, e.anz)
    } else if raw_t >= 1.0 {
        (e.bnx, e.bnz)
    } else {
        (e.nx, e.nz)
    };
    let dot = rx * pnx + rz * pnz;
    let dist = d2.sqrt();
    *best = KerbHit { d2, signed: if dot >= 0.0 { dist } else { -dist }, cx, cz, open_end };
}

#[inline]
pub(super) fn signed_distance_in_slice_reach(kerbs: &[KerbEval], px: f32, pz: f32, reach: f32) -> Option<KerbHit> {
    if kerbs.is_empty() {
        return None;
    }
    let mut best = KerbHit::NONE;
    for e in kerbs {
        eval_kerb_seg(e, px, pz, reach, &mut best);
    }
    (best.d2 < f32::MAX).then_some(best)
}

#[inline]
pub(super) fn signed_distance_in_slice(kerbs: &[KerbEval], px: f32, pz: f32) -> Option<f32> {
    signed_distance_in_slice_reach(kerbs, px, pz, KERB_REACH).map(|h| h.signed)
}

impl Kerbs {
    pub(super) fn seg_normal(&self, a: [i32; 2], b: [i32; 2]) -> Option<(f32, f32)> {
        let dx = (b[0] - a[0]) as f32 * 0.25;
        let dz = (b[1] - a[1]) as f32 * 0.25;
        let len = (dx * dx + dz * dz).sqrt();
        (len > 1e-4).then(|| (-dz / len, dx / len))
    }

    pub(super) fn eval_of(&self, poly_idx: usize, seg_idx: usize) -> Option<KerbEval> {
        let (first, packed) = self.polys[poly_idx];
        let closed = packed & KERB_POLY_CLOSED != 0;
        let count = (packed & !KERB_POLY_CLOSED) as usize;
        let start = first as usize;
        let a = self.verts[start + seg_idx];
        let next_i = if seg_idx + 1 < count { seg_idx + 1 } else { 0 };
        let b = self.verts[start + next_i];
        let ax = a[0] as f32 * 0.25;
        let az = a[1] as f32 * 0.25;
        let dx = (b[0] - a[0]) as f32 * 0.25;
        let dz = (b[1] - a[1]) as f32 * 0.25;
        let len2 = dx * dx + dz * dz;
        if len2 <= 1e-6 {
            return None;
        }
        let inv_len = 1.0 / len2.sqrt();
        let (nx, nz) = (-dz * inv_len, dx * inv_len);
        let open_a = !closed && seg_idx == 0;
        let open_b = !closed && seg_idx + 1 == count - 1;
        let (anx, anz) = if !open_a {
            let prev_i = if seg_idx > 0 { seg_idx - 1 } else { count - 1 };
            if let Some((pnx, pnz)) = self.seg_normal(self.verts[start + prev_i], a) {
                let (bx, bz) = (pnx + nx, pnz + nz);
                let bl = (bx * bx + bz * bz).sqrt();
                if bl > 1e-4 { (bx / bl, bz / bl) } else { (nx, nz) }
            } else {
                (nx, nz)
            }
        } else {
            (nx, nz)
        };
        let (bnx, bnz) = if !open_b {
            let after_i = if next_i + 1 < count { next_i + 1 } else { 0 };
            if let Some((nnx, nnz)) = self.seg_normal(b, self.verts[start + after_i]) {
                let (bx, bz) = (nx + nnx, nz + nnz);
                let bl = (bx * bx + bz * bz).sqrt();
                if bl > 1e-4 { (bx / bl, bz / bl) } else { (nx, nz) }
            } else {
                (nx, nz)
            }
        } else {
            (nx, nz)
        };
        Some(KerbEval { ax, az, dx, dz, len2, nx, nz, anx, anz, bnx, bnz, open_a, open_b })
    }

    pub(super) fn nearby_ids(&self, x0: i32, z0: i32, x1: i32, z1: i32) -> Vec<u32> {
        if self.verts.is_empty() || self.bw <= 0 || self.bh <= 0 {
            return Vec::new();
        }
        let m = KERB_BLEED_REACH as i32 + 2;
        let b_x0 = ((x0 - m) >> KERB_BUCKET_SHIFT).max(self.bx0);
        let b_x1 = ((x1 + m) >> KERB_BUCKET_SHIFT).min(self.bx0 + self.bw - 1);
        let b_z0 = ((z0 - m) >> KERB_BUCKET_SHIFT).max(self.bz0);
        let b_z1 = ((z1 + m) >> KERB_BUCKET_SHIFT).min(self.bz0 + self.bh - 1);
        if b_x0 > b_x1 || b_z0 > b_z1 {
            return Vec::new();
        }
        let mut ids = Vec::new();
        for bz in b_z0..=b_z1 {
            let row = ((bz - self.bz0) * self.bw) as usize;
            for bx in b_x0..=b_x1 {
                let idx = row + (bx - self.bx0) as usize;
                let lo = self.bucket_offsets[idx] as usize;
                let hi = self.bucket_offsets[idx + 1] as usize;
                ids.extend_from_slice(&self.bucket_segs[lo..hi]);
            }
        }
        if ids.is_empty() {
            return Vec::new();
        }
        ids.sort_unstable();
        ids.dedup();
        ids
    }

    pub(super) fn for_box(&self, x0: i32, z0: i32, x1: i32, z1: i32) -> Vec<KerbEval> {
        let ids = self.nearby_ids(x0, z0, x1, z1);
        let m = KERB_BLEED_REACH as i32 + 2;
        let (fx0, fz0, fx1, fz1) = ((x0 - m) as f32, (z0 - m) as f32, (x1 + m) as f32, (z1 + m) as f32);
        let mut out = Vec::with_capacity(ids.len());
        for packed in ids {
            let poly_idx = (packed >> 15) as usize;
            let seg_idx = (packed & 0x7fff) as usize;
            let (first, packed_poly) = self.polys[poly_idx];
            let count = (packed_poly & !KERB_POLY_CLOSED) as usize;
            let start = first as usize;
            let a = self.verts[start + seg_idx];
            let b = self.verts[start + if seg_idx + 1 < count { seg_idx + 1 } else { 0 }];
            let (ax, az) = (a[0] as f32 * 0.25, a[1] as f32 * 0.25);
            let (bx, bz) = (b[0] as f32 * 0.25, b[1] as f32 * 0.25);
            if ax.max(bx) < fx0 || ax.min(bx) > fx1 || az.max(bz) < fz0 || az.min(bz) > fz1 {
                continue;
            }
            if let Some(e) = self.eval_of(poly_idx, seg_idx) {
                out.push(e);
            }
        }
        out
    }

    pub(super) fn signed_distance(&self, px: f32, pz: f32) -> Option<f32> {
        self.signed_distance_within(px, pz, KERB_REACH).map(|h| h.signed)
    }

    pub(super) fn signed_distance_within(&self, px: f32, pz: f32, reach: f32) -> Option<KerbHit> {
        if self.verts.is_empty() || self.bw <= 0 || self.bh <= 0 {
            return None;
        }
        let reach2 = reach * reach;
        let m = reach + 1.0;
        let b_x0 = ((px - m).floor() as i32 >> KERB_BUCKET_SHIFT).max(self.bx0);
        let b_x1 = ((px + m).floor() as i32 >> KERB_BUCKET_SHIFT).min(self.bx0 + self.bw - 1);
        let b_z0 = ((pz - m).floor() as i32 >> KERB_BUCKET_SHIFT).max(self.bz0);
        let b_z1 = ((pz + m).floor() as i32 >> KERB_BUCKET_SHIFT).min(self.bz0 + self.bh - 1);
        if b_x0 > b_x1 || b_z0 > b_z1 {
            return None;
        }
        let mut best = KerbHit::NONE;
        let mut cur_limit2 = reach2;
        let mut cur_reach = reach;
        for bz in b_z0..=b_z1 {
            let bz_lo = (bz << KERB_BUCKET_SHIFT) as f32;
            let bz_hi = ((bz + 1) << KERB_BUCKET_SHIFT) as f32;
            let dz_b = (bz_lo - pz).max(0.0).max(pz - bz_hi);
            let dz_b2 = dz_b * dz_b;
            if dz_b2 > cur_limit2 {
                continue;
            }
            let row = ((bz - self.bz0) * self.bw) as usize;
            for bx in b_x0..=b_x1 {
                let bx_lo = (bx << KERB_BUCKET_SHIFT) as f32;
                let bx_hi = ((bx + 1) << KERB_BUCKET_SHIFT) as f32;
                let dx_b = (bx_lo - px).max(0.0).max(px - bx_hi);
                if dx_b * dx_b + dz_b2 > cur_limit2 {
                    continue;
                }
                let idx = row + (bx - self.bx0) as usize;
                let lo = self.bucket_offsets[idx] as usize;
                let hi = self.bucket_offsets[idx + 1] as usize;
                for &packed in &self.bucket_segs[lo..hi] {
                    let poly_idx = (packed >> 15) as usize;
                    let seg_idx = (packed & 0x7fff) as usize;
                    let (first, packed_poly) = self.polys[poly_idx];
                    let closed = packed_poly & KERB_POLY_CLOSED != 0;
                    let count = (packed_poly & !KERB_POLY_CLOSED) as usize;
                    let start = first as usize;
                    let a = self.verts[start + seg_idx];
                    let next_i = if seg_idx + 1 < count { seg_idx + 1 } else { 0 };
                    let b = self.verts[start + next_i];
                    let ax = a[0] as f32 * 0.25;
                    let az = a[1] as f32 * 0.25;
                    let bx = b[0] as f32 * 0.25;
                    let bz = b[1] as f32 * 0.25;
                    if px < ax.min(bx) - cur_reach
                        || px > ax.max(bx) + cur_reach
                        || pz < az.min(bz) - cur_reach
                        || pz > az.max(bz) + cur_reach
                    {
                        continue;
                    }
                    let dx = bx - ax;
                    let dz = bz - az;
                    let len2 = dx * dx + dz * dz;
                    if len2 <= 1e-6 {
                        continue;
                    }
                    let vx = px - ax;
                    let vz = pz - az;
                    let raw_t = (vx * dx + vz * dz) / len2;
                    let open_a = !closed && seg_idx == 0;
                    let open_b = !closed && seg_idx + 1 == count - 1;
                    if (open_a && raw_t < 0.0) || (open_b && raw_t > 1.0) {
                        let over = if raw_t < 0.0 { -raw_t } else { raw_t - 1.0 };
                        if over * over * len2 > 1.0 {
                            continue;
                        }
                    }
                    let t = raw_t.clamp(0.0, 1.0);
                    let cx = ax + dx * t;
                    let cz = az + dz * t;
                    let rx = px - cx;
                    let rz = pz - cz;
                    let d2 = rx * rx + rz * rz;
                    if d2 > reach2 {
                        continue;
                    }
                    let open_end = (open_a && raw_t <= 0.0) || (open_b && raw_t >= 1.0);
                    if best.d2 < f32::MAX {
                        if open_end && !best.open_end && d2 >= best.d2 - 0.0625 {
                            continue;
                        }
                        if !open_end && best.open_end {
                            if d2 > best.d2 + 0.0625 {
                                continue;
                            }
                        } else if d2 >= best.d2 - 1e-6 {
                            continue;
                        }
                    }
                    let inv_len = 1.0 / len2.sqrt();
                    let (nx, nz) = (-dz * inv_len, dx * inv_len);
                    let (pnx, pnz) = if raw_t <= 0.0 {
                        if !open_a {
                            let prev_i = if seg_idx > 0 { seg_idx - 1 } else { count - 1 };
                            if let Some((onx, onz)) = self.seg_normal(self.verts[start + prev_i], a) {
                                let (mx, mz) = (onx + nx, onz + nz);
                                let ml = (mx * mx + mz * mz).sqrt();
                                if ml > 1e-4 { (mx / ml, mz / ml) } else { (nx, nz) }
                            } else {
                                (nx, nz)
                            }
                        } else {
                            (nx, nz)
                        }
                    } else if raw_t >= 1.0 {
                        if !open_b {
                            let after_i = if next_i + 1 < count { next_i + 1 } else { 0 };
                            if let Some((nnx, nnz)) = self.seg_normal(b, self.verts[start + after_i]) {
                                let (mx, mz) = (nx + nnx, nz + nnz);
                                let ml = (mx * mx + mz * mz).sqrt();
                                if ml > 1e-4 { (mx / ml, mz / ml) } else { (nx, nz) }
                            } else {
                                (nx, nz)
                            }
                        } else {
                            (nx, nz)
                        }
                    } else {
                        (nx, nz)
                    };
                    let dot = rx * pnx + rz * pnz;
                    let dist = d2.sqrt();
                    best = KerbHit { d2, signed: if dot >= 0.0 { dist } else { -dist }, cx, cz, open_end };
                    let next_limit2 = (if open_end { d2 + 0.0625 } else { d2 }) + 1e-4;
                    if next_limit2 < cur_limit2 {
                        cur_limit2 = next_limit2;
                        cur_reach = next_limit2.sqrt();
                    }
                }
            }
        }
        (best.d2 < f32::MAX).then_some(best)
    }
}

/// Takes surveyed kerb polylines in the room (`room`; sf/kerbs.ts): little-endian `KERB`, version 1,
/// polyline count, vertex count, then each polyline as `(flagsAndLen, x0, z0, (m - 1) * (dx_i16, dz_i16))`
/// in quarter-cells (2.5 cm). Returns polyline count, or -1 on invalid bytes (leaving existing kerbs intact).
pub fn kerbs() -> i32 {
    let bytes = STATE.with(|st| std::mem::take(&mut *st.room.borrow_mut()));
    if bytes.len() < 16 || bytes.len() > 128 << 20 {
        return -1;
    }
    let rd_i32 = |o: usize| i32::from_le_bytes([bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]]);
    let rd_u32 = |o: usize| u32::from_le_bytes([bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]]);
    let rd_i16 = |o: usize| i16::from_le_bytes([bytes[o], bytes[o + 1]]);
    if rd_i32(0) != 0x4252_454b || rd_i32(4) != 1 {
        return -1;
    }
    let (Ok(n_polys), Ok(n_verts)) = (usize::try_from(rd_i32(8)), usize::try_from(rd_i32(12))) else {
        return -1;
    };
    if n_polys > KERB_MAX_POLYS || n_verts > 4_000_000 {
        return -1;
    }
    let mut verts: Vec<[i32; 2]> = Vec::with_capacity(n_verts);
    let mut polys: Vec<(u32, u32)> = Vec::with_capacity(n_polys);
    let mut off = 16usize;
    let (mut min_bx, mut max_bx) = (i32::MAX, i32::MIN);
    let (mut min_bz, mut max_bz) = (i32::MAX, i32::MIN);
    for _ in 0..n_polys {
        if off + 12 > bytes.len() {
            return -1;
        }
        let header = rd_u32(off);
        let closed = header & KERB_POLY_CLOSED != 0;
        let m = (header & !KERB_POLY_CLOSED) as usize;
        if m < if closed { 3 } else { 2 } || m > KERB_MAX_VERTS_PER_POLY {
            return -1;
        }
        let Some(need) = off.checked_add(12).and_then(|o| o.checked_add((m - 1).checked_mul(4)?)) else {
            return -1;
        };
        if need > bytes.len() || verts.len() + m > n_verts {
            return -1;
        }
        let first = verts.len() as u32;
        let mut x = rd_i32(off + 4);
        let mut z = rd_i32(off + 8);
        off += 12;
        let record_pt = |qx: i32, qz: i32, min_bx: &mut i32, max_bx: &mut i32, min_bz: &mut i32, max_bz: &mut i32| {
            let bx = (qx >> 2) >> KERB_BUCKET_SHIFT;
            let bz = (qz >> 2) >> KERB_BUCKET_SHIFT;
            *min_bx = (*min_bx).min(bx);
            *max_bx = (*max_bx).max(bx);
            *min_bz = (*min_bz).min(bz);
            *max_bz = (*max_bz).max(bz);
        };
        verts.push([x, z]);
        record_pt(x, z, &mut min_bx, &mut max_bx, &mut min_bz, &mut max_bz);
        for _ in 1..m {
            let Some(nx) = x.checked_add(rd_i16(off) as i32) else { return -1; };
            let Some(nz) = z.checked_add(rd_i16(off + 2) as i32) else { return -1; };
            x = nx;
            z = nz;
            off += 4;
            verts.push([x, z]);
            record_pt(x, z, &mut min_bx, &mut max_bx, &mut min_bz, &mut max_bz);
        }
        polys.push((first, header));
    }
    if verts.len() != n_verts { return -1; }
    let Some(openings) = landings::Openings::read(&bytes, &mut off) else { return -1 };
    let Some(seams) = walk_seams::Seams::read(&bytes, &mut off, n_verts) else { return -1 };
    let Some(platforms) = platforms::Platforms::read(&bytes, &mut off) else { return -1 };
    let widths = match &bytes[off..] {
        [] => Vec::new(),
        [b'S', b'W', b'0', b'1', w @ ..] if w.len() == n_verts && w.iter().all(|&n| n <= 122) => w.to_vec(),
        _ => return -1,
    };
    let survey = fit_cache::survey(&bytes);
    if n_polys == 0 {
        install_kerbs(Kerbs { survey, openings, platforms, ..Kerbs::default() });
        bump_gen();
        return 0;
    }
    let Some(bw) = max_bx.checked_sub(min_bx).and_then(|d| d.checked_add(1)) else { return -1; };
    let Some(bh) = max_bz.checked_sub(min_bz).and_then(|d| d.checked_add(1)) else { return -1; };
    let Some(n_buckets) = (bw as usize).checked_mul(bh as usize) else { return -1; };
    if bw <= 0 || bh <= 0 || n_buckets > 4_000_000 {
        return -1;
    }
    // 2-pass CSR bucket index: zero per-bucket Vec allocations so every core holds all of SF in ~4.5 MB.
    let mut counts = vec![0u32; n_buckets];
    for &(first, packed) in &polys {
        let closed = packed & KERB_POLY_CLOSED != 0;
        let m = (packed & !KERB_POLY_CLOSED) as usize;
        let segs = if closed { m } else { m - 1 };
        let start = first as usize;
        for si in 0..segs {
            let a = verts[start + si];
            let b = verts[start + if si + 1 < m { si + 1 } else { 0 }];
            let x0 = ((a[0].min(b[0]) >> 2) >> KERB_BUCKET_SHIFT) - min_bx;
            let x1 = ((a[0].max(b[0]) >> 2) >> KERB_BUCKET_SHIFT) - min_bx;
            let z0 = ((a[1].min(b[1]) >> 2) >> KERB_BUCKET_SHIFT) - min_bz;
            let z1 = ((a[1].max(b[1]) >> 2) >> KERB_BUCKET_SHIFT) - min_bz;
            for bz in z0..=z1 {
                let row = (bz * bw) as usize;
                for bx in x0..=x1 {
                    counts[row + bx as usize] += 1;
                }
            }
        }
    }
    let mut bucket_offsets = Vec::with_capacity(n_buckets + 1);
    let mut total = 0u32;
    for &c in &counts {
        bucket_offsets.push(total);
        let Some(next) = total.checked_add(c) else { return -1; };
        total = next;
    }
    bucket_offsets.push(total);
    let mut cursor = bucket_offsets[..n_buckets].to_vec();
    let mut bucket_segs = vec![0u32; total as usize];
    for (pi, &(first, packed)) in polys.iter().enumerate() {
        let closed = packed & KERB_POLY_CLOSED != 0;
        let m = (packed & !KERB_POLY_CLOSED) as usize;
        let segs = if closed { m } else { m - 1 };
        let start = first as usize;
        for si in 0..segs {
            let a = verts[start + si];
            let b = verts[start + if si + 1 < m { si + 1 } else { 0 }];
            let x0 = ((a[0].min(b[0]) >> 2) >> KERB_BUCKET_SHIFT) - min_bx;
            let x1 = ((a[0].max(b[0]) >> 2) >> KERB_BUCKET_SHIFT) - min_bx;
            let z0 = ((a[1].min(b[1]) >> 2) >> KERB_BUCKET_SHIFT) - min_bz;
            let z1 = ((a[1].max(b[1]) >> 2) >> KERB_BUCKET_SHIFT) - min_bz;
            let id = ((pi as u32) << 15) | (si as u32);
            for bz in z0..=z1 {
                let row = (bz * bw) as usize;
                for bx in x0..=x1 {
                    let idx = row + bx as usize;
                    let slot = cursor[idx] as usize;
                    bucket_segs[slot] = id;
                    cursor[idx] = (slot + 1) as u32;
                }
            }
        }
    }
    install_kerbs(Kerbs { survey, widths, openings, seams, platforms, verts, polys, bx0: min_bx, bz0: min_bz, bw, bh, bucket_offsets, bucket_segs });
    bump_gen();
    n_polys as i32
}

// The deferred page survey can settle after the first terrain tiles.
pub(super) fn install_kerbs(k: Kerbs) {
    STATE.with(|st| state_with_mut(&st.packs, |packs| {
        let mut bridges = Vec::new();
        for (i, p) in packs.iter_mut().enumerate() {
            if !p.lot_edits.bridge_walks.is_empty() {
                undo_bridge_repairs(p);
                bridges.push(i);
            }
            walk_widths::apply(p, &k);
        }
        refresh_skybridges(packs, bridges);
    }));
    STATE.with(|st| state_with_mut(&st.kerbs, |held| *held = k));
}

/// Takes surveyed elevated bridges, viaducts, ramps and concrete piers in the room (`room`; sf/bridges.ts, #228).
/// Returns span count, or -1 on invalid bytes (leaving any previously loaded bridges intact).
pub fn bridges() -> i32 {
    let bytes = STATE.with(|st| std::mem::take(&mut *st.room.borrow_mut()));
    let Some(parsed) = Bridges::parse(&bytes) else {
        return -1;
    };
    let n = parsed.span_count() as i32;
    STATE.with(|st| state_with_mut(&st.bridges, |held| *held = parsed));
    STATE.with(|st| st.bridges_loaded.set(true));
    bump_gen();
    n
}

thread_local! {
    static BRIDGE_FIELD: std::cell::RefCell<Vec<f32>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Bridge segments within 512 m of `(x, z)`, binned on a 16 m grid for analytic deck paint & barriers (#2839).
/// Borrowed through the next call.
#[unsafe(no_mangle)]
pub extern "C" fn bay_bridge_field(x: i32, z: i32) -> *const f32 {
    BRIDGE_FIELD.with_borrow_mut(|out| {
        STATE.with(|st| state_with_ref(&st.bridges, |b| b.pack_field(x, z, out)));
        out.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn bay_bridge_field_words() -> usize {
    BRIDGE_FIELD.with_borrow(Vec::len)
}

/// Elevated bridge deck top cell (`top_g + 1`, matching `feet_at`) at `(x, z)` for OSM `layer`, or `i32::MIN`.
/// Falls back to hero suspension bridge decks (Golden Gate Bridge, Bay Bridge) for `layer >= 1` so traffic rides on
/// the roadway deck instead of dropping onto the shore or water beneath (#228, #249).
pub fn bridge_y(x: i32, z: i32, layer: i32) -> i32 {
    // A surveyed deck of the road's own layer is the answer. One of another layer is the answer only where no hero
    // bridge has a deck: at the Bay Bridge's west end the surveyed lower roadway runs a metre further under the hero's
    // upper one than the surveyed upper roadway reaches, and a road on the upper one must not be given it (#712).
    let mut cb = STATE.with(|st| state_with_ref(&st.bridges, |b| b.eval_point(x as f32 + 0.5, z as f32 + 0.5, 1)));
    // A grounded ramp-in tail gives way to the road it lands on, as it is drawn (#2265); the ground is read only then.
    cb.yield_to_ground(x, z, super::query::surface4);
    let surveyed = cb.deck_for_layer(layer);
    if let Some((by, 0)) = surveyed {
        return by;
    }
    let (heroes, hero_n) = heroes_at(x, z, 1);
    for slot in 0..hero_n as usize {
        if let Some((h, u, w)) = heroes[slot] {
            if let Some(deck_m) = landmarks::bridge_deck_m(h.sort, u, w, layer) {
                return h.at[1] + (deck_m * 10.0 + 0.5).floor() as i32;
            }
        }
    }
    surveyed.map_or(i32::MIN, |(by, _)| by)
}

/// Streamed tunnel driving-surface top cell (`floor_g + 1`, matching `feet_at` & `bridge_y`)
/// when `(x, z)` lies inside a loaded `TUN1` tunnel bore, or `i32::MIN` outside (#352, #1505).
pub fn tunnel_y(x: i32, z: i32) -> i32 {
    if !STATE.with(|st| st.on.get()) {
        return i32::MIN;
    }
    STATE.with(|st| st.tunnels.borrow().surface_y(x, z))
}

/// A landmark (#423, heroes.rs) standing in the world: which rule, where its frame's middle and foot are in cells,
/// which way its `u` runs in the world's x and z, and the square of the world's cells it keeps within. The page says
/// where each stands (#450, `hero`), every core alike, so that no tile is cut again for one.
#[derive(Clone, Copy)]
pub(super) struct Hero {
    pub(super) sort: u32,
    pub(super) at: [i32; 3],
    pub(super) along: [f32; 2],
    pub(super) low: [i32; 2],
    pub(super) high: [i32; 2],
}

impl Hero {
    pub(super) fn local(&self, x: i32, z: i32, half: f32) -> (f32, f32) {
        let (dx, dz) = ((x - self.at[0]) as f32 + half, (z - self.at[2]) as f32 + half);
        ((dx * self.along[0] + dz * self.along[1]) * 0.1, (dz * self.along[0] - dx * self.along[1]) * 0.1)
    }
}

fn make_hero(sort: u32, x: i32, z: i32, foot: i32, turn: i32) -> Option<Hero> {
    let r = landmarks::reach(sort)?;
    let t = turn as f32 * 1e-6;
    let along = [t.cos(), t.sin()];
    let (mut low, mut high) = ([i32::MAX; 2], [i32::MIN; 2]);
    for (u, w) in [(r[0], r[2]), (r[3], r[2]), (r[0], r[5]), (r[3], r[5])] {
        let corner = [x + ((u * along[0] - w * along[1]) * 10.0) as i32, z + ((u * along[1] + w * along[0]) * 10.0) as i32];
        for a in 0..2 {
            low[a] = low[a].min(corner[a] - 1);
            high[a] = high[a].max(corner[a] + 1);
        }
    }
    Some(Hero { sort, at: [x, foot, z], along, low, high })
}

/// A landmark stands at (x, z) in cells, its foot at height `foot`, its `u` turned `turn` millionths of a radian from
/// the world's x towards z. 0 where no rule has that sort.
pub fn hero(sort: u32, x: i32, z: i32, foot: i32, turn: i32) -> i32 {
    let Some(h) = make_hero(sort, x, z, foot, turn) else { return 0 };
    STATE.with(|st| {
        st.heroes.borrow_mut().push(h);
        st.bump_hero_epoch();
    });
    bump_gen();
    1
}

/// Where a landmark stands: its foot in the world (x, y, z: cells) and how its `u` is turned from east to south, radians.
pub fn stand(sort: u32) -> Option<[f64; 4]> {
    if sort >= landmarks::HOUSES && STATE.with(|st| st.house_heroes_implicit.get()) {
        return landmarks::house_stand(sort);
    }
    with_hero_index(|all, idx| {
        let h = if sort >= landmarks::HOUSES {
            all.get(idx.house_hero_index(sort)?)?
        } else {
            let i = idx.authored().iter().copied().find(|&i| all[i as usize].sort == sort)?;
            &all[i as usize]
        };
        Some([f64::from(h.at[0]), f64::from(h.at[1]), f64::from(h.at[2]), f64::from(h.along[1].atan2(h.along[0]))])
    })
}

pub fn roof_kind(pack_idx: i32, bldg_idx: i32) -> i32 {
    let (Ok(pi), Ok(bi)) = (usize::try_from(pack_idx), usize::try_from(bldg_idx)) else {
        return -1;
    };
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        let Some(p) = packs.get(pi) else { return -1 };
        if bi >= p.buildings.len() {
            return -1;
        }
        p.roofs.get(bi).map_or(0, FittedRoof::kind_code)
    }))
}

/// Original bounds for every row (including non-gables, to detect collisions), then
/// the fitted section and its transverse unit normal. A single ring must cover at
/// least 90% of its oriented rectangle to report a usable ridge length.
#[cfg(feature = "offline-tools")]
pub fn roof_section(pack_idx: usize, bldg_idx: usize, field: u32) -> f64 {
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        let Some(p) = packs.get(pack_idx) else { return f64::NAN };
        let Some(b) = p.buildings.get(bldg_idx) else { return f64::NAN };
        if field < 4 {
            return f64::from([b.low[0], b.low[1], b.high[0], b.high[1]][field as usize]);
        }
        let Some(r) = p.roofs.get(bldg_idx) else { return f64::NAN };
        let RoofKind::Gable { ridge_h, eave_h, slope, ridge_off, along_v } = r.kind else { return f64::NAN };
        if r.box_count != 0 { return f64::NAN; }
        let (nx, nz) = if along_v { (r.ux, r.uz) } else { (-r.uz, r.ux) };
        if field == 12 {
            let ring = &p.verts[b.first..b.first + b.count];
            let mut area2 = 0.0;
            let mut half_depth = 0.0f32;
            for (i, &[x, z, flags]) in ring.iter().enumerate() {
                if flags & 4 != 0 && i + 1 < ring.len() { return f64::NAN; }
                let [a, c, _] = ring[(i + 1) % ring.len()];
                area2 += f64::from(x) * f64::from(c) - f64::from(z) * f64::from(a);
                half_depth = half_depth.max(((z as f32 - r.cz) * nx - (x as f32 - r.cx) * nz).abs());
            }
            let width = 2.0 * ((ridge_h - eave_h) / slope - ridge_off.abs());
            let depth = 2.0 * half_depth;
            if area2.abs() < 1.8 * f64::from(width * depth) { return f64::NAN; }
            return f64::from(depth);
        }
        [eave_h, ridge_h, r.cx, r.cz, nx, nz, slope, ridge_off]
            .get((field - 4) as usize).map_or(f64::NAN, |&v| f64::from(v))
    }))
}

/// Diagnostic: how many cells the parapet of building `bldg_idx`'s fitted flat roof rises (`0` = no ring), or
/// `-1` if it has no fitted flat roof (#1108).
pub fn roof_parapet(pack_idx: i32, bldg_idx: i32) -> i32 {
    let (Ok(pi), Ok(bi)) = (usize::try_from(pack_idx), usize::try_from(bldg_idx)) else {
        return -1;
    };
    STATE.with(|st| state_with_ref(&st.packs, |packs| match packs.get(pi).and_then(|p| p.roofs.get(bi)).map(|r| r.kind) {
        Some(RoofKind::Flat { parapet_h, .. }) => i32::from(parapet_h),
        _ => -1,
    }))
}

/// Diagnostic: count of clean rooftop boxes in loaded pack `pack_idx` (#1108).
pub fn roof_boxes_count(pack_idx: i32) -> i32 {
    let Ok(pi) = usize::try_from(pack_idx) else { return -1 };
    STATE.with(|st| state_with_ref(&st.packs, |packs| packs.get(pi).map_or(-1, |p| p.roof_boxes.len() as i32)))
}


/// When `on()` is true and this is false, `solid_single` at `(x, z)` reads either a coarse fallback
/// pack or the unloaded seabed (`BED`), not the 10 cm world a sleeper came to rest on.
#[inline]
pub fn has_fine_pack(x: i32, z: i32) -> bool {
    let coarse = least_step(16);
    STATE.with(|st| state_with_ref(&st.packs, |packs| packs.iter().any(|p| p.gstep < coarse && p.holds(x, z))))
}

/// No sample: nothing stands here.
pub(super) const NONE: i16 = i16::MIN;
/// The ground where no pack reaches, and under water: three metres down.
pub(super) const BED: i32 = -30;
/// How far below the ground a column of sectors is made (as city.rs `DEEP`).
pub(super) const DEEP: i32 = 192;
/// What the ground is, in a pack's `class` (bake.py): the low three bits, and 8 where leaves stand over it.
pub(super) const ROAD: u8 = 0;
pub(super) const PAVEMENT: u8 = 1;
pub(super) const GRASS_HERE: u8 = 2;
pub(super) const WATER_HERE: u8 = 5;
pub(super) const YARD: u8 = 6;
pub(super) const CANOPY: u8 = 8;
/// In a pack with no outlines (a coarse one, bay/tiles.py): a building stands over this sample.
pub(super) const BUILT: u8 = 16;
/// Only on the L0 BAY1 wire. Coarse BUILT and CANOPY are mutually exclusive.
/// A planted tree writes this pair only where it raises the stored top.
pub(super) const PLANTED_CROWN: u8 = CANOPY | BUILT;
/// On a PAVEMENT sample: a flight of OSM's steps (bay/street_detail.py `paths`, #364). Its ground rises steadily and is
/// left unramped, so its 10 cm cells are level treads. (On a ROAD sample the same bit is a rail.)
pub(super) const STEPS: u8 = 64;
/// Buildings are found by the patch of 12.8 m they reach into, and what stands is summed in patches of 6.4 m.
pub(super) const PATCH: i32 = 7;
pub(super) const BLOCK: i32 = 6;
/// How far from its trunk a tree's crown is shaped by it.
pub(super) const REACH: i32 = 64;
/// Trunk species & style flags packed into `trunks[i][3]` above trunk radius (`0..=255`) and measured crown
/// radius (`(v >> 8) & 255`): bit 16 = palm (0 = broadleaf/untagged), bit 17 = species matched during bake,
/// bit 18 = fan palm (*Washingtonia* / *Trachycarpus*) vs feather/date palm (*Phoenix* / *Syagrus*),
/// bits 19..21 = broadleaf form, bit 22 = explicitly placed by street_detail.plant.
pub(super) const TRUNK_PALM: i32 = 1 << 16;
pub(super) const TRUNK_SPECIES_KNOWN: i32 = 1 << 17;
pub(super) const TRUNK_PALM_FAN: i32 = 1 << 18;
pub(super) const TRUNK_PLANTED: i32 = 1 << 22;

// Several returns can match one inventory tree. A species label alone
// cannot distinguish a narrow crown from a pole alongside that tree.
pub(super) fn lidar_pole(flags: i32, height: i32) -> bool {
    let radius = (flags >> 8) & 255;
    flags & (TRUNK_PALM | TRUNK_PLANTED) == 0 && (1..=12).contains(&radius) && height > 75
}

/// How far out of its outline a building may put cells: a bay window, a cornice.
pub(super) const OUT: i32 = 15;

/// Parsed compositional facade traits attached to a [`Building`] (`ARC1`, #2580).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct BuildingTraits {
    pub(super) bay_form: BayForm,
    pub(super) bay_count: u8,
    pub(super) ground: GroundStyle,
    pub(super) roof_edge: RoofEdge,
    pub(super) window_style: WindowStyle,
    pub(super) sockets: u8,
    pub(super) base_kind: Kind,
    /// Authoritative storey count from `ARC1` (`0` = inherit legacy modulus).
    pub(super) floors: u8,
    /// Precomputed first upper-storey height above `b.base` in cells (`0` = default).
    pub(super) upper_base: u8,
}

impl BuildingTraits {
    #[inline]
    pub(super) const fn has_any(self) -> bool {
        !matches!(self.bay_form, BayForm::Inherit)
            || self.bay_count != 0
            || !matches!(self.ground, GroundStyle::Inherit)
            || !matches!(self.roof_edge, RoofEdge::Inherit)
            || !matches!(self.window_style, WindowStyle::Inherit)
            || self.sockets != 0
            || self.base_kind != 0
            || self.floors != 0
    }

    #[inline]
    pub(super) const fn is_authoritative(self) -> bool {
        self.sockets & trait_sockets::SOCKETS_AUTHORITATIVE != 0
    }

    #[inline]
    pub(super) const fn forbids_awning(self) -> bool {
        self.is_authoritative() && (self.sockets & trait_sockets::AWNING == 0)
    }

    #[inline]
    pub(super) const fn has_two_fire_escapes(self) -> bool {
        self.sockets & trait_sockets::TWO_FIRE_ESCAPES != 0
    }

    #[inline]
    pub(super) const fn has_central_portal(self) -> bool {
        (self.sockets & trait_sockets::CENTRAL_PORTAL != 0)
            || matches!(self.ground, GroundStyle::LobbyPortal)
    }

    #[inline]
    pub(super) const fn has_garages(self) -> bool {
        (self.sockets & trait_sockets::GARAGES != 0)
            || matches!(self.ground, GroundStyle::Garage | GroundStyle::GarageStoop)
    }

    #[inline]
    pub(super) const fn effective_base_kind(self) -> Option<Kind> {
        if self.base_kind != 0 {
            Some(self.base_kind)
        } else if self.sockets & trait_sockets::DARK_BASE != 0 {
            Some(kind(PLASTER, grey(11)))
        } else {
            None
        }
    }

    #[inline]
    pub(super) const fn suppresses_ground_sashes(self) -> bool {
        self.has_central_portal()
            || self.has_garages()
            || matches!(
                self.ground,
                GroundStyle::Plain
                    | GroundStyle::Garage
                    | GroundStyle::LobbyPortal
                    | GroundStyle::GarageStoop
            )
    }

    #[inline]
    pub(super) const fn pack_u32(self) -> u32 {
        (self.bay_form as u32 & 0x0F)
            | ((self.bay_count as u32 & 0x0F) << 4)
            | ((self.ground as u32 & 0x0F) << 8)
            | ((self.roof_edge as u32 & 0x0F) << 12)
            | ((self.window_style as u32 & 0x0F) << 16)
            | ((self.sockets as u32 & 0x7F) << 20)
    }

    #[inline]
    pub(super) const fn pack_base_u32(self) -> u32 {
        (self.base_kind as u32)
            | ((self.floors as u32) << 16)
            | ((self.upper_base as u32) << 24)
    }

    #[inline]
    pub(super) fn unpack(word: u32, base_word: u32) -> Option<Self> {
        if (word >> 27) != 0 {
            return None;
        }
        Some(Self {
            bay_form: BayForm::from_u8((word & 0x0F) as u8)?,
            bay_count: ((word >> 4) & 0x0F) as u8,
            ground: GroundStyle::from_u8(((word >> 8) & 0x0F) as u8)?,
            roof_edge: RoofEdge::from_u8(((word >> 12) & 0x0F) as u8)?,
            window_style: WindowStyle::from_u8(((word >> 16) & 0x0F) as u8)?,
            sockets: ((word >> 20) & 0x7F) as u8,
            base_kind: (base_word & 0xFFFF) as Kind,
            floors: ((base_word >> 16) & 0xFF) as u8,
            upper_base: ((base_word >> 24) & 0xFF) as u8,
        })
    }
}

pub(super) struct Building {
    pub(super) first: usize,
    pub(super) count: usize,
    pub(super) wall: Kind,
    pub(super) trim: Kind,
    /// The glass share of its upper walls as its photographs measured it (bay/facade_evidence.py), if they did.
    pub(super) glass: Option<f32>,
    /// Cells a storey, cells a bay of the front, whether people live in it, and a number of its own.
    pub(super) storey: i32,
    pub(super) module: i32,
    pub(super) home: bool,
    /// Coit Tower (1), Transamerica Pyramid (2), or a tall office lobby/arcade (3).
    pub(super) special: u32,
    pub(super) ground_floor: u32,
    pub(super) seed: u32,
    /// The street's level at its lowest: where its storeys are counted from.
    pub(super) base: i32,
    /// True when the surveyed footprint already traces bay windows or faceted street projections.
    pub(super) has_surveyed_bays: bool,
    /// Only the bake's guessed plaster may vary between groups of storefronts.
    pub(super) guessed_wall: bool,
    /// Median eave in cells, or NONE when the survey shows a cleared lot.
    pub(super) eave_med: i32,
    pub(super) low: [i32; 2],
    pub(super) high: [i32; 2],
    /// Compositional facade overrides from streamed `ARC1` traits (#2580).
    pub(super) traits: BuildingTraits,
}

impl Building {
    /// Keep the original row and edge indices for roof diagnostics, paint and
    /// frontages. The eave also travels with the row through the BAYC cook.
    pub(super) fn stands(&self) -> bool {
        self.eave_med != i32::from(NONE)
    }
}

/// Compact CSR spatial patch index: two flat allocations (`offsets` + `data`) instead of `pw*pw` separate `Vec`s,
/// avoiding thousands of small heap allocations per Bay pack load/drop on `wasm32` (#544).
#[derive(Default)]
pub(super) struct PatchIndex {
    pub(super) offsets: Vec<u32>,
    pub(super) data: Vec<u32>,
}

impl PatchIndex {
    #[inline]
    pub(super) fn is_empty(&self) -> bool {
        self.data.is_empty()
    }

    #[inline]
    pub(super) fn get(&self, patch: usize) -> &[u32] {
        if patch.checked_add(1).is_none_or(|n| n >= self.offsets.len()) {
            return &[];
        }
        let a = self.offsets[patch] as usize;
        let b = self.offsets[patch + 1] as usize;
        &self.data[a..b]
    }

    #[inline]
    pub(super) fn heap_bytes(&self) -> usize {
        self.offsets.capacity() * 4 + self.data.capacity() * 4
    }

    pub(super) fn build<F>(cells: usize, mut visit: F) -> Self
    where
        F: FnMut(&mut dyn FnMut(usize, u32)),
    {
        if cells == 0 {
            return Self::default();
        }
        let mut offsets = vec![0u32; cells + 1];
        let mut total = 0u32;
        visit(&mut |patch, _| {
            if patch < cells {
                if let Some(next_total) = total.checked_add(1) {
                    offsets[patch + 1] = offsets[patch + 1].saturating_add(1);
                    total = next_total;
                }
            }
        });
        if total == 0 {
            return Self::default();
        }
        for i in 1..=cells {
            offsets[i] = offsets[i].saturating_add(offsets[i - 1]);
        }
        let mut data = vec![0u32; total as usize];
        let mut cursor = offsets[..cells].to_vec();
        visit(&mut |patch, val| {
            if patch < cells {
                let at = cursor[patch] as usize;
                if at < data.len() {
                    data[at] = val;
                    cursor[patch] = cursor[patch].saturating_add(1);
                }
            }
        });
        Self { offsets, data }
    }
}

#[derive(Default)]
pub(super) struct Pack {
    /// Only the cooked reader refills existing allocations.
    pub(super) cooked: bool,
    /// The ground: a sample every `gstep` cells, `gw` a side, the first at (`gx0`, `gz0`).
    pub(super) gstep: i32,
    pub(super) gw: i32,
    pub(super) gx0: i32,
    pub(super) gz0: i32,
    pub(super) ground: Vec<i16>,
    /// What stands (a roof, a crown), what the ground is and a colour for the top: one every `tstep` cells.
    pub(super) tstep: i32,
    pub(super) tw: i32,
    pub(super) tx0: i32,
    pub(super) tz0: i32,
    pub(super) top: Vec<i16>,
    pub(super) class: Vec<u8>,
    pub(super) tint: Vec<u8>,
    /// Local asphalt greys for columns whose tint byte belongs to a measured crown.
    pub(super) under_leaf_road: Vec<u8>,
    /// In a coarse pack: the wall's kind (its material and colour) of what stands over each sample.
    pub(super) walls: Vec<u16>,
    /// Whether a coarse pack's samples were made from the generated buildings themselves (sf/far/coarse.ts).
    pub(super) generated: bool,
    pub(super) buildings: Vec<Building>,
    /// Corners: x, z, and what the side from this corner on looks at (1 open air, 2 the street; 4 ends a ring).
    pub(super) verts: Vec<[i32; 3]>,
    /// Precomputed edge lengths for each vertex in `verts` (avoids per-edge sqrt in `Pack::probe`).
    pub(super) edge_len: Vec<f32>,
    pub(super) segments: Vec<segments::Segment>,
    /// Trunks: x, z, the crown's top, how thick.
    pub(super) trunks: Vec<[i32; 4]>,
    pub(super) near: PatchIndex,
    pub(super) stems: PatchIndex,
    pub(super) fixtures: Vec<[i32; 8]>,
    pub(super) fixtures_near: PatchIndex,
    pub(super) skybridges: Vec<Skybridge>,
    /// Bitset over `tw * tw` marking `ROAD` samples restored to `PAVEMENT` along unkerbed wide-street building fronts
    /// so `surface_inner` still yields to surveyed `kerbs.bin` boundaries wherever one exists.
    pub(super) restored_sidewalk: Vec<u64>,
    /// Reversible land cover changes from the live width survey.
    pub(super) walk_edits: Vec<(u32, u8)>,
    /// Reversible offsets at the original 1 m survey knots, in 1/32 cells.
    pub(super) walk_grade: Vec<i16>,
    /// Verified hillside strips in 50 cm land-cover order.
    pub(super) walk_back: walk_banks::Benches,
    pub(super) landings: landings::Landings,
    pub(super) returns: walk_returns::Returns,
    pub(super) lot_edits: lot_lines::LotEdits,
    pub(super) pw: i32,
    /// The lowest ground and the highest thing in each patch of 6.4 m.
    pub(super) lows: Vec<i16>,
    pub(super) highs: Vec<i16>,
    pub(super) bw: i32,
    /// Per-building fitted parametric roofs (`len() == buildings.len()` when enabled, else empty; #1108).
    pub(super) roofs: Vec<FittedRoof>,
    /// Flat array of clean building-aligned rooftop boxes indexed by `FittedRoof::box_first..+box_count` (#1108).
    pub(super) roof_boxes: Vec<RoofBox>,
    /// Overlapping surveyed surface parking lot polygons (`PKL1`, #3232) for asphalt + painted stall rendering.
    pub(super) parking_lots: Vec<crate::place_rules::ParkingLot>,
}

/// An elevated pedestrian skybridge/overpass merged into a 2D building footprint (e.g. Pier 39 over The Embarcadero):
/// kept open underneath up to `SKYBRIDGE_CLEAR` so roads, cars and streetcars pass freely beneath its elevated deck.
#[derive(Clone, Copy, PartialEq)]
pub(super) struct Skybridge {
    pub(super) bldg: usize,
    pub(super) ax: f32,
    pub(super) az: f32,
    pub(super) ux: f32,
    pub(super) uz: f32,
    pub(super) len: f32,
    pub(super) half_w: f32,
    pub(super) low: [i32; 2],
    pub(super) high: [i32; 2],
}

pub(super) const SKYBRIDGE_CLEAR: i32 = 48; // 4.8 m clearance over road/plaza
pub(super) const SKYBRIDGE_MAX_ROAD_GRADE: f32 = 0.4; // generous for a continuous crossing, below a cut between switchback legs

impl Skybridge {
    #[inline]
    pub(super) fn contains(&self, bldg: usize, x: f32, z: f32, margin: f32) -> bool {
        if self.bldg != bldg {
            return false;
        }
        let m = margin.ceil() as i32;
        let (xi, zi) = (x as i32, z as i32);
        if xi < self.low[0] - m || xi > self.high[0] + m || zi < self.low[1] - m || zi > self.high[1] + m {
            return false;
        }
        let (dx, dz) = (x - self.ax, z - self.az);
        let t = dx * self.ux + dz * self.uz;
        if t < -margin || t > self.len + margin {
            return false;
        }
        let d = (dx * -self.uz + dz * self.ux).abs();
        d <= self.half_w + margin
    }
}

/// Room for a pack's bytes: write them at the address returned, then `load`.
pub fn room(bytes: usize) -> *mut u8 {
    STATE.with(|st| state_with_mut(&st.room, |r| {
        r.clear();
        // Reserve exact capacity so 1.3-2.1 MiB Bay tiles never trigger Vec::resize 2x doubling and stay reusable (#544).
        if r.capacity() < bytes {
            r.reserve_exact(bytes);
        }
        r.resize(bytes, 0);
        r.as_mut_ptr()
    }))
}

/// Pre-cooks the raw `BAY1` pack in `ROOM` into a flat `BAYC` binary buffer (with all ground, roof, canopy,
/// sidewalk, fixture, skybridge, and CSR patch-index passes already completed), optionally stripping dark catenary
/// wire fixtures (`r <= 3 && mat == 12 | (14 << 8)`). Returns cooked byte length (read via `cooked_ptr`), or -1.
pub fn cook(strip_wires: bool) -> i32 {
    let mut bytes = STATE.with(|st| std::mem::take(&mut *st.room.borrow_mut()));
    let pack = read_bay1(&bytes, strip_wires);
    if bytes.capacity() <= 4 << 20 {
        bytes.clear();
        STATE.with(|st| state_with_mut(&st.room, |r| {
            if r.capacity() < bytes.capacity() {
                *r = bytes;
            }
        }));
    }
    let Some(mut pack) = pack else { return -1 };
    STATE.with(|st| state_with_mut(&st.cooked, |out| {
        if out.capacity() > 4 << 20 {
            *out = Vec::new();
        }
        write_bayc(&pack, out);
        // Keep the base tile unchanged for late surveys and live lot edits.
        fit_cache::append(&mut pack, out);
        i32::try_from(out.len()).unwrap_or(-1)
    }))
}

/// Address of the last `BAYC` buffer produced by `cook`.
pub fn cooked_ptr() -> *const u8 {
    STATE.with(|st| state_with_ref(&st.cooked, |c| c.as_ptr()))
}

/// Takes the pack in the room. Returns how many packs are held, or -1 where the bytes are not a pack (nothing changes).
pub fn load() -> i32 {
    let mut bytes = STATE.with(|st| std::mem::take(&mut *st.room.borrow_mut()));
    let pack = read_placed(&bytes);
    // Keep up to 4 MiB of reusable staging capacity in ROOM so every 1.7-2.2 MiB L0 Bay tile reuses one contiguous
    // slot instead of handing a 2 MiB block to dlmalloc to fragment with NavTile/Ground allocations (#541, #544).
    if bytes.capacity() <= 4 << 20 {
        bytes.clear();
        STATE.with(|st| state_with_mut(&st.room, |r| {
            if r.capacity() < bytes.capacity() {
                *r = bytes;
            }
        }));
    }
    let Some((pack, among_houses)) = pack else { return -1 };
    let (held, is_fine) = STATE.with(|st| state_with_mut(&st.packs, |p| {
        // Replace any existing pack covering the exact same `(gx0, gz0, gstep)` so overlapping fetches can never duplicate it (#255).
        if let Some(at) = p.iter().position(|q| (q.gx0, q.gz0, q.gstep) == (pack.gx0, pack.gz0, pack.gstep)) {
            recycle_pack(p.remove(at));
        }
        let added_step = pack.gstep;
        let wide = (pack.gw - 1) * pack.gstep;
        STATE.with(|st| st.came.set(Some(([pack.gx0, pack.gz0], [pack.gx0 + wide, pack.gz0 + wide], pack.gstep))));
        let is_fine = pack.tstep > 0 && pack.tstep <= 10 && !pack.class.is_empty();
        let has_fine_buildings = pack.gstep <= 10 && !pack.buildings.is_empty();
        p.push(pack);
        // The finest first: where two packs cover a place, the one that knows it best answers.
        p.sort_by_key(|p| p.gstep);
        if is_fine {
            // Stable sort leaves this tile last among those of its step.
            let at = p.partition_point(|q| q.gstep <= added_step) - 1;
            let touch = adjacent_skybridge_tiles(p, at, among_houses);
            refresh_skybridges(p, touch);
        }
        (p.len() as i32, has_fine_buildings)
    }));
    STATE.with(|st| st.on.set(true));
    bump_gen();
    if is_fine {
        frontage::sync_fittings();
    }
    held
}

/// Door selection, the release checker and live tile loads must agree
/// on the approach. Fit the frontage before grading, then place the room
/// against the final pavement. Never reuse a fit across a changed outline.
/// Answers whether any whole building stands on it too.
pub(super) fn read_placed(bytes: &[u8]) -> Option<(Pack, bool)> {
    let (mut pack, kept) = read_with_fit(bytes)?;
    STATE.with(|st| {
        pack.apply_place_rules(&st.rules.borrow());
        let mut fitted = None;
        if fit_cache::matches(&pack, kept) {
            fitted = fit_cache::restore(&mut pack, kept);
            if fitted.is_none() {
                pack = read_with_fit(bytes)?.0;
                pack.apply_place_rules(&st.rules.borrow());
            }
        }
        let among_houses = fitted.unwrap_or_else(|| {
            let lots = if pack.is_coarse() { Vec::new() } else { house_lot_lines_for_pack(&pack) };
            pack.apply_lots(&lots);
            !lots.is_empty()
        });
        Some((pack, among_houses))
    })
}

impl Pack {
    /// Shared by initial ingest and accepted changes of whole-building placement.
    pub(super) fn apply_lots(&mut self, lots: &[Vec<crate::houses::record::LotLine>]) {
        self.fit_lots(lots);
        STATE.with(|st| state_with_ref(&st.kerbs, |k| walk_widths::apply(self, k)));
    }

    /// What the place's rules say of the survey's own rows, before anything is fitted to them.
    pub(super) fn apply_place_rules(&mut self, rules: &PlaceRules) {
        self.apply_cleared_lots(&rules.cleared_lots);
        self.apply_no_shops(rules);
        self.apply_building_traits(&rules.building_traits);
        self.apply_parking_lots(&rules.parking_lots);
    }

    pub(super) fn fit_lots(&mut self, lots: &[Vec<crate::houses::record::LotLine>]) {
        // A building made whole from rules stands on its true lot, in the place of the outline the survey has of it (#2580),
        // and those beside it on the same line.
        let mut gone = Vec::new();
        for (i, b) in self.buildings.iter_mut().enumerate() {
            if landmarks::built_over(crate::houses::record::key(b.low, b.high)) {
                self.lot_edits.hide(i, b);
                gone.push(i);
            }
        }
        self.apply_fine_lots(lots, &gone);
        if self.is_coarse() && lots.is_empty() {
            self.clear_coarse_from_index();
        } else {
            self.clear_coarse(lots);
        }
        // Unlike a vacant lot, a reconstructed building still bounds the sidewalk.
        // Keep its row in the spatial index for kerb projections, but suppress its
        // generated facade, props and rooms on every tile that carries the row.
        if STATE.with(|st| st.landmarks.get()) && !self.buildings.is_empty() {
            with_hero_index(|heroes, idx| {
                for &hi in idx.authored() {
                    let h = &heroes[hi as usize];
                    if h.along != [1., 0.] {
                        continue;
                    }
                    if let Some(lot) = landmarks::replacement(h.sort, h.at[0], h.at[2]) {
                        for (i, b) in self.buildings.iter_mut().enumerate() {
                            if lot == [b.low[0], b.low[1], b.high[0], b.high[1]] {
                                self.lot_edits.hide(i, b);
                            }
                        }
                    }
                }
            });
        }
        // A landmark drawn by hand rarely fills the surveyed outline to the cell. City Hall left a skin of generated shops
        // and windows standing in front of its own stone (#2318). In San Francisco a landmark covers 95% or more of what it
        // replaces and 72% or less of anything else.
        for i in 0..self.buildings.len() {
            let b = &self.buildings[i];
            if b.special == 0 && b.stands() && landmark_share(self, b) >= 0.9 {
                self.lot_edits.hide(i, &mut self.buildings[i]);
            }
        }
    }

    // A sector worker may never hold the other half of a building. Apply
    // whole-survey decisions on ingest, after either decoder, so even a
    // cached tile cooked without place rules gets the same answer (#1826).
    fn apply_cleared_lots(&mut self, lots: &[[i32; 4]]) -> bool {
        if lots.is_empty() || self.gstep != 10 || self.tstep != 5 {
            return false;
        }
        let mut changed = false;
        for b in &mut self.buildings {
            if b.special == 0 && b.stands() && lots.contains(&[b.low[0], b.low[1], b.high[0], b.high[1]]) {
                b.eave_med = i32::from(NONE);
                changed = true;
            }
        }
        if !changed {
            return false;
        }
        // Compact the patch lists in place. Keep row and edge numbers stable.
        let PatchIndex { offsets, data } = &mut self.near;
        let mut read = 0;
        let mut kept = 0;
        for end in offsets {
            while read < *end as usize {
                let i = data[read];
                if self.buildings[i as usize].stands() {
                    data[kept] = i;
                    kept += 1;
                }
                read += 1;
            }
            *end = kept as u32;
        }
        data.truncate(kept);
        true
    }

    /// Renders surveyed surface parking lots (`PKL1`, #3232) as paved asphalt lots with painted stalls
    /// while preserving all lidar-surveyed tree trunks, overhead tree canopies, planted tree wells,
    /// interior planted islands (`holes`), and landscaped perimeter hedges.
    fn apply_parking_lots(&mut self, lots: &[crate::place_rules::ParkingLot]) {
        self.parking_lots.clear();
        if lots.is_empty() || self.tstep <= 0 || self.tstep > 20 || self.tw <= 0 || self.class.is_empty() {
            return;
        }
        let max_x = self.tx0 + self.tw * self.tstep;
        let max_z = self.tz0 + self.tw * self.tstep;
        let overlapping: Vec<&crate::place_rules::ParkingLot> = lots
            .iter()
            .filter(|l| l.high[0] >= self.tx0 && l.low[0] <= max_x && l.high[1] >= self.tz0 && l.low[1] <= max_z)
            .collect();
        if overlapping.is_empty() {
            return;
        }
        // Keep every surveyed tree trunk alive (never delete lidar-surveyed trees or planted palms) and
        // collect nearby trunk positions so their planted tree wells and surrounding shrub beds survive.
        let near_trunks: Vec<[i32; 2]> = self
            .trunks
            .iter()
            .filter(|tr| {
                tr[2] != i32::from(NONE)
                    && overlapping.iter().any(|l| {
                        tr[0] >= l.low[0] - 40
                            && tr[0] <= l.high[0] + 40
                            && tr[1] >= l.low[1] - 40
                            && tr[1] <= l.high[1] + 40
                    })
            })
            .map(|tr| [tr[0], tr[1]])
            .collect();

        const TREE_WELL_R2: i64 = 16 * 16; // 1.6 m planted bed radius around a surveyed trunk
        const TRUNK_BED_R2: i64 = 30 * 30; // 3.0 m shrub/verge preservation radius around a trunk
        const EDGE_HEDGE_R2: f32 = 25.0 * 25.0; // 2.5 m perimeter hedge/verge preservation band

        let tw = self.tw as usize;
        let half = self.tstep / 2;
        let lot_grey = repair::YARD_GREYS[1];
        for lot in &overlapping {
            let i0 = ((lot.low[0] - self.tx0) / self.tstep).clamp(0, self.tw - 1);
            let i1 = ((lot.high[0] - self.tx0) / self.tstep).clamp(0, self.tw - 1);
            let j0 = ((lot.low[1] - self.tz0) / self.tstep).clamp(0, self.tw - 1);
            let j1 = ((lot.high[1] - self.tz0) / self.tstep).clamp(0, self.tw - 1);
            for j in j0..=j1 {
                let sz = self.tz0 + j * self.tstep + half;
                let row = j as usize * tw;
                for i in i0..=i1 {
                    let sx = self.tx0 + i * self.tstep + half;
                    if !lot.contains(sx, sz) {
                        continue;
                    }
                    // Preserve steep hillside banks (>19% grade) and motorway cut-slopes intact (#3232).
                    if self.ground_slope_sq(sx, sz) > crate::place_rules::PARKING_MAX_SLOPE_SQ {
                        continue;
                    }
                    let k = row + i as usize;
                    let c = self.class[k];
                    if c & (BUILT | STEPS) != 0 || !matches!(c & 7, PAVEMENT | GRASS_HERE | YARD) {
                        continue;
                    }
                    let min_trunk_d2 = near_trunks
                        .iter()
                        .map(|t| {
                            let dx = i64::from(sx - t[0]);
                            let dz = i64::from(sz - t[1]);
                            dx * dx + dz * dz
                        })
                        .min()
                        .unwrap_or(i64::MAX);
                    // Preserve planted soil/grass wells directly around surveyed tree trunks.
                    if min_trunk_d2 <= TREE_WELL_R2 && (c & 7 == GRASS_HERE || c & CANOPY != 0) {
                        continue;
                    }
                    let has_canopy = c & CANOPY != 0 && k < self.top.len() && self.top[k] != NONE;
                    let tall = if has_canopy { i32::from(self.top[k]) - self.ground(sx, sz) } else { 0 };
                    if has_canopy && tall >= 28 {
                        // Preserve real overhead tree crowns (>= 2.8 m) while clearing false flat grass beneath outer overhang.
                        self.class[k] = YARD | CANOPY;
                        self.tint[k] = lot_grey;
                    } else if has_canopy && (5..28).contains(&tall) {
                        // Preserve landscaped perimeter hedges and trunk-adjacent shrub beds; clear only
                        // isolated deep-interior low-canopy artifacts (e.g. parked vehicles misclassified as shrubs).
                        if min_trunk_d2 <= TRUNK_BED_R2 || lot.edge_dist_sq(sx, sz) <= EDGE_HEDGE_R2 {
                            continue;
                        }
                        self.class[k] = YARD;
                        self.tint[k] = lot_grey;
                        self.top[k] = NONE;
                    } else {
                        // Paved parking surface (clears false flat meadow grass / wildflowers on stalls).
                        self.class[k] = YARD;
                        self.tint[k] = lot_grey;
                        if k < self.top.len() && c & CANOPY != 0 {
                            self.top[k] = NONE;
                        }
                    }
                }
            }
        }
        self.parking_lots = overlapping.into_iter().cloned().collect();
    }

    /// Takes the shop fronts off buildings that no evidence supports (#2319), as the next bake will. Works after either
    /// decoder, so a cached tile agrees. A home gets the door the bake would have given it, and no canopy stays behind.
    fn apply_no_shops(&mut self, rules: &PlaceRules) {
        if rules.no_shops.is_empty() {
            return;
        }
        for b in &mut self.buildings {
            if b.ground_floor != 1 || b.special != 0 {
                continue;
            }
            let Some(n) = rules.no_shop(b.low, b.high) else { continue };
            b.ground_floor = u32::from(n.ground_floor);
            let own = b.first..b.first + b.count;
            let (walls, lengths) = (&mut self.verts[own.clone()], &self.edge_len[own]);
            for v in walls.iter_mut() {
                v[2] &= !(16 << 24);
            }
            // street_detail.facade_features: the door goes on the longest wall that meets a street.
            let mut main = None;
            for (i, v) in walls.iter().enumerate() {
                if v[2] & 2 != 0 && main.is_none_or(|m: usize| lengths[i] > lengths[m]) {
                    main = Some(i);
                }
            }
            if let Some(i) = main.filter(|_| b.home && matches!(b.ground_floor, 0 | 2 | 4)) {
                if lengths[i] >= 25. {
                    walls[i][2] |= 8 << 24;
                }
                if lengths[i] >= 45. && (b.ground_floor == 2 || (b.ground_floor == 0 && n.garage)) {
                    walls[i][2] |= 4 << 24;
                }
            }
        }
    }

    /// Applies zero-rebake `ARC1` compositional building traits on tile ingest (both raw `BAY1` and cooked `BAYC`, #2580).
    pub(super) fn apply_building_traits(&mut self, traits: &[BuildingTrait]) {
        #[derive(Clone, Copy)]
        struct FloorDatum {
            t_floors: u8,
            eave_med: i32,
            base: i32,
            old_storey: i32,
            top_margin: i32,
            is_shop: bool,
        }
        #[derive(Clone, Copy)]
        struct FloorAlloc {
            storey: i32,
            eff_floors: u8,
            upper_base: u8,
            eff_upper: i32,
            upper_span: i32,
            aligned_y0: i32,
        }
        impl FloorDatum {
            fn allocate(self, grade_med: i32, shop_belt: Option<i32>) -> FloorAlloc {
                let span = self.eave_med - grade_med;
                let max_fit_floors = (span / 24).max(1);
                let eff_floors = i32::from(self.t_floors).min(max_fit_floors);
                if eff_floors <= 1 {
                    // Physically too short for >1 storey above street grade: keep single-storey datum
                    // without artificially compressing `b.storey` down to 24 cells (#2580).
                    return FloorAlloc {
                        storey: span.max(self.old_storey).clamp(24, 52),
                        eff_floors: 1,
                        upper_base: 0,
                        eff_upper: 0,
                        upper_span: 0,
                        aligned_y0: 0,
                    };
                }
                let natural_storey = (span / eff_floors).clamp(24, 52);
                let top_est = self.eave_med - self.base;
                let upper_y1 = top_est - self.top_margin;
                let ground_top = (grade_med - self.base) + natural_storey;
                let raw_upper_y0 = if self.is_shop && let Some(belt) = shop_belt {
                    (belt + 1).max(ground_top)
                } else {
                    ground_top
                };
                let upper_span = upper_y1 - raw_upper_y0;
                if upper_span >= 24 {
                    let want_upper = eff_floors - 1;
                    let eff_upper = want_upper.min((upper_span / 24).max(1));
                    let storey_h = (upper_span / eff_upper).clamp(24, 52);
                    let aligned_y0 = (upper_y1 - storey_h * eff_upper).max(raw_upper_y0);
                    FloorAlloc {
                        storey: storey_h,
                        eff_floors: (eff_upper + 1).clamp(1, 255) as u8,
                        upper_base: aligned_y0.clamp(0, 255) as u8,
                        eff_upper,
                        upper_span,
                        aligned_y0,
                    }
                } else {
                    FloorAlloc {
                        storey: natural_storey,
                        eff_floors: 1,
                        upper_base: 0,
                        eff_upper: 0,
                        upper_span,
                        aligned_y0: 0,
                    }
                }
            }
        }

        if traits.is_empty() || self.buildings.is_empty() {
            return;
        }
        let mut changed = false;
        let mut grade_samples = Vec::new();
        let mut edge_grades = Vec::new();
        let mut shop_belts = Vec::new();
        let mut street_edges: Vec<(f32, i32, Option<i32>)> = Vec::new();
        for bi in 0..self.buildings.len() {
            let (first, count, special, stands, low, high, eave_med, base, old_storey, old_gf, old_roof_edge) = {
                let b = &self.buildings[bi];
                (
                    b.first,
                    b.count,
                    b.special,
                    b.stands(),
                    b.low,
                    b.high,
                    b.eave_med,
                    b.base,
                    b.storey,
                    b.ground_floor,
                    b.traits.roof_edge,
                )
            };
            if !stands || special != 0 || count == 0 || first.checked_add(count).is_none_or(|e| e > self.verts.len() || e > self.edge_len.len()) {
                continue;
            }
            let key = crate::houses::record::key(low, high);
            let Ok(idx) = traits.binary_search_by_key(&key, |t| t.key) else {
                continue;
            };
            let t = traits[idx];
            let bay_form = t.bay_form().unwrap_or(BayForm::Inherit);
            let bay_count = t.bay_count();
            let ground = t.ground().unwrap_or(GroundStyle::Inherit);
            let roof_edge = t.roof_edge().unwrap_or(RoofEdge::Inherit);
            let window_style = t.window_style().unwrap_or(WindowStyle::Inherit);
            let is_shop = ground == GroundStyle::Shop || (ground == GroundStyle::Inherit && old_gf == 1);
            let eff_roof_edge = if roof_edge != RoofEdge::Inherit { roof_edge } else { old_roof_edge };

            // Find primary (longest) street edge, street-edge median ground (not footprint min `b.base`),
            // and per-edge sloped shopfront lintels so upper stories allocate evenly without an uphill
            // rear/side street collapsing a tall downhill facade (#2580).
            let own = first..first + count;
            let mut main_street: Option<usize> = None;
            let mut primary_street_len = 0.0f32;
            let mut max_any_len = 0.0f32;
            let mut max_shop_belt = i32::MIN;
            grade_samples.clear();
            shop_belts.clear();
            street_edges.clear();
            let mut ring_start = 0usize;
            for rel in 0..count {
                let a = self.verts[first + rel];
                let last = a[2] & 4 != 0 || rel + 1 == count;
                let c = self.verts[first + if last { ring_start } else { rel + 1 }];
                if last {
                    ring_start = rel + 1;
                }
                let len = self.edge_len[first + rel];
                if len.is_finite() {
                    max_any_len = max_any_len.max(len);
                    if a[2] & 2 != 0 {
                        if main_street.is_none() || len > primary_street_len {
                            main_street = Some(rel);
                            primary_street_len = len;
                        }
                        if t.floors > 0 && len >= 1.0 && !self.ground.is_empty() {
                            edge_grades.clear();
                            let steps = ((len / 20.0).ceil() as usize).clamp(1, 16);
                            for s in 0..steps {
                                let frac = (s as f32 + 0.5) / steps as f32;
                                let sx = a[0] + ((c[0] - a[0]) as f32 * frac).round() as i32;
                                let sz = a[1] + ((c[1] - a[1]) as f32 * frac).round() as i32;
                                let g = self.ground(sx, sz);
                                grade_samples.push(g);
                                edge_grades.push(g);
                            }
                            edge_grades.sort_unstable();
                            let edge_grade_med = edge_grades[edge_grades.len() / 2];
                            let mut edge_max_shop_belt = None;
                            if is_shop && len >= 12.0 {
                                let sec_count = frontage::sections(len);
                                let mut emb = i32::MIN;
                                for sec in 0..sec_count as i32 {
                                    let frac = (sec as f32 + 0.5) / sec_count;
                                    let sx = a[0] + ((c[0] - a[0]) as f32 * frac).round() as i32;
                                    let sz = a[1] + ((c[1] - a[1]) as f32 * frac).round() as i32;
                                    let belt = self.ground(sx, sz) - base + 36;
                                    emb = emb.max(belt);
                                    max_shop_belt = max_shop_belt.max(belt);
                                    shop_belts.push(belt);
                                }
                                if emb > i32::MIN {
                                    edge_max_shop_belt = Some(emb);
                                }
                            }
                            street_edges.push((len, edge_grade_med, edge_max_shop_belt));
                        }
                    }
                }
            }

            let floor_alloc = if t.floors > 0 {
                let street_grade_med = if !grade_samples.is_empty() {
                    grade_samples.sort_unstable();
                    grade_samples[grade_samples.len() / 2]
                } else if !self.ground.is_empty() {
                    for v in &self.verts[own.clone()] {
                        grade_samples.push(self.ground(v[0], v[1]));
                    }
                    grade_samples.sort_unstable();
                    grade_samples[grade_samples.len() / 2]
                } else {
                    base
                };
                let datum = FloorDatum {
                    t_floors: t.floors,
                    eave_med,
                    base,
                    old_storey,
                    top_margin: match eff_roof_edge {
                        RoofEdge::Cornice | RoofEdge::Mansard => 2,
                        RoofEdge::Inherit | RoofEdge::Flat | RoofEdge::Parapet | RoofEdge::Gable => 0,
                    },
                    is_shop,
                };
                let global_belt = (max_shop_belt > i32::MIN).then_some(max_shop_belt);
                let mut chosen = datum.allocate(street_grade_med, global_belt);

                // On hillside corner/through-lot buildings with multiple street edges, an uphill rear/side
                // street must never crush upper-storey count (or push `upper_base` >= 1 storey above the
                // downhill facade). `detail.rs::upper_storey_band` already enforces per-edge `shop.max_belt`
                // clearance on every uphill street edge independently (#2580).
                if street_edges.len() > 1 {
                    let min_edge_len = if is_shop { 12.0 } else { 10.0 };
                    let mut best: Option<(FloorAlloc, f32, i32)> = None;
                    let mut max_edge_grade = i32::MIN;
                    for &(elen, egrade, ebelt) in &street_edges {
                        if elen < min_edge_len {
                            continue;
                        }
                        max_edge_grade = max_edge_grade.max(egrade);
                        let cand = datum.allocate(egrade, ebelt);
                        let better = match best {
                            None => true,
                            Some((b_alloc, b_len, _)) => {
                                (cand.eff_upper, cand.upper_span, elen.to_bits())
                                    > (b_alloc.eff_upper, b_alloc.upper_span, b_len.to_bits())
                            }
                        };
                        if better {
                            best = Some((cand, elen, egrade));
                        }
                    }
                    if let Some((best_alloc, _, best_grade)) = best {
                        let uphill_compressed = best_alloc.eff_upper > chosen.eff_upper;
                        let uphill_shifted_storey = best_alloc.eff_upper > 0
                            && max_edge_grade - best_grade >= 36
                            && chosen.aligned_y0 > best_alloc.aligned_y0 + 36;
                        if uphill_compressed || uphill_shifted_storey {
                            chosen = best_alloc;
                        }
                    }
                }

                // Final hillside safety net: never collapse a multi-storey shopfront building with >= 6 m
                // above downhill grade (`span >= 60`) down to `floors = 1` due to an extreme shop belt outlier.
                if chosen.eff_upper == 0 && is_shop && t.floors >= 2 {
                    let ref_grade = street_edges
                        .iter()
                        .filter(|&&(elen, _, _)| elen >= 10.0)
                        .map(|&(_, egrade, _)| egrade)
                        .min()
                        .unwrap_or(street_grade_med);
                    if eave_med - ref_grade >= 60 {
                        let fallback_belt = if !shop_belts.is_empty() {
                            shop_belts.sort_unstable();
                            let med_belt = shop_belts[(shop_belts.len() - 1) / 2];
                            Some(med_belt.min(ref_grade - base + 36))
                        } else {
                            Some(ref_grade - base + 36)
                        };
                        let fallback = datum.allocate(ref_grade, fallback_belt);
                        if fallback.eff_upper > 0 {
                            chosen = fallback;
                        }
                    }
                }

                Some((chosen.storey, chosen.eff_floors, chosen.upper_base))
            } else {
                None
            };

            let b = &mut self.buildings[bi];
            if t.wall != 0 {
                let ci = (t.wall >> 8) as u8;
                if ci != 0 {
                    b.wall = t.wall as Kind;
                    b.guessed_wall = false;
                } else {
                    // Material-only skin override (#2580): apply predicted cladding (stucco/clapboard/brick/concrete)
                    // while preserving the tile's baked/survey wall palette byte. Painted clapboard (`WOOD`) needs a
                    // non-zero palette byte (`wall-surface.ts` uses `ci == 0` for unpainted planks), while bare brick /
                    // plaster / concrete keep `ci == 0` when the tile's baked wall already used the material's own tone.
                    let new_mat = material(t.wall as Kind);
                    let existing_ci = (b.wall >> 8) as u8;
                    let keep_ci = if existing_ci != 0 || new_mat != WOOD { existing_ci } else { grey(2) };
                    b.wall = kind(new_mat, keep_ci);
                    b.guessed_wall = false;
                }
            }
            if t.trim != 0 {
                b.trim = t.trim as Kind;
            }
            if t.base_kind != 0 {
                b.traits.base_kind = t.base_kind as Kind;
            }
            if let Some((storey, eff_floors, upper_base)) = floor_alloc {
                b.storey = storey;
                b.traits.floors = eff_floors;
                b.traits.upper_base = upper_base;
            }
            if bay_form != BayForm::Inherit {
                b.traits.bay_form = bay_form;
            }
            if bay_count > 0 {
                b.traits.bay_count = bay_count;
                let span = if primary_street_len >= 1.0 { primary_street_len } else { max_any_len };
                if span >= 1.0 {
                    b.module = ((span / f32::from(bay_count)).floor() as i32).clamp(18, 52);
                }
            }
            if ground != GroundStyle::Inherit {
                b.traits.ground = ground;
                b.ground_floor = match ground {
                    GroundStyle::Inherit => b.ground_floor,
                    GroundStyle::Plain | GroundStyle::Stoop | GroundStyle::GarageStoop => 0,
                    GroundStyle::Shop => 1,
                    GroundStyle::Garage => 2,
                    GroundStyle::LobbyPortal => 4,
                    GroundStyle::Arcade => 5,
                };
            }
            if roof_edge != RoofEdge::Inherit {
                b.traits.roof_edge = roof_edge;
            }
            if window_style != WindowStyle::Inherit {
                b.traits.window_style = window_style;
            }
            b.traits.sockets = t.sockets;

            // Update street-edge vertex `detail` bits (high byte of `v[2]`).
            let auth = t.sockets & trait_sockets::SOCKETS_AUTHORITATIVE != 0;
            let want_awning = t.sockets & trait_sockets::AWNING != 0;
            let want_fire_escape = t.sockets & (trait_sockets::FIRE_ESCAPE | trait_sockets::TWO_FIRE_ESCAPES) != 0;
            let want_garage = (t.sockets & trait_sockets::GARAGES != 0)
                || matches!(ground, GroundStyle::Garage | GroundStyle::GarageStoop);
            let want_side_garage = (t.sockets & trait_sockets::GARAGES != 0) || ground == GroundStyle::Garage;
            let want_stoop = (t.sockets & trait_sockets::CENTRAL_PORTAL != 0)
                || matches!(ground, GroundStyle::LobbyPortal | GroundStyle::Stoop | GroundStyle::GarageStoop);
            let effective_bay_form = b.traits.bay_form;
            let effective_roof_edge = b.traits.roof_edge;

            for rel in 0..count {
                let v = &mut self.verts[first + rel];
                let len = self.edge_len[first + rel];
                let is_street = v[2] & 2 != 0;
                let is_main = main_street == Some(rel);

                // Cornice bit (2): disable on Flat/Parapet/Gable, enable on explicit Cornice street edges.
                match effective_roof_edge {
                    RoofEdge::Flat | RoofEdge::Parapet | RoofEdge::Gable => {
                        v[2] &= !(2 << 24);
                    }
                    RoofEdge::Cornice if is_street => {
                        v[2] |= 2 << 24;
                    }
                    RoofEdge::Inherit | RoofEdge::Cornice | RoofEdge::Mansard => {}
                }

                // Bay bit (1)
                match effective_bay_form {
                    BayForm::None | BayForm::Recessed => {
                        v[2] &= !(1 << 24);
                    }
                    BayForm::Canted | BayForm::Round | BayForm::Square | BayForm::Turret => {
                        if is_street && len >= 18.0 {
                            v[2] |= 1 << 24;
                        } else if auth {
                            v[2] &= !(1 << 24);
                        }
                    }
                    BayForm::Inherit => {
                        if auth {
                            v[2] &= !(1 << 24);
                        }
                    }
                }

                // Awning bit (16)
                if auth {
                    if want_awning && is_street && len >= 12.0 {
                        v[2] |= 16 << 24;
                    } else {
                        v[2] &= !(16 << 24);
                    }
                } else if want_awning && is_street && len >= 12.0 {
                    v[2] |= 16 << 24;
                }

                // Fire escape bit (32)
                if auth {
                    if want_fire_escape && is_main && len >= 20.0 {
                        v[2] |= 32 << 24;
                    } else {
                        v[2] &= !(32 << 24);
                    }
                } else if want_fire_escape && is_main && len >= 20.0 {
                    v[2] |= 32 << 24;
                }

                // Garage bit (4)
                let edge_garage = (want_garage && is_main && len >= 28.0)
                    || (want_side_garage && is_street && !is_main && len >= 45.0);
                if auth {
                    if edge_garage {
                        v[2] |= 4 << 24;
                    } else {
                        v[2] &= !(4 << 24);
                    }
                } else if edge_garage {
                    v[2] |= 4 << 24;
                } else if ground == GroundStyle::Shop && !want_garage {
                    v[2] &= !(4 << 24);
                }

                // Stoop / portal bit (8)
                let edge_stoop = want_stoop && is_main && len >= 25.0;
                if auth {
                    if edge_stoop {
                        v[2] |= 8 << 24;
                    } else {
                        v[2] &= !(8 << 24);
                    }
                } else if edge_stoop {
                    v[2] |= 8 << 24;
                } else if ground == GroundStyle::Shop && !want_stoop {
                    v[2] &= !(8 << 24);
                }
            }
            changed = true;
        }
        if changed && !self.segments.is_empty() {
            self.fit_segments();
        }
    }

    pub(super) fn heap_bytes(&self) -> usize {
        self.ground.capacity() * 2
            + self.top.capacity() * 2
            + self.class.capacity()
            + self.tint.capacity()
            + self.under_leaf_road.capacity()
            + self.walls.capacity() * 2
            + self.buildings.capacity() * std::mem::size_of::<Building>()
            + self.verts.capacity() * 12
            + self.edge_len.capacity() * 4
            + self.segments.capacity() * size_of::<segments::Segment>()
            + self.trunks.capacity() * 16
            + self.near.heap_bytes()
            + self.stems.heap_bytes()
            + self.fixtures.capacity() * 32
            + self.fixtures_near.heap_bytes()
            + self.skybridges.capacity() * std::mem::size_of::<Skybridge>()
            + self.restored_sidewalk.capacity() * 8
            + self.walk_edits.capacity() * 8
            + self.walk_grade.capacity() * 2
            + self.walk_back.bytes()
            + self.landings.bytes()
            + self.returns.bytes()
            + self.lot_edits.heap_bytes()
            + self.lows.capacity() * 2
            + self.highs.capacity() * 2
            + self.roofs.capacity() * std::mem::size_of::<FittedRoof>()
            + self.roof_boxes.capacity() * std::mem::size_of::<RoofBox>()
    }
}



pub(super) fn recycle_pack(mut pack: Pack) {
    let (reuse, lean) = STATE.with(|st| (st.reuse_packs.get(), st.lean_recycle.get()));
    if !reuse || !pack.cooked {
        return;
    }
    pack.buildings.clear();
    // Keep up to two recycled packs (6 MiB total) on page/mover cores so diagonal tile crossings reuse rasters
    // in place instead of fragmenting dlmalloc (#544); lean phone makers cap to 1 pack / 3 MiB (#1613).
    let max_packs: usize = if lean { 1 } else { 2 };
    let max_bytes: usize = if lean { 3 << 20 } else { 6 << 20 };
    STATE.with(|st| state_with_mut(&st.spare_packs, |pool| {
        let bytes = pack.heap_bytes();
        if bytes > max_bytes {
            return;
        }
        while pool.len() >= max_packs || pool.iter().map(Pack::heap_bytes).sum::<usize>() + bytes > max_bytes {
            pool.remove(0);
        }
        pool.push(pack);
    }));
}

pub(super) fn spare_pack(gstep: i32, gw: i32, tw: i32) -> Pack {
    STATE.with(|st| state_with_mut(&st.spare_packs, |pool| {
        pool.iter().rposition(|p| (p.gstep, p.gw, p.tw) == (gstep, gw, tw))
            .map(|at| pool.swap_remove(at))
            .unwrap_or_default()
    }))
}


/// Lets go of the pack whose ground starts at (`x0`, `z0`) with a sample every `gstep` cells. Returns how many
/// packs are held after. The world stays the Bay's.
pub fn drop(x0: i32, z0: i32, gstep: i32) -> i32 {
    let held = STATE.with(|st| state_with_mut(&st.packs, |p| {
        if let Some(at) = p.iter().position(|p| (p.gx0, p.gz0, p.gstep) == (x0, z0, gstep)) {
            recycle_pack(p.remove(at));
        }
        p.len() as i32
    }));
    bump_gen();
    if gstep <= 10 {
        frontage::sync_fittings();
    }
    held
}

/// The pack that answers for a column made of cells `size` wide: the finest that holds it among those no finer
/// than such cells are worth (a far sector is made from a coarse pack, and so is made the same whichever finer
/// packs happen to be held); where there is none of those, the finest that holds it at all.
pub(super) fn pick(packs: &[Pack], x: i32, z: i32, size: i32) -> Option<&Pack> {
    let least = least_step(size);
    packs.iter().find(|p| p.gstep >= least && p.holds(x, z)).or_else(|| packs.iter().find(|p| p.holds(x, z)))
}

/// The finest sampling worth holding for cells `size` wide: 1 m to cells of 0.8 m, 2 m at 1.6 m (covering the
/// handover to the far model at 500 m), and 16 m past that (where the far model draws the city).
/// The page's bay.ts asks for packs by the same rule.
pub fn least_step(size: i32) -> i32 {
    if size <= 8 { 0 } else if size <= 16 { 20 } else { 160 }
}

pub(super) const MAGIC_BAY1: u32 = 0x3159_4142; // 'BAY1'
pub(super) const MAGIC_BAYC: u32 = 0x4359_4142; // 'BAYC'
pub(super) const BAYC_VERSION: u32 = 3;
pub(super) const WIRE_DARK_KIND: i32 = 12 | (14 << 8);
pub(super) const WIRE_MAX_RADIUS: i32 = 3;

#[cfg(test)]
pub(super) fn read(b: &[u8]) -> Option<Pack> {
    read_with_fit(b).map(|(pack, _)| pack)
}

fn read_with_fit(b: &[u8]) -> Option<(Pack, &[u8])> {
    if b.len() < 4 {
        return None;
    }
    let magic = u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
    match magic {
        MAGIC_BAYC => {
            let (tile, fit) = fit_cache::split(b)?;
            Some((read_bayc(tile)?, fit))
        }
        MAGIC_BAY1 => Some((read_bay1(b, false)?, &[])),
        _ => None,
    }
}

pub(super) fn write_bayc(p: &Pack, out: &mut Vec<u8>) {
    let omit_lows = p.lows.len() > 32_768 && p.trunks.is_empty() && p.fixtures.is_empty();
    let stored_lows = if omit_lows { 0 } else { p.lows.len() };
    let total = 128usize
        + p.restored_sidewalk.len() * 8
        + p.buildings.len() * 64
        + p.skybridges.len() * 44
        + p.verts.len() * 12
        + p.edge_len.len() * 4
        + p.trunks.len() * 16
        + p.fixtures.len() * 32
        + (p.near.offsets.len() + p.near.data.len()
            + p.stems.offsets.len() + p.stems.data.len()
            + p.fixtures_near.offsets.len() + p.fixtures_near.data.len()) * 4
        + (p.ground.len() + p.top.len() + p.walls.len() + stored_lows * 2) * 2
        + p.class.len()
        + p.tint.len()
        + p.under_leaf_road.len()
        + p.roofs.len() * FITTED_ROOF_BAYC_BYTES
        + p.roof_boxes.len() * ROOF_BOX_BAYC_BYTES
        + p.segment_bytes();
    out.clear();
    if out.capacity() < total {
        out.reserve_exact(total - out.capacity());
    }
    let push_u32 = |buf: &mut Vec<u8>, v: u32| buf.extend_from_slice(&v.to_le_bytes());
    let push_i32 = |buf: &mut Vec<u8>, v: i32| buf.extend_from_slice(&v.to_le_bytes());
    let head: [u32; 32] = [
        MAGIC_BAYC,
        BAYC_VERSION,
        p.gstep as u32,
        p.gw as u32,
        p.gx0 as u32,
        p.gz0 as u32,
        p.tstep as u32,
        p.tw as u32,
        p.tx0 as u32,
        p.tz0 as u32,
        p.pw as u32,
        p.bw as u32,
        p.ground.len() as u32,
        p.top.len() as u32,
        p.under_leaf_road.len() as u32,
        p.walls.len() as u32 | (u32::from(p.generated) << 31),
        p.buildings.len() as u32,
        p.verts.len() as u32,
        p.trunks.len() as u32,
        p.fixtures.len() as u32,
        p.near.offsets.len() as u32,
        p.near.data.len() as u32,
        p.stems.offsets.len() as u32,
        p.stems.data.len() as u32,
        p.fixtures_near.offsets.len() as u32,
        p.fixtures_near.data.len() as u32,
        p.skybridges.len() as u32,
        p.restored_sidewalk.len() as u32,
        stored_lows as u32,
        p.roofs.len() as u32,
        p.roof_boxes.len() as u32,
        0, // The length of what follows the tile (`fit_cache::EXTENT`).
    ];
    for w in head {
        push_u32(out, w);
    }
    for &w in &p.restored_sidewalk {
        out.extend_from_slice(&w.to_le_bytes());
    }
    for b in &p.buildings {
        let flags = u32::from(b.home)
            | (u32::from(b.has_surveyed_bays) << 1)
            | ((b.special & 3) << 2)
            | ((b.ground_floor & 7) << 4)
            | (u32::from(b.glass.is_some()) << 7)
            | (u32::from(b.guessed_wall) << 8);
        push_u32(out, b.first as u32);
        push_u32(out, b.count as u32);
        push_u32(out, (b.wall as u32) | ((b.trim as u32) << 16));
        push_u32(out, b.glass.map_or(0, f32::to_bits));
        push_i32(out, b.storey);
        push_i32(out, b.module);
        push_u32(out, flags);
        push_u32(out, b.seed);
        push_i32(out, b.base);
        push_i32(out, b.eave_med);
        push_i32(out, b.low[0]);
        push_i32(out, b.low[1]);
        push_i32(out, b.high[0]);
        push_i32(out, b.high[1]);
        push_u32(out, b.traits.pack_u32());
        push_u32(out, b.traits.pack_base_u32());
    }
    for s in &p.skybridges {
        push_u32(out, s.bldg as u32);
        push_u32(out, s.ax.to_bits());
        push_u32(out, s.az.to_bits());
        push_u32(out, s.ux.to_bits());
        push_u32(out, s.uz.to_bits());
        push_u32(out, s.len.to_bits());
        push_u32(out, s.half_w.to_bits());
        push_i32(out, s.low[0]);
        push_i32(out, s.low[1]);
        push_i32(out, s.high[0]);
        push_i32(out, s.high[1]);
    }
    for v in &p.verts {
        push_i32(out, v[0]);
        push_i32(out, v[1]);
        push_i32(out, v[2]);
    }
    for &l in &p.edge_len {
        push_u32(out, l.to_bits());
    }
    for t in &p.trunks {
        push_i32(out, t[0]);
        push_i32(out, t[1]);
        push_i32(out, t[2]);
        push_i32(out, t[3]);
    }
    for f in &p.fixtures {
        for &v in f {
            push_i32(out, v);
        }
    }
    for slice in [
        p.near.offsets.as_slice(),
        p.near.data.as_slice(),
        p.stems.offsets.as_slice(),
        p.stems.data.as_slice(),
        p.fixtures_near.offsets.as_slice(),
        p.fixtures_near.data.as_slice(),
    ] {
        for &v in slice {
            push_u32(out, v);
        }
    }
    for &v in &p.ground {
        out.extend_from_slice(&v.to_le_bytes());
    }
    for &v in &p.top {
        out.extend_from_slice(&v.to_le_bytes());
    }
    for &v in &p.walls {
        out.extend_from_slice(&v.to_le_bytes());
    }
    if !omit_lows {
        for &v in &p.lows {
            out.extend_from_slice(&v.to_le_bytes());
        }
        for &v in &p.highs {
            out.extend_from_slice(&v.to_le_bytes());
        }
    }
    out.extend_from_slice(&p.class);
    out.extend_from_slice(&p.tint);
    out.extend_from_slice(&p.under_leaf_road);
    for r in &p.roofs {
        roofs::write_fitted_roof_bayc(r, out);
    }
    for bx in &p.roof_boxes {
        roofs::write_roof_box_bayc(bx, out);
    }
    p.write_segments(out);
    debug_assert_eq!(out.len(), total);
}

#[inline]
pub(super) fn reset_vec<T>(v: &mut Vec<T>, len: usize) {
    v.clear();
    v.reserve_exact(len);
}

#[inline]
pub(super) fn refill<T>(v: &mut Vec<T>, values: impl ExactSizeIterator<Item = T>) {
    reset_vec(v, values.len());
    v.extend(values);
}

pub(super) fn read_bayc(b: &[u8]) -> Option<Pack> {
    if b.len() < 128 || b.len() > 256 << 20 {
        return None;
    }
    let mut h = [0u32; 32];
    for (i, dst) in h.iter_mut().enumerate() {
        let o = i * 4;
        *dst = u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]]);
    }
    if h[0] != MAGIC_BAYC || h[1] != BAYC_VERSION {
        return None;
    }
    let gstep = h[2] as i32;
    let gw = h[3] as i32;
    let gx0 = h[4] as i32;
    let gz0 = h[5] as i32;
    let tstep = h[6] as i32;
    let tw = h[7] as i32;
    let tx0 = h[8] as i32;
    let tz0 = h[9] as i32;
    let pw = h[10] as i32;
    let bw = h[11] as i32;
    if gstep <= 0 || gw <= 1 || gw > 8192 || tstep < 0 || tw < 0 || tw > 8192 {
        return None;
    }
    if (tstep == 0 && tw != 0) || (tstep > 0 && tw < 2) {
        return None;
    }
    let wide = (gw - 1).checked_mul(gstep)?;
    if wide > 64_000 || gx0.checked_add(wide).is_none() || gz0.checked_add(wide).is_none() {
        return None;
    }
    let top_span = tw.saturating_sub(1).checked_mul(tstep)?;
    tx0.checked_sub(gx0)?.checked_add(top_span)?;
    tz0.checked_sub(gz0)?.checked_add(top_span)?;
    tx0.checked_add(top_span)?;
    tz0.checked_add(top_span)?;
    let exp_pw = (wide >> PATCH) + 1;
    let exp_bw = (wide >> BLOCK) + 1;
    if pw != exp_pw || bw != exp_bw || pw <= 0 || bw <= 0 {
        return None;
    }
    let pcells = (pw as usize).checked_mul(pw as usize)?;
    let bcells = (bw as usize).checked_mul(bw as usize)?;
    let n_ground = h[12] as usize;
    let n_samples = h[13] as usize;
    let n_under_leaf = h[14] as usize;
    let n_walls = (h[15] & !(1 << 31)) as usize;
    let n_buildings = h[16] as usize;
    let n_verts = h[17] as usize;
    let n_trunks = h[18] as usize;
    let n_fixtures = h[19] as usize;
    let n_near_off = h[20] as usize;
    let n_near_dat = h[21] as usize;
    let n_stems_off = h[22] as usize;
    let n_stems_dat = h[23] as usize;
    let n_fix_off = h[24] as usize;
    let n_fix_dat = h[25] as usize;
    let n_skybridges = h[26] as usize;
    let n_restored = h[27] as usize;
    let n_lows = h[28] as usize;
    let n_roofs = h[29] as usize;
    let n_roof_boxes = h[30] as usize;
    if n_ground != (gw as usize).checked_mul(gw as usize)?
        || n_samples != (tw as usize).checked_mul(tw as usize)?
        || (n_walls != 0 && n_walls != n_samples)
        || (n_lows != 0 && n_lows != bcells)
        || (n_lows == 0 && (n_trunks != 0 || n_fixtures != 0))
        || (n_roofs != 0 && n_roofs != n_buildings)
    {
        return None;
    }
    let exp_under = (tw as usize).div_ceil(16);
    if n_under_leaf != 0 && n_under_leaf != exp_under.checked_mul(exp_under)? {
        return None;
    }
    if n_restored != 0 && n_restored != n_samples / 64 + 1 {
        return None;
    }
    let mut from = 128usize;
    let mut take = |n: usize| -> Option<&[u8]> {
        let end = from.checked_add(n)?;
        let part = b.get(from..end)?;
        from = end;
        Some(part)
    };
    let u32_at = |p: &[u8], o: usize| u32::from_le_bytes([p[o], p[o + 1], p[o + 2], p[o + 3]]);
    let i32_at = |p: &[u8], o: usize| i32::from_le_bytes([p[o], p[o + 1], p[o + 2], p[o + 3]]);
    let mut pack = spare_pack(gstep, gw, tw);
    pack.cooked = true;
    pack.gstep = gstep;
    pack.gw = gw;
    pack.gx0 = gx0;
    pack.gz0 = gz0;
    pack.tstep = tstep;
    pack.tw = tw;
    pack.tx0 = tx0;
    pack.tz0 = tz0;
    pack.pw = pw;
    pack.bw = bw;
    pack.generated = h[15] >> 31 != 0;

    refill(&mut pack.restored_sidewalk, take(n_restored.checked_mul(8)?)?
        .as_chunks::<8>().0.iter()
        .map(|w| u64::from_le_bytes([w[0], w[1], w[2], w[3], w[4], w[5], w[6], w[7]])));
    let bldg_bytes = take(n_buildings.checked_mul(64)?)?;
    reset_vec(&mut pack.buildings, n_buildings);
    for c in bldg_bytes.as_chunks::<64>().0 {
        let first = u32_at(c, 0) as usize;
        let count = u32_at(c, 4) as usize;
        if count == 0 || first.checked_add(count)? > n_verts {
            return None;
        }
        let wt = u32_at(c, 8);
        let glass_bits = u32_at(c, 12);
        let storey = i32_at(c, 16);
        let module = i32_at(c, 20);
        let flags = u32_at(c, 24);
        let traits = BuildingTraits::unpack(u32_at(c, 56), u32_at(c, 60))?;
        pack.buildings.push(Building {
            first,
            count,
            wall: (wt & 0xffff) as Kind,
            trim: (wt >> 16) as Kind,
            glass: (flags & 128 != 0).then(|| f32::from_bits(glass_bits)),
            storey,
            module,
            home: flags & 1 != 0,
            has_surveyed_bays: flags & 2 != 0,
            guessed_wall: flags & 256 != 0,
            special: (flags >> 2) & 3,
            ground_floor: (flags >> 4) & 7,
            seed: u32_at(c, 28),
            base: i32_at(c, 32),
            eave_med: i32_at(c, 36),
            low: [i32_at(c, 40), i32_at(c, 44)],
            high: [i32_at(c, 48), i32_at(c, 52)],
            traits,
        });
    }
    let sb_bytes = take(n_skybridges.checked_mul(44)?)?;
    reset_vec(&mut pack.skybridges, n_skybridges);
    for c in sb_bytes.as_chunks::<44>().0 {
        let bldg = u32_at(c, 0) as usize;
        if bldg >= n_buildings {
            return None;
        }
        pack.skybridges.push(Skybridge {
            bldg,
            ax: f32::from_bits(u32_at(c, 4)),
            az: f32::from_bits(u32_at(c, 8)),
            ux: f32::from_bits(u32_at(c, 12)),
            uz: f32::from_bits(u32_at(c, 16)),
            len: f32::from_bits(u32_at(c, 20)),
            half_w: f32::from_bits(u32_at(c, 24)),
            low: [i32_at(c, 28), i32_at(c, 32)],
            high: [i32_at(c, 36), i32_at(c, 40)],
        });
    }
    refill(&mut pack.verts, take(n_verts.checked_mul(12)?)?
        .as_chunks::<12>().0.iter()
        .map(|v| [i32_at(v, 0), i32_at(v, 4), i32_at(v, 8)]));
    refill(&mut pack.edge_len, take(n_verts.checked_mul(4)?)?
        .as_chunks::<4>().0.iter()
        .map(|w| f32::from_bits(u32_at(w, 0))));
    refill(&mut pack.trunks, take(n_trunks.checked_mul(16)?)?
        .as_chunks::<16>().0.iter()
        .map(|v| [i32_at(v, 0), i32_at(v, 4), i32_at(v, 8), i32_at(v, 12)]));
    refill(&mut pack.fixtures, take(n_fixtures.checked_mul(32)?)?
        .as_chunks::<32>().0.iter()
        .map(|v| [
            i32_at(v, 0), i32_at(v, 4), i32_at(v, 8), i32_at(v, 12),
            i32_at(v, 16), i32_at(v, 20), i32_at(v, 24), i32_at(v, 28),
        ]));
    let read_csr = |index: &mut PatchIndex, off_b: &[u8], dat_b: &[u8], max_val: usize| -> Option<()> {
        refill(&mut index.offsets, off_b.as_chunks::<4>().0.iter().map(|w| u32_at(w, 0)));
        refill(&mut index.data, dat_b.as_chunks::<4>().0.iter().map(|w| u32_at(w, 0)));
        let PatchIndex { offsets, data } = index;
        if offsets.is_empty() && data.is_empty() {
            return Some(());
        }
        if offsets.len() != pcells + 1 || offsets[0] != 0 || offsets[pcells] as usize != data.len() {
            return None;
        }
        if offsets.windows(2).any(|w| w[0] > w[1]) || data.iter().any(|&v| v as usize >= max_val) {
            return None;
        }
        Some(())
    };
    pack.parking_lots.clear();
    read_csr(&mut pack.near, take(n_near_off.checked_mul(4)?)?, take(n_near_dat.checked_mul(4)?)?, n_buildings)?;
    read_csr(&mut pack.stems, take(n_stems_off.checked_mul(4)?)?, take(n_stems_dat.checked_mul(4)?)?, n_trunks)?;
    read_csr(&mut pack.fixtures_near, take(n_fix_off.checked_mul(4)?)?, take(n_fix_dat.checked_mul(4)?)?, n_fixtures)?;
    let read_i16s = |out: &mut Vec<i16>, bytes: &[u8]| {
        refill(out, bytes.as_chunks::<2>().0.iter().map(|w| i16::from_le_bytes([w[0], w[1]])));
    };
    read_i16s(&mut pack.ground, take(n_ground.checked_mul(2)?)?);
    read_i16s(&mut pack.top, take(n_samples.checked_mul(2)?)?);
    refill(&mut pack.walls, take(n_walls.checked_mul(2)?)?
        .as_chunks::<2>().0.iter()
        .map(|w| style_c_boost(u16::from_le_bytes([w[0], w[1]]))));
    if n_lows > 0 {
        read_i16s(&mut pack.lows, take(n_lows.checked_mul(2)?)?);
        read_i16s(&mut pack.highs, take(n_lows.checked_mul(2)?)?);
    }
    pack.walk_edits.clear();
    pack.walk_grade.clear();
    pack.walk_back.clear();
    pack.landings = Default::default();
    pack.returns = Default::default();
    pack.lot_edits = Default::default();
    refill(&mut pack.class, take(n_samples)?.iter().copied());
    refill(&mut pack.tint, take(n_samples)?.iter().copied());
    refill(&mut pack.under_leaf_road, take(n_under_leaf)?.iter().copied());
    let roofs_bytes = take(n_roofs.checked_mul(FITTED_ROOF_BAYC_BYTES)?)?;
    reset_vec(&mut pack.roofs, n_roofs);
    for c in roofs_bytes.as_chunks::<FITTED_ROOF_BAYC_BYTES>().0 {
        pack.roofs.push(roofs::read_fitted_roof_bayc(c, n_roof_boxes)?);
    }
    let boxes_bytes = take(n_roof_boxes.checked_mul(ROOF_BOX_BAYC_BYTES)?)?;
    reset_vec(&mut pack.roof_boxes, n_roof_boxes);
    for c in boxes_bytes.as_chunks::<ROOF_BOX_BAYC_BYTES>().0 {
        pack.roof_boxes.push(roofs::read_roof_box_bayc(c)?);
    }
    pack.read_segments(b.get(from..)?)?;
    pack.fit_segments();
    if n_lows == 0 {
        fill_block_bounds(&mut pack);
    }
    include_frontage_bounds(&mut pack);
    Some(pack)
}

// A projecting bay or canopy can cross a block boundary where the raster only
// sees pavement. Keep the same bounds for freshly decoded and cached packs.
pub(super) fn include_frontage_bounds(p: &mut Pack) {
    if p.bw == 0 { return; }
    let block = |v: i32| (v >> BLOCK).clamp(0, p.bw - 1);
    for (i, b) in p.buildings.iter().enumerate() {
        if !b.stands() { continue; }
        let eave = b.eave_med.clamp(-32767, 32767) as i16;
        // Without a fitted roof the median can be the longest edge's
        // height. A shorter, higher eave still projects into the next block.
        let edge = p.verts[b.first..b.first + b.count].iter().filter(|v| v[2] & 130 == 130)
            .map(|v| (v[2] >> 8) as i16).max().unwrap_or(eave);
        let mut cap = edge.max(p.roofs.get(i).map_or(eave, |roof| roof.max_h.max(eave)));
        // Unmeasured edges use top() or eave_near(). The farthest sample
        // is hypot(6, 12) cells from the wall, plus one interpolation cell.
        if p.tw > 0 && p.tstep > 0 && p.verts[b.first..b.first + b.count].iter().any(|v| v[2] & 130 == 2) {
            let pad = 14 + p.tstep;
            let sample = |v: i32| (v.div_euclid(p.tstep)).clamp(0, p.tw - 1) as usize;
            let x0 = sample(b.low[0] - pad - p.tx0);
            let x1 = sample(b.high[0] + pad - p.tx0);
            for z in sample(b.low[1] - pad - p.tz0)..=sample(b.high[1] + pad - p.tz0) {
                let row = z * p.tw as usize;
                for &height in &p.top[row+x0..=row+x1] {
                    cap = cap.max(height);
                }
            }
        }
        for bz in block(b.low[1] - p.gz0 - OUT)..=block(b.high[1] - p.gz0 + OUT) {
            for bx in block(b.low[0] - p.gx0 - OUT)..=block(b.high[0] - p.gx0 + OUT) {
                let k = (bz * p.bw + bx) as usize;
                p.highs[k] = p.highs[k].max(cap);
            }
        }
    }
}

/// Computes per-6.4 m-block `[lows, highs]` from `ground` and `top` (shared by `read_bay1` and coarse `read_bayc`).
pub(super) fn fill_block_bounds(p: &mut Pack) {
    let bcells = (p.bw * p.bw) as usize;
    reset_vec(&mut p.lows, bcells);
    p.lows.resize(bcells, i16::MAX);
    reset_vec(&mut p.highs, bcells);
    p.highs.resize(bcells, i16::MIN);
    for j in 0..p.gw {
        for i in 0..p.gw {
            let g = p.ground[(j * p.gw + i) as usize];
            for (bi, bj) in [((i * p.gstep) >> BLOCK, (j * p.gstep) >> BLOCK), ((i * p.gstep - 1).max(0) >> BLOCK, (j * p.gstep - 1).max(0) >> BLOCK)] {
                let k = (bj.min(p.bw - 1) * p.bw + bi.min(p.bw - 1)) as usize;
                p.lows[k] = p.lows[k].min(g);
                p.highs[k] = p.highs[k].max(g);
            }
        }
    }
    if p.tw > 0 && p.bw > 0 && p.tstep > 0 {
        let bw = p.bw as usize;
        let tw_u = p.tw as usize;
        let block = |v: i32| (v >> BLOCK).clamp(0, p.bw - 1) as usize;
        let tx_off = p.tx0 - p.gx0;
        let tz_off = p.tz0 - p.gz0;
        let mut col_lo = vec![tw_u; bw];
        let mut col_hi = vec![0usize; bw];
        for i in 0..p.tw {
            let start_x = tx_off.saturating_add(i.saturating_mul(p.tstep));
            let x0 = block(start_x);
            let x1 = block(start_x.saturating_add(p.tstep - 1));
            let iu = i as usize;
            for bx in x0..=x1 {
                if iu < col_lo[bx] { col_lo[bx] = iu; }
                col_hi[bx] = iu + 1;
            }
        }
        for j in 0..p.tw {
            let start_z = tz_off.saturating_add(j.saturating_mul(p.tstep));
            let z0 = block(start_z);
            let z1 = block(start_z.saturating_add(p.tstep - 1));
            let top_row = &p.top[(j as usize) * tw_u..(j as usize + 1) * tw_u];
            if z0 == z1 {
                let dst = &mut p.highs[z0 * bw..(z0 + 1) * bw];
                for bx in 0..bw {
                    let lo = col_lo[bx];
                    let hi = col_hi[bx];
                    if lo < hi {
                        let mut m = dst[bx];
                        for &t in &top_row[lo..hi] {
                            m = m.max(t);
                        }
                        dst[bx] = m;
                    }
                }
            } else {
                for bx in 0..bw {
                    let lo = col_lo[bx];
                    let hi = col_hi[bx];
                    if lo < hi {
                        let mut m = NONE;
                        for &t in &top_row[lo..hi] {
                            m = m.max(t);
                        }
                        if m != NONE {
                            for bz in z0..=z1 {
                                let k = bz * bw + bx;
                                p.highs[k] = p.highs[k].max(m);
                            }
                        }
                    }
                }
            }
        }
    }
    if p.bw > 0 && p.roofs.len() == p.buildings.len() {
        let bw = p.bw as usize;
        let block = |v: i32| (v >> BLOCK).clamp(0, p.bw - 1) as usize;
        for (b, rf) in p.buildings.iter().zip(&p.roofs) {
            if !rf.is_fitted() || rf.max_h == NONE {
                continue;
            }
            let x0 = block(b.low[0] - p.gx0);
            let x1 = block(b.high[0] - p.gx0);
            let z0 = block(b.low[1] - p.gz0);
            let z1 = block(b.high[1] - p.gz0);
            for bz in z0..=z1 {
                let row = bz * bw;
                for bx in x0..=x1 {
                    let k = row + bx;
                    p.highs[k] = p.highs[k].max(rf.max_h);
                }
            }
        }
    }
}

// Rings close at their own first vertex, including holes and the final ring.
pub(super) fn wall_lengths(verts: &[[i32; 3]]) -> impl Iterator<Item = f32> + '_ {
    let mut start = 0;
    verts.iter().enumerate().map(move |(i, a)| {
        let c = if a[2] & 4 != 0 || i + 1 == verts.len() {
            let first = verts[start];
            start = i + 1;
            first
        } else {
            verts[i + 1]
        };
        let (dx, dz) = (c[0].abs_diff(a[0]) as f32, c[1].abs_diff(a[1]) as f32);
        (dx * dx + dz * dz).sqrt()
    })
}

pub(super) fn read_bay1(b: &[u8], strip_wires: bool) -> Option<Pack> {
    let mut head = [0i32; 16];
    if b.len() < 64 {
        return None;
    }
    for (i, dst) in head.iter_mut().enumerate() {
        let off = i * 4;
        *dst = i32::from_le_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]]);
    }
    if head[0] != 0x3159_4142 || head[4] <= 0 || head[5] <= 1 || head[8] < 0 || head[9] < 0 || head[12..15].iter().any(|&n| n < 0) {
        return None;
    }
    let gw = usize::try_from(head[5]).ok()?;
    let tw = if head[8] > 0 { usize::try_from(head[9]).ok()? } else { 0 };
    if gw > 8192 || tw > 8192 || (head[8] > 0 && tw < 2) || b.len() > 256 << 20 { return None; }
    let wide = (head[5] - 1).checked_mul(head[4])?;
    if wide > 64_000 || head[6].checked_add(wide).is_none() || head[7].checked_add(wide).is_none() { return None; }
    // The top grid is indexed relative to the ground origin using signed cell coordinates.
    let top_span = head[9].saturating_sub(1).checked_mul(head[8])?;
    for axis in [0, 1] {
        let offset = head[10 + axis].checked_sub(head[6 + axis])?;
        offset.checked_add(top_span)?;
        head[10 + axis].checked_add(top_span)?;
    }
    let samples = tw.checked_mul(tw)?;
    let top_bytes = samples.checked_mul(2)?;
    let (nb, nv, nt) = (usize::try_from(head[12]).ok()?, usize::try_from(head[13]).ok()?, usize::try_from(head[14]).ok()?);
    let mut from: usize = 64;
    let mut take = |n: usize| {
        let part = b.get(from..from.checked_add(n)?)?;
        from += n;
        Some(part)
    };
    let i32_at = |p: &[u8], off: usize| i32::from_le_bytes([p[off], p[off + 1], p[off + 2], p[off + 3]]);
    let shorts = |p: &[u8]| p.as_chunks::<2>().0.iter().map(|w| i16::from_le_bytes([w[0], w[1]])).collect::<Vec<_>>();
    let ground = shorts(take(gw.checked_mul(gw)?.checked_mul(2)?)?);
    let top = shorts(take(top_bytes)?);
    let raw_class = take(samples)?;
    // Decode before terrain repair so an authored crown never looks built.
    let class = if head[8] == 5 {
        raw_class.iter().map(|&c| if c & PLANTED_CROWN == PLANTED_CROWN { c & !BUILT } else { c }).collect()
    } else {
        raw_class.to_vec()
    };
    let tint = take(samples)?.to_vec();
    let mut walls: Vec<u16> = if head[15] & 1 == 1 { take(top_bytes)?.as_chunks::<2>().0.iter().map(|w| u16::from_le_bytes([w[0], w[1]])).collect() } else { Vec::new() };
    walls.iter_mut().for_each(|w| *w = style_c_boost(*w));
    let rows_bytes = take(nb.checked_mul(24)?)?;
    let mut verts: Vec<[i32; 3]> = take(nv.checked_mul(12)?)?
        .as_chunks::<12>().0.iter()
        .map(|v| [i32_at(v, 0), i32_at(v, 4), i32_at(v, 8)])
        .collect();
    let trunks: Vec<[i32; 4]> = take(nt.checked_mul(16)?)?
        .as_chunks::<16>().0.iter()
        .map(|v| [i32_at(v, 0), i32_at(v, 4), i32_at(v, 8), i32_at(v, 12)])
        .collect();
    let mut fixtures = Vec::new();
    if b.get(from..).is_some_and(|tail| tail.starts_with(b"SFST")) {
        let extra = b.get(from..)?;
        if extra.get(..4)? != b"SFST" { return None; }
        let n = u32::from_le_bytes(extra.get(4..8)?.try_into().ok()?) as usize;
        let end = 8usize.checked_add(n.checked_mul(32)?)?;
        from = from.checked_add(end)?;
        // The rows are there before room is made for them: a count past them asked for gigabytes, and a failed
        // allocation panics, which ends the Wasm instance (#81).
        let body = extra.get(8..end)?;
        fixtures.reserve_exact(n);
        for chunk in body.as_chunks::<32>().0 {
            let r = [
                i32_at(chunk, 0), i32_at(chunk, 4), i32_at(chunk, 8), i32_at(chunk, 12),
                i32_at(chunk, 16), i32_at(chunk, 20), i32_at(chunk, 24), i32_at(chunk, 28),
            ];
            if !(1..=100).contains(&r[6]) || !(1..=65535).contains(&r[7])
                || r[..6].iter().any(|v| v.unsigned_abs() > 10_000_000) { return None; }
            if strip_wires && r[6] <= WIRE_MAX_RADIUS && r[7] == WIRE_DARK_KIND {
                continue;
            }
            fixtures.push(r);
        }
    }
    let mut paint: Vec<Option<&[u8]>> = Vec::new();
    let mut tail = b.get(from..)?;
    if tail.starts_with(b"SFPT") {
        if head[4] != 10 { return None; }
        let n = u32::from_le_bytes(tail.get(4..8)?.try_into().ok()?) as usize;
        if n > nv { return None; }
        tail = tail.get(8..)?;
        if n > 0 {
            paint.resize(nv, None);
        }
        for _ in 0..n {
            let edge = u32::from_le_bytes(tail.get(..4)?.try_into().ok()?) as usize;
            // Bytes 4..8 are the wall's lowest cell: one colour for a building needs no place on its wall.
            let width = u16::from_le_bytes(tail.get(8..10)?.try_into().ok()?) as usize;
            let height = u16::from_le_bytes(tail.get(10..12)?.try_into().ok()?) as usize;
            if edge >= nv || width == 0 || height == 0 { return None; }
            let end = 12usize.checked_add(width.checked_mul(height)?)?;
            if paint[edge].replace(tail.get(12..end)?).is_some() { return None; }
            tail = tail.get(end..)?;
        }
    }
    let mut buildings = Vec::with_capacity(nb);
    let mut guessed_walls: Vec<bool> = Vec::with_capacity(nb);
    for rb in rows_bytes.as_chunks::<24>().0 {
        let r = [
            i32_at(rb, 0), i32_at(rb, 4), i32_at(rb, 8),
            i32_at(rb, 12), i32_at(rb, 16), i32_at(rb, 20),
        ];
        let (first, count) = (r[0] as usize, r[1] as usize);
        let own = verts.get_mut(first..first.checked_add(count)?)?;
        if own.is_empty() {
            return None;
        }
        join_cornices(own);
        propagate_fronts(own);
        let has_surveyed_bays = ring_has_surveyed_bays(own);
        let style = r[4] as u32;
        let evidence = Evidence::of(r[3]);
        let painted = if evidence.wall || paint.is_empty() {
            None
        } else {
            painted_colour(paint[first..first + count].iter().copied().flatten())
        };
        let wall = match painted {
            Some(tint) => kind(material(r[2] as Kind), tint),
            None => r[2] as Kind,
        };
        // Only the bake's guess (no photographs, no painted cells) moves out of an off-plate hue (#1103).
        let guessed = !evidence.wall && painted.is_none() && style_c_guessed(wall);
        guessed_walls.push(guessed);
        let boosted = style_c_wall(wall, guessed);
        let (wall, trim) = (boosted, if boosted == wall { r[3] as Kind } else { style_c_trim(r[3] as Kind, boosted) });
        buildings.push(Building {
            first,
            count,
            // Who says what a wall is, first to last: its photographs as evidence (a colour and a material several
            // views agree on), the majority of its painted cells, the bake's rule.
            wall,
            trim,
            glass: evidence.glass,
            storey: (style & 255).max(20) as i32 * if style >> 19 & 1 == 1 { 3 } else { 1 },
            module: (style >> 8 & 255).max(16) as i32,
            home: style >> 16 & 1 == 1,
            special: style >> 17 & 3,
            ground_floor: style >> 20 & 7,
            seed: style >> 24,
            base: r[5],
            has_surveyed_bays,
            guessed_wall: guessed,
            eave_med: r[5] + 2 * ((style & 255).max(20) as i32 * if style >> 19 & 1 == 1 { 3 } else { 1 }),
            low: [own.iter().map(|v| v[0]).min()?, own.iter().map(|v| v[1]).min()?],
            high: [own.iter().map(|v| v[0]).max()?, own.iter().map(|v| v[1]).max()?],
            traits: BuildingTraits::default(),
        });
    }
    style_c_nudge(&mut buildings, &guessed_walls);
    let under_leaf_road = road_greys(&class, &tint, tw);
    let mut edge_len = vec![0.0f32; verts.len()];
    for b in &buildings {
        let own = b.first..b.first + b.count;
        for (slot, len) in edge_len[own.clone()].iter_mut().zip(wall_lengths(&verts[own])) {
            *slot = len;
        }
    }
    let mut p = Pack { cooked: false, gstep: head[4], gw: head[5], gx0: head[6], gz0: head[7], ground, tstep: head[8], tw: tw as i32, tx0: head[10], tz0: head[11], top, class, tint, under_leaf_road, walls, generated: head[15] & 2 != 0, buildings, verts, edge_len, segments: Vec::new(), trunks, near: PatchIndex::default(), stems: PatchIndex::default(), fixtures, fixtures_near: PatchIndex::default(), skybridges: Vec::new(), restored_sidewalk: Vec::new(), walk_edits: Vec::new(), walk_grade: Vec::new(), walk_back: Default::default(), landings: Default::default(), returns: Default::default(), lot_edits: Default::default(), pw: 0, lows: Vec::new(), highs: Vec::new(), bw: 0, roofs: Vec::new(), roof_boxes: Vec::new(), parking_lots: Vec::new() };
    p.read_segments(tail)?;
    clean_ground(&mut p);
    // Only run load-time street mound repair when a valid `bridges.bin` survey is installed in this core (#1115).
    // Missing or truncated bridge surveys leave `BRIDGES_LOADED == false`, cleanly disabling repair without blocking
    // fine tile loading or risking unguarded bridge abutments.
    if STATE.with(|st| st.bridges_loaded.get()) {
        level_street_mounds(&mut p);
    }
    let mut top = std::mem::take(&mut p.top);
    let margin = if p.tstep > 0 { ((p.gx0 - p.tx0) / p.tstep).max(0) as usize } else { 0 };
    booms::lower_booms(&mut top, &p.class, tw, p.tstep, margin, |i, j| p.ground(p.tx0 + i * p.tstep, p.tz0 + j * p.tstep));
    p.top = top;
    despike_roofs(&mut p.top, &p.class, tw, p.tstep);
    trees::believe_heights(&mut p);
    clean_canopy(&mut p, raw_class);
    if p.tstep > 0 {
        for i in 0..p.trunks.len() {
            let tr = p.trunks[i];
            if tr[3] & (TRUNK_PALM | TRUNK_SPECIES_KNOWN) != 0 {
                continue;
            }
            if p.surface(tr[0], tr[1]).0 & 7 == ROAD {
                continue;
            }
            let g = p.ground(tr[0], tr[1]);
            let tall = tr[2] - g;
            if tall < 88 {
                continue;
            }
            let measured = (tr[3] >> 8) & 255;
            let eff_r = if measured > 0 {
                measured
            } else if p.tstep == 5 && p.tw >= 5 {
                p.measured_canopy_radius(tr[0], tr[1])
            } else {
                0
            };
            let is_slender_palm = if eff_r > 0 {
                eff_r <= 26 && tall <= 240 && (eff_r > 12 || tall <= 230) && tall * 10 >= eff_r * 45
            } else {
                tall >= 105 && tall <= 240 && p.tstep == 5 && p.has_canopy_near(tr[0], tr[1], 3)
            };
            if is_slender_palm {
                p.trunks[i][3] |= TRUNK_PALM;
                if tall >= 140 && eff_r <= 18 {
                    p.trunks[i][3] |= TRUNK_PALM_FAN;
                }
            }
        }
    }
    park_walks::fit(&mut p);
    repair_building_roofs(&mut p);
    // Which buildings and trunks reach into each patch (flat CSR to prevent small-Vec heap fragmentation on wasm32, #544).
    p.pw = (wide >> PATCH) + 1;
    let pcells = (p.pw * p.pw) as usize;
    let patch = |v: i32, o: i32, pw: i32| ((v - o) >> PATCH).clamp(0, pw - 1);
    p.near = if p.buildings.is_empty() {
        PatchIndex::default()
    } else {
        PatchIndex::build(pcells, |push| {
            for (i, b) in p.buildings.iter().enumerate() {
                if !b.stands() { continue; }
                for pz in patch(b.low[1] - OUT, p.gz0, p.pw)..=patch(b.high[1] + OUT, p.gz0, p.pw) {
                    for px in patch(b.low[0] - OUT, p.gx0, p.pw)..=patch(b.high[0] + OUT, p.gx0, p.pw) {
                        push((pz * p.pw + px) as usize, i as u32);
                    }
                }
            }
        })
    };
    p.skybridges = detect_skybridges(&p, &[]);
    let valid_trunks: Vec<u32> = p
        .trunks
        .iter()
        .enumerate()
        .filter_map(|(i, t)| {
            // Reject road roots even for deliberately planted trees.
            if p.tstep > 0 && (p.surface(t[0], t[1]).0 & 7 == ROAD
                || lidar_pole(t[3], t[2] - p.ground(t[0], t[1])))
            {
                None
            } else {
                Some(i as u32)
            }
        })
        .collect();
    p.stems = if valid_trunks.is_empty() {
        PatchIndex::default()
    } else {
        PatchIndex::build(pcells, |push| {
            for &i in &valid_trunks {
                let t = p.trunks[i as usize];
                for pz in patch(t[1] - REACH, p.gz0, p.pw)..=patch(t[1] + REACH, p.gz0, p.pw) {
                    for px in patch(t[0] - REACH, p.gx0, p.pw)..=patch(t[0] + REACH, p.gx0, p.pw) {
                        push((pz * p.pw + px) as usize, i);
                    }
                }
            }
        })
    };
    // The lowest ground and the highest thing in each patch of 6.4 m, for knowing which sectors are worth making.
    p.bw = (wide >> BLOCK) + 1;
    fill_block_bounds(&mut p);
    include_frontage_bounds(&mut p);
    for &i in &valid_trunks {
        let t = p.trunks[i as usize];
        // A trunk can cross a block boundary into a gap in the survey.
        let palm = t[3] & TRUNK_PALM != 0;
        let reach = if palm { palm_reach(t, p.ground(t[0], t[1])) + 5 } else { (t[3] & 255) + 1 };
        let clamp = |v: i32, origin: i32| ((v - origin) >> BLOCK).clamp(0, p.bw - 1);
        let top_cap = (t[2] + if palm { 18 } else { 0 }).clamp(-32767, 32767) as i16;
        for bz in clamp(t[1] - reach, p.gz0)..=clamp(t[1] + reach, p.gz0) {
            for bx in clamp(t[0] - reach, p.gx0)..=clamp(t[0] + reach, p.gx0) {
                let k = (bz * p.bw + bx) as usize;
                p.highs[k] = p.highs[k].max(top_cap);
            }
        }
    }
    if !p.fixtures.is_empty() {
        // Relocate or drop standing street fixtures (street lamps, stop signs, hydrants, utility poles, sensed poles)
        // whose surveyed or OSM base landed on asphalt (ROAD).
        if p.tstep > 0 {
            p.clean_road_fixtures();
        }
        p.fixtures_near = if p.fixtures.is_empty() {
            PatchIndex::default()
        } else {
            PatchIndex::build(pcells, |push| {
                for (i, r) in p.fixtures.iter().enumerate() {
                    let pad = (r[6] + 9) / 10 + 2;
                    let lo = [r[0].min(r[3]) - pad, r[2].min(r[5]) - pad];
                    let hi = [r[0].max(r[3]) + pad, r[2].max(r[5]) + pad];
                    for z in patch(lo[1], p.gz0, p.pw)..=patch(hi[1], p.gz0, p.pw) {
                        for x in patch(lo[0], p.gx0, p.pw)..=patch(hi[0], p.gx0, p.pw) {
                            push((z * p.pw + x) as usize, i as u32);
                        }
                    }
                }
            })
        };
        for r in &p.fixtures {
            let pad = (r[6] + 9) / 10 + 2;
            let lo = [r[0].min(r[3])-pad, r[2].min(r[5])-pad];
            let hi = [r[0].max(r[3])+pad, r[2].max(r[5])+pad];
            let clamp = |v:i32, origin:i32| ((v-origin)>>BLOCK).clamp(0,p.bw-1);
            for z in clamp(lo[1],p.gz0)..=clamp(hi[1],p.gz0) {
                for x in clamp(lo[0],p.gx0)..=clamp(hi[0],p.gx0) {
                    let k=(z*p.bw+x) as usize;
                    p.highs[k]=p.highs[k].max((r[1].max(r[4])+pad).clamp(-32767,32767) as i16);
                }
            }
        }
    }
    clean_sidewalks(&mut p);
    settle_yards(&mut p);
    p.fit_segments();
    Some(p)
}

