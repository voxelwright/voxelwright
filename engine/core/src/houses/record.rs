//! The record a whole building is made from (`HSE1`, behind the place's rules in their pack).
//!
//! ```text
//! 'HSE1'  u32 houses
//! house   u64 the survey's outline it stands in for (`key`)
//!         i32 corner x, corner z (cm)   i32 turn (millionths of a radian)   i32 foot (cells)
//!         u16 width, depth (cm)   u8 style   u8 floors over the street storey   u8 sides on a street   u8 trade
//!         u8 colours (255: by the seed)   u8 × 3 0   u32 seed   i16 × 4 × 9 the ground along each side, cm over the foot
//! ```
//! Sides are front, left, right, back; their heights run with `a` (front and back) or `o` (left and right).

/// Heights told along each side.
pub const KNOTS: usize = 9;
/// What is at the pavement: a grocer, or no shop but the garages of the flats over them.
pub const GROCERY: u8 = 0;
pub const GARAGES: u8 = 1;
pub const HOUSE_BYTES: usize = 40 + 2 * 4 * KNOTS;

pub const FRONT: usize = 0;
pub const LEFT: usize = 1;
pub const RIGHT: usize = 2;
pub const BACK: usize = 3;

/// An outline's bounds in one number: 21 bits for each corner's west and north, 11 for its width and depth, in cells.
/// Two buildings share one only where they share all four, or where both are over 204 m long.
pub fn key(low: [i32; 2], high: [i32; 2]) -> u64 {
    let corner = |v: i32| ((v + (1 << 20)).clamp(0, (1 << 21) - 1)) as u64;
    let size = |i: usize| (high[i] - low[i]).clamp(0, 2047) as u64;
    corner(low[0]) << 43 | corner(low[1]) << 22 | size(0) << 11 | size(1)
}

/// One side of a lot: `long` from `from` along `way`, the lot on its `inward` side.
#[derive(Clone, Copy, Debug)]
pub struct LotLine {
    pub from: [f32; 2],
    pub way: [f32; 2],
    pub inward: [f32; 2],
    pub long: f32,
    /// Whether it lies on a street, or against a neighbour.
    pub street: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Site {
    /// The survey's outline that this house stands in for.
    pub key: u64,
    /// The lot's front corner, cm of the world, and which way its front runs.
    pub corner: [i32; 2],
    pub turn: i32,
    /// The height its own zero is at, in cells.
    pub foot: i32,
    /// The lot, quarter cells.
    pub width: i16,
    pub depth: i16,
    pub style: u8,
    pub floors: u8,
    /// Bit i: side i stands on a street.
    pub streets: u8,
    pub trade: u8,
    /// Which of its style's colours it is painted in; 255 leaves it to the seed.
    pub scheme: u8,
    pub seed: u32,
    ground: [[i16; KNOTS]; 4],
}

impl Site {
    /// A corner lot of 18 by 21 metres on level ground.
    #[cfg(test)]
    pub(crate) fn level(corner: [i32; 2], turn: i32, foot: i32) -> Self {
        Self { key: 1, corner, turn, foot, width: 720, depth: 840, style: 0, floors: 3, streets: 0b11, trade: 0, scheme: 255, seed: 1909, ground: [[0; KNOTS]; 4] }
    }

    /// The same lot seen in a mirror, `a` from its other corner.
    pub fn mirrored(&self) -> Self {
        let mut ground = [self.ground[FRONT], self.ground[RIGHT], self.ground[LEFT], self.ground[BACK]];
        ground[FRONT].reverse();
        ground[BACK].reverse();
        let streets = self.streets & 0b1001 | (self.streets & 0b10) << 1 | (self.streets & 0b100) >> 1;
        Self { streets, ground, ..self.clone() }
    }

    /// The four sides of its lot in cells of the world, numbered as `FRONT` and the others are.
    pub fn lot_lines(&self) -> [LotLine; 4] {
        let (s, c) = (self.turn as f32 * 1e-6).sin_cos();
        let (along, back) = ([c, s], [-s, c]);
        let [wide, deep] = [self.width, self.depth].map(|v| f32::from(v) * 0.25);
        let at = |a: f32, o: f32| [0, 1].map(|i| self.corner[i] as f32 * 0.1 + along[i] * a + back[i] * o);
        let line = |side: usize, from: [f32; 2], way: [f32; 2], inward: [f32; 2], long: f32| LotLine { from, way, inward, long, street: self.on_street(side) };
        [
            line(FRONT, at(0.0, 0.0), along, back, wide),
            line(LEFT, at(0.0, 0.0), back, along, deep),
            line(RIGHT, at(wide, 0.0), back, along.map(|v| -v), deep),
            line(BACK, at(0.0, deep), along, back.map(|v| -v), wide),
        ]
    }

