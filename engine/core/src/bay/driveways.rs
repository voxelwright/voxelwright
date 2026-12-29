//! A garage door and a crossing are different clients of the same curb.
//! Follow a built opening to the first roadway, and tie the back of the
//! walk to the sill even when the road survey stops short. Never infer a
//! door from a building's use, or pave across an intervening garden.
use super::landings::{Landing, Landings};
use super::{BLOCK, Hero, Kerbs, PAVEMENT, Pack, ROAD, STATE, STEPS, landmarks, with_hero_index};

#[derive(Clone, Copy, PartialEq)]
pub(super) struct Opening {
    x: f32,
    z: f32,
    u: f32,
    v: f32,
    half: f32,
    floor: f32,
}

/// Those that lie near the fine tiles held now: a city's worth of houses is not built to ask where their garages are.
pub(super) fn openings() -> Vec<Opening> {
    let boxes: Vec<[i32; 4]> = STATE.with(|s| s.packs.borrow().iter().filter(|p| p.gstep == 10).map(reach).collect());
    let mut out: Vec<Opening> = Vec::new();
    for near in boxes {
        for door in openings_in(near) {
            if !out.contains(&door) {
                out.push(door);
            }
        }
    }
    out
}

/// Where a door can be that has to do with a tile's pavement.
fn reach(p: &Pack) -> [i32; 4] {
    let wide = (p.gw - 1) * p.gstep;
    [p.gx0 - 120, p.gz0 - 120, p.gx0 + wide + 120, p.gz0 + wide + 120]
}

fn openings_in([x0, z0, x1, z1]: [i32; 4]) -> Vec<Opening> {
    let mut out = Vec::new();
    if !STATE.with(|s| s.landmarks.get()) {
        return out;
    }
    let near: Vec<Hero> = with_hero_index(|heroes, idx| {
        let mut held = Vec::new();
        idx.collect_in_box(heroes, x0, z0, x1, z1, &mut held);
        held.iter().filter_map(|&i| heroes.get(i as usize)).filter(|h| h.sort >= landmarks::HOUSES).copied().collect()
    });
    for h in near {
        let [c, sn] = h.along;
        let rotate = |x, z| (x * c - z * sn, z * c + x * sn);
        landmarks::garage_sills(h.sort, |[a, o], sill| {
            let [x, y, z] = sill.at;
            let (x, z) = rotate(a * 10. + x * 0.25, o * 10. + z * 0.25);
            let (u, v) = rotate(sill.along[0], sill.along[1]);
            out.push(Opening {
                x: h.at[0] as f32 + x,
                z: h.at[2] as f32 + z,
                u,
                v,
                half: f32::from(sill.width) * 0.125,
                floor: h.at[1] as f32 + y * 0.25,
            });
        });
    }
    out
}

fn surface(p: &Pack, k: &Kerbs, x: i32, z: i32) -> u8 {
    let sdf = p.resolve_kerb_global(k, x, z);
    let class = p.surface_with_kerbs(x, z, sdf).0;
    // (What a building's paving leaves as it is needs no building asked.)
    if super::query::keeps_street(p, x, z, class) {
        return class & 7;
    }
    let (heroes, n) = super::heroes_at(x, z, 1);
    super::pave_lot_margin(p, x, z, class, &heroes[..n as usize]) & 7
}

// A clipped lot and a diagonal sidewalk can leave a narrow strip of
// yard between them. One bit per actual 10 cm column in the touched
// half-metre cells. Do not extend paving to a whole land-cover sample.
fn bit(p: &Pack, x: i32, z: i32) -> u32 {
    1 << ((z - p.tz0) % 5 * 5 + (x - p.tx0) % 5)
}

impl Pack {
    #[inline]
    pub(super) fn apron_at(&self, x: i32, z: i32) -> bool {
        let aprons = &self.landings.aprons;
        !aprons.is_empty()
            && self.cell(x, z).is_some_and(|i| {
                aprons
                    .binary_search_by_key(&(i as u32), |a| a.0)
                    .is_ok_and(|j| aprons[j].1 & bit(self, x, z) != 0)
            })
    }
}

impl Opening {
    fn touches(self, p: &Pack) -> bool {
        let [x0, z0, x1, z1] = reach(p);
        (x0..=x1).contains(&(self.x as i32)) && (z0..=z1).contains(&(self.z as i32))
    }

    fn at(self, along: f32, depth: f32) -> (i32, i32) {
        (
            (self.x + along * self.u + depth * self.v).floor() as i32,
            (self.z + along * self.v - depth * self.u).floor() as i32,
        )
    }

