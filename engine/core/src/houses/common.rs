//! Shared structural helpers across whole-building architectural styles (#2580).
//!
//! Wall framing, floor slabs, stair-hall planning, roof decks, parapets/copings, stringcourses, and
//! house finalisation live here once so each style (`edwardian`, `brick_commercial`, `stucco_apartment`,
//! `victorian_flat`, `modern_flat`) focuses on its own massing, openings, materials, and ground storey.

use super::build::Builder;
use super::dress::{self, Dress};
use super::choices::{BayCapStyle, HouseChoices, PodiumBelt, RoofCrown, Stringcourse};
use super::fittings::*;
use super::garage_front::{self, DOUBLE_GARAGE, GarageFront};
use super::record::*;
use super::rooms::Display;
use super::*;
use crate::kinds::*;

/// Bottom of the ground fill and walls.
pub const SHELL_FOOT: i16 = -80;
/// Floor to floor: the shop, and a flat.
pub const SHOP_STOREY: i16 = 176;
/// From the first flats' floor down to the top of the shop fronts' cornice: what the bays stand on comes between.
pub const CORBEL: i16 = 28;
pub const STOREY: i16 = 120;
/// The same where garages stand under the flats.
pub const GARAGE_STOREY: i16 = 140;
/// Raised parlor stoop climb (`0.8 m`).
pub const STOOP_RISE: i16 = 32;
/// Architectural upper-storey height bounds when `eave_2dm > 0` (`2.7 m..=4.2 m`).
pub const MIN_UPPER_Q: i16 = 108;
pub const MAX_UPPER_Q: i16 = 168;
/// Architectural ground-storey height bounds when `eave_2dm > 0` (`3.2 m..=5.6 m`).
pub const MIN_GROUND_H: i16 = 128;
pub const MAX_GROUND_H: i16 = 224;
pub const PARAPET: i16 = 26;
pub const SILL: i16 = 26;
pub const HIGH: i16 = 68;
pub const BAY: Bay = Bay { w: 124, out: 36 };
/// The corner's eight sides: its middle from both fronts, and how far each side is from that.
pub const TURRET: (i16, i16) = (40, 76);
/// How much of the corner is cut off under it.
pub const CUT: i16 = 64;

pub fn round4(v: f32) -> i16 {
    ((v / 4.0).round() * 4.0) as i16
}

#[inline]
pub const fn round4_i32(v: i32) -> i32 {
    (v + 2).div_euclid(4) * 4
}

pub fn material_colour(kind: Kind) -> u8 {
    (kind >> 8) as u8
}

/// Computes a harmonised darker shade palette byte (`1..=247`) for grooves/shadow lines from a wall colour `ci`.
fn darken_palette(ci: u8) -> u8 {
    if ci < 16 {
        return ci.saturating_add(3).clamp(1, 15);
    }
    let hue = (ci - 16) / 10;
    let tone = (ci - 16) % 10;
    let next_tone: u8 = match tone {
        0..=2 => 7,
        3 | 4 => 5,
        5 | 6 => 9,
        7 => 8,
        _ => 9,
    };
    let candidate = 16u16 + u16::from(hue) * 10 + u16::from(next_tone);
    if candidate <= u16::from(MAX_WALL_CI) {
        candidate as u8
    } else {
        // Hue 23 only has tones 0..=1 within `1..=247`: wrap cleanly to hue 0 (warm red) instead of black `grey(9)`.
        16 + next_tone
    }
}

/// The brick beside one in a wall: as light, and of the next hue. (The next tone is half as light, or twice.)
fn subtle_brick_alt(ci: u8) -> u8 {
    if ci < 16 {
        return ci.saturating_add(1).clamp(1, 15);
    }
    let (hue, tone) = ((ci - 16) / 10, (ci - 16) % 10);
    16 + if hue < 22 { hue + 1 } else { hue - 1 } * 10 + tone
}

fn is_dark_palette(ci: u8) -> bool {
    if ci < 16 {
        ci >= 9
    } else {
        matches!((ci - 16) % 10, 5 | 6 | 8 | 9)
    }
}

/// The deck of a roof as the aerial picture has it: most of this city's are of light gravel or painted white, and few are
/// tarred black. A flat top under a high sun displays half again over its palette value, so the measured step comes down.
/// Three in ten take a warm tone as light as their grey (tan, sand, brown and the red of old gravel).
pub fn deck(site: &Site, own: Kind) -> Kind {
    let Some(seen) = site.extras.roof_light.checked_sub(1) else { return own };
    let step = [4, 5, 5, 6, 7, 7, 8, 9, 10, 11, 11, 12, 12, 12, 12][usize::from(seen.min(14))];
    let warm = match step {
        ..=5 => [colour(3, 7), colour(2, 7), colour(3, 7)],
        6..=7 => [colour(3, 8), colour(2, 7), colour(2, 8)],
        8..=9 => [colour(2, 8), colour(1, 8), colour(2, 9)],
        _ => [colour(2, 9), colour(1, 9), colour(2, 9)],
    };
    let pick = site.choice(613);
    kind(material(own), if pick < 0.3 { warm[(pick * 10.0) as usize % 3] } else { grey(step) })
}

/// Applies `HSX2` cladding material, `HSE1` `wall_ci` colour truth, `trim_ci`/`base_ci`, and `dark_base` overrides.
/// When `cladding == Auto && wall_ci == 0 && trim_ci == 0 && base_ci == 0 && !site.dark_base()`, `p` is left 100% untouched.
pub fn apply_paint_overrides(p: &mut Paint, site: &Site) {
    p.roof = deck(site, p.roof);
    let target_mat = match site.extras.cladding_kind() {
        Cladding::Auto => None,
        Cladding::Brick => Some(BRICK),
        Cladding::Stucco => Some(PLASTER),
        Cladding::Clapboard | Cladding::Slats => Some(WOOD),
        Cladding::Concrete => Some(CONCRETE),
        Cladding::Stone => Some(ROCK),
    };
    if let Some(mat) = target_mat {
        p.body = kind(mat, material_colour(p.body));
        p.shade = kind(mat, material_colour(p.shade));
    }
    if let Some(ci) = site.wall_colour() {
        let mat = material(p.body);
        let dark = is_dark_palette(ci);
        let shade_ci = darken_palette(ci);
        p.body = kind(mat, ci);
        p.shade = kind(material(p.shade), shade_ci);
        let trim_mat = material(p.trim);
        if trim_mat == STEEL {
            p.trim = kind(STEEL, if dark { grey(4) } else { grey(12) });
            p.sash = p.trim;
        } else {
            let trim_ci = if dark {
                colour(3, 0)
            } else if ci == WHITE || (ci >= 16 && (ci - 16) % 10 == 0) {
                colour(3, 1)
            } else {
                colour(3, 0)
            };
            p.trim = kind(trim_mat, trim_ci);
        }
        // Harmonise wood-clad accents/sashes/shop doors with real surveyed `wall_ci` instead of clashing unused schemes.
        if mat == WOOD {
            p.accent = kind(WOOD, shade_ci);
            p.sash = kind(WOOD, if dark { colour(3, 0) } else { grey(11) });
            p.shop = kind(WOOD, if dark { grey(11) } else { grey(2) });
            p.shop_light = p.trim;
        }
    }
    if let Some(tci) = site.extras.trim_colour() {
        let trim_mat = material(p.trim);
        p.trim = kind(trim_mat, tci);
        p.shop_light = p.trim;
    } else if site.extras.has(ORN_WARM_TRIM) {
        let trim_mat = material(p.trim);
        p.trim = kind(trim_mat, colour(3, 1));
        p.shop_light = p.trim;
    }
    if let Some(bci) = site.extras.base_colour() {
        p.base = kind(material(p.base), bci);
    } else if site.dark_base() {
        p.base = kind(CONCRETE, grey(10));
    }
}

/// Resolves the street-grade clearance datum `min_ground_y` under `first`.
/// Preserves full side-street clearance when `eave_2dm == 0` or when `target_eave` accommodates it; on steep
/// hillside corners with tight lidar eaves, gracefully steps rear side bays into masonry retaining base so front
/// doors stay clear and the building hits its true lidar height.
pub fn ground_clear_y(site: &Site, front_max: i16, side_max: i16, floor_max: i16, default_ground_h: i16) -> i16 {
    let base_front = floor_max.max(front_max);
    if site.eave_2dm == 0 || side_max <= base_front {
        return base_front.max(side_max);
    }
    let target = i32::from(site.eave_2dm) * 8;
    let min_stack = i32::from(site.floors) * i32::from(MIN_UPPER_Q);
    let min_gh = i32::from(MIN_GROUND_H.min(default_ground_h));
    if i32::from(base_front.max(side_max)) + min_gh + min_stack <= target {
        return base_front.max(side_max);
    }
    if site.on_street(LEFT) {
        let front_half = round4(site.ground_between(LEFT, 0.0, f32::from(site.depth) * 0.5)[1]);
        if i32::from(base_front.max(front_half)) + min_gh + min_stack <= target {
            return base_front.max(front_half);
        }
    }
    base_front
}

/// Computes `[first, ..., roof]` floor heights in quarter cells.
/// When `site.eave_2dm == 0`, uses exact legacy `first + i * STOREY` rhythm.
/// When `site.eave_2dm > 0`, allocates ground headroom above `min_ground_y` and divides remaining height evenly
/// across `site.floors` upper storeys within realistic bounds `[MIN_UPPER_Q..=MAX_UPPER_Q]` (`2.7..=4.2 m`).
pub fn allocate_floors(site: &Site, min_ground_y: i16, default_ground_h: i16) -> Vec<i16> {
    allocate_floors_with_minimum(site, min_ground_y, default_ground_h, MIN_GROUND_H.min(default_ground_h))
}

/// Keep the preferred floor line wherever it fits. A low garage can have a
/// different minimum from a shop with a transom or a raised entry.
pub fn allocate_floors_with_minimum(site: &Site, min_ground_y: i16, default_ground_h: i16, minimum: i16) -> Vec<i16> {
    let t = super::tuning::active();
    let n = i32::from(site.floors);
    if site.eave_2dm == 0 {
        let gh = if t.is_default() {
            default_ground_h
        } else {
            HouseTuning::scale_q4(default_ground_h, t.ground_scale, MIN_GROUND_H, 280)
        };
        let st = if t.is_default() {
            STOREY
        } else {
            HouseTuning::scale_q4(STOREY, t.storey_scale, 96, 200)
        };
        let first = i32::from(min_ground_y) + i32::from(gh);
        return (0..=n).map(|i| (first + i * i32::from(st)) as i16).collect();
    }
    let target = i32::from(site.eave_2dm) * 8;
    let min_first = i32::from(min_ground_y) + i32::from(minimum);
    let default_first = i32::from(min_ground_y) + i32::from(default_ground_h);
    let max_first = i32::from(min_ground_y) + i32::from(MAX_GROUND_H.max(default_ground_h));
    if n == 0 {
        let base_roof = round4_i32(target).clamp(min_first, i32::from(min_ground_y) + 320);
        if t.is_default() || (t.ground_scale - 1.0).abs() < 1e-4 {
            return vec![base_roof as i16];
        }
        let gh = HouseTuning::scale_q4((base_roof - i32::from(min_ground_y)) as i16, t.ground_scale, MIN_GROUND_H, 320);
        return vec![min_ground_y + gh];
    }
    let mut best = (i32::MAX, i32::MAX, default_first, i32::from(STOREY));
    let mut h = i32::from(MIN_UPPER_Q);
    while h <= i32::from(MAX_UPPER_Q) {
        let first = round4_i32(target - n * h).clamp(min_first, max_first);
        let err = (first + n * h - target).abs();
        let dev = (first - default_first).abs();
        if (err, dev) < (best.0, best.1) {
            best = (err, dev, first, h);
        }
        h += 4;
    }
    let (_, _, mut first, mut step) = best;
    if !t.is_default() {
        if (t.ground_scale - 1.0).abs() >= 1e-4 {
            let gh = HouseTuning::scale_q4((first - i32::from(min_ground_y)) as i16, t.ground_scale, MIN_GROUND_H, 280);
            first = i32::from(min_ground_y) + i32::from(gh);
        }
        if (t.storey_scale - 1.0).abs() >= 1e-4 {
            step = i32::from(HouseTuning::scale_q4(step as i16, t.storey_scale, 96, 200));
        }
    }
    (0..=n).map(|i| (first + i * step) as i16).collect()
}

/// Shared flight parameters `(foot, run, ends, opening_from)` for any stair flight of rise `up` quarter cells
/// constrained to finish by `max_end` (shared single owner between `rooms.rs` stairs and `common::roof` bulkhead).
pub fn flight_params(up: i16, max_end: i16) -> (i16, i16, i16, i16) {
    const RISE: i16 = 8;
    const BASE_FOOT: i16 = 100;
    const BASE_RUN: i16 = 10;
    let n = ((up + RISE - 1) / RISE).max(1);
    let mut foot = BASE_FOOT;
    let mut run = BASE_RUN;
    if foot + n * run > max_end {
        foot = (max_end - n * run).clamp(56, BASE_FOOT);
        if foot + n * run > max_end {
            run = ((max_end - foot) / n).clamp(8, BASE_RUN);
        }
    }
    let ends = foot + n * run;
    let over = ((SLAB + 78) / RISE + 1).min(up / RISE + 2);
    let opening_from = (ends - over * run - 10).max(WALL);
    (foot, run, ends, opening_from)
}

/// Top-flight parameters `(foot, run, ends, opening_from)` for a multi-storey plan (`None` on 1-storey `floors == 0`).
pub fn top_flight_params(plan: &Plan) -> Option<(i16, i16, i16, i16)> {
    if plan.floors.len() < 2 {
        return None;
    }
    let up = plan.floors[plan.floors.len() - 1] - plan.floors[plan.floors.len() - 2];
    let max_end = (306 - 42).min(plan.d - WALL - 52).max(160);
    Some(flight_params(up, max_end))
}

/// Effective projecting bay form after combining style defaults with `Site::bay_override` and `HSX2::bay_extra`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EffectiveBay {
    None,
    Canted,
    Square,
    Round,
}

/// Effective upper-storey window style after combining style defaults with `Site::window_override`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EffectiveWin {
    EdwardianSash,
    RecessedSash,
    VictorianSash,
    Grouped,
    Ribbon,
}

pub fn effective_parapet(choices: &HouseChoices, site: &Site) -> i16 {
    match choices.roofline.crown {
        RoofCrown::GablePeak => return 4,
        RoofCrown::Mansard => return 8,
        RoofCrown::Pediment => return 28,
        RoofCrown::TileEave => return 32,
        RoofCrown::ShapedParapet => return 34,
        _ => {}
    }
    let base = match site.roof_override() {
        RoofOverride::StyleDefault => choices.roofline.parapet_default,
        RoofOverride::Flat => 14,
        RoofOverride::Parapet => 36,
        RoofOverride::Cornice => 28,
    };
    let t = super::tuning::active();
    if t.parapet_offset_q.abs() < 1e-4 {
        return base;
    }
    (base + t.parapet_offset_q.round() as i16).clamp(6, 80)
}

pub const fn has_fire_escape(choices: &HouseChoices, site: &Site, w: i16) -> bool {
    if w < 360 || site.floors < 2 {
        return false;
    }
    choices.trim.fire_escape
}

/// Picks a palette row deterministically from `site.scheme` (or `site.choice(what)` when `scheme == 255`).
pub fn pick_scheme<T: Copy>(site: &Site, what: u32, of: &[T]) -> T {
    let idx = if site.scheme < 255 {
        usize::from(site.scheme)
    } else {
        (site.choice(what) * of.len() as f32) as usize
    } % of.len();
    of[idx]
}

/// What stands along a front of flats, by the middle of each.
#[derive(Clone, Default)]
pub struct Rhythm {
    pub windows: Vec<i16>,
    pub bays: Vec<i16>,
}

/// A garage under the flats: where it lies along the front, its floor, and how wide and high its door is.
#[derive(Clone, Copy)]
pub struct Garage {
    pub a: [i16; 2],
    pub floor: i16,
    pub door: [i16; 2],
}

/// Resolve once for both the street elevation and the rooms behind it.
/// The loader checks the same dimensions without building any solids.
pub(super) struct StoreyPlan {
    pub plan: Plan,
    pub ground: GroundPlan,
    pub upper: UpperLayout,
    pub choices: HouseChoices,
}

/// The heights and lines everything is put to.
#[derive(Clone)]
pub struct Plan {
    pub w: i16,
    pub d: i16,
    pub corner: bool,
    pub right_street: bool,
    pub back_street: bool,
    /// The shop's floor at the corner, and its second hall's.
    pub shop: i16,
    pub hall: i16,
    /// The low shop's floor and the mezzanine's over it, where the street falls that far.
    pub low: Option<[i16; 2]>,
    /// The street door's threshold (or raised parlor floor for Victorian flats).
    pub lobby: i16,
    /// The flats' floors, then the roof.
    pub floors: Vec<i16>,
    pub front: Rhythm,
    pub side: Rhythm,
    /// The stair hall, inside its walls, along the front.
    pub stair: [i16; 2],
    /// The bays of its front.
    pub bay: Bay,
    /// What stands at the pavement where there is no shop.
    pub garages: Vec<Garage>,
    /// Parapet height above `roof()`.
    pub parapet: i16,
    /// A measured roof over the ceiling of the top dwelling, with no roof stair.
    pub gable: Option<super::gable::Gable>,
    /// Bitmask of sides (`FRONT=1, LEFT=2, RIGHT=4, BACK=8`) abutting a sibling wing of the same composite building.
    pub wing_seams: u8,
    /// The sides that look on a yard (`HouseExtras::yards`).
    pub yards: u8,
}

impl Plan {
    /// The retail partition and the end of the side display share this line.
    pub fn shop_back(&self) -> i16 {
        shop_back(self.d)
    }

    /// The same house from its other side: what is told of the flats to the right of the stair holds for those to the left.
    pub fn mirrored(&self) -> Self {
        Self {
            stair: [self.w - self.stair[1], self.w - self.stair[0]],
            corner: self.right_street,
            right_street: self.corner,
            wing_seams: mirrored_sides(self.wing_seams),
            yards: mirrored_sides(self.yards),
            ..self.clone()
        }
    }

    #[inline]
    pub const fn seam_on(&self, side: usize) -> bool {
        (self.wing_seams >> side) & 1 != 0
    }

    #[inline]
    pub const fn yard_on(&self, side: usize) -> bool {
        (self.yards >> side) & 1 != 0 && !self.seam_on(side)
    }

    pub fn first(&self) -> i16 {
        self.floors[0]
    }

    pub fn roof(&self) -> i16 {
        self.floors[self.floors.len() - 1]
    }

    /// The top of the parapet, and of the cornice in front of it.
    pub fn top(&self) -> i16 {
        self.roof() + self.parapet
    }

    pub fn door(&self) -> i16 {
        (self.stair[0] + self.stair[1]) / 2
    }
}

/// How far back the shop at the front of a house `d` deep goes.
fn shop_back(d: i16) -> i16 {
    (d - 200).clamp(220.min(d - 80), 460.min(d - 80))
}

/// The wall between the street corner and a corner shop's first window on the side.
pub const CORNER_PIER: i16 = 36;

/// One level floor zone on the ground storey.
pub struct Hall {
    pub a: [i16; 2],
    pub o: [i16; 2],
    pub y: i16,
    pub floor: Kind,
}

/// Per-style customisations applied while framing the structural shell.
#[derive(Clone, Copy, Default)]
pub struct ShellOpts {
    /// Optional street-facing ground plinth / stone base band (`(kind, top_y)`).
    pub base_band: Option<(Kind, i16)>,
    /// Preserves exact legacy Edwardian shell byte layout (`Site::is_legacy_edwardian()`).
    pub legacy_shell: bool,
}

/// What a wall on a lot's line is of where no yard is behind it.
pub const PARTY: Kind = kind(PLASTER, grey(3));

/// Builds the structural shell: outer walls, ground fill/floors, interior plaster, floor slabs, and roof deck.
pub fn shell(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site, steps: &[Hall], opts: ShellOpts) {
    let (w, d) = (plan.w, plan.d);
    let (foot, roof, top) = (SHELL_FOOT, plan.roof(), plan.top() - 2);
    b.put(Solid::new(p.body, [0, w], [foot, roof], [0, d]).seen(FAR));
    // The ground it stands on, up to each hall's floor.
    for h in steps {
        b.put(Solid::new(p.base, h.a, [foot, h.y - 4], h.o).seen(NEAR));
        b.put(Solid::new(h.floor, h.a, [h.y - 4, h.y], h.o).seen(NEAR));
    }
    // The walls, exterior cladding outside and plaster within, on a base of concrete.
    let plaster = p.room[0];
    if opts.legacy_shell {
        for (at, turn, long, street) in [((0, 0), 0, w, true), ((0, d), 6, d, plan.corner), ((w, 0), 2, d, false), ((w, d), 4, w, false)] {
            b.at(f32::from(at.0), 0.0, f32::from(at.1), turn, |b| {
                b.put(Solid::new(plaster, [4, long - 4], [foot, roof], [4, WALL]).seen(NEAR));
                b.wall(if street { p.body } else { kind(CONCRETE, grey(8)) }, [0, long], [foot, top], [0, 4], ALL, 1);
                let within = b.face([4, long - 4], [foot, roof], WALL, 1.0);
                b.house.faces.push(within);
                for &y in &plan.floors[..plan.floors.len() - 1] {
                    b.put(Solid::new(kind(PLASTER, WHITE), [WALL, long - WALL], [y, y + 4], [WALL, WALL + 1]).fine().seen(NEAR));
                }
                b.put(Solid::new(p.body, [0, long], [roof, top], [4, WALL]));
            });
        }
    } else {
        // Warm neutral architectural party-wall stucco (never dark prison grey) for non-street lot lines.
        // Shared internal wing-to-wing seams keep `p.body` cladding so multi-wing L/U buildings read seamlessly.
        let party = PARTY;
        let yard = yards::skin(p, site);
        let sides = [
            (FRONT, (0, 0), 0, w, true),
            (LEFT, (0, d), 6, d, plan.corner),
            (RIGHT, (w, 0), 2, d, plan.right_street),
            (BACK, (w, d), 4, w, plan.back_street),
        ];
        let outer_of = |side: usize, street: bool| {
            if street || plan.seam_on(side) { p.body } else if plan.yard_on(side) { yard } else { party }
        };
        // From further off a wall is as thick as the cell that shows it, or a turned one comes out in stripes of what is
        // behind it. The street's go on last: a corner is of the front.
        for on_street in [false, true] {
            for &(side, at, turn, long, street) in sides.iter().filter(|s| s.4 == on_street && !plan.seam_on(s.0)) {
                b.at(f32::from(at.0), 0.0, f32::from(at.1), turn, |b| {
                    for (level, cell) in [(0b100, 16), (0b1000, 32), (0b10000, 64)] {
                        b.put(Solid::new(outer_of(side, street), [0, long], [foot, top], [0, cell.min(w.min(d) / 3)]).seen(level));
                    }
                });
            }
        }
        for (side_idx, at, turn, long, street) in sides {
            let seam = plan.seam_on(side_idx);
            let outer = outer_of(side_idx, street);
            b.at(f32::from(at.0), 0.0, f32::from(at.1), turn, |b| {
                // Interior plaster strictly at NEAREST (10 cm) so Level 1+ (20 cm = 8 q) never bleeds plaster through rotated walls.
                b.put(Solid::new(plaster, [4, long - 4], [foot, roof], [4, WALL]).seen(NEAREST));
                b.wall(outer, [0, long], [foot, top], [0, 4], NEAREST, 1);
                b.put(Solid::new(outer, [0, long], [foot, top], [0, WALL]).seen(0b10));
                if street && !seam {
                    if let Some((base_kind, band_top)) = opts.base_band {
                        b.put(Solid::new(base_kind, [0, long], [foot, band_top], [0, 4]).seen(NEAREST));
                        b.put(Solid::new(base_kind, [0, long], [foot, band_top], [0, WALL]).seen(0b11110));
                    }
                }
                let within = b.face([4, long - 4], [foot, roof], WALL, 1.0);
                b.house.faces.push(within);
                // Flush skirting tucked cleanly into interior plaster (avoids rotated-grid floor cracks).
                for &y in &plan.floors[..plan.floors.len() - 1] {
                    b.put(Solid::new(kind(PLASTER, WHITE), [WALL, long - WALL], [y, y + 4], [WALL - 1, WALL + 1]).fine().seen(NEAREST));
                }
                // Match partition skirting along habitable ground-floor exterior walls (#3224).
                let garage_floor = kind(CONCRETE, grey(8));
                for h in steps {
                    if h.floor == garage_floor {
                        continue;
                    }
                    let span = match side_idx {
                        FRONT if h.o[0] <= WALL => Some([h.a[0].max(WALL), h.a[1].min(w - WALL)]),
                        LEFT if h.a[0] <= WALL => Some([(d - h.o[1]).max(WALL), (d - h.o[0]).min(d - WALL)]),
                        RIGHT if h.a[1] >= w - WALL => Some([h.o[0].max(WALL), h.o[1].min(d - WALL)]),
                        BACK if h.o[1] >= d - WALL => Some([(w - h.a[1]).max(WALL), (w - h.a[0]).min(w - WALL)]),
                        _ => None,
                    };
                    if let Some([lo, hi]) = span && lo < hi {
                        // Whole-cell flush skirting inside the interior plaster layer aligns seamlessly with wallHit (#3224).
                        b.put(Solid::new(kind(PLASTER, WHITE), [lo, hi], [h.y, h.y + 4], [WALL - 4, WALL]).seen(NEAREST));
                    }
                }
                // Uniform parapet core matching outer wall (omitted on internal wing seams so decks merge cleanly).
                if !seam {
                    b.put(Solid::new(outer, [0, long], [roof, top], [4, WALL]).seen(NEAR));
                }
            });
        }
    }
    for (i, &y) in plan.floors.iter().enumerate() {
        let last = i + 1 == plan.floors.len();
        b.put(Solid::new(p.floor, [WALL, w - WALL], [y - SLAB, y], [WALL, d - WALL]).seen(NEAR));
        b.put(Solid::new(kind(PLASTER, WHITE), [WALL, w - WALL], [y - SLAB, y - SLAB + 4], [WALL, d - WALL]).seen(NEAR));
        if last {
            b.put(Solid::new(p.roof, [WALL, w - WALL], [y - 4, y], [WALL, d - WALL]));
            // In bigger cells it is a cell thick, or most roofs come out in the colour of the walls.
            for (level, cell) in [(0b100, 16), (0b1000, 32), (0b10000, 64)].into_iter().filter(|_| !opts.legacy_shell) {
                b.put(Solid::new(p.roof, [WALL, w - WALL], [y - cell, y], [WALL, d - WALL]).seen(level));
            }
        }
    }
    if !opts.legacy_shell {
        yards::sides(b, p, plan, site);
    }
}