    pub fn on_street(&self, side: usize) -> bool {
        self.streets >> side & 1 != 0
    }

    /// The ground beside a side, `t` quarter cells along it, in quarter cells over the foot.
    pub fn ground(&self, side: usize, t: f32) -> f32 {
        let long = f32::from(if matches!(side, FRONT | BACK) { self.width } else { self.depth });
        let f = (t / long).clamp(0.0, 1.0) * (KNOTS - 1) as f32;
        let i = (f as usize).min(KNOTS - 2);
        let Some(&[a, b]) = self.ground.get(side).and_then(|g| g.get(i..i + 2)).and_then(|g| g.first_chunk::<2>()) else { return 0.0 };
        (f32::from(a) + f32::from(b - a) * (f - i as f32)) * 0.4
    }

    /// The highest and the lowest ground along part of a side.
    pub fn ground_between(&self, side: usize, from: f32, to: f32) -> [f32; 2] {
        (0..=8).map(|i| self.ground(side, from + (to - from) * i as f32 / 8.0)).fold([f32::INFINITY, f32::NEG_INFINITY], |[l, h], v| [l.min(v), h.max(v)])
    }

    /// A number of this house's own, 0 up to but not 1, for the choice named `what`.
    pub fn choice(&self, what: u32) -> f32 {
        (crate::hash::hash(self.seed as i32, what as i32, 0x5EED) >> 8) as f32 / (1u32 << 24) as f32
    }

    fn read(b: &[u8; HOUSE_BYTES]) -> Option<Self> {
        let i32_at = |at: usize| Some(i32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?));
        let i16_at = |at: usize| Some(i16::from_le_bytes(b.get(at..at + 2)?.try_into().ok()?));
        let u16_at = |at: usize| Some(u16::from_le_bytes(b.get(at..at + 2)?.try_into().ok()?));
        let mut ground = [[0; KNOTS]; 4];
        for (i, v) in ground.iter_mut().flatten().enumerate() {
            *v = i16_at(40 + i * 2)?;
        }
        // (cm to quarter cells: four in 10.)
        let quarter = |cm: u16| i16::try_from((u32::from(cm) * 2 + 2) / 5).ok();
        let [style, floors, streets, trade] = *b.get(28..32)?.first_chunk::<4>()?;
        let site = Self {
            key: u64::from_le_bytes(b.get(..8)?.try_into().ok()?),
            corner: [i32_at(8)?, i32_at(12)?],
            turn: i32_at(16)?,
            foot: i32_at(20)?,
            width: quarter(u16_at(24)?)?,
            depth: quarter(u16_at(26)?)?,
            style, floors, streets, trade,
            scheme: *b.get(32)?,
            seed: i32_at(36)? as u32,
            ground,
        };
        let sound = (160..=2400).contains(&site.width) && (240..=3200).contains(&site.depth) && (1..=8).contains(&site.floors)
            && site.streets & 1 != 0 && site.ground.iter().flatten().all(|v| (-1000..=3000).contains(v));
        sound.then_some(site)
    }
}

pub fn starts(bytes: &[u8]) -> bool {
    bytes.starts_with(b"HSE1")
}

/// Every house of a section at the start of `bytes`, returning the remaining trailing slice.
pub fn decode_prefix(bytes: &[u8]) -> Option<(Vec<Site>, &[u8])> {
    let n = u32::from_le_bytes(bytes.get(4..8)?.try_into().ok()?) as usize;
    if !starts(bytes) || n > 65_536 {
        return None;
    }
    let end = 8usize.checked_add(n.checked_mul(HOUSE_BYTES)?)?;
    let body = bytes.get(8..end)?;
    let rest = bytes.get(end..)?;
    let sites = body.as_chunks::<HOUSE_BYTES>().0.iter().map(Site::read).collect::<Option<Vec<_>>>()?;
    Some((sites, rest))
}

/// Every house of a section, or None where any of it is unsound.
pub fn decode(bytes: &[u8]) -> Option<Vec<Site>> {
    decode_prefix(bytes).and_then(|(sites, rest)| rest.is_empty().then_some(sites))
}
