//! Place-agnostic streamed world rules, palette tables, and building facade overrides (`WRL1`, #1505).
//!
//! Replaces hardcoded place-specific palette tables and building-coordinate overrides in `core.wasm`
//! with a compact binary `WRL1` pack streamed from each Place's `place.json` manifest.

use crate::kinds::{colour, grey};
use crate::tree::Kind;

/// Wire magic `'WRL1'` (`0x314C_5257`).
pub const MAGIC_WRL1: u32 = 0x314C_5257;
pub const WRL1_VERSION: u32 = 1;
/// Wire magic `'ARC1'` (`0x3143_5241`) for trailing per-building compositional traits (#2580).
pub const MAGIC_ARC1: u32 = 0x3143_5241;
/// Wire magic `'ANC1'` (`0x3143_4E41`) for trailing single-tenant anchor house keys (#3232).
pub const MAGIC_ANC1: u32 = 0x3143_4E41;
/// Wire magic `'PKL1'` (`0x314C_4B50`) for trailing surface parking lot polygons (#3232).
pub const MAGIC_PKL1: u32 = 0x314C_4B50;
/// Byte size of one `BuildingTrait` record in an `ARC1` trailer.
pub const BUILDING_TRAIT_BYTES: usize = 20;

const MAX_ROOF_PAIRS: usize = 64;
const MAX_WALL_OVERRIDES: usize = 4096;
const MAX_BUILDING_TRAITS: usize = 524_288;
const MAX_ANCHOR_HOUSES: usize = 65_536;
const MAX_PARKING_LOTS: usize = 65_536;
const MAX_PARKING_VERTS: usize = 64;
const MAX_PARKING_HOLES: usize = 32;
const MAX_PARKING_AISLES: usize = 16;
/// Maximum squared ground grade for paved surface parking lots (19% grade, `0.19^2 = 0.0361`).
/// Matches the hillside turf threshold (`#868`) so steep banks and motorway retaining walls (`#228`)
/// keep natural turf, rock, and retaining walls instead of becoming sloped asphalt.
pub const PARKING_MAX_SLOPE_SQ: f32 = 0.0361;
/// Maximum squared ground grade for painted parking stall stripes (16% grade, `0.16^2 = 0.0256`).
/// Keeps painted stall lines off steeper driveway aprons and hillside transitions.
pub const PARKING_STRIPE_MAX_SLOPE_SQ: f32 = 0.0256;

/// Bay window projection form for compositional building traits (`ARC1`, #2580).
#[repr(u8)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum BayForm {
    #[default]
    Inherit = 0,
    None = 1,
    Recessed = 2,
    Canted = 3,
    Round = 4,
    Square = 5,
    Turret = 6,
}

impl BayForm {
    #[inline]
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Inherit),
            1 => Some(Self::None),
            2 => Some(Self::Recessed),
            3 => Some(Self::Canted),
            4 => Some(Self::Round),
            5 => Some(Self::Square),
            6 => Some(Self::Turret),
            _ => None,
        }
    }

    #[inline]
    pub const fn is_projecting(self) -> bool {
        matches!(self, Self::Canted | Self::Round | Self::Square | Self::Turret)
    }
}

/// Ground-storey architectural configuration (`ARC1`, #2580).
#[repr(u8)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum GroundStyle {
    #[default]
    Inherit = 0,
    Plain = 1,
    Shop = 2,
    Garage = 3,
    LobbyPortal = 4,
    Arcade = 5,
    Stoop = 6,
    GarageStoop = 7,
}

impl GroundStyle {
    #[inline]
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Inherit),
            1 => Some(Self::Plain),
            2 => Some(Self::Shop),
            3 => Some(Self::Garage),
            4 => Some(Self::LobbyPortal),
            5 => Some(Self::Arcade),
            6 => Some(Self::Stoop),
            7 => Some(Self::GarageStoop),
            _ => None,
        }
    }
}

/// Roofline edge / cornice termination (`ARC1`, #2580).
#[repr(u8)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum RoofEdge {
    #[default]
    Inherit = 0,
    Flat = 1,
    Parapet = 2,
    Cornice = 3,
    Gable = 4,
    Mansard = 5,
}

impl RoofEdge {
    #[inline]
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Inherit),
            1 => Some(Self::Flat),
            2 => Some(Self::Parapet),
            3 => Some(Self::Cornice),
            4 => Some(Self::Gable),
            5 => Some(Self::Mansard),
            _ => None,
        }
    }
}

/// Upper-storey window proportion and mullion style (`ARC1`, #2580).
#[repr(u8)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum WindowStyle {
    #[default]
    Inherit = 0,
    Sash = 1,
    Grouped = 2,
    Arched = 3,
    Ribbon = 4,
    FullHeight = 5,
}

