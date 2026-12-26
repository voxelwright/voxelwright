//! The inside of a flat building: the stair from the street door to the roof, the flats on each floor with a room to every
//! window, the shops under them. The rooms are cut to the fronts, never through a window, so each lot gets its own.

use super::build::*;
use super::common::*;
use super::fittings::*;
use super::furniture::*;
use super::goods::*;
use super::record::*;
use super::*;
use crate::kinds::*;

/// A step of a stair, and how far one goes in.
const RISE: i16 = 8;
const RUN: i16 = 10;
/// What a door between rooms leaves open, and how high.
const DOOR: (i16, i16) = (34, 80);
/// Where a flat's own door is along the stair hall, and where the stair hall ends over the first floor.
const ENTRY: i16 = 278;
const HALL_END: i16 = 306;
/// The first step of each flight.
const FOOT: i16 = 100;

/// Which way a partition runs.
#[derive(Clone, Copy, PartialEq)]
enum Way {
    /// Along the front.
    A,
    /// Back from it, its doors opening to low `a`.
    O,
    /// Back from it, its doors opening to high `a`.
    Back,
}

#[derive(Clone, Copy)]
enum Side {
    Front,
    Left,
    Right,
    Back,
}

#[derive(Clone, Copy)]
struct Room {
    a: [i16; 2],
    o: [i16; 2],
    y: i16,
    high: i16,
}

impl Room {
    fn wide(&self) -> i16 {
        self.a[1] - self.a[0]
    }

    fn deep(&self) -> i16 {
        self.o[1] - self.o[0]
    }

    fn mid(&self) -> (i16, i16) {
        ((self.a[0] + self.a[1]) / 2, (self.o[0] + self.o[1]) / 2)
    }

    /// Stands a part with its back to a wall, `t` along the house and `out` from the wall.
    fn set(&self, b: &mut Builder, side: Side, t: i16, out: i16, part: u16) {
        let (a, o, turn) = match side {
            Side::Front => (t, self.o[0] + out, 0),
            Side::Back => (t, self.o[1] - out, 4),
            Side::Left => (self.a[0] + out, t, 6),
            Side::Right => (self.a[1] - out, t, 2),
        };
        b.stand(part, f32::from(a), f32::from(self.y), f32::from(o), turn, false);
    }

    /// A lamp from the ceiling's middle, or beside it.
    fn light(&self, b: &mut Builder, (a, o): (i16, i16), shade: Kind) {
        let drop = if !b.legacy_lights && self.high < 106 {
            (self.high - 82).max(6)
        } else if !b.legacy_lights && self.high > 160 {
            (self.high - 128).clamp(22, 120)
        } else {
            22
        };
        let lamp = pendant(b, drop, 14, shade);
        b.stand(lamp, f32::from(a), f32::from(self.y + self.high), f32::from(o), 0, false);
        b.lamp(f32::from(a), f32::from(self.y + self.high - drop - 12), f32::from(o), 1.0);
    }

    /// A ground-floor ceiling lamp whose pendant drops cleanly into walkable head clearance (`2.2..2.6 m` above floor)
    /// even on tall 5.6 m commercial rooms or steeply sloped downhill halls.
    fn ground_light(&self, b: &mut Builder, (a, o): (i16, i16), shade: Kind, warm: f32) {
        let ceiling = self.y + self.high;
        let lamp_y = (self.y + 92).min(ceiling - 14);
        let drop = (ceiling - lamp_y - 10).clamp(8, 120);
        let lamp = pendant(b, drop, 18, shade);
        b.stand(lamp, f32::from(a), f32::from(ceiling), f32::from(o), 0, false);
        b.lamp(f32::from(a), f32::from(lamp_y), f32::from(o), warm);
    }
}

/// Who is where in a flat of an evening: whether the lamps of a room are on that has them on in `share` evenings of a hundred.
/// Some evenings nobody is in.
fn at_home(t: &dyn Fn(u32) -> u8, room: u32, share: u32) -> bool {
    t(2000) >= 40 && u32::from(t(2001 + room)) * 100 < share * 256
}

/// The nearest place to `want` for a wall 5 thick that no window or bay of a front looks into.
fn clear_of(open: &Rhythm, want: i16, [lo, hi]: [i16; 2]) -> i16 {
    let free = |x: &i16| open.windows.iter().all(|m| (x + 2 - m).abs() > 30) && open.bays.iter().all(|m| (x + 2 - m).abs() > 62);
    (lo..=hi).filter(free).min_by_key(|x| (x - want).abs()).unwrap_or(want.clamp(lo, hi.max(lo)))
}

/// A partition at `at`, with doors whose middles are `doors` and one wide opening if `wide` names it.
#[allow(clippy::too_many_arguments)]
fn partition(b: &mut Builder, p: &Paint, tone: usize, way: Way, at: i16, span: [i16; 2], y: [i16; 2], doors: &[(i16, i16)], wide: Option<i16>) {
    let within = |b: &mut Builder| {
        b.wall(p.room[tone % 4], span, y, [0, PARTITION], NEAR, ROOMS);
        // A skirting, within one cell. (No cove at the ceiling: it asked for as many quarter cells as this and nobody looks up.)
        b.put(Solid::new(kind(PLASTER, WHITE), span, [y[0], y[0] + 4], [-1, PARTITION + 1]).fine().seen(NEAR));
        for &(mid, floor) in doors {
            let door = room_door(b, p, way == Way::Back, false);
            b.stand(door, f32::from(mid), f32::from(floor), 0.0, 0, false);
        }
        if let Some(mid) = wide {
            let arch = b.part(format!("wide opening {}", p.trim), |b| {
                b.put(Solid::new(0, [-40, 40], [0, 86], [-1, PARTITION + 1]).fine().seen(NEAR));
                for x in [-43, 40] {
                    b.put(Solid::new(p.trim, [x, x + 3], [0, 88], [-1, PARTITION + 1]).fine().seen(NEAR));
                }
                b.put(Solid::new(p.trim, [-45, 45], [86, 91], [-2, PARTITION + 2]).fine().seen(NEAR));
            });
            b.stand(arch, f32::from(mid), f32::from(y[0]), 0.0, 0, false);
        }
    };
    match way {
        Way::A => b.at(0.0, 0.0, f32::from(at), 0, within),
        Way::O | Way::Back => b.at(f32::from(at + PARTITION), 0.0, 0.0, 2, within),
    }
}

/// A flat's own door in the stair hall's wall at `at`: it stands back against the wall, for the passage behind it is no wider
/// than its leaf.
fn entry(b: &mut Builder, p: &Paint, way: Way, at: i16, (o, y): (i16, i16)) {
    let door = room_door(b, p, way == Way::Back, true);
    b.at(f32::from(at + PARTITION), 0.0, 0.0, 2, |b| b.stand(door, f32::from(o), f32::from(y), 0.0, 0, false));
}

/// A door between rooms, standing open into the room at high `o`, or at low `o`; or all the way round, along the wall.
fn room_door(b: &mut Builder, p: &Paint, low: bool, round: bool) -> u16 {
    let p = *p;
    b.thing(format!("room door {} {low} {round}", p.trim), |b| {
        let (s, h) = (DOOR.0 / 2, DOOR.1);
        b.put(Solid::new(0, [-s, s], [0, h], [-1, PARTITION + 1]).fine().seen(NEAR));
        for x in [-s - 3, s] {
            b.put(Solid::new(p.trim, [x, x + 3], [0, h + 2], [-1, PARTITION + 1]).fine().seen(NEAR));
        }
        b.put(Solid::new(p.trim, [-s - 4, s + 4], [h, h + 4], [-1, PARTITION + 1]).fine().seen(NEAR));
        let leaf = kind(WOOD, WHITE);
        let swung = |from: i16, to: i16| if low { [-to, -from] } else { [PARTITION + from, PARTITION + to] };
        if round {
            b.put(Solid::new(leaf, [-s * 3 - 1, -s - 3], [1, h - 1], swung(1, 3)).fine().seen(NEAR));
            b.put(Solid::new(p.gold, [-s * 3 + 2, -s * 3 + 4], [37, 39], swung(3, 5)).fine().seen(NEAREST));
            return;
        }
        b.put(Solid::new(leaf, [-s, -s + 2], [1, h - 1], swung(0, s * 2 - 2)).fine().seen(NEAR));
        for (from, to) in [(6, 34), (42, 74)] {
            b.put(Solid::new(p.trim, [-s + 2, -s + 3], [from, to], swung(5, s * 2 - 7)).fine().seen(NEAREST));
        }
        b.put(Solid::new(p.gold, [-s + 2, -s + 4], [37, 39], swung(s * 2 - 6, s * 2 - 4)).fine().seen(NEAREST));
    })
}

/// A flight from `y[0]` to `y[1]`, starting at `o`, on the left half of the hall: answers where it ends.
fn flight(b: &mut Builder, p: &Paint, a: i16, w: i16, o: i16, y: [i16; 2]) -> i16 {
    flight_with_run(b, p, a, w, o, y, RUN, false)
}

fn flight_with_run(b: &mut Builder, p: &Paint, a: i16, w: i16, o: i16, y: [i16; 2], run: i16, low_top: bool) -> i16 {
    let up = y[1] - y[0];
    let n = ((up + RISE - 1) / RISE).max(1);
    let first = up - RISE * (n - 1);
    let p = *p;
    let name = match (run == RUN, low_top) {
        (true, false) => format!("flight {w} {n} {first}"),
        (false, false) => format!("flight {w} {n} {first} r{run}"),
        (true, true) => format!("flight {w} {n} {first} low"),
        (false, true) => format!("flight {w} {n} {first} r{run} low"),
    };
    let part = b.part(name, |b| {
        // `a` of this part climbs: it is stood a quarter turned, its low `o` side at the far wall.
        let side = kind(WOOD, WHITE + 1);
        b.put(Solid::new(side, [0, run], [first - 18, first - 1], [-w, 0]).fine().seen(NEAR).row(n, run, RISE));
        b.put(Solid::new(p.floor, [-1, run], [first - 1, first], [-w, 0]).fine().seen(NEAR).row(n, run, RISE));
        // The runner, held by brass rods.
        b.put(Solid::new(p.cloth[1], [-1, run], [first - 1, first], [-w + 8, -8]).fine().seen(NEAREST).row(n, run, RISE));
        b.put(Solid::new(p.cloth[1], [-1, 0], [first - 8, first], [-w + 8, -8]).fine().seen(NEAREST).row(n, run, RISE));
        // The balustrade on the open side; for a low roof hatch (`low_top`), stop it cleanly inside the stairwell below the curb.
        let rail_n = if low_top { (n - 4).max(1) } else { n };
        b.put(Solid::new(p.trim, [2, 3], [first, first + 33], [-w, -w + 2]).fine().seen(NEAREST).row(rail_n, run, RISE));
        b.put(Solid::new(p.trim, [(run - 3).max(4), (run - 2).max(5)], [first, first + 35], [-w, -w + 2]).fine().seen(NEAREST).row(rail_n, run, RISE));
        b.put(Solid::new(p.door, [0, rail_n * run], [first + 32, first + 35], [-w - 1, -w + 2]).form(SLOPE_A, rail_n * RISE, 3).fine().seen(NEAR));
        b.put(Solid::new(p.door, [-3, 1], [0, first + 40], [-w - 1, -w + 3]).fine().seen(NEAR));
        if !low_top {
            b.put(Solid::new(p.door, [n * run - 1, n * run + 3], [n * RISE - 20, n * RISE + first + 34], [-w - 1, -w + 3]).fine().seen(NEAR));
        }
    });
    b.stand(part, f32::from(a), f32::from(y[0]), f32::from(o), 2, false);
    o + n * run
}

/// A level rail from `t[0]` to `t[1]` along `way` at `at`.
fn rail(b: &mut Builder, p: &Paint, way: Way, at: i16, t: [i16; 2], y: i16) {
    let long = t[1] - t[0];
    if long < 6 {
        return;
    }
    let p = *p;
    let part = b.thing(format!("rail {long}"), |b| {
        b.put(Solid::new(p.door, [0, long], [33, 36], [-1, 2]).fine().seen(NEAR));
        b.put(Solid::new(p.trim, [2, 3], [0, 33], [0, 1]).fine().seen(NEAREST).row((long / 5).max(1), 5, 0));
        for x in [0, long - 4] {
            b.put(Solid::new(p.door, [x, x + 4], [0, 38], [-1, 3]).fine().seen(NEAR));
        }
    });
    match way {
        Way::A => b.stand(part, f32::from(t[0]), f32::from(y), f32::from(at), 0, false),
        _ => b.stand(part, f32::from(at), f32::from(y), f32::from(t[0]), 2, false),
    }
}

