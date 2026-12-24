//! A form's front as smooth pieces for the page to draw close by (#2580).
//!
//! A front's mouldings are cells, and on a street that does not run with the grid every edge of theirs is a flight of
//! 10 cm steps. Here a wall is asked again in its own measures, along itself and straight out of itself, so what comes
//! back is square to the wall: the same hoods, belts, rails and bays as boxes with clean edges. The page lays them over
//! the cells they were read from (`house-joinery.ts`), as `street_faces.rs` does for the ordinary fronts. No form writes
//! any of this: whatever `relief` answers is what is drawn. A form with bays only says where they are (`Front::bay`).
//!
//! Nothing here moves or adds a cell, so walls break, stand and collide as before.

use super::super::street_faces::StreetFace;
use super::*;
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;

/// The page's numbers for these pieces (`RUN.form`): a window, the front of a box, its top or underside, its end, and
/// the piece that rounds off an arched window.
pub(in crate::bay) const WINDOW: f32 = 50.0;
pub(in crate::bay) const PLATE: f32 = 51.0;
pub(in crate::bay) const LEVEL: f32 = 52.0;
pub(in crate::bay) const END: f32 = 53.0;
pub(in crate::bay) const ARCH: f32 = 54.0;

/// How many cells out a wall is read, and how far into a bay's own faces, where its windows are.
const LAYERS: i32 = 15;
const INNER: i32 = -3;
/// No kind has this number: a place that was not looked at.
const UNREAD: Kind = Kind::MAX;
/// How far a piece stands past the cells it covers. The corner of a cell reaches half its diagonal past its middle.
const COVER: f32 = 0.6;
/// A thing narrower than this keeps its own width: covering its cells whole would close the gaps in a railing.
const SLIM: f32 = 2.0;
/// The walls kept worked out. Past this, those that no longer stood in the last few calls go.
const KEPT: usize = 256;

/// A slanted or round bay as it leaves the wall: how far this place is from its middle, half its width, how far out it
/// stands and the height of its foot. The page draws it as flat faces that meet at `corners`, cells from its middle on
/// either side, the outermost first. A square bay needs none of this: it is a box like any other.
#[derive(Clone, Copy, Debug)]
pub(in crate::bay) struct Projection {
    pub(in crate::bay) mu: f32,
    pub(in crate::bay) half: f32,
    pub(in crate::bay) out: f32,
    pub(in crate::bay) from: i32,
    corners: [f32; 3],
    round: bool,
}

impl Projection {
    /// `turn` is where a slanted bay's front begins, and where a round one has the posts between its windows.
    pub(in crate::bay) fn new(plan: parts::Plan, mu: f32, half: f32, turn: f32, out: f32, from: i32) -> Option<Self> {
        let round = plan == parts::Plan::Round;
        let corners = if round { [half, half * 0.8, turn] } else { [half, turn, turn] };
        (plan != parts::Plan::Square).then_some(Self { mu, half, out, from, corners, round })
    }

    fn reach(&self, x: f32) -> f32 {
        if self.round {
            self.out * (1.0 - (x / self.half).powi(2)).max(0.0).sqrt()
        } else {
            self.out * ((self.half - x) / (self.half - self.corners[1]).max(1.0)).min(1.0)
        }
    }
}

/// The walls worked out so far, by the edge they stand on, with places counted from that edge's first corner, and the
/// last call that drew each.
#[derive(Default)]
pub(in crate::bay) struct Made(RefCell<BTreeMap<u32, (u32, Box<[StreetFace]>)>>);

impl Made {
    pub(in crate::bay) fn clear(&mut self) {
        self.0.get_mut().clear();
    }
}

/// The walls the last call for a street's pieces had to leave out, the nearest last, and the one being worked on.
///
/// A wall takes some milliseconds, and driving brings several a second. So none is worked out in the call that wants it:
/// `work` does a little in every frame, and a wall that is ready changes the street's revision, which has the page ask
/// again.
#[derive(Default)]
struct Desk {
    call: u32,
    /// The height of an eye on the ground where the call was made.
    eye: f32,
    ready: u32,
    packs: u32,
    waiting: Vec<Order>,
    busy: Option<Work>,
}

thread_local! {
    static DESK: RefCell<Desk> = RefCell::default();
    static READ: Cell<i32> = const { Cell::new(0) };
}

/// Starts one call for a street's pieces, seen from over a ground `ground` high.
pub(in crate::bay) fn begin(ground: i32) {
    DESK.with_borrow_mut(|d| {
        d.call = d.call.wrapping_add(1);
        d.eye = (ground + 17) as f32;
        d.waiting.clear();
    });
}

/// Ends it. `packs` is the generation of the places its walls stand in.
pub(in crate::bay) fn end(packs: u32) {
    DESK.with_borrow_mut(|d| {
        if d.packs != packs {
            d.packs = packs;
            d.busy = None;
        }
        d.waiting.sort_by(|a, b| b.far.total_cmp(&a.far));
    });
}

/// Changes whenever another wall is ready.
pub(in crate::bay) fn ready() -> u32 {
    DESK.with_borrow(|d| d.ready)
}

