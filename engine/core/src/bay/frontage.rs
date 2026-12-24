//! Street-facing joinery for ordinary SF buildings. All distances are 10 cm cells.
//! The shop floor follows the pavement in level sections. The flats above it still
//! line up with the rest of the building, even where a hill buries the first storey.

use super::segments::{self, Family, Use};
use super::{Building, Pack, Probe, window_glass};
use crate::arch;
use crate::kinds::*;
use crate::tree::Kind;

#[derive(Clone, Copy)]
pub(super) struct Shop {
    index: i32,
    entrance: Option<f32>,
    width: f32,
    u: f32,
    sill: i32,
    pub(super) belt: i32,
    pub(super) bay_base: i32,
}

#[cfg(test)]
impl Shop {
    pub(super) fn test_shop(index: i32, width: f32, u: f32, sill: i32, belt: i32, bay_base: i32) -> Self {
        Self { index, entrance: None, width, u, sill, belt, bay_base }
    }
}

pub(super) fn wall_edge(pack: &Pack, b: &Building, p: &Probe) -> ([i32; 3], [i32; 3]) {
    let side = p.side as usize;
    let a = pack.verts[side];
    let end = if a[2] & 4 == 0 && side + 1 < b.first + b.count {
        side + 1
    } else {
        let previous = &pack.verts[b.first..side];
        b.first + previous.iter().rposition(|v| v[2] & 4 != 0).map_or(0, |i| i + 1)
    };
    let c = pack.verts[end];
    (a, c)
}

pub(super) fn sections(length: f32) -> f32 {
    (length / 50.0).round().max(1.0)
}

pub(super) const STOOP_CLEARANCE: i32 = 34;
pub(super) const GARAGE_CLEARANCE: i32 = 26;

pub(super) const ENTRY_HALF: f32 = 8.0;

pub(super) fn paired_entry(length: f32) -> f32 {
    (length * 0.22).clamp(7.0, 18.0)
}

pub(super) fn garage_span(length: f32) -> (f32, f32) {
    (length * 0.66, (length * 0.23).min(19.0))
}

// One layout for a sampled wall column and the nearby street planes. Keep
// the residential layout intact underneath the local tenant override.
pub(super) fn fit(pack: &Pack, b: &Building, p: &mut Probe) {
    p.house = house(pack, b, p);
    if !pack.segments.is_empty() {
        if let Some(first) = pack.segments_for(b.first, b.count).first() {
            p.house.family = first.family;
        }
        let edge = pack.segments_for(p.side as usize, 1);
        if edge.first().is_some_and(|s| s.clipped) {
            let existing = Shop::layout(pack, b, p);
            p.shop = existing.and_then(|mut shop| {
                let left = shop.index as f32 * shop.width;
                let (lo, hi) = super::segments::remaining(edge, left, left + shop.width)?;
                shop.u = p.along - lo;
                shop.width = hi - lo;
                (lo..hi).contains(&p.along).then_some(shop)
            });
            if p.shop.is_none() {
                p.looks &= !(16 << 24);
            }
            let module = (b.module as f32).min(p.long);
            let start = (p.long % module) * 0.5;
            let left = start + ((p.along - start) / module).floor() * module;
            // A located reservation can be narrower than the opening.
            // Include its centre even at the outermost garage jamb.
            let near = segments::nearby(edge, p.long,
                left.min(p.along - 20.), (left + module).max(p.along + 20.));
            for s in near {
                let grade = s.grade - b.base;
                if let Some(entry) = s.threshold
                    && (p.along - entry.center).abs() <= entry.half
                {
                    // On narrow walls the jambs can overlap. The entry
                    // takes priority here just as it does in front().
                    let stoop = p.looks >> 24 & 8 != 0
                        && (p.along - paired_entry(p.long)).abs() <= ENTRY_HALF;
                    if s.usage != Use::Garage || !stoop {
                        p.house.threshold = Some(p.house.steps.unwrap_or(entry.grade - b.base));
                    }
                }
                let Some(display) = s.display else { continue };
                // Even if only one cheek overhangs the shop, lift the entire
                // module, including the recessed sash beside that cheek.
                let belt = grade + Shop::HEIGHT;
                if display.lo < left + module && display.hi > left {
                    p.house.lintel = Some(p.house.lintel.map_or(belt, |h| h.max(belt)));
                }
                if (display.lo..display.hi).contains(&p.along) {
                    if display.canopy {
                        p.looks |= 16 << 24;
                    }
                    p.shop = Some(Shop {
                        index: s.lo,
                        entrance: display.entrance,
                        width: display.hi - display.lo,
                        u: p.along - display.lo,
                        sill: grade + 6,
                        belt,
                        bay_base: b.storey.max(belt + 1),
                    });
                }
            }
            // The other end of the same window can stand above a higher
            // surviving shop. Look up only sections crossing this module.
            if let Some(shop) = existing {
                let wall = wall_edge(pack, b, p);
                let count = sections(p.long);
                let first = (left / shop.width).floor().max(0.) as i32;
                let end = ((left + module) / shop.width).ceil().min(count) as i32;
                for i in first..end {
                    let lo = i as f32 * shop.width;
                    if segments::remaining(edge, lo, lo + shop.width)
                        .is_some_and(|(a, b)| a < left + module && b > left)
                    {
                        let belt = Shop::grade_at(pack, b, wall, i as f32, count) + Shop::HEIGHT;
                        p.house.lintel = Some(p.house.lintel.map_or(belt, |h| h.max(belt)));
                    }
                }
            }
            if let Some(belt) = p.house.lintel {
                p.house.bay_base = p.house.bay_base.max(belt + 1);
                if let Some(shop) = &mut p.shop {
                    shop.bay_base = shop.bay_base.max(p.house.bay_base);
                }
            }
            return;
        }
    }
    p.shop = Shop::layout(pack, b, p);
}

