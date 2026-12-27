//! Only the centre samples along two tile edges are shared. In particular,
//! where a street runs nearly parallel to the join, the downhill tile can
//! see the gutter while its neighbour can see nothing below the bank.
//! Carry short pieces of that *same* gutter in the shared curb survey. The
//! tile fit never depends on which other tiles are resident or cook first.
use super::{BED, Kerbs, Pack, STATE, walk_grade};

// An outgoing edge has at most 1024 stations (uniform pitch <= 2 m).
// Heights use eighth cells, matching the resolution of a cut curb.
const PITCH: f32 = 20.;
const COUNT: u32 = 1024;

#[derive(Default)]
pub(super) struct Seams {
    // (outgoing edge * COUNT + station, first height). The next run,
    // including the sentinel, gives the exclusive end of this one.
    runs: Vec<[u32; 2]>,
    heights: Vec<i16>,
}

impl Seams {
    pub(super) fn bytes(&self) -> usize {
        self.runs.capacity() * 8 + self.heights.capacity() * 2
    }

    pub(super) fn read(bytes: &[u8], pos: &mut usize, vertices: usize) -> Option<Self> {
        if !bytes[*pos..].starts_with(b"SG01") {
            return Some(Self::default());
        }
        let (head, tail) = bytes[*pos..].split_at_checked(12)?;
        let size = |i: usize| u32::from_le_bytes(head.as_chunks::<4>().0[i]) as usize;
        let (n, m) = (size(1), size(2));
        if m > 1_000_000 || n > m / 2 {
            return None;
        }
        let mut records = tail.get(..6 * n + 2 * m)?;
        let mut runs = Vec::with_capacity(n + 1);
        let mut heights = Vec::with_capacity(m);
        let mut end = 0;
        for _ in 0..n {
            let (desc, rest) = records.split_at_checked(6)?;
            let key = u32::from_le_bytes(desc[..4].try_into().ok()?);
            let len = u16::from_le_bytes(desc[4..].try_into().ok()?) as u32;
            if (key / COUNT) as usize >= vertices
                || key < end
                || len < 2
                || key % COUNT + len > COUNT
            {
                return None;
            }
            end = key + len;
            runs.push([key, heights.len() as u32]);
            let (ys, next) = rest.split_at_checked(2 * len as usize)?;
            heights.extend(ys.as_chunks::<2>().0.iter().map(|&y| i16::from_le_bytes(y)));
            records = next;
        }
        if !records.is_empty() {
            return None;
        }
        runs.push([u32::MAX, m as u32]);
        *pos += 12 + n * 6 + m * 2;
        Some(Self { runs, heights })
    }

    pub(super) fn gutter(&self, vertex: usize, s: f32, len: f32) -> Option<f32> {
        if self.heights.is_empty() {
            return None;
        }
        let n = (len / PITCH).ceil();
        if !(1.0..COUNT as f32).contains(&n) {
            return None;
        }
        let t = (s * n / len).clamp(0., n);
        let i = (t.floor() as u32).min(n as u32 - 1);
        let key = vertex as u32 * COUNT + i;
        let j = self.runs.partition_point(|q| q[0] <= key).checked_sub(1)?;
        let [start, first] = self.runs[j];
        let at = first + (key - start);
        if at + 1 >= self.runs[j + 1][1] {
            return None;
        }
        let a = f32::from(self.heights[at as usize]);
        let b = f32::from(self.heights[at as usize + 1]);
        Some((a + (b - a) * (t - i as f32)) * 0.125)
    }
}

// A station belongs to exactly one half-open tile. Sort once offline,
// dropping singletons which cannot support an interpolation interval.
fn encode(samples: &[u8], out: &mut Vec<u8>) -> Option<()> {
    let (rows, extra) = samples.as_chunks::<6>();
    if !extra.is_empty() || rows.len() > 1_000_000 {
        return None;
    }
    let mut levels: Vec<_> = rows
        .iter()
        .map(|&[a, b, c, d, e, f]| (u32::from_le_bytes([a, b, c, d]), [e, f]))
        .collect();
    levels.sort_unstable_by_key(|q| q.0);
    out.clear();
    out.extend(b"SG01");
    out.resize(12, 0);
    let (mut runs, mut count) = (0_u32, 0_u32);
    for run in levels.chunk_by(|a, b| a.0 / COUNT == b.0 / COUNT && a.0.abs_diff(b.0) <= 1) {
        if run.len() < 2 {
            continue;
        }
        let start = run[0].0;
        if run.last()?.0 - start + 1 != run.len() as u32 {
            return None;
        }
        out.extend(start.to_le_bytes());
        out.extend((run.len() as u16).to_le_bytes());
        for &(_, y) in run {
            out.extend(y);
        }
        runs += 1;
        count += run.len() as u32;
    }
    out[4..8].copy_from_slice(&runs.to_le_bytes());
    out[8..12].copy_from_slice(&count.to_le_bytes());
    Some(())
}

