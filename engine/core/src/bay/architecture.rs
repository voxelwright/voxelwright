//! What each building of a city is (#2580): its architectural form, its colour scheme and what its street floor is for.
//!
//! `engine/bay/architecture.py` decides all of it offline, from the assessor's year and use, the neighbourhood, the
//! outline and the colours measured in street photographs. It ships as a section at the end of the place rules pack
//! (`WRL1`), so every core of a world reads the same one, and a city without it is drawn as before.
//!
//! ```text
//! 'ARC1'  u32 schemes  u32 buildings  u32 0
//! schemes    × 8 u16   body, street storey, trim, accent, sash, door, roof, spare: kinds (material | colour << 8)
//! buildings  × u64     the outline's bounds, ascending (`key`)
//! buildings  × u32     form 0..6, scheme 6..16 and its two high bits 27..29, programme 16..21, age 21..23,
//!                         variant 23..27, zero above
//! ```

use super::forms::{self, Form};
use super::*;

const MAGIC: &[u8; 4] = b"ARC1";
/// The word of a building holds twelve bits of scheme: ten beside its form, and two above everything else.
const MOST_SCHEMES: usize = 1 << 12;

fn scheme_of(word: u32) -> usize {
    (word >> 6 & 1023 | word >> 27 << 10) as usize
}
const MOST_BUILDINGS: usize = 1 << 19;

/// A designed set of colours. Every kind carries its own material.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Scheme {
    pub(super) body: Kind,
    /// The street storey's wall, where it differs from the body.
    pub(super) base: Kind,
    pub(super) trim: Kind,
    /// Panels, friezes, shop joinery.
    pub(super) accent: Kind,
    pub(super) sash: Kind,
    pub(super) door: Kind,
    /// A roof that is seen: tiles, slates, a mansard.
    pub(super) roof: Kind,
}

/// What a building's street floor is for, and how large. A shop front and the room behind it read the same value.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[repr(u8)]
pub(super) enum Programme {
    #[default]
    None = 0,
    /// Any shop, its trade not known.
    Shop = 1,
    CornerShop = 2,
    Grocery = 3,
    Supermarket = 4,
    BigBox = 5,
    Bank = 6,
    CarShowroom = 7,
    CarRepair = 8,
    Restaurant = 9,
    Cafe = 10,
    Bar = 11,
    Lobby = 12,
}

impl Programme {
    pub(super) fn of(n: u32) -> Option<Self> {
        use Programme::*;
        [None, Shop, CornerShop, Grocery, Supermarket, BigBox, Bank, CarShowroom, CarRepair, Restaurant, Cafe, Bar, Lobby]
            .get(n as usize)
            .copied()
            .filter(|p| *p as u32 == n)
    }
}

/// What a building is. `Form::Plain` and an empty scheme for one the pack does not list.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Arch {
    pub(super) form: Form,
    pub(super) programme: Programme,
    /// How weathered it is: 0 freshly painted, 3 long neglected.
    pub(super) age: u8,
    /// Which of a form's own variations, 0 to 15.
    pub(super) variant: u8,
    pub(super) scheme: Scheme,
    /// Whether the pack lists this building at all.
    pub(super) listed: bool,
}

/// The pack as it is held: two flat arrays, searched by the outline's bounds.
#[derive(Clone, Debug, Default)]
pub struct Architecture {
    schemes: Vec<Scheme>,
    keys: Vec<u64>,
    words: Vec<u32>,
}

/// An outline's bounds in one number: 21 bits for each corner's west and north, 11 for its width and depth.
/// Two buildings share one only where they share all four, or where both are over 204 m long.
pub(super) fn key(low: [i32; 2], high: [i32; 2]) -> u64 {
    let corner = |v: i32| ((v + (1 << 20)).clamp(0, (1 << 21) - 1)) as u64;
    let size = |i: usize| (high[i] - low[i]).clamp(0, 2047) as u64;
    corner(low[0]) << 43 | corner(low[1]) << 22 | size(0) << 11 | size(1)
}