impl Shop {
    // One cell of backing on the far side of the pane is too thin on a
    // diagonal. Carry the fittings into a second cell so the wall stays hidden.
    pub(super) fn depth(size: i32) -> f32 {
        (3.0 * size as f32).max(4.0)
    }

    pub(super) const HEIGHT: i32 = 36;

    fn grade_at(pack: &Pack, b: &Building, (a, c): ([i32; 3], [i32; 3]), section: f32, count: f32) -> i32 {
        let t = (section + 0.5) / count;
        let at = |axis: usize| a[axis] + ((c[axis] - a[axis]) as f32 * t).round() as i32;
        pack.ground(at(0), at(1)) - b.base
    }

    // One grade sample per column, always at the same point for the entire display,
    // including its canopy. Sampling under each voxel would tilt the lintels.
    pub(super) fn layout(pack: &Pack, b: &Building, p: &Probe) -> Option<Self> {
        if b.ground_floor != 1
            || b.special != 0
            || p.looks & 3 != 3
            || p.long < 12.0
            || p.looks >> 24 & 12 != 0
            || b.storey > 60
        {
            return None;
        }
        let count = sections(p.long);
        let width = p.long / count;
        let index = (p.along / width).floor().min(count - 1.0);
        let wall = wall_edge(pack, b, p);
        let grade_at = |section| Self::grade_at(pack, b, wall, section, count);
        let grade = grade_at(index);
        // A 3.6 m head leaves 2.3 m clear even under the 90 cm valance drop
        // four cells uphill from the midpoint. Check steeper pavements at the cell.
        let belt = grade + Self::HEIGHT;
        // A bay can straddle two level shopfronts. Use the higher lintel across
        // its whole width, including both cheeks, without moving the floors above.
        let mut highest = grade;
        if b.home && !p.inside && count > 1.0 {
            if let Some((_, centre, half)) = bay_module(b, p) {
                let span = bay_span(half);
                for edge in [centre - span, centre + span] {
                    let section = (edge / width).floor();
                    if section != index {
                        highest = highest.max(grade_at(section));
                    }
                }
            }
        }
        let bay_base = b.storey.max(highest + Self::HEIGHT + 1);
        Some(Self { index: index as i32, entrance: None, width, u: p.along - width * index, sill: grade + 6, belt, bay_base })
    }

