//! Measured roofs and floor plans belonging to an ordinary survey building:
//! level terraces and shafts, or a crown of sloped planes.
//! The whole outline is fitted offline. Never infer a second roof from the
//! smaller raster visible to a neighbouring tile.
use super::building_rules::{PlanRecord, Tier, Tower};
use super::coarse_roofs::{CoarseRoofs, CoarseTower};
use super::*;
use std::mem::size_of_val;
use std::rc::Rc;

/// One shared roof per measured building in this world. Repeating a survey
/// row on several tiles does not copy rings or generate any storeys.
#[derive(Default)]
pub(super) struct Forms {
    towers: Vec<Rc<Shape>>,
    crowns: Vec<Rc<crowns::Shape>>,
    pub(super) plans: Vec<PlanRecord>,
    #[cfg(feature = "offline-tools")]
    checked: std::collections::BTreeMap<(u64, bool), Option<Box<Rooms>>>,
}

/// A building has one or the other. Tiles, distant blocks and the release
/// check treat both alike.
#[derive(Clone)]
enum Measured {
    Tower(Rc<Shape>),
    Crown(Rc<crowns::Shape>),
}

pub(super) struct Shape {
    pub(super) source: Tower,
    sides: Vec<Band>,
    pub(super) cap: i32,
    low: [i32; 2],
    high: [i32; 2],
}

struct Band {
    low: [i32; 2],
    high: [i32; 2],
    verts: Vec<[i32; 3]>,
    lengths: Vec<f32>,
}

/// The highest containing band and the exposed faces along that chain.
/// Eight bands fit in one mask. Interior columns need no per-cell edge search.
#[derive(Clone, Copy, Default)]
pub(super) struct Stack {
    highest: u8,
    faces: u8,
}

pub(super) struct Form {
    roof: Option<Measured>,
    rooms: Option<Box<Rooms>>,
}

/// One entrance and a repeating floor plan per resident footprint.
/// No voxel arrays, room list or per-storey memory.
#[derive(PartialEq)]
pub(super) struct Rooms {
    pub(super) plan: plan::Plan,
    pub(super) door: entrance::Entrance,
}

impl Rooms {
    pub(super) fn fit(pack: &Pack, b: &Building, row: &PlanRecord) -> Option<Self> {
        let own = &pack.verts[b.first..b.first + b.count];
        if b.special != 0
            || b.ground_floor == 1
            || !pack.segments_for(b.first, b.count).is_empty()
            || building_rules::outline(own) != row.outline
        {
            return None;
        }
        let plan = plan::fit(b, own, row.floor, row.roof, row.core)?;
        let (edge, [x, z]) = plan.entrance();
        let mut probe = pack.probe(b, x, z);
        frontage::fit(pack, b, &mut probe);
        if probe.side as usize != b.first + edge || !plan.matches_front(b, &probe) {
            return None;
        }
        let door = entrance::Entrance::fit(b, own, row.floor, plan.entrance())?;
        Some(Self { plan, door })
    }

    /// A plan is fitted against one roof. Under another a low plane could
    /// cut the hall or the stair, and then the building stays closed. Play,
    /// the release check and the native copies all ask this.
    pub(super) fn clears(&self, crown: &crowns::Shape) -> bool {
        let plan = &self.plan;
        let over = |floor| plan.floor_y(floor).map(|y| y + plan::CLEAR);
        let (Some(hall), Some(stair)) = (over(0), over(plan.top_floor())) else { return false };
        plan.hall_bounds().into_iter().all(|quad| crown.clears(quad, hall)) && crown.clears(plan.stair_bounds(), stair)
    }

    pub(super) fn inside(
        &self,
        b: &Building,
        p: &Probe,
        x: i32,
        y: i32,
        z: i32,
        size: i32,
        ground: i32,
        roof: i32,
    ) -> Option<Kind> {
        if size != 1 {
            return None;
        }
        if let Some(k) = self.door.cell(p, x, y, z, size, ground) {
            return Some(k);
        }
        // An existing recessed stoop can be deeper than a wall. Preserve
        // its back unless this entrance deliberately replaces it.
        if p.far < 12.
            && p.shop.is_none()
            && (p.looks >> 24) & 8 != 0
            && !self.door.covers(p.side, [p.along; 2], [y; 2])
        {
            let entry = p.house.steps.or(p.house.threshold).map_or(ground, |g| b.base + g);
            if let Some(k) = stoop_alcove(b, p, roof - entry, y - entry, p.far, 1) {
                return Some(k);
            }
        }
        self.plan.cell(x, y, z, size, p.far)
    }
}

