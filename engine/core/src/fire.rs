//! Fire (#151). Wood, leaves, roofing and grass burn. A burning cell lasts as long as its
//! material does, may set each neighbour that can burn alight (the one above most readily), and
//! is then gone or left as char. What burns away is an edit like any other, so what it held up
//! comes loose and falls. Ten times a second, in whole numbers and hashes: the same fire from
//! the same spark.
//!
//! Fire is part of what the solver holds (bodies.rs): it reads the same standing world and
//! changes it the same way. Flames and smoke are the page's, drawn where this says cells burn.

use crate::bodies::{Bodies, Body, DUST, FIRE, Map, Tier};
use crate::city;
use crate::hash::hash3;
use crate::kinds::{EARTH, GRASS, ROCK, WOOD, burns, grey, kind, material};
use crate::scratch::Run;
use crate::tree::Kind;
use crate::water::Water;
use std::collections::VecDeque;

/// One turn of the fire, seconds.
pub const TICK: f32 = 0.1;
/// The most burning cells told to the page each turn: enough flames to see, whatever the fire's size.
const SHOWN: usize = 260;
/// The most cells alight at once: past this nothing new catches until some have burnt out.
pub(crate) const MOST: usize = 60_000;
/// Maximum burning cells tracked on a single dynamic body, and across all dynamic bodies.
const MAX_DYNAMIC_PER_BODY: usize = 2_048;
const MAX_DYNAMIC_TOTAL: usize = 8_192;
/// The fewest turns between two in which cells burn out of one body (a second): each such turn carves the body or
/// weighs it again, and tells it to every page as born again with all its faces, which a shared world keeps in its
/// file. A cell whose fuel is spent before then burns on at its last turn (#332).
const BURNOUT_TURNS: u32 = 10;
/// Neighbor offsets for static fire spread: 4 horizontal, 1 below, 1 above, 2 above.
const SPREAD_DIRS: [[i32; 3]; 7] = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 0, 1],
    [0, 0, -1],
    [0, -1, 0],
    [0, 1, 0],
    [0, 2, 0],
];
/// Highest `catches` value across all burnable materials (`kinds::burns(LEAVES).1 == 60`).
/// Lets `burn` reject impossible spread rolls before probing `alight` or `Ground`.
const MAX_CATCHES: u8 = burns(crate::kinds::LEAVES).1;

#[inline]
const fn spread_chance(dir_i: usize, catches: u8) -> u32 {
    match dir_i {
        5 => catches as u32 * 2,
        4 | 6 => catches as u32 / 2,
        _ => catches as u32,
    }
}

/// 64^3 `Ground` sector key matching `Ground::slot` (`[x >> 6, y >> 6, z >> 6]`).
#[inline]
const fn sector_of(c: [i32; 3]) -> [i32; 3] {
    [c[0] >> 6, c[1] >> 6, c[2] >> 6]
}

/// World-space position where water, sea, or rain extinguished a flame (for steam emission).
pub type SteamPuff = [f32; 3];

/// Burning local voxels on one moving rigid body, each paired with its remaining fuel ticks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BodyFire {
    pub body_id: u32,
    pub cells: Vec<([usize; 3], u8)>,
}

/// Read-only view of a dynamic `Body` passed into `Fire::step_dynamic_bodies`.
#[derive(Debug, Clone, Copy)]
pub struct DynamicFireBodyView<'a> {
    pub id: u32,
    pub pos: [f32; 3],
    pub rot: [f32; 4],
    pub com: [f32; 3],
    pub size: [usize; 3],
    pub cells: &'a [Kind],
}

impl<'a> DynamicFireBodyView<'a> {
    pub fn from_body(body: &'a Body) -> Self {
        Self {
            id: body.id,
            pos: body.pos,
            rot: body.rot,
            com: body.com,
            size: body.size,
            cells: &body.cells,
        }
    }

    #[inline]
    pub fn cell_kind(&self, c: [usize; 3]) -> Kind {
        if c[0] < self.size[0] && c[1] < self.size[1] && c[2] < self.size[2] {
            let idx = c[0] + self.size[0] * (c[2] + self.size[2] * c[1]);
            self.cells.get(idx).copied().unwrap_or(0)
        } else {
            0
        }
    }

    #[inline]
    pub fn world_pos(&self, c: [usize; 3]) -> [f32; 3] {
        let local = [
            c[0] as f32 + 0.5 - self.com[0],
            c[1] as f32 + 0.5 - self.com[1],
            c[2] as f32 + 0.5 - self.com[2],
        ];
        let r = q_turn(self.rot, local);
        [self.pos[0] + r[0], self.pos[1] + r[1], self.pos[2] + r[2]]
    }

    #[inline]
    pub fn local_cell_at(&self, world: [f32; 3]) -> [i32; 3] {
        let rel = [world[0] - self.pos[0], world[1] - self.pos[1], world[2] - self.pos[2]];
        let q = q_back(self.rot, rel);
        [
            (q[0] + self.com[0]).floor() as i32,
            (q[1] + self.com[1]).floor() as i32,
            (q[2] + self.com[2]).floor() as i32,
        ]
    }
}

/// One local voxel on a dynamic body that burnt out and should be charred or removed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BurntBodyCell {
    pub body_id: u32,
    pub cell: [usize; 3],
    /// Replacement `Kind`: `0` (air) or dark char (`kind(ROCK, grey(2))` / `kind(EARTH, grey(3))`).
    pub replacement: Kind,
}

/// Output of `Fire::step_dynamic_bodies` for the caller to apply to bodies, static `Ground`, and steam effects.
#[derive(Debug, Clone, Default)]
pub struct DynamicFireReport {
    /// Local voxels on dynamic bodies that finished burning (apply `replacement` to `body.cells`).
    pub burnt_out: Vec<BurntBodyCell>,
    /// Static world cells adjacent to burning dynamic bodies to ignite on `Ground`.
    pub ignite_ground: Vec<[i32; 3]>,
    /// World positions where water, sea, or rain extinguished dynamic flames.
    pub steam_puffs: Vec<SteamPuff>,
    /// Current world positions of burning dynamic-body voxels (also cached on `Fire` for `FIRE` emission).
    pub flames: Vec<[f32; 3]>,
}

#[inline]
fn v_cross(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}
#[inline]
fn q_turn(q: [f32; 4], v: [f32; 3]) -> [f32; 3] {
    let u = [q[0], q[1], q[2]];
    let t = v_cross(u, v);
    let t = [t[0] * 2.0, t[1] * 2.0, t[2] * 2.0];
    let ut = v_cross(u, t);
    [v[0] + t[0] * q[3] + ut[0], v[1] + t[1] * q[3] + ut[1], v[2] + t[2] * q[3] + ut[2]]
}
#[inline]
fn q_back(q: [f32; 4], v: [f32; 3]) -> [f32; 3] {
    q_turn([-q[0], -q[1], -q[2], q[3]], v)
}

#[derive(Default)]
pub struct Fire {
    /// The cells alight, and how many turns each has left.
    pub(crate) alight: Map<[i32; 3], u16>,
    /// FIFO ignition queue `(cell, gen)` for O(1) amortised eviction of the oldest burning cell at the phone fire cap (#255).
    order: VecDeque<([i32; 3], u64)>,
    /// Live ignition generation per cell so a re-lit cell's stale queue entry cannot evict its fresh flame (#255).
    order_gen: Map<[i32; 3], u64>,
    order_seq: u64,
    /// Burning cells on dynamic bodies.
    pub dynamic: Vec<BodyFire>,
    /// World positions of currently burning dynamic-body voxels, emitted into `FIRE` output.
    pub dynamic_flames: Vec<[f32; 3]>,
    owed: f32,
    dynamic_owed: f32,
    turn: u32,
    dynamic_turn: u32,
    /// The last `FIRE` told named somewhere burning: when nothing does any more, that is told once (#332).
    told_some: bool,
    /// The turn in which cells last burnt out of each body alight (`BURNOUT_TURNS`).
    burnt_at: Map<u32, u32>,
    rain_step: u32,
    /// Cells of the world burning bodies came to rest in, to be set alight on the next turn (their cells are there).
    pub(crate) settled: Vec<[i32; 3]>,
    /// The fire of the one body `rest` is laying down, kept apart from every other body's until its own cells are
    /// laid (`keep_burning_at_rest`, `carry_settled_fire`, `fire_laid`): shared, the rubble of one moved another's (#334).
    pub(crate) laying: Vec<[i32; 3]>,
    /// Cells burnt away since what they held was last asked about, and where the last of them was.
    burnt: usize,
    last: [i32; 3],
    since: f32,
    /// Reused per-tick snapshot of `(cell, turns_left)` sorted by `Ground` sector key (#541).
    burn_cells: Vec<([i32; 3], u16)>,
    /// Reused per-tick deferred cross-sector spread candidates `(neighbor, dir_i, hash_mod_256)` (#541).
    cross_spread: Vec<([i32; 3], u8, u8)>,
    /// Reused `FIRE` record word buffer for `tell_fire` to avoid per-tick heap churn.
    fire_words: Vec<u32>,
}

impl Fire {
    /// Everything alight: cells of the world, cells of moving bodies, and those of bodies just come to rest.
    pub fn burning(&self) -> usize {
        self.alight.len() + self.dynamic_cell_count() + self.settled.len() + self.laying.len()
    }

    /// Total number of currently burning dynamic-body cells across all bodies.
    pub fn dynamic_cell_count(&self) -> usize {
        self.dynamic.iter().map(|b| b.cells.len()).sum()
    }