/// A belt of trim over the street storey where there is no shop front under it.
pub fn belt(b: &mut Builder, p: &Paint, a: [i16; 2], top: i16) {
    let t = super::tuning::active();
    if t.floor_belt_scale < 0.05 {
        return;
    }
    for (y, e, levels) in [([-14, -10], 3, 0b11), ([-10, -3], 6, ALL), ([-3, 0], 9, 0b111)] {
        let out = HouseTuning::scale_i16(e, t.floor_belt_scale, 1, 20);
        b.put(Solid::new(p.trim, a, [top + y[0], top + y[1]], [-out, INTO]).fine().seen(levels));
    }
}

/// Legacy 3-side coping preserved strictly for `edwardian::legacy_house` bit-identity.
pub fn legacy_party_coping(b: &mut Builder, plan: &Plan, stone: Kind) {
    let top = plan.top();
    for (at, turn, long) in [((0, plan.d), 6, plan.d), ((plan.w, 0), 2, plan.d), ((plan.w, plan.d), 4, plan.w)] {
        b.at(f32::from(at.0), 0.0, f32::from(at.1), turn, |b| {
            b.put(Solid::new(stone, [0, long], [top - 2, top], [-1, WALL + 1]).fine().seen(0b111));
        });
    }
}

/// The cap of a flat head in the cells of 20 cm and up, in which the page draws it as thin as it is (`heads`).
pub fn far_cap(b: &mut Builder, cap: Kind, a: [i16; 2], top: i16, across: i16) {
    for level in 1..5u8 {
        let [deep, over] = heads::far_head(level, WALL);
        b.put(Solid::new(cap, a, [top + over - (4 << level), top + over], [0, deep.min((across / 3).max(WALL))]).seen(1 << level));
    }
}

/// The heads of the walls that look on no street: the roof is turned up over them and down, as felt is. (They had caps of
/// pale stone, on walls of pale plaster, and seen from a hill every roof of the city was hemmed in white teeth.)
pub fn party_coping(b: &mut Builder, plan: &Plan, felt: Kind) {
    let top = plan.top();
    for (side_idx, at, turn, long, is_street) in [
        (LEFT, (0, plan.d), 6, plan.d, plan.corner),
        (RIGHT, (plan.w, 0), 2, plan.d, plan.right_street),
        (BACK, (plan.w, plan.d), 4, plan.w, plan.back_street),
    ] {
        if is_street || plan.seam_on(side_idx) {
            continue;
        }
        b.at(f32::from(at.0), 0.0, f32::from(at.1), turn, |b| {
            b.put(Solid::new(felt, [0, long], [top - 5, top], [-1, WALL + 1]).fine().seen(NEAREST));
            far_cap(b, felt, [0, long], top, plan.w.min(plan.d));
        });
    }
}

/// A sectional door of wood, a row of lights in its third course (preserved bit-identical for legacy Edwardian).
pub fn garage_door(b: &mut Builder, p: &Paint, w: i16, h: i16) -> u16 {
    let p = *p;
    b.part(format!("garage {w} {h}"), |b| {
        let s = w / 2;
        b.put(Solid::new(p.trim, [-s - 6, s + 6], [0, h + 6], [-2, 4]).fine());
        b.put(Solid::new(0, [-s, s], [-8, h], [-3, WALL + 1]).fine());
        b.put(Solid::new(p.shop, [-s, s], [-8, h], [2, 6]).fine());
        let (n, each) = ((w / 26).max(1), 26);
        let row = (h - 4) / 4;
        for j in 0..4 {
            let y = 2 + j * row;
            let x = -(n * each) / 2;
            b.put(Solid::new(p.shop_light, [x + 3, x + each - 3], [y + 3, y + row - 3], [1, 3]).fine().seen(0b11).row(n, each, 0));
            b.put(Solid::new(if j == 2 { DARK } else { p.shop }, [x + 5, x + each - 5], [y + 5, y + row - 5], [1, 3]).fine().seen(0b11).row(n, each, 0));
        }
    })
}

/// Clean architectural sectional garage door for data-driven buildings: cohesive painted panel face with subtle
/// horizontal slat grooves and a single top row of recessed transom lites (zero checkerboard contrast).
pub fn sectional_garage_door(b: &mut Builder, p: &Paint, w: i16, h: i16, dark_plinth: bool) -> u16 {
    let p = *p;
    let face_kind = if dark_plinth {
        kind(WOOD, grey(9))
    } else if material(p.body) == WOOD {
        p.shop
    } else {
        kind(WOOD, grey(3))
    };
    let groove_kind = kind(WOOD, darken_palette(material_colour(face_kind)));
    b.part(format!("sect garage {w} {h} {face_kind} {}", p.trim), |b| {
        let s = w / 2;
        // Clean jamb & lintel surround flush down to garage floor (`y = 0`, zero sidewalk trench).
        b.put(Solid::new(p.trim, [-s - 4, s + 4], [0, h + 4], [-2, 4]).fine());
        b.put(Solid::new(0, [-s, s], [0, h], [-3, WALL + 1]).fine());
        b.put(Solid::new(face_kind, [-s, s], [0, h], [2, 6]).fine());
        // Four horizontal sectional rails with subtle tonal recess grooves.
        let row = (h - 4) / 4;
        for j in 1..4 {
            let y = j * row;
            b.put(Solid::new(groove_kind, [-s + 2, s - 2], [y, y + 1], [1, 3]).fine().seen(0b11));
        }
        // Subtle vertical recessed panels on the lower 3 rows, and clean dark glass lites on the top row (`j == 3`).
        let (n, each) = ((w / 32).clamp(2, 6), w / (w / 32).clamp(2, 6));
        let x0 = -(n * each) / 2;
        for j in 0..3 {
            let y = 2 + j * row;
            b.put(Solid::new(groove_kind, [x0 + 4, x0 + each - 4], [y + 3, y + row - 4], [1, 2]).fine().seen(NEAREST).row(n, each, 0));
            b.put(Solid::new(face_kind, [x0 + 5, x0 + each - 5], [y + 4, y + row - 5], [1, 2]).fine().seen(NEAREST).row(n, each, 0));
        }
        let top_y = 2 + 3 * row;
        b.put(Solid::new(DARK, [x0 + 4, x0 + each - 4], [top_y + 3, (top_y + row - 4).min(h - 3)], [1, 4]).fine().seen(0b11).row(n, each, 0));
    })
}

/// Options for roof furniture across building styles.
#[derive(Clone, Copy)]
pub struct RoofOpts {
    pub chimneys: bool,
    pub tank: bool,
    pub hvac: bool,
}

impl RoofOpts {
    pub const EDWARDIAN: Self = Self { chimneys: true, tank: true, hvac: false };
    pub const COMMERCIAL: Self = Self { chimneys: false, tank: true, hvac: true };
    pub const APARTMENT: Self = Self { chimneys: false, tank: false, hvac: true };
    pub const VICTORIAN: Self = Self { chimneys: true, tank: false, hvac: false };
    pub const MODERN: Self = Self { chimneys: false, tank: false, hvac: true };
}

/// What stands on a flat roof: the head of the stair, skylights, vents, mechanical penthouses on tall blocks,
/// and style-appropriate chimneys/tank/HVAC.
pub fn roof(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site, choices: &HouseChoices, opts: RoofOpts) {
    if site.is_legacy_edwardian() {
        legacy_roof(b, p, plan, site, opts);
        return;
    }
    let y = plan.roof();
    // Pitched front-gable roofs (`RoofCrown::GablePeak`) enclose the attic cleanly without flat-roof clutter.
    if choices.roofline.crown == RoofCrown::GablePeak {
        let peak = (plan.w / 3).clamp(64, 112);
        if opts.chimneys && plan.d >= 300 {
            let chimney = b.part("gable chimney".into(), |b| {
                b.put(Solid::new(kind(BRICK, colour(1, 5)), [-8, 8], [0, 48], [-12, 12]));
                b.put(Solid::new(kind(CONCRETE, grey(6)), [-10, 10], [46, 50], [-14, 14]).fine());
            });
            b.stand(chimney, f32::from(plan.w * 2 / 3), f32::from(y + peak / 2), f32::from(plan.d) * 0.55, 0, false);
        }
        return;
    }
    let [s0, s1] = plan.stair;
    let bulkhead_wall = if choices.cladding.wood_bulkhead { kind(WOOD, material_colour(p.trim)) } else { p.body };
    let mut bulkhead_o = [0i16, 0i16];

    // Enclosed stair bulkhead with walkable flush roof-access door matching the real interior top flight.
    // Single-storey (`floors == 0`) buildings and secondary multi-wing sections omit redundant roof bulkheads.
    if !site.extras.has(ORN_SECONDARY_WING) {
        if let Some((_, _, flight_end, opening_from)) = top_flight_params(plan) {
            let o0 = (opening_from - 10).max(WALL + 2);
            let o1 = (flight_end + 42).min(plan.d - WALL - 28).max(flight_end + 26).min(plan.d - WALL - 8);
            bulkhead_o = [o0, o1];
            let bh = 96;
            // Enclosed bulkhead walls and overhanging roof cap.
            b.put(Solid::new(bulkhead_wall, [s0 - 6, s1 + 6], [y, y + bh], [o0, o1]));
            b.put(Solid::new(p.roof, [s0 - 10, s1 + 10], [y + bh - 2, y + bh + 4], [o0 - 4, o1 + 4]).fine());
            b.put(Solid::new(p.trim, [s0 - 11, s1 + 11], [y + bh + 2, y + bh + 5], [o0 - 5, o1 + 5]).fine().seen(0b111));
            // Hollow interior giving full >= 2.2 m headroom above roof deck and stairwell opening.
            b.put(Solid::new(0, [s0, s1], [y, y + bh - 8], [o0 + 6, o1 - 6]));
            // Exact slab opening matching the interior top stair flight.
            b.cut([s0, s0 + 40], [y - SLAB, y], [opening_from, flight_end]);
            // Safety rail along the side of the stairwell opening inside the bulkhead.
            let rail_len = (flight_end - opening_from).max(0);
            if rail_len >= 8 {
                b.put(Solid::new(p.door, [s0 + 39, s0 + 42], [y + 33, y + 36], [opening_from, flight_end]).fine().seen(NEAR));
                b.put(Solid::new(p.trim, [s0 + 40, s0 + 41], [y, y + 33], [opening_from + 2, opening_from + 3]).fine().seen(NEAREST).row((rail_len / 6).max(1), 6, 0));
            }
            // Flush walkable roof-access door at the back face `o1`, standing open against the outside wall.
            let door = b.part(format!("roof door v2 {} {}", p.trim, p.accent), |b| {
                b.put(Solid::new(p.trim, [-22, 22], [0, 86], [-1, 1]).fine().seen(0b11));
                b.put(Solid::new(0, [-19, 19], [0, 84], [-4, WALL + 6]).fine().seen(NEAR));
                b.put(Solid::new(p.accent, [-19, 19], [0, 84], [0, 4]).fine().seen(FAR));
                b.put(Solid::new(p.accent, [-57, -20], [0, 82], [-4, -1]).fine().seen(NEAR));
                b.put(Solid::new(p.gold, [-54, -52], [36, 42], [-6, -4]).fine().seen(NEAREST));
            });
            b.at(f32::from(plan.door()), f32::from(y), f32::from(o1), 4, |b| b.stand(door, 0.0, 0.0, 0.0, 0, false));
        }
    }

    // Reserve non-overlapping roof zones clear of the stair bulkhead and any interior light courts.
    let left_wing_wide = s0 - WALL;
    let right_wing_wide = plan.w - WALL - s1;
    let free = if left_wing_wide >= right_wing_wide && left_wing_wide >= 140 {
        [WALL + 44, (s0 - 44).max(WALL + 64)]
    } else if right_wing_wide >= 140 {
        [s1 + 44, (plan.w - WALL - 44).max(s1 + 64)]
    } else {
        [(plan.w / 2 - 40).max(WALL + 24), (plan.w / 2 + 40).min(plan.w - WALL - 24)]
    };

    // Wide skylight / lightwell frame on wide buildings (`>= 14 m x 14 m` = `560 x 560 q`), compact skylight otherwise.
    let wide_building = plan.w >= 560 && plan.d >= 560;
    if wide_building {
        let sky_a = if left_wing_wide >= 220 {
            f32::from(WALL + left_wing_wide / 2)
        } else if right_wing_wide >= 220 {
            f32::from(s1 + right_wing_wide / 2)
        } else {
            f32::from(plan.w) * 0.5
        };
        let sky_o = (f32::from(plan.d) * 0.42).clamp(150.0, f32::from(plan.d - 160));
        let lightwell = b.part("wide skylight".into(), |b| {
            let curb = kind(CONCRETE, grey(5));
            let frame = kind(STEEL, grey(7));
            // Raised waterproofed curb (`3.0 m x 3.5 m` = `120 x 140 q`).
            b.put(Solid::new(curb, [-60, 60], [0, 14], [-70, 70]).fine());
            b.put(Solid::new(0, [-52, 52], [4, 15], [-62, 62]).fine().seen(NEAR));
            // Glazed pitched skylight panes + steel ridge and cross-mullions.
            b.put(Solid::new(PANE, [-54, 0], [14, 16], [-64, 64]).form(SLOPE_A, 22, 2).fine().seen(NEAR));
            b.put(Solid::new(PANE, [0, 54], [14, 36], [-64, 64]).form(SLOPE_A, -22, 2).fine().seen(NEAR));
            b.put(Solid::new(DARK, [-52, 52], [10, 16], [-62, 62]).fine().seen(FAR));
            b.put(Solid::new(frame, [-2, 2], [35, 39], [-66, 66]).fine().seen(0b111));
            for o in [-44, -16, 16, 44] {
                b.put(Solid::new(frame, [-54, 0], [15, 17], [o - 1, o + 1]).form(SLOPE_A, 22, 2).fine().seen(0b11));
                b.put(Solid::new(frame, [0, 54], [15, 37], [o - 1, o + 1]).form(SLOPE_A, -22, 2).fine().seen(0b11));
            }
        });
        b.stand(lightwell, sky_a, f32::from(y), sky_o, 0, false);
    } else if plan.w >= 200 && plan.d >= 360 {
        let skylight = b.part("skylight".into(), |b| {
            b.put(Solid::new(kind(STEEL, grey(6)), [-26, 26], [0, 8], [-36, 36]).fine());
            b.put(Solid::new(PANE, [-24, 0], [8, 10], [-34, 34]).form(SLOPE_A, 14, 2).fine().seen(NEAR));
            b.put(Solid::new(PANE, [0, 24], [8, 24], [-34, 34]).form(SLOPE_A, -14, 2).fine().seen(NEAR));
            b.put(Solid::new(kind(STEEL, grey(6)), [-1, 1], [22, 26], [-35, 35]).fine().seen(0b11));
        });
        let sky_a = if left_wing_wide >= 140 {
            f32::from(WALL + left_wing_wide / 2)
        } else {
            f32::from(plan.door())
        };
        let sky_o = if left_wing_wide >= 140 {
            f32::from(plan.d) * 0.55
        } else {
            (f32::from(bulkhead_o[1]) + 76.0).min(f32::from(plan.d - 64))
        };
        if sky_o > f32::from(bulkhead_o[1]) + 42.0 || (sky_a - f32::from(plan.door())).abs() > 72.0 {
            b.stand(skylight, sky_a, f32::from(y), sky_o, 0, false);
        }
    }

    // Mechanical penthouse & rooftop equipment on tall blocks (`floors >= 4`), leaving walkable roof perimeter.
    if site.floors >= 4 && plan.w >= 280 && plan.d >= 420 {
        let mech_w = ((plan.w / 4).clamp(72, 136)) & !3;
        let mech_d = ((plan.d / 5).clamp(76, 128)) & !3;
        let mech_h = 92;
        let mech = b.part(format!("mech penthouse {mech_w} {mech_d} {}", p.trim), |b| {
            let (sw, sd) = (mech_w / 2, mech_d / 2);
            let wall = kind(CONCRETE, grey(5));
            let grille = kind(STEEL, grey(11));
            let door_steel = kind(STEEL, grey(9));
            b.put(Solid::new(wall, [-sw, sw], [0, mech_h], [-sd, sd]));
            b.put(Solid::new(p.trim, [-sw - 3, sw + 3], [mech_h - 3, mech_h + 2], [-sd - 3, sd + 3]).fine().seen(0b111));
            // Louvered exhaust grilles on front and side faces.
            b.put(Solid::new(grille, [-sw + 14, sw - 14], [36, 72], [-sd - 1, -sd + 1]).fine().seen(0b11));
            b.put(Solid::new(door_steel, [-14, 14], [0, 74], [sd - 1, sd + 1]).fine().seen(0b11));
            // Twin rooftop exhaust stacks rising from the penthouse deck.
            let stack = kind(STEEL, grey(6));
            for x in [-sw / 2, sw / 2] {
                b.put(Solid::new(stack, [x - 5, x + 5], [mech_h, mech_h + 24], [-5, 5]).form(ROUND, 0, 0).fine().seen(0b111));
                b.put(Solid::new(grille, [x - 8, x + 8], [mech_h + 22, mech_h + 26], [-8, 8]).form(ROUND, 0, 30).fine().seen(0b11));
            }
        });
        let mech_a = if left_wing_wide >= mech_w + 80 {
            f32::from(WALL + left_wing_wide / 2)
        } else if right_wing_wide >= mech_w + 80 {
            f32::from(s1 + right_wing_wide / 2)
        } else {
            f32::from(plan.w) * 0.5
        };
        let mech_o = (f32::from(plan.d) * 0.78).max(f32::from(bulkhead_o[1]) + f32::from(mech_d) * 0.5 + 48.0).min(f32::from(plan.d - WALL - mech_d / 2 - 44));
        if mech_o > f32::from(WALL + mech_d / 2 + 24) {
            b.stand(mech, mech_a, f32::from(y), mech_o, 0, false);
        }
    }

    let want_chimneys = opts.chimneys || matches!(site.roof_override(), RoofOverride::Cornice) && choices.cladding.wood_bulkhead;
    if want_chimneys && plan.d >= 360 {
        let chimney = b.part("chimney".into(), |b| {
            b.put(Solid::new(kind(BRICK, colour(1, 5)), [-10, 10], [0, 58], [-16, 16]));
            b.put(Solid::new(kind(CONCRETE, grey(6)), [-12, 12], [56, 60], [-18, 18]).fine());
            for o in [-14, -4, 6] {
                b.put(Solid::new(kind(BRICK, colour(1, 3)), [-4, 4], [60, 74], [o, o + 8]).form(ROUND, 2, 0).fine().seen(0b11));
            }
        });
        b.stand(chimney, f32::from(plan.w - 22), f32::from(y), f32::from(plan.d) * 0.2, 0, false);
        b.stand(chimney, f32::from(plan.w - 22), f32::from(y), f32::from(plan.d) * 0.72, 0, false);
    }

    let vent = b.part("vent".into(), |b| {
        let zinc = kind(STEEL, grey(5));
        b.put(Solid::new(zinc, [-2, 2], [0, 22], [-2, 2]).form(ROUND, 0, 0).fine().seen(0b11));
        b.put(Solid::new(zinc, [-5, 5], [22, 28], [-5, 5]).form(ROUND, 0, 20).fine().seen(0b11));
    });
    let n_vents = if site.floors >= 4 { 9u32 } else if site.floors == 0 { 4 } else { 7 };
    let vent_o0 = if left_wing_wide >= 140 { 130 } else { (bulkhead_o[1] + 64).min(plan.d - 80) };
    let vent_span = (plan.d - 70 - vent_o0).max(20);
    for i in 0..n_vents {
        let (a, o) = (site.choice(200 + i), site.choice(300 + i));
        let va = f32::from(free[0]) + a * f32::from((free[1] - free[0]).max(8));
        let vo = f32::from(vent_o0) + o * f32::from(vent_span);
        // Keep vents clear of the bulkhead door swing and stairwell box.
        if va > f32::from(s0 - 16) && va < f32::from(s1 + 16) && vo >= f32::from(bulkhead_o[0] - 12) && vo <= f32::from(bulkhead_o[1] + 56) {
            continue;
        }
        b.stand(vent, va, f32::from(y), vo, 0, false);
    }

    if opts.tank && site.floors >= 2 && plan.w >= 320 && plan.d >= 460 {
        let tank = b.part("tank".into(), |b| {
            let (staves, timber) = (kind(WOOD, colour(1, 9)), kind(WOOD, grey(11)));
            for (a, o) in [(-26, -26), (20, -26), (-26, 20), (20, 20)] {
                b.put(Solid::new(timber, [a, a + 6], [0, 60], [o, o + 6]).fine().seen(0b111));
            }
            b.put(Solid::new(timber, [-34, 34], [58, 64], [-34, 34]).fine());
            b.put(Solid::new(staves, [-32, 32], [64, 130], [-32, 32]).form(ROUND, 0, 0).fine());
            for y in [70, 88, 106, 122] {
                b.put(Solid::new(timber, [-33, 33], [y, y + 2], [-33, 33]).form(ROUND, 0, 0).fine().seen(0b11));
            }
            b.put(Solid::new(kind(ROOFING, colour(1, 9)), [-36, 36], [130, 160], [-36, 36]).form(ROUND, 0, 6).fine());
        });
        if site.choice(400) < if plan.corner { 0.7 } else { 0.25 } {
            let ta = (f32::from(plan.w) - if s0 > 200 { 110.0 } else { 68.0 }).max(f32::from(s1 + 56));
            if ta < f32::from(plan.w - 44) {
                b.stand(tank, ta, f32::from(y), f32::from(plan.d) * 0.66, 0, false);
            }
        }
    }

    if (opts.hvac || site.floors >= 4) && plan.w >= 260 && plan.d >= 440 {
        let unit = b.part("roof hvac".into(), |b| {
            let metal = kind(STEEL, grey(5));
            let grille = kind(STEEL, grey(11));
            b.put(Solid::new(metal, [-28, 28], [0, 28], [-22, 22]).fine().seen(0b111));
            b.put(Solid::new(grille, [-22, 22], [6, 22], [-23, -22]).fine().seen(NEAREST));
            b.put(Solid::new(kind(STEEL, grey(4)), [-30, 30], [28, 30], [-24, 24]).fine().seen(0b111));
        });
        let at_a = if s0 > 180 { f32::from(WALL + 52) } else { f32::from(plan.w - 56) };
        let at_o = (f32::from(plan.d) * 0.24).max(60.0);
        b.stand(unit, at_a, f32::from(y), at_o, 0, false);
    }
}