/// Works out some more of the walls the last call left out: about `places` places are read, some 80 ns each. Returns how
/// many walls are left.
pub(in crate::bay) fn work<'a>(packs: impl Iterator<Item = &'a Pack> + Clone, generation: u32, places: i32) -> u32 {
    DESK.with_borrow_mut(|d| {
        if d.packs != generation {
            // The walls stand elsewhere now, or not at all: the next call says which.
            d.waiting.clear();
            d.busy = None;
        }
        READ.set(0);
        while READ.get() < places {
            let Some(order) = d.busy.as_ref().map(|w| w.order).or_else(|| d.waiting.pop()) else { break };
            let Some(pack) = packs.clone().find(|p| std::ptr::from_ref(*p).addr() == order.pack) else { d.busy = None; continue };
            let Some(e) = order.edge(pack) else { d.busy = None; continue };
            let mut job = d.busy.take().unwrap_or_else(|| Work::new(order, &e));
            if !job.go_on(&e, places) {
                d.busy = Some(job);
                break;
            }
            let mut made = pack.made.0.borrow_mut();
            if made.len() >= KEPT {
                made.retain(|_, (call, _)| d.call.wrapping_sub(*call) < 4);
            }
            made.insert(order.at.side as u32, (d.call, job.out.into_boxed_slice()));
            d.ready = d.ready.wrapping_add(1);
        }
        d.waiting.len() as u32 + u32::from(d.busy.is_some())
    })
}

/// Where a street wall stands, as `street_faces.rs` found it.
#[derive(Clone, Copy)]
pub(in crate::bay) struct Place {
    pub(in crate::bay) side: usize,
    /// The first corner, the way along the wall, the way out of it, and its length.
    pub(in crate::bay) from: [i32; 3],
    pub(in crate::bay) along: [f32; 2],
    pub(in crate::bay) out: [f32; 2],
    pub(in crate::bay) long: f32,
    /// How far a piece runs on past each end for each cell it stands out, where the next wall turns away.
    pub(in crate::bay) turn: [f32; 2],
}

/// One street wall and the building it belongs to.
pub(in crate::bay) struct Edge<'a> {
    pub(in crate::bay) pack: &'a Pack,
    pub(in crate::bay) b: &'a Building,
    pub(in crate::bay) form: &'static dyn Front,
    pub(in crate::bay) at: Place,
}

/// A wall that waits to be worked out. The pack is only ever compared: it is looked up again before it is read.
#[derive(Clone, Copy)]
struct Order {
    pack: usize,
    building: usize,
    form: &'static dyn Front,
    at: Place,
    far: f32,
}

impl Order {
    fn edge<'a>(&self, pack: &'a Pack) -> Option<Edge<'a>> {
        pack.buildings.get(self.building).map(|b| Edge { pack, b, form: self.form, at: self.at })
    }
}

impl Edge<'_> {
    /// Adds this wall's pieces, seen from a corner of the world `eye`, or puts the wall down to be worked out.
    pub(in crate::bay) fn draw(&self, eye: [i32; 2], out: &mut Vec<StreetFace>) {
        let shift = [(self.at.from[0] - eye[0]) as f32, (self.at.from[1] - eye[1]) as f32];
        DESK.with_borrow_mut(|d| {
            if let Some((call, faces)) = self.pack.made.0.borrow_mut().get_mut(&(self.at.side as u32)) {
                *call = d.call;
                out.extend(faces.iter().map(|f| StreetFace { x: f.x + shift[0], z: f.z + shift[1], ..*f }).filter(|f| worth(f, d.eye)));
                return;
            }
            let Some(building) = self.pack.buildings.iter().position(|o| std::ptr::eq(o, self.b)) else { return };
            let u = -(shift[0] * self.at.along[0] + shift[1] * self.at.along[1]).clamp(-self.at.long, 0.0);
            let far = (shift[0] + self.at.along[0] * u).hypot(shift[1] + self.at.along[1] * u);
            d.waiting.push(Order { pack: std::ptr::from_ref(self.pack).addr(), building, form: self.form, at: self.at, far });
        });
    }
}

/// One wall part-way through: what stands on it, the flat parts still to be read, and the pieces so far.
struct Work {
    order: Order,
    site: Option<Site>,
    bays: Vec<Stand>,
    /// The wall itself last, so that it is read first.
    facets: Vec<Facet>,
    fill: Option<Fill>,
    out: Vec<StreetFace>,
}

impl Work {
    fn new(order: Order, e: &Edge) -> Self {
        let site = Site::new(e, order.building);
        let bays = site.as_ref().map_or_else(Vec::new, |s| Reader { e, s }.bays());
        let mut facets: Vec<Facet> = bays.iter().flat_map(Stand::facets).collect();
        facets.extend(site.as_ref().map(|s| Facet {
            at: [0.0, 0.0], along: [1.0, 0.0], out: [0.0, 1.0], wide: e.at.long, low: s.low, own: false, turn: e.at.turn, root: [false; 2],
        }));
        Self { order, site, bays, facets, fill: None, out: Vec::new() }
    }

    /// Reads on until `places` are read in all, and says whether the wall is done.
    fn go_on(&mut self, e: &Edge, places: i32) -> bool {
        let Some(site) = &self.site else { return true };
        let r = Reader { e, s: site };
        while let Some(f) = self.facets.last() {
            let bays: &[Stand] = if f.own { &[] } else { &self.bays };
            let fill = self.fill.get_or_insert_with(|| Fill::new(&r, f, bays));
            if !fill.go_on(&r, f, places) {
                return false;
            }
            r.cut(f, bays, fill, &mut self.out);
            self.fill = None;
            self.facets.pop();
        }
        true
    }
}

