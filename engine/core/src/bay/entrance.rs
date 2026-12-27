//! The street door of an ordinary building whose rooms are open. Fit once beside
//! the floor plan, then ask it for the cells of the wall, the porch and the steps
//! before the painted front. It takes nothing past the building's own projections.

use super::street_faces::edge_eave;
use super::{Building, CONCRETE, Kind, OUT, Probe, frontage, grey, kind, opening_layout, stoop_spec, window_glass};

const DECK: Kind = kind(CONCRETE, grey(5));
/// Half the clear way. The plan cuts six cells either side of a point that it
/// reports as a whole column, so its middle can lie up to 0.71 cells away.
const OPEN: f32 = 6.75;
/// Out to the far side of the two cells of casing.
const CASING: f32 = OPEN + 2.0;
/// Clear cells over the floor.
const HEAD: i32 = 21;
/// The wall. Everything deeper belongs to the floor plan.
const WALL: f32 = 3.0;
/// A level landing, then treads of 40 cm that each drop 20 cm.
const LANDING: f32 = 3.0;
const GOING: f32 = 4.0;
const RISE: i32 = 2;

/// The painted entry that the real door takes the place of, from its middle.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Stoop {
    at: f32,
    half: f32,
    head: i32,
}

/// `u` runs along the street edge and `d` out from it, both from the door.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Entrance {
    side: u32,
    column: [i32; 2],
    along: [f32; 2],
    out: [f32; 2],
    /// Where the door is on its edge, and how far its column lies behind it.
    start: f32,
    depth: f32,
    /// How far out this building may put cells (`Pack::outline_idx`).
    reach: f32,
    floor: i32,
    base: i32,
    /// The first row of the lintel. Glass fills any gap over the door.
    crown: i32,
    wall: Kind,
    trim: Kind,
    glass: Kind,
    stoop: Option<Stoop>,
    /// A painted opening that the door cuts, and the row over its head.
    window: Option<([f32; 2], i32)>,
}

impl Entrance {
    /// Compare geometry and materials. A tile-local vertex offset and
    /// the palette chosen from neighbouring houses are not dimensions.
    #[cfg(any(feature = "offline-tools", not(target_arch = "wasm32")))]
    pub(super) fn for_comparison(&mut self, first: usize) {
        self.side -= first as u32;
        for k in [&mut self.wall, &mut self.trim, &mut self.glass] {
            *k = Kind::from(crate::kinds::material(*k));
        }
    }

