//! Street-facing joinery for ordinary SF buildings. All distances are 10 cm cells.
//! The shop floor follows the pavement in level sections. The flats above it still
//! line up with the rest of the building, even where a hill buries the first storey.

use super::entrance::Entrance;
use super::segments::{self, Family, Use};
use super::{BayForm, Building, Pack, Probe, ROAD, RoofEdge, STATE, window_glass};
use crate::arch::{self, VictorianPalette};
use crate::fittings::{self, CityPart, PlacedFitting, Proxy, Sort};
use crate::kinds::*;
use crate::tree::Kind;
use std::cell::Cell;

/// Maximum voxel cell size (40 cm = LOD 2, ~200 m desktop mesh reach) within which drawn cores
/// omit `Proxy::SolverOnly` city-wide ironwork voxels when `fittings_drawn(true)` is enabled (#2647).
pub(super) const IRONWORK_MESH_MAX_SIZE: i32 = 4;

/// Whether this core suppresses city-wide `Proxy::SolverOnly` voxel ironwork at cell `size` (Contract S).
/// Always `false` when `fittings_drawn` is off (default and physics solver core) or past mesh reach.
#[inline]
pub(super) fn omit_ironwork(size: i32) -> bool {
    size <= IRONWORK_MESH_MAX_SIZE && fittings::is_drawn()
}

#[derive(Clone, Copy)]
pub(super) struct Shop {
    index: i32,
    entrance: Option<f32>,
    width: f32,
    u: f32,
    sill: i32,
    pub(super) belt: i32,
    /// Highest shopfront lintel (`belt`) across all level sections of this wall edge, for equal upper stories (#2580).
    pub(super) max_belt: i32,
    pub(super) bay_base: i32,
}

