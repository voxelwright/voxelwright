//! Shared structural helpers across whole-building architectural styles (#2580).
//!
//! Wall framing, floor slabs, stair-hall planning, roof decks, parapets/copings, stringcourses, and
//! house finalisation live here once so each style (`edwardian`, `brick_commercial`, `stucco_apartment`,
//! `victorian_flat`, `modern_flat`) focuses on its own massing, openings, materials, and ground storey.

use super::build::Builder;
use super::choices::{BayCapStyle, HouseChoices, PartyCoping, PodiumBelt, RoofCrown, Stringcourse};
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
/// Architectural upper-storey height bounds when `eave_2dm > 0` (`2.7 m..=4.2 m` standard, up to `6.0 m` on tall commercial/civic halls).
pub const MIN_UPPER_Q: i16 = 108;
pub const MAX_UPPER_Q: i16 = 168;
pub const MAX_TALL_UPPER_Q: i16 = 240;
/// Architectural ground-storey height bounds when `eave_2dm > 0` (`3.2 m..=5.6 m` standard, up to `6.4 m` on tall halls).
pub const MIN_GROUND_H: i16 = 128;
pub const MAX_GROUND_H: i16 = 224;
pub const MAX_TALL_GROUND_H: i16 = 256;

/// Minimum physically walkable ground-storey floor-to-floor height (quarter cells) when `eave_2dm > 0`.
/// Keeps standard defaults (`SHOP_STOREY`, `GARAGE_STOREY`, `LOBBY_STOREY`) whenever `eave_2dm` has room,
/// and compresses smoothly on tight 2-storey houses and sloped lots without forcing roofs past measured lidar eaves.
#[inline]
pub const fn min_ground_h_for(trade: HouseTrade, single_storey: bool) -> i16 {
    if single_storey {
        96
    } else {
        match trade {
            HouseTrade::Garages => 104,
            HouseTrade::Stoop => 100,
            HouseTrade::Grocery | HouseTrade::Cafe | HouseTrade::Lobby => 112,
        }
    }
}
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

/// Subtle 1-step adjacent masonry tone (`1..=247`) for brick tonal wear without stark black speckles.
fn subtle_brick_alt(ci: u8) -> u8 {
    if ci < 16 {
        return ci.saturating_add(1).clamp(1, 15);
    }
    let hue = (ci - 16) / 10;
    let tone = (ci - 16) % 10;
    let next_tone: u8 = match tone {
        0 => 1,
        1 => 2,
        2 => 7,
        3 => 8,
        4 => 3,
        5 => 8,
        6 => 9,
        7 => 8,
        8 => 9,
        _ => 6,
    };
    let candidate = 16u16 + u16::from(hue) * 10 + u16::from(next_tone);
    if candidate <= u16::from(MAX_WALL_CI) {
        candidate as u8
    } else {
        16 + next_tone
    }
}

fn is_dark_palette(ci: u8) -> bool {
    if ci < 16 {
        ci >= 9
    } else {
        matches!((ci - 16) % 10, 5 | 6 | 8 | 9)
    }
}