impl WindowStyle {
    #[inline]
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Inherit),
            1 => Some(Self::Sash),
            2 => Some(Self::Grouped),
            3 => Some(Self::Arched),
            4 => Some(Self::Ribbon),
            5 => Some(Self::FullHeight),
            _ => None,
        }
    }
}

/// Socket bitflags for [`BuildingTrait::sockets`] (`ARC1`, #2580).
pub mod trait_sockets {
    pub const AWNING: u8 = 1;
    pub const FIRE_ESCAPE: u8 = 2;
    pub const TWO_FIRE_ESCAPES: u8 = 4;
    pub const GARAGES: u8 = 8;
    pub const CENTRAL_PORTAL: u8 = 16;
    pub const DARK_BASE: u8 = 32;
    pub const SOCKETS_AUTHORITATIVE: u8 = 64;
    pub const VALID_MASK: u8 = 0x7F;
}

/// Per-building compositional facade override streamed in an `ARC1` trailer (`20` bytes wire layout,
/// sorted strictly ascending by `key = houses::record::key(low, high)`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct BuildingTrait {
    /// Building footprint key (`houses::record::key(low, high)`).
    pub key: u64,
    /// Palette `Kind` for wall masonry; `0` keeps packed wall. Non-zero clears `guessed_wall`.
    pub wall: u16,
    /// Palette `Kind` for trim/pilasters; `0` keeps packed trim.
    pub trim: u16,
    /// Truthful storey count; `0` keeps packed `storey`.
    pub floors: u8,
    /// Low 4 bits: `BayForm` (`0..=6`); high 4 bits: `bay_count` (`0..=15`).
    pub bay_form_count: u8,
    /// Low 4 bits: `GroundStyle` (`0..=7`); high 4 bits: `RoofEdge` (`0..=5`).
    pub ground_roof: u8,
    /// Bitmask over [`trait_sockets`] (`0..=0x7F`).
    pub sockets: u8,
    /// Optional dark shop/plinth `Kind`; `0` inherits.
    pub base_kind: u16,
    /// Low 4 bits: `WindowStyle` (`0..=5`); upper bits reserved `0`.
    pub win_flags: u16,
}

impl BuildingTrait {
    #[inline]
    pub const fn pack_bay(bay_form: BayForm, bay_count: u8) -> u8 {
        (bay_form as u8 & 0x0F) | ((bay_count & 0x0F) << 4)
    }

    #[inline]
    pub const fn pack_ground_roof(ground: GroundStyle, roof_edge: RoofEdge) -> u8 {
        (ground as u8 & 0x0F) | ((roof_edge as u8 & 0x0F) << 4)
    }

    #[inline]
    pub const fn pack_win_flags(window_style: WindowStyle) -> u16 {
        window_style as u16 & 0x000F
    }

    #[inline]
    pub const fn bay_form(self) -> Option<BayForm> {
        BayForm::from_u8(self.bay_form_count & 0x0F)
    }

    #[inline]
    pub const fn bay_count(self) -> u8 {
        self.bay_form_count >> 4
    }

    #[inline]
    pub const fn ground(self) -> Option<GroundStyle> {
        GroundStyle::from_u8(self.ground_roof & 0x0F)
    }

    #[inline]
    pub const fn roof_edge(self) -> Option<RoofEdge> {
        RoofEdge::from_u8(self.ground_roof >> 4)
    }

    #[inline]
    pub const fn window_style(self) -> Option<WindowStyle> {
        if self.win_flags & !0x000F != 0 {
            return None;
        }
        WindowStyle::from_u8((self.win_flags & 0x000F) as u8)
    }

    #[inline]
    pub const fn is_valid(self) -> bool {
        self.bay_form().is_some()
            && self.ground().is_some()
            && self.roof_edge().is_some()
            && self.window_style().is_some()
            && (self.sockets & !trait_sockets::VALID_MASK == 0)
    }
}

/// Encodes sorted `BuildingTrait` records into a little-endian `ARC1` binary section.
pub fn encode_arc1(traits: &[BuildingTrait]) -> Vec<u8> {
    let n = traits.len().min(MAX_BUILDING_TRAITS);
    let mut out = Vec::with_capacity(8 + n * BUILDING_TRAIT_BYTES);
    out.extend_from_slice(&MAGIC_ARC1.to_le_bytes());
    out.extend_from_slice(&(n as u32).to_le_bytes());
    for t in &traits[..n] {
        out.extend_from_slice(&t.key.to_le_bytes());
        out.extend_from_slice(&t.wall.to_le_bytes());
        out.extend_from_slice(&t.trim.to_le_bytes());
        out.push(t.floors);
        out.push(t.bay_form_count);
        out.push(t.ground_roof);
        out.push(t.sockets);
        out.extend_from_slice(&t.base_kind.to_le_bytes());
        out.extend_from_slice(&t.win_flags.to_le_bytes());
    }
    out
}