fn bounds(key: u64) -> ([i32; 2], [i32; 2]) {
    let corner = |shift: u32| (key >> shift & ((1 << 21) - 1)) as i32 - (1 << 20);
    let low = [corner(43), corner(22)];
    (low, [low[0] + (key >> 11 & 2047) as i32, low[1] + (key & 2047) as i32])
}

impl Architecture {
    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }

    pub fn starts(bytes: &[u8]) -> bool {
        bytes.starts_with(MAGIC)
    }

    /// How many of `bytes` the section takes from their start: none where they do not start with one, and all of them where it
    /// says it is longer than they are.
    pub fn bytes(bytes: &[u8]) -> usize {
        let word = |at: usize| bytes.get(at..at + 4).and_then(|b| b.try_into().ok()).map_or(0, u32::from_le_bytes) as usize;
        if !Self::starts(bytes) {
            return 0;
        }
        word(8).saturating_mul(12).saturating_add(word(4).saturating_mul(16)).saturating_add(16).min(bytes.len())
    }

    /// Reads the whole of `bytes`, or nothing: a pack cut short must not style half a city.
    pub fn decode(bytes: &[u8]) -> Option<Self> {
        let word = |at: usize| Some(u32::from_le_bytes(bytes.get(at..at + 4)?.try_into().ok()?));
        if !Self::starts(bytes) || word(12)? != 0 {
            return None;
        }
        let (schemes_n, n) = (word(4)? as usize, word(8)? as usize);
        if schemes_n > MOST_SCHEMES || n > MOST_BUILDINGS || bytes.len() != 16 + schemes_n * 16 + n * 12 {
            return None;
        }
        let (table, rest) = bytes[16..].split_at(schemes_n * 16);
        let (key_bytes, word_bytes) = rest.split_at(n * 8);
        let mut schemes = Vec::with_capacity(schemes_n);
        for row in table.as_chunks::<16>().0 {
            let kind_at = |i: usize| Kind::from_le_bytes([row[2 * i], row[2 * i + 1]]);
            let kinds: [Kind; 7] = std::array::from_fn(kind_at);
            // Paint, masonry, metal and tile. Never water, a lamp or a kind with a flag on it.
            if kinds.iter().any(|&k| !matches!((k & 0xff) as u8, CONCRETE..=STEEL | ROOFING)) {
                return None;
            }
            let [body, base, trim, accent, sash, door, roof] = kinds;
            schemes.push(Scheme { body, base, trim, accent, sash, door, roof });
        }
        let keys: Vec<u64> = key_bytes.as_chunks::<8>().0.iter().map(|b| u64::from_le_bytes(*b)).collect();
        let words: Vec<u32> = word_bytes.as_chunks::<4>().0.iter().map(|b| u32::from_le_bytes(*b)).collect();
        let valid = keys.windows(2).all(|p| p[0] < p[1])
            && words.iter().all(|w| {
                w >> 29 == 0
                    && Form::of(w & 63).is_some()
                    && scheme_of(*w) < schemes_n
                    && Programme::of(w >> 16 & 31).is_some()
            });
        valid.then_some(Self { schemes, keys, words })
    }

    fn at(&self, i: usize) -> Arch {
        let w = self.words[i];
        Arch {
            form: Form::of(w & 63).unwrap_or_default(),
            programme: Programme::of(w >> 16 & 31).unwrap_or_default(),
            age: (w >> 21 & 3) as u8,
            variant: (w >> 23 & 15) as u8,
            scheme: self.schemes[scheme_of(w)],
            listed: true,
        }
    }

    pub(super) fn of(&self, low: [i32; 2], high: [i32; 2]) -> Option<Arch> {
        self.keys.binary_search(&key(low, high)).ok().map(|i| self.at(i))
    }
}

impl Building {
    /// Five colours for the shared ornament (arch.rs): the building's scheme, or what its wall and trim suggest.
    #[inline]
    pub(super) fn palette(&self) -> arch::VictorianPalette {
        let s = &self.arch.scheme;
        if self.arch.listed {
            arch::VictorianPalette { body: s.body, trim: s.trim, accent: s.accent, sash: s.sash, highlight: s.accent }
        } else {
            arch::VictorianPalette::from_building(self.wall, self.trim, self.seed)
        }
    }