/// How far the opening over a flight reaches forward from where it ends: as far as a head needs it.
fn opening(b: &mut Builder, plan: &Plan, ends: i16, up: i16, y: i16) -> i16 {
    let over = ((up - (up - SLAB - 78)) / RISE + 1).min(up / RISE + 2);
    // (And as far in front of the first step under it as somebody's shoulders are.)
    let from = ends - over * RUN - 10;
    b.put(Solid::new(0, [plan.stair[0], plan.stair[0] + 40], [y - SLAB, y], [from, ends]).fine().seen(NEAR));
    from
}

fn opening_with_run(b: &mut Builder, plan: &Plan, ends: i16, up: i16, y: i16, run: i16) -> i16 {
    let over = ((SLAB + 78) / RISE + 1).min(up / RISE + 2);
    let from = (ends - over * run - 10).max(WALL);
    b.put(Solid::new(0, [plan.stair[0], plan.stair[0] + 40], [y - SLAB, y], [from, ends]).fine().seen(NEAR));
    from
}

/// The stair hall, from the street to the roof.
fn stairs(b: &mut Builder, p: &Paint, plan: &Plan) -> i16 {
    let mezzanine = plan.low.map(|l| (FOOT + 130, l[1]));
    stairs_with_doors(b, p, plan, &[], mezzanine.as_slice(), true, false)
}

/// The stair hall, from the street to the roof, with optional ground-floor foyer doors into flanking rooms.
fn stairs_with_doors(
    b: &mut Builder,
    p: &Paint,
    plan: &Plan,
    left_doors: &[(i16, i16)],
    right_doors: &[(i16, i16)],
    edwardian_lobby: bool,
    low_roof_hatch: bool,
) -> i16 {
    if !edwardian_lobby && plan.floors.len() < 2 {
        return WALL;
    }
    let [s0, s1] = plan.stair;
    let (half, d) = (40, plan.d);
    let floors = &plan.floors;
    let first = plan.first();
    let foot = plan.low.map_or(plan.lobby, |l| l[0]).min(plan.hall).min(plan.lobby);
    // Its walls, on the street storey and on each floor.
    let landing = if edwardian_lobby {
        plan.low.map_or(plan.lobby + (first - plan.lobby) / 2 / RISE * RISE, |l| l[1])
    } else {
        let half_up = (first - plan.lobby) / 2;
        let max_up = (first - SLAB - 80 - plan.lobby).max(RISE);
        plan.lobby + (half_up.min(max_up) / RISE).max(1) * RISE
    };
    let (left, right) = (plan.stair[0] - PARTITION - WALL >= 100, plan.w - WALL - s1 - PARTITION >= 100);
    let behind = Depths::of(plan).rear;
    if left {
        partition(b, p, 0, Way::O, s0 - PARTITION, [WALL, d - WALL], [foot, first - SLAB], left_doors, None);
    }
    if s1 < plan.w - WALL {
        partition(b, p, 0, Way::Back, s1, [WALL, d - WALL], [foot, first - SLAB], right_doors, None);
    }
    // The street flight, with a landing half way over its whole width.
    let (mid, top, from) = if edwardian_lobby {
        let mid = flight(b, p, s0, half, FOOT, [plan.lobby, landing]);
        b.put(Solid::new(p.floor, [s0, s1], [landing - 6, landing], [mid, mid + half]).fine().seen(NEAR));
        rail(b, p, Way::A, mid, [s0 + half, s1], landing);
        rail(b, p, Way::A, mid + half, [s0 + half, s1], landing);
        let top = flight(b, p, s0, half, mid + half, [landing, first]);
        let from = opening(b, plan, top, first - landing, first);
        (mid, top, from)
    } else {
        let n1 = ((landing - plan.lobby + RISE - 1) / RISE).max(1);
        let n2 = ((first - landing + RISE - 1) / RISE).max(1);
        let avail_top = (d - WALL - 56).max(180);
        let (s_foot, s_run, land_d) = if FOOT + (n1 + n2) * RUN + half <= avail_top {
            (FOOT, RUN, half)
        } else {
            let f = 60i16;
            let ld = 32i16;
            let r = ((avail_top - f - ld) / (n1 + n2)).clamp(8, RUN);
            (f, r, ld)
        };
        let mid = flight_with_run(b, p, s0, half, s_foot, [plan.lobby, landing], s_run, false);
        b.put(Solid::new(p.floor, [s0, s1], [landing - 6, landing], [mid, mid + land_d]).fine().seen(NEAR));
        rail(b, p, Way::A, mid, [s0 + half, s1], landing);
        rail(b, p, Way::A, mid + land_d, [s0 + half, s1], landing);
        let top = flight_with_run(b, p, s0, half, mid + land_d, [landing, first], s_run, false);
        let from = opening_with_run(b, plan, top, first - landing, first, s_run);
        (mid, top, from)
    };
    let end = (top + 44).max(HALL_END).min(d - WALL - 12);
    rail(b, p, Way::O, s0 + half, [from, top - 2], first);
    rail(b, p, Way::A, from, [s0, s0 + half], first);
    let use_corner_flat = plan.corner && plan.d >= 640 && plan.stair[0] - PARTITION - WALL > 330;
    let shallow_left_l = 220.min(Depths::of(plan).bath - 30).max(WALL + 40);
    let mut prev_open_from = from;
    for (n, pair) in floors.windows(2).enumerate() {
        let [y, over] = [pair[0], pair[1]];
        let ceiling = over - SLAB;
        let (f_foot, f_run, up_end, up_from) = if edwardian_lobby {
            (FOOT, RUN, FOOT + ((over - y + RISE - 1) / RISE) * RUN, 0)
        } else {
            let max_end = (HALL_END - 42).min(d - WALL - 52).max(160);
            flight_params(over - y, max_end)
        };
        let close = if edwardian_lobby {
            (if n == 0 { end } else { HALL_END }).min(d - WALL - 12)
        } else {
            let base = if n == 0 { end } else { HALL_END };
            base.max(up_end + 42).min(d - WALL - 12)
        };
        let hits_front_win = |wall_a: i16| !edwardian_lobby && plan.front.windows.iter().any(|&wa| (wa - wall_a).abs() < 36);
        if left {
            // (Where the way up from the street comes out before the door, that is past its head.)
            let door = if !edwardian_lobby && !use_corner_flat && behind < ENTRY + 20 {
                // Shallow non-corner-flat: place the left-flat door on the solid front landing before both the
                // floor opening below and the next flight up, opening into the clear side of the front living room.
                (f_foot - 22).min(prev_open_from - 22).min(shallow_left_l - 22).max(WALL + 24)
            } else {
                let raw = if n == 0 && from < ENTRY + 20 && top > ENTRY - 20 { top + 22 } else { ENTRY };
                if edwardian_lobby { raw.min(d - WALL - 30) } else { raw.min(close - 22).min(d - WALL - 30).max(WALL + 24) }
            };
            let o0 = if hits_front_win(s0 - PARTITION / 2) { (door - DOOR.0 / 2 - 6).clamp(WALL, WALL + 64) } else { WALL };
            partition(b, p, 0, Way::O, s0 - PARTITION, [o0, d - WALL], [y, ceiling], &[], None);
            entry(b, p, Way::O, s0 - PARTITION, (door, y));
        }
        if right {
            let door = if edwardian_lobby { ENTRY.min(behind - 24).max(WALL + 24) } else { ENTRY.min(behind - 24).min(close - 22).max(WALL + 24) };
            let right_wall_end = if behind >= close { behind } else { d - WALL };
            let o0 = if hits_front_win(s1 + PARTITION / 2) { (door - DOOR.0 / 2 - 6).clamp(WALL, WALL + 64) } else { WALL };
            partition(b, p, 0, Way::Back, s1, [o0, right_wall_end], [y, ceiling], &[], None);
            entry(b, p, Way::Back, s1, (door, y));
        }
        partition(b, p, 0, Way::A, close, [s0, s1], [y, ceiling], &[], None);
        let (up, open_from) = if edwardian_lobby {
            let up = flight(b, p, s0, half, FOOT, [y, over]);
            let open_from = opening(b, plan, up, over - y, over);
            (up, open_from)
        } else {
            let is_low_top = low_roof_hatch && n + 2 == floors.len();
            let up = flight_with_run(b, p, s0, half, f_foot, [y, over], f_run, is_low_top);
            let open_from = opening_with_run(b, plan, up, over - y, over, f_run);
            let _ = (up_end, up_from);
            (up, open_from)
        };
        prev_open_from = open_from;
        if n + 2 < floors.len() {
            rail(b, p, Way::O, s0 + half, [open_from, up - 2], over);
        }
        let hall = Room { a: [s0, s1], o: [WALL, close], y, high: ceiling - y };
        hall.light(b, (s1 - 20, 56), kind(PLASTER, WHITE));
        let back_lamp = if edwardian_lobby { HALL_END - 30 } else { (HALL_END.min(close) - 30).max(80) };
        hall.light(b, (s1 - 20, back_lamp), kind(PLASTER, WHITE));
        let (palm, print) = (plant(b, 9, 44, 5 + n as i32), picture(b, 24, 18, n as u8));
        hall.set(b, Side::Front, s0 + 12, 12, palm);
        hall.set(b, Side::Right, if edwardian_lobby { 150 } else { 150.min(close - 20).max(60) }, 0, print);
    }
    // The lobby: tiles, letter boxes, a lamp.
    let lobby = Room { a: [s0, s1], o: [WALL, d - WALL], y: plan.lobby, high: first - SLAB - plan.lobby };
    let boxes = b.thing("letter boxes".into(), |b| {
        let brass = kind(STEEL, colour(3, 5));
        b.put(Solid::new(brass, [-20, 20], [40, 66], [0, 4]).fine().seen(NEAR));
        for y in [41, 54] {
            b.put(Solid::new(0, [-19, -12], [y, y + 11], [3, 4]).fine().seen(NEAREST).row(5, 8, 0));
            b.put(Solid::new(brass, [-18, -13], [y + 1, y + 10], [2, 4]).fine().seen(NEAREST).row(5, 8, 0));
        }
    });
    if edwardian_lobby || right_doors.is_empty() {
        lobby.set(b, Side::Right, 50, 0, boxes);
    } else if mid >= 134 {
        lobby.set(b, Side::Right, 124.min(mid - 20), 0, boxes);
    } else if left_doors.is_empty() {
        lobby.set(b, Side::Left, 50, 0, boxes);
    } else {
        lobby.set(b, Side::Right, 36, 0, boxes);
    }
    if edwardian_lobby {
        let hung = pendant(b, 60, 18, kind(PLASTER, WHITE));
        b.stand(hung, f32::from(plan.door()), f32::from(first - SLAB), 60.0, 0, false);
        b.lamp(f32::from(plan.door()), f32::from(first - SLAB - 72), 60.0, 1.0);
    } else {
        lobby.ground_light(b, (plan.door(), 52), kind(PLASTER, WHITE), 1.0);
    }
    end
}

/// Shared stair hall plus furnished upper-storey flats for multi-style whole buildings.
pub fn stairs_and_flats(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site, left_doors: &[(i16, i16)], right_doors: &[(i16, i16)]) {
    let low_hatch = site.extras.roof_access_kind() == RoofAccess::Hatch && site.floors <= 2;
    let end = stairs_with_doors(b, p, plan, left_doors, right_doors, false, low_hatch);
    // `corner_flat` lays out a 4-room street-side wing plus rear kitchen/bath/store (`k2 = 574 q`),
    // requiring `plan.d >= 640 q` (16.0 m). Shallower corner lots/wings route cleanly to `through_flat`.
    let use_corner_flat = plan.corner && plan.d >= 640 && plan.stair[0] - PARTITION - WALL > 330;
    for n in 0..plan.floors.len() - 1 {
        let (y, ceiling) = (plan.floors[n], plan.floors[n + 1] - SLAB);
        let taste = |k: u32| (site.choice(500 + n as u32 * 40 + k) * 256.0) as u8;
        if use_corner_flat {
            corner_flat(b, p, plan, n, [y, ceiling - y], &taste, false);
        }
        if plan.w - WALL - plan.stair[1] - PARTITION >= 100 {
            through_flat(b, p, plan, n, [y, ceiling - y], Some(end), &taste);
        }
        if !use_corner_flat && plan.stair[0] - PARTITION - WALL >= 100 {
            b.flip(f32::from(plan.w), |b| through_flat(b, p, &plan.mirrored(), n, [y, ceiling - y], None, &|k| taste(k + 60)));
        }
    }
}

