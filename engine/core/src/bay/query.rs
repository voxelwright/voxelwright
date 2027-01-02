//! Generic spatial queries, column evaluation, navigation span extraction, and pack sampling (#1499).

use super::*;
use crate::subsurface::strata_kind;

/// The roof and any exposed wall rising from a terrace, shared by point queries and sector generation.
#[derive(Clone, Copy)]
pub(super) struct RoofColumn {
    pub(super) roof: i32,
    pub(super) wall_top: i32,
    pub(super) pitched: bool,
    pub(super) tint: u8,
    pub(super) step_below: i32,
    pub(super) step_far: f32,
}

fn slope_reaches_wall(b: &Building, p: &Probe, size: i32, pitched: bool, rise: i32) -> bool {
    let house = b.home && (b.high[0] - b.low[0]).max(b.high[1] - b.low[1]) <= 400;
    let limit = if pitched { 48 } else if house { 20 } else { 4 };
    (p.far >= 3.0 * size as f32 || (house && p.looks & 2 == 0)) && rise <= limit
}

impl Pack {
    #[inline]
    fn roof_column(&self, bi: usize, probe: &Probe, x: i32, z: i32, size: i32, g: i32, tint: u8) -> RoofColumn {
        if let Some(ev) = self.eval_fitted_roof(bi, x, z, probe.far, size) {
            return RoofColumn {
                roof: ev.roof.max(g + 22), wall_top: ev.wall_top, pitched: ev.pitched,
                tint: ev.tint, step_below: i32::MAX, step_far: 1e9,
            };
        }
        let b = &self.buildings[bi];
        let (roof, wall_top, pitched) = self.edge_roof(b, probe, x, z, self.roof_raster(b, x, z));
        let roof = roof.max(g + 22);
        let mut result = RoofColumn { roof, wall_top, pitched, tint, step_below: i32::MAX, step_far: 1e9 };
        // Only expose windows on a rise over 2.4 m with the same plateau 1.5 m behind it.
        // A single high lidar return or a shallow roof lip cannot hold an upper storey.
        if probe.far >= 3.0 * size as f32 && size <= 4 && probe.looks & 2 != 0 && !(probe.far < 15.0 && wall_top >= roof - 14) {
            let (cx, cz) = (x as f32 + 0.5, z as f32 + 0.5);
            let (ox, oz) = ((probe.on[0] - cx) / probe.far, (probe.on[1] - cz) / probe.far);
            let sample = |d: f32| self.top((cx + ox * d).floor() as i32, (cz + oz * d).floor() as i32);
            for (offset, far) in [(1.4, if size == 1 { 0.5 } else { 1.5 }), (2.6, 1.6), (3.8, 2.5)] {
                if let Some(low) = sample(offset * size as f32).filter(|&h| roof > h + 24) {
                    if sample(-15.0).is_some_and(|back| (back - roof).abs() <= 10) {
                        result.step_below = low;
                        result.step_far = far;
                    }
                    break;
                }
            }
        }
        result
    }

    /// The analytical wall top used by the two rubble samplers.
    fn wall_height(&self, bi: usize, probe: &Probe, x: i32, z: i32, g: i32) -> i32 {
        let b = &self.buildings[bi];
        let roof = if let Some(ev) = self.eval_fitted_roof(bi, x, z, probe.far, 1) {
            ev.roof
        } else {
            let mut r = self.roof_raster(b, x, z);
            if probe.looks & 128 != 0 && probe.far < 15.0 {
                let eave = (probe.looks >> 8) as i16 as i32;
                r = r.max(eave + 3);
            }
            r
        };
        roof.max(g + 22)
    }

    /// Evaluates a building's fitted parametric roof at 10 cm cell `(x, z)` when fitted (#1108).
    #[inline]
    pub(super) fn eval_fitted_roof(&self, bi: usize, x: i32, z: i32, probe_far: f32, size: i32) -> Option<RoofEval> {
        self.roofs.get(bi)?.eval(x, z, probe_far, size, &self.roof_boxes)
    }

    /// Computes `(roof, wall_top, pitched)` near a building's perimeter edge.
    /// Smoothly blends an eave into a flat or pitched roof over `far = 5..15`, but never smears a sheer
    /// `> 2.0 m` vertical setback or awning step into an 80-degree diagonal staircase ramp.
    #[inline]
    pub(super) fn edge_roof(&self, b: &Building, probe: &Probe, x: i32, z: i32, raster: i32) -> (i32, i32, bool) {
        let blend_eave = |eave: i32, cornice: bool| -> (i32, i32, bool) {
            let diff = raster - eave;
            if diff > 20 {
                // Sheer vertical setback (> 2.0 m higher behind a lower podium/bay): keep a crisp vertical step.
                return (if probe.far < 5.0 { eave } else { raster }, eave, false);
            }
            if diff < -15 {
                // Shallow perimeter awning/dropout sliver behind a full-height eave: hold the eave across the 1.0 m
                // lip so it never carves a trench, and snap cleanly if a genuine lower terrace continues past 1.0 m.
                return (if probe.far < 10.0 { eave } else { raster }, eave, false);
            }
            let blend = ((probe.far - 5.0) / 10.0).clamp(0.0, 1.0);
            let blended = (eave as f32 + diff as f32 * blend).round() as i32;
            let pitched = diff > 6;
            let r = if cornice && !pitched { blended.min(eave + 3) } else { blended };
            (r, eave, pitched)
        };
        if probe.looks & 128 != 0 && probe.far < 15.0 {
            let eave = (probe.looks >> 8) as i16 as i32;
            blend_eave(eave, probe.looks >> 24 & 2 != 0)
        } else if (probe.looks & 2 != 0 || probe.looks >> 24 & 2 != 0) && probe.far < 15.0 {
            let (far, cx, cz) = (probe.far.max(0.01), x as f32 + 0.5, z as f32 + 0.5);
            match self.eave_near(probe.on, [(cx - probe.on[0]) / far, (cz - probe.on[1]) / far]) {
                Some(eave) => blend_eave(eave, probe.looks >> 24 & 2 != 0),
                None => (raster, b.eave_med, false),
            }
        } else {
            let eave = if probe.looks & 128 != 0 { (probe.looks >> 8) as i16 as i32 } else { b.eave_med };
            (raster, eave, false)
        }
    }