/// Whether a piece shows from the corner it is counted from. The page has room for some thousands, and the cells behind
/// a small far one are the same shape and colour to within the pixel it would cover.
fn worth(f: &StreetFace, eye: f32) -> bool {
    let toward = -(f.x * f.nx + f.z * f.nz);
    let away = f.x.hypot(f.z);
    // The page asks again only every 8 m.
    if f.form != LEVEL && f.form != END && toward < -90.0 {
        return false;
    }
    // Nobody sees the top of what is over their head, nor the underside of what is below. Who flies sees the cells.
    if f.form == LEVEL && (f.ground - eye) * f.canopy > 12.0 + away * 0.1 {
        return false;
    }
    if away < 160.0 || f.form == WINDOW {
        return true;
    }
    // Pixels to a cell, on a screen as wide as the owner's.
    let scale = 1500.0 / away;
    let (thin, area) = (f.width.min(f.height) * scale, f.width * f.height * scale * scale);
    let asked = match f.form {
        f if f == END => (8.0, 110.0),
        f if f == LEVEL => (6.0, 110.0),
        _ => (3.8, 60.0),
    };
    thin > asked.0 && area > asked.1
}

/// A bay found on a wall: its middle along the wall.
struct Stand {
    centre: f32,
    p: Projection,
}

impl Stand {
    fn facets(&self) -> Vec<Facet> {
        let p = &self.p;
        // The corners of the bay's plan from one side to the other.
        let mut plan: Vec<[f32; 2]> = p.corners.iter().map(|&x| [-x, p.reach(x)]).collect();
        plan.dedup();
        for i in (0..plan.len()).rev() {
            plan.push([-plan[i][0], plan[i][1]]);
        }
        let n = plan.len() - 1;
        let way = |i: usize| {
            let (a, c) = (plan[i], plan[i + 1]);
            let wide = (c[0] - a[0]).hypot(c[1] - a[1]).max(0.01);
            ([(c[0] - a[0]) / wide, (c[1] - a[1]) / wide], wide)
        };
        let bend = |i: usize| {
            // The turn from one face to the next: half of it is each one's share.
            let (a, c) = (way(i).0, way(i + 1).0);
            ((a[1] * c[0] - a[0] * c[1]) / (1.0 + a[0] * c[0] + a[1] * c[1]).max(0.2)).clamp(0.0, 1.0)
        };
        (0..n)
            .map(|i| {
                let (t, wide) = way(i);
                Facet {
                    at: [self.centre + plan[i][0], plan[i][1]],
                    along: t,
                    out: [-t[1], t[0]],
                    wide,
                    low: p.from,
                    own: true,
                    turn: [if i > 0 { bend(i - 1) } else { 0.0 }, if i + 1 < n { bend(i) } else { 0.0 }],
                    root: [i == 0, i + 1 == n],
                }
            })
            .collect()
    }
}

/// A flat part of a front in the wall's own plan: [cells along it, cells out of it].
struct Facet {
    at: [f32; 2],
    along: [f32; 2],
    out: [f32; 2],
    wide: f32,
    low: i32,
    /// Whether its own face is drawn too. The wall's is not: the march lays that on its plane already.
    own: bool,
    turn: [f32; 2],
    /// The ends that run into the wall.
    root: [bool; 2],
}

/// What stands on a wall by the metre: the pavement, the roof line and the survey's own reading of the place.
struct Slice {
    probe: Probe,
    ground: i32,
    top: i32,
    rise: i32,
    road: bool,
    stands: bool,
    /// How far out the world still counts a cell to this wall (`Pack::outline_idx`).
    reach: f32,
    floors: Floors,
}

/// A whole wall by the metre, and the heights between which it is read, from the building's own foot.
struct Site {
    slices: Vec<Slice>,
    low: i32,
    high: i32,
}

struct Reader<'a> {
    e: &'a Edge<'a>,
    s: &'a Site,
}

/// What a place shows to the street: how many cells out, what it is, and where that stops behind.
#[derive(Clone, Copy, PartialEq, Eq, Default)]
struct Shown {
    front: i8,
    back: i8,
    kind: Kind,
}

impl Site {
    fn new(e: &Edge, bi: usize) -> Option<Self> {
        let (pack, b, at) = (e.pack, e.b, &e.at);
        let n = at.long.ceil().max(1.0) as usize;
        let slices: Vec<Slice> = (0..n)
            .map(|i| {
                let u = (i as f32 + 0.5).min(at.long - 0.01);
                let on = [at.from[0] as f32 + at.along[0] * u, at.from[1] as f32 + at.along[1] * u];
                let mut probe = Probe { far: 1.0, along: u, round: u, long: at.long, looks: at.from[2], side: at.side as u32, on, ..Default::default() };
                frontage::fit(pack, b, &mut probe);
                let inward = [-at.out[0], -at.out[1]];
                let (x, z) = ((on[0] + at.out[0] * 1.5).floor() as i32, (on[1] + at.out[1] * 1.5).floor() as i32);
                let eave = pack.wall_top(bi, &probe, inward);
                let rise = parapet_at(b, &probe);
                Slice {
                    ground: pack.ground(x, z) - b.base,
                    top: eave.map_or(0, |e| e - b.base) + rise,
                    rise,
                    floors: Floors::of(e.form, b, &probe),
                    road: pack.carriageway(x, z),
                    reach: if at.from[2] >> 24 != 0 || (b.home && at.from[2] & 2 != 0) { OUT } else { 8 } as f32,
                    stands: eave.is_some_and(|e| !pack.stepped_eave(b, &probe, inward, e)),
                    probe,
                }
            })
            .collect();
        let low = slices.iter().map(|s| s.ground).min()? + 26;
        let high = slices.iter().filter(|s| s.stands).map(|s| s.top).max()? + 4;
        (high > low).then_some(Self { slices, low, high })
    }
}