    /// Look up active burning cells on one dynamic body.
    pub fn body_fire(&self, body_id: u32) -> Option<&BodyFire> {
        self.dynamic.iter().find(|b| b.body_id == body_id)
    }

    /// Remove all burning state for a body that broke, settled, or despawned.
    pub fn remove_body(&mut self, body_id: u32) {
        self.dynamic.retain(|b| b.body_id != body_id);
    }

    /// Takes a body's burning cells (each with the turns of fuel it has left), leaving it unlit.
    pub fn take_body(&mut self, body_id: u32) -> Option<Vec<([usize; 3], u8)>> {
        let at = self.dynamic.iter().position(|b| b.body_id == body_id)?;
        Some(self.dynamic.swap_remove(at).cells)
    }

    /// Sets a body's burning cells to `cells` (as `take_body` took them, moved to where they now are in it).
    pub fn put_body(&mut self, body_id: u32, cells: Vec<([usize; 3], u8)>) {
        self.dynamic.retain(|b| b.body_id != body_id);
        if !cells.is_empty() {
            self.dynamic.push(BodyFire { body_id, cells });
        }
    }

    /// Ignites one local voxel on a dynamic body if its material can burn and it is not already alight.
    pub fn ignite_body(&mut self, body_id: u32, local_cell: [usize; 3], cell_kind: Kind) -> bool {
        let (lasts, _) = burns(material(cell_kind));
        if lasts == 0 {
            return false;
        }
        if self.dynamic_cell_count() >= MAX_DYNAMIC_TOTAL {
            return false;
        }
        let own = hash3(local_cell[0] as i32, local_cell[1] as i32, local_cell[2] as i32, body_id.wrapping_add(32))
            % (lasts as u32 / 2 + 1);
        let ticks = (lasts as u32 + own).clamp(1, u8::MAX as u32) as u8;
        if let Some(bf) = self.dynamic.iter_mut().find(|b| b.body_id == body_id) {
            if bf.cells.len() >= MAX_DYNAMIC_PER_BODY || bf.cells.iter().any(|&(c, _)| c == local_cell) {
                return false;
            }
            bf.cells.push((local_cell, ticks));
            return true;
        }
        self.dynamic.push(BodyFire { body_id, cells: vec![(local_cell, ticks)] });
        true
    }

    /// Quenches static fire cells submerged in shallow water (depth > 0.05), below sea level,
    /// or extinguished by active rain (`rain_intensity` in 0..=1). Returns world-space steam puff positions.
    pub fn extinguish_in_water(&mut self, water: &Water, sea_level: Option<f32>, rain_intensity: f32) -> Vec<[f32; 3]> {
        if self.alight.is_empty() {
            return Vec::new();
        }
        let rain = rain_intensity.clamp(0.0, 1.0);
        if rain > 0.0 {
            self.rain_step = self.rain_step.wrapping_add(1);
        }
        let rain_threshold = (rain * 7200.0) as u32;
        let seed = self.turn.wrapping_mul(31).wrapping_add(self.rain_step.wrapping_mul(17)).wrapping_add(97);
        let mut quenched: Vec<[i32; 3]> = Vec::new();
        for &c in self.alight.keys() {
            let wpos = [c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5];
            let by_water = water.touches(wpos[0], wpos[1], wpos[2], sea_level);
            let by_rain = !by_water && rain_threshold > 0 && (hash3(c[0], c[1], c[2], seed) & 0xFFFF) < rain_threshold;
            if by_water || by_rain {
                quenched.push(c);
            }
        }
        if quenched.is_empty() {
            return Vec::new();
        }
        quenched.sort_unstable_by_key(|c| (c[0], c[1], c[2]));
        let mut steam: Vec<[f32; 3]> = Vec::with_capacity(quenched.len());
        for c in quenched {
            self.alight.remove(&c);
            self.order_gen.remove(&c);
            steam.push([c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5]);
        }
        self.compact_order();
        steam
    }

    /// Evicts the oldest live burning cell in O(1) amortised time (#255).
    pub(crate) fn evict_oldest(&mut self) -> bool {
        while let Some((c, seq)) = self.order.pop_front() {
            if self.order_gen.get(&c).copied() == Some(seq) && self.alight.remove(&c).is_some() {
                self.order_gen.remove(&c);
                return true;
            }
        }
        if let Some(&c) = self.alight.keys().next() {
            self.alight.remove(&c);
            self.order_gen.remove(&c);
            return true;
        }
        false
    }

    /// Prunes stale entries from `order` when it grows well past the live `alight` count.
    pub(crate) fn compact_order(&mut self) {
        if self.alight.is_empty() {
            self.order.clear();
            self.order_gen.clear();
        } else if self.order.len() > self.alight.len().saturating_mul(2) + 256 {
            let alight = &self.alight;
            let gens = &self.order_gen;
            self.order.retain(|(c, seq)| alight.contains_key(c) && gens.get(c).copied() == Some(*seq));
        }
    }

