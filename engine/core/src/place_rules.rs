//! Place-agnostic streamed world rules, palette tables, and building facade overrides (`WRL1`, #1505).
//!
//! Replaces hardcoded place-specific palette tables and building-coordinate overrides in `core.wasm`
//! with a compact binary `WRL1` pack streamed from each Place's `place.json` manifest.

use crate::kinds::{colour, grey};
use crate::tree::Kind;

/// Wire magic `'WRL1'` (`0x314C_5257`).
pub const MAGIC_WRL1: u32 = 0x314C_5257;
pub const WRL1_VERSION: u32 = 1;

const MAX_ROOF_PAIRS: usize = 64;
const MAX_WALL_OVERRIDES: usize = 4096;

/// A surveyed building the release bakes with shop fronts that no evidence supports (#2319).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NoShop {
    /// The outline's exact west and north bounds, which order the list, then its size.
    pub low: [i32; 2],
    pub size: [u16; 2],
    /// What stands at street level instead, in the bake's codes: 0 plain, 2 garage, 3 loading, 4 lobby.
    pub ground_floor: u8,
    /// A home whose main front takes a garage beside its door where the wall is long enough.
    pub garage: bool,
}

/// A single coordinate-scoped wall colour override loaded from a Place's streamed `WRL1` rules pack
/// (zero place-specific coordinates compiled into `core.wasm`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WallOverride {
    /// Local cell X range `[min_x, max_x)` (or world-frame before origin subtraction).
    pub min_x: i32,
    pub max_x: i32,
    /// Local cell Z range `[min_z, max_z)`.
    pub min_z: i32,
    pub max_z: i32,
    /// Minimum cell height (exclusive: applies when `mid > min_y`).
    pub min_y: i32,
    /// Minimum roof height (inclusive: applies when `roof >= min_roof`).
    pub min_roof: i32,
    /// Optional exact building footprint bounding box filter (`[i32::MIN, i32::MIN]` disables match).
    pub bldg_low: [i32; 2],
    pub bldg_high: [i32; 2],
    /// Replacement palette colour byte (keeping original material).
    pub colour: u8,
}

impl WallOverride {
    #[inline]
    pub fn matches(&self, x: i32, mid: i32, z: i32, roof: i32, low: [i32; 2], high: [i32; 2]) -> bool {
        if mid <= self.min_y || roof < self.min_roof {
            return false;
        }
        if x < self.min_x || x >= self.max_x || z < self.min_z || z >= self.max_z {
            return false;
        }
        if self.bldg_low[0] != i32::MIN && (low != self.bldg_low || high != self.bldg_high) {
            return false;
        }
        true
    }
}

/// Configurable palette & facade rules for a Place, streamed via `WRL1`.
#[derive(Clone, Debug)]
pub struct PlaceRules {
    /// `(deck_colour, lip_colour)` pairs hashed per building when stylized palette mode is active.
    pub roof_pairs: Vec<(u8, u8)>,
    /// Bitmask over hues `0..24`: hues drawn in soft tone (2) rather than mid tone (3).
    pub loud_hue_mask: u32,
    /// Bitmask over hues `0..24`: hues excluded from guessed-wall palettes and neighbor nudges.
    pub off_plate_mask: u32,
    /// 24-entry default hue remap table for guessed walls (`hue_remap[hue] -> target_hue`).
    pub hue_remap: [u8; 24],
    /// Optional single `(hue, tone) -> target_hue` split override (`split_hue >= 24` disables).
    pub split_hue: u8,
    pub split_tone: u8,
    pub split_target: u8,
    /// Guessed wall hues bitmask (`0..24`) and guessed tones bitmask (`0..10`) emitted by offline bakes.
    pub guess_hue_mask: u32,
    pub guess_tone_mask: u16,
    /// Coordinate-scoped building wall colour overrides (empty by default).
    pub wall_overrides: Vec<WallOverride>,
    /// Exact [west, north, east, south] footprint bounds reviewed against the
    /// whole survey for this release, including any parts in other tiles.
    pub cleared_lots: Vec<[i32; 4]>,
    /// Sorted by `low`, then `size`.
    pub no_shops: Vec<NoShop>,
}