impl Reader<'_> {
    fn slice(&self, u: f32) -> &Slice {
        &self.s.slices[(u.max(0.0) as usize).min(self.s.slices.len() - 1)]
    }

    /// The bays that stand on this wall, each once.
    fn bays(&self) -> Vec<Stand> {
        let mut found: Vec<Stand> = Vec::new();
        for s in self.s.slices.iter().filter(|s| s.stands) {
            let w = Wall::new(self.e.form, self.e.b, &s.probe, s.top - 20, s.top, s.top - 20 - s.ground, 0.0, 1);
            if let Some(p) = self.e.form.bay(&w).filter(|p| p.mu.abs() < p.half) {
                let centre = s.probe.along - p.mu;
                // The corbels under a bay are read with the wall: its own faces start where it has its full depth.
                let full = |up: &i32| self.kind(centre, p.out - 2.5, *up) != 0;
                let p = Projection { from: (p.from..p.from + 14).find(full).unwrap_or(p.from), ..p };
                if found.iter().all(|f| (f.centre - centre).abs() > 1.5) && centre - p.half > -2.0 && centre + p.half < self.e.at.long + 2.0 {
                    found.push(Stand { centre, p });
                }
            }
        }
        found
    }

    /// The kind of the cell at a place along the wall, `far` cells out of it, or 0.
    fn kind(&self, u: f32, far: f32, up: i32) -> Kind {
        let s = self.slice(u);
        let street = up - s.ground;
        if !s.stands || !(0.0..=self.e.at.long).contains(&u) || far <= 0.0 || far >= s.reach || (s.road && street < SKYBRIDGE_CLEAR)
            || s.probe.shop.is_some_and(|shop| up <= shop.belt)
        {
            return 0;
        }
        READ.set(READ.get() + 1);
        let probe = Probe { along: u, far, ..s.probe };
        let w = Wall { b: self.e.b, p: &probe, s: &self.e.b.arch.scheme, floors: s.floors, up, eave: s.top - s.rise, street, far, size: 1 };
        self.e.form.relief(&w).unwrap_or(0)
    }

    fn at(&self, f: &Facet, s: f32, d: f32) -> [f32; 2] {
        [f.at[0] + f.along[0] * s + f.out[0] * d, f.at[1] + f.along[1] * s + f.out[1] * d]
    }

    /// The kind at a place of a facet, `j` layers out of it.
    fn cell(&self, f: &Facet, s: f32, j: i32, up: i32) -> Kind {
        let [u, far] = self.at(f, s, j as f32 + 0.5);
        self.kind(u, far, up)
    }

    /// Whether a place still shows what a piece does there.
    fn same(&self, f: &Facet, s: f32, up: i32, me: Shown) -> bool {
        let j = i32::from(me.front);
        self.cell(f, s, j - 1, up) == me.kind && (j >= LAYERS || self.cell(f, s, j, up) == 0)
    }

    /// Cuts what a facet shows into pieces.
    fn cut(&self, f: &Facet, bays: &[Stand], fill: &Fill, out: &mut Vec<StreetFace>) {
        let &Fill { cols, rows, deep, inner, low, step, ref cells, .. } = fill;
        if rows == 0 {
            return;
        }
        let mut grid: Vec<Shown> = (0..cols * rows)
            .map(|i| {
                let at = |k: usize| Some(cells[k * cols * rows + i]).filter(|&k| k != UNREAD && k != 0);
                let Some(top) = (0..deep).rev().find(|&k| at(k).is_some()) else { return Shown::default() };
                let under = (0..top).rev().find(|&k| at(k).is_none()).map_or(0, |k| k + 1);
                Shown { front: (top as i32 + inner + 1) as i8, back: (under as i32 + inner) as i8, kind: cells[top * cols * rows + i] }
            })
            .collect();
        let from = out.len();
        let bars = join_panes(&mut grid, cols, rows, self.e.b.arch.scheme.sash);
        if !f.own {
            self.windows(f, bays, out);
        }
        // An arched head has a piece of its own that follows the curve. The steps of its cells stay behind that.
        let arches: Vec<[f32; 4]> = out[from..].iter().filter(|o| o.form == ARCH)
            .map(|o| {
                let u = o.x * self.e.at.along[0] + o.z * self.e.at.along[1];
                let low = o.ground - self.e.b.base as f32;
                [u - o.width * 0.5 - 0.5, u + o.width * 0.5 + 0.5, low, low + o.height]
            })
            .collect();
        Sheet { r: self, f, cols, rows, low, step, grid, bars, arches }.cut(out);
    }

    /// The openings of the wall itself.
    fn windows(&self, f: &Facet, bays: &[Stand], out: &mut Vec<StreetFace>) {
        let (e, b) = (self.e, self.e.b);
        let side = (e.at.side - b.first) as u32;
        let mut seen: Vec<(i32, i32)> = Vec::new();
        for s in self.s.slices.iter().filter(|s| s.stands) {
            let floors = Floors::of(e.form, b, &s.probe);
            for floor in 0..=floors.last() {
                let up = (floors.line(floor) + floors.line(floor + 1).min(floors.top)) / 2;
                let w = Wall::new(e.form, b, &s.probe, up, s.top, up - s.ground, 0.0, 1);
                let Some(o) = layout(e.form, &w).filter(|o| o.has_opening && o.mu.abs() < 1.0 && !seen.contains(&(o.floor, o.bay))) else { continue };
                let (bottom, centre) = (w.bottom(), s.probe.along - o.mu);
                let (sill, head) = (bottom + o.eff_foot, bottom + o.eff_head);
                let within = |u: f32| u >= 0.0 && u <= e.at.long;
                // The survey's doors and garages, and a climbing pavement, are cut before any window.
                let ground = [centre - o.half, centre, centre + o.half].into_iter().filter(|&u| within(u)).map(|u| self.slice(u).ground).max().unwrap_or(0);
                let detail = s.probe.looks >> 24;
                if !within(centre - o.half) || !within(centre + o.half) || sill < ground + 3
                    || (floor == 0 && detail & 12 != 0) || s.probe.house.garage.is_some_and(|g| sill < g + 28)
                    || s.probe.shop.is_some_and(|shop| sill <= shop.belt)
                    || bays.iter().any(|b| (centre - b.centre).abs() < b.p.half && head > b.p.from)
                {
                    continue;
                }
                seen.push((o.floor, o.bay));
                let shown = |x: f32, y: i32| self.cell(f, centre + x, 0, y) != 0;
                let middle = (sill + head) / 2;
                let cased = shown(-o.half - 0.7, middle) && shown(o.half + 0.7, middle);
                let glass = window_glass(b.seed, side, o.floor, o.bay, false);
                let panes = self.panes(&o, &s.probe, s.top, bottom, s.ground, centre);
                // In front of whatever corners of cells reach past the edge of the opening. The page draws the window as
                // far behind this as it belongs, with the reveal round it, in the paint of the casing or of the wall.
                let depth = if cased { 1.45 } else { 0.35 };
                let around = if cased {
                    self.cell(f, centre - o.half - 0.7, 0, middle)
                } else {
                    let p = Probe { along: centre - o.half - 1.5, far: 1.5, ..s.probe };
                    e.form.skin(&Wall::new(e.form, b, &p, middle, s.top, middle - s.ground, 1.5, 1)).filter(|&k| k != 0).unwrap_or(b.wall)
                };
                let seed = (b.seed % 4096 + o.bay as u32 * 3 + o.floor as u32 * 7 + side * 31) as f32;
                out.push(self.piece(f, centre, depth, WINDOW, sill as f32, 2.0 * (o.half + COVER), (head - sill) as f32,
                    seed, sash(b, cased, o.curve, around), f32::from(glass >> 8) + 256.0 * panes + 65536.0 * f32::from(around >> 8)));
                if o.curve != Curve::Flat {
                    // The surround may go all the way round, or stand over the head alone.
                    let crowned = cased || shown(0.0, head);
                    let k = if cased { around } else if crowned { self.cell(f, centre, 0, head) } else { b.wall };
                    let wide = o.half + if crowned { 1.6 } else { 0.8 };
                    let rise = if o.curve == Curve::Round { o.half } else { (o.half * 0.35).max(2.0) };
                    let over = if crowned { 1.9 } else { 0.8 };
                    out.push(self.piece(f, centre, if crowned { 1.75 } else { 0.45 }, ARCH, head as f32 - rise - 0.6, 2.0 * wide, rise + 0.6 + over,
                        f32::from(k), o.half, if o.curve == Curve::Round { o.half } else { -rise }));
                }
            }
        }
    }

    /// How a form divides its glass: columns and rows of panes, as `columns + 16 * rows`.
    fn panes(&self, o: &WindowBay, probe: &Probe, top: i32, bottom: i32, ground: i32, centre: f32) -> f32 {
        let bar = |mu: f32, fy: i32| {
            let mut p = *probe;
            p.along = centre + mu;
            let up = bottom + fy;
            let w = Wall::new(self.e.form, self.e.b, &p, up, top, up - ground, 1.5, 1);
            self.e.form.bar(&w, &WindowBay { mu, fy, ..*o })
        };
        let runs = |n: i32, f: &dyn Fn(i32) -> bool| (1..n).filter(|&i| f(i) && !f(i - 1)).count().min(14) as f32 + 1.0;
        let tall = o.eff_head - o.eff_foot;
        // Read along a line that no bar runs with: the clearest of a few.
        let columns = [2, 3, 4].into_iter().map(|fy| runs((o.half * 4.0) as i32, &|i| bar(i as f32 * 0.5 - o.half + 0.25, o.eff_foot + fy))).fold(15.0, f32::min);
        let rows = [0.31f32, 0.43, 0.17].into_iter().map(|t| runs(tall, &|i| bar(o.half * (t * 2.0 - 1.0), o.eff_foot + i))).fold(15.0, f32::min);
        columns + 16.0 * rows
    }

    #[allow(clippy::too_many_arguments, reason = "the lanes of one record")]
    fn piece(&self, f: &Facet, s: f32, d: f32, form: f32, ground: f32, width: f32, height: f32, seed: f32, canopy: f32, glass: f32) -> StreetFace {
        let e = self.e;
        let [u, far] = self.at(f, s, d);
        let way = |v: [f32; 2]| [e.at.along[0] * v[0] + e.at.out[0] * v[1], e.at.along[1] * v[0] + e.at.out[1] * v[1]];
        let (p, n) = (way([u, far]), way(f.out));
        StreetFace { x: p[0], ground: ground + e.b.base as f32, z: p[1], width, nx: n[0], nz: n[1], seed, canopy, edited: 0.0, form, height, glass }
    }
}