    /// Steps burning dynamic bodies by `dt` seconds:
    /// - Static ground fire ignites touching burnable dynamic bodies.
    /// - Water depth (> 0.05), sea level, and active rain extinguish burning body voxels and emit `SteamPuff`s.
    /// - Fire spreads between adjacent burnable voxels inside each body (favoring world-up).
    /// - Burning body voxels emit candidate world cells to ignite on static `Ground`.
    /// - Exhausted fuel cells burn out to air or dark char and are returned in `burnt_out`.
    /// - Updates `self.dynamic_flames` with live world positions for `FIRE` emission.
    pub fn step_dynamic_bodies(
        &mut self,
        dt: f32,
        bodies: &[DynamicFireBodyView],
        sea_level: Option<f32>,
        water: &Water,
        rain_intensity: f32,
    ) -> DynamicFireReport {
        let mut report = DynamicFireReport::default();
        if !dt.is_finite() || dt <= 0.0 {
            return report;
        }
        if bodies.is_empty() {
            self.dynamic.clear();
            self.dynamic_flames.clear();
            self.dynamic_owed = 0.0;
            return report;
        }

        // Prune fire records for bodies that are no longer present.
        self.dynamic.retain(|bf| bodies.iter().any(|b| b.id == bf.body_id));
        if !self.burnt_at.is_empty() {
            let dynamic = &self.dynamic;
            self.burnt_at.retain(|id, _| dynamic.iter().any(|bf| bf.body_id == *id));
        }

        // Immediately quench any dynamic flame cells that entered water or sea on this frame.
        for bf in &mut self.dynamic {
            let Some(view) = bodies.iter().find(|b| b.id == bf.body_id) else { continue };
            bf.cells.retain(|&(cell, _)| {
                let wpos = view.world_pos(cell);
                if water.touches(wpos[0], wpos[1], wpos[2], sea_level) {
                    report.steam_puffs.push(wpos);
                    false
                } else {
                    true
                }
            });
        }
        self.dynamic.retain(|bf| !bf.cells.is_empty());

        let has_work = !self.dynamic.is_empty() || !self.alight.is_empty();
        if !has_work {
            self.dynamic_owed = 0.0;
            self.dynamic_flames.clear();
            return report;
        }

        let rain = rain_intensity.clamp(0.0, 1.0);
        let rain_threshold = (rain * 7200.0) as u32;
        let mut ignite_seen: Map<[i32; 3], ()> = Map::default();

        self.dynamic_owed = (self.dynamic_owed + dt).min(TICK * 2.0);
        while self.dynamic_owed >= TICK - 1e-6 {
            self.dynamic_owed = (self.dynamic_owed - TICK).max(0.0);
            self.dynamic_turn = self.dynamic_turn.wrapping_add(1);
            let turn = self.dynamic_turn;

            // 1. Static ground fire -> dynamic bodies ("vice versa").
            if !self.alight.is_empty() {
                self.catch_bodies_from_static(bodies, sea_level, water, turn);
            }

            // 2. Step each burning body: water/rain extinguish, intra-body spread, ground ignition, burnout/char.
            let mut body_idx = 0;
            while body_idx < self.dynamic.len() {
                let body_id = self.dynamic[body_idx].body_id;
                let Some(view) = bodies.iter().find(|b| b.id == body_id) else {
                    self.dynamic.swap_remove(body_idx);
                    continue;
                };

                // Local-space direction corresponding to world +Y, so flames climb upward on tilted bodies.
                let local_up = q_back(view.rot, [0.0, 1.0, 0.0]);
                // Whether cells may burn out of it this turn: at most once a second (`BURNOUT_TURNS`).
                let due = self.burnt_at.get(&body_id).is_none_or(|&t| turn.wrapping_sub(t) >= BURNOUT_TURNS);
                let mut burnt = false;
                let existing = std::mem::take(&mut self.dynamic[body_idx].cells);
                let mut active: Map<[usize; 3], ()> = Map::default();
                for &(c, _) in &existing {
                    active.insert(c, ());
                }
                let mut next_cells: Vec<([usize; 3], u8)> = Vec::with_capacity(existing.len());
                let mut newly_lit: Vec<([usize; 3], u8)> = Vec::new();
                let mut total_dynamic = self.dynamic_cell_count() + existing.len();

                for (cell, left) in existing {
                    let cell_kind = view.cell_kind(cell);
                    let mat = material(cell_kind);
                    if burns(mat).0 == 0 {
                        continue;
                    }
                    let wpos = view.world_pos(cell);
                    if water.touches(wpos[0], wpos[1], wpos[2], sea_level) {
                        report.steam_puffs.push(wpos);
                        continue;
                    }
                    if rain_threshold > 0
                        && (hash3(
                            cell[0] as i32,
                            cell[1] as i32,
                            cell[2] as i32,
                            turn.wrapping_mul(41).wrapping_add(body_id.wrapping_mul(19)).wrapping_add(97),
                        ) & 0xFFFF)
                            < rain_threshold
                    {
                        report.steam_puffs.push(wpos);
                        continue;
                    }

                    // Spread to adjacent burnable voxels inside the body.
                    const DIRS: [[i32; 3]; 6] = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]];
                    for (dir_i, d) in DIRS.into_iter().enumerate() {
                        let nx = cell[0] as i32 + d[0];
                        let ny = cell[1] as i32 + d[1];
                        let nz = cell[2] as i32 + d[2];
                        if nx < 0 || ny < 0 || nz < 0 {
                            continue;
                        }
                        let n = [nx as usize, ny as usize, nz as usize];
                        if n[0] >= view.size[0] || n[1] >= view.size[1] || n[2] >= view.size[2] {
                            continue;
                        }
                        if active.contains_key(&n) || next_cells.len() + newly_lit.len() >= MAX_DYNAMIC_PER_BODY || total_dynamic >= MAX_DYNAMIC_TOTAL {
                            continue;
                        }
                        let nk = view.cell_kind(n);
                        let (n_lasts, catches) = burns(material(nk));
                        if n_lasts == 0 || catches == 0 {
                            continue;
                        }
                        let nwpos = view.world_pos(n);
                        if water.touches(nwpos[0], nwpos[1], nwpos[2], sea_level) {
                            continue;
                        }
                        let up_dot = d[0] as f32 * local_up[0] + d[1] as f32 * local_up[1] + d[2] as f32 * local_up[2];
                        // Dynamic burning debris fans flames slightly faster than still static embers,
                        // and climbs fastest along world +Y.
                        let chance = if up_dot > 0.5 {
                            catches as u32 * 3
                        } else if up_dot < -0.5 {
                            catches as u32
                        } else {
                            catches as u32 * 2
                        };
                        let h = hash3(
                            nx,
                            ny,
                            nz,
                            turn.wrapping_mul(11).wrapping_add(body_id.wrapping_mul(29)).wrapping_add(dir_i as u32),
                        );
                        if h % 256 < chance {
                            let own = hash3(nx, ny, nz, body_id.wrapping_add(32)) % (n_lasts as u32 / 2 + 1);
                            let ticks = (n_lasts as u32 + own).clamp(1, u8::MAX as u32) as u8;
                            active.insert(n, ());
                            newly_lit.push((n, ticks));
                            total_dynamic += 1;
                        }
                    }

                    // Emit nearby world cells for static Ground ignition.
                    let wc = [wpos[0].floor() as i32, wpos[1].floor() as i32, wpos[2].floor() as i32];
                    const GROUND_OFFSETS: [([i32; 3], u32); 7] = [
                        ([0, 0, 0], 48),
                        ([0, 1, 0], 48),
                        ([1, 0, 0], 28),
                        ([-1, 0, 0], 28),
                        ([0, 0, 1], 28),
                        ([0, 0, -1], 28),
                        ([0, -1, 0], 18),
                    ];
                    for (oi, (d, chance)) in GROUND_OFFSETS.into_iter().enumerate() {
                        let g = [wc[0] + d[0], wc[1] + d[1], wc[2] + d[2]];
                        if ignite_seen.contains_key(&g) {
                            continue;
                        }
                        if water.touches(g[0] as f32 + 0.5, g[1] as f32 + 0.5, g[2] as f32 + 0.5, sea_level) {
                            continue;
                        }
                        let h = hash3(g[0], g[1], g[2], turn.wrapping_mul(13).wrapping_add(body_id).wrapping_add(oi as u32));
                        if h % 256 < chance {
                            ignite_seen.insert(g, ());
                            report.ignite_ground.push(g);
                        }
                    }

                    // Consume fuel tick or burn out / char, on its body's burnout turn: till then it burns on.
                    if left > 1 {
                        next_cells.push((cell, left - 1));
                    } else if !due {
                        next_cells.push((cell, 1));
                    } else {
                        burnt = true;
                        let replacement = match mat {
                            GRASS => kind(EARTH, grey(3)),
                            WOOD if hash3(cell[0] as i32, cell[1] as i32, cell[2] as i32, body_id.wrapping_mul(37).wrapping_add(33)) % 5 < 2 => {
                                kind(ROCK, grey(2))
                            }
                            _ => 0,
                        };
                        report.burnt_out.push(BurntBodyCell { body_id, cell, replacement });
                    }
                }

                if burnt {
                    self.burnt_at.insert(body_id, turn);
                }
                next_cells.extend(newly_lit);
                if next_cells.is_empty() {
                    self.dynamic.swap_remove(body_idx);
                } else {
                    self.dynamic[body_idx].cells = next_cells;
                    body_idx += 1;
                }
            }
        }

        // Collect live world flame positions for every still-burning dynamic body voxel.
        self.dynamic_flames.clear();
        for bf in &self.dynamic {
            let Some(view) = bodies.iter().find(|b| b.id == bf.body_id) else { continue };
            for &(cell, _) in &bf.cells {
                let wpos = view.world_pos(cell);
                self.dynamic_flames.push(wpos);
                report.flames.push(wpos);
            }
        }
        report
    }

    /// Ignites burnable voxels on dynamic bodies that touch currently burning static `Ground` cells.
    fn catch_bodies_from_static(
        &mut self,
        bodies: &[DynamicFireBodyView],
        sea_level: Option<f32>,
        water: &Water,
        turn: u32,
    ) {
        let mut to_ignite: Vec<(u32, [usize; 3], Kind)> = Vec::new();
        for view in bodies {
            let max_dim = ((view.size[0] * view.size[0] + view.size[1] * view.size[1] + view.size[2] * view.size[2]) as f32).sqrt();
            let reach = max_dim + 2.5;
            let reach2 = reach * reach;
            if self.alight.len() <= 512 {
                for &sc in self.alight.keys() {
                    let wp = [sc[0] as f32 + 0.5, sc[1] as f32 + 0.5, sc[2] as f32 + 0.5];
                    let dx = wp[0] - view.pos[0];
                    let dy = wp[1] - view.pos[1];
                    let dz = wp[2] - view.pos[2];
                    if dx * dx + dy * dy + dz * dz > reach2 {
                        continue;
                    }
                    let lc = view.local_cell_at(wp);
                    for d in [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] {
                        let c = [lc[0] + d[0], lc[1] + d[1], lc[2] + d[2]];
                        if c[0] < 0 || c[1] < 0 || c[2] < 0 {
                            continue;
                        }
                        let u = [c[0] as usize, c[1] as usize, c[2] as usize];
                        if u[0] >= view.size[0] || u[1] >= view.size[1] || u[2] >= view.size[2] {
                            continue;
                        }
                        let k = view.cell_kind(u);
                        let (lasts, catches) = burns(material(k));
                        if lasts == 0 || catches == 0 {
                            continue;
                        }
                        let cw = view.world_pos(u);
                        if water.touches(cw[0], cw[1], cw[2], sea_level) {
                            continue;
                        }
                        let chance = (catches as u32 * 3).min(255);
                        if hash3(c[0], c[1], c[2], turn.wrapping_mul(17).wrapping_add(view.id)) % 256 < chance {
                            to_ignite.push((view.id, u, k));
                        }
                    }
                }
            } else {
                // Static fire is huge: probe the body's burnable cells (strided if large) against `alight`.
                let total = view.size[0] * view.size[1] * view.size[2];
                let step = ((total as f32 / 256.0).cbrt().ceil() as usize).max(1);
                for y in (0..view.size[1]).step_by(step) {
                    for z in (0..view.size[2]).step_by(step) {
                        for x in (0..view.size[0]).step_by(step) {
                            let u = [x, y, z];
                            let k = view.cell_kind(u);
                            let (lasts, catches) = burns(material(k));
                            if lasts == 0 || catches == 0 {
                                continue;
                            }
                            let cw = view.world_pos(u);
                            if water.touches(cw[0], cw[1], cw[2], sea_level) {
                                continue;
                            }
                            let wc = [cw[0].floor() as i32, cw[1].floor() as i32, cw[2].floor() as i32];
                            let near = [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
                                .into_iter()
                                .any(|d| self.alight.contains_key(&[wc[0] + d[0], wc[1] + d[1], wc[2] + d[2]]));
                            if near {
                                let chance = (catches as u32 * 3).min(255);
                                if hash3(x as i32, y as i32, z as i32, turn.wrapping_mul(17).wrapping_add(view.id)) % 256 < chance {
                                    to_ignite.push((view.id, u, k));
                                }
                            }
                        }
                    }
                }
            }
        }
        for (body_id, cell, k) in to_ignite {
            self.ignite_body(body_id, cell, k);
        }
    }
}

impl Bodies {
    /// Sets alight what can burn within `radius` cells of a point: every cell of it, or (`some`) about one in twelve,
    /// as a blast does. Returns how many caught.
    pub fn ignite(&mut self, at: [i32; 3], radius: i32, some: bool) -> usize {
        let mut caught = 0;
        for y in -radius..=radius {
            for z in -radius..=radius {
                for x in -radius..=radius {
                    if x * x + y * y + z * z > radius * radius {
                        continue;
                    }
                    let c = [at[0] + x, at[1] + y, at[2] + z];
                    if some && hash3(c[0], c[1], c[2], 31) % 12 != 0 {
                        continue;
                    }
                    caught += self.light(c, 0) as usize;
                }
            }
        }
        caught
    }