    /// The front door and the garage's.
    #[inline]
    pub(super) fn door(&self) -> Kind {
        if self.arch.listed { self.arch.scheme.door } else { victorian_door_kind(self.seed) }
    }
}

impl Pack {
    /// Gives each building of a fine tile its form and scheme, and the samples of a coarse one their buildings' colour.
    /// Runs on ingest like the other whole-city decisions, so a tile cooked and cached before the pack agrees.
    pub(super) fn apply_architecture(&mut self, city: &Architecture) {
        if city.is_empty() {
            return;
        }
        if self.buildings.is_empty() {
            self.colour_far(city);
            return;
        }
        for i in 0..self.buildings.len() {
            let b = &mut self.buildings[i];
            if b.special != 0 || !b.stands() {
                continue;
            }
            let Some(a) = city.of(b.low, b.high) else { continue };
            b.arch = a;
            b.wall = a.scheme.body;
            b.trim = a.scheme.trim;
            // The bake's guess may be repainted by neighbours. A scheme may not.
            b.guessed_wall = false;
            // A form composes a whole front: the survey's steps at each bay window are taken out first.
            if forms::drawn(b) {
                self.straighten_fronts(i);
            }
            let rise = forms::front(a.form).map_or(0, |f| f.tallest_parapet());
            if rise > 0 {
                self.raise_bounds(i, rise);
            }
        }
    }

    /// A parapet stands above every height the survey measured, so the blocks it reaches must be known to be taller.
    fn raise_bounds(&mut self, i: usize, rise: i32) {
        let b = &self.buildings[i];
        let top = self.verts[b.first..b.first + b.count]
            .iter()
            .filter(|v| v[2] & 130 == 130)
            .map(|v| (v[2] >> 8) as i16)
            .fold(b.eave_med.clamp(-32767, 32767) as i16, i16::max);
        let cap = top.saturating_add(rise as i16);
        let block = |v: i32| (v >> BLOCK).clamp(0, self.bw - 1);
        let (x0, x1) = (block(b.low[0] - self.gx0 - OUT), block(b.high[0] - self.gx0 + OUT));
        let (z0, z1) = (block(b.low[1] - self.gz0 - OUT), block(b.high[1] - self.gz0 + OUT));
        for z in z0..=z1 {
            for x in x0..=x1 {
                let k = (z * self.bw + x) as usize;
                self.highs[k] = self.highs[k].max(cap);
            }
        }
    }