/// One facet being read. Everything on a wall is carried by something: it is found from the wall outwards, and the air
/// is not read.
struct Fill {
    cols: usize,
    rows: usize,
    deep: usize,
    /// The layer the first of `deep` stands for.
    inner: i32,
    low: i32,
    step: f32,
    /// Where the wall stops because a bay starts: the bay's own faces carry the belts and the cornice round it.
    foot: Vec<usize>,
    cells: Vec<Kind>,
    next: Vec<u32>,
}

impl Fill {
    fn new(r: &Reader, f: &Facet, bays: &[Stand]) -> Self {
        let (cols, low) = (f.wide.round().max(1.0) as usize, f.low.max(r.s.low));
        let rows = (r.s.high - low).max(0) as usize;
        let step = f.wide / cols as f32;
        let inner = if f.own { INNER } else { 0 };
        let deep = (LAYERS - inner) as usize;
        let foot = (0..cols)
            .map(|c| {
                let s = (c as f32 + 0.5) * step;
                bays.iter().filter(|b| (s - b.centre).abs() < b.p.half).map(|b| (b.p.from - low).max(0) as usize).min().unwrap_or(rows)
            })
            .collect();
        let first = if f.own { 1 - inner } else { 1 };
        let next = (0..(first as usize * cols * rows) as u32).collect();
        Self { cols, rows, deep, inner, low, step, foot, cells: vec![UNREAD; cols * rows * deep], next }
    }