/// Decodes one `ARC1` section at the start of `bytes` and returns the remaining slice.
/// Rejects truncated buffers, invalid enum/reserved bits, and unsorted or duplicate keys.
pub fn decode_arc1_prefix(bytes: &[u8]) -> Option<(Vec<BuildingTrait>, &[u8])> {
    if bytes.len() < 8 {
        return None;
    }
    let magic = u32::from_le_bytes(bytes.get(0..4)?.try_into().ok()?);
    if magic != MAGIC_ARC1 {
        return None;
    }
    let n = u32::from_le_bytes(bytes.get(4..8)?.try_into().ok()?) as usize;
    if n > MAX_BUILDING_TRAITS {
        return None;
    }
    let end = 8usize.checked_add(n.checked_mul(BUILDING_TRAIT_BYTES)?)?;
    let body = bytes.get(8..end)?;
    let rest = bytes.get(end..)?;
    let mut out = Vec::with_capacity(n);
    for c in body.as_chunks::<BUILDING_TRAIT_BYTES>().0 {
        let t = BuildingTrait {
            key: u64::from_le_bytes([c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7]]),
            wall: u16::from_le_bytes([c[8], c[9]]),
            trim: u16::from_le_bytes([c[10], c[11]]),
            floors: c[12],
            bay_form_count: c[13],
            ground_roof: c[14],
            sockets: c[15],
            base_kind: u16::from_le_bytes([c[16], c[17]]),
            win_flags: u16::from_le_bytes([c[18], c[19]]),
        };
        if !t.is_valid() || out.last().is_some_and(|p: &BuildingTrait| p.key >= t.key) {
            return None;
        }
        out.push(t);
    }
    Some((out, rest))
}

/// Encodes strictly ascending single-tenant anchor house keys into a little-endian `ANC1` section (#3232).
pub fn encode_anc1(keys: &[u64]) -> Vec<u8> {
    let n = keys.len().min(MAX_ANCHOR_HOUSES);
    let mut out = Vec::with_capacity(8 + n * 8);
    out.extend_from_slice(&MAGIC_ANC1.to_le_bytes());
    out.extend_from_slice(&(n as u32).to_le_bytes());
    for &k in &keys[..n] {
        out.extend_from_slice(&k.to_le_bytes());
    }
    out
}

/// Decodes one `ANC1` section at the start of `bytes` and returns the remaining slice.
/// Rejects truncated buffers, excessive counts, and unsorted or duplicate keys.
pub fn decode_anc1_prefix(bytes: &[u8]) -> Option<(Vec<u64>, &[u8])> {
    if bytes.len() < 8 {
        return None;
    }
    let magic = u32::from_le_bytes(bytes.get(0..4)?.try_into().ok()?);
    if magic != MAGIC_ANC1 {
        return None;
    }
    let n = u32::from_le_bytes(bytes.get(4..8)?.try_into().ok()?) as usize;
    if n > MAX_ANCHOR_HOUSES {
        return None;
    }
    let end = 8usize.checked_add(n.checked_mul(8)?)?;
    let body = bytes.get(8..end)?;
    let rest = bytes.get(end..)?;
    let mut out = Vec::with_capacity(n);
    for c in body.as_chunks::<8>().0 {
        let k = u64::from_le_bytes(*c);
        if out.last().is_some_and(|&prev| prev >= k) {
            return None;
        }
        out.push(k);
    }
    Some((out, rest))
}

/// Point-in-polygon ray test for a closed integer ring in 10 cm world cells.
#[inline]
fn point_in_ring(ring: &[[i32; 2]], x: i32, z: i32) -> bool {
    if ring.len() < 3 {
        return false;
    }
    let px = x as f64 + 0.5;
    let pz = z as f64 + 0.5;
    let mut inside = false;
    let mut prev = ring[ring.len() - 1];
    for &cur in ring {
        let (ax, az) = (prev[0] as f64, prev[1] as f64);
        let (bx, bz) = (cur[0] as f64, cur[1] as f64);
        if (az > pz) != (bz > pz) && px < ax + (pz - az) * (bx - ax) / (bz - az) {
            inside = !inside;
        }
        prev = cur;
    }
    inside
}