/// Connects a sloped flanking ground zone to the central stair lobby at `door_o = 74` with full-headroom
/// steps in both uphill (`zone.floor > lobby_y`) and downhill (`zone.floor < lobby_y`) directions.
fn connect_zone_step(b: &mut Builder, plan: &Plan, zone: &GroundZone, lobby_y: i16) {
    let diff = lobby_y - zone.floor;
    let ceiling = plan.first() - SLAB;
    let on_right = zone.a[0] >= plan.stair[1];
    let wall_a = if on_right { plan.stair[1] } else { plan.stair[0] - PARTITION };
    let (lo_y, hi_y) = (lobby_y.min(zone.floor), lobby_y.max(zone.floor));
    let stone = kind(CONCRETE, grey(5));
    // Keep the doorway threshold solid at `lobby_y` and cut open headroom strictly above `lobby_y`.
    if diff.abs() > 4 {
        b.put(Solid::new(stone, [wall_a - 2, wall_a + PARTITION + 1], [lo_y - 4, lobby_y], [56, 92]).fine().seen(NEAR));
        b.cut([wall_a - 2, wall_a + PARTITION + 2], [lobby_y, (hi_y + DOOR.1).min(ceiling)], [56, 92]);
    }
    if diff.abs() <= 12 {
        return;
    }
    let steps = ((diff.abs() + RISE - 1) / RISE).min(((zone.a[1] - zone.a[0] - 24) / RUN).max(1));
    if diff > 0 {
        // Lobby is higher than zone: step down from doorway threshold (`lobby_y`) into the zone.
        for i in 0..steps {
            let step_y = lobby_y - (i + 1) * RISE;
            let x = if on_right { zone.a[0] + i * RUN } else { zone.a[1] - (i + 1) * RUN };
            if step_y > zone.floor {
                b.put(Solid::new(stone, [x, x + RUN], [zone.floor, step_y], [56, 92]).fine().seen(NEAR));
            }
        }
    } else {
        // Zone is higher than lobby: cut a recessed stair pocket into the uphill zone floor and climb up into the zone.
        let pocket = if on_right { [zone.a[0], zone.a[0] + steps * RUN] } else { [zone.a[1] - steps * RUN, zone.a[1]] };
        b.cut(pocket, [lobby_y, zone.floor + 2], [56, 92]);
        for i in 0..steps {
            let step_y = (lobby_y + (i + 1) * RISE).min(zone.floor);
            let x = if on_right { zone.a[0] + i * RUN } else { zone.a[1] - (i + 1) * RUN };
            b.put(Solid::new(stone, [x, x + RUN], [lobby_y, step_y], [56, 92]).fine().seen(NEAR));
        }
    }
}

/// Shared walkable & `LIGHT_BUILT` crashable ground-floor interior dispatcher for all five [`HouseTrade`] variants.
pub fn ground_for_trade(b: &mut Builder, p: &Paint, plan: &Plan, gp: &GroundPlan, site: &Site, choices: &HouseChoices) {
    match gp.trade {
        HouseTrade::Grocery => grocery_ground(b, p, plan, gp, site, choices),
        HouseTrade::Cafe => cafe_ground(b, p, plan, gp, site, choices),
        HouseTrade::Garages => garage_ground(b, p, plan, gp, site),
        HouseTrade::Lobby => lobby_ground(b, p, plan, gp, site),
        HouseTrade::Stoop => stoop_ground(b, p, plan, gp, site),
    }
}

/// Walkable & crashable retail/grocery ground floor (`HouseTrade::Grocery`): produce behind display glass,
/// checkout counter, stocked wall shelves, central aisle gondolas, cold case, and rear stockroom (all `LIGHT_BUILT`).
fn grocery_ground(b: &mut Builder, p: &Paint, plan: &Plan, gp: &GroundPlan, site: &Site, choices: &HouseChoices) {
    let ceiling = plan.first() - SLAB;
    let frame = kind(STEEL, colour(3, 0));
    let enamel = kind(PLASTER, WHITE);
    let left_spec = side_shop_door_spec(plan, gp, site, choices, LEFT);
    let right_spec = side_shop_door_spec(plan, gp, site, choices, RIGHT);
    for (idx, z) in gp.zones.iter().enumerate() {
        if !gp.single_storey && zone_street_buried(site, plan, z) {
            connect_zone_step(b, plan, z, gp.lobby);
        }
        let a = z.a;
        let floor_y = z.floor;
        let wide = a[1] - a[0];
        if wide < 80 {
            continue;
        }
        let left_is_street = plan.corner && a[0] <= WALL + 4;
        let right_is_street = plan.right_street && a[1] >= plan.w - WALL - 4;
        let left_side_door = left_is_street && left_spec.is_some();
        let right_side_door = right_is_street && right_spec.is_some();
        let has_side_door = left_side_door || right_side_door;
        let narrow_side = if left_side_door { left_spec } else if right_side_door { right_spec } else { None };

        let eff_ceiling = if gp.single_storey && ceiling - floor_y > 140 {
            let drop_y = (floor_y + 124).min(ceiling - 8);
            b.put(Solid::new(p.room[0], a, [drop_y, drop_y + 6], [WALL, plan.d - WALL]).seen(NEAR));
            drop_y
        } else {
            ceiling
        };
        let back = (plan.d - 200).clamp(220.min(plan.d - 80), 460.min(plan.d - 80));
        // Never bisect a narrow side-street shopfront (`SideGround::Shop`, `d <= 11 m`) with a rear stockroom cross-wall.
        let has_stock = !has_side_door && plan.d - WALL - (back + PARTITION) >= 100 && back >= 170;
        let shop_end = if has_stock { back } else { plan.d - WALL };
        if has_stock {
            // Extend partition below sloped ground floor slab so downhill angles never glimpse open sky underneath.
            partition(b, p, 0, Way::A, back, a, [floor_y - 40, eff_ceiling], &[((a[0] + a[1]) / 2, floor_y)], None);
        } else {
            // Solid interior rear backdrop wall inside shallow shops so rear street/alley windows never show raw sky.
            b.put(Solid::new(p.room[0], a, [floor_y - 40, eff_ceiling], [plan.d - WALL - 4, plan.d - WALL]).seen(NEAR));
        }
        let shop = Room { a, o: [WALL, shop_end], y: floor_y, high: eff_ceiling - floor_y };
        let shelves_h = (shop.high - 24).clamp(48, 84);

        // Front-window produce display stands clear of the open entrance door (crashable `LIGHT_BUILT` right behind glass!).
        for prod_span in [[a[0] + 12, z.door_mid - 34], [z.door_mid + 34, a[1] - 12]] {
            let prod_w = prod_span[1] - prod_span[0];
            if prod_w >= 48 && shop.deep() >= 120 {
                let pw = (prod_w - 8).clamp(40, 128);
                let stand = produce(b, pw, 18, if shop.deep() >= 180 { 2 } else { 1 }, 5 + idx as i32 * 7 + (prod_span[0] & 3) as i32);
                b.stand(stand, f32::from((prod_span[0] + prod_span[1]) / 2), f32::from(floor_y), 44.0, 4, false);
            }
        }
        // Solid stocked corner display shelves strictly behind the solid corner pier (`[WALL + 4, corner_pier - 4]`)
        // on deep corner shops without a narrow side-street shopfront entrance.
        let corner_pier = narrow_side.map_or((plan.d / 4).clamp(64, 96), |(cp, _, _, _, _, _)| cp);
        let corner_shelf_len = (corner_pier - WALL - 12).clamp(36, 76);
        if shop.deep() >= corner_pier + 24 {
            if left_is_street && !left_side_door {
                let corner_shelf = shelves(b, corner_shelf_len, shelves_h, frame, 29 + idx as i32 * 3);
                shop.set(b, Side::Left, WALL + 4 + corner_shelf_len / 2, 0, corner_shelf);
            }
            if right_is_street && !right_side_door {
                let corner_shelf = shelves(b, corner_shelf_len, shelves_h, frame, 31 + idx as i32 * 3);
                shop.set(b, Side::Right, WALL + 4 + corner_shelf_len / 2, 0, corner_shelf);
            }
        }

        // Wall shelves & checkout counter along interior (non-street) walls — never flush against side-street glass
        // or blocking an open side-street shop doorway!
        let on_right_door = z.door_mid > shop.mid().0;
        let wall_side = if left_is_street && !right_is_street {
            Side::Right
        } else if (right_is_street && !left_is_street) || on_right_door {
            Side::Left
        } else {
            Side::Right
        };
        let opp_side = match wall_side {
            Side::Left => Side::Right,
            _ => Side::Left,
        };
        let opp_blocks_side_door = (matches!(opp_side, Side::Left) && left_side_door) || (matches!(opp_side, Side::Right) && right_side_door);
        if shop.deep() >= 160 {
            if !(matches!(wall_side, Side::Left) && left_is_street) && !(matches!(wall_side, Side::Right) && right_is_street) {
                let wall_shelf = shelves(b, (shop.deep() - 100).clamp(56, 136), shelves_h, frame, 7 + idx as i32 * 3);
                shop.set(b, wall_side, shop.mid().1 + 16, 0, wall_shelf);
            }
            if wide >= 140 && !opp_blocks_side_door {
                let counter_inset = if (matches!(opp_side, Side::Left) && left_is_street) || (matches!(opp_side, Side::Right) && right_is_street) { 36 } else { 4 };
                let shop_counter = counter(b, 84.min(wide - 64).max(48), p.shop, p.shop_light);
                shop.set(b, opp_side, shop.mid().1 + 12, counter_inset, shop_counter);
            }
        }
        // Central stocked aisle gondolas, keeping a wide unobstructed entry vestibule (`>= 96 q = 2.4 m`) inboard
        // of any open side-street shop door, plus inboard display screens on non-door corner glazing.
        let clear_of_side_door_a = |gx: i16| (!left_side_door || gx >= a[0] + 96) && (!right_side_door || gx <= a[1] - 96);
        let screen_left = left_is_street && !left_side_door;
        let screen_right = right_is_street && !right_side_door;
        let is_screen_corner = screen_left || screen_right;
        if wide >= 170 && shop.deep() >= 180 {
            let g_len = (shop.deep() - 120).clamp(64, 132);
            if clear_of_side_door_a(shop.mid().0) {
                let island = gondola(b, g_len, frame, 11 + idx as i32 * 5);
                b.stand(island, f32::from(shop.mid().0), f32::from(floor_y), f32::from(shop.mid().1 + 12), 2, false);
            }
            if wide >= 300 {
                let off_a = if on_right_door { a[0] + wide / 4 } else { a[1] - wide / 4 };
                if clear_of_side_door_a(off_a) {
                    let island2 = gondola(b, g_len, frame, 17 + idx as i32 * 5);
                    b.stand(island2, f32::from(off_a), f32::from(floor_y), f32::from(shop.mid().1 + 12), 2, false);
                }
            }
            if is_screen_corner {
                // Full-height double-sided stocked display gondola + upper back panel inboard of non-door side glazing
                // so diagonal corner views from EITHER street see warm stocked shop shelves instead of empty sky!
                let screen_len = (shop.deep() - corner_pier - 20).clamp(64, 152);
                let screen_o = (corner_pier + screen_len / 2 - 4).min(shop.o[1] - screen_len / 2 - 16);
                let screen_a = if screen_left { a[0] + 50 } else { a[1] - 50 };
                if screen_o > corner_pier && screen_a > a[0] + 32 && screen_a < a[1] - 32 {
                    let screen = gondola(b, screen_len, frame, 37 + idx as i32 * 5);
                    b.stand(screen, f32::from(screen_a), f32::from(floor_y), f32::from(screen_o), 2, false);
                    let panel_top = (floor_y + 88).min(ceiling - 4);
                    b.put(Solid::new(p.room[0], [screen_a - 2, screen_a + 2], [floor_y + 44, panel_top], [screen_o - screen_len / 2, screen_o + screen_len / 2]).fine().seen(NEAR));
                }
            }
        } else if is_screen_corner && wide >= 100 && shop.deep() >= 120 {
            // Compact corner shop: tall stocked display screen inboard of non-door side corner glass with walkable aisles.
            let cab_len = (shop.deep() - 68).clamp(52, 112);
            let cab_h = (shop.high - 12).clamp(68, 92);
            let cab = shelves(b, cab_len, cab_h, frame, 41 + idx as i32 * 5);
            let cab_a = if screen_left { (a[0] + 48).min(shop.mid().0) } else { (a[1] - 48).max(shop.mid().0) };
            b.stand(cab, f32::from(cab_a), f32::from(floor_y), f32::from(shop.mid().1), if screen_left { 6 } else { 2 }, false);
        }
        // Inboard warm backdrop screen well past the walkable 2.6 m side-door vestibule on wide narrow-depth shops
        // so looking through the side glass hits stocked retail shelves instead of a bare 50 m tunnel to the sky.
        if has_side_door && wide >= 240 && shop.deep() >= 140 {
            for (is_left, active) in [(true, left_side_door), (false, right_side_door)] {
                if !active {
                    continue;
                }
                let scr_a = if is_left { a[0] + 124 } else { a[1] - 124 };
                let scr_o0 = WALL + 6;
                let scr_o1 = (shop_end - 48).max(scr_o0 + 64);
                let scr_top = eff_ceiling.min(floor_y + 132);
                if scr_o1 - scr_o0 >= 64 && scr_a > a[0] + 104 && scr_a < a[1] - 104 {
                    b.put(Solid::new(p.room[0], [scr_a - 3, scr_a + 3], [floor_y, scr_top], [scr_o0, scr_o1]).fine().seen(NEAR));
                    let rack_w = (scr_o1 - scr_o0 - 16).clamp(48, 128);
                    let rack = shelves(b, rack_w, shelves_h, frame, 59 + idx as i32 * 3);
                    let face = if is_left { 6 } else { 2 };
                    b.stand(rack, f32::from(scr_a + if is_left { -5 } else { 5 }), f32::from(floor_y), f32::from((scr_o0 + scr_o1) / 2), face, false);
                    shop.ground_light(b, (if is_left { a[0] + 64 } else { a[1] - 64 }, (scr_o0 + scr_o1) / 2), enamel, 0.65);
                }
            }
        }
        // Open cold case + back shelves along the rear wall clear of the stockroom doorway.
        if wide >= 140 && shop.deep() >= 160 {
            let cold = cold_case(b, 2, 3 + idx as i32);
            let cold_a = if on_right_door { a[0] + 42 } else { a[1] - 42 };
            shop.set(b, Side::Back, cold_a, 0, cold);
            let back_shelf = shelves(b, (wide / 3).clamp(48, 96), shelves_h, frame, 13 + idx as i32);
            let back_a = if on_right_door { a[1] - 48 } else { a[0] + 48 };
            if (back_a - shop.mid().0).abs() >= 36 {
                shop.set(b, Side::Back, back_a, 0, back_shelf);
            }
        }

        let rows = if shop.deep() >= 300 { 2 } else { 1 };
        for j in 0..rows {
            let o = shop.o[0] + shop.deep() * (2 * j + 1) / (2 * rows);
            shop.ground_light(b, (shop.mid().0, o), enamel, 0.55);
        }
        if has_stock {
            let stock = Room { a, o: [back + PARTITION, plan.d - WALL], y: floor_y, high: eff_ceiling - floor_y };
            let boxes = cartons(b, idx as i16 % 3);
            stock.set(b, Side::Back, stock.mid().0, 4, boxes);
            if stock.wide() >= 130 && stock.deep() >= 76 {
                let rack = shelves(b, (stock.deep() - 28).clamp(48, 84), shelves_h, frame, 15 + idx as i32);
                stock.set(b, Side::Right, stock.mid().1, 0, rack);
            }
            stock.ground_light(b, stock.mid(), enamel, 0.7);
        }
    }
}

