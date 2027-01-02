//! Where a measured block face actually meets its curb, route the walk
//! around the obstruction. Only use the outer strip of a verified broad
//! carriageway, away from rails, corners and crossings. Keep the frontage,
//! the through lanes and the original chainage.
use super::{Kerbs, PATCH, PAVEMENT, Pack, PatchIndex, ROAD, STEPS, YARD};

#[derive(Clone, Copy)]
pub(super) struct Return {
    pub(super) x: f32,
    pub(super) z: f32,
    pub(super) u: f32,
    pub(super) v: f32,
    pub(super) len: f32,
    pub(super) blend: f32,
    pub(super) shift: f32,
}

impl Return {
    pub(super) fn offset(self, px: f32, pz: f32, distance: f32) -> f32 {
        let (dx, dz) = (px - self.x, pz - self.z);
        let s = dx * self.u + dz * self.v;
        let across = dz * self.u - dx * self.v;
        if self.blend == 0. {
            let end = (-s).max(s - self.len).max(0.);
            let r = (end * end + across * across).sqrt();
            return if r < self.shift + 1. {
                self.shift - r - distance
            } else {
                0.
            };
        }
        if s <= 0. || s >= self.len || (across - distance).abs() > 0.25 {
            return 0.;
        }
        let t = (s.min(self.len - s) / self.blend).min(1.);
        self.shift * t * t * (3. - 2. * t)
    }
}

#[derive(Default)]
pub(super) struct Returns {
    pub(super) runs: Vec<Return>,
    near: PatchIndex,
}

// The mesh, wires and solid rods must stay together. If a permanent
// obstruction pinches the passage on both sides, widen beside it. Read
// the actual survey even in sector workers where rods are drawn separately.
fn post_or_tree(p: &Pack, x: i32, z: i32) -> bool {
    let patch = p.patch_at(x, z);
    p.fixtures_near.get(patch).iter().any(|&a| {
        let [px, y, pz, tx, top, tz, ..] = p.fixtures[a as usize];
        px == tx && pz == tz && top - y >= 6 && (px - x).abs().max((pz - z).abs()) <= 4
    }) || p.stems.get(patch).iter().any(|&a| {
        let [px, pz, ..] = p.trunks[a as usize];
        (px - x).abs().max((pz - z).abs()) <= 4
    })
}

impl Returns {
    pub(super) fn bytes(&self) -> usize {
        self.runs.capacity() * std::mem::size_of::<Return>() + self.near.heap_bytes()
    }

    // Some corner arcs pass through the lot they wrap. In this case
    // the projection can cross the same wall twice, so there is no
    // single displacement along its normal. Fit the inside fillet
    // around the frontage instead, only where both survey and raster
    // confirm a sidewalk beside a wide, unobstructed roadway.
    fn round_front(&mut self, p: &Pack, x: i32, z: i32) {
        let Some((bi, q)) = p.outline_idx(x, z, false) else {
            return;
        };
        if !q.inside || q.far > 24. || q.long < 2. {
            return;
        }
        let b = &p.buildings[bi];
        let i = q.side as usize;
        let a = p.verts[i];
        let mut next = i + 1;
        if a[2] & 4 != 0 || next == b.first + b.count {
            next = i;
            while next > b.first && p.verts[next - 1][2] & 4 == 0 {
                next -= 1;
            }
        }
        let other = p.verts[next];
        let u = (other[0] - a[0]) as f32 / q.long;
        let v = (other[1] - a[1]) as f32 / q.long;
        let at = |d: f32| {
            (
                (q.on[0] + d * v).floor() as i32,
                (q.on[1] - d * u).floor() as i32,
            )
        };
        let (u, v) = if p.point_inside(b, at(4.).0, at(4.).1) {
            (-u, -v)
        } else {
            (u, v)
        };
        let at = |d: f32| {
            (
                (q.on[0] + d * v).floor() as i32,
                (q.on[1] - d * u).floor() as i32,
            )
        };
        let mut apron = false;
        for d in [5., 12., 18., 26., 36., 46., 56., 66.] {
            let (px, pz) = at(d);
            let Some(j) = p.cell(px, pz) else { return };
            match p.class[j] & (7 | STEPS) {
                ROAD => (),
                // A reserved rail lane across a broad road doesn't
                // preclude the walk. Leave the whole track and a lane
                // between the rail and the new face.
                STEPS if d >= 46. => (),
                PAVEMENT if d <= 36. => apron = true,
                _ => return,
            }
        }
        if !apron {
            return;
        }
        let (mut lo, mut hi) = if u * (other[0] - a[0]) as f32 + v * (other[1] - a[1]) as f32 > 0. {
            (q.along, q.long - q.along)
        } else {
            (q.long - q.along, q.along)
        };
        lo = lo.min(33.);
        hi = hi.min(33.);
        let [x, z] = q.on;
        // Merge overlapping intervals of the same straight frontage.
        for run in self.runs.iter_mut().rev().take(16) {
            if run.blend != 0. || run.u != u || run.v != v {
                continue;
            }
            let s = (x - run.x) * u + (z - run.z) * v;
            let d = (z - run.z) * u - (x - run.x) * v;
            if d.abs() > 0.15 || s + hi < 0. || s - lo > run.len {
                continue;
            }
            let start = (s - lo).min(0.);
            run.x += u * start;
            run.z += v * start;
            run.len = run.len.max(s + hi) - start;
            return;
        }
        self.runs.push(Return {
            x: x - u * lo,
            z: z - v * lo,
            u,
            v,
            len: lo + hi,
            blend: 0.,
            shift: 16.,
        });
    }

