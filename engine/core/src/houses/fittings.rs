//! What a builder of about 1908 had from the mill and the foundry: windows, doors, bays, cornices, shop fronts, stairs.
//! Each stands in a frame whose `o = 0` is the wall's face and whose low `o` is the street.

use super::build::Builder;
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
    b.thing(format!("window {w} {h} {dress} {} {}", p.trim, p.sash), |b| {
        let s = w / 2;
        let half = h / 2;
        b.put(Solid::new(0, [-s, s], [0, h], [-6, WALL + 1]).fine());
        // The casing: two boards, a frieze and its cap, a sill on ears, an apron.
        for x in [-s - 5, s] {
            b.put(Solid::new(p.trim, [x, x + 5], [0, h], [-2, 2]).fine().seen(ALL));
            b.put(Solid::new(p.trim, [x + 1, x + 4], [2, h - 1], [-3, -2]).fine().seen(NEAREST));
            b.put(Solid::new(p.trim, [x + 1, x + 4], [-10, -4], [-4, 0]).fine().seen(NEAREST));
        }
        b.put(Solid::new(p.trim, [-s - 6, s + 6], [h, h + 7], [-3, 2]).fine());
        b.put(Solid::new(p.shade, [-s - 3, s + 3], [h + 2, h + 5], [-4, -3]).fine().seen(NEAREST));
        b.put(Solid::new(p.trim, [-s - 8, s + 8], [h + 7, h + 10], [-6, 1]).fine());
        b.put(Solid::new(p.trim, [-s - 7, s + 7], [-4, 0], [-6, INTO]).fine());
        b.put(Solid::new(p.trim, [-s - 4, s + 4], [-9, -4], [-2, 0]).fine().seen(NEAREST));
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
            for (x, step) in [(-s - 2, 3), (s - 10, 3)] {
                b.put(Solid::new(cloth, [x, x + 12], [2, h + 4], [WALL + 2, WALL + 3]).fine().seen(NEAREST));
                b.put(Solid::new(cloth, [x, x + 1], [2, h + 4], [WALL + 1, WALL + 4]).fine().seen(NEAREST).row(4, step, 0));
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
    fn band(&self, kind: Kind, y: [i16; 2], e: i16) -> Solid {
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
}

/// The main cornice's bands, from its foot up: kind, heights from its top, how far out, and in which cell sizes.
pub fn profile(p: &Paint) -> [(Kind, [i16; 2], i16, u8); 8] {
    [
        (p.trim, [-46, -42], 4, ALL),
        (p.trim, [-42, -20], 1, ALL),
        (p.accent, [-39, -24], 2, 0b11),
        (p.trim, [-20, -17], 5, 0b11),
        (p.shade, [-17, -15], 8, 0b11),
        (p.trim, [-15, -8], 20, ALL),
        (p.trim, [-8, -4], 23, 0b111),
        (p.trim, [-4, 0], 26, ALL),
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
        let lights = (w - 4) / 13;
        let step = (w - 4) / lights;
        b.put(Solid::new(p.shop, [-s + 1 + step, -s + 2 + step], [bar + 4, head], [3, 6]).fine().seen(NEAREST).row(lights - 1, step, 0));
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
const OUT: i16 = 40;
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