/// Walkable & crashable café/restaurant ground floor (`HouseTrade::Cafe`): espresso bar counter,
/// front-window dining tables & stools (`LIGHT_BUILT` right behind breakable glass!), pendant lights, and prep area.
fn cafe_ground(b: &mut Builder, p: &Paint, plan: &Plan, gp: &GroundPlan, site: &Site, choices: &HouseChoices) {
    let ceiling = plan.first() - SLAB;
    let frame = kind(STEEL, colour(3, 0));
    let shade = kind(PLASTER, colour(3, 0));
    let seat_cloth = cloths((site.seed & 255) as u8)[0];
    let left_spec = side_shop_door_spec(plan, gp, site, choices, LEFT);
    let right_spec = side_shop_door_spec(plan, gp, site, choices, RIGHT);
    for (idx, z) in gp.zones.iter().enumerate() {
        if !gp.single_storey && zone_street_buried(site, plan, z) {
            connect_zone_step(b, plan, z, gp.lobby);
        }
        let a = z.a;
        let floor_y = z.floor;
        let wide = a[1] - a[0];
        if wide < 80 {
            continue;
        }
        let left_is_street = plan.corner && a[0] <= WALL + 4;
        let right_is_street = plan.right_street && a[1] >= plan.w - WALL - 4;
        let left_side_door = left_is_street && left_spec.is_some();
        let right_side_door = right_is_street && right_spec.is_some();
        let has_side_door = left_side_door || right_side_door;
        let narrow_side = if left_side_door { left_spec } else if right_side_door { right_spec } else { None };

        let eff_ceiling = if gp.single_storey && ceiling - floor_y > 140 {
            let drop_y = (floor_y + 124).min(ceiling - 8);
            b.put(Solid::new(p.room[1], a, [drop_y, drop_y + 6], [WALL, plan.d - WALL]).seen(NEAR));
            drop_y
        } else {
            ceiling
        };
        let back = (plan.d - 180).clamp(210.min(plan.d - 80), 420.min(plan.d - 80));
        // Never bisect a narrow side-street café storefront (`SideGround::Shop`, `d <= 11 m`) with a rear prep wall.
        let has_prep = !has_side_door && plan.d - WALL - (back + PARTITION) >= 100 && back >= 170;
        let cafe_end = if has_prep { back } else { plan.d - WALL };
        if has_prep {
            // Offset back prep door to the street-door side so straight-in views through the front café window hit warm plaster + art.
            let prep_door_a = if z.door_mid > (a[0] + a[1]) / 2 { (a[1] - 36).max(a[0] + 36) } else { (a[0] + 36).min(a[1] - 36) };
            partition(b, p, 1, Way::A, back, a, [floor_y - 40, eff_ceiling], &[(prep_door_a, floor_y)], None);
        } else {
            b.put(Solid::new(p.room[1], a, [floor_y - 40, eff_ceiling], [plan.d - WALL - 4, plan.d - WALL]).seen(NEAR));
        }
        let cafe = Room { a, o: [WALL, cafe_end], y: floor_y, high: eff_ceiling - floor_y };
        let shelves_h = (cafe.high - 24).clamp(48, 76);

        // Corner-pier shelves & non-street espresso bar placement so corner cafés never leak empty blue sky
        // diagonally through perpendicular street glazing or obstruct a side-street entrance!
        let corner_pier = narrow_side.map_or((plan.d / 4).clamp(64, 96), |(cp, _, _, _, _, _)| cp);
        let corner_shelf_len = (corner_pier - WALL - 12).clamp(36, 76);
        if cafe.deep() >= corner_pier + 24 {
            if left_is_street && !left_side_door {
                let corner_shelf = shelves(b, corner_shelf_len, shelves_h, frame, 43 + idx as i32 * 3);
                cafe.set(b, Side::Left, WALL + 4 + corner_shelf_len / 2, 0, corner_shelf);
            }
            if right_is_street && !right_side_door {
                let corner_shelf = shelves(b, corner_shelf_len, shelves_h, frame, 47 + idx as i32 * 3);
                cafe.set(b, Side::Right, WALL + 4 + corner_shelf_len / 2, 0, corner_shelf);
            }
        }

        // Espresso bar counter strictly on an interior (non-street) wall or rear backdrop, away from street doorways.
        let door_right = z.door_mid > cafe.mid().0;
        let bar_side = if left_is_street && !right_is_street {
            Side::Right
        } else if (right_is_street && !left_is_street) || door_right {
            Side::Left
        } else {
            Side::Right
        };
        let bar_blocks_side_door = (matches!(bar_side, Side::Left) && left_side_door) || (matches!(bar_side, Side::Right) && right_side_door);
        if cafe.deep() >= 150 {
            if bar_blocks_side_door {
                if wide >= 180 {
                    let bar_w = (wide - 140).clamp(64, 128);
                    let bar = espresso_bar(b, bar_w, p.door, p.shop_light);
                    cafe.set(b, Side::Back, cafe.mid().0, 6, bar);
                }
            } else {
                let bar_on_street = (matches!(bar_side, Side::Left) && left_is_street) || (matches!(bar_side, Side::Right) && right_is_street);
                let bar_inset = if bar_on_street { 42 } else { 6 };
                let bar_w = (cafe.deep() - 96).clamp(64, 128);
                let bar = espresso_bar(b, bar_w, p.door, p.shop_light);
                cafe.set(b, bar_side, cafe.mid().1 + 18, bar_inset, bar);
            }
        }
        // Inside corner cafés WITHOUT a side doorway, place a warm wood + plaster menu/pastry partition screen
        // inboard of the side-street glazing so diagonal sightlines hit cozy café cabinetry instead of empty sky.
        let scr_left = left_is_street && !left_side_door;
        let scr_right = right_is_street && !right_side_door;
        if (scr_left || scr_right) && wide >= 110 && cafe.deep() >= 130 {
            let scr_a = if scr_left { a[0] + 50 } else { a[1] - 50 };
            let scr_o0 = (corner_pier - 12).max(WALL + 44);
            let scr_o1 = (cafe_end - 36).max(scr_o0 + 56).min(cafe_end - 16);
            let scr_len = scr_o1 - scr_o0;
            let scr_top = (floor_y + 92).min(ceiling - 6);
            if scr_len >= 52 && scr_a > a[0] + 34 && scr_a < a[1] - 34 {
                b.put(Solid::new(p.door, [scr_a - 3, scr_a + 3], [floor_y, floor_y + 42], [scr_o0, scr_o1]).fine().seen(NEAR));
                b.put(Solid::new(p.room[1], [scr_a - 2, scr_a + 2], [floor_y + 42, scr_top], [scr_o0, scr_o1]).fine().seen(NEAR));
                b.put(Solid::new(p.door, [scr_a - 4, scr_a + 4], [scr_top, scr_top + 3], [scr_o0 - 1, scr_o1 + 1]).fine().seen(NEAR));
                let rack_w = (scr_len - 12).clamp(40, 112);
                let rack_h = (scr_top - floor_y - 8).clamp(52, 76);
                let rack = shelves(b, rack_w, rack_h, p.door, 53 + idx as i32 * 5);
                let face_out = if scr_left { 6 } else { 2 };
                b.stand(rack, f32::from(scr_a + if scr_left { -4 } else { 4 }), f32::from(floor_y), f32::from((scr_o0 + scr_o1) / 2), face_out, false);
            }
        }
        // Inboard warm café backdrop partition well past the walkable 2.6 m side-door vestibule (e.g. bcdd2697)
        // so looking through the side-street glazing sees cozy cabinetry & timber instead of an empty sky tunnel.
        if has_side_door && wide >= 240 && cafe.deep() >= 140 {
            for (is_left, active) in [(true, left_side_door), (false, right_side_door)] {
                if !active {
                    continue;
                }
                let scr_a = if is_left { a[0] + 124 } else { a[1] - 124 };
                let scr_o0 = WALL + 6;
                let scr_o1 = (cafe_end - 48).max(scr_o0 + 64);
                let scr_top = eff_ceiling.min(floor_y + 132);
                if scr_o1 - scr_o0 >= 64 && scr_a > a[0] + 104 && scr_a < a[1] - 104 {
                    b.put(Solid::new(p.door, [scr_a - 3, scr_a + 3], [floor_y, floor_y + 44], [scr_o0, scr_o1]).fine().seen(NEAR));
                    b.put(Solid::new(p.room[1], [scr_a - 3, scr_a + 3], [floor_y + 44, scr_top], [scr_o0, scr_o1]).fine().seen(NEAR));
                    let rack_w = (scr_o1 - scr_o0 - 16).clamp(48, 128);
                    let rack_h = (scr_top - floor_y - 16).clamp(52, 80);
                    let rack = shelves(b, rack_w, rack_h, p.door, 61 + idx as i32 * 5);
                    let face_out = if is_left { 6 } else { 2 };
                    b.stand(rack, f32::from(scr_a + if is_left { -5 } else { 5 }), f32::from(floor_y), f32::from((scr_o0 + scr_o1) / 2), face_out, false);
                    cafe.ground_light(b, (if is_left { a[0] + 64 } else { a[1] - 64 }, (scr_o0 + scr_o1) / 2), shade, 0.85);
                }
            }
        }

        // Front-window dining table sets (`LIGHT_BUILT`!) placed right behind the breakable glazing,
        // clear of BOTH the front entrance path (`z.door_mid`) and any open side-street doorway!
        let clear_of_side_door = |tx: i16, to: i16| -> bool {
            let Some((_, _, dm, dw, _, _)) = narrow_side else {
                return true;
            };
            if (to - dm).abs() >= dw / 2 + 44 {
                return true;
            }
            (!left_side_door || tx >= a[0] + 92) && (!right_side_door || tx <= a[1] - 92)
        };
        let table_set = cafe_table_set(b, seat_cloth);
        let seat_lo = if door_right { a[0] + 44 } else { z.door_mid + 44 };
        let seat_hi = if door_right { z.door_mid - 44 } else { a[1] - 44 };
        if seat_hi - seat_lo >= 36 && cafe.deep() >= 130 {
            let tx = (seat_lo + seat_hi) / 2;
            if clear_of_side_door(tx, 66) {
                b.stand(table_set, f32::from(tx), f32::from(floor_y), 66.0, 0, false);
            }
            if cafe.deep() >= 250 && clear_of_side_door(tx, 166) {
                b.stand(table_set, f32::from(tx), f32::from(floor_y), 166.0, 0, false);
            }
        } else if wide >= 132 && cafe.deep() >= 180 {
            // Compact café zone: place a front-window bistro table opposite the espresso bar.
            let tx = if door_right { a[1] - 38 } else { a[0] + 38 };
            if clear_of_side_door(tx, 116) {
                b.stand(table_set, f32::from(tx), f32::from(floor_y), 116.0, 0, false);
            }
        }
        // Extra central café seating row on wide cafés (`wide >= 260`).
        if wide >= 260 && cafe.deep() >= 220 {
            let mid_x = cafe.mid().0 + if door_right { 24 } else { -24 };
            let mid_o = cafe.mid().1 + 24;
            if clear_of_side_door(mid_x, mid_o) {
                b.stand(table_set, f32::from(mid_x), f32::from(floor_y), f32::from(mid_o), 0, false);
            }
        }
        // Potted café plant & framed print strictly on a solid interior wall (never on a street glazing/door wall!).
        let palm = plant(b, 9, 44, 19 + idx as i32);
        let plant_a = if door_right { a[0] + 18 } else { a[1] - 18 };
        b.stand(palm, f32::from(plant_a), f32::from(floor_y), 24.0, 0, false);
        let art = picture(b, 32, 22, idx as u8 + 1);
        let pref_right = door_right;
        if pref_right && !right_is_street {
            cafe.set(b, Side::Right, cafe.mid().1 + 12, 0, art);
        } else if !pref_right && !left_is_street {
            cafe.set(b, Side::Left, cafe.mid().1 + 12, 0, art);
        } else if !right_is_street {
            cafe.set(b, Side::Right, cafe.mid().1 + 12, 0, art);
        } else if !left_is_street {
            cafe.set(b, Side::Left, cafe.mid().1 + 12, 0, art);
        } else if !has_prep {
            cafe.set(b, Side::Back, cafe.mid().0, 4, art);
        }

        let rows = if cafe.deep() >= 280 { 2 } else { 1 };
        for j in 0..rows {
            let o = cafe.o[0] + cafe.deep() * (2 * j + 1) / (2 * rows);
            cafe.ground_light(b, (cafe.mid().0, o), shade, 0.85);
        }
        if has_prep {
            let prep = Room { a, o: [back + PARTITION, plan.d - WALL], y: floor_y, high: eff_ceiling - floor_y };
            let shelves_h = (prep.high - 24).clamp(48, 76);
            if prep.deep() >= 76 {
                let rack = shelves(b, (prep.deep() - 28).clamp(48, 84), shelves_h, frame, 23 + idx as i32);
                prep.set(b, Side::Right, prep.mid().1, 0, rack);
            }
            let boxes = cartons(b, (idx as i16 + 1) % 3);
            prep.set(b, Side::Back, prep.mid().0, 4, boxes);
            prep.ground_light(b, prep.mid(), kind(PLASTER, WHITE), 0.7);
        }
    }
}