    pub(super) fn new(p: &Pack, k: &Kerbs) -> Self {
        let mut result = Self::default();
        if p.buildings.is_empty() || p.pw == 0 || k.widths.is_empty() {
            return result;
        }
        let side = (p.gw - 1) * 10;
        for id in k.nearby_ids(p.gx0, p.gz0, p.gx0 + side, p.gz0 + side) {
            let (pi, si) = ((id >> 15) as usize, (id & 0x7fff) as usize);
            let Some(e) = k.eval_of(pi, si) else { continue };
            let len = e.len2.sqrt();
            if len < 96. {
                for f in [0., 0.5] {
                    // A curve can run just clear of a house but clip
                    // the pedestrian envelope on the inside of the turn.
                    for d in [0., 11.] {
                        let x = (e.ax + e.dx * f + d * e.nx).floor() as i32;
                        let z = (e.az + e.dz * f + d * e.nz).floor() as i32;
                        if p.cell(x, z)
                            .is_some_and(|i| matches!(p.class[i] & 7, PAVEMENT | YARD))
                        {
                            result.round_front(p, x, z);
                        }
                    }
                }
                continue;
            }
            let width = k.widths[k.polys[pi].0 as usize + si];
            // DataSF leaves variable or widened blocks unmeasured (0).
            // Skip only segments explicitly measured narrower than 1.6 m;
            // unmeasured faces additionally verify a >= 9 m carriageway below.
            if width != 0 && width < 16 {
                continue;
            }
            let (u, v) = (e.nz, -e.nx);
            let at = |s: f32, d: f32| {
                (
                    (e.ax + u * s - v * d).floor() as i32,
                    (e.az + v * s + u * d).floor() as i32,
                )
            };
            // Split at a change of street, never sweep a projection
            // across a junction or another sidewalk.
            // Limit the influence of an obstruction to its local
            // shoulders. The height of a bulge must never depend on a
            // deeper projection several houses down the block, which
            // an adjacent tile may not have. Merge identical plateaux.
            let mut spans = Vec::<(f32, f32, f32)>::new();
            let mut start = 0.;
            let mut finish = |end: f32, from: f32, spans: &mut Vec<(f32, f32, f32)>| {
                for (a, b, by) in spans.drain(..) {
                    let lo = (a - 35.).max(from);
                    let hi = (b + 35.).min(end);
                    let run_len = hi - lo;
                    if width == 0 {
                        // Keep left and right taper blends local to each end on unmeasured
                        // segments so a street boundary or tile-collar clip far down the block
                        // cannot alter the opposite taper across a shared tile seam.
                        let b_lo = 30_f32
                            .min(a - lo - 2.)
                            .max(1.6 * by)
                            .min(run_len * 0.45);
                        let b_hi = 30_f32
                            .min(hi - b - 2.)
                            .max(1.6 * by)
                            .min(run_len * 0.45);
                        let min_b = b_lo.min(b_hi);
                        if min_b < by.max(5.) {
                            continue;
                        }
                        if (b_lo - b_hi).abs() > 1e-3 && run_len >= 2.0 * b_lo.max(b_hi) + 2.0 {
                            if b_lo > b_hi {
                                let base_lo = lo + (b_lo - b_hi);
                                result.runs.push(Return {
                                    x: e.ax + base_lo * u,
                                    z: e.az + base_lo * v,
                                    u,
                                    v,
                                    len: hi - base_lo,
                                    blend: b_hi,
                                    shift: by,
                                });
                                result.runs.push(Return {
                                    x: e.ax + lo * u,
                                    z: e.az + lo * v,
                                    u,
                                    v,
                                    len: 2.0 * b_lo + 2.0,
                                    blend: b_lo,
                                    shift: by,
                                });
                            } else {
                                let base_hi = hi - (b_hi - b_lo);
                                result.runs.push(Return {
                                    x: e.ax + lo * u,
                                    z: e.az + lo * v,
                                    u,
                                    v,
                                    len: base_hi - lo,
                                    blend: b_lo,
                                    shift: by,
                                });
                                let sh_lo = hi - (2.0 * b_hi + 2.0);
                                result.runs.push(Return {
                                    x: e.ax + sh_lo * u,
                                    z: e.az + sh_lo * v,
                                    u,
                                    v,
                                    len: 2.0 * b_hi + 2.0,
                                    blend: b_hi,
                                    shift: by,
                                });
                            }
                            continue;
                        }
                        result.runs.push(Return {
                            x: e.ax + lo * u,
                            z: e.az + lo * v,
                            u,
                            v,
                            len: run_len,
                            blend: min_b,
                            shift: by,
                        });
                        continue;
                    }
                    let blend = 30_f32
                        .min(a - lo - 2.)
                        .min(hi - b - 2.)
                        .max(1.6 * by)
                        .min(run_len * 0.45);
                    if blend < by.max(5.) {
                        continue;
                    }
                    result.runs.push(Return {
                        x: e.ax + lo * u,
                        z: e.az + lo * v,
                        u,
                        v,
                        len: run_len,
                        blend,
                        shift: by,
                    });
                }
            };
            // On unmeasured wide faces (`width == 0`), collect contiguous clear stations and
            // bridge short recesses (`<= 6.5 m`, strictly within the 7.0 m tile-seam overlap)
            // via 1D morphological closing so tile seams agree deterministically while avoiding
            // scalloped curb step-outs between neighboring pinched storefronts.
            // Keep per-tile raster & building probes within `UNMEASURED_RASTER_MAX = 60` cells
            // (`60 + KERB_REACH(18) = 78 < 80` tile collar; `in_building(..., 4.0)` stops at 56 so
            // `56 + 4 = 60`) and verify the full `9.0 m` (`90`-cell) carriageway against the
            // tile-independent global `Kerbs` index so adjacent tiles never disagree across seams.
            const UNMEASURED_GAP_STATIONS: usize = 13; // 13 * 5 = 65 cells (6.5 m < 70-cell overlap)
            const UNMEASURED_RASTER_MAX: i32 = 60;
            const UNMEASURED_BLDG_MAX: i32 = 56;
            const UNMEASURED_KERB_MAX: i32 = 90;
            let mut unmeasured = Vec::<(f32, f32)>::new();
            let mut trailing_zeros = 0usize;
            let flush_unmeasured = |end: f32,
                                    from: f32,
                                    unmeasured: &mut Vec<(f32, f32)>,
                                    spans: &mut Vec<(f32, f32, f32)>,
                                    finish: &mut dyn FnMut(f32, f32, &mut Vec<(f32, f32, f32)>)| {
                let n = unmeasured.len();
                if n > 0 {
                    for i in 0..n {
                        let (s, raw_i) = unmeasured[i];
                        let mut rmax = [0.0f32; UNMEASURED_GAP_STATIONS + 1];
                        let rlim = UNMEASURED_GAP_STATIONS.min(n - 1 - i);
                        for k in 1..=rlim {
                            rmax[k] = rmax[k - 1].max(unmeasured[i + k].1);
                        }
                        let mut by = raw_i;
                        let mut lmax = 0.0f32;
                        for d in 1..=UNMEASURED_GAP_STATIONS.min(i) {
                            lmax = lmax.max(unmeasured[i - d].1);
                            by = by.max(lmax.min(rmax[(UNMEASURED_GAP_STATIONS - d).min(rlim)]));
                        }
                        if by <= 0. {
                            continue;
                        }
                        if let Some((_, span_end, _)) = spans
                            .last_mut()
                            .filter(|(_, b, h)| s - *b <= 12. && *h == by)
                        {
                            *span_end = s;
                        } else {
                            spans.push((s, s, by));
                        }
                    }
                    unmeasured.clear();
                }
                finish(end, from, spans);
            };
            for station in 1..(len / 5.) as i32 {
                let s = station as f32 * 5.;
                let (x, z) = at(s, 0.);
                if x < p.gx0 - 70
                    || x > p.gx0 + side + 70
                    || z < p.gz0 - 70
                    || z > p.gz0 + side + 70
                {
                    if width == 0 && !unmeasured.is_empty() {
                        flush_unmeasured(len, start, &mut unmeasured, &mut spans, &mut finish);
                        trailing_zeros = 0;
                    }
                    continue;
                }
                let (wx, wz) = at(s, 10.);
                if width == 0 {
                    // If the walk sample or the shared-collar road endpoints lie outside this
                    // tile's raster, treat the station as collar-clipped rather than a street
                    // obstruction so diagonal kerbs never synthesize a phantom end wall.
                    let (nx, nz) = at(s, -8.);
                    let (fx, fz) = at(s, -(UNMEASURED_RASTER_MAX as f32));
                    if p.cell(wx, wz).is_none() || p.cell(nx, nz).is_none() || p.cell(fx, fz).is_none()
                    {
                        if !unmeasured.is_empty() {
                            flush_unmeasured(len, start, &mut unmeasured, &mut spans, &mut finish);
                            trailing_zeros = 0;
                        }
                        continue;
                    }
                    let clear_cell = |qx: i32, qz: i32| {
                        if p.building_inside(qx, qz).is_some() {
                            return false;
                        }
                        p.cell(qx, qz).is_some_and(|i| {
                            p.class[i] & (7 | STEPS) == ROAD
                                || p.is_restored_sidewalk(i)
                                || (p.class[i] & (7 | STEPS) == PAVEMENT
                                    && p.resolve_kerb_global(k, qx, qz).is_some_and(|d| d < 0.))
                        })
                    };
                    // Verify carriageway width unconditionally before checking `outline_idx` so
                    // `start` never depends on whether `unmeasured` already held stations before
                    // a neighbor tile's collar began.
                    let clear_wide = |d: i32| {
                        let (qx, qz) = at(s, -(d as f32));
                        if k.signed_distance(qx as f32 + 0.5, qz as f32 + 0.5)
                            .is_some_and(|sd| sd >= 0.)
                        {
                            return false;
                        }
                        if d <= UNMEASURED_RASTER_MAX {
                            if !clear_cell(qx, qz) {
                                return false;
                            }
                            if (16..=UNMEASURED_BLDG_MAX).contains(&d) && p.in_building(qx, qz, 4.0)
                            {
                                return false;
                            }
                        }
                        true
                    };
                    let (bx, bz) = at(s, -4.);
                    let span_ok = p.cell(wx, wz).is_some_and(|i| p.class[i] & 7 == PAVEMENT)
                        && clear_cell(nx, nz)
                        && p.building_inside(bx, bz).is_none()
                        && (12..=88)
                            .step_by(4)
                            .chain([UNMEASURED_RASTER_MAX, UNMEASURED_KERB_MAX])
                            .all(clear_wide);
                    if !span_ok {
                        flush_unmeasured(s - 3., start, &mut unmeasured, &mut spans, &mut finish);
                        trailing_zeros = 0;
                        start = s + 3.;
                        continue;
                    }
                    let needed = match p.outline_idx(wx, wz, true) {
                        Some((_, q)) if q.inside || q.far <= 3.5 => {
                            let mut depth = 6.0 + if q.inside { q.far } else { -q.far };
                            // On unmeasured wide blocks where the curb hugs the storefronts, a narrow
                            // projecting bay can put a side wall closer to d = 10 than the street front;
                            // probing closer to the curb tightens the lower bound (`d_wall <= d - q.far`).
                            if q.inside {
                                for d in [0.0f32, 3.0, 6.0] {
                                    let (px, pz) = at(s, d);
                                    if let Some((_, qd)) = p.outline_idx(px, pz, true) && qd.inside
                                    {
                                        depth = depth.max(16.0 - d + qd.far);
                                    }
                                }
                            }
                            depth.ceil().clamp(4., 16.)
                        }
                        _ if !unmeasured.is_empty() => 0.,
                        _ => continue,
                    };
                    let by = if needed > 0. {
                        (needed / 2.).ceil() * 2.
                    } else {
                        0.
                    };
                    unmeasured.push((s, by));
                    if by == 0. {
                        trailing_zeros += 1;
                        if trailing_zeros > UNMEASURED_GAP_STATIONS {
                            flush_unmeasured(len, start, &mut unmeasured, &mut spans, &mut finish);
                            trailing_zeros = 0;
                        }
                    } else {
                        trailing_zeros = 0;
                    }
                    continue;
                }
                let clear = |d: f32| {
                    let (x, z) = at(s, -d);
                    p.cell(x, z).is_some_and(|i| {
                        p.class[i] & (7 | STEPS) == ROAD
                            || p.is_restored_sidewalk(i)
                            || (p.class[i] & (7 | STEPS) == PAVEMENT
                                && p.resolve_kerb_global(k, x, z).is_some_and(|d| d < 0.))
                    })
                };
                if !p.cell(wx, wz).is_some_and(|i| p.class[i] & 7 == PAVEMENT)
                    || !clear(8.)
                    || !clear(67.)
                {
                    finish(s - 3., start, &mut spans);
                    start = s + 3.;
                    continue;
                }
                // A cabinet at the lip can leave a straight strip
                // behind it, but no turning room around the corner of
                // the next bay. Keep 1.1 m plus the cap outside it. The
                // same lane, crossing and wall checks apply to the flare.
                let (tx, tz) = at(s, 2.);
                let (fx, fz) = at(s, 23.);
                let beside = |reach: f32| {
                    p.in_building(fx, fz, 1.5)
                        && !p.landings.cuts.iter().any(|c| {
                            (c.x - x as f32).powi(2) + (c.z - z as f32).powi(2) < reach * reach
                        })
                };
                let needed = match p.outline_idx(wx, wz, true) {
                    Some((_, q)) if q.far <= 6. && post_or_tree(p, tx, tz) && beside(25.) => 14.,
                    Some((_, q)) if q.inside || q.far <= 3.5 => {
                        (6.0 + if q.inside { q.far } else { -q.far }).ceil().clamp(4., 16.)
                    }
                    _ if post_or_tree(p, wx, wz) && beside(14.) => 9.,
                    _ => continue,
                };
                if ![16., 26., 36., 46., 56.].into_iter().all(clear) {
                    continue;
                }
                let (bx, bz) = at(s, -4.);
                if p.building_inside(bx, bz).is_some() {
                    continue;
                }
                let by = (needed / 2.).ceil() * 2.;
                if let Some((_, end, _)) = spans
                    .last_mut()
                    .filter(|(_, b, h)| s - *b <= 12. && *h == by)
                {
                    *end = s;
                } else {
                    spans.push((s, s, by));
                }
            }
            if width == 0 {
                flush_unmeasured(len, start, &mut unmeasured, &mut spans, &mut finish);
            } else {
                finish(len, start, &mut spans);
            }
        }
        result.index(p);
        result
    }