// The build worker streams just the BAY1 header and original DEM. No
// per-tile cook, JS height fitting or runtime neighbour reads are needed.
fn collect(k: &Kerbs, b: &[u8], out: &mut Vec<u8>) -> Option<()> {
    let (head, data) = b.split_at_checked(64)?;
    let word = |i: usize| i32::from_le_bytes(head.as_chunks::<4>().0[i]);
    let (gx0, gz0, side, gw) = (word(6), word(7), word(3), word(5));
    if !head.starts_with(b"BAY1")
        || word(4) != 10
        || !(3..=1024).contains(&gw)
        || side != (gw - 1) * 10
        || gx0.unsigned_abs().max(gz0.unsigned_abs()) > 10_000_000
    {
        return None;
    }
    out.clear();
    let ids = k.nearby_ids(gx0 - 5, gz0 - 5, gx0 + side + 5, gz0 + side + 5);
    if ids.is_empty() {
        return Some(());
    }
    let grid = data.get(..(gw * gw * 2) as usize)?;
    let p = Pack {
        gx0,
        gz0,
        gstep: 10,
        gw,
        ground: grid
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&h| i16::from_le_bytes(h))
            .collect(),
        ..Default::default()
    };
    let side = side as f32;
    for id in ids {
        let (pi, si) = ((id >> 15) as usize, (id & 0x7fff) as usize);
        let Some(e) = k.eval_of(pi, si) else { continue };
        let n = (e.len2.sqrt() / PITCH).ceil() as u32;
        if n == 0 || n >= COUNT {
            continue;
        }
        let key = (k.polys[pi].0 + si as u32) * COUNT;
        let ax = e.ax - 0.5 - gx0 as f32 - 4. * e.nx;
        let az = e.az - 0.5 - gz0 as f32 - 4. * e.nz;
        for i in 0..=n {
            let t = i as f32 / n as f32;
            let (x, z) = (ax + t * e.dx, az + t * e.dz);
            if !(0.0..side).contains(&x)
                || !(0.0..side).contains(&z)
                || x.min(z).min(side - x).min(side - z) > 110.
            {
                continue;
            }
            let y = walk_grade::gutter(&p, x, z, e.nz, -e.nx, side);
            if y <= BED as f32 || y.abs() >= 4095. {
                continue;
            }
            // Only a transect reaching the uphill edge can lose its
            // gutter in the other tile. Leave gentle transects to the
            // shared row if it also crosses the road at a useful angle.
            let reach = |d: f32, n: f32| {
                if n.abs() < 0.001 {
                    f32::INFINITY
                } else if n < 0. {
                    -d / n
                } else {
                    (side - d) / n
                }
            };
            let dx = reach(x, e.nx);
            let dz = reach(z, e.nz);
            let d = dx.min(dz);
            // A street running straight across the join can have the
            // same problem when even the first gutter sample is on a
            // steep cut. Include the stations bracketing that row.
            let steep = x.min(z).min(side - x).min(side - z) <= 30.
                && (walk_grade::raw(&p, x, z) - y).abs() > 0.65;
            if !steep {
                if d > 110. {
                    continue;
                }
                let edge = walk_grade::raw(&p, x + d * e.nx, z + d * e.nz);
                let across = if dx < dz { e.nz.abs() } else { e.nx.abs() };
                if (edge - y).abs() < 1.75 && across > 0.42 && dx.max(dz) - d > 32. {
                    continue;
                }
            }
            out.extend((key + i).to_le_bytes());
            out.extend(((y * 8.).round() as i16).to_le_bytes());
        }
    }
    Some(())
}

/// Offline only. Reads a terrain prefix in bay_room and writes 6-byte
/// curb samples to bay_cooked. The return value counts the bytes or -1.
#[unsafe(no_mangle)]
pub extern "C" fn bay_gutter_samples() -> i32 {
    STATE.with(|s| {
        let mut out = s.cooked.borrow_mut();
        match collect(&s.kerbs.borrow(), &s.room.borrow(), &mut out) {
            None => -1,
            Some(()) => out.len() as i32,
        }
    })
}

/// Offline only. Pack the concatenated per-tile samples into the optional
/// SG01 section, with no dependency on the manifest's tile order.
#[unsafe(no_mangle)]
pub extern "C" fn bay_pack_gutters() -> i32 {
    STATE.with(|s| {
        let mut out = s.cooked.borrow_mut();
        match encode(&s.room.borrow(), &mut out) {
            None => -1,
            Some(()) => out.len() as i32,
        }
    })
}