    /// Reads on until `places` are read in all, and says whether nothing is left.
    fn go_on(&mut self, reader: &Reader, f: &Facet, places: i32) -> bool {
        let &mut Self { cols, rows, deep, .. } = self;
        while let Some(i) = self.next.pop() {
            let i = i as usize;
            let (k, r, c) = (i / (cols * rows), i / cols % rows, i % cols);
            if self.cells[i] != UNREAD {
                continue;
            }
            let kind = if r < self.foot[c] { reader.cell(f, (c as f32 + 0.5) * self.step, k as i32 + self.inner, self.low + r as i32) } else { 0 };
            self.cells[i] = kind;
            if kind != 0 {
                let near = [(c > 0, i.wrapping_sub(1)), (c + 1 < cols, i + 1), (r > 0, i.wrapping_sub(cols)), (r + 1 < rows, i + cols),
                    (k > 0, i.wrapping_sub(cols * rows)), (k + 1 < deep, i + cols * rows)];
                self.next.extend(near.into_iter().filter(|&(there, n)| there && self.cells[n] == UNREAD).map(|(_, n)| n as u32));
            }
            if READ.get() >= places {
                return self.next.is_empty();
            }
        }
        true
    }
}

/// What a window's record says of its look besides the glass: the paint of its sash, whether a casing stands round it, how
/// its head curves, and the material of what is `around` it, whose colour goes with the glass.
fn sash(b: &Building, cased: bool, curve: Curve, around: Kind) -> f32 {
    f32::from(b.arch.scheme.sash) + if cased { 65536.0 } else { 0.0 } + 131_072.0 * f32::from(curve as u8) + 524_288.0 * f32::from(material(around))
}

/// A bay's window is read as glass with the bars and the frame of its sash before it. Counts those to the glass, so that a
/// window is one piece, and returns which places they are.
fn join_panes(grid: &mut [Shown], cols: usize, rows: usize, sash: Kind) -> Vec<bool> {
    let mut bars = vec![false; grid.len()];
    let was = grid.to_vec();
    let get = |c: i32, r: i32| {
        let there = (0..cols as i32).contains(&c) && (0..rows as i32).contains(&r);
        if there { was[r as usize * cols + c as usize] } else { Shown::default() }
    };
    for (i, &me) in was.iter().enumerate().filter(|(_, s)| s.kind == sash) {
        let (c, r) = ((i % cols) as i32, (i / cols) as i32);
        let pane = |s: &Shown| s.kind != 0 && material(s.kind) == GLASS && (s.front - 1..=s.front + 2).contains(&me.front);
        let near = |dc: i32, dr: i32| (1..=2).map(|k| get(c + dc * k, r + dr * k)).find(pane);
        // Whether something stands before the sash on that side: the post or the rail that its frame is set in.
        let set = |dc: i32, dr: i32| (1..=2).map(|k| get(c + dc * k, r + dr * k)).any(|s| s.kind == 0 || s.front > me.front);
        let (left, right, under, over) = (near(-1, 0), near(1, 0), near(0, -1), near(0, 1));
        let corner = || [(-1, -1), (1, 1), (-1, 1), (1, -1)].into_iter().map(|(dc, dr)| get(c + dc, r + dr)).find(pane);
        let found = left.and(right).or(under.and(over))
            .or_else(|| right.filter(|_| set(-1, 0))).or_else(|| left.filter(|_| set(1, 0)))
            .or_else(|| over.filter(|_| set(0, -1))).or_else(|| under.filter(|_| set(0, 1)))
            .or_else(|| corner().filter(|_| [(-1, 0), (1, 0), (0, -1), (0, 1)].into_iter().any(|(dc, dr)| get(c + dc, r + dr).kind == sash)));
        if let Some(glass) = found {
            grid[i] = glass;
            bars[i] = true;
        }
    }
    bars
}

