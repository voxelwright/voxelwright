//! Street furniture as whole things (#1450): a street lamp, a stop sign or a utility pole, where a tile holds only
//! the rods each was baked as (bay/street_furniture.py). A thing that falls falls whole, so the solver asks here
//! which rods are one thing; and the page asks here where each stands and which way it faces, to draw its true shape.
use super::{FixtureSpan, PATCH, Pack, ROAD, STATE, rod_span};
use crate::kinds::{LAMP as LIT, STEEL, WOOD, material};
use crate::tree::Kind;
use std::cell::{Cell, RefCell};
use std::collections::HashSet;

/// What a thing is, as the solver tells it (`FELLED`) and the page reads it (page/street-furniture.ts).
pub const LAMP: u32 = 1;
pub const STOP: u32 = 2;
pub const POLE: u32 = 3;
pub const STEEL_POLE: u32 = 4;

/// How far a thing's parts reach from its foot (a lamp's head), and a cell for its radius.
pub const ARM: i32 = 20;

thread_local! {
    /// Whether this core's sectors hold the cells of what the page draws as a mesh. Off in the cores that make the
    /// drawn world, never in one that answers what is solid.
    static DRAWN: Cell<bool> = const { Cell::new(true) };
    /// Atomic visual-collision lockstep (#1613): when enabled on the mover/physics core, street furniture rods
    /// (poles, lamps, stop signs) remain non-solid until their L0 tile `(tx, tz)` has visually uploaded to the GPU.
    static LOCKSTEP: Cell<bool> = const { Cell::new(false) };
    static LOCKSTEP_TILE_SIZE: Cell<i32> = const { Cell::new(5120) };
    static READY_TILES: RefCell<HashSet<(i32, i32)>> = RefCell::new(HashSet::new());
    static NEAR: RefCell<Vec<i32>> = const { RefCell::new(Vec::new()) };
}

pub fn set_drawn(on: bool) {
    if DRAWN.replace(on) != on {
        super::bump_gen();
    }
}

/// Enables or disables visual-collision lockstep for street furniture (#1613).
pub fn set_lockstep(on: bool, tile_size: i32) {
    let mut changed = LOCKSTEP.replace(on) != on;
    // Another tile size moves which posts stand while lockstep is on: what was asked of them is asked again.
    if tile_size > 0 && LOCKSTEP_TILE_SIZE.replace(tile_size) != tile_size {
        changed |= on;
    }
    if !on {
        READY_TILES.with_borrow_mut(|s| s.clear());
    }
    if changed {
        super::bump_gen();
    }
}

/// Marks an L0 furniture tile `(tx, tz)` as visually uploaded (or forgotten) for lockstep gating (#1613).
/// Returns `true` if membership changed and returns the tile's cell bounds `(x0, z0, size)`.
pub fn set_tile_ready(tx: i32, tz: i32, ready: bool) -> (bool, i32, i32, i32) {
    let changed = READY_TILES.with_borrow_mut(|s| {
        if ready { s.insert((tx, tz)) } else { s.remove(&(tx, tz)) }
    });
    if changed {
        super::bump_gen();
    }
    let size = LOCKSTEP_TILE_SIZE.get().max(1);
    (changed, tx.saturating_mul(size), tz.saturating_mul(size), size)
}

/// Whether street furniture at cell `(x, z)` is visually uploaded and allowed to be solid/knockable (#1613).
#[inline]
pub fn is_visually_ready(x: i32, z: i32) -> bool {
    if !LOCKSTEP.get() {
        return true;
    }
    let size = LOCKSTEP_TILE_SIZE.get().max(1);
    let tx = x.div_euclid(size);
    let tz = z.div_euclid(size);
    READY_TILES.with_borrow(|s| s.contains(&(tx, tz)))
}

pub(super) fn reset() {
    DRAWN.set(true);
    LOCKSTEP.set(false);
    LOCKSTEP_TILE_SIZE.set(5120);
    READY_TILES.with_borrow_mut(|s| s.clear());
}