/// Bit-identical legacy roof builder preserved strictly for `Site::is_legacy_edwardian()`.
fn legacy_roof(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site, opts: RoofOpts) {
    let y = plan.roof();
    let [s0, s1] = plan.stair;
    let wall = kind(WOOD, material_colour(p.trim));
    let (o0, o1) = (90, 300.min(plan.d - 40));
    b.put(Solid::new(wall, [s0 - 6, s1 + 6], [y, y + 44], [o0, o1]).form(SLOPE_O, 56, 0));
    b.put(Solid::new(p.roof, [s0 - 12, s1 + 12], [y + 42, y + 48], [o0 - 6, o1 + 8]).form(SLOPE_O, 58, 6).fine());
    b.put(Solid::new(0, [s0, s1], [y, y + 38], [o0 + 10, o1 - 6]).form(SLOPE_O, 52, 0));
    b.cut([s0, s0 + 40], [y - SLAB, y], [130.min(o1 - 30), 250.min(o1 - 10)]);
    let door = b.part("roof door".into(), |b| {
        b.put(Solid::new(p.trim, [-22, 22], [0, 84], [-1, 1]).fine().seen(0b11));
        b.put(Solid::new(0, [-19, 19], [2, 80], [-2, WALL + 4]).fine().seen(NEAR));
        b.put(Solid::new(p.accent, [-19, 19], [2, 80], [0, 4]).fine().seen(FAR));
        b.put(Solid::new(p.accent, [-57, -20], [2, 80], [-4, -1]).fine().seen(NEAR));
        b.put(Solid::new(p.gold, [-54, -52], [36, 42], [-6, -4]).fine().seen(NEAREST));
    });
    b.at(f32::from(plan.door()), f32::from(y), f32::from(o1), 4, |b| b.stand(door, 0.0, 0.0, 0.0, 0, false));
    let skylight = b.part("skylight".into(), |b| {
        b.put(Solid::new(kind(STEEL, grey(6)), [-26, 26], [0, 8], [-36, 36]).fine());
        b.put(Solid::new(PANE, [-24, 0], [8, 10], [-34, 34]).form(SLOPE_A, 14, 2).fine().seen(NEAR));
        b.put(Solid::new(PANE, [0, 24], [8, 24], [-34, 34]).form(SLOPE_A, -14, 2).fine().seen(NEAR));
        b.put(Solid::new(kind(STEEL, grey(6)), [-1, 1], [22, 26], [-35, 35]).fine().seen(0b11));
    });
    let free = if s0 > 200 { [150, s0 - 50] } else { [s1 + 20, (plan.w - 40).max(s1 + 24)] };
    b.stand(skylight, if s0 > 200 { f32::from(s0) * 0.5 } else { f32::from(plan.door()) }, f32::from(y), f32::from(plan.d) * if s0 > 200 { 0.55 } else { 0.72 }, 0, false);
    if opts.chimneys {
        let chimney = b.part("chimney".into(), |b| {
            b.put(Solid::new(kind(BRICK, colour(1, 5)), [-10, 10], [0, 58], [-16, 16]));
            b.put(Solid::new(kind(CONCRETE, grey(6)), [-12, 12], [56, 60], [-18, 18]).fine());
            for o in [-14, -4, 6] {
                b.put(Solid::new(kind(BRICK, colour(1, 3)), [-4, 4], [60, 74], [o, o + 8]).form(ROUND, 2, 0).fine().seen(0b11));
            }
        });
        b.stand(chimney, f32::from(plan.w - 22), f32::from(y), f32::from(plan.d) * 0.2, 0, false);
        b.stand(chimney, f32::from(plan.w - 22), f32::from(y), f32::from(plan.d) * 0.72, 0, false);
    }
    let vent = b.part("vent".into(), |b| {
        let zinc = kind(STEEL, grey(5));
        b.put(Solid::new(zinc, [-2, 2], [0, 22], [-2, 2]).form(ROUND, 0, 0).fine().seen(0b11));
        b.put(Solid::new(zinc, [-5, 5], [22, 28], [-5, 5]).form(ROUND, 0, 20).fine().seen(0b11));
    });
    for i in 0..7u32 {
        let (a, o) = (site.choice(200 + i), site.choice(300 + i));
        let from = if s0 > 200 { 150 } else { 460.min(plan.d - 80) };
        let span_o = (plan.d - 70 - from).max(20);
        b.stand(vent, f32::from(free[0]) + a * f32::from(free[1] - free[0]), f32::from(y), f32::from(from) + o * f32::from(span_o), 0, false);
    }
    if opts.tank {
        let tank = b.part("tank".into(), |b| {
            let (staves, timber) = (kind(WOOD, colour(1, 9)), kind(WOOD, grey(11)));
            for (a, o) in [(-26, -26), (20, -26), (-26, 20), (20, 20)] {
                b.put(Solid::new(timber, [a, a + 6], [0, 60], [o, o + 6]).fine().seen(0b111));
            }
            b.put(Solid::new(timber, [-34, 34], [58, 64], [-34, 34]).fine());
            b.put(Solid::new(staves, [-32, 32], [64, 130], [-32, 32]).form(ROUND, 0, 0).fine());
            for y in [70, 88, 106, 122] {
                b.put(Solid::new(timber, [-33, 33], [y, y + 2], [-33, 33]).form(ROUND, 0, 0).fine().seen(0b11));
            }
            b.put(Solid::new(kind(ROOFING, colour(1, 9)), [-36, 36], [130, 160], [-36, 36]).form(ROUND, 0, 6).fine());
        });
        if site.choice(400) < if plan.corner { 0.7 } else { 0.25 } {
            b.stand(tank, f32::from(plan.w) - if s0 > 200 { 110.0 } else { 60.0 }, f32::from(y), f32::from(plan.d) * 0.66, 0, false);
        }
    }
    if opts.hvac && plan.w >= 260 && plan.d >= 440 {
        let unit = b.part("roof hvac".into(), |b| {
            let metal = kind(STEEL, grey(5));
            let grille = kind(STEEL, grey(11));
            b.put(Solid::new(metal, [-28, 28], [0, 28], [-22, 22]).fine().seen(0b111));
            b.put(Solid::new(grille, [-22, 22], [6, 22], [-23, -22]).fine().seen(NEAREST));
            b.put(Solid::new(kind(STEEL, grey(4)), [-30, 30], [28, 30], [-24, 24]).fine().seen(0b111));
        });
        let at_a = if s0 > 180 { f32::from(s0) * 0.5 } else { f32::from(plan.w) - 56.0 };
        b.stand(unit, at_a, f32::from(y), f32::from(plan.d) * 0.78, 0, false);
    }
}

/// Says what a house is clad in: the paint its boards are laid under (`House::boards`), and for a `BRICK` body the skin
/// of its variation where a tuning asks for one.
pub fn clad_body(house: &mut House, body: Kind, brick_wear: bool) {
    house.boards = match material_colour(body) {
        painted @ 1.. if body & 15 == Kind::from(WOOD) => painted,
        _ => NO_BOARDS,
    };
    if brick_wear && body & 15 == Kind::from(BRICK) {
        let t = super::tuning::active();
        // How light one brick is beside the next the page draws, at the size of a brick (`wallDetail`). In the world's cells a
        // run of 40 cm is the least there is, and one in ten of another tone was a wall with holes in it (#2580): only where a
        // tuning asks for it.
        if t.brick_wear_pct < 1.0 {
            return;
        }
        let c0 = t.brick_wear_pct.round().clamp(0.0, 80.0) as u8;
        let alt = kind(BRICK, subtle_brick_alt(material_colour(body)));
        house.skins.push(Skin { of: body, to: [alt; 3], chance: [c0, c0 / 3, 0] });
    }
}

/// Computes the lot excavation elevation strictly below both every interior ground floor AND the lowest sidewalk knot
/// around all four sides of the lot (and safely above `shell`'s `foot = -80`). Keeps `bay/query.rs::tread_ground`
/// strictly underground on sloped hills so raw terrain/subsurface never overwrites downhill exterior walls or creates
/// alternating curb stripes under sloped shopfronts.
pub fn dig_level(site: &Site, lowest_floor: i16) -> i16 {
    let min_site_q = [
        site.ground_between(FRONT, 0.0, f32::from(site.width))[0],
        site.ground_between(BACK, 0.0, f32::from(site.width))[0],
        site.ground_between(LEFT, 0.0, f32::from(site.depth))[0],
        site.ground_between(RIGHT, 0.0, f32::from(site.depth))[0],
    ]
    .into_iter()
    .fold(f32::INFINITY, f32::min)
    .floor() as i16;
    lowest_floor.min(min_site_q).min(0).clamp(-56, 0)
}

/// The most that `finish_house` lets one of the row houses pave round its lot, on the left, front, right and back.
pub(super) const MOST_CLEARED: [i16; 4] = [72, 100, 72, 48];

/// Digs the lot footprint and finalises the [`House`].
pub fn finish_house(mut b: Builder, site: &Site, plan: &Plan, right: bool, lowest_floor: i16, front_clear: i16, side_clear: i16) -> House {
    let (w, d) = (plan.w, plan.d);
    b.house.digs.push(Dig { lo: [0, 0], hi: [w, d], y: lowest_floor - 8 });
    let front_c = if site.on_street(FRONT) && !plan.seam_on(FRONT) { front_clear } else { 0 };
    let left_c = if plan.seam_on(LEFT) { 0 } else if plan.corner { side_clear } else { 8 };
    let right_c = if plan.seam_on(RIGHT) { 0 } else if plan.right_street { side_clear } else if plan.yard_on(RIGHT) { 8 } else { 0 };
    let back_c = if plan.seam_on(BACK) { 0 } else if plan.back_street || plan.yard_on(BACK) { 48 } else { 0 };
    b.house.let_out = site.let_out();
    // `site` was mirrored when `right == true`; restore unmirrored lot coordinates for `House::apron_ground/streets`.
    let orig = if right { site.mirrored() } else { site.clone() };
    b.done(
        &orig,
        if right { [right_c, front_c, left_c, back_c] } else { [left_c, front_c, right_c, back_c] },
    )
}

/// Clips anything that would project sideways past non-street party walls (preserving sibling wing seams).
pub fn clip_party_overhangs(b: &mut Builder, plan: &Plan, top_margin: i16) {
    let y = [plan.first() - 60, plan.top() + top_margin];
    if !plan.corner && !plan.seam_on(LEFT) {
        b.cut([-60, 0], y, [-90, 4]);
        if !plan.right_street && !plan.seam_on(RIGHT) {
            b.cut([plan.w, plan.w + 60], y, [-90, 4]);
        }
    } else if plan.wing_seams != 0 && !plan.right_street && !plan.seam_on(RIGHT) {
        b.cut([plan.w, plan.w + 60], y, [-90, 4]);
    }
}

/// Computes evenly spaced window centers in `[from, to]` avoiding the stair zone `[s0 - 8, s1 + 8]` when
/// `exclude_stair` is set, and optionally including `door`.
pub fn window_centers_in(from: i16, to: i16, target_spacing: i16) -> Vec<i16> {
    let span = to - from;
    if span < 56 {
        return Vec::new();
    }
    let n = ((f32::from(span) / f32::from(target_spacing.max(48))).round() as i16).max(1);
    (0..n).map(|i| from + (i32::from(span) * i32::from(2 * i + 1) / i32::from(2 * n)) as i16).collect()
}

/// Where the shop steps down from its first hall to its second (Edwardian corner shops).
pub fn split(plan: &Plan) -> i16 {
    let from = if plan.corner { CUT + 10 } else { WALL };
    from + (plan.stair[0] - PARTITION - from) / 3
}

/// The shop's windows along a street: three to a front, each as low as its hall and the pavement let it be.
pub fn displays(plan: &Plan, site: &Site, side: usize) -> [Display; 3] {
    let from = if plan.corner { CUT + 10 } else { 12 };
    let module = (plan.stair[0] - PARTITION - from) / 3;
    [0, 1, 2].map(|i| {
        let at = from + i * module;
        let floor = if side == FRONT && i > 0 { plan.hall } else { plan.shop };
        let [low, high] = site.ground_between(side, f32::from(at), f32::from(at + module));
        Display { at, w: module - 12, mid: at + module / 2, sill: (floor + 16).max(round4(high) + 16), floor, foot: round4(low) - 12 }
    })
}

/// The rail between a shop's plate glass and the small lights over it.
pub fn shop_bar(plan: &Plan) -> i16 {
    plan.first() - CORBEL - 68
}

/// The garage's floor and how high its door is, where a side street has room for one. (Its middle is 90 from the back.)
pub fn garage_at(plan: &Plan, site: &Site) -> Option<[i16; 2]> {
    let floor = round4(site.ground(LEFT, f32::from(plan.d - 90)) + 1.0);
    let h = (plan.first() - CORBEL - 8 - floor).min(88);
    (h >= 72).then_some([floor, h])
}

/// Whether a corner lot qualifies for an octagonal projecting corner turret (`BayExtra::Turret`).
pub const fn wants_corner_turret(site: &Site, choices: &HouseChoices, w: i16, d: i16, corner: bool) -> bool {
    matches!(choices.bay.extra, BayExtra::Turret) && corner && site.floors >= 1 && w >= 260 && d >= 260
}

/// Trade-aware stair layout: puts the residential stair hall cleanly at one edge on narrow retail/café lots (`w < 360`)
/// so the remaining frontage forms one unified storefront with real display glass instead of 3 adjacent doorways.
/// Also keeps the stair hall clear of a corner turret (`[0..116]`) when `BayExtra::Turret` is active on a corner lot.
pub fn layout_stair_for(site: &Site, choices: &HouseChoices, w: i16, d: i16, corner: bool) -> (i16, [i16; 2]) {
    let side_entry = choices.ground.prefer_side_stair;
    let trade = choices.ground.trade;
    let commercial = matches!(trade, HouseTrade::Grocery | HouseTrade::Cafe);
    let mut door = if w < 310 || (commercial && w < 360) || (side_entry && w < 520) {
        52.min(w / 2)
    } else if corner && w >= 560 {
        // Leave > 330 q on the left for `corner_flat` and >= 100 q on the right for `through_flat`.
        (w * 5 / 8).clamp(390, w - 156)
    } else if side_entry {
        // Wide mid-block modern flat: recessed side entry on the left third so both flanks fit flats + garages.
        200.min(w - 156)
    } else {
        w / 2
    };
    if wants_corner_turret(site, choices, w, d, corner) && door < 168 {
        door = (w - 56).max(168).min(w - WALL - 42);
    }
    let s0 = (door - 40).max(WALL + 2);
    let s1 = (s0 + 80).min(w - WALL - 2);
    ((s0 + s1) / 2, [s0, s1])
}

/// One upper-storey flat window bay placement along a street elevation.
#[derive(Clone, Copy)]
pub struct UpperWinSpec {
    pub at: i16,
    pub w: i16,
    pub panes: i16,
    pub paired: bool,
}

/// Planned upper-storey rhythm, window openings, and optional projecting bays (canted, square, round, or corner turret).
#[derive(Clone)]
pub struct UpperLayout {
    pub front: Rhythm,
    pub side: Rhythm,
    pub front_wins: Vec<UpperWinSpec>,
    pub side_wins: Vec<UpperWinSpec>,
    pub bay: Bay,
    pub square_bay: SquareBay,
    pub round_bay: RoundBay,
    pub bay_mode: EffectiveBay,
    pub win_mode: EffectiveWin,
    pub has_turret: bool,
}

fn grouped_wing_specs(span: [i16; 2], split_corner: bool) -> Vec<UpperWinSpec> {
    let wide = span[1] - span[0];
    if wide < 76 {
        return Vec::new();
    }
    if split_corner && wide > 330 {
        let mut out = grouped_wing_specs([span[0], 234], false);
        out.extend(grouped_wing_specs([246, span[1]], false));
        return out;
    }
    let n = ((f32::from(wide) / 168.0).round() as i16).clamp(1, 3);
    let cell = wide / n;
    (0..n)
        .map(|i| {
            let at = span[0] + (i32::from(wide) * i32::from(2 * i + 1) / i32::from(2 * n)) as i16;
            let w = (cell - 32).clamp(64, 108) & !1;
            let panes = if w >= 84 { 3 } else { 2 };
            UpperWinSpec { at, w, panes, paired: false }
        })
        .collect()
}

fn ribbon_wing_specs(span: [i16; 2], split_corner: bool) -> Vec<UpperWinSpec> {
    let wide = span[1] - span[0];
    if wide < 72 {
        return Vec::new();
    }
    if split_corner && wide > 330 {
        let mut out = ribbon_wing_specs([span[0], 234], false);
        out.extend(ribbon_wing_specs([246, span[1]], false));
        return out;
    }
    let n = if wide >= 340 { 2 } else { 1 };
    let cell = wide / n;
    (0..n)
        .map(|i| {
            let at = span[0] + (i32::from(wide) * i32::from(2 * i + 1) / i32::from(2 * n)) as i16;
            let w = (cell - 20).clamp(80, 224) & !1;
            let panes = (w / 46).clamp(2, 5);
            UpperWinSpec { at, w, panes, paired: false }
        })
        .collect()
}

fn sash_wing_specs(span: [i16; 2], allow_paired: bool) -> Vec<UpperWinSpec> {
    let spacing = if allow_paired { 156 } else { 128 };
    let centers = window_centers_in(span[0] + 8, span[1] - 8, spacing);
    if centers.is_empty() {
        return Vec::new();
    }
    let bay_w = (span[1] - span[0] - 16) / centers.len() as i16;
    centers
        .into_iter()
        .map(|at| {
            let paired = allow_paired && bay_w >= 112;
            let w = if paired {
                66.min(bay_w - 28)
            } else if allow_paired {
                38.min((bay_w - 18).max(28))
            } else {
                36.min((bay_w - 18).max(26))
            };
            UpperWinSpec { at, w: w & !1, panes: 1, paired }
        })
        .collect()
}

fn wing_bays(span: [i16; 2], split_corner: bool) -> (Vec<i16>, Vec<i16>) {
    let wide = span[1] - span[0];
    if wide < 110 {
        return (Vec::new(), if wide >= 56 { vec![(span[0] + span[1]) / 2] } else { Vec::new() });
    }
    if split_corner && wide > 330 {
        let (mut b0, mut w0) = wing_bays([span[0], 234], false);
        let (b1, w1) = wing_bays([246, span[1]], false);
        b0.extend(b1);
        w0.extend(w1);
        return (b0, w0);
    }
    if wide >= 270 {
        let mid = (span[0] + span[1]) / 2;
        let left_b = span[0] + wide / 4;
        let right_b = span[1] - wide / 4;
        (vec![left_b, right_b], vec![mid])
    } else {
        (vec![(span[0] + span[1]) / 2], Vec::new())
    }
}

/// The sashes of a wall on a side street: as wide as a front room's, every third one a pair.
fn flank_sashes(span: [i16; 2], mode: EffectiveWin) -> Vec<UpperWinSpec> {
    let single = if mode == EffectiveWin::RecessedSash { 46 } else { 44 };
    window_centers_in(span[0], span[1], 118)
        .into_iter()
        .enumerate()
        .map(|(i, at)| {
            let paired = mode == EffectiveWin::RecessedSash && i % 3 == 1;
            UpperWinSpec { at, w: if paired { 70 } else { single }, panes: 1, paired }
        })
        .collect()
}

/// Bays and windows by turns along the whole of a side street, however long it is.
fn flank_bays(span: [i16; 2]) -> (Vec<i16>, Vec<i16>) {
    let wide = span[1] - span[0];
    if wide < 420 {
        return wing_bays(span, false);
    }
    // A window, then a bay and a window for each piece of the wall.
    let n = ((wide - 60) / 230).max(1);
    let at = |k: i16| span[0] + 30 + (i32::from(wide - 60) * i32::from(k) / i32::from(2 * n)) as i16;
    ((0..n).map(|i| at(2 * i + 1)).collect(), (0..=n).map(|i| at(2 * i)).collect())
}

fn win_markers(wins: &[UpperWinSpec], win_mode: EffectiveWin) -> Vec<i16> {
    let mut out = Vec::new();
    for s in wins {
        match win_mode {
            EffectiveWin::Ribbon => {
                let steps = (s.w / 44).max(1);
                for i in 0..=steps {
                    out.push(s.at - s.w / 2 + 16 + i * (s.w - 32).max(0) / steps);
                }
            }
            EffectiveWin::Grouped => {
                out.push(s.at);
                if s.w >= 80 {
                    out.push(s.at - s.w / 2 + 24);
                    out.push(s.at + s.w / 2 - 24);
                }
            }
            _ => out.push(s.at),
        }
    }
    out
}

