//! The way on foot from a wall on open ground to the kerb, for the offline
//! fitter alone (#2580). A house behind a front garden has no wall on the
//! street, and nothing in the survey tells its garden from a light well or a
//! back yard. So walk it, on the columns that the game uses, before a door is
//! cut there. A tile never repeats this search: it gets the marked door.

use super::admission::SurveyTile;
use super::*;

/// The furthest kerb from a door, on foot, in cells.
const FAR: u16 = 300;
/// A door may be this much further from the kerb than the nearest one. The
/// back of a house can have a way round to the street too, and is no front.
const SPARE: u16 = 40;
/// Half of the 70 cm that somebody walking needs, without the middle column.
const BODY: i32 = 3;
/// How near a road makes a pavement the edge of a street, not a paved court.
const KERB: i32 = 4;
const NO_WAY: u16 = u16::MAX;
/// The least wall on open ground with a door in it (`plan::other_walls`).
const DOOR_WALL: f32 = 22.0;

pub(super) struct Approach {
    low: [i32; 2],
    size: [i32; 2],
    /// Steps from a column to the nearest kerb.
    steps: Vec<u16>,
}

/// The ground around one building, read as the search gets there.
struct Ground<'a> {
    tile: &'a SurveyTile,
    bi: usize,
    low: [i32; 2],
    size: [i32; 2],
    /// The last solid cell of a column that somebody can walk on.
    height: Vec<Option<Option<i32>>>,
    free: Vec<Option<bool>>,
    /// The buildings whose yards may lie in reach.
    others: Vec<&'a Building>,
}

fn index(low: [i32; 2], size: [i32; 2], x: i32, z: i32) -> Option<usize> {
    let [i, j] = [x - low[0], z - low[1]];
    ((0..size[0]).contains(&i) && (0..size[1]).contains(&j)).then(|| (j * size[0] + i) as usize)
}

const NEXT: [[i32; 2]; 4] = [[1, 0], [-1, 0], [0, 1], [0, -1]];

impl Ground<'_> {
    fn height(&mut self, x: i32, z: i32) -> Option<i32> {
        let i = index(self.low, self.size, x, z)?;
        *self.height[i].get_or_insert_with(|| self.tile.open_way(self.bi, x, z))
    }

    /// Whether a player fits with the middle of the body over this column. The
    /// ground under them rises no faster than a door's own approach may.
    fn free(&mut self, x: i32, z: i32) -> bool {
        let Some(i) = index(self.low, self.size, x, z) else { return false };
        if let Some(known) = self.free[i] {
            return known;
        }
        let all = (z - BODY..=z + BODY).all(|k| (x - BODY..=x + BODY).all(|i| self.height(i, k).is_some()));
        let mut level = |a: [i32; 2], b: [i32; 2], rise: i32| {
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
            && self.ours(x, z);
        self.free[i] = Some(open);
        open
    }

    /// The survey has no lot lines. A yard counts as this building's where it
    /// lies straight out from its front or an open wall, or nearer to it than to
    /// any other building. The pavement is everybody's.
    fn ours(&self, x: i32, z: i32) -> bool {
        let p = &self.tile.0;
        if p.surface(x, z).0 & 7 == PAVEMENT {
            return true;
        }
        let b = &p.buildings[self.bi];
        let here = p.probe(b, x, z);
        if (here.looks & 2 != 0 || here.looks & 1 != 0 && here.long >= DOOR_WALL) && (0.5..here.long - 0.5).contains(&here.along) {
            return true;
        }
        self.others.iter().all(|o| {
            let gap = [0, 1].map(|i| {
                let v = [x, z][i];
                (o.low[i] - v).max(v - o.high[i]).max(0) as f32
            });
            gap[0].hypot(gap[1]) >= here.far || p.probe(o, x, z).far >= here.far
        })
    }

    /// Pavement with a road beside it.
    fn kerb(&self, x: i32, z: i32) -> bool {
        let class = |x, z| self.tile.0.cell(x, z).map(|_| self.tile.0.surface(x, z).0 & 7);
        class(x, z) == Some(PAVEMENT)
            && NEXT.into_iter().any(|[i, k]| (1..=BODY + KERB).any(|n| class(x + i * n, z + k * n) == Some(ROAD)))
    }
}

impl Approach {
    /// Search outwards from the columns before a building's doors together, so
    /// the yards behind it are left as soon as a kerb is found before it.
    pub(super) fn survey(tile: &SurveyTile, bi: usize, doors: &[[i32; 2]]) -> Self {
        let p = &tile.0;
        let b = &p.buildings[bi];
        let margin = i32::from(FAR) + BODY + 1;
        let low = b.low.map(|v| v - margin);
        let size = [0, 1].map(|i| b.high[i] - b.low[i] + 1 + 2 * margin);
        let all = (size[0] * size[1]) as usize;
        let near = |o: &&Building| {
            o.stands() && !std::ptr::eq(*o, b) && (0..2).all(|i| o.high[i] >= low[i] && o.low[i] <= low[i] + size[i])
        };
        let mut ground = Ground {
            tile, bi, low, size,
            height: vec![None; all],
            free: vec![None; all],
            others: p.buildings.iter().filter(near).collect(),
        };
        let mut seen = vec![false; all];
        let mut order: Vec<([i32; 2], u16)> = Vec::new();
        for &[x, z] in doors {
            if ground.free(x, z) && !std::mem::replace(&mut seen[index(low, size, x, z).unwrap()], true) {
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
            if ground.kerb(x, z) {
                last = last.min(far.saturating_add(SPARE));
                kerbs.push([x, z]);
                continue;
            }
            for [i, k] in NEXT {
                let (x, z) = (x + i, z + k);
                if ground.free(x, z) && !std::mem::replace(&mut seen[index(low, size, x, z).unwrap()], true) {
                    order.push(([x, z], far + 1));
                }
            }
        }
        // Back from every kerb that was found, over the same columns.
        let mut steps = vec![NO_WAY; all];
        for &[x, z] in &kerbs {
            steps[index(low, size, x, z).unwrap()] = 0;
        }
        let mut at = 0;
        while let Some(&[x, z]) = kerbs.get(at) {
            at += 1;
            let far = steps[index(low, size, x, z).unwrap()] + 1;
            for [i, k] in NEXT {
                let [x, z] = [x + i, z + k];
                if let Some(i) = index(low, size, x, z)
                    && seen[i] && steps[i] == NO_WAY && far <= last
                {
                    steps[i] = far;
                    kerbs.push([x, z]);
                }
            }
        }
        Self { low, size, steps }
    }

    /// The steps to the kerb from here, if it was found.
    pub(super) fn steps(&self, [x, z]: [i32; 2]) -> Option<u16> {
        index(self.low, self.size, x, z).map(|i| self.steps[i]).filter(|&n| n != NO_WAY)
    }

    /// The corners of a walk to the kerb. `clear` says where a player still
    /// fits beside the steps that the door itself adds.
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
