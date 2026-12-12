//! Street-facing joinery for ordinary SF buildings. All distances are 10 cm cells.
//! The shop floor follows the pavement in level sections. The flats above it still
//! line up with the rest of the building, even where a hill buries the first storey.

use super::{Building, Pack, Probe, window_glass};
use crate::arch::{self, VictorianPalette};
use crate::kinds::*;
use crate::tree::Kind;

#[derive(Clone, Copy)]
pub(super) struct Shop {
    index: i32,
    width: f32,
    u: f32,
    sill: i32,
    pub(super) belt: i32,
    pub(super) bay_base: i32,
}

fn wall_edge(pack: &Pack, b: &Building, p: &Probe) -> ([i32; 3], [i32; 3]) {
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

impl Shop {
    // One cell of backing on the far side of the pane is too thin on a
    // diagonal. Carry the fittings into a second cell so the wall stays hidden.
    pub(super) fn depth(size: i32) -> f32 {
        (3.0 * size as f32).max(4.0)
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
        let count = (p.long / 50.0).round().max(1.0);
        let width = p.long / count;
        let index = (p.along / width).floor().min(count - 1.0);
        let (a, c) = wall_edge(pack, b, p);
        let grade_at = |section: f32| {
            let t = (section + 0.5) / count;
            let at = |axis: usize| a[axis] + ((c[axis] - a[axis]) as f32 * t).round() as i32;
            pack.ground(at(0), at(1)) - b.base
        };
        let grade = grade_at(index);
        // A 3.6 m head leaves 2.3 m clear even under the 90 cm valance drop
        // four cells uphill from the midpoint. Check steeper pavements at the cell.
        const HEIGHT: i32 = 36;
        let belt = grade + HEIGHT;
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
        let bay_base = b.storey.max(highest + HEIGHT + 1);
        Some(Self { index: index as i32, width, u: p.along - width * index, sill: grade + 6, belt, bay_base })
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
        let u = if (b.seed as i32 + self.index) & 1 == 0 { self.u } else { self.width - self.u };
        let entry = self.width >= 31.0 && u < 14.0;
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
            let start = if self.width >= 31.0 && cap > 11 { 14.0 } else { 3.0 };
            let span = self.width - start - 3.0;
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
            let x = (u - if self.width >= 31.0 { 14.0 } else { 3.0 }) as i32;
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
        let hem = p.far >= 9.0;
        let drop = 4 + (p.far * 0.36).min(3.0) as i32;
        if !(drop..=drop + if hem { 2 } else { 1 }).contains(&dy) {
            return None;
        }
        let (canvas, striped) = match (b.seed + self.index as u32 / 2) % 6 {
            0 => (colour(0, 9), true),
            1 => (colour(15, 5), true),
            2 => (colour(9, 9), true),
            3 => (colour(0, 8), true),
            4 => (colour(12, 5), false),
            _ => (colour(1, 5), true),
        };
        let stripe = (self.u / 3.5) as i32 & 1 == 0;
        Some(kind(PLASTER, if striped && stripe { colour(3, 0) } else { canvas }))
    }
}

// Every column of a landing needs the same start height, even when it
// crosses an uphill lintel. Sample the wall at intervals below the 1 m
// ground grid pitch, as well as both shop sections under the landing.
pub(super) fn escape_min(pack: &Pack, b: &Building, p: &Probe) -> i32 {
    let centre = p.long * 0.5;
    let half = (centre - 1.0).min(15.0);
    if p.inside || p.looks >> 24 & 32 == 0 || p.far >= 11.0 || half < 9.0 || (p.along - centre).abs() > half {
        return 0;
    }
    let (a, c) = wall_edge(pack, b, p);
    let mut lowest = 0;
    for i in -2..=2 {
        let along = centre + half * i as f32 * 0.5;
        let at = |axis: usize| a[axis] + ((c[axis] - a[axis]) as f32 * (along / p.long)).round() as i32;
        lowest = lowest.max(pack.ground(at(0), at(1)) - b.base + 23);
    }
    if let Some(shop) = p.shop {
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
    let thickness = if size == 2 { 2.0 } else { 1.2 };
    let front = p.far >= 11.0 - thickness;
    let end = x.abs() >= half - thickness;
    let post = ((x + half) / 5.0).fract() < thickness / 5.0;
    let rail = (10..10 + size).contains(&y);
    if y < size || (y < 10 + size && ((front && (rail || post || end)) || (end && (rail || p.far < 1.5)))) {
        return Some(kind(STEEL, if rail { grey(5) } else { grey(8) }));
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
    let bracket = (phase - phase.round()).abs() < 0.14;
    let reach = match down {
        -1 => 5.5,
        0 => 5.0,
        1 if bracket => 4.5,
        2 if bracket => 3.5,
        3 if bracket => 2.5,
        1..=3 => 1.4,
        4 => 2.0,
        _ => return None,
    };
    let frieze = (1..=3).contains(&down) && !bracket;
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

/// A canted bay with one sash per face. Distance from the wall is the smaller of
/// the front and the two 45-degree cheeks. Sills and belts wrap all three planes.
pub(super) fn bay(b: &Building, p: &Probe, up: i32, top: i32, size: i32, bay: i32, mu: f32, half: f32) -> Option<Kind> {
    let x = mu.abs();
    let span = bay_span(half);
    let face = (span * 0.44).clamp(5.0, 7.0);
    let projection = (span - face + 2.0).min(10.0);
    let cheek = (x - face).max(0.0);
    let reach = projection - cheek;
    if x > span || p.far > reach + 1.5 {
        return None;
    }
    let fy = up.rem_euclid(b.storey);
    let floor = up.div_euclid(b.storey);
    let head = (b.storey - 5).min(top - 5 - floor * b.storey);
    let pal = VictorianPalette::from_building(b.wall, b.trim, b.seed);
    let depth = reach - p.far;
    let base = p.shop.map_or(b.storey, |shop| shop.bay_base);
    let first = up - base;
    let crown = top - up;
    let sill = 8.max(base + 3 - floor * b.storey);
    let glazed = head - sill >= 10;
    if first < 2 {
        // Spread the supports out from the wall into the first continuous belt.
        return (p.far < reach * (first + 1) as f32 / 3.0).then_some(if first == 0 { pal.accent } else { pal.trim });
    }
    if first == 2 || crown <= 4 || fy == 0 || (glazed && (fy == sill - 1 || fy == head)) {
        let lip = if crown == 3 || fy == 0 || fy == head { 1.5 } else { 1.0 };
        return (depth >= -lip).then_some(pal.trim);
    }
    if depth < 0.0 {
        return None;
    }
    if !glazed || fy < sill || fy > head {
        if (3..=5).contains(&fy) && x < face - 1.0 && depth < 1.0 {
            return Some(0);
        }
        return Some(b.wall);
    }
    // A diagonal pane needs a slightly thicker layer so that neighbouring voxels
    // join along a face instead of a single edge.
    if (x - face).abs() < 0.8 || x >= span - 1.1 {
        return Some(pal.trim);
    }
    if size == 1 && depth < 0.9 {
        return Some(0);
    }
    if depth < if size == 1 { 2.35 } else { 2.7 } {
        if size == 1 && fy == (head + sill) / 2 {
            return Some(pal.trim);
        }
        return Some(window_glass(b.seed, p.side, floor, bay, false));
    }
    let u = if cheek > 0.0 { 2.0 * cheek / (span - face) - 1.0 } else { mu / face };
    let v = (fy - sill) as f32 / (head - sill) as f32;
    let room = arch::InteriorStyle::for_window(b.seed, p.side, floor, bay);
    Some(arch::window_interior(room, b.seed, floor, bay, u, v, None))
}