/// Minimum squared distance from `(px, pz)` to any edge of a closed ring.
#[inline]
fn ring_edge_dist_sq(ring: &[[i32; 2]], px: f32, pz: f32) -> f32 {
    if ring.len() < 2 {
        return f32::INFINITY;
    }
    let mut best = f32::INFINITY;
    let mut prev = ring[ring.len() - 1];
    for &cur in ring {
        let (ax, az) = (prev[0] as f32, prev[1] as f32);
        let (dx, dz) = (cur[0] as f32 - ax, cur[1] as f32 - az);
        let len2 = dx * dx + dz * dz;
        let t = if len2 > 1e-4 { ((px - ax) * dx + (pz - az) * dz) / len2 } else { 0.0 }.clamp(0.0, 1.0);
        let ex = px - (ax + dx * t);
        let ez = pz - (az + dz * t);
        best = best.min(ex * ex + ez * ez);
        prev = cur;
    }
    best
}

/// A surveyed surface parking lot polygon in 10 cm world cells (`PKL1`, #3232), preserving
/// interior rings (`holes` = planted islands / courtyards) and clipped parking aisle centerlines
/// (`aisles`, used for aligned 10 cm painted stall divider lines).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParkingLot {
    pub low: [i32; 2],
    pub high: [i32; 2],
    pub verts: Vec<[i32; 2]>,
    pub holes: Vec<Vec<[i32; 2]>>,
    pub aisles: Vec<([i32; 2], [i32; 2])>,
}

impl ParkingLot {
    /// True when world-cell point `(x, z)` lies inside this parking lot's paved exterior ring
    /// and outside every preserved interior island hole.
    #[inline]
    pub fn contains(&self, x: i32, z: i32) -> bool {
        if x < self.low[0] || x > self.high[0] || z < self.low[1] || z > self.high[1] || self.verts.len() < 3 {
            return false;
        }
        point_in_ring(&self.verts, x, z) && !self.holes.iter().any(|h| point_in_ring(h, x, z))
    }

    /// Minimum squared distance (in cells^2) from `(x, z)` to any exterior or interior island edge.
    #[inline]
    pub fn edge_dist_sq(&self, x: i32, z: i32) -> f32 {
        let (px, pz) = (x as f32 + 0.5, z as f32 + 0.5);
        let mut best = ring_edge_dist_sq(&self.verts, px, pz);
        for h in &self.holes {
            best = best.min(ring_edge_dist_sq(h, px, pz));
        }
        best
    }

    /// True when 10 cm / 20 cm paved parking lot cell `(x, z)` lies on a painted white parking
    /// stall divider or back bumper line aligned to the lot's real OSM `parking_aisle` geometry.
    /// Keeps all drive aisles, aisle intersections, and slopes steeper than 16% unobstructed.
    #[inline]
    pub fn is_stall_stripe(&self, x: i32, z: i32, size: i32, slope_sq: f32) -> bool {
        if size > 2 || slope_sq > PARKING_STRIPE_MAX_SLOPE_SQ || self.aisles.is_empty() {
            return false;
        }
        let (px, pz) = (x as f32 + 0.5, z as f32 + 0.5);
        let mut min_aisle_d2 = f32::INFINITY;
        let mut best_stall: Option<(f32, f32)> = None;
        for &(a, b) in &self.aisles {
            let (ax, az) = (a[0] as f32, a[1] as f32);
            let (dx, dz) = (b[0] as f32 - ax, b[1] as f32 - az);
            let len2 = dx * dx + dz * dz;
            if len2 < 100.0 {
                continue;
            }
            let seg_len = len2.sqrt();
            let (ux, uz) = (dx / seg_len, dz / seg_len);
            let rx = px - ax;
            let rz = pz - az;
            let t = rx * ux + rz * uz;
            let tc = t.clamp(0.0, seg_len);
            let cx = px - (ax + ux * tc);
            let cz = pz - (az + uz * tc);
            let d2 = cx * cx + cz * cz;
            if d2 < min_aisle_d2 {
                min_aisle_d2 = d2;
            }
            if t >= 6.0 && t <= seg_len - 6.0 {
                let perp = (rx * uz - rz * ux).abs();
                if (29.0..=80.0).contains(&perp) && best_stall.is_none_or(|(bp, _)| perp < bp) {
                    best_stall = Some((perp, t));
                }
            }
        }
        // Keep drive lanes and cross-aisle intersections completely clear of stall paint.
        if min_aisle_d2 < 29.0 * 29.0 {
            return false;
        }
        let Some((perp, t)) = best_stall else {
            return false;
        };
        if self.edge_dist_sq(x, z) < 8.0 * 8.0 {
            return false;
        }
        let lw = if size <= 1 { 1.35 } else { 2.1 };
        // Standard 2.7 m (27 cell) stall divider lines running from 3.1 m to 7.75 m off aisle centerline.
        let phase = (t - 6.0).rem_euclid(27.0);
        if (phase < lw || 27.0 - phase < lw * 0.25) && (31.0..=77.5).contains(&perp) {
            return true;
        }
        // Back stall bumper/header stripe between opposing rows.
        perp >= 76.5 && perp <= 76.5 + lw
    }
}