/// Whether a rod is a street-furniture part (lamp, stop sign, utility pole) that the page draws as a mesh.
#[inline]
fn is_furniture_rod(r: &[i32; 8]) -> bool {
    match r[6] {
        5 | 8 | 14 | 16 => true,
        12 => matches!(material(r[7] as Kind), STEEL | LIT),
        _ => false,
    }
}

/// Whether a rod is left out of this core's cells: either drawn as a mesh (`!DRAWN`) or gated by lockstep
/// until its visual tile uploads (`LOCKSTEP && !is_visually_ready`, #1613).
#[inline]
pub(super) fn left_out(r: &[i32; 8]) -> bool {
    if !is_furniture_rod(r) {
        return false;
    }
    !DRAWN.get() || !is_visually_ready(r[0], r[2])
}

/// What a rod is the foot and post of, if it is one.
fn post(r: &[i32; 8]) -> Option<u32> {
    if r[0] != r[3] || r[2] != r[5] {
        return None;
    }
    let (high, stuff) = (r[4] - r[1], material(r[7] as Kind));
    match r[6] {
        12 if high >= 60 && stuff == STEEL => Some(LAMP),
        5 if high >= 20 => Some(STOP),
        16 if high >= 60 => Some(if stuff == WOOD { POLE } else { STEEL_POLE }),
        14 if high >= 40 && stuff == WOOD => Some(POLE),
        _ => None,
    }
}

/// One thing: what it is, its foot (the ground's cell there, as baked), how tall its post is, and its rods.
#[derive(Clone, Debug)]
pub struct Whole {
    pub what: u32,
    pub at: [i32; 3],
    pub high: i32,
    /// Its post's radius, in cells.
    pub thick: f32,
    /// Level and a unit long: where a lamp's arm reaches, where a sign's face looks, along a pole's crossarm.
    pub toward: [f32; 2],
    pub rods: Vec<[i32; 8]>,
}

impl Whole {
    /// Whether a cell is one of its.
    pub fn has(&self, c: [i32; 3]) -> bool {
        self.cells().binary_search_by_key(&(c[1], c[2], c[0]), |c| (c[1], c[2], c[0])).is_ok()
    }

    /// Every cell its rods fill, each once, lowest first: the cells a finest sector has of them.
    pub fn cells(&self) -> Vec<[i32; 3]> {
        let (mut lo, mut hi) = ([i32::MAX; 2], [i32::MIN; 2]);
        for r in &self.rods {
            let pad = (r[6] + 9) / 10 + 2;
            lo = [lo[0].min(r[0].min(r[3]) - pad), lo[1].min(r[2].min(r[5]) - pad)];
            hi = [hi[0].max(r[0].max(r[3]) + pad), hi[1].max(r[2].max(r[5]) + pad)];
        }
        let mut cells = Vec::new();
        for z in lo[1]..=hi[1] {
            for x in lo[0]..=hi[0] {
                for r in &self.rods {
                    if let Some(FixtureSpan { low, high, .. }) = rod_span(*r, x, z, 1) {
                        cells.extend((low..=high).map(|y| [x, y, z]));
                    }
                }
            }
        }
        cells.sort_unstable_by_key(|c| (c[1], c[2], c[0]));
        cells.dedup();
        cells
    }
}