/// Plans upper-storey bays and window openings honoring resolved per-slot [`HouseChoices`].
pub fn plan_upper_layout(site: &Site, choices: &HouseChoices, w: i16, d: i16, corner: bool, stair: [i16; 2], door: i16) -> UpperLayout {
    let bay_mode = choices.bay.mode;
    let win_mode = choices.window.mode;
    let has_turret = wants_corner_turret(site, choices, w, d, corner) && stair[0] >= 120;
    let turret_clear = if has_turret { 116 } else { WALL };
    let left_span = [turret_clear, stair[0] - PARTITION];
    let right_span = [stair[1] + PARTITION, w - WALL];

    if bay_mode == EffectiveBay::None {
        let mut front_wins = Vec::new();
        if site.extras.bay_cols > 0 && w >= 160 {
            // Explicit VLM / data-driven window column rhythm across the full front facade.
            let n = i16::from(site.extras.bay_cols.clamp(1, 8));
            let lo = turret_clear.max(WALL + 18);
            let hi = w - WALL - 18;
            let span = (hi - lo).max(40);
            let cell = span / n;
            for i in 0..n {
                let at = lo + (i32::from(span) * i32::from(2 * i + 1) / i32::from(2 * n)) as i16;
                let spec = if choices.window.extra == WindowExtra::Tripartite {
                    let ww = (cell - 22).clamp(64, 108) & !1;
                    UpperWinSpec { at, w: ww, panes: 3, paired: false }
                } else {
                    match win_mode {
                        EffectiveWin::Ribbon => {
                            let ww = (cell - 20).clamp(64, 200) & !1;
                            UpperWinSpec { at, w: ww, panes: (ww / 44).clamp(2, 5), paired: false }
                        }
                        EffectiveWin::Grouped => {
                            let ww = (cell - 28).clamp(52, 104) & !1;
                            UpperWinSpec { at, w: ww, panes: if ww >= 82 { 3 } else { 2 }, paired: false }
                        }
                        EffectiveWin::RecessedSash => {
                            let paired = cell >= 116;
                            let ww = if paired { 66.min(cell - 28) } else { 40.min((cell - 20).max(28)) } & !1;
                            UpperWinSpec { at, w: ww, panes: 1, paired }
                        }
                        EffectiveWin::EdwardianSash | EffectiveWin::VictorianSash => {
                            let ww = 38.min((cell - 20).max(26)) & !1;
                            UpperWinSpec { at, w: ww, panes: 1, paired: false }
                        }
                    }
                };
                front_wins.push(spec);
            }
        } else {
            for (span, is_corner_wing) in [(left_span, corner && !has_turret), (right_span, false)] {
                if span[1] - span[0] >= 80 {
                    if choices.window.extra == WindowExtra::Tripartite {
                        front_wins.extend(grouped_wing_specs(span, is_corner_wing));
                    } else {
                        match win_mode {
                            EffectiveWin::Ribbon => front_wins.extend(ribbon_wing_specs(span, is_corner_wing)),
                            EffectiveWin::Grouped => front_wins.extend(grouped_wing_specs(span, is_corner_wing)),
                            EffectiveWin::RecessedSash => front_wins.extend(sash_wing_specs(span, true)),
                            EffectiveWin::EdwardianSash | EffectiveWin::VictorianSash => front_wins.extend(sash_wing_specs(span, false)),
                        }
                    }
                }
            }
            let door_spec = match win_mode {
                EffectiveWin::Ribbon => UpperWinSpec { at: door, w: 56, panes: 2, paired: false },
                EffectiveWin::Grouped => UpperWinSpec { at: door, w: 54, panes: 2, paired: false },
                EffectiveWin::VictorianSash => UpperWinSpec { at: door, w: 32, panes: 1, paired: false },
                EffectiveWin::EdwardianSash => UpperWinSpec { at: door, w: 40, panes: 1, paired: false },
                EffectiveWin::RecessedSash => UpperWinSpec { at: door, w: 38, panes: 1, paired: false },
            };
            front_wins.push(door_spec);
            front_wins.sort_unstable_by_key(|s| s.at);
        }

        let side_lo = if has_turret { 116 } else { 24 };
        let side_wins = if corner {
            match win_mode {
                EffectiveWin::Ribbon => ribbon_wing_specs([side_lo, d - 24], false),
                EffectiveWin::Grouped => grouped_wing_specs([side_lo, d - 24], false),
                _ => flank_sashes([side_lo, d - 24], win_mode),
            }
        } else {
            Vec::new()
        };

        let front = Rhythm { windows: win_markers(&front_wins, win_mode), bays: Vec::new() };
        let side = Rhythm { windows: win_markers(&side_wins, win_mode), bays: Vec::new() };
        return UpperLayout {
            front,
            side,
            front_wins,
            side_wins,
            bay: BAY,
            square_bay: SquareBay { w: BAY.w, out: 34 },
            round_bay: RoundBay { w: BAY.w, out: BAY.out },
            bay_mode,
            win_mode,
            has_turret,
        };
    }

    // Full-width twin side-by-side bays (`ORN_TWIN_BAYS` or classic 6..10 m San Francisco Victorian flats):
    // upper bays span cleanly over both the parlor and side stair entrance hall, matching real twin-bay fronts.
    let want_twin = !has_turret
        && (choices.bay.twin_bays || (choices.bay.auto_twin_narrow && !corner && (232..=390).contains(&w)))
        && w >= 220
        && w <= 420;
    let (mut front_bays, mut flat_a, min_bay_wing) = if want_twin {
        let span = w - 2 * WALL - 16;
        let each = span / 2;
        let left_b = WALL + 8 + each / 2;
        let right_b = w - WALL - 8 - each / 2;
        (vec![left_b, right_b], Vec::new(), each)
    } else {
        // Canted, Square, or Round bay facade rhythm across the flanks, keeping a flat window over the stair door.
        let (mut fb, mut fa) = (Vec::new(), vec![door]);
        let mut mbw = 124i16;
        for (span, is_corner_wing) in [(left_span, corner && !has_turret), (right_span, false)] {
            if span[1] - span[0] >= 100 {
                let (wb, ww) = wing_bays(span, is_corner_wing);
                if !wb.is_empty() {
                    mbw = mbw.min((span[1] - span[0]) / wb.len() as i16);
                }
                fb.extend(wb);
                fa.extend(ww);
            }
        }
        (fb, fa, mbw)
    };
    front_bays.sort_unstable();
    flat_a.sort_unstable();
    let base_bay_w = (min_bay_wing - 12).clamp(96, 124) & !3;
    let base_bay_out = if base_bay_w < 106 { 26 } else if base_bay_w < 114 { 32 } else { 36 };
    let base_sq_out = if base_bay_w < 106 { 24 } else if base_bay_w < 114 { 28 } else { 34 };
    let t = super::tuning::active();
    let (bay, square_bay, round_bay) = if t.is_default() {
        (
            Bay { w: base_bay_w, out: base_bay_out },
            SquareBay { w: base_bay_w, out: base_sq_out },
            RoundBay { w: base_bay_w, out: base_bay_out },
        )
    } else {
        let max_w = (min_bay_wing - 8).clamp(96, 156) & !3;
        let bay_w = HouseTuning::scale_q4(base_bay_w, t.bay_w_scale, 84, max_w.max(84));
        let max_out = (bay_w / 2 - 14).clamp(16, 56);
        let bay_out = HouseTuning::scale_i16(base_bay_out, t.bay_out_scale, 16, max_out);
        let sq_out = HouseTuning::scale_i16(base_sq_out, t.bay_out_scale, 14, max_out);
        (
            Bay { w: bay_w, out: bay_out },
            SquareBay { w: bay_w, out: sq_out },
            RoundBay { w: bay_w, out: bay_out },
        )
    };
    let flat_spec = |at: i16| match win_mode {
        EffectiveWin::Ribbon => UpperWinSpec { at, w: 56, panes: 2, paired: false },
        EffectiveWin::Grouped => UpperWinSpec { at, w: 52, panes: 2, paired: false },
        EffectiveWin::VictorianSash => UpperWinSpec { at, w: 32, panes: 1, paired: false },
        EffectiveWin::RecessedSash => UpperWinSpec { at, w: 38, panes: 1, paired: false },
        EffectiveWin::EdwardianSash => UpperWinSpec { at, w: 40, panes: 1, paired: false },
    };
    let front_wins: Vec<UpperWinSpec> = flat_a.iter().copied().map(flat_spec).collect();

    let (side_bays, side_wins) = if corner {
        let (sb, sw) = flank_bays([if has_turret { 116 } else { 40 }, d - 40]);
        (sb, sw.into_iter().map(flat_spec).collect())
    } else {
        (Vec::new(), Vec::new())
    };
    let front = Rhythm { windows: win_markers(&front_wins, win_mode), bays: front_bays };
    let side = Rhythm { windows: win_markers(&side_wins, win_mode), bays: side_bays };
    UpperLayout { front, side, front_wins, side_wins, bay, square_bay, round_bay, bay_mode, win_mode, has_turret }
}

/// Emits one upper-storey window part according to [`EffectiveWin`] and optional `arched` / `tripartite` ornament.
#[allow(clippy::too_many_arguments)]
pub fn build_window_part_orn(
    b: &mut Builder,
    p: &Paint,
    mode: EffectiveWin,
    w: i16,
    h: i16,
    panes: i16,
    paired: bool,
    arched: bool,
    tripartite: bool,
    dress: u8,
) -> u16 {
    if tripartite && w >= 60 {
        return tripartite_window(b, p, w, h, arched, dress);
    }
    if arched && matches!(mode, EffectiveWin::RecessedSash | EffectiveWin::EdwardianSash | EffectiveWin::Grouped) {
        return arched_sash_window(b, p, w, h, paired, dress);
    }
    match mode {
        EffectiveWin::EdwardianSash => window(b, p, w, h, dress),
        EffectiveWin::RecessedSash => recessed_sash_window(b, p, w, h, paired, dress),
        EffectiveWin::VictorianSash => victorian_sash_window(b, p, w, h, dress),
        EffectiveWin::Grouped => grouped_window(b, p, w, h, panes.max(2), dress),
        EffectiveWin::Ribbon => ribbon_window(b, p, w, h, panes.max(2), dress),
    }
}