    // Lacquered timber piers, a low tiled stall riser and a glazed entry beside the
    // display. The walk-in shell still owns the actual doorway when the shop opens.
    pub(super) fn front(self, b: &Building, p: &Probe, up: i32, street_y: i32, deep: f32, size: i32) -> Kind {
        let edge = self.u.min(self.width - self.u);
        let frame = kind(
            WOOD,
            match b.seed % 4 {
                0 => colour(10, 9),
                1 => colour(1, 9),
                2 => colour(14, 9),
                _ => grey(11),
            },
        );
        let cap = self.belt - up;
        if cap == 0 || cap == 1 {
            return b.trim;
        }
        if edge < 1.5 {
            return b.wall;
        }
        if edge < 3.0 || cap <= 5 || cap == 11 {
            return frame;
        }
        let (u, entry, start, end) = if let Some(door) = self.entrance {
            // Fit the two display lights independently on either side of the
            // door. Mirror the right-hand light into the same coordinates.
            let dx = self.u - door;
            if dx.abs() < 5.5 {
                (dx + 8.5, true, 3.0, 14.0)
            } else if dx < 0.0 {
                (self.u, false, 3.0, door - 5.5)
            } else {
                (self.width - self.u, false, 3.0, self.width - door - 5.5)
            }
        } else {
            let u = if (b.seed as i32 + self.index) & 1 == 0 { self.u } else { self.width - self.u };
            let start = if self.width >= 31.0 && cap > 11 { 14.0 } else { 3.0 };
            (u, self.width >= 31.0 && u < 14.0, start, self.width - 3.0)
        };
        if entry && cap > 11 {
            if u < 4.5 || u > 12.5 || street_y <= 7 {
                return frame;
            }
            if (10..=13).contains(&street_y) && u > 11.0 && size == 1 {
                return kind(STEEL, colour(3, 3));
            }
        } else {
            if up <= self.sill {
                return if up == self.sill { frame } else { kind(CONCRETE, (frame >> 8) as u8) };
            }
            let span = end - start;
            if span <= 0.0 { return frame; }
            let lights = (span / if cap < 11 { 8.0 } else { 20.0 }).round().max(1.0);
            let across = (u - start) / span * lights;
            if size == 1 && (across - across.round()).abs() * span < 0.82 * lights {
                return frame;
            }
        }
        if size == 1 && deep < 0.85 {
            return 0;
        }
        if deep < 2.0 {
            return window_glass(b.seed, p.side, 0, self.index, true);
        }
        if !entry && cap > 11 {
            // A pendant above a timber counter, with potted greenery or a bookcase.
            let x = (u - start) as i32;
            let y = up - self.sill;
            let motif = (b.seed as i32 + self.index) % 3;
            let lamp = x % 16 - 7;
            if lamp.abs() <= 1 && cap < 15 {
                return kind(STEEL, grey(6));
            }
            if (15..=16).contains(&cap) && lamp.abs() <= cap - 14 {
                return kind(PLASTER, colour(3, 1));
            }
            if y <= 3 {
                return kind(WOOD, if y == 3 { colour(2, 7) } else { colour(2, 9) });
            }
            if motif == 0 && x % 22 < 11 && y < 12 {
                if y == 7 || y == 11 {
                    return kind(WOOD, colour(2, 8));
                }
                let spine = [0, 2, 3, 11, 15][(x as usize * 3 + (y / 4) as usize) % 5];
                return kind(WOOD, colour(spine, if x % 3 == 0 { 8 } else { 3 }));
            }
            let pot = (x % 23 - 4 - motif * 5).abs();
            if pot <= 1 && y <= 6 {
                return kind(PLASTER, colour(1, 3));
            }
            if y >= 7 && pot + (y - 8).abs() <= 3 {
                return kind(LEAVES, colour(8, if y >= 9 { 3 } else { 5 }));
            }
            // A pool of warm light under each pendant. The four charcoal shades
            // give the rear wall some depth by day and modulate its light at night.
            let dist = lamp * lamp + (cap - 16) * (cap - 16);
            let shade = match dist { 0..=12 => 10, 13..=35 => 11, 36..=70 => 12, _ => 13 };
            return kind(PLASTER, grey(shade));
        }
        kind(PLASTER, grey(13))
    }

    pub(super) fn outside(self, b: &Building, p: &Probe, up: i32, street_y: i32) -> Option<Kind> {
        if street_y < 23 {
            return None;
        }
        let dy = self.belt - up;
        if p.far < 2.5 && (0..=1).contains(&dy) {
            return Some(b.trim);
        }
        let edge = self.u.min(self.width - self.u);
        if p.looks >> 24 & 16 == 0 || edge < 2.0 || p.far >= 12.0 {
            return None;
        }
        // The voxel soffit carries the shadow and collision. Keep it level and
        // inside the valance. A second striped surface punches through the
        // pitched canvas on a diagonal, especially around surveyed bay returns.
        (8..=9).contains(&dy).then_some(kind(PLASTER, grey(10)))
    }
}