    /// `verts` are the building's own, from local side zero. `floor` is the last
    /// solid cell of the ground floor, `door` a local side and the first column
    /// inside it. None is no safe way in: leave the whole building closed.
    pub(super) fn fit(b: &Building, verts: &[[i32; 3]], floor: i32, door: (usize, [i32; 2])) -> Option<Self> {
        let (side, column) = door;
        let ring = verts.iter().position(|v| v[2] & 4 != 0).map_or(verts.len(), |i| i + 1);
        if !b.stands() || b.special != 0 || b.storey < 1 || verts.len() != b.count || ring < 3 || side >= ring {
            return None;
        }
        let looks = verts[side][2];
        if looks & 2 == 0 && !super::plan::other_side(&verts[..ring], side) {
            return None;
        }
        let point = |i: usize| [verts[i][0] as f64, verts[i][1] as f64];
        let area: f64 = (0..ring)
            .map(|i| (point(i), point((i + 1) % ring)))
            .map(|([x, z], [a, c])| x * c - z * a)
            .sum();
        let (a, c) = (point(side), point((side + 1) % ring));
        let long = (c[0] - a[0]).hypot(c[1] - a[1]);
        if area == 0.0 || long < 1.0 {
            return None;
        }
        let along = [(c[0] - a[0]) / long, (c[1] - a[1]) / long];
        let out = [along[1] * area.signum(), -along[0] * area.signum()];
        let from = [column[0] as f64 + 0.5 - a[0], column[1] as f64 + 0.5 - a[1]];
        let dot = |p: [f64; 2], q: [f64; 2]| p[0] * q[0] + p[1] * q[1];
        let (start, depth) = (dot(from, along), -dot(from, out));
        let casing = f64::from(CASING);
        let eave = edge_eave(looks, b.eave_med);
        if !(casing..=long - casing).contains(&start) || !(0.0..WALL as f64).contains(&depth) || eave < floor + HEAD + 3 {
            return None;
        }
        let detail = looks >> 24;
        let reach = if detail != 0 || looks & 2 != 0 && (b.home || b.traits.has_any()) { OUT } else { 8 } as f32;

        // No return, wing or yard of this building may stand in the passage or its reveal.
        let local = |i: usize| {
            let p = point(i);
            let p = [p[0] - a[0], p[1] - a[1]];
            [dot(p, along) - start, dot(p, out)]
        };
        let mut first = 0;
        for i in 0..verts.len() {
            let end = verts[i][2] & 4 != 0 || i + 1 == verts.len();
            let next = if end { first } else { i + 1 };
            if end {
                first = i + 1;
            }
            if i != side && enters(local(i), local(next), [-casing, casing], [-3.5, f64::from(reach)]) {
                return None;
            }
        }

        let (start, long) = (start as f32, long as f32);
        let mut p = Probe { side: (b.first + side) as u32, looks, long, along: start, ..Default::default() };
        let meets = |centre: f32, half: f32| (centre - start).abs() < half + CASING;
        // A carriage door is never cut. The caller may fit the plan's stair elsewhere.
        if detail & 4 != 0 && frontage::garage_spans(b, &p).0.iter().flatten().any(|&(centre, half)| meets(centre, half)) {
            return None;
        }
        // The last bay of a long row can carry one too (`frontage::house`).
        if detail & 12 == 8 && b.home && b.ground_floor == 0 && b.module >= 32 && long >= 3.0 * b.module as f32
            && meets(frontage::garage_center(b, &p), 15.8)
        {
            return None;
        }

        let central = b.traits.has_central_portal();
        let entry = (detail & 8 != 0).then(|| {
            stoop_spec(b, &p, eave - floor).map_or_else(
                || Stoop {
                    at: if central { long * 0.5 } else { frontage::paired_entry(long) } - start,
                    half: if central { 7.5 } else { 5.0 },
                    head: 27,
                },
                |s| Stoop { at: s.center - start, half: s.half_w, head: s.portal_h },
            )
        });
        let stoop = entry.filter(|s| s.at.abs() < s.half + 2.4 + CASING);
        // The lobby keeps the height of its portal, now over the door that opens.
        let tall = stoop.filter(|s| central && s.head > HEAD + 4 && eave >= floor + s.head + 3);
        let crown = tall.map_or(HEAD + 1, |s| s.head);

        let mut window: Option<([f32; 2], i32)> = None;
        for step in -4..=4 {
            let u = step as f32 * CASING / 4.0;
            p.along = start + u;
            for h in 1..=crown + 1 {
                let up = floor + h - b.base;
                let Some(w) = opening_layout(b, &p, up, eave - b.base, h, true) else { continue };
                if !w.has_opening || w.mu.abs() >= w.half || !(w.eff_foot..w.eff_head).contains(&w.fy) {
                    continue;
                }
                let (lo, hi) = (u - w.mu - w.half, u - w.mu + w.half);
                let top = floor + h - w.fy + w.eff_head;
                window = Some(window.map_or(([lo, hi], top), |([a, c], y)| ([a.min(lo), c.max(hi)], y.max(top))));
            }
        }

        Some(Self {
            side: p.side,
            column,
            along: along.map(|v| v as f32),
            out: out.map(|v| v as f32),
            start,
            depth: depth as f32,
            reach,
            floor,
            base: b.base,
            crown,
            wall: b.traits.effective_base_kind().unwrap_or(b.wall),
            trim: b.trim,
            glass: window_glass(b.seed, side as u32, 0, -1, true),
            stoop,
            window,
        })
    }

    fn local(&self, x: i32, z: i32) -> [f32; 2] {
        let (x, z) = ((x - self.column[0]) as f32, (z - self.column[1]) as f32);
        [x * self.along[0] + z * self.along[1], x * self.out[0] + z * self.out[1] - self.depth]
    }

    /// The top solid cell of the porch `d` out from the wall. Below the last
    /// whole tread there is only the pavement.
    fn tread(&self, d: f32) -> Option<i32> {
        let n = ((d - LANDING) / GOING).floor() as i32 + 1;
        let whole = ((self.reach - LANDING) / GOING) as i32;
        (n <= whole).then_some(self.floor - RISE * n.max(0))
    }