/// One facet's grid of what it shows, being cut into pieces.
struct Sheet<'a> {
    r: &'a Reader<'a>,
    f: &'a Facet,
    cols: usize,
    rows: usize,
    low: i32,
    step: f32,
    grid: Vec<Shown>,
    /// The bars and frames counted to the glass of a bay's windows.
    bars: Vec<bool>,
    /// The arched heads of its windows: from and to along the wall, and up it.
    arches: Vec<[f32; 4]>,
}

impl Sheet<'_> {
    fn get(&self, c: i32, r: i32) -> Shown {
        if c < 0 || r < 0 || c >= self.cols as i32 || r >= self.rows as i32 { Shown::default() } else { self.grid[r as usize * self.cols + c as usize] }
    }

    /// How far out a neighbour hides a piece that ends beside it. Anything at an end of the wall that turns is hidden.
    fn hidden(&self, n: Shown, me: Shown) -> f32 {
        if n.kind == 0 || n.back >= me.front { f32::from(me.back) } else { f32::from(n.front).max(f32::from(me.back)) }
    }

    fn cut(&self, out: &mut Vec<StreetFace>) {
        let mut done = vec![false; self.grid.len()];
        for r in 0..self.rows {
            for c in 0..self.cols {
                let i = r * self.cols + c;
                let me = self.grid[i];
                if me.kind == 0 || done[i] {
                    continue;
                }
                let same = |c: usize, r: usize| {
                    let o = self.grid[r * self.cols + c];
                    // The glass of a round bay lies now a cell nearer, now further.
                    !done[r * self.cols + c] && if material(me.kind) == GLASS { material(o.kind) == GLASS } else { o.kind == me.kind && o.front == me.front }
                };
                let mut c1 = c + 1;
                while c1 < self.cols && same(c1, r) {
                    c1 += 1;
                }
                let mut r1 = r + 1;
                while r1 < self.rows && (c..c1).all(|c| same(c, r1)) {
                    r1 += 1;
                }
                for y in r..r1 {
                    done[y * self.cols + c..y * self.cols + c1].fill(true);
                }
                self.piece(c, c1, r, r1, me, out);
            }
        }
    }

    /// Where a piece ends between two of the places that were read, to a sixteenth of a cell.
    fn edge(&self, inside: f32, outside: f32, up: i32, me: Shown) -> f32 {
        if outside <= 0.0 {
            return 0.0;
        }
        if outside >= self.f.wide {
            return self.f.wide;
        }
        let (mut a, mut b) = (inside, outside);
        for _ in 0..4 {
            let mid = (a + b) * 0.5;
            if self.r.same(self.f, mid, up, me) { a = mid } else { b = mid }
        }
        (a + b) * 0.5
    }

    fn piece(&self, c0: usize, c1: usize, r0: usize, r1: usize, me: Shown, out: &mut Vec<StreetFace>) {
        let (r, f) = (self.r, self.f);
        let mid = |c: i32| (c as f32 + 0.5) * self.step;
        let up = self.low + ((r0 + r1) / 2) as i32;
        let glass = material(me.kind) == GLASS;
        let (mut s0, mut s1) = if glass {
            (c0 as f32 * self.step, c1 as f32 * self.step)
        } else {
            (self.edge(mid(c0 as i32), mid(c0 as i32 - 1), up, me), self.edge(mid(c1 as i32 - 1), mid(c1 as i32), up, me))
        };
        let (y0, y1) = (self.low as f32 + r0 as f32, self.low as f32 + r1 as f32);
        let depth = f32::from(me.front) + COVER;
        if s1 - s0 < 0.25 {
            return;
        }
        if glass {
            // A window in a bay, set back in its frame.
            if s1 - s0 > 2.0 && r1 - r0 > 2 {
                let bar = |c: usize, r: usize| self.bars[r * self.cols + c];
                let runs = |n: usize, is: &dyn Fn(usize) -> bool| (1..n.max(1) - 1).filter(|&i| is(i) && !is(i - 1)).count().min(14) as f32 + 1.0;
                // Read along lines that no bar runs with: the clearest of a few.
                let columns = [2, 3, 4].map(|k| runs(c1 - c0, &|c| bar(c0 + c, (r0 + k).min(r1 - 1)))).into_iter().fold(15.0, f32::min);
                let lines = [1, 2, 3].map(|k| runs(r1 - r0, &|r| bar(c0 + (c1 - c0) * k / 4, r0 + r))).into_iter().fold(15.0, f32::min);
                let seed = (r.e.b.seed % 4096 + c0 as u32 * 3 + r0 as u32 * 7 + f.at[0].max(0.0) as u32) as f32;
                let sashed = (r0..r1).any(|r| (c0..c1).any(|c| bar(c, r)));
                let front = (r0..r1).flat_map(|r| (c0..c1).map(move |c| (c, r))).map(|(c, r)| self.grid[r * self.cols + c].front).max().unwrap_or(me.front);
                let depth = f32::from(front) + if sashed { 1.35 } else { 0.75 };
                // It goes on behind the posts it is set between, and into the corner where there is none.
                let past = |c: i32| if self.get(c, (r0 + r1) as i32 / 2).front >= front { COVER } else { 0.0 };
                let (s0, s1) = (s0 - past(c0 as i32 - 1), s1 + past(c1 as i32));
                let around = [c0 as i32 - 1, c1 as i32].map(|c| self.get(c, (r0 + r1) as i32 / 2).kind).into_iter().find(|&k| k != 0).unwrap_or(r.e.b.wall);
                out.push(r.piece(f, (s0 + s1) * 0.5, depth, WINDOW, y0, s1 - s0, y1 - y0, seed,
                    sash(r.e.b, false, Curve::Flat, around), f32::from(me.kind >> 8) + 256.0 * (columns + 16.0 * lines) + 65536.0 * f32::from(around >> 8)));
            }
            return;
        }
        let middle = [(s0 + s1) * 0.5, (y0 + y1) * 0.5];
        if me.front == 1 && self.arches.iter().any(|a| s0 > a[0] && s1 < a[1] && middle[1] > a[2] && middle[1] < a[3]) {
            return;
        }
        let (low, high) = (r0 as i32, r1 as i32);
        let bare = |c: i32, r: i32| self.hidden(self.get(c, r), me) < f32::from(me.front);
        let open = |c: i32| (low..high).any(|r| bare(c, r));
        let gap = |from: i32, by: i32| (1..=2).any(|k| self.get(from + by * k, low).kind == me.kind);
        let slim = s1 - s0 < SLIM;
        let grow = |end: usize, exposed: bool, close: bool| {
            let outer = if end == 0 { c0 == 0 } else { c1 == self.cols };
            if outer && f.root[end] {
                // Into the wall it grows from.
                depth.max(0.0) * f.out[1].max(0.0) / f.along[1].abs().max(0.3) + 0.5
            } else if outer && f.turn[end] > 0.0 {
                depth.max(0.0) * f.turn[end]
            } else if !exposed {
                0.0
            } else if slim || close {
                0.1
            } else {
                COVER
            }
        };
        let (left, right) = (open(c0 as i32 - 1), open(c1 as i32));
        s0 -= grow(0, left, gap(c0 as i32, -1));
        s1 += grow(1, right, gap(c1 as i32 - 1, 1));
        let (centre, wide) = ((s0 + s1) * 0.5, s1 - s0);
        let kind = f32::from(me.kind);
        out.push(r.piece(f, centre, depth, PLATE, y0 - 0.06, wide, y1 - y0 + 0.12, kind, 0.0, 0.0));
        if me.front < 1 {
            return;
        }
        // Its top and underside, and its ends, as far in as what stands beside it leaves them open.
        for (row, y, faces) in [(high, y1 + 0.06, 1.0), (low - 1, y0 - 0.06, -1.0)] {
            // Nobody in the street sees the top of a sill.
            if faces > 0.0 && me.front - me.back < 4 {
                continue;
            }
            let mut c = c0;
            while c < c1 {
                let nd = self.hidden(self.get(c as i32, row), me);
                let mut e = c + 1;
                while e < c1 && self.hidden(self.get(e as i32, row), me) == nd {
                    e += 1;
                }
                let (a, b) = (if c == c0 { s0 } else { c as f32 * self.step }, if e == c1 { s1 } else { e as f32 * self.step });
                let inner = if nd > 0.0 { nd + COVER } else { 0.0 };
                if depth - inner > 0.7 && (b - a) * (depth - inner) > 1.2 {
                    out.push(r.piece(f, (a + b) * 0.5, (inner + depth) * 0.5, LEVEL, y, b - a, depth - inner, kind, faces, 0.0));
                }
                c = e;
            }
        }
        if slim {
            return;
        }
        for (col, s, exposed, faces) in [(c0 as i32 - 1, s0, left, -1.0), (c1 as i32, s1, right, 1.0)] {
            if !exposed {
                continue;
            }
            // One for each stretch of it that nothing stands against.
            let mut from = low;
            while from < high {
                if !bare(col, from) {
                    from += 1;
                    continue;
                }
                let mut to = from + 1;
                while to < high && bare(col, to) {
                    to += 1;
                }
                let nd = (from..to).map(|r| self.hidden(self.get(col, r), me)).fold(f32::MAX, f32::min);
                let inner = if nd > 0.0 { nd + COVER } else { 0.0 };
                if depth - inner > 0.7 {
                    out.push(r.piece(f, s, (inner + depth) * 0.5, END, self.low as f32 + from as f32 - 0.06, depth - inner, (to - from) as f32 + 0.12, kind, faces, 0.0));
                }
                from = to;
            }
        }
    }
}
