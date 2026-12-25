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

pub fn material_colour(kind: Kind) -> u8 {
    (kind >> 8) as u8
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

/// What stands on a flat roof: the head of the stair, skylights, vents, and style-appropriate chimneys/tank/HVAC.
pub fn roof(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site, opts: RoofOpts) {
    let y = plan.roof();
    let [s0, s1] = plan.stair;
    let wall = kind(WOOD, material_colour(p.trim));
    // The stair head: a lean-to over the last flight, its door to the back.
    let (o0, o1) = (90, 300.min(plan.d - 40));
    b.put(Solid::new(wall, [s0 - 6, s1 + 6], [y, y + 44], [o0, o1]).form(SLOPE_O, 56, 0));
    b.put(Solid::new(p.roof, [s0 - 12, s1 + 12], [y + 42, y + 48], [o0 - 6, o1 + 8]).form(SLOPE_O, 58, 6).fine());
    b.put(Solid::new(0, [s0, s1], [y, y + 38], [o0 + 10, o1 - 6]).form(SLOPE_O, 52, 0));
    b.cut([s0, s0 + 40], [y - SLAB, y], [130.min(o1 - 30), 250.min(o1 - 10)]);
    let door = b.part("roof door".into(), |b| {
        b.put(Solid::new(p.trim, [-22, 22], [0, 84], [-1, 1]).fine().seen(0b11));
        b.put(Solid::new(0, [-19, 19], [2, 80], [-2, WALL + 4]).fine().seen(NEAR));
        b.put(Solid::new(p.accent, [-19, 19], [2, 80], [0, 4]).fine().seen(FAR));
        // It stands open, against the wall beside it.
        b.put(Solid::new(p.accent, [-57, -20], [2, 80], [-4, -1]).fine().seen(NEAR));
        b.put(Solid::new(p.gold, [-54, -52], [36, 42], [-6, -4]).fine().seen(NEAREST));
    });
    b.at(f32::from(plan.door()), f32::from(y), f32::from(o1), 4, |b| b.stand(door, 0.0, 0.0, 0.0, 0, false));
    // Skylight of wired glass on a kerb.
    let skylight = b.part("skylight".into(), |b| {
        b.put(Solid::new(kind(STEEL, grey(6)), [-26, 26], [0, 8], [-36, 36]).fine());
        b.put(Solid::new(PANE, [-24, 0], [8, 10], [-34, 34]).form(SLOPE_A, 14, 2).fine().seen(NEAR));
        b.put(Solid::new(PANE, [0, 24], [8, 24], [-34, 34]).form(SLOPE_A, -14, 2).fine().seen(NEAR));
        b.put(Solid::new(kind(STEEL, grey(6)), [-1, 1], [22, 26], [-35, 35]).fine().seen(0b11));
    });
    let free = if s0 > 200 { [150, s0 - 50] } else { [s1 + 20, (plan.w - 40).max(s1 + 24)] };
    b.stand(skylight, if s0 > 200 { f32::from(s0) * 0.5 } else { f32::from(plan.door()) }, f32::from(y), f32::from(plan.d) * if s0 > 200 { 0.55 } else { 0.72 }, 0, false);
    if opts.chimneys {
        // Chimneys of brick with their pots, on the party walls.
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
        // The tank: redwood staves in their hoops on a trestle of timber, a cone of shingles.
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
pub fn push_brick_skin(house: &mut House, body: Kind) {
    if body & 15 == Kind::from(BRICK) {
        let own = material_colour(body);
        let tone = |t: u8| kind(BRICK, own - (own - 16) % 10 + t);
        house.skins.push(Skin { of: body, to: [tone(4), tone(5), tone(4)], chance: [40, 3, 0] });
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