    // The cleared lot can stop one or two land-cover cells short of the
    // public walk. Require pavement on both ends of the gap, a road beyond
    // it, and empty ground inside the width of this actual door.
    fn close_gap(self, p: &Pack, k: &Kerbs, fill: &mut Vec<(u32, u32)>) {
        // Interleave parallel rays at less than one column so diagonal
        // approaches remain watertight between adjacent traces.
        let half = ((self.half + 1.) * 1.5).ceil() as i32;
        let mut pending = Vec::new();
        for i in -half..=half {
            let s = i as f32 / 1.5;
            pending.clear();
            let mut paved = false;
            let mut last = 0;
            for step in 4..=120 {
                let d = step * 2 / 3;
                let (x, z) = self.at(s, step as f32 / 1.5);
                let Some(i) = p.cell(x, z) else { break };
                let c = p.class[i];
                if c & STEPS != 0 || p.building_inside(x, z).is_some() {
                    break;
                }
                match surface(p, k, x, z) {
                    PAVEMENT => {
                        paved = true;
                        last = d;
                    }
                    ROAD => {
                        if d - last <= 1 && d >= 10 && !pending.is_empty() {
                            let (x, z) = self.at(s, (d + 15) as f32);
                            if surface(p, k, x, z) == ROAD {
                                fill.extend_from_slice(&pending);
                            }
                        }
                        break;
                    }
                    _ if paved
                        && (d - last <= 12
                            || matches!(c & 7, super::YARD | PAVEMENT) && d - last <= 40)
                        && matches!(
                            c & !super::CANOPY,
                            PAVEMENT | super::YARD | super::GRASS_HERE
                        )
                        && (p.ground_height(x, z) + 1. - self.floor).abs()
                            < (d as f32 * 0.35).clamp(7., 12.) =>
                    {
                        // Preserve the well itself, not an empty strip
                        // leading all the way back to the door.
                        if p.trunk(x, z).is_none_or(|(r, tr)| {
                            r >= (super::vegetation::stem_radius(tr, 1) + 2.).max(4.)
                        }) {
                            pending.push((i as u32, bit(p, x, z)));
                        }
                    }
                    _ => break,
                }
            }
        }
    }

    // A garage on the other side of a garden or stairs is not evidence of
    // a driveway. A reserved vehicle opening also needs actual road beyond.
    fn mouth(self, p: &Pack, k: &Kerbs) -> Option<Landing> {
        let read = |s, d| {
            let (x, z) = self.at(s, d);
            let cell = p.cell(x, z)?;
            if p.class[cell] & STEPS != 0 || p.tread(cell) {
                return None;
            }
            Some(surface(p, k, x, z))
        };
        // A skew rear lane can run right up to one jamb. Only drop
        // its lip if a strip of pavement actually crosses this opening.
        if read(0., 4.) == Some(ROAD)
            && [-0.7, 0., 0.7].into_iter().any(|t| {
                let s = t * self.half;
                read(s, 3.) == Some(PAVEMENT) && read(s, 11.) == Some(ROAD)
            })
            && read(0., 16.) == Some(ROAD)
        {
            let (x, z) = self.at(0., 4.);
            let (a, b) = self.at(0., 110.);
            if let Some(mut cut) = Landings::approach(p, k, [x, z, a, b])
                && (cut.x - x as f32).hypot(cut.z - z as f32) < 6.
                && self.u * cut.u + self.v * cut.v > 0.85
            {
                cut.drive = self.half + 1.;
                return Some(cut);
            }
        }
        let mut footway = false;
        for d in (4..=80).step_by(4) {
            let depth = d as f32;
            match read(0., depth)? {
                PAVEMENT => {
                    footway = true;
                    for s in [-9., 0., 9.] {
                        if !matches!(read(s, depth), Some(PAVEMENT | ROAD)) {
                            return None;
                        }
                        let (x, z) = self.at(s, depth);
                        if p.trunk(x, z).is_some_and(|(r, _)| r < 4.) {
                            return None;
                        }
                    }
                }
                ROAD if footway && d >= 8 => {
                    if read(0., depth + 12.)? != ROAD || read(0., depth + 24.)? != ROAD {
                        return None;
                    }
                    let (x, z) = self.at(0., depth - 2.);
                    let (a, b) = self.at(0., depth + 110.);
                    let mut cut = Landings::approach(p, k, [x, z, a, b])?;
                    if (cut.x - x as f32).hypot(cut.z - z as f32) > 6.
                        || self.u * cut.u + self.v * cut.v < 0.85
                    {
                        return None;
                    }
                    cut.drive = (self.half + 1.).clamp(10., 28.);
                    return Some(cut);
                }
                _ => return None,
            }
        }
        None
    }