impl Band {
    fn new(tier: &Tier) -> Self {
        let mut low = [i32::MAX; 2];
        let mut high = [i32::MIN; 2];
        let mut verts = Vec::with_capacity(tier.ring.len());
        let mut lengths = Vec::with_capacity(tier.ring.len());
        for (i, &[x, z]) in tier.ring.iter().enumerate() {
            let [u, v] = tier.ring[(i + 1) % tier.ring.len()];
            low = [low[0].min(x), low[1].min(z)];
            high = [high[0].max(x), high[1].max(z)];
            verts.push([x, z, 3]);
            lengths.push(((u - x) as f32).hypot((v - z) as f32));
        }
        Self { low, high, verts, lengths }
    }

    fn probe(&self, x: i32, z: i32, index: usize) -> Probe {
        // Number an upper side relative to the building, independent of
        // where copies of the survey appear in each pack's vertex array.
        Pack::ring_probe(&self.verts, &self.lengths, 512 + index * 64, x, z)
    }
}

impl Shape {
    pub(super) fn new(source: Tower) -> Self {
        let cap = source.tiers.iter().map(|t| t.top).max().unwrap_or(source.base);
        let sides = source.tiers.iter().map(Band::new).collect();
        let mut low = [i32::MAX; 2];
        let mut high = [i32::MIN; 2];
        for &[x, z, _] in &source.root {
            low = [low[0].min(x), low[1].min(z)];
            high = [high[0].max(x), high[1].max(z)];
        }
        Self { source, sides, cap, low, high }
    }

    /// The middle of every shaft and its deck. A stair can stand there when
    /// it would not fit below the podium.
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn shafts(&self) -> Vec<([i32; 2], i32)> {
        let middle = |s: &Band| [0, 1].map(|k| s.low[k] + (s.high[k] - s.low[k]) / 2);
        self.sides.iter().zip(&self.source.tiers).skip(1).map(|(s, t)| (middle(s), t.top)).collect()
    }

    fn matches(&self, b: &Building, verts: &[[i32; 3]]) -> bool {
        // The cook may extend a street across two collinear edges. Ownership
        // depends on the exact ordered geometry and courtyard cuts, not paint.
        self.source.base == b.base
            && self.source.root.len() == verts.len()
            && self
                .source
                .root
                .iter()
                .zip(verts)
                .enumerate()
                .all(|(i, (a, v))| a[0] == v[0] && a[1] == v[1] && (i + 1 == verts.len() || (a[2] ^ v[2]) & 4 == 0))
    }

    /// Only called after the original survey outline has claimed the column.
    pub(super) fn stack(&self, x: i32, z: i32, size: i32) -> (i32, Stack) {
        let tiers = &self.source.tiers;
        let mut stack = Stack::default();
        for (i, band) in self.sides.iter().enumerate().skip(1) {
            if tiers[i].parent != Some(usize::from(stack.highest))
                || x < band.low[0]
                || z < band.low[1]
                || x >= band.high[0]
                || z >= band.high[1]
            {
                continue;
            }
            let p = band.probe(x, z, i);
            if p.inside {
                stack.highest = i as u8;
                if p.far < (3. * size as f32).max(ROOF_LIP) {
                    stack.faces |= 1 << i;
                }
            }
        }
        (tiers[usize::from(stack.highest)].top, stack)
    }

    /// Return a physical upper wall only in its own vertical band. A smaller
    /// penthouse sitting above a shaft must never punch windows through the
    /// lower floor. The remaining volume is the building's interior.
    pub(super) fn surface(
        &self,
        b: &Building,
        stack: Stack,
        x: i32,
        mid: i32,
        z: i32,
        size: i32,
        roof: i32,
    ) -> Option<Kind> {
        if mid <= self.source.tiers[0].top {
            return None;
        }
        let mut i = usize::from(stack.highest);
        while let Some(parent) = self.source.tiers[i].parent {
            let foot = self.source.tiers[parent].top;
            if mid > foot {
                let top = self.source.tiers[i].top;
                let wall = stack.faces & (1 << i) != 0;
                let probe = || self.sides[i].probe(x, z, i);
                if mid > roof - size {
                    let far = if wall { probe().far } else { f32::MAX };
                    return Some(kind(ROOFING, style_c_deck(grey(5), b, far, size)));
                }
                if !wall || size > 8 {
                    return None;
                }
                let mut p = probe();
                // Tier sides already have a building-local index. Give
                // front() the same coordinate system as the podium.
                if b.has_rooms() {
                    p.side += b.first as u32;
                }
                if p.far >= 3. * size as f32 {
                    return None;
                }
                if top - foot < 24 || mid < b.base + b.storey || mid <= foot + 3 {
                    return Some(b.wall);
                }
                return Some(front(b, &p, mid - b.base, top - b.base, mid - b.base, p.far, size, false));
            }
            i = parent;
        }
        None
    }
}

