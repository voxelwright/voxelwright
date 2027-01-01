//! What a style's rules put a house together with: solids and parts, in a frame that can be moved and turned.

use super::*;
use std::collections::HashMap;

/// How a thing is told: in quarter cells or whole ones, and in which cell sizes.
impl Solid {
    pub fn new(kind: Kind, a: [i16; 2], y: [i16; 2], o: [i16; 2]) -> Self {
        Self { kind, form: BOX, flags: ALL, lo: [a[0], y[0], o[0]], hi: [a[1], y[1], o[1]], p: [0; 2], count: 1, step: [0; 2] }
    }

    pub fn form(self, form: u8, p: i16, q: i16) -> Self {
        Self { form, p: [p, q], ..self }
    }

    pub fn fine(self) -> Self {
        Self { flags: self.flags | FINE, ..self }
    }

    pub fn seen(self, levels: u8) -> Self {
        Self { flags: self.flags & (FINE | LIGHT_BUILT | ROOMLIT) | levels, ..self }
    }

    /// The same between other sides.
    pub fn at(self, a: [i16; 2], y: [i16; 2], o: [i16; 2]) -> Self {
        Self { lo: [a[0], y[0], o[0]], hi: [a[1], y[1], o[1]], ..self }
    }

    pub fn a(&self) -> [i16; 2] {
        [self.lo[0], self.hi[0]]
    }

    pub fn y(&self) -> [i16; 2] {
        [self.lo[1], self.hi[1]]
    }

    pub fn row(self, count: i16, step: i16, climb: i16) -> Self {
        Self { count: count.max(1), step: [step, climb], ..self }
    }
}

/// A solid as cells `c` quarter cells wide show it, or None where they do not. What is thinner than a cell is met by one
/// and missed by the next, and a front told by such things comes out as crumbs of its sills and its panes: each of them is a
/// whole cell or is left out. What lies in a wall's front, or stands out of it by less than half a cell, is the outermost
/// cell of that wall; a cut that goes no deeper is none at all; and a deck is as thick as a cell, down from its top.
fn from_afar(s: &Solid, c: i16) -> Option<Solid> {
    let mut far = *s;
    let deep = i32::from(s.hi[2]) - i32::from(s.lo[2]);
    let wide = i32::from(s.hi[0]) - i32::from(s.lo[0]);
    let cell = i32::from(c);
    if s.kind == 0 {
        return (i32::from(s.hi[2] - s.lo[2].max(0)) >= cell && wide >= cell && s.hi[1] - s.lo[1] >= c).then_some(far);
    }
    let at_least = |lo: &mut i16, hi: &mut i16| {
        let short = c - (*hi - *lo);
        if short > 0 {
            *lo -= short / 2;
            *hi += short - short / 2;
        }
        short * 2 <= c
    };
    let [(mut a0, mut a1), (mut y0, mut y1), (mut o0, mut o1)] = [0, 1, 2].map(|i| (s.lo[i], s.hi[i]));
    if matches!(s.form, SLOPE_A | SLOPE_O | PIPE_A | PIPE_O) {
        return (wide * 2 >= cell && deep * 2 >= cell).then_some(far);
    }
    if deep >= cell * 2 && wide >= cell * 2 {
        y0 = y0.min(y1 - c);
    } else if !at_least(&mut y0, &mut y1) {
        return None;
    }
    if !at_least(&mut a0, &mut a1) {
        return None;
    }
    if o0 > -c && o0 < c && o1 > 0 {
        o0 = if -o0 * 2 >= c { -c.max(-o0) } else { 0 };
        o1 = o1.max(o0 + c);
    } else if deep * 2 < cell {
        return None;
    } else {
        // (Inward, so that nothing reaches further over the street from afar than near by.)
        o1 = o1.max(o0 + c);
    }
    (far.lo, far.hi) = ([a0, y0, o0], [a1, y1, o1]);
    Some(far)
}

