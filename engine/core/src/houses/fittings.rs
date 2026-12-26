//! What a builder of about 1908 had from the mill and the foundry: windows, doors, bays, cornices, shop fronts, stairs.
//! Each stands in a frame whose `o = 0` is the wall's face and whose low `o` is the street.

use super::build::Builder;
use super::record::{BACK, FRONT, LEFT, RIGHT};
use super::*;
use crate::fittings::{Proxy, Sort};
use crate::kinds::*;

/// A wall that carries: 20 cm. One between rooms: 12.5 cm, the least that holds water at any turn (see `Builder::wall`).
pub const WALL: i16 = 8;
pub const PARTITION: i16 = 5;
/// How far a moulding on a wall's outside is let into it. A cell that holds any of it is told in quarters, and one that
/// reaches through to the room beside whole ones drew dark slits on the paper there: from here to a wall's other face is more
/// than a cell is across.
pub const INTO: i16 = 2;
/// A floor, its joists and the ceiling under it.
pub const SLAB: i16 = 12;

/// Clear glass with a room behind it: it mirrors the street at a slant and shows the room to who stands before it. (Not the
/// polished kind of `display.rs`: that one is a mirror wherever the page's display windows are off, as they are.)
pub const PANE: Kind = kind(GLASS, 248);
/// What a window is from afar, where the room behind it is not drawn.
pub const DARK: Kind = kind(PLASTER, grey(13));

/// The colours a house is painted in.
#[derive(Clone, Copy, Debug)]
pub struct Paint {
    pub body: Kind,
    pub base: Kind,
    pub trim: Kind,
    pub shade: Kind,
    pub accent: Kind,
    pub sash: Kind,
    pub shop: Kind,
    pub shop_light: Kind,
    /// Brass, and gold leaf on wood.
    pub gold: Kind,
    pub gilt: Kind,
    pub door: Kind,
    pub roof: Kind,
    pub iron: Kind,
    pub room: [Kind; 4],
    pub floor: Kind,
    pub cloth: [Kind; 2],
}

const MID: u8 = 0b110;

/// A sash window `w` wide and `h` high in its casing, its sill at y = 0. `dress` hangs what is seen in it.
pub fn window(b: &mut Builder, p: &Paint, w: i16, h: i16, dress: u8) -> u16 {
    let p = *p;
    let trim_scale = super::tuning::active().win_trim_scale;
    let ts = |v: i16| HouseTuning::scale_i16(v, trim_scale, 1, 14);
    b.thing(format!("window {w} {h} {dress} {} {}", p.trim, p.sash), |b| {
        let s = w / 2;
        let half = h / 2;
        let out_jamb = ts(2);
        let out_mould = ts(3);
        let out_ear = ts(4);
        let out_cap = ts(6);
        b.put(Solid::new(0, [-s, s], [0, h], [-out_cap, WALL + 1]).fine());
        // The casing: two boards, a frieze and its cap, a sill on ears, an apron.
        for x in [-s - 5, s] {
            b.put(Solid::new(p.trim, [x, x + 5], [0, h], [-out_jamb, 2]).fine().seen(ALL));
            b.put(Solid::new(p.trim, [x + 1, x + 4], [2, h - 1], [-out_mould, -out_jamb]).fine().seen(NEAREST));
            b.put(Solid::new(p.trim, [x + 1, x + 4], [-10, -4], [-out_ear, 0]).fine().seen(NEAREST));
        }
        b.put(Solid::new(p.trim, [-s - 6, s + 6], [h, h + 7], [-out_mould, 2]).fine());
        b.put(Solid::new(p.shade, [-s - 3, s + 3], [h + 2, h + 5], [-out_ear, -out_mould]).fine().seen(NEAREST));
        b.put(Solid::new(p.trim, [-s - 8, s + 8], [h + 7, h + 10], [-out_cap, 1]).fine());
        b.put(Solid::new(p.trim, [-s - 7, s + 7], [-4, 0], [-out_cap, INTO]).fine());
        b.put(Solid::new(p.trim, [-s - 4, s + 4], [-9, -4], [-out_jamb, 0]).fine().seen(NEAREST));
        // The frame, then the upper sash before the lower one.
        for x in [-s, s - 2] {
            b.put(Solid::new(p.trim, [x, x + 2], [0, h], [0, WALL]).fine().seen(NEAREST));
        }
        b.put(Solid::new(p.trim, [-s, s], [h - 2, h], [0, WALL]).fine().seen(NEAREST));
        b.put(Solid::new(p.trim, [-s - 1, s + 1], [0, 1], [2, WALL + 3]).fine().seen(NEAREST));
        for (from, to, o) in [(half, h - 2, 2), (1, half + 2, 4)] {
            b.put(Solid::new(p.sash, [-s + 2, s - 2], [from, to], [o, o + 2]).fine().seen(NEAREST));
            b.put(Solid::new(0, [-s + 5, s - 5], [from + 3, to - 3], [o, o + 2]).fine().seen(NEAREST));
            b.put(Solid::new(PANE, [-s + 5, s - 5], [from + 3, to - 3], [o + 1, o + 2]).fine().seen(NEAREST));
        }
        // From further off: a sash of one depth, two of its cells thick.
        b.put(Solid::new(p.sash, [-s, s], [0, h], [2, 6]).fine().seen(MID));
        for (from, to) in [(half + 2, h - 5), (5, half - 2)] {
            b.put(Solid::new(0, [-s + 4, s - 4], [from, to], [2, 6]).fine().seen(0b10));
            b.put(Solid::new(PANE, [-s + 4, s - 4], [from, to], [3, 6]).fine().seen(0b10));
            b.put(Solid::new(DARK, [-s + 4, s - 4], [from, to], [2, 6]).fine().seen(0b100));
        }
        b.put(Solid::new(kind(GLASS, 242 + (dress * 5 + 3) % 6), [-s, s], [0, h], [2, WALL + 24]).fine().seen(0b11000));
        dressing(b, &p, s, h, dress);
    })
}

/// What hangs and stands in a window.
fn dressing(b: &mut Builder, p: &Paint, s: i16, h: i16, dress: u8) {
    dressing_with_curtain(b, p, s, h, dress, 12);
}

fn dressing_with_curtain(b: &mut Builder, p: &Paint, s: i16, h: i16, dress: u8, cw: i16) {
    let cloth = p.cloth[usize::from(dress & 1)];
    match dress >> 1 & 3 {
        // A blind, drawn part of the way, with its cord.
        0 => {
            let low = h - 12 - i16::from(dress >> 3 & 3) * 9;
            b.put(Solid::new(p.cloth[0], [-s + 2, s - 2], [low, h - 2], [WALL, WALL + 1]).fine().seen(NEAREST));
            b.put(Solid::new(p.shade, [-s + 2, s - 2], [low - 1, low], [WALL - 1, WALL + 1]).fine().seen(NEAREST));
        }
        // Curtains to each side, in folds.
        1 | 2 => {
            let folds = (cw / 3).max(2);
            for (x, step) in [(-s - 2, 3), (s - cw + 2, 3)] {
                b.put(Solid::new(cloth, [x, x + cw], [2, h + 4], [WALL + 2, WALL + 3]).fine().seen(NEAREST));
                b.put(Solid::new(cloth, [x, x + 1], [2, h + 4], [WALL + 1, WALL + 4]).fine().seen(NEAREST).row(folds, step, 0));
            }
            b.put(Solid::new(p.sash, [-s - 4, s + 4], [h + 4, h + 6], [WALL + 2, WALL + 4]).fine().seen(NEAREST));
        }
        _ => {}
    }
    if dress & 1 != 0 {
        // A plant on the sill inside.
        let green = kind(LEAVES, colour(7, 5));
        b.put(Solid::new(kind(BRICK, colour(1, 5)), [-4, 4], [1, 8], [WALL, WALL + 8]).form(ROUND, 0, 0).fine().seen(NEAREST));
        for (x, y, z, r) in [(-7, 8, 0, 6), (1, 9, 2, 7), (-3, 14, 1, 6)] {
            b.put(Solid::new(green, [x, x + r], [y, y + r], [WALL + z, WALL + z + r]).form(ROUND, 0, 60).fine().seen(NEAREST));
        }
    }
}

/// A raised and fielded panel, its middle at a = 0 and its foot at y = 0.
pub fn panel(b: &mut Builder, frame: Kind, field: Kind, w: i16, h: i16) -> u16 {
    b.thing(format!("panel {frame} {field} {w} {h}"), |b| {
        let s = w / 2;
        b.put(Solid::new(frame, [-s, s], [0, h], [-2, 1]).fine().seen(0b11));
        b.put(Solid::new(field, [-s + 3, s - 3], [3, h - 3], [-1, 1]).fine().seen(0b11));
        b.put(Solid::new(0, [-s + 3, s - 3], [3, h - 3], [-2, -1]).fine().seen(0b11));
        if w > 16 && h > 14 {
            b.put(Solid::new(field, [-s + 5, s - 5], [5, h - 5], [-2, -1]).fine().seen(NEAREST));
        }
    })
}

/// One slanted bay window on the wall at o = 0, through some floors: `w` wide at the wall, `out` deep. `floors` are the
/// heights of its floors, the last the height its walls end at.
#[derive(Clone, Copy)]
pub struct Bay {
    pub w: i16,
    pub out: i16,
}

impl Bay {
    /// The box of a band round it, `e` further out than its walls.
    pub fn band(&self, kind: Kind, y: [i16; 2], e: i16) -> Solid {
        let wide = self.w / 2 + (f32::from(e) * std::f32::consts::SQRT_2).round() as i16;
        Solid::new(kind, [-wide, wide], y, [-self.out - e, INTO]).form(CANT, self.out + e, 0)
    }

    fn cheek(&self) -> i16 {
        (f32::from(self.out) * std::f32::consts::SQRT_2) as i16
    }

    pub fn build(&self, b: &mut Builder, p: &Paint, floors: &[i16], sill: i16, high: i16, dress: impl Fn(usize, usize) -> u8) {
        let (s, flat) = (self.w / 2, self.w / 2 - self.out);
        let [Some(&first), Some(&last)] = [floors.first(), floors.last()] else { return };
        // Seen from afar it is solid.
        b.put(self.band(p.trim, [first - SLAB, last], 0).seen(FAR));
        let half = self.cheek() / 2;
        for (a, turn) in [(-1.0, 7), (1.0, 1)] {
            b.at(a * f32::from(s + flat) * 0.5, 0.0, -f32::from(self.out) * 0.5, turn, |b| b.lattice([-half, half], [-28, WALL + 2], [first - SLAB - 18, last + 30]));
        }
        // The corbel it stands on, drawn in to the wall in a curve.
        for (i, e) in [-6, -20].into_iter().enumerate() {
            if self.out + e < 4 {
                continue;
            }
            let y = first - SLAB - 8 * (i as i16 + 1);
            b.put(self.band(p.trim, [y, y + 8], e).fine().seen(0b111));
        }
        for (n, pair) in floors.windows(2).enumerate() {
            let [low, top] = [pair[0], pair[1]];
            let ceiling = top - SLAB;
            b.put(self.band(p.trim, [low - SLAB, low], 0).seen(NEAR));
            // The belt at each floor: a fascia, and a moulding over it.
            b.put(self.band(p.trim, [low - 8, low + 1], 2).fine());
            b.put(self.band(p.trim, [low - 1, low + 2], 5).fine().seen(0b111));
            b.put(self.band(p.shade, [low - 5, low - 3], 3).fine().seen(NEAREST));
            // The room runs out into it.
            b.put(Solid::new(p.floor, [-s, s], [low - 4, low], [-self.out, WALL]).form(CANT, self.out, 0).seen(NEAR));
            b.put(self.band(0, [low, low + 4], -4).fine().seen(NEAR));
            b.cut([-s + 10, s - 10], [low, ceiling], [-2, WALL + 1]);
            // Its opening is lined, and cased on the room's side.
            for (x, room) in [(-s + 10, -s + 5), (s - 12, s - 10)] {
                b.put(Solid::new(p.trim, [x, x + 2], [low, ceiling], [-6, WALL + 1]).fine().seen(NEAR));
                b.put(Solid::new(p.trim, [room, room + 5], [low, ceiling], [WALL, WALL + 2]).fine().seen(NEAREST));
            }
            b.wall(p.trim, [-flat, flat], [low, ceiling], [-self.out, -self.out + WALL], NEAR, 3);
            let mid = f32::from(s + flat) * 0.5;
            let half = self.cheek() / 2;
            for (a, turn) in [(-mid, 7), (mid, 1)] {
                b.at(a, 0.0, -f32::from(self.out) * 0.5, turn, |b| b.wall(p.trim, [-half, half], [low, ceiling], [0, WALL], NEAR, 3));
            }
            let (wide, narrow) = ((flat * 2 - 14).min(40), (self.cheek() - 22).min(30));
            let front = window(b, p, wide, high, dress(n, 0));
            b.stand(front, 0.0, f32::from(low + sill), -f32::from(self.out), 0, false);
            let apron = panel(b, p.trim, p.accent, wide, sill - 13);
            b.stand(apron, 0.0, f32::from(low + 3), -f32::from(self.out), 0, false);
            for (i, (a, turn)) in [(-mid, 7), (mid, 1)].into_iter().enumerate() {
                let side = window(b, p, narrow, high, dress(n, 1 + i));
                b.stand(side, a, f32::from(low + sill), -f32::from(self.out) * 0.5, turn, false);
                let apron = panel(b, p.trim, p.accent, narrow, sill - 13);
                b.stand(apron, a, f32::from(low + 3), -f32::from(self.out) * 0.5, turn, false);
            }
        }
    }

    /// The main cornice, carried round it: see `cornice`.
    pub fn cornice(&self, b: &mut Builder, p: &Paint, top: i16) {
        for (kind, y, e, levels) in profile(p) {
            b.put(self.band(kind, [top + y[0], top + y[1]], e).fine().seen(levels));
        }
        let flat = self.w / 2 - self.out;
        let bracket = bracket(b, p);
        for a in [-flat + 4, 0, flat - 4] {
            b.stand(bracket, f32::from(a), f32::from(top), -f32::from(self.out), 0, false);
        }
        let mid = f32::from(self.w / 2 + flat) * 0.5;
        for (a, turn) in [(-mid, 7), (mid, 1)] {
            b.stand(bracket, a, f32::from(top), -f32::from(self.out) * 0.5, turn, false);
        }
    }

    /// Minimal flat metal coping carried cleanly around a canted bay when `RoofOverride::Flat` is active.
    pub fn flat_coping(&self, b: &mut Builder, p: &Paint, wall_kind: Kind, roof: i16, top: i16) {
        if top > roof + 3 {
            b.put(self.band(wall_kind, [roof, top - 3], 0).seen(ALL));
        }
        b.put(self.band(p.trim, [top - 3, top], 2).fine().seen(ALL));
        b.put(self.band(p.shade, [top - 5, top - 3], 1).fine().seen(0b11));
    }

    /// Masonry parapet and thin stone coping carried around a canted bay when `RoofOverride::Parapet` is active.
    pub fn parapet_cap(&self, b: &mut Builder, p: &Paint, wall_kind: Kind, roof: i16, top: i16) {
        let coping = kind(CONCRETE, grey(3));
        if top > roof + 3 {
            b.put(self.band(wall_kind, [roof, top - 3], 0).seen(ALL));
        }
        b.put(self.band(p.trim, [top - 10, top - 7], 2).fine().seen(0b111));
        b.put(self.band(coping, [top - 3, top], 3).fine().seen(ALL));
    }

    /// Data-driven canted bay builder honoring per-style wall material and [`WindowOverride`].
    #[allow(clippy::too_many_arguments)]
    pub fn build_custom(
        &self,
        b: &mut Builder,
        p: &Paint,
        floors: &[i16],
        sill: i16,
        high: i16,
        wall_kind: Kind,
        win_fn: impl Fn(&mut Builder, &Paint, i16, i16, u8) -> u16,
        dress: impl Fn(usize, usize) -> u8,
    ) {
        if floors.len() < 2 {
            return;
        }
        let (s, flat) = (self.w / 2, self.w / 2 - self.out);
        let [Some(&first), Some(&last)] = [floors.first(), floors.last()] else { return };
        b.put(self.band(wall_kind, [first - SLAB, last], 0).seen(FAR));
        let half = self.cheek() / 2;
        for (a, turn) in [(-1.0, 7), (1.0, 1)] {
            b.at(a * f32::from(s + flat) * 0.5, 0.0, -f32::from(self.out) * 0.5, turn, |b| {
                b.lattice([-half, half], [-28, WALL + 2], [first - SLAB - 18, last + 30]);
            });
        }
        for (i, e) in [-6, -20].into_iter().enumerate() {
            if self.out + e < 4 {
                continue;
            }
            let y = first - SLAB - 8 * (i as i16 + 1);
            b.put(self.band(p.trim, [y, y + 8], e).fine().seen(0b111));
        }
        for (n, pair) in floors.windows(2).enumerate() {
            let [low, top] = [pair[0], pair[1]];
            let ceiling = top - SLAB;
            let clear = (ceiling - low).max(60);
            let eff_sill = sill.min((clear - 44).max(16));
            let eff_high = high.min((clear - eff_sill - 10).max(28));
            b.put(self.band(p.trim, [low - SLAB, low], 0).seen(NEAR));
            b.put(self.band(p.trim, [low - 8, low + 1], 2).fine());
            b.put(self.band(p.trim, [low - 1, low + 2], 5).fine().seen(0b111));
            b.put(self.band(p.shade, [low - 5, low - 3], 3).fine().seen(NEAREST));
            b.put(Solid::new(p.floor, [-s, s], [low - 4, low], [-self.out, WALL]).form(CANT, self.out, 0).seen(NEAR));
            b.put(self.band(0, [low, low + 4], -4).fine().seen(NEAR));
            b.cut([-s + 10, s - 10], [low, ceiling], [-2, WALL + 1]);
            for (x, room) in [(-s + 10, -s + 5), (s - 12, s - 10)] {
                b.put(Solid::new(p.trim, [x, x + 2], [low, ceiling], [-6, WALL + 1]).fine().seen(NEAR));
                b.put(Solid::new(p.trim, [room, room + 5], [low, ceiling], [WALL, WALL + 2]).fine().seen(NEAREST));
            }
            b.wall(wall_kind, [-flat, flat], [low, ceiling], [-self.out, -self.out + WALL], NEAR, 3);
            let mid = f32::from(s + flat) * 0.5;
            for (a, turn) in [(-mid, 7), (mid, 1)] {
                b.at(a, 0.0, -f32::from(self.out) * 0.5, turn, |b| {
                    b.wall(wall_kind, [-half, half], [low, ceiling], [0, WALL], NEAR, 3);
                });
            }
            let (wide, narrow) = ((flat * 2 - 14).clamp(24, 64), (self.cheek() - 22).clamp(20, 34));
            let front = win_fn(b, p, wide, eff_high, dress(n, 0));
            b.stand(front, 0.0, f32::from(low + eff_sill), -f32::from(self.out), 0, false);
            if eff_sill >= 16 {
                let apron = panel(b, p.trim, p.accent, wide, (eff_sill - 11).max(8));
                b.stand(apron, 0.0, f32::from(low + 3), -f32::from(self.out), 0, false);
            }
            for (i, (a, turn)) in [(-mid, 7), (mid, 1)].into_iter().enumerate() {
                let side = win_fn(b, p, narrow, eff_high, dress(n, 1 + i));
                b.stand(side, a, f32::from(low + eff_sill), -f32::from(self.out) * 0.5, turn, false);
                if eff_sill >= 16 {
                    let apron = panel(b, p.trim, p.accent, narrow, (eff_sill - 11).max(8));
                    b.stand(apron, a, f32::from(low + 3), -f32::from(self.out) * 0.5, turn, false);
                }
            }
        }
    }
}