    /// Roof height at an interior building cell. When a 10 cm cell near an angled or 45-degree wall falls inside a
    /// `tstep` (50 cm) grid cell whose center lies outside the building polygon (sampling street ground or a neighboring
    /// building's roof instead of this building's repaired roof), or hits a collapsed `< g + 22` / `NONE` sample,
    /// fall back to the nearest valid adjacent interior sample before `b.eave_med` (#868).
    #[inline]
    pub(super) fn roof_raster(&self, b: &Building, x: i32, z: i32) -> i32 {
        let min_h = b.base.max(self.ground(x, z)) + 22;
        if self.tstep > 0 {
            let s = self.tstep;
            let ci = (x - self.tx0).div_euclid(s);
            let cj = (z - self.tz0).div_euclid(s);
            let cx = self.tx0 + ci * s + s / 2;
            let cz = self.tz0 + cj * s + s / 2;
            if self.point_inside(b, cx, cz) {
                if let Some(v) = self.top(x, z) {
                    if v >= min_h {
                        return v;
                    }
                }
            }
            // Prefer cardinal inside neighbors, then diagonal inside neighbors, choosing the closest valid roof cell
            // to `(x, z)` so 45-degree walls never drop to street level (`g + 22`) or steal a neighbor's roof.
            let mut best = None;
            let mut best_d2 = i32::MAX;
            for (di, dj) in [(-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (1, -1), (-1, 1), (1, 1)] {
                let nx = cx + di * s;
                let nz = cz + dj * s;
                if !self.point_inside(b, nx, nz) {
                    continue;
                }
                if let Some(v) = self.top(nx, nz) {
                    if v >= min_h {
                        let d2 = (nx - x) * (nx - x) + (nz - z) * (nz - z);
                        if d2 < best_d2 {
                            best_d2 = d2;
                            best = Some(v);
                        }
                    }
                }
            }
            if let Some(v) = best {
                return v;
            }
        } else if let Some(v) = self.top(x, z) {
            if v >= min_h {
                return v;
            }
        }
        b.eave_med
    }

    /// Whether the pack knows a column: its samples reach round it.
    pub(super) fn holds(&self, x: i32, z: i32) -> bool {
        let wide = (self.gw - 1) * self.gstep;
        x >= self.gx0 && z >= self.gz0 && x < self.gx0 + wide && z < self.gz0 + wide
    }

    // The collar is shared with neighbouring tiles. Clamp each axis
    // before flattening, as when building the index. A negative column
    // otherwise wraps to the previous row while fitting a shared curb.
    #[inline]
    pub(super) fn patch_at(&self, x: i32, z: i32) -> usize {
        let i = ((x - self.gx0) >> PATCH).clamp(0, self.pw - 1);
        let j = ((z - self.gz0) >> PATCH).clamp(0, self.pw - 1);
        (j * self.pw + i) as usize
    }

    /// The ground's top cell at a column: between the four samples round it.
    pub(super) fn ground(&self, x: i32, z: i32) -> i32 {
        (self.ground_height(x, z) + 0.5).floor() as i32
    }

    pub(super) fn ground_height(&self, x: i32, z: i32) -> f32 {
        let (fx, fz) = ((x - self.gx0) as f32 / self.gstep as f32, (z - self.gz0) as f32 / self.gstep as f32);
        let (i, j) = ((fx as i32).clamp(0, self.gw - 2), (fz as i32).clamp(0, self.gw - 2));
        let (u, v) = ((fx - i as f32).clamp(0.0, 1.0), (fz - j as f32).clamp(0.0, 1.0));
        let centre = (j * self.gw + i) as usize;
        let jump = |k: usize| self.walk_grade[k].unsigned_abs() > 96;
        let w = self.gw as usize;
        let rim = self.bench(x, z);
        let bank = rim.is_none() && !self.walk_grade.is_empty()
            && (jump(centre) || jump(centre+1) || jump(centre+w) || jump(centre+w+1))
            && !self.cell(x,z).is_some_and(|k| match self.class[k] & (7 | STEPS) {
                PAVEMENT | ROAD => true,
                GRASS_HERE | YARD => self.surface_inner(x, z, None).0 & 7 == PAVEMENT,
                _ => false,
            }) && !on_lot_paving(x,z);
        let side = self.upper_side(x, z);
        let upper = side > 0;
        let s = |i: i32, j: i32| {
            let k = (j * self.gw + i) as usize;
            if bank { self.ground[k] as f32 } else { self.course_sample(k,upper) }
        };
        let (a, b, c, d) = (s(i, j), s(i + 1, j), s(i, j + 1), s(i + 1, j + 1));
        // Water is level: beside the shore the bed does not climb the bank a sample early.
        if a.min(b).min(c).min(d) <= BED as f32 {
            return s(i + (u > 0.5) as i32, j + (v > 0.5) as i32);
        }
        let fitted = a + (b - a) * u + (c + (d - c) * u - (a + (b - a) * u)) * v;
        if upper && self.coping(x, z, side) {
            return fitted + 1.;
        }
        // Tie the soil to the top of the slab over the first metre.
        // The interpolant itself is at gutter height, one cell lower.
        if let Some((distance, back)) = rim && distance > 0. {
            if back == walk_banks::Back::Planting {
                return fitted + 0.75;
            }
            let h = |k: usize| f32::from(self.ground[k]);
            let row = |k| h(k) + (h(k+1)-h(k))*u;
            let raw = row(centre) + (row(centre+w)-row(centre))*v;
            let offset = raw - fitted - 1.;
            if matches!(back, walk_banks::Back::Cut | walk_banks::Back::Retained) {
                // Hold a 30 cm cap at the low retaining edge, then
                // return to the original slope over the next 90 cm.
                let lip = if back == walk_banks::Back::Retained { 5. } else { offset.clamp(0., 4.) };
                return fitted + 1. + lip + ((distance - 3.) / 9.).clamp(0., 1.) * (offset - lip);
            }
            let t = (distance * 0.1).min(1.);
            return fitted + 1. + t * offset;
        }
        fitted
    }

    /// Local squared terrain slope `(dz/dx)^2 + (dz/dy)^2` from the 1 m bare-earth DEM grid, used to prevent
    /// steep highway cut-slopes & bridge abutment cliffs (>45% grade) from rendering as melted asphalt or bright white yard concrete.
    #[inline]
    pub(super) fn ground_slope_sq(&self, x: i32, z: i32) -> f32 {
        if self.gstep <= 0 || self.gstep > 20 || self.gw < 3 {
            return 0.0;
        }
        let i = ((x - self.gx0) / self.gstep).clamp(1, self.gw - 2);
        let j = ((z - self.gz0) / self.gstep).clamp(1, self.gw - 2);
        let w = self.gw as usize;
        let idx = j as usize * w + i as usize;
        let l = self.ground[idx - 1] as f32;
        let r = self.ground[idx + 1] as f32;
        let u = self.ground[idx - w] as f32;
        let d = self.ground[idx + w] as f32;
        if l <= BED as f32 || r <= BED as f32 || u <= BED as f32 || d <= BED as f32 {
            return 0.0;
        }
        let span = (2 * self.gstep) as f32;
        let gx = (r - l) / span;
        let gz = (d - u) / span;
        gx * gx + gz * gz
    }

    /// The sample of what stands that a column is in.
    pub(super) fn cell(&self, x: i32, z: i32) -> Option<usize> {
        if self.tstep == 0 {
            return None;
        }
        let (i, j) = ((x - self.tx0).div_euclid(self.tstep), (z - self.tz0).div_euclid(self.tstep));
        (i >= 0 && j >= 0 && i < self.tw && j < self.tw).then(|| (j * self.tw + i) as usize)
    }

    /// The top, tint and wall of what the survey alone knows to stand at a column, where that is over the ground.
    pub(super) fn mass(&self, x: i32, z: i32, g: i32, tint: u8) -> Option<(i32, u8, Kind)> {
        let here = self.cell(x, z)?;
        let roof = self.top(x, z)?;
        (roof > g).then(|| (roof, tint, match self.walls.get(here) {
            Some(&w) if w != 0 => w as Kind,
            _ => kind(PLASTER, OWN),
        }))
    }

    /// How high what stands at a column is. Between samples that are of one surface (within a metre of each other)
    /// it slopes, so a pitched roof is a slope and not steps half a metre wide; across an edge it is the nearest.
    pub(super) fn top(&self, x: i32, z: i32) -> Option<i32> {
        let here = self.cell(x, z)?;
        let half = self.tstep as f32 / 2.0;
        let (fx, fz) = (((x - self.tx0) as f32 + 0.5 - half) / self.tstep as f32, ((z - self.tz0) as f32 + 0.5 - half) / self.tstep as f32);
        let (i, j) = (fx.floor() as i32, fz.floor() as i32);
        if i >= 0 && j >= 0 && i < self.tw - 1 && j < self.tw - 1 {
            let s = |i: i32, j: i32| self.top[(j * self.tw + i) as usize];
            let four = [s(i, j), s(i + 1, j), s(i, j + 1), s(i + 1, j + 1)];
            let (lo, hi) = (*four.iter().min().unwrap(), *four.iter().max().unwrap());
            if lo != NONE && hi - lo <= 10 {
                let (u, v) = (fx - i as f32, fz - j as f32);
                let f = four.map(|v| v as f32);
                return Some((f[0] + (f[1] - f[0]) * u + (f[2] + (f[3] - f[2]) * u - (f[0] + (f[1] - f[0]) * u)) * v + 0.5).floor() as i32);
            }
        }
        (self.top[here] != NONE).then(|| self.top[here] as i32)
    }

    pub(super) fn supports_bush(&self, x: i32, z: i32, class: u8, tall: i32) -> bool {
        if class & (CANOPY | BUILT) != CANOPY || class & 7 == ROAD || self.steps(x, z, class) || !(5..28).contains(&tall) {
            return false;
        }
        let patch = self.patch_at(x, z);
        !self.near.get(patch).iter().any(|&i| self.point_inside(&self.buildings[i as usize], x, z))
    }

    /// Lidar classification can change between sample centres as the top and ground slope past each other.
    /// Cap the last few columns against those edges at 10 cm resolution, including where pavement becomes a tread.
    pub(super) fn bush_edge(&self, x: i32, z: i32, size: i32, g: i32, mut top: i32) -> i32 {
        const RISE: i32 = 3; // cells of foliage a column can rise over its neighbour
        let reach = (top - g - 1) / RISE;
        for d in 1..=reach {
            let rise = RISE * d;
            if g + rise >= top {
                break;
            }
            for dz in -d..=d {
                let side = d - dz.abs();
                let mut check = |dx: i32| {
                    let (nx, nz) = (x + dx, z + dz);
                    let Some(k) = self.cell(nx, nz) else { return };
                    let ground = self.ground_cells(nx, nz, self.ground_height(nx, nz));
                    let class = self.class[k];
                    let ceiling = if class & (CANOPY | BUILT) == CANOPY {
                        let class = if matches!(class & 7, ROAD | PAVEMENT) {
                            let sdf = if size <= 2 {
                                STATE.with(|st| state_with_ref(&st.kerbs, |kerbs| kerbs.signed_distance(nx as f32 + 0.5, nz as f32 + 0.5)))
                            } else {
                                None
                            };
                            self.surface_with_kerbs(nx, nz, sdf).0
                        } else {
                            class
                        };
                        let height = |t| self.foliage_top(nx, nz, ground, t, class & 7 == PAVEMENT);
                        self.top(nx, nz).map(height).filter(|&t| self.supports_bush(nx, nz, class, t - ground))
                            .map_or(ground, |t| t.min(height(self.top[k] as i32)).max(ground))
                    } else {
                        ground
                    };
                    top = top.min(ceiling.max(g) + rise);
                };
                check(-side);
                if side != 0 {
                    check(side);
                }
            }
        }
        top.max(g)
    }

    /// The top of a bush or hedge (trunkless canopy under 2.8 m, `t` its lidar top) at a column `size` cells wide, or
    /// `g` where nothing grows (#425). A bed is a mound: it falls off over its last 0.6 to 1 m to a low skirt on the ground,
    /// with no sheer side, by the distance to the nearest sample that is not bed (a soft minimum, so a convex corner is
    /// lower than a side); a corner or a sample-wide fin, where little of the metre round it is bed, is rounded away;
    /// the heights of the beds round it are blended, so two beds meet without a step; and at the finest sizes it is
    /// broken into plants a metre and a half across that are broader than they are tall. Never above `t`.
    pub(super) fn bush_top(&self, x: i32, z: i32, g: i32, t: i32, size: i32) -> i32 {
        let here = self.cell(x, z).map_or(t, |k| {
            t.min(self.foliage_top(x, z, g, self.top[k] as i32, self.class[k] & 7 == PAVEMENT))
        }) - g;
        if here <= 0 {
            return g;
        }
        let s = self.tstep;
        if size >= 8 || s > 5 {
            // From 0.8 m a cell is as wide as the falloff, and a coarse pack (picked while the fine one loads) has samples
            // as wide as the blur below: a bed is a mass at the height its middle has.
            return g + ((here as f32 * 0.8).round() as i32).max(1);
        }
        // Samples are of what stands; a bed sample is one the callers grow a bush on: canopy 4 < tall < 28 that is not
        // road, steps, built or in a building. Anything else, a tree's crown included, is air at the ground there, so
        // it is an edge the bed falls off to.
        let bed = |si: i32, sj: i32| -> Option<i32> {
            if si < 0 || sj < 0 || si >= self.tw || sj >= self.tw {
                return Some(here); // off the pack the bed goes on as it is here
            }
            let k = (sj * self.tw + si) as usize;
            let (top, cls) = (self.top[k], self.class[k]);
            if top == NONE || cls & (CANOPY | BUILT) != CANOPY {
                return None;
            }
            let (cx, cz) = (self.tx0 + si * s + s / 2, self.tz0 + sj * s + s / 2);
            let ground = self.ground(cx, cz);
            let tall = self.foliage_top(cx, cz, ground, i32::from(top), cls & 7 == PAVEMENT) - ground;
            self.supports_bush(cx, cz, cls, tall).then_some(tall)
        };
        const RAMP: f32 = 2.5; // cells a column a plant may stand over a lower one beside it
        const BLUR: f32 = 7.0; // cells round a column over which the bed's share and height are taken
        let (px, pz) = (x as f32 + 0.5, z as f32 + 0.5);
        let reach = (BLUR / s as f32).ceil() as i32 + 1;
        let (ci, cj) = (((px - self.tx0 as f32) / s as f32).floor() as i32, ((pz - self.tz0 as f32) / s as f32).floor() as i32);
        let (mut near4, mut all, mut share, mut sum, mut cap) = (0.0f32, 0.0f32, 0.0f32, 0.0f32, f32::MAX);
        for sj in cj - reach..=cj + reach {
            for si in ci - reach..=ci + reach {
                let (x0, z0) = ((self.tx0 + si * s) as f32, (self.tz0 + sj * s) as f32);
                let (mx, mz) = (x0 + s as f32 * 0.5 - px, z0 + s as f32 * 0.5 - pz);
                let r2 = (mx * mx + mz * mz) / (BLUR * BLUR);
                let w = if r2 < 1.0 { (1.0 - r2) * (1.0 - r2) } else { 0.0 };
                // Distance to the sample's square.
                let dx = (x0 - px).max(px - x0 - s as f32).max(0.0);
                let dz = (z0 - pz).max(pz - z0 - s as f32).max(0.0);
                let d2 = dx * dx + dz * dz;
                all += w;
                match bed(si, sj) {
                    Some(tall) => {
                        share += w;
                        sum += w * tall as f32;
                        // A low plant is a dip its neighbours lean down to, not a pit with a step on the grid.
                        cap = cap.min(tall as f32 + RAMP * d2.sqrt());
                    }
                    None => {
                        let d2 = d2.max(0.25);
                        near4 += 1.0 / (d2 * d2);
                    }
                }
            }
        }
        if share <= 0.0 {
            return g;
        }
        let height = (sum / share).min(cap).min(here as f32);
        // Cells over which a side falls off to the ground: 0.6 m, to a metre for a bed 2.5 m tall.
        let fall = (height * 0.4).clamp(6.0, 10.0);
        let occ = share / all.max(1e-6);
        // How far in from the bed's edge (a soft minimum over the samples round it that are not bed).
        let inward = if near4 > 0.0 { 1.0 / near4.sqrt().sqrt() } else { fall };
        let u = (inward / fall).min(1.0);
        // Rising one and a half times as fast at the foot as on average, and level at the top.
        let side = u * (1.5 - 0.5 * u);
        // A corner has under half of the 0.7 m round it in bed: it rounds away there, in plan as in height.
        let c = ((occ - 0.12) / 0.33).clamp(0.0, 1.0);
        let round = c * c * (3.0 - 2.0 * c);
        // Plants: a low dome round each of a jittered grid of centres 1.4 m apart, as wide as the spacing and
        // a fifth of the bed's height high; the tallest over a column is its crown, so plants meet in a shallow crease.
        let plants = if size <= 2 {
            const SPACING: i32 = 14;
            let (gx, gz) = (x.div_euclid(SPACING), z.div_euclid(SPACING));
            let mut best = 0.0f32;
            for dz in -1..=1 {
                for dx in -1..=1 {
                    let r = hash(gx + dx, gz + dz, 425);
                    let cx = ((gx + dx) * SPACING) as f32 + (r & 255) as f32 / 256.0 * SPACING as f32;
                    let cz = ((gz + dz) * SPACING) as f32 + (r >> 8 & 255) as f32 / 256.0 * SPACING as f32;
                    let wide = SPACING as f32 * (0.8 + (r >> 16 & 255) as f32 / 255.0 * 0.3);
                    let (ex, ez) = (px - cx, pz - cz);
                    let d2 = (ex * ex + ez * ez) / (wide * wide);
                    if d2 < 1.0 {
                        best = best.max((0.8 + (r >> 24) as f32 / 255.0 * 0.2) * (1.0 - d2));
                    }
                }
            }
            0.8 + 0.2 * best
        } else {
            0.87
        };
        let crown = height * (0.04 + 0.96 * side) * round * plants;
        if crown < 0.75 {
            g
        } else {
            self.bush_edge(x, z, size, g, g + (crown.round() as i32).clamp(1, here))
        }
    }

    /// Whether the bake has a ROAD sample within `reach` samples of sample `here` (a square round it). Road that
    /// `clean_sidewalks` paved in front of a wall still counts: it is there for want of a kerb, and must not refuse one (#2591).
    pub(super) fn road_within(&self, here: usize, reach: i32) -> bool {
        let tw = self.tw as usize;
        let (i, j) = ((here % tw) as i32, (here / tw) as i32);
        (-reach..=reach).any(|dj| {
            let nj = j + dj;
            nj >= 0 && nj < self.tw && (-reach..=reach).any(|di| {
                let ni = i + di;
                if ni < 0 || ni >= self.tw { return false; }
                let k = nj as usize * tw + ni as usize;
                self.class[k] & 7 == ROAD || self.is_restored_sidewalk(k)
            })
        })
    }

    /// The top of a column's ground in whole cells: the nearest, or on a flight of steps the nearest tread of two cells
    /// (20 cm), so a flight reads as steps and each riser meets a wheel as a kerb (`living.rs` takes a step of a cell
    /// and a half at once), where risers of one cell let a car crawl up them as up a ramp (#364).
    pub(super) fn ground_cells(&self, x: i32, z: i32, ground_height: f32) -> i32 {
        if self.cell(x, z).is_some_and(|k| self.tread(k)) {
            (ground_height / 2.0 + 0.5).floor() as i32 * 2
        } else {
            (ground_height + 0.5).floor() as i32
        }
    }

    /// Whether a column settled as pavement (`class`) is on a flight of steps: its own sample must be a pavement's
    /// marked STEPS, since a rail's road sample a kerb turns to pavement keeps the same bit.
    pub(super) fn steps(&self, x: i32, z: i32, class: u8) -> bool {
        class & 7 == PAVEMENT && self.cell(x, z).is_some_and(|k| self.tread(k))
    }

    /// Keep a stair tread on its horizontal wearing surface even where
    /// part of the flight coincides with the fitted street underneath.
    fn paving_kind(&self, x: i32, z: i32, class: u8) -> Kind {
        if class & STEPS != 0 && self.steps(x, z, class) {
            kind(CONCRETE, grey(6))
        } else {
            road::PAVING
        }
    }

    /// Whether sample `k` is a tread: a pavement's marked STEPS, among steps, with no road within a metre, so the foot of
    /// every flight is a ramped pavement with its kerb, and a kerb that settles road beside it never meets a tread.
    pub(super) fn tread(&self, k: usize) -> bool {
        let step = |k: usize| self.class[k] & (7 | STEPS) == PAVEMENT | STEPS;
        let tw = self.tw as usize;
        let (i, j) = (k % tw, k / tw);
        // And steps all round it: a lone sample at a flight's edge is paving, not a slab standing out of it.
        step(k) && i > 0 && j > 0 && i + 1 < tw && j + 1 < tw
            && [k - tw - 1, k - tw, k - tw + 1, k - 1, k + 1, k + tw - 1, k + tw, k + tw + 1].into_iter().all(step)
            && !self.road_within(k, 2)
    }

    /// What the ground is at a column, and the colour of its top. Road against pavement is settled between samples,
    /// so a kerb runs straight and not in steps of half a metre.
    pub(super) fn surface(&self, x: i32, z: i32) -> (u8, u8) {
        let (c, t, _) = self.surface_inner(x, z, None);
        (c, t)
    }

    #[inline]
    pub(super) fn is_restored_sidewalk(&self, k: usize) -> bool {
        let word = k >> 6;
        word < self.restored_sidewalk.len() && (self.restored_sidewalk[word] >> (k & 63)) & 1 != 0
    }

    /// Surface classification overridden by surveyed vector kerbs (`sdf < 0` = ROAD, `sdf >= 0` = PAVEMENT)
    /// whenever the tile sample is ROAD or PAVEMENT, leaving grass, water, yards and buildings untouched (#150).
    pub(super) fn surface_with_kerbs(&self, x: i32, z: i32, kerb_sdf: Option<f32>) -> (u8, u8, Option<f32>) {
        self.surface_inner(x, z, kerb_sdf)
    }

    /// Returns true when a `ROAD` cell lies on the `PAVEMENT` (`signed > 0`) side of a surveyed kerb
    /// with continuous `ROAD` back to that kerb and `PAVEMENT` within `KERB_BLEED_REACH` beyond it (raster bleed).
    pub(super) fn is_raster_bleed(&self, px: f32, pz: f32, hit: KerbHit) -> bool {
        if hit.signed <= 0.0 || hit.signed > KERB_BLEED_REACH {
            return false;
        }
        let (dx, dz) = (px - hit.cx, pz - hit.cz);
        let dist = hit.signed.max(1e-3);
        let (ux, uz) = (dx / dist, dz / dist);
        let mut d = 5.0f32;
        while d < dist - 2.0 {
            let sx = (hit.cx + ux * d).floor() as i32;
            let sz = (hit.cz + uz * d).floor() as i32;
            if !self.cell(sx, sz).is_some_and(|k| self.class[k] & 7 == ROAD) {
                return false;
            }
            d += 5.0;
        }
        let mut out = dist + 5.0;
        while out <= KERB_BLEED_REACH + 5.0 {
            let sx = (hit.cx + ux * out).floor() as i32;
            let sz = (hit.cz + uz * out).floor() as i32;
            if let Some(k) = self.cell(sx, sz) {
                let s = self.class[k] & 7;
                if s == PAVEMENT {
                    return true;
                }
                if s != ROAD {
                    return false;
                }
            } else {
                return false;
            }
            out += 5.0;
        }
        false
    }

    /// Smoothed 3x3 tent-filtered `ROAD` fraction across `{ROAD, PAVEMENT}` boundaries when no surveyed kerb is present.
    /// Returns `None` if the 2x2 cell contains non-street classes or the 4x4 window has no `ROAD <-> PAVEMENT` transition.
    pub(super) fn unkerbed_road_at(&self, px: f32, pz: f32) -> Option<f32> {
        if self.tw < 4 {
            return None;
        }
        let half = self.tstep as f32 / 2.0;
        let fx = (px - self.tx0 as f32 - half) / self.tstep as f32;
        let fz = (pz - self.tz0 as f32 - half) / self.tstep as f32;
        let (i, j) = ((fx.floor() as i32).clamp(0, self.tw - 2), (fz.floor() as i32).clamp(0, self.tw - 2));
        let (u, v) = ((fx - i as f32).clamp(0.0, 1.0), (fz - j as f32).clamp(0.0, 1.0));
        let tw = self.tw as usize;
        let is_street = |c: u8| matches!(c & 7, ROAD | PAVEMENT) && (c & (7 | STEPS) != PAVEMENT | STEPS);
        for dj in 0..=1i32 {
            let row = (j + dj) as usize * tw;
            for di in 0..=1i32 {
                if !is_street(self.class[row + (i + di) as usize]) {
                    return None;
                }
            }
        }
        let (mut any_road, mut any_pave) = (false, false);
        for dj in -1..=2i32 {
            let nj = (j + dj).clamp(0, self.tw - 1) as usize;
            let row = nj * tw;
            for di in -1..=2i32 {
                let ni = (i + di).clamp(0, self.tw - 1) as usize;
                let c = self.class[row + ni];
                if !is_street(c) { continue; }
                if c & 7 == ROAD { any_road = true; } else { any_pave = true; }
            }
        }
        if !any_road || !any_pave {
            return None;
        }
        let smooth_corner = |ci: i32, cj: i32| -> f32 {
            let (mut road_w, mut tot_w) = (0.0f32, 0.0f32);
            for oj in -1..=1i32 {
                let nj = cj + oj;
                if nj < 0 || nj >= self.tw { continue; }
                let wy = if oj == 0 { 2.0 } else { 1.0 };
                let row = nj as usize * tw;
                for oi in -1..=1i32 {
                    let ni = ci + oi;
                    if ni < 0 || ni >= self.tw { continue; }
                    let c = self.class[row + ni as usize];
                    if !is_street(c) { continue; }
                    let w = wy * if oi == 0 { 2.0 } else { 1.0 };
                    tot_w += w;
                    if c & 7 == ROAD { road_w += w; }
                }
            }
            if tot_w > 0.0 { road_w / tot_w } else { 0.0 }
        };
        let s00 = smooth_corner(i, j);
        let s10 = smooth_corner(i + 1, j);
        let s01 = smooth_corner(i, j + 1);
        let s11 = smooth_corner(i + 1, j + 1);
        let r0 = s00 + (s10 - s00) * u;
        let r1 = s01 + (s11 - s01) * u;
        Some(r0 + (r1 - r0) * v)
    }

    // At Hyde and Lombard a surveyed arc runs into the building. Its 1.8 m
    // band cut the walk in two. Keep the raster edge for projections inside
    // a lot or within 1.2 m of a wall on pavement separated from the road
    // by a full raster sample. A surveyed edge beside road still wins.
    #[inline]
    pub(super) fn accepts_kerb(&self, x: i32, z: i32) -> bool {
        let Some(k) = self.cell(x, z) else { return true };
        let class = self.class[k] & 7;
        (class != YARD || self.road_within(k, 1)) && !(class == PAVEMENT && !self.road_within(k, 1)
            && self.outline_idx(x, z, true).is_some_and(|(_, p)| p.inside || p.far < 12.0))
    }

    #[inline]
    pub(super) fn street_edge(&self, hit: KerbHit) -> Option<f32> {
        (hit.signed >= 0.0 || self.accepts_kerb(hit.cx.floor() as i32, hit.cz.floor() as i32))
            .then_some(hit.signed)
    }

    /// Whether a surveyed kerb can move the surface of this sample: road and pavement anywhere, and a lot or a planted
    /// strip where a road runs beside it.
    #[inline]
    pub(super) fn kerb_settles(&self, here: usize) -> bool {
        match self.class[here] & 7 {
            ROAD | PAVEMENT => true,
            YARD | GRASS_HERE => self.road_within(here, LOT_KERB_SAMPLES),
            _ => false,
        }
    }

    /// Where a road meets a lot or a planted strip with no pavement between them: the sample of the strip nearest to
    /// this one. With only road and pavement told apart, the corners of the road's 50 cm samples that stick out past
    /// the surveyed kerb were laid as pavement, a row of loose 30 cm blocks along the lot (#2580).
    fn strip_beside_road(&self, here: usize) -> Option<usize> {
        let tw = self.tw as usize;
        let (i, j) = ((here % tw) as i32, (here / tw) as i32);
        let (mut road, mut strip) = (false, None::<(i32, usize)>);
        for dj in -LOT_KERB_SAMPLES..=LOT_KERB_SAMPLES {
            for di in -LOT_KERB_SAMPLES..=LOT_KERB_SAMPLES {
                let (ni, nj) = (i + di, j + dj);
                if ni < 0 || nj < 0 || ni >= self.tw || nj >= self.tw { continue; }
                let k = nj as usize * tw + ni as usize;
                match self.class[k] & 7 {
                    ROAD if self.is_restored_sidewalk(k) => return None,
                    ROAD => road = true,
                    YARD | GRASS_HERE => {
                        let far = di * di + dj * dj;
                        if strip.is_none_or(|(d, _)| far < d) { strip = Some((far, k)); }
                    }
                    _ => return None,
                }
            }
        }
        strip.filter(|_| road).map(|(_, k)| k)
    }

    /// True when `(x, z)` lies inside a paved surface parking lot polygon (`PKL1`, #3232).
    #[inline]
    pub(super) fn in_parking_lot(&self, x: i32, z: i32) -> bool {
        !self.parking_lots.is_empty() && self.parking_lots.iter().any(|l| l.contains(x, z))
    }

    /// What a yard is laid with. Surface parking lots (`PKL1`) on drivable grades (<= 19%) render as dark
    /// weathered asphalt with crisp aisle-aligned painted stall divider stripes (<= 16%); steep banks keep
    /// hillside turf/rock/retaining walls, and ordinary yards use settled concrete grey. A sample of
    /// the coarsest tiles is 16 m of a town with no walls of its own (#2580).
    pub(super) fn yard_kind(&self, x: i32, z: i32, tint: u8, size: i32) -> Kind {
        if self.tstep < 160 {
            if !self.parking_lots.is_empty()
                && let Some(lot) = self.parking_lots.iter().find(|l| l.contains(x, z))
            {
                let slope_sq = self.ground_slope_sq(x, z);
                if slope_sq <= crate::place_rules::PARKING_MAX_SLOPE_SQ {
                    if lot.is_stall_stripe(x, z, size, slope_sq) {
                        return kind(CONCRETE, grey(1));
                    }
                    return kind(ASPHALT, MEASURED_ASPHALT);
                }
            }
            return kind(CONCRETE, self.yard_grey(x, z, tint));
        }
        match hash(x.div_euclid(self.tstep), z.div_euclid(self.tstep), 0x70f2) % 16 {
            0..=5 => kind(GRASS, grass_tint(OWN)),
            6..=8 => kind(ASPHALT, MEASURED_ASPHALT),
            9..=11 => kind(CONCRETE, grey(9)),
            12..=13 => kind(CONCRETE, grey(8)),
            _ => kind(CONCRETE, self.yard_grey(x, z, tint)),
        }
    }

    /// The grey of a yard's paving: where the samples round a cell differ (`settle_yards`), the line between the two
    /// greys runs smooth through them.
    fn yard_grey(&self, x: i32, z: i32, tint: u8) -> u8 {
        let [light, dark] = repair::YARD_GREYS;
        // (`grey(5)` is the walk's own, so a yard is never taken for one.)
        if tint == grey(5) { return light; }
        if self.tw < 2 || self.tstep != 5 || !(tint == light || tint == dark) { return tint; }
        let at = |c: i32, o: i32| ((c - o) as f32 - 2.0) / 5.0;
        let (fx, fz) = (at(x, self.tx0), at(z, self.tz0));
        let (i, j) = ((fx.floor() as i32).clamp(0, self.tw - 2), (fz.floor() as i32).clamp(0, self.tw - 2));
        let tw = self.tw as usize;
        let k = j as usize * tw + i as usize;
        let four = [k, k + 1, k + tw, k + tw + 1];
        if four.iter().all(|&q| self.tint[q] == tint) { return tint; }
        let (u, v) = ((fx - i as f32).clamp(0.0, 1.0), (fz - j as f32).clamp(0.0, 1.0));
        let w = [(1.0 - u) * (1.0 - v), u * (1.0 - v), (1.0 - u) * v, u * v];
        let of = |sort: u8| -> f32 {
            four.iter().zip(w).filter(|&(&q, _)| self.class[q] & (7 | BUILT) == YARD && self.tint[q] == sort).map(|(_, w)| w).sum()
        };
        let (a, b) = (of(light), of(dark));
        if a == b { tint } else if a > b { light } else { dark }
    }

    /// How far over its own ground a yard or a planting stands beside a walk, of the walk's one cell: level with it at
    /// the walk's edge and down to nothing over a metre. The walk alone was raised, over its kerb, and every place it
    /// met a plaza or a lawn was a black riser 10 cm high (#2580).
    #[inline]
    fn verge(&self, x: i32, z: i32, class: u8) -> f32 {
        const OVER: f32 = 10.0;
        if !matches!(class & 7, YARD | GRASS_HERE) || self.tstep != 5 { return 0.0; }
        let Some(here) = self.cell(x, z) else { return 0.0 };
        let tw = self.tw as usize;
        let (i, j) = (here % tw, here / tw);
        let (i0, i1) = (i.saturating_sub(2), (i + 2).min(tw - 1));
        let mut near = OVER * OVER;
        for nj in j.saturating_sub(2)..=(j + 2).min(tw - 1) {
            for ni in i0..=i1 {
                let k = nj * tw + ni;
                if self.class[k] & 7 != PAVEMENT || self.tread(k) { continue; }
                // To the nearest point of that sample's square.
                let gap = |c: i32, o: i32, n: usize| {
                    let low = o + n as i32 * 5;
                    ((low - c).max(c - low - 4).max(0)) as f32
                };
                let (dx, dz) = (gap(x, self.tx0, ni), gap(z, self.tz0, nj));
                near = near.min(dx * dx + dz * dz);
            }
        }
        if near >= OVER * OVER || self.bench(x, z).is_some() { return 0.0; }
        1.0 - near.sqrt() / OVER
    }

    /// The edge of a road beside a lot or a planted strip with neither a kerb nor a walk between them: straight along a
    /// diagonal, where the 50 cm samples step. `None` where the four samples round a cell hold no such edge.
    fn unkerbed_lot_at(&self, x: i32, z: i32, tint: u8) -> Option<(u8, u8)> {
        if self.tw < 2 { return None; }
        let half = self.tstep as f32 / 2.0;
        let at = |c: i32, o: i32| ((c - o) as f32 + 0.5 - half) / self.tstep as f32;
        let (fx, fz) = (at(x, self.tx0), at(z, self.tz0));
        let (i, j) = ((fx.floor() as i32).clamp(0, self.tw - 2), (fz.floor() as i32).clamp(0, self.tw - 2));
        let tw = self.tw as usize;
        let k = j as usize * tw + i as usize;
        let four = [k, k + 1, k + tw, k + tw + 1];
        let class = four.map(|q| self.class[q] & 7);
        if !class.contains(&ROAD) || class == [ROAD; 4] || class.iter().any(|c| !matches!(*c, ROAD | YARD | GRASS_HERE)) {
            return None;
        }
        let (u, v) = ((fx - i as f32).clamp(0.0, 1.0), (fz - j as f32).clamp(0.0, 1.0));
        let w = [(1.0 - u) * (1.0 - v), u * (1.0 - v), (1.0 - u) * v, u * v];
        let share = |sort: u8| (0..4).filter(|&m| class[m] == sort).map(|m| w[m]).sum::<f32>();
        if share(ROAD) >= 0.5 { return Some((ROAD, tint)); }
        let sort = if share(YARD) >= share(GRASS_HERE) { YARD } else { GRASS_HERE };
        let from = (0..4).filter(|&m| class[m] == sort).max_by(|&a, &b| w[a].total_cmp(&w[b]))?;
        Some((sort, self.tint[four[from]]))
    }

    /// Whether `clean_sidewalks` paved a sample within `reach` samples of sample `here`.
    fn paved_within(&self, here: usize, reach: i32) -> bool {
        let tw = self.tw as usize;
        let (i, j) = ((here % tw) as i32, (here / tw) as i32);
        !self.restored_sidewalk.is_empty()
            && (0.max(j - reach)..=(j + reach).min(self.tw - 1))
                .any(|nj| (0.max(i - reach)..=(i + reach).min(self.tw - 1)).any(|ni| self.is_restored_sidewalk(nj as usize * tw + ni as usize)))
    }

    /// The kerb of a sample that has none within `KERB_REACH`: road that bled past its kerb, or road on the right side
    /// of one that `clean_sidewalks` paved further out than that. Left alone, the second is an island in the lane (#2591).
    /// Straight across, no such kerb is further off than the repair paves; round a corner or an alley's mouth it is half as
    /// far again. The road round that strip answers to the same kerb: smoothed into the strip, it kept a row of 10 cm lumps.
    #[inline]
    fn kerb_beyond(&self, x: i32, z: i32, find: impl FnOnce(f32) -> Option<KerbHit>) -> Option<f32> {
        let k = self.cell(x, z)?;
        let paved = self.is_restored_sidewalk(k);
        if !paved && self.class[k] & 7 != ROAD {
            return None;
        }
        let strip = SIDEWALK_WIDE * 1.5 + self.tstep as f32;
        let hit = find(if paved { strip } else { KERB_BLEED_REACH })?;
        let ours = if paved {
            hit.signed < 0.0
        } else if hit.signed < 0.0 {
            hit.signed > -strip - 2.0 * self.tstep as f32 && self.paved_within(k, 2)
        } else {
            self.is_raster_bleed(x as f32 + 0.5, z as f32 + 0.5, hit)
        };
        ours.then(|| hit.signed + self.return_offset(x as f32 + 0.5, z as f32 + 0.5, hit.signed))
    }

    pub(super) fn resolve_kerb_slice(&self, kerbs: &[KerbEval], x: i32, z: i32) -> Option<f32> {
        let (px, pz) = (x as f32 + 0.5, z as f32 + 0.5);
        if let Some(hit) = signed_distance_in_slice_reach(kerbs, px, pz, KERB_REACH) {
            let by = self.return_offset(px, pz, hit.signed);
            return if by > 0. { Some(hit.signed + by) } else { self.street_edge(hit) };
        }
        self.kerb_beyond(x, z, |reach| signed_distance_in_slice_reach(kerbs, px, pz, reach))
    }

    pub(super) fn resolve_kerb_global(&self, kb: &Kerbs, x: i32, z: i32) -> Option<f32> {
        let (px, pz) = (x as f32 + 0.5, z as f32 + 0.5);
        if let Some(hit) = kb.signed_distance_within(px, pz, KERB_REACH) {
            let by = self.return_offset(px, pz, hit.signed);
            return if by > 0. { Some(hit.signed + by) } else { self.street_edge(hit) };
        }
        self.kerb_beyond(x, z, |reach| kb.signed_distance_within(px, pz, reach))
    }

    // Recover diagonal backs of walks from the 50 cm coverage samples.
    // Interpolate the local area fraction instead of following each one
    // of the square risers. Only settle an existing mixed sample and keep
    // small planted cut-outs, flights and isolated paths intact.
    fn back_of_walk(&self, k: usize, tw: usize, u: f32, v: f32) -> Option<bool> {
        // A one-sample-wide spur can be the end of a planted strip,
        // service walk or driveway. Keep opposing edges distinct.
        let centre = k + usize::from(u >= 0.5) + usize::from(v >= 0.5) * tw;
        let paved = |q: usize| self.class[q] & 7 == PAVEMENT;
        if !paved(centre) && [1,tw].into_iter().any(|step| paved(centre - step)
            && paved(centre + step)) { return None; }
        let kernel = |t: f32| {
            let w = |d: f32| (9.-(d-t).powi(2)).powi(2);
            [w(-2.),w(-1.),w(0.),w(1.),w(2.),w(3.)]
        };
        let xs = kernel(u);
        let mut amount = 0.;
        let mut soft = 0;
        let mut hard = 0;
        for (j,w) in kernel(v).into_iter().enumerate() {
            let i = k - 2 * tw - 2 + j * tw;
            let mut line = 0.;
            for (c,b) in self.class[i..i+6].iter().zip(xs) {
                match c & 7 {
                    PAVEMENT if c & STEPS == 0 => { line += b; hard += 1; },
                    GRASS_HERE | YARD if c & CANOPY == 0 => { line -= b; soft += 1; },
                    _ => return None,
                }
            }
            amount += line * w;
        }
        (soft >= 9 && hard >= 9).then_some(amount >= 0.)
    }

    pub(super) fn surface_inner(&self, x: i32, z: i32, kerb_sdf: Option<f32>) -> (u8, u8, Option<f32>) {
        let Some(here) = self.cell(x, z) else { return (GRASS_HERE, 0, None) };
        let (c, tint) = (self.class[here], self.tint[here]);
        let sort = c & 7;
        // A kerb settles where road meets pavement. It never lays road where the bake has none within a metre, as along
        // the kerbs of a paper street or a stairway (#364).
        let kerb_sdf = kerb_sdf.filter(|_| sort != PAVEMENT || self.is_restored_sidewalk(here) || self.road_within(here, 2));
        // A sample settled as another surface keeps its leaves, its building and its paint, but not what only its own
        // surface means: a kerb (128), and on pavement the steps (64), which on a road would be a rail.
        let settled = |surface: u8| if surface == sort { c & !7 } else if sort == PAVEMENT { c & !(135 | STEPS) } else { c & !135 };
        if !self.walk_back.dividers.samples.is_empty() && self.coping(x, z, self.upper_side(x, z)) {
            return (YARD, grey(7), Some(1.));
        }
        let bank = self.bench(x, z);
        if let Some((distance, walk_banks::Back::Retained)) = bank {
            let front = distance + 18.;
            if front < 0. { return (settled(ROAD) | ROAD, tint, Some(front)); }
            if distance <= 0. { return (settled(PAVEMENT) | PAVEMENT, tint, Some(front)); }
            if distance <= 3. { return (YARD, grey(7), Some(front)); }
            return (GRASS_HERE | (c & CANOPY), tint, None);
        }
        // With no walk behind it the surveyed kerb is a stone of its own: the road up to it, then the lot.
        if matches!(sort, ROAD | YARD | GRASS_HERE) && self.tstep <= 5
            && let Some(sdf) = kerb_sdf.filter(|s| s.abs() < LOT_KERB_REACH)
            && let Some(strip) = self.strip_beside_road(here)
        {
            if sdf < 0. { return (settled(ROAD) | ROAD, tint, Some(sdf)); }
            if sdf < LOT_KERB { return (settled(PAVEMENT) | PAVEMENT, tint, Some(sdf)); }
            let behind = self.class[strip] & 7;
            return (settled(behind) | behind, self.tint[strip], None);
        }
        // Street kerb override (`ROAD <-> PAVEMENT`) owns the kerb strip (`sdf < 1.0`).
        // Past 1 cell inside the sidewalk (`sdf >= 1.0`) or without a kerb, smooth diagonal
        // `PAVEMENT <-> GRASS_HERE / YARD` plaza/park borders at 10 cm cell precision instead of 50 cm staircases.
        if (sort == ROAD || sort == PAVEMENT) && kerb_sdf.is_some_and(|s| s < 1.0) {
            let sdf = kerb_sdf.unwrap();
            let surface = if sdf < 0.0 { ROAD } else { PAVEMENT };
            let flags = settled(surface);
            return (flags | surface, tint, Some(sdf));
        }
        if self.apron_at(x, z) {
            return (settled(PAVEMENT) | PAVEMENT, tint, kerb_sdf);
        }
        if let Some((distance, back)) = bank {
            if distance <= 0. {
                return (settled(PAVEMENT) | PAVEMENT, tint, kerb_sdf);
            }
            if back == walk_banks::Back::Cut && distance <= 3. {
                return (YARD, grey(7), Some(distance));
            }
            return (GRASS_HERE | (c & CANOPY), tint, None);
        }
        if matches!(sort, PAVEMENT | GRASS_HERE | YARD) && self.tw >= 2 {
            let half = self.tstep as f32 / 2.0;
            let (fx, fz) = (((x - self.tx0) as f32 + 0.5 - half) / self.tstep as f32, ((z - self.tz0) as f32 + 0.5 - half) / self.tstep as f32);
            let (i, j) = ((fx.floor() as i32).clamp(0, self.tw - 2), (fz.floor() as i32).clamp(0, self.tw - 2));
            let tw = self.tw as usize;
            let k00 = j as usize * tw + i as usize;
            let idxs = [k00, k00 + 1, k00 + tw, k00 + tw + 1];
            let s = [
                self.class[idxs[0]] & 7,
                self.class[idxs[1]] & 7,
                self.class[idxs[2]] & 7,
                self.class[idxs[3]] & 7,
            ];
            let all_soft = s.iter().all(|&v| matches!(v, PAVEMENT | GRASS_HERE | YARD));
            let mixed = s[0] != s[1] || s[0] != s[2] || s[0] != s[3];
            if all_soft && mixed {
                let (u, v) = ((fx - i as f32).clamp(0.0, 1.0), (fz - j as f32).clamp(0.0, 1.0));
                let w = [(1.0 - u) * (1.0 - v), u * (1.0 - v), (1.0 - u) * v, u * v];
                let (mut wp, mut wg, mut wy) = (0.0f32, 0.0f32, 0.0f32);
                for m in 0..4 {
                    match s[m] {
                        PAVEMENT => wp += w[m],
                        GRASS_HERE => wg += w[m],
                        YARD => wy += w[m],
                        _ => {}
                    }
                }
                let pave = if s.contains(&PAVEMENT) && !self.walk_grade.is_empty()
                    && i >= 2 && j >= 2 && i + 3 < self.tw && j + 3 < self.tw
                {
                    self.back_of_walk(k00, tw, u, v).unwrap_or(wp >= wg && wp >= wy)
                } else {
                    wp >= wg && wp >= wy
                };
                let surface = if pave {
                    PAVEMENT
                } else if wy >= wg {
                    YARD
                } else {
                    GRASS_HERE
                };
                let flags = settled(surface);
                let out_tint = if surface == YARD && sort != YARD {
                    let (mut best_w, mut best_t) = (-1.0f32, tint);
                    for m in 0..4 {
                        if s[m] == YARD && w[m] > best_w {
                            best_w = w[m];
                            best_t = self.tint[idxs[m]];
                        }
                    }
                    best_t
                } else {
                    tint
                };
                return (flags | surface, out_tint, kerb_sdf.filter(|_| surface == PAVEMENT));
            }
        }
        if kerb_sdf.is_none() && matches!(sort, ROAD | YARD | GRASS_HERE)
            && let Some((surface, tint)) = self.unkerbed_lot_at(x, z, tint)
        {
            return (settled(surface) | surface, tint, None);
        }
        if sort == ROAD || sort == PAVEMENT {
            if let Some(sdf) = kerb_sdf {
                let surface = if sdf < 0.0 { ROAD } else { PAVEMENT };
                let flags = settled(surface);
                return (flags | surface, tint, Some(sdf));
            }
            if let Some(road) = self.unkerbed_road_at(x as f32 + 0.5, z as f32 + 0.5) {
                let surface = if road > 0.5 { ROAD } else { PAVEMENT };
                let flags = settled(surface);
                return (flags | surface, tint, None);
            }
            let half = self.tstep as f32 / 2.0;
            let (fx, fz) = (((x - self.tx0) as f32 + 0.5 - half) / self.tstep as f32, ((z - self.tz0) as f32 + 0.5 - half) / self.tstep as f32);
            let (i, j) = ((fx.floor() as i32).clamp(0, self.tw - 2), (fz.floor() as i32).clamp(0, self.tw - 2));
            let (u, v) = ((fx - i as f32).clamp(0.0, 1.0), (fz - j as f32).clamp(0.0, 1.0));
            let tw = self.tw as usize;
            let k00 = j as usize * tw + i as usize;
            let (a, b, d0, d1) = (
                (self.class[k00] & 7 == ROAD) as i32 as f32,
                (self.class[k00 + 1] & 7 == ROAD) as i32 as f32,
                (self.class[k00 + tw] & 7 == ROAD) as i32 as f32,
                (self.class[k00 + tw + 1] & 7 == ROAD) as i32 as f32,
            );
            let road = a + (b - a) * u + (d0 + (d1 - d0) * u - (a + (b - a) * u)) * v;
            let surface = if road > 0.5 { ROAD } else { PAVEMENT };
            let flags = settled(surface);
            return (flags | surface, tint, None);
        }
        (c, tint, None)
    }

    /// Borrow measured road brightness from nearby ROAD samples when a surveyed kerb reclassifies a 50 cm PAVEMENT
    /// pixel back to ROAD (or paints the road half of a kerb-straddling sub-cell column), avoiding dark OWN triangles.
    #[allow(dead_code)]
    pub(super) fn nearby_asphalt(&self, x: i32, z: i32) -> Option<u8> {
        let here = self.cell(x, z)?;
        let tw = self.tw as usize;
        let (ci, cj) = ((here % tw) as i32, (here / tw) as i32);
        for rad in [1i32, 2] {
            let (mut sum, mut count) = (0u32, 0u32);
            for dj in -rad..=rad {
                let nj = cj + dj;
                if nj < 0 || nj >= self.tw { continue; }
                let row = (nj as usize) * tw;
                for di in -rad..=rad {
                    let ni = ci + di;
                    if ni < 0 || ni >= self.tw { continue; }
                    let k = row + ni as usize;
                    let c = self.class[k];
                    let t = self.tint[k];
                    if c & 159 == 128 && (1..=15).contains(&t) {
                        sum += t as u32;
                        count += 1;
                    }
                }
            }
            if let Some(avg) = (sum + count / 2).checked_div(count) {
                return Some(avg as u8);
            }
        }
        if !self.under_leaf_road.is_empty() {
            return Some(self.under_leaf_road[(here / tw / 16) * tw.div_ceil(16) + (here % tw) / 16]);
        }
        None
    }

    #[inline]
    pub(super) fn in_skybridge(&self, bldg: usize, x: f32, z: f32, margin: f32) -> bool {
        self.skybridges.iter().any(|s| s.contains(bldg, x, z, margin))
    }

    /// True if `(x, z)` sits inside a skybridge span whose perpendicular neighbours (2.2 m outside both edges
    /// from the span centreline, checking adjacent loaded fine packs across tile seams) are ROAD.
    pub(super) fn skybridge_over_road(&self, packs: &[Pack], bldg: usize, x: i32, z: i32) -> bool {
        let (fx, fz) = (x as f32 + 0.5, z as f32 + 0.5);
        let cls_at = |px: f32, pz: f32| -> u8 {
            let (xi, zi) = (px.floor() as i32, pz.floor() as i32);
            if let Some(here) = self.cell(xi, zi) {
                return if self.is_restored_sidewalk(here) { ROAD } else { self.class[here] & 7 };
            }
            for q in packs {
                if q.tstep > 0 && q.tstep <= 10 && !q.class.is_empty() {
                    if let Some(here) = q.cell(xi, zi) {
                        return if q.is_restored_sidewalk(here) { ROAD } else { q.class[here] & 7 };
                    }
                }
            }
            self.surface(xi, zi).0 & 7
        };
        for s in &self.skybridges {
            if !s.contains(bldg, fx, fz, 0.0) {
                continue;
            }
            // Project onto the span centreline before stepping perpendicular so wide skybridges (up to 15 m)
            // always sample outside both opposite faces instead of stepping back inside the span.
            let t = (fx - s.ax) * s.ux + (fz - s.az) * s.uz;
            let (mx, mz) = (s.ax + s.ux * t, s.az + s.uz * t);
            let out_d = s.half_w + 22.0;
            let (nx, nz) = (-s.uz, s.ux);
            let c1 = cls_at(mx - nx * out_d, mz - nz * out_d);
            let c2 = cls_at(mx + nx * out_d, mz + nz * out_d);
            if c1 == ROAD && c2 == ROAD {
                return true;
            }
        }
        false
    }

    /// The building a column is in, or the nearest one it is just outside of, with where on its outline.
    #[allow(dead_code)]
    pub(super) fn building(&self, x: i32, z: i32) -> Option<(&Building, Probe)> {
        self.building_idx(x, z).map(|(i, p)| (&self.buildings[i], p))
    }

    // Only cell construction needs the storefront. Keep collision broad-phase
    // queries and distant massing free of the extra ground sample.
    pub(super) fn facade_idx(&self, x: i32, z: i32, size: i32) -> Option<(usize, Probe)> {
        let (i, mut p) = self.building_idx(x, z)?;
        if size <= 2 && (!p.inside || p.far < frontage::Shop::depth(size)) {
            frontage::fit(self, &self.buildings[i], &mut p);
            p.escape_min = frontage::escape_min(self, &self.buildings[i], &p);
        } else if size <= 2 && p.looks >> 24 & 8 != 0 && p.far < 6.5 {
            // The back of a recessed stoop can be deeper than the shop cut.
            frontage::fit(self, &self.buildings[i], &mut p);
        }
        Some((i, p))
    }

    pub(super) fn building_idx(&self, x: i32, z: i32) -> Option<(usize, Probe)> {
        self.outline_idx(x, z, false)
    }

    pub(super) fn outline_idx(&self, x: i32, z: i32, include_replaced: bool) -> Option<(usize, Probe)> {
        let patch = self.patch_at(x, z);
        let mut best: Option<(usize, Probe)> = None;
        for &i in self.near.get(patch) {
            let bi = i as usize;
            let b = &self.buildings[bi];
            if !include_replaced && !b.stands() { continue; }
            if x < b.low[0] - OUT || z < b.low[1] - OUT || x > b.high[0] + OUT || z > b.high[1] + OUT {
                continue;
            }
            let p = self.probe(b, x, z);
            if p.inside {
                return Some((bi, p));
            }
            if p.far < (if p.looks >> 24 != 0 || ((b.home || b.traits.has_any()) && p.looks & 2 != 0) { OUT } else { 8 }) as f32 && best.as_ref().is_none_or(|(_, q)| p.far < q.far) {
                best = Some((bi, p));
            }
        }
        best
    }

    /// Fast point-in-polygon check against a building's rings (no edge projection or sqrt).
    #[inline]
    pub(super) fn point_inside(&self, b: &Building, x: i32, z: i32) -> bool {
        if x < b.low[0] || z < b.low[1] || x > b.high[0] || z > b.high[1] {
            return false;
        }
        let (px, pz) = (x as f32 + 0.5, z as f32 + 0.5);
        let own = &self.verts[b.first..b.first + b.count];
        let mut inside = false;
        let mut start = 0usize;
        for i in 0..own.len() {
            let a = own[i];
            let last = a[2] & 4 != 0 || i == own.len() - 1;
            let c = if last { own[start] } else { own[i + 1] };
            let (ax, az, cx, cz) = (a[0] as f32, a[1] as f32, c[0] as f32, c[1] as f32);
            if (az > pz) != (cz > pz) && px < ax + (pz - az) / (cz - az) * (cx - ax) {
                inside = !inside;
            }
            if last {
                start = i + 1;
            }
        }
        inside
    }

    /// Returns the building containing `(x, z)` and its full `Probe`, skipping edge distance calculations on non-containing buildings.
    pub(super) fn building_inside(&self, x: i32, z: i32) -> Option<(usize, Probe)> {
        let patch = self.patch_at(x, z);
        for &i in self.near.get(patch) {
            let bi = i as usize;
            let b = &self.buildings[bi];
            if b.stands() && self.point_inside(b, x, z) {
                return Some((bi, self.probe(b, x, z)));
            }
        }
        None
    }

    /// Where a column is against a building's outline: in it or not (a ring inside a ring is a yard), how far from
    /// its nearest side, how far along that side, how long the side is, what it looks at, and the nearest point of it.
    pub(super) fn probe(&self, b: &Building, x: i32, z: i32) -> Probe {
        let range = b.first..b.first + b.count;
        Self::ring_probe(&self.verts[range.clone()], &self.edge_len[range], b.first, x, z)
    }

    pub(super) fn ring_probe(own: &[[i32; 3]], lens: &[f32], first: usize, x: i32, z: i32) -> Probe {
        let (px, pz) = (x as f32 + 0.5, z as f32 + 0.5);
        let mut p = Probe { shop: None, escape_min: 0, house: Default::default(), inside: false, far: f32::MAX, along: 0.0, round: 0.0, long: 0.0, looks: 0, side: 0, on: [0.0; 2] };
        let mut best_far2 = f32::MAX;
        let (mut start, mut run) = (0, 0.0f32);
        for i in 0..own.len() {
            let a = own[i];
            let last = a[2] & 4 != 0 || i == own.len() - 1;
            let c = if last { own[start] } else { own[i + 1] };
            let before = run;
            let (ax, az, cx, cz) = (a[0] as f32, a[1] as f32, c[0] as f32, c[1] as f32);
            if (az > pz) != (cz > pz) && px < ax + (pz - az) / (cz - az) * (cx - ax) {
                p.inside = !p.inside;
            }
            let long = lens[i];
            run = if last { 0.0 } else { run + long };
            if last {
                start = i + 1;
            }
            if long < 0.5 {
                continue;
            }
            let (dx, dz) = (cx - ax, cz - az);
            let t = (((px - ax) * dx + (pz - az) * dz) / (long * long)).clamp(0.0, 1.0);
            let (qx, qz) = (ax + dx * t, az + dz * t);
            let far2 = (px - qx) * (px - qx) + (pz - qz) * (pz - qz);
            if far2 < best_far2 {
                best_far2 = far2;
                p = Probe { shop: None, escape_min: 0, house: Default::default(), inside: p.inside, far: far2, along: t * long, round: before + t * long, long, looks: a[2], side: (first + i) as u32, on: [qx, qz] };
            }
        }
        if best_far2 < f32::MAX {
            p.far = best_far2.sqrt();
        }
        p
    }

    /// Vertical intervals cut by visible street furniture and surveyed transit platforms in one column.
    /// Sample a narrow wire across the cell width so a diagonal remains connected.
    pub(super) fn fixture_spans(&self, x: i32, z: i32, size: i32) -> Vec<FixtureSpan> {
        let mut spans = Vec::new();
        if size > 8 { return spans; }
        let mut suppress_legacy: Option<bool> = None;
        if !self.fixtures_near.is_empty() {
            let px = ((x-self.gx0)>>PATCH).clamp(0,self.pw-1);
            let pz = ((z-self.gz0)>>PATCH).clamp(0,self.pw-1);
            for &i in self.fixtures_near.get((pz * self.pw + px) as usize) {
                let r = self.fixtures[i as usize];
                if furniture::left_out(&r) { continue; }
                if platforms::Platforms::is_legacy_platform_rod(&r) {
                    let hide = *suppress_legacy.get_or_insert_with(|| {
                        STATE.with(|st| state_with_ref(&st.kerbs, |k| k.platforms.covers_legacy(x, z)))
                    });
                    if hide { continue; }
                }
                spans.extend(rod_span(r, x, z, size));
            }
        }
        if STATE.with(|st| state_with_ref(&st.kerbs, |k| k.platforms.near_sized(x, z, size))) {
            let g = self.ground(x + size / 2, z + size / 2);
            STATE.with(|st| state_with_ref(&st.kerbs, |k| k.platforms.spans(x, z, g, size, &mut spans)));
        }
        spans
    }

    /// Sample just inside the street edge. Both sector generation and
    /// individual queries use the same wall and stepped-roof decision.
    pub(super) fn projection_roof(&self, bi: usize, probe: &Probe, x: i32, z: i32) -> Option<(i32, bool)> {
        if self.in_skybridge(bi, probe.on[0], probe.on[1], 4.0) { return None; }
        let far = probe.far.max(0.01);
        let ux = (probe.on[0] - (x as f32 + 0.5)) / far;
        let uz = (probe.on[1] - (z as f32 + 0.5)) / far;
        let near = || self.top((probe.on[0] + ux * 4.0) as i32, (probe.on[1] + uz * 4.0) as i32);
        let roof = if probe.looks & 128 != 0 {
            (probe.looks >> 8) as i16 as i32
        } else if probe.looks >> 24 & 2 != 0 {
            self.eave_near(probe.on, [ux, uz]).or_else(near)?
        } else {
            near()?
        };
        // A cell projecting past a vertex can catch a sliver of clear roof
        // between steps and leave a detached cap. Project the half-cell onto
        // the wall tangent (-uz, ux). Street rails mitre compatible returns.
        let past_end = probe.house.family != Family::Legacy
            && probe.along.min(probe.long - probe.along) < 0.5 * (ux.abs() + uz.abs());
        Some((roof, past_end || self.stepped_eave(&self.buildings[bi], probe.on, [ux, uz], roof)))
    }

    // Avoid floating cornices when a gable or upper storey rises behind
    // the street eave. Probe 1.6 m and 3.6 m behind the wall (#60).
    pub(super) fn stepped_eave(&self, b: &Building, on: [f32; 2], inward: [f32; 2], roof: i32) -> bool {
        roof - b.base < 44 || [16.0, 36.0].into_iter().any(|d| {
            self.top((on[0] + inward[0] * d) as i32, (on[1] + inward[1] * d) as i32)
                .is_some_and(|h| h > roof + 8)
        })
    }

    /// How high a front's wall stands near where a column meets it (`on`, with `inward` a unit step into the
    /// building), where no eave was surveyed: the middle of five readings of the roof 0.4 m in from the outline,
    /// 0.6 m apart along it. Read once a column, a corniced front's cornice followed the lidar's returns up and
    /// down in teeth (#450); 17% of the corniced street edges in the panel's tiles have no surveyed eave.
    pub(super) fn eave_near(&self, on: [f32; 2], inward: [f32; 2]) -> Option<i32> {
        let mut seen: Vec<i32> = [-12.0f32, -6.0, 0.0, 6.0, 12.0].iter().filter_map(|&k| {
            self.top((on[0] + inward[0] * 6.0 - inward[1] * k) as i32, (on[1] + inward[1] * 6.0 + inward[0] * k) as i32)
        }).collect();
        if seen.len() < 3 {
            return None;
        }
        seen.sort_unstable();
        Some(seen[seen.len() / 2])
    }

    /// The trunk nearest a column, if one stands within reach: how far off it is, and the trunk.
    #[allow(dead_code)]
    pub(super) fn trunk(&self, x: i32, z: i32) -> Option<(f32, [i32; 4])> {
        let patch = self.patch_at(x, z);
        let far = |t: &[i32; 4]| (x - t[0]) * (x - t[0]) + (z - t[1]) * (z - t[1]);
        self.stems.get(patch).iter().map(|&i| self.trunks[i as usize]).min_by_key(far).filter(|t| far(t) <= REACH * REACH).map(|t| ((far(&t) as f32).sqrt(), t))
    }

    /// Median canopy radius (in 10 cm cells) around `(x, z)` along 8 compass rays on the 0.5 m grid.
    pub(super) fn measured_canopy_radius(&self, x: i32, z: i32) -> i32 {
        if self.tstep <= 0 || self.tw <= 0 {
            return 0;
        }
        let ci = (x - self.tx0).div_euclid(self.tstep);
        let cj = (z - self.tz0).div_euclid(self.tstep);
        if ci < 0 || cj < 0 || ci >= self.tw || cj >= self.tw {
            return 0;
        }
        const DIRS8: [(i32, i32); 8] = [(1, 0), (1, 1), (0, 1), (-1, 1), (-1, 0), (-1, -1), (0, -1), (1, -1)];
        let tw = self.tw as usize;
        let mut radii = [0i32; 8];
        for (d, &(dx, dz)) in DIRS8.iter().enumerate() {
            let mut r = 0;
            for step in 1..=8 {
                let ni = ci + dx * step;
                let nj = cj + dz * step;
                if ni < 0 || nj < 0 || ni >= self.tw || nj >= self.tw {
                    break;
                }
                let k = nj as usize * tw + ni as usize;
                if self.class[k] & CANOPY == 0 || self.top[k] == NONE {
                    break;
                }
                r = step;
            }
            let dist = if dx != 0 && dz != 0 { (r as f32 * core::f32::consts::SQRT_2 * self.tstep as f32).round() as i32 } else { r * self.tstep };
            radii[d] = dist;
        }
        radii.sort_unstable();
        (radii[3] + radii[4]) / 2
    }

    /// True if `(x, z)` has at least 4 `CANOPY` samples in a `(2*rad+1)` square on the top grid.
    pub(super) fn has_canopy_near(&self, x: i32, z: i32, rad: i32) -> bool {
        if self.tstep <= 0 || self.tw <= 0 {
            return false;
        }
        let ci = (x - self.tx0).div_euclid(self.tstep);
        let cj = (z - self.tz0).div_euclid(self.tstep);
        if ci < 0 || cj < 0 || ci >= self.tw || cj >= self.tw {
            return false;
        }
        let tw = self.tw as usize;
        let mut cnt = 0;
        for dj in -rad..=rad {
            let nj = cj + dj;
            if nj < 0 || nj >= self.tw { continue; }
            for di in -rad..=rad {
                let ni = ci + di;
                if ni < 0 || ni >= self.tw { continue; }
                let k = nj as usize * tw + ni as usize;
                if self.class[k] & CANOPY != 0 && self.top[k] != NONE {
                    cnt += 1;
                    if cnt >= 4 { return true; }
                }
            }
        }
        false
    }

    /// Palms and grounded stems can occupy columns without a canopy return.
    #[inline]
    pub(super) fn has_stem_near(&self, x: i32, z: i32, y: i32) -> bool {
        let patch = self.patch_at(x, z);
        for &i in self.stems.get(patch) {
            let t = self.trunks[i as usize];
            if y > t[2] + 8 {
                continue;
            }
            let dx = x - t[0];
            let dz = z - t[1];
            let reach = if t[3] & TRUNK_PALM != 0 { REACH } else { (t[3] & 255) + 1 };
            if dx * dx + dz * dz <= reach * reach {
                return true;
            }
        }
        false
    }

    #[inline]
    pub(super) fn max_stem_top_near(&self, x: i32, z: i32) -> i32 {
        if self.stems.is_empty() {
            return i32::MIN;
        }
        let patch = self.patch_at(x, z);
        let mut best = i32::MIN;
        for &i in self.stems.get(patch) {
            let t = self.trunks[i as usize];
            let dx = x - t[0];
            let dz = z - t[1];
            let reach = if t[3] & TRUNK_PALM != 0 { REACH } else { (t[3] & 255) + 1 };
            if dx * dx + dz * dz <= reach * reach {
                best = best.max(t[2] + 8);
            }
        }
        best
    }

    /// Unified tree/bush/palm column classifier shared between `owned_column` and `column_for_min_y`.
    pub(super) fn tree_what(
        &self,
        heroes: &[Option<(Hero, f32, f32)>; 2],
        x: i32,
        z: i32,
        g: i32,
        size: i32,
        class: u8,
        tint: u8,
    ) -> Option<TreeWhat> {
        self.tree_what_cached(heroes, x, z, g, size, class, tint, None)
    }

    pub(super) fn tree_what_cached(
        &self,
        heroes: &[Option<(Hero, f32, f32)>; 2],
        x: i32,
        z: i32,
        g: i32,
        size: i32,
        class: u8,
        tint: u8,
        trunk_cache: Option<&mut TrunkEraseCache>,
    ) -> Option<TreeWhat> {
        if self.stems.is_empty() && class & CANOPY == 0 {
            return None;
        }
        let on_road = class & 7 == ROAD || self.steps(x, z, class);
        let patch = if !self.stems.is_empty() {
            self.patch_at(x, z)
        } else {
            0
        };
        let mut best_palm: Option<(i32, [i32; 4])> = None;
        let mut best_broad: Option<(i32, [i32; 4])> = None;
        if !self.stems.is_empty() {
            for &i in self.stems.get(patch) {
                let tr = self.trunks[i as usize];
                let d2 = (x - tr[0]) * (x - tr[0]) + (z - tr[1]) * (z - tr[1]);
                if d2 > REACH * REACH {
                    continue;
                }
                if tr[3] & TRUNK_PALM != 0 {
                    if best_palm.is_none_or(|(b, _)| d2 < b) {
                        best_palm = Some((d2, tr));
                    }
                } else if best_broad.is_none_or(|(b, _)| d2 < b) {
                    best_broad = Some((d2, tr));
                }
            }
        }
        let nearest = match (best_palm, best_broad) {
            (Some((pd, p)), Some((bd, b))) => Some(if pd <= bd { p } else { b }),
            (Some((_, p)), None) => Some(p),
            (None, Some((_, b))) => Some(b),
            (None, None) => None,
        };
        if let Some(stem) = nearest {
            if heroes.iter().flatten().any(|(h, _, _)| {
                let (u, w) = h.local(stem[0], stem[1], 0.0);
                landmarks::erases_tree(h.sort, u, w)
            }) {
                return None;
            }
        }
        if let Some((pd2, palm_tr)) = best_palm {
            let p_base_g = self.ground(palm_tr[0], palm_tr[1]);
            let palm_tr = self.seated_stem(palm_tr, p_base_g);
            let p_tall = palm_tr[2] - p_base_g;
            if p_tall >= 28 {
                let p_reach = palm_reach(palm_tr, p_base_g);
                let broad_closer = best_broad.is_some_and(|(bd2, b_tr)| {
                    if bd2 >= pd2 {
                        return false;
                    }
                    let b_high = (b_tr[2] - g).max(28);
                    let b_meas = (b_tr[3] >> 8) & 255;
                    let b_rim = if b_meas > 0 { b_meas.min(REACH) } else { (b_high as f32 * 0.4).clamp(14.0, REACH as f32).round() as i32 };
                    bd2 <= (b_rim + 2) * (b_rim + 2)
                });
                if !broad_closer {
                    let max_r = (p_reach as f32 * 1.16).ceil() as i32 + 2;
                    if pd2 <= max_r * max_r {
                        return palm_column(palm_tr, p_base_g, x, z, g, size, on_road, tint).map(TreeWhat::Palm);
                    }
                    if pd2 <= (max_r + 8) * (max_r + 8) {
                        // Suppress raw lidar fringe wafers just outside a palm's radiating frond reach.
                        return None;
                    }
                }
            }
        }
        // Suppress broadleaf crowns whose trunk base is erased by an owning landmark so no landmark
        // boundary ever leaves an orphaned floating half-bush overhanging its edge.
        let erased = |tr: [i32; 4]| {
            let (th, th_n) = heroes_at(tr[0], tr[1], size);
            th[..th_n as usize].iter().flatten().any(|&(h, u, w)| {
                let up = (self.ground(tr[0], tr[1]) + 15 - h.at[1]) as f32 * 0.1;
                landmarks::owns_world(h.sort, u, up, 1.5, w)
            })
        };
        if let Some((_, tr)) = best_broad {
            let is_erased = match trunk_cache {
                Some(cache) => cache.get_or_insert(tr[0], tr[1], || erased(tr)),
                None => erased(tr),
            };
            if is_erased {
                best_broad = None;
            }
        }
        // A low or missing return limits foliage, but does not interrupt
        // the stem. Use the same wood profile as a complete survey.
        let survey = (class & CANOPY != 0).then(|| self.top(x, z)).flatten();
        let t = survey.map_or(g, |h| self.foliage_top(x, z, g, h, class & 7 == PAVEMENT));
        if t < g + 28 && !on_road {
            if let Some((d2, tr)) = best_broad {
                let stem_r = ((tr[3] & 255) as f32 + 0.5).max(size as f32 * 0.72);
                if d2 as f32 <= stem_r * stem_r {
                    let base = self.ground(tr[0], tr[1]);
                    let tr = self.seated_stem(tr, base);
                    if tr[2] >= base + 28 {
                        return vegetation::crown(tr, base, x, z, g, g, false, size, tint);
                    }
                }
            }
        }
        if t <= g + 4 { return None; }
        if t >= g + 28 {
            let (_, trunk) = best_broad?;
            let sample = |tr: [i32; 4]| {
                let base = self.ground(tr[0], tr[1]);
                vegetation::crown(self.seated_stem(tr, base), base, x, z, g, t, on_road, size, tint)
            };
            let near = sample(trunk);
            // The raster records the highest return. When it exceeds the nearest
            // tree, keep its grounded wood and look for an overhanging crown.
            if t > trunk[2] {
                let mut upper: Option<TreeWhat> = None;
                for &i in self.stems.get(patch) {
                    let tr = self.trunks[i as usize];
                    if tr[2] < t || tr[3] & TRUNK_PALM != 0 { continue; }
                    let radius = ((tr[3] >> 8) & 255).min(REACH);
                    if radius != 0 && (tr[0] - x).pow(2) + (tr[1] - z).pow(2) > (radius + 2).pow(2) { continue; }
                    if erased(tr) { continue; }
                    if let Some(crown @ TreeWhat::Crown { foot, top, .. }) = sample(tr) {
                        if foot <= top && top > trunk[2] && upper.is_none_or(|old| top > old.top()) {
                            upper = Some(crown);
                        }
                    }
                }
                if let Some(TreeWhat::Crown { foot, top, tint, edge, trunk: upper_wood, .. }) = upper {
                    let (lower, wood) = match near {
                        Some(TreeWhat::Crown { foot: a, top: b, trunk, .. }) => ((a <= b).then_some([a, b]), trunk),
                        _ => (None, None),
                    };
                    let wood = vegetation::combine_wood(wood, upper_wood, g);
                    return Some(TreeWhat::Crown { foot, top, lower, trunk: wood, tint, edge });
                }
            }
            near
        } else if !on_road {
            Some(TreeWhat::Crown {
                foot: g + 1,
                lower: None,
                top: self.bush_top(x, z, g, t, size),
                trunk: None,
                tint,
                edge: 0.6,
            })
        } else {
            None
        }
    }

    /// Whether `(x, z)` lies inside a surveyed building footprint or within `clear` cells of its exterior wall.
    pub(super) fn in_building(&self, x: i32, z: i32, clear: f32) -> bool {
        self.building(x, z).is_some_and(|(_, q)| q.inside || q.far < clear)
    }

    /// Nearest off-road spot at street grade, clear of buildings, for relocating a road-standing fixture.
    /// Prefers PAVEMENT (up to 7.2 m); falls back to roadside GRASS/YARD (up to 4.8 m) for park roads without
    /// sidewalks. Insets 40 cm behind the edge so the mast clears the carriageway.
    pub(super) fn off_road_spot(&self, ox: i32, oz: i32, base_y: i32) -> Option<(i32, i32, i32)> {
        // Exact 16-compass unit directions (no trig calls so wasm and native stay bit-identical).
        const DIRS: [(f32, f32); 16] = [
            (1.0, 0.0), (0.9238795, 0.38268343), (0.70710677, 0.70710677), (0.38268343, 0.9238795),
            (0.0, 1.0), (-0.38268343, 0.9238795), (-0.70710677, 0.70710677), (-0.9238795, 0.38268343),
            (-1.0, 0.0), (-0.9238795, -0.38268343), (-0.70710677, -0.70710677), (-0.38268343, -0.9238795),
            (0.0, -1.0), (0.38268343, -0.9238795), (0.70710677, -0.70710677), (0.9238795, -0.38268343),
        ];
        let valid = |x: i32, z: i32, want_pav: bool| -> bool {
            if self.cell(x, z).is_none() {
                return false;
            }
            let s = self.surface(x, z).0 & 7;
            let ok_surf = if want_pav { s == PAVEMENT } else { s == GRASS_HERE || s == YARD };
            ok_surf && (self.ground(x, z) - base_y).abs() <= 15 && !self.in_building(x, z, 4.0)
        };
        let mut best_pav: Option<(i32, i32, i32, f32, f32)> = None;
        let mut best_verge: Option<(i32, i32, i32, f32, f32)> = None;
        for rad in (4..=72).step_by(4) {
            for &(ux, uz) in &DIRS {
                let nx = ox + (ux * rad as f32).round() as i32;
                let nz = oz + (uz * rad as f32).round() as i32;
                if best_pav.is_none() && valid(nx, nz, true) {
                    best_pav = Some((rad, nx, nz, ux, uz));
                } else if best_verge.is_none() && rad <= 48 && valid(nx, nz, false) {
                    best_verge = Some((rad, nx, nz, ux, uz));
                }
            }
            if best_pav.is_some() {
                break;
            }
        }
        let (nx, nz, ux, uz, want_pav) = match (best_pav, best_verge) {
            (Some(p), Some(v)) if p.0 <= v.0 + 12 => (p.1, p.2, p.3, p.4, true),
            (_, Some(v)) => (v.1, v.2, v.3, v.4, false),
            (Some(p), None) => (p.1, p.2, p.3, p.4, true),
            (None, None) => return None,
        };
        let sx = nx + (ux * 4.0).round() as i32;
        let sz = nz + (uz * 4.0).round() as i32;
        let (fx, fz) = if valid(sx, sz, want_pav) { (sx, sz) } else { (nx, nz) };
        Some((fx, self.ground(fx, fz), fz))
    }

    /// Relocate or remove standing street fixtures whose surveyed/OSM base landed on asphalt (ROAD).
    /// Handles street lamps (mast + bracket arm + luminaire head), stop signs (post + octagon bars),
    /// fire hydrants (body + nozzles + cap), utility poles (mast + crossarm), and sensed poles (mast + span wires).
    pub(super) fn clean_road_fixtures(&mut self) {
        let orig = self.fixtures.clone();
        let n = orig.len();
        let mut keep = vec![true; n];

        let is_lamp_mast = |r: &[i32; 8]| {
            r[0] == r[3] && r[2] == r[5] && r[6] == 12 && material(r[7] as Kind) == STEEL && r[4] - r[1] >= 60
        };
        // Track already-off-road lamps so a snapped road lamp never stacks on top of an existing corner lamp.
        let mut kept_lamps: Vec<(i32, i32)> = orig
            .iter()
            .filter(|r| is_lamp_mast(r) && self.surface(r[0], r[2]).0 & 7 != ROAD)
            .map(|r| (r[0], r[2]))
            .collect();

        let shift_seg = |seg: &mut [i32; 8], dx: i32, dy: i32, dz: i32| {
            seg[0] += dx; seg[3] += dx;
            seg[1] += dy; seg[4] += dy;
            seg[2] += dz; seg[5] += dz;
        };

        for (i, r) in orig.iter().enumerate() {
            if r[0] != r[3] || r[2] != r[5] {
                continue;
            }
            let (ox, oy, oz) = (r[0], r[1], r[2]);
            let dh = r[4] - r[1];
            if dh < 6 || self.surface(ox, oz).0 & 7 != ROAD {
                continue;
            }

            if is_lamp_mast(r) {
                // Street lamp: mast (r=12, STEEL) + arm (r=5 from oy+79) + luminaire head (r=12, LAMP from arm tip).
                let arms: Vec<usize> = (0..n)
                    .filter(|&j| j != i && orig[j][6] == 5 && orig[j][0] == ox && orig[j][1] == oy + 79 && orig[j][2] == oz)
                    .collect();
                let mut heads: Vec<(usize, usize)> = Vec::new();
                for &j in &arms {
                    let a = orig[j];
                    for k in 0..n {
                        if orig[k][6] == 12 && material(orig[k][7] as Kind) == LAMP
                            && orig[k][0] == a[3] && orig[k][1] == a[4] && orig[k][2] == a[5]
                        {
                            heads.push((j, k));
                        }
                    }
                }
                let spot = self.off_road_spot(ox, oz, oy).filter(|&(fx, _, fz)| {
                    !kept_lamps.iter().any(|&(lx, lz)| (lx - fx) * (lx - fx) + (lz - fz) * (lz - fz) <= 25 * 25)
                });
                if let Some((fx, fy, fz)) = spot {
                    kept_lamps.push((fx, fz));
                    self.fixtures[i] = [fx, fy, fz, fx, fy + dh, fz, r[6], r[7]];
                    // Re-aim arm and luminaire back over the carriageway instead of into a building behind the sidewalk.
                    let (vx, vz) = ((ox - fx) as f32, (oz - fz) as f32);
                    let len = (vx * vx + vz * vz).sqrt().max(1.0);
                    let (ux, uz) = (vx / len, vz / len);
                    let (ax2, ay2, az2) = (fx + (13.0 * ux).round() as i32, fy + 85, fz + (13.0 * uz).round() as i32);
                    let (hx2, hz2) = (fx + (18.0 * ux).round() as i32, fz + (18.0 * uz).round() as i32);
                    for &j in &arms {
                        self.fixtures[j] = [fx, fy + 79, fz, ax2, ay2, az2, orig[j][6], orig[j][7]];
                    }
                    for &(_, k) in &heads {
                        self.fixtures[k] = [ax2, ay2, az2, hx2, ay2, hz2, orig[k][6], orig[k][7]];
                    }
                } else {
                    keep[i] = false;
                    for &j in &arms { keep[j] = false; }
                    for &(_, k) in &heads { keep[k] = false; }
                }
            } else if r[6] == 5 && dh >= 20 {
                // Stop sign: post (r=5) + horizontal octagon bars (r=5) around its top.
                let bars: Vec<usize> = (0..n)
                    .filter(|&j| {
                        j != i && orig[j][6] == 5
                            && (orig[j][0] != orig[j][3] || orig[j][2] != orig[j][5])
                            && ((orig[j][0] + orig[j][3]) / 2 - ox).abs() <= 4
                            && ((orig[j][2] + orig[j][5]) / 2 - oz).abs() <= 4
                            && orig[j][1] >= oy && orig[j][1] <= r[4] + 4
                    })
                    .collect();
                if let Some((fx, fy, fz)) = self.off_road_spot(ox, oz, oy) {
                    let (dx, dy, dz) = (fx - ox, fy - oy, fz - oz);
                    shift_seg(&mut self.fixtures[i], dx, dy, dz);
                    for j in bars { shift_seg(&mut self.fixtures[j], dx, dy, dz); }
                } else {
                    keep[i] = false;
                    for j in bars { keep[j] = false; }
                }
            } else if r[6] == 15 && dh == 7 {
                // Fire hydrant: body (r=15, dh=7) + cross nozzles (r=10 at oy+4) + cap (r=12 at oy+7..oy+8).
                let parts: Vec<usize> = (0..n)
                    .filter(|&j| {
                        j != i && (
                            (orig[j][6] == 10 && orig[j][1] == oy + 4 && orig[j][4] == oy + 4
                                && (orig[j][0] + orig[j][3]) / 2 == ox && orig[j][2] == oz && orig[j][5] == oz)
                            || (orig[j][6] == 12 && orig[j][0] == ox && orig[j][3] == ox
                                && orig[j][2] == oz && orig[j][5] == oz && orig[j][1] == oy + 7 && orig[j][4] == oy + 8)
                        )
                    })
                    .collect();
                if let Some((fx, fy, fz)) = self.off_road_spot(ox, oz, oy) {
                    let (dx, dy, dz) = (fx - ox, fy - oy, fz - oz);
                    shift_seg(&mut self.fixtures[i], dx, dy, dz);
                    for j in parts { shift_seg(&mut self.fixtures[j], dx, dy, dz); }
                } else {
                    keep[i] = false;
                    for j in parts { keep[j] = false; }
                }
            } else if r[6] == 16 && dh >= 60 {
                // Utility pole (OSM pole / metalPole): mast (r=16, dh=96) + crossarm (r=8 at oy+88).
                let cross: Vec<usize> = (0..n)
                    .filter(|&j| {
                        j != i && orig[j][6] == 8 && orig[j][1] == oy + 88 && orig[j][4] == oy + 88
                            && ((orig[j][0] + orig[j][3]) / 2 - ox).abs() <= 1
                            && ((orig[j][2] + orig[j][5]) / 2 - oz).abs() <= 1
                    })
                    .collect();
                if let Some((fx, fy, fz)) = self.off_road_spot(ox, oz, oy) {
                    let (dx, dy, dz) = (fx - ox, fy - oy, fz - oz);
                    shift_seg(&mut self.fixtures[i], dx, dy, dz);
                    for j in cross { shift_seg(&mut self.fixtures[j], dx, dy, dz); }
                } else {
                    keep[i] = false;
                    for j in cross { keep[j] = false; }
                }
            } else if r[6] == 14 && material(r[7] as Kind) == WOOD && dh >= 40 {
                // Sensed pole (r=14, WOOD) + attached overhead span wire endpoints (r=3 at top-4).
                let attach = (ox, r[4] - 4, oz);
                if let Some((fx, fy, fz)) = self.off_road_spot(ox, oz, oy) {
                    let (dx, dy, dz) = (fx - ox, fy - oy, fz - oz);
                    shift_seg(&mut self.fixtures[i], dx, dy, dz);
                    for j in 0..n {
                        if orig[j][6] == 3 {
                            if (orig[j][0], orig[j][1], orig[j][2]) == attach {
                                self.fixtures[j][0] += dx;
                                self.fixtures[j][1] += dy;
                                self.fixtures[j][2] += dz;
                            }
                            if (orig[j][3], orig[j][4], orig[j][5]) == attach {
                                self.fixtures[j][3] += dx;
                                self.fixtures[j][4] += dy;
                                self.fixtures[j][5] += dz;
                            }
                        }
                    }
                } else {
                    keep[i] = false;
                    for j in 0..n {
                        if orig[j][6] == 3
                            && ((orig[j][0], orig[j][1], orig[j][2]) == attach
                                || (orig[j][3], orig[j][4], orig[j][5]) == attach)
                        {
                            keep[j] = false;
                        }
                    }
                }
            }
        }

        let mut idx = 0usize;
        self.fixtures.retain(|_| {
            let k = keep[idx];
            idx += 1;
            k
        });
    }
}

/// What a column of the Bay holds, in one pack's knowledge: asked cell by cell with `kind_at`.
#[derive(Clone, Copy)]
pub(super) struct FixtureSpan {
    pub(super) low: i32,
    pub(super) high: i32,
    pub(super) rod: [i32; 8],
}

/// How high over the ground under it an aerial cable is drawn at the least (cells): every wire the bake lays is 5.4 m
/// up or more (`street_furniture.py`: trolley 5.7 m, utility 8.6 m, a span from a pole's top), so lower is a span
/// between poles whose measured tops were short, or a straight stretch cut by the hill it crosses. (#255: a trolley
/// wire on Columbus Ave came down to 1.8 m and read as running into the street.)
pub(super) const CABLE_CLEAR: i32 = 45;

/// The cells a rod fills in one column of a world made of cells `size` wide, if it passes through it.
pub(super) fn rod_span(r: [i32; 8], x: i32, z: i32, size: i32) -> Option<FixtureSpan> {
    let cable = r[6] <= 3;
    // Thin aerial cables stop at L2 (size <= 4); lamp masts/poles (r[6] > 3) stay visible through L3 (size = 8).
    if size > 4 && cable { return None; }
    let (dx,dz) = ((r[3]-r[0]) as f32,(r[5]-r[2]) as f32);
    let middle = to_middle(size);
    let (ux,uz) = ((x-r[0]) as f32 + middle,(z-r[2]) as f32 + middle);
    let length = dx*dx+dz*dz;
    let t = if length > 0.0 { ((ux*dx+uz*dz)/length).clamp(0.0,1.0) } else { 0.0 };
    // Thin aerial cables (<= 3 cm radius) are rasterized into fine subcell blocks at L0..L2 (size <= 4):
    // 2.5 cm subcells at L0 (shift 2) and L1 (shift 3), and 5 cm subcells at L2 (shift 3), so overhead
    // trolley/utility wires continue down the street instead of vanishing at the L0 boundary (#154).
    let cable_step = if size == 1 { 0.25 } else { size as f32 / 8.0 };
    let cable_rad = (r[6] as f32 / 10.0).min(0.18).max(cable_step * 0.72);
    // A cell is in a rod when its middle is within the rod's radius, and never less than the 0.71 of a cell
    // that keeps a thin one whole at any slant. Added to the radius, it made a stop sign's plate a red box
    // 1 m across and 24 cm deep and every lamp's mast 38 cm thick (#450).
    let rad = if cable { cable_rad + size as f32 * 0.71 } else { (r[6] as f32 / 10.0).max(size as f32 * 0.71) };
    let far = (ux-dx*t).powi(2)+(uz-dz*t).powi(2);
    if far > rad*rad { return None; }
    let height = |v:f32| r[1] as f32 + v*(r[4]-r[1]) as f32;
    let reach = if length>0.0 { ((rad*rad-far)/length).sqrt() } else { 1.0 };
    let a = height((t-reach).max(0.0));
    let b = height((t+reach).min(1.0));
    Some(FixtureSpan { low: (a.min(b)-rad).floor() as i32, high: (a.max(b)+rad).floor() as i32, rod: r })
}

/// Leaves out of a column's thin cables whatever of them is under `CABLE_CLEAR` over its ground `g`.
pub(super) fn clear_cables(fixtures: &mut Vec<FixtureSpan>, g: i32) {
    fixtures.retain_mut(|f| {
        if f.rod[6] > 3 {
            return true;
        }
        f.low = f.low.max(g + CABLE_CLEAR);
        f.low <= f.high
    });
}

impl FixtureSpan {
    // Rasterize a cable at 2.5 cm inside one L0 column (thin wrapper over `cable_rows_lod`).
    #[cfg(test)]
    pub(super) fn cable_rows(&self, x: i32, z: i32, floor: i32, rows: &mut Vec<Run>) {
        self.cable_rows_lod(x, z, floor, 0, [0, 0, 0], rows);
    }