    // Even when a tree or a post prevents a full-width vehicle cut,
    // the pedestrian side of the apron ends at the first public walk.
    fn reach(self, p: &Pack, k: &Kerbs) -> f32 {
        let mut paved = 0;
        for d in (4..=80).step_by(4) {
            let (x, z) = self.at(0., d as f32);
            let Some(i) = p.cell(x, z) else { break };
            if p.class[i] & STEPS != 0 {
                break;
            }
            match surface(p, k, x, z) {
                PAVEMENT => paved += 1,
                ROAD if paved >= 3 => return d as f32 - 2.,
                _ => break,
            }
        }
        34.
    }

    // Grade the same metre knots as the rest of the walk. Allow the
    // spline to see a continuation behind the door. Feather under both
    // jambs and reach the fixed street grade ahead of the gutter.
    fn apron(self, p: &mut Pack, k: &Kerbs, depth: f32, offsets: &mut Vec<(usize, i16)>) {
        let (x, z) = self.at(0., 4.);
        let Some(i) = p.cell(x, z) else { return };
        if p.tread(i) || p.class[i] & STEPS != 0 {
            return;
        }
        let direct = match surface(p, k, x, z) {
            PAVEMENT => false,
            ROAD => true,
            _ => return,
        };
        let rise = if direct {
            0.
        } else {
            p.curb_rise(x, z, 0.5, 0.5)
        };
        let delta = self.floor - (p.ground_height(x, z) + 1. + rise);
        if delta.abs() > (depth * 0.18).max(4.) {
            return;
        }
        let smooth = |t: f32| {
            let t = t.clamp(0., 1.);
            t * t * (3. - 2. * t)
        };
        // Rear lanes can meet the wall itself. Keep the asphalt and
        // tie in only its outer shoulder. No new curb in a through lane.
        let leg = if direct { 15. } else { depth.clamp(16., 75.) };
        let side = (p.gw - 1) * 10;
        let knots = |v: i32| (v - 80).max(0) / 10..=(v + 80).min(side) / 10;
        for j in knots(z - p.gz0) {
            for i in knots(x - p.gx0) {
                let (px, pz) = (p.gx0 + i * 10, p.gz0 + j * 10);
                let (dx, dz) = (px as f32 - self.x + 0.5, pz as f32 - self.z + 0.5);
                let lateral = dx * self.u + dz * self.v;
                let s = lateral.abs();
                let d = dx * self.v - dz * self.u;
                if s > self.half + 26. || d <= -22. || d >= leg {
                    continue;
                }
                let Some(q) = p.cell(px, pz) else { continue };
                if p.class[q] & STEPS != 0 {
                    continue;
                }
                let lane = surface(p, k, px, pz) == ROAD;
                if lane && d > 0. && (!direct || d >= 15.) {
                    continue;
                }
                let edge = smooth((self.half + 26. - s) / 20.);
                let approach = (leg - 8.).min(18.);
                let along = smooth((leg - d) / approach) * smooth((d + 22.) / 12.);
                let index = (j * p.gw + i) as usize;
                let old = p.grade_sample(index);
                let rise = if lane {
                    0.
                } else {
                    p.curb_rise(px, pz, 0.5, 0.5)
                };
                let mut level = self.floor - 0.1 - 1. - rise;
                if d > 7. && leg > 25. {
                    // Carry the change in height over the whole approach.
                    // Join the walking route before the lowered curb so
                    // that the slope is not concentrated at the setback.
                    let tie = leg - 12.;
                    let (ax, az) = self.at(lateral, tie);
                    if p.holds(ax, az) && surface(p, k, ax, az) == PAVEMENT {
                        let finish = p.ground_height(ax, az) + 1. + p.curb_rise(ax, az, 0.5, 0.5);
                        let rise = (finish - self.floor + 0.1)
                            .clamp(-0.25 * (tie - 7.), 0.25 * (tie - 7.));
                        level += rise * ((d - 7.) / (tie - 7.)).clamp(0., 1.);
                    }
                }
                let limit = if lane { 1.25 } else { 12. };
                let fit = (level - old).clamp(-limit, limit) * edge * along;
                if fit.abs() < 0.015 {
                    continue;
                }
                let goal = old + fit;
                offsets.push((
                    index,
                    ((goal - f32::from(p.ground[index])) * 32.).round() as i16,
                ));
                let block = |a: i32| (a >> BLOCK).clamp(0, p.bw - 1);
                for b in block(j * 10 - 10)..=block(j * 10 + 10) {
                    for a in block(i * 10 - 10)..=block(i * 10 + 10) {
                        let r = (b * p.bw + a) as usize;
                        p.lows[r] = p.lows[r].min(goal.floor() as i16);
                        p.highs[r] = p.highs[r].max(goal.ceil() as i16);
                    }
                }
            }
        }
    }
}