/// Walkable & `LIGHT_BUILT` garage bays + storage rooms with sloped-floor steps in both directions (`HouseTrade::Garages`).
fn garage_ground(b: &mut Builder, p: &Paint, plan: &Plan, gp: &GroundPlan, site: &Site) {
    let ceiling = plan.first() - SLAB;
    let rack_frame = kind(STEEL, grey(9));
    let breaker = b.part("breaker panel".into(), |b| {
        b.put(Solid::new(kind(STEEL, grey(7)), [-10, 10], [44, 72], [0, 4]).fine().seen(NEAR));
        b.put(Solid::new(kind(STEEL, grey(10)), [-8, 8], [46, 70], [4, 5]).fine().seen(NEAREST));
    });
    for (n, z) in gp.zones.iter().enumerate() {
        let own = n as u32 + site.seed % 7;
        if !gp.single_storey {
            connect_zone_step(b, plan, z, gp.lobby);
        }
        let back = 330.min(plan.d - 160);
        let on_right = z.a[0] >= plan.stair[1];
        let outer_side = if on_right { Side::Right } else { Side::Left };
        if plan.d - WALL - (back + PARTITION) >= 100 && back >= 180 {
            // Offset rear storage doorway to the inner/stair side (clear of outer wall & main vehicle bay wheel curb).
            let rear_door_a = if on_right { (z.a[0] + 54).min(z.a[1] - 54) } else { (z.a[1] - 54).max(z.a[0] + 54) };
            partition(b, p, 0, Way::A, back, z.a, [z.floor - 32, ceiling], &[(rear_door_a, z.floor)], None);
            let r = Room { a: z.a, o: [WALL, back], y: z.floor, high: ceiling - z.floor };
            let store = Room { o: [back + PARTITION, plan.d - WALL], ..r };
            let (bench, tyres_p, boxes) = (workbench(b, (store.deep() - 24).clamp(48, 92)), tyres(b), cartons(b, own as i16 % 3));
            let tyre_a = if on_right { r.a[1] - 28 } else { r.a[0] + 28 };
            r.set(b, Side::Back, tyre_a, 2, tyres_p);
            if r.wide() >= 180 {
                let box_a = if on_right { r.a[1] - 72 } else { r.a[0] + 72 };
                if (box_a - rear_door_a).abs() >= 44 {
                    r.set(b, Side::Back, box_a, 2, boxes);
                }
            }
            // Lived-in garage storage racks, utility workbench, breaker panel, and wheel curb clear of the rear doorway.
            if r.wide() >= 110 && r.deep() >= 160 {
                let rack_h = (r.high - 28).clamp(48, 76);
                let rack = shelves(b, (r.deep() - 100).clamp(52, 96), rack_h, rack_frame, 61 + own as i32);
                r.set(b, outer_side, r.mid().1 + 12, 0, rack);
                let inner_side = if on_right { Side::Left } else { Side::Right };
                r.set(b, inner_side, r.mid().1 - 20, 0, breaker);
                if r.wide() >= 160 {
                    let main_bench = workbench(b, (r.deep() - 120).clamp(52, 84));
                    r.set(b, inner_side, r.mid().1 + 28, 0, main_bench);
                }
                // Low concrete parking wheel stop strictly on the parking-bay side, never blocking `rear_door_a`.
                let curb_a0 = if on_right { (rear_door_a + 32).min(r.a[1] - 56) } else { r.a[0] + 18 };
                let curb_a1 = if on_right { r.a[1] - 18 } else { (rear_door_a - 32).max(r.a[0] + 56) };
                if curb_a1 - curb_a0 >= 36 {
                    b.put(Solid::new(kind(CONCRETE, grey(5)), [curb_a0, curb_a1], [z.floor, z.floor + 5], [back - 36, back - 28]).fine().seen(NEAR));
                }
            }
            store.set(b, Side::Left, store.o[0] + (store.deep() / 2), 0, bench);
            store.set(b, Side::Back, store.mid().0, 2, boxes);
            for room in [r, store] {
                room.ground_light(b, room.mid(), kind(PLASTER, WHITE), 0.7);
            }
        } else {
            let r = Room { a: z.a, o: [WALL, plan.d - WALL], y: z.floor, high: ceiling - z.floor };
            let boxes = cartons(b, own as i16 % 3);
            let tyres_p = tyres(b);
            r.set(b, Side::Back, r.mid().0, 2, boxes);
            if r.wide() >= 110 && r.deep() >= 140 {
                let rack_h = (r.high - 28).clamp(48, 76);
                let rack = shelves(b, (r.deep() - 72).clamp(48, 84), rack_h, rack_frame, 67 + own as i32);
                r.set(b, outer_side, r.mid().1, 0, rack);
            }
            if r.wide() >= 130 {
                r.set(b, Side::Right, r.mid().1 - 24, 2, tyres_p);
            }
            r.ground_light(b, r.mid(), kind(PLASTER, WHITE), 0.7);
        }
    }
}

/// Formal walkable apartment/office ground lobby (`HouseTrade::Lobby`): reception desk, brass mailboxes,
/// enclosed elevator shaft core with brushed-bronze doors, and furnished waiting lounge / management rooms.
fn lobby_ground(b: &mut Builder, p: &Paint, plan: &Plan, gp: &GroundPlan, site: &Site) {
    let ceiling = plan.first() - SLAB;
    let taste = |k: u32| (site.choice(800 + k) * 256.0) as u8;
    let mut placed_elevator = false;

    for (idx, z) in gp.zones.iter().enumerate() {
        let a = z.a;
        let y = z.floor;
        let wide = a[1] - a[0];
        let high = ceiling - y;
        if wide < 100 || high < 84 {
            continue;
        }
        if !gp.single_storey {
            connect_zone_step(b, plan, z, gp.lobby);
        }
        let is_left = a[1] <= plan.stair[0];
        let outer_side = if is_left || gp.single_storey { Side::Left } else { Side::Right };
        let seed_off = idx as u32 * 20;
        let mid_o = (plan.d / 2).clamp(220.min(plan.d - 120), 340.min(plan.d - 120));
        let has_rear = plan.d - WALL - (mid_o + PARTITION) >= 140;
        let front_end = if has_rear { mid_o } else { plan.d - WALL };
        if has_rear {
            let door_a = if is_left { a[1] - 34 } else { a[0] + 34 };
            partition(b, p, 0, Way::A, mid_o, a, [y, ceiling], &[(door_a, y)], None);
        }
        let front = Room { a, o: [WALL, front_end], y, high };
        // Formal lobby reception desk + waiting lounge + elevator core on first qualifying wing.
        if idx == 0 {
            let rec_w = (wide - 60).clamp(60, 88);
            let rec = reception_desk(b, rec_w, p.base, p.trim);
            let rec_side = if is_left { Side::Left } else { Side::Right };
            if front.deep() >= 160 {
                front.set(b, rec_side, front.mid().1 + 16, 4, rec);
            }
            // Enclosed elevator shaft core + brushed-bronze `elevator_doors` on multi-storey lobbies when space permits.
            if !gp.single_storey && !placed_elevator && wide >= 140 && front.deep() >= 200 {
                let shaft_a = if is_left { [a[0] + 4, a[0] + 68] } else { [a[1] - 68, a[1] - 4] };
                let shaft_o = [front_end - 64, front_end - 4];
                if shaft_o[0] >= 120 {
                    b.put(Solid::new(kind(CONCRETE, grey(7)), shaft_a, [y, ceiling], shaft_o).seen(NEAR));
                    let elev = elevator_doors(b, p.trim, p.gold);
                    b.stand(elev, f32::from((shaft_a[0] + shaft_a[1]) / 2), f32::from(y), f32::from(shaft_o[0]), 4, false);
                    placed_elevator = true;
                }
            }
            let of = cloths(taste(seed_off));
            if wide >= 150 && front.deep() >= 210 {
                let seat = sofa(b, 56.min(wide - 84).max(36), of);
                let lounge_side = if is_left { Side::Right } else { Side::Left };
                let seat_o = (front.mid().1 + 24).max(132).min(front_end - 36);
                if seat_o >= 124 && front_end - seat_o >= 34 {
                    front.set(b, lounge_side, seat_o, 2, seat);
                }
            }
            // Spacious single-storey or wide lobby wing: add a central waiting lounge island clear of doorways.
            if wide >= 260 && front.deep() >= 200 {
                let lounge_a = front.mid().0 + if is_left { -48 } else { 48 };
                let lounge_o = (front.mid().1 + 10).min(front_end - 56);
                let island_sofa = sofa(b, 72, of);
                let coffee = low_table(b, 40, of);
                b.stand(island_sofa, f32::from(lounge_a), f32::from(y), f32::from(lounge_o), 4, false);
                b.stand(coffee, f32::from(lounge_a), f32::from(y), f32::from(lounge_o - 52), 0, false);
            }
            let palm = plant(b, 10, 48, 31 + idx as i32);
            b.stand(palm, f32::from(if is_left { a[0] + 18 } else { a[1] - 18 }), f32::from(y), 24.0, 0, false);
            front.ground_light(b, front.mid(), kind(PLASTER, WHITE), 0.9);
        } else if wide >= 136 && front.deep() >= 190 && high <= 160 {
            living(b, front, &|k| taste(seed_off + k), outer_side);
        } else {
            let of = cloths(taste(seed_off));
            let seat = sofa(b, (wide - 56).clamp(36, 72), of);
            front.set(b, outer_side, front.mid().1 + 20, 1, seat);
            let books = bookcase(b, 40, 74, i16::from(taste(seed_off + 1) % 5));
            front.set(b, Side::Back, front.mid().0, 0, books);
            front.ground_light(b, front.mid(), of[1], 0.9);
        }
        if has_rear {
            let rear = Room { a, o: [mid_o + PARTITION, plan.d - WALL], y, high };
            let desk_part = desk(b);
            let books = bookcase(b, 44, 74, i16::from(taste(seed_off + 11) % 5));
            rear.set(b, Side::Back, rear.mid().0, 0, desk_part);
            if rear.deep() >= 120 {
                rear.set(b, outer_side, rear.mid().1, 0, books);
            }
            rear.ground_light(b, rear.mid(), kind(PLASTER, WHITE), 0.85);
        }
    }
}

