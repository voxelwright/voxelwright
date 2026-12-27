//! Reconstruct the wearing plane at the metre survey knots. The source
//! heights include some of the real curb and often slope towards a roof.
//! Adding a second, full curb to that bank makes isolated humps and an
//! excessive crossfall. Fit a common gutter line, then add the curb once.
//! Both the voxel caps and the smooth contact / visibility spline read it.
use super::{BED, BLOCK, CANOPY, GRASS_HERE, Kerbs, PAVEMENT, Pack, ROAD, STEPS, YARD};

const SCALE: f32 = 32.0; // 3.125 mm, below the precision of the cut curb
const FALL: f32 = 0.014;

impl Pack {
    #[inline]
    pub(super) fn grade_sample(&self, k: usize) -> f32 {
        let raw = self.ground[k] as f32;
        match self.walk_grade.get(k) {
            Some(&delta) => raw + f32::from(delta) / SCALE,
            None => raw,
        }
    }
}

// Bilinear, in the tile's small local frame. Always sample the original
// survey, so results are independent of segment traversal and tile order.
pub(super) fn raw(p: &Pack, x: f32, z: f32) -> f32 {
    let w = p.gw as usize;
    let x = (x * 0.1).clamp(0., (w - 1) as f32);
    let z = (z * 0.1).clamp(0., (w - 1) as f32);
    let i = (x as usize).min(w - 2);
    let j = (z as usize).min(w - 2);
    let k = j * w + i;
    let row = |k: usize| {
        let a = p.ground[k] as f32;
        a + (p.ground[k + 1] as f32 - a) * (x - i as f32)
    };
    let a = row(k);
    a + (row(k + w) - a) * (z - j as f32)
}

// A symmetric filter reproduces a plane even on steep streets. Shorten
// the baseline near a tile boundary, never repeat an endpoint on a hill.
fn tangent(p: &Pack, x: f32, z: f32, u: f32, v: f32, side: f32) -> f32 {
    let room = |a: f32, t: f32| a.min(side - a).max(0.) / t.abs().max(0.001);
    let step = (room(x, u).min(room(z, v)) * 0.5).min(10.);
    let at = |s: f32| raw(p, x + s * step * u, z + s * step * v);
    let h = at(0.);
    let smooth = (at(-2.) + 2. * at(-1.) + 3. * h + 2. * at(1.) + at(2.)) / 9.;
    h + (smooth - h).clamp(-0.55, 0.55)
}

pub(super) fn gutter(p: &Pack, x: f32, z: f32, u: f32, v: f32, side: f32) -> f32 {
    let profile = |x, z| tangent(p, x, z, u, v, side);
    let h = profile(x, z);
    // A metre grid can include a hillside or the root ball of a tree
    // even in the gutter. Check the carriageway along the *normal* to
    // the street. A steep longitudinal grade has no effect on the test.
    let (ax, az) = (x + 10. * v, z - 10. * u);
    if !(0.0..=side).contains(&ax) || !(0.0..=side).contains(&az) {
        return h;
    }
    let delta = (raw(p, ax, az) - 0.12 - h).abs();
    if delta <= 1.25 {
        return h;
    }
    let first = profile(ax, az) - 0.12;
    let mut inner = first;
    let (bx, bz) = (ax + 10. * v, az - 10. * u);
    if (0.0..=side).contains(&bx) && (0.0..=side).contains(&bz) {
        let other = profile(bx, bz) - 0.24;
        if (inner - h) * (other - inner) > 0. {
            inner += (other - inner) * (((other - inner).abs() - 0.65) / 0.7).clamp(0., 1.);
        }
    }
    if delta > 2. {
        for d in [30., 40.] {
            let (ix, iz) = (x + d * v, z - d * u);
            if !(0.0..=side).contains(&ix) || !(0.0..=side).contains(&iz) {
                break;
            }
            let other = profile(ix, iz) - d * 0.012;
            if (inner - h) * (other - inner) <= 0. {
                break;
            }
            inner += (other - inner) * (((other - inner).abs() - 0.55) / 0.8).clamp(0., 1.);
        }
    }
    // Only drive the estimate deeper into the carriageway on
    // evidence that the near sample is on the bank. A nearly
    // level gutter followed by a drop is the far side of a lane.
    let t = ((delta - 2.0) / 2.5).clamp(0., 1.);
    let fitted = first + t * t * (3. - 2. * t) * (inner - first);
    h + (fitted - h) * ((delta - 1.25) / 0.9).min(1.)
}