    // Rasterize a cable into fine subcell runs in sector-cell coordinates for LOD `k` (0..=2):
    // L0 uses 4^3 subcells (2.5 cm), L1 uses 8^3 subcells (2.5 cm), and L2 uses 8^3 subcells (5.0 cm).
    // Relative coordinates retain sub-centimetre precision far from the engine origin (#129, #154).
    pub(super) fn cable_rows_lod(&self, cell_x: i32, cell_z: i32, sector_low_y: i32, k: u32, origin: [i32; 3], rows: &mut Vec<Run>) {
        let r = self.rod;
        let dx = (r[3] - r[0]) as f32;
        let dy = (r[4] - r[1]) as f32;
        let dz = (r[5] - r[2]) as f32;
        let shift = if k == 0 { 2u32 } else { 3u32 };
        let per = 1i32 << shift;
        let step = (1 << k) as f32 / per as f32;
        // One subcell thick: in each slice of subcells across the cable's main axis, the one subcell the cable's
        // line passes through, and no other. Every slice has exactly one, so the line is whole (each subcell meets
        // the next at a face, an edge or a corner) at any slant, and 2.5 cm wide at L0/L1 (5 cm at L2). (#255: every
        // subcell within 1.8 cm of the line drew a trolley wire two subcells thick, a black rope over the street.)
        let d = [dx, dy, dz];
        let main = if dx.abs() >= dy.abs() && dx.abs() >= dz.abs() { 0 } else if dy.abs() >= dz.abs() { 1 } else { 2 };
        if d[main].abs() < 1e-6 {
            return;
        }
        let half = step * 0.5;
        let reach = half / d[main].abs();
        let seg_y_min = r[1].min(r[4]) as f32 - step;
        let seg_y_max = r[1].max(r[4]) as f32 + step;
        let cy_start = (((self.low - origin[1]) >> k) - sector_low_y).max(0);
        let cy_end = (((self.high - origin[1]) >> k) - sector_low_y).min(SIDE as i32 - 1);
        let wx = (cell_x << k) + origin[0];
        let wz = (cell_z << k) + origin[2];
        for cy in cy_start..=cy_end {
            let cell_y = sector_low_y + cy;
            let wy = (cell_y << k) + origin[1];
            for sy in 0..per {
                let wy_s = wy as f32 + (sy as f32 + 0.5) * step;
                if wy_s < seg_y_min || wy_s > seg_y_max {
                    continue;
                }
                let uy = wy_s - r[1] as f32;
                for sz in 0..per {
                    let uz = (wz - r[2]) as f32 + (sz as f32 + 0.5) * step;
                    let (mut first, mut end) = (per, 0);
                    for sx in 0..per {
                        let ux = (wx - r[0]) as f32 + (sx as f32 + 0.5) * step;
                        let u = [ux, uy, uz];
                        let t = u[main] / d[main];
                        if t < -reach || t > 1.0 + reach {
                            continue;
                        }
                        let off = |a: usize| u[a] - t * d[a];
                        if (0..3).all(|a| a == main || (off(a) > -half && off(a) <= half)) {
                            first = first.min(sx);
                            end = sx + 1;
                        }
                    }
                    if first < end {
                        rows.push(Run {
                            x0: cell_x * per + first,
                            x1: cell_x * per + end,
                            y: cell_y * per + sy,
                            z: cell_z * per + sz,
                            kind: r[7] as Kind,
                        });
                    }
                }
            }
        }
    }
}

#[derive(Clone, Copy)]
pub(super) enum CurbLine { Survey, Raster, Divider, Bank }

#[derive(Clone, Copy)]
pub(super) struct CurbCarve {
    pub(super) base_top4: i32,
    pub(super) pave_top4: i32,
    pub(super) road_kind: Kind,
    pub(super) pave_kind: Kind,
    pub(super) pack_idx: u16,
    pub(super) edge: CurbLine,
}

pub(super) struct OwnedColumn {
    pub(super) g: i32,
    pub(super) road_top4: Option<i32>,
    pub(super) ground: Kind,
    pub(super) kerb: i32,
    pub(super) curb: Option<CurbCarve>,
    /// L1 keeps the heights of the four corresponding L0 columns, in 5 cm units.
    pub(super) graded: Option<[i32; 4]>,
    pub(super) what: OwnedWhat,
    pub(super) fixtures: Vec<FixtureSpan>,
    pub(super) heroes: [Option<(Hero, f32, f32)>; 2],
    pub(super) hero_n: u8,
    pub(super) bridges: ColumnBridges,
}

#[derive(Clone, Copy)]
pub(super) struct PalmFrondHit {
    pub(super) lo: i16,
    pub(super) hi: i16,
    pub(super) colour: u8,
}

#[derive(Clone, Copy)]
pub(super) struct PalmColumn {
    pub(super) top: i32,
    pub(super) base_g: i32,
    pub(super) trunk_lo: i16,
    pub(super) trunk_hi: i16,
    pub(super) shaft_lo: i16,
    pub(super) fronds: [PalmFrondHit; 3],
    pub(super) frond_n: u8,
    pub(super) is_fan: bool,
}

impl PalmColumn {
    #[inline]
    pub(super) fn clip_below(mut self, cap: i32) -> Option<Self> {
        if cap <= self.base_g + 6 {
            return None;
        }
        let mut foot = if self.trunk_hi >= self.trunk_lo { self.trunk_lo as i32 } else { i32::MAX };
        for f in &self.fronds[..self.frond_n as usize] {
            foot = foot.min(f.lo as i32);
        }
        if foot >= cap {
            return None;
        }
        if self.trunk_hi >= self.trunk_lo && self.trunk_hi as i32 > cap {
            self.trunk_hi = cap as i16;
        }
        let mut kept = 0usize;
        for idx in 0..self.frond_n as usize {
            let mut f = self.fronds[idx];
            if (f.lo as i32) <= cap {
                f.hi = (f.hi as i32).min(cap) as i16;
                self.fronds[kept] = f;
                kept += 1;
            }
        }
        self.frond_n = kept as u8;
        if self.trunk_hi < self.trunk_lo && self.frond_n == 0 {
            return None;
        }
        self.top = self.top.min(cap);
        Some(self)
    }
}

#[derive(Clone, Copy)]
pub(super) enum TreeWhat {
    Crown { foot: i32, top: i32, lower: Option<[i32; 2]>, trunk: Option<[i32; 2]>, tint: u8, edge: f32 },
    Palm(PalmColumn),
}

/// After clipping, a stem can outlast the upper crown. Keep the remaining
/// leaf interval separate from the highest occupied cell.
#[inline]
pub(super) fn crown_top(leaf_top: i32, trunk: Option<[i32; 2]>) -> i32 {
    trunk.map_or(leaf_top, |[_, end]| leaf_top.max(end))
}

impl TreeWhat {
    pub(super) fn top(self) -> i32 {
        match self { Self::Crown { top, trunk, .. } => crown_top(top, trunk), Self::Palm(p) => p.top }
    }