/// Encodes surface parking lot polygons (with interior holes and aisle segments) into `PKL1` (#3232).
pub fn encode_pkl1(lots: &[ParkingLot]) -> Vec<u8> {
    let n = lots.len().min(MAX_PARKING_LOTS);
    let mut out = Vec::with_capacity(8 + n * 48);
    out.extend_from_slice(&MAGIC_PKL1.to_le_bytes());
    out.extend_from_slice(&(n as u32).to_le_bytes());
    let delta = |v: i32, lo: i32| (v - lo).clamp(i32::from(i16::MIN), i32::from(i16::MAX)) as i16;
    for lot in &lots[..n] {
        let nv = lot.verts.len().min(MAX_PARKING_VERTS) as u16;
        let nh = lot.holes.len().min(MAX_PARKING_HOLES) as u8;
        let na = lot.aisles.len().min(MAX_PARKING_AISLES) as u8;
        out.extend_from_slice(&lot.low[0].to_le_bytes());
        out.extend_from_slice(&lot.low[1].to_le_bytes());
        out.extend_from_slice(&lot.high[0].to_le_bytes());
        out.extend_from_slice(&lot.high[1].to_le_bytes());
        out.extend_from_slice(&nv.to_le_bytes());
        out.push(nh);
        out.push(na);
        for v in &lot.verts[..usize::from(nv)] {
            out.extend_from_slice(&delta(v[0], lot.low[0]).to_le_bytes());
            out.extend_from_slice(&delta(v[1], lot.low[1]).to_le_bytes());
        }
        for hole in &lot.holes[..usize::from(nh)] {
            let hn = hole.len().min(MAX_PARKING_VERTS) as u16;
            out.extend_from_slice(&hn.to_le_bytes());
            for v in &hole[..usize::from(hn)] {
                out.extend_from_slice(&delta(v[0], lot.low[0]).to_le_bytes());
                out.extend_from_slice(&delta(v[1], lot.low[1]).to_le_bytes());
            }
        }
        for &(a, b) in &lot.aisles[..usize::from(na)] {
            out.extend_from_slice(&delta(a[0], lot.low[0]).to_le_bytes());
            out.extend_from_slice(&delta(a[1], lot.low[1]).to_le_bytes());
            out.extend_from_slice(&delta(b[0], lot.low[0]).to_le_bytes());
            out.extend_from_slice(&delta(b[1], lot.low[1]).to_le_bytes());
        }
    }
    out
}