    /// Maximum live static burning cells for this core (single owner: `BUDGET.maxFires` via `world_budget`, #255).
    pub(crate) fn fire_cap(&self) -> usize {
        self.max_fires
    }

    /// Sets one cell alight if it is there, can burn and is not burning. `late` is how many turns longer it lasts than its material says.
    fn light(&mut self, c: [i32; 3], late: u16) -> bool {
        if self.fire.alight.contains_key(&c) || !self.ground.fuel(c[0], c[1], c[2]) {
            return false;
        }
        // Nothing burns under the sea: its weed is leaves, and leaves burn. Checked before cap eviction (#255).
        if c[1] <= city::SEA && city::ground(c[0], c[2]) < city::SEA {
            return false;
        }
        let (lasts, _) = burns(self.ground.fuel_stuff(c[0], c[1], c[2]));
        if lasts == 0 {
            return false;
        }
        let fire_cap = self.fire_cap();
        if self.fire.alight.len() >= fire_cap {
            if self.tier == Tier::Phone {
                if !self.fire.evict_oldest() {
                    return false;
                }
            } else {
                return false;
            }
        }
        // No two cells burn for quite the same time.
        let own = (hash3(c[0], c[1], c[2], 32) % (lasts as u32 / 2 + 1)) as u16;
        self.fire.order_seq = self.fire.order_seq.wrapping_add(1);
        let seq = self.fire.order_seq;
        self.fire.alight.insert(c, lasts + own + late);
        self.fire.order_gen.insert(c, seq);
        self.fire.order.push_back((c, seq));
        true
    }

    /// Sets a batch of static world cells alight (e.g. `DynamicFireReport::ignite_ground`). Returns how many caught.
    pub fn ignite_ground_cells(&mut self, cells: &[[i32; 3]]) -> usize {
        cells.iter().map(|&c| self.light(c, 0) as usize).sum()
    }

    /// A body alight that comes to rest keeps burning (#334): each of its burning cells is the world's cell it now lies
    /// in, set alight once `rest` has put its cells there (on the next `burn`). The hook `rest` calls once it has
    /// settled the body's final pose (`body.pos`, `body.rot`, snapped or unsnapped) and while the body still holds its
    /// fire (not for one passing, which leaves nothing). They wait in `laying`, this body's alone, until `fire_laid`.
    /// `rest` and `pour` lay a body down by asking of each of the world's cells which of its cells that cell's middle
    /// is in: the same is asked here of the world's cells round each burning cell, so that its fire is where it is
    /// laid (askew, that may be the cell beside its middle, or two cells, or none). Rubble poured is moved on in `heap`
    /// (`carry_settled_fire`).
    pub(crate) fn keep_burning_at_rest(&mut self, body: &Body) {
        let Some(cells) = self.fire.take_body(body.id) else { return };
        let (rot, pos) = (body.rot, body.pos);
        let back = [-rot[0], -rot[1], -rot[2], rot[3]];
        for (c, _) in cells {
            let at = q_turn(rot, std::array::from_fn(|a| c[a] as f32 + 0.5 - body.com[a]));
            let near = self.origin.cell(std::array::from_fn(|a| pos[a] + at[a]));
            let mut laid = false;
            for d in 0..27 {
                let n = [near[0] + d % 3 - 1, near[1] + d / 3 % 3 - 1, near[2] + d / 9 - 1];
                let m = self.origin.middle(n);
                let q = q_turn(back, std::array::from_fn(|a| m[a] - pos[a]));
                if (0..3).all(|a| (q[a] + body.com[a]).floor() as i32 == c[a] as i32) {
                    self.fire.laying.push(n);
                    laid = true;
                }
            }
            if !laid {
                self.fire.laying.push(near);
            }
        }
    }

    /// `heap` laid the cells of the body `rest` is laying down where they landed (`landed`: from, to): its fire
    /// (`laying`, this body's alone) is lit where each burning cell landed, and none where one was let go of (#334).
    /// Another body's fire is not moved by its rubble: theirs is already in `settled`.
    pub(crate) fn carry_settled_fire(&mut self, landed: &[([i32; 3], [i32; 3])]) {
        if self.fire.laying.is_empty() {
            return;
        }
        let to: Map<[i32; 3], [i32; 3]> = landed.iter().copied().collect();
        self.fire.laying.retain_mut(|c| match to.get(c) {
            Some(&t) => {
                *c = t;
                true
            }
            None => false,
        });
    }

    /// `rest` has laid the body's cells: its fire is lit on the next turn, where they are. Laid as rows (`runs`), a
    /// burning cell where the world was solid already was not laid, and is not lit (#334).
    pub(crate) fn fire_laid(&mut self, runs: Option<&[Run]>) {
        let mut laying = std::mem::take(&mut self.fire.laying);
        if let Some(runs) = runs {
            laying.retain(|c| runs.iter().any(|r| r.y == c[1] && r.z == c[2] && r.x0 <= c[0] && c[0] < r.x1));
        }
        self.fire.settled.append(&mut laying);
    }

