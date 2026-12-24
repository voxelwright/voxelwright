//! What lies under the ground (#2540): bedrock nobody digs through, the beds a dig exposes, and what a dig yields.
//!
//! Beds are told in the finest cells only. A coarser copy keeps plain earth under its surface band: it is seen from
//! 50 m and more, and its trees stay as small as they were. Unedited deep sectors stay one kind (#1654,
//! `bay::is_uniform_earth_sector`): no cell of them shows. An edit puts the beds in where it cuts (`Scratch::expose`).

use crate::hash::{hash3, noise};
use crate::kinds::*;
use crate::scratch::Run;
use crate::tree::Kind;

/// The top of the bedrock, in finest cells: 1.2 m under the sea's top. No blast or dig empties ground here or lower.
pub const BEDROCK_Y: i32 = -12;

/// The survey's own ground material reaches at least this deep (`3 * size.max(2)` at 10 cm), and on to the foot of the
/// brick of 4 cells it ends in: a layer that ends inside a brick keeps that brick from being one kind.
const CRUST: i32 = 6;
/// The wearing course of a road: 20 cm of asphalt.
const WEARING: i32 = 2;
/// Streets lower than this over the sea stand on what the old city was filled with.
const FILL_UNDER: i32 = 60;

const PLAIN_EARTH: Kind = kind(EARTH, OWN);
pub const GRAVEL: Kind = kind(SAND, grey(8));
pub const CLAY: Kind = kind(EARTH, colour(1, 8));
pub const SAND_LENS: Kind = kind(SAND, colour(3, 7));
pub const SANDSTONE: Kind = kind(ROCK, colour(3, 8));
pub const SANDSTONE_DARK: Kind = kind(ROCK, colour(3, 9));
pub const SERPENTINE: Kind = kind(ROCK, colour(9, 6));
pub const COPPER: Kind = kind(ROCK, colour(11, 5));
pub const GOLD: Kind = kind(ROCK, colour(4, 5));
pub const BASALT: Kind = kind(ROCK, grey(12));
const OLD_BRICK: Kind = kind(BRICK, OWN);
const OLD_TIMBER: Kind = kind(WOOD, colour(2, 9));

/// Whether a height is in the bedrock. `y` is over the sea's top, as the packs count it.
#[inline]
pub const fn is_bedrock(y: i32) -> bool {
    y <= BEDROCK_Y
}

/// `BEDROCK_Y` as edits and sectors count heights here (`world_source::set_origin` may move them).
#[inline]
pub fn local_bedrock_y() -> i32 {
    BEDROCK_Y.saturating_sub(crate::world_source::origin().origin_cells[1])
}

/// The materials ground is made of. Only these are held: a wreck or a pier in deep water still breaks.
#[inline]
pub const fn natural(material: u8) -> bool {
    matches!(material, EARTH | ROCK | GRASS | SAND | ASPHALT)
}

/// Whether taking `k` away is refused at a height at or under the bedrock's top. What came down and lies loose is
/// not ground: the solver takes it up again.
#[inline]
pub(crate) const fn held(k: Kind) -> bool {
    natural(material(k)) && !rubble(k)
}

/// How the beds lie at a place: they rise and sink by a few of their own thickness.
fn lean(x: i32, z: i32) -> i32 {
    (noise(x >> 4, z >> 4, 14, 2543) * 4.0) as i32
}

/// A bed, or the ore in it. Ore lies in flat seams 32 cells wide and 8 thick, for what is told in small lumps breaks
/// every row and cube it is in: sectors grow, and so does what a shared world sends to put a hole back.
fn deep_bed(x: i32, y: i32, z: i32, lean: i32) -> Kind {
    let cy = y >> 4;
    let seam = hash3(x >> 5, cy, z >> 5, 2541);
    if seam % 12 == 0 && (seam >> 8 & 1) as i32 == y >> 3 & 1 {
        return match (seam >> 12) % 8 {
            0 => GOLD,
            1..=3 => COPPER,
            _ => SERPENTINE,
        };
    }
    match hash3(0, cy + lean, 0, 2544) % 8 {
        0 => CLAY,
        1 => SAND_LENS,
        2..=4 => SANDSTONE_DARK,
        _ => SANDSTONE,
    }
}

/// Ground deeper than any column's own layers, by place alone. Beds are 16 cells thick and step by 16, so most of
/// a sector's 16-cell cubes stay one kind and its tree stays small.
pub fn deep_kind(x: i32, y: i32, z: i32) -> Kind {
    if is_bedrock(y) { BASALT } else { deep_bed(x, y, z, lean(x, z)) }
}