/// A wall's faces: to low `o`, to high `o`, or both and each to a room.
pub const OUTSIDE: u8 = 1;
pub const INSIDE: u8 = 2;
pub const ROOMS: u8 = 7;

#[derive(Clone, Copy, PartialEq)]
struct Frame {
    at: [f32; 3],
    turn: u8,
    /// Whether `a` runs the other way: the right-hand half of a pair of flats is the left one mirrored.
    mirrored: bool,
    /// The way it was turned to before its eighths, where that is none of them.
    way: Option<[f32; 2]>,
}

impl Frame {
    /// Which way its `a` runs in the house's.
    fn axes(&self) -> [f32; 2] {
        let eighth = EIGHTHS[usize::from(self.turn & 7)];
        self.way.map_or(eighth, |way| turned_by(way, eighth))
    }

    /// A turn told in this frame, in the house's.
    fn turned(&self, turn: u8) -> u8 {
        (self.turn + if self.mirrored { 8 - (turn & 7) } else { turn }) & 7
    }

    fn world(&self, a: f32, o: f32) -> [f32; 2] {
        let a = if self.mirrored { -a } else { a };
        let [c, s] = self.axes();
        [self.at[0] + a * c - o * s, self.at[2] + a * s + o * c]
    }
}

fn turned_by([c, s]: [f32; 2], [d, t]: [f32; 2]) -> [f32; 2] {
    [c * d - s * t, s * d + c * t]
}

pub struct Builder {
    pub house: House,
    frame: Frame,
    known: HashMap<String, u16>,
    /// Unpadded union `(lo, hi)` of `solid.reach()` per part, for O(1) axis-aligned `stack` bounds.
    part_raw_bounds: Vec<([i32; 3], [i32; 3])>,
    /// The part being told, while one is, and whether it is light built.
    telling: bool,
    light: bool,
    /// The place what was put last out of any part stands in, and the frame it was put in: how many places there were.
    alone: (usize, Frame),
    /// Whether the lamps hung now are out of an evening.
    pub out: bool,
    /// Preserves legacy `Room::light` drop height strictly for `Site::is_legacy_edwardian()`.
    pub legacy_lights: bool,
}

impl Default for Builder {
    fn default() -> Self {
        Self { house: House::default(), frame: Frame { at: [0.0; 3], turn: 0, mirrored: false, way: None }, known: HashMap::new(), part_raw_bounds: Vec::new(), telling: false, light: false, alone: (0, Frame { at: [0.0; 3], turn: 0, mirrored: false, way: None }), out: false, legacy_lights: false }
    }
}

impl Builder {
    /// Count placed instances, including repeated uses of one cached furniture or door part.
    #[cfg(test)]
    pub(super) fn placed_at_floor(&self, prefix: &str, y: i16) -> usize {
        self.known.iter().filter(|(name, _)| name.starts_with(prefix)).map(|(_, &part)| {
            self.house.places.iter().filter(|p| p.part == part && p.at[1] == i32::from(y) * PLACED as i32).count()
        }).sum()
    }

    /// All that `within` puts stands on (a, y, o) of the present frame, turned by eighths of a turn.
    pub fn at<R>(&mut self, a: f32, y: f32, o: f32, turn: u8, within: impl FnOnce(&mut Self) -> R) -> R {
        let was = self.frame;
        let [x, z] = was.world(a, o);
        self.frame = Frame { at: [x, was.at[1] + y, z], turn: was.turned(turn), ..was };
        let out = within(self);
        self.frame = was;
        out
    }

    /// All that `within` puts is mirrored: its `a` counts back from `a` of the present frame.
    pub fn flip<R>(&mut self, a: f32, within: impl FnOnce(&mut Self) -> R) -> R {
        let was = self.frame;
        let [x, z] = was.world(a, 0.0);
        self.frame = Frame { at: [x, was.at[1], z], mirrored: !was.mirrored, ..was };
        let out = within(self);
        self.frame = was;
        out
    }