impl Pack {
    fn whole(&self, what: u32, foot: [i32; 8]) -> Whole {
        let (x, y, z) = (foot[0], foot[1], foot[2]);
        let high = foot[4] - y;
        let mut rods = vec![foot];
        let mut ids: Vec<u32> = Vec::new();
        self.rods_in([x - ARM, z - ARM], [x + ARM, z + ARM], |i, _| ids.push(i));
        ids.sort_unstable();
        ids.dedup();
        let near = |a: i32, b: i32, m: i32, by: i32| ((a + b) / 2 - m).abs() <= by;
        let mut tip = None;
        for &i in &ids {
            let r = self.fixtures[i as usize];
            let part = match what {
                LAMP => r[6] == 5 && [r[0], r[1], r[2]] == [x, y + 79, z] && r[4] > r[1],
                STOP => r[6] == 5 && (r[0] != r[3] || r[2] != r[5]) && near(r[0], r[3], x, 4) && near(r[2], r[5], z, 4) && r[1] >= y && r[1] <= foot[4] + 4,
                _ => r[6] == 8 && r[1] == y + 88 && r[4] == y + 88 && near(r[0], r[3], x, 1) && near(r[2], r[5], z, 1),
            };
            if part {
                if what == LAMP {
                    tip = Some([r[3], r[4], r[5]]);
                }
                rods.push(r);
            }
        }
        if let Some(tip) = tip {
            rods.extend(ids.iter().map(|&i| self.fixtures[i as usize])
                .filter(|r| r[6] == 12 && material(r[7] as Kind) == LIT && [r[0], r[1], r[2]] == tip));
        }
        let mut long = [0.0f32; 2];
        for r in &rods[1..] {
            let d = if what == LAMP { [r[3] - x, r[5] - z] } else { [r[3] - r[0], r[5] - r[2]] };
            if (d[0] * d[0] + d[1] * d[1]) as f32 > long[0] * long[0] + long[1] * long[1] {
                long = d.map(|v| v as f32);
            }
        }
        let size = long[0].hypot(long[1]);
        let mut toward = if size > 0.0 { long.map(|v| v / size) } else { [1.0, 0.0] };
        if what == STOP {
            toward = self.sign_faces(x, z, toward);
        } else if what != LAMP && rods.len() == 1 {
            toward = self.road_side(x, z).unwrap_or(toward);
        }
        Whole { what, at: [x, y, z], high, thick: foot[6] as f32 / 10.0, toward, rods }
    }

    /// Which way a stop sign looks. Its plate lies across the road it stops (`across`), and it stands at that road's
    /// right kerb: with the road to its side at `d`, whoever it stops drives along (-d.z, d.x), and it looks back at
    /// them. With no road to either side it looks one way of the two.
    fn sign_faces(&self, x: i32, z: i32, across: [f32; 2]) -> [f32; 2] {
        let road = |side: f32| (4..90).step_by(3).find(|&k| {
            let (px, pz) = (x + (across[0] * side * k as f32) as i32, z + (across[1] * side * k as f32) as i32);
            self.surface(px, pz).0 & 7 == ROAD
        }).unwrap_or(i32::MAX);
        let side = if road(1.0) <= road(-1.0) { 1.0 } else { -1.0 };
        [across[1] * side, -across[0] * side]
    }

    /// The way to the nearest road, of sixteen: a pole nobody baked an arm for has its wires along the street.
    fn road_side(&self, x: i32, z: i32) -> Option<[f32; 2]> {
        let ways = (0..16).map(|k| (k as f32 * std::f32::consts::TAU / 16.0).sin_cos());
        ways.filter_map(|(s, c)| {
            let at = (4..90).step_by(3).find(|&k| self.surface(x + (c * k as f32) as i32, z + (s * k as f32) as i32).0 & 7 == ROAD)?;
            Some((at, [c, s]))
        }).min_by_key(|(at, _)| *at).map(|(_, way)| way)
    }

    fn rods_in(&self, lo: [i32; 2], hi: [i32; 2], mut each: impl FnMut(u32, &[i32; 8])) {
        if self.fixtures_near.is_empty() {
            return;
        }
        let patch = |v: i32, from: i32| (v.saturating_sub(from) >> PATCH).clamp(0, self.pw - 1);
        for pz in patch(lo[1], self.gz0)..=patch(hi[1], self.gz0) {
            for px in patch(lo[0], self.gx0)..=patch(hi[0], self.gx0) {
                for &i in self.fixtures_near.get((pz * self.pw + px) as usize) {
                    each(i, &self.fixtures[i as usize]);
                }
            }
        }
    }
}