impl Measured {
    /// The survey row it was made for.
    fn key(&self) -> u64 {
        match self {
            Self::Tower(t) => t.source.key,
            Self::Crown(c) => c.source.key,
        }
    }

    fn root(&self) -> &[[i32; 3]] {
        match self {
            Self::Tower(t) => &t.source.root,
            Self::Crown(c) => &c.source.root,
        }
    }

    fn bounds(&self) -> ([i32; 2], [i32; 2]) {
        match self {
            Self::Tower(t) => (t.low, t.high),
            Self::Crown(c) => (c.low, c.high),
        }
    }

    fn cap(&self) -> i32 {
        match self {
            Self::Tower(t) => t.cap,
            Self::Crown(c) => c.cap,
        }
    }

    fn matches(&self, b: &Building, verts: &[[i32; 3]]) -> bool {
        match self {
            Self::Tower(t) => t.matches(b, verts),
            Self::Crown(c) => c.matches(b.base, verts),
        }
    }

    /// The roof over a column the outline has already claimed.
    fn height(&self, x: i32, z: i32, size: i32) -> i32 {
        match self {
            Self::Tower(t) => t.stack(x, z, size).0,
            Self::Crown(c) => c.elevation_at(x, z, size),
        }
    }
}

impl Forms {
    /// False when a building has both kinds of roof. Neither may win quietly.
    #[must_use]
    pub(super) fn set_roofs(&mut self, towers: Vec<Tower>, crowns: Vec<crowns::Shape>) -> bool {
        if !crowns::apart(&towers, &crowns) {
            return false;
        }
        self.towers = towers.into_iter().map(|row| Rc::new(Shape::new(row))).collect();
        self.crowns = crowns.into_iter().map(Rc::new).collect();
        true
    }

    pub(super) fn is_empty(&self) -> bool {
        self.flat() && self.plans.is_empty()
    }

    /// Whether no building has a measured roof.
    fn flat(&self) -> bool {
        self.towers.is_empty() && self.crowns.is_empty()
    }

    pub(super) fn owns(&self, key: u64) -> bool {
        self.roof(key).is_some() || self.plan(key).is_some()
    }

    fn roofs(&self) -> impl Iterator<Item = Measured> + '_ {
        let towers = self.towers.iter().cloned().map(Measured::Tower);
        towers.chain(self.crowns.iter().cloned().map(Measured::Crown))
    }

    fn plan(&self, key: u64) -> Option<&PlanRecord> {
        self.plans.binary_search_by_key(&key, |p| p.key).ok().map(|i| &self.plans[i])
    }

    fn roof(&self, key: u64) -> Option<Measured> {
        if let Ok(i) = self.towers.binary_search_by_key(&key, |s| s.source.key) {
            return Some(Measured::Tower(self.towers[i].clone()));
        }
        let i = self.crowns.binary_search_by_key(&key, |s| s.source.key).ok()?;
        Some(Measured::Crown(self.crowns[i].clone()))
    }

    /// The survey boxes of planned buildings that come near a box, with room for the steps before a street door.
    /// Keys ascend by their west side first, so only a strip of the city is read.
    pub(super) fn planned(&self, low: [i32; 2], high: [i32; 2]) -> impl Iterator<Item = [[i32; 2]; 2]> + '_ {
        let west = |p: &PlanRecord| building_rules::bounds(p.key).map_or(i32::MIN, |(at, _)| at[0]);
        // No outline is wider than a key can say.
        let from = self.plans.partition_point(|p| west(p) < low[0] - OUT - 2047);
        let to = self.plans.partition_point(|p| west(p) <= high[0] + OUT);
        self.plans[from..to].iter().filter_map(move |p| {
            let (at, size) = building_rules::bounds(p.key)?;
            let box_ = [at.map(|v| v - OUT), [0, 1].map(|i| at[i] + size[i] + OUT)];
            (0..2).all(|i| box_[0][i] <= high[i] && box_[1][i] >= low[i]).then_some(box_)
        })
    }

    pub(super) fn heap_bytes(&self) -> usize {
        self.towers.capacity() * size_of::<Rc<Shape>>()
            + self.crowns.capacity() * size_of::<Rc<crowns::Shape>>()
            + self.crowns.iter().map(|c| size_of::<crowns::Shape>() + c.heap_bytes()).sum::<usize>()
            + self.plans.capacity() * size_of::<PlanRecord>()
            + self
                .towers
                .iter()
                .map(|s| {
                    size_of::<Shape>()
                        + size_of_val(s.source.root.as_slice())
                        + size_of_val(s.source.tiers.as_slice())
                        + size_of_val(s.sides.as_slice())
                        + s.source.tiers.iter().map(|t| size_of_val(t.ring.as_slice())).sum::<usize>()
                        + s.sides
                            .iter()
                            .map(|b| size_of_val(b.verts.as_slice()) + size_of_val(b.lengths.as_slice()))
                            .sum::<usize>()
                })
                .sum::<usize>()
    }
}