// Every column of a landing needs the same start height, even when it
// crosses an uphill lintel. Check both the ground and the shop sections under it.
pub(super) fn escape_min(pack: &Pack, b: &Building, p: &Probe) -> i32 {
    let centre = p.long * 0.5;
    let half = (centre - 1.0).min(15.0);
    if p.inside || p.looks >> 24 & 32 == 0 || p.far >= 11.0 || half < 9.0 || (p.along - centre).abs() > half {
        return 0;
    }
    let (a, c) = wall_edge(pack, b, p);
    let dx = (c[0] - a[0]) as f32 / p.long;
    let dz = (c[1] - a[1]) as f32 / p.long;
    let point = |along: f32, depth: f32| (
        a[0] + (dx * along + dz * depth).round() as i32,
        a[1] + (dz * along - dx * depth).round() as i32,
    );
    let (x, z) = point(centre, 3.0);
    let sign = if pack.point_inside(b, x, z) { -1.0 } else { 1.0 };
    // Bilinear ground reaches its maximum at a corner of a grid patch.
    // Cover the landing's bounding rectangle, including clipped patches at
    // its edges. A fixed sampling pitch can miss a single high grid knot.
    let mut lo = [i32::MAX; 2];
    let mut hi = [i32::MIN; 2];
    for along in [centre - half, centre + half] {
        for depth in [0.0, sign * 11.0] {
            let (x, z) = point(along, depth);
            lo = [lo[0].min(x - 1), lo[1].min(z - 1)];
            hi = [hi[0].max(x), hi[1].max(z)];
        }
    }
    let step = pack.gstep;
    let next = |v: i32, origin: i32| v + step - (v - origin).rem_euclid(step);
    let mut lowest = 0;
    let mut z = lo[1];
    loop {
        let mut x = lo[0];
        loop {
            lowest = lowest.max(pack.ground(x, z) - b.base + 23);
            if x == hi[0] { break; }
            x = next(x, pack.gx0).min(hi[0]);
        }
        if z == hi[1] { break; }
        z = next(z, pack.gz0).min(hi[1]);
    }
    let edge = pack.segments_for(p.side as usize, 1);
    if edge.first().is_some_and(|s| s.clipped) {
        for s in segments::nearby(edge, p.long, centre - half, centre + half) {
            if s.display.is_some_and(|d| d.hi > centre - half && d.lo < centre + half) {
                lowest = lowest.max(s.grade - b.base + 37);
            }
        }
        // A landing is at most 30 cells across, narrower than a section
        // on a multi-shop wall. Either end can cross a surviving shop.
        for along in [centre - half, centre + half] {
            if let Some(shop) = Shop::layout(pack, b, &Probe { along, ..*p }) {
                let left = shop.index as f32 * shop.width;
                if super::segments::remaining(edge, left, left + shop.width)
                    .is_some_and(|(lo, hi)| hi > centre - half && lo < centre + half)
                {
                    lowest = lowest.max(shop.belt + 1);
                }
            }
        }
    } else if let Some(shop) = p.shop {
        lowest = lowest.max(shop.belt + 1);
        for along in [centre - half, centre + half] {
            if (along / shop.width).floor() as i32 != shop.index {
                if let Some(other) = Shop::layout(pack, b, &Probe { along, ..*p }) {
                    lowest = lowest.max(other.belt + 1);
                }
            }
        }
    }
    lowest
}

pub(super) fn fits_sash(storey: i32, base: i32, top: i32, canted: bool) -> bool {
    let min_height = if canted { 10 } else { 8 };
    let floor = base - base.rem_euclid(storey);
    // One short apron is fine if the storey immediately above can take
    // a complete sash. A blind bay would cover the flat wall's windows.
    [floor, floor + storey].into_iter().any(|bottom| {
        let head = (bottom + storey).min(top) - 5;
        let sill = (bottom + 8).max(base + 3);
        head - sill >= min_height
    })
}