/// The feet in a box of columns (its high corner left out), each once. Tiles overlap at their edges: a foot is the
/// finest pack's that holds it, as its cells are.
fn feet(packs: &[Pack], lo: [i32; 2], hi: [i32; 2]) -> Vec<(&Pack, u32, [i32; 8])> {
    let mut found: Vec<(&Pack, u32, [i32; 8])> = Vec::new();
    for p in packs.iter().filter(|p| p.gstep <= 10) {
        p.rods_in(lo, hi, |_, r| {
            if r[0] < lo[0] || r[0] >= hi[0] || r[2] < lo[1] || r[2] >= hi[1] {
                return;
            }
            let Some(what) = post(r) else { return };
            if !found.iter().any(|(_, w, f)| (f[0] - r[0]).abs() <= 2 && (f[2] - r[2]).abs() <= 2 && *w == what)
                && super::pick(packs, r[0], r[2], 1).is_some_and(|q| std::ptr::eq(q, p))
            {
                found.push((p, what, *r));
            }
        });
    }
    found
}

/// The things whose foot is in a box of columns (its high corner left out).
pub fn standing(lo: [i32; 2], hi: [i32; 2]) -> Vec<Whole> {
    STATE.with(|s| feet(&s.packs.borrow(), lo, hi).into_iter().map(|(p, what, r)| p.whole(what, r)).collect())
}

/// Their posts alone, with nothing gathered: the foot, how high it is and its radius in cells.
pub fn posts(lo: [i32; 2], hi: [i32; 2]) -> Vec<([i32; 3], i32, f32)> {
    STATE.with(|s| feet(&s.packs.borrow(), lo, hi).into_iter().map(|(_, _, r)| ([r[0], r[1], r[2]], r[4] - r[1], r[6] as f32 / 10.0)).collect())
}

/// Whether any thing has its foot in a box of columns: `standing` without building them.
pub fn any(lo: [i32; 2], hi: [i32; 2]) -> bool {
    STATE.with(|s| s.packs.borrow().iter().filter(|p| p.gstep <= 10).any(|p| {
        let mut some = false;
        p.rods_in(lo, hi, |_, r| some |= r[0] >= lo[0] && r[0] < hi[0] && r[2] >= lo[1] && r[2] < hi[1] && post(r).is_some());
        some
    }))
}

/// The thing a cell is part of, as baked.
#[cfg(test)]
pub fn at(c: [i32; 3]) -> Option<Whole> {
    let (lo, hi) = ([c[0] - ARM, c[2] - ARM], [c[0] + ARM + 1, c[2] + ARM + 1]);
    if !any(lo, hi) {
        return None;
    }
    standing(lo, hi).into_iter().find(|f| f.has(c))
}

/// Words a thing takes in what `tell` writes: what, foot (3), post height, its heading (a thousandth a unit, 2), and
/// the top of the pavement round its foot (a tenth of a cell).
pub const WORDS: usize = 8;

/// Writes the things whose foot is in a square of columns for the page, and returns how many: read at `told`.
pub fn tell(x: i32, z: i32, size: i32) -> usize {
    let size = size.clamp(0, 8192);
    let found = standing([x, z], [x + size, z + size]);
    NEAR.with_borrow_mut(|out| {
        out.clear();
        for f in &found {
            // Round the post and not at it: on a hill a foot stands between the two.
            let round = [[3, 0], [-3, 0], [0, 3], [0, -3]].map(|[a, b]| super::surface4(f.at[0] + a, f.at[2] + b) as f32 / 4.0);
            let near = round.map(|v| if (v - f.at[1] as f32).abs() < 12.0 { v } else { f.at[1] as f32 + 1.0 });
            out.extend_from_slice(&[
                f.what as i32, f.at[0], f.at[1], f.at[2], f.high,
                (f.toward[0] * 1000.0).round() as i32, (f.toward[1] * 1000.0).round() as i32,
                (near.iter().sum::<f32>() * 2.5).round() as i32,
            ]);
        }
        out.len() / WORDS
    })
}

pub fn told() -> *const i32 {
    NEAR.with_borrow(|n| n.as_ptr())
}