    /// Moves the fire on by `dt` seconds, in whole turns. Tells the page where it burns.
    pub(crate) fn burn(&mut self, dt: f32) {
        if !self.fire.settled.is_empty() {
            let mut settled = std::mem::take(&mut self.fire.settled);
            if settled.len() > 1 {
                settled.sort_unstable_by_key(|c| (c[0] >> 6, c[2] >> 6, c[1] >> 6, c[1], c[2], c[0]));
            }
            for c in settled {
                self.light(c, 0);
            }
        }
        // A step of no time, or not a number, moves no fire on (#334).
        if !dt.is_finite() || dt <= 0.0 {
            return;
        }
        if self.fire.alight.is_empty() && self.fire.dynamic_flames.is_empty() {
            self.fire.owed = 0.0;
            // Out (burnt out, put out, carved off, gone): told once, so whoever keeps the last flames told (`world.mjs`
            // `fireSeen`, lit again on a swap of the core) lets them go.
            if std::mem::take(&mut self.fire.told_some) {
                self.record(FIRE, &[0]);
            }
            return;
        }
        if !self.fire.alight.is_empty() {
            self.fire.owed = (self.fire.owed + dt).min(TICK * 2.0);
            self.fire.since += dt;
            while self.fire.owed >= TICK {
                self.fire.owed -= TICK;
                self.fire.turn += 1;
                // Water, the sea and rain put it out a turn at a time, whatever the frame rate (#334).
                if self.sea_level.is_some() || self.water.wet() > 0 || self.rain_intensity > 0.0 {
                    let steam = self.fire.extinguish_in_water(&self.water, self.sea_level, self.rain_intensity);
                    let steam_kind = kind(crate::kinds::WATER, crate::kinds::WHITE) as u32;
                    for p in steam {
                        self.record(DUST, &[p[0].to_bits(), p[1].to_bits(), p[2].to_bits(), steam_kind, 3]);
                    }
                }
                if self.fire.alight.is_empty() {
                    self.fire.compact_order();
                    continue;
                }
                let turn = self.fire.turn;
                let cap = self.fire_cap();
                // Group active burning cells by 64^3 `Ground` sector key `(sx, sz, sy)` so each sector is built at most
                // once per turn instead of thrashing the phone 64-slot `Sector::Bits` cache in random HashMap order (#541).
                // Alternate sector direction on odd/even turns (ping-pong) so >64 active sectors reuse the hot tail
                // of the LRU cache instead of missing every sector on every tick, while keeping `(y, z, x)` ascending
                // inside each sector so emitted `Run`s are pre-sorted for `Bodies::change`.
                let reverse_sectors = (turn & 1) == 1;
                let mut cells = std::mem::take(&mut self.fire.burn_cells);
                cells.clear();
                cells.extend(self.fire.alight.iter().map(|(&c, &left)| (c, left)));
                cells.sort_unstable_by(|&(a, _), &(b, _)| {
                    let sa = (a[0] >> 6, a[2] >> 6, a[1] >> 6);
                    let sb = (b[0] >> 6, b[2] >> 6, b[1] >> 6);
                    let scmp = if reverse_sectors { sb.cmp(&sa) } else { sa.cmp(&sb) };
                    scmp.then_with(|| (a[1], a[2], a[0]).cmp(&(b[1], b[2], b[0])))
                });
                let mut cross = std::mem::take(&mut self.fire.cross_spread);
                cross.clear();
                let mut sector_gone: Vec<Run> = Vec::new();
                let mut cur_sector = [i32::MIN; 3];
                for &(c, left) in &cells {
                    let sec = sector_of(c);
                    if sec != cur_sector {
                        // Emit burnt-out cells per 64^3 sector so distant fire sites never merge into one
                        // city-spanning `Edit::Runs` AABB that wakes distant sleepers or bloats `World.touch` (#541).
                        if !sector_gone.is_empty() {
                            self.change(std::mem::take(&mut sector_gone));
                        }
                        cur_sector = sec;
                    }
                    if !self.fire.alight.contains_key(&c) {
                        continue;
                    }
                    if !self.ground.solid(c[0], c[1], c[2]) {
                        // Blasted away, or come loose and fallen: its fire is out.
                        self.fire.alight.remove(&c);
                        self.fire.order_gen.remove(&c);
                        continue;
                    }
                    // It may set each neighbour alight (unless already at the tier cap: spread never evicts existing embers).
                    if self.fire.alight.len() < cap {
                        for (i, d) in SPREAD_DIRS.into_iter().enumerate() {
                            if self.fire.alight.len() >= cap {
                                break;
                            }
                            let n = [c[0] + d[0], c[1] + d[1], c[2] + d[2]];
                            let h = hash3(n[0], n[1], n[2], turn.wrapping_mul(7).wrapping_add(i as u32)) % 256;
                            if h >= spread_chance(i, MAX_CATCHES) {
                                continue;
                            }
                            if self.fire.alight.contains_key(&n) {
                                continue;
                            }
                            // Defer cross-sector spread probes so nothing can evict `cur_sector` while its cells run.
                            if sector_of(n) != sec {
                                cross.push((n, i as u8, h as u8));
                                continue;
                            }
                            if !self.ground.fuel(n[0], n[1], n[2]) {
                                continue;
                            }
                            let (_, catches) = burns(self.ground.fuel_stuff(n[0], n[1], n[2]));
                            let chance = spread_chance(i, catches);
                            if chance > 0 && h < chance {
                                self.light(n, 0);
                            }
                        }
                    }
                    if left > 1 {
                        if let Some(rem) = self.fire.alight.get_mut(&c) {
                            *rem = left - 1;
                        }
                        continue;
                    }
                    self.fire.alight.remove(&c);
                    self.fire.order_gen.remove(&c);
                    // Burnt out: leaves and roofing are gone, grass is bare earth, wood is gone or (two times in five) char that still stands.
                    let now = match self.ground.fuel_stuff(c[0], c[1], c[2]) {
                        GRASS => kind(EARTH, grey(3)),
                        WOOD if hash3(c[0], c[1], c[2], 33) % 5 < 2 => kind(ROCK, grey(2)),
                        _ => 0,
                    };
                    if let Some(prev) = sector_gone.last_mut()
                        && prev.y == c[1]
                        && prev.z == c[2]
                        && prev.x1 == c[0]
                        && prev.kind == now
                    {
                        prev.x1 = c[0] + 1;
                    } else {
                        sector_gone.push(Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: now });
                    }
                    if now == 0 {
                        self.fire.burnt += 1;
                        self.fire.last = c;
                    }
                }
                if !sector_gone.is_empty() {
                    self.change(sector_gone);
                }
                if !cross.is_empty() && self.fire.alight.len() < cap {
                    // Process deferred cross-sector probes grouped by target sector, starting from the end of Pass 1
                    // so recently touched sectors hit cache before evicting anything.
                    cross.sort_unstable_by(|&(a, ai, _), &(b, bi, _)| {
                        let sa = (a[0] >> 6, a[2] >> 6, a[1] >> 6);
                        let sb = (b[0] >> 6, b[2] >> 6, b[1] >> 6);
                        let scmp = if reverse_sectors { sa.cmp(&sb) } else { sb.cmp(&sa) };
                        scmp.then_with(|| (a[1], a[2], a[0], ai).cmp(&(b[1], b[2], b[0], bi)))
                    });
                    for &(n, i, h) in &cross {
                        if self.fire.alight.len() >= cap {
                            break;
                        }
                        if self.fire.alight.contains_key(&n) || !self.ground.fuel(n[0], n[1], n[2]) {
                            continue;
                        }
                        let (_, catches) = burns(self.ground.fuel_stuff(n[0], n[1], n[2]));
                        let chance = spread_chance(i as usize, catches);
                        if chance > 0 && (h as u32) < chance {
                            self.light(n, 0);
                        }
                    }
                }
                cells.clear();
                let keep_cells = self.fire.alight.len().saturating_mul(2).max(256);
                if cells.capacity() > keep_cells.saturating_mul(2) {
                    cells.shrink_to(keep_cells);
                }
                self.fire.burn_cells = cells;
                cross.clear();
                if cross.capacity() > 512 {
                    cross.shrink_to(512);
                }
                self.fire.cross_spread = cross;
                self.fire.compact_order();
            }
            // What the fire ate may have held something up: asked once a second, where it last ate.
            if self.fire.burnt > 40 && self.fire.since > 1.0 {
                self.fire.burnt = 0;
                self.fire.since = 0.0;
                let at = self.fire.last;
                self.release(at, 0);
            }
        }
        self.tell_fire();
    }

    /// Emits the current static + dynamic flame positions as a `FIRE` record without stepping fire clocks.
    /// Emits `FIRE [0]` when `n == 0` so callers (such as `world.mjs` core swap) clear stale flames on burnout.
    pub(crate) fn tell_fire(&mut self) {
        let n_static = self.fire.alight.len();
        let n_dyn = self.fire.dynamic_flames.len();
        let n = n_static + n_dyn;
        let skip = n / SHOWN + 1;
        let mut words = std::mem::take(&mut self.fire.fire_words);
        words.clear();
        if words.capacity() < SHOWN * 3 + 1 {
            words.reserve(SHOWN * 3 + 1 - words.capacity());
        }
        words.push(n as u32);
        let phase = self.fire.turn.wrapping_add(self.fire.dynamic_turn) as usize;
        for (i, c) in self.fire.alight.keys().enumerate() {
            if (i + phase) % skip == 0 && words.len() < SHOWN * 3 {
                words.extend(c.iter().map(|&v| (v as f32 + 0.5).to_bits()));
            }
        }
        for (i, p) in self.fire.dynamic_flames.iter().enumerate() {
            if (n_static + i + phase) % skip == 0 && words.len() < SHOWN * 3 {
                words.extend(p.iter().map(|&v| v.to_bits()));
            }
        }
        self.fire.told_some = n > 0;
        self.record(FIRE, &words);
        words.clear();
        self.fire.fire_words = words;
    }
}

#[cfg(test)]
mod tests {
    use crate::bodies::Bodies;
    use crate::city;
    use crate::kinds::{LEAVES, material};

    #[test]
    fn weed_under_the_lake_does_not_catch() {
        // The grove the board's under-water row looks at: weed is leaves, and leaves burn anywhere else.
        let mut bodies = Bodies::new();
        let found = (-12_800..-12_600).step_by(3).flat_map(|x| (3960..4140).step_by(3).map(move |z| (x, z))).find_map(|(x, z)| {
            let ground = city::ground(x, z);
            (ground < -40).then(|| (ground + 8..ground + 40).find(|&y| material(bodies.ground.kind(x, y, z)) == LEAVES).map(|y| (x, y, z))).flatten()
        });
        let Some((x, y, z)) = found else { panic!("no weed in the lake where the under-water row looks: the check needs some") };
        assert_eq!(bodies.ignite([x, y, z], 4, false), 0, "weed {} cells under the sea's top caught", -y);
    }

    #[test]
    fn a_tree_set_alight_burns_away_and_the_fire_goes_out() {
        // A street tree near the start: the first leaves found over the pavements there.
        let mut bodies = Bodies::new();
        let found = (600..700).step_by(4).flat_map(|x| (3980..4060).step_by(4).map(move |z| (x, z))).find_map(|(x, z)| {
            let ground = city::ground(x, z);
            (ground + 25..ground + 90).find(|&y| material(bodies.ground.kind(x, y, z)) == LEAVES).map(|y| (x, y, z))
        });
        let Some((x, y, z)) = found else { panic!("no tree near the start: the check needs one") };
        let leaves_before = (0..40).flat_map(|dy| (-20..20).map(move |dx| (dx, dy))).filter(|&(dx, dy)| material(bodies.ground.kind(x + dx, y + dy, z)) == LEAVES).count();
        assert!(leaves_before > 100, "a crown's slice has {leaves_before} leaves");
        let caught = bodies.ignite([x, y + 2, z], 3, false);
        assert!(caught > 10, "{caught} cells caught");
        let (mut most, mut t) = (0, 0.0);
        while !bodies.fire.alight.is_empty() && t < 240.0 {
            bodies.out.clear();
            bodies.advance(1.0 / 30.0);
            most = most.max(bodies.fire.alight.len());
            t += 1.0 / 30.0;
        }
        assert!(bodies.fire.alight.is_empty(), "the fire was still burning after four minutes ({} cells)", bodies.fire.alight.len());
        assert!(most > caught * 5, "the fire spread: {most} cells alight at its height from {caught}");
        let leaves_after = (0..40).flat_map(|dy| (-20..20).map(move |dx| (dx, dy))).filter(|&(dx, dy)| material(bodies.ground.kind(x + dx, y + dy, z)) == LEAVES).count();
        assert!(leaves_after * 4 < leaves_before, "most of the crown burnt: {leaves_before} leaves before, {leaves_after} after {t:.0} s");
    }