/// Open ironwork. The stair treads recede behind the front railing, with a
/// continuous sloping stringer connecting them to the next landing.
pub(super) fn fire_escape(b: &Building, p: &Probe, up: i32, top: i32, size: i32) -> Option<Kind> {
    let half = (p.long * 0.5 - 1.0).min(15.0);
    let x = p.along - p.long * 0.5;
    if half < 9.0 || x.abs() > half || p.far >= 11.0 {
        return None;
    }
    let y = (up + 2).rem_euclid(b.storey);
    let landing = up - y;
    if landing < p.escape_min || landing + 10 >= top - 5 {
        return None;
    }
    // Give horizontal runs at least one sample on either parity of the 20 cm grid.
    let thickness = if size == 2 { 2.0 } else if y >= 10 { 1.5 } else { 1.2 };
    let front = p.far >= 11.0 - thickness;
    let end = x.abs() >= half - thickness;
    if y < 10 + size {
        // Space posts between the two corners. A fixed pitch can merge
        // the last upright with the end post on short walls.
        let span = 2.0 * half - thickness;
        let bays = (span / 6.0).round();
        let pitch = span / bays;
        let phase = (x + 0.5 * span) / pitch;
        let post = (phase - phase.round()).abs() * pitch < thickness * 0.5;
        let rail = y >= 10;
        // Light through the deck between transverse bars. Keep its rim
        // and stair bearings intact. At 20 cm the gaps are sub-cell.
        // Centre bars on the stair bearings. Width above sqrt(2) keeps
        // a face-connected path when the street runs at 45 degrees.
        let bearing = half - 4.0;
        let spacing = bearing / (bearing / 3.5).round();
        let bar = (x - (x / spacing).round() * spacing).abs() < 0.75;
        let deck = y < size && (size > 1 || p.far >= 9.0 || x.abs() >= half - 1.5 || p.far < 1.5 || bar);
        if deck || (front && (rail || post || end)) || (end && (rail || p.far < 1.5 || (p.far - 5.5).abs() < thickness * 0.5)) {
            return Some(kind(STEEL, if rail { grey(5) } else { grey(9) }));
        }
    }
    if landing + b.storey + 10 < top - 5 && (3.0..9.8).contains(&p.far) {
        let run = (half - 4.0) * (2.0 * y as f32 / b.storey as f32 - 1.0);
        let side = p.far >= 8.5 || p.far < 4.2;
        if (x - run).abs() < 1.1 && (side || size == 2 || y % 2 == 0) {
            return Some(kind(STEEL, grey(7)));
        }
    }
    None
}

/// Stepped cap, regularly spaced brackets, a shadowed fascia and a lower rail.
/// The bracket pitch divides the full wall so both corners end on a bracket.
pub(super) fn cornice(b: &Building, p: &Probe, down: i32) -> Option<Kind> {
    let rhythm = (p.long / 10.0).round().max(1.0);
    let phase = p.along * rhythm / p.long;
    let bracket = (phase - phase.round()).abs() < 0.17;
    let reach = match down {
        -1 | 0 => 7.5,
        1 => 6.5,
        2 if bracket => 6.0,
        3 if bracket => 5.0,
        4 if bracket => 4.0,
        2..=4 => 1.7,
        5 => 2.8,
        _ => return None,
    };
    let frieze = (2..=4).contains(&down) && !bracket;
    (p.far < reach).then_some(if frieze { b.wall } else { b.trim })
}

fn bay_span(half: f32) -> f32 {
    (half - 1.5).min(16.5)
}

/// Index, centre and half width of the module, excluding the two end margins.
pub(super) fn bay_module(b: &Building, p: &Probe) -> Option<(i32, f32, f32)> {
    let module = b.module as f32;
    if p.long < (module * 1.4).max(40.0) {
        return Some((0, p.long * 0.5, p.long * 0.5));
    }
    let count = (p.long / module).floor();
    let start = (p.long - count * module) * 0.5;
    let index = ((p.along - start) / module).floor();
    if index < 0.0 || index >= count || (count > 1.0 && (index as i32 + b.seed as i32) % 2 == 1) {
        return None;
    }
    Some((index as i32, start + (index + 0.5) * module, module * 0.5))
}

pub(super) fn profile(half: f32) -> (f32, f32, f32) {
    let span = bay_span(half);
    let face = (span * 0.44).clamp(5.0, 7.0);
    let projection = (span - face + 2.0).min(10.0);
    (span, face, projection)
}