    /// Whether the door meets the street it faces. `walk` is the last solid cell
    /// of the pavement or yard at a column, or of the terrain in this building. It
    /// is None on a road, in a trunk or a fixture, off the map and wherever another
    /// building has the column, also in the wall: survey outlines overlap. It is
    /// asked from there to a metre past the porch. No step may pass 20 cm.
    #[cfg(any(test, not(target_arch = "wasm32")))]
    pub(super) fn connects(&self, walk: impl Fn(i32, i32) -> Option<i32>) -> bool {
        let far = self.reach + 10.0;
        let r = far.hypot(CASING).ceil() as i32 + 3;
        let [cx, cz] = self.column;
        let columns = || (cz - r..=cz + r).flat_map(move |z| (cx - r..=cx + r).map(move |x| (x, z)));
        // The foot is where the lowest tread still shows.
        let mut foot = 0.0f32;
        for (x, z) in columns() {
            let [u, d] = self.local(x, z);
            if u.abs() < CASING && (0.0..self.reach).contains(&d)
                && self.tread(d).is_some_and(|y| walk(x, z).is_some_and(|g| y > g))
            {
                foot = foot.max(d);
            }
        }
        // A column's top and whether that is bare pavement.
        let height = |x: i32, z: i32| {
            let [u, d] = self.local(x, z);
            if u.abs() >= CASING || d <= -WALL || d >= foot + 10.0 {
                return None;
            }
            Some(if d <= 0.0 {
                walk(x, z).filter(|&g| g <= self.floor + 1).map(|_| (self.floor, false))
            } else {
                walk(x, z).map(|g| self.tread(d).filter(|&y| y > g).map_or((g, true), |y| (y, false)))
            })
        };
        columns().all(|(x, z)| {
            let Some(here) = height(x, z) else { return true };
            let Some((here, bare)) = here else { return false };
            // Three cells on, a tread may meet a pavement that falls away. A bank
            // steeper than any street is no pavement.
            [(1, RISE, false), (3, RISE + 1, false), (5, RISE + 1, true)].into_iter().all(|(n, rise, bank)| {
                [(x + n, z), (x, z + n)].into_iter().all(|(x, z)| {
                    height(x, z).flatten().is_none_or(|(there, open)| bank && !(bare && open) || (there - here).abs() <= rise)
                })
            })
        })
    }

    /// Whether something painted or hung on side `side` of the pack, from `along[0]`
    /// to `along[1]` and between two rows, lies on the door or on what it replaced.
    pub(super) fn covers(&self, side: u32, along: [f32; 2], rows: [i32; 2]) -> bool {
        let [lo, hi] = along.map(|u| u - self.start);
        let hits = |a: f32, c: f32, top: i32| side == self.side && lo < c && hi > a && rows[0] <= top;
        hits(-CASING, CASING, self.floor + self.crown + 1)
            || self.stoop.is_some_and(|s| {
                let half = s.half + 2.4;
                hits(s.at - half, s.at + half, self.floor + s.head + 6)
            })
            || self.window.is_some_and(|([a, c], top)| hits(a - 1.5, c + 1.5, top))
    }

    /// The edge of the pack that this door is cut in.
    pub(super) fn side(&self) -> usize {
        self.side as usize
    }

    /// Whether a column outside the wall is this door's landing, its steps or the clear way over them.
    pub(super) fn porch(&self, x: i32, z: i32) -> bool {
        let [u, d] = self.local(x, z);
        u.abs() < CASING && (0.0..self.reach).contains(&d)
    }

    /// Whether the door puts its frame or a step over the ground here. A porch
    /// level with the pavement leaves it bare.
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn stands_on(&self, x: i32, z: i32, ground: i32) -> bool {
        let d = self.local(x, z)[1];
        self.porch(x, z) && (d < LANDING || self.tread(d).is_some_and(|y| y > ground))
    }

    /// `y` is the cell's middle and `ground` the last solid cell of the terrain or,
    /// outside, of the pavement with its kerb. Some(0) is air and None the ordinary
    /// building. Only at 10 cm: a coarser cell keeps the whole front.
    pub(super) fn cell(&self, p: &Probe, x: i32, y: i32, z: i32, size: i32, ground: i32) -> Option<Kind> {
        if size != 1 || y <= ground || p.far >= if p.inside { WALL } else { self.reach } {
            return None;
        }
        let [u, d] = self.local(x, z);
        let h = y - self.floor;
        let across = u.abs();
        if p.inside {
            if across < CASING && (-3.5..=0.5).contains(&d) && h <= self.crown + 1 {
                return Some(match h {
                    ..0 => self.wall,
                    0 => DECK,
                    1..=HEAD if across < OPEN => 0,
                    _ if across < OPEN && h > HEAD + 1 && h < self.crown => if p.far < 1.0 { 0 } else { self.glass },
                    _ => self.trim,
                });
            }
        } else if across < CASING && (0.0..self.reach).contains(&d) {
            if self.tread(d).is_some_and(|top| y <= top) {
                return Some(DECK);
            }
            if (self.crown..=self.crown + 1).contains(&h) && d < 2.5 || across >= OPEN && d < 1.8 && (1..self.crown).contains(&h) {
                return Some(self.trim);
            }
            if y <= self.floor.max(ground) + HEAD {
                return Some(0);
            }
        }
        // What is left of an entry or a window that the door cut goes with it.
        if p.side != self.side {
            return None;
        }
        let gone = if p.inside { self.wall } else { 0 };
        if let Some(s) = self.stoop {
            let entry = p.house.steps.or(p.house.threshold).map_or(ground, |grade| self.base + grade);
            let dx = (u - s.at).abs();
            if y - entry <= s.head + 2 && dx < s.half + 2.4 || !p.inside && p.house.steps.is_some() && y - entry <= 19 && dx < 15.0 {
                return Some(gone);
            }
        }
        let ([lo, hi], top) = self.window?;
        (p.shop.is_none() && y <= top && u > lo - 1.5 && u < hi + 1.5 && (p.inside || p.far < WALL)).then_some(gone)
    }
}

