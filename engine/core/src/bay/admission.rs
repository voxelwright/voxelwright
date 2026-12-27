//! Native selection of entrances and stair shafts on the same cleared,
//! clipped survey that the game uses. Coordinates are absolute decimetres.
//! There is no search for a different door when a player streams a tile.

use super::approach::Approach;
pub use super::approach::{Around, Streets};
use super::building_rules::{PlanRecord, outline};
use super::envelope::Rooms;
use super::*;

/// The least share of a floor that must be open to someone at the stair.
pub const REACH: f64 = 0.95;

pub struct SurveyTile(pub(super) Pack);

/// Survey one footprint once, even if it takes several stair placements.
/// Only the native fitter needs this map. A low wing can drop out part
/// way up while its neighbour still has a floor behind a solid wall.
pub(super) struct FloorSpace<'a> {
    building: &'a Building,
    columns: Vec<Option<RoomColumn>>,
}

struct RoomColumn {
    far: f32,
    ceiling: i32,
    roof: i32,
    stack: envelope::Stack,
}

impl FloorSpace<'_> {
    pub(super) fn reach(&self, p: &plan::Plan, floor: i32) -> f64 {
        let b = self.building;
        let Some(y) = p.floor_y(floor) else { return 0. };
        let width = (b.high[0] - b.low[0] + 1) as usize;
        p.reach(floor, b.low, b.high, |x, z| {
            let i = (z - b.low[1]) as usize * width + (x - b.low[0]) as usize;
            let c = self.columns[i].as_ref()?;
            if y + 19 >= c.ceiling {
                return None;
            }
            if let Some(shape) = b.tower()
                && [y, y + 19].into_iter().any(|h| shape.surface(b, c.stack, x, h, z, 1, c.roof).is_some())
            {
                return None;
            }
            Some(c.far)
        })
    }
}

/// The actual geometry recovered from one tile, with the tile's vertex
/// offset and local paint tints removed. The baked record alone cannot
/// tell whether the same door and stair were placed on both copies.
#[derive(PartialEq)]
pub struct Placement(Rooms);

pub struct Candidate {
    pub row: PlanRecord,
    pub floors: Vec<i32>,
    pub approach: [i32; 2],
    pub route: [[i32; 2]; 7],
    pub stair: [i32; 2],
    pub banks: usize,
    /// For a door without a street wall, the corners of the walk from the
    /// approach to a public kerb. Empty for every other door.
    pub way: Vec<[i32; 2]>,
}

/// Start a disposable native world. Inputs are the same immutable files
/// used by the game, with landmark positions already in the survey frame.
pub fn prepare(
    rules: Vec<u8>,
    kerb: Vec<u8>,
    spans: Vec<u8>,
    tunnels: Vec<u8>,
    marks: Vec<u8>,
    authored: &[u8],
    heroes: &[[i32; 5]],
) -> Result<(), &'static str> {
    reset();
    begin();
    let give = |bytes| STATE.with(|st| *st.room.borrow_mut() = bytes);
    give(kerb);
    if kerbs() < 0 {
        return Err("kerbs");
    }
    give(spans);
    if bridges() < 0 {
        return Err("bridges");
    }
    give(tunnels);
    if load_tunnels() < 0 {
        return Err("tunnels");
    }
    give(marks);
    if load_marks(false) < 0 {
        return Err("marks");
    }
    if landmarks::load(authored) < 0 {
        return Err("landmarks");
    }
    for &[sort, x, z, foot, angle] in heroes {
        hero(sort as u32, x, z, foot, angle);
    }
    give(rules);
    if load_rules() < 0 || STATE.with(|s| !s.forms.borrow().plans.is_empty()) {
        return Err("start from rules without installed floor plans");
    }
    Ok(())
}

impl SurveyTile {
    pub fn read(bytes: &[u8]) -> Option<Self> {
        let mut pack = pack::read(bytes)?;
        pack.apply_placement(&landmarks::lot_lines());
        Some(Self(pack))
    }