    // The same bridge clearance applies to trees beside a bay and in open space.
    pub(super) fn clipped(self, bridges: &ColumnBridges, g: i32) -> Option<Self> {
        if !bridges.has_deck() { return Some(self); }
        let cap = bridges.lowest_soffit_above(g)? - 4;
        match self {
            Self::Palm(p) => p.clip_below(cap).map(Self::Palm),
            Self::Crown { foot, top, lower, trunk, tint, edge } => {
                let clip = |[a, b]: [i32; 2]| (a <= b.min(cap)).then_some([a, b.min(cap)]);
                let trunk = trunk.and_then(clip);
                let lower = lower.and_then(clip);
                let (foot, top, lower) = if let Some([a, b]) = clip([foot, top]) {
                    (a, b, lower)
                } else if let Some([a, b]) = lower {
                    (a, b, None)
                } else {
                    let end = trunk?[1];
                    (end + 1, end, None)
                };
                Some(Self::Crown { foot, top, lower, trunk, tint, edge })
            }
        }
    }
}

pub(super) enum OwnedWhat {
    Open,
    In(usize, usize, Probe, RoofColumn, bool),
    By(usize, usize, Probe, i32, bool, Option<TreeWhat>),
    Crown { foot: i32, top: i32, lower: Option<[i32; 2]>, trunk: Option<[i32; 2]>, tint: u8, edge: f32 },
    Palm(PalmColumn),
    Mass(i32, u8, Kind),
}

impl OwnedColumn {
    #[inline]
    pub(super) fn as_column<'a>(&self, packs: &'a [Pack]) -> Column<'a> {
        let what = match self.what {
            OwnedWhat::Open => What::Open,
            OwnedWhat::In(pi, bi, probe, roof, skybridge) =>
                What::In(&packs[pi].buildings[bi], probe, roof, skybridge),
            OwnedWhat::By(pi, bi, probe, roof, stepped, tree) => What::By(&packs[pi].buildings[bi], probe, roof, stepped, tree),
            OwnedWhat::Crown { foot, top, lower, trunk, tint, edge } => What::Crown { foot, top, lower, trunk, tint, edge },
            OwnedWhat::Palm(palm) => What::Palm(palm),
            OwnedWhat::Mass(roof, tint, wall) => What::Mass(roof, tint, wall),
        };
        Column {
            g: self.g,
            road_top4: self.road_top4,
            ground: self.ground,
            kerb: self.kerb,
            what,
            fixtures: Vec::new(),
            heroes: self.heroes,
            hero_n: self.hero_n,
            bridges: self.bridges,
        }
    }

    /// The column `c` that single reads worked out (`column_for_min_y`), held by its buildings' numbers. None if one is of no pack here.
    fn of(packs: &[Pack], c: Column) -> Option<Self> {
        let number = |b: &Building| packs.iter().enumerate().find_map(|(pi, p)| {
            let all = p.buildings.as_ptr_range();
            let at = std::ptr::from_ref(b);
            all.contains(&at).then(|| (pi, (at.addr() - all.start.addr()) / std::mem::size_of::<Building>()))
        });
        let what = match c.what {
            What::Open => OwnedWhat::Open,
            What::In(b, probe, roof, skybridge) => {
                let (pi, bi) = number(b)?;
                OwnedWhat::In(pi, bi, probe, roof, skybridge)
            }
            What::By(b, probe, roof, stepped, tree) => {
                let (pi, bi) = number(b)?;
                OwnedWhat::By(pi, bi, probe, roof, stepped, tree)
            }
            What::Crown { foot, top, lower, trunk, tint, edge } => OwnedWhat::Crown { foot, top, lower, trunk, tint, edge },
            What::Palm(palm) => OwnedWhat::Palm(palm),
            What::Mass(roof, tint, wall) => OwnedWhat::Mass(roof, tint, wall),
        };
        // (What only the sector maker grades by, `curb` and `graded`, no single read asks for.)
        Some(Self { g: c.g, road_top4: c.road_top4, ground: c.ground, kerb: c.kerb, curb: None, graded: None, what, fixtures: c.fixtures, heroes: c.heroes, hero_n: c.hero_n, bridges: c.bridges })
    }
}

/// A column kept for single reads, as of one pack generation (`with_kept_column`).
pub(super) struct KeptColumn {
    x: i32,
    z: i32,
    epoch: u32,
    /// Worked out without its kerb: good for reads that do not need one.
    skipped_kerbs: bool,
    column: OwnedColumn,
}

/// How many columns are kept (about 0.8 MB once any is asked for): the drive camera's rays and the traffic about it cross
/// some hundreds beside walls and under trees each frame, most of them the last frame's.
/// The smaller phone working set keeps half as many. Both counts are powers of two.
const KEPT_COLUMNS: usize = 2048;

/// `column_for_min_y` for one cell or a few of a column, kept and used again (#2590). `cell_cache` knows the very cells it
/// was asked for; a ray that comes by a little higher in the next frame met the same wall at other cells, and each of them
/// worked out the whole column anew: its kerbs, its building's nearest wall, its roof and its fixtures.
fn with_kept_column<R>(packs: &[Pack], x: i32, z: i32, y: Option<i32>, epoch: u32, read: impl FnOnce(&Column, bool) -> R) -> R {
    STATE.with(|st| {
        let mut kept = st.kept_columns.borrow_mut();
        if kept.is_empty() {
            let count = if st.reuse_packs.get() { KEPT_COLUMNS / 2 } else { KEPT_COLUMNS };
            kept.resize_with(count, || None);
        }
        let at = (x.wrapping_mul(73856093) ^ z.wrapping_mul(19349663)) as usize & (kept.len() - 1);
        let slot = &mut kept[at];
        let good = slot.as_ref().is_some_and(|k| {
            k.epoch == epoch && k.x == x && k.z == z
                // (The very terms `column_for_min_y` leaves the kerb out on.)
                && (!k.skipped_kerbs || y.is_some_and(|y| y > k.column.g + 1 && pick(packs, x, z, 1).is_some_and(|p| p.stems.is_empty() || !p.has_stem_near(x, z, y))))
        });
        if !good {
            let (c, skipped_kerbs) = column_for_min_y(packs, x, z, 1, y);
            let read = read(&c, skipped_kerbs);
            *slot = OwnedColumn::of(packs, c).map(|column| KeptColumn { x, z, epoch, skipped_kerbs, column });
            return read;
        }
        let Some(k) = slot else { unreachable!() };
        let mut c = k.column.as_column(packs);
        // (Its fixtures are lent and given back, not copied.)
        c.fixtures = std::mem::take(&mut k.column.fixtures);
        let read = read(&c, k.skipped_kerbs);
        k.column.fixtures = c.fixtures;
        read
    })
}

/// Resolves `> 2` conservative-reach hero candidates at one column down to at most two by actual
/// presence (`landmarks::column_presence`), without building houses outside conservative reach.
/// Higher presence wins (3: authored landmark or solid house geometry > 2: lot interior air / fine
/// trim > 1: street clearing; 0: excluded). Ties keep the first two in ascending `BayState::heroes` order.
fn select_column_heroes(candidates: &[(Hero, f32, f32)], size: i32) -> ([Option<(Hero, f32, f32)>; 2], u8) {
    let s_m = size as f32 * 0.1;
    let mut best = [(0u8, usize::MAX); 2];
    let mut kept = 0usize;
    for (i, &(h, u, w)) in candidates.iter().enumerate() {
        let tier = landmarks::column_presence(h.sort, u, w, s_m);
        if tier == 0 {
            continue;
        }
        if kept < 2 {
            best[kept] = (tier, i);
            kept += 1;
        } else {
            let worst = if best[0].0 < best[1].0 || (best[0].0 == best[1].0 && best[0].1 > best[1].1) {
                0
            } else {
                1
            };
            if tier > best[worst].0 {
                best[worst] = (tier, i);
            }
        }
        if kept == 2 && best[0].0 == 3 && best[1].0 == 3 {
            break;
        }
    }
    if kept == 2 && best[0].1 > best[1].1 {
        best.swap(0, 1);
    }
    let mut out = [None, None];
    for slot in 0..kept {
        out[slot] = Some(candidates[best[slot].1]);
    }
    (out, kept as u8)
}

/// Direct-mapped per-sector cache of broadleaf trunk erasure checks (`tree_what`), avoiding repeated `heroes_at`
/// calls across the ~200 crown columns sharing the same trunk.
pub(super) struct TrunkEraseCache {
    slots: [(i32, i32, u8); 64],
}

impl TrunkEraseCache {
    #[inline]
    pub(super) const fn new() -> Self {
        Self { slots: [(0, 0, 0); 64] }
    }

    fn get_or_insert(&mut self, tx: i32, tz: i32, compute: impl FnOnce() -> bool) -> bool {
        let slot = ((tx.wrapping_mul(73856093) ^ tz.wrapping_mul(19349663)) as usize) & 63;
        let e = self.slots[slot];
        if e.2 != 0 && e.0 == tx && e.1 == tz {
            return e.2 == 2;
        }
        let res = compute();
        self.slots[slot] = (tx, tz, if res { 2 } else { 1 });
        res
    }
}

/// 8×8 bucketed spatial grid of heroes touching one 64×64 sector, with pre-fetched reaches so per-column lookups
/// scan only 0–3 nearby heroes with zero `REGISTRY` borrows.
pub(super) struct SectorHeroGrid {
    heroes: Vec<(Hero, [f32; 6])>,
    starts: [u32; 65],
    entries: Vec<u16>,
}

impl SectorHeroGrid {
    pub(super) fn build(raw: &[Hero], x_min: i32, z_min: i32, k: u32) -> Self {
        if raw.is_empty() {
            return Self { heroes: Vec::new(), starts: [0; 65], entries: Vec::new() };
        }
        let size = 1i32 << k;
        let mut reaches = Vec::with_capacity(raw.len());
        landmarks::reaches_into(raw.iter().map(|h| h.sort), &mut reaches);
        let mut heroes = Vec::with_capacity(raw.len());
        for (h, r) in raw.iter().zip(reaches) {
            let Some(r) = r else { continue };
            let cx0 = ((h.low[0] - x_min + size - 1) >> k).max(0);
            let cx1 = ((h.high[0] - x_min) >> k).min(SIDE as i32 - 1);
            let cz0 = ((h.low[1] - z_min + size - 1) >> k).max(0);
            let cz1 = ((h.high[1] - z_min) >> k).min(SIDE as i32 - 1);
            if cx0 <= cx1 && cz0 <= cz1 {
                heroes.push((*h, r));
            }
        }
        if heroes.len() <= 8 || heroes.len() > u16::MAX as usize {
            return Self { heroes, starts: [0; 65], entries: Vec::new() };
        }
        let mut counts = [0u32; 64];
        for (h, _) in &heroes {
            let cx0 = ((h.low[0] - x_min + size - 1) >> k).max(0);
            let cx1 = ((h.high[0] - x_min) >> k).min(SIDE as i32 - 1);
            let cz0 = ((h.low[1] - z_min + size - 1) >> k).max(0);
            let cz1 = ((h.high[1] - z_min) >> k).min(SIDE as i32 - 1);
            for gz in (cz0 >> 3)..=(cz1 >> 3) {
                for gx in (cx0 >> 3)..=(cx1 >> 3) {
                    counts[(gz * 8 + gx) as usize] += 1;
                }
            }
        }
        let mut starts = [0u32; 65];
        let mut cursor = 0u32;
        for b in 0..64 {
            starts[b] = cursor;
            cursor += counts[b];
        }
        starts[64] = cursor;
        let mut entries = vec![0u16; cursor as usize];
        let mut write = [0u32; 64];
        write.copy_from_slice(&starts[..64]);
        for (hi, (h, _)) in heroes.iter().enumerate() {
            let cx0 = ((h.low[0] - x_min + size - 1) >> k).max(0);
            let cx1 = ((h.high[0] - x_min) >> k).min(SIDE as i32 - 1);
            let cz0 = ((h.low[1] - z_min + size - 1) >> k).max(0);
            let cz1 = ((h.high[1] - z_min) >> k).min(SIDE as i32 - 1);
            for gz in (cz0 >> 3)..=(cz1 >> 3) {
                for gx in (cx0 >> 3)..=(cx1 >> 3) {
                    let b = (gz * 8 + gx) as usize;
                    entries[write[b] as usize] = hi as u16;
                    write[b] += 1;
                }
            }
        }
        Self { heroes, starts, entries }
    }

    pub(super) fn at_col(&self, cx: usize, cz: usize, x: i32, z: i32, size: i32) -> ([Option<(Hero, f32, f32)>; 2], u8) {
        if self.heroes.is_empty() {
            return ([None, None], 0);
        }
        const INLINE_CAP: usize = 8;
        let mut inline = [None; INLINE_CAP];
        let mut overflow: Vec<(Hero, f32, f32)> = Vec::new();
        let mut n = 0usize;
        let half = to_middle(size);
        let mut check = |h: &Hero, r: &[f32; 6]| {
            if x < h.low[0] || z < h.low[1] || x > h.high[0] || z > h.high[1] {
                return;
            }
            let (u, w) = h.local(x, z, half);
            if u >= r[0] && u < r[3] && w >= r[2] && w < r[5] {
                if n < INLINE_CAP {
                    inline[n] = Some((*h, u, w));
                } else {
                    if overflow.is_empty() {
                        overflow.reserve(INLINE_CAP * 2);
                        for entry in inline.iter().flatten() {
                            overflow.push(*entry);
                        }
                    }
                    overflow.push((*h, u, w));
                }
                n += 1;
            }
        };
        if self.entries.is_empty() {
            for (h, r) in &self.heroes {
                check(h, r);
            }
        } else {
            let b = (cz >> 3) * 8 + (cx >> 3);
            let slice = &self.entries[self.starts[b] as usize..self.starts[b + 1] as usize];
            for &hi in slice {
                let (h, r) = &self.heroes[hi as usize];
                check(h, r);
            }
        }
        if n <= 2 {
            return ([inline[0], inline[1]], n as u8);
        }
        if !overflow.is_empty() {
            return select_column_heroes(&overflow, size);
        }
        let mut stack = [(self.heroes[0].0, 0.0f32, 0.0f32); INLINE_CAP];
        for i in 0..n {
            stack[i] = inline[i].unwrap();
        }
        select_column_heroes(&stack[..n], size)
    }
}

#[inline]
pub(super) fn heroes_from_slice(heroes: &[Hero], x: i32, z: i32, size: i32) -> ([Option<(Hero, f32, f32)>; 2], u8) {
    if heroes.is_empty() {
        return ([None, None], 0);
    }
    const INLINE_CAP: usize = 8;
    let mut inline = [None; INLINE_CAP];
    let mut overflow: Vec<(Hero, f32, f32)> = Vec::new();
    let mut n = 0usize;
    let half = to_middle(size);
    for h in heroes {
        if x < h.low[0] || z < h.low[1] || x > h.high[0] || z > h.high[1] {
            continue;
        }
        let (u, w) = h.local(x, z, half);
        let Some(r) = landmarks::reach(h.sort) else { continue };
        if u >= r[0] && u < r[3] && w >= r[2] && w < r[5] {
            if n < INLINE_CAP {
                inline[n] = Some((*h, u, w));
            } else {
                if overflow.is_empty() {
                    overflow.reserve(INLINE_CAP * 2);
                    for entry in inline.iter().flatten() {
                        overflow.push(*entry);
                    }
                }
                overflow.push((*h, u, w));
            }
            n += 1;
        }
    }
    if n <= 2 {
        return ([inline[0], inline[1]], n as u8);
    }
    if !overflow.is_empty() {
        return select_column_heroes(&overflow, size);
    }
    let mut stack = [(heroes[0], 0.0f32, 0.0f32); INLINE_CAP];
    for i in 0..n {
        stack[i] = inline[i].unwrap();
    }
    select_column_heroes(&stack[..n], size)
}

/// Reclassify steep unpaved ground slopes so:
/// - Within motorway viaduct corridors (`near_motorway`), sheer cut-slopes (>45% DEM slope) render as weathered
///   architectural concrete retaining walls instead of melted asphalt or glaring white yard concrete (#228).
/// - On residential / park-border steep bare `YARD` lots (>19% DEM slope, `slope_sq > 0.0361`, unkerbed),
///   sloped unpaved hillside parcels render as vegetated San Francisco hillside turf (`GRASS`) — or sheer natural
///   stone (`ROCK`) above 110% grade — instead of bare grey concrete rubble piles (#868), while flat courtyards,
///   plazas, sidewalks, stairs, and streets remain untouched.
#[inline]
pub(super) fn apply_steep_slope(p: &Pack, x: i32, z: i32, class: u8, kerb_sdf: Option<f32>, near_motorway: bool, ground: &mut Kind, kerb: &mut i32) {
    let slope_sq = p.ground_slope_sq(x, z);
    if (class & 7) == YARD && p.in_parking_lot(x, z) && slope_sq <= crate::place_rules::PARKING_MAX_SLOPE_SQ {
        return;
    }
    if !near_motorway {
        if (class & 7) == YARD && kerb_sdf.is_none() && slope_sq > 0.0361 {
            *ground = if slope_sq > 1.21 {
                kind(ROCK, grey(9))
            } else {
                kind(GRASS, grass_tint(OWN))
            };
            *kerb = 0;
        }
        return;
    }
    if slope_sq > 0.2025 {
        match class & 7 {
            ROAD if kerb_sdf.is_none() => {
                *ground = kind(CONCRETE, grey(7));
                *kerb = 0;
                return;
            }
            YARD | PAVEMENT if kerb_sdf.is_none() && slope_sq > 0.2304 => {
                *ground = kind(CONCRETE, grey(6));
                *kerb = 0;
                return;
            }
            _ => {}
        }
    }
    // The lots under and beside a motorway are weathered shoulder concrete, all of one grey. Told by what lies 3.5 m and
    // 7 m off in eight directions, one lot came out in diagonal stripes of two greys (#2580).
    if (class & 7) == YARD && kerb_sdf.is_none() && p.tstep > 0 && p.tstep <= 10 {
        if slope_sq > 0.0361 {
            *ground = kind(GRASS, grass_tint(OWN));
            *kerb = 0;
        } else {
            *ground = kind(CONCRETE, grey(8));
        }
    }
}

// Constrain the four edges of the footprint, sharing each correction
// between both samples. A one-sided clamp shifts a survey jump into the
// next cell. Ordinary grades keep all four measured heights.
pub(super) fn grade_samples([nw, n, w, c]: [f32; 4]) -> [f32; 4] {
    let limit = |a: f32, b: f32| {
        let d = b - a;
        let shift = (d - d.clamp(-0.4, 0.4)) * 0.5;
        (a + shift, b - shift)
    };
    let (nw, n) = limit(nw, n);
    let (w, se) = limit(w, c);
    let (nw, w) = limit(nw, w);
    let (n, se) = limit(n, se);
    // Never move the footprint out of its supported vertical band.
    let offset = (se - c).clamp(-0.4, 0.4) - (se - c);
    [nw + offset, n + offset, w + offset, se + offset]
}