impl Default for PlaceRules {
    /// Generic architectural Style C palette defaults (zero place-specific coordinates or overrides).
    fn default() -> Self {
        let mut hue_remap = [0u8; 24];
        for (i, slot) in hue_remap.iter_mut().enumerate() {
            *slot = i as u8;
        }
        // Generic pastel/stylized wall family remap (matches default Style C color harmony).
        hue_remap[4] = 13;
        hue_remap[5] = 23;
        hue_remap[16] = 12;
        hue_remap[20] = 23;
        hue_remap[21] = 23;
        hue_remap[22] = 23;

        let mut loud_hue_mask = 0u32;
        for h in [4u32, 5, 6, 7, 8, 9, 10, 11, 17, 18, 19] {
            loud_hue_mask |= 1u32 << h;
        }
        let mut off_plate_mask = 0u32;
        for h in [4u32, 5, 15, 16, 17, 18, 19, 20, 21, 22] {
            off_plate_mask |= 1u32 << h;
        }
        let mut guess_hue_mask = 0u32;
        for h in [1u32, 2, 3, 4, 5, 9, 14, 16, 22] {
            guess_hue_mask |= 1u32 << h;
        }
        let guess_tone_mask = (1u16 << 0) | (1u16 << 1) | (1u16 << 7);

        Self {
            roof_pairs: vec![
                (grey(8), grey(7)),
                (grey(10), grey(7)),
                (grey(10), grey(8)),
                (colour(3, 8), colour(3, 7)),
                (grey(9), grey(7)),
                (colour(1, 8), colour(1, 7)),
                (grey(10), grey(8)),
                (colour(2, 8), colour(2, 7)),
                (grey(9), grey(7)),
                (colour(2, 9), colour(2, 8)),
                (grey(10), grey(7)),
                (colour(1, 9), colour(1, 8)),
            ],
            loud_hue_mask,
            off_plate_mask,
            hue_remap,
            split_hue: 3,
            split_tone: 7,
            split_target: 1,
            guess_hue_mask,
            guess_tone_mask,
            wall_overrides: Vec::new(),
            cleared_lots: Vec::new(),
            no_shops: Vec::new(),
        }
    }
}

impl PlaceRules {
    #[inline]
    pub fn is_loud(&self, hue: u8) -> bool {
        hue < 24 && (self.loud_hue_mask & (1u32 << hue)) != 0
    }

    #[inline]
    pub fn is_off_plate(&self, hue: u8) -> bool {
        hue < 24 && (self.off_plate_mask & (1u32 << hue)) != 0
    }

    #[inline]
    pub fn is_guessed_hue_tone(&self, hue: u8, tone: u8) -> bool {
        hue < 24
            && tone < 10
            && (self.guess_hue_mask & (1u32 << hue)) != 0
            && (self.guess_tone_mask & (1u16 << tone)) != 0
    }

    #[inline]
    pub fn remap_hue(&self, hue: u8, tone: u8) -> u8 {
        if hue == self.split_hue && tone == self.split_tone && self.split_target < 24 {
            return self.split_target;
        }
        if (hue as usize) < self.hue_remap.len() {
            self.hue_remap[hue as usize]
        } else {
            hue
        }
    }

    #[inline]
    pub fn roof_pair(&self, hash_val: u32) -> (u8, u8) {
        if self.roof_pairs.is_empty() {
            return (grey(9), grey(7));
        }
        self.roof_pairs[(hash_val as usize) % self.roof_pairs.len()]
    }

    #[inline]
    pub fn wall_override_colour(
        &self,
        x: i32,
        mid: i32,
        z: i32,
        roof: i32,
        low: [i32; 2],
        high: [i32; 2],
    ) -> Option<u8> {
        if self.wall_overrides.is_empty() {
            return None;
        }
        for ov in &self.wall_overrides {
            if ov.matches(x, mid, z, roof, low, high) {
                return Some(ov.colour);
            }
        }
        None
    }

    /// The entry for an outline with these exact bounds.
    pub fn no_shop(&self, low: [i32; 2], high: [i32; 2]) -> Option<&NoShop> {
        let size = [u16::try_from(high[0] - low[0]).ok()?, u16::try_from(high[1] - low[1]).ok()?];
        self.no_shops.binary_search_by_key(&(low, size), |n| (n.low, n.size)).ok().map(|i| &self.no_shops[i])
    }