    pub(super) fn index(&mut self, p: &Pack) {
        if !self.runs.is_empty() {
            let patch = |v: i32, o: i32| ((v - o) >> PATCH).clamp(0, p.pw - 1);
            self.near = PatchIndex::build((p.pw * p.pw) as usize, |push| {
                for (i, r) in self.runs.iter().enumerate() {
                    let (a, b) = (r.x + r.u * r.len, r.z + r.v * r.len);
                    for j in
                        patch(r.z.min(b) as i32 - 20, p.gz0)..=patch(r.z.max(b) as i32 + 20, p.gz0)
                    {
                        for k in patch(r.x.min(a) as i32 - 20, p.gx0)
                            ..=patch(r.x.max(a) as i32 + 20, p.gx0)
                        {
                            push((j * p.pw + k) as usize, i as u32);
                        }
                    }
                }
            });
        }
    }
}

impl Pack {
    #[inline]
    pub(super) fn return_offset(&self, px: f32, pz: f32, distance: f32) -> f32 {
        if self.returns.near.is_empty() {
            return 0.;
        }
        let patch = self.patch_at(px.floor() as i32, pz.floor() as i32);
        let mut by: f32 = 0.;
        for &i in self.returns.near.get(patch) {
            by = by.max(self.returns.runs[i as usize].offset(px, pz, distance));
        }
        by
    }
}