impl Building {
    /// Survey trim belongs to the ground outline. Above its terrace
    /// the smaller shafts have their own walls and their own windows.
    /// A crown can reach the street at one height on this side of the
    /// building, by its corner in the tile, and at another on the next.
    pub(super) fn facade_top(&self, corner: usize, survey: i32) -> i32 {
        match self.form.as_ref().and_then(|f| f.roof.as_ref()) {
            None => survey,
            Some(Measured::Tower(t)) => survey.min(t.source.tiers[0].top),
            Some(Measured::Crown(c)) => c.side_eave(corner - self.first).unwrap_or(survey),
        }
    }

    #[inline]
    pub(super) fn tower(&self) -> Option<&Shape> {
        match self.form.as_ref()?.roof.as_ref()? {
            Measured::Tower(t) => Some(t),
            Measured::Crown(_) => None,
        }
    }

    #[inline]
    pub(super) fn crown(&self) -> Option<&crowns::Shape> {
        match self.form.as_ref()?.roof.as_ref()? {
            Measured::Crown(c) => Some(c),
            Measured::Tower(_) => None,
        }
    }

    #[inline]
    pub(super) fn rooms(&self) -> Option<&Rooms> {
        self.form.as_ref()?.rooms.as_deref()
    }

    #[inline]
    pub(super) fn has_rooms(&self) -> bool {
        self.rooms().is_some()
    }

    /// The underground corridor has priority over excavation, including
    /// under rooms away from a building's stair and its street entrance.
    #[cfg(any(feature = "offline-tools", not(target_arch = "wasm32")))]
    pub(super) fn over_tunnel(&self) -> bool {
        STATE.with(|st| st.tunnels.borrow().sector_near(self.low[0], self.low[1], self.high[0], self.high[1]))
    }
}

/// Changes to protected geometry can restore or remove a coarse sample
/// even after a tile is resident. Its original raster stays intact.
pub(super) fn refresh_coarse() {
    STATE.with(|st| {
        let forms = st.forms.borrow();
        if !forms.flat() {
            for p in st.packs.borrow_mut().iter_mut() {
                p.apply_coarse(&forms);
            }
        }
    })
}

impl Pack {
    fn apply_coarse(&mut self, forms: &Forms) {
        self.coarse_roofs.clear();
        if self.tstep <= 5 || !self.buildings.is_empty() || forms.flat() {
            return;
        }
        let overlaps = |roof: &Measured| {
            let (low, high) = roof.bounds();
            high[0] > self.tx0
                && high[1] > self.tz0
                && i64::from(low[0]) < i64::from(self.tx0) + i64::from(self.tw) * i64::from(self.tstep)
                && i64::from(low[1]) < i64::from(self.tz0) + i64::from(self.tw) * i64::from(self.tstep)
        };
        let roofs: Vec<_> = forms.roofs().filter(overlaps).collect();
        let towers: Vec<_> = roofs
            .iter()
            .map(|r| {
                let (low, high) = r.bounds();
                CoarseTower { key: r.key(), low, high, root: r.root(), wall: 0, tint: Some(grey(5)) }
            })
            .collect();
        self.coarse_roofs = CoarseRoofs::from_state(self, &towers, |i, x, z| Some(roofs[i].height(x, z, self.tstep)));
    }