    /// All that `within` puts stands on (a, y, o) of the present frame, its `a` along the way given there.
    pub fn along<R>(&mut self, a: f32, y: f32, o: f32, way: [f32; 2], within: impl FnOnce(&mut Self) -> R) -> R {
        let was = self.frame;
        debug_assert!(!was.mirrored, "a mirrored frame turns by eighths only");
        let [x, z] = was.world(a, o);
        let own = turned_by(was.axes(), way);
        let eighth = EIGHTHS.iter().position(|e| (e[0] - own[0]).abs() + (e[1] - own[1]).abs() < 1e-4);
        self.frame = Frame { at: [x, was.at[1] + y, z], turn: eighth.unwrap_or(0) as u8, way: if eighth.is_some() { None } else { Some(own) }, ..was };
        let out = within(self);
        self.frame = was;
        out
    }

    /// Keeps an outline for `WITHIN` and `HIP`, and answers its number.
    pub fn ring(&mut self, ring: Ring) -> i16 {
        self.house.rings.push(ring);
        self.house.rings.len() as i16 - 1
    }

    /// Puts what a ring holds between two heights: see `WITHIN`.
    pub fn within(&mut self, kind: Kind, ring: i16, y: [i16; 2], band: i16, levels: u8) {
        if let Some(solid) = self.ringed(kind, ring, y).map(|s| s.form(WITHIN, ring, band).seen(levels)) && y[0] < y[1] {
            self.put(solid);
        }
    }

    /// The same under a roof that climbs from its edge by `pitch` hundredths.
    pub fn hip(&mut self, kind: Kind, ring: i16, y: [i16; 2], pitch: i16, levels: u8) {
        if let Some(solid) = self.ringed(kind, ring, y).map(|s| s.form(HIP, ring, pitch).seen(levels)) && y[0] < y[1] {
            self.put(solid);
        }
    }

    fn ringed(&self, kind: Kind, ring: i16, y: [i16; 2]) -> Option<Solid> {
        let ([a0, o0], [a1, o1]) = self.house.rings.get(ring as usize)?.bounds();
        Some(Solid::new(kind, [a0, a1], y, [o0, o1]))
    }

    pub fn house_ring(&self, ring: i16) -> &Ring {
        &self.house.rings[ring as usize]
    }

    /// Whether the present frame lies across the house's own grid.
    pub fn slanted(&self) -> bool {
        self.frame.way.is_some() || self.frame.turn & 1 != 0
    }

    /// Only an opening that was actually built can ask for a dropped curb.
    pub(super) fn stand_garage(&mut self, part: u16, mid: f32, sill: f32, width: i16) {
        self.stand(part, mid, sill, 0., 0, false);
        let [a, o] = self.frame.world(mid, 0.);
        self.house.garage_sills.push(GarageSill {
            at: [a, self.frame.at[1] + sill, o],
            along: self.frame.axes(),
            width,
        });
    }

    pub fn is_mirrored(&self) -> bool {
        self.frame.mirrored
    }

    /// Stands one solid in the present frame, or adds it to the part being told: as it is where it is seen from near by, and
    /// in cells of 40 cm and up as `from_afar` has it.
    pub fn put(&mut self, solid: Solid) {
        if solid.lo[0] >= solid.hi[0] || solid.lo[2] >= solid.hi[2] {
            return;
        }
        if self.legacy_lights || solid.flags & FAR == 0 || solid.form >= WITHIN {
            return self.put_as_told(solid);
        }
        let mut said = [solid; 4];
        let mut n = 0;
        if solid.flags & NEAR != 0 {
            said[0] = solid.seen(solid.flags & NEAR);
            n = 1;
        }
        let near = n;
        for level in (2..5u8).filter(|level| solid.flags & 1 << level != 0) {
            let Some(far) = from_afar(&solid, 4 << level) else { continue };
            // (Many are the same at all three distances, and are told once.)
            if n > near && said[n - 1].lo == far.lo && said[n - 1].hi == far.hi {
                said[n - 1].flags |= 1 << level;
            } else {
                said[n] = Solid { flags: solid.flags & (LIGHT_BUILT | ROOMLIT) | 1 << level, ..far };
                n += 1;
            }
        }
        self.put_all(&said[..n]);
    }