/// Decodes one `PKL1` section at the start of `bytes` and returns the remaining slice.
/// Rejects truncated buffers, invalid bounds, and out-of-range counts.
pub fn decode_pkl1_prefix(bytes: &[u8]) -> Option<(Vec<ParkingLot>, &[u8])> {
    if bytes.len() < 8 {
        return None;
    }
    let magic = u32::from_le_bytes(bytes.get(0..4)?.try_into().ok()?);
    if magic != MAGIC_PKL1 {
        return None;
    }
    let n = u32::from_le_bytes(bytes.get(4..8)?.try_into().ok()?) as usize;
    if n > MAX_PARKING_LOTS {
        return None;
    }
    let mut off = 8usize;
    let mut out = Vec::with_capacity(n.min(4096));
    let decode_ring = |raw: &[u8], lo_x: i32, lo_z: i32, nv: usize| -> Option<Vec<[i32; 2]>> {
        let mut ring = Vec::with_capacity(nv);
        for c in raw.as_chunks::<4>().0 {
            let dx = i32::from(i16::from_le_bytes([c[0], c[1]]));
            let dz = i32::from(i16::from_le_bytes([c[2], c[3]]));
            ring.push([lo_x.checked_add(dx)?, lo_z.checked_add(dz)?]);
        }
        Some(ring)
    };
    for _ in 0..n {
        let head = bytes.get(off..off.checked_add(20)?)?;
        off += 20;
        let lo_x = i32::from_le_bytes([head[0], head[1], head[2], head[3]]);
        let lo_z = i32::from_le_bytes([head[4], head[5], head[6], head[7]]);
        let hi_x = i32::from_le_bytes([head[8], head[9], head[10], head[11]]);
        let hi_z = i32::from_le_bytes([head[12], head[13], head[14], head[15]]);
        let nv = usize::from(u16::from_le_bytes([head[16], head[17]]));
        let nh = usize::from(head[18]);
        let na = usize::from(head[19]);
        if hi_x < lo_x
            || hi_z < lo_z
            || !(3..=MAX_PARKING_VERTS).contains(&nv)
            || nh > MAX_PARKING_HOLES
            || na > MAX_PARKING_AISLES
        {
            return None;
        }
        let vbytes = nv.checked_mul(4)?;
        let raw_v = bytes.get(off..off.checked_add(vbytes)?)?;
        off += vbytes;
        let verts = decode_ring(raw_v, lo_x, lo_z, nv)?;

        let mut holes = Vec::with_capacity(nh);
        for _ in 0..nh {
            let hb = bytes.get(off..off.checked_add(2)?)?;
            off += 2;
            let hn = usize::from(u16::from_le_bytes([hb[0], hb[1]]));
            if !(3..=MAX_PARKING_VERTS).contains(&hn) {
                return None;
            }
            let hbytes = hn.checked_mul(4)?;
            let raw_h = bytes.get(off..off.checked_add(hbytes)?)?;
            off += hbytes;
            holes.push(decode_ring(raw_h, lo_x, lo_z, hn)?);
        }

        let abytes = na.checked_mul(8)?;
        let raw_a = bytes.get(off..off.checked_add(abytes)?)?;
        off += abytes;
        let mut aisles = Vec::with_capacity(na);
        for c in raw_a.as_chunks::<8>().0 {
            let ax = lo_x.checked_add(i32::from(i16::from_le_bytes([c[0], c[1]])))?;
            let az = lo_z.checked_add(i32::from(i16::from_le_bytes([c[2], c[3]])))?;
            let bx = lo_x.checked_add(i32::from(i16::from_le_bytes([c[4], c[5]])))?;
            let bz = lo_z.checked_add(i32::from(i16::from_le_bytes([c[6], c[7]])))?;
            aisles.push(([ax, az], [bx, bz]));
        }

        out.push(ParkingLot { low: [lo_x, lo_z], high: [hi_x, hi_z], verts, holes, aisles });
    }
    Some((out, bytes.get(off..)?))
}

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
    /// Per-building compositional facade overrides loaded from an optional `ARC1` trailer,
    /// sorted strictly ascending by `key = houses::record::key(low, high)` (#2580).
    pub building_traits: Vec<BuildingTrait>,
    /// Strictly ascending `houses::record::key` values of single-tenant anchor supermarkets (`ANC1`, #3232).
    pub anchor_houses: Vec<u64>,
    /// Surveyed surface parking lot polygons (`PKL1`, #3232).
    pub parking_lots: Vec<ParkingLot>,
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
            building_traits: Vec::new(),
            anchor_houses: Vec::new(),
            parking_lots: Vec::new(),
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

    /// Looks up a building's compositional traits (`ARC1`) by its `houses::record::key`.
    #[inline]
    pub fn building_trait_by_key(&self, key: u64) -> Option<&BuildingTrait> {
        self.building_traits.binary_search_by_key(&key, |t| t.key).ok().map(|i| &self.building_traits[i])
    }

    /// Shifts all loaded wall override coordinates by `-origin` when converting to a Place-local `(0,0,0)` frame.
    pub fn apply_origin(&mut self, origin_x: i32, origin_y: i32, origin_z: i32) {
        if origin_x == 0 && origin_y == 0 && origin_z == 0 {
            return;
        }
        for bounds in &mut self.cleared_lots {
            for pair in bounds.as_chunks_mut::<2>().0 {
                pair[0] = pair[0].saturating_sub(origin_x);
                pair[1] = pair[1].saturating_sub(origin_z);
            }
        }
        for n in &mut self.no_shops {
            n.low = [n.low[0].saturating_sub(origin_x), n.low[1].saturating_sub(origin_z)];
        }
        for lot in &mut self.parking_lots {
            lot.low = [lot.low[0].saturating_sub(origin_x), lot.low[1].saturating_sub(origin_z)];
            lot.high = [lot.high[0].saturating_sub(origin_x), lot.high[1].saturating_sub(origin_z)];
            for v in &mut lot.verts {
                v[0] = v[0].saturating_sub(origin_x);
                v[1] = v[1].saturating_sub(origin_z);
            }
            for hole in &mut lot.holes {
                for v in hole {
                    v[0] = v[0].saturating_sub(origin_x);
                    v[1] = v[1].saturating_sub(origin_z);
                }
            }
            for (a, b) in &mut lot.aisles {
                a[0] = a[0].saturating_sub(origin_x);
                a[1] = a[1].saturating_sub(origin_z);
                b[0] = b[0].saturating_sub(origin_x);
                b[1] = b[1].saturating_sub(origin_z);
            }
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
            building_traits: Vec::new(),
            anchor_houses: Vec::new(),
            parking_lots: Vec::new(),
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

    #[test]
    fn arc1_roundtrip_lookup_and_validation() {
        let empty = encode_arc1(&[]);
        assert_eq!(empty.len(), 8);
        let (decoded_empty, rest_empty) = decode_arc1_prefix(&empty).expect("empty ARC1 decodes");
        assert!(decoded_empty.is_empty());
        assert!(rest_empty.is_empty());

        let t1 = BuildingTrait {
            key: crate::houses::record::key([100, 200], [260, 300]),
            wall: crate::kinds::kind(crate::kinds::BRICK, crate::kinds::colour(1, 7)),
            trim: crate::kinds::kind(crate::kinds::PLASTER, crate::kinds::colour(3, 1)),
            floors: 3,
            bay_form_count: (BayForm::Recessed as u8) | (4 << 4),
            ground_roof: (GroundStyle::Shop as u8) | ((RoofEdge::Parapet as u8) << 4),
            sockets: trait_sockets::SOCKETS_AUTHORITATIVE | trait_sockets::FIRE_ESCAPE,
            base_kind: crate::kinds::kind(crate::kinds::PLASTER, crate::kinds::colour(2, 9)),
            win_flags: WindowStyle::Grouped as u16,
        };
        let t2 = BuildingTrait {
            key: crate::houses::record::key([500, 200], [680, 320]),
            wall: crate::kinds::kind(crate::kinds::PLASTER, crate::kinds::colour(14, 7)),
            trim: crate::kinds::kind(crate::kinds::PLASTER, grey(2)),
            floors: 6,
            bay_form_count: (BayForm::Canted as u8) | (3 << 4),
            ground_roof: (GroundStyle::LobbyPortal as u8) | ((RoofEdge::Cornice as u8) << 4),
            sockets: trait_sockets::CENTRAL_PORTAL | trait_sockets::GARAGES | trait_sockets::TWO_FIRE_ESCAPES | trait_sockets::DARK_BASE,
            base_kind: crate::kinds::kind(crate::kinds::PLASTER, grey(12)),
            win_flags: WindowStyle::Arched as u16,
        };
        let mut records = vec![t1, t2];
        records.sort_by_key(|r| r.key);
        let mut wire = encode_arc1(&records);
        assert_eq!(wire.len(), 8 + 2 * BUILDING_TRAIT_BYTES);
        wire.extend_from_slice(b"TAIL");

        let (decoded, rest) = decode_arc1_prefix(&wire).expect("ARC1 prefix decodes");
        assert_eq!(decoded, records);
        assert_eq!(rest, b"TAIL");

        let rules = PlaceRules { building_traits: decoded, ..PlaceRules::default() };
        assert_eq!(rules.building_trait_by_key(t1.key), Some(&t1));
        assert_eq!(rules.building_trait_by_key(t2.key), Some(&t2));
        assert_eq!(rules.building_trait_by_key(t1.key ^ 1), None);

        // Corrupt headers & trailers rejected cleanly without panicking.
        assert!(decode_arc1_prefix(&[]).is_none());
        assert!(decode_arc1_prefix(&wire[..7]).is_none());
        assert!(decode_arc1_prefix(&wire[..8 + BUILDING_TRAIT_BYTES]).is_none());
        let mut bad_magic = wire.clone();
        bad_magic[0] ^= 1;
        assert!(decode_arc1_prefix(&bad_magic).is_none());

        // Unsorted and duplicate keys rejected.
        let unsorted = encode_arc1(&[records[1], records[0]]);
        assert!(decode_arc1_prefix(&unsorted).is_none(), "unsorted keys rejected");
        let duplicate = encode_arc1(&[records[0], records[0]]);
        assert!(decode_arc1_prefix(&duplicate).is_none(), "duplicate keys rejected");

        // Out-of-range enum nibbles and reserved bits rejected.
        let bad_cases = [
            BuildingTrait { bay_form_count: 7, ..t1 },
            BuildingTrait { ground_roof: 8, ..t1 },
            BuildingTrait { ground_roof: 6 << 4, ..t1 },
            BuildingTrait { sockets: 0x80, ..t1 },
            BuildingTrait { win_flags: 6, ..t1 },
            BuildingTrait { win_flags: 0x0010, ..t1 },
        ];
        for bad in bad_cases {
            let encoded = encode_arc1(&[bad]);
            assert!(decode_arc1_prefix(&encoded).is_none(), "invalid trait must fail decode: {bad:?}");
        }

        // Seeded property round-trip across 64 deterministic records.
        let mut rng = 0x51a7_2580_9e37_79b9u64;
        let mut next = || {
            rng ^= rng << 13;
            rng ^= rng >> 7;
            rng ^= rng << 17;
            rng
        };
        let mut prop = Vec::with_capacity(64);
        for i in 0..64u64 {
            let v = next();
            prop.push(BuildingTrait {
                key: (i + 1) * 1009 + (v & 511),
                wall: (v & 0xffff) as u16,
                trim: ((v >> 16) & 0xffff) as u16,
                floors: ((v >> 32) & 0xff) as u8,
                bay_form_count: ((v >> 40) as u8 % 7) | (((v >> 44) as u8 & 0x0f) << 4),
                ground_roof: ((v >> 48) as u8 % 8) | (((v >> 52) as u8 % 6) << 4),
                sockets: ((v >> 56) as u8) & trait_sockets::VALID_MASK,
                base_kind: (next() & 0xffff) as u16,
                win_flags: (next() % 6) as u16,
            });
        }
        prop.sort_by_key(|r| r.key);
        let prop_wire = encode_arc1(&prop);
        let (prop_dec, prop_rest) = decode_arc1_prefix(&prop_wire).expect("property ARC1 decodes");
        assert_eq!(prop_dec, prop);
        assert!(prop_rest.is_empty());
    }

    #[test]
    fn anc1_and_pkl1_roundtrip_validation_and_origin_shift() {
        let keys = vec![0x100u64, 0xbd2b_feba_954d_b931, 0xffff_0000_0000_0001];
        let mut anc_wire = encode_anc1(&keys);
        anc_wire.extend_from_slice(b"TAIL");
        let (dec_keys, rest) = decode_anc1_prefix(&anc_wire).expect("ANC1 decodes");
        assert_eq!(dec_keys, keys);
        assert_eq!(rest, b"TAIL");
        assert!(decode_anc1_prefix(&encode_anc1(&[keys[1], keys[0]])).is_none(), "unsorted ANC1 rejected");
        assert!(decode_anc1_prefix(&encode_anc1(&[keys[0], keys[0]])).is_none(), "duplicate ANC1 rejected");
        assert!(decode_anc1_prefix(&anc_wire[..10]).is_none(), "truncated ANC1 rejected");

        let lot = ParkingLot {
            low: [1000, 2000],
            high: [1400, 2300],
            verts: vec![[1000, 2000], [1400, 2000], [1400, 2300], [1000, 2300]],
            holes: vec![vec![[1180, 2100], [1240, 2100], [1240, 2200], [1180, 2200]]],
            aisles: vec![([1080, 2020], [1080, 2280])],
        };
        assert!(lot.contains(1120, 2150));
        assert!(!lot.contains(1210, 2150), "interior planted island hole must be excluded");
        assert!(!lot.contains(990, 2150));
        assert!(!lot.contains(1200, 2350));
        assert!(!lot.is_stall_stripe(1080, 2150, 1, 0.0), "drive aisle centerline stays clean asphalt");
        assert!(
            (2030..2260).any(|z| lot.is_stall_stripe(1130, z, 1, 0.0)),
            "stall bay flanking aisle must paint periodic stall divider stripes on flat grade"
        );
        assert!(
            !(2030..2260).any(|z| lot.is_stall_stripe(1130, z, 1, 0.05)),
            "steep bank (>16% grade) must never receive painted parking stall stripes"
        );

        let mut pkl_wire = encode_pkl1(std::slice::from_ref(&lot));
        pkl_wire.extend_from_slice(b"REST");
        let (dec_lots, pkl_rest) = decode_pkl1_prefix(&pkl_wire).expect("PKL1 decodes");
        assert_eq!(dec_lots, vec![lot.clone()]);
        assert_eq!(pkl_rest, b"REST");
        assert!(decode_pkl1_prefix(&pkl_wire[..20]).is_none(), "truncated PKL1 rejected");

        let mut rules = PlaceRules { parking_lots: dec_lots, anchor_houses: dec_keys, ..PlaceRules::default() };
        rules.apply_origin(500, 0, 1000);
        assert!(rules.parking_lots[0].contains(620, 1150));
        assert!(!rules.parking_lots[0].contains(710, 1150), "origin shift preserves interior island hole");
        assert!(!rules.parking_lots[0].contains(1200, 2150));
        assert!(
            (1030..1260).any(|z| rules.parking_lots[0].is_stall_stripe(630, z, 1, 0.0)),
            "origin shift preserves aisle-aligned stall markings"
        );
    }
}