pub(super) fn owned_column(packs: &[Pack], pack_indices: &[usize], heroes_slice: &[Hero], marks: &[[i32; 4]], kerbs: &[KerbEval], bridges_slice: &[BridgeSegEval], piers_slice: &[BridgePier], near_motorway: bool, x: i32, z: i32, size: i32, least: i32) -> OwnedColumn {
    let (heroes, hero_n) = heroes_from_slice(heroes_slice, x, z, size);
    owned_column_with_heroes(packs, pack_indices, heroes, hero_n, marks, kerbs, bridges_slice, piers_slice, near_motorway, x, z, size, least, None)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn owned_column_with_heroes(
    packs: &[Pack],
    pack_indices: &[usize],
    heroes: [Option<(Hero, f32, f32)>; 2],
    hero_n: u8,
    marks: &[[i32; 4]],
    kerbs: &[KerbEval],
    bridges_slice: &[BridgeSegEval],
    piers_slice: &[BridgePier],
    near_motorway: bool,
    x: i32,
    z: i32,
    size: i32,
    least: i32,
    mut trunk_cache: Option<&mut TrunkEraseCache>,
) -> OwnedColumn {
    let half = to_middle(size);
    let mut bridges = bridges::eval_slice(bridges_slice, piers_slice, x as f32 + half, z as f32 + half, size);
    let picked = pack_indices.iter().copied().find(|&pi| packs[pi].gstep >= least && packs[pi].holds(x, z))
        .or_else(|| pack_indices.iter().copied().find(|&pi| packs[pi].holds(x, z)));
    let Some(pi) = picked else {
        return OwnedColumn { g: BED, road_top4: None, ground: kind(SAND, OWN), kerb: 0, curb: None, graded: None, fixtures: Vec::new(), what: OwnedWhat::Open, heroes, hero_n, bridges };
    };
    let p = &packs[pi];
    let tread = tread_ground(&heroes[..hero_n as usize]);
    let ground_height = tread.unwrap_or_else(|| {
        let base = p.ground_height(x, z);
        apron_cap_ground(p, x, z, &heroes[..hero_n as usize]).map_or(base, |cap| base.min(cap))
    });
    let g = p.ground_cells(x, z, ground_height);
    // A grounded ramp-in tail lies on the road it lands on (#2265): the ground's top as `road_top4` reads it.
    let here4 = ((ground_height + 1.0) * 4.0).round() as i32;
    bridges.yield_to_ground(x, z, |qx, qz| if (qx, qz) == (x, z) { here4 } else { ((p.ground_height(qx, qz) + 1.0) * 4.0).round() as i32 });
    let raw_sdf = p.resolve_kerb_slice(kerbs, x, z);
    let (mut class, tint, kerb_sdf) = p.surface_with_kerbs(x, z, raw_sdf);
    if class & 7 == ROAD && heroes[..hero_n as usize].iter().flatten().any(|(h, u, w)| {
        h.sort < landmarks::HOUSES && landmarks::draped_road(h.sort, *u, *w, (g - h.at[1]) as f32 * 0.1)
    }) {
        class = GRASS_HERE;
    }
    class = pave_lot_margin(p, x, z, class, &heroes[..hero_n as usize]);
    let graphed = class & 7 == ROAD && marks.iter().any(|c| x >= c[0] && z >= c[1] && x < c[2] && z < c[3]);
    if graphed { class &= !96; }
    // Every road cell uses the city's single asphalt grey (`MEASURED_ASPHALT`), including unmeasured aerial cells
    // under cars/shadows/foliage that previously fell back to dark `OWN` and left dark blotches across lanes (#1114).
    let (mut ground, mut kerb) = match class & 7 {
        _ if tread.is_some() => (landmarks::LAID, 0),
        ROAD if class & 64 != 0 => (kind(STEEL, grey(8)), 0),
        ROAD if class & 32 != 0 => (kind(CONCRETE, grey(1)), 0),
        ROAD => (kind(ASPHALT, MEASURED_ASPHALT), 0),
        // Ignore raster cutout flags. Only surveyed openings interrupt the curb.
        PAVEMENT => (p.paving_kind(x, z, class), 1),
        GRASS_HERE => (kind(GRASS, grass_tint(OWN)), 0),
        WATER_HERE if g > 4 => (kind(WATER, colour(13, 5)), 0),
        WATER_HERE => (kind(SAND, OWN), 0),
        YARD => (p.yard_kind(x, z, tint, size), 0),
        _ => (kind(EARTH, OWN), 0),
    };
    if tread.is_none() && hero_n == 0 {
        apply_steep_slope(p, x, z, class, kerb_sdf, near_motorway, &mut ground, &mut kerb);
    }
    let mut tree = || p.tree_what_cached(&heroes, x, z, g, size, class, tint, trunk_cache.as_deref_mut()).and_then(|t| t.clipped(&bridges, g));
    let vegetation = |tree| match tree {
        Some(TreeWhat::Crown { foot, top, lower, trunk, tint, edge }) => OwnedWhat::Crown { foot, top, lower, trunk, tint, edge },
        Some(TreeWhat::Palm(palm)) => OwnedWhat::Palm(palm),
        None => OwnedWhat::Open,
    };
    let house = p.house_mass(x, z, size, g);
    let what = match p.facade_idx(x, z, size) {
        Some((bi, probe)) if probe.inside => {
            let roof = p.roof_column(bi, &probe, x, z, size, g, tint);
            let skybridge = p.in_skybridge(bi, x as f32 + 0.5, z as f32 + 0.5, 0.0);
            if skybridge && class & 7 != ROAD && kerb_sdf.is_none() && p.skybridge_over_road(packs, bi, x, z) {
                ground = kind(ASPHALT, MEASURED_ASPHALT);
                kerb = 0;
            }
            OwnedWhat::In(pi, bi, probe, roof, skybridge)
        }
        Some((bi, probe)) if size <= 2 && probe.looks & 2 != 0 => {
            // Only Style C extends plain street edges past the old 8-cell
            // limit. Preserve vegetation there, including a missing eave.
            let foliage = if probe.far >= 8.0 && probe.looks >> 24 == 0 { tree() } else { None };
            match p.projection_roof(bi, &probe, x, z) {
                Some((roof, stepped)) => OwnedWhat::By(pi, bi, probe, roof, stepped, foliage),
                None => vegetation(foliage),
            }
        }
        _ if house.is_some() || class & BUILT != 0 => match house.or_else(|| p.mass(x, z, g, tint)) {
            Some((roof, tint, wall)) => OwnedWhat::Mass(roof, tint, wall),
            None => OwnedWhat::Open,
        },
        _ => vegetation(tree()),
    };
    let what = match what {
        OwnedWhat::Mass(roof, _, _) if bridges.has_deck() && bridges.lowest_soffit_above(g).is_none_or(|s| roof >= s - 12) => {
            OwnedWhat::Open
        }
        OwnedWhat::Mass(roof, _, _) if surveyed_deck(x, z, size, g, roof) => OwnedWhat::Open,
        other => other,
    };
    let ramped = size == 1 && tread.is_none() && class & 7 != WATER_HERE && !p.steps(x, z, class) && !matches!(what, OwnedWhat::In(.., false) | OwnedWhat::Mass(..));
    let mut rise = kerb as f32;
    if kerb == 1 && (ramped || size > 1) {
        (kerb, rise) = p.curb(x, z, ground_height, g);
    } else if kerb == 0 && ramped && kerb_sdf.is_none() {
        (kerb, rise) = over_ground(p.verge(x, z, class), ground_height, g);
    }
    let road_top4 = ramped.then(|| ((ground_height + 1.0 + rise) * 4.0).round() as i32);
    // Coarse cells snap a street's top to whole cells of 20 cm: a graded street is drawn as terraces from 51 m
    // (#1114). Its top cell is graded instead, as `road_top4` grades a 10 cm one — including under overhanging tree
    // crowns, palms, and building eaves (`What::Crown`, `What::Palm`, `What::By`), keeping the 10 cm kerb height at L1.
    let graded = (size > 1 && size <= GRADED_MOST && tread.is_none() && matches!(class & 7, ROAD | PAVEMENT) && !p.steps(x, z, class)
        && !matches!(what, OwnedWhat::In(.., false) | OwnedWhat::Mass(..))).then(|| {
        // L0 samples at integer coordinates. Evaluating a tangent plane at
        // subcell centres shifts that survey by half a cell and can reverse
        // a small rise at a knot. Match the four L0 footprints instead.
        // Keep the existing slope limit at abrupt lidar discontinuities.
        let height = |h: f32| ((h + 1.0 + rise) * 2.0).round() as i32;
        grade_samples([p.ground_height(x - 1, z - 1), p.ground_height(x, z - 1),
            p.ground_height(x - 1, z), ground_height]).map(height)
    });
    let curb = if ramped && !bridges.has_deck() {
        let base_top4 = ((ground_height + 1.0) * 4.0).round() as i32;
        let road_kind = kind(ASPHALT, MEASURED_ASPHALT);
        let pave_kind = road::PAVING;
        let pave_top4 = || ((ground_height + 1.0 + p.curb_rise(x, z, 0.5, 0.5)) * 4.0).round() as i32;
        if p.walk_back.retained && kerb_sdf.is_some_and(|d| (d - 18.).abs() < 0.8)
            && let Some([distance, ..]) = p.bench_tangent(x,z) {
            // The bank rises 50 cm above its slab. Either side of the
            // wall can own the centre of a cut column.
            let top = base_top4 + if distance > 0 { -20 } else { 4 };
            Some(CurbCarve { base_top4: top, pave_top4: top + 20, road_kind: road::PAVING,
                pave_kind: road::COPING, pack_idx: pi as u16, edge: CurbLine::Bank })
        } else if !p.walk_back.dividers.samples.is_empty()
            && matches!(class & 7, PAVEMENT | YARD)
            && let Some(cut) = p.divider_cut(x, z, pi as u16) {
            Some(cut)
        } else if kerb_sdf.is_some_and(|d| d.abs() < 0.78) {
            Some(CurbCarve { base_top4, pave_top4: pave_top4(), road_kind, pave_kind, pack_idx: pi as u16, edge: CurbLine::Survey })
        } else if kerb_sdf.is_none() && p.unkerbed_road_at(x as f32 + 0.5, z as f32 + 0.5).is_some_and(|r| (r - 0.5).abs() < 0.28) {
            Some(CurbCarve { base_top4, pave_top4: pave_top4(), road_kind, pave_kind, pack_idx: pi as u16, edge: CurbLine::Raster })
        } else {
            None
        }
    } else {
        None
    };
    let mut fixtures = p.fixture_spans(x, z, size);
    clear_cables(&mut fixtures, g);
    if let Some(soffit) = bridges.lowest_soffit_above(g) {
        fixtures.retain(|f| f.high < soffit - 2);
    }
    OwnedColumn { g, road_top4, ground, kerb, curb, graded, fixtures, what, heroes, hero_n, bridges }
}

/// Zero-allocation fast solidity/air check for `(x, y, z)` in unedited Bay packs:
/// - Ground is solid.
/// - Returns `Some(false)` immediately when `y` is strictly above ground, lidar DSM/roofs, buildings, and fixtures.
/// - Returns `None` on hero/bridge columns or in the thin surface/wall band where full `column()` detail is required.
#[inline]
pub(super) fn fast_solid_check(packs: &[Pack], x: i32, y: i32, z: i32) -> Option<bool> {
    fast_solid_check_air(packs, x, y, z).0
}

/// Pack-only open-air / solid fast check assuming `!in_tunnel && !in_bridge` and no obstructing hero at `(x, y, z)`.
#[inline]
fn fast_pack_air_check(packs: &[Pack], x: i32, y: i32, z: i32) -> (Option<bool>, Option<i32>) {
    if STATE.with(|st| state_with_ref(&st.kerbs, |k| k.platforms.near(x, z))) {
        return (None, None);
    }
    let Some(p) = pick(packs, x, z, 1) else {
        return (Some(y <= BED), None);
    };
    let bx = ((x - p.gx0) >> BLOCK).clamp(0, p.bw - 1);
    let bz = ((z - p.gz0) >> BLOCK).clamp(0, p.bw - 1);
    let high_bound = i32::from(p.highs[(bz * p.bw + bx) as usize]) + 4;
    if y > high_bound {
        return (Some(false), Some(high_bound));
    }
    let g = p.ground(x, z);
    if y <= g {
        return (Some(true), None);
    }
    if y <= g + 4 {
        return (None, None);
    }
    let mut safe_air = g + 4;
    if !p.fixtures_near.is_empty() {
        let px = ((x - p.gx0) >> PATCH).clamp(0, p.pw - 1);
        let pz = ((z - p.gz0) >> PATCH).clamp(0, p.pw - 1);
        for &fi in p.fixtures_near.get((pz * p.pw + px) as usize) {
            let r = p.fixtures[fi as usize];
            let pad = (r[6].max(0) + 9) / 10 + 2;
            let y_pad = pad.max(4);
            if x >= r[0].min(r[3]) - pad
                && x <= r[0].max(r[3]) + pad
                && z >= r[2].min(r[5]) - pad
                && z <= r[2].max(r[5]) + pad
            {
                let hi = r[1].max(r[4]) + y_pad;
                if y <= hi && y >= r[1].min(r[4]) - y_pad {
                    return (None, None);
                }
                safe_air = safe_air.max(hi);
            }
        }
    }
    if let Some(t) = p.top(x, z) {
        let hi = t + 8;
        if y <= hi {
            return (None, None);
        }
        safe_air = safe_air.max(hi);
    }
    if !p.stems.is_empty() {
        let patch = p.patch_at(x, z);
        for &i in p.stems.get(patch) {
            let t = p.trunks[i as usize];
            let dx = x - t[0];
            let dz = z - t[1];
            let reach = if t[3] & TRUNK_PALM != 0 { REACH } else { (t[3] & 255) + 1 };
            if dx * dx + dz * dz <= reach * reach {
                let hi = t[2] + 8;
                if y <= hi {
                    return (None, None);
                }
                safe_air = safe_air.max(hi);
            }
        }
    }
    match p.building_idx(x, z) {
        None => (Some(false), Some(safe_air)),
        Some((bi, probe)) => {
            let b = &p.buildings[bi];
            let edge_eave = if probe.looks & 128 != 0 { (probe.looks >> 8) as i16 as i32 } else { b.eave_med };
            let roof_h = p.eval_fitted_roof(bi, x, z, probe.far, 1)
                .map_or_else(|| p.roof_raster(b, x, z), |ev| ev.roof);
            let b_air = (g + 26).max(b.eave_med + 16).max(edge_eave + 8).max(roof_h + 8);
            if y > b_air {
                (Some(false), Some(safe_air.max(b_air)))
            } else {
                (None, None)
            }
        }
    }
}

/// Same as `fast_solid_check`, plus an optional conservative guaranteed-air ceiling `air_above`
/// (valid when `!in_tunnel && !in_bridge`) so callers can populate `solid_cache` on air hits (#2855).
#[inline]
fn fast_solid_check_air(packs: &[Pack], x: i32, y: i32, z: i32) -> (Option<bool>, Option<i32>) {
    if STATE.with(|st| st.tunnels.borrow().near(x, z)) {
        return (None, None);
    }
    let (heroes, hero_n) = heroes_at(x, z, 1);
    if STATE.with(|st| state_with_ref(&st.bridges, |b| !b.eval_point(x as f32 + 0.5, z as f32 + 0.5, 1).is_empty())) {
        return (None, None);
    }
    if hero_n > 0 {
        let mut max_hero_top = i32::MIN;
        for (h, _, _) in heroes[..hero_n as usize].iter().flatten() {
            let Some(r) = landmarks::reach(h.sort) else {
                return (None, None);
            };
            max_hero_top = max_hero_top.max(h.at[1] + (r[4] * 10.0).ceil() as i32 + 2);
        }
        if y <= max_hero_top {
            return (None, None);
        }
        let Some(p) = pick(packs, x, z, 1) else {
            return (Some(false), Some(max_hero_top));
        };
        let bx = ((x - p.gx0) >> BLOCK).clamp(0, p.bw - 1);
        let bz = ((z - p.gz0) >> BLOCK).clamp(0, p.bw - 1);
        let bound = max_hero_top.max(i32::from(p.highs[(bz * p.bw + bx) as usize]) + 4);
        return if y > bound { (Some(false), Some(bound)) } else { (None, None) };
    }
    fast_pack_air_check(packs, x, y, z)
}

/// Records or tightens a conservative `air_above` bound in `solid_cache` without clobbering richer ground bounds.
#[inline]
fn cache_air_bound(x: i32, z: i32, epoch: u32, cached: Option<SolidEntry>, air_above: i32) {
    match cached {
        None => STATE.with(|st| st.solid_put(SolidEntry { x, z, epoch, top: i32::MIN, g: i32::MIN, ground: 0, ceil: i32::MIN, air_above })),
        Some(mut e) if air_above < e.air_above => {
            e.air_above = air_above;
            STATE.with(|st| st.solid_put(e));
        }
        _ => {}
    }
}

/// Populates `solid_cache` from an evaluated column without invoking any house builds (#73, #1595, #2855).
#[inline]
fn cache_solid_entry(packs: &[Pack], x: i32, z: i32, in_tunnel: bool, epoch: u32, c: &Column<'_>, skipped_kerbs: bool) {
    if in_tunnel {
        return;
    }
    let max_fix = c.fixtures.iter().map(|f| f.high).max().unwrap_or(i32::MIN);
    let kerb_top = if skipped_kerbs { c.g + 1 } else { c.g + c.kerb };
    let (base_ceil, col_top) = match c.what {
        What::Open => (c.fixtures.iter().map(|f| f.low).min().unwrap_or(i32::MAX), kerb_top),
        What::By(_, _, roof, _, Some(t)) => (i32::MIN, t.top().max(roof + 4).max(kerb_top)),
        What::In(_, _, RoofColumn { roof, .. }, _) | What::By(_, _, roof, ..) | What::Mass(roof, ..) => (i32::MIN, (roof + 4).max(kerb_top)),
        What::Crown { top, trunk, .. } => (i32::MIN, crown_top(top, trunk).max(kerb_top)),
        What::Palm(PalmColumn { top, .. }) => (i32::MIN, top.max(kerb_top)),
    };
    let stem_top = if skipped_kerbs {
        pick(packs, x, z, 1).map_or(i32::MIN, |p| p.max_stem_top_near(x, z))
    } else {
        i32::MIN
    };
    let raw_air = col_top.max(max_fix).max(stem_top);
    let (ceil, air_above) = if skipped_kerbs {
        (i32::MIN, if c.bridges.is_empty() { raw_air } else { raw_air.max(c.bridges.max_y(c.g)) })
    } else if c.bridges.is_empty() {
        (base_ceil, raw_air)
    } else {
        (i32::MIN, raw_air.max(c.bridges.max_y(c.g)))
    };
    if c.hero_n == 0 {
        STATE.with(|st| st.solid_put(SolidEntry { x, z, epoch, top: kerb_top, g: c.g, ground: c.ground, ceil, air_above }));
    } else {
        let mut hero_top = i32::MIN;
        let mut bounded = true;
        for (h, _, _) in c.heroes[..c.hero_n as usize].iter().flatten() {
            if let Some(r) = landmarks::reach(h.sort) {
                hero_top = hero_top.max(h.at[1] + (r[4] * 10.0).ceil() as i32 + 2);
            } else {
                bounded = false;
                break;
            }
        }
        if bounded {
            // Heroes may carve below `c.g` (e.g. dug rooms), so keep `g`/`top`/`ceil` at `i32::MIN`
            // and only expose the guaranteed upper-air ceiling `air_above`.
            STATE.with(|st| st.solid_put(SolidEntry { x, z, epoch, top: i32::MIN, g: i32::MIN, ground: c.ground, ceil: i32::MIN, air_above: air_above.max(hero_top) }));
        }
    }
}

/// Fast single-cell kind query for distant (> 20 m) sky-cover and acoustic rays (#2855):
/// identical to `kind_single` for open air, terrain, cached cells, and built houses, but never invokes
/// synchronous `HouseStore::build_entry` on unbuilt distant buildings and never writes approximations to `cell_cache`.
pub(crate) fn kind_single_distant(x: i32, y: i32, z: i32) -> Kind {
    let [x, y, z] = crate::world_source::origin().local_to_pack(x, y, z);
    let in_tunnel = STATE.with(|st| st.tunnels.borrow().near(x, z));
    if in_tunnel {
        let g = STATE.with(|st| state_with_ref(&st.packs, |packs| pick(packs, x, z, 1).map(|p| p.ground_height(x, z))));
        if let Some(tk) = STATE.with(|st| st.tunnels.borrow().kind_at(x, y, z, 1, g)) {
            return tk;
        }
    }
    let epoch = STATE.with(|st| st.pack_gen.get());
    let cached = if in_tunnel { None } else { STATE.with(|st| st.solid_get(x, z, epoch)) };
    if let Some(e) = cached {
        if y > e.air_above {
            return 0;
        }
        if y < e.ceil {
            return if y <= e.g {
                strata_kind(x, y, z, e.g, e.ground, 1)
            } else if y <= e.top {
                e.ground
            } else {
                0
            };
        }
    }
    if !in_tunnel {
        let in_bridge = STATE.with(|st| state_with_ref(&st.bridges, |b| !b.eval_point(x as f32 + 0.5, z as f32 + 0.5, 1).is_empty()));
        if !in_bridge {
            let (heroes, hero_n) = heroes_at(x, z, 1);
            if hero_n == 0 {
                if let (Some(false), bound) = STATE.with(|st| state_with_ref(&st.packs, |packs| fast_pack_air_check(packs, x, y, z))) {
                    if let Some(air_above) = bound {
                        cache_air_bound(x, z, epoch, cached, air_above);
                    }
                    return 0;
                }
            } else {
                let mut max_hero_top = i32::MIN;
                let mut max_hero_foot = i32::MIN;
                let mut bounded = true;
                let mut all_houses = true;
                for (h, _, _) in heroes[..hero_n as usize].iter().flatten() {
                    if h.sort < landmarks::HOUSES {
                        all_houses = false;
                    }
                    max_hero_foot = max_hero_foot.max(h.at[1]);
                    if let Some(r) = landmarks::reach(h.sort) {
                        max_hero_top = max_hero_top.max(h.at[1] + (r[4] * 10.0).ceil() as i32 + 2);
                    } else {
                        bounded = false;
                    }
                }
                if bounded && y > max_hero_top {
                    if let (Some(false), bound) = STATE.with(|st| state_with_ref(&st.packs, |packs| fast_pack_air_check(packs, x, y, z))) {
                        if let Some(pack_air) = bound {
                            cache_air_bound(x, z, epoch, cached, pack_air.max(max_hero_top));
                        }
                        return 0;
                    }
                } else if all_houses {
                    // Above ground + house footing, house heroes never need terrain/kerbs/tread_ground (`with_house`)
                    // evaluation: resolve no-build house hits and lot air directly, then fall back to pack open-air (#2855).
                    let max_g = STATE.with(|st| state_with_ref(&st.packs, |packs| pick(packs, x, z, 1).map_or(BED, |p| p.ground(x, z)))).max(max_hero_foot);
                    if y > max_g + 2 {
                        let mut owned_air = false;
                        for (h, u, w) in heroes[..hero_n as usize].iter().flatten() {
                            let up = (y - h.at[1]) as f32 * 0.1 + 0.05;
                            let made = landmarks::kind_at_world_no_build(h.sort, *u, up, 1.0, *w, 0.1, h.along);
                            if made != 0 {
                                return made;
                            }
                            if landmarks::owns_world(h.sort, *u, up, 1.0, *w) {
                                owned_air = true;
                            }
                        }
                        if owned_air {
                            return 0;
                        }
                        if let (Some(false), _) = STATE.with(|st| state_with_ref(&st.packs, |packs| fast_pack_air_check(packs, x, y, z))) {
                            return 0;
                        }
                    }
                }
            }
        }
    }
    if !in_tunnel && let Ok(y16) = i16::try_from(y) {
        let mut h = x.wrapping_mul(73856093) ^ y.wrapping_mul(19349663) ^ z.wrapping_mul(83492791);
        h ^= h >> 15;
        let set = (h as usize & (CELL_CACHE / CELL_WAYS - 1)) * CELL_WAYS;
        let kept = STATE.with(|st| state_with_ref(&st.cell_cache, |cache| {
            cache[set..set + CELL_WAYS].iter().find(|e| e.epoch == epoch && e.x == x && e.z == z && e.y == y16).map(|e| e.kind)
        }));
        if let Some(kind) = kept {
            return kind;
        }
    }
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        with_kept_column(packs, x, z, Some(y), epoch, |c, skipped_kerbs| {
            cache_solid_entry(packs, x, z, in_tunnel, epoch, c, skipped_kerbs);
            kind_at_distant(c, x, y, z, 1)
        })
    }))
}

/// Fast single-cell kind query for unedited Bay columns (#73). Uses a 2048-entry direct-mapped cache for open columns
/// and upper-air bounds across non-bridge columns, skips kerb SDF above ground+kerb, and fast-checks open air above roofs/fixtures.
pub fn kind_single(x: i32, y: i32, z: i32) -> Kind {
    let [px, py, pz] = crate::world_source::origin().local_to_pack(x, y, z);
    kind_single_pack(px, py, pz)
}

/// Evaluates a cache-missed single-cell kind query after `in_tunnel`, `solid_cache`, and `fast_solid_check`
/// have already been checked, and caches the resulting column bounds when safe (#73, #1595, #2855).
fn kind_single_miss(x: i32, y: i32, z: i32, in_tunnel: bool, epoch: u32) -> Kind {
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        with_kept_column(packs, x, z, Some(y), epoch, |c, skipped_kerbs| {
            cache_solid_entry(packs, x, z, in_tunnel, epoch, c, skipped_kerbs);
            kind_at(c, x, y, z, 1)
        })
    }))
}

/// Reads the cached conservative `air_above` bound (in local Y cells) for `(x, z)` if resident in `solid_cache`.
#[inline]
pub(crate) fn cached_air_above(x: i32, z: i32) -> Option<i32> {
    let origin = crate::world_source::origin();
    let oy = origin.origin_cells[1];
    let [px, _, pz] = origin.local_to_pack(x, 0, z);
    if STATE.with(|st| st.tunnels.borrow().near(px, pz)) {
        return None;
    }
    let epoch = STATE.with(|st| st.pack_gen.get());
    STATE.with(|st| st.solid_get(px, pz, epoch).filter(|e| e.air_above < i32::MAX).map(|e| e.air_above.saturating_sub(oy)))
}

/// Paged-worker single-cell kind query backed by `PARTIAL_COLS` so vertical sweeps (`onBeforeBlast`, `canopyHits`)
/// evaluate each column once across Y planes and seed `make_columns` without disturbing mover column stats (#2443).
pub(crate) fn kind_single_paged(x: i32, y: i32, z: i32) -> Kind {
    let [px, py, pz] = crate::world_source::origin().local_to_pack(x, y, z);
    let in_tunnel = STATE.with(|st| st.tunnels.borrow().near(px, pz));
    if in_tunnel {
        let g = STATE.with(|st| state_with_ref(&st.packs, |packs| pick(packs, px, pz, 1).map(|p| p.ground_height(px, pz))));
        if let Some(tk) = STATE.with(|st| st.tunnels.borrow().kind_at(px, py, pz, 1, g)) {
            return tk;
        }
    }
    let epoch = STATE.with(|st| st.pack_gen.get());
    if !in_tunnel {
        if let Some(e) = STATE.with(|st| st.solid_get(px, pz, epoch)) {
            if py > e.air_above {
                return 0;
            }
            if py < e.ceil {
                return if py <= e.g {
                    strata_kind(px, py, pz, e.g, e.ground, 1)
                } else if py <= e.top {
                    e.ground
                } else {
                    0
                };
            }
        }
    }
    if !in_tunnel && let Ok(y16) = i16::try_from(py) {
        let mut h = px.wrapping_mul(73856093) ^ py.wrapping_mul(19349663) ^ pz.wrapping_mul(83492791);
        h ^= h >> 15;
        let set = (h as usize & (CELL_CACHE / CELL_WAYS - 1)) * CELL_WAYS;
        let kept = STATE.with(|st| state_with_ref(&st.cell_cache, |cache| {
            cache[set..set + CELL_WAYS].iter().find(|e| e.epoch == epoch && e.x == px && e.z == pz && e.y == y16).map(|e| e.kind)
        }));
        if let Some(kind) = kept {
            return kind;
        }
        let kind = STATE.with(|st| state_with_ref(&st.packs, |packs| {
            let (k, solid) = super::boundary::cached_l0_column_kind(packs, px, py, pz, epoch);
            if let Some(entry) = solid {
                STATE.with(|st| st.solid_put(entry));
            }
            k
        }));
        STATE.with(|st| state_with_mut(&st.cell_cache, |cache| {
            let ways = &mut cache[set..set + CELL_WAYS];
            ways.copy_within(0..CELL_WAYS - 1, 1);
            ways[0] = CellEntry { x: px, z: pz, epoch, y: y16, kind };
        }));
        return kind;
    }
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        super::boundary::cached_l0_column_kind(packs, px, py, pz, epoch).0
    }))
}

/// `kind_single_miss` for a cell out of a tunnel, kept in `cell_cache` for the pack generation (#1924). A building's
/// column, and the band over a kerb, are never in `solid_cache`: a car held against a wall asked the same cells of
/// them every substep, and worked out each one's whole column every time (about 1,200 columns a substep).
fn kind_single_kept(x: i32, y: i32, z: i32, in_tunnel: bool, epoch: u32) -> Kind {
    let Ok(y16) = i16::try_from(y) else {
        return kind_single_miss(x, y, z, in_tunnel, epoch);
    };
    if in_tunnel {
        return kind_single_miss(x, y, z, in_tunnel, epoch);
    }
    let mut h = x.wrapping_mul(73856093) ^ y.wrapping_mul(19349663) ^ z.wrapping_mul(83492791);
    h ^= h >> 15;
    let set = (h as usize & (CELL_CACHE / CELL_WAYS - 1)) * CELL_WAYS;
    let kept = STATE.with(|st| state_with_ref(&st.cell_cache, |cache| {
        cache[set..set + CELL_WAYS].iter().find(|e| e.epoch == epoch && e.x == x && e.z == z && e.y == y16).map(|e| e.kind)
    }));
    if let Some(kind) = kept {
        return kind;
    }
    let kind = kind_single_miss(x, y, z, in_tunnel, epoch);
    // The newest first: the oldest of the set makes room.
    STATE.with(|st| state_with_mut(&st.cell_cache, |cache| {
        let ways = &mut cache[set..set + CELL_WAYS];
        ways.copy_within(0..CELL_WAYS - 1, 1);
        ways[0] = CellEntry { x, z, epoch, y: y16, kind };
    }));
    kind
}

/// Inner pack-coordinate single-cell kind query (caller has already translated local→pack).
fn kind_single_pack(x: i32, y: i32, z: i32) -> Kind {
    let in_tunnel = STATE.with(|st| st.tunnels.borrow().near(x, z));
    if in_tunnel {
        let g = STATE.with(|st| state_with_ref(&st.packs, |packs| pick(packs, x, z, 1).map(|p| p.ground_height(x, z))));
        if let Some(tk) = STATE.with(|st| st.tunnels.borrow().kind_at(x, y, z, 1, g)) {
            return tk;
        }
    }
    let epoch = STATE.with(|st| st.pack_gen.get());
    let cached = if in_tunnel { None } else { STATE.with(|st| st.solid_get(x, z, epoch)) };
    if let Some(e) = cached {
        if y > e.air_above {
            return 0;
        }
        if y < e.ceil {
            return if y <= e.g {
                strata_kind(x, y, z, e.g, e.ground, 1)
            } else if y <= e.top {
                e.ground
            } else {
                0
            };
        }
    }
    if !in_tunnel {
        let in_bridge = STATE.with(|st| state_with_ref(&st.bridges, |b| !b.eval_point(x as f32 + 0.5, z as f32 + 0.5, 1).is_empty()));
        if !in_bridge {
            let (heroes, hero_n) = heroes_at(x, z, 1);
            if hero_n == 0 {
                if let (Some(false), bound) = STATE.with(|st| state_with_ref(&st.packs, |packs| fast_pack_air_check(packs, x, y, z))) {
                    if let Some(air_above) = bound {
                        cache_air_bound(x, z, epoch, cached, air_above);
                    }
                    return 0;
                }
            } else {
                let mut max_hero_top = i32::MIN;
                let mut bounded = true;
                for (h, _, _) in heroes[..hero_n as usize].iter().flatten() {
                    if let Some(r) = landmarks::reach(h.sort) {
                        max_hero_top = max_hero_top.max(h.at[1] + (r[4] * 10.0).ceil() as i32 + 2);
                    } else {
                        bounded = false;
                        break;
                    }
                }
                if bounded && y > max_hero_top {
                    if let (Some(false), bound) = STATE.with(|st| state_with_ref(&st.packs, |packs| fast_pack_air_check(packs, x, y, z))) {
                        if let Some(pack_air) = bound {
                            cache_air_bound(x, z, epoch, cached, pack_air.max(max_hero_top));
                        }
                        return 0;
                    }
                }
            }
        }
    }
    kind_single_kept(x, y, z, in_tunnel, epoch)
}

/// Column-batched Bay cell sampler built once per `(x, z)` so vertical sweeps (`paged_solid_box`, `patch_floor`)
/// avoid repeating `column_for_min_y` and batch landmark (`LND1`) evaluations in 64-cell vertical slabs (#2443).
pub(crate) struct ColumnQuery<'a, 'b> {
    px: i32,
    pz: i32,
    oy: i32,
    in_tunnel: bool,
    tunnel_g: Option<f32>,
    inner: ColumnQueryInner<'a>,
    hero_layers: &'b mut Vec<(u32, [landmarks::Layers; 2])>,
    heroes: HeroSlab,
}

/// What the landmarks and houses over one column make of the 64 cells last asked about: a question about a cell of them
/// costs near as much as one about all (`heroes_column`). They are the cells the sector there is made of. `kind_at` works
/// each out from its own middle, and once in many thousand on a sloping roof its rounding falls the other way.
pub(super) struct HeroSlab {
    y0: i32,
    made: [Kind; 64],
    /// A bit for each cell whose air is a landmark's own.
    air: u64,
    /// The heights that will be asked about, first and last: no others are worked out.
    only: [i32; 2],
}

impl HeroSlab {
    pub(super) const NONE: Self = Self { y0: i32::MIN, made: [0; 64], air: 0, only: [i32::MIN, i32::MAX] };

    /// Has the cells round `y` at hand; `true` if they had to be worked out.
    #[inline]
    fn reach(&mut self, c: &Column, y: i32, layers: &mut Vec<(u32, [landmarks::Layers; 2])>) -> bool {
        let y0 = y & !63;
        if y0 == self.y0 {
            return false;
        }
        self.y0 = y0;
        self.made.fill(0);
        let [first, last] = self.only.map(|y| y.saturating_sub(y0));
        self.air = heroes_column(c, y0, 0, first.clamp(0, 64) as usize..last.saturating_add(1).clamp(0, 64) as usize, layers, &mut self.made);
        true
    }

    /// `kind_outside_tunnels` of a fine cell.
    #[inline]
    pub(super) fn kind(&mut self, c: &Column, [x, y, z]: [i32; 3], layers: &mut Vec<(u32, [landmarks::Layers; 2])>) -> Kind {
        if c.hero_n == 0 {
            return kind_outside_tunnels(c, x, y, z, 1);
        }
        if let Some(ground) = ground_kind(c, x, y, z, 1) {
            return ground;
        }
        self.reach(c, y, layers);
        let row = (y - self.y0) as usize;
        if self.made[row] != 0 || self.air >> row & 1 != 0 { self.made[row] } else { kind_past_heroes(c, x, y, z, 1) }
    }
}

enum ColumnQueryInner<'a> {
    Open(SolidEntry),
    Full(&'a Column<'a>),
}

impl ColumnQuery<'_, '_> {
    /// Says that `kind` will be asked of no height but these. Not for `solid_with_slab`, which tells of all 64.
    pub(crate) fn only(&mut self, first: i32, last: i32) {
        self.heroes.only = [first, last].map(|y| y.saturating_add(self.oy));
    }

    #[inline]
    pub(crate) fn kind(&mut self, y: i32) -> Kind {
        let py = y.saturating_add(self.oy);
        if self.in_tunnel
            && let Some(tk) = STATE.with(|st| st.tunnels.borrow().kind_at(self.px, py, self.pz, 1, self.tunnel_g))
        {
            return tk;
        }
        match &self.inner {
            ColumnQueryInner::Open(e) => {
                if py > e.air_above {
                    0
                } else if py <= e.g {
                    strata_kind(self.px, py, self.pz, e.g, e.ground, 1)
                } else if py <= e.top {
                    e.ground
                } else {
                    0
                }
            }
            ColumnQueryInner::Full(c) => self.heroes.kind(c, [self.px, py, self.pz], self.hero_layers),
        }
    }
    /// Evaluates `kind(y) != 0` and, whenever a 64-cell slab is already available in O(1) (open column or
    /// freshly computed `heroes_column` slab), returns `Some((slab_y0, known_mask, solid_mask))` for free
    /// caching in `SurveyCols` with zero extra per-height work (#2443).
    #[inline]
    pub(crate) fn solid_with_slab(&mut self, y: i32) -> (bool, Option<(i32, u64, u64)>) {
        if !self.in_tunnel {
            match &self.inner {
                ColumnQueryInner::Open(e) => {
                    let slab_y0 = y & !63;
                    let py0 = slab_y0.saturating_add(self.oy);
                    let top = e.top.min(e.air_above);
                    let solid_mask = if py0 > top {
                        0
                    } else {
                        let count = (top - py0 + 1).clamp(0, 64) as u32;
                        if count >= 64 { u64::MAX } else { (1u64 << count) - 1 }
                    };
                    let bit = 1u64 << ((y as u32) & 63);
                    return (solid_mask & bit != 0, Some((slab_y0, u64::MAX, solid_mask)));
                }
                ColumnQueryInner::Full(c) if c.hero_n != 0 && self.oy == 0 => {
                    let py = y;
                    if let Some(ground) = ground_kind(c, self.px, py, self.pz, 1) {
                        return (ground != 0, None);
                    }
                    let freshly_built = self.heroes.reach(c, py, self.hero_layers);
                    let slab = self.heroes.y0;
                    let cy = (py - slab) as usize;
                    let made = self.heroes.made[cy];
                    let solid = if made != 0 || (self.heroes.air >> cy) & 1 != 0 {
                        made != 0
                    } else {
                        kind_past_heroes(c, self.px, py, self.pz, 1) != 0
                    };
                    let hint = if freshly_built {
                        let mut known = 0u64;
                        let mut bits = 0u64;
                        let first_above = (c.g + 1 - slab).clamp(0, 64) as usize;
                        for i in first_above..64 {
                            let m = self.heroes.made[i];
                            if m != 0 {
                                known |= 1u64 << i;
                                bits |= 1u64 << i;
                            } else if (self.heroes.air >> i) & 1 != 0 {
                                known |= 1u64 << i;
                            }
                        }
                        (known != 0).then_some((slab, known, bits))
                    } else {
                        None
                    };
                    return (solid, hint);
                }
                _ => {}
            }
        }
        (self.kind(y) != 0, None)
    }
}
/// Lightweight Bay query context over a local `(x0..=x1, z0..=z1)` footprint, reusing `PARTIAL_COLS`
/// and hoisting tunnel/pack/landmark-layer setup out of per-column vertical sweeps (`patch_floor`, `fill_solid_box`, #2443).
pub(crate) struct BayRegion<'a> {
    packs: &'a [Pack],
    pack_indices: Vec<usize>,
    region_tunnel: bool,
    epoch: u32,
    least: i32,
    ox: i32,
    oy: i32,
    oz: i32,
    hero_layers: Vec<(u32, [landmarks::Layers; 2])>,
}