    fn put_as_told(&mut self, solid: Solid) {
        self.put_all(&[solid]);
    }

    fn put_all(&mut self, some: &[Solid]) {
        if some.is_empty() {
            return;
        }
        let light = if self.light { LIGHT_BUILT } else { 0 };
        let mut first = self.house.solids.len() as u32;
        self.house.solids.extend(some.iter().map(|s| Solid { flags: s.flags | light, ..*s }));
        if self.telling {
            return;
        }
        // Skin, floors and roof of one outline are one place: each its own, a tower's tiles were full of them.
        let solid = some[0];
        if self.alone == (self.house.places.len(), self.frame) && solid.form >= WITHIN && let Some(last) = self.house.parts.last() {
            let before = self.house.solids[last.first as usize];
            let plan = |s: &Solid| [s.lo[0], s.lo[2], s.hi[0], s.hi[2]];
            let stood = self.house.places.last().is_some_and(|p| usize::from(p.part) + 1 == self.house.parts.len());
            if stood && last.first + last.count == first && before.form >= WITHIN && before.p[0] == solid.p[0] && plan(&before) == plan(&solid) {
                first = last.first;
                self.house.parts.pop();
                self.house.places.pop();
                self.part_raw_bounds.pop();
            }
        }
        self.tell_part(first);
        self.stand(self.house.parts.len() as u16 - 1, 0.0, 0.0, 0.0, 0, false);
        self.alone = (self.house.places.len(), self.frame);
    }

    pub fn cut(&mut self, a: [i16; 2], y: [i16; 2], o: [i16; 2]) {
        self.put(Solid::new(0, a, y, o));
    }

    /// The part called `name`, told by `tell` the first time it is asked for. A name holds every number it is made by.
    pub fn part(&mut self, name: String, tell: impl FnOnce(&mut Self)) -> u16 {
        if let Some(&known) = self.known.get(&name) {
            return known;
        }
        assert!(!self.telling, "a part within a part");
        let first = self.house.solids.len() as u32;
        self.telling = true;
        tell(self);
        self.telling = false;
        self.tell_part(first);
        let id = self.house.parts.len() as u16 - 1;
        self.known.insert(name, id);
        id
    }

    fn tell_part(&mut self, first: u32) {
        let solids = &self.house.solids[first as usize..];
        let (mut lo, mut hi) = ([i16::MAX; 3], [i16::MIN; 3]);
        let (mut raw_lo, mut raw_hi) = ([i32::MAX; 3], [i32::MIN; 3]);
        let mut fine_bits = 0u8;
        let mut has_glass = false;
        let mut flags = 0u8;
        for solid in solids {
            // (A thin pane is widened to a cell for bodies: `whole`.)
            let (from, to) = solid.reach();
            for i in 0..3 {
                raw_lo[i] = raw_lo[i].min(from[i]);
                raw_hi[i] = raw_hi[i].max(to[i]);
                let more = if i == 1 { 0 } else { 4 };
                lo[i] = lo[i].min((from[i] - more).max(-32_000) as i16);
                hi[i] = hi[i].max((to[i] + more).min(32_000) as i16);
            }
            flags |= solid.flags;
            if solid.flags & FINE != 0 {
                fine_bits |= solid.flags & ALL;
            }
            if solid.form < WITHIN && crate::kinds::material(solid.kind) == crate::kinds::GLASS {
                has_glass = true;
            }
        }
        if has_glass {
            fine_bits |= PART_HAS_GLASS;
        }
        self.part_raw_bounds.push((raw_lo, raw_hi));
        let (near, far) = self.sort_by_distance(first as usize);
        self.house.parts.push(Part { first, count: self.house.solids.len() as u32 - first, near, far, flags, fine_bits, piece: false, lo, hi });
    }

