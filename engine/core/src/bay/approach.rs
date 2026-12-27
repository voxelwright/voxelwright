//! The way on foot from a door to a public kerb, for the offline fitter alone
//! (#2580). A house behind a front garden has no wall on the street, and
//! nothing in the survey tells its garden from a light well or a back yard. So
//! walk it before a door is cut there, on the columns that the game draws,
//! across every tile near the house. A tile never repeats this search: it gets
//! the marked door.

use super::admission::SurveyTile;
use super::*;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;

/// The furthest kerb from a door, on foot, in cells.
const FAR: u16 = 300;
/// A door may be this much further from the kerb than the nearest one. The
/// back of a house can have a way round to the street too, and is no front.
const SPARE: u16 = 40;
/// Half of the 70 cm that somebody walking needs, without the middle column.
const BODY: i32 = 3;
/// How near a road makes a pavement the edge of a street.
const KERB: i32 = BODY + 4;
/// The most a pavement stands over the road at its kerb or lies below it.
const DROP: i32 = 2;
/// The widest sidewalk. A pavement further from its road is somebody's lot.
const SIDEWALK: i32 = 45;
const NO_WAY: u16 = u16::MAX;
/// How far from the building the search reads: the walk from a door's own
/// column, then the body and the road past the kerb.
const MARGIN: i32 = FAR as i32 + SIDEWALK + BODY + 16;
/// How far from the building another one can own ground on that walk. The end
/// of the walk is at most `MARGIN` from here, and the other must be nearer.
const NEIGHBOUR: i32 = 2 * MARGIN;

/// The centrelines of the street graph near the ground, with what each is.
/// `engine/bay/public_streets.py` writes them from the graph of a release.
pub struct Streets {
    roads: Vec<Road>,
    /// The roads that can reach into a square of `BLOCK` cells.
    blocks: HashMap<[i32; 2], Vec<u32>>,
}

struct Road {
    ends: [[f32; 2]; 2],
    /// Half its width, and how far from its line its carriageway can reach.
    half: f32,
    far: f32,
    public: bool,
}

const BLOCK: i32 = 640;

impl Streets {
    /// `STREETS 1 COUNT`, then `public|private x z x z half far` a line.
    pub fn read(text: &str) -> Option<Self> {
        let mut lines = text.lines();
        let count: usize = lines.next()?.strip_prefix("STREETS 1 ")?.parse().ok()?;
        let (mut roads, mut blocks) = (Vec::new(), HashMap::<_, Vec<u32>>::new());
        for line in lines {
            let (kind, rest) = line.split_once(' ')?;
            let public = match kind {
                "public" => true,
                "private" => false,
                _ => return None,
            };
            let v: Vec<i32> = rest.split(' ').map(str::parse).collect::<Result<_, _>>().ok()?;
            let [x, z, u, w, half, far] = v.try_into().ok()?;
            if half <= 0 || far < half || far > 400 || [x, z, u, w].iter().any(|v| v.abs() > 10_000_000) {
                return None;
            }
            for k in (z.min(w) - far).div_euclid(BLOCK)..=(z.max(w) + far).div_euclid(BLOCK) {
                for i in (x.min(u) - far).div_euclid(BLOCK)..=(x.max(u) + far).div_euclid(BLOCK) {
                    blocks.entry([i, k]).or_default().push(roads.len() as u32);
                }
            }
            let ends = [[x as f32, z as f32], [u as f32, w as f32]];
            roads.push(Road { ends, half: half as f32, far: far as f32, public });
        }
        (roads.len() == count).then_some(Self { roads, blocks })
    }

    /// Whether the road drawn here is a public street's. Each road claims its
    /// own width, so an aisle beside a street stays an aisle.
    fn public(&self, x: i32, z: i32) -> bool {
        let at = [x as f32 + 0.5, z as f32 + 0.5];
        let near = self.blocks.get(&[x.div_euclid(BLOCK), z.div_euclid(BLOCK)]);
        let mut best: Option<(f32, bool)> = None;
        for r in near.into_iter().flatten().map(|&i| &self.roads[i as usize]) {
            let [a, b] = r.ends;
            let (dx, dz) = (b[0] - a[0], b[1] - a[1]);
            let t = (((at[0] - a[0]) * dx + (at[1] - a[1]) * dz) / (dx * dx + dz * dz).max(1.0)).clamp(0.0, 1.0);
            let d = (at[0] - a[0] - dx * t).hypot(at[1] - a[1] - dz * t);
            // At the same distance nobody can say whose it is, so it is private.
            if d <= r.far && best.is_none_or(|(old, _)| d - r.half < old || d - r.half == old && !r.public) {
                best = Some((d - r.half, r.public));
            }
        }
        // The bake also looks beyond the road for paving. Asphalt there can
        // be an unmapped private aisle. Only the road itself proves access.
        best.is_some_and(|(gap, public)| public && gap <= 0.0)
    }
}