/// Builds upper-storey windows, projecting bays (canted or square), stringcourses, and optional fire escape.
/// No-ops cleanly on single-storey (`floors == 0`) buildings.
#[allow(clippy::too_many_arguments)]
pub fn build_upper_layout(
    b: &mut Builder,
    p: &Paint,
    plan: &Plan,
    site: &Site,
    layout: &UpperLayout,
    choices: &HouseChoices,
    bay_wall: Kind,
    seed_base: u32,
) {
    let floors = &plan.floors;
    if floors.len() < 2 {
        return;
    }
    let (base_sill, base_high) = match layout.win_mode {
        EffectiveWin::Ribbon => (36, 52),
        EffectiveWin::Grouped => (28, 64),
        EffectiveWin::VictorianSash => (22, 74),
        EffectiveWin::RecessedSash => (24, 72),
        EffectiveWin::EdwardianSash => (26, 68),
    };
    let t = super::tuning::active();
    let (sill, high) = if t.is_default() {
        (base_sill, base_high)
    } else {
        (
            (base_sill + t.sill_offset_q.round() as i16).clamp(12, 52),
            HouseTuning::scale_i16(base_high, t.win_h_scale, 32, 96),
        )
    };
    let dress = |side: usize, k: usize, n: usize, i: usize| {
        (site.choice((side * 1000 + k * 79 + n * 19 + i * 7) as u32 + seed_base) * 32.0) as u8
    };
    let win_mode = layout.win_mode;
    let arched = choices.window.arched_lintels;
    let tripartite = choices.window.extra == WindowExtra::Tripartite;
    let has_balconies = choices.trim.balconies;
    let fe_pos = fire_escape_pos(plan, site, choices, layout);
    let has_pilasters = choices.trim.pilasters;
    let has_spandrels = choices.trim.spandrel_panels;
    let secondary_courtyard = site.extras.has(ORN_SECONDARY_WING) && site.streets == 0;

    for (side, rhythm, wins) in [(0usize, &layout.front, &layout.front_wins), (1, &layout.side, &layout.side_wins)] {
        if side == 0 && plan.seam_on(FRONT) {
            continue;
        }
        if side == 1 && ((!plan.corner && !secondary_courtyard) || plan.seam_on(LEFT)) {
            continue;
        }
        let turn = [0, 6][side];
        let place = |v: i16| if side == 0 { (f32::from(v), 0.0) } else { (0.0, f32::from(v)) };

        for (k, &v) in rhythm.bays.iter().enumerate() {
            let (a, o) = place(v);
            match layout.bay_mode {
                EffectiveBay::Canted => {
                    if choices.bay.victorian_bay_trim {
                        b.at(a, 0.0, o, turn, |b| {
                            build_victorian_bay(&layout.bay, b, p, floors, sill, high, |n, i| dress(side, k, n, i));
                        });
                    } else {
                        b.at(a, 0.0, o, turn, |b| {
                            layout.bay.build_custom(
                                b,
                                p,
                                floors,
                                sill,
                                high,
                                bay_wall,
                                |b, p, w, h, d| build_window_part_orn(b, p, win_mode, w, h, 2, false, arched, false, d),
                                |n, i| dress(side, k, n, i),
                            );
                        });
                    }
                }
                EffectiveBay::Square => {
                    b.at(a, 0.0, o, turn, |b| {
                        let side_mode = match win_mode {
                            EffectiveWin::VictorianSash => EffectiveWin::VictorianSash,
                            EffectiveWin::RecessedSash => EffectiveWin::RecessedSash,
                            _ => EffectiveWin::EdwardianSash,
                        };
                        layout.square_bay.build(
                            b,
                            p,
                            floors,
                            sill,
                            high,
                            bay_wall,
                            |b, p, w, h, d| {
                                let panes = if w >= 80 { 3 } else { 2 };
                                build_window_part_orn(b, p, win_mode, w, h, panes, w >= 60, arched, tripartite, d)
                            },
                            |b, p, w, h, d| build_window_part_orn(b, p, side_mode, w, h, 1, false, false, false, d),
                            |n, i| dress(side, k, n, i),
                        );
                    });
                }
                EffectiveBay::Round => {
                    b.at(a, 0.0, o, turn, |b| {
                        layout.round_bay.build(
                            b,
                            p,
                            floors,
                            sill,
                            high,
                            bay_wall,
                            |b, p, w, h, d| build_window_part_orn(b, p, win_mode, w, h, 2, false, arched, false, d),
                            |n, i| dress(side, k, n, i),
                        );
                    });
                }
                EffectiveBay::None => {}
            }
        }

        for (k, spec) in wins.iter().enumerate() {
            let (a, o) = place(spec.at);
            let win_w = if t.is_default() || (t.win_w_scale - 1.0).abs() < 1e-4 {
                spec.w
            } else {
                // Clamp scaled width to half the clearance to nearest neighbor so windows never overlap.
                let mut max_w = 112i16;
                if k > 0 {
                    max_w = max_w.min((spec.at - wins[k - 1].at - 14).max(20));
                }
                if k + 1 < wins.len() {
                    max_w = max_w.min((wins[k + 1].at - spec.at - 14).max(20));
                }
                HouseTuning::scale_i16(spec.w, t.win_w_scale, 20, max_w) & !1
            };
            for (n, pair) in floors.windows(2).enumerate() {
                let y = pair[0];
                let clear = (pair[1] - SLAB - y).max(56);
                let eff_sill = sill.min((clear - 44).max(16));
                let eff_high = high.min((clear - eff_sill - 10).max(28));
                let win = build_window_part_orn(b, p, win_mode, win_w, eff_high, spec.panes, spec.paired, arched, tripartite, dress(side, 20 + k, n, 0));
                b.at(a, f32::from(y + eff_sill), o, turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                // Shallow wrought-iron Juliet balcony (`ORN2_BALCONY`) on flat upper windows clear of fire escapes.
                let clear_of_fe = side != 0 || fe_pos.is_none_or(|fp| (spec.at - fp).abs() > 54);
                if has_balconies && clear_of_fe && win_w >= 32 {
                    let balc = juliet_balcony(b, p, win_w);
                    b.at(a, f32::from(y + eff_sill), o, turn, |b| b.stand(balc, 0.0, 0.0, 0.0, 0, false));
                }
                // Ornamental stone/terracotta spandrel panels between vertically stacked upper windows.
                if has_spandrels && n + 2 < floors.len() {
                    let sp_y = pair[1] - 12;
                    let sp = panel(b, p.trim, p.shade, (win_w + 6).min(88), 22);
                    b.at(a, f32::from(sp_y), o, turn, |b| b.stand(sp, 0.0, 0.0, 0.0, 0, false));
                }
            }
        }

        // Full-height stone/terracotta classical pilasters framing brick/stucco window columns (`ORN_PILASTERS`).
        if has_pilasters && layout.bay_mode == EffectiveBay::None && !wins.is_empty() {
            let y0 = plan.first() - 18;
            let y1 = plan.top() - 28;
            if y1 - y0 >= 80 {
                let face_len = if side == 0 { plan.w } else { plan.d };
                let mut pil_pos: Vec<i16> = Vec::with_capacity(wins.len() + 2);
                pil_pos.push(8);
                for pair in wins.windows(2) {
                    let mid = (pair[0].at + pair[1].at) / 2;
                    let gap = pair[1].at - pair[0].at - (pair[0].w + pair[1].w) / 2;
                    if gap >= 22 {
                        pil_pos.push(mid);
                    }
                }
                pil_pos.push(face_len - 8);
                for pos in pil_pos {
                    let (pa, po) = place(pos);
                    b.at(pa, 0.0, po, turn, |b| {
                        // Pilaster shaft (`14 q` wide), plinth base, and capital block under the cornice.
                        b.put(Solid::new(p.trim, [-7, 7], [y0, y1], [-3, INTO]).fine().seen(ALL));
                        b.put(Solid::new(p.trim, [-9, 9], [y0, y0 + 12], [-5, INTO]).fine().seen(0b111));
                        b.put(Solid::new(p.trim, [-9, 9], [y1 - 12, y1], [-5, INTO]).fine().seen(0b111));
                        b.put(Solid::new(p.shade, [-4, 4], [y0 + 14, y1 - 14], [-4, -3]).fine().seen(NEAREST));
                    });
                }
            }
        }

        // Slot-resolved floor stringcourses on multi-storey walls.
        let long = if side == 0 { [0, plan.w] } else { [-plan.d, 0] };
        if t.floor_belt_scale >= 0.05 {
            match choices.trim.stringcourse {
                Stringcourse::EveryUpperFloor { h: h_band, out: base_out } => {
                    if floors.len() >= 3 {
                        let out = HouseTuning::scale_i16(base_out, t.floor_belt_scale, 1, 10);
                        for &y in &floors[1..floors.len() - 1] {
                            b.at(0.0, 0.0, 0.0, turn, |b| b.put(Solid::new(p.trim, long, [y - h_band, y], [-out, 3]).fine().seen(0b111)));
                        }
                    }
                }
                Stringcourse::TopFloorOnly => {
                    if floors.len() >= 3 {
                        let y = floors[floors.len() - 2];
                        let out = HouseTuning::scale_i16(2, t.floor_belt_scale, 1, 10);
                        b.at(0.0, 0.0, 0.0, turn, |b| b.put(Solid::new(p.trim, long, [y - 4, y], [-out, INTO]).fine().seen(0b111)));
                    }
                }
                Stringcourse::None => {}
            }
        }
    }

    // Secondary street sides (`RIGHT` when a 3-street corner, `BACK` on through-block / alley streets):
    // give every real street-facing wall authentic windows & stringcourses instead of blank bunker walls.
    let secondary_specs = |span_len: i16| -> Vec<UpperWinSpec> {
        match win_mode {
            EffectiveWin::Ribbon => ribbon_wing_specs([24, span_len - 24], false),
            EffectiveWin::Grouped => grouped_wing_specs([24, span_len - 24], false),
            _ => flank_sashes([24, span_len - 24], win_mode),
        }
    };
    if (plan.right_street || secondary_courtyard) && !plan.seam_on(RIGHT) {
        let right_wins = secondary_specs(plan.d);
        for (k, spec) in right_wins.iter().enumerate() {
            for (n, pair) in floors.windows(2).enumerate() {
                let y = pair[0];
                let clear = (pair[1] - SLAB - y).max(56);
                let eff_sill = sill.min((clear - 44).max(16));
                let eff_high = high.min((clear - eff_sill - 10).max(28));
                let win = build_window_part_orn(b, p, win_mode, spec.w, eff_high, spec.panes, spec.paired, arched, tripartite, dress(2, 20 + k, n, 0));
                b.at(f32::from(plan.w), f32::from(y + eff_sill), f32::from(spec.at), 2, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                if has_balconies && plan.right_street && spec.w >= 32 {
                    let balc = juliet_balcony(b, p, spec.w);
                    b.at(f32::from(plan.w), f32::from(y + eff_sill), f32::from(spec.at), 2, |b| b.stand(balc, 0.0, 0.0, 0.0, 0, false));
                }
            }
        }
        if choices.trim.stringcourse == Stringcourse::TopFloorOnly && floors.len() >= 3 && plan.right_street {
            let y = floors[floors.len() - 2];
            b.at(f32::from(plan.w), 0.0, 0.0, 2, |b| b.put(Solid::new(p.trim, [0, plan.d], [y - 4, y], [-2, INTO]).fine().seen(0b111)));
        }
    }
    if (plan.back_street || secondary_courtyard) && !plan.seam_on(BACK) {
        let back_wins = secondary_specs(plan.w);
        for (k, spec) in back_wins.iter().enumerate() {
            for (n, pair) in floors.windows(2).enumerate() {
                let y = pair[0];
                let clear = (pair[1] - SLAB - y).max(56);
                let eff_sill = sill.min((clear - 44).max(16));
                let eff_high = high.min((clear - eff_sill - 10).max(28));
                let win = build_window_part_orn(b, p, win_mode, spec.w, eff_high, spec.panes, spec.paired, arched, tripartite, dress(3, 20 + k, n, 0));
                b.at(f32::from(spec.at), f32::from(y + eff_sill), f32::from(plan.d), 4, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
            }
        }
        if choices.trim.stringcourse == Stringcourse::TopFloorOnly && floors.len() >= 3 && plan.back_street {
            let y = floors[floors.len() - 2];
            b.at(f32::from(plan.w), 0.0, f32::from(plan.d), 4, |b| b.put(Solid::new(p.trim, [0, plan.w], [y - 4, y], [-2, INTO]).fine().seen(0b111)));
        }
    }

    if layout.has_turret && !plan.seam_on(FRONT) && !plan.seam_on(LEFT) {
        build_corner_turret(b, p, plan, site, choices, bay_wall, sill, high);
    }

    build_fire_escape_if_needed(b, p, plan, site, choices, layout);
}

/// Octagonal projecting corner turret (`BayExtra::Turret`) for any multi-storey corner building,
/// honoring per-slot wall cladding, window mode, cornice crown, and capped by a conical slate spire.
#[allow(clippy::too_many_arguments)]
fn build_corner_turret(
    b: &mut Builder,
    p: &Paint,
    plan: &Plan,
    site: &Site,
    choices: &HouseChoices,
    bay_wall: Kind,
    sill: i16,
    high: i16,
) {
    let floors = &plan.floors;
    if floors.len() < 2 {
        return;
    }
    let (mid, ap) = TURRET;
    let c = f32::from(mid);
    let (first, top) = (plan.first(), plan.top());
    let ring = |kind: Kind, y: [i16; 2], e: i16| Solid::new(kind, [mid - ap - e, mid + ap + e], y, [mid - ap - e, mid + ap + e]).form(OCT, 0, 0);
    let sides: [(u8, [i16; 2]); 5] = [(0, [-32, 32]), (7, [-32, 32]), (6, [-32, 32]), (1, [-32, 26]), (5, [-26, 32])];
    b.put(ring(bay_wall, [first - SLAB, top + 6], 0).seen(FAR));
    for (turn, x) in sides.into_iter().filter(|(turn, _)| turn & 1 != 0) {
        b.at(c, 0.0, c, turn, |b| b.lattice(x, [-ap - 28, -ap + WALL + 2], [first - SLAB - 10, top + 6]));
    }
    b.cut([0, mid + 40], [first, plan.roof() - SLAB], [0, mid + 40]);
    let win_mode = choices.window.mode;
    let arched = choices.window.arched_lintels;
    for n in 0..floors.len() - 1 {
        let (low, ceiling) = (floors[n], floors[n + 1] - SLAB);
        let clear = (ceiling - low).max(60);
        let eff_sill = sill.min((clear - 44).max(16));
        let eff_high = high.min((clear - eff_sill - 10).max(28));
        b.put(ring(p.floor, [low - SLAB, low], 0).seen(NEAR));
        b.put(ring(kind(PLASTER, WHITE), [low - SLAB, low - SLAB + 4], 0).seen(NEAR));
        b.put(ring(0, [low, ceiling], -WALL).seen(NEAR));
        for (i, (turn, x)) in sides.into_iter().enumerate() {
            b.at(c, 0.0, c, turn, |b| {
                b.wall(bay_wall, x, [low, ceiling], [-ap, -ap + WALL], NEAR, 3);
                let dress = (site.choice((n * 10 + i) as u32 + 900) * 32.0) as u8;
                let (wide, a) = if i < 3 { (36, 0.0) } else { (24, if i == 3 { -10.0 } else { 10.0 }) };
                let win = build_window_part_orn(b, p, win_mode, wide, eff_high, 1, false, arched, false, dress);
                b.stand(win, a, f32::from(low + eff_sill), -f32::from(ap), 0, false);
                if eff_sill >= 16 {
                    let apron = panel(b, p.trim, p.accent, wide, (eff_sill - 11).max(8));
                    b.stand(apron, a, f32::from(low + 3), -f32::from(ap), 0, false);
                }
            });
        }
    }
    b.put(ring(bay_wall, [plan.roof() - SLAB, plan.roof()], 0).seen(NEAR));
    for &y in &floors[..floors.len() - 1] {
        b.put(ring(p.trim, [y - 8, y + 1], 2).form(OCT, 0, WALL + 2).fine());
        b.put(ring(p.trim, [y - 1, y + 2], 5).form(OCT, 0, WALL + 5).fine().seen(0b111));
        b.put(ring(p.shade, [y - 5, y - 3], 3).form(OCT, 0, WALL + 3).fine().seen(NEAREST));
        b.put(Solid::new(0, [WALL, mid + ap + 8], [y, y + 2], [WALL, mid + ap + 8]).fine().seen(NEAR));
        b.put(ring(p.floor, [y - 4, y], -WALL).seen(NEAR));
        b.put(Solid::new(p.floor, [CUT / 2, mid + ap + 8], [y - 4, y], [CUT / 2, mid + ap + 8]).seen(NEAR));
    }
    // Corbeled underside bowl cleanly transitioning into the street corner below.
    for (i, e) in [-2, -5, -9].into_iter().enumerate() {
        let y = first - SLAB - 3 * (i as i16 + 1);
        b.put(ring(if i == 0 { p.trim } else { p.shade }, [y, y + 3], e).fine().seen(0b111));
    }
    b.cut([CUT - 4, mid + ap + 8], [first - SLAB - 9, first - SLAB], [CUT - 4, mid + ap + 8]);
    // Drum, bracketed cornice crown, octagonal slate spire, and gold finial.
    b.put(ring(bay_wall, [plan.roof(), top], 0));
    for (kind, y, e, levels) in profile(b, p) {
        b.put(ring(kind, [top + y[0], top + y[1]], e).fine().seen(levels));
    }
    let br = bracket(b, p);
    for (turn, _) in sides {
        for x in [-20.0, 0.0, 20.0] {
            b.at(c, f32::from(top), c, turn, |b| b.stand(br, x, 0.0, -f32::from(ap), 0, false));
        }
    }
    let slate = kind(ROOFING, colour(10, 9));
    b.put(ring(slate, [top, top + 16], 22).form(OCT, 60, 0).fine());
    b.put(Solid::new(slate, [mid - 62, mid + 62], [top + 14, top + 92], [mid - 62, mid + 62]).form(OCT, 3, 0).fine());
    b.put(Solid::new(p.gold, [mid - 4, mid + 4], [top + 88, top + 96], [mid - 4, mid + 4]).form(ROUND, 0, 0).fine().seen(0b111));
    b.put(Solid::new(p.gold, [mid - 2, mid + 2], [top + 94, top + 122], [mid - 2, mid + 2]).form(ROUND, 0, 10).fine().seen(0b111));
}

/// Resolves the horizontal center of a front fire escape when enabled (`None` when disabled or blocked by bays).
fn fire_escape_pos(plan: &Plan, site: &Site, choices: &HouseChoices, layout: &UpperLayout) -> Option<i16> {
    if !has_fire_escape(choices, site, plan.w) || plan.floors.len() < 3 {
        return None;
    }
    let bay_half = layout.bay.w / 2 + 44;
    let clear_of_bays = |c: i16| layout.front.bays.iter().all(|&bay_a| (c - bay_a).abs() >= bay_half);
    layout
        .front_wins
        .iter()
        .map(|s| s.at)
        .filter(|&c| c >= 60 && c <= plan.w - 60 && clear_of_bays(c))
        .min_by_key(|&c| (c - plan.w / 2).abs())
        .or_else(|| {
            let d = plan.door();
            (d >= 52 && d <= plan.w - 52 && clear_of_bays(d)).then_some(d)
        })
}

/// Emits a wrought-iron street fire escape on qualifying multi-storey fronts (`w >= 9 m`, `floors >= 2`),
/// placed strictly at a flat window bay clear of any projecting bay windows.
pub fn build_fire_escape_if_needed(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site, choices: &HouseChoices, layout: &UpperLayout) {
    if let Some(pos) = fire_escape_pos(plan, site, choices, layout) {
        b.at(f32::from(pos), 0.0, 0.0, 0, |b| fire_escape(b, p, &plan.floors, 84));
    }
}

/// Builds the street roofline purely from resolved [`HouseChoices::roofline`] and [`HouseChoices::bay`].
pub fn build_roofline(
    b: &mut Builder,
    p: &Paint,
    plan: &Plan,
    layout: &UpperLayout,
    choices: &HouseChoices,
    bay_wall: Kind,
) {
    let roof = plan.roof();
    let top = plan.top();
    let bay_mode = layout.bay_mode;
    let square_bay = layout.square_bay;
    let round_bay = layout.round_bay;
    let has_bays = plan.floors.len() >= 2 && bay_mode != EffectiveBay::None;
    let rl = choices.roofline;
    let crown_from = if layout.has_turret { TURRET.0 + 40 } else { 0 };

    let cap_bay = |b: &mut Builder, cap: BayCapStyle| match (cap, bay_mode) {
        (BayCapStyle::Cornice, EffectiveBay::Canted) => plan.bay.cornice(b, p, top),
        (BayCapStyle::Cornice, EffectiveBay::Square) => square_bay.cornice(b, p, bay_wall, roof, top),
        (BayCapStyle::Cornice, EffectiveBay::Round) => round_bay.cornice(b, p, bay_wall, roof, top),
        (BayCapStyle::Parapet, EffectiveBay::Canted) => plan.bay.parapet_cap(b, p, bay_wall, roof, top),
        (BayCapStyle::Parapet, EffectiveBay::Square) => square_bay.parapet_cap(b, p, bay_wall, roof, top),
        (BayCapStyle::Parapet, EffectiveBay::Round) => round_bay.parapet_cap(b, p, bay_wall, roof, top),
        (BayCapStyle::FlatCoping, EffectiveBay::Canted) => plan.bay.flat_coping(b, p, bay_wall, roof, top),
        (BayCapStyle::FlatCoping, EffectiveBay::Square) => square_bay.flat_coping(b, p, bay_wall, roof, top),
        (BayCapStyle::FlatCoping, EffectiveBay::Round) => round_bay.flat_coping(b, p, bay_wall, roof, top),
        (_, EffectiveBay::None) => {}
    };

    let emit_all_bays = |b: &mut Builder, cap: BayCapStyle| {
        if !has_bays {
            return;
        }
        for (side, bays) in [(0usize, &plan.front.bays), (1, &plan.side.bays)] {
            if side == 1 && !plan.corner {
                continue;
            }
            let turn = [0, 6][side];
            for &pos in bays {
                let (a, o) = if side == 0 { (f32::from(pos), 0.0) } else { (0.0, f32::from(pos)) };
                b.at(a, 0.0, o, turn, |b| cap_bay(b, cap));
            }
        }
    };

    let emit_extra_brackets = |b: &mut Builder, span: [i16; 2], has_cornice: bool| {
        if !choices.trim.brackets {
            return;
        }
        if has_cornice {
            let corb = corbel_bracket(b, p);
            if span[1] - span[0] >= 80 {
                b.stand(corb, f32::from(span[0] + 10), f32::from(top), 0.0, 0, false);
                b.stand(corb, f32::from(span[1] - 10), f32::from(top), 0.0, 0, false);
            }
        } else {
            eave_brackets(b, p, span, top);
        }
    };

    if let Some(gable) = plan.gable {
        gable.build(b, p, plan.d);
        return;
    }
    if rl.crown == RoofCrown::GablePeak {
        let peak = (plan.w * 2 / 5).clamp(72, 120);
        peaked_gable_roof(b, p, plan.w, plan.d, roof, peak);
        if has_bays {
            for &pos in &plan.front.bays {
                b.at(f32::from(pos), 0.0, 0.0, 0, |b| match bay_mode {
                    EffectiveBay::Canted => plan.bay.flat_coping(b, p, bay_wall, roof - 2, roof + 4),
                    EffectiveBay::Square => square_bay.flat_coping(b, p, bay_wall, roof - 2, roof + 4),
                    EffectiveBay::Round => round_bay.flat_coping(b, p, bay_wall, roof - 2, roof + 4),
                    EffectiveBay::None => {}
                });
            }
        }
        return;
    }

    if rl.crown == RoofCrown::Mansard {
        mansard_roof(b, p, plan.w, plan.d, roof, plan.corner, plan.right_street, plan.back_street, plan.wing_seams);
        emit_all_bays(b, BayCapStyle::FlatCoping);
        party_coping(b, plan, p.roof);
        return;
    }

    if rl.inline_bay_caps {
        cornice(b, p, [crown_from, plan.w], top);
        emit_extra_brackets(b, [crown_from, plan.w], true);
        if has_bays {
            for &a in &plan.front.bays {
                b.at(f32::from(a), 0.0, 0.0, 0, |b| cap_bay(b, choices.bay.cap));
            }
        }
        if matches!(rl.crown, RoofCrown::Cornice { gabled_crest: true }) && !layout.has_turret {
            let crest_w = (plan.w / 2).clamp(112, 220);
            gabled_crest(b, p, f32::from(plan.w) * 0.5, crest_w, top, rl.crest_peak);
        }
        if plan.corner {
            b.at(0.0, 0.0, 0.0, 6, |b| {
                cornice(b, p, [-plan.d, -crown_from], top);
                emit_extra_brackets(b, [-plan.d, -crown_from], true);
            });
            if has_bays {
                for &o in &plan.side.bays {
                    b.at(0.0, 0.0, f32::from(o), 6, |b| cap_bay(b, choices.bay.cap));
                }
            }
        }
        if plan.right_street {
            b.at(f32::from(plan.w), 0.0, 0.0, 2, |b| cornice(b, p, [0, plan.d], top));
        }
        if plan.back_street {
            b.at(f32::from(plan.w), 0.0, f32::from(plan.d), 4, |b| cornice(b, p, [0, plan.w], top));
        }
        party_coping(b, plan, p.roof);
        return;
    }

    let is_cornice_crown = matches!(rl.crown, RoofCrown::HeavyCornice | RoofCrown::Cornice { .. } | RoofCrown::Pediment);
    let emit_wall_crown = |b: &mut Builder, span: [i16; 2], front: bool| {
        match rl.crown {
            RoofCrown::FlatCoping => {
                flat_coping(b, p, span, top);
                far_cap(b, p.trim, span, top, plan.w.min(plan.d));
            }
            RoofCrown::SteppedParapet { step } => {
                stepped_parapet(b, p, span, roof, plan.parapet, if front { step } else { 0 });
                if !front || step < 12 || plan.w < 240 {
                    far_cap(b, DECO_COPING, span, top, plan.w.min(plan.d));
                }
            }
            RoofCrown::HeavyCornice => heavy_cornice(b, p, span, top),
            RoofCrown::Pediment => {
                cornice(b, p, span, top);
                if front && !layout.has_turret && span[1] - span[0] >= 160 {
                    let ped_w = ((span[1] - span[0]) * 2 / 5).clamp(112, 224);
                    pediment_crown(b, p, f32::from(span[0] + span[1]) * 0.5, ped_w, top, 36);
                }
            }
            RoofCrown::TileEave => tile_eave(b, p, span, roof, plan.parapet),
            RoofCrown::ShapedParapet => shaped_parapet(b, p, span, roof, plan.parapet, front),
            RoofCrown::Cornice { .. } | RoofCrown::GablePeak | RoofCrown::Mansard => cornice(b, p, span, top),
        }
        if !matches!(rl.crown, RoofCrown::TileEave) {
            emit_extra_brackets(b, span, is_cornice_crown);
        }
    };
    emit_wall_crown(b, [crown_from, plan.w], true);
    if plan.corner {
        b.at(0.0, 0.0, 0.0, 6, |b| emit_wall_crown(b, [-plan.d, -crown_from], false));
    }
    if plan.right_street {
        b.at(f32::from(plan.w), 0.0, 0.0, 2, |b| emit_wall_crown(b, [0, plan.d], false));
    }
    if plan.back_street {
        b.at(f32::from(plan.w), 0.0, f32::from(plan.d), 4, |b| emit_wall_crown(b, [0, plan.w], false));
    }
    if rl.explicit_override {
        emit_all_bays(b, choices.bay.cap);
        party_coping(b, plan, p.roof);
    } else {
        party_coping(b, plan, p.roof);
        emit_all_bays(b, choices.bay.cap);
    }
}

#[path = "shopfront.rs"]
mod shopfront;

/// A zone has exactly one source of room contents and fascia text.
#[derive(Clone, Copy, PartialEq)]
pub enum ZoneUse {
    Trade(HouseTrade),
    Fitted(ShopUse),
}

/// One walkable ground-floor zone along the street front.
#[derive(Clone, Copy)]
pub struct GroundZone {
    /// The use of this room. Commercial rooms can differ on either side of the stair.
    pub usage: ZoneUse,
    pub a: [i16; 2],
    pub floor: i16,
    pub door_mid: i16,
}

/// A shop with its door on the side street, behind the one at the corner: a corner building in a shopping street is let
/// all the way round, and has no blank flank.
#[derive(Clone, Copy, Debug)]
pub struct SideShop {
    pub side: usize,
    /// Its number along the side, from the corner.
    pub n: usize,
    /// How far across the house it goes, and its piece of the side street, both inside its walls.
    pub a: [i16; 2],
    pub o: [i16; 2],
    pub floor: i16,
    pub door: i16,
}

/// The least a side shop measures along the street and across the house.
const SIDE_SHOP: [i16; 2] = [130, 100];

/// Ground-floor trade layout shared across all five architectural styles and `floors == 0..=10`.
#[derive(Clone)]
pub struct GroundPlan {
    /// Site default and shared entry layout. Individual shops use GroundZone::usage.
    pub trade: HouseTrade,
    pub street_y: i16,
    pub lobby: i16,
    pub zones: Vec<GroundZone>,
    /// Left edge of the full-depth dividing wall between two shops on one flank.
    pub shop_wall: Option<i16>,
    pub garages: Vec<Garage>,
    side_openings: Vec<GroundSide>,
    garage_fronts: Vec<GarageFront>,
    /// The shops behind a corner one, along the side street.
    pub side_shops: Vec<SideShop>,
    pub single_storey: bool,
    /// Composite San Francisco garage-plus-raised-stoop front (`GroundPattern::GarageStoop` on multi-storey `Garages`).
    pub garage_stoop: bool,
}

impl GroundPlan {
    pub(super) fn garage_front(&self, span: [i16; 2]) -> Option<&GarageFront> {
        self.garage_fronts.iter().find(|front| front.span == span)
    }

    pub fn garage_back(&self, span: [i16; 2], depth: i16) -> Option<i16> {
        self.garage_front(span).map_or_else(|| garage_partition(depth), |front| front.partition)
    }

    pub fn workroom(&self, span: [i16; 2]) -> bool {
        self.garage_front(span).is_some_and(|front| front.bays.is_empty())
            && !self.side_openings.iter().any(|g| g.zone.a == span && g.vehicle.is_some())
    }

    fn with_side_openings(mut self, site: &Site, choices: &HouseChoices) -> Self {
        if choices.ground.side_ground == SideGround::Garages
            || (choices.ground.side_ground == SideGround::Windows && matches!(self.trade, HouseTrade::Stoop | HouseTrade::Lobby))
        {
            self.side_openings = [LEFT, RIGHT].into_iter()
                .filter_map(|side| GroundSide::plan(site, choices, &self, side)).collect();
        }
        self
    }

    fn with_side_shops(mut self, site: &Site, choices: &HouseChoices) -> Self {
        let (w, d) = (site.width, site.depth);
        let from = shop_back(d) + PARTITION;
        let room = d - WALL - from;
        if site.single_tenant
            || !matches!(self.trade, HouseTrade::Grocery | HouseTrade::Cafe)
            || !matches!(choices.ground.side_ground, SideGround::Auto | SideGround::Shop)
            || from < 170
            || room < SIDE_SHOP[0]
        {
            return self;
        }
        let let_out = |side: usize| site.on_street(side) && site.extras.wing_seams & (1 << side) == 0;
        for side in [LEFT, RIGHT].into_iter().filter(|&side| let_out(side)) {
            let Some(z) = self.zones.iter().find(|z| if side == LEFT { z.a[0] == WALL } else { z.a[1] == w - WALL }) else { continue };
            let mut a = z.a;
            if a == [WALL, w - WALL] && let_out(LEFT) && let_out(RIGHT) {
                // One hall between two streets: half to each.
                let mid = w / 2;
                a = if side == LEFT { [a[0], mid - PARTITION / 2] } else { [mid - PARTITION / 2 + PARTITION, a[1]] };
            }
            if a[1] - a[0] < SIDE_SHOP[1] {
                continue;
            }
            let n = ((room + PARTITION + 130) / 260).clamp(1, 6);
            let each = (room - (n - 1) * PARTITION) / n;
            for i in 0..n {
                let lo = from + i * (each + PARTITION);
                let o = [lo, if i == n - 1 { d - WALL } else { lo + each }];
                // Its door at whichever end is higher up the street: no window is then below the pavement.
                let grade = |o: i16| round4(site.ground(side, f32::from(o)) + 1.0);
                let ends = [o[0] + 40, o[1] - 40];
                let door = if grade(ends[0]) >= grade(ends[1]) { ends[0] } else { ends[1] };
                self.side_shops.push(SideShop { side, n: i as usize, a, o, floor: grade(door), door });
            }
        }
        self
    }

    /// Whether the back of a front room is taken by shops on the side street.
    pub fn backs_side_shops(&self, z: &GroundZone) -> bool {
        self.side_shops.iter().any(|s| s.a[0] >= z.a[0] && s.a[1] <= z.a[1])
    }

    pub fn has_side_openings(&self, span: [i16; 2]) -> bool {
        self.side_openings.iter().any(|g| g.zone.a == span)
    }

    fn fits_apartment_alcove(&self, plan: &Plan, site: &Site, choices: &HouseChoices, belt_top: i16) -> bool {
        // Two flanking parking rooms guarantee a full stair hall with a pier on each side.
        // Leave 14 q for the belt above the hood and 4 q of sill above the pavement.
        let at = f32::from(plan.door());
        !self.single_storey && self.garages.len() == 2
            && site.on_street(FRONT) && !plan.seam_on(FRONT)
            && !choices.trim.fascia_sign && !choices.trim.plants
            && belt_top - self.lobby >= ALCOVE_HEIGHT + 14
            && site.ground_between(FRONT, at - 38.0, at + 38.0)[1] <= f32::from(self.lobby + 24)
    }

    /// Which of its shops the corner of a side belongs to, as they are dressed (`Dress::of`).
    fn side_unit(&self, side: usize) -> usize {
        match self.zones.last() {
            Some(z) if side != LEFT => shop_unit(self.zones.len() - 1, usize::from(z.a[1] - z.a[0] >= SPLIT_SHOP_WIDTH)),
            _ => 0,
        }
    }

    fn side_shop(&self, side: usize) -> (i16, bool) {
        let zone = if side == LEFT { self.zones.first() } else { self.zones.last() };
        (zone.map_or(self.lobby, |z| z.floor), zone.map_or(ZoneUse::Trade(self.trade), |z| z.usage) == ZoneUse::Trade(HouseTrade::Cafe))
    }
}

/// End of the parking room when there is space for a separate rear store.
pub fn garage_partition(depth: i16) -> Option<i16> {
    let back = 330.min(depth - 160);
    (depth - WALL - (back + PARTITION) >= 100 && back >= 180).then_some(back)
}

const SIDE_CORNER: i16 = 112;

/// Requested vehicle bays along the side street, in depth order.
pub(super) fn side_bays(depth: i16, max_w: i16) -> (i16, impl Iterator<Item = (i16, i16)>) {
    // Keep the corner clear even when the rear setback leaves no room for a bay.
    let start = (depth / 3).max(SIDE_CORNER);
    let span = depth - 28 - start;
    let count = if span >= 320 { 2 } else if span >= 120 { 1 } else { 0 };
    (start, (0..count).map(move |i| {
        let mid = start + (i32::from(span) * i32::from(2 * i + 1) / i32::from(2 * count)) as i16;
        (mid, ((span / count) - 36).clamp(88, max_w) & !1)
    }))
}

/// Openings on one exposed wall. An old side-garage request can also face
/// a parlor, a shop or the stair instead of a parking room.
#[derive(Clone)]
struct GroundSide {
    side: usize,
    zone: GroundZone,
    vehicle: Option<(i16, i16)>,
    door: Option<i16>,
    spans: Vec<[i16; 2]>,
}

impl GroundSide {
    fn plan(site: &Site, choices: &HouseChoices, gp: &GroundPlan, side: usize) -> Option<Self> {
        if !site.on_street(side) || site.extras.seam_on(side) {
            return None;
        }
        // Never borrow the far flank across a stair. A single-storey room
        // can reach both walls, even when only one has a street.
        let &zone = gp.zones.iter().find(|z| if side == LEFT { z.a[0] == WALL } else { z.a[1] == site.width - WALL })?;
        let end = site.depth - WALL;
        let floor = zone.floor;
        if zone.usage != ZoneUse::Trade(HouseTrade::Garages) {
            let spans = match zone.usage {
                ZoneUse::Trade(HouseTrade::Stoop) => {
                    // Beyond the sofa and its picture, before the rear wall.
                    let back = rooms::residential_partition(site.depth);
                    let front = back.unwrap_or(end);
                    let mut spans = vec![[(WALL + front) / 2 + 28, front]];
                    if let Some(o) = back {
                        spans.push([o + PARTITION, end - 40]);
                    }
                    spans
                }
                ZoneUse::Trade(HouseTrade::Lobby) if choices.ground.side_ground == SideGround::Windows => {
                    rooms::lobby_window_spans(gp, &zone, site.depth)
                }
                // Ahead of the elevator, or between the shop corner shelves
                // and the earliest possible stock or prep partition.
                ZoneUse::Trade(HouseTrade::Lobby) => vec![[44, 120]],
                _ => vec![[92, end.min(168)]],
            };
            return Some(Self { side, zone, vehicle: None, door: None, spans });
        }
        let wide = zone.a[1] - zone.a[0];
        let back = gp.garage_back(zone.a, site.depth);
        let parking = back.unwrap_or(end);
        let y = f32::from(floor);
        // The street rhythm proposes a bay. Slide it ahead of the wheel
        // stop and rear storage before testing it, even on a deep lot.
        // The corner reserve clears the hall steps (74 + 18).
        let (_, mut bays) = side_bays(site.depth, choices.ground.garage_max_w);
        let vehicle = bays.next().and_then(|(o, requested)| {
            let limit = parking - 36;
            let w = requested.min(limit - SIDE_CORNER) & !1;
            let mid = o.min(limit - w / 2);
            (wide >= 188 && w >= 88 && garage_front::matches_grade(site, side, mid, w, floor)).then_some((mid, w))
        });
        // A compact workroom without a rear store keeps its rack on this wall.
        let workshop = vehicle.is_none() && gp.garage_front(zone.a).is_some_and(|f| f.bays.is_empty());
        let reserve = if workshop && back.is_none() && wide < rooms::COMPACT_WORKROOM {
            rooms::RACK_WIDTH * 3 / 2
        } else {
            36
        };
        let mut spans = vec![[WALL, vehicle.map_or(parking - reserve, |(o, w)| o - w / 2)]];
        if let Some(o) = back {
            spans.push([o + PARTITION, end - 28]);
        }
        // Keep folded leaves out of both vehicle paths. On a tight double
        // garage only the separate store can take a pedestrian entrance.
        let entries = spans.iter().filter(|span| span[0] != WALL || (vehicle.is_none() && wide / 4 >= 90 + 24));
        // The front pedestrian leaf of a single-storey garage swings into
        // this room instead of a separate stair hall.
        let start = if gp.single_storey { 84 } else { 0 };
        let door = entries.flat_map(|&[lo, hi]| ((lo + 44).max(start)..=hi - 44).step_by(4)).filter_map(|o| {
            let [low, high] = site.opening_grade(side, o, 24);
            // One step at most across the full opening. Allow for the raised pavement.
            (low >= y - 8.0 && high <= y + 4.0).then_some((((low + high) * 0.5 + 4.0 - y).abs(), o))
        }).min_by(|a, b| a.0.total_cmp(&b.0)).map(|(_, o)| o);
        Some(Self { side, zone, vehicle, door, spans })
    }

    #[allow(clippy::too_many_arguments)]
    fn lobby_windows(&self, b: &mut Builder, p: &Paint, site: &Site, gp: &GroundPlan, belt_top: i16, (x, turn): (f32, u8), mode: EffectiveWin) {
        let back = rooms::residential_partition(site.depth);
        let max_width = match mode {
            EffectiveWin::VictorianSash => 34,
            EffectiveWin::EdwardianSash | EffectiveWin::RecessedSash => 42,
            EffectiveWin::Grouped | EffectiveWin::Ribbon => 64,
        };
        // The desk lamp reaches 53 q, the waiting room floor lamp 62 q.
        let front_sill = if gp.zones[0].a == self.zone.a { 56 } else { 64 };
        for &[lo, hi] in &self.spans {
            // Keep the original spacing on long walls. A short pier can
            // still take a 60 cm light with 9 q of casing on each side.
            let span = hi - lo;
            if span < 42 {
                continue;
            }
            let count = ((span + 70) / 140).max(1);
            let w = max_width.min(span / count - 18) & !1;
            let half = w / 2 + 9;
            let rise = if back.is_some_and(|o| lo > o) { 36 } else { front_sill };
            let at = |k| lo + (i32::from(span) * k / i32::from(2 * count)) as i16;
            for i in 0..i32::from(count) {
                // If the middle is buried, try both ends of this window's
                // share of wall without crossing a fitting or another light.
                let centers = [at(2 * i + 1), at(2 * i) + half, at(2 * i + 2) - half];
                for o in centers {
                    let grade = site.opening_grade(self.side, o, half)[1];
                    let sill = (self.zone.floor + rise).max(round4(grade) + 24);
                    let height = (belt_top - 16 - sill).min(56);
                    if height < 28 {
                        continue;
                    }
                    let win = match mode {
                        EffectiveWin::VictorianSash => victorian_sash_window(b, p, w, height, 4),
                        EffectiveWin::EdwardianSash | EffectiveWin::RecessedSash => window(b, p, w, height, 4),
                        EffectiveWin::Grouped | EffectiveWin::Ribbon => grouped_window(b, p, w, height, 2, 4),
                    };
                    b.at(x, f32::from(sill), f32::from(o), turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                    break;
                }
            }
        }
    }

    fn build(&self, b: &mut Builder, p: &Paint, site: &Site, belt_top: i16, (x, turn): (f32, u8), mode: EffectiveWin) {
        let floor = self.zone.floor;
        // Clerestories above the wall art and the reception counter.
        let sill_rise = match self.zone.usage {
            ZoneUse::Trade(HouseTrade::Lobby | HouseTrade::Cafe) => 76,
            ZoneUse::Trade(HouseTrade::Stoop) => 36,
            _ => 30,
        };
        let door = self.door.filter(|_| belt_top - floor >= 100);
        if let Some(o) = door {
            let entry = street_door(b, p, 48, 80, 2);
            b.at(x, f32::from(floor), f32::from(o), turn, |b| b.stand(entry, 0.0, 0.0, 0.0, 0, false));
        }
        for &[lo, hi] in &self.spans {
            let split = door.filter(|&o| o > lo && o < hi).unwrap_or(hi + 24);
            for [start, end] in [[lo, split - 24], [split + 24, hi]] {
                let count = (end - start) / 76;
                for i in 0..count {
                    let o = start + (i32::from(end - start) * i32::from(2 * i + 1) / i32::from(2 * count)) as i16;
                    let grade = site.opening_grade(self.side, o, 29)[1];
                    let sill = (floor + sill_rise).max(round4(grade) + 24);
                    let height = (belt_top - 16 - sill).min(56);
                    if height >= 28 {
                        let win = if self.zone.usage == ZoneUse::Trade(HouseTrade::Stoop) {
                            let w = if mode == EffectiveWin::VictorianSash { 34 } else { 42 };
                            build_window_part_orn(b, p, mode, w, height, 2, false, false, false, 5)
                        } else {
                            grouped_window(b, p, 48, height, 2, 2)
                        };
                        b.at(x, f32::from(sill), f32::from(o), turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                    }
                }
            }
        }
    }
}

const SHOP_INSET: i16 = 12;
pub const SPLIT_SHOP_WIDTH: i16 = 280;

/// The number of a shop along its building: a wide zone holds two.
fn shop_unit(zone: usize, half: usize) -> usize {
    zone * 2 + half
}

/// The flank of a corner shop on its side street: a thin pier at the corner, its windows under one band, and the shops
/// behind it (`SideShop`). Windows end at street scale (`~2.8 m`), and are framed ones in the masonry where the street is
/// too steep for a shop front.
#[allow(clippy::too_many_arguments)]
fn shop_flank(b: &mut Builder, p: &Paint, plan: &Plan, gp: &GroundPlan, site: &Site, choices: &HouseChoices, side_idx: usize, [head_cap, belt_top]: [i16; 2]) {
    if site.single_tenant && gp.zones.iter().all(|z| !matches!(z.usage, ZoneUse::Fitted(_))) {
        anchor_shop_flank(b, p, plan, gp, site, side_idx, [head_cap, belt_top]);
        return;
    }
    let shop_back = plan.shop_back();
    let corner_pier = CORNER_PIER;
    let (wall_x, turn) = if side_idx == LEFT { (0.0f32, 6u8) } else { (f32::from(plan.w), 2) };
    if shopfront::side(b, p, plan, gp, site, side_idx, head_cap) {
        return;
    }
    let (zone_floor, is_cafe) = gp.side_shop(side_idx);
    // `zone_floor` is sampled at the stair-side doorway, up to 10-15 m from the corner street on wide blocks.
    // When the corner street climbs > 60 cm uphill above `zone_floor`, anchor the wrapping bays to the corner
    // sidewalk grade so uphill corner storefronts are not dropped to a blank wall + small window (#3231).
    // Never re-anchor downhill below `zone_floor`, or side display glass would sit below the room's interior floor
    // slab and look into solid foundation.
    let corner_grade = round4(site.ground(side_idx, f32::from(corner_pier)) + 1.0);
    let ref_floor = if corner_grade > zone_floor + 24 { corner_grade } else { zone_floor };
    // Reserve >= 28 q below `belt_top` so `dress::band(..., belt_top - 4)` always clears `LEAST_BAND` (15 q)
    // and emits the wrapping joinery, fascia band, signboard, and `b.front` tenancy slot (#3231).
    let band_head_cap = head_cap.min(belt_top - 28);
    let front_span = (shop_back - corner_pier - 20).max(0);
    let n_front = ((front_span + 18) / 94).clamp(1, 5);
    let pier = if n_front >= 2 { 18 } else { 12 };
    let bw = if n_front > 0 { (front_span - (n_front - 1) * pier) / n_front } else { 0 };
    let mut last_o1 = corner_pier;
    let mut bays = Vec::new();
    for k in 0..n_front {
        let o0 = corner_pier + k * (bw + pier);
        let o1 = (o0 + bw).min(shop_back - 16);
        if o1 - o0 < 40 {
            continue;
        }
        last_o1 = o1;
        let [low, high] = site.ground_between(side_idx, f32::from(o0), f32::from(o1));
        let local_high = round4(high);
        let local_grade = local_high.max(ref_floor);
        let side_head = (ref_floor + 112).max(local_grade + 100).min(local_grade + 118).min(band_head_cap);
        let bar = (side_head - 26).max(ref_floor + 68);
        let sill = (ref_floor + if is_cafe { 16 } else { 22 }).max(local_high + if is_cafe { 12 } else { 16 }).min(bar - 24);
        let uphill_sill = sill - ref_floor > 48;
        let steep_drop = sill - round4(low) > 84;
        if !uphill_sill && !steep_drop && bar - sill >= 26 && side_head - sill >= 48 {
            bays.push(ShopBay { a: [o0, o1], foot: round4(low) - 16, sill, bar, head: side_head });
        } else if side_head - sill >= 30 {
            let win = grouped_window(b, p, (o1 - o0).clamp(48, 80) & !1, (side_head - sill).clamp(30, 56), 2, 4);
            b.at(wall_x, f32::from(sill), f32::from((o0 + o1) / 2), turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
        }
    }
    // The corner shop's paint and cloth go round the corner with it.
    if let (Some(first), Some(last)) = (bays.first(), bays.last()) {
        let unit = gp.side_unit(side_idx);
        let d = Dress::of(site, unit, p.body, choices.trim.awning);
        let own = d.paint(p);
        let [o0, o1] = [first.a[0] - 10, last.a[1] + 10];
        let [low, high] = site.ground_between(side_idx, f32::from(o0), f32::from(o1));
        let band = dress::band(bays.iter().map(|s| s.head).max().unwrap_or(0), belt_top - 4);
        let mid = (o0 + o1) / 2;
        // (A side's own `a` runs back on the left and forward on the right.)
        let along = |o: i16| if side_idx == LEFT { mid - o } else { o - mid };
        let trade = if is_cafe { HouseTrade::Cafe } else { HouseTrade::Grocery };
        b.at(wall_x, 0.0, f32::from(mid), turn, |b| {
            let half = (o1 - o0) / 2;
            if let Some(band) = band {
                dress::joinery(b, &d, [-half, half], round4(low) - 16, band, [true, true]);
            }
            for s in &bays {
                let win = s.stand_in(b, &own, is_cafe);
                b.stand(win, f32::from(along((s.a[0] + s.a[1]) / 2)), 0.0, 0.0, 0, false);
            }
            if let Some(band) = band && d.shade && dress::clears(band[0], round4(high)) {
                dress::cloth(b, d.cloth, p.iron, [-half, half], band[0], site.seed ^ (unit as u32 * 19 + 11 + side_idx as u32));
            }
            // Its name on this street too, or that of a second tenant where the directory has one here.
            if let Some(band) = band {
                let name = dress::name_for(trade, site.seed as usize + unit);
                let at = dress::board(b, &d, [-half, half], band, -3, name, site.seed ^ (unit as u32 * 3 + 29 + side_idx as u32));
                b.front([-half, half], [ref_floor, band[1]], 0, at);
            }
        });
    }
    // The shops behind it, each with its own door and paint.
    let rear: Vec<&SideShop> = gp.side_shops.iter().filter(|s| s.side == side_idx).collect();
    for s in &rear {
        let use_ = side_shop_use(site, s);
        let face = ShopFace::plan(site, side_idx, [s.o[0] + SHOP_INSET, s.o[1] - SHOP_INSET], s.door, s.floor, use_ == premises::Fit::Cafe, [head_cap, belt_top]);
        b.at(wall_x, 0.0, 0.0, turn, |b| face.build(b, p, site, side_shop_unit(s), choices));
    }
    // Rear side-street stockroom/shop windows behind the front bay so no street-facing flank sits blank.
    let rear_start = shop_back.max(last_o1 + 28);
    if rear.is_empty() && plan.d - rear_start >= 84 {
        for o in window_centers_in(rear_start + 12, plan.d - 32, 148) {
            let g_hi = round4(site.ground_between(side_idx, f32::from(o - 24), f32::from(o + 24))[1]);
            let sill = (ref_floor + 36).max(g_hi + 28);
            let h = (head_cap - sill).clamp(26, 48);
            if head_cap - sill >= 26 {
                let win = grouped_window(b, p, 52, h, 2, 16);
                b.at(wall_x, f32::from(sill), f32::from(o), turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
            }
        }
    }
}

/// Unified side-street storefront flank for a corner single-tenant anchor commercial building (`ANC1`, #3232).
/// Wraps the continuous dark architectural joinery, fascia band, glazed display bays, centered side anchor
/// signboard + `LetFront`, and a grade-matched side entrance door (where level with the sales floor) along the
/// full side-street wall so corner supermarkets never present a blank plaster flank or unseated wall sign.
#[allow(clippy::too_many_arguments)]
fn anchor_shop_flank(b: &mut Builder, p: &Paint, plan: &Plan, gp: &GroundPlan, site: &Site, side_idx: usize, [head_cap, belt_top]: [i16; 2]) {
    let Some(zone) = gp.zones.iter().find(|z| if side_idx == LEFT { z.a[0] == WALL } else { z.a[1] == plan.w - WALL }) else {
        return;
    };
    let ref_floor = zone.floor;
    let shop_back = plan.shop_back();
    let has_stock = plan.d - WALL - (shop_back + PARTITION) >= 100 && shop_back >= 170;
    let (wall_x, turn) = if side_idx == LEFT { (0.0f32, 6u8) } else { (f32::from(plan.w), 2) };
    let flank_lo = CORNER_PIER;
    let flank_hi = plan.d - 24;
    if flank_hi - flank_lo < 60 {
        return;
    }

    let eff_cap = head_cap.min(belt_top - 28);
    let door_w = 44i16;
    let door_h = (eff_cap - ref_floor - 18).clamp(76, 84);
    let sales_end = if has_stock { shop_back - 14 } else { flank_hi };

    // Place a walkable flush side entrance into the sales floor perimeter aisle when local grade matches `ref_floor`.
    let mut side_door: Option<i16> = None;
    if eff_cap - ref_floor >= 94 && sales_end - flank_lo >= 96 {
        let lo_try = (flank_lo + 48).max(84);
        let hi_try = (sales_end - 44).min(flank_hi - 44);
        if lo_try <= hi_try {
            let prefer = (lo_try + hi_try) / 2;
            let mut best: Option<(i16, i16, i16)> = None;
            let mut o = lo_try;
            while o <= hi_try {
                let g = round4(site.ground(side_idx, f32::from(o)) + 1.0);
                let diff = (g - ref_floor).abs();
                let [g_lo, g_hi] = site.ground_between(side_idx, f32::from(o - 22), f32::from(o + 22));
                if diff <= 16 && (round4(g_hi) - ref_floor) <= 16 && (ref_floor - round4(g_lo)) <= 20 {
                    let key = (diff, (o - prefer).abs(), o);
                    if best.is_none_or(|b| key < b) {
                        best = Some(key);
                    }
                }
                o += 8;
            }
            side_door = best.map(|(_, _, o)| o);
        }
    }

    // Partition the side-street wall into glazing spans clear of both the side entrance and the rear stock partition.
    let mut gspans: Vec<[i16; 2]> = Vec::new();
    match side_door {
        Some(d) => {
            gspans.push([flank_lo, d - door_w / 2 - 14]);
            gspans.push([d + door_w / 2 + 14, sales_end]);
        }
        None => {
            gspans.push([flank_lo, sales_end]);
        }
    }
    if has_stock && flank_hi - (shop_back + PARTITION + 14) >= 48 {
        gspans.push([shop_back + PARTITION + 14, flank_hi]);
    }

    let mut bays: Vec<ShopBay> = Vec::new();
    let mut fallback_wins: Vec<(i16, i16, i16, i16)> = Vec::new();
    let mut common_head = if side_door.is_some() { (ref_floor + door_h + 22).min(eff_cap) } else { (ref_floor + 72).min(eff_cap) };

    for gspan in gspans {
        let gw = gspan[1] - gspan[0];
        if gw < 38 {
            continue;
        }
        let n_bays = ((gw + 16) / 92).clamp(1, 10);
        let pier = if n_bays >= 2 && gw >= 116 { 16 } else { 8 };
        let bw = ((gw - (n_bays - 1) * pier) / n_bays).max(32);
        for k in 0..n_bays {
            let b0 = gspan[0] + k * (bw + pier);
            let b1 = (b0 + bw).min(gspan[1]);
            if b1 - b0 < 30 {
                continue;
            }
            let [low, high] = site.ground_between(side_idx, f32::from(b0), f32::from(b1));
            let local_high = round4(high);
            let local_grade = local_high.max(ref_floor);
            let min_sill = if b0 >= shop_back { ref_floor + 28 } else { ref_floor + 22 };
            let sill = min_sill.max(local_high + 16);
            let target_head = (ref_floor + 112).max(local_grade + 102).min(local_grade + 120);
            let bay_head = target_head.min(eff_cap);
            let uphill_sill = sill - ref_floor > 52;
            let steep_drop = sill - round4(low) > 88;
            if !uphill_sill && !steep_drop && bay_head <= belt_top - 10 && bay_head - sill >= 36 {
                let bar = (ref_floor + door_h).max(sill + 42).min(bay_head - 18);
                if bar - sill >= 24 {
                    common_head = common_head.max(bay_head);
                    bays.push(ShopBay { a: [b0, b1], foot: round4(low) - 16, sill, bar, head: bay_head });
                    continue;
                }
            }
            if eff_cap - sill >= 28 {
                let wh = (eff_cap - sill).clamp(28, 52);
                let ww = (b1 - b0).clamp(44, 76) & !1;
                fallback_wins.push(((b0 + b1) / 2, sill, ww, wh));
            }
        }
    }

    // Place fallback clerestory windows on any steeply sloped segment that could not fit full storefront glazing.
    for (o, sill, ww, wh) in fallback_wins {
        let win = grouped_window(b, p, ww, wh, 2, 4);
        b.at(wall_x, f32::from(sill), f32::from(o), turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
    }

    if bays.is_empty() && side_door.is_none() {
        return;
    }

    let d = Dress::anchor(site, p.body);
    let own = d.paint(p);
    let mut o0 = i16::MAX;
    let mut o1 = i16::MIN;
    if let Some(first) = bays.first() {
        o0 = o0.min(first.a[0] - 10);
    }
    if let Some(last) = bays.last() {
        o1 = o1.max(last.a[1] + 10);
    }
    if let Some(dm) = side_door {
        o0 = o0.min(dm - door_w / 2 - 14);
        o1 = o1.max(dm + door_w / 2 + 14);
    }
    let [low, _] = site.ground_between(side_idx, f32::from(o0), f32::from(o1));
    let band = dress::band(common_head, belt_top - 4);
    let mid = (o0 + o1) / 2;
    let half = (o1 - o0) / 2;
    let along = |o: i16| if side_idx == LEFT { mid - o } else { o - mid };
    b.at(wall_x, 0.0, f32::from(mid), turn, |b| {
        if let Some(band) = band {
            dress::joinery(b, &d, [-half, half], round4(low) - 16, band, [true, true]);
        }
        if let Some(dm) = side_door {
            let da = along(dm);
            let entry = street_door(b, &own, door_w, door_h, 1);
            b.put(Solid::new(p.base, [da - door_w / 2 - 4, da + door_w / 2 + 4], [ref_floor - 20, ref_floor], [-8, 4]).fine());
            b.stand(entry, f32::from(da), f32::from(ref_floor), 0.0, 0, false);
        }
        for s in &bays {
            let win = s.stand_in(b, &own, false);
            b.stand(win, f32::from(along((s.a[0] + s.a[1]) / 2)), 0.0, 0.0, 0, false);
        }
        if let Some(band) = band {
            let at = dress::board_anchor(b, &d, [-half, half], band, -3, "MARKET", site.seed ^ (29 + side_idx as u32));
            b.front([-half, half], [ref_floor, band[1]], 0, at);
        }
    });
}

/// The number of a shop on a side street, and what it sells.
pub(super) fn side_shop_unit(s: &SideShop) -> usize {
    // (Clear of the numbers of the shops on the front, which has eight at most, and of the other side's.)
    8 + s.n * 2 + usize::from(s.side == RIGHT)
}

pub(super) fn side_shop_use(site: &Site, s: &SideShop) -> premises::Fit {
    let trade = if site.choice(740 + side_shop_unit(s) as u32) < 0.5 { HouseTrade::Cafe } else { HouseTrade::Grocery };
    premises::Fit::of(trade, site.choice(760 + side_shop_unit(s) as u32))
}

/// One window of a shop front: its foot, its sill, the bar under its upper lights, and its head.
struct ShopBay {
    a: [i16; 2],
    foot: i16,
    sill: i16,
    bar: i16,
    head: i16,
}

/// One shop's front on a street: its door, the windows to both sides of it, and how it is dressed.
struct ShopFace {
    side: usize,
    /// Its piece of the wall, between its end posts, as the side it is on is measured.
    span: [i16; 2],
    door: i16,
    entry_y: i16,
    door_size: [i16; 2],
    is_cafe: bool,
    bays: Vec<ShopBay>,
    /// The head of the highest of its openings, and the belt over the ground storey.
    head: i16,
    belt_top: i16,
}

impl ShopFace {
    fn plan(site: &Site, side: usize, span: [i16; 2], door: i16, entry_y: i16, is_cafe: bool, [head_cap, belt_top]: [i16; 2]) -> Self {
        Self::plan_mode(site, side, span, Some(door), entry_y, is_cafe, [head_cap, belt_top])
    }

    fn plan_mode(site: &Site, side: usize, span: [i16; 2], door: Option<i16>, entry_y: i16, is_cafe: bool, [head_cap, belt_top]: [i16; 2]) -> Self {
        let door_w = 44.min(span[1] - span[0] - 16);
        // Single-tenant anchor frontages keep enough band clearance below `belt_top` (`>= 28 q`, so `dress::band`
        // always gets `>= LEAST_BAND = 15 q` under `belt_top - 4`) so the fascia band runs continuously across the
        // whole width even where one end meets an uphill sidewalk (#3232).
        let eff_cap = if site.single_tenant { head_cap.min(belt_top - 28) } else { head_cap };
        let door_h = (eff_cap - entry_y - 18).clamp(76, 84);
        // Glazing to both sides of the entrance (or across the whole span when there is no door), separated by real piers.
        let mut bays = Vec::new();
        let mut head = if door.is_some() {
            let h = entry_y + door_h + 22;
            if site.single_tenant { h.min(eff_cap) } else { h }
        } else {
            (entry_y + 72).min(eff_cap)
        };
        let gspans: Vec<[i16; 2]> = match door {
            Some(d) => vec![[span[0], d - door_w / 2 - 14], [d + door_w / 2 + 14, span[1]]],
            None => vec![span],
        };
        let max_bays = if site.single_tenant { 8 } else { 4 };
        for gspan in gspans {
            let gw = gspan[1] - gspan[0];
            if gw < 38 {
                continue;
            }
            let target_bay = if site.extras.shop_bays > 0 && side == FRONT && !site.single_tenant {
                (gw / i16::from(site.extras.shop_bays.clamp(1, 4))).clamp(50, 90)
            } else if site.single_tenant {
                92
            } else {
                80
            };
            let n_bays = ((gw + 16) / target_bay).clamp(1, max_bays);
            let pier = if n_bays >= 2 && gw >= 116 { 16 } else { 8 };
            let bw = ((gw - (n_bays - 1) * pier) / n_bays).max(32);
            for k in 0..n_bays {
                let b0 = gspan[0] + k * (bw + pier);
                let b1 = (b0 + bw).min(gspan[1]);
                if b1 - b0 < 30 {
                    continue;
                }
                let [low, high] = site.ground_between(side, f32::from(b0), f32::from(b1));
                let local_high = round4(high);
                let local_grade = local_high.max(entry_y);
                let min_sill = if is_cafe { entry_y + 16 } else { entry_y + 22 };
                let sill = min_sill.max(local_high + if is_cafe { 12 } else { 16 });
                // Human-scale storefront head (`~2.85..3.05 m` over local floor/sidewalk), capped cleanly below `belt_top`.
                let target_head = (entry_y + 112).max(local_grade + 102).min(local_grade + 120);
                let bay_head = if site.single_tenant {
                    target_head.min(eff_cap)
                } else {
                    target_head.min(eff_cap).max(sill + 44)
                };
                if bay_head > belt_top - 10 || bay_head - sill < 36 {
                    continue;
                }
                let bar = (entry_y + door_h).max(sill + 42).min(bay_head - 18);
                if bar - sill < 24 {
                    continue;
                }
                head = head.max(bay_head);
                bays.push(ShopBay { a: [b0, b1], foot: round4(low) - 16, sill, bar, head: bay_head });
            }
        }
        Self { side, span, door: door.unwrap_or((span[0] + span[1]) / 2), entry_y, door_size: [door_w, door_h], is_cafe, bays, head, belt_top }
    }

    /// The side's own measure is the frame's `a` on the front and the right, and runs against it on the left.
    fn along(&self, v: i16) -> i16 {
        if self.side == LEFT { -v } else { v }
    }

    fn within(&self, [lo, hi]: [i16; 2]) -> [i16; 2] {
        if self.side == LEFT { [-hi, -lo] } else { [lo, hi] }
    }

    /// The door and the windows, cut into whatever is there.
    fn openings(&self, b: &mut Builder, p: &Paint, own: &Paint, recessed: bool) {
        self.openings_with_door(b, p, own, recessed, true);
    }

    fn openings_with_door(&self, b: &mut Builder, p: &Paint, own: &Paint, recessed: bool, has_door: bool) {
        if has_door {
            let (door, y, [w, h]) = (self.along(self.door), self.entry_y, self.door_size);
            if recessed && self.span[1] - self.span[0] >= 88 {
                recessed_shop_entry(b, own, f32::from(door), f32::from(y), w, h);
            } else {
                let entry = street_door(b, own, w, h, 1);
                b.put(Solid::new(p.base, [door - w / 2 - 4, door + w / 2 + 4], [y - 20, y], [-8, 4]).fine());
                b.stand(entry, f32::from(door), f32::from(y), 0.0, 0, false);
            }
        }
        for s in &self.bays {
            let win = s.stand_in(b, own, self.is_cafe);
            b.stand(win, f32::from(self.along((s.a[0] + s.a[1]) / 2)), 0.0, 0.0, 0, false);
        }
    }

    /// The whole of it, in joinery of its own from post to post and up to the band with its name (`dress.rs`), in the frame
    /// of its wall. `unit` is its number in the building.
    fn build(&self, b: &mut Builder, p: &Paint, site: &Site, unit: usize, choices: &HouseChoices) {
        let d = Dress::of(site, unit, p.body, choices.trim.awning);
        let own = d.paint(p);
        let band = dress::band(self.head, self.belt_top - 4);
        let outer = [self.span[0] - 10, self.span[1] + 10];
        let [low, high] = site.ground_between(self.side, f32::from(outer[0]), f32::from(outer[1]));
        if let Some(band) = band {
            dress::joinery(b, &d, self.within(outer), round4(low) - 16, band, [true, true]);
        }
        self.openings(b, p, &own, choices.entry.recessed_shop_entry);
        let Some(band) = band else { return };
        if d.shade && !self.bays.is_empty() && dress::clears(band[0], round4(high)) {
            dress::cloth(b, d.cloth, p.iron, self.within(outer), band[0], site.seed ^ (unit as u32 * 19 + 7));
        }
        let trade = if self.is_cafe { HouseTrade::Cafe } else { HouseTrade::Grocery };
        let name = dress::name_for(trade, site.seed as usize + unit);
        let at = dress::board(b, &d, self.within(self.span), band, -3, name, site.seed ^ (unit as u32 * 3 + 17));
        b.front(self.within(outer), [self.entry_y, band[1]], 0, at);
    }
}

impl ShopBay {
    fn stand_in(&self, b: &mut Builder, p: &Paint, is_cafe: bool) -> u16 {
        let wide = self.a[1] - self.a[0];
        if is_cafe {
            cafe_shopfront(b, p, wide, self.foot, self.sill, self.bar, self.head)
        } else {
            commercial_shopfront(b, p, wide, self.foot, self.sill, self.bar, self.head)
        }
    }
}

/// Leave the facade pier and the door surround intact.
fn shop_door(span: [i16; 2], desired: i16) -> i16 {
    desired.clamp(span[0] + SHOP_INSET + 26, span[1] - SHOP_INSET - 26)
}

/// The actual cut, including its pier clearance, sets both the floor and the fitting datum.
fn shop_zone(site: &Site, trade: HouseTrade, a: [i16; 2], desired: i16) -> GroundZone {
    let door_mid = shop_door(a, desired);
    let floor = round4(site.ground(FRONT, f32::from(door_mid)) + 1.0);
    GroundZone { usage: ZoneUse::Trade(trade), a, floor, door_mid }
}

/// In the canonical corner frame the longer flank is on the left. Keep the stair
/// in place and split only that flank. Display bay counts have no bearing on rooms.
pub fn divide_corner_shops(site: &Site, gp: &mut GroundPlan) -> Option<()> {
    let [left, right] = gp.zones.as_slice() else { return None };
    let [lo, hi] = left.a;
    let wall = lo + (hi - lo - PARTITION) / 2;
    let spans = [[lo, wall], [wall + PARTITION, hi], right.a];
    // 5 m clears the central gondola, checkout aisle and rear stock door.
    // At 7 m the legacy facade would cut another entrance in a single room.
    if spans.iter().any(|a| !(200..SPLIT_SHOP_WIDTH).contains(&(a[1] - a[0]))) {
        return None;
    }
    gp.shop_wall = Some(wall);
    gp.side_shops.clear();
    gp.zones = spans.into_iter().map(|a| {
        let toward_stair = if a[0] < hi { a[1] } else { a[0] };
        shop_zone(site, gp.trade, a, toward_stair)
    }).collect();
    Some(())
}

/// Plans the ground-floor zones, elevations, and garage bays from resolved [`HouseChoices`].
pub fn plan_ground(site: &Site, choices: &HouseChoices, w: i16, stair: [i16; 2], door: i16) -> GroundPlan {
    plan_ground_with_shops(site, choices, w, stair, door, None)
}

/// Assign the two commercial flanks as they are laid out, in the builder's local frame.
pub fn plan_ground_with_shops(
    site: &Site, choices: &HouseChoices, w: i16, stair: [i16; 2], door: i16, shops: Option<[HouseTrade; 2]>,
) -> GroundPlan {
    let trade = choices.ground.trade;
    let single_storey = site.floors == 0;
    let garage_stoop = trade == HouseTrade::Garages && choices.ground.pattern == GroundPattern::GarageStoop && !single_storey;
    let ground = |a: i16| round4(site.ground(FRONT, f32::from(a)) + 1.0);
    let street_y = ground(door);
    let lobby = if trade == HouseTrade::Stoop || garage_stoop { street_y + STOOP_RISE } else { street_y };

    let mut zones = Vec::new();
    let mut garages = Vec::new();

    if single_storey {
        // Single-storey building: no stairwell; open full width (stepped in 2 zones on wide steep hills).
        let g_lo = ground(24);
        let g_hi = ground((w - 24).max(24));
        let spans: Vec<[i16; 2]> = if w >= 400 && (g_lo - g_hi).abs() >= 48 && matches!(trade, HouseTrade::Grocery | HouseTrade::Cafe) {
            let mid = w / 2;
            if site.single_tenant {
                vec![[WALL, mid], [mid, w - WALL]]
            } else {
                vec![[WALL, mid - 3], [mid + 3, w - WALL]]
            }
        } else {
            vec![[WALL, w - WALL]]
        };
        let zone_trade = if site.single_tenant && matches!(trade, HouseTrade::Grocery | HouseTrade::Cafe) {
            HouseTrade::Grocery
        } else {
            trade
        };
        for span in spans {
            let wide = span[1] - span[0];
            let mid = (span[0] + span[1]) / 2;
            let door_mid = match trade {
                HouseTrade::Grocery | HouseTrade::Cafe if site.single_tenant => shop_door(span, mid),
                HouseTrade::Grocery | HouseTrade::Cafe => (span[0] + wide / 3).clamp(span[0] + 34, span[1] - 34),
                HouseTrade::Garages => (span[0] + 36).min(mid),
                HouseTrade::Lobby | HouseTrade::Stoop => mid,
            };
            let floor = match trade {
                HouseTrade::Stoop => ground(door_mid) + STOOP_RISE,
                HouseTrade::Lobby => ground(door_mid),
                HouseTrade::Grocery | HouseTrade::Cafe | HouseTrade::Garages => ground(door_mid),
            };
            zones.push(GroundZone { usage: ZoneUse::Trade(zone_trade), a: span, floor, door_mid });
            if trade == HouseTrade::Garages {
                // Leave a clean side pedestrian door strip on the left so 1-storey garages are 100% walkable!
                let gar_span = [(span[0] + 72).min(span[1] - 90), span[1]];
                if gar_span[1] - gar_span[0] >= 84 {
                    let door_w = (gar_span[1] - gar_span[0] - 20).clamp(76, 180) & !1;
                    garages.push(Garage { a: gar_span, floor, door: [door_w, 86] });
                }
            }
        }
        let lobby_eff = zones.first().map_or(lobby, |z| z.floor);
        let street_eff = if trade == HouseTrade::Stoop { lobby_eff - STOOP_RISE } else { lobby_eff };
        return GroundPlan { trade, street_y: street_eff, lobby: lobby_eff, zones, shop_wall: None, garages, side_openings: Vec::new(), garage_fronts: Vec::new(), side_shops: Vec::new(), single_storey, garage_stoop: false }
            .with_side_openings(site, choices).with_side_shops(site, choices);
    }

    // Multi-storey building (`floors >= 1`): flanking zones beside the central/side stair hall `[stair[0], stair[1]]`.
    let flanks = [[WALL, stair[0] - PARTITION], [stair[1] + PARTITION, w - WALL]];
    for (span, trade) in flanks.into_iter().zip(shops.unwrap_or([trade; 2])) {
        let wide = span[1] - span[0];
        if wide < 100 {
            continue;
        }
        let inner = [span[0] + 10, span[1] - 10];
        let avail = inner[1] - inner[0];
        let door_w = 46.min((avail - 16).max(32));
        let raw_door_mid = if span[0] < stair[0] { inner[1] - door_w / 2 - 4 } else { inner[0] + door_w / 2 + 4 };
        // Explicit premises use the actual opening for both grade and fit-out. Legacy sites
        // retain their original datum, which can be one quarter cell closer to the stair.
        if shops.is_some() {
            zones.push(shop_zone(site, trade, span, raw_door_mid));
            continue;
        }
        let zone_trade = if site.single_tenant && matches!(trade, HouseTrade::Grocery | HouseTrade::Cafe) {
            HouseTrade::Grocery
        } else {
            trade
        };
        let door_mid = if site.single_tenant && matches!(trade, HouseTrade::Grocery | HouseTrade::Cafe) {
            shop_door(span, raw_door_mid)
        } else {
            raw_door_mid
        };
        let floor = match trade {
            HouseTrade::Grocery | HouseTrade::Cafe => ground(door_mid),
            HouseTrade::Garages => ground((span[0] + span[1]) / 2),
            HouseTrade::Lobby | HouseTrade::Stoop => lobby,
        };
        zones.push(GroundZone { usage: ZoneUse::Trade(zone_trade), a: span, floor, door_mid });
        if trade == HouseTrade::Garages {
            let max_dw = choices.ground.garage_max_w;
            let door_w = (wide - 24).clamp(76, max_dw) & !1;
            let door_h = choices.ground.garage_h;
            garages.push(Garage { a: span, floor, door: [door_w, door_h] });
        }
    }
    // Keep secondary courtyard facades and party seams on their existing layout.
    let street_front = site.on_street(FRONT) && site.extras.wing_seams & (1 << FRONT) == 0;
    let garage_fronts = garages.iter().filter(|_| street_front)
        .map(|g| GarageFront::plan(site, g, lobby)).collect();
    let gp = GroundPlan {
        trade, street_y, lobby, zones, shop_wall: None, garages, side_openings: Vec::new(), garage_fronts, side_shops: Vec::new(), single_storey, garage_stoop,
    }.with_side_openings(site, choices);
    if shops.is_some() { gp } else { gp.with_side_shops(site, choices) }
}

/// Ground-floor slabs for `common::shell` across all 5 trades and `floors == 0..=10`.
pub fn ground_halls(plan: &Plan, gp: &GroundPlan, choices: &HouseChoices) -> Vec<Hall> {
    let back = plan.d - WALL;
    let [s0, s1] = plan.stair;
    let lobby_floor = choices.ground.lobby_floor;
    let mut out = Vec::new();
    for z in &gp.zones {
        let zone_floor = match z.usage {
            ZoneUse::Fitted(_) | ZoneUse::Trade(HouseTrade::Grocery) => kind(CONCRETE, colour(3, 7)),
            ZoneUse::Trade(HouseTrade::Cafe) => kind(WOOD, colour(2, 8)),
            ZoneUse::Trade(HouseTrade::Garages) => kind(CONCRETE, grey(8)),
            ZoneUse::Trade(HouseTrade::Lobby) => kind(CONCRETE, colour(3, 1)),
            ZoneUse::Trade(HouseTrade::Stoop) => kind(WOOD, colour(2, 8)),
        };
        // Inset interior floor slabs past outer cladding `[0, 4]` so rotated street walls never bleed floor concrete.
        let to = if gp.backs_side_shops(z) { plan.shop_back() + PARTITION } else { back };
        out.push(Hall { a: z.a, o: [4, to], y: z.floor, floor: zone_floor });
    }
    for s in &gp.side_shops {
        // (Under the wall behind it too, and out to the street as the front's are.)
        let a = if s.side == LEFT { [4, s.a[1]] } else { [s.a[0], plan.w - 4] };
        let o = if s.o[1] == back { s.o } else { [s.o[0], s.o[1] + PARTITION] };
        out.push(Hall { a, o, y: s.floor, floor: kind(WOOD, colour(2, 8)) });
    }
    if !gp.single_storey {
        out.push(Hall { a: [(s0 - PARTITION).max(WALL), (s1 + PARTITION).min(plan.w - WALL)], o: [4, back], y: gp.lobby, floor: lobby_floor });
    }
    out
}

/// Interior foyer doorway positions `(o, y)` connecting the stair lobby to flanking ground rooms.
pub fn ground_lobby_doors(plan: &Plan, gp: &GroundPlan) -> (Vec<(i16, i16)>, Vec<(i16, i16)>) {
    if gp.single_storey {
        return (Vec::new(), Vec::new());
    }
    // Grocery and Cafe flanks have their own open street doors directly off the sidewalk.
    // Garages, Lobby, and Stoop enter flanking ground rooms from the lobby via foyer doorways.
    if !matches!(gp.trade, HouseTrade::Garages | HouseTrade::Lobby | HouseTrade::Stoop) {
        return (Vec::new(), Vec::new());
    }
    let (mut left, mut right) = (Vec::new(), Vec::new());
    for z in &gp.zones {
        // Garage steps start inside the room. Cutting the door down to
        // the lower floor would also cut the edge of the lobby slab.
        let door_y = if gp.garage_stoop || gp.garage_front(z.a).is_some() { gp.lobby } else { gp.lobby.min(z.floor) };
        if z.a[1] <= plan.stair[0] {
            left.push((rooms::ground_passage(plan, gp, z), door_y));
        } else if z.a[0] >= plan.stair[1] {
            right.push((rooms::ground_passage(plan, gp, z), door_y));
        }
    }
    (left, right)
}

/// Builds the street-facing ground elevation from resolved [`HouseChoices`].
#[allow(clippy::too_many_arguments)]
pub fn build_ground_facade(b: &mut Builder, p: &Paint, plan: &Plan, gp: &GroundPlan, site: &Site, choices: &HouseChoices, base_top: i16) {
    let belt_top = base_top.min(plan.first() - 12);
    // Secondary rear/courtyard wings with no exterior streets get clean residential courtyard windows instead of street shopfronts.
    if site.extras.has(ORN_SECONDARY_WING) && site.streets == 0 {
        for (side_idx, span_len, turn) in [(FRONT, plan.w, 0u8), (LEFT, plan.d, 6), (RIGHT, plan.d, 2), (BACK, plan.w, 4)] {
            if plan.seam_on(side_idx) || span_len < 120 {
                continue;
            }
            for (k, pos) in window_centers_in(36, span_len - 36, 140).into_iter().enumerate() {
                let g_hi = round4(site.ground_between(side_idx, f32::from(pos - 24), f32::from(pos + 24))[1]);
                let sill = (gp.lobby + 32).max(g_hi + 24);
                let h = (belt_top - 16 - sill).clamp(28, 52);
                if belt_top - 16 - sill >= 28 {
                    let win = grouped_window(b, p, 48, h, 2, (k as u8 * 3) + 2);
                    let (ax, az) = match side_idx {
                        FRONT => (f32::from(pos), 0.0),
                        LEFT => (0.0, f32::from(pos)),
                        RIGHT => (f32::from(plan.w), f32::from(pos)),
                        _ => (f32::from(pos), f32::from(plan.d)),
                    };
                    b.at(ax, f32::from(sill), az, turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                }
            }
        }
        return;
    }
    // Horizontal belt / water-table separating ground podium from upper storeys.
    match choices.trim.podium_belt {
        PodiumBelt::HeavyMoulded => {
            let draw_belt = |b: &mut Builder, span: [i16; 2]| {
                for (dy, e, levels) in [([-14, -8], 4, ALL), ([-8, -2], 7, 0b111), ([-2, 0], 10, 0b111)] {
                    b.put(Solid::new(p.trim, span, [belt_top + dy[0], belt_top + dy[1]], [-e, INTO]).fine().seen(levels));
                }
            };
            draw_belt(b, [0, plan.w]);
            if plan.corner {
                b.at(0.0, 0.0, 0.0, 6, |b| draw_belt(b, [-plan.d, 0]));
            }
            if plan.right_street {
                b.at(f32::from(plan.w), 0.0, 0.0, 2, |b| draw_belt(b, [0, plan.d]));
            }
            if plan.back_street {
                b.at(f32::from(plan.w), 0.0, f32::from(plan.d), 4, |b| draw_belt(b, [0, plan.w]));
            }
        }
        PodiumBelt::Slim => {
            b.put(Solid::new(p.trim, [0, plan.w], [belt_top - 2, belt_top + 1], [-1, INTO]).fine().seen(ALL));
            if plan.corner {
                b.at(0.0, 0.0, 0.0, 6, |b| {
                    b.put(Solid::new(p.trim, [-plan.d, 0], [belt_top - 2, belt_top + 1], [-1, INTO]).fine().seen(ALL));
                });
            }
            if plan.right_street {
                b.at(f32::from(plan.w), 0.0, 0.0, 2, |b| {
                    b.put(Solid::new(p.trim, [0, plan.d], [belt_top - 2, belt_top + 1], [-1, INTO]).fine().seen(ALL));
                });
            }
            if plan.back_street {
                b.at(f32::from(plan.w), 0.0, f32::from(plan.d), 4, |b| {
                    b.put(Solid::new(p.trim, [0, plan.w], [belt_top - 2, belt_top + 1], [-1, INTO]).fine().seen(ALL));
                });
            }
        }
        PodiumBelt::EdwardianBelt => {
            belt(b, p, [0, plan.w], belt_top);
            if plan.corner {
                b.at(0.0, 0.0, 0.0, 6, |b| belt(b, p, [-plan.d, 0], belt_top));
            }
            if plan.right_street {
                b.at(f32::from(plan.w), 0.0, 0.0, 2, |b| belt(b, p, [0, plan.d], belt_top));
            }
            if plan.back_street {
                b.at(f32::from(plan.w), 0.0, f32::from(plan.d), 4, |b| belt(b, p, [0, plan.w], belt_top));
            }
        }
        PodiumBelt::WaterTable { stoop_at_lobby } => {
            let wt = if gp.trade == HouseTrade::Stoop && stoop_at_lobby && !site.dark_base() {
                gp.lobby
            } else {
                belt_top
            };
            b.put(Solid::new(p.trim, [0, plan.w], [wt - 4, wt + 2], [-4, INTO]).fine().seen(ALL));
            if plan.corner {
                b.at(0.0, 0.0, 0.0, 6, |b| {
                    b.put(Solid::new(p.trim, [-plan.d, 0], [wt - 4, wt + 2], [-4, INTO]).fine().seen(ALL));
                });
            }
            if plan.right_street {
                b.at(f32::from(plan.w), 0.0, 0.0, 2, |b| {
                    b.put(Solid::new(p.trim, [0, plan.d], [wt - 4, wt + 2], [-4, INTO]).fine().seen(ALL));
                });
            }
            if plan.back_street {
                b.at(f32::from(plan.w), 0.0, f32::from(plan.d), 4, |b| {
                    b.put(Solid::new(p.trim, [0, plan.w], [wt - 4, wt + 2], [-4, INTO]).fine().seen(ALL));
                });
            }
        }
    }

    match gp.trade {
        HouseTrade::Grocery | HouseTrade::Cafe => {
            let head_cap = belt_top - 20;
            let want_recessed = choices.entry.recessed_shop_entry;

            // Residential stair entry portal for multi-storey buildings (skipped if front is an internal wing seam).
            if !gp.single_storey && !plan.seam_on(FRONT) {
                let door_at = f32::from(plan.door());
                let ly = gp.lobby;
                let max_h = (head_cap - ly - 18).clamp(74, 86);
                match choices.entry.portal {
                    EntryStyle::ModernSide => modern_side_entry(b, p, door_at, f32::from(ly), 46, max_h, !gp.single_storey),
                    EntryStyle::DecoPortal => deco_lobby_portal(b, p, door_at, f32::from(ly), 50, max_h),
                    EntryStyle::ArchedPortal => arched_portal(b, p, door_at, f32::from(ly), 50, max_h),
                    EntryStyle::RecessedAlcove => recessed_alcove_entry(b, p, door_at, f32::from(ly), [48, max_h], !gp.single_storey, 1),
                    _ => {
                        let lobby_door = street_door(b, p, 46, max_h, 1);
                        b.put(Solid::new(p.base, [plan.door() - 30, plan.door() + 30], [ly - 20, ly], [-8, 4]).fine());
                        b.stand(lobby_door, door_at, f32::from(ly), 0.0, 0, false);
                        let s = 23;
                        for x in [plan.door() - s - 8, plan.door() + s] {
                            b.put(Solid::new(p.trim, [x, x + 8], [ly, ly + max_h + 18], [-4, INTO]).fine());
                        }
                        b.put(Solid::new(p.trim, [plan.door() - s - 10, plan.door() + s + 10], [ly + max_h + 16, ly + max_h + 24], [-6, INTO]).fine());
                        b.lamp(door_at, f32::from(ly + max_h + 6), -8.0, 0.7);
                    }
                }
            }

            // Shopfront / Café display glass bays & open street entrances across every ground zone.
            // Every bay's head is anchored strictly to human street scale (`~2.85..3.1 m` above local sidewalk/floor,
            // NEVER ballooning to 4.5..5.5 m downhill!), separated by solid 40..50 cm masonry piers so wide commercial
            // fronts read as authentic stepped SF storefronts with solid spandrel masonry above downhill bays.
            if !plan.seam_on(FRONT) {
                if site.single_tenant && gp.zones.iter().all(|z| !matches!(z.usage, ZoneUse::Fitted(_))) {
                    // Single-tenant anchor commercial building (`ANC1`, #3232): render one unified storefront across
                    // all ground zones (same architectural joinery color, continuous band, one centered anchor
                    // signboard, zero fabricated neighbor trade signs or striped café awnings).
                    let d = Dress::anchor(site, p.body);
                    let own = d.paint(p);
                    let valid: Vec<(usize, &GroundZone)> = gp.zones.iter().enumerate()
                        .filter(|(_, z)| z.a[1] - z.a[0] >= SHOP_INSET * 2 + 60)
                        .collect();
                    if !valid.is_empty() {
                        let primary_pos = valid.iter().enumerate()
                            .min_by_key(|(_, (_, z))| (z.floor, -(z.a[1] - z.a[0])))
                            .map_or(0, |(pos, _)| pos);
                        let mut planned: Vec<ShopFace> = Vec::with_capacity(valid.len());
                        let mut common_head = i16::MIN;
                        let mut low_g = f32::INFINITY;
                        for (_, z) in &valid {
                            let inner = [z.a[0] + SHOP_INSET, z.a[1] - SHOP_INSET];
                            // Keep every zone's entrance aligned to `z.door_mid` so interior produce stands never block
                            // the doorway and every zone (including both flanks across multi-storey stair halls) stays
                            // 100% walkable from the street (#3232).
                            let dm = shop_door(z.a, z.door_mid);
                            let door_grade = round4(site.ground(FRONT, f32::from(dm)) + 1.0);
                            let entry_y = if (door_grade - z.floor).abs() <= 24 { z.floor } else { z.floor.min(door_grade + 12).max(door_grade - 12) };
                            let face = ShopFace::plan_mode(site, FRONT, inner, Some(dm), entry_y, false, [head_cap, belt_top]);
                            common_head = common_head.max(face.head);
                            let [g_lo, _] = site.ground_between(FRONT, f32::from(inner[0] - 10), f32::from(inner[1] + 10));
                            low_g = low_g.min(g_lo);
                            planned.push(face);
                        }
                        let band = dress::band(common_head, belt_top - 4);
                        let outer_lo = planned[0].span[0] - 10;
                        let outer_hi = planned[planned.len() - 1].span[1] + 10;
                        if let Some(band) = band {
                            if gp.single_storey {
                                dress::joinery(b, &d, [outer_lo, outer_hi], round4(low_g) - 16, band, [true, true]);
                            } else {
                                for face in &planned {
                                    let outer = [face.span[0] - 10, face.span[1] + 10];
                                    let [g_lo, _] = site.ground_between(FRONT, f32::from(outer[0]), f32::from(outer[1]));
                                    dress::joinery(b, &d, outer, round4(g_lo) - 16, band, [true, true]);
                                }
                            }
                        }
                        for face in &planned {
                            face.openings_with_door(b, p, &own, choices.entry.recessed_shop_entry, true);
                        }
                        if let Some(band) = band {
                            let primary_face = &planned[primary_pos];
                            let sign_span = if gp.single_storey { [outer_lo + 10, outer_hi - 10] } else { primary_face.span };
                            let front_span = if gp.single_storey { [outer_lo, outer_hi] } else { [primary_face.span[0] - 10, primary_face.span[1] + 10] };
                            let at = dress::board_anchor(b, &d, sign_span, band, -3, "MARKET", site.seed ^ 17);
                            b.front(front_span, [primary_face.entry_y, band[1]], 0, at);
                        }
                    }
                } else {
                let mut shades = Vec::new();
                for (idx, z) in gp.zones.iter().enumerate() {
                    let is_cafe = z.usage == ZoneUse::Trade(HouseTrade::Cafe);
                    let wide = z.a[1] - z.a[0];
                    let inner = [z.a[0] + SHOP_INSET, z.a[1] - SHOP_INSET];
                    let avail = inner[1] - inner[0];
                    if avail < 60 {
                        continue;
                    }
                    // On wide commercial zones (`>= 280 q` = `7.0 m`), subdivide into 2 human-scale storefronts
                    // (each with its own recessed entrance + 1..2 framed display bays) instead of one giant glass wall.
                    let sub_zones: Vec<([i16; 2], i16)> = if wide >= SPLIT_SHOP_WIDTH {
                        let mid = (inner[0] + inner[1]) / 2;
                        let s0 = [inner[0], mid - 10];
                        let s1 = [mid + 10, inner[1]];
                        let d0 = if z.door_mid < mid { z.door_mid.clamp(s0[0] + 28, s0[1] - 28) } else { (s0[0] + s0[1]) / 2 };
                        let d1 = if z.door_mid >= mid { z.door_mid.clamp(s1[0] + 28, s1[1] - 28) } else { (s1[0] + s1[1]) / 2 };
                        vec![(s0, d0), (s1, d1)]
                    } else {
                        vec![(inner, shop_door(z.a, z.door_mid))]
                    };

                    for (sub_i, (span, door_mid)) in sub_zones.into_iter().enumerate() {
                        let sub_w = span[1] - span[0];
                        if sub_w < 56 {
                            continue;
                        }
                        let door_grade = round4(site.ground(FRONT, f32::from(door_mid)) + 1.0);
                        let entry_y = if sub_i == 0 && (door_grade - z.floor).abs() <= 24 { z.floor } else { z.floor.min(door_grade + 12).max(door_grade - 12) };
                        let face = ShopFace::plan(site, FRONT, span, door_mid, entry_y, is_cafe, [head_cap, belt_top]);
                        let unit = shop_unit(idx, sub_i);
                        if let ZoneUse::Fitted(usage) = z.usage {
                            face.openings(b, p, p, want_recessed);
                            let windows = face.bays.iter().map(|s| ((s.a[0] + s.a[1]) / 2, s.a[1] - s.a[0])).collect();
                            let front = shopfront::Front { usage, span, head: face.head, windows };
                            if let Some(shade) = front.finish(b, p, site, idx, head_cap) {
                                shades.push(shade);
                            }
                            continue;
                        }
                        face.build(b, p, site, unit, choices);
                    }
                }
                for shade in shades {
                    shade.hang(b, p);
                }
                }
            }

            if choices.ground.side_ground == SideGround::Auto {
                for (side_idx, active) in [(LEFT, plan.corner), (RIGHT, plan.right_street)] {
                    if active && !plan.seam_on(side_idx) {
                        shop_flank(b, p, plan, gp, site, choices, side_idx, [head_cap, belt_top]);
                    }
                }
            }
            if plan.back_street && !plan.seam_on(BACK) {
                let ref_floor = gp.lobby;
                for a in window_centers_in(44, plan.w - 44, 156) {
                    let g_hi = round4(site.ground_between(BACK, f32::from(a - 24), f32::from(a + 24))[1]);
                    let sill = (ref_floor + 40).max(g_hi + 28);
                    let h = (head_cap - sill).clamp(26, 48);
                    if head_cap - sill >= 26 {
                        let win = window(b, p, 44, h, 12);
                        b.at(f32::from(a), f32::from(sill), f32::from(plan.d), 4, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                    }
                }
            }
        }
        HouseTrade::Garages => {
            let dark_plinth = site.dark_base();
            for g in &gp.garages {
                let mut put_bay = |mid: f32, width, y| {
                    let door = if choices.ground.modern_garage_door {
                        modern_garage_door(b, p, width, g.door[1])
                    } else {
                        sectional_garage_door(b, p, width, g.door[1], dark_plinth)
                    };
                    if gp.garage_front(g.a).is_some() {
                        b.stand_garage(door, mid, f32::from(y), width);
                    } else {
                        b.stand(door, mid, f32::from(y), 0.0, 0, false);
                    }
                };
                if let Some(front) = gp.garage_front(g.a) {
                    if front.bays.is_empty() {
                        front.windows(b, p, site, g.floor, belt_top);
                    } else {
                        for &(mid, width) in &front.bays {
                            put_bay(f32::from(mid), width, g.floor);
                        }
                    }
                } else if g.a[1] - g.a[0] >= DOUBLE_GARAGE {
                    for (mid, width) in garage_front::pair(g.a) {
                        let y = round4(site.ground(FRONT, f32::from(mid)) + 1.0).clamp(g.floor - 8, g.floor + 8);
                        put_bay(f32::from(mid), width, y);
                    }
                } else {
                    put_bay(f32::from(g.a[0] + g.a[1]) * 0.5, g.door[0], g.floor);
                }
            }
            // Open walkable pedestrian entry beside/between the garages (`GarageStoop` elevates a real stoop!).
            let entry_a = if gp.single_storey {
                f32::from(gp.zones.first().map_or(plan.door(), |z| z.door_mid))
            } else {
                f32::from(plan.door())
            };
            if gp.garage_stoop {
                let door_h = (belt_top - gp.lobby - 36).clamp(72, 82);
                raised_stoop(b, p, entry_a, gp.street_y, STOOP_RISE, 46, door_h);
            } else {
                let max_h = (belt_top - gp.lobby - 18).clamp(74, 88);
                match choices.entry.portal {
                    EntryStyle::ModernSide => modern_side_entry(b, p, entry_a, f32::from(gp.lobby), 48, max_h, !gp.single_storey),
                    EntryStyle::DecoPortal => deco_lobby_portal(b, p, entry_a, f32::from(gp.lobby), 48, max_h),
                    EntryStyle::ArchedPortal => arched_portal(b, p, entry_a, f32::from(gp.lobby), 48, max_h),
                    EntryStyle::RecessedAlcove if gp.fits_apartment_alcove(plan, site, choices, belt_top) => {
                        apartment_alcove(b, p, entry_a, f32::from(gp.lobby));
                    }
                    EntryStyle::RecessedAlcove => {
                        // A full leaf ends beside the first newel in a short
                        // hall. Split the swing to leave a turn to both rooms.
                        let leaves = if !gp.garage_fronts.is_empty() && rooms::short_hall(plan) { 2 } else { 1 };
                        recessed_alcove_entry(b, p, entry_a, f32::from(gp.lobby), [48, max_h], !gp.single_storey, leaves);
                    }
                    _ => {
                        let door = street_door(b, p, 46, max_h, 1);
                        let da = entry_a as i16;
                        b.put(Solid::new(p.base, [da - 28, da + 28], [gp.lobby - 20, gp.lobby], [-8, 4]).fine());
                        b.stand(door, entry_a, f32::from(gp.lobby), 0.0, 0, false);
                        b.lamp(entry_a, f32::from(gp.lobby + max_h + 6), -8.0, 0.7);
                    }
                }
            }
            if choices.trim.fascia_sign && !plan.seam_on(FRONT) && !gp.garage_stoop && belt_top - gp.street_y >= 110 && plan.w >= 140 {
                // Commercial garage/service fascia frieze band above openings (`ORN2_FASCIA`).
                let fa = [12, plan.w - 12];
                b.put(Solid::new(p.shop, fa, [belt_top - 20, belt_top - 4], [-2, INTO]).fine().seen(ALL));
                b.put(Solid::new(p.trim, fa, [belt_top - 4, belt_top - 1], [-5, INTO]).fine().seen(0b111));
                b.put(Solid::new(p.trim, fa, [belt_top - 22, belt_top - 20], [-4, INTO]).fine().seen(0b111));
            }
            if choices.ground.side_ground == SideGround::Auto {
                for (side_idx, active, wall_x, turn) in [(LEFT, plan.corner, 0.0f32, 6u8), (RIGHT, plan.right_street, f32::from(plan.w), 2u8)] {
                    if !active {
                        continue;
                    }
                    // High clerestory windows along side street above garage bay.
                    let n = ((plan.d - 120) / 140).clamp(1, 3);
                    let step = (plan.d - 120) / n.max(1);
                    for k in 0..n {
                        let o = 60 + k * step + step / 2;
                        let g_hi = round4(site.ground(side_idx, f32::from(o)));
                        let sill = (gp.lobby + 44).max(g_hi + 32);
                        let h = (belt_top - 14 - sill).min(40);
                        if h >= 22 {
                            let win = window(b, p, 36, h, 16);
                            b.at(wall_x, f32::from(sill), f32::from(o), turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                        }
                    }
                }
            }
        }
        HouseTrade::Lobby => {
            let portal_a = if gp.single_storey {
                f32::from(gp.zones.first().map_or(plan.door(), |z| z.door_mid))
            } else {
                f32::from(plan.door())
            };
            let max_h = (belt_top - gp.lobby - 22).clamp(76, 90);
            if choices.entry.explicit_portal {
                match choices.entry.portal {
                    EntryStyle::ArchedPortal => arched_portal(b, p, portal_a, f32::from(gp.lobby), 54, max_h),
                    EntryStyle::RecessedAlcove => recessed_alcove_entry(b, p, portal_a, f32::from(gp.lobby), [52, max_h], !gp.single_storey, 1),
                    EntryStyle::ModernSide => modern_side_entry(b, p, portal_a, f32::from(gp.lobby), 50, max_h, !gp.single_storey),
                    _ => deco_lobby_portal(b, p, portal_a, f32::from(gp.lobby), 54, max_h),
                }
            } else {
                deco_lobby_portal(b, p, portal_a, f32::from(gp.lobby), 54, max_h);
            }
            // Flanking ground-floor lobby/office windows clear of the portal and street slope.
            for z in &gp.zones {
                let centers = if gp.single_storey {
                    let mut c = window_centers_in(z.a[0] + 12, (portal_a as i16 - 44).max(z.a[0] + 12), 140);
                    c.extend(window_centers_in((portal_a as i16 + 44).min(z.a[1] - 12), z.a[1] - 12, 140));
                    c
                } else {
                    window_centers_in(z.a[0] + 12, z.a[1] - 12, 148)
                };
                let span_w = if centers.is_empty() { 0 } else { (z.a[1] - z.a[0]) / centers.len() as i16 };
                for mid in centers {
                    if (f32::from(mid) - portal_a).abs() < 56.0 {
                        continue;
                    }
                    let ww = (span_w - 32).clamp(46, 92) & !1;
                    let panes = if ww >= 76 { 3 } else { 2 };
                    let g_hi = round4(site.ground_between(FRONT, f32::from(mid - ww / 2), f32::from(mid + ww / 2))[1]);
                    let sill = (gp.lobby + 34).max(g_hi + 28);
                    let h = (belt_top - 16 - sill).min(56);
                    if h >= 32 {
                        let win = grouped_window(b, p, ww, h, panes, 2);
                        b.stand(win, f32::from(mid), f32::from(sill), 0.0, 0, false);
                    }
                }
            }
            if choices.ground.side_ground == SideGround::Auto {
                for (side_idx, active, wall_x, turn) in [(LEFT, plan.corner, 0.0f32, 6u8), (RIGHT, plan.right_street, f32::from(plan.w), 2u8)] {
                    if !active {
                        continue;
                    }
                    for pos in window_centers_in(36, plan.d - 36, 152) {
                        let g_hi = round4(site.ground_between(side_idx, f32::from(pos - 36), f32::from(pos + 36))[1]);
                        let sill = (gp.lobby + 34).max(g_hi + 28);
                        let h = (belt_top - 16 - sill).min(54);
                        if h >= 32 {
                            let win = grouped_window(b, p, 72, h, 3, 4);
                            b.at(wall_x, f32::from(sill), f32::from(pos), turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                        }
                    }
                }
            }
            if plan.back_street {
                for pos in window_centers_in(44, plan.w - 44, 156) {
                    let g_hi = round4(site.ground_between(BACK, f32::from(pos - 32), f32::from(pos + 32))[1]);
                    let sill = (gp.lobby + 34).max(g_hi + 28);
                    let h = (belt_top - 16 - sill).min(54);
                    if h >= 32 {
                        let win = grouped_window(b, p, 64, h, 2, 6);
                        b.at(f32::from(pos), f32::from(sill), f32::from(plan.d), 4, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                    }
                }
            }
        }
        HouseTrade::Stoop => {
            let stoop_a = if gp.single_storey {
                f32::from(gp.zones.first().map_or(plan.door(), |z| z.door_mid))
            } else {
                f32::from(plan.door())
            };
            let door_h = (plan.first() - SLAB - gp.lobby - 22).clamp(74, 86);
            raised_stoop(b, p, stoop_a, gp.street_y, STOOP_RISE, 46, door_h);
            // Parlor-level tall sash windows flanking the raised stoop + cast-iron foundation grille vents.
            for z in &gp.zones {
                let centers = if gp.single_storey {
                    let mut c = window_centers_in(z.a[0] + 16, (stoop_a as i16 - 46).max(z.a[0] + 16), 112);
                    c.extend(window_centers_in((stoop_a as i16 + 46).min(z.a[1] - 16), z.a[1] - 16, 112));
                    c
                } else {
                    window_centers_in(z.a[0] + 16, z.a[1] - 16, 112)
                };
                for (k, x) in centers.into_iter().enumerate() {
                    if (f32::from(x) - stoop_a).abs() < 48.0 || x < WALL + 20 || x > plan.w - WALL - 20 {
                        continue;
                    }
                    let g_hi = round4(site.ground_between(FRONT, f32::from(x - 18), f32::from(x + 18))[1]);
                    let sill = (gp.lobby + 20).max(g_hi + 16);
                    let h = (plan.first() - SLAB - 16 - sill).clamp(32, 72);
                    if plan.first() - SLAB - 16 - sill >= 28 {
                        let win = victorian_sash_window(b, p, 32, h, (k as u8 * 3) + 1);
                        b.stand(win, f32::from(x), f32::from(sill), 0.0, 0, false);
                    }
                    let g = round4(site.ground(FRONT, f32::from(x)));
                    if gp.lobby - g >= 20 {
                        let vent = b.part("vic foundation vent".into(), |b| {
                            b.put(Solid::new(p.iron, [-12, 12], [0, 10], [-1, 1]).fine().seen(0b11));
                            b.put(Solid::new(0, [-10, 10], [2, 3], [-1, 1]).fine().seen(NEAREST).row(3, 0, 2));
                        });
                        b.stand(vent, f32::from(x), f32::from(gp.lobby - 16), 0.0, 0, false);
                    }
                }
            }
            if choices.ground.side_ground == SideGround::Auto {
                for (side_idx, active, wall_x, turn) in [(LEFT, plan.corner, 0.0f32, 6u8), (RIGHT, plan.right_street, f32::from(plan.w), 2u8)] {
                    if !active {
                        continue;
                    }
                    for (k, o) in window_centers_in(44, plan.d - 44, 136).into_iter().enumerate() {
                        let g_hi = round4(site.ground_between(side_idx, f32::from(o - 18), f32::from(o + 18))[1]);
                        let sill = (gp.lobby + 20).max(g_hi + 16);
                        let h = (plan.first() - SLAB - 16 - sill).min(72);
                        if h >= 28 {
                            let win = victorian_sash_window(b, p, 32, h, (k as u8 * 3) + 5);
                            b.at(wall_x, f32::from(sill), f32::from(o), turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                        }
                    }
                }
            }
        }
    }

    // Explicit side-street ground treatment (`HSX2::side_ground != Auto`): decouples corner flanks from front trade.
    if choices.ground.side_ground != SideGround::Auto {
        build_explicit_side_ground(b, p, plan, gp, site, choices, belt_top);
    }

    // Sidewalk / stoop entry planter boxes (`ORN2_PLANT`), strictly outside doorways, garage aprons, and lot edges.
    if choices.trim.plants && !plan.seam_on(FRONT) {
        let entry_a = if gp.single_storey {
            gp.zones.first().map_or(plan.door(), |z| z.door_mid)
        } else {
            plan.door()
        };
        let is_stoop = gp.trade == HouseTrade::Stoop || gp.garage_stoop;
        let dx = if is_stoop { 42 } else { 38 };
        let o = if is_stoop { -12.0 } else { -10.0 };
        for (idx, pa) in [entry_a - dx, entry_a + dx].into_iter().enumerate() {
            if pa < 14 || pa > plan.w - 14 {
                continue;
            }
            let hits_garage = gp.garages.iter().any(|g| {
                if let Some(front) = gp.garage_front(g.a) {
                    return front.bays.iter().any(|&(mid, width)| (pa - mid).abs() < width / 2 + 12);
                }
                let half = g.door[0] / 2 + 12;
                (pa - (g.a[0] + g.a[1]) / 2).abs() < half
            });
            if hits_garage {
                continue;
            }
            let py = round4(site.ground(FRONT, f32::from(pa)));
            let planter = entry_planter(b, p, site.seed ^ (idx as u32 + 1));
            b.stand(planter, f32::from(pa), f32::from(py), o, 0, false);
        }
    }
}

/// Independent side-street ground-floor treatment (`SideGround::Plain | Windows | Garages | Shop`) so corner
/// side walls stop blindly mirroring front-street retail or sitting blank on residential/industrial corners.
fn build_explicit_side_ground(
    b: &mut Builder,
    p: &Paint,
    plan: &Plan,
    gp: &GroundPlan,
    site: &Site,
    choices: &HouseChoices,
    belt_top: i16,
) {
    let head_cap = belt_top - 20;
    let dark_plinth = site.dark_base();
    for (side_idx, active, wall_x, turn) in [(LEFT, plan.corner, 0.0f32, 6u8), (RIGHT, plan.right_street, f32::from(plan.w), 2u8)] {
        if !active || plan.seam_on(side_idx) {
            continue;
        }
        let (ref_floor, _) = gp.side_shop(side_idx);
        match choices.ground.side_ground {
            SideGround::Auto => {}
            SideGround::Plain => {
                // Solid masonry/plinth wall with small high louvered ventilation grilles near the belt.
                let vent = b.part(format!("side vent grille {} {}", p.trim, p.iron), |b| {
                    b.put(Solid::new(p.trim, [-14, 14], [-2, 16], [-2, 2]).fine().seen(0b111));
                    b.put(Solid::new(p.iron, [-12, 12], [0, 14], [-1, 3]).fine().seen(0b11));
                    b.put(Solid::new(0, [-10, 10], [2, 3], [-1, 2]).fine().seen(NEAREST).row(4, 0, 3));
                });
                for o in window_centers_in(64, plan.d - 64, 180) {
                    let g_hi = round4(site.ground(side_idx, f32::from(o)));
                    let vy = (belt_top - 28).max(g_hi + 48);
                    if vy + 18 <= belt_top - 4 {
                        b.at(wall_x, f32::from(vy), f32::from(o), turn, |b| b.stand(vent, 0.0, 0.0, 0.0, 0, false));
                    }
                }
            }
            SideGround::Windows if !matches!(gp.trade, HouseTrade::Stoop | HouseTrade::Lobby) => {
                // Clean evenly spaced framed ground-floor residential/office windows honoring slope clearance.
                for (k, o) in window_centers_in(44, plan.d - 44, 140).into_iter().enumerate() {
                    let g_hi = round4(site.ground_between(side_idx, f32::from(o - 28), f32::from(o + 28))[1]);
                    let sill = (ref_floor + 28).max(g_hi + 22);
                    let h = (belt_top - 16 - sill).min(56);
                    if h >= 28 {
                        let win = match choices.window.mode {
                            EffectiveWin::VictorianSash => victorian_sash_window(b, p, 34, h, (k as u8 * 3) + 5),
                            EffectiveWin::EdwardianSash | EffectiveWin::RecessedSash => window(b, p, 42, h, (k as u8 * 3) + 3),
                            EffectiveWin::Grouped | EffectiveWin::Ribbon => grouped_window(b, p, 64, h, 2, (k as u8 * 3) + 4),
                        };
                        b.at(wall_x, f32::from(sill), f32::from(o), turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                    }
                }
            }
            SideGround::Garages | SideGround::Windows => {
                let Some(g) = gp.side_openings.iter().find(|g| g.side == side_idx) else {
                    // On a narrow corner the hall itself can touch the left
                    // wall. Light the vestibule ahead of the first tread
                    // (60 q). The opposite hall wall has a partition.
                    if !gp.single_storey && side_idx == LEFT && plan.stair[0] <= WALL + PARTITION {
                        let grade = site.opening_grade(LEFT, 36, 22)[1];
                        let sill = (gp.lobby + 56).max(round4(grade) + 24);
                        let height = (belt_top - 16 - sill).min(40);
                        if height >= 28 {
                            let win = window(b, p, 28, height, 5);
                            b.at(wall_x, f32::from(sill), 36.0, turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                        }
                    }
                    continue;
                };
                if gp.trade == HouseTrade::Lobby && choices.ground.side_ground == SideGround::Windows {
                    g.lobby_windows(b, p, site, gp, belt_top, (wall_x, turn), choices.window.mode);
                    continue;
                }
                let gh = (belt_top - 14 - g.zone.floor).min(choices.ground.garage_h);
                if let Some((mid, gw)) = g.vehicle && gh >= 72 {
                    let door = if choices.ground.modern_garage_door {
                        modern_garage_door(b, p, gw, gh)
                    } else {
                        sectional_garage_door(b, p, gw, gh, dark_plinth)
                    };
                    b.at(wall_x, f32::from(g.zone.floor), f32::from(mid), turn, |b| b.stand_garage(door, 0., 0., gw));
                }
                g.build(b, p, site, belt_top, (wall_x, turn), choices.window.mode);
            }
            SideGround::Shop => {
                shop_flank(b, p, plan, gp, site, choices, side_idx, [head_cap, belt_top]);
            }
        }
    }
}