    /// Puts what is seen from near by before what is seen from afar, each in the order it was told: how many come before the
    /// end of the first, and before the start of the second. From afar a house is looked at in few solids, and near by in
    /// none of those. (The one frozen plan stays as it was told.)
    fn sort_by_distance(&mut self, first: usize) -> (u32, u32) {
        let told = &mut self.house.solids;
        if self.legacy_lights {
            return ((told.len() - first) as u32, 0);
        }
        let far: Vec<Solid> = told[first..].iter().filter(|s| s.flags & FAR != 0).map(|s| Solid { flags: s.flags & !NEAR, ..*s }).collect();
        let mut n = first;
        for i in first..told.len() {
            if told[i].flags & NEAR != 0 {
                told[n] = Solid { flags: told[i].flags & !FAR, ..told[i] };
                n += 1;
            }
        }
        told.truncate(n);
        told.extend(far);
        ((n - first) as u32, (n - first) as u32)
    }

    /// The same for a thing that stands in a room or an opening and is no wall: `LIGHT_BUILT`.
    pub fn thing(&mut self, name: String, tell: impl FnOnce(&mut Self)) -> u16 {
        self.light = true;
        let id = self.part(name, tell);
        self.light = false;
        id
    }

    /// A `thing` that stands or hangs in a room by itself, with what lies on it: who breaks it breaks all of it (`House::piece_column`).
    /// Not what is built in: a kitchen, a bath, a lift's doors, a front's joinery.
    pub fn piece(&mut self, name: String, tell: impl FnOnce(&mut Self)) -> u16 {
        let id = self.thing(name, tell);
        self.house.parts[usize::from(id)].piece = true;
        id
    }

    /// Stands a part at (a, y, o) of the present frame.
    pub fn stand(&mut self, part: u16, a: f32, y: f32, o: f32, turn: u8, mirrored: bool) {
        self.stack(part, [a, y, o], turn, mirrored, 1, 0);
    }

    /// Stands `up` of a part one over the other, each `rise` higher than the one under it: once a floor.
    pub fn stack(&mut self, part: u16, [a, y, o]: [f32; 3], turn: u8, mirrored: bool, up: u16, rise: i16) {
        if up == 0 {
            return;
        }
        let told = self.house.parts[usize::from(part)];
        if told.count == 0 {
            return;
        }
        let [x, z] = self.frame.world(a, o);
        let mut frame = Frame { at: [x, self.frame.at[1] + y, z], turn: self.frame.turned(turn), mirrored: self.frame.mirrored != mirrored, ..self.frame };
        let axis_aligned = frame.turn & 1 == 0 && frame.way.is_none();
        // On the house's own grid, whole quarter cells: what the page draws its faces on (`Lattice`).
        if axis_aligned {
            frame.at = frame.at.map(f32::round);
        }
        let [c, s] = frame.axes();
        let (mut lo, mut hi) = ([f32::INFINITY; 3], [f32::NEG_INFINITY; 3]);
        if axis_aligned {
            // For 90°-multiple turns, x and z each depend on a single local axis, so the union of solid boxes
            // attains the exact same min/max as transforming every solid's four corners.
            let (from, to) = self.part_raw_bounds[usize::from(part)];
            for a in [from[0], to[0]] {
                let fa = if frame.mirrored { -(a as f32) } else { a as f32 };
                for o in [from[2], to[2]] {
                    let fo = o as f32;
                    let wx = frame.at[0] + fa * c - fo * s;
                    let wz = frame.at[2] + fa * s + fo * c;
                    (lo[0], hi[0]) = (lo[0].min(wx), hi[0].max(wx));
                    (lo[2], hi[2]) = (lo[2].min(wz), hi[2].max(wz));
                }
            }
            lo[1] = from[1] as f32 + frame.at[1];
            hi[1] = to[1] as f32 + frame.at[1];
        } else {
            for solid in &self.house.solids[told.first as usize..(told.first + told.count) as usize] {
                let (from, to) = solid.reach();
                for a in [from[0], to[0]] {
                    let fa = if frame.mirrored { -(a as f32) } else { a as f32 };
                    for o in [from[2], to[2]] {
                        let fo = o as f32;
                        let wx = frame.at[0] + fa * c - fo * s;
                        let wz = frame.at[2] + fa * s + fo * c;
                        (lo[0], hi[0]) = (lo[0].min(wx), hi[0].max(wx));
                        (lo[2], hi[2]) = (lo[2].min(wz), hi[2].max(wz));
                    }
                }
                (lo[1], hi[1]) = (lo[1].min(from[1] as f32 + frame.at[1]), hi[1].max(to[1] as f32 + frame.at[1]));
            }
        }
        hi[1] += f32::from(up - 1) * f32::from(rise);
        let way = frame.way.map_or(0, |_| self.way([c, s]));
        self.house.places.push(Place {
            part,
            turn: frame.turn | u8::from(frame.mirrored) << 3,
            flags: told.flags,
            way,
            up,
            rise: rise.max(1),
            fine_bits: told.fine_bits,
            at: frame.at.map(|v| (v * PLACED).round() as i32),
            lo: lo.map(|v| (v - 0.1).floor() as i16),
            hi: hi.map(|v| (v + 0.1).ceil() as i16),
        });
    }