// Ordinary procedural houses follow the ground at the door. They
// need a dropped curb, never a second grade correction at the wall.
// Resolve the same garage spans and tenant overrides as the wall core
// after all lot removals and streamed facade traits have taken effect.
fn street_doors(p: &Pack, k: &Kerbs) -> Vec<Landing> {
    use super::{Probe, frontage};
    let mut cuts = Vec::new();
    if k.verts.is_empty() && k.openings.is_empty() {
        return cuts;
    }
    for b in &p.buildings {
        if !b.stands() || !b.home || b.ground_floor != 0 || b.special != 0 || b.storey > 60 {
            continue;
        }
        for side in b.first..b.first + b.count {
            let looks = p.verts[side][2];
            let detail = (looks >> 24) & 12;
            if looks & 3 != 3 || detail == 0 || p.edge_len[side] < 24. {
                continue;
            }
            let mut wall = Probe {
                side: side as u32,
                looks,
                long: p.edge_len[side],
                ..Default::default()
            };
            let spans = if detail & 4 != 0 {
                frontage::garage_spans(b, &wall).0
            } else if b.module >= 32 && wall.long >= 3. * b.module as f32 {
                [Some((frontage::garage_center(b, &wall), 14.)), None]
            } else {
                continue;
            };
            let (a, c) = frontage::wall_edge(p, b, &wall);
            let u = (c[0] - a[0]) as f32 / wall.long;
            let v = (c[1] - a[1]) as f32 / wall.long;
            for (s, half) in spans.into_iter().flatten() {
                if half < 9.
                    || detail == 12
                        && !b.traits.has_central_portal()
                        && s - frontage::paired_entry(wall.long) < frontage::ENTRY_HALF + 9.
                {
                    continue;
                }
                wall.along = s;
                frontage::fit(p, b, &mut wall);
                if wall.shop.is_some() || detail == 8 && wall.house.garage.is_none() {
                    continue;
                }
                let mut door = Opening {
                    x: a[0] as f32 + u * s,
                    z: a[1] as f32 + v * s,
                    u,
                    v,
                    half,
                    floor: b.base as f32,
                };
                let (x, z) = door.at(0., 4.);
                if p.point_inside(b, x, z) {
                    door.u = -u;
                    door.v = -v;
                }
                if let Some(cut) = door.mouth(p, k) {
                    cuts.push(cut);
                }
            }
        }
    }
    cuts
}

pub(super) fn place(p: &mut Pack, k: &Kerbs) {
    if p.gstep != 10 || p.tstep != 5 || p.pw == 0 || p.bw == 0 {
        return;
    }
    let mut doors = openings_in(reach(p));
    doors.retain(|door| door.touches(p));

    let mut fill = Vec::new();
    for door in &doors {
        door.close_gap(p, k, &mut fill);
    }
    fill.sort_unstable();
    for (cell, mask) in fill {
        if let Some((_, bits)) = p.landings.aprons.last_mut().filter(|a| a.0 == cell) {
            *bits |= mask;
        } else {
            p.landings.aprons.push((cell, mask));
        }
    }
    let mut fits = Vec::new();
    let before = p.landings.cuts.len();
    for door in doors {
        let cut = door.mouth(p, k);
        let depth = cut.map_or_else(|| door.reach(p, k), |c| (door.x - c.x).hypot(door.z - c.z));
        if let Some(cut) = cut {
            p.landings.add(cut);
        }
        fits.push((door, depth));
    }
    for cut in street_doors(p, k) {
        p.landings.add(cut);
    }
    if before != p.landings.cuts.len() {
        let mut landings = std::mem::take(&mut p.landings);
        landings.index(p);
        p.landings = landings;
    }
    let mut offsets = Vec::new();
    for (door, depth) in fits {
        door.apron(p, k, depth, &mut offsets);
    }
    if offsets.is_empty() {
        return;
    }
    p.walk_grade.resize(p.ground.len(), 0);
    // Choose one surface on overlaps, independent of wing order.
    offsets.sort_unstable();
    offsets.dedup_by_key(|r| r.0);
    for (i, delta) in offsets {
        p.walk_grade[i] = delta;
    }
}

// A garage can change to windows inside the same lot. A second tile
// across a seam may carry the mouth but no part of the building itself.
pub(super) fn refresh(was: Vec<Opening>) {
    if STATE.with(|st| st.packs.borrow().is_empty()) {
        return;
    }
    let now = openings();
    if was == now {
        return;
    }
    STATE.with(|st| {
        let mut packs = st.packs.borrow_mut();
        let survey = st.kerbs.borrow();
        let mut bridges = Vec::new();
        for (i, p) in packs.iter_mut().enumerate() {
            if p.gstep != 10 || !was.iter().chain(&now).any(|a| a.touches(p)) {
                continue;
            }
            if !p.lot_edits.bridge_walks.is_empty() {
                super::undo_bridge_repairs(p);
                bridges.push(i);
            }
            super::walk_widths::apply(p, &survey);
        }
        super::refresh_skybridges(&mut packs, bridges);
    });
}
