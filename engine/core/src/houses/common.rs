//! Shared structural helpers across whole-building architectural styles (#2580).
//!
//! Wall framing, floor slabs, stair-hall planning, roof decks, parapets/copings, stringcourses, and
//! house finalisation live here once so each style (`edwardian`, `brick_commercial`, `stucco_apartment`,
//! `victorian_flat`, `modern_flat`) focuses on its own massing, openings, materials, and ground storey.

use super::build::Builder;
use super::fittings::*;
use super::record::*;
use super::rooms::Display;
use super::*;
use crate::kinds::*;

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
        grey(9)
    }
}

fn is_dark_palette(ci: u8) -> bool {
    if ci < 16 {
        ci >= 9
    } else {
        matches!((ci - 16) % 10, 5 | 6 | 8 | 9)
    }
}

/// Applies `HSE1` `wall_ci` colour truth (preserving the style's cladding material) and `dark_base` overrides.
/// When `wall_ci == 0 && !site.dark_base()`, `p` is left 100% untouched.
pub fn apply_paint_overrides(p: &mut Paint, site: &Site) {
    if let Some(ci) = site.wall_colour() {
        let mat = material(p.body);
        p.body = kind(mat, ci);
        p.shade = kind(material(p.shade), darken_palette(ci));
        let trim_mat = material(p.trim);
        if trim_mat == STEEL {
            p.trim = kind(STEEL, if is_dark_palette(ci) { grey(4) } else { grey(12) });
            p.sash = p.trim;
        } else {
            let trim_ci = if is_dark_palette(ci) {
                colour(3, 0)
            } else if ci == WHITE || (ci >= 16 && (ci - 16) % 10 == 0) {
                colour(3, 1)
            } else {
                colour(3, 0)
            };
            p.trim = kind(trim_mat, trim_ci);
        }
    }
    if site.dark_base() {
        p.base = kind(ROCK, grey(11));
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
    let n = i32::from(site.floors);
    if site.eave_2dm == 0 {
        let first = i32::from(min_ground_y) + i32::from(default_ground_h);
        return (0..=n).map(|i| (first + i * i32::from(STOREY)) as i16).collect();
    }
    let target = i32::from(site.eave_2dm) * 8;
    let min_first = i32::from(min_ground_y) + i32::from(MIN_GROUND_H.min(default_ground_h));
    let default_first = i32::from(min_ground_y) + i32::from(default_ground_h);
    let max_first = i32::from(min_ground_y) + i32::from(MAX_GROUND_H.max(default_ground_h));
    if n == 0 {
        let roof = round4_i32(target).clamp(min_first, i32::from(min_ground_y) + 320);
        return vec![roof as i16];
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
    let (_, _, first, step) = best;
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

/// Effective projecting bay form after combining style defaults with `Site::bay_override`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EffectiveBay {
    None,
    Canted,
    Square,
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

pub const fn effective_bay(style: HouseStyle, site: &Site) -> EffectiveBay {
    match site.bay_override() {
        BayOverride::StyleDefault => match style {
            HouseStyle::Edwardian | HouseStyle::VictorianFlat => EffectiveBay::Canted,
            HouseStyle::BrickCommercial | HouseStyle::StuccoApartment | HouseStyle::ModernFlat => EffectiveBay::None,
        },
        BayOverride::None => EffectiveBay::None,
        BayOverride::Canted => EffectiveBay::Canted,
        BayOverride::Square => EffectiveBay::Square,
    }
}

pub const fn effective_window(style: HouseStyle, site: &Site) -> EffectiveWin {
    match site.window_override() {
        WindowOverride::StyleDefault => match style {
            HouseStyle::Edwardian => EffectiveWin::EdwardianSash,
            HouseStyle::BrickCommercial => EffectiveWin::RecessedSash,
            HouseStyle::StuccoApartment => EffectiveWin::Grouped,
            HouseStyle::VictorianFlat => EffectiveWin::VictorianSash,
            HouseStyle::ModernFlat => EffectiveWin::Ribbon,
        },
        WindowOverride::Sash => match style {
            HouseStyle::VictorianFlat => EffectiveWin::VictorianSash,
            HouseStyle::BrickCommercial => EffectiveWin::RecessedSash,
            _ => EffectiveWin::EdwardianSash,
        },
        WindowOverride::Grouped => EffectiveWin::Grouped,
        WindowOverride::Ribbon => EffectiveWin::Ribbon,
    }
}

pub const fn effective_parapet(style_default: i16, site: &Site) -> i16 {
    match site.roof_override() {
        RoofOverride::StyleDefault => style_default,
        RoofOverride::Flat => 14,
        RoofOverride::Parapet => 36,
        RoofOverride::Cornice => 28,
    }
}

pub const fn has_fire_escape(style: HouseStyle, site: &Site, w: i16) -> bool {
    if w < 360 || site.floors < 2 {
        return false;
    }
    site.fire_escape() || (matches!(style, HouseStyle::BrickCommercial) && site.detail_flags == 0)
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

/// The heights and lines everything is put to.
#[derive(Clone)]
pub struct Plan {
    pub w: i16,
    pub d: i16,
    pub corner: bool,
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
}

impl Plan {
    /// The same house from its other side: what is told of the flats to the right of the stair holds for those to the left.
    pub fn mirrored(&self) -> Self {
        Self { stair: [self.w - self.stair[1], self.w - self.stair[0]], ..self.clone() }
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
    /// Optional horizontal wood clapboard shadow grooves (`(shade_kind, course_height_q)`).
    pub clapboard: Option<(Kind, i16)>,
}

/// Builds the structural shell: outer walls, ground fill/floors, interior plaster, floor slabs, and roof deck.
pub fn shell(b: &mut Builder, p: &Paint, plan: &Plan, steps: &[Hall], opts: ShellOpts) {
    let (w, d) = (plan.w, plan.d);
    let (foot, roof, top) = (-80, plan.roof(), plan.top() - 2);
    b.put(Solid::new(p.body, [0, w], [foot, roof], [0, d]).seen(FAR));
    // The ground it stands on, up to each hall's floor.
    for h in steps {
        b.put(Solid::new(p.base, h.a, [foot, h.y - 4], h.o).seen(NEAR));
        b.put(Solid::new(h.floor, h.a, [h.y - 4, h.y], h.o).seen(NEAR));
    }
    // The walls, exterior cladding outside and plaster within, on a base of concrete.
    let plaster = p.room[0];
    for (at, turn, long, street) in [((0, 0), 0, w, true), ((0, d), 6, d, plan.corner), ((w, 0), 2, d, false), ((w, d), 4, w, false)] {
        b.at(f32::from(at.0), 0.0, f32::from(at.1), turn, |b| {
            b.put(Solid::new(plaster, [4, long - 4], [foot, roof], [4, WALL]).seen(NEAR));
            b.wall(if street { p.body } else { kind(CONCRETE, grey(8)) }, [0, long], [foot, top], [0, 4], ALL, 1);
            if street {
                if let Some((base_kind, band_top)) = opts.base_band {
                    b.put(Solid::new(base_kind, [0, long], [foot, band_top], [0, 4]).seen(ALL));
                }
                if let Some((groove, step)) = opts.clapboard {
                    let y0 = opts.base_band.map_or(plan.lobby, |(_, bt)| bt);
                    let courses = ((top - y0).max(0) / step.max(4)).min(140);
                    let clap = b.part(format!("clapboard {long} {courses} {step} {groove}"), |b| {
                        for i in 0..courses {
                            let y = i * step;
                            b.put(Solid::new(groove, [0, long], [y, y + 1], [-1, 0]).fine().seen(NEAREST));
                        }
                    });
                    b.stand(clap, 0.0, f32::from(y0), 0.0, 0, false);
                }
            }
            let within = b.face([4, long - 4], [foot, roof], WALL, 1.0);
            b.house.faces.push(within);
            // A skirting, within one cell, and no cove, as on the partitions.
            for &y in &plan.floors[..plan.floors.len() - 1] {
                b.put(Solid::new(kind(PLASTER, WHITE), [WALL, long - WALL], [y, y + 4], [WALL, WALL + 1]).fine().seen(NEAR));
            }
            b.put(Solid::new(p.body, [0, long], [roof, top], [4, WALL]));
        });
    }
    for (i, &y) in plan.floors.iter().enumerate() {
        let last = i + 1 == plan.floors.len();
        b.put(Solid::new(p.floor, [WALL, w - WALL], [y - SLAB, y], [WALL, d - WALL]).seen(NEAR));
        b.put(Solid::new(kind(PLASTER, WHITE), [WALL, w - WALL], [y - SLAB, y - SLAB + 4], [WALL, d - WALL]).seen(NEAR));
        if last {
            b.put(Solid::new(p.roof, [WALL, w - WALL], [y - 4, y], [WALL, d - WALL]));
        }
    }
}

/// A belt of trim over the street storey where there is no shop front under it.
pub fn belt(b: &mut Builder, p: &Paint, a: [i16; 2], top: i16) {
    for (y, e, levels) in [([-14, -10], 3, 0b11), ([-10, -3], 6, ALL), ([-3, 0], 9, 0b111)] {
        b.put(Solid::new(p.trim, a, [top + y[0], top + y[1]], [-e, INTO]).fine().seen(levels));
    }
}

/// Slim coping along the non-street party walls (and side wall when mid-block).
pub fn party_coping(b: &mut Builder, plan: &Plan, stone: Kind) {
    let top = plan.top();
    for (at, turn, long) in [((0, plan.d), 6, plan.d), ((plan.w, 0), 2, plan.d), ((plan.w, plan.d), 4, plan.w)] {
        b.at(f32::from(at.0), 0.0, f32::from(at.1), turn, |b| {
            b.put(Solid::new(stone, [0, long], [top - 2, top], [-1, WALL + 1]).fine().seen(0b111));
        });
    }
}

/// A sectional door of wood, a row of lights in its third course.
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
pub fn roof(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site, opts: RoofOpts) {
    if site.is_legacy_edwardian() {
        legacy_roof(b, p, plan, site, opts);
        return;
    }
    let y = plan.roof();
    let [s0, s1] = plan.stair;
    let is_wood = matches!(site.house_style(), HouseStyle::Edwardian | HouseStyle::VictorianFlat);
    let bulkhead_wall = if is_wood { kind(WOOD, material_colour(p.trim)) } else { p.body };
    let mut bulkhead_o = [0i16, 0i16];

    // Enclosed stair bulkhead with walkable flush roof-access door matching the real interior top flight.
    // Single-storey (`floors == 0`) buildings have no stairwell and no stair-to-nowhere bulkhead.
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

    let want_chimneys = opts.chimneys || matches!(site.roof_override(), RoofOverride::Cornice) && is_wood;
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

/// Pushes brick tonal variation skin when `body` is a `BRICK` kind.
/// Handles greyscale brick (`own < 16`) without underflow and keeps surveyed `wall_ci` dominant (`<= 247`).
pub fn push_brick_skin(house: &mut House, body: Kind, custom_wall_ci: bool) {
    if body & 15 == Kind::from(BRICK) {
        let own = material_colour(body);
        if own < 16 {
            let d1 = kind(BRICK, own.saturating_add(1).clamp(1, 15));
            let d2 = kind(BRICK, own.saturating_sub(1).max(1));
            house.skins.push(Skin { of: body, to: [d1, d2, d1], chance: [24, 8, 0] });
            return;
        }
        let hue_base = own - (own - 16) % 10;
        if !custom_wall_ci {
            let tone = |t: u8| kind(BRICK, (u16::from(hue_base) + u16::from(t)).min(u16::from(MAX_WALL_CI)) as u8);
            house.skins.push(Skin { of: body, to: [tone(4), tone(5), tone(4)], chance: [40, 3, 0] });
        } else {
            let alt = kind(BRICK, darken_palette(own));
            house.skins.push(Skin { of: body, to: [alt, alt, alt], chance: [22, 0, 0] });
        }
    }
}

/// Digs the lot footprint and finalises the [`House`].
pub fn finish_house(mut b: Builder, site: &Site, plan: &Plan, right: bool, lowest_floor: i16, front_clear: i16, side_clear: i16) -> House {
    let (w, d) = (plan.w, plan.d);
    b.house.digs.push(Dig { lo: [0, 0], hi: [w, d], y: lowest_floor - 8 });
    let side = if plan.corner { side_clear } else { 8 };
    b.done(site, if right { [0, front_clear, side, 0] } else { [side, front_clear, 0, 0] })
}

/// Clips anything that would project sideways past party walls on a mid-block lot.
pub fn clip_party_overhangs(b: &mut Builder, plan: &Plan, top_margin: i16) {
    if !plan.corner {
        let y = [plan.first() - 60, plan.top() + top_margin];
        b.cut([-60, 0], y, [-90, 4]);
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

/// Computes standard stair door center and `[s0, s1]` bounds that leave usable room widths across narrow, medium, and wide lots.
pub fn layout_stair(w: i16, corner: bool, side_entry: bool) -> (i16, [i16; 2]) {
    let door = if w < 310 || (side_entry && w < 520) {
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

/// Planned upper-storey rhythm, window openings, and optional projecting bays (canted or square).
#[derive(Clone)]
pub struct UpperLayout {
    pub front: Rhythm,
    pub side: Rhythm,
    pub front_wins: Vec<UpperWinSpec>,
    pub side_wins: Vec<UpperWinSpec>,
    pub bay: Bay,
    pub square_bay: SquareBay,
    pub bay_mode: EffectiveBay,
    pub win_mode: EffectiveWin,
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
    let centers = window_centers_in(span[0] + 8, span[1] - 8, 128);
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

/// Plans upper-storey bays and window openings honoring `(style, bay_override, window_override)`.
pub fn plan_upper_layout(site: &Site, style: HouseStyle, w: i16, d: i16, corner: bool, stair: [i16; 2], door: i16) -> UpperLayout {
    let bay_mode = effective_bay(style, site);
    let win_mode = effective_window(style, site);
    let left_span = [WALL, stair[0] - PARTITION];
    let right_span = [stair[1] + PARTITION, w - WALL];

    if bay_mode == EffectiveBay::None {
        let mut front_wins = Vec::new();
        for (span, is_corner_wing) in [(left_span, corner), (right_span, false)] {
            if span[1] - span[0] >= 80 {
                match win_mode {
                    EffectiveWin::Ribbon => front_wins.extend(ribbon_wing_specs(span, is_corner_wing)),
                    EffectiveWin::Grouped => front_wins.extend(grouped_wing_specs(span, is_corner_wing)),
                    EffectiveWin::RecessedSash => front_wins.extend(sash_wing_specs(span, true)),
                    EffectiveWin::EdwardianSash | EffectiveWin::VictorianSash => front_wins.extend(sash_wing_specs(span, false)),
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

        let side_wins = if corner {
            match win_mode {
                EffectiveWin::Ribbon => ribbon_wing_specs([24, d - 24], false),
                EffectiveWin::Grouped => grouped_wing_specs([24, d - 24], false),
                EffectiveWin::RecessedSash => window_centers_in(28, d - 28, 132)
                    .into_iter()
                    .map(|at| UpperWinSpec { at, w: 42, panes: 1, paired: false })
                    .collect(),
                EffectiveWin::EdwardianSash | EffectiveWin::VictorianSash => window_centers_in(28, d - 28, 132)
                    .into_iter()
                    .map(|at| UpperWinSpec { at, w: 36, panes: 1, paired: false })
                    .collect(),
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
            bay_mode,
            win_mode,
        };
    }

    // Canted or Square bay facade rhythm across the flanks, keeping a flat window over the stair door.
    let (mut front_bays, mut flat_a) = (Vec::new(), vec![door]);
    let mut min_bay_wing = 124i16;
    for (span, is_corner_wing) in [(left_span, corner), (right_span, false)] {
        if span[1] - span[0] >= 100 {
            let (wb, ww) = wing_bays(span, is_corner_wing);
            if !wb.is_empty() {
                min_bay_wing = min_bay_wing.min((span[1] - span[0]) / wb.len() as i16);
            }
            front_bays.extend(wb);
            flat_a.extend(ww);
        }
    }
    front_bays.sort_unstable();
    flat_a.sort_unstable();
    let bay_w = (min_bay_wing - 12).clamp(104, 124) & !3;
    let bay = Bay { w: bay_w, out: if bay_w < 114 { 32 } else { 36 } };
    let square_bay = SquareBay { w: bay_w, out: if bay_w < 114 { 28 } else { 34 } };
    let flat_spec = |at: i16| match win_mode {
        EffectiveWin::Ribbon => UpperWinSpec { at, w: 56, panes: 2, paired: false },
        EffectiveWin::Grouped => UpperWinSpec { at, w: 52, panes: 2, paired: false },
        EffectiveWin::VictorianSash => UpperWinSpec { at, w: 32, panes: 1, paired: false },
        EffectiveWin::RecessedSash => UpperWinSpec { at, w: 38, panes: 1, paired: false },
        EffectiveWin::EdwardianSash => UpperWinSpec { at, w: 40, panes: 1, paired: false },
    };
    let front_wins: Vec<UpperWinSpec> = flat_a.iter().copied().map(flat_spec).collect();

    let (side_bays, side_wins) = if corner {
        let (sb, sw) = wing_bays([60, d - 60], false);
        (sb, sw.into_iter().map(flat_spec).collect())
    } else {
        (Vec::new(), Vec::new())
    };
    let front = Rhythm { windows: win_markers(&front_wins, win_mode), bays: front_bays };
    let side = Rhythm { windows: win_markers(&side_wins, win_mode), bays: side_bays };
    UpperLayout { front, side, front_wins, side_wins, bay, square_bay, bay_mode, win_mode }
}

/// Emits one upper-storey window part according to [`EffectiveWin`].
pub fn build_window_part(b: &mut Builder, p: &Paint, mode: EffectiveWin, w: i16, h: i16, panes: i16, paired: bool, dress: u8) -> u16 {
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
    style: HouseStyle,
    bay_wall: Kind,
    seed_base: u32,
) {
    let floors = &plan.floors;
    if floors.len() < 2 {
        return;
    }
    let (sill, high) = match layout.win_mode {
        EffectiveWin::Ribbon => (36, 52),
        EffectiveWin::Grouped => (28, 64),
        EffectiveWin::VictorianSash => (22, 74),
        EffectiveWin::RecessedSash => (24, 72),
        EffectiveWin::EdwardianSash => (26, 68),
    };
    let dress = |side: usize, k: usize, n: usize, i: usize| {
        (site.choice((side * 1000 + k * 79 + n * 19 + i * 7) as u32 + seed_base) * 32.0) as u8
    };
    let win_mode = layout.win_mode;

    for (side, rhythm, wins) in [(0usize, &layout.front, &layout.front_wins), (1, &layout.side, &layout.side_wins)] {
        if side == 1 && !plan.corner {
            continue;
        }
        let turn = [0, 6][side];
        let place = |v: i16| if side == 0 { (f32::from(v), 0.0) } else { (0.0, f32::from(v)) };

        for (k, &v) in rhythm.bays.iter().enumerate() {
            let (a, o) = place(v);
            match layout.bay_mode {
                EffectiveBay::Canted => {
                    if matches!(style, HouseStyle::VictorianFlat) && site.window_override() == WindowOverride::StyleDefault {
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
                                |b, p, w, h, d| build_window_part(b, p, win_mode, w, h, 2, false, d),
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
                                build_window_part(b, p, win_mode, w, h, panes, w >= 60, d)
                            },
                            |b, p, w, h, d| build_window_part(b, p, side_mode, w, h, 1, false, d),
                            |n, i| dress(side, k, n, i),
                        );
                    });
                }
                EffectiveBay::None => {}
            }
        }

        for (k, spec) in wins.iter().enumerate() {
            let (a, o) = place(spec.at);
            for (n, pair) in floors.windows(2).enumerate() {
                let y = pair[0];
                let clear = (pair[1] - SLAB - y).max(56);
                let eff_sill = sill.min((clear - 44).max(16));
                let eff_high = high.min((clear - eff_sill - 10).max(28));
                let win = build_window_part(b, p, win_mode, spec.w, eff_high, spec.panes, spec.paired, dress(side, 20 + k, n, 0));
                b.at(a, f32::from(y + eff_sill), o, turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
            }
        }

        // Style-appropriate floor stringcourses on multi-storey walls.
        let long = if side == 0 { [0, plan.w] } else { [-plan.d, 0] };
        match style {
            HouseStyle::Edwardian | HouseStyle::VictorianFlat => {
                if floors.len() >= 3 {
                    let h_band = if matches!(style, HouseStyle::Edwardian) { 6 } else { 5 };
                    let out = if matches!(style, HouseStyle::Edwardian) { 2 } else { 3 };
                    for &y in &floors[1..floors.len() - 1] {
                        b.at(0.0, 0.0, 0.0, turn, |b| b.put(Solid::new(p.trim, long, [y - h_band, y], [-out, 3]).fine().seen(0b111)));
                    }
                }
            }
            HouseStyle::BrickCommercial => {
                if floors.len() >= 3 {
                    let y = floors[floors.len() - 2];
                    b.at(0.0, 0.0, 0.0, turn, |b| b.put(Solid::new(p.trim, long, [y - 4, y], [-2, INTO]).fine().seen(0b111)));
                }
            }
            HouseStyle::StuccoApartment | HouseStyle::ModernFlat => {}
        }
    }

    build_fire_escape_if_needed(b, p, plan, site, style, layout);
}

/// Emits a wrought-iron street fire escape on qualifying multi-storey fronts (`w >= 9 m`, `floors >= 2`),
/// placed strictly at a flat window bay clear of any projecting bay windows.
pub fn build_fire_escape_if_needed(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site, style: HouseStyle, layout: &UpperLayout) {
    if !has_fire_escape(style, site, plan.w) || plan.floors.len() < 3 {
        return;
    }
    let bay_half = layout.bay.w / 2 + 44;
    let clear_of_bays = |c: i16| layout.front.bays.iter().all(|&bay_a| (c - bay_a).abs() >= bay_half);
    let at = layout
        .front_wins
        .iter()
        .map(|s| s.at)
        .filter(|&c| c >= 60 && c <= plan.w - 60 && clear_of_bays(c))
        .min_by_key(|&c| (c - plan.w / 2).abs())
        .or_else(|| {
            let d = plan.door();
            (d >= 52 && d <= plan.w - 52 && clear_of_bays(d)).then_some(d)
        });
    if let Some(pos) = at {
        b.at(f32::from(pos), 0.0, 0.0, 0, |b| fire_escape(b, p, &plan.floors, 84));
    }
}

/// Builds the street roofline honoring `RoofOverride` across flat facades, canted bays, and square bays.
#[allow(clippy::too_many_arguments)]
pub fn build_roofline(
    b: &mut Builder,
    p: &Paint,
    plan: &Plan,
    site: &Site,
    bay_mode: EffectiveBay,
    square_bay: SquareBay,
    bay_wall: Kind,
    style: HouseStyle,
    default_fn: impl FnOnce(&mut Builder, &Paint, &Plan),
) {
    let roof = plan.roof();
    let top = plan.top();
    let has_bays = plan.floors.len() >= 2 && bay_mode != EffectiveBay::None;
    match site.roof_override() {
        RoofOverride::StyleDefault => {
            default_fn(b, p, plan);
            // If `bay_override` added projecting bays onto a normally-flat style, cap those bays cleanly too.
            if has_bays && matches!(style, HouseStyle::BrickCommercial | HouseStyle::StuccoApartment | HouseStyle::ModernFlat) {
                for (side, bays) in [(0usize, &plan.front.bays), (1, &plan.side.bays)] {
                    if side == 1 && !plan.corner {
                        continue;
                    }
                    let turn = [0, 6][side];
                    for &pos in bays {
                        let (a, o) = if side == 0 { (f32::from(pos), 0.0) } else { (0.0, f32::from(pos)) };
                        b.at(a, 0.0, o, turn, |b| match (style, bay_mode) {
                            (HouseStyle::BrickCommercial, EffectiveBay::Canted) => plan.bay.cornice(b, p, top),
                            (HouseStyle::BrickCommercial, EffectiveBay::Square) => square_bay.cornice(b, p, bay_wall, roof, top),
                            (HouseStyle::StuccoApartment, EffectiveBay::Canted) => plan.bay.parapet_cap(b, p, bay_wall, roof, top),
                            (HouseStyle::StuccoApartment, EffectiveBay::Square) => square_bay.parapet_cap(b, p, bay_wall, roof, top),
                            (HouseStyle::ModernFlat, EffectiveBay::Canted) => plan.bay.flat_coping(b, p, bay_wall, roof, top),
                            (HouseStyle::ModernFlat, EffectiveBay::Square) => square_bay.flat_coping(b, p, bay_wall, roof, top),
                            _ => {}
                        });
                    }
                }
            }
        }
        RoofOverride::Flat => {
            flat_coping(b, p, [0, plan.w], top);
            if plan.corner {
                b.at(0.0, 0.0, 0.0, 6, |b| flat_coping(b, p, [-plan.d, 0], top));
            }
            if has_bays {
                for (side, bays) in [(0usize, &plan.front.bays), (1, &plan.side.bays)] {
                    if side == 1 && !plan.corner {
                        continue;
                    }
                    let turn = [0, 6][side];
                    for &pos in bays {
                        let (a, o) = if side == 0 { (f32::from(pos), 0.0) } else { (0.0, f32::from(pos)) };
                        b.at(a, 0.0, o, turn, |b| match bay_mode {
                            EffectiveBay::Canted => plan.bay.flat_coping(b, p, bay_wall, roof, top),
                            EffectiveBay::Square => square_bay.flat_coping(b, p, bay_wall, roof, top),
                            EffectiveBay::None => {}
                        });
                    }
                }
            }
            party_coping(b, plan, p.trim);
        }
        RoofOverride::Parapet => {
            stepped_parapet(b, p, [0, plan.w], roof, plan.parapet, 20);
            if plan.corner {
                b.at(0.0, 0.0, 0.0, 6, |b| stepped_parapet(b, p, [-plan.d, 0], roof, plan.parapet, 0));
            }
            if has_bays {
                for (side, bays) in [(0usize, &plan.front.bays), (1, &plan.side.bays)] {
                    if side == 1 && !plan.corner {
                        continue;
                    }
                    let turn = [0, 6][side];
                    for &pos in bays {
                        let (a, o) = if side == 0 { (f32::from(pos), 0.0) } else { (0.0, f32::from(pos)) };
                        b.at(a, 0.0, o, turn, |b| match bay_mode {
                            EffectiveBay::Canted => plan.bay.parapet_cap(b, p, bay_wall, roof, top),
                            EffectiveBay::Square => square_bay.parapet_cap(b, p, bay_wall, roof, top),
                            EffectiveBay::None => {}
                        });
                    }
                }
            }
            party_coping(b, plan, kind(CONCRETE, grey(3)));
        }
        RoofOverride::Cornice => {
            if matches!(style, HouseStyle::BrickCommercial) {
                heavy_cornice(b, p, [0, plan.w], top);
                if plan.corner {
                    b.at(0.0, 0.0, 0.0, 6, |b| heavy_cornice(b, p, [-plan.d, 0], top));
                }
            } else {
                cornice(b, p, [0, plan.w], top);
                if plan.corner {
                    b.at(0.0, 0.0, 0.0, 6, |b| cornice(b, p, [-plan.d, 0], top));
                }
            }
            if has_bays {
                for (side, bays) in [(0usize, &plan.front.bays), (1, &plan.side.bays)] {
                    if side == 1 && !plan.corner {
                        continue;
                    }
                    let turn = [0, 6][side];
                    for &pos in bays {
                        let (a, o) = if side == 0 { (f32::from(pos), 0.0) } else { (0.0, f32::from(pos)) };
                        b.at(a, 0.0, o, turn, |b| match bay_mode {
                            EffectiveBay::Canted => plan.bay.cornice(b, p, top),
                            EffectiveBay::Square => square_bay.cornice(b, p, bay_wall, roof, top),
                            EffectiveBay::None => {}
                        });
                    }
                }
            }
            party_coping(b, plan, kind(CONCRETE, grey(5)));
        }
    }
}

/// One walkable ground-floor zone along the street front.
#[derive(Clone, Copy)]
pub struct GroundZone {
    pub a: [i16; 2],
    pub floor: i16,
    pub door_mid: i16,
}

/// Ground-floor trade layout shared across all five architectural styles and `floors == 0..=10`.
#[derive(Clone)]
pub struct GroundPlan {
    pub trade: HouseTrade,
    pub street_y: i16,
    pub lobby: i16,
    pub zones: Vec<GroundZone>,
    pub garages: Vec<Garage>,
    pub single_storey: bool,
}

/// Plans the ground-floor zones, elevations, and garage bays for any `(style, trade, floors)` combination.
pub fn plan_ground(site: &Site, style: HouseStyle, w: i16, stair: [i16; 2], door: i16) -> GroundPlan {
    let trade = site.house_trade();
    let single_storey = site.floors == 0;
    let ground = |a: i16| round4(site.ground(FRONT, f32::from(a)) + 1.0);
    let street_y = ground(door);
    let lobby = if trade == HouseTrade::Stoop { street_y + STOOP_RISE } else { street_y };

    let mut zones = Vec::new();
    let mut garages = Vec::new();

    if single_storey {
        // Single-storey building: no stairwell; open full width (stepped in 2 zones on wide steep hills).
        let g_lo = ground(24);
        let g_hi = ground((w - 24).max(24));
        let spans: Vec<[i16; 2]> = if w >= 400 && (g_lo - g_hi).abs() >= 48 && matches!(trade, HouseTrade::Grocery | HouseTrade::Cafe) {
            let mid = w / 2;
            vec![[WALL, mid - 3], [mid + 3, w - WALL]]
        } else {
            vec![[WALL, w - WALL]]
        };
        for span in spans {
            let wide = span[1] - span[0];
            let mid = (span[0] + span[1]) / 2;
            let door_mid = match trade {
                HouseTrade::Grocery | HouseTrade::Cafe => (span[0] + wide / 3).clamp(span[0] + 34, span[1] - 34),
                HouseTrade::Garages => (span[0] + 36).min(mid),
                HouseTrade::Lobby | HouseTrade::Stoop => mid,
            };
            let floor = match trade {
                HouseTrade::Stoop => ground(door_mid) + STOOP_RISE,
                HouseTrade::Lobby => ground(door_mid),
                HouseTrade::Grocery | HouseTrade::Cafe | HouseTrade::Garages => ground(door_mid),
            };
            zones.push(GroundZone { a: span, floor, door_mid });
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
        return GroundPlan { trade, street_y: street_eff, lobby: lobby_eff, zones, garages, single_storey };
    }

    // Multi-storey building (`floors >= 1`): flanking zones beside the central/side stair hall `[stair[0], stair[1]]`.
    for span in [[WALL, stair[0] - PARTITION], [stair[1] + PARTITION, w - WALL]] {
        let wide = span[1] - span[0];
        if wide < 100 {
            continue;
        }
        let inner = [span[0] + 10, span[1] - 10];
        let avail = inner[1] - inner[0];
        let door_w = 46.min((avail - 16).max(32));
        let door_mid = if span[0] < stair[0] { inner[1] - door_w / 2 - 4 } else { inner[0] + door_w / 2 + 4 };
        let floor = match trade {
            HouseTrade::Grocery | HouseTrade::Cafe => ground(door_mid),
            HouseTrade::Garages => ground((span[0] + span[1]) / 2),
            HouseTrade::Lobby | HouseTrade::Stoop => lobby,
        };
        zones.push(GroundZone { a: span, floor, door_mid });
        if trade == HouseTrade::Garages {
            let max_dw = if matches!(style, HouseStyle::ModernFlat) { 196 } else { 116 };
            let door_w = (wide - 24).clamp(76, max_dw) & !1;
            let door_h = if matches!(style, HouseStyle::ModernFlat) { 88 } else { 86 };
            garages.push(Garage { a: span, floor, door: [door_w, door_h] });
        }
    }
    GroundPlan { trade, street_y, lobby, zones, garages, single_storey }
}

/// Ground-floor slabs for `common::shell` across all 5 trades and `floors == 0..=10`.
pub fn ground_halls(plan: &Plan, gp: &GroundPlan, style: HouseStyle) -> Vec<Hall> {
    let back = plan.d - WALL;
    let [s0, s1] = plan.stair;
    let zone_floor = match gp.trade {
        HouseTrade::Grocery => kind(CONCRETE, colour(3, 7)),
        HouseTrade::Cafe => kind(WOOD, colour(2, 8)),
        HouseTrade::Garages => kind(CONCRETE, grey(8)),
        HouseTrade::Lobby => kind(CONCRETE, colour(3, 1)),
        HouseTrade::Stoop => kind(WOOD, colour(2, 8)),
    };
    let lobby_floor = match (gp.trade, style) {
        (HouseTrade::Lobby, _) => kind(CONCRETE, colour(3, 1)),
        (HouseTrade::Garages, HouseStyle::ModernFlat) => kind(CONCRETE, grey(5)),
        _ => kind(CONCRETE, colour(3, 7)),
    };
    let mut out = Vec::new();
    for z in &gp.zones {
        out.push(Hall { a: z.a, o: [0, back], y: z.floor, floor: zone_floor });
    }
    if !gp.single_storey {
        out.push(Hall { a: [(s0 - PARTITION).max(WALL), (s1 + PARTITION).min(plan.w - WALL)], o: [0, back], y: gp.lobby, floor: lobby_floor });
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
        let door_y = gp.lobby.min(z.floor);
        if z.a[1] <= plan.stair[0] {
            left.push((74, door_y));
        } else if z.a[0] >= plan.stair[1] {
            right.push((74, door_y));
        }
    }
    (left, right)
}

/// Builds the street-facing ground elevation for all five [`HouseTrade`] variants across all styles.
#[allow(clippy::too_many_arguments)]
pub fn build_ground_facade(b: &mut Builder, p: &Paint, plan: &Plan, gp: &GroundPlan, site: &Site, style: HouseStyle, base_top: i16) {
    let belt_top = base_top.min(plan.first() - 12);
    // Horizontal belt / water-table separating ground podium from upper storeys.
    match style {
        HouseStyle::BrickCommercial => {
            for (dy, e, levels) in [([-14, -8], 4, ALL), ([-8, -2], 7, 0b111), ([-2, 0], 10, 0b111)] {
                b.put(Solid::new(p.trim, [0, plan.w], [belt_top + dy[0], belt_top + dy[1]], [-e, INTO]).fine().seen(levels));
            }
            if plan.corner {
                b.at(0.0, 0.0, 0.0, 6, |b| {
                    for (dy, e, levels) in [([-14, -8], 4, ALL), ([-8, -2], 7, 0b111), ([-2, 0], 10, 0b111)] {
                        b.put(Solid::new(p.trim, [-plan.d, 0], [belt_top + dy[0], belt_top + dy[1]], [-e, INTO]).fine().seen(levels));
                    }
                });
            }
        }
        HouseStyle::ModernFlat => {
            b.put(Solid::new(p.trim, [0, plan.w], [belt_top - 2, belt_top + 1], [-1, INTO]).fine().seen(ALL));
            if plan.corner {
                b.at(0.0, 0.0, 0.0, 6, |b| {
                    b.put(Solid::new(p.trim, [-plan.d, 0], [belt_top - 2, belt_top + 1], [-1, INTO]).fine().seen(ALL));
                });
            }
        }
        HouseStyle::Edwardian => {
            belt(b, p, [0, plan.w], belt_top);
            if plan.corner {
                b.at(0.0, 0.0, 0.0, 6, |b| belt(b, p, [-plan.d, 0], belt_top));
            }
        }
        HouseStyle::StuccoApartment | HouseStyle::VictorianFlat => {
            let wt = if gp.trade == HouseTrade::Stoop && matches!(style, HouseStyle::VictorianFlat) && !site.dark_base() {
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
        }
    }

    match gp.trade {
        HouseTrade::Grocery | HouseTrade::Cafe => {
            let is_cafe = gp.trade == HouseTrade::Cafe;
            let head = (belt_top - 22).max(gp.lobby + 92);
            let front_foot = round4(site.ground_between(FRONT, 0.0, f32::from(plan.w))[0]) - 16;
            if matches!(style, HouseStyle::BrickCommercial) || site.dark_base() {
                b.put(Solid::new(p.base, [0, plan.w], [front_foot, front_foot + 24], [-1, 4]).fine().seen(0b111));
            }

            // Residential stair entry portal for multi-storey buildings.
            if !gp.single_storey {
                let door_at = f32::from(plan.door());
                let ly = gp.lobby;
                let max_h = (head - ly - 18).clamp(74, 86);
                match style {
                    HouseStyle::ModernFlat => modern_side_entry(b, p, door_at, f32::from(ly), 46, max_h),
                    HouseStyle::StuccoApartment => deco_lobby_portal(b, p, door_at, f32::from(ly), 50, max_h),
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
            let signs: &[&str] = if is_cafe {
                &["CAFE", "COFFEE", "BAKERY", "BISTRO"]
            } else {
                &["DRY GOODS", "MERCHANT", "GROCERY", "MARKET"]
            };
            for (idx, z) in gp.zones.iter().enumerate() {
                let wide = z.a[1] - z.a[0];
                let inner = [z.a[0] + 10, z.a[1] - 10];
                let avail = inner[1] - inner[0];
                if avail < 60 {
                    continue;
                }
                let door_w = 46.min(avail - 14);
                let door_h = (head - z.floor - 18).clamp(76, 88);
                let shop_entry = street_door(b, p, door_w, door_h, 1);
                b.put(Solid::new(p.base, [z.door_mid - door_w / 2 - 4, z.door_mid + door_w / 2 + 4], [z.floor - 20, z.floor], [-8, 4]).fine());
                b.stand(shop_entry, f32::from(z.door_mid), f32::from(z.floor), 0.0, 0, false);

                // Glazing spans on either/both sides of the open entrance door.
                let spans = [
                    [inner[0], z.door_mid - door_w / 2 - 8],
                    [z.door_mid + door_w / 2 + 8, inner[1]],
                ];
                let bar = (head - 30).max(z.floor + 70);
                for gspan in spans {
                    let gw = gspan[1] - gspan[0];
                    if gw < 40 {
                        continue;
                    }
                    let n_bays = (gw / 110).clamp(1, 3);
                    let step = gw / n_bays;
                    for k in 0..n_bays {
                        let b0 = gspan[0] + k * step;
                        let b1 = b0 + step - 8;
                        let bw = (b1 - b0).max(32);
                        let [low, high] = site.ground_between(FRONT, f32::from(b0), f32::from(b1));
                        let min_sill = if is_cafe { z.floor + 14 } else { z.floor + 16 };
                        let sill = min_sill.max(round4(high) + 12).min(bar - 22);
                        if bar - sill < 18 {
                            continue;
                        }
                        let win = if is_cafe {
                            cafe_shopfront(b, p, bw, round4(low) - 16, sill, bar, head)
                        } else {
                            commercial_shopfront(b, p, bw, round4(low) - 16, sill, bar, head)
                        };
                        b.stand(win, f32::from((b0 + b1) / 2), 0.0, 0.0, 0, false);
                    }
                }
                // Fascia sign mounted strictly on solid masonry/wood entablature above both transoms and door head.
                let door_clear_top = z.floor + door_h + 18;
                if wide >= 130 && belt_top - head >= 22 && door_clear_top <= belt_top - 18 {
                    let name = signs[(site.seed as usize + idx) % signs.len()];
                    let bw = board_width(name, 14).min(wide - 24);
                    if bw >= 36 {
                        let mid = (z.a[0] + z.a[1]) / 2;
                        // Architectural signboard frieze backing behind the fascia sign (ensures solid anchor at any turn).
                        b.put(Solid::new(p.base, [mid - bw / 2 - 4, mid + bw / 2 + 4], [belt_top - 19, belt_top - 2], [-2, INTO]).fine().seen(ALL));
                        name_board(b, [mid, belt_top - 4, -1], [bw, 14], [p.shop, p.gold, p.trim], name, [false, true], site.seed ^ (idx as u32 + 17));
                    }
                }
            }

            // Corner side-street glazing bays stepping along the side slope.
            if plan.corner {
                let side_len = (plan.d - 80).max(0);
                let n_side = (side_len / 130).clamp(1, 4);
                let step = side_len / n_side.max(1);
                let ref_floor = gp.zones.first().map_or(gp.lobby, |z| z.floor);
                for k in 0..n_side {
                    let o0 = 40 + k * step;
                    let o1 = o0 + step - 18;
                    if o1 - o0 < 40 {
                        continue;
                    }
                    let [low, high] = site.ground_between(LEFT, f32::from(o0), f32::from(o1));
                    let bar = (head - 30).max(ref_floor + 70);
                    let sill = (ref_floor + 16).max(round4(high) + 14).min(bar - 20);
                    if bar - sill >= 20 {
                        let win = if is_cafe {
                            cafe_shopfront(b, p, o1 - o0, round4(low) - 16, sill, bar, head)
                        } else {
                            commercial_shopfront(b, p, o1 - o0, round4(low) - 16, sill, bar, head)
                        };
                        b.at(0.0, 0.0, f32::from((o0 + o1) / 2), 6, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                    }
                }
            }
        }
        HouseTrade::Garages => {
            for g in &gp.garages {
                let span = g.a[1] - g.a[0];
                if span >= 340 {
                    let each_w = ((span - 44) / 2).clamp(112, 180) & !1;
                    for mid in [g.a[0] + span / 4, g.a[1] - span / 4] {
                        let g_y = round4(site.ground(FRONT, f32::from(mid)) + 1.0).clamp(g.floor - 8, g.floor + 8);
                        let door = if matches!(style, HouseStyle::ModernFlat) {
                            modern_garage_door(b, p, each_w, g.door[1])
                        } else {
                            garage_door(b, p, each_w, g.door[1])
                        };
                        b.stand(door, f32::from(mid), f32::from(g_y), 0.0, 0, false);
                    }
                } else {
                    let mid = f32::from(g.a[0] + g.a[1]) * 0.5;
                    let door = if matches!(style, HouseStyle::ModernFlat) {
                        modern_garage_door(b, p, g.door[0], g.door[1])
                    } else {
                        garage_door(b, p, g.door[0], g.door[1])
                    };
                    b.stand(door, mid, f32::from(g.floor), 0.0, 0, false);
                }
            }
            // Open walkable pedestrian entry beside/between the garages.
            let entry_a = if gp.single_storey {
                f32::from(gp.zones.first().map_or(plan.door(), |z| z.door_mid))
            } else {
                f32::from(plan.door())
            };
            let max_h = (belt_top - gp.lobby - 18).clamp(74, 88);
            match style {
                HouseStyle::ModernFlat => modern_side_entry(b, p, entry_a, f32::from(gp.lobby), 48, max_h),
                HouseStyle::StuccoApartment => deco_lobby_portal(b, p, entry_a, f32::from(gp.lobby), 48, max_h),
                _ => {
                    let door = street_door(b, p, 46, max_h, 1);
                    let da = entry_a as i16;
                    b.put(Solid::new(p.base, [da - 28, da + 28], [gp.lobby - 20, gp.lobby], [-8, 4]).fine());
                    b.stand(door, entry_a, f32::from(gp.lobby), 0.0, 0, false);
                    b.lamp(entry_a, f32::from(gp.lobby + max_h + 6), -8.0, 0.7);
                }
            }
            if plan.corner {
                // High clerestory windows along side street above garage bay.
                let n = ((plan.d - 120) / 140).clamp(1, 3);
                let step = (plan.d - 120) / n.max(1);
                for k in 0..n {
                    let o = 60 + k * step + step / 2;
                    let g_hi = round4(site.ground(LEFT, f32::from(o)));
                    let sill = (gp.lobby + 44).max(g_hi + 32);
                    let h = (belt_top - 14 - sill).min(40);
                    if h >= 22 {
                        let win = window(b, p, 36, h, 16);
                        b.at(0.0, f32::from(sill), f32::from(o), 6, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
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
            deco_lobby_portal(b, p, portal_a, f32::from(gp.lobby), 54, max_h);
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
                    let sill = (gp.lobby + 28).max(g_hi + 20);
                    let h = (belt_top - 14 - sill).min(56);
                    if h >= 26 {
                        let win = grouped_window(b, p, ww, h, panes, 2);
                        b.stand(win, f32::from(mid), f32::from(sill), 0.0, 0, false);
                    }
                }
            }
            if plan.corner {
                for pos in window_centers_in(36, plan.d - 36, 152) {
                    let g_hi = round4(site.ground_between(LEFT, f32::from(pos - 36), f32::from(pos + 36))[1]);
                    let sill = (gp.lobby + 28).max(g_hi + 20);
                    let h = (belt_top - 14 - sill).min(54);
                    if h >= 26 {
                        let win = grouped_window(b, p, 72, h, 3, 4);
                        b.at(0.0, f32::from(sill), f32::from(pos), 6, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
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
            if plan.corner {
                for (k, o) in window_centers_in(44, plan.d - 44, 136).into_iter().enumerate() {
                    let g_hi = round4(site.ground_between(LEFT, f32::from(o - 18), f32::from(o + 18))[1]);
                    let sill = (gp.lobby + 20).max(g_hi + 16);
                    let h = (plan.first() - SLAB - 16 - sill).min(72);
                    if h >= 28 {
                        let win = victorian_sash_window(b, p, 32, h, (k as u8 * 3) + 5);
                        b.at(0.0, f32::from(sill), f32::from(o), 6, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                    }
                }
            }
        }
    }
}