/// Every tile with ground near one building, and the streets of the city.
pub struct Around<'a> {
    pub tiles: Vec<&'a SurveyTile>,
    pub streets: &'a Streets,
}

/// One column as the game draws it.
#[derive(Clone, Copy)]
struct Look {
    class: u8,
    /// The last solid cell of the terrain, without the kerb.
    ground: i32,
    /// The last solid cell for somebody who walks here.
    walk: Option<i32>,
}

pub(super) struct Approach<'a> {
    around: &'a Around<'a>,
    /// This building in each tile that has it.
    own: Vec<Option<usize>>,
    home: (&'a SurveyTile, usize),
    /// The other buildings whose yards may lie in reach.
    others: Vec<(&'a SurveyTile, &'a Building)>,
    /// The low and high corners of the tiles in reach that nobody read. Any
    /// building can stand there.
    unread: Vec<[[i32; 2]; 2]>,
    low: [i32; 2],
    size: [i32; 2],
    looks: RefCell<Vec<Option<Option<Look>>>>,
    free: RefCell<Vec<Option<bool>>>,
    /// Whether an answer needed ground that no tile holds.
    lost: Cell<bool>,
    /// Steps from a column to the nearest kerb.
    steps: Vec<u16>,
}

const NEXT: [[i32; 2]; 4] = [[1, 0], [-1, 0], [0, 1], [0, -1]];

// A seam can change eaves and decoration. Use the same outline as the floor
// plan, since equal bounds alone do not make two gardens one.
fn same_outline(left: &SurveyTile, a: &Building, right: &SurveyTile, b: &Building) -> bool {
    (a.low, a.high, a.count) == (b.low, b.high, b.count)
        && building_rules::outline(&left.0.verts[a.first..a.first + a.count]) == building_rules::outline(&right.0.verts[b.first..b.first + b.count])
}