    pub(super) fn mass(&self, x: i32, z: i32, g: i32, tint: u8) -> Option<(i32, u8, Kind)> {
        let here = self.cell(x, z)?;
        let wall = || match self.walls.get(here) {
            Some(&w) if w != 0 => w as Kind,
            _ => kind(PLASTER, OWN),
        };
        if let Some(s) = self.coarse_roofs.sample_at(self, x, z) {
            return (s.top > g).then(|| (s.top, s.tint.unwrap_or(tint), s.wall.unwrap_or_else(wall)));
        }
        let roof = self.top(x, z)?;
        (roof > g).then(|| (roof, tint, wall()))
    }

    /// Original bounds stay intact. A taller measured shaft can still be
    /// streamed and hit even if this tile saw only a lower podium.
    #[inline]
    pub(super) fn high(&self, block: usize) -> i32 {
        i32::from(self.highs[block].max(self.form_caps.get(block).copied().unwrap_or(NONE)))
    }

    pub(super) fn apply_forms(&mut self, forms: &Forms) {
        self.form_caps.clear();
        self.lowest_floor = None;
        self.apply_coarse(forms);
        for bi in 0..self.buildings.len() {
            self.buildings[bi].form = None;
            let b = &self.buildings[bi];
            if !b.stands() || matches!(b.special, 1 | 2) || forms.is_empty() {
                continue;
            }
            let key = crate::houses::record::key(b.low, b.high);
            let verts = &self.verts[b.first..b.first + b.count];
            let roof = forms.roof(key);
            if roof.as_ref().is_some_and(|r| !r.matches(b, verts)) {
                continue;
            }
            let rooms = forms
                .plan(key)
                .and_then(|row| Rooms::fit(self, b, row))
                .filter(|rooms| !matches!(&roof, Some(Measured::Crown(c)) if !rooms.clears(c)))
                .map(Box::new);
            if let Some(floor) = rooms.as_ref().and_then(|r| r.plan.floor_y(0)) {
                self.lowest_floor = Some(self.lowest_floor.map_or(floor, |low| low.min(floor)));
            }
            if roof.is_none() && rooms.is_none() {
                continue;
            }
            let cap = roof.as_ref().map(Measured::cap);
            let b = &mut self.buildings[bi];
            b.form = Some(Box::new(Form { roof, rooms }));
            let Some(cap) = cap else { continue };
            if self.bw <= 0 {
                continue;
            }
            let block = |d: i32| (d >> BLOCK).clamp(0, self.bw - 1);
            self.form_caps.resize(self.highs.len(), NONE);
            for bz in block(b.low[1] - self.gz0 - OUT)..=block(b.high[1] - self.gz0 + OUT) {
                for bx in block(b.low[0] - self.gx0 - OUT)..=block(b.high[0] - self.gx0 + OUT) {
                    let k = (bz * self.bw + bx) as usize;
                    self.form_caps[k] = self.form_caps[k].max(cap as i16);
                }
            }
        }
    }
}

/// Build-only check on a disposable core. Read one real fine tile at a time,
/// using the same clearances, site placement and final corners as play.
/// Count a key once, but reject *any* incompatible copy, in any order.
/// A mismatched neighbour after an HSE1 reshape must not lose its roof
/// silently. A positive final count means selected rows have gone missing.
#[cfg(feature = "offline-tools")]
pub fn check_building_tile() -> i32 {
    STATE.with(|st| {
        let Some(mut pack) = pack::read(&st.room.borrow()) else { return -1 };
        let lots = house_lot_lines_for_pack(&pack);
        pack.apply_placement(&lots);
        let mut forms = st.forms.borrow_mut();
        let mut tile = std::collections::BTreeMap::new();
        for b in pack.buildings {
            if b.has_rooms() && b.over_tunnel() {
                return -1;
            }
            let key = crate::houses::record::key(b.low, b.high);
            // A measured roof and a plan can share a key. All copies of the
            // roof use one shape. The stair and door are fitted per copy,
            // so the builder must compare the actual results too.
            if forms.roof(key).is_some()
                && ((b.tower().is_none() && b.crown().is_none()) || tile.insert((key, false), None).is_some())
            {
                return -1;
            }
            if forms.plan(key).is_some() {
                let Some(mut rooms) = b.form.and_then(|form| form.rooms) else { return -1 };
                rooms.door.for_comparison(b.first);
                let id = (key, true);
                if forms.checked.get(&id).is_some_and(|old| old.as_deref() != Some(&rooms))
                    || tile.insert(id, Some(rooms)).is_some()
                {
                    return -1;
                }
            }
        }
        forms.checked.extend(tile);
        (forms.towers.len() + forms.crowns.len() + forms.plans.len() - forms.checked.len()) as i32
    })
}