impl BayRegion<'_> {
    pub(crate) fn eval_column<R>(&mut self, x: i32, z: i32, mut f: impl FnMut(&mut ColumnQuery<'_, '_>) -> R) -> R {
        let px = x.saturating_add(self.ox);
        let pz = z.saturating_add(self.oz);
        let in_tunnel = self.region_tunnel && STATE.with(|st| st.tunnels.borrow().near(px, pz));
        if !in_tunnel {
            let cached = STATE.with(|st| st.solid_get(px, pz, self.epoch).filter(|e| e.ceil == i32::MAX));
            if let Some(e) = cached {
                let mut q = ColumnQuery {
                    px, pz, oy: self.oy, in_tunnel: false, tunnel_g: None,
                    inner: ColumnQueryInner::Open(e), hero_layers: &mut self.hero_layers,
                    heroes: HeroSlab::NONE,
                };
                return f(&mut q);
            }
        }
        let tunnel_g = if in_tunnel {
            self.pack_indices.iter().copied()
                .find(|&pi| self.packs[pi].gstep >= self.least && self.packs[pi].holds(px, pz))
                .or_else(|| self.pack_indices.iter().copied().find(|&pi| self.packs[pi].holds(px, pz)))
                .map(|pi| self.packs[pi].ground_height(px, pz))
        } else {
            None
        };
        super::boundary::with_cached_l0_column(self.packs, px, pz, self.epoch, |c| {
            if !in_tunnel && c.hero_n == 0 {
                let max_fix = c.fixtures.iter().map(|fx| fx.high).max().unwrap_or(i32::MIN);
                let (base_ceil, col_top) = match c.what {
                    What::Open => (c.fixtures.iter().map(|fx| fx.low).min().unwrap_or(i32::MAX), c.g + c.kerb),
                    What::By(_, _, roof, _, Some(t)) => (i32::MIN, t.top().max(roof + 4).max(c.g + c.kerb)),
                    What::In(_, _, RoofColumn { roof, .. }, _) | What::By(_, _, roof, ..) | What::Mass(roof, ..) => (i32::MIN, (roof + 4).max(c.g + c.kerb)),
                    What::Crown { top, trunk, .. } => (i32::MIN, crown_top(top, trunk).max(c.g + c.kerb)),
                    What::Palm(PalmColumn { top, .. }) => (i32::MIN, top.max(c.g + c.kerb)),
                };
                let (ceil, air_above) = if c.bridges.is_empty() {
                    (base_ceil, col_top.max(max_fix))
                } else {
                    (i32::MIN, col_top.max(max_fix).max(c.bridges.max_y(c.g)))
                };
                STATE.with(|st| st.solid_put(SolidEntry { x: px, z: pz, epoch: self.epoch, top: c.g + c.kerb, g: c.g, ground: c.ground, ceil, air_above }));
            }
            let mut q = ColumnQuery {
                px, pz, oy: self.oy, in_tunnel, tunnel_g,
                inner: ColumnQueryInner::Full(&c), hero_layers: &mut self.hero_layers,
                heroes: HeroSlab::NONE,
            };
            f(&mut q)
        })
    }
}

/// Builds a pre-filtered [`BayRegion`] once for local bounds `[x0..=x1, z0..=z1]` and runs `f`.
pub(crate) fn with_region<R>(x0: i32, z0: i32, x1: i32, z1: i32, f: impl FnOnce(&mut BayRegion<'_>) -> R) -> R {
    let [ox, oy, oz] = crate::world_source::origin().origin_cells;
    let (px0, px1) = (x0.min(x1).saturating_add(ox), x0.max(x1).saturating_add(ox));
    let (pz0, pz1) = (z0.min(z1).saturating_add(oz), z0.max(z1).saturating_add(oz));
    let epoch = STATE.with(|st| st.pack_gen.get());
    let least = least_step(1);
    let region_tunnel = STATE.with(|st| st.tunnels.borrow().sector_near(px0, pz0, px1, pz1));
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        let pack_indices: Vec<usize> = if region_tunnel {
            packs.iter().enumerate().filter_map(|(i, p)| {
                let wide = (p.gw - 1) * p.gstep;
                (px1 >= p.gx0 && pz1 >= p.gz0 && px0 < p.gx0 + wide && pz0 < p.gz0 + wide).then_some(i)
            }).collect()
        } else {
            Vec::new()
        };
        let mut region = BayRegion {
            packs, pack_indices, region_tunnel, epoch, least, ox, oy, oz,
            hero_layers: Vec::new(),
        };
        f(&mut region)
    }))
}

/// Fast single-column intermediate barrier classifier for `nav::heightfield::classify_transition`.
/// Builds column `(x, z)` once and probes every cell from the knee to the head on it, as
/// `nav::heightfield::probe_barrier_dense` does on a region (skips `Kerbs` when `y_hi + 3 > g + 1` with no
/// overhead canopy). Returns:
/// - `0`: clear
/// - `1`: knee barrier (a solid cell in `y_hi + 3..=y_hi + 6`)
/// - `2`: waist barrier (a solid cell in `y_hi + 7..=y_hi + 10`)
/// - `3`: head/torso wall (a solid cell in `y_hi + 11..y_hi + AGENT_TALL`)
pub(crate) fn nav_barrier_column(x: i32, z: i32, y_hi: i32) -> u8 {
    use crate::nav::heightfield::AGENT_TALL;
    let [x, y_hi, z] = crate::world_source::origin().local_to_pack(x, y_hi, z);
    let y_head = y_hi + AGENT_TALL - 1;
    let epoch = STATE.with(|st| st.pack_gen.get());
    let in_tunnel = STATE.with(|st| st.tunnels.borrow().near(x, z));
    let cached = if in_tunnel { None } else { STATE.with(|st| st.solid_get(x, z, epoch).filter(|e| y_head < e.ceil)) };
    if let Some(e) = cached {
        return if y_hi + 11 <= e.top {
            3
        } else if y_hi + 7 <= e.top {
            2
        } else if y_hi + 3 <= e.top {
            1
        } else {
            0
        };
    }
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        with_kept_column(packs, x, z, Some(y_hi + 3), epoch, |c, skipped_kerbs| {
            if !in_tunnel && matches!(c.what, What::Open) && c.hero_n == 0 && c.bridges.is_empty() {
                let ceil = c.fixtures.iter().map(|f| f.low).min().unwrap_or(i32::MAX);
                let max_fix = c.fixtures.iter().map(|f| f.high).max().unwrap_or(i32::MIN);
                let top = c.g + c.kerb;
                let air_above = top.max(max_fix);
                if !skipped_kerbs {
                    STATE.with(|st| st.solid_put(SolidEntry { x, z, epoch, top, g: c.g, ground: c.ground, ceil, air_above }));
                }
                if y_head < ceil {
                    return if y_hi + 11 <= top {
                        3
                    } else if y_hi + 7 <= top {
                        2
                    } else if y_hi + 3 <= top {
                        1
                    } else {
                        0
                    };
                }
            }
            // Every cell from knee to head, as the heightfield probes a region (#401): a thin rail or deck between the old
            // five sample heights is a barrier here too.
            let (mut heroes, mut layers) = (HeroSlab::NONE, Vec::new());
            crate::nav::heightfield::probe_barrier_dense(|wy| crate::nav::heightfield::walked(if in_tunnel { kind_at(c, x, wy, z, 1) } else { heroes.kind(c, [x, wy, z], &mut layers) }) != 0, y_hi)
        })
    }))
}

/// Fast single-cell solidity query for unedited Bay columns (#73), used by `Ground::solid` so moving cars and falling
/// debris never build 262k-cell sectors or pay full `column()` cost in open air or underground.
#[inline]
pub fn solid_single(x: i32, y: i32, z: i32) -> bool {
    let [x, y, z] = crate::world_source::origin().local_to_pack(x, y, z);
    let in_tunnel = STATE.with(|st| st.tunnels.borrow().near(x, z));
    if in_tunnel {
        let g = STATE.with(|st| state_with_ref(&st.packs, |packs| pick(packs, x, z, 1).map(|p| p.ground_height(x, z))));
        if let Some(tk) = STATE.with(|st| st.tunnels.borrow().kind_at(x, y, z, 1, g)) {
            return tk != 0;
        }
    }
    let epoch = STATE.with(|st| st.pack_gen.get());
    let cached = if in_tunnel { None } else { STATE.with(|st| st.solid_get(x, z, epoch)) };
    if let Some(e) = cached {
        if y > e.air_above {
            return false;
        }
        if y <= e.g {
            return true;
        }
        if y < e.ceil {
            return y <= e.top;
        }
    }
    if let Some(hit) = STATE.with(|st| state_with_ref(&st.packs, |packs| fast_solid_check(packs, x, y, z))) {
        return hit;
    }
    kind_single_kept(x, y, z, in_tunnel, epoch) != 0
}

/// Evaluates whether any height in `y_min..=y_max` (or `trio` when `Some`) is solid on an unedited Bay column,
/// reusing `solid_cache`, `cell_cache` (hit-solid fast path), and building `column_for_min_y` at most once (#2120).
fn solid_column_check(x: i32, z: i32, y_min: i32, y_max: i32, trio: Option<[i32; 3]>) -> bool {
    let in_tunnel = STATE.with(|st| st.tunnels.borrow().near(x, z));
    if in_tunnel {
        return match trio {
            Some([y0, y1, y2]) => {
                kind_single_pack(x, y0, z) != 0
                    || kind_single_pack(x, y1, z) != 0
                    || kind_single_pack(x, y2, z) != 0
            }
            None => (y_min..=y_max).any(|y| kind_single_pack(x, y, z) != 0),
        };
    }
    let epoch = STATE.with(|st| st.pack_gen.get());
    let cached = STATE.with(|st| st.solid_get(x, z, epoch));
    if let Some(e) = cached {
        if y_min > e.air_above {
            return false;
        }
        if y_min <= e.g {
            return true;
        }
        if y_max < e.ceil {
            return y_min <= e.top;
        }
    }
    // Fast path for repeated probes against walls / fixtures where `solid_cache` cannot short-circuit (`ceil = i32::MIN`):
    // if `y_min` is already cached solid in `cell_cache`, return `true` without rebuilding the column.
    if let Ok(y16) = i16::try_from(y_min) {
        let mut h = x.wrapping_mul(73856093) ^ y_min.wrapping_mul(19349663) ^ z.wrapping_mul(83492791);
        h ^= h >> 15;
        let set = (h as usize & (CELL_CACHE / CELL_WAYS - 1)) * CELL_WAYS;
        let solid_cached = STATE.with(|st| state_with_ref(&st.cell_cache, |cache| {
            cache[set..set + CELL_WAYS]
                .iter()
                .find(|e| e.epoch == epoch && e.x == x && e.z == z && e.y == y16)
                .is_some_and(|e| e.kind != 0)
        }));
        if solid_cached {
            return true;
        }
    }
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        with_kept_column(packs, x, z, None, epoch, |c, skipped_kerbs| {
            if !skipped_kerbs && c.hero_n == 0 {
                let max_fix = c.fixtures.iter().map(|f| f.high).max().unwrap_or(i32::MIN);
                let (base_ceil, col_top) = match c.what {
                    What::Open => (c.fixtures.iter().map(|f| f.low).min().unwrap_or(i32::MAX), c.g + c.kerb),
                    What::By(_, _, roof, _, Some(t)) => (i32::MIN, t.top().max(roof + 4).max(c.g + c.kerb)),
                    What::In(_, _, RoofColumn { roof, .. }, _) | What::By(_, _, roof, ..) | What::Mass(roof, ..) => (i32::MIN, (roof + 4).max(c.g + c.kerb)),
                    What::Crown { top, trunk, .. } => (i32::MIN, crown_top(top, trunk).max(c.g + c.kerb)),
                    What::Palm(PalmColumn { top, .. }) => (i32::MIN, top.max(c.g + c.kerb)),
                };
                let (ceil, air_above) = if c.bridges.is_empty() {
                    (base_ceil, col_top.max(max_fix))
                } else {
                    (i32::MIN, col_top.max(max_fix).max(c.bridges.max_y(c.g)))
                };
                STATE.with(|st| st.solid_put(SolidEntry { x, z, epoch, top: c.g + c.kerb, g: c.g, ground: c.ground, ceil, air_above }));
            }
            let hit_kind = match trio {
                Some([y0, y1, y2]) => {
                    let k0 = kind_at(c, x, y0, z, 1);
                    if k0 != 0 {
                        Some((y0, k0))
                    } else {
                        let k1 = kind_at(c, x, y1, z, 1);
                        if k1 != 0 {
                            Some((y1, k1))
                        } else {
                            let k2 = kind_at(c, x, y2, z, 1);
                            (k2 != 0).then_some((y2, k2))
                        }
                    }
                }
                None => (y_min..=y_max).find_map(|y| {
                    let k = kind_at(c, x, y, z, 1);
                    (k != 0).then_some((y, k))
                }),
            };
            if let Some((hy, hk)) = hit_kind {
                if hy == y_min
                    && let Ok(y16) = i16::try_from(hy)
                {
                    let mut h = x.wrapping_mul(73856093) ^ hy.wrapping_mul(19349663) ^ z.wrapping_mul(83492791);
                    h ^= h >> 15;
                    let set = (h as usize & (CELL_CACHE / CELL_WAYS - 1)) * CELL_WAYS;
                    STATE.with(|st| state_with_mut(&st.cell_cache, |cache| {
                        let ways = &mut cache[set..set + CELL_WAYS];
                        ways.copy_within(0..CELL_WAYS - 1, 1);
                        ways[0] = CellEntry { x, z, epoch, y: y16, kind: hk };
                    }));
                }
                return true;
            }
            false
        })
    }))
}

/// Fast column solidity query over inclusive vertical range `y0..=y1` on an unedited Bay column (#2120).
#[inline]
pub fn solid_column_range(x: i32, z: i32, y0: i32, y1: i32) -> bool {
    if y0 > y1 {
        return false;
    }
    let origin = crate::world_source::origin();
    let [px, py0, pz] = origin.local_to_pack(x, y0, z);
    let py1 = origin.local_to_pack(x, y1, z)[1];
    solid_column_check(px, pz, py0, py1, None)
}

/// Fast column solidity query over three vertical heights `[y0, y1, y2]` on an unedited Bay column (#2120).
#[inline]
pub fn solid_column_3(x: i32, z: i32, y0: i32, y1: i32, y2: i32) -> bool {
    let origin = crate::world_source::origin();
    let [px, py0, pz] = origin.local_to_pack(x, y0, z);
    let py1 = origin.local_to_pack(x, y1, z)[1];
    let py2 = origin.local_to_pack(x, y2, z)[1];
    solid_column_check(px, pz, py0.min(py1).min(py2), py0.max(py1).max(py2), Some([py0, py1, py2]))
}

/// How an unedited Bay cell gives way to a body in it (kinds.rs `gives_way`, `Ground::yields`): 0 for air and for
/// what stops a body. The ground and the kerb, which every wheel touches every step, and the open air over them are
/// answered from the column cache without building the column; only a cell in what stands on it asks what it is.
#[inline]
pub fn yields_single(x: i32, y: i32, z: i32) -> f32 {
    let [x, y, z] = crate::world_source::origin().local_to_pack(x, y, z);
    if !STATE.with(|st| st.tunnels.borrow().near(x, z)) {
        let epoch = STATE.with(|st| st.pack_gen.get());
        if let Some(e) = STATE.with(|st| st.solid_get(x, z, epoch)) {
            if y > e.air_above || y <= e.g || y < e.ceil {
                return 0.0;
            }
        }
    }
    crate::kinds::gives_way(crate::kinds::material(kind_single_pack(x, y, z)))
}

/// Fast single-column top solid cell + 1 at or below `y` within `depth` cells (#73), or `i32::MIN` if none.
pub fn under(x: i32, y: i32, z: i32, depth: i32) -> i32 {
    let origin = crate::world_source::origin();
    let oy = origin.origin_cells[1];
    let [x, y, z] = origin.local_to_pack(x, y, z);
    let to_local = |py: i32| if py == i32::MIN { i32::MIN } else { py.saturating_sub(oy) };
    let epoch = STATE.with(|st| st.pack_gen.get());
    let in_tunnel = STATE.with(|st| st.tunnels.borrow().near(x, z));
    let cached = if in_tunnel { None } else { STATE.with(|st| st.solid_get(x, z, epoch).filter(|e| y < e.ceil)) };
    if let Some(e) = cached {
        return to_local(if y <= e.top {
            y + 1
        } else if e.top > y - depth {
            e.top + 1
        } else {
            i32::MIN
        });
    }
    if let Some(hit) = STATE.with(|st| st.under_get(x, y, z, depth, epoch)) {
        return to_local(hit);
    }
    let found = STATE.with(|st| state_with_ref(&st.packs, |packs| {
        with_kept_column(packs, x, z, None, epoch, |c, _| {
            if !in_tunnel && c.hero_n == 0 && c.bridges.is_empty() {
                let max_fix = c.fixtures.iter().map(|f| f.high).max().unwrap_or(i32::MIN);
                if matches!(c.what, What::Open) {
                    let top = c.g + c.kerb;
                    let ceil = c.fixtures.iter().map(|f| f.low).min().unwrap_or(i32::MAX);
                    let air_above = top.max(max_fix);
                    STATE.with(|st| st.solid_put(SolidEntry { x, z, epoch, top, g: c.g, ground: c.ground, ceil, air_above }));
                    if y < ceil {
                        return if y <= top { y + 1 } else if top > y - depth { top + 1 } else { i32::MIN };
                    }
                } else {
                    let col_top = match c.what {
                        What::By(_, _, roof, _, Some(t)) => t.top().max(roof + 4).max(c.g + c.kerb),
                        What::In(_, _, RoofColumn { roof, .. }, _) | What::By(_, _, roof, ..) | What::Mass(roof, ..) => (roof + 4).max(c.g + c.kerb),
                        What::Crown { top, trunk, .. } => crown_top(top, trunk).max(c.g + c.kerb),
                        What::Palm(PalmColumn { top, .. }) => top.max(c.g + c.kerb),
                        What::Open => unreachable!(),
                    };
                    let air_above = col_top.max(max_fix);
                    STATE.with(|st| st.solid_put(SolidEntry { x, z, epoch, top: c.g + c.kerb, g: c.g, ground: c.ground, ceil: i32::MIN, air_above }));
                }
            }
            let end = y - depth;
            let mut at = y;
            while at > end {
                if kind_at(c, x, at, z, 1) != 0 {
                    return at + 1;
                }
                at -= 1;
            }
            i32::MIN
        })
    }));
    STATE.with(|st| st.under_put(UnderEntry { x, y, z, depth, epoch, hit: found }));
    to_local(found)
}

/// What a column of the Bay holds, in one pack's knowledge: asked cell by cell with `kind_at`.
pub(super) struct Column<'a> {
    pub(super) g: i32,
    pub(super) road_top4: Option<i32>,
    /// The ground's top cell's kind, and how many cells of it stand over the ground (a pavement's kerb).
    pub(super) ground: Kind,
    pub(super) kerb: i32,
    pub(super) what: What<'a>,
    pub(super) fixtures: Vec<FixtureSpan>,
    /// Up to two overlapping landmarks this column is in (e.g. Fort Point under the Golden Gate arch), and each
    /// column's middle in its frame (u, w, in metres).
    pub(super) heroes: [Option<(Hero, f32, f32)>; 2],
    pub(super) hero_n: u8,
    pub(super) bridges: ColumnBridges,
}

pub(super) enum What<'a> {
    Open,
    /// In a building: its roof's cell, colour, whether its roof rises into a pitched gable behind the front,
    /// its clean wall-top eave height (above which interior roof slopes are painted `ROOFING` rather than stucco),
    /// (for stepped-back upper walls behind a lower wing) the lower roof height and depth into the step,
    /// and whether this column sits inside an elevated skybridge span.
    In(&'a Building, Probe, RoofColumn, bool),
    /// Just outside one, where its bays and cornice stand: how high its wall is there, and whether a pitched gable
    /// or taller upper wall rises directly behind it.
    By(&'a Building, Probe, i32, bool, Option<TreeWhat>),
    /// Leaves from foot to top, with an optional inclusive wood span for the trunk or a limb.
    Crown { foot: i32, top: i32, lower: Option<[i32; 2]>, trunk: Option<[i32; 2]>, tint: u8, edge: f32 },
    /// A species-aware palm column (slender curved ringed trunk, crownshaft, and radiating arched fronds).
    Palm(PalmColumn),
    /// A building seen from far, from a pack with no outlines: its roof's cell and colour, and its wall.
    Mass(i32, u8, Kind),
}

/// From a column's (x, z) to the middle of its cell. A fine column is named by its cell's low corner. A coarse one is
/// named by its middle already (boundary.rs), so half a cell more would be the next one's corner: every landmark
/// stood a whole coarse cell too far west and north at every coarse level, and its walls shaded themselves (#1867).
pub(super) fn to_middle(size: i32) -> f32 {
    if size == 1 { 0.5 } else { 0.0 }
}

/// The landmarks a column is in (up to two overlapping), where the world's cells are fine enough to show them.
/// Preserves the exact ascending order of `BayState::heroes` for overlap resolution.
pub(super) fn heroes_at(x: i32, z: i32, size: i32) -> ([Option<(Hero, f32, f32)>; 2], u8) {
    if size > landmarks::REALM_MOST || !STATE.with(|st| st.landmarks.get()) {
        return ([None, None], 0);
    }
    let half = to_middle(size);
    let mut near = [None; hero_index::NEAR_MOST];
    let mut n = 0;
    if hero_index::near_heroes(x, z, half, |h, u, w| {
        near[n] = Some((*h, u, w));
        n += 1;
    }) {
        if n <= 2 {
            return ([near[0], near[1]], n as u8);
        }
        let mut found = [near[0].unwrap(); hero_index::NEAR_MOST];
        for (to, from) in found.iter_mut().zip(near.iter().flatten()) {
            *to = *from;
        }
        return select_column_heroes(&found[..n], size);
    }
    heroes_asked(x, z, size)
}

/// `heroes_at` of the index itself, where more than a tile keeps reach the column.
pub(super) fn heroes_asked(x: i32, z: i32, size: i32) -> ([Option<(Hero, f32, f32)>; 2], u8) {
    const INLINE_CAP: usize = 8;
    let (inline, overflow, n) = with_hero_index(|all, idx| {
        let mut inline = [None; INLINE_CAP];
        let mut overflow: Vec<(Hero, f32, f32)> = Vec::new();
        let mut n = 0usize;
        let half = to_middle(size);
        idx.at_point(all, x, z, |h| {
            let (u, w) = h.local(x, z, half);
            if let Some(r) = landmarks::reach(h.sort) {
                if u >= r[0] && u < r[3] && w >= r[2] && w < r[5] {
                    if n < INLINE_CAP {
                        inline[n] = Some((*h, u, w));
                    } else {
                        if overflow.is_empty() {
                            overflow.reserve(INLINE_CAP * 2);
                            for entry in inline.iter().flatten() {
                                overflow.push(*entry);
                            }
                        }
                        overflow.push((*h, u, w));
                    }
                    n += 1;
                }
            }
            true
        });
        (inline, overflow, n)
    });
    if n <= 2 {
        return ([inline[0], inline[1]], n as u8);
    }
    if !overflow.is_empty() {
        return select_column_heroes(&overflow, size);
    }
    let first = inline[0].unwrap();
    let mut stack = [first; INLINE_CAP];
    for i in 1..n {
        stack[i] = inline[i].unwrap();
    }
    select_column_heroes(&stack[..n], size)
}

/// What a whole building (`houses`) has in this cell that is light built: goods, furniture, joinery. 0 for a wall, a floor
/// and all that stands anywhere else.
pub fn light_built(x: i32, y: i32, z: i32) -> Kind {
    let [x, y, z] = crate::world_source::origin().local_to_pack(x, y, z);
    let (heroes, n) = heroes_at(x, z, 1);
    heroes[..n as usize].iter().flatten().map(|(h, u, w)| landmarks::light_built(h.sort, (*u, *w), (y - h.at[1]) as f32 * 0.1 + 0.05)).find(|&k| k != 0).unwrap_or(0)
}

/// Which whole building a cell is a wall, a floor or anything else of, if it is of one.
pub(crate) fn house_at([x, y, z]: [i32; 3]) -> Option<u32> {
    let [x, y, z] = crate::world_source::origin().local_to_pack(x, y, z);
    let (heroes, n) = heroes_at(x, z, 1);
    heroes[..n as usize].iter().flatten().find(|(h, u, w)| landmarks::furnished(h.sort, |house| house.kind_at((*u, *w), (y - h.at[1]) as f32 * 0.1 + 0.05, 0.05)).is_some_and(|k| k != 0)).map(|(h, ..)| h.sort)
}

/// A piece of furniture in a whole building: which building, and which of its pieces.
#[derive(Clone, Copy, Debug)]
pub struct Piece {
    house: u32,
    piece: crate::houses::Piece,
    /// A column of the pack that is in it.
    column: [i32; 2],
}

impl PartialEq for Piece {
    fn eq(&self, other: &Self) -> bool {
        (self.house, self.piece) == (other.house, other.piece)
    }
}

/// The piece of furniture a cell stands by.
pub fn piece_at([x, y, z]: [i32; 3]) -> Option<Piece> {
    let [x, y, z] = crate::world_source::origin().local_to_pack(x, y, z);
    let (heroes, n) = heroes_at(x, z, 1);
    heroes[..n as usize].iter().flatten().find_map(|(h, u, w)| {
        landmarks::furnished(h.sort, |house| house.piece_at((*u, *w), (y - h.at[1]) as f32 * 0.1 + 0.05)).flatten().map(|piece| Piece { house: h.sort, piece, column: [x, z] })
    })
}

/// The pieces of furniture that are drawn anywhere in a column from `y[0]` up to `y[1]`, also where they are thinner than a cell.
pub fn pieces_in(x: i32, z: i32, y: [i32; 2], out: &mut Vec<Piece>) {
    let [x, low, z] = crate::world_source::origin().local_to_pack(x, y[0], z);
    let (heroes, n) = heroes_at(x, z, 1);
    for (h, u, w) in heroes[..n as usize].iter().flatten() {
        let mut some = Vec::new();
        landmarks::furnished(h.sort, |house| house.pieces_in((*u, *w), h.along, [low - h.at[1], low - h.at[1] + y[1] - y[0]], &mut some));
        out.extend(some.into_iter().map(|piece| Piece { house: h.sort, piece, column: [x, z] }).filter(|p| !out.contains(p)).collect::<Vec<_>>());
    }
}

/// Every cell a piece of furniture is drawn in, in the world.
pub fn piece_cells(piece: Piece) -> Vec<([i32; 3], crate::houses::PieceCell)> {
    let [ox, oy, oz] = crate::world_source::origin().local_to_pack(0, 0, 0);
    let (heroes, n) = heroes_at(piece.column[0], piece.column[1], 1);
    let Some((h, ..)) = heroes[..n as usize].iter().flatten().find(|(h, ..)| h.sort == piece.house) else { return Vec::new() };
    landmarks::furnished(h.sort, |house| {
        let mut cells = Vec::new();
        let Some([u0, w0, u1, w1]) = house.piece_plan(piece.piece) else { return cells };
        let (mut low, mut high) = ([i32::MAX; 2], [i32::MIN; 2]);
        for (u, w) in [(u0, w0), (u1, w0), (u0, w1), (u1, w1)] {
            let corner = [h.at[0] as f32 + (u * h.along[0] - w * h.along[1]) * 10.0, h.at[2] as f32 + (u * h.along[1] + w * h.along[0]) * 10.0];
            for a in 0..2 {
                low[a] = low[a].min(corner[a].floor() as i32 - 1);
                high[a] = high[a].max(corner[a].ceil() as i32 + 1);
            }
        }
        let mut column = Vec::new();
        for cz in low[1]..high[1] {
            for cx in low[0]..high[0] {
                house.piece_column(piece.piece, h.local(cx, cz, 0.5), h.along, &mut column);
                cells.extend(column.drain(..).map(|c| ([cx - ox, c.up + h.at[1] - oy, cz - oz], c)));
            }
        }
        cells
    }).unwrap_or_default()
}

/// Whether a column is in what a whole building (`houses`) reaches over.
pub(crate) fn in_house(x: i32, z: i32) -> bool {
    let [x, _, z] = crate::world_source::origin().local_to_pack(x, 0, z);
    heroes_at(x, z, 1).0.iter().flatten().any(|(h, ..)| h.sort >= crate::landmarks::HOUSES)
}

/// Whether a landmark (no whole building) is drawn in quarter cells anywhere in the box of cells from `low` to below `high`, or
/// so near it that it may be. The solver has no quarter cells: what they show it may have as air.
pub(crate) fn quarter_landmark_near(low: [i32; 3], high: [i32; 3]) -> bool {
    if !STATE.with(|st| st.landmarks.get()) {
        return false;
    }
    let origin = crate::world_source::origin();
    let (low, high) = (origin.local_to_pack(low[0], low[1], low[2]), origin.local_to_pack(high[0], high[1], high[2]));
    let (x, z) = (low[0].midpoint(high[0]), low[2].midpoint(high[2]));
    let reach = (high[0] as f32 - low[0] as f32).hypot(high[2] as f32 - low[2] as f32) * 0.05;
    let mut some = Vec::new();
    with_hero_index(|all, idx| idx.any_in_box(all, low[0], low[2], high[0], high[2], |h| {
        h.sort < landmarks::HOUSES && {
            let rows = [low[1] as f32 - 1.0, high[1] as f32 + 1.0].map(|y| (y - h.at[1] as f32) * 0.1);
            landmarks::quartered_within(h.sort, h.local(x, z, 0.0), h.along, reach, rows, 0.1, &mut some);
            !some.is_empty()
        }
    }))
}

/// Whether what a survey from the air has standing at a column up to `roof` is a landmark's deck, high over the ground `g`
/// there, or what stands on it. A pack with no outlines has it as a solid block from the ground up, and cells too coarse for
/// landmarks showed that: a tan wall across the Golden Gate's arch, and its north tower as a slab (#2325).
fn surveyed_deck(x: i32, z: i32, size: i32, g: i32, roof: i32) -> bool {
    if !STATE.with(|st| st.landmarks.get()) {
        return false;
    }
    // As far past the deck's edges as a sample of the survey and a cell reach. Something else far higher may stand there, but
    // not where the deck's own towers do. Only authored landmarks carry bridge decks.
    let (beside, tower) = (4.0 + size as f32 * 0.25, 3.0 + size as f32 * 0.05);
    let (reach, half) = ((beside * 10.0) as i32, to_middle(size));
    with_hero_index(|all, idx| {
        idx.authored().iter().any(|&hi| {
            let h = &all[hi as usize];
            if x < h.low[0] - reach || z < h.low[1] - reach || x > h.high[0] + reach || z > h.high[1] + reach {
                return false;
            }
            let (u, w) = h.local(x, z, half);
            landmarks::deck_beside(h.sort, u, w, beside).is_some_and(|(deck, past)| {
                let deck = h.at[1] + (deck * 10.0) as i32;
                deck - g > 120 && roof >= deck - 150 && (past <= tower || roof <= deck + 100)
            })
        })
    })
}

/// Whether a landmark comes anywhere near a building, before asking wall by wall.
pub(super) fn landmark_near(b: &Building) -> bool {
    if !STATE.with(|st| st.landmarks.get()) {
        return false;
    }
    with_hero_index(|all, idx| idx.any_in_box(all, b.low[0], b.low[1], b.high[0], b.high[1], |_| true))
}

/// Whether a landmark decides the cell at (x, y, z), solid or air, as `kind_outside_tunnels` has it. What is drawn
/// from a building's record (shop fronts, sashes, wall planes) has no wall left to stand on there (#2318).
pub(super) fn landmark_at(p: &Pack, x: i32, y: i32, z: i32) -> bool {
    landmark_over(x, y, z, || p.ground(x, z))
}

fn landmark_over(x: i32, y: i32, z: i32, ground: impl Fn() -> i32) -> bool {
    let (heroes, n) = heroes_at(x, z, 1);
    if n == 0 { return false; }
    let over_g = (y - ground()) as f32 * 0.1 + 0.05;
    heroes[..n as usize].iter().flatten().any(|(h, u, w)| {
        let up = (y - h.at[1]) as f32 * 0.1 + 0.05;
        landmarks::owns_world(h.sort, *u, up, over_g, *w) || landmarks::kind_at_world(h.sort, *u, up, over_g, *w, 0.1, h.along) != 0
    })
}

/// The share of a building's footprint that landmarks decide both a metre up and half way up, so a bridge over a roof
/// does not count. Asked of the whole outline and its own base, which every tile carrying the building has alike.
pub(super) fn landmark_share(p: &Pack, b: &Building) -> f32 {
    if !landmark_near(b) { return 0.0; }
    let (wide, deep) = (b.high[0] - b.low[0], b.high[1] - b.low[1]);
    let step = (wide.max(deep) / 40).max(3) as usize;
    let heights = [b.base + 10, (b.base + b.eave_med) / 2];
    let (mut inside, mut taken) = (0, 0);
    for z in (b.low[1]..=b.high[1]).step_by(step) {
        for x in (b.low[0]..=b.high[0]).step_by(step) {
            if p.point_inside(b, x, z) {
                inside += 1;
                taken += i32::from(heights.iter().all(|&y| landmark_over(x, y, z, || b.base)));
            }
        }
    }
    taken as f32 / inside.max(1) as f32
}

/// `landmark_at` every metre of a wall `width` long about `mid`. A landmark's outline can lie a few decimetres inside
/// the surveyed one (City Hall's does), so this looks a metre behind the plane too. The last half metre at each end is
/// left out, so a neighbour that only meets a landmark at its corner keeps its trim.
pub(super) fn landmark_on_wall(p: &Pack, mid: [f32; 2], n: [f32; 2], width: f32, y: i32) -> bool {
    let half = (width * 0.5 - 5.0).max(0.0);
    let steps = (half * 0.2).ceil() as i32;
    (0..=steps).any(|i| {
        let u = if steps == 0 { 0.0 } else { half * (2.0 * i as f32 / steps as f32 - 1.0) };
        [1.0, 5.0, 10.0].into_iter().any(|d| {
            let x = (mid[0] + n[1] * u - n[0] * d).floor() as i32;
            let z = (mid[1] - n[0] * u - n[1] * d).floor() as i32;
            landmark_at(p, x, y.max(p.ground(x, z) + 1), z)
        })
    })
}

/// The top solid cell of a measured stair tread. Its upper face is the walking height.
#[inline]
pub(super) fn tread_ground(places: &[Option<(Hero, f32, f32)>]) -> Option<f32> {
    if places.is_empty() {
        return None;
    }
    places.iter().flatten().find_map(|(h, u, w)| {
        landmarks::tread_at(h.sort, *u, *w).map(|height| h.at[1] as f32 + height * 10.0 - 1.0)
    })
}

// A fitted apron can extend into a former yard. The ordinary bank must
// revert to the hillside behind the slab, but never underneath that apron.
pub(super) fn on_lot_paving(x: i32, z: i32) -> bool {
    let (places, n) = heroes_at(x, z, 1);
    places[..n as usize].iter().flatten().any(|(h, u, w)| landmarks::paves(h.sort, *u, *w))
}

/// A rise of part of a cell over the fitted ground: whole cells over `g`, and the rise itself.
#[inline]
fn over_ground(rise: f32, h: f32, g: i32) -> (i32, f32) {
    (if rise > 0.0 { ((h + rise + 0.5).floor() as i32 - g).clamp(0, 1) } else { 0 }, rise)
}

/// Whether a building made whole from rules stands here, answered from its record without building it.
pub(super) fn on_house_lot(x: i32, z: i32) -> bool {
    let (places, n) = heroes_at(x, z, 1);
    places[..n as usize].iter().flatten().any(|(h, u, w)| h.sort >= landmarks::HOUSES && landmarks::erases_tree(h.sort, *u, *w))
}

/// Whether a column is of the street that was there before any whole building.
#[inline]
pub(super) fn keeps_street(p: &Pack, x: i32, z: i32, class: u8) -> bool {
    matches!(class & 7, ROAD | PAVEMENT) && !p.cell(x, z).is_some_and(|i| p.lot_edits.uncovered(i))
}

/// A cleared strip of the old footprint can become pavement. Stop at the existing street,
/// including surveyed kerbs, road markings and steps on the sidewalk. Clear the old roof
/// and tree flags even when a coarse sample has street material under the building.
#[inline]
pub(super) fn pave_lot_margin(p: &Pack, x: i32, z: i32, class: u8, places: &[Option<(Hero, f32, f32)>]) -> u8 {
    if places.is_empty() {
        return class;
    }
    let street_preserved = keeps_street(p, x, z, class);
    if street_preserved && class & (BUILT | CANOPY) == 0 {
        return class;
    }
    if !places.iter().flatten().any(|(h, u, w)| landmarks::paves(h.sort, *u, *w)) {
        return class;
    }
    if street_preserved {
        class & !(BUILT | CANOPY)
    } else {
        PAVEMENT
    }
}

/// Lower hillside mounds in the setback to the building's grade. Road and sidewalk samples
/// already have their own continuous grade, including where a surveyed kerb divides the two.
#[inline]
fn apron_cap_ground(p: &Pack, x: i32, z: i32, places: &[Option<(Hero, f32, f32)>]) -> Option<f32> {
    if places.is_empty() {
        return None;
    }
    // A surveyed kerb takes priority over a grass blend on a pavement sample.
    // Protect the raster street and the sidewalk that blends out past it.
    if p.cell(x, z).is_some_and(|i| {
        !p.lot_edits.uncovered(i)
            && (matches!(p.class[i] & 7, ROAD | PAVEMENT) || matches!(p.surface(x, z).0 & 7, ROAD | PAVEMENT))
    }) {
        return None;
    }
    places
        .iter()
        .flatten()
        .filter_map(|(h, u, w)| {
            landmarks::apron_cap_at(h.sort, *u, *w).map(|height| h.at[1] as f32 + height * 10.0 - 0.5)
        })
        .reduce(f32::min)
}

pub(super) fn column<'a>(packs: &'a [Pack], x: i32, z: i32, size: i32) -> Column<'a> {
    column_for_min_y(packs, x, z, size, None).0
}