/// Rectangular 90-degree San Francisco box/square bay window (`BayOverride::Square`), projecting `out` over the street
/// with axis-aligned front and side return walls (zero diagonal lattices).
#[derive(Clone, Copy)]
pub struct SquareBay {
    pub w: i16,
    pub out: i16,
}

impl SquareBay {
    pub fn band(&self, kind: Kind, y: [i16; 2], e: i16) -> Solid {
        let s = self.w / 2 + e;
        Solid::new(kind, [-s, s], y, [-self.out - e, INTO])
    }

    #[allow(clippy::too_many_arguments)]
    pub fn build(
        &self,
        b: &mut Builder,
        p: &Paint,
        floors: &[i16],
        sill: i16,
        high: i16,
        wall_kind: Kind,
        side_wins: [bool; 2],
        plain: bool,
        front_win: impl Fn(&mut Builder, &Paint, i16, i16, u8) -> u16,
        side_win: impl Fn(&mut Builder, &Paint, i16, i16, u8) -> u16,
        dress: impl Fn(usize, usize) -> u8,
    ) {
        if floors.len() < 2 {
            return;
        }
        let s = self.w / 2;
        let [Some(&first), Some(&last)] = [floors.first(), floors.last()] else { return };
        b.put(self.band(wall_kind, [first - SLAB, last], 0).seen(FAR));
        if !plain {
            // Stepped rectangular corbel base beneath the first bay floor (pre-1930 styles only).
            for (i, e) in [-4, -14].into_iter().enumerate() {
                if self.out + e < 4 {
                    continue;
                }
                let y = first - SLAB - 7 * (i as i16 + 1);
                b.put(self.band(p.trim, [y, y + 7], e).fine().seen(0b111));
            }
        }
        for (n, pair) in floors.windows(2).enumerate() {
            let [low, top] = [pair[0], pair[1]];
            let ceiling = top - SLAB;
            let clear = (ceiling - low).max(60);
            let eff_sill = sill.min((clear - 44).max(16));
            let eff_high = high.min((clear - eff_sill - 10).max(28));
            if plain {
                // Clean flush wall-coloured floor slab & soffit with zero projecting trim belts.
                b.put(self.band(wall_kind, [low - SLAB, low], 0).seen(NEAR));
            } else {
                b.put(self.band(p.trim, [low - SLAB, low], 0).seen(NEAR));
                b.put(self.band(p.trim, [low - 6, low + 1], 2).fine());
                b.put(self.band(p.shade, [low - 4, low - 2], 3).fine().seen(NEAREST));
            }
            // Extend interior room floor cleanly into the rectangular bay, inset behind the outer wall cladding
            // so hardwood floor never bleeds a brown stripe across flush `PlainSquare` bay exteriors.
            b.put(Solid::new(p.floor, [-s + WALL, s - WALL], [low - 4, low], [-self.out + WALL, WALL]).seen(NEAR));
            b.cut([-s + WALL, s - WALL], [low, ceiling], [-self.out + WALL, WALL + 1]);
            for (x, room) in [(-s + WALL, -s + 3), (s - WALL - 2, s - WALL)] {
                b.put(Solid::new(p.trim, [x, x + 2], [low, ceiling], [-4, WALL + 1]).fine().seen(NEAR));
                b.put(Solid::new(p.trim, [room, room + 5], [low, ceiling], [WALL, WALL + 2]).fine().seen(NEAREST));
            }
            // Crisp front wall and left/right 90-degree return walls spanning `o in [-self.out, 0]`:
            // turn=6 maps `(la, lo) -> (-s + lo, -la)` so `la in [0, self.out]` covers `o in [-self.out, 0]`;
            // turn=2 maps `(la, lo) -> (+s - lo, +la)` so `la in [-self.out, 0]` covers `o in [-self.out, 0]`.
            b.wall(wall_kind, [-s, s], [low, ceiling], [-self.out, -self.out + WALL], NEAR, 3);
            b.at(-f32::from(s), 0.0, 0.0, 6, |b| {
                b.wall(wall_kind, [0, self.out], [low, ceiling], [0, WALL], NEAR, 3);
            });
            b.at(f32::from(s), 0.0, 0.0, 2, |b| {
                b.wall(wall_kind, [-self.out, 0], [low, ceiling], [0, WALL], NEAR, 3);
            });
            // Front bay window (can be wide grouped/ribbon or paired sash).
            let fw = (self.w - 22).clamp(36, 96) & !1;
            let front = front_win(b, p, fw, eff_high, dress(n, 0));
            b.stand(front, 0.0, f32::from(low + eff_sill), -f32::from(self.out), 0, false);
            if !plain && eff_sill >= 16 {
                let apron = panel(b, p.trim, p.accent, fw.min(self.w - 24), (eff_sill - 11).max(8));
                b.stand(apron, 0.0, f32::from(low + 3), -f32::from(self.out), 0, false);
            }
            // Side return sash windows when projection depth leaves clean piers and the cheek is clear of a party wall.
            if self.out >= 28 {
                let sw = (self.out - 14).clamp(16, 24) & !1;
                if side_wins[0] {
                    let left_w = side_win(b, p, sw, eff_high, dress(n, 1));
                    b.at(-f32::from(s), f32::from(low + eff_sill), -f32::from(self.out) * 0.5, 6, |b| {
                        b.stand(left_w, 0.0, 0.0, 0.0, 0, false);
                    });
                }
                if side_wins[1] {
                    let right_w = side_win(b, p, sw, eff_high, dress(n, 2));
                    b.at(f32::from(s), f32::from(low + eff_sill), -f32::from(self.out) * 0.5, 2, |b| {
                        b.stand(right_w, 0.0, 0.0, 0.0, 0, false);
                    });
                }
            }
        }
    }

    pub fn cornice(&self, b: &mut Builder, p: &Paint, wall_kind: Kind, roof: i16, top: i16) {
        if top > roof {
            b.put(self.band(wall_kind, [roof, top], 0).seen(ALL));
        }
        for (kind, y, e, levels) in profile(p) {
            b.put(self.band(kind, [top + y[0], top + y[1]], e).fine().seen(levels));
        }
        let br = bracket(b, p);
        let s = self.w / 2;
        for a in [-s + 10, 0, s - 10] {
            b.stand(br, f32::from(a), f32::from(top), -f32::from(self.out), 0, false);
        }
    }

    pub fn parapet_cap(&self, b: &mut Builder, p: &Paint, wall_kind: Kind, roof: i16, top: i16) {
        let coping = kind(CONCRETE, grey(3));
        if top > roof + 3 {
            b.put(self.band(wall_kind, [roof, top - 3], 0).seen(ALL));
        }
        b.put(self.band(p.trim, [top - 10, top - 7], 2).fine().seen(0b111));
        b.put(self.band(coping, [top - 3, top], 3).fine().seen(ALL));
    }

    pub fn flat_coping(&self, b: &mut Builder, p: &Paint, wall_kind: Kind, roof: i16, top: i16) {
        if top > roof + 3 {
            b.put(self.band(wall_kind, [roof, top - 3], 0).seen(ALL));
        }
        b.put(self.band(p.trim, [top - 3, top], 2).fine().seen(ALL));
        b.put(self.band(p.shade, [top - 5, top - 3], 1).fine().seen(0b11));
    }

    /// Plain flush wall-coloured parapet cap for post-1930 square bays (zero heavy cornice or protruding trim lip).
    pub fn plain_cap(&self, b: &mut Builder, wall_kind: Kind, roof: i16, top: i16) {
        let cap_top = top.max(roof + 4);
        b.put(self.band(wall_kind, [roof, cap_top], 0).seen(ALL));
    }
}

/// Curved semicircular/elliptical San Francisco bow bay window (`BayExtra::Round`), built strictly in `o <= INTO`
/// via the [`BOW`] half-ellipse primitive with curved floor slabs, mouldings, and three arc-arranged windows.
#[derive(Clone, Copy)]
pub struct RoundBay {
    pub w: i16,
    pub out: i16,
}

impl RoundBay {
    pub fn band(&self, kind: Kind, y: [i16; 2], e: i16) -> Solid {
        let s = (self.w / 2 + e).max(12);
        let out = (self.out + e).max(8);
        Solid::new(kind, [-s, s], y, [-out, INTO]).form(BOW, 0, 0)
    }