/// A canted bay with one sash per face. Distance from the wall is the smaller of
/// the front and the two 45-degree cheeks. Sills and belts wrap all three planes.
pub(super) fn bay(b: &Building, p: &Probe, up: i32, top: i32, size: i32, bay: i32, mu: f32, half: f32) -> Option<Kind> {
    let x = mu.abs();
    let (span, face, projection) = profile(half);
    let cheek = (x - face).max(0.0);
    let reach = projection - cheek;
    if x > span || p.far > reach + 1.5 {
        return None;
    }
    let fy = up.rem_euclid(b.storey);
    let floor = up.div_euclid(b.storey);
    let head = (b.storey - 5).min(top - 5 - floor * b.storey);
    let pal = b.palette();
    let depth = reach - p.far;
    let base = p.shop.map_or(b.storey.max(p.house.bay_base), |shop| shop.bay_base);
    let first = up - base;
    let crown = top - up;
    let sill = 8.max(base + 3 - floor * b.storey);
    let glazed = head - sill >= 10;
    if first < 2 {
        // Spread the supports out from the wall into the first continuous belt.
        return (p.far < reach * (first + 1) as f32 / 3.0).then_some(if first == 0 { pal.accent } else { pal.trim });
    }
    if first == 2 || crown <= 4 || fy == 0 || (glazed && fy == sill - 1) {
        let lip = if crown == 3 || fy == 0 { 1.5 } else { 1.0 };
        return (depth >= -lip).then_some(pal.trim);
    }
    if depth < 0.0 {
        return None;
    }
    // The jambs and spandrels are painted masonry. Let the same material
    // as the rest of the house receive shadows, street lights and rain.
    let post = (x - face).abs() < 1.9 || x >= span - 1.9;
    if !glazed || post || fy < sill || fy >= head {
        return Some(b.wall);
    }
    if size == 1 && depth < 0.9 {
        return Some(0);
    }
    if depth < if size == 1 { 2.35 } else { 2.7 } {
        if size == 1 && fy == (head + sill) / 2 {
            return Some(pal.trim);
        }
        return Some(window_glass(b.seed, p.house.family.light_side(b, p.side), floor, bay, false));
    }
    let u = if cheek > 0.0 { 2.0 * cheek / (span - face) - 1.0 } else { mu / face };
    let v = (fy - sill) as f32 / (head - sill) as f32;
    let room = arch::InteriorStyle::for_window(b.seed, p.house.family.light_side(b, p.side), floor, bay);
    Some(arch::window_interior(room, b.seed, floor, bay, u, v, None))
}

/// A hillside sill has one level even when the ground rises several cells
/// across it. A projecting stair additionally needs a continuous clear walk.
#[derive(Clone, Copy, Default)]
pub(super) struct House {
    pub(super) family: Family,
    pub(super) lintel: Option<i32>,
    pub(super) threshold: Option<i32>,
    pub(super) sill: i32,
    pub(super) steps: Option<i32>,
    pub(super) garage: Option<i32>,
    pub(super) bay_base: i32,
    /// The highest pavement along this part of a listed building's wall (forms/mod.rs), above its base.
    pub(super) high: i32,
}

pub(super) fn house(pack: &Pack, b: &Building, p: &Probe) -> House {
    let mut house = House::default();
    if b.arch.listed && p.looks & 3 == 3 && p.long >= 8.0 {
        level(pack, b, p, &mut house);
    }
    if !b.home || b.special != 0 || b.ground_floor != 0 || p.looks & 3 != 3 || p.long < 8.0 || b.storey > 60 {
        return house;
    }
    let (a, c) = wall_edge(pack, b, p);
    let dx = (c[0] - a[0]) as f32 / p.long;
    let dz = (c[1] - a[1]) as f32 / p.long;
    let at = |u: f32, out: f32| (
        a[0] + (dx * u + dz * out).round() as i32,
        a[1] + (dz * u - dx * out).round() as i32,
    );
    let ground = |u: f32| {
        let (x, z) = at(u, 0.0);
        pack.ground(x, z) - b.base
    };
    let module = (b.module as f32).min(p.long);
    let offset = (p.long % module) * 0.5;
    let center = offset + (((p.along - offset) / module).floor() + 0.5) * module;
    let half = (module * 0.5 - 1.0).min(16.5);
    let high = ground(center - half).max(ground(center + half));
    house.sill = high + 5;
    // Start a street bay at the next usable floor above a buried basement.
    house.bay_base = ((high + 26 + b.storey - 1).div_euclid(b.storey) * b.storey).max(b.storey);
    // Long residential rows can fit a carriage door in the last bay.
    // The whole door shares one threshold and must fit under the next belt.
    if module >= 32.0 && p.looks >> 24 & 12 == 8 && p.long >= 3.0 * module && p.far < 7.0 {
        let last = garage_center(b, p);
        if (p.along - last).abs() < 15.8 {
            let g = ground(last);
            if (ground(last - 15.0) - g).abs() <= 3 && (ground(last + 15.0) - g).abs() <= 3
                && b.eave_med >= b.base + g + 35 && house.bay_base >= g + 25 {
                house.garage = Some(g);
            }
        }
    }
    if p.looks >> 24 & 12 != 8 || p.long < 52.0 || p.far > 14.0 {
        return house;
    }
    let Some(spec) = super::stoop_spec(b, p, b.eave_med - b.base) else { return house };
    if (spec.center - p.along).abs() > 15.0 { return house; }
    let (x, z) = at(spec.center, 3.0);
    let out = if pack.point_inside(b, x, z) { -1.0 } else { 1.0 };
    let grade = ground(spec.center);
    // A metre of steps and at least 1.5 m of pavement left beyond their foot.
    for u in [spec.center - 10.0, spec.center, spec.center + 10.0] {
        for reach in [6.0, 12.0, 18.0, 25.0] {
            let (x, z) = at(u, reach * out);
            if !pack.cell(x,z).is_some_and(|i| matches!(pack.class[i] & 7, super::PAVEMENT | super::YARD))
                || (pack.ground(x, z) - b.base - grade).abs() > 4 {
                return house;
            }
        }
    }
    house.steps = Some(grade);
    house
}

