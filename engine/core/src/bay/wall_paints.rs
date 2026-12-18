//! The exact paints of reconstructed fronts near the eye (#1867). A cell holds one of 255 tints; a front measured in
//! photographs brings its own table from tint to paint. The shade pass reads a cell's column here: one word says which
//! heights are the building's and whose table to use. World light, debris and far cells keep the tint.
use crate::landmarks::LandmarkPack;

/// Cells a tile and tiles a side. The page's shader shares them (`wall-surface.ts`), `engine/test/style-c-finish.mjs` holds
/// the two together.
pub const TILE: i32 = 16;
pub const SIDE: i32 = 256;
pub const HEAD: usize = 4;
/// A tile holds its columns at five spacings: 16 x 16, then 8, 4, 2 and 1.
pub const TILE_WORDS: usize = 341;
pub const TABLE: usize = 256;
const LEVELS: [usize; 5] = [0, 256, 320, 336, 340];

/// Brick, plaster, wood and metal: what a front is painted on. The concrete and roofing of the rooms behind it have
/// tints of their own, which may be ones the front uses, and a pane is read by its tint.
pub const MATERIALS: u32 = 1 << 8 | 1 << 9 | 1 << 10 | 1 << 12;

/// What a field with every one of these packs in it needs: the page reserves it once, when the bundle is made.
pub fn room<'a>(packs: impl Iterator<Item = &'a LandmarkPack>) -> usize {
    let mut words = 0;
    for p in packs.filter(|p| !p.finish.paints.is_empty()) {
        let mut tiles: Vec<u32> = p.finish.columns.iter().map(|c| (c[0] & 1023) >> 4 | c[0] >> 14 << 6).collect();
        tiles.sort_unstable();
        tiles.dedup();
        words += TABLE + TILE_WORDS * tiles.len();
    }
    if words == 0 { 0 } else { HEAD + (SIDE * SIDE) as usize + words }
}

/// Field words: corner tile x and z, SIDE, 0; a tile's offset or 0 for each tile; then tables and tiles. A table's word 0 is
/// the height its columns count from, the others a paint with bit 30 set, or 0 for a tint that is nobody's. A column word
/// is lowest | highest << 10 | table << 20, tables counted from 1, in 10 cm cells at every spacing.
pub struct Field {
    corner: [i32; 2],
    tables: Vec<u32>,
    tiles: Vec<u32>,
    directory: Vec<u32>,
}

impl Field {
    pub fn new(x: i32, z: i32) -> Self {
        let corner = [x, z].map(|v| v.div_euclid(TILE) - SIDE / 2);
        Field { corner, tables: Vec::new(), tiles: Vec::new(), directory: Vec::new() }
    }

    /// Whether a footprint, from `low` to `high` cells, reaches into the field.
    pub fn reaches(&self, low: [i32; 2], high: [i32; 2]) -> bool {
        (0..2).all(|a| high[a].div_euclid(TILE) >= self.corner[a] && low[a].div_euclid(TILE) - self.corner[a] < SIDE)
    }

    pub fn add(&mut self, at: [i32; 3], pack: &LandmarkPack) {
        let finish = &pack.finish;
        let table = self.tables.len() / TABLE + 1;
        if finish.paints.is_empty() || table >= 1 << 12 { return; }
        // `room` counts tiles from the placement's own corner. Off the tile grid it would take more than the page
        // reserved, so such a front keeps its tints.
        if at[0].rem_euclid(TILE) != 0 || at[2].rem_euclid(TILE) != 0 { return; }
        let first = (table - 1) * TABLE;
        for &[key, span] in &finish.columns {
            let (x, z) = (at[0] + (key & 1023) as i32, at[2] + (key >> 10) as i32);
            let (tx, tz) = (x.div_euclid(TILE) - self.corner[0], z.div_euclid(TILE) - self.corner[1]);
            if !(0..SIDE).contains(&tx) || !(0..SIDE).contains(&tz) { continue; }
            // The first column inside the field makes the directory and this building's table.
            if self.tables.len() == first {
                self.directory.resize((SIDE * SIDE) as usize, 0);
                self.tables.resize(first + TABLE, 0);
                self.tables[first] = at[1] as u32;
                for &[tint, paint] in &finish.paints { self.tables[first + tint as usize] = paint | 1 << 30; }
            }
            let slot = &mut self.directory[(tz * SIDE + tx) as usize];
            if *slot == 0 {
                self.tiles.resize(self.tiles.len() + TILE_WORDS, 0);
                *slot = (self.tiles.len() / TILE_WORDS) as u32;
            }
            let tile = (*slot as usize - 1) * TILE_WORDS;
            let (u, v) = (x.rem_euclid(TILE) as usize, z.rem_euclid(TILE) as usize);
            for (level, start) in LEVELS.iter().enumerate() {
                let word = &mut self.tiles[tile + start + (v >> level) * (16 >> level) + (u >> level)];
                // A coarse column on a party line goes to the building that came first.
                if *word == 0 {
                    *word = span | (table as u32) << 20;
                } else if *word >> 20 == table as u32 {
                    let (low, high) = ((*word & 1023).min(span & 1023), (*word >> 10 & 1023).max(span >> 10));
                    *word = low | high << 10 | (table as u32) << 20;
                }
            }
        }
    }