// Both tiles have the same metre samples along their shared edge and a
// land-cover collar, but neither owns DEM samples across that edge. Fit
// along that row only, removing the crown before estimating street grade.
// Never sample a neighbouring tile that may not yet have arrived.
fn boundary_gutter(p: &Pack, x: f32, z: f32, u: f32, v: f32, d: f32, side: f32) -> Option<f32> {
    let (gx, gz) = (x + (d + 4.) * v, z - (d + 4.) * u);
    let edge_x = x == 0. || x == side || !(0.0..=side).contains(&gx);
    let edge_z = z == 0. || z == side || !(0.0..=side).contains(&gz);
    if !edge_x && !edge_z {
        return Some(gutter(p, gx, gz, u, v, side));
    }
    if edge_x && edge_z {
        return None;
    }
    let (sx, sz) = if edge_x {
        (if x < side * 0.5 { 0. } else { side }, z)
    } else {
        (x, if z < side * 0.5 { 0. } else { side })
    };
    let across = if edge_x { u } else { -v };
    if across.abs() < 0.42 {
        return None;
    }
    let t = (d + 4. - v * (sx - x) + u * (sz - z)) / across;
    let at = (if edge_x { sz } else { sx }) - t;
    let run = 32. * across.signum();
    if !(0.0..=side).contains(&at) || !(0.0..=side).contains(&(at - run)) {
        return None;
    }
    let sample = |a| if edge_x { raw(p, sx, a) } else { raw(p, a, sz) };
    let h = sample(at);
    let along = if edge_x { v } else { u };
    let dh = h - sample(at - run) + 0.012 * (run * across).abs();
    let grade = (dh * along * run / ((along * run).powi(2) + 16.)).clamp(-0.35, 0.35);
    let station = t * along + u * (x - sx) + v * (z - sz);
    Some(h + grade * station)
}