/// A listed building on a hill: its door and its garage each stand on one level, and so does all that hangs over a lot.
fn level(pack: &Pack, b: &Building, p: &Probe, house: &mut House) {
    let (a, c) = wall_edge(pack, b, p);
    let ground = |u: f32| {
        let t = (u / p.long).clamp(0.0, 1.0);
        let axis = |i: usize| a[i] + ((c[i] - a[i]) as f32 * t).round() as i32;
        pack.ground(axis(0), axis(1)) - b.base
    };
    // One building keeps one level. Only a wall as long as several lots steps down a hill.
    let lots = (p.long / 240.0).round().max(1.0);
    let wide = p.long / lots;
    let lot = (p.along / wide).floor().clamp(0.0, lots - 1.0) * wide;
    house.high = ground(lot).max(ground(lot + wide));
    let detail = p.looks >> 24;
    if detail & 8 != 0 {
        let (u, half) = super::stoop_spec(b, p, b.eave_med - b.base).map_or((paired_entry(p.long), ENTRY_HALF), |s| (s.center, s.half_w + 3.5));
        if (p.along - u).abs() <= half {
            house.threshold = Some(ground(u));
            return;
        }
    }
    if detail & 4 != 0 {
        let (u, half) = garage_span(p.long);
        if (p.along - u).abs() <= half {
            house.threshold = Some(ground(u));
        }
    }
}

/// Stone steps, wood cheeks and a square newel with a limestone cap.
pub(super) fn stair(b: &Building, p: &Probe, dx: f32, y: i32) -> Option<Kind> {
    if dx > 14.5 || p.far > 10.0 || y > 19 { return None; }
    if dx > 10.0 {
        // Boxwood either side of the newels, planted against the wall.
        if p.far > 6.0 { return None; }
        if y <= 5 { return Some(if y == 5 { b.trim } else { kind(CONCRETE,grey(6)) }); }
        let r = (dx - 12.0).powi(2) + (p.far - 3.0).powi(2) + ((y - 8) as f32 * 0.7).powi(2);
        return (r < 10.0).then_some(kind(LEAVES, colour(8, if y > 10 { 3 } else { 6 })));
    }
    let tread = 2 + 2 * ((10.0 - p.far) / 2.6).floor() as i32;
    if dx < 7.0 {
        return (y <= tread).then_some(kind(CONCRETE, if y == tread { grey(2) } else { grey(5) }));
    }
    if !matches!(p.house.family, Family::Legacy | Family::Quiet) {
        // Follow the rake above a low stone cheek. Leave the full width
        // between cheeks open, with posts at the landing, foot and middle.
        if y <= tread + 1 {
            return Some(if y == tread + 1 { b.trim } else { b.wall });
        }
        let rail = 17 - (p.far * 0.65).round() as i32;
        let post = p.far <= 1.5 || (p.far - 5.).abs() < 0.8 || p.far >= 8.5;
        return (dx < 8.8 && (y == rail || post && y <= rail)).then_some(kind(STEEL, grey(10)));
    }
    let top = if p.far > 7.0 { 12 } else { tread + 6 };
    (y <= top).then_some(if y >= top - 1 { b.trim } else { b.wall })
}