/// Furnished walkable ground-floor parlor rooms behind a raised stoop (`HouseTrade::Stoop`).
fn stoop_ground(b: &mut Builder, p: &Paint, plan: &Plan, gp: &GroundPlan, site: &Site) {
    let ceiling = plan.first() - SLAB;
    let taste = |k: u32| (site.choice(800 + k) * 256.0) as u8;
    for (idx, z) in gp.zones.iter().enumerate() {
        let a = z.a;
        let y = z.floor;
        let wide = a[1] - a[0];
        let high = ceiling - y;
        if wide < 100 || high < 84 {
            continue;
        }
        if !gp.single_storey {
            connect_zone_step(b, plan, z, gp.lobby);
        }
        let is_left = a[1] <= plan.stair[0];
        let outer_side = if is_left || gp.single_storey { Side::Left } else { Side::Right };
        let seed_off = idx as u32 * 20;
        let mid_o = (plan.d / 2).clamp(220.min(plan.d - 120), 340.min(plan.d - 120));
        let has_rear = plan.d - WALL - (mid_o + PARTITION) >= 140;
        let front_end = if has_rear { mid_o } else { plan.d - WALL };
        if has_rear {
            let door_a = if is_left { a[1] - 34 } else { a[0] + 34 };
            partition(b, p, 1, Way::A, mid_o, a, [y, ceiling], &[(door_a, y)], None);
        }
        let front = Room { a, o: [WALL, front_end], y, high };
        if wide >= 136 && front.deep() >= 190 && high <= 160 {
            living(b, front, &|k| taste(seed_off + k), outer_side);
        } else {
            let of = cloths(taste(seed_off));
            let seat = sofa(b, (wide - 56).clamp(36, 72), of);
            front.set(b, outer_side, front.mid().1 + 20, 1, seat);
            let books = bookcase(b, 40, 74, i16::from(taste(seed_off + 1) % 5));
            front.set(b, Side::Back, front.mid().0, 0, books);
            front.ground_light(b, front.mid(), of[1], 1.0);
        }
        if has_rear {
            let rear = Room { a, o: [mid_o + PARTITION, plan.d - WALL], y, high };
            if rear.wide() >= 130 && rear.deep() >= 160 && high <= 160 {
                dining(b, rear, &|k| taste(seed_off + 10 + k));
            } else {
                let of = cloths(taste(seed_off + 10));
                let desk_part = desk(b);
                rear.set(b, Side::Back, rear.mid().0, 0, desk_part);
                rear.ground_light(b, rear.mid(), of[2], 1.0);
            }
        }
    }
}

/// Rooms made from the plan, all over the building.
pub fn inside(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site) {
    let end = stairs(b, p, plan);
    let use_corner_flat = plan.corner && plan.d >= 640;
    for n in 0..plan.floors.len() - 1 {
        let (y, ceiling) = (plan.floors[n], plan.floors[n + 1] - SLAB);
        let taste = |k: u32| (site.choice(500 + n as u32 * 40 + k) * 256.0) as u8;
        if plan.stair[0] - PARTITION - WALL > 330 && use_corner_flat {
            corner_flat(b, p, plan, n, [y, ceiling - y], &taste, true);
        }
        if plan.w - WALL - plan.stair[1] - PARTITION >= 100 {
            through_flat(b, p, plan, n, [y, ceiling - y], Some(end), &taste);
        }
        if !use_corner_flat && plan.stair[0] - PARTITION - WALL >= 100 {
            b.flip(f32::from(plan.w), |b| through_flat(b, p, &plan.mirrored(), n, [y, ceiling - y], None, &|k| taste(k + 60)));
        }
    }
    if plan.low.is_some() {
        launderette(b, p, plan);
        studio(b, p, plan, &|k| (site.choice(700 + k) * 256.0) as u8);
    }
    if plan.corner {
        grocer(b, p, plan, site);
        garage(b, p, plan, site);
    }
    for (n, g) in plan.garages.iter().enumerate() {
        under_flats(b, p, plan, g, n as u32 + site.seed % 7);
    }
}

/// A garage under the flats: room for a car, and what people keep behind it.
fn under_flats(b: &mut Builder, p: &Paint, plan: &Plan, g: &Garage, own: u32) {
    let ceiling = plan.first() - SLAB;
    let back = 330;
    partition(b, p, 0, Way::A, back, g.a, [g.floor, ceiling], &[((g.a[0] + g.a[1]) / 2, g.floor)], None);
    let r = Room { a: g.a, o: [WALL, back], y: g.floor, high: ceiling - g.floor };
    let store = Room { o: [back + PARTITION, plan.d - WALL], ..r };
    let (bench, tyres, boxes) = (workbench(b, 100), tyres(b), cartons(b, own as i16 % 3));
    r.set(b, Side::Back, r.a[if own & 1 == 0 { 0 } else { 1 }] + if own & 1 == 0 { 22 } else { -22 }, 2, tyres);
    store.set(b, Side::Left, store.o[0] + 90, 0, bench);
    store.set(b, Side::Right, store.o[0] + 60 + (own as i16 % 4) * 20, 2, boxes);
    store.set(b, Side::Back, store.mid().0, 2, boxes);
    for room in [r, store] {
        room.light(b, room.mid(), kind(PLASTER, WHITE));
    }
}

fn living(b: &mut Builder, r: Room, t: &dyn Fn(u32) -> u8, seat: Side) {
    let of = cloths(t(0));
    let (a, o) = r.mid();
    let (rug, sofa, low, chair) = (rug(b, 84, 60, of), sofa(b, 76, of), low_table(b, 40, of), sofa(b, 36, [of[2], of[1], of[0]]));
    // The sofa against the wall that has no window, the rest before it.
    // (Whoever is in leaves that one on; the one overhead is for company.)
    b.out = !at_home(t, 0, 100);
    let lamp = floor_lamp(b);
    let (books, palm) = (bookcase(b, 44, 78, i16::from(t(1) % 5)), plant(b, 11, 52, i32::from(t(2) % 4)));
    match seat {
        Side::Right => {
            let lamp_o = (o + 50).min(r.o[1] - 12).max(r.o[0] + 12);
            r.set(b, Side::Right, o, 18, rug);
            r.set(b, Side::Right, o, 1, sofa);
            r.set(b, Side::Right, o, 46, low);
            r.set(b, Side::Back, a - 10, 8, chair);
            r.set(b, Side::Right, lamp_o, 2, lamp);
            b.lamp(f32::from(r.a[1] - 10), f32::from(r.y + 52), f32::from(lamp_o), 1.0);
            r.set(b, Side::Right, (r.o[0] + 26).min(r.o[1] - 24), 0, books);
            r.set(b, Side::Front, r.a[1] - 14, 14, palm);
        }
        _ => {
            let lamp_o = (o - 42).max(r.o[0] + 12).min(r.o[1] - 12);
            r.set(b, Side::Left, o + 8, 18, rug);
            r.set(b, Side::Left, o + 8, 1, sofa);
            r.set(b, Side::Left, o + 8, 46, low);
            r.set(b, Side::Back, a + 24, 8, chair);
            r.set(b, Side::Left, lamp_o, 2, lamp);
            b.lamp(f32::from(r.a[0] + 10), f32::from(r.y + 52), f32::from(lamp_o), 1.0);
            r.set(b, Side::Right, o - 10, 0, books);
            r.set(b, Side::Front, r.a[0] + 14, 14, palm);
        }
    }
    let print = picture(b, 40, 26, t(3));
    r.set(b, seat, o + 6, 0, print);
    b.out = !at_home(t, 0, 60);
    r.light(b, (a, o), of[1]);
    b.out = false;
}

fn dining(b: &mut Builder, r: Room, t: &dyn Fn(u32) -> u8) {
    let of = cloths(t(10));
    let (a, o) = r.mid();
    let long = (r.wide() - 110).clamp(50, 84);
    let (rug, table, chair) = (rug(b, long + 50, 84, of), table(b, long, 38, of), chair(b, of[0]));
    let y = f32::from(r.y);
    b.stand(rug, f32::from(a), y, f32::from(o - 42), 0, false);
    b.stand(table, f32::from(a), y + 1.0, f32::from(o), 0, false);
    for i in 0..(long / 26) {
        let x = f32::from(a - long / 2 + 14 + i * 24);
        b.stand(chair, x, y + 1.0, f32::from(o + 30), 4, false);
        b.stand(chair, x, y + 1.0, f32::from(o - 30), 0, false);
    }
    let (side, print) = (bookcase(b, 40, 40, 3 + i16::from(t(11) % 3)), picture(b, 34, 24, t(12)));
    r.set(b, Side::Back, a - 40, 0, side);
    r.set(b, Side::Back, a + 30, 0, print);
    b.out = !at_home(t, 1, 55);
    r.light(b, (a, o), of[2]);
    b.out = false;
}

fn bedroom(b: &mut Builder, r: Room, t: &dyn Fn(u32) -> u8, head: Side, key: u32) {
    let of = cloths(t(key));
    let (a, o) = r.mid();
    let (bed, robe) = (bed(b, 62, of), wardrobe(b, 44, t(key + 1)));
    let along = if matches!(head, Side::Left | Side::Right) { o } else { a };
    r.set(b, head, along, 0, bed);
    for (n, off) in [-42, 42].into_iter().enumerate() {
        // (Often the one lamp by the bed is all that is on.)
        b.out = n > 0 || !at_home(t, key, 60);
        let stand = nightstand(b);
        r.set(b, head, along + off, 0, stand);
        if n == 0 {
            let (la, lo) = match head {
                Side::Left => (r.a[0] + 8, along + off),
                Side::Right => (r.a[1] - 8, along + off),
                Side::Front => (along + off, r.o[0] + 8),
                Side::Back => (along + off, r.o[1] - 8),
            };
            b.lamp(f32::from(la), f32::from(r.y + 40), f32::from(lo), 1.0);
        }
    }
    let (other, at) = match head {
        Side::Back => (Side::Right, o - 10),
        _ => (Side::Back, a - 40),
    };
    r.set(b, other, at, 0, robe);
    let print = picture(b, 36, 22, t(key + 2));
    r.set(b, head, along, 0, print);
    b.out = !at_home(t, key, 30);
    r.light(b, (a, o), of[1]);
    b.out = false;
}