pub(super) fn column_for_min_y<'a>(packs: &'a [Pack], x: i32, z: i32, size: i32, min_y: Option<i32>) -> (Column<'a>, bool) {
    crate::bodies::stats::built_a_column();
    let (heroes, hero_n) = heroes_at(x, z, size);
    let half = to_middle(size);
    let (mut bridges, near_motorway) = STATE.with(|st| state_with_ref(&st.bridges, |b| (b.eval_point(x as f32 + half, z as f32 + half, size), b.near_motorway(x, z))));
    let Some(p) = pick(packs, x, z, size) else {
        return (Column { g: BED, road_top4: None, ground: kind(SAND, OWN), kerb: 0, fixtures: Vec::new(), what: What::Open, heroes, hero_n, bridges }, false);
    };
    let tread = tread_ground(&heroes[..hero_n as usize]);
    let ground_height = tread.unwrap_or_else(|| {
        let base = p.ground_height(x, z);
        apron_cap_ground(p, x, z, &heroes[..hero_n as usize]).map_or(base, |cap| base.min(cap))
    });
    let g = p.ground_cells(x, z, ground_height);
    // A grounded ramp-in tail lies on the road it lands on (#2265): the ground's top as `road_top4` reads it.
    let here4 = ((ground_height + 1.0) * 4.0).round() as i32;
    bridges.yield_to_ground(x, z, |qx, qz| if (qx, qz) == (x, z) { here4 } else { ((p.ground_height(qx, qz) + 1.0) * 4.0).round() as i32 });
    let raw_class = p.cell(x, z).map_or(GRASS_HERE, |here| p.class[here]);
    let kerb_eligible = size <= 4 && p.cell(x, z).is_some_and(|here| p.kerb_settles(here));
    let facade = p.facade_idx(x, z, size);
    // Projecting walls also depend on the surveyed roadway above kerb height.
    let by_wall = size <= 2 && facade.is_some_and(|(_, q)| !q.inside && q.looks & 2 != 0);
    let need_kerbs = kerb_eligible && (raw_class & CANOPY != 0 || by_wall
        || min_y.is_none_or(|y| y <= g + 1 || (!p.stems.is_empty() && p.has_stem_near(x, z, y))));
    let skipped_kerbs = kerb_eligible && !need_kerbs;
    let raw_sdf = if need_kerbs {
        STATE.with(|st| st.resolve_kerb_cached(p, x, z, st.pack_gen.get()))
    } else {
        None
    };
    let (mut class, tint, kerb_sdf) = p.surface_with_kerbs(x, z, raw_sdf);
    if class & 7 == ROAD && heroes[..hero_n as usize].iter().flatten().any(|(h, u, w)| {
        landmarks::draped_road(h.sort, *u, *w, (g - h.at[1]) as f32 * 0.1)
    }) {
        class = GRASS_HERE;
    }
    class = pave_lot_margin(p, x, z, class, &heroes[..hero_n as usize]);
    // Where the graph's marks are drawn, the bake's paint and rails are not (`Marks`).
    let graphed = class & 7 == ROAD && marked_place(x, z);
    if graphed { class &= !96; }
    // Every road cell uses the city's single asphalt grey (`MEASURED_ASPHALT`), darker than pavement as in street
    // photographs (#450) and free of both aerial-tint blotches and dark `OWN` fallbacks under shadows/cars (#1114).
    let (mut ground, mut kerb) = match class & 7 {
        _ if tread.is_some() => (landmarks::LAID, 0),
        ROAD if class & 64 != 0 => (kind(STEEL, grey(8)), 0),
        ROAD if class & 32 != 0 => (kind(CONCRETE, grey(1)), 0),
        ROAD => (kind(ASPHALT, MEASURED_ASPHALT), 0),
        // Pavement a grey step under the concrete's own: in sun it read brighter than the street photographs' (#450).
        // Ignore raster cutout flags. Only surveyed openings interrupt the curb.
        PAVEMENT => (p.paving_kind(x, z, class), 1),
        GRASS_HERE => (kind(GRASS, grass_tint(OWN)), 0),
        // Elevated inland water (park ponds, lagoons, lakes, rivers): render as real water so it ripples and reflects (#60).
        WATER_HERE if g > 4 => (kind(WATER, colour(13, 5)), 0),
        WATER_HERE => (kind(SAND, OWN), 0),
        YARD => (p.yard_kind(x, z, tint, size), 0),
        _ => (kind(EARTH, OWN), 0),
    };
    if tread.is_none() && hero_n == 0 {
        apply_steep_slope(p, x, z, class, kerb_sdf, near_motorway, &mut ground, &mut kerb);
    }
    let tree = || p.tree_what(&heroes, x, z, g, size, class, tint).and_then(|t| t.clipped(&bridges, g));
    let vegetation = |tree| match tree {
        Some(TreeWhat::Crown { foot, top, lower, trunk, tint, edge }) => What::Crown { foot, top, lower, trunk, tint, edge },
        Some(TreeWhat::Palm(palm)) => What::Palm(palm),
        None => What::Open,
    };
    let house = p.house_mass(x, z, size, g);
    let what = match facade {
        Some((bi, probe)) if probe.inside => {
            let b = &p.buildings[bi];
            let roof = p.roof_column(bi, &probe, x, z, size, g, tint);
            let skybridge = p.in_skybridge(bi, x as f32 + 0.5, z as f32 + 0.5, 0.0);
            if skybridge && class & 7 != ROAD && kerb_sdf.is_none() && p.skybridge_over_road(packs, bi, x, z) {
                ground = kind(ASPHALT, MEASURED_ASPHALT);
                kerb = 0;
            }
            What::In(b, probe, roof, skybridge)
        }
        Some((bi, probe)) if size <= 2 && probe.looks & 2 != 0 => {
            // Only Style C extends plain street edges past the old 8-cell
            // limit. Preserve vegetation there, including a missing eave.
            let foliage = if probe.far >= 8.0 && probe.looks >> 24 == 0 { tree() } else { None };
            match p.projection_roof(bi, &probe, x, z) {
                Some((roof, stepped)) => What::By(&p.buildings[bi], probe, roof, stepped, foliage),
                None => vegetation(foliage),
            }
        }
        _ if house.is_some() || class & BUILT != 0 => match house.or_else(|| p.mass(x, z, g, tint)) {
            Some((roof, tint, wall)) => What::Mass(roof, tint, wall),
            None => What::Open,
        },
        _ => vegetation(tree()),
    };
    let what = match what {
        What::Mass(roof, _, _) if bridges.has_deck() && bridges.lowest_soffit_above(g).is_none_or(|s| roof >= s - 12) => {
            What::Open
        }
        What::Mass(roof, _, _) if surveyed_deck(x, z, size, g, roof) => What::Open,
        other => other,
    };
    // The ground's top in quarter cells, for the finest cells' ramp (`grade_rows`): a road's, a pavement's (over its
    // kerb, so the kerb keeps its height up a hill) and a bank's, wherever the ground is open to the sky. Only the
    // measured asphalt had it, and every pavement and bank up Nob Hill and Telegraph Hill was a stair of 10 cm (#450).
    // A flight of steps is that stair on purpose (#364).
    let ramped = size == 1 && tread.is_none() && class & 7 != WATER_HERE && !p.steps(x, z, class) && !matches!(what, What::In(.., false) | What::Mass(..));
    let mut rise = kerb as f32;
    if kerb == 1 && (ramped || size > 1) {
        (kerb, rise) = p.curb(x, z, ground_height, g);
    } else if kerb == 0 && ramped && kerb_sdf.is_none() {
        (kerb, rise) = over_ground(p.verge(x, z, class), ground_height, g);
    }
    let road_top4 = ramped.then(|| ((ground_height + 1.0 + rise) * 4.0).round() as i32);
    let mut fixtures = p.fixture_spans(x, z, size);
    clear_cables(&mut fixtures, g);
    if let Some(soffit) = bridges.lowest_soffit_above(g) {
        fixtures.retain(|f| f.high < soffit - 2);
    }
    (Column { g, road_top4, ground, kerb, fixtures, what, heroes, hero_n, bridges }, skipped_kerbs)
}

/// Like `kind_at`, but uses `landmarks::kind_at_world_no_build` for heroes so distant rays never build houses.
fn kind_at_distant(c: &Column, x: i32, y: i32, z: i32, size: i32) -> Kind {
    tunnel_at(c, x, y, z, size).unwrap_or_else(|| {
        if let Some(ground) = ground_kind(c, x, y, z, size) {
            return ground;
        }
        let (_, over_g) = hero_heights(c, 0, y, size);
        let mut owned_air = false;
        for slot in 0..c.hero_n as usize {
            if let Some((h, u, w)) = c.heroes[slot] {
                let (up, _) = hero_heights(c, h.at[1], y, size);
                let made = landmarks::kind_at_world_no_build(h.sort, u, up, over_g, w, size as f32 * 0.1, h.along);
                if made != 0 {
                    return made;
                }
                if landmarks::owns_world(h.sort, u, up, over_g, w) {
                    owned_air = true;
                }
            }
        }
        if owned_air { 0 } else { kind_past_heroes(c, x, y, z, size) }
    })
}

/// The kind of the cell whose low corner is at height `y` in a column (cells of `size`: `y` is a multiple of it).
pub(super) fn kind_at(c: &Column, x: i32, y: i32, z: i32, size: i32) -> Kind {
    tunnel_at(c, x, y, z, size).unwrap_or_else(|| kind_outside_tunnels(c, x, y, z, size))
}

/// What a tunnel makes of that cell, if it has a say.
pub(super) fn tunnel_at(c: &Column, x: i32, y: i32, z: i32, size: i32) -> Option<Kind> {
    // A coarse cell is what its middle is.
    let gf = c.road_top4.map(|t4| (t4 - c.kerb * 4) as f32 * 0.25 - 1.0).unwrap_or(c.g as f32);
    STATE.with(|st| st.tunnels.borrow().kind_at(x, y + size / 2, z, size, Some(gf)))
}

/// The sector maker can exclude tunnels for its entire horizontal extent.
pub(super) fn kind_outside_tunnels(c: &Column, x: i32, y: i32, z: i32, size: i32) -> Kind {
    if let Some(ground) = ground_kind(c, x, y, z, size) {
        return ground;
    }
    // Streamed landmarks (`LND1`): check all overlapping packs; what a pack says wins, and where a pack owns its
    // place, its air clears underlying lidar clutter.
    let (_, over_g) = hero_heights(c, 0, y, size);
    let mut owned_air = false;
    for slot in 0..c.hero_n as usize {
        if let Some((h, u, w)) = c.heroes[slot] {
            let (up, _) = hero_heights(c, h.at[1], y, size);
            let made = landmarks::kind_at_world(h.sort, u, up, over_g, w, size as f32 * 0.1, h.along);
            if made != 0 {
                return made;
            }
            if landmarks::owns_world(h.sort, u, up, over_g, w) {
                owned_air = true;
            }
        }
    }
    if owned_air { 0 } else { kind_past_heroes(c, x, y, z, size) }
}

/// A cell's middle over a landmark's foot and over the ground, metres.
#[inline]
fn hero_heights(c: &Column, foot: i32, y: i32, size: i32) -> (f32, f32) {
    ((y - foot) as f32 * 0.1 + size as f32 * 0.05, (y - c.g) as f32 * 0.1 + size as f32 * 0.05)
}

/// What the landmarks over a column make of its cells `cells` of a sector, `low_y` its floor: each cell's kind, and a bit
/// for each whose air is a landmark's own. The same as `kind_outside_tunnels` asks cell by cell. `layers` is the
/// sector's, one for each landmark it was given (`Hero::sort`).
pub(super) fn heroes_column(c: &Column, low_y: i32, k: i32, cells: std::ops::Range<usize>, layers: &mut Vec<(u32, [landmarks::Layers; 2])>, made: &mut [Kind; 64]) -> u64 {
    let size = 1 << k;
    let mut owned = 0;
    // A house has no layers of bricks, and a street of them would be a long list to look through.
    let mut none = Default::default();
    for (h, u, w) in c.heroes[..c.hero_n as usize].iter().flatten() {
        let own = if h.sort >= landmarks::HOUSES {
            &mut none
        } else {
            let at = layers.iter().position(|l| l.0 == h.sort).unwrap_or_else(|| {
                layers.push((h.sort, Default::default()));
                layers.len() - 1
            });
            &mut layers[at].1
        };
        owned |= landmarks::column_at_world(h.sort, own, (*u, *w), h.along, size as f32 * 0.1, |i| hero_heights(c, h.at[1], low_y + ((i as i32) << k), size), cells.clone(), made);
    }
    owned
}

/// The ground's own cell, or None above it.
pub(super) fn ground_kind(c: &Column, x: i32, y: i32, z: i32, size: i32) -> Option<Kind> {
    let mid = y + size / 2;
    if mid > c.g {
        return None;
    }
    if mid < c.g - 3 * size.max(2) {
        return Some(strata_kind(x, mid, z, c.g, c.ground, size));
    }
    for slot in 0..c.hero_n as usize {
        if let Some((h, u, w)) = c.heroes[slot] {
            if h.sort < landmarks::HOUSES
                && let Some(surf) = landmarks::surface_at_world(h.sort, u, w, (c.g - h.at[1]) as f32 * 0.1)
            {
                return Some(surf);
            }
        }
    }
    Some(strata_kind(x, mid, z, c.g, c.ground, size))
}

/// What stands over the ground where no landmark does.
pub(super) fn kind_past_heroes(c: &Column, x: i32, y: i32, z: i32, size: i32) -> Kind {
    let mid = y + size / 2;
    // Surveyed elevated highway bridges, viaducts, overpass ramps, and concrete piers (#228).
    if !c.bridges.is_empty() {
        let br = bridges::kind_at(&c.bridges, c.g, mid, size);
        if br != 0 {
            return br;
        }
    }
    for fixture in &c.fixtures {
        if mid >= fixture.low && mid <= fixture.high { return fixture.rod[7] as Kind; }
    }
    match &c.what {
        What::Open => if size == 1 && mid <= c.g + c.kerb { c.ground } else { 0 },
        What::In(b, p, RoofColumn { roof, tint, .. }, true) => {
            if size == 1 && mid <= c.g + c.kerb {
                return c.ground;
            }
            let clear_y = c.g + SKYBRIDGE_CLEAR;
            if mid > *roof || *roof < clear_y + 4 || mid < clear_y {
                0
            } else if mid > *roof - size {
                if living_roof_foliage(*tint) {
                    kind(GRASS, grass_tint(*tint))
                } else {
                    kind(ROOFING, roof_tint(*tint, || style_c_key(b)))
                }
            } else if mid < clear_y + 4 {
                kind(CONCRETE, grey(5))
            } else if p.far < 3.0 * size as f32 && size <= 8 {
                let deck_y = mid - clear_y;
                let deck_h = (*roof - clear_y).max(12);
                if deck_y < 11 || deck_y >= deck_h - 4 {
                    kind(CONCRETE, grey(4))
                } else if (p.along as i32).rem_euclid(18) < 2 {
                    kind(STEEL, grey(11))
                } else {
                    kind(GLASS, colour(13, 8))
                }
            } else {
                let _ = b;
                kind(CONCRETE, grey(5))
            }
        }
        What::In(b, p, RoofColumn { roof, tint, pitched, wall_top, step_below, step_far }, false) => {
            let on_roof_slope = mid > *wall_top && mid <= *step_below && slope_reaches_wall(b, p, size, *pitched, *roof - *wall_top);
            let cell = if mid > *roof {
                0
            } else if mid > *roof - size || on_roof_slope {
                if material(b.wall) == GLASS {
                    kind(GLASS, colour(14, 7))
                } else if living_roof_foliage(*tint) {
                    kind(GRASS, grass_tint(*tint))
                } else {
                    kind(ROOFING, style_c_deck(*tint, b, p.far, size))
                }
            } else if let Some(form) = tower_base(b, p, mid - c.g, size) {
                form
            } else if size <= 2 && p.shop.is_none() && p.far < 12.0 && mid - c.g <= 32 && (p.looks >> 24) & 8 != 0 {
                let entry_y = p.house.steps.or(p.house.threshold).map_or(c.g, |grade| b.base + grade);
                if let Some(alc) = stoop_alcove(b, p, *roof - entry_y, mid - entry_y, p.far, size) {
                    alc
                } else if p.far < 3.0 * size as f32 {
                    front(b, p, mid - b.base, *roof - b.base, mid - c.g, p.far, size, *pitched)
                } else {
                    wall_at(b, mid - c.g)
                }
            } else if (p.far < 3.0 * size as f32 && size <= 8) || p.shop.is_some_and(|shop| mid - b.base <= shop.belt) {
                front(b, p, mid - b.base, *roof - b.base, mid - c.g, p.far, size, *pitched)
            } else if mid >= b.base + b.storey && mid > step_below.saturating_add(4) && *step_far < 3.0 * size as f32 && size <= 4 {
                front(b, p, mid - b.base, *roof - b.base, (mid - c.g).max(32), *step_far, size, *pitched)
            } else {
                wall_at(b, mid - c.g)
            };
            // Place-supplied coordinate wall overrides (streamed `WRL1` rules pack; empty by default).
            if cell == b.wall {
                let overridden = STATE.with(|st| st.rules.borrow().apply_wall_override(cell, x, mid, z, *roof, b.low, b.high));
                if overridden != cell {
                    overridden
                } else if p.far < 5.0 && p.long >= 235.0 {
                    frontage::paint(b, p)
                } else {
                    cell
                }
            } else {
                cell
            }
        }
        What::Mass(roof, tint, wall) => if mid > *roof { 0 } else if mid > *roof - size {
            if material(*wall) == GLASS && *tint == OWN {
                kind(CONCRETE, colour(14, 7))
            } else if living_roof_foliage(*tint) {
                kind(GRASS, grass_tint(*tint))
            } else {
                kind(ROOFING, *tint)
            }
        } else if material(*wall) == GLASS {
            let ci = (*wall >> 8) as u8;
            kind(CONCRETE, if ci != 0 { ci } else { colour(14, 7) })
        } else {
            *wall
        },
        What::By(b, p, roof, stepped, tree) => {
            let foliage = || tree.as_ref().map_or(0, |t| tree_cell(t, c, x, z, mid, size));
            if size == 1 && mid <= c.g + c.kerb {
                return c.ground;
            }
            let (up, top) = (mid - b.base, *roof - b.base);
            let detail = p.looks >> 24;
            let street_y = mid - c.g;
            let on_road = material(c.ground) == ASPHALT || (c.kerb == 0 && material(c.ground) == STEEL);
            // Recessed residential entry portal surround (overhead portico hood + flanking pilasters + flush
            // 20 cm doorstep threshold — never intruding into navigable sidewalks or road carriageways, #834).
            if size <= 2 && detail & 8 != 0 && !on_road {
                // A fitted threshold already includes any stair landing.
                // Test clearance from that same datum across the jambs.
                let entry_y = p.house.threshold.map_or(c.g, |grade| b.base + grade);
                if let Some(spec) = stoop_spec(b, p, *roof - entry_y) {
                    let dx = (p.along - spec.center).abs();
                    let street_y = p.house.steps.map_or(mid - entry_y, |grade| up - grade);
                    if p.house.steps.is_some() {
                        if let Some(k) = frontage::stair(b, p, dx, street_y, size) { return k; }
                    }
                    let dy = street_y - spec.portal_h;
                    if !frontage::omit_ironwork(size) && (-3..0).contains(&dy) && dx >= spec.half_w - 0.5
                        && dx <= spec.half_w + 2.2 && p.far <= (5 + dy) as f32
                    {
                        return b.trim;
                    }
                    if (0..=2).contains(&dy) && dx <= spec.half_w + 2.2 {
                        let hood_out = 4.0 + dy as f32;
                        if p.far <= hood_out {
                            if street_y == spec.portal_h && p.far <= 1.5 {
                                let pal = arch::VictorianPalette::from_building(b.wall, b.trim, b.seed);
                                return pal.accent;
                            }
                            return b.trim;
                        }
                    }
                    if street_y >= 1 && street_y < spec.portal_h && dx >= spec.half_w - 0.2 && dx <= spec.half_w + 1.4 && p.far <= 1.8 {
                        return b.trim;
                    }
                    if street_y <= 1 && dx <= spec.half_w + 1.2 && p.far <= 2.0 {
                        return kind(CONCRETE, grey(4));
                    }
                }
            }
            if let Some(shop) = p.shop {
                if up <= shop.belt {
                    return if on_road || shop.belt >= top - 3 { foliage() } else { shop.outside(b, p, up, street_y).unwrap_or_else(foliage) };
                }
            } else if detail & 16 != 0 && !b.traits.forbids_awning() && !on_road && p.along > 2.0 && p.along < p.long - 2.0 && p.far < 14.0 {
                // Anchor awnings horizontally to the building's solid floor belt between storeys so a sloped hill
                // never drags a diagonal tent across upper-floor windows, and ensure 2.3 m+ sidewalk headroom.
                let storey = b.storey.max(20);
                let floor_idx = (c.g + 26 - b.base + storey - 1).div_euclid(storey).max(1);
                let canopy_wall = b.base + floor_idx * storey + 2;
                if canopy_wall >= c.g + 28 && canopy_wall <= c.g + 44 && canopy_wall <= *roof - 6 {
                    let canopy = canopy_wall - (p.far * 0.42) as i32;
                    if (canopy - 1..=canopy).contains(&mid) || (p.far > 12.0 && (canopy - 4..canopy).contains(&mid)) {
                        let stripe = p.along as i32 / 4 % 2 == 0;
                        let aw = match b.seed % 7 {
                            0 => if stripe { grey(2) } else { colour(0, 8) },    // burgundy & cream stripe
                            1 => if stripe { grey(2) } else { colour(14, 8) },   // navy & cream stripe
                            2 => if stripe { grey(2) } else { colour(8, 8) },    // forest green & cream stripe
                            3 => if stripe { grey(2) } else { colour(2, 7) },    // terracotta & cream stripe
                            4 => grey(11),                                       // charcoal canvas
                            5 => colour(14, 9),                                  // deep navy canvas
                            _ => colour(1, 8),                                   // dark rust canvas
                        };
                        return kind(PLASTER, aw);
                    }
                }
            }
            if detail & 32 != 0 && up >= b.storey - 2 && up < top - 5 && !frontage::omit_ironwork(size) {
                if !on_road && street_y >= 23 {
                    if let Some(iron) = frontage::fire_escape(b, p, up, top, size) {
                        return iron;
                    }
                }
            }
            // Multi-step classical roofline cornice & eave trim (preserving all #60 stepped/pitched/short guards).
            if let Some(k) = cornice_at(b, p, up, top, *stepped, size) {
                return style_c_cap(k, b, up - top, size);
            }
            // Keep the road clear of low projecting bays, even on a steep cross slope.
            if on_road && street_y < SKYBRIDGE_CLEAR {
                return foliage();
            }
            // Rich 3D bay-window projections on flat-fronted residential street fronts.
            if let Some(k) = synthetic_bay_at(b, p, up, top, street_y, size) {
                return if k == b.wall && p.long >= 235.0 { frontage::paint(b, p) } else { k };
            }
            // 3D projecting window hoods, sills, pilasters, and belt courses on surveyed-bay & flat residential windows.
            if let Some(k) = window_surround_at(b, p, up, top, street_y, size) {
                return k;
            }
            foliage()
        }
        What::Crown { foot, top, lower, trunk, tint, edge } => tree_cell(&TreeWhat::Crown {
            foot: *foot, top: *top, lower: *lower, trunk: *trunk, tint: *tint, edge: *edge,
        }, c, x, z, mid, size),
        What::Palm(palm) => tree_cell(&TreeWhat::Palm(*palm), c, x, z, mid, size),
    }
}

pub(super) fn tree_cell(tree: &TreeWhat, c: &Column, x: i32, z: i32, mid: i32, size: i32) -> Kind {
    // Where the page draws the stem, its cells hold what is under it: the raised sidewalk, or air.
    let wood = |bark: Kind| {
        if !trees::omit_trunks(size) {
            bark
        } else if size == 1 && mid <= c.g + c.kerb {
            c.ground
        } else {
            0
        }
    };
    match tree {
        TreeWhat::Crown { foot, top, lower, trunk, tint, edge } => {
            let (foot, top) = match lower {
                Some([a, b]) if mid < *foot => (a, b),
                _ => (foot, top),
            };
            let grounded_bush = trunk.is_none() && *foot == c.g + 1;
            if trunk.is_some_and(|[a, b]| mid >= a && mid <= b) {
                wood(kind(WOOD, colour(2, 9)))
            } else if size == 1 && mid <= c.g + c.kerb {
                c.ground
            } else if mid < *foot || mid > *top {
                0
            } else {
                // Keep the outer sprays continuous from tip to base. Cutting holes
                // through a thin edge can leave a few leaf cells hanging in midair.
                let spray = hash3((x + z) >> 2, mid >> 2, (x - z) >> 2, 91);
                if !grounded_bush && size <= 2 && trunk.is_none()
                    && mid >= *foot + 5 && mid <= *top - 5 && *top - *foot >= 27
                    && spray & 15 < if *edge > 0.58 { 3 } else { 2 } {
                    return 0;
                }
                let lower = mid < *foot + (*top - *foot) * 2 / 5;
                // Warm new growth in small sprays above the cooler interior.
                // Vary the skirt of a shrub without cutting holes in its base.
                let leaf_col = match (lower, (spray >> 4) & 7) {
                    (true, 0..=4) => colour(7, 6),
                    (false, 0) if mid >= *top - 4 => colour(6, 3),
                    (_, 1..=3) => colour(7, 5),
                    _ => foliage_tint(if measured_foliage(*tint) { *tint } else { colour(6, 5) }, lower),
                };
                kind(LEAVES, leaf_col)
            }
        }
        TreeWhat::Palm(palm) => {
            if mid >= palm.trunk_lo as i32 && mid <= palm.trunk_hi as i32 {
                if mid >= palm.shaft_lo as i32 {
                    kind(LEAVES, if palm.is_fan { colour(6, 5) } else { colour(7, 5) })
                } else {
                    // Scars from shed leaf bases wrap the stem in broken bands.
                    let band = (mid - palm.base_g + (hash(x, z, 14) & 1) as i32) & 3;
                    wood(kind(WOOD, if band == 0 { colour(2, 9) } else { colour(3, 9) }))
                }
            } else if size == 1 && mid <= c.g + c.kerb {
                c.ground
            } else {
                for f in &palm.fronds[..palm.frond_n as usize] {
                    if mid >= f.lo as i32 && mid <= f.hi as i32 {
                        return kind(LEAVES, f.colour);
                    }
                }
                0
            }
        }
    }
}

/// How high the ground is at a column: its top cell (cached per `(x, z, pack_gen)` like `footing`).
pub fn ground(x: i32, z: i32) -> i32 {
    let epoch = STATE.with(|st| st.pack_gen.get());
    if let Some(y) = STATE.with(|st| st.ground_get(x, z, epoch)) {
        return y;
    }
    let y = STATE.with(|st| state_with_ref(&st.packs, |packs| packs.iter().find(|p| p.holds(x, z)).map_or(BED, |p| {
        let (places, n) = heroes_at(x, z, 1);
        tread_ground(&places[..n as usize]).map_or_else(
            || {
                let base = p.ground_height(x, z);
                let capped = apron_cap_ground(p, x, z, &places[..n as usize]).map_or(base, |cap| base.min(cap));
                p.ground_cells(x, z, capped)
            },
            |height| height.round() as i32,
        )
    })));
    STATE.with(|st| st.ground_put(GroundEntry { x, z, epoch, y }));
    y
}

/// Where someone on foot stands at a column, whether it is paved, and the sort of place (always 0: the town's
/// blocks are not the Bay's). On a roof where a building stands. Fast direct path with 2048/1024-entry cache (avoids
/// `fixture_spans` Vec allocations, `trunk`, `nearby_asphalt`, and `What::By` work done by full `column()`).
pub fn footing(x: i32, z: i32) -> (i32, bool, i32) {
    let epoch = STATE.with(|st| st.pack_gen.get());
    if let Some((y, paved)) = STATE.with(|st| st.footing_get(x, z, epoch)) {
        return (y, paved, 0);
    }
    let (y, paved) = STATE.with(|st| state_with_ref(&st.packs, |packs| footing_uncached(packs, x, z)));
    STATE.with(|st| st.footing_put(FootingEntry { x, z, epoch, y, paved }));
    (y, paved, 0)
}