impl<'a> Approach<'a> {
    /// Search outwards from the columns before a building's doors together, so
    /// the yards behind it are left as soon as a kerb is found before it. The
    /// survey can end nearer than that kerb. Then a nearer street may be past
    /// its end, and there is no answer.
    pub(super) fn survey(around: &'a Around<'a>, home: (&'a SurveyTile, usize), doors: &[[i32; 2]]) -> Result<Self, &'static str> {
        let b = &home.0.0.buildings[home.1];
        let same = |tile: &SurveyTile, o: &Building| same_outline(home.0, b, tile, o);
        let low = b.low.map(|v| v - MARGIN);
        let size = [0, 1].map(|i| b.high[i] - b.low[i] + 1 + 2 * MARGIN);
        let all = (size[0] * size[1]) as usize;
        let near = |o: &Building| (0..2).all(|i| o.high[i] >= b.low[i] - NEIGHBOUR && o.low[i] <= b.high[i] + NEIGHBOUR);
        let mut others: Vec<(&SurveyTile, &Building)> = Vec::new();
        for &tile in &around.tiles {
            for (i, o) in tile.0.buildings.iter().enumerate() {
                // Landmarks hide survey walls but keep their yards.
                if !near(o) || same(tile, o) || (!o.stands() && !tile.0.lot_edits.replaced(i)) {
                    continue;
                }
                if !others.iter().any(|(other, p)| same_outline(other, p, tile, o)) {
                    others.push((tile, o));
                }
            }
        }
        let wide = home.0.wide();
        let unread = home.0.reach(home.1).unwrap_or_default().into_iter()
            .filter(|&step| !around.tiles.iter().any(|t| home.0.lies_at(step, t)))
            .map(|[x, z]| {
                let from = [home.0.0.gx0 + x * wide, home.0.0.gz0 + z * wide];
                [from, from.map(|v| v + wide)]
            })
            .collect();
        let mut it = Self {
            around,
            own: around.tiles.iter().map(|t| t.0.buildings.iter().position(|o| same(t, o))).collect(),
            home, others, unread, low, size,
            looks: RefCell::new(vec![None; all]),
            free: RefCell::new(vec![None; all]),
            lost: Cell::new(false),
            steps: vec![NO_WAY; all],
        };
        let mut seen = vec![false; all];
        let mut order: Vec<([i32; 2], u16)> = Vec::new();
        for &[x, z] in doors {
            if it.free(x, z) && !std::mem::replace(&mut seen[it.index(x, z).unwrap()], true) {
                order.push(([x, z], 0));
            }
        }
        let mut kerbs = Vec::new();
        let mut last = FAR;
        let mut at = 0;
        while let Some(&([x, z], far)) = order.get(at) {
            at += 1;
            if far > last {
                break;
            }
            let kerb = it.kerb(x, z);
            if kerbs.is_empty() && it.lost.get() {
                return Err("survey-edge");
            }
            if kerb {
                last = last.min(far.saturating_add(SPARE));
                kerbs.push([x, z]);
                continue;
            }
            for [i, k] in NEXT {
                let (x, z) = (x + i, z + k);
                if it.free(x, z) && !std::mem::replace(&mut seen[it.index(x, z).unwrap()], true) {
                    order.push(([x, z], far + 1));
                }
            }
        }
        if kerbs.is_empty() && it.lost.get() {
            return Err("survey-edge");
        }
        // Back from every kerb that was found, over the same columns.
        for &[x, z] in &kerbs {
            let i = it.index(x, z).unwrap();
            it.steps[i] = 0;
        }
        let mut at = 0;
        while let Some(&[x, z]) = kerbs.get(at) {
            at += 1;
            let far = it.steps[it.index(x, z).unwrap()] + 1;
            for [i, k] in NEXT {
                let [x, z] = [x + i, z + k];
                if let Some(i) = it.index(x, z)
                    && seen[i] && it.steps[i] == NO_WAY && far <= last
                {
                    it.steps[i] = far;
                    kerbs.push([x, z]);
                }
            }
        }
        Ok(it)
    }

    fn index(&self, x: i32, z: i32) -> Option<usize> {
        let [i, j] = [x - self.low[0], z - self.low[1]];
        ((0..self.size[0]).contains(&i) && (0..self.size[1]).contains(&j)).then(|| (j * self.size[0] + i) as usize)
    }

    /// Only the tile that holds a column knows its ground.
    fn look(&self, x: i32, z: i32) -> Option<Look> {
        let i = self.index(x, z)?;
        if let Some(known) = self.looks.borrow()[i] {
            return known;
        }
        let look = self.around.tiles.iter().zip(&self.own).find(|(t, _)| t.0.holds(x, z)).map(|(t, &own)| {
            let (class, ground, walk) = t.drawn(own, x, z);
            Look { class, ground, walk }
        });
        if look.is_none() {
            self.lost.set(true);
        }
        self.looks.borrow_mut()[i] = Some(look);
        look
    }

    /// The last solid cell of a column that somebody can walk on outdoors.
    pub(super) fn height(&self, x: i32, z: i32) -> Option<i32> {
        self.look(x, z)?.walk
    }

    /// Whether a player fits with the middle of the body over this column. The
    /// ground under them rises no faster than a door's own approach may.
    fn free(&self, x: i32, z: i32) -> bool {
        let Some(i) = self.index(x, z) else { return false };
        if let Some(known) = self.free.borrow()[i] {
            return known;
        }
        let all = (z - BODY..=z + BODY).all(|k| (x - BODY..=x + BODY).all(|i| self.height(i, k).is_some()));
        let level = |a: [i32; 2], b: [i32; 2], rise: i32| {
            self.height(a[0], a[1]).zip(self.height(b[0], b[1])).is_some_and(|(a, b)| (a - b).abs() <= rise)
        };
        let open = all
            && [(1, 2), (3, 3), (5, 3)].into_iter().all(|(n, rise)| {
                (-BODY..=BODY).all(|k| {
                    (-BODY..=BODY - n).all(|i| {
                        level([x + i, z + k], [x + i + n, z + k], rise) && level([x + k, z + i], [x + k, z + i + n], rise)
                    })
                })
            })
            && match self.ours(x, z) {
                Some(true) => true,
                Some(false) => self.sidewalk(x, z, SIDEWALK),
                None => self.sidewalk(x, z, SIDEWALK) || {
                    self.lost.set(true);
                    false
                },
            };
        self.free.borrow_mut()[i] = Some(open);
        open
    }

    /// The survey has no lot lines. Ground counts as this building's where no
    /// other building is nearer, even straight out from its own wall: that
    /// wall can look between two houses of the next street. `None` where a
    /// nearer one could stand in a tile that was not read. A tile has every
    /// building with a part in it, so such a one lies wholly outside the rest.
    fn ours(&self, x: i32, z: i32) -> Option<bool> {
        let (tile, bi) = self.home;
        let here = tile.0.probe(&tile.0.buildings[bi], x, z).far;
        let gap = |low: [i32; 2], high: [i32; 2]| {
            let [i, k] = [(0, x), (1, z)].map(|(i, v)| (low[i] as f32 - (v as f32 + 0.5)).max(v as f32 + 0.5 - high[i] as f32).max(0.0));
            i.hypot(k)
        };
        if self.others.iter().any(|(t, o)| gap(o.low, o.high) < here && t.0.probe(o, x, z).far < here) {
            return Some(false);
        }
        self.unread.iter().all(|&[low, high]| gap(low, high) >= here).then_some(true)
    }

    /// Whether pavement runs on from here, for at most `far` cells and without
    /// a step, to the road of a public street at its own height. Asphalt can
    /// also be an aisle behind the house or lie below a retaining wall.
    fn sidewalk(&self, x: i32, z: i32, far: i32) -> bool {
        let Some(here) = self.look(x, z).filter(|l| l.class == PAVEMENT) else { return false };
        NEXT.into_iter().any(|[i, k]| {
            let mut before = here.ground;
            for n in 1..=far {
                let (x, z) = (x + i * n, z + k * n);
                let Some(l) = self.look(x, z).filter(|l| (l.ground - before).abs() <= DROP) else { return false };
                match l.class {
                    ROAD => return self.around.streets.public(x, z),
                    PAVEMENT => before = l.ground,
                    _ => return false,
                }
            }
            false
        })
    }

    fn kerb(&self, x: i32, z: i32) -> bool {
        self.sidewalk(x, z, KERB)
    }

    /// The steps to the kerb from here, if it was found.
    pub(super) fn steps(&self, [x, z]: [i32; 2]) -> Option<u16> {
        self.index(x, z).map(|i| self.steps[i]).filter(|&n| n != NO_WAY)
    }

    /// The corners of the shortest walk to a kerb. `clear` says where a player
    /// still fits beside the steps that the door itself adds. Each column on
    /// it, with room for the body, was read from the tile that holds it.
    pub(super) fn way(&self, from: [i32; 2], clear: impl Fn(i32, i32) -> bool) -> Option<Vec<[i32; 2]>> {
        let mut left = self.steps(from)?;
        if !clear(from[0], from[1]) {
            return None;
        }
        let mut path = vec![from];
        while left > 0 {
            let [x, z] = *path.last().unwrap();
            let next = NEXT.map(|[i, k]| [x + i, z + k]).into_iter().find(|&c| self.steps(c) == Some(left - 1))?;
            if !clear(next[0], next[1]) {
                return None;
            }
            path.push(next);
            left -= 1;
        }
        // Straight legs wherever each column of the line was walked as well.
        let straight = |[x, z]: [i32; 2], [u, v]: [i32; 2]| {
            let n = 2 * (u - x).abs().max((v - z).abs()).max(1);
            (0..=n).all(|t| {
                let at = [x + (f64::from((u - x) * t) / f64::from(n)).round() as i32, z + (f64::from((v - z) * t) / f64::from(n)).round() as i32];
                self.steps(at).is_some() && clear(at[0], at[1])
            })
        };
        let mut corners = vec![from];
        let mut i = 0;
        while i + 1 < path.len() {
            i = (i + 1..path.len()).rev().find(|&j| j == i + 1 || straight(path[i], path[j])).unwrap();
            corners.push(path[i]);
        }
        Some(corners)
    }
}

impl SurveyTile {
    /// The tiles, counted from this one, that `Approach` needs for a row: the
    /// ground of its walks, and whoever else can own that ground.
    pub fn reach(&self, row: usize) -> Option<Vec<[i32; 2]>> {
        let (p, wide) = (&self.0, self.wide());
        let b = p.buildings.get(row)?;
        let [xs, zs] = [0, 1].map(|i| {
            let from = [p.gx0, p.gz0][i];
            (b.low[i] - NEIGHBOUR - from).div_euclid(wide)..=(b.high[i] + NEIGHBOUR - from).div_euclid(wide)
        });
        Some(zs.flat_map(|z| xs.clone().map(move |x| [x, z])).collect())
    }

    fn wide(&self) -> i32 {
        (self.0.gw - 1) * self.0.gstep
    }

    /// Whether another tile lies that many tiles from this one.
    pub fn lies_at(&self, [x, z]: [i32; 2], other: &Self) -> bool {
        let wide = self.wide();
        other.wide() == wide && [other.0.gx0, other.0.gz0] == [self.0.gx0 + x * wide, self.0.gz0 + z * wide]
    }
}