/// The big flat at a corner: living and dining room and two bedrooms along the side street, another room to the front, and
/// what needs no window behind a passage.
fn corner_flat(b: &mut Builder, p: &Paint, plan: &Plan, n: usize, [y, high]: [i16; 2], t: &dyn Fn(u32) -> u8, edwardian_door: bool) {
    let (s0, back) = (plan.stair[0] - PARTITION, plan.d - WALL);
    let tone = n + 1;
    let x0 = clear_of(&plan.front, 240, [200, s0 - 180]);
    let (x1, x2) = (x0 + PARTITION, x0 + PARTITION + 44);
    let in0 = x2 + PARTITION;
    let y1 = clear_of(&plan.side, 208, [170, 250]);
    let y2 = clear_of(&plan.side, 385, [ENTRY + 60, 430]);
    let y3 = clear_of(&plan.side, (y2 + back) / 2, [y2 + 120, back - 120]);
    let span = [y, y + high];
    let (e0, e1) = (ENTRY - 22 - PARTITION, ENTRY + 22);
    // The wall down the rooms, the one across the passage from it, and those between rooms.
    partition(b, p, tone, Way::O, x0, [WALL, back], span, &[(ENTRY, y), (y2 + 36, y), (y3 + 36, y)], None);
    if edwardian_door {
        partition(b, p, tone, Way::A, e0, [x1, s0], span, &[(x1 + 24, y)], None);
    } else {
        partition(b, p, tone, Way::A, e0, [x1, s0], span, &[], None);
        let door = room_door(b, p, true, false);
        let at = (x1 + 96).min(s0 - 30);
        b.at(0.0, 0.0, f32::from(e0), 0, |b| b.stand(door, f32::from(at), f32::from(y), 0.0, 0, false));
    }
    partition(b, p, tone, Way::A, e1, [x2, s0], span, &[], None);
    partition(b, p, tone, Way::A, y1, [WALL, x0], span, &[], Some(x0 / 2 + 4));
    partition(b, p, tone, Way::A, y2, [WALL, x0], span, &[], None);
    partition(b, p, tone, Way::A, y3, [WALL, x0], span, &[], None);
    let k1 = e1 + PARTITION + 160;
    let k2 = k1 + PARTITION + 104;
    partition(b, p, tone, Way::Back, x2, [e1, back], span, &[(e1 + 40, y), (k1 + 30, y), (k2 + 40, y)], None);
    partition(b, p, tone, Way::A, k1, [in0, s0], span, &[], None);
    partition(b, p, tone, Way::A, k2, [in0, s0], span, &[], None);
    let room = |a: [i16; 2], o: [i16; 2]| Room { a, o, y, high };
    living(b, room([WALL, x0], [WALL, y1]), t, Side::Right);
    dining(b, room([WALL, x0], [y1 + PARTITION, y2]), t);
    bedroom(b, room([WALL, x0], [y2 + PARTITION, y3]), t, Side::Back, 20);
    bedroom(b, room([WALL, x0], [y3 + PARTITION, back]), t, Side::Back, 24);
    // The room to the front: a study, with a bed on some floors.
    let study = room([x1, s0], [WALL, e0]);
    if n % 2 == 1 {
        bedroom(b, study, t, Side::Right, 28);
    } else {
        let (desk, seat, books, rug) = (desk(b), chair(b, cloths(t(28))[0]), bookcase(b, 60, 84, 2), rug(b, 80, 100, cloths(t(28))));
        study.set(b, Side::Right, study.mid().1 - 30, 0, desk);
        study.set(b, Side::Right, study.mid().1 - 36, 48, rug);
        b.stand(seat, f32::from(study.a[1] - 40), f32::from(y), f32::from(study.mid().1 - 30), 6, false);
        study.set(b, Side::Right, study.mid().1 + 60, 0, books);
        study.set(b, Side::Left, study.mid().1, 0, books);
        b.out = !at_home(t, 2, 50);
        study.light(b, study.mid(), cloths(t(28))[1]);
    }
    let kitchen_room = room([in0, s0], [e1 + PARTITION, k1]);
    let (units, table, stool) = (kitchen(b, 146, t(30)), table(b, 40, 32, cloths(t(31))), chair(b, cloths(t(31))[2]));
    kitchen_room.set(b, Side::Right, kitchen_room.mid().1, 0, units);
    let (ka, ko) = (kitchen_room.a[0] + 26, kitchen_room.mid().1 + 32);
    b.stand(table, f32::from(ka), f32::from(y), f32::from(ko), 0, false);
    b.stand(stool, f32::from(ka), f32::from(y), f32::from(ko + 27), 4, false);
    b.stand(stool, f32::from(ka), f32::from(y), f32::from(ko - 27), 0, false);
    b.out = !at_home(t, 3, 70);
    kitchen_room.light(b, kitchen_room.mid(), kind(PLASTER, colour(3, 0)));
    let bath = room([in0, s0], [k1 + PARTITION, k2]);
    let fittings = bathroom(b, kind(PLASTER, colour(12, t(32) % 3)));
    bath.set(b, Side::Right, bath.mid().1, 0, fittings);
    b.out = !at_home(t, 4, 35);
    bath.light(b, bath.mid(), kind(PLASTER, WHITE));
    let store = room([in0, s0], [k2 + PARTITION, back]);
    let (robe, boxes, books) = (wardrobe(b, 62, t(33)), cartons(b, i16::from(t(34) % 3)), bookcase(b, 60, 70, 4));
    store.set(b, Side::Right, store.o[0] + 60, 0, robe);
    store.set(b, Side::Back, store.mid().0, 2, boxes);
    store.set(b, Side::Right, store.o[1] - 60, 0, books);
    b.out = true;
    store.light(b, store.mid(), kind(PLASTER, WHITE));
    // The passage.
    b.out = !at_home(t, 5, 60);
    let passage = room([x1, x2], [e0 + PARTITION, back]);
    passage.light(b, (passage.mid().0, ENTRY), kind(PLASTER, WHITE));
    passage.light(b, (passage.mid().0, y3), kind(PLASTER, WHITE));
    b.out = false;
    let (print, table) = (picture(b, 26, 20, t(35)), hall_table(b));
    passage.set(b, Side::Back, passage.mid().0, 0, table);
    passage.set(b, Side::Right, (k2 + back) / 2 + 30, 0, print);
    let entry = room([x1, s0], [e0 + PARTITION, e1]);
    entry.set(b, Side::Back, s0 - 50, 0, table);
}

/// The flat behind one unit of the front: a living room to the street, then a passage beside the bath, a light court with the
/// kitchen looking into it, and a bedroom at the back. The one that has what lies behind the stair as well is told where the
/// lowest stair hall ends (`stair`).
fn through_flat(b: &mut Builder, p: &Paint, plan: &Plan, n: usize, [y, high]: [i16; 2], stair: Option<i16>, t: &dyn Fn(u32) -> u8) {
    let (e0, right, back) = (plan.stair[1] + PARTITION, plan.w - WALL, plan.d - WALL);
    let tone = n + 2;
    let span = [y, y + high];
    let Depths { x, bath: bath_end, kitchen: from, rear, .. } = Depths::of(plan);
    // Only claim the space behind the stair hall when `rear` actually clears the stairwell end wall on this floor;
    // on shallow lots (`d < 11.5 m`) keep the rear bedroom strictly inside `[e0, right]` so it never walls off the stairs.
    let close_n = if n == 0 { stair.unwrap_or(HALL_END).max(HALL_END) } else { HALL_END };
    let behind_stair = stair.is_some() && rear >= close_n;
    let s0 = if behind_stair { plan.stair[0].max(WALL) } else { e0 };
    let l = 220.min(bath_end - 30).max(WALL + 40);
    let way = (e0 + x) / 2;
    partition(b, p, tone, Way::A, l, [e0, right], span, &[(way, y)], None);
    partition(b, p, tone, Way::Back, x, [l + PARTITION, rear], span, &[(l + 40, y), ((from + rear) / 2, y)], None);
    partition(b, p, tone, Way::A, rear, [s0, right], span, &[(way, y)], None);
    partition(b, p, tone, Way::A, bath_end, [x, right], span, &[], None);
    let room = |a: [i16; 2], o: [i16; 2]| Room { a, o, y, high };
    living(b, room([e0, right], [WALL, l]), &|k| t(k + 5), Side::Right);
    let bath = room([x + PARTITION, right], [l + PARTITION, bath_end]);
    let fittings = bathroom(b, kind(PLASTER, colour(9, t(36) % 3)));
    if bath.wide() >= 104 {
        bath.set(b, Side::Back, bath.mid().0 + 14, 0, fittings);
    } else {
        bath.set(b, Side::Right, bath.mid().1, 0, fittings);
    }
    b.out = !at_home(t, 4, 35);
    bath.light(b, bath.mid(), kind(PLASTER, WHITE));
    let kitchen_room = room([x + PARTITION, right], [from, rear]);
    if kitchen_room.wide() >= 124 {
        let units = kitchen(b, 124, t(37));
        kitchen_room.set(b, Side::Back, kitchen_room.mid().0 + 6, 0, units);
    } else {
        let units = kitchen(b, (kitchen_room.deep() - 6).clamp(32, 124), t(37));
        kitchen_room.set(b, Side::Right, kitchen_room.mid().1, 0, units);
    }
    b.out = !at_home(t, 3, 70);
    kitchen_room.light(b, kitchen_room.mid(), kind(PLASTER, colour(3, 0)));
    let main = room([s0, right], [rear + PARTITION, back]);
    bedroom(b, main, t, Side::Back, 40);
    let (desk, seat, books) = (desk(b), chair(b, cloths(t(41))[1]), bookcase(b, 60, 84, 1));
    main.set(b, Side::Left, main.mid().1, 0, desk);
    b.stand(seat, f32::from(main.a[0] + 40), f32::from(y), f32::from(main.mid().1), 2, false);
    if main.wide() > 160 {
        let books_a = if behind_stair { main.a[0] + 44 } else { main.a[1] - 44 };
        main.set(b, Side::Front, books_a, 0, books);
    }
    // What the stair leaves of the floor behind it.
    let from = if n == 0 { stair.unwrap_or(rear) } else { HALL_END } + PARTITION;
    if behind_stair && rear - from > 60 {
        partition(b, p, tone, Way::O, plan.stair[1], [rear - 60, rear], span, &[(rear - 30, y)], None);
        let store = room([s0, plan.stair[1]], [from, rear]);
        let (boxes, robe) = (cartons(b, 2), wardrobe(b, 44, 1));
        store.set(b, Side::Left, store.o[0] + 30, 1, boxes);
        if rear - from > 160 {
            store.set(b, Side::Left, store.mid().1, 0, robe);
        }
        b.out = true;
        store.light(b, store.mid(), kind(PLASTER, WHITE));
    }
    b.out = !at_home(t, 5, 60);
    let passage = room([e0, x], [l + PARTITION, rear]);
    let entry_o = ENTRY.clamp(passage.o[0] + 12, (passage.o[1] - 12).max(passage.o[0] + 12));
    let rear_lamp_o = (rear - 40).clamp(passage.o[0] + 12, (passage.o[1] - 12).max(passage.o[0] + 12));
    passage.light(b, (passage.mid().0, entry_o), kind(PLASTER, WHITE));
    passage.light(b, (passage.mid().0, rear_lamp_o), kind(PLASTER, WHITE));
    b.out = false;
}

/// How a flat is parted from the street back: where the bath ends, the light court, where the kitchen begins and where it
/// ends. A lot that is not deep enough for a court goes without.
struct Depths {
    /// The passage's wall.
    x: i16,
    bath: i16,
    court: Option<Court>,
    kitchen: i16,
    rear: i16,
}

impl Depths {
    fn of(plan: &Plan) -> Self {
        let (e0, back) = (plan.stair[1] + PARTITION, plan.d - WALL);
        let from = e0 + if plan.w - WALL - e0 >= 124 { 44 } else { 36 };
        let a = [from + WALL, plan.w - WALL];
        if back < 452 {
            // Shallow lots/wings (`d < 11.5 m`): partition proportionally inside `[WALL, back]` so living, bath,
            // kitchen, and rear bedroom all fit cleanly inside the building envelope with zero rear overflow.
            let rear_hi = (back - 80).max(WALL + 40).min(back - 24).max(WALL + 16);
            let rear_lo = (WALL + 96).min(rear_hi);
            let rear = (back * 2 / 3).clamp(rear_lo, rear_hi);
            let bath_hi = (rear - 44).max(WALL + 24).min(rear - 16).max(WALL + 8);
            let bath_lo = (WALL + 56).min(bath_hi);
            let bath = (rear * 2 / 3).clamp(bath_lo, bath_hi);
            let kitchen = (bath + PARTITION).min((rear - 12).max(bath));
            return Self { x: from, bath, court: None, kitchen, rear };
        }
        // A bath lies across a wide flat and along a narrow one.
        let bath = if plan.w - WALL - from - PARTITION >= 104 { 295 } else { 340 };
        let end = 440;
        let bedroom = |kitchen: i16| (back - kitchen - 115).min(262);
        if a[1] - a[0] >= 48 && bedroom(end + WALL) >= 150 {
            let court = Court { a, o: [bath + PARTITION + WALL, end] };
            return Self { x: from, bath, court: Some(court), kitchen: end + WALL, rear: back - bedroom(end + WALL) };
        }
        let kitchen = bath + PARTITION;
        let rear = (back - bedroom(kitchen).max(140)).max(kitchen + 40).min(back - 40);
        Self { x: from, bath: bath.min(rear - 24), court: None, kitchen: kitchen.min(rear - 12), rear }
    }
}

struct Court {
    a: [i16; 2],
    o: [i16; 2],
}

/// The light courts, one to each flat of a floor.
pub fn light_courts(b: &mut Builder, p: &Paint, plan: &Plan) {
    if plan.floors.len() < 2 {
        return;
    }
    light_court(b, p, plan);
    if !plan.corner && plan.stair[0] - PARTITION - WALL >= 100 {
        b.flip(f32::from(plan.w), |b| light_court(b, p, &plan.mirrored()));
    }
}

/// A light court from over the shop to the roof, with windows on three sides of it.
fn light_court(b: &mut Builder, p: &Paint, plan: &Plan) {
    let Some(c) = Depths::of(plan).court else { return };
    let (first, roof) = (plan.first(), plan.roof());
    let lap = kind(WOOD, WHITE + 1);
    let (a, o) = ([c.a[0] - WALL, c.a[1]], [c.o[0] - WALL, c.o[1] + WALL]);
    b.put(Solid::new(lap, a, [first, roof + 8], o));
    b.cut(c.a, [first, roof + 90], c.o);
    b.put(Solid::new(p.roof, c.a, [first, first + 2], c.o).seen(NEAR));
    let y = [first, roof + 8];
    let mid = [(c.a[0] + c.a[1]) / 2, (c.o[0] + c.o[1]) / 2];
    b.at(0.0, 0.0, f32::from(c.o[1]), 0, |b| b.wall(lap, a, y, [0, WALL], NEAR, 3));
    b.at(0.0, 0.0, f32::from(c.o[0]), 4, |b| b.wall(lap, [-a[1], -a[0]], y, [0, WALL], NEAR, 3));
    b.at(f32::from(c.a[0]), 0.0, 0.0, 2, |b| b.wall(lap, o, y, [0, WALL], NEAR, 3));
    for (n, &floor) in plan.floors[..plan.floors.len() - 1].iter().enumerate() {
        let sill = f32::from(floor + 34);
        let (small, big) = (window(b, p, 24, 44, 1 + n as u8), window(b, p, (c.a[1] - c.a[0] - 20).min(40), 56, 8 + n as u8));
        b.at(f32::from(mid[0]), sill, f32::from(c.o[1]), 0, |b| b.stand(big, 0.0, 0.0, 0.0, 0, false));
        b.at(f32::from(mid[0]), sill + 8.0, f32::from(c.o[0]), 4, |b| b.stand(small, 0.0, 0.0, 0.0, 0, false));
        b.at(f32::from(c.a[0]), sill, f32::from(mid[1]), 2, |b| b.stand(big, 0.0, 0.0, 0.0, 0, false));
    }
}