/// Where someone set down on a column from over it stands: `footing`, but on top of a house made whole that covers it.
/// `footing` has the ground of the house's lot there, for whoever walks through its rooms.
pub fn roof_footing(x: i32, z: i32) -> i32 {
    let feet = footing(x, z).0;
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        let c = column(packs, x, z, 1);
        let covers = |(h, u, w): &&(Hero, f32, f32)| h.sort >= landmarks::HOUSES && landmarks::owns_world(h.sort, *u, 0.0, 0.0, *w);
        let Some(over) = c.heroes[..c.hero_n as usize].iter().flatten().filter(covers).filter_map(|(h, ..)| Some(h.at[1] + (landmarks::reach(h.sort)?[4] * 10.0).ceil() as i32)).max() else {
            return feet;
        };
        let (mut cells, mut layers) = (HeroSlab::NONE, Vec::new());
        (feet..=over).rev().find(|&y| cells.kind(&c, [x, y, z], &mut layers) != 0).map_or(feet, |y| y + 1)
    }))
}

pub(super) fn footing_uncached(packs: &[Pack], x: i32, z: i32) -> (i32, bool) {
    let (heroes, hero_n) = heroes_at(x, z, 1);
    let Some(p) = pick(packs, x, z, 1) else {
        return (BED + 1, false);
    };
    let tread = tread_ground(&heroes[..hero_n as usize]);
    let ground_height = tread.unwrap_or_else(|| {
        let base = p.ground_height(x, z);
        apron_cap_ground(p, x, z, &heroes[..hero_n as usize]).map_or(base, |cap| base.min(cap))
    });
    let g = p.ground_cells(x, z, ground_height);
    let mut skybridge_bi: Option<usize> = None;
    if let Some((bi, probe)) = p.building_inside(x, z) {
        let b = &p.buildings[bi];
        let skybridge = p.in_skybridge(bi, x as f32 + 0.5, z as f32 + 0.5, 0.0);
        if skybridge {
            skybridge_bi = Some(bi);
        } else if tower_base(b, &probe, 16, 1) != Some(0) {
            let roof = p.roof_column(bi, &probe, x, z, 1, g, 0);
            return (roof.roof + 1, false);
        }
    }
    if tread.is_some() {
        return (g + 1, true);
    }
    let raw_sdf = if p.cell(x, z).is_some_and(|here| p.kerb_settles(here)) {
        STATE.with(|st| st.resolve_kerb_cached(p, x, z, st.pack_gen.get()))
    } else {
        None
    };
    let (mut class, _, kerb_sdf) = p.surface_with_kerbs(x, z, raw_sdf);
    if class & 7 == ROAD && heroes[..hero_n as usize].iter().flatten().any(|(h, u, w)| {
        landmarks::draped_road(h.sort, *u, *w, (g - h.at[1]) as f32 * 0.1)
    }) {
        class = GRASS_HERE;
    }
    class = pave_lot_margin(p, x, z, class, &heroes[..hero_n as usize]);
    if let Some(bi) = skybridge_bi {
        if class & 7 != ROAD && kerb_sdf.is_none() && p.skybridge_over_road(packs, bi, x, z) {
            return (g + 1, true);
        }
    }
    let sort = class & 7;
    let (mut ground, mut kerb) = match sort {
        ROAD if class & 64 != 0 && !marked_place(x, z) => (kind(STEEL, grey(8)), 0),
        ROAD => (kind(ASPHALT, OWN), 0),
        PAVEMENT => (p.paving_kind(x, z, class), 1),
        YARD => (
            if p.in_parking_lot(x, z) && p.ground_slope_sq(x, z) <= crate::place_rules::PARKING_MAX_SLOPE_SQ {
                kind(ASPHALT, MEASURED_ASPHALT)
            } else {
                kind(CONCRETE, OWN)
            },
            0,
        ),
        _ => (kind(EARTH, OWN), 0),
    };
    if hero_n == 0 {
        let near_motorway = STATE.with(|st| state_with_ref(&st.bridges, |b| b.near_motorway(x, z)));
        apply_steep_slope(p, x, z, class, kerb_sdf, near_motorway, &mut ground, &mut kerb);
    }
    if kerb == 1 && !p.steps(x, z, class) {
        kerb = p.curb(x, z, ground_height, g).0;
    } else if kerb == 0 && kerb_sdf.is_none() {
        kerb = over_ground(p.verge(x, z, class), ground_height, g).0;
    }
    if let Some(rise) = STATE.with(|st| state_with_ref(&st.kerbs, |k| k.platforms.deck_rise(x, z))) {
        return (g + 1 + rise, true);
    }
    (g + 1 + kerb, matches!(material(ground), CONCRETE | ASPHALT))
}

/// Fast direct 16×16 walkable heightfield span extraction for an unedited Bay nav tile `(tx, tz)`.
/// Evaluates only the 256 nav columns (skipping `Ground::keep()` and 16× wasted columns), fast-pathing
/// simple `What::Open` street/plaza/park columns in O(1) without scanning `y_lo..y_hi`.
pub(crate) fn extract_nav_spans(
    tx: i32,
    tz: i32,
    y_lo: i32,
    y_hi: i32,
    min_foot: i32,
) -> (Vec<crate::nav::heightfield::NavSpan>, [u8; crate::nav::heightfield::TILE_COL_COUNT]) {
    use crate::nav::heightfield::{TILE_COL_COUNT, TILE_COLS};
    let mut raw_spans = Vec::with_capacity(TILE_COL_COUNT * 2);
    let mut col_counts = [0u8; TILE_COL_COUNT];
    extract_nav_spans_rows(tx, tz, y_lo, y_hi, min_foot, 0, TILE_COLS, &mut raw_spans, &mut col_counts);
    (raw_spans, col_counts)
}

/// Row-sliced variant of `extract_nav_spans` (`cz` in `row_start..row_end`) so `TileExtract::step` spreads
/// unedited Bay nav tile bakes across multiple sub-millisecond frames instead of stalling 4 ms in one tick (#2855).
#[allow(clippy::too_many_arguments)]
pub(crate) fn extract_nav_spans_rows(
    tx: i32,
    tz: i32,
    y_lo: i32,
    y_hi: i32,
    min_foot: i32,
    row_start: usize,
    row_end: usize,
    raw_spans: &mut Vec<crate::nav::heightfield::NavSpan>,
    col_counts: &mut [u8; crate::nav::heightfield::TILE_COL_COUNT],
) {
    use crate::nav::heightfield::{AGENT_TALL, NavSpan, SPAN_RUBBLE, TILE_COLS, col_center, col_index};
    let origin = crate::world_source::origin();
    let [ox, oy, oz] = origin.origin_cells;
    let y_lo = y_lo.saturating_add(oy);
    let y_hi = y_hi.saturating_add(oy);
    let min_foot = min_foot.saturating_add(oy);
    let start_len = raw_spans.len();
    let stop_down = (y_lo - 64).max(min_foot - 1);
    let mut layers = Vec::new();
    let r0 = row_start.min(TILE_COLS);
    let r1 = row_end.min(TILE_COLS);
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        for cz in r0..r1 {
            let wz = col_center(tz, cz).saturating_add(oz);
            for cx in 0..TILE_COLS {
                let wx = col_center(tx, cx).saturating_add(ox);
                let cidx = col_index(cx, cz);
                let c = column(packs, wx, wz, 1);
                let in_tunnel = STATE.with(|st| st.tunnels.borrow().near(wx, wz));
                if c.hero_n == 0 && c.fixtures.is_empty() && c.bridges.is_empty() && !in_tunnel {
                    let solid_top: Option<(i32, Kind)> = match &c.what {
                        What::Open => Some((c.g + c.kerb, c.ground)),
                        What::In(b, p, RoofColumn { roof, step_below, .. }, false)
                            if !(2..=3).contains(&b.special)
                                && p.far >= if (p.looks >> 24) & 8 != 0 { 12.0 } else { 3.0 }
                                && *step_below == i32::MAX =>
                        {
                            Some((*roof, kind_at(&c, wx, *roof, wz, 1)))
                        }
                        What::Mass(roof, _, _) => Some((*roof, kind_at(&c, wx, *roof, wz, 1))),
                        _ => None,
                    };
                    if let Some((top, floor_k)) = solid_top {
                        let foot_y = top + 1;
                        let mat = material(floor_k);
                        if floor_k != 0
                            && top >= stop_down
                            && top < y_hi
                            && mat != WATER
                            && foot_y >= min_foot
                            && y_hi - foot_y >= AGENT_TALL
                            && raw_spans.len() < (u16::MAX as usize) - 1
                        {
                            raw_spans.push(NavSpan {
                                y: foot_y,
                                clearance: u16::MAX,
                                material: mat,
                                flags: if rubble(floor_k) { SPAN_RUBBLE } else { 0 },
                                region: u16::MAX,
                                edge_start: 0,
                                edge_count: 0,
                                col: cidx as u8,
                            });
                            col_counts[cidx] = 1;
                        }
                        continue;
                    }
                }
                let mut has_floor = false;
                let mut emitted = false;
                let mut floor_y = 0i32;
                let mut floor_mat = 0u8;
                let mut floor_flags = 0u8;
                let mut air_run = 0u16;
                let mut last_span = u16::MAX;
                let mut heroes = HeroSlab::NONE;
                let mut kind = |y: i32| crate::nav::heightfield::walked(if in_tunnel { kind_at(&c, wx, y, wz, 1) } else { heroes.kind(&c, [wx, y, wz], &mut layers) });
                let k0 = kind(y_lo);
                if k0 == 0 {
                    let mut py = y_lo - 1;
                    while py >= stop_down {
                        let kp = kind(py);
                        if kp != 0 {
                            let mat = material(kp);
                            if mat != WATER && py + 1 >= min_foot {
                                has_floor = true;
                                floor_y = py + 1;
                                floor_mat = mat;
                                floor_flags = if rubble(kp) { SPAN_RUBBLE } else { 0 };
                                air_run = (y_lo - (py + 1)).min(u16::MAX as i32) as u16;
                                if air_run >= AGENT_TALL as u16 && raw_spans.len() < (u16::MAX as usize) - 1 {
                                    let idx = raw_spans.len() as u16;
                                    raw_spans.push(NavSpan {
                                        y: floor_y,
                                        clearance: air_run,
                                        material: floor_mat,
                                        flags: floor_flags,
                                        region: u16::MAX,
                                        edge_start: 0,
                                        edge_count: 0,
                                        col: cidx as u8,
                                    });
                                    col_counts[cidx] = col_counts[cidx].saturating_add(1);
                                    emitted = true;
                                    last_span = idx;
                                }
                            }
                            break;
                        }
                        py -= 1;
                    }
                }
                for y in y_lo..y_hi {
                    let k = kind(y);
                    if k == 0 {
                        if has_floor {
                            air_run = air_run.saturating_add(1);
                            if !emitted {
                                if air_run >= AGENT_TALL as u16
                                    && raw_spans.len() < (u16::MAX as usize) - 1
                                    && col_counts[cidx] < u8::MAX
                                {
                                    let idx = raw_spans.len() as u16;
                                    raw_spans.push(NavSpan {
                                        y: floor_y,
                                        clearance: air_run,
                                        material: floor_mat,
                                        flags: floor_flags,
                                        region: u16::MAX,
                                        edge_start: 0,
                                        edge_count: 0,
                                        col: cidx as u8,
                                    });
                                    col_counts[cidx] += 1;
                                    emitted = true;
                                    last_span = idx;
                                }
                            } else {
                                raw_spans[last_span as usize].clearance = air_run;
                            }
                        }
                    } else {
                        air_run = 0;
                        emitted = false;
                        let mat = material(k);
                        if mat != WATER && y + 1 >= min_foot {
                            has_floor = true;
                            floor_y = y + 1;
                            floor_mat = mat;
                            floor_flags = if rubble(k) { SPAN_RUBBLE } else { 0 };
                        } else {
                            has_floor = false;
                        }
                    }
                }
                if emitted && last_span != u16::MAX {
                    raw_spans[last_span as usize].clearance = u16::MAX;
                }
            }
        }
    }));
    if oy != 0 {
        for sp in &mut raw_spans[start_len..] {
            sp.y = sp.y.saturating_sub(oy);
        }
    }
}

/// What the ground's top is made of at a column.
pub fn top(x: i32, z: i32) -> Kind {
    if STATE.with(|st| st.tunnels.borrow().on_surface(x, z)) {
        return kind(ASPHALT, OWN);
    }
    // Feet and wheels ask again each substep. Reuse the ray's column
    // for this pack generation, with its kerb even if the ray skipped it.
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        with_kept_column(packs, x, z, None, st.pack_gen.get(), |c, _| {
            c.ground
        })
    }))
}

/// Where the ground's surface is at a column, in quarter cells (2.5 cm): its graded top (`road_top4`, what a wheel or
/// a foot meets) where it is graded, else the top of its top cell. What sf/check-carriageway.ts reads a road's grade
/// from (#364).
pub fn surface4(x: i32, z: i32) -> i32 {
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        let c = column(packs, x, z, 1);
        c.road_top4.unwrap_or((c.g + 1 + c.kerb) * 4)
    }))
}

/// What a street check (sf/check-street-mounds.ts, #1115) needs of one column: the bake's class there before kerbs,
/// the drawn class (after the surveyed kerbs), the ground's top cell, what stands on it (0 open, 1 in a building, 2 by one, 3 a crown, 4 a palm,
/// 5 a mass with no outline) and how high that reaches (its roof or crown top; the ground where open), and whether a
/// trunk stands in this column (6th), whether a surveyed tree's trunk is within a crown's reach (7th), and the kind
/// the ground's top is drawn in (8th: its material, asphalt or concrete on a street).
pub fn street_probe(x: i32, z: i32) -> [i32; 8] {
    let origin = crate::world_source::origin();
    let oy = origin.origin_cells[1];
    let [x, _, z] = origin.local_to_pack(x, 0, z);
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        let Some(p) = pick(packs, x, z, 1) else { return [-1, -1, BED, 0, BED, 0, 0, 0] };
        let raw = p.cell(x, z).map_or(-1, |k| p.class[k] as i32);
        let c = column(packs, x, z, 1);
        let sdf = if p.cell(x, z).is_some_and(|here| p.kerb_settles(here)) { STATE.with(|st| st.resolve_kerb_cached(p, x, z, st.pack_gen.get())) } else { None };
        let drawn = p.surface_with_kerbs(x, z, sdf).0 as i32;
        let (tag, high, trunk) = match &c.what {
            What::Open => (0, c.g, 0),
            What::In(_, _, RoofColumn { roof, .. }, _) => (1, *roof, 0),
            What::By(_, _, roof, ..) => (2, *roof, 0),
            What::Crown { top, trunk, .. } => (3, crown_top(*top, *trunk), trunk.is_some_and(|[a, _]| a <= c.g) as i32),
            What::Palm(palm) => (4, palm.top, (palm.trunk_hi >= palm.trunk_lo) as i32),
            What::Mass(roof, ..) => (5, *roof, 0),
        };
        let stem = if p.stems.is_empty() {
            0
        } else {
            let patch = p.patch_at(x, z);
            p.stems.get(patch).iter().any(|&i| {
                let t = p.trunks[i as usize];
                (x - t[0]).pow(2) + (z - t[1]).pow(2) <= REACH * REACH
            }) as i32
        };
        [raw, drawn, c.g.saturating_sub(oy), tag, high.saturating_sub(oy), trunk, stem, c.ground as i32]
    }))
}

/// Which building a column is in, as a number the same in every pack that holds it (its footprint's corners), or
/// `None` outside every building: so that a Cleave cuts through the one building it was drawn across and stops at
/// the party wall of the next (bodies.rs `cleave_targets`).
pub fn building_at(x: i32, z: i32) -> Option<u64> {
    Some(building_number(building_bounds(x, z)?))
}

fn building_number([a, b, c, d]: [i32; 4]) -> u64 {
    let h = |v: i32| v as u32 as u64;
    h(a) ^ h(b).rotate_left(16) ^ h(c).rotate_left(32) ^ h(d).rotate_left(48)
}

/// The building that what is over a column is made for, as `building_at` numbers it: the one it is in, or outside every outline the
/// one whose sills, hoods and awnings reach out there. (A reconstruction's lot is asked last: nothing is made round it.)
pub(crate) fn building_out_to(x: i32, z: i32) -> Option<u64> {
    if let Some(inside) = building_at(x, z) {
        return Some(inside);
    }
    let [x, _, z] = crate::world_source::origin().local_to_pack(x, 0, z);
    let [a, b, c, d] = STATE.with(|st| state_with_ref(&st.packs, |packs| {
        let p = pick(packs, x, z, 1)?;
        let (bi, _) = p.outline_idx(x, z, false).or_else(|| p.outline_idx(x, z, true))?;
        let b = &p.buildings[bi];
        Some([b.low[0], b.low[1], b.high[0], b.high[1]])
    }))?;
    Some(building_number([a, b, c, d]))
}

/// The survey corners of the building a column is in, in pack cells. A reconstruction that replaces the building keeps
/// its lot's: a Cleave stops at its party wall too.
pub fn building_bounds(x: i32, z: i32) -> Option<[i32; 4]> {
    let [x, _, z] = crate::world_source::origin().local_to_pack(x, 0, z);
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        let p = pick(packs, x, z, 1)?;
        let (bi, probe) = p.outline_idx(x, z, true)?;
        if !probe.inside {
            return None;
        }
        let b = &p.buildings[bi];
        Some([b.low[0], b.low[1], b.high[0], b.high[1]])
    }))
}

/// Fast zero-allocation unedited column summary `(ground_y, built_top_y, built_kind)` for coarse 8-cell skyscraper
/// block sampling. Skips kerb SDF, surface texturing, fixture spans, and eave blending (~15x faster than `column`).
/// Returns `built_top_y <= ground_y` when the column has no building mass (open street, park, or tree canopy).
pub fn column_built(x: i32, z: i32) -> (i32, i32, Kind) {
    let origin = crate::world_source::origin();
    let oy = origin.origin_cells[1];
    let [x, _, z] = origin.local_to_pack(x, 0, z);
    let (g, top, wall_kind) = STATE.with(|st| state_with_ref(&st.packs, |packs| {
        let (heroes, hero_n) = heroes_at(x, z, 1);
        let Some(p) = pick(packs, x, z, 1) else {
            return (BED, BED, 0 as Kind);
        };
        let g = p.ground(x, z);
        let (mut top, mut wall_kind) = match p.building_idx(x, z) {
            Some((bi, probe)) if probe.inside => {
                if p.in_skybridge(bi, x as f32 + 0.5, z as f32 + 0.5, 0.0) {
                    (g, 0 as Kind)
                } else {
                    let b = &p.buildings[bi];
                    let roof = p.wall_height(bi, &probe, x, z, g);
                    (roof, b.wall)
                }
            }
            _ => {
                if let Some(here) = p.cell(x, z) {
                    if p.class[here] & BUILT != 0 {
                        if let Some(roof) = p.top(x, z) {
                            if roof > g {
                                let w = match p.walls.get(here) {
                                    Some(&w) if w != 0 => w as Kind,
                                    _ => kind(PLASTER, OWN),
                                };
                                (roof, w)
                            } else {
                                (g, 0 as Kind)
                            }
                        } else {
                            (g, 0 as Kind)
                        }
                    } else {
                        (g, 0 as Kind)
                    }
                } else {
                    (g, 0 as Kind)
                }
            }
        };
        if hero_n > 0 {
            for (h, _, _) in heroes.iter().take(hero_n as usize).flatten() {
                if let Some(r) = landmarks::reach(h.sort) {
                    let hi = h.at[1] + (r[4] * 10.0) as i32;
                    if hi > top {
                        top = hi;
                        wall_kind = kind(CONCRETE, WHITE);
                    }
                }
            }
        }
        (g, top, wall_kind)
    }));
    (g.saturating_sub(oy), top.saturating_sub(oy), wall_kind)
}

/// Fills an `n * n` grid of analytical Bay columns `(x0 + i * step, z0 + j * step)` for GPU rubble floor tiles (#332),
/// borrowing `PACKS`, `BRIDGES` and `HEROES` once per tile and building zero 64³ sectors.
pub(crate) fn rubble_tile_cols(x0: i32, z0: i32, step: i32, n: usize, out: &mut [crate::RubbleCol]) {
    let origin = crate::world_source::origin();
    let oy = origin.origin_cells[1];
    let [x0, _, z0] = origin.local_to_pack(x0, 0, z0);
    let x1 = x0 + (n.saturating_sub(1) as i32) * step;
    let z1 = z0 + (n.saturating_sub(1) as i32) * step;
    let (bridge_segs, bridge_piers) = STATE.with(|st| state_with_ref(&st.bridges, |br| br.for_box(x0, z0, x1 + 1, z1 + 1)));
    let has_bridges = !bridge_segs.is_empty() || !bridge_piers.is_empty();
    let tile_heroes: Vec<Hero> = if STATE.with(|st| st.landmarks.get()) {
        with_hero_index(|all, idx| {
            let mut matched = Vec::new();
            idx.collect_in_box(all, x0, z0, x1, z1, &mut matched);
            matched.into_iter().map(|i| all[i as usize]).collect()
        })
    } else {
        Vec::new()
    };
    let hero_reaches: Vec<(u32, Option<[f32; 6]>)> = tile_heroes.iter().map(|h| (h.sort, landmarks::reach(h.sort))).collect();
    let least = least_step(1);
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        let tile_packs: Vec<usize> = packs.iter().enumerate().filter_map(|(i, p)| {
            let wide = (p.gw - 1) * p.gstep;
            (x1 >= p.gx0 && z1 >= p.gz0 && x0 < p.gx0 + wide && z0 < p.gz0 + wide).then_some(i)
        }).collect();
        for j in 0..n {
            let z = z0 + (j as i32) * step;
            let row = j * n;
            for i in 0..n {
                let x = x0 + (i as i32) * step;
                let mut col = crate::RubbleCol {
                    ground_top: BED + 1,
                    ground_kind: kind(SAND, OWN),
                    build_lo: 0,
                    build_hi: 0,
                    build_kind: 0,
                    deck_lo: 0,
                    deck_hi: 0,
                };
                let picked = tile_packs.iter().copied()
                    .find(|&pi| packs[pi].gstep >= least && packs[pi].holds(x, z))
                    .or_else(|| tile_packs.iter().copied().find(|&pi| packs[pi].holds(x, z)))
                    .map(|pi| &packs[pi]);
                if let Some(p) = picked {
                    let g = p.ground(x, z);
                    let (mut kerb, mut gk) = (0i32, kind(ASPHALT, OWN));
                    if let Some(here) = p.cell(x, z) {
                        let cls = p.class[here] & 7;
                        if cls == PAVEMENT {
                            kerb = 1;
                            gk = kind(CONCRETE, grey(3));
                        } else if cls == GRASS_HERE {
                            gk = kind(GRASS, grass_tint(OWN));
                        } else if cls == WATER_HERE {
                            gk = kind(SAND, OWN);
                        }
                    }
                    col.ground_top = g + 1 + kerb;
                    col.ground_kind = gk;
                    match p.building_idx(x, z) {
                        Some((bi, probe)) if probe.inside && !p.in_skybridge(bi, x as f32 + 0.5, z as f32 + 0.5, 0.0) => {
                            let b = &p.buildings[bi];
                            let roof = p.wall_height(bi, &probe, x, z, g);
                            let top = roof;
                            col.build_lo = g;
                            col.build_hi = top + 1;
                            col.build_kind = b.wall;
                        }
                        _ => {
                            if let Some(here) = p.cell(x, z) {
                                if p.class[here] & BUILT != 0 {
                                    if let Some(roof) = p.top(x, z) {
                                        if roof > g {
                                            let w = match p.walls.get(here) {
                                                Some(&w) if w != 0 => w as Kind,
                                                _ => kind(PLASTER, OWN),
                                            };
                                            col.build_lo = g;
                                            col.build_hi = roof + 1;
                                            col.build_kind = w;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if has_bridges {
                        let cb = bridges::eval_slice(&bridge_segs, &bridge_piers, x as f32 + 0.5, z as f32 + 0.5, 1);
                        for di in 0..cb.deck_n as usize {
                            if let Some(d) = cb.decks[di] {
                                let hi = d.top_solid(g) + 1;
                                if hi > col.deck_hi {
                                    col.deck_lo = d.soffit;
                                    col.deck_hi = hi;
                                }
                            }
                        }
                        for pi in 0..cb.pier_n as usize {
                            if let Some(pr) = cb.piers[pi] {
                                if pr.y_top + 1 > col.build_hi {
                                    col.build_lo = if col.build_lo < col.build_hi { col.build_lo.min(pr.y_bot) } else { pr.y_bot };
                                    col.build_hi = pr.y_top + 1;
                                    col.build_kind = kind(CONCRETE, grey(5));
                                }
                            }
                        }
                    }
                    if !tile_heroes.is_empty() {
                        let (heroes, hero_n) = heroes_from_slice(&tile_heroes, x, z, 1);
                        if hero_n > 0 {
                            if let Some(tg) = tread_ground(&heroes[..hero_n as usize]) {
                                col.ground_top = (tg + 0.5).floor() as i32 + 1;
                            } else if let Some(cap) = apron_cap_ground(p, x, z, &heroes[..hero_n as usize]) {
                                col.ground_top = col.ground_top.min((cap + 0.5).floor() as i32 + 1);
                            }
                            for (h, _, _) in heroes.iter().take(hero_n as usize).flatten() {
                                if let Some(Some(r)) = hero_reaches.iter().find(|(s, _)| *s == h.sort).map(|(_, r)| r) {
                                    let hi = h.at[1] + (r[4] * 10.0) as i32 + 1;
                                    let lo = h.at[1] + (r[1] * 10.0) as i32;
                                    if hi > col.build_hi {
                                        col.build_lo = lo;
                                        col.build_hi = hi;
                                        col.build_kind = kind(CONCRETE, WHITE);
                                    }
                                }
                            }
                        }
                    }
                }
                if oy != 0 {
                    col.ground_top = col.ground_top.saturating_sub(oy);
                    if col.build_hi > col.build_lo {
                        col.build_lo = col.build_lo.saturating_sub(oy);
                        col.build_hi = col.build_hi.saturating_sub(oy);
                    }
                    if col.deck_hi > col.deck_lo {
                        col.deck_lo = col.deck_lo.saturating_sub(oy);
                        col.deck_hi = col.deck_hi.saturating_sub(oy);
                    }
                }
                out[row + i] = col;
            }
        }
    }));
}

/// True when every cell in unedited sector `(sx, sy, sz, lod)` lies strictly below the ground surface band
/// (`g - 3 * max(2, cell)`), strictly inside a single loaded pack including the bilinear terrain interpolation
/// halo (`±gstep`) with no tunnels or heroes reaching into it, so the entire sector is guaranteed to be
/// held as one `kind(EARTH, OWN)` (#1654): no cell of it shows. What an edit bares there is `subsurface::deep_kind`
/// (`Scratch::expose`, `paged/pristine.rs`).
pub(crate) fn is_uniform_earth_sector(sx: i32, sy: i32, sz: i32, lod: u32) -> bool {
    let cell = 1i32 << lod;
    let size = (SIDE as i32) << lod;
    let [ox, oy, oz] = crate::world_source::origin().origin_cells;
    let (x0, z0) = (sx * size + ox, sz * size + oz);
    let (x1, z1) = (x0 + size, z0 + size);
    // Highest cell midpoint in this sector (matching `boundary.rs` / `kind_at`).
    let top_mid = sy * size + oy + ((SIDE as i32 - 1) << lod) + cell / 2;
    let earth_margin = 3 * cell.max(2) + 16;
    let least = least_step(cell);
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        if packs.is_empty() {
            return false;
        }
        // Require a single pack to cover the entire sector plus its bilinear interpolation halo (`±gstep`)
        // so tile seams and gaps between packs never short-circuit; also check any finer overlapping pack
        // that `pick()` could select for a sub-region.
        let mut covered_by_one = false;
        let mut lo = i32::MAX;
        for p in packs {
            if p.gstep < least {
                continue;
            }
            let wide = (p.gw - 1) * p.gstep;
            let halo = p.gstep;
            let px0 = x0 - halo;
            let pz0 = z0 - halo;
            let px1 = x1 + halo;
            let pz1 = z1 + halo;
            if px1 <= p.gx0 || pz1 <= p.gz0 || px0 >= p.gx0 + wide || pz0 >= p.gz0 + wide {
                continue;
            }
            if px0 >= p.gx0 && pz0 >= p.gz0 && px1 <= p.gx0 + wide && pz1 <= p.gz0 + wide {
                covered_by_one = true;
            }
            let bz0 = ((pz0 - p.gz0) >> BLOCK).max(0);
            let bz1 = ((pz1 - 1 - p.gz0) >> BLOCK).min(p.bw - 1);
            let bx0 = ((px0 - p.gx0) >> BLOCK).max(0);
            let bx1 = ((px1 - 1 - p.gx0) >> BLOCK).min(p.bw - 1);
            for bz in bz0..=bz1 {
                for bx in bx0..=bx1 {
                    let k = (bz * p.bw + bx) as usize;
                    lo = lo.min(p.lows[k] as i32 - if p.walk_grade.is_empty() { 0 } else { 3 });
                }
            }
        }
        if !covered_by_one || lo == i32::MAX || lo <= 4 {
            return false;
        }
        if top_mid >= lo - earth_margin {
            return false;
        }
        if STATE.with(|st| st.tunnels.borrow().sector_near(x0, z0, x1 - 1, z1 - 1)) {
            return false;
        }
        if STATE.with(|st| state_with_ref(&st.kerbs, |k| k.platforms.sector_near(x0, z0, x1 - 1, z1 - 1))) {
            return false;
        }
        if with_hero_index(|all, idx| idx.any_in_box(all, x0, z0, x1 - 1, z1 - 1, |_| true)) {
            return false;
        }
        true
    }))
}

/// Which sectors of a column of sectors are worth making: below the first is all earth, above the last all air.
pub fn span(sx: i32, sz: i32, lod: u32) -> (i32, i32) {
    let size = (SIDE as i32) << lod;
    let (x0, z0, x1, z1) = (sx * size, sz * size, (sx + 1) * size, (sz + 1) * size);
    let (lo, hi) = STATE.with(|st| state_with_ref(&st.packs, |packs| {
        let (mut lo, mut hi) = (BED, 0);
        for p in packs {
            let wide = (p.gw - 1) * p.gstep;
            if x1 <= p.gx0 || z1 <= p.gz0 || x0 >= p.gx0 + wide || z0 >= p.gz0 + wide {
                continue;
            }
            for bz in ((z0 - p.gz0) >> BLOCK).max(0)..=((z1 - 1 - p.gz0) >> BLOCK).min(p.bw - 1) {
                for bx in ((x0 - p.gx0) >> BLOCK).max(0)..=((x1 - 1 - p.gx0) >> BLOCK).min(p.bw - 1) {
                    let k = (bz * p.bw + bx) as usize;
                    lo = lo.min(p.lows[k] as i32 - if p.walk_grade.is_empty() { 0 } else { 3 });
                    hi = hi.max(i32::from(p.highs[k]));
                }
            }
        }
        // A landmark stands higher than what the map has under it: its sectors are worth making too.
        with_hero_index(|all, idx| {
            idx.for_each_in_box_unordered(all, x0, z0, x1 - 1, z1 - 1, |h| {
                if let Some(r) = landmarks::reach(h.sort) {
                    lo = lo.min(h.at[1] + (r[1] * 10.0) as i32);
                    hi = hi.max(h.at[1] + (r[4] * 10.0) as i32);
                }
            });
        });
        // Elevated highway viaducts & flyover ramps rise well above the bare-earth DEM (#228).
        STATE.with(|st| state_with_ref(&st.bridges, |br| {
            let b_hi = br.max_y_in(x0, z0, x1, z1);
            if b_hi > hi {
                hi = b_hi;
            }
        }));
        if let Some((t_lo, t_hi)) = STATE.with(|st| st.tunnels.borrow().span_y_range(x0, z0, x1, z1)) {
            lo = lo.min(t_lo);
            hi = hi.max(t_hi);
        }
        if STATE.with(|st| state_with_ref(&st.kerbs, |k| k.platforms.sector_near(x0, z0, x1 - 1, z1 - 1))) {
            hi += 16;
        }
        (lo, hi)
    }));
    ((lo - DEEP).div_euclid(size), (hi + 4).div_euclid(size))
}