    /// The number of one of the house's own ways.
    fn way(&mut self, [c, s]: [f32; 2]) -> u16 {
        let ways = &mut self.house.ways;
        let known = ways.iter().position(|w| (w[0] - c).abs() + (w[1] - s).abs() < 1e-5);
        known.unwrap_or_else(|| {
            ways.push([c, s]);
            ways.len() - 1
        }) as u16 + 1
    }

    /// An upright wall along the present frame's `a`, its outside at low `o`, with a flat face on each side of it that is
    /// named in `faces`.
    pub fn wall(&mut self, kind: Kind, a: [i16; 2], y: [i16; 2], o: [i16; 2], levels: u8, faces: u8) {
        self.put(Solid::new(kind, a, y, o).seen(levels));
        for (bit, at, out) in [(OUTSIDE, o[0], -1.0f32), (INSIDE, o[1], 1.0)] {
            if faces & bit == 0 {
                continue;
            }
            let face = Face { indoors: faces & ROOMS == ROOMS || out > 0.0, ..self.face(a, y, at, out) };
            self.house.faces.push(face);
        }
    }

    /// The face of something at `o` of the present frame, looking to high `o` (`out` 1) or to the street (-1).
    pub fn face(&self, a: [i16; 2], y: [i16; 2], o: i16, out: f32) -> Face {
        let a = if self.frame.mirrored { [a[1], a[0]] } else { a };
        let (from, to) = (self.frame.world(f32::from(a[0]), f32::from(o)), self.frame.world(f32::from(a[1]), f32::from(o)));
        let [c, s] = self.frame.axes();
        Face { from, to, n: [-s * out, c * out], y: [f32::from(y[0]) + self.frame.at[1], f32::from(y[1]) + self.frame.at[1]], indoors: out > 0.0 }
    }

    /// A shop front to let, its glass at `o` of the present frame and its name's board hung at `board`.
    pub fn front(&mut self, a: [i16; 2], y: [i16; 2], o: i16, board: Option<[i16; 3]>) {
        let glass = self.face(a, y, o, -1.0);
        let board = board.map(|[a, y, o]| {
            let [x, z] = self.frame.world(f32::from(a), f32::from(o));
            [x, self.frame.at[1] + f32::from(y), z]
        });
        self.house.fronts.push(Front { glass, board });
    }

    /// The present frame has a grid of its own: over `a`, `o` and the heights `y`, all of which are its own.
    pub fn lattice(&mut self, a: [i16; 2], o: [i16; 2], y: [i16; 2]) {
        let foot = self.frame.at[1] as i16;
        let a = if self.frame.mirrored { [-a[1], -a[0]] } else { a };
        self.house.lattices.push(Lattice { at: [self.frame.at[0], self.frame.at[2]], turn: self.frame.turn, way: self.frame.axes(), a, o, y: y.map(|v| v + foot) });
    }