#[cfg(test)]
impl Shop {
    pub(super) fn test_shop(index: i32, width: f32, u: f32, sill: i32, belt: i32, bay_base: i32) -> Self {
        Self { index, entrance: None, width, u, sill, belt, max_belt: belt, bay_base }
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

/// Returns up to 2 `(center_along, half_width)` garage bay spans on a street front.
/// Multi-unit apartment buildings with `CENTRAL_PORTAL` + `GARAGES` place 1–2 recessed garage bays
/// flanking the centered portal; standalone `GARAGES` without a portal place 1–2 balanced bays;
/// legacy buildings keep the single `garage_span`.
pub(super) fn garage_spans(b: &Building, p: &Probe) -> ([Option<(f32, f32)>; 2], usize) {
    let has_portal = b.traits.has_central_portal() && (p.looks >> 24) & 8 != 0;
    if has_portal {
        let portal_half = if p.long >= 80.0 { 9.0 } else if p.long >= 50.0 { 7.5 } else { 6.0 };
        let portal_outer = portal_half + 3.0;
        let wing = p.long * 0.5 - portal_outer - 8.0;
        if wing >= 24.0 {
            let half_g = (wing * 0.42).clamp(11.0, 18.0);
            let left_c = 4.0 + wing * 0.5;
            let right_c = p.long - 4.0 - wing * 0.5;
            return ([Some((left_c, half_g)), Some((right_c, half_g))], 2);
        }
        let right_lo = p.long * 0.5 + portal_outer + 2.0;
        let right_hi = p.long - 3.0;
        if right_hi - right_lo >= 20.0 {
            let half_g = ((right_hi - right_lo) * 0.44).clamp(9.0, 15.0);
            return ([Some(((right_lo + right_hi) * 0.5, half_g)), None], 1);
        }
        return ([None, None], 0);
    }
    if b.traits.has_garages() && (p.looks >> 24) & 8 == 0 {
        if p.long >= 100.0 {
            let half_g = (p.long * 0.16).clamp(12.0, 19.0);
            return ([Some((p.long * 0.28, half_g)), Some((p.long * 0.72, half_g))], 2);
        }
        if p.long >= 28.0 {
            let half_g = (p.long * 0.36).clamp(10.0, 18.0);
            return ([Some((p.long * 0.5, half_g)), None], 1);
        }
        return ([None, None], 0);
    }
    let (u, half) = garage_span(p.long);
    ([Some((u, half)), None], 1)
}

/// Returns `(center_along, half_width)` for each fire-escape stack on a street edge:
/// 2 symmetric stacks at `0.28 * long` and `0.72 * long` when `TWO_FIRE_ESCAPES` is set on a wide
/// front (`long >= 140` cells), otherwise 1 centered stack at `0.5 * long`.
#[inline]
pub(super) fn fire_escape_stacks(b: &Building, long: f32) -> ([Option<(f32, f32)>; 2], usize) {
    if b.traits.has_two_fire_escapes() && long >= 140.0 {
        let half = (long * 0.14).clamp(9.0, 12.0);
        ([Some((long * 0.28, half)), Some((long * 0.72, half))], 2)
    } else {
        let centre = long * 0.5;
        let half = (centre - 1.0).min(15.0);
        if half >= 9.0 {
            ([Some((centre, half)), None], 1)
        } else {
            ([None, None], 0)
        }
    }
}

/// Finds which corners (`1` = start `along == 0`, `2` = end `along == long`) of edge `p.side`
/// meet another street-facing edge on the same footprint ring, for `BayForm::Turret`.
fn street_corner_mask(pack: &Pack, b: &Building, p: &Probe) -> u8 {
    let side = p.side as usize;
    if side < b.first || side >= b.first + b.count || b.first + b.count > pack.verts.len() {
        return 0;
    }
    let end_all = b.first + b.count;
    let ring_start = if side > b.first {
        b.first + pack.verts[b.first..side].iter().rposition(|v| v[2] & 4 != 0).map_or(0, |i| i + 1)
    } else {
        b.first
    };
    let ring_end = (side..end_all)
        .find(|&i| pack.verts[i][2] & 4 != 0)
        .map_or(end_all, |i| i + 1);
    let ring_len = ring_end - ring_start;
    if ring_len < 3 {
        return 0;
    }
    let prev = if side > ring_start { side - 1 } else { ring_end - 1 };
    let next = if side + 1 < ring_end { side + 1 } else { ring_start };
    let mut mask = 0u8;
    if pack.verts[prev][2] & 2 != 0 {
        mask |= 1;
    }
    if pack.verts[next][2] & 2 != 0 {
        mask |= 2;
    }
    mask
}

// One layout for a sampled wall column and the nearby street planes. Keep
// the residential layout intact underneath the local tenant override.
pub(super) fn fit(pack: &Pack, b: &Building, p: &mut Probe) {
    p.house = house(pack, b, p);
    p.house.bay_ground = bay_max_ground(pack, b, p);
    if b.traits.bay_form == BayForm::Turret && p.looks & 2 != 0 {
        p.house.turret_corners = street_corner_mask(pack, b, p);
    }
    // Suppress legacy rigid `b.base + k * b.storey` white stringcourses (`street_faces.rs` `form == 19.0`)
    // on blank/clean flat-roofed non-bayed walls and on `ARC1` shifted equal-height upper-storey walls
    // (whose true voxel belts are drawn cleanly at `band_fy == 0` in `detail.rs`, #2580).
    let suppress_legacy_belt = super::suppresses_floor_belts(b)
        || (b.traits.floors >= 2
            && b.traits.upper_base > 0
            && b.storey > 0
            && i32::from(b.traits.upper_base).rem_euclid(b.storey) != 0);
    if !pack.segments.is_empty() {
        if let Some(first) = pack.segments_for(b.first, b.count).first() {
            p.house.family = first.family;
        }
        if suppress_legacy_belt && p.house.family.belted() {
            p.house.family = Family::Quiet;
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
                    if display.canopy && !b.traits.forbids_awning() {
                        p.looks |= 16 << 24;
                    }
                    p.shop = Some(Shop {
                        index: s.lo,
                        entrance: display.entrance,
                        width: display.hi - display.lo,
                        u: p.along - display.lo,
                        sill: grade + 6,
                        belt,
                        max_belt: belt.max(p.house.lintel.unwrap_or(belt)),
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
                    shop.max_belt = shop.max_belt.max(belt);
                    shop.bay_base = shop.bay_base.max(p.house.bay_base);
                }
            }
            return;
        }
    }
    if suppress_legacy_belt && p.house.family.belted() {
        p.house.family = Family::Quiet;
    }
    p.shop = Shop::layout(pack, b, p);
}

impl Shop {
    // One cell of backing on the far side of the pane is too thin on a
    // diagonal. Carry the fittings into a second cell so the wall stays hidden.
    pub(super) fn depth(size: i32) -> f32 {
        (3.0 * size as f32).max(4.0)
    }

    const HEIGHT: i32 = 36;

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
        let mut max_grade = grade;
        for sec in 0..count as i32 {
            max_grade = max_grade.max(grade_at(sec as f32));
        }
        let max_belt = max_grade + Self::HEIGHT;
        let bay_base = b.storey.max(highest + Self::HEIGHT + 1);
        Some(Self { index: index as i32, entrance: None, width, u: p.along - width * index, sill: grade + 6, belt, max_belt, bay_base })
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
            return super::wall_at(b, street_y);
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
                if let Some(base_k) = b.traits.effective_base_kind() {
                    return if up == self.sill { frame } else { base_k };
                }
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
            return window_glass(b.seed, b.pane_side(p.side), 0, self.index, true);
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
        if p.looks >> 24 & 16 == 0 || b.traits.forbids_awning() || edge < 2.0 || p.far >= 12.0 {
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
    if p.inside || p.looks >> 24 & 32 == 0 || p.far >= 11.0 {
        return 0;
    }
    let (stacks, n) = fire_escape_stacks(b, p.long);
    let Some((centre, half)) = stacks[..n]
        .iter()
        .flatten()
        .copied()
        .find(|&(c, h)| (p.along - c).abs() <= h)
    else {
        return 0;
    };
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
    // The solver's cells and the drawn landing both start here, so neither can outlast the other over a real door.
    if let Some(door) = Doorway::of(pack, b).filter(|d| d.edge == p.side as usize) {
        lowest = lowest.max(door.lowest_landing([centre - half, centre + half]) - b.base);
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
    if p.far >= 11.0 {
        return None;
    }
    let (stacks, n) = fire_escape_stacks(b, p.long);
    let (centre, half) = stacks[..n]
        .iter()
        .flatten()
        .copied()
        .find(|&(c, h)| (p.along - c).abs() <= h)?;
    let x = p.along - centre;
    let landing_offset = if b.traits.floors >= 2 && b.traits.upper_base > 0 {
        i32::from(b.traits.upper_base) - if b.ground_floor == 1 { 0 } else { 2 }
    } else {
        -2
    };
    let y = (up - landing_offset).rem_euclid(b.storey);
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
pub(super) fn cornice(b: &Building, p: &Probe, down: i32, size: i32) -> Option<Kind> {
    let rhythm = (p.long / 10.0).round().max(1.0);
    let phase = p.along * rhythm / p.long;
    let bracket = !omit_ironwork(size) && (phase - phase.round()).abs() < 0.17;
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
    let authored_all = b.traits.bay_form.is_projecting() && b.traits.bay_count > 0;
    if index < 0.0 || index >= count || (!authored_all && count > 1.0 && (index as i32 + b.seed as i32) % 2 == 1) {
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

/// Where the bays of a wall start, over the base of the building.
fn bay_foot(b: &Building, p: &Probe) -> i32 {
    p.shop.map_or(b.storey.max(p.house.bay_base), |shop| shop.bay_base)
}

/// The first row of a bay and the row it ends at, over the base. A sealed
/// front runs its bays to the top of the wall. An occupied one has only
/// those `clear_street` found room for.
#[inline]
pub(super) fn bay_ends(b: &Building, p: &Probe, top: i32) -> Option<[i32; 2]> {
    if b.has_rooms() { p.house.projection } else { Some([bay_foot(b, p), top]) }
}

/// One storey of a bay. The sill and the head count from its bottom row.
pub(super) struct BayStorey {
    pub(super) floor: i32,
    pub(super) bottom: i32,
    /// The bottom of the storey above.
    pub(super) next: i32,
    pub(super) sill: i32,
    pub(super) head: i32,
}

#[inline]
pub(super) fn bay_storey(b: &Building, p: &Probe, up: i32, [base, top]: [i32; 2]) -> BayStorey {
    let floor = up.div_euclid(b.storey);
    let (mut storey, mut bottom, mut height) = (floor, floor * b.storey, b.storey);
    let mut next = bottom + height;
    if let Some(band) = super::upper_storey_band(b, p, top) {
        if let Some((k, _, y0)) = band.resolve(up) {
            (storey, bottom, height, next) = (k, y0, band.storey, y0 + band.storey);
        } else if up < band.y0 {
            next = next.min(band.y0);
        }
    }
    BayStorey { floor: storey, bottom, next, sill: 8.max(base + 3 - bottom), head: (height - 5).min(top - 5 - bottom) }
}

/// The rows worked out for one bay in one generation of the packs. Its key
/// is the same in every pack that holds a copy of the building.
#[derive(Clone, Copy)]
struct Kept {
    epoch: u32,
    low: [i32; 2],
    high: [i32; 2],
    edge: u32,
    bay: i32,
    ends: Option<[i32; 2]>,
}

/// What the columns under a bay leave it, in rows over the base.
struct Under {
    /// Lowest rows allowed by the ground at the wall, and by all the
    /// ground and road under the bay.
    wall: i32,
    need: i32,
    /// The lowest top of the wall behind it.
    eave: i32,
    /// The columns that were read.
    low: [i32; 2],
    high: [i32; 2],
}

const KEEP: usize = 64;

thread_local! {
    static KEPT: [Cell<Kept>; KEEP] = const {
        [const { Cell::new(Kept { epoch: 0, low: [0; 2], high: [0; 2], edge: 0, bay: 0, ends: None }) }; KEEP]
    };
}

/// Finds the rows of the bay at `p` of an occupied building, over the street
/// it hangs over and between the floor and the ceiling of the rooms behind
/// it. The pane in the wall and the pane in front of it ask here, so they
/// change places on the same row. A whole bay has one foot and one top,
/// whatever crosses it: a kerb, a slope, a step in the roof or the edge of a
/// tile. Each column under it is read from the pack that draws it, with the
/// surveyed kerbs. Where something stands in its way there is no bay.
pub(super) fn clear_street(packs: &[Pack], pack: &Pack, b: &Building, p: &mut Probe) {
    p.house.projection = None;
    let form = b.traits.bay_form;
    let side = p.side as usize;
    if !b.has_rooms() || b.special != 0 || p.looks & 2 == 0 || p.long < 24.0 || pack.ground.is_empty()
        || matches!(form, BayForm::None | BayForm::Recessed) || (form == BayForm::Inherit && !b.home)
        || side < b.first || side >= b.first + b.count
    {
        return;
    }
    let turret = form == BayForm::Turret;
    let (edge, bay, centre, half) = if turret {
        // Two walls share the corner. Name it by the edge that starts there.
        let (a, c) = wall_edge(pack, b, p);
        let corners = p.house.turret_corners;
        let at = if (corners & 1 != 0 || corners == 0) && p.along <= super::TURRET_HALF {
            a
        } else if corners & 2 != 0 && p.long - p.along <= super::TURRET_HALF {
            c
        } else {
            return;
        };
        let own = &pack.verts[b.first..b.first + b.count];
        let Some(edge) = own.iter().position(|v| v[..2] == at[..2]) else { return };
        (edge as u32, -1, 0.0, 0.0)
    } else {
        let Some((bay, centre, half)) = bay_module(b, p) else { return };
        ((side - b.first) as u32, bay, centre, half)
    };
    let epoch = super::pack_gen();
    let slot = (b.low[0] ^ b.low[1].wrapping_mul(31) ^ (edge as i32).wrapping_mul(7) ^ bay.wrapping_mul(3)) as usize % KEEP;
    let kept = KEPT.with(|k| k[slot].get());
    if (kept.epoch, kept.low, kept.high, kept.edge, kept.bay) != (epoch, b.low, b.high, edge, bay) {
        let ends = occupied_bay(packs, pack, b, p, edge as usize, centre, half);
        KEPT.with(|k| k[slot].set(Kept { epoch, low: b.low, high: b.high, edge, bay, ends }));
        p.house.projection = ends;
    } else {
        p.house.projection = kept.ends;
    }
}

/// Whether two tiles hold copies of one building.
fn same(a: &Building, b: &Building) -> bool {
    (a.low, a.high, a.base, a.count) == (b.low, b.high, b.base, b.count)
}

fn occupied_bay(packs: &[Pack], pack: &Pack, b: &Building, p: &Probe, edge: usize, centre: f32, half: f32) -> Option<[i32; 2]> {
    let turret = b.traits.bay_form == BayForm::Turret;
    let side = p.side as usize - b.first;
    let corner = pack.verts[b.first + edge];
    let under = if turret { turret_rows(packs, pack, b, edge) } else { bay_rows(packs, pack, b, p, centre, half) };
    // A shop or a door under one end of a bay lifts all of it. Look at the
    // wall as the pack at the middle of the bay does, whichever column asks.
    let [x, z] = if turret {
        [corner[0], corner[1]]
    } else {
        let (a, c) = wall_edge(pack, b, p);
        [0, 1].map(|i| a[i] + ((c[i] - a[i]) as f32 * centre / p.long).round() as i32)
    };
    let (home, own) = super::pick(packs, x, z, 1)
        .and_then(|q| Some((q, q.buildings.iter().find(|o| same(o, b) && o.has_rooms())?)))
        .unwrap_or((pack, b));
    let at = |side: usize, u: f32| {
        let side = own.first + side;
        let mut q = Probe { far: 1.0, looks: home.verts[side][2], side: side as u32, long: home.edge_len[side], ..Default::default() };
        let (a, c) = wall_edge(home, own, &q);
        q.along = u.clamp(1.0, q.long - 1.0);
        q.round = q.along;
        q.on = [0, 1].map(|i| a[i] as f32 + (c[i] - a[i]) as f32 * q.along / q.long);
        fit(home, own, &mut q);
        q
    };
    let mid = if turret { *p } else { at(side, centre) };
    let mut start = b.storey;
    let mut raise = |q: &Probe| {
        // The grade at the wall alone starts a bay on a whole floor, as
        // `house` does. The two walls of a turret can have different
        // grades. Only what is under the corner counts for either.
        let level = if q.shop.is_none() && q.house.bay_base > 0 && !turret {
            (under.wall + b.storey - 1).div_euclid(b.storey) * b.storey
        } else {
            0
        };
        start = start.max(level).max(q.shop.map_or(0, |s| s.bay_base)).max(q.house.lintel.map_or(0, |belt| belt + 1));
    };
    if turret {
        // The walls that meet at the corner, by the ends they share.
        for k in 0..b.count {
            let q = Probe { side: (b.first + k) as u32, ..Default::default() };
            let (a, c) = wall_edge(pack, b, &q);
            if pack.verts[b.first + k][2] & 2 != 0 && pack.edge_len[b.first + k] >= 2.0 {
                if a[..2] == corner[..2] { raise(&at(k, 3.0)); }
                if c[..2] == corner[..2] { raise(&at(k, pack.edge_len[b.first + k] - 3.0)); }
            }
        }
    } else {
        for u in [centre - bay_span(half), centre, centre + bay_span(half)] {
            raise(&at(side, u));
        }
    }
    // A road or a slope may also shorten the apron under the first sash.
    // More would cut into the sash, so take the next floor.
    let floors = if turret { None } else { super::upper_storey_band(b, &mid, b.eave_med - b.base) }
        .map_or([0, b.storey], |band| [band.y0, band.storey]);
    // A raised door cuts its opening through whatever hangs before it.
    let door = Doorway::of(home, own).filter(|d| !turret && d.edge == own.first + side);
    let need = door.map_or(under.need, |d| {
        let lane = [centre - bay_span(half), centre + bay_span(half)];
        d.above(lane, b.base + under.need.max(start)) - b.base
    });
    let over = if need < floors[0] { 0 } else { (need - floors[0]).rem_euclid(floors[1].max(1)) };
    let clear = if over <= 5 { need } else { need - over + floors[1] };
    let (ends, row) = whole_storeys(b, &mid, start.max(clear), under.eave)?;
    let mine = |q: &Probe, side: usize| if turret {
        (q.on[0] - corner[0] as f32).hypot(q.on[1] - corner[1] as f32) <= super::TURRET_HALF
    } else {
        side == p.side as usize - b.first && (q.along - centre).abs() <= half
    };
    closed(packs, b, &mid, &under, ends, row, mine).then_some(ends)
}

/// Fits a bay between the floor and the ceiling of the rooms behind it. All
/// the open space behind its panes has to be a room's. What is left of the
/// top sash under a low ceiling can still be a window, with the usual crown
/// over it. One the floor cuts is left to the wall, and so is a stub under a
/// low ceiling. Returns a row in the last sash too.
fn whole_storeys(b: &Building, p: &Probe, mut foot: i32, eave: i32) -> Option<([i32; 2], i32)> {
    let plan = &b.rooms()?.plan;
    let floor = plan.floor_y(0)? + 1 - b.base;
    let ceiling = (floor..eave).find(|&y| !plan.occupied_at(b.base + y)).unwrap_or(eave);
    let turret = b.traits.bay_form == BayForm::Turret;
    let (crown, least) = if turret { (1, 8) } else if super::canted_bays(b) { (5, 10) } else { (5, 8) };
    let mut end = eave.min(ceiling + crown);
    let (mut up, mut row) = (foot, None);
    while up < end {
        let s = if turret {
            let floor = up.div_euclid(b.storey);
            let bottom = floor * b.storey;
            BayStorey { floor, bottom, next: bottom + b.storey, sill: 8.max(foot + 2 - bottom), head: (b.storey - 5).min(end - 1 - bottom) }
        } else {
            bay_storey(b, p, up, [foot, end])
        };
        if s.head - s.sill >= least {
            if s.bottom + s.sill < floor {
                foot = s.next;
            } else {
                row = Some(s.bottom + s.sill + 1);
            }
        } else if s.next >= end && end < eave {
            // Nothing but a blind stub is left under the ceiling.
            end = up;
            break;
        }
        up = s.next;
    }
    Some(([foot, end], row?))
}

/// Whether every column beside the open space in a bay is drawn too. A house
/// next door, one opposite or a corner of this one can take columns out of
/// a bay, and its room would be open there. A tile that has not come yet
/// draws nothing and takes nothing.
fn closed(packs: &[Pack], b: &Building, p: &Probe, under: &Under, ends: [i32; 2], row: i32, mine: impl Fn(&Probe, usize) -> bool) -> bool {
    #[derive(Clone, Copy, PartialEq)]
    enum Cell { Shut, Air, Out }
    let low = under.low.map(|v| v - 1);
    let [w, d] = [0, 1].map(|i| (under.high[i] + 2 - low[i]) as usize);
    let mut cells = Vec::with_capacity(w * d);
    let mut next = Vec::new();
    for (z, x) in (0..d as i32).flat_map(|z| (0..w as i32).map(move |x| (low[1] + z, low[0] + x))) {
        let cell = (|| {
            let Some(t) = super::pick(packs, x, z, 1) else { return Cell::Shut };
            let Some((i, mut q)) = t.building_idx(x, z) else { return Cell::Out };
            let o = &t.buildings[i];
            if !same(o, b) || (!q.inside && t.projection_roof(i, &q, x, z).is_none()) { return Cell::Out; }
            if q.inside && q.far >= 3.0 { return Cell::Shut; }
            (q.house, q.shop) = (p.house, p.shop);
            q.house.projection = Some(ends);
            if b.traits.bay_form == BayForm::Turret {
                q.house.turret_corners = street_corner_mask(t, o, &q);
            }
            if q.inside { q.far = 0.0; }
            match super::synthetic_bay_at(o, &q, row, ends[1], o.storey.max(26), 1) {
                Some(0) => {
                    if q.inside && mine(&q, q.side as usize - o.first) { next.push(cells.len()); }
                    Cell::Air
                }
                None if !q.inside => Cell::Out,
                _ => Cell::Shut,
            }
        })();
        cells.push(cell);
    }
    while let Some(i) = next.pop() {
        match std::mem::replace(&mut cells[i], Cell::Shut) {
            Cell::Shut => continue,
            Cell::Out => return false,
            Cell::Air => {}
        }
        let (x, z) = (i % w, i / w);
        if x > 0 { next.push(i - 1); }
        if x + 1 < w { next.push(i + 1); }
        if z > 0 { next.push(i - w); }
        if z + 1 < d { next.push(i + w); }
    }
    true
}

fn bay_rows(packs: &[Pack], pack: &Pack, b: &Building, p: &Probe, centre: f32, half: f32) -> Under {
    let (a, c) = wall_edge(pack, b, p);
    let a = [a[0] as f32, a[1] as f32];
    let (dx, dz) = ((c[0] as f32 - a[0]) / p.long, (c[1] as f32 - a[1]) / p.long);
    let at = |u: f32, out: f32| [a[0] + dx * u + dz * out, a[1] + dz * u - dx * out];
    let probe = at(centre, 2.0);
    let sign = if pack.point_inside(b, probe[0].floor() as i32, probe[1].floor() as i32) { -1.0 } else { 1.0 };
    let canted = super::canted_bays(b);
    let wide = super::wide_front(b, p.long);
    let (span, face, projection) = profile(half);
    // Mouldings reach a little past the glazed faces.
    let reach = |mu: f32| {
        if canted {
            if mu.abs() > span { 0.0 } else { projection - (mu.abs() - face).max(0.0) + 1.5 }
        } else {
            let out = super::bay_outline(b, mu, half, wide).0;
            if out > 0.1 { out + 0.8 } else { 0.0 }
        }
    };
    let wing = half.min(16.5);
    let depth = reach(0.0);
    let corners = [at(centre - wing, 0.0), at(centre + wing, 0.0), at(centre - wing, depth * sign), at(centre + wing, depth * sign)];
    let low = [0, 1].map(|i| corners.iter().fold(f32::MAX, |v, q| v.min(q[i])).floor() as i32);
    let high = [0, 1].map(|i| corners.iter().fold(f32::MIN, |v, q| v.max(q[i])).ceil() as i32);
    let [need, eave] = rows_over(packs, b, super::bay_headroom(b), low, high, |x, z| {
        let (u, v) = (x as f32 + 0.5 - a[0], z as f32 + 0.5 - a[1]);
        let far = (u * dz - v * dx) * sign;
        far > 0.0 && far <= reach(u * dx + v * dz - centre)
    });
    // Both ends of the module at the wall, as `house` reads them.
    let ends = (half - 1.0).min(16.5);
    let wall = [centre - ends, centre + ends].into_iter().filter_map(|u| {
        let [x, z] = [a[0] + (dx * u).round(), a[1] + (dz * u).round()].map(|v| v as i32);
        Some(super::pick(packs, x, z, 1)?.ground(x, z) - b.base + 26)
    }).max().unwrap_or(b.storey);
    Under { wall, need, eave, low, high }
}

fn turret_rows(packs: &[Pack], pack: &Pack, b: &Building, edge: usize) -> Under {
    let at = pack.verts[b.first + edge];
    let (low, high) = ([at[0] - 13, at[1] - 13], [at[0] + 13, at[1] + 13]);
    let [need, eave] = rows_over(packs, b, b.storey, low, high, |x, z| {
        let q = pack.probe(b, x, z);
        if q.inside || q.far >= 7.5 { return false; }
        let (a, c) = wall_edge(pack, b, &q);
        let u = if a[..2] == at[..2] { q.along } else if c[..2] == at[..2] { q.long - q.along } else { return false };
        q.far < super::turret_reach(u)
    });
    Under { wall: need, need, eave, low, high }
}

/// The lowest row, over the base, with `headroom` over the ground and 4.8 m
/// over the road in every column of a box that is under the bay, and the
/// lowest top of the wall behind them.
fn rows_over(packs: &[Pack], b: &Building, headroom: i32, low: [i32; 2], high: [i32; 2], under: impl Fn(i32, i32) -> bool) -> [i32; 2] {
    // Only the bake's own road within two samples lets a kerb lay road, so
    // most bays, over a wide pavement, need no kerbs at all.
    let road = (low[1] - 12..=high[1] + 14).step_by(5).any(|z| (low[0] - 12..=high[0] + 14).step_by(5).any(|x| {
        super::pick(packs, x, z, 1).is_some_and(|p| p.cell(x, z).is_some_and(|k| p.class[k] & 7 == ROAD || p.is_restored_sidewalk(k)))
    }));
    let (mut need, mut eave) = (i32::MIN, i32::MAX);
    STATE.with(|st| {
        let kerbs = st.kerbs.borrow();
        for z in low[1]..=high[1] {
            for x in low[0]..=high[0] {
                if !under(x, z) { continue; }
                let Some(p) = super::pick(packs, x, z, 1) else { continue };
                let over = if road && p.surface_with_kerbs(x, z, p.resolve_kerb_global(&kerbs, x, z)).0 & 7 == ROAD {
                    headroom.max(super::SKYBRIDGE_CLEAR)
                } else {
                    headroom
                };
                need = need.max(p.ground(x, z) - b.base + over);
                if let Some((i, q)) = p.building_idx(x, z)
                    && !q.inside
                    && same(&p.buildings[i], b)
                    && let Some((roof, _)) = p.projection_roof(i, &q, x, z)
                {
                    eave = eave.min(roof - b.base);
                }
            }
        }
    });
    [if need == i32::MIN { headroom } else { need }, if eave == i32::MAX { 0 } else { eave }]
}

/// A canted bay with one sash per face. Distance from the wall is the smaller of
/// the front and the two 45-degree cheeks. Sills and belts wrap all three planes.
pub(super) fn bay(b: &Building, p: &Probe, up: i32, ends: [i32; 2], size: i32, bay: i32, mu: f32, half: f32) -> Option<Kind> {
    let x = mu.abs();
    let (span, face, projection) = profile(half);
    let cheek = (x - face).max(0.0);
    let reach = projection - cheek;
    if x > span || p.far > reach + 1.5 {
        return None;
    }
    let BayStorey { floor, bottom, sill, head, .. } = bay_storey(b, p, up, ends);
    let fy = up - bottom;
    let pal = VictorianPalette::from_building(b.wall, b.trim, b.seed);
    let depth = reach - p.far;
    let [base, top] = ends;
    let first = up - base;
    let crown = top - up;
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
    if size == 1 && b.has_rooms() {
        return Some(0);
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
    /// Worst-case (uphill) ground elevation relative to `b.base` across the current window bay's full horizontal
    /// span `[bay_left..bay_right]`, keeping sloped hillside window clearance constant per whole bay (#2580).
    pub(super) bay_ground: Option<i32>,
    /// The rows of an occupied building's bay here, first and end, over the
    /// base. None where the wall stays flat. See `clear_street`.
    pub(super) projection: Option<[i32; 2]>,
    /// Bit 0 = start corner (`along == 0`) meets a street edge; bit 1 = end corner (`along == long`) meets a street edge.
    pub(super) turret_corners: u8,
}

/// Samples the highest (uphill) street ground elevation relative to `b.base` across the full horizontal
/// span of the window bay containing `p.along` (`bay_window_layout` module rhythm), so hillside ground-clearance
/// checks never guillotine a window bay mid-pane (#2580).
pub(super) fn bay_max_ground(pack: &Pack, b: &Building, p: &Probe) -> Option<i32> {
    if b.special != 0 || p.looks & 2 == 0 || p.long < 8.0 || b.storey > 60 || pack.ground.is_empty() {
        return None;
    }
    let side = p.side as usize;
    if side < b.first || side >= b.first + b.count || b.first + b.count > pack.verts.len() {
        return None;
    }
    let module = b.module as f32;
    let (lo, hi) = if p.long < module {
        (0.0f32, p.long)
    } else {
        let count = (p.long / module).floor().max(1.0);
        let margin = (p.long - count * module) * 0.5;
        let within = p.along - margin;
        if within < 0.0 || within >= count * module {
            return None;
        }
        let bay = (within / module).floor();
        let bay_left = margin + bay * module;
        (bay_left.max(0.0), (bay_left + module).min(p.long))
    };
    let (a, c) = wall_edge(pack, b, p);
    let dx = (c[0] - a[0]) as f32 / p.long;
    let dz = (c[1] - a[1]) as f32 / p.long;
    let sample_g = |u: f32| {
        let x = a[0] + (dx * u).round() as i32;
        let z = a[1] + (dz * u).round() as i32;
        pack.ground(x, z) - b.base
    };
    let mid = (lo + hi) * 0.5;
    Some(sample_g(lo).max(sample_g(mid)).max(sample_g(hi)))
}

pub(super) fn house(pack: &Pack, b: &Building, p: &Probe) -> House {
    let mut house = House::default();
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

/// Stone steps, wood cheeks and a square newel with a limestone cap.
pub(super) fn stair(b: &Building, p: &Probe, dx: f32, y: i32, size: i32) -> Option<Kind> {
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
        if omit_ironwork(size) {
            return None;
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
            b.pane_side(side)
        } else {
            side - b.first as u32
        }
    }

    // Cope the whole wall once, including short returns. Only a level,
    // uninterrupted Victorian eave carries the projecting bracket rail.
    pub(super) fn coping(self, b: &Building, p: &Probe, down: i32, size: i32) -> Option<Kind> {
        let (reach, mat) = match self {
            Self::Victorian if p.looks & 2 != 0 => return cornice(b, p, down, size),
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

/// Deterministic building key invariant across neighbouring tile overlaps and reloads (#2647, Slice B6).
/// Uses world outline bounds, base height, vertex count, and building seed (never tile-local vertex offsets).
#[inline]
pub(super) fn building_key(b: &Building) -> u64 {
    let lo = crate::hash::hash3(b.low[0], b.low[1], b.base, b.seed ^ 0x424C_4447);
    let hi = crate::hash::hash3(b.high[0], b.high[1], b.count as i32, b.seed ^ 0x5741_4C4C);
    u64::from(lo) | (u64::from(hi) << 32)
}

#[inline]
const fn city_ordinal(category: u32, edge_rel: u32, sub: u32) -> u32 {
    (category << 28) | ((edge_rel & 0x0FFF) << 16) | (sub & 0xFFFF)
}

/// The street door of a building whose rooms are open, for what is drawn or hung on its walls. The facade was laid out
/// before the door was cut, so each piece asks here whether the wall it belongs to is still there (#2580). The answers
/// are read from the entrance's own cells. Distances run along the edge from its first vertex.
pub(super) struct Doorway<'a> {
    pack: &'a Pack,
    b: &'a Building,
    door: &'a Entrance,
    pub(super) edge: usize,
    from: [f64; 2],
    along: [f64; 2],
    out: [f64; 2],
    long: f32,
    /// The clear way between the casings, and from the floor to the lintel.
    way: [f32; 2],
    rows: [f32; 2],
}

impl<'a> Doorway<'a> {
    pub(super) fn of(pack: &'a Pack, b: &'a Building) -> Option<Self> {
        let rooms = b.rooms()?;
        let (side, column) = rooms.plan.entrance();
        let floor = rooms.plan.floor_y(0)?;
        let edge = b.first + side;
        let a = pack.verts[edge];
        // The door is always on the outer ring, which comes first.
        let c = pack.verts[if a[2] & 4 != 0 || side + 1 == b.count { b.first } else { edge + 1 }];
        let long = f64::from(c[0] - a[0]).hypot(f64::from(c[1] - a[1]));
        if long < 1.0 {
            return None;
        }
        let along = [f64::from(c[0] - a[0]) / long, f64::from(c[1] - a[1]) / long];
        let inner = [0, 1].map(|i| f64::from(column[i]) + 0.5 - f64::from(a[i]));
        let turn = if inner[0] * along[1] - inner[1] * along[0] > 0.0 { -1.0 } else { 1.0 };
        let mut this = Self {
            pack, b, door: &rooms.door, edge, along, out: [along[1] * turn, -along[0] * turn],
            from: [f64::from(a[0]), f64::from(a[1])], long: long as f32,
            way: [f32::MAX, f32::MIN], rows: [(floor + 1) as f32; 2],
        };
        let middle = (inner[0] * along[0] + inner[1] * along[1]) as f32;
        // Of all the cells in the wall itself only the clear way is air. Terrain may lie one row over the floor.
        let open = |u: f32, y: i32| {
            let (p, x, z) = this.column(u);
            (this.door.cell(&p, x, y, z, 1, floor) == Some(0)).then(|| {
                ((f64::from(x) + 0.5 - this.from[0]) * along[0] + (f64::from(z) + 0.5 - this.from[1]) * along[1]) as f32
            })
        };
        let mut way = this.way;
        for u in (-20..=20).filter_map(|n| open(middle + n as f32 * 0.5, floor + 2)) {
            way = [way[0].min(u - 0.5), way[1].max(u + 0.5)];
        }
        let head = (floor + 2..floor + 64).find(|&y| open(middle, y).is_none())?;
        this.way = way;
        this.rows[1] = head as f32;
        (way[0] < way[1]).then_some(this)
    }

    /// The column a cell behind the face of the wall, as the facade would sample it.
    fn column(&self, u: f32) -> (Probe, i32, i32) {
        let at = [0, 1].map(|i| self.from[i] + self.along[i] * f64::from(u));
        let [x, z] = [0, 1].map(|i| (at[i] - self.out[i]).floor() as i32);
        let p = Probe {
            inside: true, far: 1.0, along: u, round: u, long: self.long, looks: self.pack.verts[self.edge][2],
            side: self.edge as u32, on: at.map(|v| v as f32), ..Default::default()
        };
        (p, x, z)
    }

    /// Whether the entrance took any of the painted wall across `lane` at row `y`, or at the first row over the
    /// ground where `y` is buried. It takes whole openings from their foot up, so one low row answers for each.
    pub(super) fn took(&self, lane: [f32; 2], y: i32) -> bool {
        // `covers` allows for the height of the hood that hung there. The cells say where the wall is whole again.
        if !self.door.covers(self.edge as u32, lane, [y; 2]) {
            return false;
        }
        let steps = (lane[1] - lane[0]).ceil().max(1.0) as i32;
        (0..=steps).map(|n| lane[0] + (lane[1] - lane[0]) * n as f32 / steps as f32).any(|u| {
            if !(0.0..=self.long).contains(&u) {
                return false;
            }
            let (mut p, x, z) = self.column(u);
            fit(self.pack, self.b, &mut p);
            let ground = self.pack.ground(x, z);
            self.door.cell(&p, x, y.max(ground + 1), z, 1, ground).is_some()
        })
    }

    /// The first row from `y` up where the wall across `lane` is as it was.
    pub(super) fn above(&self, lane: [f32; 2], mut y: i32) -> i32 {
        while self.took(lane, y) {
            y += 1;
        }
        y
    }

    /// Whether something in front of the wall reaches into the clear way.
    pub(super) fn blocked(&self, lane: [f32; 2], rows: [f32; 2]) -> bool {
        lane[0] < self.way[1] && lane[1] > self.way[0] && rows[0] < self.rows[1] && rows[1] > self.rows[0]
    }

    /// The lowest row a fire escape's deck can take across `lane`. Its corbels reach two cells under it, and a drawn
    /// landing is rounded to at most a quarter of a cell past either side of the stack.
    fn lowest_landing(&self, lane: [f32; 2]) -> i32 {
        let over = lane[0] - 0.25 < self.way[1] && lane[1] + 0.25 > self.way[0];
        if over { self.rows[1] as i32 + 2 } else { i32::MIN / 2 }
    }

    /// The part of the edge a level course gives up: the clear way and two cells of casing.
    pub(super) fn gap(&self) -> [f32; 2] {
        [self.way[0] - 2.0, self.way[1] + 2.0]
    }

    /// Where a face at `at` lies along this wall and which way the edge runs across it, seen from the street.
    /// None on any other wall.
    pub(super) fn place(&self, at: [f64; 2], n: [f32; 2]) -> Option<(f32, f32)> {
        let v = [at[0] - self.from[0], at[1] - self.from[1]];
        let n = n.map(f64::from);
        let depth = v[0] * self.out[0] + v[1] * self.out[1];
        (n[0] * self.out[0] + n[1] * self.out[1] > 0.5 && (-4.0..15.0).contains(&depth)).then(|| {
            ((v[0] * self.along[0] + v[1] * self.along[1]) as f32, (n[1] * self.along[0] - n[0] * self.along[1]) as f32)
        })
    }
}

/// Synchronizes all city-wide SF frontage fittings (fire escapes, balconets, stoop railings,
/// and architectural brackets) from currently loaded fine Bay packs into `fittings::STORE`.
pub(crate) fn sync_fittings() {
    let emitted = STATE.with(|st| {
        let packs = st.packs.borrow();
        // Match the loader's unique pack key, finest first. Never reorder
        // the packs used by ground queries or use their residency as identity.
        let mut fine: Vec<_> = packs.iter().filter(|p| p.gstep <= 10 && !p.buildings.is_empty()).collect();
        fine.sort_unstable_by_key(|p| (p.gstep, p.gx0, p.gz0));
        // A neighbour can report a different eave. Prefer the survey that
        // supplies the wall half a cell behind the fixing line. Keep copies
        // from outside their tile as fallbacks when that survey is absent.
        let mut local = Vec::new();
        let mut fallback = Vec::new();
        let mut records = Vec::new();
        for pack in fine {
            emit_pack_fittings(pack, &mut records);
            for record in records.drain(..) {
                let [x, _, z] = record.1.wall().cell(0, 0, -1);
                if pack.holds(x, z) {
                    local.push(record);
                } else {
                    fallback.push(record);
                }
            }
        }
        local.extend(fallback);
        local
    });
    fittings::sync_city(emitted);
}

/// Emits deterministic city-wide SF ironwork and bracket `PlacedFitting` records for one fine Bay pack.
/// Every record uses exact `1/32`-cell world coordinates, `Proxy::SolverOnly`, stable
/// `fitting_id(building_key, ordinal)`, and a wall-backed `anchor` rectangle on solid masonry (#2647, Slice B6).
pub(super) fn emit_pack_fittings(pack: &Pack, out: &mut Vec<(CityPart, PlacedFitting)>) {
    for (bi, b) in pack.buildings.iter().enumerate() {
        if !b.stands()
            || b.special != 0
            || b.storey < 20
            || b.storey > 60
            || b.module < 10
            || b.count < 3
            || b.first.checked_add(b.count).is_none_or(|end| end > pack.verts.len() || end > pack.edge_len.len())
        {
            continue;
        }
        let bkey = building_key(b);
        let doorway = Doorway::of(pack, b);
        let end = b.first + b.count;
        let mut ring_start = b.first;
        while ring_start < end {
            let ring_end = (ring_start..end)
                .find(|&i| pack.verts[i][2] & 4 != 0)
                .map_or(end, |i| i + 1);
            for edge in ring_start..ring_end {
                let next = if edge + 1 < ring_end { edge + 1 } else { ring_start };
                let a = pack.verts[edge];
                let c = pack.verts[next];
                let long = pack.edge_len[edge];
                let detail = a[2] >> 24;
                if (a[2] & 2 == 0 && detail & 32 == 0) || !long.is_finite() || long < 7.0 {
                    continue;
                }
                let long_f64 = f64::from(long);
                let dx = f64::from(c[0] - a[0]) / long_f64;
                let dz = f64::from(c[1] - a[1]) / long_f64;
                let mx = f64::from(a[0]) + dx * (long_f64 * 0.5);
                let mz = f64::from(a[1]) + dz * (long_f64 * 0.5);
                let sign = {
                    let in_pos = pack.point_inside(b, (mx + dz).floor() as i32, (mz - dx).floor() as i32);
                    let in_neg = pack.point_inside(b, (mx - dz).floor() as i32, (mz + dx).floor() as i32);
                    if in_pos != in_neg {
                        if in_pos { -1.0 } else { 1.0 }
                    } else if pack.point_inside(b, (mx + dz * 3.0).floor() as i32, (mz - dx * 3.0).floor() as i32) {
                        -1.0
                    } else {
                        1.0
                    }
                };
                let (nx, nz) = (dz * sign, -dx * sign);
                let yaw16 = fittings::radians_to_yaw16(crate::math::fast_atan2(nx as f32, nz as f32));
                let pos_on_wall = |u: f64, y_world: f64| -> Option<[i32; 3]> {
                    fittings::cells_to_pos32([f64::from(a[0]) + dx * u, y_world, f64::from(a[1]) + dz * u])
                };
                let is_on_road = |u: f64, out_d: f64| -> bool {
                    let px = (f64::from(a[0]) + dx * u + nx * out_d).floor() as i32;
                    let pz = (f64::from(a[1]) + dz * u + nz * out_d).floor() as i32;
                    pack.surface(px, pz).0 & 7 == super::ROAD
                };
                let flat_eave = a[2] & 128 != 0;
                let eave = if flat_eave {
                    (a[2] >> 8) as i16 as i32
                } else {
                    let ix = (mx - nx * 4.0).floor() as i32;
                    let iz = (mz - nz * 4.0).floor() as i32;
                    pack.top(ix, iz).unwrap_or(b.eave_med)
                };
                let eave = b.facade_top(edge, eave);
                let top = eave - b.base;
                if top < 34 && detail & 8 == 0 {
                    continue;
                }
                let probe_at = |u: f32| -> Probe {
                    let mut p = Probe {
                        inside: false,
                        far: 1.0,
                        along: u,
                        round: u,
                        long,
                        looks: a[2],
                        side: edge as u32,
                        on: [(f64::from(a[0]) + dx * f64::from(u)) as f32, (f64::from(a[1]) + dz * f64::from(u)) as f32],
                        shop: None,
                        house: House::default(),
                        escape_min: 0,
                    };
                    fit(pack, b, &mut p);
                    p
                };
                let edge_rel = (edge - b.first) as u32;
                let part = |category, slot| CityPart {
                    low: b.low, high: b.high, base: b.base, seed: b.seed, count: b.count,
                    edge: edge_rel, category, slot,
                };
                let mid_p = probe_at(long * 0.5);
                let door = doorway.as_ref().filter(|d| d.edge == edge);

                // 1. Fire escapes (one independent fitting per storey so losing one storey leaves others standing).
                if detail & 32 != 0 && top > b.storey + 15 {
                    let (stacks, stack_n) = fire_escape_stacks(b, long);
                    let (out_cells, kinds) = (11i16, [kind(STEEL, grey(5)), kind(STEEL, grey(7)), kind(STEEL, grey(9))]);
                    for (stack_idx, &(centre, half)) in stacks[..stack_n].iter().flatten().enumerate() {
                        let stack_p = probe_at(centre);
                        let esc_min = if half >= 9.0 && !is_on_road(f64::from(centre), 5.0) {
                            escape_min(pack, b, &stack_p).max(b.storey - 2)
                        } else {
                            i32::MAX
                        };
                        let width_cells = (2.0 * half).round().clamp(18.0, 30.0) as i16;
                        if esc_min == i32::MAX {
                            continue;
                        }
                        let sx = f64::from(a[0]) + dx * f64::from(centre);
                        let sz = f64::from(a[1]) + dz * f64::from(centre);
                        let street_g = pack.ground(
                            (sx + nx * 5.0).floor() as i32,
                            (sz + nz * 5.0).floor() as i32,
                        );
                        let anchor_half = (half.floor() as i16 - 1).clamp(2, 14);
                        let rise_q = (b.storey.min(60) * 4) as i16;
                        let mass = (width_cells as u16 * 6).clamp(90, 240);
                        let shifted_esc = b.traits.floors >= 2 && b.traits.upper_base > 0;
                        let mut k = if shifted_esc { 0i32 } else { 1i32 };
                        loop {
                            let landing = if shifted_esc {
                                i32::from(b.traits.upper_base) + k * b.storey - if b.ground_floor == 1 { 0 } else { 2 }
                            } else {
                                k * b.storey - 2
                            };
                            if landing + 10 >= top - 5 {
                                break;
                            }
                            if landing >= esc_min && b.base + landing - street_g >= 23 {
                                if let Some(pos32) = pos_on_wall(f64::from(centre), f64::from(b.base + landing + 10)) {
                                    let has_lower = landing - b.storey >= esc_min
                                        && b.base + landing - b.storey - street_g >= 23;
                                    let sub = ((stack_idx as u32) << 8) | (k as u32 & 0xFF);
                                    out.push((part(0, [stack_idx as u32, k as u32]), PlacedFitting {
                                        id: fittings::fitting_id(bkey, city_ordinal(0, edge_rel, sub)),
                                        sort: Sort::FireEscape,
                                        form: u8::from(!has_lower),
                                        proxy: Proxy::SolverOnly,
                                        pos32,
                                        yaw16,
                                        mirrored: false,
                                        size: [width_cells * 4, rise_q, out_cells * 4],
                                        kinds,
                                        text: None,
                                        // Solid masonry floor spandrel behind the landing (`fy` in {storey-3..storey-1, 0..2}).
                                        anchor: [-anchor_half, -11, anchor_half, -5],
                                        mass,
                                        lit: false,
                                        fallen: false,
                                        seed: crate::hash::hash3(b.low[0], b.low[1], k ^ ((stack_idx as i32) << 16), b.seed ^ 0x4645_5343),
                                    }));
                                }
                            }
                            k += 1;
                        }
                    }
                }

                // 2. Stoop / porch railings (`frontage::stair` iron handrails flanking projecting residential steps)
                // and stoop hood corbel brackets (`bay/query.rs` portal hood supports).
                if b.home && !b.traits.has_central_portal() && detail & 8 != 0 && long >= 25.0 {
                    if let Some(mid_spec) = super::stoop_spec(b, &mid_p, top) {
                        let entry_p = probe_at(mid_spec.center);
                        let g = pack.ground(entry_p.on[0].floor() as i32, entry_p.on[1].floor() as i32);
                        let entry_y = entry_p.house.steps.or(entry_p.house.threshold).map_or(g, |gr| b.base + gr);
                        if let Some(spec) = super::stoop_spec(b, &entry_p, eave - entry_y) {
                            // The rails and the hood go with the stoop they belong to.
                            let lane = [spec.center - spec.half_w, spec.center + spec.half_w];
                            if !is_on_road(f64::from(spec.center), 3.0) && !door.is_some_and(|d| d.took(lane, entry_y + 1)) {
                                // Left & right projecting stoop iron railings.
                                if b.ground_floor == 0
                                    && detail & 12 == 8
                                    && long >= 52.0
                                    && let Some(grade) = entry_p.house.steps
                                    && !matches!(entry_p.house.family, Family::Legacy | Family::Quiet)
                                    && !is_on_road(f64::from(spec.center), 5.0)
                                {
                                    for (side_i, dir) in [(-1.0f64, 0u32), (1.0f64, 1u32)] {
                                        let u = f64::from(spec.center) + side_i * 8.0;
                                        if u < 1.5 || u > long_f64 - 1.5 {
                                            continue;
                                        }
                                        if let Some(pos32) = pos_on_wall(u, f64::from(b.base + grade + 17)) {
                                            out.push((part(1, [dir, 0]), PlacedFitting {
                                                id: fittings::fitting_id(bkey, city_ordinal(1, edge_rel, dir)),
                                                sort: Sort::Railing,
                                                form: 0,
                                                proxy: Proxy::SolverOnly,
                                                pos32,
                                                yaw16,
                                                mirrored: dir == 1,
                                                size: [8, 40, 40],
                                                kinds: [0, 0, kind(STEEL, grey(10))],
                                                text: None,
                                                anchor: [-1, -10, 1, 0],
                                                mass: 25,
                                                lit: false,
                                                fallen: false,
                                                seed: crate::hash::hash3(b.low[0], b.low[1], dir as i32, b.seed ^ 0x5354_5052),
                                            }));
                                        }
                                    }
                                }
                                // Left & right entry portal hood corbel brackets.
                                if entry_y + spec.portal_h <= eave - 2 {
                                    for (side_i, dir) in [(-1.0f64, 0u32), (1.0f64, 1u32)] {
                                        let u = f64::from(spec.center) + side_i * f64::from(spec.half_w + 0.8);
                                        if u < 1.5 || u > long_f64 - 1.5 {
                                            continue;
                                        }
                                        if let Some(pos32) = pos_on_wall(u, f64::from(entry_y + spec.portal_h)) {
                                            out.push((part(4, [dir, 0]), PlacedFitting {
                                                id: fittings::fitting_id(bkey, city_ordinal(4, edge_rel, dir)),
                                                sort: Sort::Bracket,
                                                form: 1,
                                                proxy: Proxy::SolverOnly,
                                                pos32,
                                                yaw16,
                                                mirrored: dir == 1,
                                                size: [8, 12, 16],
                                                kinds: [b.trim, 0, b.trim],
                                                text: None,
                                                anchor: [-1, -4, 1, 0],
                                                mass: 12,
                                                lit: false,
                                                fallen: false,
                                                seed: crate::hash::hash3(b.low[0], b.low[1], dir as i32, b.seed ^ 0x5354_5042),
                                            }));
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                // 3. Upper-storey residential window balconets on flat non-bayed street fronts.
                if b.home
                    && b.glass.is_none()
                    && a[2] & 3 == 3
                    && long >= 20.0
                    && top >= b.storey + 20
                    && (b.seed % 3 == 0 || matches!(mid_p.house.family, Family::Edwardian | Family::Stucco))
                    && !is_on_road(long_f64 * 0.5, 2.0)
                {
                    let module = b.module as f32;
                    let (bay_count, bay_start) = if long < module {
                        (1i32, 0.0f32)
                    } else {
                        let count = (long / module).floor() as i32;
                        (count, (long - count as f32 * module) * 0.5)
                    };
                    let (esc_stacks, esc_n) = fire_escape_stacks(b, long);
                    for bi in 0..bay_count {
                        let u = if long < module {
                            long * 0.5
                        } else {
                            bay_start + (bi as f32 + 0.5) * module
                        };
                        if u < 4.0 || u > long - 4.0 {
                            continue;
                        }
                        if detail & 32 != 0
                            && esc_stacks[..esc_n].iter().flatten().any(|&(c, h)| (u - c).abs() <= h + 4.0)
                        {
                            continue;
                        }
                        let mut p = probe_at(u);
                        if b.has_rooms() {
                            // No balconet anywhere a bay could stand.
                            p.house.projection = Some([bay_foot(b, &p), top]);
                        }
                        let g = pack.ground(p.on[0].floor() as i32, p.on[1].floor() as i32);
                        for floor in 1..=(top / b.storey) {
                            let up_mid = floor * b.storey + b.storey / 2;
                            if up_mid >= top - 4 {
                                break;
                            }
                            let street_y = b.base + up_mid - g;
                            if street_y < 26 {
                                continue;
                            }
                            if super::projected_module(b, &p, up_mid, top, street_y).is_some() {
                                continue;
                            }
                            let Some(wb) = super::bay_window_layout(b, &p, up_mid, top, street_y) else {
                                continue;
                            };
                            if !wb.has_opening || wb.door != 0 || wb.eff_foot < 4 || wb.eff_head - wb.eff_foot < 12 || wb.half < 3.0 {
                                continue;
                            }
                            let y_sill = b.base + floor * b.storey + wb.eff_foot;
                            if y_sill - 4 < g + 2 || y_sill + 8 > eave - 4 {
                                continue;
                            }
                            let w_cells = ((2.0 * wb.half + 2.0).round() as i16).clamp(8, 28);
                            let side = f32::from(w_cells) * 0.5;
                            if door.is_some_and(|d| {
                                d.took([u - wb.half, u + wb.half], y_sill)
                                    || d.blocked([u - side, u + side], [y_sill as f32, (y_sill + 8) as f32])
                            }) {
                                continue;
                            }
                            let margin = u.min(long - u).floor() as i16;
                            let ah = (wb.half.floor() as i16).min(margin - 1).clamp(2, 12);
                            if let Some(pos32) = pos_on_wall(f64::from(u), f64::from(y_sill + 8)) {
                                let sub = (((floor as u32) & 0xFF) << 8) | ((bi as u32) & 0xFF);
                                out.push((part(2, [floor as u32, bi as u32]), PlacedFitting {
                                    id: fittings::fitting_id(bkey, city_ordinal(2, edge_rel, sub)),
                                    sort: Sort::Railing,
                                    form: (b.seed % 3) as u8,
                                    proxy: Proxy::SolverOnly,
                                    pos32,
                                    yaw16,
                                    mirrored: false,
                                    size: [w_cells * 4, 32, 12],
                                    kinds: [0, 0, kind(STEEL, grey(10))],
                                    text: None,
                                    // Solid masonry spandrel apron directly beneath the window sill (`fy < eff_foot`).
                                    anchor: [-ah, -12, ah, -8],
                                    mass: 20,
                                    lit: false,
                                    fallen: false,
                                    seed: crate::hash::hash3(b.low[0], floor, bi, b.seed ^ 0x4241_4C43),
                                }));
                            }
                        }
                    }
                }

                // 4. Cornice brackets matching `frontage::cornice` rhythm on bracketed flat eaves.
                let eave_level = flat_eave && (eave - b.eave_med).abs() <= 2;
                let min_len = if b.has_surveyed_bays && eave_level { 7.0 } else { 18.0 };
                let uses_frontage_cornice = flat_eave
                    && long >= min_len
                    && !pack.stepped_eave(b, mid_p.on, [-nx as f32, -nz as f32], eave)
                    && match b.traits.roof_edge {
                        RoofEdge::Flat | RoofEdge::Parapet | RoofEdge::Gable | RoofEdge::Mansard => false,
                        RoofEdge::Cornice => a[2] & 2 != 0 && top >= 44,
                        RoofEdge::Inherit => match mid_p.house.family {
                            Family::Victorian => a[2] & 2 != 0 && top >= 44,
                            Family::Legacy => top >= 50 && (b.home || mid_p.shop.is_some()),
                            _ => false,
                        },
                    };
                if uses_frontage_cornice {
                    let rhythm = (long / 10.0).round().max(1.0) as i32;
                    for k in 0..=rhythm {
                        if long < 4.0 && k > 0 {
                            break;
                        }
                        let raw_u = f64::from(k) * long_f64 / f64::from(rhythm);
                        let u = raw_u.clamp(1.5, (long_f64 - 1.5).max(1.5));
                        // Only an eave right over the lintel is low enough to meet the door.
                        let rows = [(eave - 5) as f32, (eave - 1) as f32];
                        if door.is_some_and(|d| d.blocked([u as f32 - 1.0, u as f32 + 1.0], rows)) {
                            continue;
                        }
                        let wx = (f64::from(a[0]) + dx * u - nx * 0.5).floor() as i32;
                        let wz = (f64::from(a[1]) + dz * u - nz * 0.5).floor() as i32;
                        let wall_roof = pack
                            .eval_fitted_roof(bi, wx, wz, 0.5, 1)
                            .map_or(eave, |ev| ev.roof);
                        let parapet_up = (wall_roof - eave).clamp(0, 8) as i16;
                        if let Some(pos32) = pos_on_wall(u, f64::from(eave - 1)) {
                            out.push((part(3, [k as u32, 0]), PlacedFitting {
                                id: fittings::fitting_id(bkey, city_ordinal(3, edge_rel, k as u32)),
                                sort: Sort::Bracket,
                                form: 0,
                                proxy: Proxy::SolverOnly,
                                pos32,
                                yaw16,
                                mirrored: false,
                                size: [8, 16, 24],
                                kinds: [b.trim, 0, b.trim],
                                text: None,
                                // Top 4 solid cornice/parapet rows (`[wall_roof - 3, wall_roof + 1)`).
                                anchor: [-1, -2 + parapet_up, 1, 2 + parapet_up],
                                mass: 15,
                                lit: false,
                                fallen: false,
                                seed: crate::hash::hash3(b.low[0], b.low[1], k, b.seed ^ 0x4342_524B),
                            }));
                        }
                    }
                }
            }
            ring_start = ring_end;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bay::{PAVEMENT, ROAD, YARD};
    use crate::bodies::{Bodies, FELLED, STEP};
    use crate::fittings::{FITTING_STRIDE, FittingWire, POS_SCALE};
    use crate::scratch::Run;
    use std::collections::HashSet;

    /// Builds a realistic fine `BAY1` pack at SF-scale world coordinates with one residential building
    /// (`[bx0..bx0+bw] × [bz0..bz0+bd]`), flat pavement in front (`z < bz0`), and an optional `SFF1`
    /// period segment so Style C Edwardian/Victorian/Legacy ironwork rules all exercise live pack data.
    fn sf_test_pack(
        ox: i32,
        oz: i32,
        bw: i32,
        eave: i32,
        detail: u8,
        seed: u32,
        year_land: Option<(i32, i32)>,
    ) -> Vec<u8> {
        pack_with_front([ox, oz], ox + 200, bw, eave, detail, seed, year_land)
    }

    fn pack_with_front(
        [ox, oz]: [i32; 2],
        x0: i32,
        bw: i32,
        eave: i32,
        detail: u8,
        seed: u32,
        year_land: Option<(i32, i32)>,
    ) -> Vec<u8> {
        let (gw, tw) = (65i32, 128i32);
        let mut b: Vec<u8> = Vec::new();
        for v in [0x3159_4142i32, 0, 0, 640, 10, gw, ox, oz, 5, tw, ox, oz, 1, 4, 0, 0] {
            b.extend(v.to_le_bytes());
        }
        // Flat ground at y = 140.
        for _ in 0..(gw * gw) {
            b.extend(140i16.to_le_bytes());
        }
        let z0 = oz + 200;
        let (x1, z1) = (x0 + bw, z0 + 160);
        let (tx_lo, tx_hi) = ((x0 - ox) / 5, (x1 - ox) / 5);
        let (tz_lo, tz_hi) = ((z0 - oz) / 5, (z1 - oz) / 5);
        for j in 0..tw {
            for i in 0..tw {
                let top = if (tx_lo..tx_hi).contains(&i) && (tz_lo..tz_hi).contains(&j) {
                    eave as i16
                } else {
                    super::super::NONE
                };
                b.extend(top.to_le_bytes());
            }
        }
        // Pavement in front of the building (z < z0, far from road at j < 14) so stoop clearance passes.
        for j in 0..tw {
            let cls = if j < 14 { ROAD } else if j < 44 { PAVEMENT } else { YARD };
            b.extend(std::iter::repeat_n(cls, tw as usize));
        }
        b.extend(std::iter::repeat_n(3u8, (tw * tw) as usize));
        // Building record: storey=32, module=36, home=1, special=0, ground_floor=0, seed.
        let style = 32u32 | (36 << 8) | (1 << 16) | ((seed & 0xFF) << 24);
        for v in [0i32, 4, kind(PLASTER, WHITE) as i32, kind(PLASTER, grey(3)) as i32, style as i32, 140] {
            b.extend(v.to_le_bytes());
        }
        // Street-facing north edge `(x0, z0) -> (x1, z0)` with flat surveyed eave + requested `detail` bits.
        let front_flags = 3u32 | 128 | ((eave as u32 & 0xFFFF) << 8) | (u32::from(detail) << 24);
        let verts = [
            [x0, z0, front_flags as i32],
            [x1, z0, 1],
            [x1, z1, 1],
            [x0, z1, 1 | 4],
        ];
        for v in verts {
            for n in v {
                b.extend(n.to_le_bytes());
            }
        }
        if let Some((year, land)) = year_land {
            b.extend(b"SFF1");
            b.extend(1u32.to_le_bytes());
            let row = [0i32, 42, 0, bw, -1, 140, 0, 0, year, land, eave - 140, 1];
            for w in row {
                b.extend(w.to_le_bytes());
            }
        }
        b
    }

    fn load_pack(raw: Vec<u8>) {
        STATE.with(|st| super::super::state_with_mut(&st.room, |r| *r = raw));
        assert_eq!(crate::bay::load(), 1);
    }

    fn query_all(x: i32, z: i32, size: i32) -> Vec<PlacedFitting> {
        let n = fittings::tell(x, z, size);
        // SAFETY: `tell` just packed `n` wire records and `text_len` bytes; no other query ran.
        let words = unsafe { std::slice::from_raw_parts(fittings::told(), n * FITTING_STRIDE) };
        let text = unsafe { std::slice::from_raw_parts(fittings::text_ptr(), fittings::text_len()) };
        words
            .as_chunks::<FITTING_STRIDE>()
            .0
            .iter()
            .map(|w| {
                let wire = FittingWire::from_words(w);
                PlacedFitting::unpack_wire(&wire, text).expect("valid wire record")
            })
            .collect()
    }

    fn stream(raw: Vec<u8>, count: i32) {
        STATE.with(|st| *st.room.borrow_mut() = raw);
        assert_eq!(crate::bay::load(), count);
    }

    fn install(site: Option<crate::houses::Site>) {
        let mut rules = crate::place_rules::PlaceRules::default().encode_wrl1();
        if let Some(s) = site {
            rules.extend(crate::houses::record::encode_extras(&[s.extras]));
            rules.extend(crate::houses::record::encode(&[s]));
        }
        STATE.with(|st| *st.room.borrow_mut() = rules);
        assert_eq!(crate::bay::load_rules(), 0);
    }

    #[test]
    fn seam_brackets_keep_the_support_of_the_tile_behind_them() {
        // A single north wall crosses x = 640. Each tile surveyed a different eave.
        let tiles = [0, 640].map(|x| {
            let eave = if x == 0 { 290 } else { 280 };
            pack_with_front([x, 0], 545, 180, eave, 8, 3, Some((1890, 1)))
        });
        let brackets = || query_all(0, 0, 1280).into_iter()
            .filter(|f| f.sort == Sort::Bracket && f.form == 0)
            .collect::<Vec<_>>();
        let mut expected = None;
        for order in [[0, 1], [1, 0]] {
            crate::bay::reset();
            fittings::clear();
            stream(tiles[order[0]].clone(), 1);
            stream(tiles[order[1]].clone(), 2);
            let both = brackets();
            assert_eq!(expected.get_or_insert_with(|| both.clone()), &both);
            let mut bodies = Bodies::new();
            for side in [0, 1] {
                let local: Vec<_> = both.iter().filter(|f| f.pos32[0] / POS_SCALE / 640 == side).collect();
                assert!(!local.is_empty());
                for f in &local {
                    assert!(!f.unsupported(&mut bodies.ground), "unsupported seam bracket {f:?}");
                    assert_eq!(f.pos32[1] / POS_SCALE, if side == 0 { 289 } else { 279 });
                }
                assert_eq!(crate::bay::drop((1 - side) * 640, 0, 10), 1);
                let retained = brackets();
                assert!(local.iter().all(|f| retained.contains(f)));
                stream(tiles[1 - side as usize].clone(), 2);
            }
        }
    }

    #[test]
    fn overlapping_copies_choose_one_record_and_follow_the_slot() {
        // Same survey row in overlapping packs. Only the roof height varies.
        let tile = |x: i32, eave| {
            let mut raw = sf_test_pack(0, 0, 180, eave, 8, 3, Some((1890, 1)));
            raw[24..28].copy_from_slice(&x.to_le_bytes());
            raw
        };
        let mut expected = None;
        for order in [[0, 1, 2], [2, 1, 0]] {
            crate::bay::reset();
            fittings::clear();
            let tiles = [tile(0, 280), tile(10, 282), tile(20, 282)];
            for (i, n) in order.into_iter().enumerate() {
                stream(tiles[n].clone(), i as i32 + 1);
            }
            let all = query_all(0, 0, 640);
            let bracket = all.iter().find(|f| f.sort == Sort::Bracket && f.form == 0).unwrap();
            assert_eq!(expected.get_or_insert_with(|| all.clone()), &all);
            let rev = fittings::revision();
            sync_fittings();
            assert_eq!(fittings::revision(), rev);
            assert!(fittings::mark_fallen(bracket.id));
            let current = || query_all(0, 0, 640).into_iter().find(|f| f.id == bracket.id).unwrap();
            assert_eq!(crate::bay::drop(0, 0, 10), 2);
            assert_ne!(current().pos32, bracket.pos32);
            assert!(current().fallen);
            assert_eq!(crate::bay::drop(10, 0, 10), 1);
            assert!(current().fallen);
            assert_eq!(crate::bay::drop(20, 0, 10), 0);
            assert!(query_all(0, 0, 640).is_empty());
            stream(tiles[0].clone(), 1);
            assert!(current().fallen);
            crate::bay::clear();
            stream(tiles[0].clone(), 1);
            assert_eq!(current(), *bracket);
        }
    }

    #[test]
    fn unrelated_survey_slots_do_not_inherit_each_others_falls() {
        // Invented adjacent rectangles whose fire escapes share narrow handles.
        let tiles = [sf_test_pack(0, 0, 261, 290, 32, 90, None), sf_test_pack(640, 0, 226, 290, 32, 119, None)];
        let [left, right] = tiles.each_ref().map(|tile| {
            crate::bay::reset();
            load_pack(tile.clone());
            query_all(0, 0, 1600)
        });
        let a = left.iter().find(|f| f.sort == Sort::FireEscape && right.iter().any(|g| f.id == g.id)).unwrap();
        let b = right.iter().find(|f| f.id == a.id).unwrap();
        assert_ne!(a.pos32, b.pos32);
        let current = || query_all(0, 0, 1600).into_iter().find(|f| f.id == a.id).unwrap();
        for order in [[1, 0], [0, 1]] {
            crate::bay::reset();
            fittings::clear();
            stream(tiles[order[0]].clone(), 1);
            stream(tiles[order[1]].clone(), 2);
            assert_eq!(current(), *a);
            assert!(fittings::mark_fallen(a.id));
            let mut site = crate::houses::Site::level([2000, 2000], 0, 140);
            site.key = crate::houses::record::key([200, 200], [461, 360]);
            install(Some(site));
            assert_eq!(current(), *b);
            install(None);
            assert_eq!(current().pos32, a.pos32);
            assert!(current().fallen);
            assert_eq!(crate::bay::drop(0, 0, 10), 1);
            assert_eq!(current(), *b);
            assert!(fittings::mark_fallen(b.id));
            stream(tiles[0].clone(), 2);
            assert!(current().fallen);
            assert_eq!(crate::bay::drop(0, 0, 10), 1);
            assert!(current().fallen);
        }
    }

    #[test]
    fn shop_keeps_its_handle_and_reveals_the_resident_city_on_removal() {
        use crate::houses::{GroundPattern, HouseStyle, Site, record};
        let mut shop = Site::level([10770, 2770], 0, 140);
        shop.key = record::key([1077, 277], [1277, 487]);
        shop.style = HouseStyle::BrickCommercial as u8;
        shop.width = 800;
        shop.depth = 840;
        shop.extras.ground_pattern = GroundPattern::ShopStair as u8;
        let sign = crate::houses::make(&shop).hung(&shop).next().unwrap();
        let tile = sf_test_pack(0, 0, 149, 290, 32, 167, None);
        let current = || query_all(0, 0, 1600).into_iter().find(|f| f.id == sign.id).unwrap();
        for shop_first in [false, true] {
            crate::bay::reset();
            fittings::clear();
            if shop_first {
                install(Some(shop.clone()));
                assert_eq!(current().pos32, sign.pos32);
                assert!(fittings::mark_fallen(sign.id));
            }
            load_pack(tile.clone());
            if !shop_first {
                assert_eq!(current().sort, Sort::FireEscape);
                assert!(fittings::mark_fallen(sign.id));
                install(Some(shop.clone()));
            }
            sync_fittings();
            assert_eq!(current().pos32, sign.pos32);
            assert_eq!(current().fallen, shop_first);
            assert_eq!(crate::bay::drop(0, 0, 10), 0);
            assert_eq!(current().fallen, shop_first);
            load_pack(tile.clone());
            let rev = fittings::revision();
            install(None);
            assert_ne!(fittings::revision(), rev);
            assert_eq!(current().sort, Sort::FireEscape);
            assert_eq!(current().fallen, !shop_first);
        }
    }

    #[test]
    fn citywide_ironwork_emits_deterministic_ids_and_solid_wall_anchors() {
        crate::bay::reset();
        fittings::clear();

        // Real SF-scale coordinates (~552_000, ~665_000) to verify zero f32 precision loss.
        let (ox, oz) = (552_000, 665_000);
        // 1. Edwardian building (year 1912, land=1): fire escapes + stoop railings + stoop brackets + balconets.
        let raw_edwardian = sf_test_pack(ox, oz, 180, 280, 2 | 8 | 32, 3, Some((1912, 1)));
        load_pack(raw_edwardian.clone());
        let edwardian = query_all(ox, oz, 640);
        assert!(!edwardian.is_empty(), "expected citywide Edwardian ironwork fittings");
        assert!(
            edwardian.iter().filter(|f| f.sort == Sort::FireEscape).count() >= 2,
            "expected multi-storey fire escape records"
        );
        assert!(
            edwardian.iter().any(|f| f.sort == Sort::Railing && f.size == [8, 40, 40]),
            "expected projecting stoop iron railings"
        );
        assert!(
            edwardian.iter().any(|f| f.sort == Sort::Railing && f.size[2] == 12),
            "expected upper-storey residential window balconets"
        );
        assert!(
            edwardian.iter().any(|f| f.sort == Sort::Bracket && f.form == 1),
            "expected stoop hood corbel brackets"
        );

        let mut bodies = Bodies::new();
        let mut seen_ids = HashSet::new();
        for f in &edwardian {
            assert_ne!(f.id, 0, "fitting id must be non-zero");
            assert!(seen_ids.insert(f.id), "duplicate fitting id {}", f.id);
            assert_eq!(f.proxy, Proxy::SolverOnly, "citywide ironwork must use Proxy::SolverOnly");
            assert!(
                !f.unsupported(&mut bodies.ground),
                "emitted {:?} (form={}) at {:?} lacks solid wall behind anchor {:?}",
                f.sort, f.form, f.pos32, f.anchor
            );
            // Verify 1/32-cell coordinates land cleanly on the building's north wall (z = oz + 200).
            assert_eq!(f.pos32[2], (oz + 200) * POS_SCALE);
        }

        // Reload stability: clearing and reloading yields bit-identical IDs and records.
        crate::bay::clear();
        assert_eq!(query_all(ox, oz, 640).len(), 0);
        load_pack(raw_edwardian);
        let reloaded = query_all(ox, oz, 640);
        assert_eq!(reloaded, edwardian, "reloading pack must emit identical deterministic fittings");

        // External non-city fittings survive pack drops while citywide fittings clean up.
        let external = PlacedFitting {
            id: fittings::fitting_id(0xABCD_1234, 99),
            sort: Sort::Awning,
            form: 1,
            proxy: Proxy::Enclosed,
            pos32: [(ox + 10) * POS_SCALE, 200 * POS_SCALE, (oz + 10) * POS_SCALE],
            yaw16: 0,
            mirrored: false,
            size: [48, 12, 16],
            kinds: [kind(PLASTER, WHITE), 0, 0],
            text: None,
            anchor: [-6, -4, 6, 0],
            mass: 10,
            lit: false,
            fallen: false,
            seed: 7,
        };
        fittings::register(external.clone());
        assert_eq!(crate::bay::drop(ox, oz, 10), 0);
        assert_eq!(query_all(ox, oz, 640), vec![external]);

        // 2. Victorian building (year 1895, land=1): bracketed cornice + fire escapes.
        fittings::clear();
        let raw_victorian = sf_test_pack(ox, oz, 120, 280, 2 | 32, 6, Some((1895, 1)));
        load_pack(raw_victorian);
        let victorian = query_all(ox, oz, 640);
        let brackets: Vec<_> = victorian.iter().filter(|f| f.sort == Sort::Bracket && f.form == 0).collect();
        assert!(brackets.len() >= 6, "expected cornice bracket rhythm, got {}", brackets.len());
        let mut bodies_v = Bodies::new();
        for f in &victorian {
            assert_eq!(f.proxy, Proxy::SolverOnly);
            assert!(
                !f.unsupported(&mut bodies_v.ground),
                "Victorian {:?} (form={}) at {:?} lacks solid wall behind anchor {:?}",
                f.sort, f.form, f.pos32, f.anchor
            );
        }

        crate::bay::reset();
        fittings::clear();
    }

    #[test]
    fn fittings_drawn_gates_drawn_ironwork_while_preserving_solver_cells() {
        crate::bay::reset();
        fittings::clear();
        assert!(!fittings::is_drawn(), "fittings_drawn must default to false");

        // Victorian building with fire escape + bracketed cornice, plus an Edwardian stoop railing pack.
        let (ox, oz) = (0, 0);
        let raw_vic = sf_test_pack(ox, oz, 120, 260, 2 | 32, 6, Some((1895, 1)));
        load_pack(raw_vic);

        // Baseline snapshot with `fittings_drawn(false)` across fire escape (z=189..200, y=198..245)
        // and cornice bracket zone (z=194..200, y=254..262).
        let sample_box = |x0: i32, x1: i32, y0: i32, y1: i32, z0: i32, z1: i32| -> Vec<Kind> {
            let mut out = Vec::new();
            for y in y0..y1 {
                for z in z0..z1 {
                    for x in x0..x1 {
                        out.push(crate::bay::kind_single(x, y, z));
                    }
                }
            }
            out
        };
        let baseline_escape = sample_box(244, 276, 200, 224, 188, 200);
        let baseline_cornice = sample_box(204, 316, 255, 262, 192, 200);
        assert!(
            baseline_escape.iter().any(|&k| material(k) == STEEL),
            "baseline must contain voxel fire escape steel"
        );
        // Projecting cornice bracket cells at down=2 (y=258) far=4.5 (z=195).
        let bracket_cells_off = (204..316)
            .filter(|&x| crate::bay::kind_single(x, 258, 195) != 0)
            .count();
        assert!(bracket_cells_off > 10, "baseline must contain voxel cornice brackets");

        // Enable `fittings_drawn(true)` (drawn core with mesh rendering): ironwork within reach is omitted.
        fittings::set_drawn(true);
        let drawn_escape = sample_box(244, 276, 200, 224, 188, 200);
        assert!(
            drawn_escape.iter().all(|&k| material(k) != STEEL),
            "drawn core must omit fire escape voxel steel within reach"
        );
        let bracket_cells_on = (204..316)
            .filter(|&x| crate::bay::kind_single(x, 258, 195) != 0)
            .count();
        assert_eq!(bracket_cells_on, 0, "drawn core must omit projecting cornice bracket voxels");
        // Cornice crown cap at down=0 (y=260, z=195) and flat frieze at down=2 (y=258, z=199) stay intact!
        assert_ne!(crate::bay::kind_single(260, 260, 195), 0, "cornice crown masonry must remain");
        assert_ne!(crate::bay::kind_single(260, 258, 199), 0, "cornice frieze backing must remain");

        // Coarse LOD (`size = 8`, beyond mesh reach) still preserves distant silhouette when `fittings_drawn(true)`.
        assert!(!omit_ironwork(8), "coarse LODs past mesh reach must not omit ironwork");
        assert!(omit_ironwork(1) && omit_ironwork(2) && omit_ironwork(4));

        // Disable `fittings_drawn(false)` (solver core / default): 100% bit-identical to baseline!
        fittings::set_drawn(false);
        assert_eq!(sample_box(244, 276, 200, 224, 188, 200), baseline_escape);
        assert_eq!(sample_box(204, 316, 255, 262, 192, 200), baseline_cornice);

        // Also verify Edwardian stoop railings & hood brackets suppress cleanly while concrete steps remain.
        let raw_edw = sf_test_pack(ox, oz, 120, 260, 2 | 8, 3, Some((1912, 1)));
        load_pack(raw_edw);
        // Entry center for width 120 without garage: `(120 * 0.28).clamp(11, 20) = 20` -> world x = 220.
        let baseline_stoop = sample_box(208, 232, 140, 175, 189, 200);
        let stoop_steel_off = baseline_stoop.iter().filter(|&&k| material(k) == STEEL).count();
        let stoop_steps_off = baseline_stoop.iter().filter(|&&k| material(k) == CONCRETE).count();
        assert!(stoop_steel_off > 0, "baseline Edwardian stoop must have iron handrails");
        assert!(stoop_steps_off > 0, "baseline Edwardian stoop must have concrete steps");

        fittings::set_drawn(true);
        let drawn_stoop = sample_box(208, 232, 140, 175, 189, 200);
        assert_eq!(
            drawn_stoop.iter().filter(|&&k| material(k) == STEEL).count(),
            0,
            "drawn core must omit stoop iron handrails"
        );
        assert_eq!(
            drawn_stoop.iter().filter(|&&k| material(k) == CONCRETE).count(),
            stoop_steps_off,
            "concrete stoop steps must stay intact when iron railings are omitted"
        );

        fittings::set_drawn(false);
        assert_eq!(sample_box(208, 232, 140, 175, 189, 200), baseline_stoop);

        crate::bay::reset();
        fittings::clear();
    }

    #[test]
    fn losing_one_fire_escape_storey_wall_anchor_drops_only_that_storey() {
        crate::bay::reset();
        fittings::clear();

        // 4-storey SF residential building with a multi-storey fire escape on its north wall (z = 200).
        let raw = sf_test_pack(0, 0, 100, 290, 32, 7, None);
        load_pack(raw);

        let mut escapes: Vec<PlacedFitting> = query_all(0, 0, 640)
            .into_iter()
            .filter(|f| f.sort == Sort::FireEscape)
            .collect();
        escapes.sort_by_key(|f| f.pos32[1]);
        assert!(
            escapes.len() >= 2,
            "expected at least 2 independent fire-escape storeys, got {}",
            escapes.len()
        );
        let lower = escapes[0].clone();
        let upper = escapes[1].clone();
        assert_ne!(lower.id, upper.id);
        assert_eq!(upper.pos32[1] - lower.pos32[1], 32 * POS_SCALE);

        let mut bodies = Bodies::new();
        assert!(!lower.unsupported(&mut bodies.ground), "lower storey must be supported at spawn");
        assert!(!upper.unsupported(&mut bodies.ground), "upper storey must be supported at spawn");

        // Carve the entire solid wall rectangle behind `lower`'s anchor ONLY (leaving `upper` untouched).
        let [a0, y0, a1, y1] = lower.anchor.map(i32::from);
        let wall = lower.wall();
        let mut cuts = Vec::new();
        for a in a0..a1 {
            let [x, y, z] = wall.cell(2 * a + 1, y0, -1);
            for dy in 0..(y1 - y0) {
                cuts.push(Run { x0: x, x1: x + 1, y: y + dy, z, kind: 0 });
            }
        }
        bodies.change(cuts);
        assert!(lower.unsupported(&mut bodies.ground), "lower storey anchor must now fail");
        assert!(!upper.unsupported(&mut bodies.ground), "upper storey anchor must remain intact");

        bodies.advance(STEP);

        // Verify ONLY `lower` detached while `upper` stayed standing!
        let after: Vec<PlacedFitting> = query_all(0, 0, 640)
            .into_iter()
            .filter(|f| f.sort == Sort::FireEscape)
            .collect();
        let lower_after = after.iter().find(|f| f.id == lower.id).expect("lower record present");
        let upper_after = after.iter().find(|f| f.id == upper.id).expect("upper record present");
        assert!(lower_after.fallen, "lower fire-escape storey must be marked fallen");
        assert!(!upper_after.fallen, "upper fire-escape storey must stay standing");

        // Verify FELLED stream recorded ONLY `lower.id` and spawned 1 falling rigid body.
        let mut felled_ids = Vec::new();
        let mut idx = 0;
        while idx < bodies.out.len() {
            let tag = bodies.out[idx];
            let len = bodies.out[idx + 1] as usize;
            if tag == FELLED && len >= 2 {
                felled_ids.push(bodies.out[idx + 3]);
            }
            idx += 2 + len;
        }
        assert_eq!(felled_ids, vec![lower.id], "only the unsupported storey may detach");
        assert_eq!(bodies.list.len(), 1, "exactly one falling fire-escape body must spawn");

        // Upper storey's solver collision steel cells remain solid in the solver world!
        let upper_deck_y = upper.pos32[1].div_euclid(POS_SCALE) - 10;
        let upper_steel = (236..264)
            .filter(|&x| material(bodies.ground.kind(x, upper_deck_y, 189)) == STEEL)
            .count();
        assert!(upper_steel >= 20, "upper storey solver deck cells must stay solid, got {upper_steel}");

        crate::bay::reset();
        fittings::clear();
    }
}