/// Applies `HSX2` cladding material, `HSE1` `wall_ci` colour truth, `trim_ci`/`base_ci`, and `dark_base` overrides.
/// When `cladding == Auto && wall_ci == 0 && trim_ci == 0 && base_ci == 0 && !site.dark_base()`, `p` is left 100% untouched.
pub fn apply_paint_overrides(p: &mut Paint, site: &Site) {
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
        let dark_sash = site.extras.has2(ORN2_DARK_SASH)
            || mat == CONCRETE
            || site.extras.has(ORN_ARCHED_LINTELS);
        if trim_mat == STEEL {
            // Light-sash stucco ModernFlat uses matte crisp white frames (85% of residential in SF photos; #2580),
            // while dark-sash (`ORN2_DARK_SASH`) commercial/industrial/concrete buildings keep dark steel.
            let light_stucco_frame = mat == PLASTER && !dark_sash;
            if light_stucco_frame {
                p.trim = kind(CONCRETE, WHITE);
                p.sash = kind(WOOD, WHITE);
                // Residential `ModernFlat` garage doors (`p.accent` in `modern_garage_door`): 65% light / 35% dark
                // across all residential (`15%` via `ORN2_DARK_SASH` + `4/17` of the remaining `85%` = `35%` dark;
                // `13/17` of `85%` = `65%` light, varied across white, cream, wall-colour, and pale sand wood).
                if site.house_style() == HouseStyle::ModernFlat {
                    if site.choice(0x4741) >= (4.0 / 17.0) {
                        p.accent = match ((site.choice(0x4742) * 4.0) as u32) % 4 {
                            0 => kind(WOOD, WHITE),
                            1 => kind(WOOD, colour(3, 0)),
                            2 => kind(WOOD, if dark { colour(3, 0) } else { ci }),
                            _ => kind(WOOD, colour(2, 1)),
                        };
                    } else {
                        p.accent = kind(CONCRETE, grey(11));
                    }
                }
            } else {
                p.trim = kind(STEEL, if dark { grey(4) } else { grey(12) });
                p.sash = p.trim;
            }
        } else {
            let trim_ci = if dark {
                colour(3, 0)
            } else if ci == WHITE || (ci >= 16 && (ci - 16) % 10 == 0) {
                colour(3, 1)
            } else {
                colour(3, 0)
            };
            p.trim = kind(trim_mat, trim_ci);
            if dark_sash {
                p.sash = kind(WOOD, grey(12));
            } else if matches!(mat, PLASTER | BRICK | WOOD) {
                p.sash = kind(WOOD, WHITE);
            }
        }
        // Harmonise wood-clad accents/sashes/shop doors with real surveyed `wall_ci`: painted SF clapboard
        // carries crisp white wood window sashes unless explicitly marked dark.
        if mat == WOOD {
            p.accent = kind(WOOD, shade_ci);
            if !dark_sash {
                p.sash = kind(WOOD, WHITE);
            }
            p.shop = kind(WOOD, if dark { grey(11) } else { grey(2) });
            p.shop_light = p.trim;
        }
    }
    if let Some(tci) = site.extras.trim_colour() {
        let trim_mat = material(p.trim);
        p.trim = kind(trim_mat, tci);
        p.shop_light = p.trim;
        if trim_mat == STEEL {
            p.sash = p.trim;
        }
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
/// Preserves full front + side clearance when `eave_2dm == 0` or when `target_eave` accommodates it; on steep
/// hillsides with tight lidar eaves, relaxes rear side slopes first and then measures front clearance where
/// the entry door and downhill garages/shops actually stand so the uphill end sinks cleanly into the slope.
pub fn ground_clear_y(site: &Site, gp: &GroundPlan, front_max: i16, side_max: i16, default_ground_h: i16) -> i16 {
    let zone_max = gp.zones.iter().map(|z| z.floor).max().unwrap_or(gp.lobby);
    let floor_max = zone_max.max(gp.lobby);
    let base_front = floor_max.max(front_max);
    if site.eave_2dm == 0 {
        return base_front.max(side_max);
    }
    let target = i32::from(site.eave_2dm) * 8;
    let min_stack = i32::from(site.floors) * i32::from(MIN_UPPER_Q);
    let min_gh = i32::from(min_ground_h_for(gp.trade, gp.single_storey).min(default_ground_h));
    let fits = |datum: i16| i32::from(datum) + min_gh + min_stack <= target;
    let full = base_front.max(side_max);
    if fits(full) {
        return full;
    }
    if side_max > base_front {
        if site.on_street(LEFT) {
            let front_half = round4(site.ground_between(LEFT, 0.0, f32::from(site.depth) * 0.5)[1]);
            let half = base_front.max(front_half);
            if fits(half) {
                return half;
            }
        }
        if fits(base_front) {
            return base_front;
        }
    }
    // Sloped front: measure clearance from where the street entry and downhill bays stand instead of the uphill peak.
    let door_datum = if gp.trade == HouseTrade::Garages && gp.garage_stoop {
        // `gp.lobby` already includes `gp.stoop_rise`; clear both the garage at `street_y` and the stoop door at `lobby`
        // without double-counting `stoop_rise` on top of `min_gh`.
        gp.street_y.max(gp.lobby - (min_ground_h_for(gp.trade, gp.single_storey) - 96))
    } else {
        gp.lobby
    };
    if fits(floor_max) {
        return floor_max;
    }
    let mut best = door_datum;
    for z in &gp.zones {
        let cand = best.max(z.floor);
        if fits(cand) {
            best = cand;
        }
    }
    best
}

/// Computes `[first, ..., roof]` floor heights in quarter cells.
/// When `site.eave_2dm == 0`, uses exact legacy `first + i * STOREY` rhythm.
/// When `site.eave_2dm > 0`, allocates ground headroom above `min_ground_y` and divides remaining height evenly
/// across `site.floors` upper storeys within realistic bounds (`2.7..=4.2 m` standard, up to `6.0 m` on tall
/// commercial/civic halls).
pub fn allocate_floors(site: &Site, min_ground_y: i16, default_ground_h: i16) -> Vec<i16> {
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
    let min_gh = min_ground_h_for(site.house_trade(), n == 0).min(default_ground_h);
    let min_first = i32::from(min_ground_y) + i32::from(min_gh);
    let default_first = i32::from(min_ground_y) + i32::from(default_ground_h);
    let max_first = i32::from(min_ground_y) + i32::from(MAX_GROUND_H.max(default_ground_h));
    if n == 0 {
        let base_roof = round4_i32(target).clamp(min_first, i32::from(min_ground_y) + 320);
        if t.is_default() || (t.ground_scale - 1.0).abs() < 1e-4 {
            return vec![base_roof as i16];
        }
        let gh = HouseTuning::scale_q4((base_roof - i32::from(min_ground_y)) as i16, t.ground_scale, min_gh, 320);
        return vec![min_ground_y + gh];
    }
    let is_tall_hall = matches!(site.house_trade(), HouseTrade::Lobby | HouseTrade::Grocery | HouseTrade::Cafe)
        && target > default_first + 48 + n * i32::from(MAX_UPPER_Q);
    let max_upper = if is_tall_hall {
        i32::from(MAX_TALL_UPPER_Q)
    } else {
        i32::from(MAX_UPPER_Q)
    };
    let eff_max_first = if is_tall_hall {
        i32::from(min_ground_y) + i32::from(MAX_TALL_GROUND_H.max(default_ground_h))
    } else {
        max_first
    };
    let mut best = (i32::MAX, i32::MAX, default_first, i32::from(STOREY));
    let mut h = i32::from(MIN_UPPER_Q);
    while h <= max_upper {
        let first = round4_i32(target - n * h).clamp(min_first, eff_max_first);
        let err = (first + n * h - target).abs();
        let dev = if is_tall_hall {
            // Balance tall commercial/civic ground & upper heights proportionally so neither floor looks squashed.
            ((first - i32::from(min_ground_y)) - h).abs()
        } else {
            (first - default_first).abs()
        };
        if (err, dev) < (best.0, best.1) {
            best = (err, dev, first, h);
        }
        h += 4;
    }
    let (_, _, mut first, mut step) = best;
    if !t.is_default() {
        if (t.ground_scale - 1.0).abs() >= 1e-4 {
            let gh = HouseTuning::scale_q4((first - i32::from(min_ground_y)) as i16, t.ground_scale, min_gh, 280);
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
        RoofCrown::GablePeak | RoofCrown::Hipped | RoofCrown::HipBand => return 4,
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
    /// Bitmask of sides (`FRONT=1, LEFT=2, RIGHT=4, BACK=8`) abutting a sibling wing of the same composite building.
    pub wing_seams: u8,
}

impl Plan {
    /// The same house from its other side: what is told of the flats to the right of the stair holds for those to the left.
    pub fn mirrored(&self) -> Self {
        let s = self.wing_seams;
        let wing_seams = (s & 0b1001) | ((s & 0b10) << 1) | ((s & 0b100) >> 1);
        Self {
            stair: [self.w - self.stair[1], self.w - self.stair[0]],
            corner: self.right_street,
            right_street: self.corner,
            wing_seams,
            ..self.clone()
        }
    }

    #[inline]
    pub const fn seam_on(&self, side: usize) -> bool {
        (self.wing_seams >> side) & 1 != 0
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

/// Resolves optional horizontal clapboard shadow grooves, suppressing 2.5 cm protruding bars on off-axis
/// diagonally rotated lots where fine bars cross 10 cm staircase steps and alias into perforated waffle gaps (#2580).
#[inline]
pub fn clapboard_opt(site: &Site, choices: &HouseChoices, shade: Kind) -> Option<(Kind, i16)> {
    if !site.is_axis_aligned() {
        return None;
    }
    choices.cladding.clapboard_groove.map(|g| (shade, g))
}

/// Computes upper-storey `(eff_sill, eff_high)` from clear floor-to-ceiling height, stretching windows
/// proportionally on tall high-ceiling storeys (`clear > 116 q` = `2.9 m`) while leaving normal storeys unchanged.
#[inline]
pub fn stretch_upper_window(clear: i16, sill: i16, high: i16) -> (i16, i16) {
    let extra_clear = (clear - 116).max(0);
    let sill_nudge = (extra_clear / 6).min(12);
    let high_stretch = (extra_clear * 2 / 3).min(96);
    let eff_sill = (sill + sill_nudge).min((clear - 44).max(16));
    let eff_high = (high + high_stretch).min((clear - eff_sill - 12).max(28));
    (eff_sill, eff_high)
}

/// Per-style customisations applied while framing the structural shell.
#[derive(Clone, Copy, Default)]
pub struct ShellOpts {
    /// Optional street-facing ground plinth / stone base band (`(kind, top_y)`).
    pub base_band: Option<(Kind, i16)>,
    /// Optional horizontal wood clapboard shadow grooves (`(shade_kind, course_height_q)`).
    pub clapboard: Option<(Kind, i16)>,
    /// Preserves exact legacy Edwardian shell byte layout (`Site::is_legacy_edwardian()`).
    pub legacy_shell: bool,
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
        let party = kind(PLASTER, grey(3));
        for (side_idx, at, turn, long, street) in [
            (FRONT, (0, 0), 0, w, true),
            (LEFT, (0, d), 6, d, plan.corner),
            (RIGHT, (w, 0), 2, d, plan.right_street),
            (BACK, (w, d), 4, w, plan.back_street),
        ] {
            let seam = plan.seam_on(side_idx);
            let outer = if street || seam { p.body } else { party };
            b.at(f32::from(at.0), 0.0, f32::from(at.1), turn, |b| {
                // Interior plaster strictly at NEAREST (10 cm) so Level 1+ (20 cm = 8 q) never bleeds plaster through rotated walls.
                b.put(Solid::new(plaster, [4, long - 4], [foot, roof], [4, WALL]).seen(NEAREST));
                b.wall(outer, [0, long], [foot, top], [0, 4], NEAREST, 1);
                b.put(Solid::new(outer, [0, long], [foot, top], [0, WALL]).seen(0b11110));
                if street && !seam {
                    if let Some((base_kind, band_top)) = opts.base_band {
                        b.put(Solid::new(base_kind, [0, long], [foot, band_top], [0, 4]).seen(NEAREST));
                        b.put(Solid::new(base_kind, [0, long], [foot, band_top], [0, WALL]).seen(0b11110));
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
                // Flush skirting tucked cleanly into interior plaster (avoids rotated-grid floor cracks).
                for &y in &plan.floors[..plan.floors.len() - 1] {
                    b.put(Solid::new(kind(PLASTER, WHITE), [WALL, long - WALL], [y, y + 4], [WALL - 1, WALL + 1]).fine().seen(NEAREST));
                }
                // Uniform parapet core matching outer wall (omitted on internal wing seams so decks merge cleanly).
                if !seam {
                    b.put(Solid::new(outer, [0, long], [roof, top], [4, WALL]));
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
        }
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

/// Slim coping along the non-street party walls (skipping street rooflines and internal wing seams).
pub fn party_coping(b: &mut Builder, plan: &Plan, stone: Kind) {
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
            b.put(Solid::new(stone, [0, long], [top - 2, top], [-1, WALL + 1]).fine().seen(0b111));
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
    // Pitched full-coverage roofs (`GablePeak`, `Hipped`) enclose the attic cleanly without flat-roof clutter.
    if matches!(choices.roofline.crown, RoofCrown::GablePeak | RoofCrown::Hipped) {
        let peak = if choices.roofline.crown == RoofCrown::Hipped {
            hipped_rise(site.extras.roof_rise_q())
        } else {
            (plan.w / 3).clamp(64, 112)
        };
        if opts.chimneys && plan.d >= 300 && choices.roofline.crown == RoofCrown::GablePeak {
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

    // Enclosed stair bulkhead with walkable flush roof-access door matching the real interior top flight,
    // or a compact waterproof roof access hatch (`<= 0.45 m`) on 2–3 storey houses and flats (`RoofAccess::Hatch`).
    // Single-storey (`floors == 0`) buildings and secondary multi-wing sections omit redundant roof bulkheads.
    let low_hatch = choices.roofline.roof_access == RoofAccess::Hatch && site.floors <= 2;
    if !site.extras.has(ORN_SECONDARY_WING) {
        if let Some((_, _, flight_end, opening_from)) = top_flight_params(plan) {
            if low_hatch {
                let o0 = (opening_from - 4).max(WALL + 2);
                let o1 = flight_end.min(plan.d - WALL - 8);
                let lid_o0 = (o0 - 28).max(WALL + 2);
                bulkhead_o = [lid_o0, (flight_end + 28).min(plan.d - WALL - 8)];
                let curb_h = 14i16; // 0.35 m curb + 0.05 m flashing (0.45 m max with folded lid <= 0.50 m)
                let metal = kind(STEEL, grey(6));
                let flashing = kind(STEEL, grey(9));
                // Three-sided waterproof curb around the stair opening; exit edge at `flight_end` stays flush & open.
                b.put(Solid::new(p.body, [s0 - 4, s0], [y, y + curb_h], [o0, o1]).fine().seen(0b111));
                b.put(Solid::new(p.body, [s0 + 40, s0 + 44], [y, y + curb_h], [o0, o1]).fine().seen(0b111));
                b.put(Solid::new(p.body, [s0 - 4, s0 + 44], [y, y + curb_h], [o0, opening_from]).fine().seen(0b111));
                b.put(Solid::new(flashing, [s0 - 5, s0 + 1], [y + curb_h, y + curb_h + 2], [o0 - 1, o1 + 1]).fine().seen(0b111));
                b.put(Solid::new(flashing, [s0 + 39, s0 + 45], [y + curb_h, y + curb_h + 2], [o0 - 1, o1 + 1]).fine().seen(0b111));
                b.put(Solid::new(flashing, [s0 - 5, s0 + 45], [y + curb_h, y + curb_h + 2], [o0 - 1, opening_from + 1]).fine().seen(0b111));
                // Propped/folded-open low metal hatch lid resting flat ahead of the front curb (`<= 18 q = 0.45 m`).
                if o0 - lid_o0 >= 12 {
                    b.put(Solid::new(metal, [s0 - 2, s0 + 42], [y + curb_h - 4, y + curb_h + 2], [lid_o0, o0]).fine().seen(0b111));
                    b.put(Solid::new(flashing, [s0 - 3, s0 + 43], [y + curb_h + 2, y + curb_h + 4], [lid_o0 - 1, o0 + 1]).fine().seen(0b111));
                }
                // Exact slab opening matching the interior top stair flight so the roof deck stays walkable on foot.
                b.cut([s0, s0 + 40], [y - SLAB, y], [opening_from, flight_end]);
            } else {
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
    let hip_band_clear_o = if choices.roofline.crown == RoofCrown::HipBand {
        hip_band_run(hip_band_rise(site.extras.roof_rise_q()), plan.d) + 20
    } else {
        0
    };
    let n_vents = if site.floors >= 4 { 9u32 } else if site.floors == 0 { 4 } else { 7 };
    let vent_o0 = if left_wing_wide >= 140 { 130 } else { (bulkhead_o[1] + 64).min(plan.d - 80) }.max(hip_band_clear_o);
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

    if opts.tank && !low_hatch && site.floors >= 2 && plan.w >= 320 && plan.d >= 460 {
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
        let t = super::tuning::active();
        let wear_override = if t.brick_wear_pct >= 0.0 {
            Some(t.brick_wear_pct.round().clamp(0.0, 80.0) as u8)
        } else {
            None
        };
        let own = material_colour(body);
        if own < 16 {
            let d1 = kind(BRICK, own.saturating_add(1).clamp(1, 15));
            let d2 = kind(BRICK, own.saturating_sub(1).max(1));
            let c0 = wear_override.unwrap_or(24);
            let c1 = wear_override.map(|w| w / 3).unwrap_or(8);
            house.skins.push(Skin { of: body, to: [d1, d2, d1], chance: [c0, c1, 0] });
            return;
        }
        let hue = (own - 16) / 10;
        let step = (own - 16) % 10;
        let hue_base = own - step;
        if !custom_wall_ci && hue <= 2 && step <= 6 {
            let tone = |t: u8| kind(BRICK, (u16::from(hue_base) + u16::from(t)).min(u16::from(MAX_WALL_CI)) as u8);
            let c0 = wear_override.unwrap_or(40);
            let c1 = wear_override.map(|w| w / 8).unwrap_or(3);
            house.skins.push(Skin { of: body, to: [tone(4), tone(5), tone(4)], chance: [c0, c1, 0] });
        } else if !custom_wall_ci {
            // Muted or buff brick schemes (`step >= 7` or ochre/buff `hue >= 3`): keep brick variation within
            // adjacent desaturated tones so buff masonry never speckles with saturated yellow/gold (`tone(4)`).
            let alt1 = kind(BRICK, subtle_brick_alt(own));
            let alt2_step = match step {
                7 => 9,
                8 | 9 => 7,
                _ => (step + 1).min(9),
            };
            let alt2 = kind(BRICK, (u16::from(hue_base) + u16::from(alt2_step)).min(u16::from(MAX_WALL_CI)) as u8);
            let c0 = wear_override.unwrap_or(18);
            let c1 = wear_override.map(|w| w / 3).unwrap_or(6);
            house.skins.push(Skin { of: body, to: [alt1, alt2, alt1], chance: [c0, c1, 0] });
        } else {
            let alt = kind(BRICK, subtle_brick_alt(own));
            let c0 = wear_override.unwrap_or(12);
            house.skins.push(Skin { of: body, to: [alt, alt, alt], chance: [c0, 0, 0] });
        }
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

/// Digs the lot footprint and finalises the [`House`].
pub fn finish_house(mut b: Builder, site: &Site, plan: &Plan, right: bool, lowest_floor: i16, front_clear: i16, side_clear: i16) -> House {
    let (w, d) = (plan.w, plan.d);
    b.house.window_grid = (site.seed, plan.first(), (plan.roof() - plan.first()) / i16::from(site.floors.max(1)));
    b.house.digs.push(Dig { lo: [0, 0], hi: [w, d], y: lowest_floor - 8 });
    let front_c = if site.on_street(FRONT) && !plan.seam_on(FRONT) { front_clear } else { 0 };
    let left_c = if plan.seam_on(LEFT) { 0 } else if plan.corner { side_clear } else { 8 };
    let right_c = if plan.seam_on(RIGHT) { 0 } else if plan.right_street { side_clear } else { 0 };
    let back_c = if plan.seam_on(BACK) { 0 } else if plan.back_street { 48 } else { 0 };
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
    }
    // Preserve legacy Edwardian's corner fingerprint (`top_margin == 8`, `wing_seams == 0`) while clipping
    // flush-edge bays/cornices on every data-driven or multi-wing party wall (#2580).
    if !plan.right_street && !plan.seam_on(RIGHT) && (!plan.corner || plan.wing_seams != 0 || top_margin > 8) {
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
    let garage_stoop = trade == HouseTrade::Garages && choices.ground.pattern == GroundPattern::GarageStoop && site.floors > 0;
    let mut door = if w < 310 || (commercial && w < 360) || (garage_stoop && w < 350) || (side_entry && w < 520) {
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
    } else if trade == HouseTrade::Garages && site.floors > 0 && w <= 480 {
        // Narrow residential 1-bay garage houses (`w <= 12 m`): place the entry door/stair on the flat end
        // and the garage directly under the projecting front bay (`HSB1`). In lot coordinates (`record.rs::lot_lines`),
        // `at = 0` is street-facing RIGHT and `at = w` is street-facing LEFT (invariant under `Site::mirrored`, which
        // mirrors both `bay.at` and the built house back to world space). Only off-center bays (`>= 0.6 m` from center)
        // shift the door; centered single bays keep the default layout.
        let mut front_bays = site.bays.iter().filter(|b| usize::from(b.side) == FRONT);
        if let (Some(bay), None) = (front_bays.next(), front_bays.next()) {
            let mid = w / 2;
            if (bay.at - mid).abs() >= 24 {
                door = if bay.at < mid {
                    (w - 52).max(mid)
                } else {
                    52.min(mid)
                };
            }
        }
    }
    // On steep sloped lots where the default entry position sits too high to clear `site.eave_2dm`,
    // shift the stair entry smoothly toward the downhill side (closest clearing position to default `door`).
    if site.eave_2dm > 0 && site.floors >= 1 {
        let target = i32::from(site.eave_2dm) * 8;
        let min_gh = i32::from(min_ground_h_for(trade, false));
        let stoop_pad = if trade == HouseTrade::Stoop { i32::from(STOOP_RISE) } else { 0 };
        let min_stack = i32::from(site.floors) * i32::from(MIN_UPPER_Q);
        let g_at = |a: i16| i32::from(round4(site.ground(FRONT, f32::from(a)) + 1.0));
        if g_at(door) + stoop_pad + min_gh + min_stack > target {
            let lo = if wants_corner_turret(site, choices, w, d, corner) {
                168.min(w - WALL - 42)
            } else {
                (WALL + 42).min(w / 2)
            };
            let hi = (w - WALL - 42).max(lo);
            let has_garage_room = |c: i16| -> bool {
                if trade != HouseTrade::Garages {
                    return true;
                }
                let s0 = (c - 40).max(WALL + 2);
                let s1 = (s0 + 80).min(w - WALL - 2);
                let first_est = (target - min_stack).max(g_at(c) + min_gh);
                let belt_est = first_est - 20;
                for span in [[WALL, s0 - PARTITION], [s1 + PARTITION, w - WALL]] {
                    let wide = span[1] - span[0];
                    if wide < 100 {
                        continue;
                    }
                    let mid = (span[0] + span[1]) / 2;
                    if g_at(mid) + 72 <= belt_est {
                        return true;
                    }
                    if wide >= 112 {
                        let a_lo = span[0] + 56;
                        let a_hi = span[1] - 56;
                        if a_hi >= a_lo && g_at(a_lo).min(g_at(a_hi)) + 72 <= belt_est {
                            return true;
                        }
                    }
                }
                false
            };
            let mut best_fit: Option<(bool, i16, i16)> = None;
            let mut best_low = (g_at(door), !has_garage_room(door), 0i16, door);
            let mut c = lo;
            while c <= hi {
                let g = g_at(c);
                let dist = (c - door).abs();
                let gar_miss = !has_garage_room(c);
                if g + stoop_pad + min_gh + min_stack <= target {
                    if best_fit.is_none_or(|(bm, bd, _)| (gar_miss, dist) < (bm, bd)) {
                        best_fit = Some((gar_miss, dist, c));
                    }
                }
                if (g, gar_miss, dist) < (best_low.0, best_low.1, best_low.2) {
                    best_low = (g, gar_miss, dist, c);
                }
                c += 8;
            }
            if let Some((_, _, c)) = best_fit {
                door = c;
            } else if best_low.0 < g_at(door) {
                door = best_low.3;
            }
        }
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

/// One resolved projecting bay placed along a street wall (either footprint-measured `HSB1` or rule-placed).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PlacedBay {
    pub side: u8,
    pub at: i16,
    pub w: i16,
    pub out: i16,
    pub mode: EffectiveBay,
}

/// Planned upper-storey rhythm, window openings, and optional projecting bays (canted, square, round, or corner turret).
#[derive(Clone)]
pub struct UpperLayout {
    pub front: Rhythm,
    pub side: Rhythm,
    pub front_wins: Vec<UpperWinSpec>,
    pub side_wins: Vec<UpperWinSpec>,
    pub right_wins: Option<Vec<UpperWinSpec>>,
    pub back_wins: Option<Vec<UpperWinSpec>>,
    pub placed_bays: Vec<PlacedBay>,
    pub bay: Bay,
    pub bay_mode: EffectiveBay,
    pub win_mode: EffectiveWin,
    pub has_turret: bool,
}

impl UpperLayout {
    /// Deepest projecting bay depth on `side` (`FRONT`, `LEFT`, `RIGHT`, `BACK`) in quarter cells, or `0`.
    #[inline]
    pub fn max_bay_out(&self, side: usize) -> i16 {
        self.placed_bays
            .iter()
            .filter(|pb| usize::from(pb.side) == side && pb.mode != EffectiveBay::None)
            .map(|pb| pb.out)
            .max()
            .unwrap_or(0)
    }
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

/// Minimum clear headroom required between a street-side projecting bay's floor underside (`floors[idx] - SLAB`)
/// and the highest local sidewalk grade directly beneath that bay (`2.40 m = 96 q`).
pub const BAY_MIN_CLEAR_Q: i16 = 96;

/// First upper-floor index in `floors` where projecting bay `pb` clears local pavement by `>= 2.40 m`
/// beneath its floor underside (`floors[idx] - SLAB`), or `None` when every upper floor sits too low.
/// Legacy Edwardian sites always return `Some(0)` for exact historical parity.
pub fn bay_start_floor(site: &Site, floors: &[i16], pb: PlacedBay) -> Option<usize> {
    if floors.len() < 2 || pb.mode == EffectiveBay::None {
        return None;
    }
    if site.is_legacy_edwardian() {
        return Some(0);
    }
    let side = usize::from(pb.side);
    let g_hi = round4(site.ground_between(side, f32::from(pb.at - pb.w / 2), f32::from(pb.at + pb.w / 2))[1]);
    (0..floors.len() - 1).find(|&idx| floors[idx] - SLAB - g_hi >= BAY_MIN_CLEAR_Q)
}

/// Fills an open flat wall stretch `[lo, hi]` between or beside footprint-measured projecting bays with windows.
fn fill_flat_gap(lo: i16, hi: i16, win_mode: EffectiveWin, arched_narrow: bool, tripartite: bool, max_cols: i16) -> Vec<UpperWinSpec> {
    let span = hi - lo;
    if span < 52 {
        return Vec::new();
    }
    let pitch = if arched_narrow {
        124.0
    } else if tripartite {
        152.0
    } else {
        match win_mode {
            EffectiveWin::Ribbon => 168.0,
            EffectiveWin::Grouped => 140.0,
            EffectiveWin::RecessedSash => 136.0,
            EffectiveWin::EdwardianSash | EffectiveWin::VictorianSash => 128.0,
        }
    };
    let n = ((f32::from(span) / pitch).round() as i16).clamp(1, max_cols);
    let cell = span / n;
    (0..n)
        .map(|i| {
            let at = lo + (i32::from(span) * i32::from(2 * i + 1) / i32::from(2 * n)) as i16;
            if arched_narrow {
                let ww = 42.min((cell - 20).max(26)) & !1;
                UpperWinSpec { at, w: ww, panes: 1, paired: false }
            } else if tripartite && cell >= 88 {
                let ww = (cell - 24).clamp(60, 108) & !1;
                UpperWinSpec { at, w: ww, panes: 3, paired: false }
            } else {
                match win_mode {
                    EffectiveWin::Ribbon => {
                        let ww = (cell - 24).clamp(44, 152) & !1;
                        UpperWinSpec { at, w: ww, panes: (ww / 44).clamp(2, 4), paired: false }
                    }
                    EffectiveWin::Grouped => {
                        if cell < 86 {
                            let ww = (cell - 22).clamp(28, 44) & !1;
                            UpperWinSpec { at, w: ww, panes: 1, paired: false }
                        } else {
                            let ww = (cell - 28).clamp(52, 104) & !1;
                            UpperWinSpec { at, w: ww, panes: if ww >= 82 { 3 } else { 2 }, paired: false }
                        }
                    }
                    EffectiveWin::RecessedSash => {
                        let paired = cell >= 116;
                        let ww = if paired { 72.min(cell - 32) } else { 40.min((cell - 20).max(26)) } & !1;
                        UpperWinSpec { at, w: ww, panes: 1, paired }
                    }
                    EffectiveWin::EdwardianSash | EffectiveWin::VictorianSash => {
                        let ww = 40.min((cell - 20).max(26)) & !1;
                        UpperWinSpec { at, w: ww, panes: 1, paired: false }
                    }
                }
            }
        })
        .collect()
}

/// Symmetric width-scaled window rhythm shared across flat street fronts and flagged street sides (`#2580`).
/// Keeps narrow fronts crisp, scales column count smoothly with wall length on long street facades (no 1–3 cap),
/// and preserves paired Romanesque/Italianate arches on 3+ storey arched masonry facades.
fn flat_street_win_specs(
    lo: i16,
    hi: i16,
    floors: u8,
    choices: &HouseChoices,
    win_mode: EffectiveWin,
    bay_cols_override: u8,
    max_cols: i16,
) -> Vec<UpperWinSpec> {
    let span = hi - lo;
    if span < 40 {
        return Vec::new();
    }
    let arched_narrow = choices.window.arched_lintels && choices.window.extra != WindowExtra::Tripartite;
    let mut out = Vec::new();
    if arched_narrow && bay_cols_override == 0 && floors >= 2 && span >= 96 {
        let max_groups = (max_cols / 2).max(6);
        let n_groups = ((f32::from(span) / 160.0).round() as i16).clamp(1, max_groups);
        let cell = span / n_groups;
        let pair_w = 34.min((cell / 2 - 12).max(26)) & !1;
        let half_sep = (pair_w / 2 + 6).min((cell / 4).max(pair_w / 2 + 4));
        for i in 0..n_groups {
            let gc = lo + (i32::from(span) * i32::from(2 * i + 1) / i32::from(2 * n_groups)) as i16;
            out.push(UpperWinSpec { at: gc - half_sep, w: pair_w, panes: 1, paired: false });
            out.push(UpperWinSpec { at: gc + half_sep, w: pair_w, panes: 1, paired: false });
        }
        return out;
    }
    let wide_t = ((f32::from(span) - 260.0) / 340.0).clamp(0.0, 1.0);
    let n = if bay_cols_override > 0 {
        i16::from(bay_cols_override.clamp(1, 8))
    } else if arched_narrow {
        ((f32::from(span) / 124.0).round() as i16).clamp(1, max_cols)
    } else if choices.window.extra == WindowExtra::Tripartite {
        let max_tri = if max_cols > 10 { max_cols } else { 6 };
        ((f32::from(span) / (148.0 + 24.0 * wide_t)).round() as i16).clamp(1, max_tri)
    } else {
        let pitch = match win_mode {
            EffectiveWin::Grouped => 132.0 + 52.0 * wide_t,
            EffectiveWin::Ribbon => 168.0 + 28.0 * wide_t,
            EffectiveWin::RecessedSash => 132.0 + 60.0 * wide_t,
            EffectiveWin::EdwardianSash | EffectiveWin::VictorianSash => 120.0 + 48.0 * wide_t,
        };
        ((f32::from(span) / pitch).round() as i16).clamp(1, max_cols)
    };
    let cell = span / n;
    for i in 0..n {
        let at = lo + (i32::from(span) * i32::from(2 * i + 1) / i32::from(2 * n)) as i16;
        let spec = if arched_narrow {
            let ww = 42.min((cell - 20).max(28)) & !1;
            UpperWinSpec { at, w: ww, panes: 1, paired: false }
        } else if choices.window.extra == WindowExtra::Tripartite {
            let ww = (cell - 24).clamp(64, 108) & !1;
            UpperWinSpec { at, w: ww, panes: 3, paired: false }
        } else {
            match win_mode {
                EffectiveWin::Ribbon => {
                    let ww = (cell - 24).clamp(64, 156) & !1;
                    UpperWinSpec { at, w: ww, panes: (ww / 44).clamp(2, 4), paired: false }
                }
                EffectiveWin::Grouped => {
                    let ww = (cell - 28).clamp(54, 108) & !1;
                    UpperWinSpec { at, w: ww, panes: if ww >= 82 { 3 } else { 2 }, paired: false }
                }
                EffectiveWin::RecessedSash => {
                    let paired = cell >= 116;
                    let ww = if paired { 72.min(cell - 32) } else { 40.min((cell - 20).max(28)) } & !1;
                    UpperWinSpec { at, w: ww, panes: 1, paired }
                }
                EffectiveWin::EdwardianSash | EffectiveWin::VictorianSash => {
                    let ww = 40.min((cell - 22).max(26)) & !1;
                    UpperWinSpec { at, w: ww, panes: 1, paired: false }
                }
            }
        };
        out.push(spec);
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

    // Footprint-measured outline bays (`HSB1`): exact per-side position, width, projection depth, and shape
    // across every architectural style, filling open flat wall gaps with windows without colliding into bays.
    if !site.bays.is_empty() && site.floors >= 1 {
        let t = super::tuning::active();
        let arched_narrow = choices.window.arched_lintels && choices.window.extra != WindowExtra::Tripartite;
        let tripartite = choices.window.extra == WindowExtra::Tripartite;
        let mut placed_bays: Vec<PlacedBay> = Vec::new();
        let mut side_wins_all: [Option<Vec<UpperWinSpec>>; 4] = [None, None, None, None];

        for side in [FRONT, LEFT, RIGHT, BACK] {
            let side_len = if matches!(side, FRONT | BACK) { w } else { d };
            let on_street = match side {
                FRONT => site.on_street(FRONT),
                LEFT => corner,
                RIGHT => site.on_street(RIGHT),
                BACK => site.on_street(BACK),
                _ => false,
            };
            if !on_street || site.extras.seam_on(side) {
                continue;
            }
            let min_edge = if (side == FRONT || side == LEFT) && has_turret { 116 } else { 4 };
            let max_edge = (side_len - 4).max(min_edge);
            let mut raw: Vec<BaySpec> = site.bays.iter().copied().filter(|b| usize::from(b.side) == side).collect();
            if raw.is_empty() {
                continue;
            }
            raw.sort_unstable_by_key(|b| b.at);
            let mut side_placed: Vec<PlacedBay> = Vec::new();
            for spec in raw {
                if max_edge - min_edge < 76 {
                    break;
                }
                let mode = match spec.shape {
                    BAY_SHAPE_SQUARE => EffectiveBay::Square,
                    BAY_SHAPE_ROUND => EffectiveBay::Round,
                    _ => EffectiveBay::Canted,
                };
                let max_bw = (max_edge - min_edge).min(200) & !3;
                let mut bw = (spec.w.clamp(76, max_bw.max(76))) & !3;
                if !t.is_default() {
                    bw = HouseTuning::scale_q4(bw, t.bay_w_scale, 76, max_bw.max(76));
                }
                let at = spec.at.clamp(min_edge + bw / 2, max_edge - bw / 2);
                let max_out = match mode {
                    EffectiveBay::Square => 64,
                    EffectiveBay::Round => (bw / 2 - 12).clamp(16, 56),
                    _ => (bw / 2 - 14).clamp(16, 56),
                };
                let mut out = spec.out.clamp(16, max_out);
                if !t.is_default() {
                    out = HouseTuning::scale_i16(out, t.bay_out_scale, 16, max_out);
                }
                side_placed.push(PlacedBay { side: side as u8, at, w: bw, out, mode });
            }
            // De-overlap adjacent bays on the same side so walls keep at least 20 cm (`8 q`) between shells.
            for i in 1..side_placed.len() {
                let prev_hi = side_placed[i - 1].at + side_placed[i - 1].w / 2;
                let cur_lo = side_placed[i].at - side_placed[i].w / 2;
                let overlap = prev_hi + 8 - cur_lo;
                if overlap > 0 {
                    let trim = ((overlap + 1) / 2 + 3) & !3;
                    for idx in [i - 1, i] {
                        let nw = (side_placed[idx].w - trim * 2).max(76) & !3;
                        side_placed[idx].w = nw;
                        let mo = match side_placed[idx].mode {
                            EffectiveBay::Square => 64,
                            EffectiveBay::Round => (nw / 2 - 12).clamp(16, 56),
                            _ => (nw / 2 - 14).clamp(16, 56),
                        };
                        side_placed[idx].out = side_placed[idx].out.min(mo);
                    }
                }
            }
            // Fill open flat wall spans between and beside the placed bays on this side.
            let win_lo = if (side == FRONT || side == LEFT) && has_turret { 116 } else { WALL + 12 };
            let win_hi = (side_len - WALL - 12).max(win_lo);
            let mut wins = Vec::new();
            let mut cursor = win_lo;
            for pb in &side_placed {
                let bay_lo = (pb.at - pb.w / 2 - 8).max(win_lo);
                if bay_lo > cursor {
                    wins.extend(fill_flat_gap(cursor, bay_lo, win_mode, arched_narrow, tripartite, 8));
                }
                cursor = cursor.max((pb.at + pb.w / 2 + 8).min(win_hi));
            }
            if win_hi > cursor {
                wins.extend(fill_flat_gap(cursor, win_hi, win_mode, arched_narrow, tripartite, 8));
            }
            side_wins_all[side] = Some(wins);
            placed_bays.extend(side_placed);
        }

        if !placed_bays.is_empty() {
            let front_wins = side_wins_all[FRONT].take().unwrap_or_else(|| {
                fill_flat_gap(turret_clear.max(WALL + 18), (w - WALL - 18).max(turret_clear + 40), win_mode, arched_narrow, tripartite, 8)
            });
            let side_wins = side_wins_all[LEFT].take().unwrap_or_else(|| {
                if corner && !site.extras.seam_on(LEFT) {
                    let side_lo = if has_turret { 116 } else { 24 };
                    fill_flat_gap(side_lo, (d - 24).max(side_lo), win_mode, arched_narrow, tripartite, 16)
                } else {
                    Vec::new()
                }
            });
            let uncap_side = !arched_narrow && matches!(win_mode, EffectiveWin::Grouped | EffectiveWin::Ribbon);
            let right_wins = side_wins_all[RIGHT].take().or_else(|| {
                (uncap_side && site.on_street(RIGHT) && !site.extras.seam_on(RIGHT))
                    .then(|| flat_street_win_specs(WALL + 18, (d - WALL - 18).max(WALL + 18), site.floors, choices, win_mode, 0, 16))
            });
            let back_wins = side_wins_all[BACK].take().or_else(|| {
                (uncap_side && site.on_street(BACK) && !site.extras.seam_on(BACK))
                    .then(|| flat_street_win_specs(WALL + 18, (w - WALL - 18).max(WALL + 18), site.floors, choices, win_mode, 0, 16))
            });
            let front_bays: Vec<i16> = placed_bays.iter().filter(|b| usize::from(b.side) == FRONT).map(|b| b.at).collect();
            let side_bays: Vec<i16> = placed_bays.iter().filter(|b| usize::from(b.side) == LEFT).map(|b| b.at).collect();
            let first = placed_bays[0];
            let bay = Bay { w: first.w, out: first.out.min((first.w / 2 - 14).max(16)) };
            let front = Rhythm { windows: win_markers(&front_wins, win_mode), bays: front_bays };
            let side = Rhythm { windows: win_markers(&side_wins, win_mode), bays: side_bays };
            return UpperLayout {
                front,
                side,
                front_wins,
                side_wins,
                right_wins,
                back_wins,
                placed_bays,
                bay,
                bay_mode: first.mode,
                win_mode,
                has_turret,
            };
        }
    }

    if bay_mode == EffectiveBay::None {
        let mut front_wins = Vec::new();
        let arched_narrow = choices.window.arched_lintels && choices.window.extra != WindowExtra::Tripartite;
        let min_sym_w = if arched_narrow { 140 } else { 160 };
        if w >= min_sym_w && (site.extras.bay_cols > 0 || (site.has_data_overrides() && !has_turret)) {
            let lo = turret_clear.max(WALL + 18);
            let hi = (w - WALL - 18).max(lo + 40);
            front_wins = flat_street_win_specs(lo, hi, site.floors, choices, win_mode, site.extras.bay_cols, 10);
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

        // Rule A (#2580): only Grouped (old cap <= 3) and Ribbon (old cap <= 2) street sides need uncapped width-scaled
        // rhythm; Sash and Arched street sides already scale via `window_centers_in` without losing columns.
        let uncap_side = site.has_data_overrides() && !arched_narrow && matches!(win_mode, EffectiveWin::Grouped | EffectiveWin::Ribbon);
        let side_lo = if has_turret { 116 } else { WALL + 18 };
        let side_wins = if corner {
            if uncap_side && !site.extras.seam_on(LEFT) {
                flat_street_win_specs(side_lo, (d - WALL - 18).max(side_lo), site.floors, choices, win_mode, 0, 16)
            } else if arched_narrow {
                window_centers_in(side_lo.max(28), d - 28, 108)
                    .into_iter()
                    .map(|at| UpperWinSpec { at, w: 42, panes: 1, paired: false })
                    .collect()
            } else {
                match win_mode {
                    EffectiveWin::Ribbon => ribbon_wing_specs([if has_turret { 116 } else { 24 }, d - 24], false),
                    EffectiveWin::Grouped => grouped_wing_specs([if has_turret { 116 } else { 24 }, d - 24], false),
                    EffectiveWin::RecessedSash => window_centers_in(side_lo.max(28), d - 28, 132)
                        .into_iter()
                        .map(|at| UpperWinSpec { at, w: 42, panes: 1, paired: false })
                        .collect(),
                    EffectiveWin::EdwardianSash | EffectiveWin::VictorianSash => window_centers_in(side_lo.max(28), d - 28, 132)
                        .into_iter()
                        .map(|at| UpperWinSpec { at, w: 36, panes: 1, paired: false })
                        .collect(),
                }
            }
        } else {
            Vec::new()
        };
        let right_wins = (uncap_side && site.on_street(RIGHT) && !site.extras.seam_on(RIGHT))
            .then(|| flat_street_win_specs(WALL + 18, (d - WALL - 18).max(WALL + 18), site.floors, choices, win_mode, 0, 16));
        let back_wins = (uncap_side && site.on_street(BACK) && !site.extras.seam_on(BACK))
            .then(|| flat_street_win_specs(WALL + 18, (w - WALL - 18).max(WALL + 18), site.floors, choices, win_mode, 0, 16));

        let front = Rhythm { windows: win_markers(&front_wins, win_mode), bays: Vec::new() };
        let side = Rhythm { windows: win_markers(&side_wins, win_mode), bays: Vec::new() };
        return UpperLayout {
            front,
            side,
            front_wins,
            side_wins,
            right_wins,
            back_wins,
            placed_bays: Vec::new(),
            bay: BAY,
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
        let (sb, sw) = wing_bays([if has_turret { 116 } else { 60 }, d - 60], false);
        (sb, sw.into_iter().map(flat_spec).collect())
    } else {
        (Vec::new(), Vec::new())
    };
    let (pb_w, pb_out) = match bay_mode {
        EffectiveBay::Square => (square_bay.w, square_bay.out),
        EffectiveBay::Round => (round_bay.w, round_bay.out),
        _ => (bay.w, bay.out),
    };
    let mut placed_bays = Vec::with_capacity(front_bays.len() + side_bays.len());
    for &at in &front_bays {
        placed_bays.push(PlacedBay { side: FRONT as u8, at, w: pb_w, out: pb_out, mode: bay_mode });
    }
    for &at in &side_bays {
        placed_bays.push(PlacedBay { side: LEFT as u8, at, w: pb_w, out: pb_out, mode: bay_mode });
    }
    let arched_narrow = choices.window.arched_lintels && choices.window.extra != WindowExtra::Tripartite;
    let uncap_side = site.has_data_overrides() && !arched_narrow && matches!(win_mode, EffectiveWin::Grouped | EffectiveWin::Ribbon);
    let right_wins = (uncap_side && site.on_street(RIGHT) && !site.extras.seam_on(RIGHT))
        .then(|| flat_street_win_specs(WALL + 18, (d - WALL - 18).max(WALL + 18), site.floors, choices, win_mode, 0, 16));
    let back_wins = (uncap_side && site.on_street(BACK) && !site.extras.seam_on(BACK))
        .then(|| flat_street_win_specs(WALL + 18, (w - WALL - 18).max(WALL + 18), site.floors, choices, win_mode, 0, 16));
    let front = Rhythm { windows: win_markers(&front_wins, win_mode), bays: front_bays };
    let side = Rhythm { windows: win_markers(&side_wins, win_mode), bays: side_bays };
    UpperLayout {
        front,
        side,
        front_wins,
        side_wins,
        right_wins,
        back_wins,
        placed_bays,
        bay,
        bay_mode,
        win_mode,
        has_turret,
    }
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

    let place_bay_side = |side: usize, v: i16| -> (f32, f32, u8) {
        match side {
            FRONT => (f32::from(v), 0.0, 0),
            LEFT => (0.0, f32::from(v), 6),
            RIGHT => (f32::from(plan.w), f32::from(v), 2),
            BACK => (f32::from(v), f32::from(plan.d), 4),
            _ => (f32::from(v), 0.0, 0),
        }
    };
    let emit_placed_bays = |b: &mut Builder, target_side: usize| {
        for (k, pb) in layout.placed_bays.iter().filter(|pb| usize::from(pb.side) == target_side).enumerate() {
            let (a, o, turn) = place_bay_side(target_side, pb.at);
            let start_opt = bay_start_floor(site, floors, *pb);
            let flat_end = start_opt.unwrap_or(floors.len() - 1);
            // Any lower floor whose projecting bay underside would sit < 2.4 m above local street pavement
            // stays flush in the main wall with a regular flat window instead of protruding onto the sidewalk (#2580).
            if flat_end > 0 {
                let win_w = match win_mode {
                    EffectiveWin::VictorianSash | EffectiveWin::EdwardianSash => 40.min((pb.w - 28).max(28)) & !1,
                    EffectiveWin::RecessedSash => 42.min((pb.w - 28).max(28)) & !1,
                    EffectiveWin::Grouped | EffectiveWin::Ribbon => (pb.w / 2 - 14).clamp(40, 58) & !1,
                };
                let panes = if matches!(win_mode, EffectiveWin::Grouped | EffectiveWin::Ribbon) && win_w >= 46 { 2 } else { 1 };
                for (n, pair) in floors[..=flat_end].windows(2).enumerate() {
                    let y = pair[0];
                    // Leave 55 cm (`SLAB + 22`) beneath a lifted bay's stepped corbel ring directly overhead.
                    let head_margin = if start_opt == Some(n + 1) { 22 } else { 10 };
                    let head_cap_y = pair[1] - SLAB - head_margin;
                    let clear = (pair[1] - SLAB - y).max(56);
                    let (eff_sill, eff_high) = stretch_upper_window(clear, sill, high);
                    let mut win_sill = y + eff_sill;
                    let mut win_h = eff_high;
                    let g_hi = round4(site.ground_between(target_side, f32::from(pb.at - win_w / 2), f32::from(pb.at + win_w / 2))[1]);
                    if win_sill < g_hi + 16 {
                        win_sill = g_hi + 16;
                    }
                    let avail = head_cap_y - win_sill;
                    if avail < 26 {
                        continue;
                    }
                    win_h = win_h.min(avail);
                    let win = build_window_part_orn(b, p, win_mode, win_w, win_h, panes, false, arched, tripartite, dress(target_side, 60 + k, n, 0));
                    b.at(a, f32::from(win_sill), o, turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                }
            }
            let Some(start_idx) = start_opt else {
                continue;
            };
            let bay_floors = &floors[start_idx..];
            match pb.mode {
                EffectiveBay::Canted => {
                    let bay = Bay { w: pb.w, out: pb.out.min((pb.w / 2 - 14).max(16)) };
                    if choices.bay.victorian_bay_trim {
                        b.at(a, 0.0, o, turn, |b| {
                            build_victorian_bay(&bay, b, p, bay_floors, sill, high, |n, i| dress(target_side, k, n + start_idx, i));
                        });
                    } else {
                        b.at(a, 0.0, o, turn, |b| {
                            bay.build_custom(
                                b,
                                p,
                                bay_floors,
                                sill,
                                high,
                                bay_wall,
                                |b, p, w, h, d| build_window_part_orn(b, p, win_mode, w, h, 2, false, arched, false, d),
                                |n, i| dress(target_side, k, n + start_idx, i),
                            );
                        });
                    }
                }
                EffectiveBay::Square => {
                    let sq = SquareBay { w: pb.w, out: pb.out };
                    let (lo_open, hi_open) = match target_side {
                        FRONT => (
                            (plan.corner && !plan.seam_on(LEFT)) || (pb.at - pb.w / 2 >= 20),
                            (plan.right_street && !plan.seam_on(RIGHT)) || (plan.w - (pb.at + pb.w / 2) >= 20),
                        ),
                        LEFT => (
                            (plan.back_street && !plan.seam_on(BACK)) || (plan.d - (pb.at + pb.w / 2) >= 20),
                            (site.on_street(FRONT) && !plan.seam_on(FRONT)) || (pb.at - pb.w / 2 >= 20),
                        ),
                        RIGHT => (
                            (site.on_street(FRONT) && !plan.seam_on(FRONT)) || (pb.at - pb.w / 2 >= 20),
                            (plan.back_street && !plan.seam_on(BACK)) || (plan.d - (pb.at + pb.w / 2) >= 20),
                        ),
                        BACK => (
                            (plan.right_street && !plan.seam_on(RIGHT)) || (plan.w - (pb.at + pb.w / 2) >= 20),
                            (plan.corner && !plan.seam_on(LEFT)) || (pb.at - pb.w / 2 >= 20),
                        ),
                        _ => (true, true),
                    };
                    b.at(a, 0.0, o, turn, |b| {
                        let side_mode = match win_mode {
                            EffectiveWin::VictorianSash => EffectiveWin::VictorianSash,
                            EffectiveWin::RecessedSash => EffectiveWin::RecessedSash,
                            _ => EffectiveWin::EdwardianSash,
                        };
                        sq.build(
                            b,
                            p,
                            bay_floors,
                            sill,
                            high,
                            bay_wall,
                            [lo_open, hi_open],
                            choices.bay.plain_square,
                            |b, p, w, h, d| {
                                let panes = if w >= 80 { 3 } else { 2 };
                                build_window_part_orn(b, p, win_mode, w, h, panes, w >= 60, arched, tripartite, d)
                            },
                            |b, p, w, h, d| build_window_part_orn(b, p, side_mode, w, h, 1, false, false, false, d),
                            |n, i| dress(target_side, k, n + start_idx, i),
                        );
                    });
                }
                EffectiveBay::Round => {
                    let rb = RoundBay { w: pb.w, out: pb.out.min((pb.w / 2 - 12).max(16)) };
                    b.at(a, 0.0, o, turn, |b| {
                        rb.build(
                            b,
                            p,
                            bay_floors,
                            sill,
                            high,
                            bay_wall,
                            |b, p, w, h, d| build_window_part_orn(b, p, win_mode, w, h, 2, false, arched, false, d),
                            |n, i| dress(target_side, k, n + start_idx, i),
                        );
                    });
                }
                EffectiveBay::None => {}
            }
        }
    };

    for (side, wins) in [(0usize, &layout.front_wins), (1, &layout.side_wins)] {
        if side == 0 && plan.seam_on(FRONT) {
            continue;
        }
        if side == 1 && ((!plan.corner && !secondary_courtyard) || plan.seam_on(LEFT)) {
            continue;
        }
        let turn = [0, 6][side];
        let place = |v: i16| if side == 0 { (f32::from(v), 0.0) } else { (0.0, f32::from(v)) };
        emit_placed_bays(b, side);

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
                let (eff_sill, eff_high) = stretch_upper_window(clear, sill, high);
                let mut win_sill = y + eff_sill;
                let mut win_h = eff_high;
                let mut buried = false;
                if side == 0 || plan.corner {
                    let g_hi = round4(site.ground_between(side, f32::from(spec.at - win_w / 2), f32::from(spec.at + win_w / 2))[1]);
                    if win_sill < g_hi + 16 {
                        win_sill = g_hi + 16;
                        let avail = pair[1] - SLAB - 10 - win_sill;
                        if avail < 26 {
                            continue;
                        }
                        win_h = win_h.min(avail);
                        buried = true;
                    }
                }
                let win = build_window_part_orn(b, p, win_mode, win_w, win_h, spec.panes, spec.paired, arched, tripartite, dress(side, 20 + k, n, 0));
                b.at(a, f32::from(win_sill), o, turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                // Shallow wrought-iron Juliet balcony (`ORN2_BALCONY`) on flat upper windows clear of fire escapes.
                let clear_of_fe = side != 0 || fe_pos.is_none_or(|fp| (spec.at - fp).abs() > 54);
                if has_balconies && !buried && clear_of_fe && win_w >= 32 {
                    let balc = juliet_balcony(b, p, win_w);
                    b.at(a, f32::from(win_sill), o, turn, |b| b.stand(balc, 0.0, 0.0, 0.0, 0, false));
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
        if arched && !tripartite {
            return window_centers_in(28, span_len - 28, 108)
                .into_iter()
                .map(|at| UpperWinSpec { at, w: 42, panes: 1, paired: false })
                .collect();
        }
        match win_mode {
            EffectiveWin::Ribbon => ribbon_wing_specs([24, span_len - 24], false),
            EffectiveWin::Grouped => grouped_wing_specs([24, span_len - 24], false),
            EffectiveWin::RecessedSash => window_centers_in(28, span_len - 28, 148)
                .into_iter()
                .map(|at| UpperWinSpec { at, w: 42, panes: 1, paired: false })
                .collect(),
            EffectiveWin::EdwardianSash | EffectiveWin::VictorianSash => window_centers_in(28, span_len - 28, 136)
                .into_iter()
                .map(|at| UpperWinSpec { at, w: 36, panes: 1, paired: false })
                .collect(),
        }
    };
    if (plan.right_street || secondary_courtyard) && !plan.seam_on(RIGHT) {
        if plan.right_street {
            emit_placed_bays(b, RIGHT);
        }
        let right_wins = layout.right_wins.clone().unwrap_or_else(|| secondary_specs(plan.d));
        for (k, spec) in right_wins.iter().enumerate() {
            for (n, pair) in floors.windows(2).enumerate() {
                let y = pair[0];
                let clear = (pair[1] - SLAB - y).max(56);
                let (eff_sill, eff_high) = stretch_upper_window(clear, sill, high);
                let mut win_sill = y + eff_sill;
                let mut win_h = eff_high;
                let mut buried = false;
                if plan.right_street {
                    let g_hi = round4(site.ground_between(RIGHT, f32::from(spec.at - spec.w / 2), f32::from(spec.at + spec.w / 2))[1]);
                    if win_sill < g_hi + 16 {
                        win_sill = g_hi + 16;
                        let avail = pair[1] - SLAB - 10 - win_sill;
                        if avail < 26 {
                            continue;
                        }
                        win_h = win_h.min(avail);
                        buried = true;
                    }
                }
                let win = build_window_part_orn(b, p, win_mode, spec.w, win_h, spec.panes, spec.paired, arched, tripartite, dress(2, 20 + k, n, 0));
                b.at(f32::from(plan.w), f32::from(win_sill), f32::from(spec.at), 2, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                if has_balconies && !buried && plan.right_street && spec.w >= 32 {
                    let balc = juliet_balcony(b, p, spec.w);
                    b.at(f32::from(plan.w), f32::from(win_sill), f32::from(spec.at), 2, |b| b.stand(balc, 0.0, 0.0, 0.0, 0, false));
                }
            }
        }
        if plan.right_street && t.floor_belt_scale >= 0.05 && floors.len() >= 3 {
            match choices.trim.stringcourse {
                Stringcourse::EveryUpperFloor { h: h_band, out: base_out } => {
                    let out = HouseTuning::scale_i16(base_out, t.floor_belt_scale, 1, 10);
                    for &y in &floors[1..floors.len() - 1] {
                        b.at(f32::from(plan.w), 0.0, 0.0, 2, |b| b.put(Solid::new(p.trim, [0, plan.d], [y - h_band, y], [-out, 3]).fine().seen(0b111)));
                    }
                }
                Stringcourse::TopFloorOnly => {
                    let y = floors[floors.len() - 2];
                    let out = HouseTuning::scale_i16(2, t.floor_belt_scale, 1, 10);
                    b.at(f32::from(plan.w), 0.0, 0.0, 2, |b| b.put(Solid::new(p.trim, [0, plan.d], [y - 4, y], [-out, INTO]).fine().seen(0b111)));
                }
                Stringcourse::None => {}
            }
        }
    }
    if (plan.back_street || secondary_courtyard) && !plan.seam_on(BACK) {
        if plan.back_street {
            emit_placed_bays(b, BACK);
        }
        let back_wins = layout.back_wins.clone().unwrap_or_else(|| secondary_specs(plan.w));
        for (k, spec) in back_wins.iter().enumerate() {
            for (n, pair) in floors.windows(2).enumerate() {
                let y = pair[0];
                let clear = (pair[1] - SLAB - y).max(56);
                let (eff_sill, eff_high) = stretch_upper_window(clear, sill, high);
                let mut win_sill = y + eff_sill;
                let mut win_h = eff_high;
                if plan.back_street {
                    let g_hi = round4(site.ground_between(BACK, f32::from(spec.at - spec.w / 2), f32::from(spec.at + spec.w / 2))[1]);
                    if win_sill < g_hi + 16 {
                        win_sill = g_hi + 16;
                        let avail = pair[1] - SLAB - 10 - win_sill;
                        if avail < 26 {
                            continue;
                        }
                        win_h = win_h.min(avail);
                    }
                }
                let win = build_window_part_orn(b, p, win_mode, spec.w, win_h, spec.panes, spec.paired, arched, tripartite, dress(3, 20 + k, n, 0));
                b.at(f32::from(spec.at), f32::from(win_sill), f32::from(plan.d), 4, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
            }
        }
        if plan.back_street && t.floor_belt_scale >= 0.05 && floors.len() >= 3 {
            match choices.trim.stringcourse {
                Stringcourse::EveryUpperFloor { h: h_band, out: base_out } => {
                    let out = HouseTuning::scale_i16(base_out, t.floor_belt_scale, 1, 10);
                    for &y in &floors[1..floors.len() - 1] {
                        b.at(f32::from(plan.w), 0.0, f32::from(plan.d), 4, |b| b.put(Solid::new(p.trim, [0, plan.w], [y - h_band, y], [-out, 3]).fine().seen(0b111)));
                    }
                }
                Stringcourse::TopFloorOnly => {
                    let y = floors[floors.len() - 2];
                    let out = HouseTuning::scale_i16(2, t.floor_belt_scale, 1, 10);
                    b.at(f32::from(plan.w), 0.0, f32::from(plan.d), 4, |b| b.put(Solid::new(p.trim, [0, plan.w], [y - 4, y], [-out, INTO]).fine().seen(0b111)));
                }
                Stringcourse::None => {}
            }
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
        let (eff_sill, eff_high) = stretch_upper_window(clear, sill, high);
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
    for (kind, y, e, levels) in profile(p) {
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
    let clear_of_bays = |c: i16| {
        layout
            .placed_bays
            .iter()
            .filter(|pb| usize::from(pb.side) == FRONT && pb.mode != EffectiveBay::None)
            .all(|pb| (c - pb.at).abs() >= pb.w / 2 + 44)
    };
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
#[allow(clippy::too_many_arguments)]
pub fn build_roofline(
    b: &mut Builder,
    p: &Paint,
    plan: &Plan,
    site: &Site,
    layout: &UpperLayout,
    choices: &HouseChoices,
    bay_wall: Kind,
) {
    let roof = plan.roof();
    let top = plan.top();
    let has_bays = plan.floors.len() >= 2 && !layout.placed_bays.is_empty();
    let rl = choices.roofline;
    let crown_from = if layout.has_turret { TURRET.0 + 40 } else { 0 };

    let cap_placed = |b: &mut Builder, pb: PlacedBay, cap: BayCapStyle, r_lo: i16, r_hi: i16| match (cap, pb.mode) {
        (BayCapStyle::Cornice, EffectiveBay::Canted) => {
            Bay { w: pb.w, out: pb.out.min((pb.w / 2 - 14).max(16)) }.cornice(b, p, r_hi);
        }
        (BayCapStyle::Cornice, EffectiveBay::Square) => {
            if choices.bay.plain_square {
                SquareBay { w: pb.w, out: pb.out }.plain_cap(b, bay_wall, r_lo, r_hi);
            } else {
                SquareBay { w: pb.w, out: pb.out }.cornice(b, p, bay_wall, r_lo, r_hi);
            }
        }
        (BayCapStyle::Cornice, EffectiveBay::Round) => {
            RoundBay { w: pb.w, out: pb.out.min((pb.w / 2 - 12).max(16)) }.cornice(b, p, bay_wall, r_lo, r_hi);
        }
        (BayCapStyle::Parapet, EffectiveBay::Canted) => {
            Bay { w: pb.w, out: pb.out.min((pb.w / 2 - 14).max(16)) }.parapet_cap(b, p, bay_wall, r_lo, r_hi);
        }
        (BayCapStyle::Parapet, EffectiveBay::Square) => {
            if choices.bay.plain_square {
                SquareBay { w: pb.w, out: pb.out }.plain_cap(b, bay_wall, r_lo, r_hi);
            } else {
                SquareBay { w: pb.w, out: pb.out }.parapet_cap(b, p, bay_wall, r_lo, r_hi);
            }
        }
        (BayCapStyle::Parapet, EffectiveBay::Round) => {
            RoundBay { w: pb.w, out: pb.out.min((pb.w / 2 - 12).max(16)) }.parapet_cap(b, p, bay_wall, r_lo, r_hi);
        }
        (BayCapStyle::FlatCoping, EffectiveBay::Canted) => {
            Bay { w: pb.w, out: pb.out.min((pb.w / 2 - 14).max(16)) }.flat_coping(b, p, bay_wall, r_lo, r_hi);
        }
        (BayCapStyle::FlatCoping, EffectiveBay::Square) => {
            if choices.bay.plain_square {
                SquareBay { w: pb.w, out: pb.out }.plain_cap(b, bay_wall, r_lo, r_hi);
            } else {
                SquareBay { w: pb.w, out: pb.out }.flat_coping(b, p, bay_wall, r_lo, r_hi);
            }
        }
        (BayCapStyle::FlatCoping, EffectiveBay::Round) => {
            RoundBay { w: pb.w, out: pb.out.min((pb.w / 2 - 12).max(16)) }.flat_coping(b, p, bay_wall, r_lo, r_hi);
        }
        (_, EffectiveBay::None) => {}
    };

    let emit_side_bays = |b: &mut Builder, target_side: usize, cap: BayCapStyle, r_lo: i16, r_hi: i16| {
        if !has_bays || plan.seam_on(target_side) {
            return;
        }
        let ok = match target_side {
            FRONT => true,
            LEFT => plan.corner,
            RIGHT => plan.right_street,
            BACK => plan.back_street,
            _ => false,
        };
        if !ok {
            return;
        }
        for &pb in layout.placed_bays.iter().filter(|pb| usize::from(pb.side) == target_side) {
            if bay_start_floor(site, &plan.floors, pb).is_none() {
                continue;
            }
            let (a, o, turn) = match target_side {
                FRONT => (f32::from(pb.at), 0.0, 0),
                LEFT => (0.0, f32::from(pb.at), 6),
                RIGHT => (f32::from(plan.w), f32::from(pb.at), 2),
                BACK => (f32::from(pb.at), f32::from(plan.d), 4),
                _ => continue,
            };
            b.at(a, 0.0, o, turn, |b| cap_placed(b, pb, cap, r_lo, r_hi));
        }
    };

    let emit_all_bays = |b: &mut Builder, cap: BayCapStyle| {
        for side in [FRONT, LEFT, RIGHT, BACK] {
            emit_side_bays(b, side, cap, roof, top);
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

    let party_kind = match rl.party_coping {
        PartyCoping::Trim => p.trim,
        PartyCoping::ConcreteGrey(g) => kind(CONCRETE, grey(g)),
    };

    if rl.crown == RoofCrown::GablePeak {
        let peak = (plan.w * 2 / 5).clamp(72, 120);
        peaked_gable_roof(b, p, plan.w, plan.d, roof, peak);
        for side in [FRONT, LEFT, RIGHT, BACK] {
            emit_side_bays(b, side, BayCapStyle::FlatCoping, roof - 2, roof + 4);
        }
        return;
    }

    if rl.crown == RoofCrown::Mansard {
        mansard_roof(b, p, plan.w, plan.d, roof, plan.corner, plan.right_street, plan.back_street, plan.wing_seams);
        emit_all_bays(b, BayCapStyle::FlatCoping);
        party_coping(b, plan, party_kind);
        return;
    }

    if rl.crown == RoofCrown::Hipped {
        b.clamp_lattices_top(roof - 4);
        hipped_roof(
            b,
            p,
            plan.w,
            plan.d,
            roof,
            site.extras.roof_rise_q(),
            plan.corner,
            plan.right_street,
            plan.back_street,
            plan.wing_seams,
            site.seed,
        );
        return;
    }

    if rl.crown == RoofCrown::HipBand {
        // Stop slanted canted/round bay lattices right below the axis-aligned fascia `[roof - 4, roof + 2]`
        // so they cannot overwrite normals on the fascia or sloping `HIP` shingles above the bay.
        b.clamp_lattices_top(roof - 4);
        // Seal every active projecting bay cleanly up to gutter height `roof` (no parapet above the shingle eave).
        let active_bays: Vec<PlacedBay> = layout
            .placed_bays
            .iter()
            .copied()
            .filter(|pb| bay_start_floor(site, &plan.floors, *pb).is_some())
            .collect();
        for &pb in &active_bays {
            let side = usize::from(pb.side);
            if plan.seam_on(side) {
                continue;
            }
            let (a, o, turn) = match side {
                FRONT => (f32::from(pb.at), 0.0, 0),
                LEFT if plan.corner => (0.0, f32::from(pb.at), 6),
                RIGHT if plan.right_street => (f32::from(plan.w), f32::from(pb.at), 2),
                BACK if plan.back_street => (f32::from(pb.at), f32::from(plan.d), 4),
                _ => continue,
            };
            b.at(a, 0.0, o, turn, |b| match pb.mode {
                EffectiveBay::Square => {
                    b.put(SquareBay { w: pb.w, out: pb.out }.band(bay_wall, [roof - SLAB, roof], 0).seen(ALL));
                }
                EffectiveBay::Canted => {
                    b.put(Bay { w: pb.w, out: pb.out.min((pb.w / 2 - 14).max(16)) }.band(bay_wall, [roof - SLAB, roof], 0).seen(ALL));
                }
                EffectiveBay::Round => {
                    b.put(RoundBay { w: pb.w, out: pb.out.min((pb.w / 2 - 12).max(16)) }.band(bay_wall, [roof - SLAB, roof], 0).seen(ALL));
                }
                EffectiveBay::None => {}
            });
        }
        hip_band_roof(
            b,
            p,
            plan.w,
            plan.d,
            roof,
            site.extras.roof_rise_q(),
            plan.corner,
            plan.right_street,
            plan.back_street,
            plan.wing_seams,
            &active_bays,
            site.seed,
        );
        return;
    }

    if rl.inline_bay_caps {
        cornice(b, p, [crown_from, plan.w], top);
        emit_extra_brackets(b, [crown_from, plan.w], true);
        emit_side_bays(b, FRONT, choices.bay.cap, roof, top);
        if matches!(rl.crown, RoofCrown::Cornice { gabled_crest: true }) && !layout.has_turret {
            let crest_w = (plan.w / 2).clamp(112, 220);
            gabled_crest(b, p, f32::from(plan.w) * 0.5, crest_w, top, rl.crest_peak);
        }
        if plan.corner {
            b.at(0.0, 0.0, 0.0, 6, |b| {
                cornice(b, p, [-plan.d, -crown_from], top);
                emit_extra_brackets(b, [-plan.d, -crown_from], true);
            });
            emit_side_bays(b, LEFT, choices.bay.cap, roof, top);
        }
        if plan.right_street {
            b.at(f32::from(plan.w), 0.0, 0.0, 2, |b| cornice(b, p, [0, plan.d], top));
            emit_side_bays(b, RIGHT, choices.bay.cap, roof, top);
        }
        if plan.back_street {
            b.at(f32::from(plan.w), 0.0, f32::from(plan.d), 4, |b| cornice(b, p, [0, plan.w], top));
            emit_side_bays(b, BACK, choices.bay.cap, roof, top);
        }
        party_coping(b, plan, party_kind);
        return;
    }

    let is_cornice_crown = matches!(rl.crown, RoofCrown::HeavyCornice | RoofCrown::Cornice { .. } | RoofCrown::Pediment);
    let emit_wall_crown = |b: &mut Builder, span: [i16; 2], front: bool| {
        match rl.crown {
            RoofCrown::FlatCoping => flat_coping(b, p, span, top),
            RoofCrown::SteppedParapet { step } => stepped_parapet(b, p, span, roof, plan.parapet, if front { step } else { 0 }),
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
            RoofCrown::Cornice { .. } | RoofCrown::GablePeak | RoofCrown::Mansard | RoofCrown::Hipped | RoofCrown::HipBand => cornice(b, p, span, top),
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
        party_coping(b, plan, party_kind);
    } else {
        party_coping(b, plan, party_kind);
        emit_all_bays(b, choices.bay.cap);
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
    /// Composite San Francisco garage-plus-raised-stoop front (`GroundPattern::GarageStoop` on multi-storey `Garages`).
    pub garage_stoop: bool,
    /// Raised entry stoop climb in quarter cells (`32` full 4-step stoop, `16` compact 2-step stoop, or `0` flush).
    pub stoop_rise: i16,
}

/// Plans the ground-floor zones, elevations, and garage bays from resolved [`HouseChoices`].
pub fn plan_ground(site: &Site, choices: &HouseChoices, w: i16, stair: [i16; 2], door: i16) -> GroundPlan {
    let trade = choices.ground.trade;
    let single_storey = site.floors == 0;
    let mut garage_stoop = trade == HouseTrade::Garages && choices.ground.pattern == GroundPattern::GarageStoop && !single_storey;
    let ground = |a: i16| round4(site.ground(FRONT, f32::from(a)) + 1.0);
    let street_y = ground(door);
    let mut stoop_rise = if trade == HouseTrade::Stoop {
        STOOP_RISE
    } else if garage_stoop {
        if site.eave_2dm > 0 {
            let avail_gh = i32::from(site.eave_2dm) * 8 - i32::from(site.floors) * i32::from(MIN_UPPER_Q) - i32::from(street_y);
            if avail_gh >= 136 {
                STOOP_RISE
            } else if avail_gh >= 128 {
                24
            } else if avail_gh >= 120 {
                16
            } else {
                garage_stoop = false;
                0
            }
        } else {
            STOOP_RISE
        }
    } else {
        0
    };
    if trade == HouseTrade::Stoop && site.eave_2dm > 0 && !single_storey {
        let avail_gh = i32::from(site.eave_2dm) * 8 - i32::from(site.floors) * i32::from(MIN_UPPER_Q) - i32::from(street_y);
        if avail_gh < 124 {
            stoop_rise = 16;
        } else if avail_gh < 132 {
            stoop_rise = 24;
        }
    }
    let lobby = street_y + stoop_rise;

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
        let target_1f = i32::from(site.eave_2dm) * 8;
        let min_1f = i32::from(min_ground_h_for(trade, true));
        for span in spans {
            let wide = span[1] - span[0];
            let mid = (span[0] + span[1]) / 2;
            let mut door_mid = match trade {
                HouseTrade::Grocery | HouseTrade::Cafe => (span[0] + wide / 3).clamp(span[0] + 34, span[1] - 34),
                HouseTrade::Garages => (span[0] + 36).min(mid),
                HouseTrade::Lobby | HouseTrade::Stoop => mid,
            };
            // On steep single-storey hills where the default door position sits too high for the measured roof,
            // slide the street entrance toward the downhill side so the roof lands on `eave_2dm`.
            if site.eave_2dm > 0 && i32::from(ground(door_mid)) + i32::from(stoop_rise) + min_1f > target_1f {
                let lo = (span[0] + 34).min(mid);
                let hi = (span[1] - 34).max(mid);
                let mut best_fit: Option<(i16, i16)> = None;
                let mut best_low = (ground(door_mid), 0i16, door_mid);
                let mut c = lo;
                while c <= hi {
                    let g = ground(c);
                    let dist = (c - door_mid).abs();
                    if i32::from(g) + i32::from(stoop_rise) + min_1f <= target_1f {
                        if best_fit.is_none_or(|(bd, _)| dist < bd) {
                            best_fit = Some((dist, c));
                        }
                    }
                    if (g, dist) < (best_low.0, best_low.1) {
                        best_low = (g, dist, c);
                    }
                    c += 8;
                }
                if let Some((_, c)) = best_fit {
                    door_mid = c;
                } else if best_low.0 < ground(door_mid) {
                    door_mid = best_low.2;
                }
            }
            let floor = match trade {
                HouseTrade::Stoop => ground(door_mid) + stoop_rise,
                HouseTrade::Lobby => ground(door_mid),
                HouseTrade::Grocery | HouseTrade::Cafe | HouseTrade::Garages => ground(door_mid),
            };
            zones.push(GroundZone { a: span, floor, door_mid });
            if trade == HouseTrade::Garages {
                // Leave a clean side pedestrian door strip clear of `door_mid` so 1-storey garages stay 100% walkable!
                let gar_span = if door_mid > mid {
                    [span[0], (door_mid - 36).max(span[0] + 90).min(span[1])]
                } else {
                    [(door_mid + 36).min(span[1] - 90).max(span[0]), span[1]]
                };
                if gar_span[1] - gar_span[0] >= 84 {
                    let door_w = (gar_span[1] - gar_span[0] - 20).clamp(76, 180) & !1;
                    garages.push(Garage { a: gar_span, floor, door: [door_w, 86] });
                }
            }
        }
        let lobby_eff = zones.first().map_or(lobby, |z| z.floor);
        let street_eff = if trade == HouseTrade::Stoop { lobby_eff - stoop_rise } else { lobby_eff };
        return GroundPlan { trade, street_y: street_eff, lobby: lobby_eff, zones, garages, single_storey, garage_stoop: false, stoop_rise };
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
            let max_dw = choices.ground.garage_max_w;
            let door_w = (wide - 24).clamp(76, max_dw) & !1;
            let door_h = choices.ground.garage_h;
            garages.push(Garage { a: span, floor, door: [door_w, door_h] });
        }
    }
    GroundPlan { trade, street_y, lobby, zones, garages, single_storey, garage_stoop, stoop_rise }
}

/// Reconciles uphill ground-floor interior zones against the allocated `first` floor slab so sloped hillsides
/// never pinch interior headroom (`< 2.4 m`) or strand uphill rooms behind retaining masonry.
pub fn settle_ground_to_plan(site: &Site, gp: &mut GroundPlan, first: i16) {
    if site.eave_2dm == 0 {
        return;
    }
    if gp.single_storey {
        let max_floor = first - 92;
        for z in &mut gp.zones {
            if z.floor > max_floor {
                z.floor = max_floor;
            }
        }
        gp.lobby = gp.lobby.min(max_floor);
        return;
    }
    let max_floor = first - 100;
    for z in &mut gp.zones {
        if z.floor <= max_floor {
            continue;
        }
        if matches!(gp.trade, HouseTrade::Grocery | HouseTrade::Cafe) {
            let lo = (z.a[0] + 34).min((z.a[0] + z.a[1]) / 2);
            let hi = (z.a[1] - 34).max(lo);
            let mut best: Option<(i16, i16, i16)> = None;
            let mut c = lo;
            while c <= hi {
                let g = round4(site.ground(FRONT, f32::from(c)) + 1.0);
                if g <= max_floor {
                    let dist = (c - z.door_mid).abs();
                    if best.is_none_or(|(bd, _, _)| dist < bd) {
                        best = Some((dist, c, g));
                    }
                }
                c += 8;
            }
            if let Some((_, c, g)) = best {
                z.door_mid = c;
                z.floor = g;
            } else {
                // Entire flanking zone sits uphill under the retaining slope: step interior floor to lobby level
                // so the room behind the retaining wall stays full-height and reachable via a lobby foyer door.
                z.floor = gp.lobby.min(max_floor);
            }
        } else {
            z.floor = gp.lobby.min(max_floor);
        }
    }
}

/// Whether a multi-storey shop/café ground zone's sidewalk is too high under `first` for a street doorway,
/// requiring an interior foyer doorway from the stair lobby instead.
#[inline]
pub fn zone_street_buried(site: &Site, plan: &Plan, z: &GroundZone) -> bool {
    let g = round4(site.ground(FRONT, f32::from(z.door_mid)) + 1.0);
    g > plan.first() - 100
}

/// Ground-floor slabs for `common::shell` across all 5 trades and `floors == 0..=10`.
pub fn ground_halls(plan: &Plan, gp: &GroundPlan, choices: &HouseChoices) -> Vec<Hall> {
    let back = plan.d - WALL;
    let [s0, s1] = plan.stair;
    let zone_floor = match gp.trade {
        HouseTrade::Grocery => kind(CONCRETE, colour(3, 7)),
        HouseTrade::Cafe => kind(WOOD, colour(2, 8)),
        HouseTrade::Garages => kind(CONCRETE, grey(8)),
        HouseTrade::Lobby => kind(CONCRETE, colour(3, 1)),
        HouseTrade::Stoop => kind(WOOD, colour(2, 8)),
    };
    let lobby_floor = choices.ground.lobby_floor;
    let mut out = Vec::new();
    for z in &gp.zones {
        // Inset interior floor slabs past outer cladding `[0, 4]` so rotated street walls never bleed floor concrete.
        out.push(Hall { a: z.a, o: [4, back], y: z.floor, floor: zone_floor });
    }
    if !gp.single_storey {
        out.push(Hall { a: [(s0 - PARTITION).max(WALL), (s1 + PARTITION).min(plan.w - WALL)], o: [4, back], y: gp.lobby, floor: lobby_floor });
    }
    out
}

/// Interior foyer doorway positions `(o, y)` connecting the stair lobby to flanking ground rooms.
pub fn ground_lobby_doors(site: &Site, plan: &Plan, gp: &GroundPlan) -> (Vec<(i16, i16)>, Vec<(i16, i16)>) {
    if gp.single_storey {
        return (Vec::new(), Vec::new());
    }
    let (mut left, mut right) = (Vec::new(), Vec::new());
    let retail = matches!(gp.trade, HouseTrade::Grocery | HouseTrade::Cafe);
    for z in &gp.zones {
        // Retail flanks normally enter directly from the sidewalk; connect buried uphill flanks from the stair lobby.
        if retail && !zone_street_buried(site, plan, z) {
            continue;
        }
        let door_y = if gp.garage_stoop { gp.lobby } else { gp.lobby.min(z.floor) };
        if z.a[1] <= plan.stair[0] {
            left.push((74, door_y));
        } else if z.a[0] >= plan.stair[1] {
            right.push((74, door_y));
        }
    }
    (left, right)
}

/// Builds the street-facing ground elevation from resolved [`HouseChoices`].
#[allow(clippy::too_many_arguments)]
pub fn build_ground_facade(
    b: &mut Builder,
    p: &Paint,
    plan: &Plan,
    gp: &GroundPlan,
    upper: &UpperLayout,
    site: &Site,
    choices: &HouseChoices,
    base_top: i16,
) {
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
            let is_cafe = gp.trade == HouseTrade::Cafe;
            let head_cap = belt_top - 20;
            let want_recessed = choices.entry.recessed_shop_entry;
            let want_awning = choices.trim.awning;

            // Residential stair entry portal for multi-storey buildings (skipped if front is an internal wing seam).
            if !gp.single_storey && !plan.seam_on(FRONT) {
                let door_at = f32::from(plan.door());
                let ly = gp.lobby;
                let max_h = (head_cap - ly - 18).clamp(74, 86);
                match choices.entry.portal {
                    EntryStyle::ModernSide => modern_side_entry(b, p, door_at, f32::from(ly), 46, max_h),
                    EntryStyle::DecoPortal => deco_lobby_portal(b, p, door_at, f32::from(ly), 50, max_h),
                    EntryStyle::ArchedPortal => arched_portal(b, p, door_at, f32::from(ly), 50, max_h),
                    EntryStyle::RecessedAlcove => recessed_alcove_entry(b, p, door_at, f32::from(ly), 48, max_h),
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
            let signs: &[&str] = if is_cafe {
                &["CAFE", "COFFEE", "BAKERY", "BISTRO"]
            } else {
                &["DRY GOODS", "MERCHANT", "GROCERY", "MARKET"]
            };
            // On tall single-storey shops (`gp.single_storey`), scale display + transom glass to fill the real
            // street wall height below the fascia/signband and parapet (capped at 4.4 m over local pavement so
            // steep downhill slopes never balloon). Multi-storey shops keep the strict ~3 m podium cap.
            let single_head_cap = (belt_top - 26).max(head_cap);
            let zone_shop_counts: Vec<usize> = if gp.single_storey && !gp.zones.is_empty() {
                let total_shops = if site.extras.shop_units > 0 {
                    usize::from(site.extras.shop_units.clamp(1, 8))
                } else if plan.w >= 280 {
                    2
                } else {
                    1
                };
                if gp.zones.len() == 1 {
                    vec![total_shops]
                } else if total_shops == 1 {
                    let mut counts = vec![0usize; gp.zones.len()];
                    let mid_i = gp.zones.len() / 2;
                    let best = gp
                        .zones
                        .iter()
                        .enumerate()
                        .max_by_key(|&(i, z)| (z.a[1] - z.a[0], -(i as isize - mid_i as isize).abs()))
                        .map_or(0, |(i, _)| i);
                    counts[best] = 1;
                    counts
                } else {
                    let total_w: i32 = gp.zones.iter().map(|z| i32::from((z.a[1] - z.a[0]).max(1))).sum();
                    let mut counts: Vec<usize> = gp
                        .zones
                        .iter()
                        .map(|z| ((i32::from((z.a[1] - z.a[0]).max(1)) * total_shops as i32 + total_w / 2) / total_w).max(1) as usize)
                        .collect();
                    while counts.iter().sum::<usize>() > total_shops {
                        if let Some((i, _)) = counts.iter().enumerate().filter(|&(_, &c)| c > 1).max_by_key(|&(_, &c)| c) {
                            counts[i] -= 1;
                        } else {
                            break;
                        }
                    }
                    while counts.iter().sum::<usize>() < total_shops {
                        if let Some((i, _)) = gp.zones.iter().enumerate().max_by_key(|&(i, z)| (z.a[1] - z.a[0]) / (counts[i] as i16 + 1)) {
                            counts[i] += 1;
                        } else {
                            break;
                        }
                    }
                    counts
                }
            } else {
                gp.zones.iter().map(|z| if z.a[1] - z.a[0] >= 280 { 2 } else { 1 }).collect()
            };
            let emit_over_door_transom = |b: &mut Builder, mid: i16, dw: i16, t_lo: i16, t_hi: i16| {
                if t_hi - t_lo < 16 || dw < 20 {
                    return;
                }
                let s = dw / 2;
                let frame_k = if is_cafe { p.sash } else { p.shop };
                let part = b.thing(format!("door transom {dw} {} {} {frame_k}", t_lo, t_hi), |b| {
                    b.put(Solid::new(0, [-s, s], [t_lo, t_hi], [-4, WALL + 1]).fine());
                    b.put(Solid::new(if is_cafe { p.sash } else { p.iron }, [-s - 2, s + 2], [t_hi, t_hi + 5], [-2, WALL]).fine());
                    b.put(Solid::new(frame_k, [-s, s], [t_lo, t_hi], [3, 6]).fine().seen(NEAREST));
                    if dw > 8 && t_hi - t_lo > 6 {
                        b.put(Solid::new(0, [-s + 2, s - 2], [t_lo + 2, t_hi - 2], [3, 6]).fine().seen(NEAREST));
                        b.put(Solid::new(DARK, [-s + 2, s - 2], [t_lo + 2, t_hi - 2], [6, 8]).fine().seen(NEAR));
                        b.put(Solid::new(PANE, [-s + 2, s - 2], [t_lo + 2, t_hi - 2], [4, 6]).fine().seen(NEAREST));
                    }
                    b.put(Solid::new(frame_k, [-s, s], [t_lo, t_hi], [3, 6]).fine().seen(0b10));
                    b.put(Solid::new(PANE, [-s + 3, s - 3], [t_lo + 2, t_hi - 2], [3, 6]).fine().seen(0b10));
                    b.put(Solid::new(DARK, [-s + 3, s - 3], [t_lo + 2, t_hi - 2], [3, WALL + 24]).fine().seen(FAR));
                    let lights = ((dw - 4) / 16).max(1);
                    if lights > 1 {
                        let step = ((dw - 4) / lights).max(1);
                        b.put(Solid::new(frame_k, [-s + 1 + step, -s + 2 + step], [t_lo + 2, t_hi - 2], [3, 6]).fine().seen(NEAREST).row(lights - 1, step, 0));
                    }
                    if t_hi - t_lo >= 56 {
                        let mid_y = (t_lo + t_hi) / 2;
                        b.put(Solid::new(frame_k, [-s + 2, s - 2], [mid_y, mid_y + 2], [3, 6]).fine().seen(NEAREST));
                    }
                });
                b.stand(part, f32::from(mid), 0.0, 0.0, 0, false);
            };
            if !plan.seam_on(FRONT) {
                let mut global_shop_i = 0usize;
                for (idx, z) in gp.zones.iter().enumerate() {
                    let pad = if gp.single_storey { 8 } else { 12 };
                    let inner = [z.a[0] + pad, z.a[1] - pad];
                    let avail = inner[1] - inner[0];
                    if avail < 60 {
                        continue;
                    }
                    let n_zone_shops = zone_shop_counts[idx];
                    // Stepped-slope continuation zone of a single-tenant 1-storey shop (`n_zone_shops == 0`):
                    // continuous display glazing + fascia trim band with NO extra door or duplicate sign.
                    if n_zone_shops == 0 {
                        let gw = avail;
                        let target_bay = if site.extras.shop_bays > 0 {
                            (gw / i16::from(site.extras.shop_bays.clamp(1, 6))).clamp(50, 96)
                        } else {
                            92
                        };
                        let n_bays = ((gw + 10) / target_bay).clamp(1, 8);
                        let pier = if n_bays >= 2 { 10 } else { 8 };
                        let bw = ((gw - (n_bays - 1) * pier) / n_bays).max(32);
                        let mut zone_head_max = z.floor + 106;
                        for k in 0..n_bays {
                            let b0 = inner[0] + k * (bw + pier);
                            let b1 = (b0 + bw).min(inner[1]);
                            let cur_w = b1 - b0;
                            if cur_w < 28 {
                                continue;
                            }
                            let [low, high] = site.ground_between(FRONT, f32::from(b0), f32::from(b1));
                            let local_high = round4(high);
                            let local_grade = local_high.max(z.floor);
                            let min_sill = if is_cafe { z.floor + 16 } else { z.floor + 22 };
                            let sill = min_sill.max(local_high + if is_cafe { 12 } else { 16 });
                            let max_glass = local_grade + 152;
                            let bay_head = (local_grade + 112).max(single_head_cap - 8).min(max_glass).min(single_head_cap).max(sill + 44);
                            if bay_head > belt_top - 10 {
                                continue;
                            }
                            let bar = (local_grade + 98).clamp(sill + 52, (bay_head - 22).max(sill + 52));
                            if bar - sill < 24 {
                                continue;
                            }
                            zone_head_max = zone_head_max.max(bay_head);
                            let win = if is_cafe {
                                cafe_shopfront_ex(b, p, cur_w, round4(low) - 16, sill, bar, bay_head, true)
                            } else {
                                commercial_shopfront_ex(b, p, cur_w, round4(low) - 16, sill, bar, bay_head, true)
                            };
                            let mid_x = f32::from((b0 + b1) / 2);
                            b.stand(win, mid_x, 0.0, 0.0, 0, false);
                            if want_awning && cur_w >= 44 && bay_head - local_high >= 96 {
                                b.at(mid_x, f32::from(bar + 6), 0.0, 0, |b| {
                                    awning(b, p, cur_w + 4, site.seed ^ ((idx as u32) * 19 + k as u32));
                                });
                            }
                        }
                        let sign_top = (zone_head_max + 22).min(belt_top - 4);
                        if choices.trim.fascia_sign && avail >= 64 && sign_top - zone_head_max >= 14 {
                            let fa = [inner[0] - 4, inner[1] + 4];
                            b.put(Solid::new(p.shop, fa, [sign_top - 18, sign_top + 1], [-2, INTO]).fine().seen(ALL));
                            b.put(Solid::new(p.trim, fa, [sign_top, sign_top + 3], [-5, INTO]).fine().seen(0b111));
                            b.put(Solid::new(p.trim, fa, [sign_top - 20, sign_top - 18], [-4, INTO]).fine().seen(0b111));
                            b.put(Solid::new(p.gilt, fa, [sign_top - 17, sign_top - 16], [-3, 0]).fine().seen(0b11));
                        }
                        continue;
                    }

                    // Partition this zone into `n_zone_shops` abutting storefronts with slim dividing pilasters (`8 q` on 1f).
                    let sep = if gp.single_storey { 8 } else { 20 };
                    let mut sub_zones: Vec<([i16; 2], Option<i16>)> = Vec::with_capacity(n_zone_shops);
                    if n_zone_shops == 1 {
                        sub_zones.push((inner, Some(z.door_mid)));
                    } else if !gp.single_storey && n_zone_shops == 2 {
                        let mid = (inner[0] + inner[1]) / 2;
                        let s0 = [inner[0], mid - 10];
                        let s1 = [mid + 10, inner[1]];
                        let d0 = if z.door_mid < mid { Some(z.door_mid.clamp(s0[0] + 28, s0[1] - 28)) } else { None };
                        let d1 = if z.door_mid >= mid { Some(z.door_mid.clamp(s1[0] + 28, s1[1] - 28)) } else { None };
                        sub_zones.push((s0, d0));
                        sub_zones.push((s1, d1));
                    } else {
                        let usable = avail - sep * (n_zone_shops as i16 - 1);
                        let each = usable / n_zone_shops as i16;
                        for k in 0..n_zone_shops {
                            let s0 = inner[0] + k as i16 * (each + sep);
                            let s1 = if k + 1 == n_zone_shops { inner[1] } else { s0 + each };
                            sub_zones.push(([s0, s1], None));
                        }
                    }

                    for (sub_i, (span, pref_door)) in sub_zones.into_iter().enumerate() {
                        let sub_w = span[1] - span[0];
                        if sub_w < 56 {
                            continue;
                        }
                        let shop_seq = global_shop_i;
                        global_shop_i += 1;
                        let base_door_w = 44.min(sub_w - 16);
                        let base_door_mid = if gp.single_storey && n_zone_shops == 1 {
                            if sub_w <= 360 {
                                (span[0] + span[1]) / 2
                            } else {
                                (span[0] + sub_w / 3).clamp(span[0] + 44, span[1] - 44)
                            }
                        } else if let Some(pd) = pref_door {
                            pd.clamp(span[0] + 26, span[1] - 26)
                        } else {
                            (span[0] + span[1]) / 2
                        };
                        let base_jamb = if gp.single_storey { 8 } else { 14 };
                        let base_min_gw = if gp.single_storey { 28 } else { 38 };
                        let both_flanks_blank = (base_door_mid - base_door_w / 2 - base_jamb - span[0]) < base_min_gw
                            && (span[1] - (base_door_mid + base_door_w / 2 + base_jamb)) < base_min_gw;
                        // On narrow 1-storey storefronts (`< 4.9 m`, e.g. 8.2 m twin shops), OR on any multi-storey
                        // shop sub-zone (`sub_w = 80..146 q`) where a centered door would leave BOTH flanks under
                        // `min_gw` (a bare door in a blank wall), place the door at one edge so the other side opens
                        // into real display glazing while leaving every wider multi-storey shop untouched.
                        let narrow_sub = (gp.single_storey && sub_w < 196) || (!gp.single_storey && both_flanks_blank && sub_w >= 80);
                        let door_w = if narrow_sub {
                            40.min(sub_w - 40).max(32)
                        } else {
                            base_door_w
                        };
                        let door_mid = if narrow_sub {
                            if shop_seq % 2 == 0 {
                                span[0] + door_w / 2 + 6
                            } else {
                                span[1] - door_w / 2 - 6
                            }
                        } else {
                            base_door_mid
                        };
                        let door_grade = round4(site.ground(FRONT, f32::from(door_mid)) + 1.0);
                        let entry_y = if sub_i == 0 && (door_grade - z.floor).abs() <= 24 { z.floor } else { z.floor.min(door_grade + 12).max(door_grade - 12) };
                        // When a projecting front bay hangs directly above this storefront (e.g. bd4e6ed1), clear the
                        // bay's stepped underside corbel (`plan.first() - SLAB - 18`) cleanly above the shop signboard.
                        let under_front_bay = !gp.single_storey
                            && upper.placed_bays.iter().any(|pb| {
                                usize::from(pb.side) == FRONT
                                    && pb.mode != EffectiveBay::None
                                    && pb.at - pb.w / 2 - 4 < span[1]
                                    && pb.at + pb.w / 2 + 4 > span[0]
                                    && bay_start_floor(site, &plan.floors, *pb) == Some(0)
                            });
                        let sign_top_cap = if under_front_bay {
                            (plan.first() - SLAB - 22).min(belt_top - 4)
                        } else {
                            belt_top - 4
                        };
                        let bay_head_limit = if gp.single_storey {
                            single_head_cap
                        } else if under_front_bay {
                            (sign_top_cap - 18).min(head_cap)
                        } else {
                            head_cap
                        };
                        let door_avail = bay_head_limit - entry_y - 12;
                        let emit_door = door_avail >= 72 && (gp.single_storey || (door_grade - entry_y).abs() <= 20);
                        let door_h = (bay_head_limit - entry_y - 18).clamp(72, 84);
                        if emit_door {
                            if want_recessed && sub_w >= 88 && !narrow_sub {
                                recessed_shop_entry(b, p, f32::from(door_mid), f32::from(entry_y), door_w, door_h);
                            } else {
                                let shop_entry = street_door(b, p, door_w, door_h, 1);
                                b.put(Solid::new(p.base, [door_mid - door_w / 2 - 4, door_mid + door_w / 2 + 4], [entry_y - 20, entry_y], [-8, 4]).fine());
                                b.stand(shop_entry, f32::from(door_mid), f32::from(entry_y), 0.0, 0, false);
                            }
                        }

                        // Glazing spans flanking the shop entrance, with slim jambs on narrow/1-storey storefronts.
                        let jamb = if narrow_sub { 6 } else if gp.single_storey { 8 } else { 14 };
                        let min_gw = if narrow_sub || gp.single_storey { 28 } else { 38 };
                        let spans = [
                            [span[0], door_mid - door_w / 2 - jamb],
                            [door_mid + door_w / 2 + jamb, span[1]],
                        ];
                        let mut zone_head_max = entry_y + door_h + 22;
                        let mut door_transom_top = 0i16;
                        let mut any_tall_transom = false;
                        for gspan in spans {
                            let gw = gspan[1] - gspan[0];
                            if gw < min_gw {
                                continue;
                            }
                            let target_bay = if site.extras.shop_bays > 0 {
                                (gw / i16::from(site.extras.shop_bays.clamp(1, 4))).clamp(50, 90)
                            } else if gp.single_storey {
                                92
                            } else {
                                80
                            };
                            let max_bays = if gp.single_storey { 8 } else { 4 };
                            let n_bays = ((gw + 16) / target_bay).clamp(1, max_bays);
                            let pier = if gp.single_storey {
                                if n_bays >= 2 { 10 } else { 8 }
                            } else if n_bays >= 2 && gw >= 116 {
                                16
                            } else {
                                8
                            };
                            let bw = ((gw - (n_bays - 1) * pier) / n_bays).max(26);
                            for k in 0..n_bays {
                                let b0 = gspan[0] + k * (bw + pier);
                                let b1 = (b0 + bw).min(gspan[1]);
                                let cur_w = b1 - b0;
                                if cur_w < 26 {
                                    continue;
                                }
                                let [low, high] = site.ground_between(FRONT, f32::from(b0), f32::from(b1));
                                let local_high = round4(high);
                                let local_grade = local_high.max(entry_y);
                                let min_sill = if is_cafe { entry_y + 16 } else { entry_y + 22 };
                                let sill = min_sill.max(local_high + if is_cafe { 12 } else { 16 });
                                // Tall commercial ground floors (`belt_top - local_grade >= 4.4 m`, e.g. `bfa39e95` downtown
                                // commercial halls) grow their upper transom row with the ground-floor height instead of
                                // leaving a wide blank spandrel above the shop sign; standard multi-storey shops stay <= 3 m.
                                let tall_multi = !gp.single_storey && !under_front_bay && belt_top - local_grade >= 176;
                                let tall_transom = gp.single_storey || tall_multi;
                                let bay_head = if gp.single_storey {
                                    let max_glass = local_grade + 152;
                                    (local_grade + 112).max(single_head_cap - 8).min(max_glass).min(bay_head_limit).max(sill + 44)
                                } else if tall_multi {
                                    let max_glass = local_grade + 168;
                                    (belt_top - 26).min(max_glass).min(bay_head_limit).max(local_grade + 112).max(sill + 44)
                                } else {
                                    let target_head = (entry_y + 112).max(local_grade + 102).min(local_grade + 120);
                                    target_head.min(bay_head_limit).max(sill + 44)
                                };
                                if bay_head > belt_top - 10 {
                                    continue;
                                }
                                let bar = if tall_transom {
                                    // Flush with `street_door`'s top frame `[entry_y + door_h + 15 .. + 18]` so the
                                    // transom bar runs razor-straight across door and display bays with clean SF proportions.
                                    (entry_y + door_h + 15).clamp(sill + 52, (bay_head - 22).max(sill + 52))
                                } else {
                                    let hi = (bay_head - 18).max(sill + 24);
                                    let lo = (sill + 42).min(hi);
                                    (entry_y + door_h).clamp(lo, hi)
                                };
                                if bar - sill < 24 {
                                    continue;
                                }
                                if tall_transom {
                                    any_tall_transom = true;
                                }
                                zone_head_max = zone_head_max.max(bay_head);
                                door_transom_top = door_transom_top.max(bay_head);
                                let win = if is_cafe {
                                    cafe_shopfront_ex(b, p, cur_w, round4(low) - 16, sill, bar, bay_head, tall_transom)
                                } else {
                                    commercial_shopfront_ex(b, p, cur_w, round4(low) - 16, sill, bar, bay_head, tall_transom)
                                };
                                let mid_x = f32::from((b0 + b1) / 2);
                                b.stand(win, mid_x, 0.0, 0.0, 0, false);
                                if want_awning && cur_w >= if gp.single_storey { 44 } else { 48 } && bay_head - local_high >= 96 {
                                    let aw_y = if tall_transom && bay_head - bar >= 36 { bar + 6 } else { bay_head + 2 };
                                    b.at(mid_x, f32::from(aw_y), 0.0, 0, |b| {
                                        awning(b, p, cur_w + 4, site.seed ^ ((idx as u32) * 19 + (sub_i as u32) * 7 + k as u32));
                                    });
                                }
                            }
                        }
                        if any_tall_transom && door_transom_top > entry_y + door_h + 18 {
                            emit_over_door_transom(b, door_mid, door_w, entry_y + door_h + 18, door_transom_top);
                        }
                        // Storefront fascia signboard mounted directly on the storefront entablature above `zone_head_max`
                        // (leaves clean solid brick/stucco spandrel masonry above downhill storefronts up to `belt_top`).
                        let sign_top = (zone_head_max + 20).min(sign_top_cap);
                        if choices.trim.fascia_sign && sub_w >= 64 && sign_top - zone_head_max >= 14 {
                            // Full-width framed commercial fascia entablature band (`ORN2_FASCIA`).
                            let fa = [span[0] - 4, span[1] + 4];
                            b.put(Solid::new(p.shop, fa, [sign_top - 18, sign_top + 1], [-2, INTO]).fine().seen(ALL));
                            b.put(Solid::new(p.trim, fa, [sign_top, sign_top + 3], [-5, INTO]).fine().seen(0b111));
                            b.put(Solid::new(p.trim, fa, [sign_top - 20, sign_top - 18], [-4, INTO]).fine().seen(0b111));
                            b.put(Solid::new(p.gilt, fa, [sign_top - 17, sign_top - 16], [-3, 0]).fine().seen(0b11));
                        }
                        let min_sign_w = if gp.single_storey { 88 } else { 104 };
                        if sub_w >= min_sign_w && sign_top - zone_head_max >= 14 {
                            let sign_i = if gp.single_storey { shop_seq } else { idx + sub_i };
                            let name = signs[(site.seed as usize + sign_i) % signs.len()];
                            let bw = board_width(name, 12).min(sub_w - 20);
                            if bw >= 36 {
                                let mid = (span[0] + span[1]) / 2;
                                let sign_o = if choices.trim.fascia_sign { -2 } else { -1 };
                                if !choices.trim.fascia_sign {
                                    b.put(Solid::new(p.base, [mid - bw / 2 - 4, mid + bw / 2 + 4], [sign_top - 16, sign_top + 1], [-2, INTO]).fine().seen(ALL));
                                }
                                let board_seed = if gp.single_storey {
                                    site.seed ^ ((shop_seq as u32) * 7 + 17)
                                } else {
                                    site.seed ^ ((idx * 3 + sub_i) as u32 + 17)
                                };
                                name_board(b, [mid, sign_top, sign_o], [bw, 12], [p.shop, p.gold, p.trim], name, [false, true], board_seed);
                            }
                        }
                    }
                }
            }

            if choices.ground.side_ground == SideGround::Auto {
                // Side-street shopfront bays: keep a solid structural masonry corner pier so diagonal views through
                // front corner windows never see empty sky out the side glass. Extend glazing past the 11.5 m stop
                // on tall downtown commercial halls (`floors >= 2` & ground >= 4.4 m) or multi-tenant commercial
                // buildings with >= 3 retail/food/service NAICS codes (`shop_units >= 3`, `#2580`).
                for (side_idx, active, wall_x, turn) in [(LEFT, plan.corner, 0.0f32, 6u8), (RIGHT, plan.right_street, f32::from(plan.w), 2u8)] {
                    if !active || plan.seam_on(side_idx) {
                        continue;
                    }
                    let ref_floor = if side_idx == LEFT {
                        gp.zones.first().map_or(gp.lobby, |z| z.floor)
                    } else {
                        gp.zones.last().map_or(gp.lobby, |z| z.floor)
                    };
                    let full_multi_side = !gp.single_storey && (site.extras.shop_units >= 3 || (site.floors >= 2 && belt_top - ref_floor >= 176));
                    let corner_pier = if full_multi_side { 48 } else { (plan.d / 4).clamp(64, 96) };
                    let shop_back = if full_multi_side {
                        (plan.d - 28).max(corner_pier + 40)
                    } else {
                        (plan.d - 200).clamp(220.min(plan.d - 80), 460.min(plan.d - 80))
                    };
                    let front_span = (shop_back - corner_pier - if full_multi_side { 8 } else { 20 }).max(0);
                    let n_front = if full_multi_side {
                        ((front_span + 18) / 104).clamp(1, 16)
                    } else {
                        ((front_span + 18) / 94).clamp(1, 3)
                    };
                    let pier = if n_front >= 2 { 18 } else { 12 };
                    let bw = if n_front > 0 { (front_span - (n_front - 1) * pier) / n_front } else { 0 };
                    let mut last_o1 = corner_pier;
                    for k in 0..n_front {
                        let o0 = corner_pier + k * (bw + pier);
                        let o1 = (o0 + bw).min(shop_back - if full_multi_side { 4 } else { 16 });
                        if o1 - o0 < 40 {
                            continue;
                        }
                        last_o1 = o1;
                        let [low, high] = site.ground_between(side_idx, f32::from(o0), f32::from(o1));
                        let local_high = round4(high);
                        let bay_floor = if full_multi_side { local_high } else { ref_floor };
                        let local_grade = local_high.max(bay_floor);
                        let tall_multi = full_multi_side && belt_top - local_grade >= 176;
                        let side_head = if tall_multi {
                            (belt_top - 26).min(local_grade + 168).min(head_cap).max(local_grade + 112)
                        } else {
                            (bay_floor + 112).max(local_grade + 100).min(local_grade + 118).min(head_cap)
                        };
                        let sill = (bay_floor + if is_cafe { 16 } else { 22 }).max(local_high + if is_cafe { 12 } else { 16 });
                        let bar = if tall_multi {
                            (local_grade + 98).clamp(sill + 52, (side_head - 22).max(sill + 52))
                        } else {
                            (side_head - 26).max(bay_floor + 68)
                        };
                        let sill = sill.min(bar - 24);
                        let uphill_sill = !full_multi_side && sill - ref_floor > 48;
                        let steep_drop = sill - round4(low) > 84;
                        if !uphill_sill && !steep_drop && bar - sill >= 26 && side_head - sill >= 48 {
                            let win = if is_cafe {
                                cafe_shopfront_ex(b, p, o1 - o0, round4(low) - 16, sill, bar, side_head, tall_multi)
                            } else {
                                commercial_shopfront_ex(b, p, o1 - o0, round4(low) - 16, sill, bar, side_head, tall_multi)
                            };
                            b.at(wall_x, 0.0, f32::from((o0 + o1) / 2), turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                        } else if side_head - sill >= 30 {
                            let win = grouped_window(b, p, (o1 - o0).clamp(48, 80) & !1, (side_head - sill).clamp(30, 56), 2, 4);
                            b.at(wall_x, f32::from(sill), f32::from((o0 + o1) / 2), turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                        }
                    }
                    // Rear side-street stockroom/shop windows behind the front bay so no street-facing flank sits blank.
                    let rear_start = shop_back.max(last_o1 + 28);
                    if !full_multi_side && plan.d - rear_start >= 84 {
                        for o in window_centers_in(rear_start + 16, plan.d - 36, 148) {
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
            let place_garage = |b: &mut Builder, mid: i16, g_y: i16, gw: i16, base_h: i16| {
                let clear_h = belt_top - 4 - g_y;
                if clear_h < 72 {
                    return;
                }
                let gh = base_h.min(clear_h);
                let door = if choices.ground.modern_garage_door {
                    modern_garage_door(b, p, gw, gh)
                } else {
                    sectional_garage_door(b, p, gw, gh, dark_plinth)
                };
                b.stand(door, f32::from(mid), f32::from(g_y), 0.0, 0, false);
            };
            for g in &gp.garages {
                let span = g.a[1] - g.a[0];
                if span >= 340 {
                    let each_w = ((span - 44) / 2).clamp(112, 180) & !1;
                    for mid in [g.a[0] + span / 4, g.a[1] - span / 4] {
                        let g_y = round4(site.ground(FRONT, f32::from(mid)) + 1.0);
                        place_garage(b, mid, g_y, each_w, g.door[1]);
                    }
                } else {
                    let mid = (g.a[0] + g.a[1]) / 2;
                    let g_mid = round4(site.ground(FRONT, f32::from(mid)) + 1.0);
                    if belt_top - 4 - g_mid >= 72 {
                        let g_y = if (g_mid - g.floor).abs() <= 16 { g.floor } else { g_mid };
                        place_garage(b, mid, g_y, g.door[0], g.door[1]);
                    } else if span >= 112 {
                        // On sloped fronts where the bay center sits too close to `belt_top`, slide a standard
                        // single-car garage door to the downhill side of the span so the uphill end sinks cleanly.
                        let slide_w = g.door[0].min(96) & !1;
                        let lo = g.a[0] + slide_w / 2 + 8;
                        let hi = g.a[1] - slide_w / 2 - 8;
                        if hi >= lo {
                            let g_lo = round4(site.ground(FRONT, f32::from(lo)) + 1.0);
                            let g_hi = round4(site.ground(FRONT, f32::from(hi)) + 1.0);
                            let (best_m, best_y) = if g_lo <= g_hi { (lo, g_lo) } else { (hi, g_hi) };
                            place_garage(b, best_m, best_y, slide_w, g.door[1]);
                        }
                    }
                }
            }
            // Open walkable pedestrian entry beside/between the garages (`GarageStoop` elevates a real stoop!).
            let entry_a = if gp.single_storey {
                f32::from(gp.zones.first().map_or(plan.door(), |z| z.door_mid))
            } else {
                f32::from(plan.door())
            };
            if gp.garage_stoop && gp.stoop_rise >= 16 {
                let door_h = (belt_top - gp.lobby - 24).clamp(72, 82);
                raised_stoop(b, p, entry_a, gp.street_y, gp.stoop_rise, 46, door_h);
            } else {
                let max_h = (belt_top - gp.lobby - 14).clamp(72, 88);
                match choices.entry.portal {
                    EntryStyle::ModernSide => modern_side_entry(b, p, entry_a, f32::from(gp.lobby), 48, max_h),
                    EntryStyle::DecoPortal => deco_lobby_portal(b, p, entry_a, f32::from(gp.lobby), 48, max_h),
                    EntryStyle::ArchedPortal => arched_portal(b, p, entry_a, f32::from(gp.lobby), 48, max_h),
                    EntryStyle::RecessedAlcove => recessed_alcove_entry(b, p, entry_a, f32::from(gp.lobby), 48, max_h),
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
            // Through-block `BACK` street front (`streets` includes `BACK`, not a sibling wing seam):
            // never leave a flagged back street front blank at ground level (#2580).
            if plan.back_street && !plan.seam_on(BACK) {
                let place_back_garage = |b: &mut Builder, mid: i16, g_y: i16, gw: i16, base_h: i16| -> bool {
                    let clear_h = belt_top - 4 - g_y;
                    if clear_h < 72 {
                        return false;
                    }
                    let gh = base_h.min(clear_h);
                    let door = if choices.ground.modern_garage_door {
                        modern_garage_door(b, p, gw, gh)
                    } else {
                        sectional_garage_door(b, p, gw, gh, dark_plinth)
                    };
                    b.at(f32::from(mid), f32::from(g_y), f32::from(plan.d), 4, |b| b.stand(door, 0.0, 0.0, 0.0, 0, false));
                    true
                };
                let mut placed_any_back = false;
                for g in &gp.garages {
                    let span = g.a[1] - g.a[0];
                    let mut span_placed = false;
                    if span >= 340 {
                        let each_w = ((span - 44) / 2).clamp(112, 180) & !1;
                        for mid in [g.a[0] + span / 4, g.a[1] - span / 4] {
                            let g_y = round4(site.ground(BACK, f32::from(mid)) + 1.0);
                            if place_back_garage(b, mid, g_y, each_w, g.door[1]) {
                                span_placed = true;
                            }
                        }
                    } else {
                        let mid = (g.a[0] + g.a[1]) / 2;
                        let g_mid = round4(site.ground(BACK, f32::from(mid)) + 1.0);
                        if belt_top - 4 - g_mid >= 72 {
                            span_placed = place_back_garage(b, mid, g_mid, g.door[0], g.door[1]);
                        } else if span >= 112 {
                            let slide_w = g.door[0].min(96) & !1;
                            let lo = g.a[0] + slide_w / 2 + 8;
                            let hi = g.a[1] - slide_w / 2 - 8;
                            if hi >= lo {
                                let g_lo = round4(site.ground(BACK, f32::from(lo)) + 1.0);
                                let g_hi = round4(site.ground(BACK, f32::from(hi)) + 1.0);
                                let (best_m, best_y) = if g_lo <= g_hi { (lo, g_lo) } else { (hi, g_hi) };
                                span_placed = place_back_garage(b, best_m, best_y, slide_w, g.door[1]);
                            }
                        }
                    }
                    if !span_placed {
                        for pos in window_centers_in(g.a[0] + 16, g.a[1] - 16, 136) {
                            let g_hi = round4(site.ground_between(BACK, f32::from(pos - 22), f32::from(pos + 22))[1]);
                            let sill = (gp.lobby + 36).max(g_hi + 24);
                            let h = (belt_top - 14 - sill).min(44);
                            if h >= 24 {
                                let win = window(b, p, 40, h, 14);
                                b.at(f32::from(pos), f32::from(sill), f32::from(plan.d), 4, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                                span_placed = true;
                            }
                        }
                    }
                    placed_any_back |= span_placed;
                }
                if !gp.single_storey && plan.w >= 180 {
                    // Framed ground-floor sidelight/entry window at the stair bay beside the rear garage(s).
                    let back_win_a = plan.door();
                    let back_win_w = (plan.stair[1] - plan.stair[0] - 28).clamp(32, 52) & !1;
                    let g_hi = round4(site.ground_between(BACK, f32::from(back_win_a - back_win_w / 2), f32::from(back_win_a + back_win_w / 2))[1]);
                    let sill = (gp.lobby + 22).max(g_hi + 16);
                    let h = (belt_top - 16 - sill).min(64);
                    if h >= 26 {
                        let win = match choices.window.mode {
                            EffectiveWin::VictorianSash => victorian_sash_window(b, p, back_win_w.min(36), h, 4),
                            EffectiveWin::Grouped | EffectiveWin::Ribbon => grouped_window(b, p, back_win_w, h, if back_win_w >= 48 { 2 } else { 1 }, 4),
                            EffectiveWin::EdwardianSash | EffectiveWin::RecessedSash => window(b, p, back_win_w.min(42), h, 4),
                        };
                        b.at(f32::from(back_win_a), f32::from(sill), f32::from(plan.d), 4, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                        placed_any_back = true;
                    }
                }
                if !placed_any_back {
                    for pos in window_centers_in(44, plan.w - 44, 144) {
                        let g_hi = round4(site.ground_between(BACK, f32::from(pos - 22), f32::from(pos + 22))[1]);
                        let sill = (gp.lobby + 32).max(g_hi + 24);
                        let h = (belt_top - 14 - sill).min(48);
                        if h >= 24 {
                            let win = window(b, p, 40, h, 14);
                            b.at(f32::from(pos), f32::from(sill), f32::from(plan.d), 4, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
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
            let max_h = (belt_top - gp.lobby - 22).clamp(76, 108);
            if choices.entry.explicit_portal {
                match choices.entry.portal {
                    EntryStyle::ArchedPortal => arched_portal(b, p, portal_a, f32::from(gp.lobby), 54, max_h),
                    EntryStyle::RecessedAlcove => recessed_alcove_entry(b, p, portal_a, f32::from(gp.lobby), 52, max_h),
                    EntryStyle::ModernSide => modern_side_entry(b, p, portal_a, f32::from(gp.lobby), 50, max_h),
                    _ => deco_lobby_portal(b, p, portal_a, f32::from(gp.lobby), 54, max_h),
                }
            } else {
                deco_lobby_portal(b, p, portal_a, f32::from(gp.lobby), 54, max_h);
            }
            // Flanking ground-floor lobby/office windows clear of the portal and street slope; stretch height
            // proportionally on tall high-ceiling civic/commercial lobbies (`avail > 64 q`).
            let lobby_arched = choices.window.arched_lintels;
            let lobby_win_h = |avail: i16, base_cap: i16| avail.min(base_cap + ((avail - 64).max(0) * 3 / 4).min(48));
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
                    let h = lobby_win_h(belt_top - 16 - sill, 56);
                    if h >= 32 {
                        let win = if lobby_arched {
                            build_window_part_orn(b, p, EffectiveWin::Grouped, ww, h, panes, false, true, false, 2)
                        } else {
                            grouped_window(b, p, ww, h, panes, 2)
                        };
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
                        let h = lobby_win_h(belt_top - 16 - sill, 54);
                        if h >= 32 {
                            let win = if lobby_arched {
                                build_window_part_orn(b, p, EffectiveWin::Grouped, 72, h, 3, false, true, false, 4)
                            } else {
                                grouped_window(b, p, 72, h, 3, 4)
                            };
                            b.at(wall_x, f32::from(sill), f32::from(pos), turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                        }
                    }
                }
            }
            if plan.back_street && !plan.seam_on(BACK) {
                for pos in window_centers_in(44, plan.w - 44, 156) {
                    let g_hi = round4(site.ground_between(BACK, f32::from(pos - 32), f32::from(pos + 32))[1]);
                    let sill = (gp.lobby + 34).max(g_hi + 28);
                    let h = lobby_win_h(belt_top - 16 - sill, 54);
                    if h >= 32 {
                        let win = if lobby_arched {
                            build_window_part_orn(b, p, EffectiveWin::Grouped, 64, h, 2, false, true, false, 6)
                        } else {
                            grouped_window(b, p, 64, h, 2, 6)
                        };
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
            let door_h = (plan.first() - SLAB - gp.lobby - 22).clamp(72, 86);
            raised_stoop(b, p, stoop_a, gp.street_y, gp.stoop_rise.max(16), 46, door_h);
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
            if plan.back_street && !plan.seam_on(BACK) {
                for (k, pos) in window_centers_in(44, plan.w - 44, 136).into_iter().enumerate() {
                    let g_hi = round4(site.ground_between(BACK, f32::from(pos - 18), f32::from(pos + 18))[1]);
                    let sill = (gp.lobby + 20).max(g_hi + 16);
                    let h = (plan.first() - SLAB - 16 - sill).min(72);
                    if h >= 28 {
                        let win = victorian_sash_window(b, p, 32, h, (k as u8 * 3) + 7);
                        b.at(f32::from(pos), f32::from(sill), f32::from(plan.d), 4, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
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
                let mid = (g.a[0] + g.a[1]) / 2;
                let half = g.door[0] / 2 + 12;
                (pa - mid).abs() < half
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

/// Verified walkable side-street shop door `(corner_pier, shop_back, door_mid, door_w, entry_y, door_h)` for an
/// explicit narrow/medium `SideGround::Shop` frontage (`<= 11.0 m` multi-storey, `<= 13.0 m` single-storey).
/// Shared identically between `build_explicit_side_ground` and `rooms.rs` so interior shelves, screens, and
/// partitions only clear out when a walkable side door is actually built (never on steep slopes like `bd597e89`).
pub fn side_shop_door_spec(
    plan: &Plan,
    gp: &GroundPlan,
    site: &Site,
    choices: &HouseChoices,
    side_idx: usize,
) -> Option<(i16, i16, i16, i16, i16, i16)> {
    if choices.ground.side_ground != SideGround::Shop {
        return None;
    }
    let active = (side_idx == LEFT && plan.corner) || (side_idx == RIGHT && plan.right_street);
    if !active || plan.seam_on(side_idx) {
        return None;
    }
    let max_d = if gp.single_storey { 520 } else { 440 };
    if plan.d > max_d {
        return None;
    }
    let has_shop_zone = if side_idx == LEFT {
        gp.zones.first().is_some_and(|z| z.a[0] <= WALL + 4)
    } else {
        gp.zones.last().is_some_and(|z| z.a[1] >= plan.w - WALL - 4)
    };
    if !has_shop_zone {
        return None;
    }
    let corner_pier = (plan.d / 9).clamp(26, 44);
    let shop_back = (plan.d - 24).max(corner_pier + 40);
    let side_span = shop_back - corner_pier;
    let door_w = 44.min(side_span - 80);
    if side_span < 140 || door_w < 34 {
        return None;
    }
    let door_mid = if gp.single_storey && plan.d > 360 {
        (corner_pier + door_w / 2 + 24).min((corner_pier + shop_back) / 2)
    } else {
        (corner_pier + shop_back) / 2
    };
    let ref_floor = if side_idx == LEFT {
        gp.zones.first().map_or(gp.lobby, |z| z.floor)
    } else {
        gp.zones.last().map_or(gp.lobby, |z| z.floor)
    };
    let head_cap = plan.first() - 36;
    let door_grade = round4(site.ground(side_idx, f32::from(door_mid)) + 1.0);
    let entry_y = if (door_grade - ref_floor).abs() <= 16 {
        ref_floor
    } else {
        ref_floor.min(door_grade + 12).max(door_grade - 12)
    };
    let door_h = (head_cap - entry_y - 18).clamp(76, 84);
    let walkable_step = (entry_y - ref_floor).abs() <= 16 && (entry_y - door_grade).abs() <= 16;
    if walkable_step && entry_y + door_h + 18 <= head_cap {
        Some((corner_pier, shop_back, door_mid, door_w, entry_y, door_h))
    } else {
        None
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
    let is_cafe = gp.trade == HouseTrade::Cafe;
    let dark_plinth = site.dark_base();
    for (side_idx, active, wall_x, turn) in [(LEFT, plan.corner, 0.0f32, 6u8), (RIGHT, plan.right_street, f32::from(plan.w), 2u8)] {
        if !active || plan.seam_on(side_idx) {
            continue;
        }
        let ref_floor = if side_idx == LEFT {
            gp.zones.first().map_or(gp.lobby, |z| z.floor)
        } else {
            gp.zones.last().map_or(gp.lobby, |z| z.floor)
        };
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
            SideGround::Windows => {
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
            SideGround::Garages => {
                // 1..2 side-street residential/service garage doors placed in the rear two-thirds clear of the corner,
                // plus framed ground windows on the front corner span.
                let rear_lo = (plan.d / 3).clamp(112, plan.d - 120);
                let rear_hi = (plan.d - 28).max(rear_lo);
                let rear_span = rear_hi - rear_lo;
                let n_gar = if rear_span >= 320 { 2 } else if rear_span >= 120 { 1 } else { 0 };
                for i in 0..n_gar {
                    let mid = rear_lo + (i32::from(rear_span) * i32::from(2 * i + 1) / i32::from(2 * n_gar)) as i16;
                    let gw = ((rear_span / n_gar) - 36).clamp(88, choices.ground.garage_max_w) & !1;
                    let gy = round4(site.ground(side_idx, f32::from(mid)) + 1.0);
                    let gh = (belt_top - 14 - gy).min(choices.ground.garage_h);
                    if gh >= 72 {
                        let door = if choices.ground.modern_garage_door {
                            modern_garage_door(b, p, gw, gh)
                        } else {
                            sectional_garage_door(b, p, gw, gh, dark_plinth)
                        };
                        b.at(wall_x, f32::from(gy), f32::from(mid), turn, |b| b.stand(door, 0.0, 0.0, 0.0, 0, false));
                    }
                }
                // Framed side windows on the front corner span ahead of the garage doors.
                for (k, o) in window_centers_in(44, (rear_lo - 24).max(44), 120).into_iter().enumerate() {
                    let g_hi = round4(site.ground_between(side_idx, f32::from(o - 22), f32::from(o + 22))[1]);
                    let sill = (ref_floor + 30).max(g_hi + 24);
                    let h = (belt_top - 16 - sill).min(52);
                    if h >= 28 {
                        let win = grouped_window(b, p, 48, h, 2, (k as u8 * 3) + 2);
                        b.at(wall_x, f32::from(sill), f32::from(o), turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                    }
                }
            }
            SideGround::Shop => {
                // Narrow/medium side-street commercial frontages (`<= 11.0 m` multi-storey, `<= 13.0 m` single-storey)
                // glaze fully with a walkable side door when grade allows.
                // Provisional side-glazing rules (`#2580`):
                //  - C1 (1-storey `> 15 m`, single tenant `shop_units <= 1`): glaze ~6 m from the corner and keep the
                //    remaining side solid with a flush service door / high vents; multi-tenant 1-storey corners keep full
                //    two-zone glazing.
                //  - C2 (multi-storey): lift the 11.5 m stop ONLY on tall downtown commercial halls (`floors >= 2` and
                //    ground height >= 4.4 m) or buildings with >= 3 retail/food/service NAICS codes (`shop_units >= 3`).
                let is_narrow_side = plan.d <= if gp.single_storey { 520 } else { 440 };
                let full_multi_side = !gp.single_storey && (site.extras.shop_units >= 3 || (site.floors >= 2 && belt_top - ref_floor >= 176));
                let door_spec = side_shop_door_spec(plan, gp, site, choices, side_idx);
                let single_head_cap = (belt_top - 26).max(head_cap);
                let corner_pier = if let Some((cp, _, _, _, _, _)) = door_spec {
                    cp
                } else if is_narrow_side {
                    (plan.d / 9).clamp(26, 44)
                } else if gp.single_storey {
                    40
                } else if full_multi_side {
                    48
                } else {
                    (plan.d / 4).clamp(64, 96)
                };
                let shop_back = if let Some((_, sb, _, _, _, _)) = door_spec {
                    sb
                } else if is_narrow_side {
                    (plan.d - 24).max(corner_pier + 40)
                } else if gp.single_storey {
                    let reach = if plan.d > 600 && site.extras.shop_units <= 1 { 240 } else { 500 };
                    (corner_pier + reach).min(plan.d - 28)
                } else if full_multi_side {
                    (plan.d - 28).max(corner_pier + 40)
                } else {
                    (plan.d - 200).clamp(220.min(plan.d - 80), 460.min(plan.d - 80))
                };
                let mut bay_spans: Vec<[i16; 2]> = Vec::new();
                let mut last_o1 = corner_pier;
                let side_span = shop_back - corner_pier;
                let mut side_door_transom: Option<(i16, i16, i16)> = None;
                if let Some((_, _, door_mid, door_w, entry_y, door_h)) = door_spec {
                    let door_grade = round4(site.ground(side_idx, f32::from(door_mid)) + 1.0);
                    if choices.entry.recessed_shop_entry && side_span >= 160 {
                        b.at(wall_x, 0.0, f32::from(door_mid), turn, |b| {
                            recessed_shop_entry(b, p, 0.0, f32::from(entry_y), door_w, door_h);
                        });
                    } else {
                        let shop_entry = street_door(b, p, door_w, door_h, 1);
                        b.at(wall_x, 0.0, f32::from(door_mid), turn, |b| {
                            b.put(Solid::new(p.base, [-door_w / 2 - 4, door_w / 2 + 4], [entry_y - 20, entry_y], [-8, WALL + 2]).fine());
                            b.stand(shop_entry, 0.0, f32::from(entry_y), 0.0, 0, false);
                        });
                    }
                    if gp.single_storey {
                        side_door_transom = Some((door_mid, door_w, entry_y + door_h + 18));
                    }
                    if (choices.trim.awning || is_cafe) && entry_y + door_h + 18 - door_grade >= 88 {
                        let aw_y = (entry_y + door_h + 18).min(head_cap);
                        b.at(wall_x, f32::from(aw_y), f32::from(door_mid), turn, |b| {
                            awning(b, p, door_w + 16, site.seed ^ ((side_idx as u32) * 29 + 7));
                        });
                    }
                    let jamb = if gp.single_storey { 10 } else { 12 };
                    let left_span = [corner_pier, door_mid - door_w / 2 - jamb];
                    let right_span = [door_mid + door_w / 2 + jamb, shop_back];
                    for sp in [left_span, right_span] {
                        let sw = sp[1] - sp[0];
                        if sw < 32 {
                            continue;
                        }
                        if gp.single_storey && sw >= 170 {
                            let n_sub = ((sw + 10) / 100).clamp(2, 4);
                            let pier = 10;
                            let bw = (sw - (n_sub - 1) * pier) / n_sub;
                            for k in 0..n_sub {
                                let o0 = sp[0] + k * (bw + pier);
                                let o1 = if k + 1 == n_sub { sp[1] } else { o0 + bw };
                                if o1 - o0 >= 32 {
                                    bay_spans.push([o0, o1]);
                                }
                            }
                        } else {
                            bay_spans.push(sp);
                        }
                    }
                    last_o1 = shop_back;
                }
                if bay_spans.is_empty() {
                    let front_span = (shop_back - corner_pier - if gp.single_storey || full_multi_side { 8 } else { 20 }).max(0);
                    let n_front = if gp.single_storey {
                        ((front_span + 10) / 104).clamp(1, 6)
                    } else if full_multi_side {
                        ((front_span + 18) / 104).clamp(1, 16)
                    } else {
                        ((front_span + 18) / 94).clamp(1, 3)
                    };
                    let pier = if gp.single_storey {
                        if n_front >= 2 { 10 } else { 8 }
                    } else if n_front >= 2 {
                        18
                    } else {
                        12
                    };
                    let bw = if n_front > 0 { (front_span - (n_front - 1) * pier) / n_front } else { 0 };
                    for k in 0..n_front {
                        let o0 = corner_pier + k * (bw + pier);
                        let o1 = (o0 + bw).min(shop_back - if gp.single_storey || full_multi_side { 4 } else { 16 });
                        if o1 - o0 >= 36 {
                            bay_spans.push([o0, o1]);
                            last_o1 = o1;
                        }
                    }
                }
                let mut side_head_max = ref_floor + 106;
                let emit_side_bay = |b: &mut Builder, o0: i16, o1: i16, side_head_max: &mut i16| {
                    let [low, high] = site.ground_between(side_idx, f32::from(o0), f32::from(o1));
                    let local_high = round4(high);
                    let bay_floor = if full_multi_side { local_high } else { ref_floor };
                    let local_grade = local_high.max(bay_floor);
                    let tall_multi = full_multi_side && belt_top - local_grade >= 176;
                    let tall_transom = gp.single_storey || tall_multi;
                    let side_head = if gp.single_storey {
                        let max_glass = local_grade + 152;
                        (local_grade + 112).max(single_head_cap - 8).min(max_glass).min(single_head_cap)
                    } else if tall_multi {
                        let max_glass = local_grade + 168;
                        (belt_top - 26).min(max_glass).min(head_cap).max(local_grade + 112)
                    } else {
                        (bay_floor + 112).max(local_grade + 100).min(local_grade + 118).min(head_cap)
                    };
                    let sill = (bay_floor + if is_cafe { 16 } else { 22 }).max(local_high + if is_cafe { 12 } else { 16 });
                    let bar = if tall_transom {
                        (local_grade + 98).clamp(sill + 52, (side_head - 22).max(sill + 52))
                    } else {
                        (side_head - 26).max(bay_floor + 68)
                    };
                    let sill = sill.min(bar - 24);
                    let uphill_sill = !full_multi_side && sill - ref_floor > 48;
                    let steep_drop = sill - round4(low) > 84;
                    if !uphill_sill && !steep_drop && bar - sill >= 24 && side_head - sill >= 46 {
                        *side_head_max = (*side_head_max).max(side_head);
                        let win = if is_cafe {
                            cafe_shopfront_ex(b, p, o1 - o0, round4(low) - 16, sill, bar, side_head, tall_transom)
                        } else {
                            commercial_shopfront_ex(b, p, o1 - o0, round4(low) - 16, sill, bar, side_head, tall_transom)
                        };
                        b.at(wall_x, 0.0, f32::from((o0 + o1) / 2), turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                    } else if !gp.single_storey && side_head - sill >= 30 {
                        let win = grouped_window(b, p, (o1 - o0).clamp(48, 80) & !1, (side_head - sill).clamp(30, 56), 2, 4);
                        b.at(wall_x, f32::from(sill), f32::from((o0 + o1) / 2), turn, |b| b.stand(win, 0.0, 0.0, 0.0, 0, false));
                    }
                };
                for [o0, o1] in &bay_spans {
                    emit_side_bay(b, *o0, *o1, &mut side_head_max);
                }
                if let Some((dm, dw, t_lo)) = side_door_transom
                    && side_head_max - t_lo >= 16
                {
                    let s = dw / 2;
                    let frame_k = if is_cafe { p.sash } else { p.shop };
                    let t_hi = side_head_max;
                    let part = b.thing(format!("side door transom {dw} {t_lo} {t_hi} {frame_k}"), |b| {
                        b.put(Solid::new(0, [-s, s], [t_lo, t_hi], [-4, WALL + 1]).fine());
                        b.put(Solid::new(if is_cafe { p.sash } else { p.iron }, [-s - 2, s + 2], [t_hi, t_hi + 5], [-2, WALL]).fine());
                        b.put(Solid::new(frame_k, [-s, s], [t_lo, t_hi], [3, 6]).fine().seen(NEAREST));
                        if dw > 8 && t_hi - t_lo > 6 {
                            b.put(Solid::new(0, [-s + 2, s - 2], [t_lo + 2, t_hi - 2], [3, 6]).fine().seen(NEAREST));
                            b.put(Solid::new(DARK, [-s + 2, s - 2], [t_lo + 2, t_hi - 2], [6, 8]).fine().seen(NEAR));
                            b.put(Solid::new(PANE, [-s + 2, s - 2], [t_lo + 2, t_hi - 2], [4, 6]).fine().seen(NEAREST));
                        }
                        b.put(Solid::new(frame_k, [-s, s], [t_lo, t_hi], [3, 6]).fine().seen(0b10));
                        b.put(Solid::new(PANE, [-s + 3, s - 3], [t_lo + 2, t_hi - 2], [3, 6]).fine().seen(0b10));
                        b.put(Solid::new(DARK, [-s + 3, s - 3], [t_lo + 2, t_hi - 2], [3, WALL + 24]).fine().seen(FAR));
                    });
                    b.at(wall_x, 0.0, f32::from(dm), turn, |b| b.stand(part, 0.0, 0.0, 0.0, 0, false));
                }
                // Slim commercial fascia band above single-storey or full multi-storey side-street shopfront glazing.
                if (gp.single_storey || full_multi_side) && choices.trim.fascia_sign && last_o1 > corner_pier + 40 {
                    let sign_top = (side_head_max + 20).min(belt_top - 4);
                    if sign_top - side_head_max >= 12 {
                        let (lo_a, hi_a) = if side_idx == LEFT { (-last_o1 - 4, -corner_pier + 4) } else { (corner_pier - 4, last_o1 + 4) };
                        b.at(wall_x, 0.0, 0.0, turn, |b| {
                            b.put(Solid::new(p.shop, [lo_a, hi_a], [sign_top - 16, sign_top + 1], [-2, INTO]).fine().seen(ALL));
                            b.put(Solid::new(p.trim, [lo_a, hi_a], [sign_top, sign_top + 3], [-5, INTO]).fine().seen(0b111));
                        });
                    }
                }
                let rear_start = shop_back.max(last_o1 + 28);
                if gp.single_storey && !is_narrow_side && plan.d - rear_start >= 84 {
                    // Long 1-storey shop side (`> 13 m`): NEVER draw residential house windows.
                    // Place a flush service door / high vent strip in the solid service stretch, and add a second
                    // commercial shopfront further along the side only when the building has `shop_units >= 2`.
                    let multi_shop = site.extras.shop_units >= 2;
                    let second_gap = if plan.d - rear_start >= 360 { 112 } else { 64 };
                    let second_lo = rear_start + second_gap;
                    let second_hi = plan.d - 24;
                    let service_mid = rear_start + second_gap / 2;
                    let svc_g = round4(site.ground(side_idx, f32::from(service_mid)) + 1.0);
                    let svc_h = (single_head_cap - svc_g - 16).clamp(72, 82);
                    if svc_g + svc_h + 12 <= belt_top - 10 {
                        // Solid flush commercial service door (no glass) in the transition wall.
                        let svc_door = b.part(format!("side service door {svc_h} {} {}", p.base, p.iron), |b| {
                            b.put(Solid::new(p.iron, [-20, 20], [0, svc_h + 4], [-2, 4]).fine());
                            b.put(Solid::new(p.base, [-16, 16], [0, svc_h], [1, 5]).fine());
                            b.put(Solid::new(p.gold, [10, 13], [32, 40], [-1, 1]).fine().seen(NEAREST));
                        });
                        b.at(wall_x, f32::from(svc_g), f32::from(service_mid), turn, |b| b.stand(svc_door, 0.0, 0.0, 0.0, 0, false));
                    }
                    if multi_shop && second_hi - second_lo >= 160 {
                        let sec_span = second_hi - second_lo;
                        let n_sec = ((sec_span + 10) / 104).clamp(1, 5);
                        let pier = if n_sec >= 2 { 10 } else { 8 };
                        let bw = (sec_span - (n_sec - 1) * pier) / n_sec;
                        let mut sec_head_max = ref_floor + 106;
                        for k in 0..n_sec {
                            let o0 = second_lo + k * (bw + pier);
                            let o1 = if k + 1 == n_sec { second_hi } else { o0 + bw };
                            if o1 - o0 >= 36 {
                                emit_side_bay(b, o0, o1, &mut sec_head_max);
                            }
                        }
                        if choices.trim.fascia_sign {
                            let sign_top = (sec_head_max + 20).min(belt_top - 4);
                            if sign_top - sec_head_max >= 12 {
                                let (lo_a, hi_a) = if side_idx == LEFT { (-second_hi - 4, -second_lo + 4) } else { (second_lo - 4, second_hi + 4) };
                                b.at(wall_x, 0.0, 0.0, turn, |b| {
                                    b.put(Solid::new(p.shop, [lo_a, hi_a], [sign_top - 16, sign_top + 1], [-2, INTO]).fine().seen(ALL));
                                    b.put(Solid::new(p.trim, [lo_a, hi_a], [sign_top, sign_top + 3], [-5, INTO]).fine().seen(0b111));
                                });
                            }
                        }
                    } else {
                        // Single-tenant long commercial side: high narrow louvered vent strip near upper band.
                        let vent = b.part(format!("shop side vent {} {}", p.trim, p.iron), |b| {
                            b.put(Solid::new(p.trim, [-22, 22], [-2, 16], [-2, 2]).fine().seen(0b111));
                            b.put(Solid::new(p.iron, [-20, 20], [0, 14], [-1, 3]).fine().seen(0b11));
                            b.put(Solid::new(0, [-18, 18], [2, 3], [-1, 2]).fine().seen(NEAREST).row(4, 0, 3));
                        });
                        for o in window_centers_in(rear_start + 80, plan.d - 48, 220) {
                            let g_hi = round4(site.ground(side_idx, f32::from(o)));
                            let vy = (belt_top - 30).max(g_hi + 72);
                            if vy + 18 <= belt_top - 6 {
                                b.at(wall_x, f32::from(vy), f32::from(o), turn, |b| b.stand(vent, 0.0, 0.0, 0.0, 0, false));
                            }
                        }
                    }
                } else if !is_narrow_side && !gp.single_storey && !full_multi_side && plan.d - rear_start >= 84 {
                    for o in window_centers_in(rear_start + 16, plan.d - 36, 148) {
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
        }
    }
}