/// The shop front's windows on one side: the middle, width, sill and floor of each.
pub struct Display {
    /// Where its module begins, and the foot of its bulkhead.
    pub at: i16,
    pub foot: i16,
    pub mid: i16,
    pub w: i16,
    pub sill: i16,
    pub floor: i16,
}

/// The grocer's: fruit in every window, shelves to walk between, cold cases along the back, a counter by the door.
fn grocer(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site) {
    let wall = plan.stair[0] - PARTITION;
    let split = split(plan);
    let back = 470.min(plan.d - 250);
    let ceiling = plan.first() - SLAB;
    let [up, down] = [plan.shop, plan.hall];
    let frame = kind(STEEL, colour(3, 0));
    partition(b, p, 0, Way::A, back, [WALL, wall], [down, ceiling], &[(wall - 34, down), (split - 40, up)], None);
    let high = Room { a: [WALL, split], o: [WALL, back], y: up, high: ceiling - up };
    let low = Room { a: [split, wall], o: [WALL, back], y: down, high: ceiling - down };
    // Fruit in the windows, looking out.
    for (n, d) in displays(plan, site, FRONT).into_iter().enumerate() {
        let stand = produce(b, d.w - 6, d.sill - d.floor, 2, 3 + n as i32 * 4);
        b.stand(stand, f32::from(d.mid), f32::from(d.floor), 47.0, 4, false);
        if n == 1 {
            let palm = plant(b, 10, 40, 1);
            b.stand(palm, f32::from(d.mid + d.w / 2 - 14), f32::from(d.sill + 14), 52.0, 0, false);
        }
        if n == 0 {
            // On the inside of the rail over the glass.
            name_board(b, [d.mid - d.w / 5, shop_bar(plan), 10], [48, 14], [DARK, kind(LAMP, colour(0, 3)), p.iron], "OPEN", [true, true], site.seed ^ 2);
        }
    }
    for (n, d) in displays(plan, site, LEFT).into_iter().enumerate() {
        let stand = produce(b, d.w - 6, d.sill - d.floor, if n == 0 { 2 } else { 1 }, 5 + n as i32 * 3);
        b.stand(stand, if n == 0 { 47.0 } else { 30.0 }, f32::from(d.floor), f32::from(d.mid), 2, false);
        // Under a high window, shelves to the room.
        if d.sill - d.floor > 40 {
            let under = shelves(b, d.w - 10, d.sill - d.floor - 2, frame, 20 + n as i32);
            b.stand(under, 31.0, f32::from(d.floor), f32::from(d.mid), 6, false);
        }
    }
    // The way down from the upper hall to the lower, and the rail along the rest of the edge.
    let steps = (up - down + RISE - 1) / RISE;
    let (s_from, s_to) = (190, 262);
    if steps > 0 {
        let first = (up - down) - RISE * (steps - 1);
        let tiles = kind(CONCRETE, colour(3, 7));
        for i in 0..steps {
            let top = up - (i + 1) * RISE;
            if top > down {
                let x = split + i * RUN;
                b.put(Solid::new(tiles, [x, x + RUN], [down, top], [s_from, s_to]).fine().seen(NEAR));
                b.put(Solid::new(p.gold, [x + RUN - 1, x + RUN], [top - 1, top], [s_from, s_to]).fine().seen(NEAREST));
            }
        }
        let _ = first;
        rail(b, p, Way::O, split + 1, [60, s_from], up);
        rail(b, p, Way::O, split + 1, [s_to, back - 4], up);
    }
    // The counter by the door, the shelves behind it.
    let counter = counter(b, 84, p.shop, p.shop_light);
    high.set(b, Side::Right, 118, 6, counter);
    b.lamp(f32::from(split - 24), f32::from(up + 90), 118.0, 1.0);
    let island = gondola(b, 120, frame, 1);
    let long = gondola(b, 120, frame, 2);
    if high.deep() > 380 {
        b.stand(island, f32::from(high.mid().0 + 8), f32::from(up), 360.0, 2, false);
    }
    let free = [split + steps * RUN + 34, wall - 30];
    let n = ((free[1] - free[0]) / 62).max(1);
    for i in 0..n {
        let a = free[0] + (free[1] - free[0]) * (2 * i + 1) / (2 * n);
        b.stand(if i % 2 == 0 { long } else { island }, f32::from(a), f32::from(down), 150.0, 2, false);
        b.stand(if i % 2 == 0 { island } else { long }, f32::from(a), f32::from(down), 340.0, 2, false);
    }
    let tall = shelves(b, 118, 80, frame, 7);
    for o in [128, 250, 372] {
        low.set(b, Side::Right, o, 0, tall);
    }
    let doors = ((wall - 60 - split - 8) / 30).clamp(2, 6);
    let cold = cold_case(b, doors, 3);
    low.set(b, Side::Back, split + 10 + doors * 15, 0, cold);
    let wine = shelves(b, 80, 80, p.shop, 9);
    high.set(b, Side::Back, 56, 0, wine);
    // Pressed tin over it all, and lamps. (The tin is the ceiling's own cells: as a sheet of its own under them it took as many
    // quarter cells as six flats' windows.)
    let tin = kind(STEEL, colour(3, 0));
    b.put(Solid::new(tin, [WALL, wall], [ceiling, ceiling + 4], [WALL, back]).seen(NEAR));
    b.put(Solid::new(tin, [WALL + 24, WALL + 26], [ceiling - 2, ceiling], [WALL, back]).fine().seen(NEAREST).row((wall - WALL) / 48, 48, 0));
    b.at(0.0, 0.0, f32::from(WALL), 2, |b| {
        b.put(Solid::new(tin, [24, 26], [ceiling - 2, ceiling], [-wall, -WALL]).fine().seen(NEAREST).row((back - WALL) / 48, 48, 0));
    });
    let enamel = kind(PLASTER, WHITE);
    for (hall, across) in [(high, 1), (low, 2)] {
        let lamp = pendant(b, (hall.high - 104).max(16), 20, enamel);
        for i in 0..across {
            for j in 0..3 {
                let (a, o) = (hall.a[0] + hall.wide() * (2 * i + 1) / (2 * across), hall.o[0] + hall.deep() * (2 * j + 1) / 6);
                b.stand(lamp, f32::from(a), f32::from(ceiling), f32::from(o), 0, false);
                b.lamp(f32::from(a), f32::from(hall.y + 90), f32::from(o), 0.5);
            }
        }
    }
    // Behind: the stock.
    partition(b, p, 0, Way::O, split - 2, [back, plan.d - 168], [down, ceiling], &[], None);
    for (i, (a, y)) in [(60, up), (110, up), (split + 60, down), (split + 130, down), (wall - 90, down)].into_iter().enumerate() {
        let boxes = cartons(b, i as i16 % 3);
        b.stand(boxes, f32::from(a), f32::from(y), f32::from(back + 60 + (i as i16 * 37) % 60), (i as u8 % 2) * 2, false);
    }
    let racks = shelves(b, 118, 80, frame, 12);
    Room { a: [split, wall], o: [back + PARTITION, plan.d - WALL], y: down, high: ceiling - down }.set(b, Side::Right, back + 90, 0, racks);
}

/// The garage at the high end of the side street.
fn garage(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site) {
    let Some([floor, _]) = garage_at(plan, site) else { return };
    let (side, back) = (268.min(plan.stair[0] - 60), plan.d - WALL);
    let from = back - 160;
    let ceiling = plan.first() - SLAB;
    b.put(Solid::new(p.base, [WALL, side], [plan.hall, floor], [from, back]).seen(NEAR));
    partition(b, p, 0, Way::A, from - PARTITION, [WALL, side + PARTITION], [plan.hall, ceiling], &[], None);
    partition(b, p, 0, Way::O, side, [from - PARTITION, back], [plan.hall, ceiling], &[], None);
    let r = Room { a: [WALL, side], o: [from, back], y: floor, high: ceiling - floor };
    let (bench, tyres, boxes) = (workbench(b, 100), tyres(b), cartons(b, 1));
    r.set(b, Side::Right, r.mid().1, 0, bench);
    r.set(b, Side::Front, 40, 2, tyres);
    r.set(b, Side::Front, side - 60, 2, boxes);
    r.light(b, r.mid(), kind(PLASTER, WHITE));
}

/// The small shop at the low end of the hill.
fn launderette(b: &mut Builder, p: &Paint, plan: &Plan) {
    let Some([floor, over]) = plan.low else { return };
    let ceiling = over - SLAB;
    let r = Room { a: [plan.stair[1] + PARTITION, plan.w - WALL], o: [WALL, 330], y: floor, high: ceiling - floor };
    partition(b, p, 3, Way::A, r.o[1], r.a, [floor, ceiling], &[(r.mid().0, floor)], None);
    // Tiles in a chequer.
    b.put(Solid::new(kind(CONCRETE, WHITE + 1), r.a, [floor - 4, floor], r.o).seen(NEAR));
    for i in 0..r.deep() / 16 {
        b.put(Solid::new(kind(CONCRETE, colour(12, 5)), [r.a[0] + (i % 2) * 8, r.a[0] + (i % 2) * 8 + 8], [floor - 1, floor], [r.o[0] + i * 16, r.o[0] + i * 16 + 8]).fine().seen(NEAREST).row(r.wide() / 16, 16, 0));
    }
    let (wash, dry, seat) = (washer(b, false), washer(b, true), bench(b, 90));
    for i in 0..8 {
        r.set(b, Side::Left, 90 + i * 30, 0, wash);
    }
    for i in 0..5 {
        r.set(b, Side::Right, 160 + i * 30, 0, dry);
    }
    r.set(b, Side::Right, 98, 4, seat);
    let (print, palm) = (picture(b, 50, 30, 2), plant(b, 9, 40, 2));
    r.set(b, Side::Right, 98, 0, print);
    b.stand(palm, f32::from(r.a[0] + 24), f32::from(floor), 26.0, 0, false);
    for o in [70i16, 170, 270] {
        let lamp = b.thing("strip light".into(), |b| {
            b.put(Solid::new(kind(LAMP, grey(0)), [-24, 24], [-3, -1], [-2, 2]).fine().seen(NEAR));
            b.put(Solid::new(kind(STEEL, grey(1)), [-25, 25], [-1, 0], [-3, 3]).fine().seen(NEAR));
        });
        b.stand(lamp, f32::from(r.mid().0), f32::from(ceiling), f32::from(o), 0, false);
        b.lamp(f32::from(r.mid().0), f32::from(ceiling - 6), f32::from(o), 0.2);
    }
}

/// One room over the low shop, its kitchen in it, and a bath behind.
fn studio(b: &mut Builder, p: &Paint, plan: &Plan, t: &dyn Fn(u32) -> u8) {
    let Some([_, y]) = plan.low else { return };
    let r = Room { a: [plan.stair[1] + PARTITION, plan.w - WALL], o: [WALL, 330], y, high: plan.first() - SLAB - y };
    let ceiling = y + r.high;
    partition(b, p, 1, Way::A, r.o[1], r.a, [y, ceiling], &[(r.a[0] + 40, y)], None);
    partition(b, p, 1, Way::A, 430, r.a, [y, ceiling], &[(r.a[0] + 40, y)], None);
    living(b, Room { o: [WALL, 190], ..r }, t, Side::Left);
    let units = kitchen(b, 124, t(20));
    r.set(b, Side::Right, 262, 0, units);
    let bath = Room { o: [r.o[1] + PARTITION, 430], ..r };
    let fittings = bathroom(b, kind(PLASTER, colour(1, 1)));
    bath.set(b, Side::Right, bath.mid().1, 0, fittings);
    b.out = !at_home(t, 4, 35);
    bath.light(b, bath.mid(), kind(PLASTER, WHITE));
    let store = Room { o: [430 + PARTITION, plan.d - WALL], ..r };
    let (bed, robe, boxes) = (bed(b, 62, cloths(t(21))), wardrobe(b, 62, 2), cartons(b, 2));
    store.set(b, Side::Right, store.o[0] + 100, 0, bed);
    store.set(b, Side::Left, store.o[0] + 120, 0, robe);
    store.set(b, Side::Back, store.mid().0, 2, boxes);
    b.out = !at_home(t, 6, 40);
    store.light(b, (store.mid().0, store.o[0] + 100), cloths(t(21))[1]);
    b.out = false;
}