    /// A coarse tile has a wall's kind for each sample and no outlines. Each sample over a building takes the body of
    /// the listed outline whose middle it is nearest to, measured in that outline's own size.
    fn colour_far(&mut self, city: &Architecture) {
        if self.tstep <= 0 || self.tw <= 0 || self.walls.is_empty() {
            return;
        }
        let (step, tw) = (self.tstep, self.tw);
        let (x1, z1) = (self.tx0 + tw * step, self.tz0 + tw * step);
        let mut nearest = vec![f32::MAX; self.walls.len()];
        // Keys ascend by their west edge, and no key's outline is wider than 2047 cells.
        let from = city.keys.partition_point(|&k| bounds(k).0[0] < self.tx0 - 2047);
        for i in from..city.keys.len() {
            let (low, high) = bounds(city.keys[i]);
            if low[0] >= x1 {
                break;
            }
            if high[1] < self.tz0 || low[1] >= z1 || high[0] < self.tx0 {
                continue;
            }
            let body = city.at(i).scheme.body;
            let cell = |v: i32, o: i32| (v - o).div_euclid(step).clamp(0, tw - 1);
            let half = [(high[0] - low[0]).max(1) as f32 * 0.5, (high[1] - low[1]).max(1) as f32 * 0.5];
            for j in cell(low[1], self.tz0)..=cell(high[1], self.tz0) {
                for k in cell(low[0], self.tx0)..=cell(high[0], self.tx0) {
                    let at = (j * tw + k) as usize;
                    if self.walls[at] == 0 || self.class[at] & BUILT == 0 {
                        continue;
                    }
                    let dx = ((self.tx0 + k * step - low[0]) as f32 / half[0] - 1.0).abs();
                    let dz = ((self.tz0 + j * step - low[1]) as f32 / half[1] - 1.0).abs();
                    let far = dx.max(dz);
                    if far < nearest[at] {
                        nearest[at] = far;
                        self.walls[at] = body;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
pub(super) fn encode(schemes: &[Scheme], rows: &[(([i32; 2], [i32; 2]), u32)]) -> Vec<u8> {
    let mut rows: Vec<(u64, u32)> = rows.iter().map(|&((l, h), w)| (key(l, h), w)).collect();
    rows.sort_unstable();
    let mut out = MAGIC.to_vec();
    for n in [schemes.len(), rows.len(), 0] {
        out.extend((n as u32).to_le_bytes());
    }
    for s in schemes {
        for k in [s.body, s.base, s.trim, s.accent, s.sash, s.door, s.roof, 0] {
            out.extend(k.to_le_bytes());
        }
    }
    out.extend(rows.iter().flat_map(|r| r.0.to_le_bytes()));
    out.extend(rows.iter().flat_map(|r| r.1.to_le_bytes()));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scheme(body: u8) -> Scheme {
        let k = |c| kind(PLASTER, c);
        Scheme { body: k(body), base: k(3), trim: k(2), accent: k(40), sash: kind(WOOD, 12), door: kind(WOOD, 33), roof: kind(ROOFING, 9) }
    }

    #[test]
    fn a_pack_is_read_whole_or_not_at_all() {
        let (a, b) = (([-450_000, 12], [-449_880, 300]), ([526_000, 663_000], [526_080, 663_250]));
        let word = Form::Italianate as u32 | 1 << 6 | (Programme::CornerShop as u32) << 16 | 2 << 21 | 9 << 23;
        let bytes = encode(&[scheme(20), scheme(57)], &[(b, word), (a, 0)]);
        let city = Architecture::decode(&bytes).expect("a sound pack");
        let found = city.of(b.0, b.1).expect("listed");
        assert_eq!((found.form, found.programme, found.age, found.variant), (Form::Italianate, Programme::CornerShop, 2, 9));
        assert_eq!(found.scheme, scheme(57));
        assert_eq!(city.of(a.0, a.1).map(|f| f.form), Some(Form::Plain));
        assert!(city.of(a.0, [a.1[0] + 1, a.1[1]]).is_none(), "an outline that changed keeps what it had");
        assert!(Architecture::decode(&bytes[..bytes.len() - 4]).is_none());
        for (at, bad) in [(12, 1), (16, WATER), (bytes.len() - 1, 0x80)] {
            let mut broken = bytes.clone();
            broken[at] = bad;
            assert!(Architecture::decode(&broken).is_none(), "byte {at}");
        }
    }

    #[test]
    fn a_building_can_name_more_than_a_thousand_schemes() {
        let many: Vec<Scheme> = (0..2100).map(|i| scheme(16 + (i % 240) as u8)).collect();
        let (low, high) = ([10, 20], [90, 220]);
        let n = 2057usize;
        let word = Form::School as u32 | (n as u32 & 1023) << 6 | (n as u32 >> 10) << 27 | 15 << 23;
        let found = Architecture::decode(&encode(&many, &[((low, high), word)])).expect("a sound pack").of(low, high).expect("listed");
        assert_eq!((found.scheme, found.form, found.variant), (many[n], Form::School, 15));
        assert!(Architecture::decode(&encode(&many[..n], &[((low, high), word)])).is_none(), "a scheme past the last");
    }

    #[test]
    fn bounds_survive_their_key() {
        for (low, high) in [([-450_001, 7], [-449_880, 300]), ([526_000, 663_000], [528_047, 663_001])] {
            assert_eq!(bounds(key(low, high)), (low, high));
        }
    }
}
