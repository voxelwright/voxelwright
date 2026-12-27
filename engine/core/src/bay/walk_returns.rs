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
            if k.widths[k.polys[pi].0 as usize + si] < 16 {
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
                    let blend = 30_f32
                        .min(a - lo - 2.)
                        .min(hi - b - 2.)
                        .max(1.6 * by)
                        .min((hi - lo) * 0.45);
                    if blend < by.max(5.) {
                        continue;
                    }
                    result.runs.push(Return {
                        x: e.ax + lo * u,
                        z: e.az + lo * v,
                        u,
                        v,
                        len: hi - lo,
                        blend,
                        shift: by,
                    });
                }
            };
            for station in 1..(len / 5.) as i32 {
                let s = station as f32 * 5.;
                let (x, z) = at(s, 0.);
                if x < p.gx0 - 70
                    || x > p.gx0 + side + 70
                    || z < p.gz0 - 70
                    || z > p.gz0 + side + 70
                {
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
                let (wx, wz) = at(s, 10.);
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
                    Some((_, q)) if q.inside || q.far <= 3.5 => (6.0
                        + if q.inside { q.far } else { -q.far })
                    .ceil()
                    .clamp(4., 16.),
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
            finish(len, start, &mut spans);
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