/// Whether the segment from `a` to `b` crosses a box, by clipping it to each side.
fn enters(a: [f64; 2], b: [f64; 2], u: [f64; 2], d: [f64; 2]) -> bool {
    let (mut from, mut to) = (0.0f64, 1.0f64);
    for (i, [lo, hi]) in [u, d].into_iter().enumerate() {
        let run = b[i] - a[i];
        if run == 0.0 {
            if a[i] <= lo || a[i] >= hi {
                return false;
            }
            continue;
        }
        let (s, t) = ((lo - a[i]) / run, (hi - a[i]) / run);
        from = from.max(s.min(t));
        to = to.min(s.max(t));
    }
    from < to
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bay::{
        BayForm, NONE, PAVEMENT, Pack, ROAD, What, column, ground_kind, kind_past_heroes, read, stoop_alcove, trait_sockets,
    };
    use crate::kinds::PLASTER;
    use crate::scratch::Run;

    const EAVE: i32 = 200;

    /// A street wall along the first side, square to it or turned by a 3-4-5
    /// triangle, a pavement of 40 cells and a road beyond.
    #[derive(Clone, Copy)]
    struct Lot {
        turned: bool,
        /// Corners as (along the street, back from it) and the first side's detail bits.
        plan: &'static [[i32; 2]],
        detail: i32,
        home: bool,
        ground_floor: i32,
        /// Pavement height at (along, out).
        grade: fn(f64, f64) -> f64,
    }

    const LEVEL: fn(f64, f64) -> f64 = |_, _| 100.0;
    const BOX: &[[i32; 2]] = &[[0, 0], [160, 0], [160, 120], [0, 120]];
    const HOUSE: Lot = Lot { turned: false, plan: BOX, detail: 8, home: true, ground_floor: 0, grade: LEVEL };

    impl Lot {
        fn world(&self, [u, d]: [i32; 2]) -> [i32; 2] {
            if self.turned { [300 + (4 * u - 3 * d) / 5, 200 + (3 * u + 4 * d) / 5] } else { [240 + u, 240 + d] }
        }

        /// (along, back) of a column's middle.
        fn local(&self, x: i32, z: i32) -> [f64; 2] {
            let (x, z) = (x as f64 + 0.5, z as f64 + 0.5);
            if self.turned {
                let (x, z) = (x - 300.0, z - 200.0);
                [(4.0 * x + 3.0 * z) / 5.0, (4.0 * z - 3.0 * x) / 5.0]
            } else {
                [x - 240.0, z - 240.0]
            }
        }

        fn door(&self, u: f64) -> [i32; 2] {
            let [o, a, b] = [[0, 0], [100, 0], [0, 100]].map(|p| self.world(p).map(f64::from));
            std::array::from_fn(|i| (o[i] + (a[i] - o[i]) * u / 100.0 + (b[i] - o[i]) * 0.008).floor() as i32)
        }

        fn pack(&self) -> Pack {
            let (gw, tw) = (65, 128);
            let mut raw = Vec::new();
            for v in [0x3159_4142, 0, 0, 640, 10, gw, 0, 0, 5, tw, 0, 0, 1, self.plan.len() as i32, 0, 0] {
                raw.extend(i32::to_le_bytes(v));
            }
            for j in 0..gw {
                for i in 0..gw {
                    let [u, back] = self.local(i * 10, j * 10);
                    raw.extend(((self.grade)(u, -back).round() as i16).to_le_bytes());
                }
            }
            let cells = || (0..tw * tw).map(|k| self.local(k % tw * 5 + 2, k / tw * 5 + 2));
            for [u, back] in cells() {
                raw.extend(if (0.0..160.0).contains(&u) && (0.0..120.0).contains(&back) { EAVE as i16 } else { NONE }.to_le_bytes());
            }
            raw.extend(cells().map(|[_, back]| if back < -40.0 { ROAD } else { PAVEMENT }));
            raw.extend(std::iter::repeat_n(3u8, (tw * tw) as usize));
            let style = 32 | 36 << 8 | i32::from(self.home) << 16 | self.ground_floor << 20 | 5 << 24;
            for v in [0, self.plan.len() as i32, kind(PLASTER, grey(2)) as i32, kind(PLASTER, grey(4)) as i32, style, 100] {
                raw.extend(i32::to_le_bytes(v));
            }
            for (i, &p) in self.plan.iter().enumerate() {
                let [x, z] = self.world(p);
                let end = if i + 1 == self.plan.len() { 4 } else { 0 };
                let look = 128 | EAVE << 8 | end | if i == 0 { 3 | self.detail << 24 } else { 1 };
                for v in [x, z, look] {
                    raw.extend(i32::to_le_bytes(v));
                }
            }
            read(&raw).expect("a whole pack")
        }
    }

    /// The street with the building's own cells, then the open ground floor. The
    /// integration owner's order (`P/real-entrances/contract.md`).
    struct Street {
        packs: Vec<Pack>,
        door: Option<Entrance>,
        floor: i32,
    }

    impl Street {
        fn new(lot: &Lot, floor: i32, u: f64) -> Self {
            Self::of(lot.pack(), floor, lot.door(u))
        }

        fn of(pack: Pack, floor: i32, door: [i32; 2]) -> Self {
            let b = &pack.buildings[0];
            let door = Entrance::fit(b, &pack.verts[b.first..b.first + b.count], floor, (0, door));
            Self { packs: vec![pack], door, floor }
        }

        fn kind(&self, x: i32, y: i32, z: i32) -> Kind {
            let c = column(&self.packs, x, z, 1);
            if let Some(k) = ground_kind(&c, x, y, z, 1) {
                return k;
            }
            let Some(door) = &self.door else { return kind_past_heroes(&c, x, y, z, 1) };
            let mine = match &c.what {
                What::In(b, p, roof, ..) => door.cell(p, x, y, z, 1, c.g).or_else(|| {
                    let old = || {
                        let entry = p.house.steps.or(p.house.threshold).map_or(c.g, |g| b.base + g);
                        (p.looks >> 24 & 8 != 0 && !door.covers(p.side, [p.along; 2], [y; 2]))
                            .then(|| stoop_alcove(b, p, roof.roof - entry, y - entry, p.far, 1))?
                    };
                    let h = y - self.floor;
                    old().or((p.far >= WALL && (0..=24).contains(&h)).then_some(if h % 24 == 0 { DECK } else { 0 }))
                }),
                What::By(_, p, ..) if y > c.g + c.kerb => door.cell(p, x, y, z, 1, c.g + c.kerb),
                _ => None,
            };
            mine.unwrap_or_else(|| kind_past_heroes(&c, x, y, z, 1))
        }

        fn walk(&self, x: i32, z: i32) -> Option<i32> {
            let p = &self.packs[0];
            let c = column(&self.packs, x, z, 1);
            match c.what {
                What::In(..) => Some(c.g),
                What::Open | What::By(..) => (p.class[p.cell(x, z)?] & 7 == PAVEMENT).then_some(c.g + c.kerb),
                _ => None,
            }
        }

        fn connects(&self) -> bool {
            self.door.is_some_and(|door| door.connects(|x, z| self.walk(x, z)))
        }

        /// The page's own walker, from 38 cells out on the pavement to two metres
        /// inside and back. Some(where it stopped) if it never got there.
        fn walker_stops(&self, lot: &Lot, u: f64) -> Option<[f64; 3]> {
            use crate::{Edit, bodies::Bodies};
            let near = lot.door(u);
            let [ax, az] = lot.world([5, 0]);
            let [ox, oz] = lot.world([0, 0]);
            let across = [(ax - ox) as f64 / 5.0, (az - oz) as f64 / 5.0];
            let n = across[0].hypot(across[1]);
            let into = [-across[1] / n, across[0] / n];
            let move_by = [700 - near[0], 2300, 4070 - near[1]];
            let mut runs = Vec::new();
            for y in 80..EAVE {
                for z in near[1] - 46..=near[1] + 46 {
                    for x in near[0] - 46..=near[0] + 46 {
                        let kind = self.kind(x, y, z);
                        if kind != 0 {
                            runs.push(Run { x0: x + move_by[0], x1: x + 1 + move_by[0], y: y + move_by[1], z: z + move_by[2], kind });
                        }
                    }
                }
            }
            let mut bodies = Bodies::new();
            bodies.ground.push(Edit::Runs(runs), false, None);
            let at = |d: f64| [700.5 + into[0] * d, 4070.5 + into[1] * d];
            let from = at(-38.0);
            let (fx, fz) = (from[0].floor() as i32, from[1].floor() as i32);
            let y = self.walk(fx - move_by[0], fz - move_by[2]).expect("a pavement to start on");
            let id = bodies.figure([4, 14, 3], [fx - 2, y + 2304, fz - 1]);
            assert!(bodies.motor(id, &[0., 1.5, 300., 70., 0., 0., 0., 30., 8., 38., 2000., 2., 0.5, 1.5, 6., 0., 1.]));
            let step = |s: &mut Bodies, heading: f32, go: f32| {
                s.walk(id, heading, go, 0., 0., false);
                s.out.clear();
                s.advance(1. / 60.);
            };
            (0..60).for_each(|_| step(&mut bodies, 0., 0.));
            for (goal, floor) in [(at(20.0), Some(self.floor)), (from, None)] {
                let mut there = false;
                for _ in 0..900 {
                    let p = bodies.place_of(&bodies.list[0]);
                    let (dx, dz) = (goal[0] - p[0], goal[1] - p[2]);
                    there = dx.hypot(dz) < 1.0;
                    if there { break }
                    step(&mut bodies, dz.atan2(dx) as f32, (dx.hypot(dz) as f32 * 0.14).min(0.31));
                }
                (0..40).for_each(|_| step(&mut bodies, 0., 0.));
                let p = bodies.place_of(&bodies.list[0]);
                // The middle of a figure 14 cells tall, on legs that hold it 3.1 off the floor.
                let high = floor.is_none_or(|y| (p[1] - f64::from(y + 2301) - 10.1).abs() < 1.0);
                if !there || !high {
                    return Some(p);
                }
            }
            None
        }
    }

    /// Every cell a person fills on the way from the pavement to the room.
    fn blocked(s: &Street, lot: &Lot, u: f64) -> Vec<[i32; 3]> {
        let mut hits = Vec::new();
        for (x, z) in (0..640).flat_map(|z| (0..640).map(move |x| (x, z))) {
            let [a, back] = lot.local(x, z);
            if (a - u).abs() >= 6.0 || !(-15.0..3.0).contains(&back) {
                continue;
            }
            let top = s.floor.max(s.walk(x, z).unwrap_or(i32::MIN));
            hits.extend((top + 1..=s.floor + HEAD).filter(|&y| s.kind(x, y, z) != 0).map(|y| [x, y, z]));
        }
        hits
    }

    #[test]
    fn the_painted_front_is_shut_and_the_fitted_door_is_a_way_in() {
        for lot in [HOUSE, Lot { turned: true, ..HOUSE }, Lot { detail: 0, ground_floor: 1, ..HOUSE }] {
            for u in [20.0, 27.0, 80.0] {
                let mut s = Street::new(&lot, 101, u);
                assert!(s.connects(), "{u} {}", lot.turned);
                assert_eq!(blocked(&s, &lot, u), Vec::<[i32; 3]>::new(), "{u} {}", lot.turned);
                assert_eq!(s.walker_stops(&lot, u), None, "{u} {}", lot.turned);
                s.door = None;
                assert!(!blocked(&s, &lot, u).is_empty());
                assert!(s.walker_stops(&lot, u).is_some(), "the old front let someone through at {u}");
            }
        }
    }

    #[test]
    fn steps_carry_a_raised_floor_down_to_a_sloping_pavement() {
        for turned in [false, true] {
            // Down the street at 6%, and with a floor from flush to 80 cm up.
            let lot = Lot { turned, grade: |u, _| 100.0 + u * 0.06, ..HOUSE };
            for rise in [1, 3, 5, 7] {
                let s = Street::new(&lot, 106 + rise, 80.0);
                assert!(s.connects(), "rise {rise} {turned}");
                assert_eq!(blocked(&s, &lot, 80.0), Vec::<[i32; 3]>::new(), "rise {rise} {turned}");
                assert_eq!(s.walker_stops(&lot, 80.0), None, "rise {rise} {turned}");
            }
        }
    }

    #[test]
    fn a_floor_out_of_reach_of_the_street_is_refused() {
        let short = Lot { home: false, detail: 0, ..HOUSE };
        for (lot, floor, want) in [
            (HOUSE, 101, true),
            (HOUSE, 109, true),
            (HOUSE, 110, false),
            (HOUSE, 98, false),
            // A plain block keeps only eight cells of projections: one tread.
            (short, 105, true),
            (short, 106, false),
            // A bank past the door, too steep for a pavement.
            (Lot { grade: |_, out| 100.0 - (out - 2.0).clamp(0.0, 30.0), ..HOUSE }, 101, false),
        ] {
            assert_eq!(Street::new(&lot, floor, 80.0).connects(), want, "floor {floor}");
        }
        let s = Street::new(&HOUSE, 101, 80.0);
        let door = s.door.unwrap();
        let z = |x: i32, z: i32| (z >= 232).then(|| s.walk(x, z)).flatten();
        assert!(!door.connects(z), "a road 80 cm from the door");
        assert!(!door.connects(|x, z| if (x, z) == (321, 234) { None } else { s.walk(x, z) }), "a trunk in the way");
        assert!(!door.connects(|x, z| if (x, z) == (321, 241) { None } else { s.walk(x, z) }), "another outline over the wall");
        assert!(!door.connects(|x, z| if z >= 240 { Some(104) } else { s.walk(x, z) }), "a bank inside the wall");
    }

    #[test]
    fn an_entry_or_window_the_door_cuts_goes_whole() {
        for turned in [false, true] {
            let lot = Lot { turned, ..HOUSE };
            // The painted stoop of this front stands 20 cells along it, 15 wide.
            for u in [20.0, 31.0] {
                let s = Street::new(&lot, 101, u);
                let door = s.door.unwrap();
                assert!(door.stoop.is_some());
                let bare = Street { packs: vec![lot.pack()], door: None, floor: 101 };
                let mut old = 0;
                for (x, z) in (0..640).flat_map(|z| (0..640).map(move |x| (x, z))) {
                    let [a, back] = lot.local(x, z);
                    let clear = (a - u).abs() >= f64::from(CASING) + 1.0 && (0.0..38.0).contains(&a);
                    if !clear || !(-14.0..3.0).contains(&back) {
                        continue;
                    }
                    for y in 102..=130 {
                        let want = if back > 0.0 { door.wall } else { 0 };
                        assert_eq!(s.kind(x, y, z), want, "{x} {y} {z} at ({a}, {back}) by a door at {u}");
                        old += i32::from(bare.kind(x, y, z) != want);
                    }
                }
                assert!(old > 100, "the painted entry was not there to begin with");
            }
        }
        // A ground window, cut near one jamb, leaves no sliver of glass.
        let lot = Lot { detail: 0, home: false, ground_floor: 0, ..HOUSE };
        let pack = lot.pack();
        let bare = Street { packs: vec![lot.pack()], door: None, floor: 101 };
        let glass = |s: &Street, u: i32| (102..124).any(|y| crate::kinds::material(s.kind(240 + u, y, 241)) == crate::kinds::GLASS);
        let lit: Vec<i32> = (0..160).filter(|&u| glass(&bare, u)).collect();
        let first = lit[0];
        let end = (first..160).find(|u| !lit.contains(u) && !lit.contains(&(u + 1)) && !lit.contains(&(u + 2))).unwrap();
        let next = *lit.iter().find(|&&u| u > end).unwrap();
        let s = Street::of(pack, 101, [240 + end - 10, 240]);
        assert!(s.door.unwrap().window.is_some());
        assert!((first..end).all(|u| !glass(&s, u)), "a sliver of the cut window is left");
        assert!(glass(&s, next), "the next window went too");
    }

    #[test]
    fn nothing_else_on_the_front_or_past_it_changes() {
        for lot in [HOUSE, Lot { turned: true, ..HOUSE }, Lot { detail: 0, ground_floor: 1, ..HOUSE }] {
            let s = Street::new(&lot, 101, 80.0);
            let door = s.door.unwrap();
            for (x, z) in (0..640).flat_map(|z| (0..640).map(move |x| (x, z))) {
                let [a, back] = lot.local(x, z);
                if !(-60.0..WALL.into()).contains(&back) || !(-20.0..180.0).contains(&a) {
                    continue;
                }
                let c = column(&s.packs, x, z, 1);
                let (What::In(_, p, ..) | What::By(_, p, ..)) = &c.what else { continue };
                let ground = c.g + if p.inside { 0 } else { c.kerb };
                for y in 95..EAVE + 4 {
                    let made = door.cell(p, x, y, z, 1, ground);
                    // A cut window can be a module of 36 cells wide. Nothing reaches past it.
                    if y <= ground || y > 101 + HEAD + 2 || (a - 80.0).abs() > 45.0 || !door.covers(p.side, [p.along; 2], [y; 2]) {
                        assert_eq!(made, None, "{x} {y} {z}");
                    }
                    assert_eq!(door.cell(p, x, y, z, 2, ground), None);
                }
            }
        }
    }

    #[test]
    fn a_painted_entry_elsewhere_stays_shut() {
        for turned in [false, true] {
            let lot = Lot { turned, ..HOUSE };
            let s = Street::new(&lot, 101, 100.0);
            assert!(s.door.unwrap().stoop.is_none());
            // Straight lines through the old door must meet something solid.
            for a in 14..27 {
                for y in 110..122 {
                    let solid = (-20..=70).any(|k| {
                        let [o, i, j] = [[0, 0], [100, 0], [0, 100]].map(|p| lot.world(p).map(f64::from));
                        let [x, z] = std::array::from_fn(|n| {
                            o[n] + (i[n] - o[n]) * (f64::from(a) + 0.5) / 100.0 + (j[n] - o[n]) * f64::from(k) / 1000.0
                        }).map(|v: f64| v.floor() as i32);
                        s.kind(x, y, z) != 0
                    });
                    assert!(solid, "a second way in at {a} {y} {turned}");
                }
            }
        }
    }

    #[test]
    fn a_lobby_keeps_the_height_of_its_portal_over_the_real_door() {
        let mut pack = Lot { home: false, ..HOUSE }.pack();
        pack.buildings[0].traits.sockets = trait_sockets::CENTRAL_PORTAL;
        pack.buildings[0].traits.bay_form = BayForm::None;
        let lot = Lot { home: false, ..HOUSE };
        let s = Street::of(pack, 101, lot.door(80.0));
        assert_eq!(s.door.unwrap().crown, 28);
        assert!(s.connects());
        assert_eq!(blocked(&s, &lot, 80.0), Vec::<[i32; 3]>::new());
        assert_eq!(s.walker_stops(&lot, 80.0), None);
        let light = |y| crate::kinds::material(s.kind(320, y, 241));
        assert_eq!((light(123), light(124), light(128), light(129)), (PLASTER, crate::kinds::GLASS, crate::kinds::GLASS, PLASTER));
        assert_eq!(s.kind(320, 129, 238), s.door.unwrap().trim);
    }

    #[test]
    fn unsafe_places_are_refused() {
        let fit = |lot: Lot, floor: i32, side: usize, column: [i32; 2]| {
            let pack = lot.pack();
            let b = &pack.buildings[0];
            Entrance::fit(b, &pack.verts, floor, (side, column)).is_some()
        };
        let at = |u: f64| HOUSE.door(u);
        assert!(fit(HOUSE, 101, 0, at(80.0)));
        assert!(!fit(HOUSE, 101, 1, at(80.0)), "not a street side");
        assert!(!fit(HOUSE, 101, 4, at(80.0)), "no such side");
        assert!(!fit(HOUSE, 101, 0, at(5.0)), "no room for the jamb");
        assert!(!fit(HOUSE, 101, 0, [320, 260]), "not beside the wall");
        assert!(!fit(HOUSE, EAVE - HEAD - 2, 0, at(80.0)), "no lintel under the eave");
        // The carriage door of a 160 front stands at 105.6, 19 cells each way.
        let garage = Lot { detail: 12, ..HOUSE };
        assert!(!fit(garage, 101, 0, at(80.0)) && fit(garage, 101, 0, at(60.0)));
        // The last 36 cell bay of a long home can be one too.
        assert!(!fit(HOUSE, 101, 0, at(130.0)));
        // A wing beside the door, and a yard behind its wall.
        const WING: &[[i32; 2]] = &[[40, 0], [160, 0], [160, 120], [0, 120], [0, -30], [40, -30]];
        assert!(fit(Lot { plan: WING, detail: 0, ..HOUSE }, 101, 0, at(50.0)), "a return clear of the jamb");
        const PORCH: &[[i32; 2]] = &[[40, 0], [160, 0], [160, 120], [0, 120], [0, -30], [90, -30], [90, -10], [40, -10]];
        assert!(!fit(Lot { plan: PORCH, detail: 0, ..HOUSE }, 101, 0, at(70.0)), "a wing across the way");
        assert!(fit(Lot { plan: PORCH, detail: 0, ..HOUSE }, 101, 0, at(110.0)));
    }
}