    #[test]
    fn dynamic_burning_wood_beam_spreads_chars_and_ignites_static_wall() {
        use super::*;
        use crate::Edit;
        use crate::kinds::{OWN, STEEL};
        use crate::water::Water;

        let mut bodies = Bodies::new();
        let wood = kind(WOOD, OWN);
        let steel = kind(STEEL, OWN);

        // Build a static wood wall in clear air well above local terrain/roofs.
        let base_y = city::ground(104, 102).max(20) + 120;
        let mut wall_runs = Vec::new();
        for y in base_y..base_y + 6 {
            wall_runs.push(Run { x0: 100, x1: 112, y, z: 102, kind: wood });
        }
        bodies.ground.push(Edit::Runs(wall_runs), true, None);
        assert!(bodies.ground.fuel(104, base_y + 2, 102));

        // Create a 10x2x2 dynamic wood beam right beside the static wall at z=100..102.
        let size = [10, 2, 2];
        let mut beam_cells = vec![wood; size[0] * size[1] * size[2]];
        let com = [5.0f32, 1.0, 1.0];
        let mut pos = [105.0f32, (base_y + 2) as f32, 100.8];
        let rot = [0.0f32, 0.0, 0.0, 1.0];
        let body_id = 42;

        // Non-burnable steel must not ignite.
        assert!(!bodies.fire.ignite_body(body_id, [0, 0, 0], steel));
        // Ignite one end of the wood beam.
        assert!(bodies.fire.ignite_body(body_id, [0, 0, 0], wood));
        assert!(!bodies.fire.ignite_body(body_id, [0, 0, 0], wood), "duplicate ignite returns false");

        let water = Water::default();
        let mut max_burning = 0usize;
        let mut max_x_reached = 0usize;
        let mut total_burnt = 0usize;
        let mut charred_count = 0usize;
        let mut removed_count = 0usize;
        let mut saw_dynamic_in_fire_out = false;

        for step in 0..220 {
            // Translate beam gently along the wall while it burns.
            pos[0] = 105.0 + (step as f32 * 0.01).min(1.5);
            let view = DynamicFireBodyView { id: body_id, pos, rot, com, size, cells: &beam_cells };
            let report = bodies.fire.step_dynamic_bodies(TICK, &[view], None, &water, 0.0);

            if let Some(bf) = bodies.fire.body_fire(body_id) {
                max_burning = max_burning.max(bf.cells.len());
                for &(c, _) in &bf.cells {
                    max_x_reached = max_x_reached.max(c[0]);
                }
            }
            for b in &report.burnt_out {
                total_burnt += 1;
                let idx = b.cell[0] + size[0] * (b.cell[2] + size[2] * b.cell[1]);
                beam_cells[idx] = b.replacement;
                if b.replacement == 0 {
                    removed_count += 1;
                } else if material(b.replacement) == ROCK {
                    charred_count += 1;
                }
            }
            if !report.ignite_ground.is_empty() {
                bodies.ignite_ground_cells(&report.ignite_ground);
            }

            // Confirm Bodies::burn emits dynamic flame positions in FIRE output even before static wall catches.
            if step == 1 && !report.flames.is_empty() {
                bodies.out.clear();
                bodies.burn(0.016);
                let mut i = 0;
                while i < bodies.out.len() {
                    let tag = bodies.out[i];
                    let len = bodies.out[i + 1] as usize;
                    if tag == FIRE && len >= 4 && bodies.out[i + 2] >= 1 {
                        saw_dynamic_in_fire_out = true;
                    }
                    i += 2 + len;
                }
            }
        }

        assert!(saw_dynamic_in_fire_out, "FIRE output record should include dynamic body flame world positions");
        assert!(max_burning >= 6, "fire should spread along the moving wood beam (max_burning={max_burning})");
        assert!(max_x_reached >= 4, "fire should travel along the beam length (max_x_reached={max_x_reached})");
        assert!(total_burnt >= 5, "wood voxels on the beam should burn out over time (total_burnt={total_burnt})");
        assert!(charred_count + removed_count == total_burnt && (charred_count > 0 || removed_count > 0));
        assert!(!bodies.fire.alight.is_empty(), "burning beam touching static wood wall should ignite Ground fuel cells");
    }

    #[test]
    fn static_fire_ignites_touching_dynamic_wood_body() {
        use super::*;
        use crate::kinds::OWN;
        use crate::water::Water;

        let mut fire = Fire::default();
        // Seed a burning static fire cluster at [50, 20, 50].
        for dx in -1..=1 {
            fire.alight.insert([50 + dx, 20, 50], 80);
        }
        let wood = kind(WOOD, OWN);
        let size = [4, 4, 4];
        let cells = vec![wood; size[0] * size[1] * size[2]];
        let view = DynamicFireBodyView {
            id: 99,
            pos: [50.5, 22.5, 50.5],
            rot: [0.0, 0.0, 0.0, 1.0],
            com: [2.0, 2.0, 2.0],
            size,
            cells: &cells,
        };
        let water = Water::default();
        for _ in 0..30 {
            let _ = fire.step_dynamic_bodies(TICK, &[view], None, &water, 0.0);
            if fire.body_fire(99).is_some() {
                break;
            }
        }
        assert!(fire.body_fire(99).is_some(), "static fire should ignite a touching dynamic wood body");
    }

    #[test]
    fn water_extinguishes_static_and_dynamic_fire_emitting_steam_puffs() {
        use super::*;
        use crate::kinds::OWN;
        use crate::water::{COL, Water};

        let mut water = Water::default();
        // Deep puddle (depth 0.5 > 0.05) around (20, 20) at floor=10, and thin film (0.03 <= 0.05) at (40, 20).
        for dz in (-4..=4).step_by(COL as usize) {
            for dx in (-4..=4).step_by(COL as usize) {
                water.seed_column(20 + dx, 20 + dz, 10.0, 0.5, [0.0, 0.0]);
            }
        }
        water.seed_column(40, 20, 10.0, 0.03, [0.0, 0.0]);

        let mut fire = Fire::default();
        fire.alight.insert([20, 10, 20], 50); // In shallow water puddle (depth 0.5)
        fire.alight.insert([0, -2, 0], 50);   // Below sea level (0.0)
        fire.alight.insert([40, 10, 20], 50); // Only 0.03-cell film: should NOT extinguish
        fire.alight.insert([20, 30, 20], 50); // Dry air high above puddle: should NOT extinguish

        let puffs = fire.extinguish_in_water(&water, Some(0.0), 0.0);
        assert_eq!(puffs.len(), 2, "exactly 2 submerged static cells should emit steam puffs, got {:?}", puffs);
        assert!(!fire.alight.contains_key(&[20, 10, 20]));
        assert!(!fire.alight.contains_key(&[0, -2, 0]));
        assert!(fire.alight.contains_key(&[40, 10, 20]), "thin film <= 0.05 must not extinguish fire");
        assert!(fire.alight.contains_key(&[20, 30, 20]), "dry fire high above puddle must stay alight");

        // Now drop a burning dynamic wood body into the sea and verify instant quench + steam puffs.
        let wood = kind(WOOD, OWN);
        let size = [3, 3, 3];
        let cells = vec![wood; 27];
        assert!(fire.ignite_body(5, [1, 1, 1], wood));
        assert!(fire.ignite_body(5, [2, 1, 1], wood));
        let submerged_view = DynamicFireBodyView {
            id: 5,
            pos: [0.0, -3.0, 0.0],
            rot: [0.0, 0.0, 0.0, 1.0],
            com: [1.5, 1.5, 1.5],
            size,
            cells: &cells,
        };
        let report = fire.step_dynamic_bodies(0.016, &[submerged_view], Some(0.0), &water, 0.0);
        assert_eq!(report.steam_puffs.len(), 2, "both submerged dynamic cells should emit steam puffs");
        assert!(fire.body_fire(5).is_none(), "submerged dynamic body should be fully extinguished");
        assert!(report.flames.is_empty());
    }

    #[test]
    fn rain_extinguishes_open_static_and_dynamic_fire_over_time() {
        use super::*;
        use crate::kinds::OWN;
        use crate::water::Water;

        let water = Water::default();
        let mut fire = Fire::default();
        for x in 0..40 {
            fire.alight.insert([x, 50, 0], 100);
        }
        let wood = kind(WOOD, OWN);
        let size = [4, 2, 2];
        let cells = vec![wood; 16];
        for x in 0..4 {
            assert!(fire.ignite_body(11, [x, 0, 0], wood));
        }
        let view = DynamicFireBodyView {
            id: 11,
            pos: [10.0, 50.0, 10.0],
            rot: [0.0, 0.0, 0.0, 1.0],
            com: [2.0, 1.0, 1.0],
            size,
            cells: &cells,
        };

        let mut static_steam = 0usize;
        let mut dyn_steam = 0usize;
        for _ in 0..120 {
            static_steam += fire.extinguish_in_water(&water, None, 0.85).len();
            let rep = fire.step_dynamic_bodies(TICK, &[view], None, &water, 0.85);
            dyn_steam += rep.steam_puffs.len();
            if fire.alight.is_empty() && fire.dynamic.is_empty() {
                break;
            }
        }
        assert!(fire.alight.is_empty(), "heavy rain should extinguish open static fire ({} left)", fire.alight.len());
        assert!(fire.dynamic.is_empty(), "heavy rain should extinguish open dynamic fire");
        assert_eq!(static_steam, 40, "all 40 rained-out static cells should emit steam puffs");
        assert!(dyn_steam >= 4, "rained-out dynamic cells should emit steam puffs (got {dyn_steam})");
    }