    /// Shifts all loaded wall override coordinates by `-origin` when converting to a Place-local `(0,0,0)` frame.
    pub fn apply_origin(&mut self, origin_x: i32, origin_y: i32, origin_z: i32) {
        if origin_x == 0 && origin_y == 0 && origin_z == 0 {
            return;
        }
        for bounds in &mut self.cleared_lots {
            for pair in bounds.chunks_exact_mut(2) {
                pair[0] = pair[0].saturating_sub(origin_x);
                pair[1] = pair[1].saturating_sub(origin_z);
            }
        }
        for n in &mut self.no_shops {
            n.low = [n.low[0].saturating_sub(origin_x), n.low[1].saturating_sub(origin_z)];
        }
        for ov in &mut self.wall_overrides {
            ov.min_x = ov.min_x.saturating_sub(origin_x);
            ov.max_x = ov.max_x.saturating_sub(origin_x);
            ov.min_z = ov.min_z.saturating_sub(origin_z);
            ov.max_z = ov.max_z.saturating_sub(origin_z);
            ov.min_y = ov.min_y.saturating_sub(origin_y);
            ov.min_roof = ov.min_roof.saturating_sub(origin_y);
            if ov.bldg_low[0] != i32::MIN {
                ov.bldg_low[0] = ov.bldg_low[0].saturating_sub(origin_x);
                ov.bldg_low[1] = ov.bldg_low[1].saturating_sub(origin_z);
                ov.bldg_high[0] = ov.bldg_high[0].saturating_sub(origin_x);
                ov.bldg_high[1] = ov.bldg_high[1].saturating_sub(origin_z);
            }
        }
    }

    /// Encodes this rules pack into compact little-endian `WRL1` binary wire format.
    pub fn encode_wrl1(&self) -> Vec<u8> {
        let roof_n = self.roof_pairs.len().min(MAX_ROOF_PAIRS);
        let ov_n = self.wall_overrides.len().min(MAX_WALL_OVERRIDES);
        let lot_n = self.cleared_lots.len().min(u8::MAX as usize);
        let shop_n = self.no_shops.len().min(u16::MAX as usize);
        let mut out = Vec::with_capacity(64 + roof_n * 2 + ov_n * 44 + (lot_n + shop_n) * 16);
        // Header (32 bytes = 8 u32)
        for w in [
            MAGIC_WRL1,
            WRL1_VERSION,
            self.loud_hue_mask,
            self.off_plate_mask,
            self.guess_hue_mask,
            u32::from(self.guess_tone_mask)
                | (u32::from(self.split_hue) << 16)
                | (u32::from(self.split_tone) << 24),
            u32::from(self.split_target) | ((roof_n as u32) << 8) | ((lot_n as u32) << 24),
            ov_n as u32 | (shop_n as u32) << 16,
        ] {
            out.extend_from_slice(&w.to_le_bytes());
        }
        // 24-byte hue remap table
        out.extend_from_slice(&self.hue_remap);
        // Roof pairs (2 bytes each)
        for &(deck, lip) in &self.roof_pairs[..roof_n] {
            out.push(deck);
            out.push(lip);
        }
        // Pad to 4-byte alignment before i32 override records
        while out.len() % 4 != 0 {
            out.push(0);
        }
        // Wall overrides (11 words = 44 bytes each)
        for ov in &self.wall_overrides[..ov_n] {
            for w in [
                ov.min_x,
                ov.max_x,
                ov.min_z,
                ov.max_z,
                ov.min_y,
                ov.min_roof,
                ov.bldg_low[0],
                ov.bldg_low[1],
                ov.bldg_high[0],
                ov.bldg_high[1],
                i32::from(ov.colour),
            ] {
                out.extend_from_slice(&w.to_le_bytes());
            }
        }
        for &v in self.cleared_lots[..lot_n].as_flattened() {
            out.extend_from_slice(&v.to_le_bytes());
        }
        for n in &self.no_shops[..shop_n] {
            let size = u32::from(n.size[0]) | u32::from(n.size[1]) << 16;
            let floor = u32::from(n.ground_floor) | u32::from(n.garage) << 4;
            for w in [n.low[0] as u32, n.low[1] as u32, size, floor] {
                out.extend_from_slice(&w.to_le_bytes());
            }
        }
        out
    }

    /// Decodes a `WRL1` binary rules pack with strict bounds checks (never panics).
    pub fn decode_wrl1(bytes: &[u8]) -> Option<Self> {
        Self::decode_wrl1_prefix(bytes).and_then(|(rules, rest)| rest.is_empty().then_some(rules))
    }