    /// Replay the finished record just as a tile does. No new stair search
    /// or fallback is allowed on the other side of a seam.
    pub fn placement(&self, bi: usize, row: &PlanRecord) -> Result<Placement, &'static str> {
        let b = self.0.buildings.get(bi).ok_or("missing-row")?;
        if crate::houses::record::key(b.low, b.high) != row.key {
            return Err("wrong-key");
        }
        if !b.stands() || b.over_tunnel() {
            return Err("copy-reserved");
        }
        let mut rooms = Rooms::fit(&self.0, b, row).ok_or("copy-layout")?;
        rooms.door.for_comparison(b.first);
        Ok(Placement(rooms))
    }

    /// A street can be in another tile of this building. Let that tile
    /// propose the entrance when the primary tile has no usable approach.
    /// Whichever tile proposes it, replay the record on *every* copy. With the
    /// ground around it, take only a building with no street wall of the usual
    /// length and search the walls that `fit` never opens.
    pub fn fit_copies(key: u64, roof: i32, copies: &[(&Self, usize)], around: Option<&Around>) -> Result<Candidate, &'static str> {
        let (&(first, row), rest) = copies.split_first().ok_or("missing-row")?;
        let agree = |c: Candidate| {
            let layout = first.placement(row, &c.row)?;
            for &(tile, other) in rest {
                if tile.placement(other, &c.row)? != layout {
                    return Err("copy-changed");
                }
            }
            Ok(c)
        };
        if let Some(around) = around {
            return Self::fit_doorless(key, roof, copies, around, agree);
        }
        let reason = match first.fit(key, row, roof) {
            Ok(c) => return agree(c),
            Err(e @ ("door" | "footprint" | "blocked-approach" | "no-approach" | "outside-core")) => e,
            Err(e) => return Err(e),
        };
        for &(tile, other) in rest {
            match tile.fit(key, other, roof).and_then(agree) {
                Ok(c) if tile.0.holds(c.approach[0], c.approach[1]) => return Ok(c),
                Ok(_) => (),
                Err(e @ ("wrong-key" | "missing-row")) => return Err(e),
                Err(_) => (),
            }
        }
        Err(reason)
    }

    /// The checks of a row that come before any search.
    fn candidate(&self, key: u64, bi: usize) -> Result<&Building, &'static str> {
        let pack = &self.0;
        let b = pack.buildings.get(bi).ok_or("missing-row")?;
        if crate::houses::record::key(b.low, b.high) != key {
            return Err("wrong-key");
        }
        if !b.stands() || b.special != 0 {
            return Err("protected");
        }
        if b.over_tunnel() {
            return Err("tunnel");
        }
        if b.ground_floor == 1 || !pack.segments_for(b.first, b.count).is_empty() {
            return Err("shop");
        }
        Ok(b)
    }

    /// The door goes in a narrow face of the front or in a wall on open ground
    /// (`plan::other_walls`), by the shortest walk to a public kerb. `fit`
    /// still refuses each of these buildings. One search covers the ground of
    /// all tiles. Then every copy may propose, since a hall can lie in one
    /// tile and its door in another, and the shortest walk of them is taken.
    fn fit_doorless(
        key: u64,
        roof: i32,
        copies: &[(&Self, usize)],
        around: &Around,
        agree: impl Fn(Candidate) -> Result<Candidate, &'static str>,
    ) -> Result<Candidate, &'static str> {
        for &(tile, bi) in copies {
            tile.candidate(key, bi)?;
        }
        let home = copies[0];
        let b = &home.0.0.buildings[home.1];
        let own = &home.0.0.verts[b.first..b.first + b.count];
        let doors = plan::other_marks(b, own, roof);
        if doors.is_empty() {
            return Err("no-wall");
        }
        let fronts: Vec<_> = doors.iter().map(|&(_, at)| at).collect();
        let approach = Approach::survey(around, home, &fronts)?;
        let mut near: Vec<_> = doors.into_iter().filter_map(|(marks, at)| Some((approach.steps(at)?, marks))).collect();
        if near.is_empty() {
            return Err("no-way-to-street");
        }
        // Whole metres, so that the wall's own order decides between places
        // that are as good as each other.
        near.sort_by_key(|(steps, _)| steps / 10);
        let row = PlanRecord { key, outline: outline(own), floor: b.base, roof, core: None };
        let mut best: Option<Candidate> = None;
        let mut reason = None;
        for &(tile, bi) in copies {
            match tile.search_doors(bi, row, near.iter().map(|&(_, marks)| marks), Some(&approach)).and_then(&agree) {
                Ok(c) if best.as_ref().is_none_or(|old| approach.steps(c.approach) < approach.steps(old.approach)) => best = Some(c),
                Ok(_) => (),
                Err(e) => { reason.get_or_insert(e); }
            }
        }
        best.ok_or(reason.unwrap_or("footprint"))
    }

    /// A candidate has to fit the real entrance, clear the terrain and
    /// retain headroom throughout the stair, including both landings.
    pub fn fit(&self, key: u64, bi: usize, survey_roof: i32) -> Result<Candidate, &'static str> {
        let pack = &self.0;
        let b = self.candidate(key, bi)?;
        let own = &pack.verts[b.first..b.first + b.count];
        let hash = outline(own);
        let row = |core, roof| PlanRecord { key, outline: hash, floor: b.base, roof, core };
        let fit = |core, roof| self.try_core(bi, row(core, roof), None, None).map(|(c, _)| c);
        // A distinct shaft can stand far to one side of a podium. Test
        // its centre as well as the default plan's own candidates.
        let mut best = fit(None, survey_roof);
        if let Some(shape) = b.tower() {
            for tier in shape.source.tiers.iter().skip(1) {
                let mid = [0, 1].map(|axis| {
                    let range = tier.ring.iter().map(|v| v[axis]);
                    let low = range.clone().min().unwrap();
                    low + (range.max().unwrap() - low) / 2
                });
                let Ok(candidate) = fit(Some(mid), tier.top.min(survey_roof)) else { continue };
                if best.as_ref().ok().is_none_or(|old| old.floors.len() < candidate.floors.len()) {
                    best = Ok(candidate);
                }
            }
        }
        // Only the native baker searches. Replay the winning integer
        // stair centre or door mark on every copy of this footprint.
        if best.is_err() && !matches!(best, Err("height"))
            && let Some(candidate) = plan::alternative_cores(b, own, survey_roof)
                .into_iter()
                .find_map(|core| fit(Some(core), survey_roof).ok())
                .or_else(|| self.search_doors(bi, row(None, survey_roof), plan::door_marks(b, own, survey_roof), None).ok())
        {
            best = Ok(candidate);
        }
        // The first working door can lead to a staircase under a low
        // courtyard. Prefer another stair if it reaches an extra storey
        // in the higher wing. Never chase a high return above a flat roof.
        if let Ok(old) = &mut best {
            let pitch = b.storey.max(plan::CLEAR);
            let next = *old.floors.last().unwrap() + pitch + plan::CLEAR;
            if next <= survey_roof {
                let mut higher = Vec::new();
                // The centre can miss a narrow high wing by just the
                // width of the wall. Try small shifts within that wing
                // before leaving it for a different street frontage.
                let [cx, cz] = old.stair;
                let nearby = [6, 12, 24].into_iter().flat_map(|d| {
                    [[cx - d, cz], [cx + d, cz], [cx, cz - d], [cx, cz + d]]
                });
                for core in nearby.chain(plan::alternative_cores(b, own, survey_roof)) {
                    let [x, z] = core;
                    let q = pack.probe(b, x, z);
                    if !q.inside || q.far < 15.0 {
                        continue;
                    }
                    let cap = if let Some(shape) = b.tower() {
                        shape.stack(x, z, 1).0
                    } else if let Some(roof) = pack.eval_fitted_roof(bi, x, z, q.far, 1) {
                        roof.roof
                    } else {
                        pack.roof_raster(b, x, z)
                    };
                    if cap >= next && !higher.contains(&(cap, core)) {
                        higher.push((cap, core));
                    }
                }
                higher.sort_by_key(|(cap, _)| std::cmp::Reverse(*cap));
                for (cap, core) in higher {
                    let top = *old.floors.last().unwrap();
                    if cap.min(survey_roof) < top + pitch + plan::CLEAR {
                        break;
                    }
                    if let Ok(candidate) = fit(Some(core), survey_roof)
                        && candidate.floors.len() > old.floors.len()
                        && *candidate.floors.last().unwrap() > top
                    {
                        *old = candidate;
                    }
                }
            }
        }
        best
    }

    /// Try doors along the street walls with the stair wherever it fits behind
    /// them. The tallest climb wins, then the first door of `door_marks`.
    fn search_doors(&self, bi: usize, row: PlanRecord, doors: impl IntoIterator<Item = plan::Marks>, yard: Option<&Approach<'_>>) -> Result<Candidate, &'static str> {
        let b = &self.0.buildings[bi];
        let space = std::cell::OnceCell::new();
        let own = &self.0.verts[b.first..b.first + b.count];
        let mut best: Option<Candidate> = None;
        let mut since = 0;
        let mut why = "footprint";
        for marks in doors {
            // A door uphill can cost a storey, and so can a low roof over the
            // stair. Look a dozen doors further for one that has them all.
            since += usize::from(best.is_some());
            if since > 12 {
                break;
            }
            let mut tried = Vec::new();
            // The first nine leave an aisle round the stair. If one finds no
            // room for that, none does. The rest are for tighter lots.
            'door: for half in marks.chunks(9) {
                let mut found = Vec::new();
                for &mark in half {
                    match self.try_core(bi, PlanRecord { core: Some(mark), ..row }, Some(&mut tried), yard) {
                        Ok(fit) => found.push(fit),
                        Err("footprint") => break,
                        Err(new) => {
                            // Tell of the door that came closest.
                            let stage = |v| ["footprint", "no-approach", "door", "blocked-approach", "blocked-way"].iter().position(|&s| s == v);
                            if new != "tried" && stage(new).unwrap_or(9) > stage(why).unwrap_or(9) {
                                why = new;
                            }
                            if stage(new).is_some() {
                                break 'door;
                            }
                        }
                    }
                }
                found.sort_by_key(|(c, _)| std::cmp::Reverse((c.floors.len(), c.banks)));
                found.retain(|(c, _)| best.as_ref().is_none_or(|old| old.floors.len() < c.floors.len()));
                // A landing can cross the last path between two wings.
                let open = |(c, p): &(Candidate, plan::Plan)| {
                    let map = space.get_or_init(|| self.floor_space(bi));
                    (0..c.floors.len()).all(|n| map.reach(p, n as i32) >= REACH)
                };
                let tight = !found.is_empty();
                let Some((c, _)) = found.into_iter().find(open) else {
                    if tight {
                        why = "cut-off-rooms";
                    }
                    continue;
                };
                if c.floors.len() > plan::storeys(b, own, b.base, row.roof) {
                    return Ok(c);
                }
                (best, since) = (Some(c), 0);
                break;
            }
        }
        best.ok_or(why)
    }

    /// Whether a player 1.9 m tall passes under everything that grows over a
    /// column. Leaves over a pavement are no wall.
    fn under_trees(&self, c: &Column<'_>, x: i32, z: i32) -> bool {
        let crown = |foot: i32, lower: Option<[i32; 2]>, trunk: Option<[i32; 2]>| {
            [lower, trunk].into_iter().flatten().fold(foot, |low, span| low.min(span[0]))
        };
        let palm = |p: &PalmColumn| {
            let trunk = (p.trunk_lo <= p.trunk_hi).then_some(p.trunk_lo);
            let fronds = p.fronds[..usize::from(p.frond_n)].iter().map(|f| f.lo);
            fronds.chain(trunk).min().map_or(i32::MAX, i32::from)
        };
        let low = match &c.what {
            What::Crown { foot, lower, trunk, .. } | What::By(.., Some(TreeWhat::Crown { foot, lower, trunk, .. })) => crown(*foot, *lower, *trunk),
            What::Palm(p) | What::By(.., Some(TreeWhat::Palm(p))) => palm(p),
            _ => i32::MAX,
        };
        low > c.g + c.kerb + 21
            && (!self.0.has_stem_near(x, z, c.g + 5)
                || self.0.trunks.iter().all(|t| {
                    let ([dx, dz], reach) = ([x - t[0], z - t[1]], (t[3] & 255) + 1);
                    c.g + 5 > t[2] + 8 || dx * dx + dz * dz > reach * reach
                }))
    }

    /// The last solid cell of the way at a column, or None if nobody walks
    /// there. `shade` allows a clear path below branches and fronds. The plain
    /// search keeps clear of every tree, and so keeps the doors it has chosen.
    fn walk(&self, bi: usize, x: i32, z: i32, shade: bool) -> Option<i32> {
        let p = &self.0;
        p.cell(x, z)?;
        let c = column(std::slice::from_ref(p), x, z, 1);
        if self.footing(&c, Some(bi), x, z, shade)? {
            return Some(c.g);
        }
        matches!(p.surface(x, z).0 & 7, PAVEMENT | YARD).then_some(c.g + c.kerb)
    }

    /// Whether a column free of trees, fixtures and other buildings is inside
    /// this one. None is a column that somebody else or something stands in.
    fn footing(&self, c: &Column<'_>, own: Option<usize>, x: i32, z: i32, shade: bool) -> Option<bool> {
        let p = &self.0;
        let mine = |b: &Building| own.is_some_and(|i| std::ptr::eq(b, &p.buildings[i]));
        if !c.fixtures.is_empty() || if shade { !self.under_trees(c, x, z) } else { p.has_stem_near(x, z, c.g + 5) } {
            return None;
        }
        match c.what {
            What::In(b, _, _, false) if mine(b) => Some(true),
            What::By(b, ..) if mine(b) => Some(false),
            What::Crown { .. } | What::Palm(_) if !shade => None,
            What::Open | What::Crown { .. } | What::Palm(_) if p.building_idx(x, z).is_none_or(|(other, q)| Some(other) == own && !q.inside) => Some(false),
            _ => None,
        }
    }

    /// The floor of this building at a column that the tile holds.
    fn indoors(&self, bi: usize, x: i32, z: i32) -> Option<i32> {
        if !self.0.holds(x, z) {
            return None;
        }
        let c = column(std::slice::from_ref(&self.0), x, z, 1);
        self.footing(&c, Some(bi), x, z, true)?.then_some(c.g)
    }

    /// A column outdoors as the game draws it, with the surveyed kerbs: its
    /// surface, its ground, and the last solid cell for somebody on foot. None
    /// is no way through. The walls and whatever projects from them, bridges
    /// and landmarks stand in it. Nothing solid may be left in two metres over
    /// pavement, yard or lawn. Only a tile that holds the column can say.
    pub(super) fn drawn(&self, own: Option<usize>, x: i32, z: i32) -> (u8, i32, Option<i32>) {
        let p = &self.0;
        let c = column(std::slice::from_ref(p), x, z, 1);
        let Some(here) = p.cell(x, z).filter(|_| c.hero_n == 0) else { return (u8::MAX, c.g, None) };
        let kerb = if matches!(p.class[here] & 7, ROAD | PAVEMENT) {
            STATE.with(|st| state_with_ref(&st.kerbs, |kb| p.resolve_kerb_global(kb, x, z)))
        } else {
            None
        };
        let class = p.surface_with_kerbs(x, z, kerb).0 & 7;
        let g = c.g + c.kerb;
        let open = matches!(class, PAVEMENT | YARD | GRASS_HERE)
            && c.bridges.is_empty()
            && self.footing(&c, own, x, z, true) == Some(false)
            && (g + 1..=g + 20).all(|y| kind_past_heroes(&c, x, y, z, 1) == 0);
        (class, c.g, open.then_some(g))
    }

    /// `tried` holds the stairs already refused or taken behind one marked
    /// door. Without it the row must name a stair, not a door.
    fn try_core(
        &self,
        bi: usize,
        mut row: PlanRecord,
        mut tried: Option<&mut Vec<[i32; 5]>>,
        yard: Option<&Approach<'_>>,
    ) -> Result<(Candidate, plan::Plan), &'static str> {
        let pack = &self.0;
        let b = &pack.buildings[bi];
        let verts = &pack.verts[b.first..b.first + b.count];
        let shade = tried.is_some();
        // Changing the floor can move the entrance. Re-evaluate both
        // together and refuse an oscillating choice.
        for _ in 0..6 {
            if !building_rules::sound_plan(&row) {
                return Err("height");
            }
            let plan = plan::fit(b, verts, row.floor, row.roof, row.core).ok_or("footprint")?;
            if !shade && row.core.is_some_and(|core| core != plan.stair_centre()) {
                return Err("footprint");
            }
            let (side, at) = plan.entrance();
            let end = if verts[side][2] & 4 != 0 || side + 1 == verts.len() { 0 } else { side + 1 };
            let [dx, dz] = [0, 1].map(|i| f64::from(verts[end][i] - verts[side][i]));
            let length = dx.hypot(dz);
            if length == 0. {
                return Err("short-edge");
            }
            let mut out = [dz / length, -dx / length];
            let point = |dir: [f64; 2], d: f64| [0, 1].map(|i| (f64::from(at[i]) + 0.5 + dir[i] * d).floor() as i32);
            let [x, z] = point(out, 4.);
            if pack.point_inside(b, x, z) {
                out = out.map(|v| -v);
            }
            let [x, z] = point(out, 3.);
            // A door without a street wall reads the ground of every tile.
            let walk = |x, z| match yard {
                Some(yard) => self.indoors(bi, x, z).or_else(|| yard.height(x, z)),
                None => self.walk(bi, x, z, shade),
            };
            let street = walk(x, z).ok_or("no-approach")?;
            // Only the retaining wall and sill meet the exterior terrain.
            // The lobby continues at this elevation into the uphill bank.
            let behind = |d: i32| point(out, -f64::from(d));
            if yard.is_some() && (0..5).map(behind).any(|[x, z]| !pack.holds(x, z)) {
                return Err("outside-core");
            }
            let floor = (0..5)
                .map(|d| {
                    let [x, z] = behind(d);
                    pack.ground(x, z)
                })
                .fold(street, i32::max);
            if row.floor != floor {
                row.floor = floor;
                continue;
            }
            if let Some(tried) = &mut tried {
                let [x, z] = plan.stair_centre();
                let same = [x, z, at[0], at[1], row.roof];
                if tried.contains(&same) {
                    return Err("tried");
                }
                tried.push(same);
            }
            let rooms = Rooms::fit(pack, b, &row).ok_or("door")?;
            if !rooms.door.connects(walk) {
                return Err("blocked-approach");
            }
            let approach = point(out, 12. + 2. * f64::from((floor - street).max(0)));
            let way = match yard {
                Some(yard) => yard
                    .way(approach, |x, z| {
                        (-3..=3).all(|k| (-3..=3).all(|i| {
                            yard.height(x + i, z + k).is_some_and(|g| !rooms.door.stands_on(x + i, z + k, g))
                        }))
                    })
                    .ok_or("blocked-way")?,
                None => Vec::new(),
            };
            let p = &rooms.plan;
            let floors: Vec<i32> = (0..=p.top_floor()).map(|n| p.floor_y(n).unwrap()).collect();
            // A clear sill and a clear landing can still have a low or
            // separately owned strip between them, even on one floor.
            for hall in p.hall_bounds() {
                if self.clearance(bi, p, hall)? < row.floor + plan::CLEAR {
                    return Err("blocked-hall");
                }
            }
            let low = self.clearance(bi, p, p.stair_bounds())?;
            if low < floors.last().unwrap() + plan::CLEAR {
                if low >= row.roof || low < row.floor + plan::CLEAR {
                    return Err("low-roof");
                }
                // The survey peak can be a parapet or a small plant room.
                // Refit with the deck over the stair. Its length can change.
                row.roof = low;
                continue;
            }
            let route = p.route();
            let found = Candidate { row, floors, approach, route, stair: p.stair_centre(), banks: p.room_count(), way };
            return Ok((found, rooms.plan));
        }
        Err("grade-cycle")
    }

    pub(super) fn floor_space(&self, bi: usize) -> FloorSpace<'_> {
        let pack = &self.0;
        let b = &pack.buildings[bi];
        let room = |x, z| {
            let c = column(std::slice::from_ref(pack), x, z, 1);
            let What::In(owner, face, roof, false) = c.what else { return None };
            if !std::ptr::eq(b, owner) || face.far < 3. || c.hero_n > 0 || !c.bridges.is_empty() || !c.fixtures.is_empty() {
                return None;
            }
            let step = pack.adjoining_roof(bi, &face, x, z, roof.roof);
            let ceiling = roof.ceiling(b, &face).min(step.saturating_add(1));
            Some(RoomColumn { far: face.far, ceiling, roof: roof.roof, stack: roof.stack })
        };
        let columns = (b.low[1]..=b.high[1]).flat_map(|z| (b.low[0]..=b.high[0]).map(move |x| room(x, z))).collect();
        FloorSpace { building: b, columns }
    }

    /// Check every 10 cm column in a hall, flight or landing rectangle.
    /// A courtyard or a low roof entirely inside it can miss corner tests.
    fn clearance(&self, bi: usize, p: &plan::Plan, quad: [[f64; 2]; 4]) -> Result<i32, &'static str> {
        let pack = &self.0;
        let b = &pack.buildings[bi];
        let bounds = [0, 1].map(|axis| {
            let xs = quad.iter().map(|v| v[axis]);
            xs.clone().fold(f64::INFINITY, f64::min).floor() as i32..xs.fold(f64::NEG_INFINITY, f64::max).ceil() as i32
        });
        let mut low = i32::MAX;
        for z in bounds[1].clone() {
            for x in bounds[0].clone() {
                let inside = |i: usize, j: usize| {
                    let [a, c] = quad[i];
                    let [dx, dz] = [quad[j][0] - a, quad[j][1] - c];
                    let u = (f64::from(x) + 0.5 - a) * dx + (f64::from(z) + 0.5 - c) * dz;
                    0. <= u && u <= dx * dx + dz * dz
                };
                if !inside(0, 1) || !inside(0, 3) {
                    continue;
                }
                let c = column(std::slice::from_ref(pack), x, z, 1);
                let What::In(inside, face, roof, false) = c.what else {
                    return Err("outside-core");
                };
                if !std::ptr::eq(b, inside) {
                    return Err("neighbour-core");
                }
                if c.hero_n > 0 || !c.bridges.is_empty() || !c.fixtures.is_empty() {
                    return Err("occupied-core");
                }
                if c.g > p.floor_y(0).unwrap() + 1 && face.far < 3. {
                    return Err("high-ground");
                }
                let step = pack.adjoining_roof(bi, &face, x, z, roof.roof);
                low = low.min(roof.ceiling(b, &face)).min(step.saturating_add(1));
            }
        }
        if low == i32::MAX {
            return Err("empty-core");
        }
        Ok(low)
    }
}