/// On long rows over several shops, change paint between complete groups
/// of bays. Keep both outer lots in the original colour around the corners.
pub(super) fn paint(b: &Building, p: &Probe) -> Kind {
    if p.house.family != Family::Legacy || !b.guessed_wall || !b.home || b.ground_floor != 1 || b.special != 0 || b.glass.is_some()
        || b.storey > 60 || b.module < 20 || p.looks & 3 != 3 || super::material(b.wall) != PLASTER {
        return b.wall;
    }
    let module = b.module as f32;
    let count = (p.long / module).floor() as i32;
    if count < 8 { return b.wall; }
    let bay = ((p.along - 0.5 * (p.long - count as f32 * module)) / module).floor() as i32;
    let n = (count / 3).clamp(3, 6);
    let lot = (bay * n + n / 2).div_euclid(count);
    if lot <= 0 || lot >= n - 1 { return b.wall; }
    let swatch = [colour(1, 2), colour(12, 2), colour(3, 2), colour(23, 2), colour(9, 2)];
    kind(PLASTER, swatch[(b.seed as usize + lot as usize) % swatch.len()])
}

pub(super) fn garage_center(b: &Building, p: &Probe) -> f32 {
    let module = b.module as f32;
    p.long - (p.long % module + module) * 0.5
}

impl Family {
    // Copies of an outline in neighbouring tiles have different absolute
    // vertex indices. Keep a sash lit the same way on either side of a seam.
    pub(super) fn light_side(self, b: &Building, side: u32) -> u32 {
        if self == Self::Legacy {
            side
        } else {
            side - b.first as u32
        }
    }

    // Cope the whole wall once, including short returns. Only a level,
    // uninterrupted Victorian eave carries the projecting bracket rail.
    pub(super) fn coping(self, b: &Building, p: &Probe, down: i32) -> Option<Kind> {
        let (reach, mat) = match self {
            Self::Victorian if p.looks & 2 != 0 => return cornice(b, p, down),
            Self::Edwardian => match down {
                -1..=0 => (5.0, b.trim),
                1..=2 => (3.0, b.trim),
                3..=4 => (2.0, b.trim),
                _ => return None,
            },
            Self::Stucco => {
                // Rounded tile lip and a short plaster return at each pier.
                let end = p.along.min(p.long - p.along);
                match down {
                    -1..=0 => (2.8, kind(BRICK, colour(1, 7))),
                    1..=3 if end < 4.0 => (2., b.wall),
                    1 => (1.4, b.trim),
                    _ => return None,
                }
            }
            Self::Masonry => match down {
                -1..=0 => (3., kind(CONCRETE, grey(4))),
                1..=3 => (1.5, b.wall),
                4 => (2., b.trim),
                _ => return None,
            },
            Self::Modern => match down {
                0..=1 => (2., kind(STEEL, grey(9))),
                _ => return None,
            },
            _ if (0..=1).contains(&down) => (1.5, b.trim),
            _ => return None,
        };
        (p.far < reach).then_some(mat)
    }

    // Half-width, sill, head. Keep a pier either side of the opening, even
    // as the module narrows or ends in one of the survey's short facets.
    pub(super) fn opening(self, b: &Building, cap: f32) -> Option<(f32, i32, i32)> {
        let (half, foot, head) = match self {
            Self::Legacy => return None,
            Self::Quiet => (6., 8, b.storey - 5),
            Self::Victorian => (5., 7, b.storey - 5),
            Self::Edwardian => (10_f32.min(cap * 0.70), 7, b.storey - 5),
            Self::Stucco => (15., 8, b.storey - 6),
            Self::Masonry => (cap - 2., 6, b.storey - 5),
            Self::Modern => (cap, 3, b.storey - 3),
        };
        Some((half.clamp(2., cap), foot, head))
    }

    // Side lights on stucco houses flank a wide, unbroken central pane.
    // A warehouse gets steel lights, a curtain wall only vertical mullions.
    pub(super) fn glazing(self, w: &super::WindowBay, glass: Kind, trim: Kind) -> Option<Kind> {
        let x = w.mu.abs();
        let y = w.fy - w.eff_foot;
        let height = w.eff_head - w.eff_foot;
        let frame = kind(STEEL, grey(11));
        let divisions = |spacing: f32| {
            let count = (2. * w.half / spacing).round().max(1.);
            let width = 2. * w.half / count;
            let u = (w.mu + w.half) / width;
            (u - u.round()).abs() * width < 0.55
        };
        let (bar, material) = match self {
            Self::Edwardian => ((w.half >= 8. && x < 0.8) || y == height * 3 / 5, trim),
            Self::Stucco => (
                (w.half >= 10. && (x - w.half * 0.57).abs() < 0.6) || y == height - 4,
                trim,
            ),
            Self::Masonry => (
                divisions(7.) || y == height / 3 || y == height * 2 / 3,
                frame,
            ),
            Self::Modern => (divisions(14.), frame),
            _ => return None,
        };
        Some(if bar { material } else { glass })
    }
}