    pub fn lamp(&mut self, a: f32, y: f32, o: f32, warm: f32) {
        let [x, z] = self.frame.world(a, o);
        self.house.lamps.push(Lamp { at: [x, self.frame.at[1] + y, z], warm, out: self.out, hall: false });
    }

    /// A lamp of a hall behind shop fronts, which is high and is lit all evening.
    pub fn hall_lamp(&mut self, a: f32, y: f32, o: f32, warm: f32) {
        self.lamp(a, y, o, warm);
        if let Some(l) = self.house.lamps.last_mut() {
            (l.hall, l.out) = (true, false);
        }
    }

    /// Hangs a fitting on the wall at (a, y, o) of the present frame, the middle of its top line there: it looks to low `o`,
    /// as the wall does. Whoever sees it has it the right way round in a mirrored house too.
    pub fn fitting(&mut self, a: f32, y: f32, o: f32, fitting: Fitting) {
        let [x, z] = self.frame.world(a, o);
        // Its own `along` is to the right of who looks at it and its `out` is to them: the frame's `a` and `o` turned about.
        let (turn, yaw) = match self.frame.way {
            Some(_) => {
                let [c, s] = self.frame.axes();
                (4, -s.atan2(c))
            }
            None => ((12 - self.frame.turn) & 7, 0.0),
        };
        self.house.fittings.push(Fitting { at: [x, self.frame.at[1] + y, z], turn, yaw, ..fitting });
    }

    pub fn done(mut self, site: &Site, clears: [i16; 4]) -> House {
        self.house.seed = site.seed;
        self.house.lot = [site.width, site.depth];
        self.house.clears = clears;
        self.house.apron_ground = site.ground_knots();
        self.house.apron_streets = site.streets & !site.extras.wing_seams;
        // A partition that stands on each floor in one place is one face to the page.
        let mut faces: Vec<Face> = Vec::with_capacity(self.house.faces.len());
        for f in self.house.faces.drain(..) {
            match faces.iter_mut().find(|k| k.from == f.from && k.to == f.to && k.n == f.n && k.indoors == f.indoors) {
                Some(k) => k.y = [k.y[0].min(f.y[0]), k.y[1].max(f.y[1])],
                None => faces.push(f),
            }
        }
        self.house.faces = faces;
        self.house.settle();
        self.house
    }
}

/// A room of nothing but what the tests of furniture ask for, its floor the house's foot: each by its name, where its middle
/// stands (quarter cells) and how it is turned.
#[cfg(test)]
pub(crate) fn furnished_room(things: &[(&str, [f32; 3], u8)]) -> House {
    use super::{furniture, goods};
    use crate::kinds::*;
    let mut b = Builder::default();
    for &(name, [a, y, o], turn) in things {
        let cloth = kind(PLASTER, colour(0, 8));
        let part = match name {
            "cafe table" => goods::cafe_table_set(&mut b, cloth),
            "chair" => furniture::chair(&mut b, cloth),
            "counter" => goods::counter(&mut b, 96, kind(WOOD, colour(1, 4)), cloth),
            "lamp" => furniture::pendant(&mut b, 20, 12, cloth),
            "plant" => furniture::plant(&mut b, 9, 44, 19),
            "wall" => b.part("wall".into(), |b| b.put(Solid::new(cloth, [-4, 4], [0, 120], [-160, 160]))),
            "kitchen" => furniture::kitchen(&mut b, 120, 1),
            "lift" => goods::elevator_doors(&mut b, kind(STEEL, grey(8)), kind(STEEL, grey(3))),
            "lobby" => goods::elevator_doors(&mut b, kind(CONCRETE, colour(3, 0)), kind(STEEL, colour(3, 4))),
            "safe" => b.part("safe".into(), |b| b.put(Solid::new(kind(STEEL, grey(8)), [-20, 20], [0, 60], [-20, 20]))),
            _ => unreachable!("{name}"),
        };
        b.stand(part, a, y, o, turn, false);
    }
    b.house.settle();
    b.house
}