    fn shell(&self, kind: Kind, y: [i16; 2]) -> Solid {
        let s = (self.w / 2).max(16);
        Solid::new(kind, [-s, s], y, [-self.out, INTO]).form(BOW, WALL, 0)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn build(
        &self,
        b: &mut Builder,
        p: &Paint,
        floors: &[i16],
        sill: i16,
        high: i16,
        wall_kind: Kind,
        win_fn: impl Fn(&mut Builder, &Paint, i16, i16, u8) -> u16,
        dress: impl Fn(usize, usize) -> u8,
    ) {
        if floors.len() < 2 {
            return;
        }
        let s = self.w / 2;
        let [Some(&first), Some(&last)] = [floors.first(), floors.last()] else { return };
        b.put(self.band(wall_kind, [first - SLAB, last], 0).seen(FAR));
        // Angled lattices for the curved shoulder windows so diagonal sash bars render crisply.
        let side_a = f32::from(s) * 0.62;
        let side_o = -f32::from(self.out) * 0.62;
        let cheek_half = (self.out * 3 / 4).clamp(18, 28);
        for (a, turn) in [(-side_a, 7u8), (side_a, 1)] {
            b.at(a, 0.0, side_o, turn, |b| {
                b.lattice([-cheek_half, cheek_half], [-18, WALL + 4], [first - SLAB - 18, last + 30]);
            });
        }
        // Stepped curved corbel bowl supporting the bow bay from beneath.
        for (i, e) in [-4, -14, -24].into_iter().enumerate() {
            let y = first - SLAB - 6 * (i as i16 + 1);
            b.put(self.band(p.trim, [y, y + 6], e).fine().seen(0b111));
        }
        for (n, pair) in floors.windows(2).enumerate() {
            let [low, top] = [pair[0], pair[1]];
            let ceiling = top - SLAB;
            let clear = (ceiling - low).max(60);
            let eff_sill = sill.min((clear - 44).max(16));
            let eff_high = high.min((clear - eff_sill - 10).max(28));
            b.put(self.band(p.trim, [low - SLAB, low], 0).seen(NEAR));
            b.put(self.band(p.trim, [low - 7, low + 1], 2).fine());
            b.put(self.band(p.trim, [low - 1, low + 2], 4).fine().seen(0b111));
            b.put(self.band(p.shade, [low - 5, low - 3], 3).fine().seen(NEAREST));
            // Extend interior hardwood floor into the bow and open the main wall cleanly.
            b.put(Solid::new(p.floor, [-s, s], [low - 4, low], [-self.out, WALL]).form(BOW, 0, 0).seen(NEAR));
            b.cut([-s + 10, s - 10], [low, ceiling], [-2, WALL + 1]);
            for (x, room) in [(-s + 10, -s + 5), (s - 12, s - 10)] {
                b.put(Solid::new(p.trim, [x, x + 2], [low, ceiling], [-6, WALL + 1]).fine().seen(NEAR));
                b.put(Solid::new(p.trim, [room, room + 5], [low, ceiling], [WALL, WALL + 2]).fine().seen(NEAREST));
            }
            // Curved hollow masonry/wood shell (`WALL` thick) + three arc-arranged windows.
            b.put(self.shell(wall_kind, [low, ceiling]).seen(NEAR));
            let front_w = (self.w / 3 - 4).clamp(24, 38) & !1;
            let side_w = (self.w / 4 - 4).clamp(20, 28) & !1;
            let front = win_fn(b, p, front_w, eff_high, dress(n, 0));
            b.stand(front, 0.0, f32::from(low + eff_sill), -f32::from(self.out), 0, false);
            for (i, (a, turn)) in [(-side_a, 7u8), (side_a, 1)].into_iter().enumerate() {
                let side = win_fn(b, p, side_w, eff_high, dress(n, 1 + i));
                b.stand(side, a, f32::from(low + eff_sill), side_o, turn, false);
            }
        }
    }

    pub fn cornice(&self, b: &mut Builder, p: &Paint, wall_kind: Kind, roof: i16, top: i16) {
        if top > roof {
            b.put(self.band(wall_kind, [roof, top], 0).seen(ALL));
        }
        for (kind, y, e, levels) in profile(p) {
            b.put(self.band(kind, [top + y[0], top + y[1]], e).fine().seen(levels));
        }
        let br = bracket(b, p);
        b.stand(br, 0.0, f32::from(top), -f32::from(self.out), 0, false);
        let side_a = f32::from(self.w / 2) * 0.62;
        let side_o = -f32::from(self.out) * 0.62;
        for (a, turn) in [(-side_a, 7u8), (side_a, 1)] {
            b.stand(br, a, f32::from(top), side_o, turn, false);
        }
    }

    pub fn parapet_cap(&self, b: &mut Builder, p: &Paint, wall_kind: Kind, roof: i16, top: i16) {
        let coping = kind(CONCRETE, grey(3));
        if top > roof + 3 {
            b.put(self.band(wall_kind, [roof, top - 3], 0).seen(ALL));
        }
        b.put(self.band(p.trim, [top - 10, top - 7], 2).fine().seen(0b111));
        b.put(self.band(coping, [top - 3, top], 3).fine().seen(ALL));
    }

    pub fn flat_coping(&self, b: &mut Builder, p: &Paint, wall_kind: Kind, roof: i16, top: i16) {
        if top > roof + 3 {
            b.put(self.band(wall_kind, [roof, top - 3], 0).seen(ALL));
        }
        b.put(self.band(p.trim, [top - 3, top], 2).fine().seen(ALL));
        b.put(self.band(p.shade, [top - 5, top - 3], 1).fine().seen(0b11));
    }
}

/// The main cornice's bands, from its foot up: kind, heights from its top, how far out, and in which cell sizes.
pub fn profile(p: &Paint) -> [(Kind, [i16; 2], i16, u8); 8] {
    let cs = super::tuning::active().cornice_out_scale;
    let s = |e: i16| HouseTuning::scale_i16(e, cs, 1, 52);
    [
        (p.trim, [-46, -42], s(4), ALL),
        (p.trim, [-42, -20], s(1), ALL),
        (p.accent, [-39, -24], s(2), 0b11),
        (p.trim, [-20, -17], s(5), 0b11),
        (p.shade, [-17, -15], s(8), 0b11),
        (p.trim, [-15, -8], s(20), ALL),
        (p.trim, [-8, -4], s(23), 0b111),
        (p.trim, [-4, 0], s(26), ALL),
    ]
}

/// A scroll bracket under the main cornice, hung from the top at y = 0.
pub fn bracket(b: &mut Builder, p: &Paint) -> u16 {
    let p = *p;
    b.part(format!("bracket {}", p.trim), |b| {
        b.put(Solid::new(p.trim, [-3, 3], [-22, -15], [-18, 0]).fine().seen(0b111));
        b.put(Solid::new(p.trim, [-3, 3], [-30, -22], [-11, 0]).fine().seen(0b111));
        b.put(Solid::new(p.trim, [-3, 3], [-38, -30], [-6, 0]).fine().seen(0b11));
        b.put(Solid::new(p.shade, [-1, 1], [-36, -17], [-19, 0]).fine().seen(NEAREST));
        b.put(Solid::new(p.trim, [-4, 4], [-17, -15], [-19, 0]).fine().seen(NEAREST));
    })
}

/// A prominent deep scrolled corner/bay-framing corbel bracket (`ORN2_BRACKET`).
pub fn corbel_bracket(b: &mut Builder, p: &Paint) -> u16 {
    let p = *p;
    b.part(format!("corbel {} {}", p.trim, p.shade), |b| {
        b.put(Solid::new(p.trim, [-5, 5], [-24, -14], [-22, 0]).fine().seen(0b111));
        b.put(Solid::new(p.trim, [-4, 4], [-34, -24], [-14, 0]).fine().seen(0b111));
        b.put(Solid::new(p.trim, [-4, 4], [-44, -34], [-8, 0]).fine().seen(0b11));
        b.put(Solid::new(p.shade, [-2, 2], [-42, -16], [-23, 0]).fine().seen(NEAREST));
        b.put(Solid::new(p.trim, [-6, 6], [-16, -13], [-24, 0]).fine().seen(0b111));
    })
}

/// Bracketed eave frieze band under a flat or parapet roofline (`ORN2_BRACKET`).
pub fn eave_brackets(b: &mut Builder, p: &Paint, a: [i16; 2], top: i16) {
    let long = a[1] - a[0];
    if long < 36 {
        return;
    }
    b.put(Solid::new(p.trim, a, [top - 14, top - 8], [-12, INTO]).fine().seen(0b111));
    b.put(Solid::new(p.shade, a, [top - 16, top - 14], [-9, INTO]).fine().seen(0b11));
    let br = bracket(b, p);
    let n = (long / 32).max(2);
    for i in 0..n {
        let x = f32::from(a[0]) + (f32::from(i) + 0.5) * f32::from(long) / f32::from(n);
        b.stand(br, x, f32::from(top + 2), 0.0, 0, false);
    }
}

/// Sidewalk / entry masonry planter box with trimmed greenery (`ORN2_PLANT`, strictly outside doorway walk path).
pub fn entry_planter(b: &mut Builder, p: &Paint, seed: u32) -> u16 {
    let pot = kind(CONCRETE, grey(5));
    let rim = p.trim;
    let soil = kind(ROCK, colour(1, 9));
    let g0 = kind(LEAVES, colour(7, 5));
    let g1 = kind(LEAVES, colour(7, 7));
    let variant = seed & 1;
    b.thing(format!("entry planter {variant} {rim}"), |b| {
        b.put(Solid::new(pot, [-7, 7], [-12, 16], [-7, 7]).fine().seen(0b111));
        b.put(Solid::new(rim, [-8, 8], [14, 17], [-8, 8]).fine().seen(0b111));
        b.put(Solid::new(soil, [-6, 6], [15, 17], [-6, 6]).fine().seen(NEAREST));
        // Sculpted boxwood / bay-laurel shrub clusters above the planter rim.
        if variant == 0 {
            b.put(Solid::new(g0, [-9, 9], [17, 34], [-9, 9]).form(ROUND, 0, 20).fine().seen(0b111));
            b.put(Solid::new(g1, [-7, 7], [28, 42], [-7, 7]).form(ROUND, 0, 40).fine().seen(0b111));
        } else {
            b.put(Solid::new(g1, [-8, 8], [17, 31], [-8, 8]).form(ROUND, 0, 15).fine().seen(0b111));
            b.put(Solid::new(g0, [-10, 4], [24, 38], [-6, 8]).form(ROUND, 0, 35).fine().seen(0b111));
            b.put(Solid::new(g0, [-3, 10], [26, 40], [-8, 6]).form(ROUND, 0, 35).fine().seen(0b111));
        }
    })
}

/// The main cornice along the wall at o = 0 from `a[0]` to `a[1]`, its top at `top`.
pub fn cornice(b: &mut Builder, p: &Paint, a: [i16; 2], top: i16) {
    for (kind, y, e, levels) in profile(p) {
        b.put(Solid::new(kind, a, [top + y[0], top + y[1]], [-e, INTO]).fine().seen(levels));
    }
    // Dentils, then a bracket every 60 cm.
    let long = a[1] - a[0];
    b.put(Solid::new(p.trim, [a[0], a[0] + 6], [top - 21, top - 15], [-10, 0]).fine().seen(0b11).row(long / 12, 12, 0));
    let bracket = bracket(b, p);
    let n = (long / 30).max(1);
    for i in 0..n {
        b.stand(bracket, f32::from(a[0]) + (f32::from(i) + 0.5) * f32::from(long) / f32::from(n), f32::from(top), 0.0, 0, false);
    }
}

/// The cornice over a shop front: lower, with a board for its name.
pub fn shop_cornice(b: &mut Builder, p: &Paint, a: [i16; 2], top: i16, board: i16) {
    let bands = [
        (p.shop_light, [-board - 14, -board - 10], 4, ALL),
        (p.shop, [-board - 10, -10], 1, ALL),
        (p.shop_light, [-10, -7], 6, 0b11),
        (p.shop_light, [-7, -2], 12, ALL),
        (p.shop_light, [-2, 0], 15, 0b111),
    ];
    for (kind, y, e, levels) in bands {
        b.put(Solid::new(kind, a, [top + y[0], top + y[1]], [-e, INTO]).fine().seen(levels));
    }
    // The one gilded line, under the name.
    b.put(Solid::new(p.gilt, a, [top - board - 9, top - board - 8], [-2, 0]).fine().seen(0b11));
}

/// A shop window in the wall at o = 0, `w` wide between its posts: the bulkhead down to `foot`, the plate from `sill` to
/// `bar`, and small lights over that up to `head`.
pub fn shop_window(b: &mut Builder, p: &Paint, w: i16, foot: i16, sill: i16, bar: i16, head: i16) -> u16 {
    let p = *p;
    b.thing(format!("shop window {w} {foot} {sill} {bar} {head}"), |b| {
        let s = w / 2;
        b.put(Solid::new(p.shop, [-s, s], [foot, sill], [0, WALL]).fine());
        b.put(Solid::new(0, [-s, s], [sill, head], [-8, WALL + 1]).fine());
        // Panels in the bulkhead.
        let n = (w / 30).max(1);
        let each = w / n;
        let low = (sill - 26).max(foot + 2);
        b.put(Solid::new(p.shop_light, [-s + 3, -s + each - 3], [low, sill - 5], [-2, 0]).fine().seen(0b11).row(n, each, 0));
        b.put(Solid::new(p.shop, [-s + 6, -s + each - 6], [low + 3, sill - 8], [-2, 0]).fine().seen(0b11).row(n, each, 0));
        b.put(Solid::new(p.shop_light, [-s, s], [sill - 3, sill], [-5, WALL]).fine());
        // The plate in its bronze bead.
        for (from, to) in [(sill, bar), (bar + 4, head)] {
            b.put(Solid::new(p.shop, [-s, s], [from, to], [2, 6]).fine().seen(NEAREST));
            b.put(Solid::new(0, [-s + 2, s - 2], [from + 2, to - 2], [2, 6]).fine().seen(NEAREST));
            b.put(Solid::new(PANE, [-s + 2, s - 2], [from + 2, to - 2], [4, 5]).fine().seen(NEAREST));
            b.put(Solid::new(p.shop, [-s, s], [from, to], [2, 6]).fine().seen(0b10));
            b.put(Solid::new(PANE, [-s + 4, s - 4], [from + 2, to - 2], [2, 6]).fine().seen(0b10));
            b.put(Solid::new(DARK, [-s + 4, s - 4], [from + 2, to - 2], [2, WALL + 24]).fine().seen(FAR));
        }
        // (As deep inside as holds a sign.)
        b.put(Solid::new(p.shop_light, [-s, s], [bar, bar + 4], [-2, 16]).fine());
        let lights = ((w - 4) / 13).max(1);
        let step = ((w - 4) / lights).max(1);
        if lights > 1 {
            b.put(Solid::new(p.shop, [-s + 1 + step, -s + 2 + step], [bar + 4, head], [3, 6]).fine().seen(NEAREST).row(lights - 1, step, 0));
        }
        let mid = (bar + 4 + head) / 2;
        b.put(Solid::new(p.shop, [-s + 2, s - 2], [mid, mid + 1], [3, 6]).fine().seen(NEAREST));
    })
}

/// The post between two shop windows, from `foot` to `head`.
pub fn post(b: &mut Builder, p: &Paint, w: i16, foot: i16, sill: i16, head: i16) -> u16 {
    let p = *p;
    b.part(format!("post {w} {foot} {sill} {head}"), |b| {
        let s = w / 2;
        b.put(Solid::new(p.shop, [-s, s], [foot, head], [-3, WALL]).fine());
        b.put(Solid::new(p.shop_light, [-s - 1, s + 1], [sill - 6, sill + 1], [-5, 0]).fine().seen(0b11));
        b.put(Solid::new(p.shop_light, [-s - 1, s + 1], [head - 9, head], [-6, 0]).fine());
        b.put(Solid::new(p.shop_light, [-s - 1, s + 1], [head - 14, head - 12], [-5, 0]).fine().seen(NEAREST));
        b.put(Solid::new(p.shop_light, [-s + 2, -s + 3], [sill + 5, head - 17], [-4, -3]).fine().seen(NEAREST).row((w - 4) / 3 + 1, 3, 0));
    })
}

/// How far an awning stands out and its hem hangs under its top line. Whole cells both, or its soffit is no cell thick.
pub(super) const OUT: i16 = 40;
pub const DROP: i16 = 24;
/// Cloth on a light frame.
const AWNING_KG: u16 = 12;

/// A striped awning at the middle of its top line, on the rail (`bar`) it is screwed to. Its cloth and its iron are a mesh
/// (`crate::fittings`); all it has of cells is a level soffit a cell thick, just over the hem and a cell in from its sides
/// and its front, where the cloth hides it. That keeps the sun and the rain off who stands under it.
pub fn awning(b: &mut Builder, p: &Paint, w: i16, seed: u32) {
    let w = (w + 2) / 4 * 4;
    let (s, cloth, iron) = (w / 2, p.cloth, p.iron);
    b.fitting(0.0, 0.0, 0.0, Fitting {
        form: 1, proxy: Proxy::Enclosed, size: [w, DROP, OUT], kinds: [cloth[0], cloth[1], iron], anchor: [-w / 8, -1, w / 8, 0],
        mass: AWNING_KG, ..hung(Sort::Awning, seed)
    });
    let soffit = b.thing(format!("soffit {w} {}", cloth[0]), |b| {
        b.put(Solid::new(cloth[0], [4 - s, s - 4], [4 - DROP, 8 - DROP], [4 - OUT, 0]).seen(NEAREST));
        // Of cells twice as wide one lies wholly in it only if it is as thick as they are.
        b.put(Solid::new(cloth[0], [8 - s, s - 8], [4 - DROP, 12 - DROP], [12 - OUT, 0]).seen(NEAR & !NEAREST));
    });
    b.stand(soffit, 0.0, 0.0, 0.0, 0, false);
}

/// A board with a name on it, `h` high, its top line at (a, y, o) on the wall behind it, or on the rail that it hangs from.
/// It is `lit` where there is somebody of an evening to read it.
pub fn name_board(b: &mut Builder, [a, y, o]: [i16; 3], [w, h]: [i16; 2], [board, letters, rim]: [Kind; 3], name: &str, [hangs, lit]: [bool; 2], seed: u32) {
    let anchor = if hangs { [-w / 8, 0, w / 8, 1] } else { [-w / 8, -h / 4, w / 8, 0] };
    b.fitting(f32::from(a), f32::from(y), f32::from(o), Fitting {
        size: [w, h, 2], kinds: [board, letters, rim], text: Some(name.into()), anchor, lit,
        // Inch boards, 12 kg to the square metre.
        mass: (i32::from(w) * i32::from(h) * 12 / 1600).clamp(1, 200) as u16, ..hung(Sort::Fascia, seed)
    });
}

/// How wide a board is for `name` in letters `h` high, five wide to seven high and as far apart as a stroke is thick.
pub fn board_width(name: &str, h: i16) -> i16 {
    (name.chars().count() as i16 * 6 * h / 7 + h) / 4 * 4
}

fn hung(sort: Sort, seed: u32) -> Fitting {
    Fitting { sort, form: 0, proxy: Proxy::None, at: [0.0; 3], turn: 0, size: [0; 3], kinds: [0; 3], text: None, anchor: [0; 4], mass: 1, lit: false, seed }
}

/// A panelled street door `w` wide and `h` high in the wall at o = 0, with glass in its upper half and a light over it. Its
/// leaves stand open to the room, folded back to the sides: a house is walked into.
pub fn street_door(b: &mut Builder, p: &Paint, w: i16, h: i16, leaves: i16) -> u16 {
    let p = *p;
    b.thing(format!("street door {w} {h} {leaves} {}", p.door), |b| {
        let s = w / 2;
        b.put(Solid::new(0, [-s, s], [0, h + 18], [-6, WALL + 1]).fine());
        for x in [-s, s - 3] {
            b.put(Solid::new(p.shop, [x, x + 3], [0, h + 18], [0, WALL]).fine());
        }
        b.put(Solid::new(p.shop, [-s, s], [h, h + 3], [0, WALL]).fine());
        b.put(Solid::new(p.shop, [-s, s], [h + 15, h + 18], [0, WALL]).fine());
        b.put(Solid::new(PANE, [-s + 3, s - 3], [h + 3, h + 15], [3, 5]).fine().seen(NEAR));
        b.put(Solid::new(DARK, [-s + 3, s - 3], [0, h + 15], [3, WALL + 24]).fine().seen(FAR));
        let leaf = (w - 6) / leaves;
        for i in 0..leaves {
            // The leaf's thickness, and its face to the way in.
            let (x, face) = if i == 0 { (-s, -s + 3) } else { (s - 3, s - 4) };
            let (from, to) = (WALL - 2, WALL - 2 + leaf);
            b.put(Solid::new(p.door, [x, x + 3], [0, h], [from, to]).fine().seen(NEAR));
            b.put(Solid::new(0, [x, x + 3], [32, h - 6], [from + 5, to - 5]).fine().seen(NEAR));
            b.put(Solid::new(PANE, [x + 1, x + 2], [32, h - 6], [from + 5, to - 5]).fine().seen(NEAREST));
            b.put(Solid::new(p.shop_light, [face, face + 1], [6, 24], [from + 5, to - 5]).fine().seen(NEAREST));
            b.put(Solid::new(p.door, [face, face + 1], [8, 22], [from + 7, to - 7]).fine().seen(NEAREST));
            // A brass kick plate and a pull.
            b.put(Solid::new(p.gold, [face, face + 1], [1, 5], [from + 2, to - 2]).fine().seen(NEAREST));
            b.put(Solid::new(p.gold, [face.min(face * 2 - x - 1), face.max(face * 2 - x - 1) + 1], [36, 50], [to - 5, to - 3]).fine().seen(NEAREST));
        }
        // The brass sill.
        b.put(Solid::new(p.gold, [-s + 3, s - 3], [0, 1], [0, 4]).fine().seen(NEAREST));
    })
}

/// Deep-recessed tall commercial sash window (single or paired) with flat stone lintel and sill (`BrickCommercial`).
pub fn recessed_sash_window(b: &mut Builder, p: &Paint, w: i16, h: i16, paired: bool, dress: u8) -> u16 {
    let p = *p;
    b.thing(format!("recessed sash {w} {h} {paired} {dress} {} {}", p.trim, p.sash), |b| {
        let s = w / 2;
        let half = h / 2;
        // Cut deep masonry reveal clean through the wall.
        b.put(Solid::new(0, [-s, s], [0, h], [-4, WALL + 1]).fine());
        // Flat stone lintel with subtle keystone highlight.
        b.put(Solid::new(p.trim, [-s - 5, s + 5], [h, h + 10], [-3, INTO]).fine());
        b.put(Solid::new(p.shade, [-s - 5, s + 5], [h, h + 2], [-4, -3]).fine().seen(NEAREST));
        b.put(Solid::new(p.trim, [-5, 5], [h - 1, h + 12], [-4, INTO]).fine().seen(0b111));
        // Flat projecting stone sill.
        b.put(Solid::new(p.trim, [-s - 5, s + 5], [-5, 0], [-5, INTO]).fine());
        // Deep-set window frame sitting well back in the brick reveal (o = 4..WALL).
        for x in [-s, s - 2] {
            b.put(Solid::new(p.sash, [x, x + 2], [0, h], [4, WALL]).fine().seen(NEAREST));
        }
        b.put(Solid::new(p.sash, [-s, s], [h - 2, h], [4, WALL]).fine().seen(NEAREST));
        b.put(Solid::new(p.sash, [-s, s], [0, 2], [4, WALL]).fine().seen(NEAREST));
        let draw_pane = |b: &mut Builder, x0: i16, x1: i16| {
            for (from, to, o) in [(half, h - 2, 5), (2, half + 2, 6)] {
                b.put(Solid::new(p.sash, [x0, x1], [from, to], [o, o + 2]).fine().seen(NEAREST));
                if x1 - x0 > 6 && to - from > 6 {
                    b.put(Solid::new(0, [x0 + 3, x1 - 3], [from + 3, to - 3], [o, o + 2]).fine().seen(NEAREST));
                    b.put(Solid::new(PANE, [x0 + 3, x1 - 3], [from + 3, to - 3], [o, o + 2]).fine().seen(NEAREST));
                }
            }
        };
        if paired && w >= 60 {
            // Central mullion dividing paired tall double-hung sash lights.
            b.put(Solid::new(p.trim, [-3, 3], [0, h], [1, WALL]).fine());
            draw_pane(b, -s + 2, -3);
            draw_pane(b, 3, s - 2);
        } else {
            draw_pane(b, -s + 2, s - 2);
        }
        // Mid/far LOD representation recessed inside the masonry reveal.
        b.put(Solid::new(p.sash, [-s, s], [0, h], [4, 7]).fine().seen(MID));
        if paired && w >= 60 {
            for [x0, x1] in [[-s + 4, -4], [4, s - 4]] {
                for (from, to) in [(half + 2, h - 5), (5, half - 2)] {
                    b.put(Solid::new(0, [x0, x1], [from, to], [4, 7]).fine().seen(0b10));
                    b.put(Solid::new(PANE, [x0, x1], [from, to], [5, 7]).fine().seen(0b10));
                    b.put(Solid::new(DARK, [x0, x1], [from, to], [4, 7]).fine().seen(0b100));
                }
            }
        } else {
            for (from, to) in [(half + 2, h - 5), (5, half - 2)] {
                b.put(Solid::new(0, [-s + 4, s - 4], [from, to], [4, 7]).fine().seen(0b10));
                b.put(Solid::new(PANE, [-s + 4, s - 4], [from, to], [5, 7]).fine().seen(0b10));
                b.put(Solid::new(DARK, [-s + 4, s - 4], [from, to], [4, 7]).fine().seen(0b100));
            }
        }
        b.put(Solid::new(kind(GLASS, 242 + (dress * 5 + 3) % 6), [-s, s], [0, h], [4, WALL + 24]).fine().seen(0b11000));
        dressing_with_curtain(b, &p, s, h, dress, (s / 3).clamp(5, 12));
    })
}

/// Heavy projecting commercial bracketed cornice along `[a[0], a[1]]` (`BrickCommercial`).
pub fn heavy_cornice(b: &mut Builder, p: &Paint, a: [i16; 2], top: i16) {
    let cs = super::tuning::active().cornice_out_scale;
    let s = |e: i16| HouseTuning::scale_i16(e, cs, 1, 56);
    let bands = [
        (p.trim, [-48, -44], s(5), ALL),
        (p.shade, [-44, -22], s(2), ALL),
        (p.trim, [-22, -18], s(8), 0b11),
        (p.shade, [-18, -15], s(12), 0b11),
        (p.trim, [-15, -7], s(22), ALL),
        (p.trim, [-7, -3], s(26), 0b111),
        (p.trim, [-3, 0], s(28), ALL),
    ];
    for (kind, y, e, levels) in bands {
        b.put(Solid::new(kind, a, [top + y[0], top + y[1]], [-e, INTO]).fine().seen(levels));
    }
    let long = a[1] - a[0];
    if long >= 24 {
        b.put(Solid::new(p.trim, [a[0] + 2, a[0] + 8], [top - 22, top - 16], [-s(12), 0]).fine().seen(0b11).row((long / 14).max(1), 14, 0));
    }
    let br = bracket(b, p);
    let n = (long / 28).max(1);
    for i in 0..n {
        b.stand(br, f32::from(a[0]) + (f32::from(i) + 0.5) * f32::from(long) / f32::from(n), f32::from(top), 0.0, 0, false);
    }
}

/// Wide plate-glass commercial shopfront with tall multi-light transom band and stone bulkhead (`BrickCommercial`).
pub fn commercial_shopfront_ex(
    b: &mut Builder,
    p: &Paint,
    w: i16,
    foot: i16,
    sill: i16,
    bar: i16,
    head: i16,
    backed_transom: bool,
) -> u16 {
    let p = *p;
    b.thing(format!("comm shop {w} {foot} {sill} {bar} {head} {backed_transom} {} {}", p.base, p.shop), |b| {
        let s = w / 2;
        // Flush bulkhead (`[0, WALL]`) matching the wall plane with clean 5 cm (`[-2, 0]`) recessed stone/wood wainscot panels.
        b.put(Solid::new(p.base, [-s, s], [foot, sill], [0, WALL]).fine());
        if sill - foot >= 18 && w >= 24 {
            let n_pan = (w / 36).max(1);
            let each = w / n_pan;
            let low = (sill - 28).max(foot + 4);
            if sill - 6 > low + 4 {
                b.put(Solid::new(p.trim, [-s + 3, -s + each - 3], [low, sill - 5], [-2, 0]).fine().seen(0b11).row(n_pan, each, 0));
                b.put(Solid::new(p.base, [-s + 6, -s + each - 6], [low + 3, sill - 8], [-2, 0]).fine().seen(0b11).row(n_pan, each, 0));
            }
        }
        b.put(Solid::new(p.trim, [-s, s], [sill - 3, sill], [-4, WALL]).fine());
        b.put(Solid::new(0, [-s, s], [sill, head], [-4, WALL + 1]).fine());
        // Cast-iron lintel beam over the transom.
        b.put(Solid::new(p.iron, [-s - 2, s + 2], [head, head + 6], [-2, WALL]).fine());
        // Plate glass and transom glazing recessed cleanly in metal/timber mullions.
        for (is_transom, (from, to)) in [(false, (sill, bar)), (true, (bar + 4, head))] {
            b.put(Solid::new(p.shop, [-s, s], [from, to], [3, 6]).fine().seen(NEAREST));
            if w > 8 && to - from > 6 {
                b.put(Solid::new(0, [-s + 2, s - 2], [from + 2, to - 2], [3, 6]).fine().seen(NEAREST));
                if is_transom && backed_transom {
                    b.put(Solid::new(DARK, [-s + 2, s - 2], [from + 2, to - 2], [6, 8]).fine().seen(NEAR));
                }
                b.put(Solid::new(PANE, [-s + 2, s - 2], [from + 2, to - 2], [4, 6]).fine().seen(NEAREST));
            }
            b.put(Solid::new(p.shop, [-s, s], [from, to], [3, 6]).fine().seen(0b10));
            b.put(Solid::new(PANE, [-s + 3, s - 3], [from + 2, to - 2], [3, 6]).fine().seen(0b10));
            b.put(Solid::new(DARK, [-s + 3, s - 3], [from + 2, to - 2], [3, WALL + 24]).fine().seen(FAR));
        }
        // Transom bar & vertical prism-glass transom mullions.
        b.put(Solid::new(p.iron, [-s, s], [bar, bar + 4], [-2, 10]).fine());
        let lights = ((w - 4) / 14).max(1);
        let step = ((w - 4) / lights).max(1);
        if lights > 1 {
            b.put(Solid::new(p.shop, [-s + 1 + step, -s + 2 + step], [bar + 4, head], [3, 6]).fine().seen(NEAREST).row(lights - 1, step, 0));
        }
        let mid = (bar + 4 + head) / 2;
        b.put(Solid::new(p.shop, [-s + 2, s - 2], [mid, mid + 1], [3, 6]).fine().seen(NEAREST));
    })
}

/// Wrought-iron central fire-escape balconies and diagonal stair rails across upper floors (`BrickCommercial`).
pub fn fire_escape(b: &mut Builder, p: &Paint, floors: &[i16], w: i16) {
    if floors.len() < 2 || w < 48 {
        return;
    }
    let p = *p;
    let landing = b.thing(format!("fire escape landing {w} {}", p.iron), |b| {
        let s = w / 2;
        let out = 22;
        // Steel grating deck and side brackets.
        b.put(Solid::new(p.iron, [-s, s], [-2, 1], [-out, 0]).fine().seen(0b111));
        for x in [-s, s - 2] {
            b.put(Solid::new(p.iron, [x, x + 2], [-14, -2], [-out + 4, 0]).fine().seen(0b11));
            b.put(Solid::new(p.iron, [x, x + 2], [1, 34], [-out, -out + 2]).fine().seen(0b11));
            b.put(Solid::new(p.iron, [x, x + 2], [32, 34], [-out, 0]).fine().seen(0b11));
        }
        // Front handrail & thin vertical pickets.
        b.put(Solid::new(p.iron, [-s, s], [32, 34], [-out, -out + 2]).fine().seen(0b111));
        b.put(Solid::new(p.iron, [-s, s], [16, 17], [-out, -out + 1]).fine().seen(NEAREST));
        let pickets = ((w - 4) / 6).max(1);
        b.put(Solid::new(p.iron, [-s + 2, -s + 3], [1, 32], [-out, -out + 1]).fine().seen(NEAREST).row(pickets, 6, 0));
    });
    for (n, pair) in floors.windows(2).enumerate() {
        let y = pair[0];
        b.stand(landing, 0.0, f32::from(y), 0.0, 0, false);
        if n + 2 < floors.len() {
            let rise = pair[1] - pair[0];
            let s = (w / 2 - 6).max(16);
            let dir = if n % 2 == 0 { 1 } else { -1 };
            let stairs = b.thing(format!("fire escape stair {s} {rise} {dir} {}", p.iron), |b| {
                let (y_start, climb) = if dir > 0 { (2, rise - 2) } else { (rise, -(rise - 2)) };
                b.put(Solid::new(p.iron, [-s, s], [0, y_start], [-18, -14]).form(SLOPE_A, climb, 3).fine().seen(0b11));
                b.put(Solid::new(p.iron, [-s, s], [0, y_start + 24], [-18, -17]).form(SLOPE_A, climb, 2).fine().seen(NEAREST));
            });
            b.stand(stairs, 0.0, f32::from(y), 0.0, 0, false);
        }
    }
}

/// Wide grouped / tripartite window with slim Deco mullions and clean stone sill (`StuccoApartment`).
pub fn grouped_window(b: &mut Builder, p: &Paint, w: i16, h: i16, panes: i16, dress: u8) -> u16 {
    let p = *p;
    let panes = panes.clamp(2, 4);
    b.thing(format!("grouped win {w} {h} {panes} {dress} {} {}", p.trim, p.sash), |b| {
        let s = w / 2;
        b.put(Solid::new(0, [-s, s], [0, h], [-4, WALL + 1]).fine());
        // Flush stucco/stone surround + stepped geometric Deco header band + thin sill.
        b.put(Solid::new(p.trim, [-s - 4, s + 4], [h, h + 6], [-2, INTO]).fine());
        b.put(Solid::new(p.shade, [-s - 2, s + 2], [h + 6, h + 8], [-3, INTO]).fine().seen(0b11));
        b.put(Solid::new(p.trim, [-s - 4, s + 4], [-4, 0], [-4, INTO]).fine());
        // Outer slim dark steel casement frame.
        for x in [-s, s - 2] {
            b.put(Solid::new(p.sash, [x, x + 2], [0, h], [2, WALL]).fine().seen(NEAREST));
        }
        b.put(Solid::new(p.sash, [-s, s], [0, 2], [2, WALL]).fine().seen(NEAREST));
        b.put(Solid::new(p.sash, [-s, s], [h - 2, h], [2, WALL]).fine().seen(NEAREST));
        // Full glass sheet (`2 q` thick to avoid 82° grazing-angle flecks) + horizontal transom muntin + slim dark mullions.
        b.put(Solid::new(PANE, [-s + 2, s - 2], [2, h - 2], [4, 6]).fine().seen(NEAREST));
        let transom = h * 3 / 4;
        b.put(Solid::new(p.sash, [-s + 2, s - 2], [transom, transom + 2], [3, 6]).fine().seen(NEAREST));
        if panes == 3 && w >= 80 {
            let inner = w / 4;
            for x in [-inner - 1, inner] {
                b.put(Solid::new(p.sash, [x, x + 2], [2, h - 2], [3, 6]).fine().seen(0b111));
            }
        } else {
            let step = (w / panes).max(12);
            for i in 1..panes {
                let x = -s + i * step;
                b.put(Solid::new(p.sash, [x - 1, x + 1], [2, h - 2], [3, 6]).fine().seen(0b111));
            }
        }
        // Mid/far LODs.
        b.put(Solid::new(p.sash, [-s, s], [0, h], [2, 6]).fine().seen(MID));
        b.put(Solid::new(PANE, [-s + 3, s - 3], [3, h - 3], [3, 6]).fine().seen(0b10));
        b.put(Solid::new(DARK, [-s + 3, s - 3], [3, h - 3], [2, 6]).fine().seen(0b100));
        b.put(Solid::new(kind(GLASS, 242 + (dress * 5 + 3) % 6), [-s, s], [0, h], [2, WALL + 24]).fine().seen(0b11000));
        dressing_with_curtain(b, &p, s, h, dress, (s / 3).clamp(5, 12));
    })
}

/// Stepped Deco stucco parapet with thin stone coping and zero bracket overhang (`StuccoApartment`).
pub fn stepped_parapet(b: &mut Builder, p: &Paint, a: [i16; 2], roof: i16, base_h: i16, step_h: i16) {
    let long = a[1] - a[0];
    let top = roof + base_h;
    let coping = kind(CONCRETE, grey(3));
    // Flush speed-line groove band near parapet top (projecting at most 2 q).
    b.put(Solid::new(p.trim, a, [top - 10, top - 7], [-2, INTO]).fine().seen(0b111));
    b.put(Solid::new(p.shade, a, [top - 7, top - 5], [-1, INTO]).fine().seen(0b11));
    if long >= 240 && step_h >= 12 {
        let mid_lo = a[0] + long / 5;
        let mid_hi = a[1] - long / 5;
        let ctr_lo = a[0] + long / 3;
        let ctr_hi = a[1] - long / 3;
        let h1 = top + step_h / 2;
        let h2 = top + step_h;
        // Side coping runs.
        b.put(Solid::new(coping, [a[0], mid_lo], [top - 3, top], [-3, WALL + 1]).fine().seen(ALL));
        b.put(Solid::new(coping, [mid_hi, a[1]], [top - 3, top], [-3, WALL + 1]).fine().seen(ALL));
        // Intermediate Deco step.
        b.put(Solid::new(p.body, [mid_lo, mid_hi], [top - 2, h1 - 3], [0, WALL]));
        b.put(Solid::new(coping, [mid_lo, ctr_lo], [h1 - 3, h1], [-3, WALL + 1]).fine().seen(ALL));
        b.put(Solid::new(coping, [ctr_hi, mid_hi], [h1 - 3, h1], [-3, WALL + 1]).fine().seen(ALL));
        // Central Deco crest step.
        b.put(Solid::new(p.body, [ctr_lo, ctr_hi], [h1 - 2, h2 - 3], [0, WALL]));
        b.put(Solid::new(coping, [ctr_lo, ctr_hi], [h2 - 3, h2], [-3, WALL + 1]).fine().seen(ALL));
        // Subtle vertical Deco ribs on the central crest.
        let ribs = ((ctr_hi - ctr_lo - 16) / 14).clamp(1, 9);
        b.put(Solid::new(p.trim, [ctr_lo + 8, ctr_lo + 11], [top - 4, h2 - 5], [-2, 0]).fine().seen(0b11).row(ribs, 14, 0));
    } else {
        b.put(Solid::new(coping, a, [top - 3, top], [-3, WALL + 1]).fine().seen(ALL));
    }
}

/// Recessed formal apartment lobby portal with stepped Deco surround and open glazed double doors (`StuccoApartment`).
pub fn deco_lobby_portal(b: &mut Builder, p: &Paint, at: f32, y: f32, w: i16, h: i16) {
    let p = *p;
    let part = b.thing(format!("deco portal {w} {h} {} {}", p.base, p.trim), |b| {
        let s = w / 2;
        let recess = 20;
        // Cut recessed formal vestibule cleanly open from sidewalk to interior.
        b.put(Solid::new(0, [-s, s], [0, h + 16], [-6, recess + 4]).fine());
        // Terrazzo threshold and alcove floor.
        b.put(Solid::new(kind(CONCRETE, colour(3, 0)), [-s - 8, s + 8], [-12, 0], [-8, recess + 4]).fine());
        // Stepped stone Deco portal surround on outer wall.
        for (off, wide, top_add, out) in [(0, 10, 18, 4), (6, 6, 26, 2)] {
            for x in [-s - off - wide, s + off] {
                b.put(Solid::new(p.trim, [x, x + wide], [0, h + top_add], [-out, WALL]).fine());
            }
            b.put(Solid::new(p.trim, [-s - off - wide, s + off + wide], [h + top_add - 8, h + top_add], [-out, WALL]).fine());
        }
        // Recessed vestibule side cheeks and soffit.
        for x in [-s - 3, s] {
            b.put(Solid::new(p.base, [x, x + 3], [0, h + 16], [0, recess]).fine().seen(NEAR));
        }
        b.put(Solid::new(p.trim, [-s, s], [h, h + 16], [recess - 3, recess]).fine());
        b.put(Solid::new(PANE, [-s + 3, s - 3], [h + 2, h + 13], [recess - 2, recess - 1]).fine().seen(NEAR));
        b.put(Solid::new(DARK, [-s + 3, s - 3], [0, h + 13], [recess - 2, recess + 12]).fine().seen(FAR));
        // Open glazed bronze/steel double doors folded back against the vestibule sides.
        let leaf = (w - 8) / 2;
        for (x, inner) in [(-s, -s + 3), (s - 3, s)] {
            b.put(Solid::new(p.sash, [x, inner], [0, h], [recess, recess + leaf]).fine().seen(NEAR));
            b.put(Solid::new(0, [x, inner], [24, h - 6], [recess + 4, recess + leaf - 4]).fine().seen(NEAR));
            b.put(Solid::new(PANE, [x + 1, x + 2], [24, h - 6], [recess + 4, recess + leaf - 4]).fine().seen(NEAREST));
            b.put(Solid::new(p.gold, [x, inner], [34, 48], [recess + leaf - 5, recess + leaf - 3]).fine().seen(NEAREST));
        }
        // Geometric Deco wall sconces flanking the portal.
        let lamp_glass = kind(LAMP, colour(3, 1));
        for side in [-1i16, 1] {
            let x = side * (s + 14);
            b.put(Solid::new(p.sash, [x - 3, x + 3], [58, 78], [-3, 0]).fine().seen(0b11));
            b.put(Solid::new(lamp_glass, [x - 2, x + 2], [62, 74], [-6, -2]).fine().seen(0b11));
        }
    });
    b.stand(part, at, y, 0.0, 0, false);
    b.lamp(at - f32::from(w) * 0.5 - 14.0, y + 68.0, -8.0, 0.7);
    b.lamp(at + f32::from(w) * 0.5 + 14.0, y + 68.0, -8.0, 0.7);
}

/// Tall narrow Victorian sash window with pronounced ornate trim surround and corbeled hood (`VictorianFlat`).
pub fn victorian_sash_window(b: &mut Builder, p: &Paint, w: i16, h: i16, dress: u8) -> u16 {
    let p = *p;
    b.thing(format!("vic sash {w} {h} {dress} {} {}", p.trim, p.sash), |b| {
        let s = w / 2;
        let half = h / 2;
        b.put(Solid::new(0, [-s, s], [0, h], [-6, WALL + 1]).fine());
        // Pronounced Victorian casing: wide fluted side boards, bracketed hood cap, deep sill & apron.
        for x in [-s - 6, s] {
            b.put(Solid::new(p.trim, [x, x + 6], [-4, h + 4], [-3, 2]).fine().seen(ALL));
            b.put(Solid::new(p.shade, [x + 2, x + 4], [2, h - 1], [-4, -3]).fine().seen(NEAREST));
            // Corbel ear brackets under the hood and sill.
            b.put(Solid::new(p.trim, [x + 1, x + 5], [h + 1, h + 9], [-7, 0]).fine().seen(0b11));
            b.put(Solid::new(p.trim, [x + 1, x + 5], [-12, -4], [-5, 0]).fine().seen(0b11));
        }
        b.put(Solid::new(p.trim, [-s - 7, s + 7], [h, h + 8], [-4, 2]).fine());
        b.put(Solid::new(p.accent, [-s - 4, s + 4], [h + 2, h + 6], [-5, -4]).fine().seen(NEAREST));
        b.put(Solid::new(p.trim, [-s - 9, s + 9], [h + 8, h + 12], [-9, 1]).fine());
        b.put(Solid::new(p.trim, [-s - 8, s + 8], [-4, 0], [-7, INTO]).fine());
        b.put(Solid::new(p.trim, [-s - 5, s + 5], [-11, -4], [-3, 0]).fine().seen(0b11));
        // Double-hung sash frame with vertical mullion bar.
        for x in [-s, s - 2] {
            b.put(Solid::new(p.trim, [x, x + 2], [0, h], [0, WALL]).fine().seen(NEAREST));
        }
        b.put(Solid::new(p.trim, [-s, s], [h - 2, h], [0, WALL]).fine().seen(NEAREST));
        for (from, to, o) in [(half, h - 2, 2), (1, half + 2, 4)] {
            b.put(Solid::new(p.sash, [-s + 2, s - 2], [from, to], [o, o + 2]).fine().seen(NEAREST));
            if w > 12 && to - from > 6 {
                b.put(Solid::new(0, [-s + 4, s - 4], [from + 3, to - 3], [o, o + 2]).fine().seen(NEAREST));
                b.put(Solid::new(PANE, [-s + 4, s - 4], [from + 3, to - 3], [o + 1, o + 2]).fine().seen(NEAREST));
            }
        }
        b.put(Solid::new(p.sash, [-s, s], [0, h], [2, 6]).fine().seen(MID));
        for (from, to) in [(half + 2, h - 5), (5, half - 2)] {
            b.put(Solid::new(0, [-s + 3, s - 3], [from, to], [2, 6]).fine().seen(0b10));
            b.put(Solid::new(PANE, [-s + 3, s - 3], [from, to], [3, 6]).fine().seen(0b10));
            b.put(Solid::new(DARK, [-s + 3, s - 3], [from, to], [2, 6]).fine().seen(0b100));
        }
        b.put(Solid::new(kind(GLASS, 242 + (dress * 5 + 3) % 6), [-s, s], [0, h], [2, WALL + 24]).fine().seen(0b11000));
        dressing_with_curtain(b, &p, s, h, dress, (s / 3).clamp(5, 12));
    })
}

/// Builds a Victorian canted bay window with angled 45-degree returns and tall narrow sash windows (`VictorianFlat`).
pub fn build_victorian_bay(bay: &Bay, b: &mut Builder, p: &Paint, floors: &[i16], sill: i16, high: i16, dress: impl Fn(usize, usize) -> u8) {
    let (s, flat) = (bay.w / 2, bay.w / 2 - bay.out);
    let [Some(&first), Some(&last)] = [floors.first(), floors.last()] else { return };
    b.put(bay.band(p.body, [first - SLAB, last], 0).seen(FAR));
    let half = bay.cheek() / 2;
    for (a, turn) in [(-1.0, 7), (1.0, 1)] {
        b.at(a * f32::from(s + flat) * 0.5, 0.0, -f32::from(bay.out) * 0.5, turn, |b| {
            b.lattice([-half, half], [-28, WALL + 2], [first - SLAB - 18, last + 30]);
        });
    }
    // Ornate corbelled bracket base under the canted bay.
    for (i, e) in [-4, -14, -24].into_iter().enumerate() {
        if bay.out + e < 4 {
            continue;
        }
        let y = first - SLAB - 6 * (i as i16 + 1);
        b.put(bay.band(p.trim, [y, y + 6], e).fine().seen(0b111));
    }
    for (n, pair) in floors.windows(2).enumerate() {
        let [low, top] = [pair[0], pair[1]];
        let ceiling = top - SLAB;
        let clear = (ceiling - low).max(60);
        let eff_sill = sill.min((clear - 44).max(16));
        let eff_high = high.min((clear - eff_sill - 10).max(28));
        b.put(bay.band(p.trim, [low - SLAB, low], 0).seen(NEAR));
        b.put(bay.band(p.trim, [low - 8, low + 1], 2).fine());
        b.put(bay.band(p.trim, [low - 1, low + 2], 5).fine().seen(0b111));
        b.put(bay.band(p.shade, [low - 5, low - 3], 3).fine().seen(NEAREST));
        b.put(Solid::new(p.floor, [-s, s], [low - 4, low], [-bay.out, WALL]).form(CANT, bay.out, 0).seen(NEAR));
        b.put(bay.band(0, [low, low + 4], -4).fine().seen(NEAR));
        b.cut([-s + 10, s - 10], [low, ceiling], [-2, WALL + 1]);
        for (x, room) in [(-s + 10, -s + 5), (s - 12, s - 10)] {
            b.put(Solid::new(p.trim, [x, x + 2], [low, ceiling], [-6, WALL + 1]).fine().seen(NEAR));
            b.put(Solid::new(p.trim, [room, room + 5], [low, ceiling], [WALL, WALL + 2]).fine().seen(NEAREST));
        }
        b.wall(p.body, [-flat, flat], [low, ceiling], [-bay.out, -bay.out + WALL], NEAR, 3);
        let mid = f32::from(s + flat) * 0.5;
        for (a, turn) in [(-mid, 7), (mid, 1)] {
            b.at(a, 0.0, -f32::from(bay.out) * 0.5, turn, |b| {
                b.wall(p.body, [-half, half], [low, ceiling], [0, WALL], NEAR, 3);
            });
        }
        let (wide, narrow) = ((flat * 2 - 14).clamp(24, 52), (bay.cheek() - 22).clamp(20, 32));
        let front = victorian_sash_window(b, p, wide, eff_high, dress(n, 0));
        b.stand(front, 0.0, f32::from(low + eff_sill), -f32::from(bay.out), 0, false);
        let apron = panel(b, p.trim, p.accent, wide + 6, (eff_sill - 10).max(10));
        b.stand(apron, 0.0, f32::from(low + 2), -f32::from(bay.out), 0, false);
        for (i, (a, turn)) in [(-mid, 7), (mid, 1)].into_iter().enumerate() {
            let side = victorian_sash_window(b, p, narrow, eff_high, dress(n, 1 + i));
            b.stand(side, a, f32::from(low + eff_sill), -f32::from(bay.out) * 0.5, turn, false);
            let apron = panel(b, p.trim, p.accent, narrow + 4, (eff_sill - 10).max(10));
            b.stand(apron, a, f32::from(low + 2), -f32::from(bay.out) * 0.5, turn, false);
        }
    }
}

/// Victorian gabled pediment crest crowning the bracketed cornice (`VictorianFlat`).
pub fn gabled_crest(b: &mut Builder, p: &Paint, mid: f32, w: i16, top: i16, peak: i16) {
    let p = *p;
    let half = (w / 2).max(36);
    let crest = b.part(format!("gable crest {half} {peak} {} {}", p.trim, p.accent), |b| {
        // Triangular pediment backing + accent tympanum + bargeboard mouldings.
        b.put(Solid::new(p.trim, [-half, 0], [0, 4], [-14, WALL]).form(SLOPE_A, peak, 0).fine());
        b.put(Solid::new(p.trim, [0, half], [0, 4 + peak], [-14, WALL]).form(SLOPE_A, -peak, 0).fine());
        let inner = (half - 10).max(12);
        let ip = (peak - 8).max(8);
        b.put(Solid::new(p.accent, [-inner, 0], [2, 4], [-15, -13]).form(SLOPE_A, ip, 0).fine().seen(0b11));
        b.put(Solid::new(p.accent, [0, inner], [2, 4 + ip], [-15, -13]).form(SLOPE_A, -ip, 0).fine().seen(0b11));
        // Sloping roof cap and turned peak finial.
        b.put(Solid::new(p.trim, [-half - 6, 0], [4, 8], [-22, WALL]).form(SLOPE_A, peak + 2, 5).fine());
        b.put(Solid::new(p.trim, [0, half + 6], [4, 10 + peak], [-22, WALL]).form(SLOPE_A, -(peak + 2), 5).fine());
        b.put(Solid::new(p.trim, [-3, 3], [peak + 4, peak + 24], [-14, -8]).form(ROUND, 0, 20).fine().seen(0b111));
    });
    b.stand(crest, mid, f32::from(top), 0.0, 0, false);
}

/// Raised Victorian exterior stoop stair leading cleanly from street grade up to a raised parlor door (`VictorianFlat`).
pub fn raised_stoop(b: &mut Builder, p: &Paint, at: f32, street_y: i16, rise: i16, door_w: i16, door_h: i16) {
    let p = *p;
    let steps = (rise / 8).clamp(2, 5);
    let run = 10;
    let total_run = steps * run;
    let part = b.thing(format!("stoop {door_w} {door_h} {rise} {steps} {} {}", p.trim, p.door), |b| {
        let s = door_w / 2;
        let walk_s = s + 4;
        // Cut open headroom through the front wall from street grade up to transom top.
        b.put(Solid::new(0, [-s, s], [rise - 12, rise + door_h + 18], [-total_run - 4, WALL + 6]).fine());
        // Walkable steps rising from `o = -total_run` to `o = 0` (top landing runs `o = 0..WALL + 2`).
        let stone = kind(CONCRETE, grey(5));
        for i in 0..steps {
            let step_top = (i + 1) * rise / steps;
            let o0 = -total_run + i * run;
            let o1 = o0 + run;
            b.put(Solid::new(p.base, [-walk_s, walk_s], [-20, step_top - 2], [o0, o1]).fine());
            b.put(Solid::new(stone, [-walk_s, walk_s], [step_top - 2, step_top], [o0 - 1, o1]).fine());
        }
        // Top landing slab flush with raised parlor floor (`y = rise`).
        b.put(Solid::new(p.base, [-walk_s, walk_s], [-20, rise - 2], [0, WALL + 2]).fine());
        b.put(Solid::new(stone, [-walk_s, walk_s], [rise - 2, rise], [-1, WALL + 2]).fine());
        // Flanking stoop cheek walls, newel posts, and sloped handrails (strictly outside walking width `walk_s`).
        for side in [-1i16, 1] {
            let x0 = if side < 0 { -walk_s - 6 } else { walk_s };
            let x1 = x0 + 6;
            b.put(Solid::new(p.trim, [x0, x1], [-16, rise + 14], [-total_run, 2]).fine());
            b.put(Solid::new(p.trim, [x0 - 1, x1 + 1], [0, 38], [-total_run - 2, -total_run + 6]).fine().seen(0b111));
            b.put(Solid::new(p.door, [x0, x1], [24, 28], [-total_run, 2]).form(SLOPE_O, rise, 4).fine().seen(0b111));
            // Portico columns framing the doorway up to the Victorian porch hood.
            b.put(Solid::new(p.trim, [x0, x1], [rise, rise + door_h + 20], [-8, 2]).fine());
            b.put(Solid::new(p.trim, [x0 - 2, x1 + 2], [rise + door_h + 16, rise + door_h + 22], [-10, 2]).fine().seen(0b11));
        }
        // Victorian bracketed porch hood above the transom.
        let hood_y = rise + door_h + 18;
        b.put(Solid::new(p.trim, [-walk_s - 10, walk_s + 10], [hood_y, hood_y + 8], [-16, 2]).fine());
        b.put(Solid::new(p.accent, [-walk_s - 6, walk_s + 6], [hood_y + 2, hood_y + 6], [-17, -15]).fine().seen(NEAREST));
        b.put(Solid::new(p.trim, [-walk_s - 12, walk_s + 12], [hood_y + 8, hood_y + 12], [-22, 2]).fine());
    });
    b.stand(part, at, f32::from(street_y), 0.0, 0, false);
    // Open panelled Victorian front door at the top of the stoop (`y = street_y + rise`).
    let door = street_door(b, &p, door_w, door_h, 1);
    b.stand(door, at, f32::from(street_y + rise), 0.0, 0, false);
    // Warm porch lamp under the hood.
    b.lamp(at, f32::from(street_y + rise + door_h + 12), -8.0, 0.8);
}

/// Wide horizontal ribbon window band with slim aluminum/steel mullions (`ModernFlat`).
pub fn ribbon_window(b: &mut Builder, p: &Paint, w: i16, h: i16, panes: i16, dress: u8) -> u16 {
    let p = *p;
    let panes = panes.clamp(2, 6);
    b.thing(format!("ribbon win {w} {h} {panes} {dress} {} {}", p.trim, p.sash), |b| {
        let s = w / 2;
        b.put(Solid::new(0, [-s, s], [0, h], [-2, WALL + 1]).fine());
        // Flush sleek anodized metal perimeter frame (zero projecting Victorian mouldings).
        for x in [-s, s - 2] {
            b.put(Solid::new(p.trim, [x, x + 2], [0, h], [0, WALL]).fine());
        }
        b.put(Solid::new(p.trim, [-s, s], [0, 2], [-1, WALL]).fine());
        b.put(Solid::new(p.trim, [-s, s], [h - 2, h], [-1, WALL]).fine());
        // Continuous recessed concrete shadow line above and below the ribbon.
        b.put(Solid::new(p.shade, [-s - 2, s + 2], [-2, 0], [-1, 1]).fine().seen(0b11));
        b.put(Solid::new(p.shade, [-s - 2, s + 2], [h, h + 2], [-1, 1]).fine().seen(0b11));
        // Clear horizontal glass band (`2 q` thick) divided by thin equal steel mullions.
        b.put(Solid::new(PANE, [-s + 2, s - 2], [2, h - 2], [3, 5]).fine().seen(NEAREST));
        let step = (w / panes).max(16);
        for i in 1..panes {
            let x = -s + i * step;
            b.put(Solid::new(p.trim, [x - 1, x + 1], [2, h - 2], [1, 6]).fine().seen(0b111));
        }
        // Horizontal transom/hopper bar in lower third for midcentury proportion.
        let bar = h / 4;
        b.put(Solid::new(p.trim, [-s + 2, s - 2], [bar, bar + 1], [2, 5]).fine().seen(NEAREST));
        // Mid/far LODs.
        b.put(Solid::new(p.trim, [-s, s], [0, h], [1, 5]).fine().seen(MID));
        b.put(Solid::new(PANE, [-s + 2, s - 2], [2, h - 2], [2, 5]).fine().seen(0b10));
        b.put(Solid::new(DARK, [-s + 2, s - 2], [2, h - 2], [1, 5]).fine().seen(0b100));
        b.put(Solid::new(kind(GLASS, 242 + (dress * 5 + 3) % 6), [-s, s], [0, h], [1, WALL + 24]).fine().seen(0b11000));
        dressing_with_curtain(b, &p, s, h, dress, (s / 3).clamp(5, 12));
    })
}

/// Minimal flat-roof metal gravel-stop coping with zero overhang (`ModernFlat`).
pub fn flat_coping(b: &mut Builder, p: &Paint, a: [i16; 2], top: i16) {
    b.put(Solid::new(p.trim, a, [top - 3, top], [-2, WALL + 1]).fine().seen(ALL));
    b.put(Solid::new(p.shade, a, [top - 5, top - 3], [-1, 1]).fine().seen(0b11));
}

/// Sleek midcentury wide overhead garage door with horizontal ribs and top glass strip (`ModernFlat`).
pub fn modern_garage_door(b: &mut Builder, p: &Paint, w: i16, h: i16) -> u16 {
    let p = *p;
    b.part(format!("modern garage {w} {h} {} {}", p.trim, p.accent), |b| {
        let s = w / 2;
        // Clean recessed concrete/steel reveal framing the wide opening flush with floor (`y = 0`).
        b.put(Solid::new(p.trim, [-s - 3, s + 3], [0, h + 3], [-1, WALL]).fine());
        b.put(Solid::new(0, [-s, s], [0, h], [-2, WALL + 1]).fine());
        // Recessed flush overhead door panels.
        b.put(Solid::new(p.accent, [-s, s], [0, h], [4, 7]).fine());
        // Horizontal slatted reveal lines across the wide door (subtle mid-grey wood groove on light doors, dark iron on dark doors).
        let slat_kind = if crate::kinds::material(p.accent) == WOOD { kind(WOOD, grey(5)) } else { p.iron };
        let slats = (h / 14).max(3);
        for j in 1..slats {
            let y = j * (h - 16) / slats;
            b.put(Solid::new(slat_kind, [-s + 2, s - 2], [y, y + 1], [3, 5]).fine().seen(0b11));
        }
        // Sleek horizontal row of frosted top lites.
        let top_lo = h - 14;
        let top_hi = h - 4;
        let n = (w / 28).max(2);
        let each = (w - 8) / n;
        b.put(Solid::new(DARK, [-s + 5, -s + each + 1], [top_lo, top_hi], [3, 5]).fine().seen(0b11).row(n, each, 0));
    })
}

/// Deeply recessed cedar-lined side entrance vestibule for modern SF flats (`ModernFlat`).
pub fn modern_side_entry(b: &mut Builder, p: &Paint, at: f32, y: f32, w: i16, h: i16) {
    let p = *p;
    let part = b.thing(format!("modern entry {w} {h} {} {}", p.door, p.trim), |b| {
        let s = w / 2;
        let recess = 24;
        b.put(Solid::new(0, [-s, s], [0, h + 14], [-4, recess + 4]).fine());
        // Flush concrete threshold slab.
        b.put(Solid::new(kind(CONCRETE, grey(4)), [-s - 4, s + 4], [-12, 0], [-6, recess + 4]).fine());
        // Slim metal portal surround + warm vertical wood-lined alcove walls and soffit.
        for x in [-s - 3, s] {
            b.put(Solid::new(p.trim, [x, x + 3], [0, h + 14], [-1, 2]).fine());
            b.put(Solid::new(p.door, [x, x + 3], [0, h + 12], [2, recess]).fine().seen(NEAR));
        }
        b.put(Solid::new(p.trim, [-s - 3, s + 3], [h + 12, h + 15], [-1, recess]).fine());
        // Transom glass above the door at the back of the alcove.
        b.put(Solid::new(p.trim, [-s, s], [h, h + 12], [recess - 3, recess]).fine());
        b.put(Solid::new(PANE, [-s + 2, s - 2], [h + 2, h + 10], [recess - 2, recess - 1]).fine().seen(NEAR));
        b.put(Solid::new(DARK, [-s + 2, s - 2], [0, h + 10], [recess - 2, recess + 12]).fine().seen(FAR));
        // Open sleek wood-and-glass entry door folded cleanly against the left wall inside.
        let leaf = w - 6;
        b.put(Solid::new(p.door, [-s, -s + 3], [0, h], [recess, recess + leaf]).fine().seen(NEAR));
        b.put(Solid::new(0, [-s, -s + 3], [16, h - 8], [recess + 6, recess + leaf - 6]).fine().seen(NEAR));
        b.put(Solid::new(PANE, [-s + 1, -s + 2], [16, h - 8], [recess + 6, recess + leaf - 6]).fine().seen(NEAREST));
        // Recessed soffit downlight.
        b.put(Solid::new(kind(LAMP, colour(3, 1)), [-4, 4], [h + 10, h + 12], [recess / 2 - 4, recess / 2 + 4]).fine().seen(0b11));
    });
    b.stand(part, at, y, 0.0, 0, false);
    b.lamp(at, y + f32::from(h + 4), 12.0, 0.7);
}

/// Wide low-sill breakable glass café/restaurant shopfront (`HouseTrade::Cafe`): large clear `PANE` glazing
/// in slim dark mullions so dining tables inside are visible from the street and crashable by a car.
pub fn cafe_shopfront_ex(
    b: &mut Builder,
    p: &Paint,
    w: i16,
    foot: i16,
    sill: i16,
    bar: i16,
    head: i16,
    backed_transom: bool,
) -> u16 {
    let p = *p;
    b.thing(format!("cafe shop {w} {foot} {sill} {bar} {head} {backed_transom} {} {}", p.base, p.sash), |b| {
        let s = w / 2;
        // Flush low masonry/wood knee bulkhead matching the wall plane (zero 1 q grazing moiré).
        b.put(Solid::new(p.base, [-s, s], [foot, sill], [0, WALL]).fine());
        b.put(Solid::new(p.door, [-s, s], [sill - 3, sill], [-4, WALL + 2]).fine());
        b.put(Solid::new(0, [-s, s], [sill, head], [-4, WALL + 1]).fine());
        // Slim outer perimeter frame & lintel.
        b.put(Solid::new(p.sash, [-s - 2, s + 2], [head, head + 5], [-2, WALL]).fine());
        for (is_transom, (from, to)) in [(false, (sill, bar)), (true, (bar + 3, head))] {
            b.put(Solid::new(p.sash, [-s, s], [from, to], [3, 6]).fine().seen(NEAREST));
            if w > 8 && to - from > 6 {
                b.put(Solid::new(0, [-s + 2, s - 2], [from + 2, to - 2], [3, 6]).fine().seen(NEAREST));
                if is_transom && backed_transom {
                    b.put(Solid::new(DARK, [-s + 2, s - 2], [from + 2, to - 2], [6, 8]).fine().seen(NEAR));
                }
                b.put(Solid::new(PANE, [-s + 2, s - 2], [from + 2, to - 2], [4, 6]).fine().seen(NEAREST));
            }
            b.put(Solid::new(p.sash, [-s, s], [from, to], [3, 6]).fine().seen(0b10));
            b.put(Solid::new(PANE, [-s + 3, s - 3], [from + 2, to - 2], [3, 6]).fine().seen(0b10));
            b.put(Solid::new(DARK, [-s + 3, s - 3], [from + 2, to - 2], [3, WALL + 24]).fine().seen(FAR));
        }
        // Slim vertical café glazing mullions (2..4 tall bays) + warm bar rail (+ mid transom muntin only if very tall).
        b.put(Solid::new(p.sash, [-s, s], [bar, bar + 3], [-1, 8]).fine());
        if head - bar >= 64 {
            let mid = (bar + 3 + head) / 2;
            b.put(Solid::new(p.sash, [-s + 2, s - 2], [mid, mid + 2], [3, 6]).fine().seen(NEAREST));
        }
        let panes = (w / 46).clamp(1, 4);
        if panes > 1 {
            let step = w / panes;
            for i in 1..panes {
                let x = -s + i * step;
                b.put(Solid::new(p.sash, [x - 1, x + 1], [sill + 1, head - 1], [3, 6]).fine().seen(0b11));
            }
        }
    })
}

/// Deep-recessed segmental-arched masonry sash window (`ORN_ARCHED_LINTELS`, e.g. 1910s SF commercial brick).
pub fn arched_sash_window(b: &mut Builder, p: &Paint, w: i16, h: i16, paired: bool, dress: u8) -> u16 {
    let p = *p;
    b.thing(format!("arched sash {w} {h} {paired} {dress} {} {}", p.trim, p.sash), |b| {
        let s = w / 2;
        let half = h / 2;
        let rise = (w / 4).clamp(10, 18);
        // Cut masonry reveal with segmental arched head cleanly through the exterior face, keeping
        // the interior room plaster opening strictly rectangular (`[0, h]`) so no arch pokes indoors.
        b.put(Solid::new(0, [-s, s], [0, h], [-4, WALL + 1]).fine());
        b.put(Solid::new(0, [-s, s], [h - 2, h + rise / 2], [-4, 7]).form(ARCH, rise, 0).fine());
        // Projecting segmental stone arch hood + keystone strictly on exterior facade face (`o = -5..3`).
        b.put(Solid::new(p.trim, [-s - 6, s + 6], [h - 2, h + rise + 7], [-3, 3]).form(ARCH, rise + 3, 0).fine());
        b.put(Solid::new(0, [-s, s], [h - 2, h + rise / 2], [-4, 4]).form(ARCH, rise, 0).fine());
        b.put(Solid::new(p.trim, [-5, 5], [h + rise / 2 - 2, h + rise + 10], [-5, 3]).fine().seen(0b111));
        b.put(Solid::new(p.trim, [-s - 6, s + 6], [-5, 0], [-5, 3]).fine());
        for x in [-s - 5, s + 1] {
            b.put(Solid::new(p.trim, [x, x + 4], [-10, -5], [-4, 3]).fine().seen(0b11));
        }
        // Deep-set window frame sitting inside the masonry reveal (o = 4..WALL).
        for x in [-s, s - 2] {
            b.put(Solid::new(p.sash, [x, x + 2], [0, h], [4, WALL]).fine().seen(NEAREST));
        }
        b.put(Solid::new(p.sash, [-s, s], [h - 2, h], [4, WALL]).fine().seen(NEAREST));
        b.put(Solid::new(p.sash, [-s, s], [0, 2], [4, WALL]).fine().seen(NEAREST));
        // Glazed upper arched fanlight with dark interior shadow backing so exterior wall body never flecks through.
        b.put(Solid::new(DARK, [-s + 2, s - 2], [h - 2, h + rise / 2], [6, 8]).form(ARCH, rise, 0).fine().seen(NEAR));
        b.put(Solid::new(PANE, [-s + 2, s - 2], [h - 2, h + rise / 2], [4, 6]).form(ARCH, rise, 0).fine().seen(NEAR));
        let draw_pane = |b: &mut Builder, x0: i16, x1: i16| {
            for (from, to, o) in [(half, h - 2, 5), (2, half + 2, 6)] {
                b.put(Solid::new(p.sash, [x0, x1], [from, to], [o, o + 2]).fine().seen(NEAREST));
                if x1 - x0 > 6 && to - from > 6 {
                    b.put(Solid::new(0, [x0 + 3, x1 - 3], [from + 3, to - 3], [o, o + 2]).fine().seen(NEAREST));
                    b.put(Solid::new(PANE, [x0 + 3, x1 - 3], [from + 3, to - 3], [o, o + 2]).fine().seen(NEAREST));
                }
            }
        };
        if paired && w >= 60 {
            b.put(Solid::new(p.trim, [-3, 3], [0, h], [1, WALL]).fine());
            draw_pane(b, -s + 2, -3);
            draw_pane(b, 3, s - 2);
        } else {
            draw_pane(b, -s + 2, s - 2);
        }
        b.put(Solid::new(p.sash, [-s, s], [0, h], [4, 7]).fine().seen(MID));
        b.put(Solid::new(PANE, [-s + 4, s - 4], [4, h - 4], [5, 7]).fine().seen(0b10));
        b.put(Solid::new(DARK, [-s + 4, s - 4], [4, h - 4], [4, 7]).fine().seen(0b100));
        b.put(Solid::new(kind(GLASS, 242 + (dress * 5 + 3) % 6), [-s, s], [0, h], [4, WALL + 24]).fine().seen(0b11000));
        dressing_with_curtain(b, &p, s, h, dress, (s / 3).clamp(5, 12));
    })
}

/// Recessed tiled commercial shopfront entrance pocket (`14 q` deep) framing a walkable street door.
pub fn recessed_shop_entry(b: &mut Builder, p: &Paint, at: f32, y: f32, w: i16, h: i16) {
    let p = *p;
    let recess = 14i16;
    let pocket = b.thing(format!("shop pocket {w} {h} {} {}", p.base, p.shop), |b| {
        let s = w / 2;
        b.put(Solid::new(0, [-s, s], [0, h + 18], [-4, recess + WALL + 2]).fine());
        // Flush tiled vestibule threshold & step base.
        b.put(Solid::new(kind(CONCRETE, colour(3, 1)), [-s - 2, s + 2], [-20, 0], [-6, recess + WALL + 2]).fine());
        // Recessed cheek jambs & soffit lintel.
        for x in [-s - 2, s] {
            b.put(Solid::new(p.shop, [x, x + 2], [0, h + 18], [0, recess + 2]).fine().seen(ALL));
        }
        b.put(Solid::new(p.iron, [-s - 2, s + 2], [h + 18, h + 22], [-2, recess + 2]).fine());
        b.put(Solid::new(p.trim, [-s, s], [h + 16, h + 18], [0, recess + 2]).fine().seen(NEAR));
        // Warm overhead entry soffit lamp.
        b.put(Solid::new(kind(LAMP, colour(3, 1)), [-4, 4], [h + 14, h + 16], [recess / 2 - 4, recess / 2 + 4]).fine().seen(0b11));
    });
    b.stand(pocket, at, y, 0.0, 0, false);
    let door = street_door(b, &p, (w - 4).max(32), h, 1);
    b.stand(door, at, y, f32::from(recess), 0, false);
    b.lamp(at, y + f32::from(h + 6), f32::from(recess / 2), 0.75);
}

/// True full-width 3D peaked front gable roof (`RoofExtra::GablePeak`): full-width triangular gable end walls,
/// raking bracketed bargeboards, full-depth pitched roof planes, and a centered tripartite attic window.
pub fn peaked_gable_roof(b: &mut Builder, p: &Paint, w: i16, d: i16, roof_y: i16, peak_h: i16) {
    let half = w / 2;
    let peak = peak_h.clamp(48, 120);
    // Horizontal eave band across the front wall under the gable triangle.
    b.put(Solid::new(p.trim, [-4, w + 4], [roof_y - 6, roof_y + 2], [-10, INTO]).fine().seen(ALL));
    // Full-width triangular front gable wall (`o = 0..WALL`) and rear gable wall (`o = d - WALL..d`).
    for [o0, o1] in [[0, WALL], [d - WALL, d]] {
        b.put(Solid::new(p.body, [0, half], [roof_y, roof_y + 2], [o0, o1]).form(SLOPE_A, peak, 0).seen(ALL));
        b.put(Solid::new(p.body, [half, w], [roof_y, roof_y + 2 + peak], [o0, o1]).form(SLOPE_A, -peak, 0).seen(ALL));
    }
    // Hollow attic interior void behind the gable walls, capped cleanly by the pitched roof planes (`SLOPE_A`).
    let roof_thick = 10i16;
    b.put(Solid::new(p.roof, [-8, half], [roof_y + 2, roof_y + 2 + roof_thick], [-14, d + 6]).form(SLOPE_A, peak + 2, roof_thick).fine().seen(ALL));
    b.put(Solid::new(p.roof, [half, w + 8], [roof_y + 2, roof_y + 4 + peak + roof_thick], [-14, d + 6]).form(SLOPE_A, -(peak + 2), roof_thick).fine().seen(ALL));
    // Crisp projecting front raking bargeboards & underside dentil brackets framing the gable peak (`o = -16..2`).
    b.put(Solid::new(p.trim, [-10, half], [roof_y, roof_y + 8], [-16, 2]).form(SLOPE_A, peak + 4, 8).fine().seen(ALL));
    b.put(Solid::new(p.trim, [half, w + 10], [roof_y, roof_y + 12 + peak], [-16, 2]).form(SLOPE_A, -(peak + 4), 8).fine().seen(ALL));
    b.put(Solid::new(p.shade, [-6, half], [roof_y - 4, roof_y + 1], [-12, 0]).form(SLOPE_A, peak + 2, 4).fine().seen(0b11));
    b.put(Solid::new(p.shade, [half, w + 6], [roof_y - 4, roof_y + 3 + peak], [-12, 0]).form(SLOPE_A, -(peak + 2), 4).fine().seen(0b11));
    // Periodic raking eave dentil blocks running up both sides of the gable triangle.
    let dentil_n = ((half - 16) / 14).clamp(3, 12);
    for i in 1..=dentil_n {
        let frac = f32::from(i) / f32::from(dentil_n + 1);
        let dx = (frac * f32::from(half - 8)).round() as i16;
        let dy = (frac * f32::from(peak)).round() as i16;
        b.put(Solid::new(p.trim, [dx - 2, dx + 2], [roof_y + dy - 6, roof_y + dy + 1], [-12, -2]).fine().seen(0b11));
        b.put(Solid::new(p.trim, [w - dx - 2, w - dx + 2], [roof_y + dy - 6, roof_y + dy + 1], [-12, -2]).fine().seen(0b11));
    }
    // Ridge board cap running front-to-back along the gable crest.
    b.put(Solid::new(p.trim, [half - 4, half + 4], [roof_y + peak + 4, roof_y + peak + 12], [-16, d + 6]).fine().seen(ALL));
    // Centered white-trimmed tripartite attic window sitting cleanly above the bay caps inside the gable triangle.
    let attic_w = (w / 2 - 20).clamp(64, 124) & !1;
    let attic_h = (peak * 2 / 5).clamp(24, 38);
    let att_y = roof_y + 18;
    if attic_w >= 60 && attic_h >= 24 && att_y + attic_h < roof_y + peak - 10 {
        let s = attic_w / 2;
        // Cut attic opening + crisp white outer casing, projecting sill, 2 vertical white mullions, and transom rail.
        b.put(Solid::new(0, [half - s, half + s], [att_y, att_y + attic_h], [-2, WALL + 1]).fine());
        b.put(Solid::new(p.trim, [half - s - 4, half + s + 4], [att_y - 4, att_y], [-4, WALL]).fine().seen(ALL));
        b.put(Solid::new(p.trim, [half - s - 4, half + s + 4], [att_y + attic_h, att_y + attic_h + 4], [-3, WALL]).fine().seen(ALL));
        b.put(Solid::new(p.trim, [half - s - 4, half - s], [att_y, att_y + attic_h], [-3, WALL]).fine().seen(ALL));
        b.put(Solid::new(p.trim, [half + s, half + s + 4], [att_y, att_y + attic_h], [-3, WALL]).fine().seen(ALL));
        b.put(Solid::new(PANE, [half - s, half + s], [att_y, att_y + attic_h], [4, 6]).fine().seen(NEAR));
        b.put(Solid::new(DARK, [half - s, half + s], [att_y, att_y + attic_h], [5, WALL + 8]).fine().seen(FAR));
        // Two bright vertical tripartite mullions + horizontal mid sash rail + white interior blinds!
        for k in 1..3i16 {
            let mx = half - s + attic_w * k / 3;
            b.put(Solid::new(p.trim, [mx - 2, mx + 2], [att_y, att_y + attic_h], [2, 7]).fine().seen(ALL));
        }
        let mid_y = att_y + attic_h / 2;
        b.put(Solid::new(p.trim, [half - s, half + s], [mid_y - 1, mid_y + 1], [3, 6]).fine().seen(0b111));
        b.put(Solid::new(kind(PLASTER, WHITE), [half - s + 2, half + s - 2], [mid_y + 2, att_y + attic_h - 2], [7, 8]).fine().seen(NEAR));
    }
}

/// Shallow wrought-iron Juliet balcony with corbelled stone sill ledge in front of an upper flat window (`ORN2_BALCONY`).
/// Stands at the window sill (`y = 0`); projects `12 q` (`30 cm`) cleanly within street clearance.
pub fn juliet_balcony(b: &mut Builder, p: &Paint, w: i16) -> u16 {
    let p = *p;
    let bw = (w + 10).clamp(40, 120) & !1;
    b.thing(format!("juliet balcony {bw} {} {}", p.trim, p.iron), |b| {
        let s = bw / 2;
        let out = 12i16;
        // Corbelled stone/trim deck slab immediately under the window sill + twin support corbels.
        b.put(Solid::new(p.trim, [-s - 2, s + 2], [-6, -2], [-out - 1, 2]).fine().seen(0b111));
        b.put(Solid::new(p.shade, [-s, s], [-8, -6], [-out + 1, 1]).fine().seen(0b11));
        for x in [-s + 4, s - 8] {
            b.put(Solid::new(p.trim, [x, x + 4], [-14, -6], [-out + 3, 1]).fine().seen(0b11));
        }
        // Wrought-iron top handrail, bottom rail, corner stanchions, side returns, and slim vertical pickets.
        let rail_h = 26i16;
        b.put(Solid::new(p.iron, [-s, s], [rail_h - 2, rail_h], [-out, -out + 2]).fine().seen(0b111));
        b.put(Solid::new(p.iron, [-s, s], [0, 2], [-out, -out + 2]).fine().seen(0b11));
        for x in [-s, s - 2] {
            b.put(Solid::new(p.iron, [x, x + 2], [-2, rail_h], [-out, -out + 2]).fine().seen(0b111));
            b.put(Solid::new(p.iron, [x, x + 2], [rail_h - 2, rail_h], [-out, 1]).fine().seen(0b11));
            b.put(Solid::new(p.iron, [x, x + 2], [0, 2], [-out, 1]).fine().seen(0b11));
        }
        let pickets = ((bw - 8) / 6).max(2);
        b.put(Solid::new(p.iron, [-s + 4, -s + 5], [2, rail_h - 2], [-out, -out + 1]).fine().seen(NEAREST).row(pickets, 6, 0));
    })
}

/// San Francisco tripartite upper window (`WindowExtra::Tripartite`): wide central sash flanked by two narrower side
/// lights separated by pronounced masonry/wood casing mullions, with optional arched center head.
pub fn tripartite_window(b: &mut Builder, p: &Paint, w: i16, h: i16, arched: bool, dress: u8) -> u16 {
    let p = *p;
    let w = w.clamp(60, 116) & !1;
    b.thing(format!("tripartite win {w} {h} {arched} {dress} {} {}", p.trim, p.sash), |b| {
        let s = w / 2;
        let half = h / 2;
        // Center light takes ~46% of opening width; flanking side panes take ~27% each, split by 4 q mullions.
        let mid_half = ((w * 23) / 100).clamp(14, 28);
        let mul = 4i16;
        let rise = if arched { (mid_half / 2).clamp(8, 14) } else { 0 };
        b.put(Solid::new(0, [-s, s], [0, h], [-4, WALL + 1]).fine());
        if rise > 0 {
            b.put(Solid::new(0, [-mid_half, mid_half], [h - 2, h + rise], [-4, 6]).form(ARCH, rise, 0).fine());
            b.put(Solid::new(p.trim, [-mid_half - 5, mid_half + 5], [h - 2, h + rise + 6], [-4, 3]).form(ARCH, rise + 2, 0).fine());
            b.put(Solid::new(0, [-mid_half, mid_half], [h - 2, h + rise], [-5, 4]).form(ARCH, rise, 0).fine());
            b.put(Solid::new(p.trim, [-4, 4], [h + rise - 2, h + rise + 9], [-5, 3]).fine().seen(0b111));
            b.put(Solid::new(PANE, [-mid_half + 2, mid_half - 2], [h - 2, h + rise - 1], [4, 6]).form(ARCH, (rise - 1).max(2), 0).fine().seen(NEAR));
        }
        // Outer casing, projecting cornice lintel, and continuous stone sill with brackets.
        for x in [-s - 5, s] {
            b.put(Solid::new(p.trim, [x, x + 5], [0, h + 4], [-3, 2]).fine().seen(ALL));
            b.put(Solid::new(p.trim, [x + 1, x + 4], [-9, -4], [-4, 0]).fine().seen(0b11));
        }
        b.put(Solid::new(p.trim, [-s - 6, s + 6], [h, h + 6], [-4, 2]).fine());
        b.put(Solid::new(p.trim, [-s - 8, s + 8], [h + 6, h + 9], [-6, 1]).fine());
        b.put(Solid::new(p.trim, [-s - 6, s + 6], [-4, 0], [-6, INTO]).fine());
        // Heavy structural mullions separating wide center sash from narrower side panes.
        for mx in [-mid_half - mul, mid_half] {
            b.put(Solid::new(p.trim, [mx, mx + mul], [0, h], [-2, WALL]).fine().seen(ALL));
        }
        // Outer frame & double-hung sash glazing across all 3 bays.
        for [x0, x1] in [[-s + 2, -mid_half - mul], [-mid_half, mid_half], [mid_half + mul, s - 2]] {
            if x1 - x0 < 8 {
                continue;
            }
            for (from, to, o) in [(half, h - 2, 3), (2, half + 2, 4)] {
                b.put(Solid::new(p.sash, [x0, x1], [from, to], [o, o + 2]).fine().seen(NEAREST));
                if x1 - x0 > 6 && to - from > 6 {
                    b.put(Solid::new(0, [x0 + 2, x1 - 2], [from + 2, to - 2], [o, o + 2]).fine().seen(NEAREST));
                    b.put(Solid::new(PANE, [x0 + 2, x1 - 2], [from + 2, to - 2], [o, o + 2]).fine().seen(NEAREST));
                }
            }
        }
        b.put(Solid::new(p.sash, [-s, s], [0, h], [3, 6]).fine().seen(MID));
        for [x0, x1] in [[-s + 3, -mid_half - mul - 1], [-mid_half + 1, mid_half - 1], [mid_half + mul + 1, s - 3]] {
            if x1 - x0 >= 6 {
                b.put(Solid::new(PANE, [x0, x1], [3, h - 3], [4, 6]).fine().seen(0b10));
                b.put(Solid::new(DARK, [x0, x1], [3, h - 3], [3, 6]).fine().seen(0b100));
            }
        }
        b.put(Solid::new(kind(GLASS, 242 + (dress * 5 + 3) % 6), [-s, s], [0, h], [3, WALL + 24]).fine().seen(0b11000));
        dressing_with_curtain(b, &p, s, h, dress, (s / 3).clamp(5, 12));
    })
}

/// Classical centered triangular pediment crest rising above a bracketed cornice (`RoofExtra::Pediment`).
pub fn pediment_crown(b: &mut Builder, p: &Paint, mid: f32, w: i16, top: i16, peak: i16) {
    let p = *p;
    let half = (w / 2).clamp(48, 124);
    let peak = peak.clamp(24, 48);
    let part = b.part(format!("pediment {half} {peak} {} {} {}", p.body, p.trim, p.shade), |b| {
        // Horizontal classical cornice base shelf + triangular pediment body.
        b.put(Solid::new(p.trim, [-half - 8, half + 8], [-4, 2], [-22, WALL + 2]).fine().seen(ALL));
        b.put(Solid::new(p.trim, [-half, 0], [0, 4], [-10, WALL]).form(SLOPE_A, peak, 0).fine().seen(ALL));
        b.put(Solid::new(p.trim, [0, half], [0, 4 + peak], [-10, WALL]).form(SLOPE_A, -peak, 0).fine().seen(ALL));
        // Recessed tympanum panel + central classical round medallion.
        let inner = (half - 12).max(16);
        let ip = (peak - 10).max(8);
        b.put(Solid::new(p.body, [-inner, 0], [2, 4], [-11, -9]).form(SLOPE_A, ip, 0).fine().seen(0b111));
        b.put(Solid::new(p.body, [0, inner], [2, 4 + ip], [-11, -9]).form(SLOPE_A, -ip, 0).fine().seen(0b111));
        let med_r = (ip / 3).clamp(5, 10);
        b.put(Solid::new(p.trim, [-med_r, med_r], [6, 6 + med_r * 2], [-14, -9]).form(ROUND, 0, 0).fine().seen(0b111));
        // Deep classical raking cornice slopes framing the pediment triangle cleanly (no Victorian spike).
        b.put(Solid::new(p.trim, [-half - 8, 0], [4, 10], [-22, WALL + 2]).form(SLOPE_A, peak + 2, 6).fine().seen(ALL));
        b.put(Solid::new(p.trim, [0, half + 8], [4, 12 + peak], [-22, WALL + 2]).form(SLOPE_A, -(peak + 2), 6).fine().seen(ALL));
        b.put(Solid::new(p.shade, [-half - 4, 0], [0, 4], [-18, -10]).form(SLOPE_A, peak + 1, 3).fine().seen(0b11));
        b.put(Solid::new(p.shade, [0, half + 4], [0, 5 + peak], [-18, -10]).form(SLOPE_A, -(peak + 1), 3).fine().seen(0b11));
    });
    b.stand(part, mid, f32::from(top), 0.0, 0, false);
}

/// Steep dark-slate Second Empire / San Francisco mansard attic roof skirt (`RoofExtra::Mansard`) with
/// bracketed eave moulding, projecting gabled dormer windows, and wrought-iron cresting rail.
pub fn mansard_roof(b: &mut Builder, p: &Paint, w: i16, d: i16, roof_y: i16, corner: bool, right_street: bool, back_street: bool, seam_mask: u8) {
    let slate = kind(ROOFING, colour(10, 9));
    let mh = 64i16;
    let in_d = 22i16;
    let dormer = b.part(format!("mansard dormer {} {} {}", p.trim, p.sash, slate), |b| {
        let s = 17i16;
        let dh = 36i16;
        // Projecting rectangular dormer box emerging cleanly from the sloped mansard face.
        b.put(Solid::new(p.trim, [-s - 3, s + 3], [0, dh], [-4, in_d + 4]).fine().seen(ALL));
        b.put(Solid::new(0, [-s + 2, s - 2], [4, dh - 4], [-5, 4]).fine().seen(NEAR));
        b.put(Solid::new(p.sash, [-s + 2, s - 2], [4, dh - 4], [-1, 3]).fine().seen(0b111));
        b.put(Solid::new(PANE, [-s + 4, s - 4], [6, dh - 6], [0, 3]).fine().seen(NEAR));
        b.put(Solid::new(DARK, [-s + 4, s - 4], [6, dh - 6], [0, 5]).fine().seen(FAR));
        // Triangular dormer pediment roof cap.
        b.put(Solid::new(p.trim, [-s - 5, 0], [dh, dh + 3], [-8, in_d + 4]).form(SLOPE_A, 14, 0).fine().seen(ALL));
        b.put(Solid::new(p.trim, [0, s + 5], [dh, dh + 17], [-8, in_d + 4]).form(SLOPE_A, -14, 0).fine().seen(ALL));
        b.put(Solid::new(slate, [-s - 6, 0], [dh + 2, dh + 6], [-9, in_d + 4]).form(SLOPE_A, 14, 4).fine().seen(ALL));
        b.put(Solid::new(slate, [0, s + 6], [dh + 2, dh + 20], [-9, in_d + 4]).form(SLOPE_A, -14, 4).fine().seen(ALL));
    });
    let emit_face = |b: &mut Builder, span: [i16; 2], with_dormers: bool| {
        let long = span[1] - span[0];
        if long < 40 {
            return;
        }
        // Bracketed eave cornice shelf under the mansard skirt.
        b.put(Solid::new(p.trim, span, [roof_y - 10, roof_y - 2], [-14, INTO]).fine().seen(ALL));
        b.put(Solid::new(p.trim, span, [roof_y - 2, roof_y + 4], [-18, INTO]).fine().seen(ALL));
        b.put(Solid::new(p.shade, span, [roof_y - 14, roof_y - 10], [-8, INTO]).fine().seen(0b11));
        // Steep slate mansard wedge rising inward from `o = -6` (eave) to `o = in_d` (crest).
        b.put(Solid::new(slate, span, [roof_y + 2, roof_y + 6], [-6, in_d]).form(SLOPE_O, mh - 4, 0).fine().seen(ALL));
        // Upper crest collar & wrought-iron cresting rail along the mansard crown.
        b.put(Solid::new(p.trim, span, [roof_y + mh - 2, roof_y + mh + 3], [in_d - 4, in_d + 4]).fine().seen(ALL));
        b.put(Solid::new(p.iron, span, [roof_y + mh + 9, roof_y + mh + 11], [in_d - 1, in_d + 1]).fine().seen(0b111));
        let posts = ((long - 12) / 14).max(2);
        b.put(Solid::new(p.iron, [span[0] + 6, span[0] + 8], [roof_y + mh + 3, roof_y + mh + 12], [in_d - 1, in_d + 1]).fine().seen(0b11).row(posts, 14, 0));
        if with_dormers && long >= 140 {
            let n = ((long - 40) / 140).clamp(1, 4);
            for i in 0..n {
                let x = span[0] + (i32::from(long) * i32::from(2 * i + 1) / i32::from(2 * n)) as i16;
                b.stand(dormer, f32::from(x), f32::from(roof_y + 8), 0.0, 0, false);
            }
        }
    };
    let seam = |side: usize| (seam_mask >> side) & 1 != 0;
    if !seam(FRONT) {
        emit_face(b, [0, w], true);
    }
    if corner && !seam(LEFT) {
        b.at(0.0, 0.0, 0.0, 6, |b| emit_face(b, [-d, 0], true));
    } else if !seam(LEFT) {
        // Party-wall gable return closing the non-street side of the mansard collar cleanly.
        b.put(Solid::new(p.body, [0, WALL], [roof_y, roof_y + mh], [0, in_d + 4]));
    }
    if right_street && !seam(RIGHT) {
        b.at(f32::from(w), 0.0, 0.0, 2, |b| emit_face(b, [0, d], true));
    } else if !seam(RIGHT) {
        b.put(Solid::new(p.body, [w - WALL, w], [roof_y, roof_y + mh], [0, in_d + 4]));
    }
    if back_street && !seam(BACK) {
        b.at(f32::from(w), 0.0, f32::from(d), 4, |b| emit_face(b, [0, w], false));
    }
}

/// Realistic SF composition-shingle tone for hipped roofs and front hip bands (#2580).
/// Distribution calibrated from 69 spent Sunset roofs: 70% charcoal/slate/weathered grey
/// (`grey(11)` 30%, `grey(10)` 25%, lighter weathered `grey(8)` 15%), 25% muted weathered
/// taupe-brown (`colour(2, 9)` 15%, `colour(3, 9)` 10%), and 5% warm chestnut brown (`colour(1, 9)`).
#[inline]
pub(crate) fn hip_shingle_kind(seed: u32) -> Kind {
    match seed % 20 {
        0..=5 => kind(ROOFING, grey(11)),
        6..=10 => kind(ROOFING, grey(10)),
        11..=13 => kind(ROOFING, grey(8)),
        14..=16 => kind(ROOFING, colour(2, 9)),
        17..=18 => kind(ROOFING, colour(3, 9)),
        _ => kind(ROOFING, colour(1, 9)),
    }
}

/// Resolved rise in quarter cells for a plain front/side shingle [`RoofExtra::HipBand`].
#[inline]
pub fn hip_band_rise(raw_rise_q: i16) -> i16 {
    let base = if raw_rise_q > 0 { raw_rise_q } else { 40 };
    base.clamp(24, 108)
}

/// Horizontal run (depth in quarter cells) of a plain front/side shingle [`RoofExtra::HipBand`]
/// (~50-degree SF hip-skirt slope so front shingle bands read crisply from street level).
#[inline]
pub fn hip_band_run(rise: i16, depth: i16) -> i16 {
    (rise * 85 / 100).clamp(28, 60).min((depth - 80).max(28))
}

/// Resolved rise in quarter cells for a 4-sided full [`RoofExtra::Hipped`] roof.
#[inline]
pub fn hipped_rise(raw_rise_q: i16) -> i16 {
    let base = if raw_rise_q > 0 { raw_rise_q } else { 72 };
    base.clamp(28, 120)
}

/// Pack `run` (`0..=4095`) and 4-bit sloping-side mask (`1=FRONT, 2=LEFT, 4=RIGHT, 8=BACK`) into `HIP`'s `p[1]`.
#[inline]
fn pack_hip_param(run: i16, mask: u8) -> i16 {
    (((run.max(0) as u16) & 0x0FFF) | (u16::from(mask & 0x0F) << 12)) as i16
}

/// Simple 4-sided pitched shingle hipped roof (`RoofExtra::Hipped`, #2580) rising cleanly from gutter `roof_y`
/// with overhanging street eaves (`30 cm`), exact 45-degree hip ridges, and a horizontal central ridge cap.
#[allow(clippy::too_many_arguments)]
pub fn hipped_roof(
    b: &mut Builder,
    p: &Paint,
    w: i16,
    d: i16,
    roof_y: i16,
    raw_rise_q: i16,
    corner: bool,
    right_street: bool,
    back_street: bool,
    seam_mask: u8,
    seed: u32,
) {
    let seam = |side: usize| (seam_mask >> side) & 1 != 0;
    let rise = hipped_rise(raw_rise_q);
    let ov = 12i16; // 30 cm overhanging bungalow eave strictly on exposed street sides
    let lo_a = if corner && !seam(LEFT) { -ov } else { 0 };
    let hi_a = if right_street && !seam(RIGHT) { w + ov } else { w };
    let lo_o = if !seam(FRONT) { -ov } else { 0 };
    let hi_o = if back_street && !seam(BACK) { d + ov } else { d };
    let shingle = hip_shingle_kind(seed);

    // Crisp painted fascia & recessed shadow soffit along the overhanging perimeter eaves.
    if !seam(FRONT) {
        b.put(Solid::new(p.trim, [lo_a, hi_a], [roof_y - 4, roof_y + 2], [lo_o, 2]).fine().seen(ALL));
        b.put(Solid::new(p.shade, [lo_a, hi_a], [roof_y - 6, roof_y - 4], [lo_o + 2, 0]).fine().seen(0b11));
    }
    if corner && !seam(LEFT) {
        b.put(Solid::new(p.trim, [lo_a, 2], [roof_y - 4, roof_y + 2], [lo_o, hi_o]).fine().seen(ALL));
        b.put(Solid::new(p.shade, [lo_a + 2, 0], [roof_y - 6, roof_y - 4], [lo_o, hi_o]).fine().seen(0b11));
    }
    if right_street && !seam(RIGHT) {
        b.put(Solid::new(p.trim, [w - 2, hi_a], [roof_y - 4, roof_y + 2], [lo_o, hi_o]).fine().seen(ALL));
        b.put(Solid::new(p.shade, [w, hi_a - 2], [roof_y - 6, roof_y - 4], [lo_o, hi_o]).fine().seen(0b11));
    }
    if back_street && !seam(BACK) {
        b.put(Solid::new(p.trim, [lo_a, hi_a], [roof_y - 4, roof_y + 2], [d - 2, hi_o]).fine().seen(ALL));
        b.put(Solid::new(p.shade, [lo_a, hi_a], [roof_y - 6, roof_y - 4], [d, hi_o - 2]).fine().seen(0b11));
    }

    // Main 4-sided pitched shingle hipped volume (`HIP`, uniform 4-way pitch meeting at central ridge).
    b.put(Solid::new(shingle, [lo_a, hi_a], [roof_y, roof_y + 4], [lo_o, hi_o]).form(HIP, rise, 0).fine().seen(ALL));

    // Subtle ridge cap shingle course along the central horizontal crest (harmonised with roof tone).
    let span_a = hi_a - lo_a;
    let span_o = hi_o - lo_o;
    let cap_k = shingle;
    if span_a >= span_o {
        let half_o = span_o / 2;
        let o_mid = (lo_o + hi_o) / 2;
        let r0 = lo_a + half_o;
        let r1 = (hi_a - half_o).max(r0 + 4);
        b.put(Solid::new(cap_k, [r0, r1], [roof_y + rise + 2, roof_y + rise + 6], [o_mid - 3, o_mid + 3]).fine().seen(0b111));
    } else {
        let half_a = span_a / 2;
        let a_mid = (lo_a + hi_a) / 2;
        let r0 = lo_o + half_a;
        let r1 = (hi_o - half_a).max(r0 + 4);
        b.put(Solid::new(cap_k, [a_mid - 3, a_mid + 3], [roof_y + rise + 2, roof_y + rise + 6], [r0, r1]).fine().seen(0b111));
    }
}

/// Plain sloping front/exposed-side shingle hipped roof band (`RoofExtra::HipBand`, #2580):
/// rises from gutter `roof_y` over a flat rear deck with NO dormers and NO iron cresting,
/// following projecting bays/halves with exact 45-degree hipped returns and valleys.
#[allow(clippy::too_many_arguments)]
pub fn hip_band_roof(
    b: &mut Builder,
    p: &Paint,
    w: i16,
    d: i16,
    roof_y: i16,
    raw_rise_q: i16,
    corner: bool,
    right_street: bool,
    back_street: bool,
    seam_mask: u8,
    bays: &[super::common::PlacedBay],
    seed: u32,
) {
    let seam = |side: usize| (seam_mask >> side) & 1 != 0;
    let rise = hip_band_rise(raw_rise_q);
    let band_run = hip_band_run(rise, d);
    let ov = 8i16; // 20 cm crisp gutter/fascia overhang on exposed street edges
    let shingle = hip_shingle_kind(seed);
    let left_open = corner && !seam(LEFT);
    let right_open = right_street && !seam(RIGHT);
    let front_open = !seam(FRONT);
    let back_open = back_street && !seam(BACK);
    let left_ov = if left_open { -ov } else { 0 };
    let right_ov = if right_open { w + ov } else { w };

    // 1. Main street front sloping shingle band: slope both ends whenever not a wing seam (45-deg hip back from
    //    party walls with zero neighbour overhang; straight only along internal wing seams).
    if front_open {
        b.put(Solid::new(p.trim, [left_ov, right_ov], [roof_y - 4, roof_y + 2], [-ov, 2]).fine().seen(ALL));
        b.put(Solid::new(p.shade, [left_ov, right_ov], [roof_y - 6, roof_y - 4], [-ov + 2, 0]).fine().seen(0b11));
        let front_mask = 1u8 | if !seam(LEFT) { 2 } else { 0 } | if !seam(RIGHT) { 4 } else { 0 };
        b.put(
            Solid::new(shingle, [left_ov, right_ov], [roof_y, roof_y + 4], [-ov, band_run])
                .form(HIP, rise, pack_hip_param(band_run, front_mask))
                .fine()
                .seen(ALL),
        );
    }

    // 2. Exposed side-street shingle returns seamlessly overlapping the 45-deg corner hip triangle,
    //    sloping down at non-seam FRONT/BACK edges with zero overhang past non-street lot lines.
    if left_open {
        let side_o_lo = if front_open { -ov } else { 0 };
        let side_o_hi = if back_open { d + ov } else { d };
        b.put(Solid::new(p.trim, [-ov, 2], [roof_y - 4, roof_y + 2], [side_o_lo, side_o_hi]).fine().seen(ALL));
        b.put(Solid::new(p.shade, [-ov + 2, 0], [roof_y - 6, roof_y - 4], [side_o_lo, side_o_hi]).fine().seen(0b11));
        let side_mask = 2u8 | if !seam(FRONT) { 1 } else { 0 } | if !seam(BACK) { 8 } else { 0 };
        b.put(
            Solid::new(shingle, [-ov, band_run], [roof_y, roof_y + 4], [side_o_lo, side_o_hi])
                .form(HIP, rise, pack_hip_param(band_run, side_mask))
                .fine()
                .seen(ALL),
        );
    }
    if right_open {
        let side_o_lo = if front_open { -ov } else { 0 };
        let side_o_hi = if back_open { d + ov } else { d };
        b.put(Solid::new(p.trim, [w - 2, w + ov], [roof_y - 4, roof_y + 2], [side_o_lo, side_o_hi]).fine().seen(ALL));
        b.put(Solid::new(p.shade, [w, w + ov - 2], [roof_y - 6, roof_y - 4], [side_o_lo, side_o_hi]).fine().seen(0b11));
        let side_mask = 4u8 | if !seam(FRONT) { 1 } else { 0 } | if !seam(BACK) { 8 } else { 0 };
        b.put(
            Solid::new(shingle, [w - band_run, w + ov], [roof_y, roof_y + 4], [side_o_lo, side_o_hi])
                .form(HIP, rise, pack_hip_param(band_run, side_mask))
                .fine()
                .seen(ALL),
        );
    }

    // 3. Projecting bays / projecting halves: union hipped bay extensions directly into the main shingle band;
    //    slope back at non-seam party walls with zero overhang into neighbours, keeping only wing seams straight.
    for pb in bays {
        if pb.mode == super::common::EffectiveBay::None || pb.out < 8 {
            continue;
        }
        match usize::from(pb.side) {
            FRONT if front_open => {
                let b0 = (pb.at - pb.w / 2).max(0);
                let b1 = (pb.at + pb.w / 2).min(w);
                if b1 - b0 < 24 {
                    continue;
                }
                let flush_l = b0 <= 12 && !left_open;
                let flush_r = b1 >= w - 12 && !right_open;
                let bay_a0 = if flush_l { 0 } else if left_open { (b0 - ov).max(-ov) } else { (b0 - ov).max(0) };
                let bay_a1 = if flush_r { w } else if right_open { (b1 + ov).min(w + ov) } else { (b1 + ov).min(w) };
                let bay_o0 = -pb.out - ov;
                let bay_o1 = band_run;
                // Continuous crisp fascia & soffit stepping forward around the projecting bay eave.
                b.put(Solid::new(p.trim, [bay_a0, bay_a1], [roof_y - 4, roof_y + 2], [bay_o0, bay_o0 + 10]).fine().seen(ALL));
                b.put(Solid::new(p.shade, [bay_a0, bay_a1], [roof_y - 6, roof_y - 4], [bay_o0 + 2, -pb.out + 2]).fine().seen(0b11));
                if !flush_l {
                    b.put(Solid::new(p.trim, [bay_a0, (bay_a0 + 10).min(bay_a1)], [roof_y - 4, roof_y + 2], [bay_o0, 0]).fine().seen(ALL));
                }
                if !flush_r {
                    b.put(Solid::new(p.trim, [(bay_a1 - 10).max(bay_a0), bay_a1], [roof_y - 4, roof_y + 2], [bay_o0, 0]).fine().seen(ALL));
                }
                let hip_l = !(flush_l && seam(LEFT));
                let hip_r = !(flush_r && seam(RIGHT));
                let bay_mask = 1u8 | if hip_l { 2 } else { 0 } | if hip_r { 4 } else { 0 };
                b.put(
                    Solid::new(shingle, [bay_a0, bay_a1], [roof_y, roof_y + 4], [bay_o0, bay_o1])
                        .form(HIP, rise, pack_hip_param(band_run, bay_mask))
                        .fine()
                        .seen(ALL),
                );
            }
            LEFT if left_open => {
                let b0 = (pb.at - pb.w / 2).max(0);
                let b1 = (pb.at + pb.w / 2).min(d);
                if b1 - b0 < 24 {
                    continue;
                }
                let flush_f = b0 <= 12 && !front_open;
                let flush_b = b1 >= d - 12 && !back_open;
                let bay_o0 = if flush_f { 0 } else if front_open { (b0 - ov).max(-ov) } else { (b0 - ov).max(0) };
                let bay_o1 = if flush_b { d } else if back_open { (b1 + ov).min(d + ov) } else { (b1 + ov).min(d) };
                let bay_a0 = -pb.out - ov;
                b.put(Solid::new(p.trim, [bay_a0, bay_a0 + 10], [roof_y - 4, roof_y + 2], [bay_o0, bay_o1]).fine().seen(ALL));
                b.put(Solid::new(p.shade, [bay_a0 + 2, -pb.out + 2], [roof_y - 6, roof_y - 4], [bay_o0, bay_o1]).fine().seen(0b11));
                if !flush_f {
                    b.put(Solid::new(p.trim, [bay_a0, 0], [roof_y - 4, roof_y + 2], [bay_o0, (bay_o0 + 10).min(bay_o1)]).fine().seen(ALL));
                }
                if !flush_b {
                    b.put(Solid::new(p.trim, [bay_a0, 0], [roof_y - 4, roof_y + 2], [(bay_o1 - 10).max(bay_o0), bay_o1]).fine().seen(ALL));
                }
                let hip_f = !(flush_f && seam(FRONT));
                let hip_b = !(flush_b && seam(BACK));
                let bay_mask = 2u8 | if hip_f { 1 } else { 0 } | if hip_b { 8 } else { 0 };
                b.put(
                    Solid::new(shingle, [bay_a0, band_run], [roof_y, roof_y + 4], [bay_o0, bay_o1])
                        .form(HIP, rise, pack_hip_param(band_run, bay_mask))
                        .fine()
                        .seen(ALL),
                );
            }
            RIGHT if right_open => {
                let b0 = (pb.at - pb.w / 2).max(0);
                let b1 = (pb.at + pb.w / 2).min(d);
                if b1 - b0 < 24 {
                    continue;
                }
                let flush_f = b0 <= 12 && !front_open;
                let flush_b = b1 >= d - 12 && !back_open;
                let bay_o0 = if flush_f { 0 } else if front_open { (b0 - ov).max(-ov) } else { (b0 - ov).max(0) };
                let bay_o1 = if flush_b { d } else if back_open { (b1 + ov).min(d + ov) } else { (b1 + ov).min(d) };
                let bay_a1 = w + pb.out + ov;
                b.put(Solid::new(p.trim, [bay_a1 - 10, bay_a1], [roof_y - 4, roof_y + 2], [bay_o0, bay_o1]).fine().seen(ALL));
                b.put(Solid::new(p.shade, [w + pb.out - 2, bay_a1 - 2], [roof_y - 6, roof_y - 4], [bay_o0, bay_o1]).fine().seen(0b11));
                if !flush_f {
                    b.put(Solid::new(p.trim, [w, bay_a1], [roof_y - 4, roof_y + 2], [bay_o0, (bay_o0 + 10).min(bay_o1)]).fine().seen(ALL));
                }
                if !flush_b {
                    b.put(Solid::new(p.trim, [w, bay_a1], [roof_y - 4, roof_y + 2], [(bay_o1 - 10).max(bay_o0), bay_o1]).fine().seen(ALL));
                }
                let hip_f = !(flush_f && seam(FRONT));
                let hip_b = !(flush_b && seam(BACK));
                let bay_mask = 4u8 | if hip_f { 1 } else { 0 } | if hip_b { 8 } else { 0 };
                b.put(
                    Solid::new(shingle, [w - band_run, bay_a1], [roof_y, roof_y + 4], [bay_o0, bay_o1])
                        .form(HIP, rise, pack_hip_param(band_run, bay_mask))
                        .fine()
                        .seen(ALL),
                );
            }
            _ => {}
        }
    }
}

/// Spanish / Mediterranean overhanging terracotta barrel-tile eave skirt (`RoofExtra::TileEave`).
pub fn tile_eave(b: &mut Builder, p: &Paint, a: [i16; 2], roof: i16, parapet: i16) {
    let long = a[1] - a[0];
    let top = roof + parapet;
    let tile = kind(BRICK, colour(1, 5));
    let tile_hi = kind(BRICK, colour(1, 3));
    let coping = kind(BRICK, colour(1, 5));
    // Parapet crest coping and warm stucco shadow band beneath the eave.
    b.put(Solid::new(coping, a, [top - 3, top + 2], [-4, WALL + 2]).fine().seen(ALL));
    b.put(Solid::new(p.trim, a, [top - 22, top - 18], [-4, INTO]).fine().seen(0b111));
    // Sloping overhanging terracotta tile eave skirt (`o = -16..4`, sloping down `20 q` toward street).
    b.put(Solid::new(tile, a, [top - 22, top - 14], [-16, 4]).form(SLOPE_O, 20, 8).fine().seen(ALL));
    // Periodic raised terracotta barrel-tile ribs every `8 q` (`20 cm`) along the eave.
    let n_ribs = (long / 8).max(1);
    b.put(Solid::new(tile_hi, [a[0] + 1, a[0] + 5], [top - 20, top - 11], [-16, 4]).form(SLOPE_O, 20, 6).fine().seen(0b111).row(n_ribs, 8, 0));
    // Exposed wooden rafter tail brackets tucked under the terracotta overhang.
    if long >= 32 {
        let rafter = kind(WOOD, colour(1, 9));
        let n_raf = (long / 24).max(2);
        b.put(Solid::new(rafter, [a[0] + 8, a[0] + 12], [top - 25, top - 20], [-14, 0]).fine().seen(0b11).row(n_raf, 24, 0));
    }
}

/// Spanish / Mission Revival curved scalloped central parapet crest with terracotta coping (`RoofExtra::ShapedParapet`).
pub fn shaped_parapet(b: &mut Builder, p: &Paint, a: [i16; 2], roof: i16, parapet: i16, front: bool) {
    let long = a[1] - a[0];
    let top = roof + parapet;
    let coping = kind(BRICK, colour(1, 5));
    b.put(Solid::new(p.trim, a, [top - 10, top - 7], [-3, INTO]).fine().seen(0b111));
    if front && long >= 180 {
        let mid = (a[0] + a[1]) / 2;
        let arch_half = (long / 4).clamp(44, 96);
        let sh_half = (arch_half + 28).min(long / 2 - 12);
        let rise = 28i16;
        // Side terracotta coping runs up to the stepped shoulders.
        b.put(Solid::new(coping, [a[0], mid - sh_half], [top - 3, top + 1], [-4, WALL + 1]).fine().seen(ALL));
        b.put(Solid::new(coping, [mid + sh_half, a[1]], [top - 3, top + 1], [-4, WALL + 1]).fine().seen(ALL));
        // Stepped Mission shoulders flanking the central arch.
        b.put(Solid::new(p.body, [mid - sh_half, mid + sh_half], [top - 2, top + 10], [0, WALL]));
        b.put(Solid::new(coping, [mid - sh_half, mid - arch_half + 4], [top + 8, top + 12], [-4, WALL + 1]).fine().seen(ALL));
        b.put(Solid::new(coping, [mid + arch_half - 4, mid + sh_half], [top + 8, top + 12], [-4, WALL + 1]).fine().seen(ALL));
        // Curved semicircular Mission Revival crest + curved terracotta coping rim + stucco medallion.
        b.put(Solid::new(p.body, [mid - arch_half, mid + arch_half], [top + 6, top + 10 + rise], [0, WALL]).form(ARCH, rise, 0).seen(ALL));
        b.put(Solid::new(coping, [mid - arch_half - 3, mid + arch_half + 3], [top + 8, top + 14 + rise], [-4, WALL + 1]).form(ARCH, rise + 2, 0).fine().seen(ALL));
        b.put(Solid::new(p.body, [mid - arch_half + 3, mid + arch_half - 3], [top + 6, top + 9 + rise], [-5, 1]).form(ARCH, rise, 0).fine().seen(ALL));
        b.put(Solid::new(p.trim, [mid - 10, mid + 10], [top + 8, top + 24], [-3, 1]).form(ROUND, 0, 0).fine().seen(0b111));
        b.put(Solid::new(p.shade, [mid - 6, mid + 6], [top + 11, top + 21], [-4, -1]).form(ROUND, 0, 0).fine().seen(0b11));
    } else {
        b.put(Solid::new(coping, a, [top - 3, top + 1], [-4, WALL + 1]).fine().seen(ALL));
    }
}

/// Classical / Mediterranean arched entry portal (`EntryStyle::ArchedPortal`) with projecting stone arch surround,
/// keystone, recessed tiled vestibule, arched fanlight, and open walkable glazed double doors.
pub fn arched_portal(b: &mut Builder, p: &Paint, at: f32, y: f32, w: i16, h: i16) {
    let p = *p;
    let part = b.thing(format!("arched portal {w} {h} {} {}", p.base, p.trim), |b| {
        let s = w / 2;
        let recess = 18i16;
        let rise = (w / 3).clamp(14, 22);
        // Cut arched exterior opening and walkable interior doorway headroom cleanly through the wall.
        b.put(Solid::new(0, [-s, s], [0, h], [-6, recess + 4]).fine());
        b.put(Solid::new(0, [-s, s], [h - 2, h + rise], [-6, recess + 4]).form(ARCH, rise, 0).fine());
        // Stone/terrazzo threshold slab.
        b.put(Solid::new(kind(CONCRETE, colour(3, 0)), [-s - 8, s + 8], [-16, 0], [-8, recess + 4]).fine());
        // Projecting classical jamb pilasters, impost caps, semicircular arch moulding, and keystone.
        for x in [-s - 9, s] {
            b.put(Solid::new(p.trim, [x, x + 9], [0, h + 2], [-5, WALL]).fine().seen(ALL));
            b.put(Solid::new(p.trim, [x - 2, x + 11], [h - 3, h + 3], [-7, WALL]).fine().seen(0b111));
        }
        b.put(Solid::new(p.trim, [-s - 10, s + 10], [h - 2, h + rise + 9], [-5, WALL]).form(ARCH, rise + 4, 0).fine().seen(ALL));
        b.put(Solid::new(0, [-s, s], [h - 2, h + rise], [-6, recess + 2]).form(ARCH, rise, 0).fine());
        b.put(Solid::new(p.trim, [-6, 6], [h + rise - 4, h + rise + 12], [-8, 3]).fine().seen(0b111));
        // Recessed vestibule cheeks & arched fanlight glazing above the open double doors.
        for x in [-s - 3, s] {
            b.put(Solid::new(p.base, [x, x + 3], [0, h], [0, recess]).fine().seen(NEAR));
        }
        b.put(Solid::new(p.sash, [-s, s], [h - 2, h + 1], [recess - 3, recess]).fine());
        b.put(Solid::new(PANE, [-s + 2, s - 2], [h, h + rise - 1], [recess - 2, recess - 1]).form(ARCH, (rise - 1).max(4), 0).fine().seen(NEAR));
        b.put(Solid::new(DARK, [-s + 2, s - 2], [0, h + rise - 1], [recess - 2, recess + 12]).form(ARCH, (rise - 1).max(4), 0).fine().seen(FAR));
        // Walkable open glazed double doors folded back along vestibule cheeks.
        let leaf = (w - 8) / 2;
        for (x, inner) in [(-s, -s + 3), (s - 3, s)] {
            b.put(Solid::new(p.door, [x, inner], [0, h], [recess, recess + leaf]).fine().seen(NEAR));
            b.put(Solid::new(0, [x, inner], [24, h - 6], [recess + 4, recess + leaf - 4]).fine().seen(NEAR));
            b.put(Solid::new(PANE, [x + 1, x + 2], [24, h - 6], [recess + 4, recess + leaf - 4]).fine().seen(NEAREST));
            b.put(Solid::new(p.gold, [x, inner], [34, 48], [recess + leaf - 5, recess + leaf - 3]).fine().seen(NEAREST));
        }
        // Flanking wrought-iron entry lanterns.
        let lamp_glass = kind(LAMP, colour(3, 1));
        for side in [-1i16, 1] {
            let x = side * (s + 13);
            b.put(Solid::new(p.iron, [x - 3, x + 3], [60, 76], [-5, 0]).fine().seen(0b11));
            b.put(Solid::new(lamp_glass, [x - 2, x + 2], [63, 73], [-6, -2]).fine().seen(0b11));
        }
    });
    b.stand(part, at, y, 0.0, 0, false);
    b.lamp(at - f32::from(w) * 0.5 - 13.0, y + 68.0, -8.0, 0.7);
    b.lamp(at + f32::from(w) * 0.5 + 13.0, y + 68.0, -8.0, 0.7);
}

/// Deep shadow-framed recessed stucco/masonry vestibule entry (`EntryStyle::RecessedAlcove`) for SF garage-level
/// flats and apartments, with chamfered outer frame, tiled vestibule floor, soffit lamp, and open walkable door.
pub fn recessed_alcove_entry(b: &mut Builder, p: &Paint, at: f32, y: f32, w: i16, h: i16) {
    let p = *p;
    let recess = 24i16;
    let part = b.thing(format!("recessed alcove {w} {h} {} {}", p.base, p.trim), |b| {
        let s = w / 2;
        b.put(Solid::new(0, [-s, s], [0, h + 16], [-4, recess + WALL + 2]).fine());
        // Flush tiled alcove floor extending slightly onto sidewalk threshold.
        b.put(Solid::new(kind(CONCRETE, colour(3, 1)), [-s - 4, s + 4], [-16, 0], [-6, recess + WALL + 2]).fine());
        // Crisp recessed outer surround & shadowed masonry alcove walls.
        for x in [-s - 5, s] {
            b.put(Solid::new(p.trim, [x, x + 5], [0, h + 18], [-2, 3]).fine().seen(ALL));
            b.put(Solid::new(p.base, [x + 1, x + 4], [0, h + 16], [3, recess + 2]).fine().seen(NEAR));
        }
        b.put(Solid::new(p.trim, [-s - 5, s + 5], [h + 15, h + 20], [-3, recess + 2]).fine().seen(ALL));
        b.put(Solid::new(p.shade, [-s, s], [h + 13, h + 15], [0, recess]).fine().seen(NEAR));
        // Warm overhead vestibule downlight.
        b.put(Solid::new(kind(LAMP, colour(3, 1)), [-4, 4], [h + 11, h + 13], [recess / 2 - 4, recess / 2 + 4]).fine().seen(0b11));
    });
    b.stand(part, at, y, 0.0, 0, false);
    let door = street_door(b, &p, (w - 4).max(34), h, 1);
    b.stand(door, at, y, f32::from(recess), 0, false);
    b.lamp(at, y + f32::from(h + 6), f32::from(recess / 2), 0.75);
}