/// One rule for every maker of ground: what the cell at `x`, `y`, `z` (its middle, for a coarser copy) is, `surface_g`
/// being the top of the ground there and `surface_kind` what covers it. `size` is a cell's side in the finest cells.
#[inline]
pub fn strata_kind(x: i32, y: i32, z: i32, surface_g: i32, surface_kind: Kind, size: i32) -> Kind {
    Beds::new(x, z, surface_g, surface_kind, size).at(y)
}

/// `strata_kind` down one column. Below the surface band ground changes only from brick to brick of 4 cells, so a
/// maker that goes through a column asks once a brick, not once a cell.
pub(crate) struct Beds {
    x: i32,
    z: i32,
    surface_g: i32,
    surface_kind: Kind,
    size: i32,
    lean: Option<i32>,
    last: Option<(i32, Kind)>,
}

impl Beds {
    #[inline]
    pub(crate) const fn new(x: i32, z: i32, surface_g: i32, surface_kind: Kind, size: i32) -> Self {
        Self { x, z, surface_g, surface_kind, size, lean: None, last: None }
    }

    #[inline]
    pub(crate) fn at(&mut self, y: i32) -> Kind {
        let foot = if self.size == 1 { (self.surface_g - CRUST) & !3 } else { self.surface_g - 3 * self.size };
        if y >= foot {
            let base = self.size == 1 && material(self.surface_kind) == ASPHALT && y <= self.surface_g - WEARING && !is_bedrock(y);
            return if base { GRAVEL } else { self.surface_kind };
        }
        if self.size > 1 {
            return PLAIN_EARTH;
        }
        if is_bedrock(y) {
            return BASALT;
        }
        match self.last {
            Some((brick, kind)) if brick == y >> 2 => kind,
            _ => {
                let kind = self.below_crust(y);
                self.last = Some((y >> 2, kind));
                kind
            }
        }
    }

    /// The finest cells under the surface band, over the bedrock: clay to the foot of a cube of 16 cells, then what is
    /// told by where it is alone (`deep_kind`). A sector held as plain earth has its top cell, the last of its cube, 22
    /// cells or more under the ground, so all of it is two cubes down and an edit fills it in without asking for a column.
    /// (That takes a world whose origin is at a height of whole cubes. Every one is.)
    fn below_crust(&mut self, y: i32) -> Kind {
        let (x, z) = (self.x, self.z);
        if (self.surface_g >> 4) - (y >> 4) >= 2 {
            return deep_bed(x, y, z, *self.lean.get_or_insert_with(|| lean(x, z)));
        }
        if self.surface_g < FILL_UNDER {
            let pocket = hash3(x >> 5, 0, z >> 5, 2545);
            if pocket % 8 == 0 {
                return if pocket >> 8 & 3 == 0 { OLD_TIMBER } else { OLD_BRICK };
            }
        }
        CLAY
    }
}

/// What digging gives.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(usize)]
pub enum ResourceKind {
    AsphaltRubble,
    Gravel,
    Clay,
    Sandstone,
    ScrapBrick,
    MineralOre,
}
pub const RESOURCES: usize = 6;

/// What a cell of `k` gives to whoever digs it out at height `y`, `surface_g` being the ground's top there. Nothing for
/// air, water, bedrock, or what stands over the ground.
pub fn classify_resource(k: Kind, y: i32, surface_g: i32) -> Option<ResourceKind> {
    if k == 0 || is_bedrock(y) || y > surface_g + KERB {
        return None;
    }
    Some(match material(k) {
        ASPHALT | CONCRETE => ResourceKind::AsphaltRubble,
        SAND => ResourceKind::Gravel,
        EARTH | GRASS => ResourceKind::Clay,
        ROCK if matches!(k & !(RUBBLE | FINE), SERPENTINE | COPPER | GOLD) => ResourceKind::MineralOre,
        ROCK => ResourceKind::Sandstone,
        // The foot of a wall stands on the ground: only what is buried is scrap.
        BRICK | WOOD if y <= surface_g => ResourceKind::ScrapBrick,
        _ => return None,
    })
}

/// A pavement stands this far over the ground's top, at most.
const KERB: i32 = 2;
/// The widest bit, in cells: a dig is one press, not a blast.
pub const DIG_MOST: i32 = 16;