    #[test]
    fn phone_fire_cap_holds_under_spread() {
        use super::*;
        use crate::Edit;
        use crate::bodies::Bodies;
        use crate::kinds::{OWN, WOOD};

        let mut bodies = Bodies::new();
        bodies.set_budget(Tier::Phone, 16, 48, 1_200);
        let y0 = city::ground(12, 12).max(city::SEA) + 10;
        // Build a dense flammable wood block well above sea/ground (24x4x24 = 2,304 cells > phone 1,200 cap).
        let wood = kind(WOOD, OWN);
        let mut runs = Vec::new();
        for y in y0..y0 + 4 {
            for z in 0..24 {
                runs.push(Run { x0: 0, x1: 24, y, z, kind: wood });
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);
        // Ignite more than the cap and tick spread 25 times: count must never exceed 1,200.
        bodies.ignite([12, y0 + 2, 12], 18, false);
        assert_eq!(bodies.fire.alight.len(), 1_200, "initial ignite should saturate at phone cap");
        for _ in 0..25 {
            bodies.burn(TICK);
            assert!(bodies.fire.alight.len() <= 1_200, "spread exceeded phone cap: {}", bodies.fire.alight.len());
        }
        assert!(!bodies.fire.alight.is_empty(), "fire should remain visibly alight under phone cap");
    }

    #[test]
    fn phone_ignite_at_cap_is_o1_and_undersea_preserves_embers() {
        use super::*;
        use crate::Edit;
        use crate::bodies::{Bodies, Tier};
        use crate::kinds::{LEAVES, OWN, WOOD};

        let mut bodies = Bodies::new();
        bodies.set_budget(Tier::Phone, 16, 48, 1_200);
        let y0 = city::ground(12, 12).max(city::SEA) + 10;
        let wood = kind(WOOD, OWN);
        let mut runs = Vec::new();
        for y in y0..y0 + 24 {
            for z in 0..48 {
                runs.push(Run { x0: 0, x1: 48, y, z, kind: wood });
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);
        let t0 = std::time::Instant::now();
        bodies.ignite([24, y0 + 12, 24], 18, false);
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        eprintln!("S2 fixed phone ignite r18: {ms:.2} ms, alight={}", bodies.fire.alight.len());
        assert_eq!(bodies.fire.alight.len(), 1_200);
        // Previously took ~72-180 ms due to O(n) min_by_key scan per cell; O(1) ring/queue stays well under 30 ms.
        assert!(ms < 30.0, "phone ignite r18 should be O(1) amortised, took {ms:.2} ms");

        // N3: attempting to light flammable seaweed under the sea while at cap must return false without losing an ember.
        let mut sea_spot = None;
        'find_sea: for z in (-17_000..-12_000).step_by(230) {
            for x in (-66_400..-63_000).step_by(230) {
                if city::ground(x, z) < city::SEA - 4 {
                    sea_spot = Some([x, city::SEA - 2, z]);
                    break 'find_sea;
                }
            }
        }
        let sea = sea_spot.expect("city has a spot under sea level");
        bodies.ground.push(Edit::Runs(vec![Run { x0: sea[0], x1: sea[0] + 1, y: sea[1], z: sea[2], kind: kind(LEAVES, OWN) }]), false, None);
        let before = bodies.fire.alight.len();
        assert!(!bodies.light(sea, 0), "under-sea cell must not ignite");
        assert_eq!(bodies.fire.alight.len(), before, "failed under-sea light must not evict an existing ember");
    }

    #[test]
    fn relit_cell_is_not_evicted_before_older_embers() {
        use super::*;
        use crate::Edit;
        use crate::bodies::{Bodies, Tier};
        use crate::kinds::{OWN, WOOD};

        let mut bodies = Bodies::new();
        bodies.set_budget(Tier::Phone, 16, 48, 3);
        let y0 = city::ground(12, 12).max(city::SEA) + 10;
        let wood = kind(WOOD, OWN);
        bodies.ground.push(
            Edit::Runs(vec![Run { x0: 10, x1: 20, y: y0, z: 12, kind: wood }]),
            false,
            None,
        );
        let a = [10, y0, 12];
        let b = [11, y0, 12];
        let c = [12, y0, 12];
        let d = [13, y0, 12];
        assert!(bodies.light(a, 0));
        assert!(bodies.light(b, 0));
        // Quench `a` (leaving its stale generation-1 entry at the front of `order`), then light `c` and re-light `a`.
        bodies.fire.alight.remove(&a);
        bodies.fire.order_gen.remove(&a);
        assert!(bodies.light(c, 0));
        assert!(bodies.light(a, 0));
        assert_eq!(bodies.fire.alight.len(), 3);
        // Lighting `d` at cap=3 must evict `b` (oldest live ember), NOT the freshly re-lit `a`.
        assert!(bodies.light(d, 0));
        assert!(bodies.fire.alight.contains_key(&a), "freshly re-lit cell `a` must not be evicted by its stale queue entry");
        assert!(!bodies.fire.alight.contains_key(&b), "oldest live ember `b` should be evicted first");
        assert!(bodies.fire.alight.contains_key(&c));
        assert!(bodies.fire.alight.contains_key(&d));
    }

    /// The turn that puts the last fire in the standing world out tells `FIRE [0]`, so `world.mjs` clears `fireSeen`
    /// while other bodies keep the world awake and burnt-out cells do not light again across a workshop core swap.
    /// `burn` has always told this; flames on a moving body are `a_body_burning_out_in_the_air_tells_the_fire_is_out`.
    #[test]
    fn burn_out_emits_empty_fire_record_for_swap_clear() {
        use crate::Edit;
        use crate::bodies::{Bodies, FIRE};
        use crate::kinds::{LEAVES, OWN, kind};
        use crate::scratch::Run;

        let mut bodies = Bodies::new();
        let (x, z) = (700, 4070);
        let y0 = city::ground(x, z) + 10;
        bodies.ground.push(
            Edit::Runs(vec![Run { x0: x, x1: x + 1, y: y0, z, kind: kind(LEAVES, OWN) }]),
            false,
            None,
        );
        // Keep an unrelated awake body so the world is not idle when the fire burns out.
        bodies.spawn(vec![kind(crate::kinds::WOOD, OWN); 8], [2, 2, 2], [x + 30, y0 + 20, z], false);
        assert!(bodies.light([x, y0, z], 0), "single leaf cell ignites");
        // Set remaining turns to 1 so the very next 0.1 s burn turn extinguishes it.
        bodies.fire.alight.insert([x, y0, z], 1);
        bodies.out.clear();
        bodies.advance(0.1);
        assert!(bodies.fire.alight.is_empty(), "single 1-turn leaf must burn out after 0.1 s");

        let mut saw_empty_fire = false;
        let mut i = 0;
        while i + 2 <= bodies.out.len() {
            let (tag, n) = (bodies.out[i], bodies.out[i + 1] as usize);
            if tag == FIRE && n == 1 && bodies.out[i + 2] == 0 {
                saw_empty_fire = true;
                break;
            }
            i += 2 + n;
        }
        assert!(
            saw_empty_fire,
            "the turn that extinguishes the last flame must emit FIRE [0] so world.mjs clears fireSeen"
        );
    }

    /// #334: flames on a moving body that go out with nothing alight in the standing world still tell `FIRE [0]` on
    /// that call. `burn` says nothing once both are empty, so without `advance`'s own check the page and `world.mjs`
    /// kept the last flames of a body that burnt out in the air.
    #[test]
    fn a_body_burning_out_in_the_air_tells_the_fire_is_out() {
        use crate::bodies::{Bodies, FIRE};
        use crate::kinds::{OWN, WOOD, kind};

        let mut bodies = Bodies::new();
        let (x, z) = (700, 4070);
        let y0 = city::ground(x, z) + 200;
        // One wood cell high in the air, and something else awake so the world is not idle.
        let id = bodies.spawn(vec![kind(WOOD, OWN)], [1, 1, 1], [x, y0, z], false);
        bodies.spawn(vec![kind(WOOD, OWN); 8], [2, 2, 2], [x + 30, y0, z], false);
        assert!(bodies.fire.ignite_body(id, [0, 0, 0], kind(WOOD, OWN)));
        bodies.fire.dynamic[0].cells[0].1 = 1;
        let empty_fire = |out: &[u32]| {
            let mut i = 0;
            while i + 2 <= out.len() {
                let (tag, n) = (out[i], out[i + 1] as usize);
                if tag == FIRE && n == 1 && out[i + 2] == 0 {
                    return true;
                }
                i += 2 + n;
            }
            false
        };
        let mut lit = false;
        for _ in 0..60 {
            let was = !bodies.fire.dynamic_flames.is_empty() || !bodies.fire.dynamic.is_empty();
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            assert!(bodies.fire.alight.is_empty(), "nothing in the standing world caught");
            lit |= !bodies.fire.dynamic_flames.is_empty();
            if was && lit && bodies.fire.dynamic_flames.is_empty() && bodies.fire.dynamic.is_empty() {
                assert!(empty_fire(&bodies.out), "the call the last flame on a body went out told no FIRE [0]");
                return;
            }
        }
        panic!("the body's flame never went out (lit {lit})");
    }

    #[test]
    fn burn_multi_site_sector_locality_avoids_cache_thrashing() {
        use crate::Edit;
        use crate::bodies::{Bodies, Tier};
        use crate::kinds::{OWN, WOOD, kind};
        use crate::scratch::Run;
        use std::time::Instant;

        let mut bodies = Bodies::new();
        // Phone mover budget: 32-slot `Sector::Bits` cache (`keep_limit <= 16`) and 1,200 max burning cells.
        bodies.set_budget(Tier::Phone, 16, 48, 1_200);
        let cache_slots = bodies.ground.sector_bits_limit();
        let wood = kind(WOOD, OWN);

        // 20 distant SF-scale fire sites separated by 256 cells (25.6 m), each straddling a 2x2 sector corner
        // (80 distinct 64^3 Ground sectors > 64-slot phone cache, 1,040 burning cells total across 80 sectors).
        let mut active_sectors = 0usize;
        let mut seeded = 0usize;
        for site_z in 0..4i32 {
            for site_x in 0..5i32 {
                // Place site right on a 64-cell sector corner `(bx, bz)` separated by 256 cells (4 sectors).
                let bx = 640 + site_x * 256;
                let bz = 3_968 + site_z * 256;
                // Choose a Y well inside a single 64-cell vertical sector (ly = 20) above local terrain so
                // vertical spread neighbors `[0, ±1, 0]` / `[0, 2, 0]` stay in the same vertical sector.
                let g = city::ground(bx, bz).max(city::SEA);
                let y = (((g + 24) >> 6) + 1) * 64 + 20;

                // Small 6x2x4 wood slab straddling `(bx-3..bx+3, y..y+2, bz-2..bz+2)` -> 48 cells across 4 sectors.
                // Each sector gets 12 burning cells (12 * 80 = 960 cells; add 1 more row -> 1,040 cells).
                let mut runs = Vec::new();
                for dy in 0..2 {
                    for dz in -2..2 {
                        runs.push(Run { x0: bx - 3, x1: bx + 4, y: y + dy, z: bz + dz, kind: wood });
                    }
                }
                bodies.ground.push(Edit::Runs(runs), false, None);
                active_sectors += 4;
                for dy in 0..2 {
                    for dz in -2..2 {
                        for dx in -3..4 {
                            // 56 cells per site across 4 sectors (14 per sector; 20 * 52..56 -> cap at 1,040).
                            if seeded < 1_040 {
                                let c = [bx + dx, y + dy, bz + dz];
                                bodies.fire.alight.insert(c, 50);
                                seeded += 1;
                            }
                        }
                    }
                }
            }
        }
        assert_eq!(active_sectors, 80);
        assert_eq!(bodies.fire.alight.len(), 1_040);

        // Start from a cold sector cache and run 3 burn ticks, measuring sector fills and wall-clock ms.
        bodies.ground.forget_all();
        let mut tick_fills = Vec::new();
        let mut tick_ms = Vec::new();
        for _ in 0..3 {
            bodies.out.clear();
            let f0 = bodies.ground.fills;
            let t0 = Instant::now();
            bodies.burn(super::TICK);
            tick_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
            tick_fills.push(bodies.ground.fills - f0);
        }
        eprintln!(
            "multi-site burn ({seeded} cells, {active_sectors} sectors, {cache_slots}-slot cache): fills={tick_fills:?}, ms=[{:.2}, {:.2}, {:.2}]",
            tick_ms[0], tick_ms[1], tick_ms[2]
        );
        // Tick 1 (cold cache) must fill at most ~1x per active sector (no per-cell thrashing).
        assert!(
            tick_fills[0] <= active_sectors as u64,
            "cold burn tick thrashed sector cache: {} fills for {} active sectors (tick_fills={tick_fills:?})",
            tick_fills[0],
            active_sectors
        );
        // Subsequent ticks with ping-pong sector order reuse the `cache_slots` hot sectors -> far fewer than active_sectors fills.
        let max_warm_fills = (active_sectors.saturating_sub(cache_slots) + 8) as u64;
        assert!(
            tick_fills[1] <= max_warm_fills && tick_fills[2] <= max_warm_fills,
            "warm burn ticks should reuse cached sectors via ping-pong order (max_warm_fills={max_warm_fills}): tick_fills={tick_fills:?}"
        );
    }

    #[test]
    fn max_catches_covers_all_materials() {
        for m in 0..=u8::MAX {
            assert!(
                crate::kinds::burns(m).1 <= super::MAX_CATCHES,
                "material {m} has catches={} > MAX_CATCHES={}",
                crate::kinds::burns(m).1,
                super::MAX_CATCHES
            );
        }
    }

    #[test]
    fn burn_out_edits_are_spatially_clustered_and_do_not_wake_distant_sleepers() {
        use crate::Edit;
        use crate::bodies::{Bodies, EDIT};
        use crate::kinds::{LEAVES, OWN, WOOD, kind};
        use crate::scratch::Run;

        let mut bodies = Bodies::new();
        let z = 4_070;
        let x_a = 700;
        let x_b = 1_200; // 500 cells away from site A
        let x_mid = 950; // halfway between A and B (250 cells from each)
        let y = city::ground(x_a, z)
            .max(city::ground(x_b, z))
            .max(city::ground(x_mid, z))
            + 30;

        // Place burnable leaves at site A and site B.
        bodies.ground.push(
            Edit::Runs(vec![
                Run { x0: x_a, x1: x_a + 3, y, z, kind: kind(LEAVES, OWN) },
            ]),
            false,
            None,
        );
        bodies.ground.push(
            Edit::Runs(vec![
                Run { x0: x_b, x1: x_b + 3, y, z, kind: kind(LEAVES, OWN) },
            ]),
            false,
            None,
        );

        // Spawn a body halfway between A and B and put it to sleep.
        let mid_id = bodies.spawn(vec![kind(WOOD, OWN); 8], [2, 2, 2], [x_mid, y, z], false);
        let mid_idx = bodies.list.iter().position(|b| b.id == mid_id).expect("mid sleeper spawned");
        bodies.list[mid_idx].asleep = true;
        bodies.list[mid_idx].vel = [0.0; 3];
        bodies.list[mid_idx].spin = [0.0; 3];
        bodies.rebuild_broadphase();
        assert!(bodies.list[mid_idx].asleep, "mid body starts asleep");

        // Ignite cells at both sites with 1 turn left so both burn out on the same burn tick.
        for dx in 0..3 {
            assert!(bodies.light([x_a + dx, y, z], 0));
            bodies.fire.alight.insert([x_a + dx, y, z], 1);
            assert!(bodies.light([x_b + dx, y, z], 0));
            bodies.fire.alight.insert([x_b + dx, y, z], 1);
        }

        bodies.out.clear();
        bodies.burn(super::TICK);

        // Parse emitted EDIT records: payload is [lo.x, lo.y, lo.z, hi.x, hi.y, hi.z, runs...].
        let mut edit_boxes: Vec<([i32; 3], [i32; 3])> = Vec::new();
        let mut i = 0;
        while i + 2 <= bodies.out.len() {
            let tag = bodies.out[i];
            let n = bodies.out[i + 1] as usize;
            if tag == EDIT && n >= 6 {
                let lo = [
                    bodies.out[i + 2] as i32,
                    bodies.out[i + 3] as i32,
                    bodies.out[i + 4] as i32,
                ];
                let hi = [
                    bodies.out[i + 5] as i32,
                    bodies.out[i + 6] as i32,
                    bodies.out[i + 7] as i32,
                ];
                edit_boxes.push((lo, hi));
            }
            i += 2 + n;
        }

        assert!(
            edit_boxes.len() >= 2,
            "two burn-out sites 500 cells apart must emit separate local EDIT records, got {:?}",
            edit_boxes
        );
        for &(lo, hi) in &edit_boxes {
            let span = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
            assert!(
                span[0] <= 64 && span[1] <= 64 && span[2] <= 64,
                "burn-out EDIT has non-local city-spanning AABB: lo={lo:?} hi={hi:?} span={span:?}"
            );
        }
        assert!(
            bodies.list[mid_idx].asleep,
            "sleeping body 250 cells from both burn-out sites must NOT be woken by burn-out edits (edit_boxes={edit_boxes:?})"
        );
    }

    #[test]
    fn water_volume_quench_in_burn_records_steam_dust() {
        use crate::Edit;
        use crate::bodies::{Bodies, DUST, FIRE};
        use crate::kinds::{OWN, WATER, WHITE, WOOD, kind};
        use crate::scratch::Run;

        let mut bodies = Bodies::new();
        let (x, z) = (700, 4_070);
        let y = city::ground(x, z) + 12;
        bodies.ground.push(
            Edit::Runs(vec![Run { x0: x, x1: x + 3, y, z, kind: kind(WOOD, OWN) }]),
            false,
            None,
        );
        for dx in 0..3 {
            assert!(bodies.light([x + dx, y, z], 0));
        }
        // Seed shallow water volume (depth 0.8 > EXTINGUISH_DEPTH) covering the burning cells, with no sea/rain.
        bodies.set_env(None, 0.0);
        bodies.water.seed_column(x, z, y as f32, 0.8, [0.0, 0.0]);
        bodies.water.seed_column(x + 2, z, y as f32, 0.8, [0.0, 0.0]);
        assert!(bodies.water.wet() > 0);

        bodies.out.clear();
        bodies.burn(super::TICK);

        assert!(bodies.fire.alight.is_empty(), "water volume must quench all submerged static fire cells");
        let steam_kind = kind(WATER, WHITE) as u32;
        let mut steam_positions: Vec<[f32; 3]> = Vec::new();
        let mut saw_empty_fire = false;
        let mut i = 0;
        while i + 2 <= bodies.out.len() {
            let tag = bodies.out[i];
            let n = bodies.out[i + 1] as usize;
            if tag == DUST && n >= 5 && bodies.out[i + 5] == steam_kind {
                steam_positions.push([
                    f32::from_bits(bodies.out[i + 2]),
                    f32::from_bits(bodies.out[i + 3]),
                    f32::from_bits(bodies.out[i + 4]),
                ]);
            } else if tag == FIRE && n == 1 && bodies.out[i + 2] == 0 {
                saw_empty_fire = true;
            }
            i += 2 + n;
        }
        assert_eq!(
            steam_positions.len(),
            3,
            "Bodies::burn must record one steam DUST puff per water-volume quenched cell, got {:?}",
            steam_positions
        );
        assert!(saw_empty_fire, "quenched fire must also emit FIRE [0]");
    }
}