    /// Reads the rules at the start of `bytes` and returns what follows them.
    pub fn decode_wrl1_prefix(bytes: &[u8]) -> Option<(Self, &[u8])> {
        if bytes.len() < 56 {
            return None;
        }
        let rd_u32 = |off: usize| -> Option<u32> {
            let s = bytes.get(off..off + 4)?;
            Some(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
        };
        let rd_i32 = |off: usize| -> Option<i32> { rd_u32(off).map(|v| v as i32) };

        if rd_u32(0)? != MAGIC_WRL1 || rd_u32(4)? != WRL1_VERSION {
            return None;
        }
        let loud_hue_mask = rd_u32(8)?;
        let off_plate_mask = rd_u32(12)?;
        let guess_hue_mask = rd_u32(16)?;
        let packed_split = rd_u32(20)?;
        let guess_tone_mask = (packed_split & 0xFFFF) as u16;
        let split_hue = ((packed_split >> 16) & 0xFF) as u8;
        let split_tone = ((packed_split >> 24) & 0xFF) as u8;
        let packed_meta = rd_u32(24)?;
        let split_target = (packed_meta & 0xFF) as u8;
        let roof_n = ((packed_meta >> 8) & 0xFFFF) as usize;
        // Previously reserved high byte is zero on older packs.
        let lot_n = (packed_meta >> 24) as usize;
        let packed_counts = rd_u32(28)?;
        let ov_n = (packed_counts & 0xFFFF) as usize;
        // Zero on packs from before #2319. Older cores refuse a pack that sets it.
        let shop_n = (packed_counts >> 16) as usize;

        if roof_n > MAX_ROOF_PAIRS || ov_n > MAX_WALL_OVERRIDES {
            return None;
        }
        let mut hue_remap = [0u8; 24];
        hue_remap.copy_from_slice(bytes.get(32..56)?);
        for h in &mut hue_remap {
            if *h >= 24 {
                return None;
            }
        }
        let mut cursor = 56usize;
        let mut roof_pairs = Vec::with_capacity(roof_n);
        for _ in 0..roof_n {
            let deck = *bytes.get(cursor)?;
            let lip = *bytes.get(cursor + 1)?;
            roof_pairs.push((deck, lip));
            cursor += 2;
        }
        while cursor % 4 != 0 {
            cursor += 1;
        }
        let expected_end = cursor.checked_add(ov_n.checked_mul(44)?)?;
        let rest = bytes.get(expected_end + (lot_n + shop_n) * 16..)?;
        let mut wall_overrides = Vec::with_capacity(ov_n);
        for _ in 0..ov_n {
            let min_x = rd_i32(cursor)?;
            let max_x = rd_i32(cursor + 4)?;
            let min_z = rd_i32(cursor + 8)?;
            let max_z = rd_i32(cursor + 12)?;
            let min_y = rd_i32(cursor + 16)?;
            let min_roof = rd_i32(cursor + 20)?;
            let bldg_low = [rd_i32(cursor + 24)?, rd_i32(cursor + 28)?];
            let bldg_high = [rd_i32(cursor + 32)?, rd_i32(cursor + 36)?];
            let colour = (rd_u32(cursor + 40)? & 0xFF) as u8;
            cursor += 44;
            wall_overrides.push(WallOverride {
                min_x,
                max_x,
                min_z,
                max_z,
                min_y,
                min_roof,
                bldg_low,
                bldg_high,
                colour,
            });
        }

        let mut cleared_lots = Vec::with_capacity(lot_n);
        for _ in 0..lot_n {
            let bounds = [rd_i32(cursor)?, rd_i32(cursor + 4)?, rd_i32(cursor + 8)?, rd_i32(cursor + 12)?];
            if bounds[0] >= bounds[2] || bounds[1] >= bounds[3] {
                return None;
            }
            cleared_lots.push(bounds);
            cursor += 16;
        }
        let mut no_shops: Vec<NoShop> = Vec::with_capacity(shop_n);
        for _ in 0..shop_n {
            let (size, floor) = (rd_u32(cursor + 8)?, rd_u32(cursor + 12)?);
            let n = NoShop {
                low: [rd_i32(cursor)?, rd_i32(cursor + 4)?],
                size: [size as u16, (size >> 16) as u16],
                ground_floor: (floor & 7) as u8,
                garage: floor & 16 != 0,
            };
            // The lookup needs the order, and a shop here would undo the list.
            if floor & !23 != 0 || !matches!(n.ground_floor, 0 | 2..=4) || no_shops.last().is_some_and(|p| (p.low, p.size) >= (n.low, n.size)) {
                return None;
            }
            no_shops.push(n);
            cursor += 16;
        }
        let rules = Self {
            cleared_lots,
            no_shops,
            roof_pairs,
            loud_hue_mask,
            off_plate_mask,
            hue_remap,
            split_hue,
            split_tone,
            split_target,
            guess_hue_mask,
            guess_tone_mask,
            wall_overrides,
        };
        Some((rules, rest))
    }

    /// Helper for building a `Kind` override preserving material.
    #[inline]
    pub fn apply_wall_override(
        &self,
        cell: Kind,
        x: i32,
        mid: i32,
        z: i32,
        roof: i32,
        low: [i32; 2],
        high: [i32; 2],
    ) -> Kind {
        if let Some(c) = self.wall_override_colour(x, mid, z, roof, low, high) {
            crate::kinds::kind(crate::kinds::material(cell), c)
        } else {
            cell
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrl1_roundtrip_and_override_matching() {
        let mut rules = PlaceRules::default();
        rules.wall_overrides.push(WallOverride {
            min_x: 100,
            max_x: 160,
            min_z: 200,
            max_z: 250,
            min_y: 226,
            min_roof: 280,
            bldg_low: [100, 180],
            bldg_high: [300, 380],
            colour: grey(4),
        });
        rules.cleared_lots.push([50, 25, 160, 270]);
        let wire = rules.encode_wrl1();
        let mut decoded = PlaceRules::decode_wrl1(&wire).expect("WRL1 decodes");
        assert_eq!(decoded.roof_pairs.len(), rules.roof_pairs.len());
        assert_eq!(decoded.wall_overrides.len(), 1);
        assert_eq!(decoded.cleared_lots, rules.cleared_lots);
        assert_eq!(
            decoded.wall_override_colour(120, 230, 220, 300, [100, 180], [300, 380]),
            Some(grey(4))
        );
        assert_eq!(
            decoded.wall_override_colour(120, 220, 220, 300, [100, 180], [300, 380]),
            None
        );

        // Origin shift translates override into local (0,0,0) coordinates
        decoded.apply_origin(100, 0, 200);
        assert_eq!(decoded.cleared_lots, [[-50, -175, 60, 70]]);
        assert_eq!(
            decoded.wall_override_colour(20, 230, 20, 300, [0, -20], [200, 180]),
            Some(grey(4))
        );

        // Corrupt packet rejected
        assert!(PlaceRules::decode_wrl1(&wire[..wire.len() - 4]).is_none());
    }

    #[test]
    fn the_no_shop_list_is_looked_up_by_exact_outline_and_must_be_in_order() {
        let entry = |x, w, ground_floor| NoShop { low: [x, 40], size: [w, 90], ground_floor, garage: w == 70 };
        let pack = |no_shops| PlaceRules { no_shops, ..PlaceRules::default() }.encode_wrl1();
        let list = vec![entry(-8, 60, 0), entry(500, 60, 4), entry(500, 70, 0)];
        let mut rules = PlaceRules::decode_wrl1(&pack(list.clone())).expect("decodes");
        assert_eq!(rules.no_shops, list);
        assert_eq!(rules.no_shop([500, 40], [570, 130]), Some(&list[2]));
        assert_eq!(rules.no_shop([500, 40], [571, 130]), None);
        assert_eq!(rules.no_shop([500, 40], [500 + 65536 + 70, 130]), None, "a size past 16 bits");
        rules.apply_origin(100, 5, 10);
        assert_eq!(rules.no_shop([400, 30], [460, 120]).map(|n| n.ground_floor), Some(4));

        assert!(PlaceRules::decode_wrl1(&pack(vec![list[1], list[0]])).is_none(), "out of order");
        assert!(PlaceRules::decode_wrl1(&pack(vec![list[0], list[0]])).is_none(), "twice");
        assert!(PlaceRules::decode_wrl1(&pack(vec![entry(0, 60, 1)])).is_none(), "a shop");
        let wire = pack(list);
        assert!(PlaceRules::decode_wrl1(&wire[..wire.len() - 16]).is_none(), "cut short");
    }
}