#[derive(Default, Debug, PartialEq, Eq)]
pub struct Dig {
    /// Rows sorted by y, then z, then x: the cells emptied, and the walls laid bare that a sector held as plain earth.
    pub runs: Vec<Run>,
    /// Cells taken, by `ResourceKind`.
    pub yields: [u32; RESOURCES],
}

/// Digs a ball out of the ground. `kind_at` says what a cell is now, `surface` the ground's top of a column, and
/// `plain_sector` whether the sector of a cell may be held as plain earth: a wall laid bare there is written out, for the
/// brick it is in may be one the dig empties nothing of. `lift` is what heights here are short of those over the sea.
pub fn carve_dig_sphere(
    centre: [i32; 3],
    r: i32,
    lift: i32,
    mut kind_at: impl FnMut(i32, i32, i32) -> Kind,
    mut surface: impl FnMut(i32, i32) -> i32,
    mut plain_sector: impl FnMut([i32; 3]) -> bool,
) -> Dig {
    let mut dig = Dig::default();
    if r <= 0 {
        return dig;
    }
    let r = r.min(DIG_MOST);
    // A cell more than the ball each way, for its walls.
    let (reach, wide) = (r + 1, (2 * r + 3) as usize);
    let low = centre.map(|c| c.saturating_sub(reach));
    let index = |x: usize, y: usize, z: usize| x + wide * (z + wide * y);
    let mut kinds = vec![0 as Kind; wide * wide * wide];
    let mut cut = vec![false; kinds.len()];
    let inside = |v: usize| v as i32 - reach;
    for z in 0..wide {
        for x in 0..wide {
            let (dx, dz) = (inside(x), inside(z));
            if dx * dx + dz * dz > r * r {
                continue;
            }
            let (wx, wz) = (low[0] + x as i32, low[2] + z as i32);
            let top = surface(wx, wz).saturating_add(lift);
            for y in 0..wide {
                let dy = inside(y);
                if dx * dx + dy * dy + dz * dz > r * r {
                    continue;
                }
                let wy = low[1] + y as i32;
                let k = kind_at(wx, wy, wz);
                if let Some(give) = classify_resource(k, wy.saturating_add(lift), top) {
                    dig.yields[give as usize] += 1;
                    cut[index(x, y, z)] = true;
                }
            }
        }
    }
    // Only a sector that is plain earth throughout needs its walls written.
    let mut plain = [None; 8];
    for y in 0..wide {
        for z in 0..wide {
            for x in 0..wide {
                let i = index(x, y, z);
                if cut[i] {
                    continue;
                }
                let bare = (x > 0 && cut[i - 1])
                    || (x + 1 < wide && cut[i + 1])
                    || (z > 0 && cut[i - wide])
                    || (z + 1 < wide && cut[i + wide])
                    || (y > 0 && cut[i - wide * wide])
                    || (y + 1 < wide && cut[i + wide * wide]);
                if !bare {
                    continue;
                }
                let at = [low[0] + x as i32, low[1] + y as i32, low[2] + z as i32];
                let sector = at.map(|v| v >> 6);
                let slot = (0..3).fold(0, |n, a| n | usize::from(sector[a] != low[a] >> 6) << a);
                if *plain[slot].get_or_insert_with(|| plain_sector(sector)) {
                    let k = kind_at(at[0], at[1], at[2]);
                    if held(k) {
                        kinds[i] = crate::scratch::plain(k);
                    }
                }
            }
        }
    }
    for y in 0..wide {
        for z in 0..wide {
            for x in 0..wide {
                let i = index(x, y, z);
                if !cut[i] && kinds[i] == 0 {
                    continue;
                }
                let (wx, wy, wz, kind) = (low[0] + x as i32, low[1] + y as i32, low[2] + z as i32, kinds[i]);
                match dig.runs.last_mut() {
                    Some(l) if l.x1 == wx && l.y == wy && l.z == wz && l.kind == kind => l.x1 += 1,
                    _ => dig.runs.push(Run { x0: wx, x1: wx + 1, y: wy, z: wz, kind }),
                }
            }
        }
    }
    dig
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scratch::{BoxRun, Scratch, blast_cell_hits_i32, lumps};
    use crate::tree::{CELLS, SIDE, at};
    use crate::{Edit, bay, city, fill};

    const ROAD: Kind = kind(ASPHALT, OWN);

    /// A flat place of one pack whose ground is `g` all over: sectors (0..3, _, 0..3) lie inside it.
    fn flat(g: i16) {
        bay::reset();
        let (gw, tw) = (33i32, 32i32);
        let mut b = Vec::new();
        for w in [0x3159_4142i32, -64, -64, 320, 10, gw, -64, -64, 10, tw, 0, 0, 0, 0, 0, 0] {
            b.extend(w.to_le_bytes());
        }
        b.extend((0..gw * gw).flat_map(|_| g.to_le_bytes()));
        b.extend((0..tw * tw).flat_map(|_| i16::MIN.to_le_bytes()));
        b.extend(vec![2u8; (tw * tw) as usize]);
        b.extend(vec![0u8; (tw * tw) as usize]);
        let room = bay::room(b.len());
        unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), room, b.len()) };
        assert_eq!(bay::load(), 1);
    }

    fn ground_sector(sy: i32, k: Kind) -> Scratch {
        let mut s = Scratch::new();
        s.start(0, sy, 0, 0);
        s.cells.fill(k);
        s
    }

    /// The heights of the cells emptied, lowest and how many.
    fn emptied(s: &Scratch) -> (i32, usize) {
        let gone = (0..CELLS).filter(|&i| s.cells[i] == 0);
        gone.fold((i32::MAX, 0), |(low, n), i| (low.min(s.low[1] + (i / (SIDE * SIDE)) as i32), n + 1))
    }

    #[test]
    fn nothing_empties_ground_in_the_bedrock() {
        let whole = [Run { x0: 0, x1: 64, y: -13, z: 9, kind: 0 }, Run { x0: 0, x1: 64, y: -12, z: 9, kind: 0 }, Run { x0: 0, x1: 64, y: -11, z: 9, kind: 0 }];
        let boxes = [BoxRun { x0: 4, x1: 40, y0: -30, y1: -2, z0: 4, z1: 40, kind: 0 }];
        for k in [ROAD, kind(EARTH, OWN), CLAY, GRAVEL, SANDSTONE, BASALT] {
            for r in [12, 32] {
                let mut s = ground_sector(-1, k);
                s.blast([32, -10, 32], r, lumps(&[32, -10, 32]));
                assert_eq!(emptied(&s).0, BEDROCK_Y + 1, "a blast of {r} in {k}");
            }
            let mut s = ground_sector(-1, k);
            s.runs(&whole);
            assert_eq!(emptied(&s), (BEDROCK_Y + 1, 64), "rows in {k}");
            let mut s = ground_sector(-1, k);
            s.boxes(&boxes);
            assert_eq!(emptied(&s), (BEDROCK_Y + 1, 36 * 36 * 9), "a box in {k}");
        }
        for m in [EARTH, ROCK, GRASS, SAND, ASPHALT] {
            assert!(!blast_cell_hits_i32([0, BEDROCK_Y, 0], m, [0, BEDROCK_Y, 0], 32, 7));
            assert!(blast_cell_hits_i32([0, BEDROCK_Y + 1, 0], m, [0, BEDROCK_Y, 0], 32, 7));
        }
    }

    #[test]
    fn what_is_not_ground_still_breaks_and_is_taken_up_under_the_bedrock() {
        let steel = kind(STEEL, OWN);
        let mut s = ground_sector(-1, steel);
        s.blast([32, -30, 32], 24, 1);
        assert!(emptied(&s).0 < BEDROCK_Y);
        for k in [steel, kind(EARTH, OWN) | RUBBLE] {
            let mut s = ground_sector(-1, 0);
            s.runs(&[Run { x0: 3, x1: 9, y: -40, z: 5, kind: k }]);
            assert_eq!(emptied(&s).1, CELLS - 6, "it can be laid there");
            s.runs(&[Run { x0: 3, x1: 9, y: -40, z: 5, kind: 0 }]);
            assert_eq!(emptied(&s).1, CELLS, "and taken up again");
        }
    }

    #[test]
    fn a_coarser_copy_keeps_the_bedrock_too() {
        for lod in 1..4 {
            let mut s = Scratch::new();
            s.start(0, -1, 0, lod);
            s.cells.fill(kind(EARTH, OWN));
            s.boxes(&[BoxRun { x0: 0, x1: 64, y0: -60, y1: 0, z0: 0, z1: 64, kind: 0 }]);
            s.blast([32, -10, 32], 32, 3);
            let half = (1 << lod) / 2;
            for i in 0..CELLS {
                let mid = ((s.low[1] + (i / (SIDE * SIDE)) as i32) << lod) + half;
                assert!(mid > BEDROCK_Y || s.cells[i] != 0, "lod {lod}, height {mid}");
            }
            assert!(s.cells.contains(&0), "lod {lod}: over it the ground is emptied");
        }
    }

    #[test]
    fn the_beds_go_from_the_road_down_to_bedrock() {
        let column = |x, z| (-40..=300).rev().map(|y| strata_kind(x, y, z, 300, ROAD, 1)).collect::<Vec<_>>();
        let mut all = std::collections::BTreeSet::new();
        for i in 0..400 {
            let (x, z) = (i * 7, i * 13);
            let c = column(x, z);
            assert_eq!(c, column(x, z));
            assert!(c.iter().all(|&k| k != 0 && material(k) != WATER));
            assert_eq!((c[0], c[1], c[2], c[6]), (ROAD, ROAD, GRAVEL, GRAVEL));
            assert!(c[7..13].contains(&CLAY));
            assert!((300 - BEDROCK_Y..=340).all(|d| c[d as usize] == BASALT));
            all.extend(c);
        }
        for k in [SANDSTONE, SANDSTONE_DARK, SAND_LENS, SERPENTINE, COPPER, GOLD] {
            assert!(all.contains(&k), "no {k} in 400 columns");
        }
        let low: std::collections::BTreeSet<_> = (0..400).flat_map(|i| (20..40).map(move |y| strata_kind(i * 7, y, i * 13, 40, ROAD, 1))).collect();
        assert!(low.contains(&OLD_BRICK) && low.contains(&OLD_TIMBER), "the old city's fill lies under low streets");
        assert!(!all.contains(&OLD_BRICK), "and not under the hills");
        // A coarser copy keeps the band the grader reads, and plain earth under it.
        assert_eq!((strata_kind(0, 294, 0, 300, ROAD, 2), strata_kind(0, 293, 0, 300, ROAD, 2)), (ROAD, kind(EARTH, OWN)));
    }

    /// What the beds cost: each cube of 16 cells of more than one kind makes its sector bigger, and each change along a
    /// row is one more row to send when a shared world puts a hole back (`mend_rows`).
    #[test]
    fn the_beds_lie_in_whole_cubes_and_long_rows() {
        let (mut mixed, mut cubes) = (0, 0);
        for i in 0..4096 {
            let low = [i % 16, i / 16 % 16, i / 256].map(|v| v * 16);
            let first = deep_kind(low[0], low[1], low[2]);
            cubes += 1;
            mixed += usize::from((0..4096).any(|c| deep_kind(low[0] + c % 16, low[1] + c / 256, low[2] + c / 16 % 16) != first));
        }
        assert!(mixed * 10 < cubes, "{mixed} of {cubes} deep cubes are of more than one kind");
        let mut rows = 0;
        for y in 110..160 {
            for z in 0..128 {
                let kinds: Vec<_> = (0..128).map(|x| strata_kind(x, y, z, 160, PLAIN_EARTH, 1)).collect();
                rows += 1 + kinds.windows(2).filter(|w| w[0] != w[1]).count();
            }
        }
        assert!(rows < 50 * 128 * 3 / 2, "a hole of 128 by 50 by 128 cells is {rows} rows");
    }

    #[test]
    fn every_maker_of_ground_tells_the_same_beds() {
        flat(200);
        let mut s = Scratch::new();
        for sy in 0..4 {
            s.start(1, sy, 1, 0);
            bay::make_base(&mut s);
            for i in (0..CELLS).step_by(37) {
                let p = [64 + (i % SIDE) as i32, s.low[1] + (i / (SIDE * SIDE)) as i32, 64 + (i / SIDE % SIDE) as i32];
                assert_eq!(s.cells[i], bay::kind_single(p[0], p[1], p[2]), "at {p:?}");
                // Two cubes and more under the ground's top, 200.
                if p[1] < 176 {
                    assert_eq!(s.cells[i], deep_kind(p[0], p[1], p[2]), "at {p:?}");
                }
            }
        }
        bay::reset();
        let g = city::ground(700, 4070);
        s.start(700 >> 6, (g - 40) >> 6, 4070 >> 6, 0);
        city::make(&mut s);
        for y in (s.low[1]..g - CRUST).take(64) {
            let i = at((700 & 63) as usize, (y - s.low[1]) as usize, (4070 & 63) as usize);
            assert_eq!(s.cells[i], strata_kind(700, y, 4070, g, PLAIN_EARTH, 1), "the town at {y}");
        }
    }

    fn dig_flat(centre: [i32; 3], r: i32, g: i32) -> Dig {
        carve_dig_sphere(centre, r, 0, |x, y, z| if y > g { 0 } else { strata_kind(x, y, z, g, ROAD, 1) }, |_, _| g, |_| false)
    }

    #[test]
    fn a_dig_yields_what_it_cut() {
        let road = dig_flat([10, 300, 10], 9, 300);
        assert_eq!(road, dig_flat([10, 300, 10], 9, 300));
        let of = |d: &Dig, k: ResourceKind| d.yields[k as usize];
        assert!(of(&road, ResourceKind::AsphaltRubble) > 0 && of(&road, ResourceKind::Gravel) > 0 && of(&road, ResourceKind::Clay) > 0);
        assert!(road.runs.iter().all(|r| r.kind == 0 && r.x0 < r.x1));
        assert!(crate::scratch::laid(&road.runs));
        assert_eq!(road.runs.iter().map(|r| (r.x1 - r.x0) as u32).sum::<u32>(), road.yields.iter().sum::<u32>());
        let mut deep = [0; RESOURCES];
        for i in 0..60 {
            let d = dig_flat([i * 23, 40 + i * 3, i * 31], 8, 300);
            assert!(d.yields.iter().sum::<u32>() > 0);
            for (sum, n) in deep.iter_mut().zip(d.yields) {
                *sum += n;
            }
        }
        assert!(deep[ResourceKind::Sandstone as usize] > 0 && deep[ResourceKind::MineralOre as usize] > 0);
    }

    #[test]
    fn bedrock_walls_and_air_give_nothing() {
        assert_eq!(dig_flat([10, BEDROCK_Y - 9, 10], 8, 300), Dig::default());
        assert_eq!(dig_flat([10, 330, 10], 8, 300), Dig::default());
        assert_eq!(dig_flat([10, 300, 10], 0, 300), Dig::default());
        let edge = dig_flat([10, BEDROCK_Y, 10], 8, 300);
        assert_eq!(edge.runs.iter().map(|r| r.y).min(), Some(BEDROCK_Y + 1));
        let wall = carve_dig_sphere([0, 310, 0], 8, 0, |_, y, _| if y > 300 { kind(BRICK, OWN) } else { 0 }, |_, _| 300, |_| false);
        assert_eq!(wall, Dig::default());
    }

    #[test]
    fn a_cut_lays_the_beds_bare_in_a_sector_held_as_plain_earth() {
        flat(200);
        let key = [2, 0, 2];
        assert!(bay::is_uniform_earth_sector(key[0], key[1], key[2], 0));
        assert_eq!(crate::make_sector(key[0], key[1], key[2], 0), 1, "unedited, it is still one kind");
        let centre = [160, 32, 160];
        let dig = carve_dig_sphere(centre, 6, 0, bay::kind_single, |_, _| 200, |_| true);
        assert!(dig.runs.iter().any(|r| r.kind != 0), "its walls are written");
        for edit in [Edit::Ball { centre, radius: 8, kind: 0 }, Edit::Runs(dig.runs)] {
            let mut made = Scratch::new();
            fill(&mut made, key[0], key[1], key[2], 0, std::slice::from_ref(&edit));
            // A paged sector was streamed as plain earth, and is cut as it stands.
            let mut held = Scratch::new();
            held.start(key[0], key[1], key[2], 0);
            held.cells.fill(kind(EARTH, OWN));
            crate::apply_l0(&mut held, &edit);
            let mut walls = std::collections::BTreeSet::new();
            for i in 0..CELLS {
                assert_eq!(made.cells[i] == 0, held.cells[i] == 0, "both are cut the same");
                let (x, y, z) = (i % SIDE, i / (SIDE * SIDE), i / SIDE % SIDE);
                let open = |x: usize, y: usize, z: usize| made.cells[at(x, y, z)] == 0;
                if made.cells[i] != 0 && (1..63).contains(&x) && (1..63).contains(&y) && (1..63).contains(&z)
                    && (open(x - 1, y, z) || open(x + 1, y, z) || open(x, y - 1, z) || open(x, y + 1, z) || open(x, y, z - 1) || open(x, y, z + 1))
                {
                    assert_eq!(made.cells[i], held.cells[i], "the wall at {x} {y} {z}");
                    walls.insert(held.cells[i]);
                }
            }
            assert!(made.cells.contains(&0) && !walls.is_empty() && !walls.contains(&kind(EARTH, OWN)), "{walls:?}");
        }
        bay::reset();
    }
}