    /// Appends the field, then how many words it was. Appends nothing when no pack near the eye has paints.
    pub fn finish(self, out: &mut Vec<f32>) {
        if self.tables.is_empty() { return; }
        let start = HEAD + self.directory.len() + self.tables.len();
        let words = start + self.tiles.len();
        out.reserve(words + 1);
        // Whole words in an f32 array: the page copies them bit for bit and only the shader reads them.
        let mut put = |v: u32| out.push(f32::from_bits(v));
        for v in [self.corner[0] as u32, self.corner[1] as u32, SIDE as u32, 0] { put(v); }
        for slot in self.directory { put(if slot == 0 { 0 } else { (start + (slot as usize - 1) * TILE_WORDS) as u32 }); }
        for v in self.tables.into_iter().chain(self.tiles) { put(v); }
        put(words as u32);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::landmarks::{WallFinish, LandmarkPack, FLAG_REPLACES_LOT};

    fn pack(paints: Vec<[u32; 2]>, columns: Vec<[u32; 2]>) -> LandmarkPack {
        LandmarkPack {
            id: 1, flags: FLAG_REPLACES_LOT, reach: [0., 0., 0., 3.2, 3.2, 3.2], night: [0.; 12], volumes: vec![],
            owns_grid: None, surface_grid: None, tread_grid: None, mask_grid: None, decks: vec![], walls: vec![],
            finish: WallFinish { paints, columns, ..Default::default() },
        }
    }

    fn column(f: &[u32], x: i32, z: i32, level: usize) -> u32 {
        let (tx, tz) = ((x << level).div_euclid(TILE) - f[0] as i32, (z << level).div_euclid(TILE) - f[1] as i32);
        let tile = f[HEAD + (tz * SIDE + tx) as usize] as usize;
        let (u, v) = ((x << level).rem_euclid(TILE) as usize >> level, (z << level).rem_euclid(TILE) as usize >> level);
        if tile == 0 { 0 } else { f[tile + LEVELS[level] + v * (16 >> level) + u] }
    }

    #[test]
    fn a_column_finds_its_own_table_at_every_spacing() {
        let a = pack(vec![[28, 7], [255, 9]], vec![[3 | 2 << 10, 5 | 20 << 10], [4 | 2 << 10, 1 | 8 << 10]]);
        let b = pack(vec![[28, 11]], vec![[15 | 2 << 10, 2 | 9 << 10]]);
        let wire = a.encode_lnd1();
        assert_eq!(LandmarkPack::decode_lnd1(&wire).unwrap().finish, a.finish);
        let mut field = Field::new(-40, 5000);
        // Both stand in one tile west of the origin.
        field.add([-64, 200, 4992], &a);
        field.add([-64, 300, 4992], &b);
        let mut out = vec![];
        field.finish(&mut out);
        let f: Vec<u32> = out.iter().map(|v| v.to_bits()).collect();
        assert_eq!(*f.last().unwrap() as usize, f.len() - 1);
        assert_eq!(f.len() - 1, room([&a, &b].into_iter()) - TILE_WORDS, "one tile shared by two");
        assert_eq!(column(&f, -61, 4994, 0), 5 | 20 << 10 | 1 << 20);
        assert_eq!(column(&f, -49, 4994, 0), 2 | 9 << 10 | 2 << 20);
        assert_eq!(column(&f, -62, 4994, 0), 0);
        assert_eq!(column(&f, -30, 2497, 1), 1 | 8 << 10 | 1 << 20);
        assert_eq!(column(&f, -4, 312, 4), 1 | 20 << 10 | 1 << 20);
        let table = |i: usize| &f[HEAD + (SIDE * SIDE) as usize + (i - 1) * TABLE..];
        assert_eq!((table(1)[0], table(1)[28], table(1)[29], table(2)[0], table(2)[28]), (200, 7 | 1 << 30, 0, 300, 11 | 1 << 30));
    }

    #[test]
    fn no_paints_add_nothing_and_bad_ones_are_refused() {
        let mut out = vec![1.];
        let mut field = Field::new(0, 0);
        field.add([0; 3], &pack(vec![], vec![]));
        field.finish(&mut out);
        assert_eq!((out.len(), room([&pack(vec![], vec![])].into_iter())), (1, 0));
        for (paints, columns) in [(vec![[0, 1]], vec![]), (vec![[5, 1], [5, 2]], vec![]), (vec![[5, 1 << 30]], vec![]),
            (vec![[5, 1]], vec![[32, 0]]), (vec![[5, 1]], vec![[0, 3 | 2 << 10]]), (vec![[5, 1]], vec![[1, 0], [1, 0]])] {
            assert!(LandmarkPack::decode_lnd1(&pack(paints, columns).encode_lnd1()).is_none());
        }
    }
}