pub(super) fn fit(p: &mut Pack, k: &Kerbs) {
    let w = p.gw as usize;
    let side = (p.gw - 1) * 10;
    let ids = k.nearby_ids(p.gx0 - 96, p.gz0 - 96, p.gx0 + side + 96, p.gz0 + side + 96);
    if ids.is_empty() || w < 3 {
        return;
    }
    let mut totals = vec![(0.0f32, 0.0f32); p.ground.len()];
    p.walk_grade.resize(p.ground.len(), 0);
    for id in ids {
        let (pi, si) = ((id >> 15) as usize, (id & 0x7fff) as usize);
        let Some(e) = k.eval_of(pi, si) else { continue };
        // The public walk can meet a private paved setback. Continue
        // the fit two filter knots behind its last supported cell.
        let reach = 94.;
        let (u, v) = (e.nz, -e.nx);
        let (ax, az) = (e.ax - p.gx0 as f32 - 0.5, e.az - p.gz0 as f32 - 0.5);
        let (bx, bz) = (ax + e.dx, az + e.dz);
        let len = e.len2.sqrt();
        let measured = k
            .widths
            .get(k.polys[pi].0 as usize + si)
            .is_some_and(|w| *w >= 16);
        // The two adjacent packs agree exactly on the shared row. No DEM
        // outside the tile, including whatever happens to have streamed in.
        let lo = |a: f32, b: f32| (((a.min(b) - reach) * 0.1) as i32).max(0);
        let hi = |a: f32, b: f32| (((a.max(b) + reach) * 0.1) as i32).min(p.gw - 1);
        let mut i0 = lo(ax, bx);
        let mut i1 = hi(ax, bx);
        for j in lo(az, bz)..=hi(az, bz) {
            let z = (j * 10) as f32;
            // Clip long diagonals to the strip, not the area of the block.
            if v.abs() > 0.1 {
                let mid = ax + (z - az) * u / v;
                let radius = reach / v.abs();
                i0 = lo(ax, bx).max(((mid - radius) * 0.1).floor() as i32);
                i1 = hi(ax, bx).min(((mid + radius) * 0.1).ceil() as i32);
            }
            for i in i0..=i1 {
                let x = (i * 10) as f32;
                let d = (z - az) * u - (x - ax) * v;
                if d < -29. || d > reach {
                    continue;
                }
                let s = (x - ax) * u + (z - az) * v;
                let over = (-s).max(s - len).max(0.);
                if over >= 16. {
                    continue;
                }
                let dist = d * d + over * over;
                let at = j as usize * w + i as usize;
                let y = p.ground[at] as f32;
                if y <= BED as f32 {
                    continue;
                }
                let class = |off: f32| {
                    let px = p.gx0 + (x + 0.5 - v * (off - d)).floor() as i32;
                    let pz = p.gz0 + (z + 0.5 + u * (off - d)).floor() as i32;
                    p.cell(px, pz).map_or(255, |q| {
                        if off < 0. && p.is_restored_sidewalk(q) {
                            ROAD
                        } else {
                            p.class[q]
                        }
                    })
                };
                let here = class(d);
                let verge = || {
                    let a = (x + 0.5 - v * (6. - d)).floor() as i32 + p.gx0;
                    let b = (z + 0.5 + u * (6. - d)).floor() as i32 + p.gz0;
                    p.bench(a, b)
                        .is_some_and(|(_, back)| back == super::walk_banks::Back::Verge)
                };
                // A planting cut-out in the course still needs a supporting
                // plane behind its rim. Never count a crown without a
                // continuous approach from the verified street edge.
                let support =
                    |c: u8| c & (7 | STEPS) == PAVEMENT || c & (7 | CANOPY) == GRASS_HERE | CANOPY;
                if !matches!(here & 7, ROAD | PAVEMENT | YARD | GRASS_HERE)
                    || (here & 7 == PAVEMENT && here & STEPS != 0)
                    // A filtered quadratic spline sees two metre knots
                    // beyond the last shoe. Continue the plane one knot
                    // into the setback and feather it over the second.
                    || (d > 16. && !support(here) && !support(class(d - 10.))
                        && (d <= 22. || !support(class(d - 20.))))
                    || d > 9. && here & 7 == ROAD
                    || class(-7.) & 7 != ROAD
                    || (![6., 12., 4., 15.].into_iter().any(|a| class(a) & (7 | STEPS) == PAVEMENT) && !verge())
                {
                    continue;
                }
                let by = p.return_offset(p.gx0 as f32 + x + 0.5, p.gz0 as f32 + z + 0.5, d);
                let d = d + by;
                let shared = if x.min(z).min((side as f32 - x).min(side as f32 - z)) <= d.abs() + 5.
                {
                    k.seams.gutter(k.polys[pi].0 as usize + si, s, len)
                } else {
                    None
                };
                let Some(mut base) =
                    shared.or_else(|| boundary_gutter(p, x, z, u, v, d, side as f32))
                else {
                    continue;
                };
                // A narrow lane on a slope can have the opposite bank
                // less than a metre behind the gutter. Extrapolating
                // beyond the asphalt follows a different elevation.
                let broad =
                    || class(-15.) & (7 | STEPS) == ROAD && class(-24.) & (7 | STEPS) == ROAD;
                let (gx, gz) = (x + (d + 4.) * v, z - (d + 4.) * u);
                if shared.is_none()
                    && (gx.min(gz) >= 0.)
                    && gx.max(gz) <= side as f32
                    && (raw(p, gx, gz) - base).abs() > 1.25
                    && !broad()
                {
                    let h = tangent(p, gx, gz, u, v, side as f32);
                    base = h + (base - h).clamp(-2., 2.);
                }
                let fall = if d >= 0. { FALL * d } else { -0.012 * d };
                // A bank or foundation beyond the pavement must not
                // pull the street spline up. Continue the plane across
                // the filter support while the adjoining, streetward
                // sample is still on this grade. The terrain outside
                // the walk reads the uncut bank in ground_height.
                let delta = base + fall - y;
                let cut =
                    d < -7. && (raw(p, x + (d + 4.) * v, z - (d + 4.) * u) - base).abs() > 1.5;
                if d < -17. && !cut {
                    continue;
                }
                if delta.abs() > 3. {
                    let inward = (d - 6.).min(28.);
                    // Don't give one bank the elevation of a different
                    // street across a planted strip or retaining wall.
                    if d > 12. {
                        let px = p.gx0 as f32 + x + 0.5;
                        let pz = p.gz0 as f32 + z + 0.5;
                        if let Some(h) = k.signed_distance_within(px, pz, d - 0.5)
                            && (h.signed <= 0.
                                || (px - h.cx) * e.nx + (pz - h.cz) * e.nz < -0.4 * h.signed)
                        {
                            continue;
                        }
                    }
                    let anchored = (d <= 40. || support(class(d - 15.)) && support(class(d - 30.)))
                        && (len > 60. && over < 6. || measured && len > 20.)
                        && (broad() || d <= 18. && d > -10. && delta.abs() < 12.);
                    if delta.abs() > 64.
                        || !anchored
                            && (d < 10.
                                || here & 7 == ROAD
                                || !support(class(d - inward - by))
                                    && !support(class(d - inward - by + 4.))
                                || (shared.is_none()
                                    && (raw(p, x + inward * v, z - inward * u) - base).abs() > 3.5))
                    {
                        continue;
                    }
                }
                let blend = if cut {
                    ((d + 29.) / 12.).clamp(0., 1.)
                } else {
                    ((d + 17.) / 10.).clamp(0., 1.)
                } * ((reach - d) / 8.).clamp(0., 1.);
                // A vertex connects two grades. Integrate the neighbouring
                // approaches over a short length of kerb. Weight by span,
                // so splitting a line into survey fragments adds no votes.
                let share = |s: f32| {
                    let t = (s / 32. + 0.5).clamp(0., 1.);
                    t * t * (3. - 2. * t)
                };
                let influence = (share(s) - share(s - len)) / (1. + dist / 220.).powi(2);
                totals[at].0 += influence * blend * delta;
                totals[at].1 += influence;
                // Stored block bounds are conservative, including after
                // a tile replaces or withdraws its survey.
                if p.bw > 0 && delta.abs() > 1. {
                    let block = |v: i32| (v >> BLOCK).clamp(0, p.bw - 1);
                    for z in block(j * 10 - 10)..=block(j * 10 + 10) {
                        for x in block(i * 10 - 10)..=block(i * 10 + 10) {
                            let k = (z * p.bw + x) as usize;
                            p.lows[k] = p.lows[k].min((base + fall).floor() as i16);
                            p.highs[k] = p.highs[k].max((base + fall).ceil() as i16);
                        }
                    }
                }
            }
        }
    }

    for (out, (sum, weight)) in p.walk_grade.iter_mut().zip(totals) {
        if weight > 0. {
            *out = (SCALE * sum / weight).round() as i16;
        }
    }
}
