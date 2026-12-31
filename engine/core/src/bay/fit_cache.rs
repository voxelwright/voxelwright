//! Optional FIT1 tail of a cooked tile. The base BAYC remains the tile as the
//! survey has it, with its original classes, outlines and block bounds. This
//! lets every consumer discard the fit when its kerbs or its rules differ.
//! One worker does the geometric queries: what the buildings of the place's
//! rules take off the survey (`lot_lines`), the sidewalks (`walk_widths`) and
//! the drives to their garages (`driveways`). The other cores replay it: the
//! survey's own rows and cells hold what a change of either has to undo.
use super::{
    CANOPY, Kerbs, PAVEMENT, Pack, STATE,
    driveways, house_lot_lines_for_pack,
    landings::Landing,
    walk_banks::{self, Bench},
    walk_returns::Return,
    walk_widths,
};
use crate::hash::FastMix;
use std::hash::{DefaultHasher, Hasher};

// The tile cache is already keyed by the exact Wasm build and source tile.
// Within a build, match the complete KERB payload including optional tables.
pub(super) fn survey(bytes: &[u8]) -> u64 {
    let mut hash = DefaultHasher::new();
    hash.write(bytes);
    hash.finish()
}

/// Names a place's rules by all their bytes. A generated city's are 28 MB, so they are taken in words of eight.
pub(super) fn rules(bytes: &[u8]) -> u64 {
    let (words, rest) = bytes.as_chunks::<8>();
    let mut hash = FastMix::default();
    for word in words {
        hash.write_u64(u64::from_le_bytes(*word));
    }
    hash.write(rest);
    hash.write_u64(bytes.len() as u64);
    hash.finish().max(1)
}

const EXTENT: std::ops::Range<usize> = 124..128; // last reserved word of BAYC v3
const HEAD: usize = 4 + 8 + 8 + 4 * 4;
const MAX_RECORDS: usize = 4096;
const MAX_GRADE: u16 = 64 * 32;

/// Landmarks are not in the key: a phone's cores hold different parts of them at different times. A tile that one comes
/// near is fitted by each core for itself.
fn fits_alike(p: &Pack) -> bool {
    const PAD: i32 = 200;
    let wide = (p.gw - 1) * p.gstep;
    let mut near = [p.gx0, p.gz0, p.gx0 + wide, p.gz0 + wide];
    for b in &p.buildings {
        near = [near[0].min(b.low[0]), near[1].min(b.low[1]), near[2].max(b.high[0]), near[3].max(b.high[1])];
    }
    STATE.with(|st| {
        st.landmarks.get()
            && !st.heroes.borrow().iter().any(|h| {
                h.low[0] <= near[2] + PAD && h.high[0] >= near[0] - PAD && h.low[1] <= near[3] + PAD && h.high[1] >= near[1] - PAD
            })
    })
}

/// Whether sidewalks and drives are laid on this tile. A fine one may have no building of the survey, and be coarse by
/// `is_coarse`: it has a house's drives all the same.
fn paved(p: &Pack) -> bool {
    p.gstep == 10 && p.tstep == 5
}

fn walks(p: &Pack, k: &Kerbs) -> bool {
    k.survey != 0
        && p.ground.len() <= u16::MAX as usize
        && !(k.verts.is_empty() && k.openings.is_empty())
}

/// Fits the tile whose cooked bytes are in `out`, and puts the fit behind them.
pub(super) fn append(p: &mut Pack, out: &mut Vec<u8>) {
    let from = out.len();
    if !fits_alike(p) || p.class.len() > 1 << 24 {
        return;
    }
    STATE.with(|st| {
        let k = st.kerbs.borrow();
        let paved = paved(p);
        if paved && !walks(p, &k) {
            return;
        }
        let lots = if p.is_coarse() { Vec::new() } else { house_lot_lines_for_pack(p) };
        p.apply_place_rules(&st.rules.borrow());
        p.fit_lots(&lots);
        if !paved && !p.lot_edits.changed_outline() && st.rules_key.get() == 0 {
            return;
        }
        out.extend(b"FIT1");
        out.extend(if paved { k.survey } else { 0 }.to_le_bytes());
        out.extend(st.rules_key.get().to_le_bytes());
        write_lots(p, !lots.is_empty(), out);
        if paved {
            walk_widths::fit(p, &k);
            driveways::place(p, &k);
            if !write_walk(p, out) {
                out.truncate(from);
                return;
            }
        }
        let size = (out.len() - from) as u32;
        out[EXTENT].copy_from_slice(&size.to_le_bytes());
    });
}

// Before the sidewalks are laid over the same cells.
fn write_lots(p: &mut Pack, among: bool, out: &mut Vec<u8>) {
    let edits = &mut p.lot_edits;
    // (`undo_lots` puts the first back last, so each once and in any order.)
    let once = |mut at: Vec<u32>| {
        at.sort_unstable();
        at.dedup();
        at
    };
    let eaves = once(edits.eaves.iter().map(|e| e.0 as u32).collect());
    let edges = once(edits.edges.iter().map(|e| e.0 as u32).collect());
    let cells = once(edits.cells.iter().map(|c| c.0).collect());
    for n in [eaves.len(), edges.len(), cells.len(), usize::from(among)] {
        out.extend((n as u32).to_le_bytes());
    }
    for i in eaves {
        out.extend(i.to_le_bytes());
    }
    for i in edges {
        let [x, z, _] = p.verts[i as usize];
        out.extend(i.to_le_bytes());
        out.extend(x.to_le_bytes());
        out.extend(z.to_le_bytes());
        out.extend(p.edge_len[i as usize].to_le_bytes());
    }
    for cell in cells {
        let i = cell as usize;
        out.extend((cell | u32::from(p.class[i]) << 24).to_le_bytes());
        out.extend(p.top[i].to_le_bytes());
        out.push(p.tint[i]);
        if let Some(wall) = p.walls.get(i) {
            out.extend(wall.to_le_bytes());
        }
    }
}

/// False where this tile's fit is more than `restore` takes.
fn write_walk(p: &mut Pack, out: &mut Vec<u8>) -> bool {
    if p.landings.cuts.len() > MAX_RECORDS
        || p.returns.runs.len() > MAX_RECORDS
        || p.returns.runs.iter().any(|r| r.len > 4000.)
        || p.walk_grade.iter().any(|d| d.unsigned_abs() > MAX_GRADE)
    {
        return false;
    }
    for n in [
        p.walk_edits.len(),
        p.walk_back.cells.len(),
        p.landings.cuts.len(),
        p.returns.runs.len(),
        p.walk_grade.len(),
        p.walk_back.dividers.samples.len(),
        p.landings.aprons.len(),
        p.lot_edits.uncovered.len(),
        p.lot_edits.reclaimed.len(),
    ] {
        out.extend((n as u32).to_le_bytes());
    }
    // (The walk takes in ground that a lot leaves bare, so only now is it known.)
    for word in &p.lot_edits.uncovered {
        out.extend(word.to_le_bytes());
    }
    for cell in &p.lot_edits.reclaimed {
        out.extend(cell.to_le_bytes());
    }
    // (The first note of a cell is of what the survey had there.)
    p.walk_edits.sort_by_key(|e| e.0);
    p.walk_edits.dedup_by_key(|e| e.0);
    for &(i, _) in &p.walk_edits {
        let word = i | (u32::from(p.class[i as usize]) << 24);
        out.extend(word.to_le_bytes());
    }
    for q in &p.walk_back.dividers.samples {
        out.extend(q.knot.to_le_bytes());
        out.extend(q.side.to_le_bytes());
        out.extend(q.upper.to_le_bytes());
    }
    for b in &p.walk_back.cells {
        out.extend((b.cell | ((b.back as u32) << 24)).to_le_bytes());
        out.extend(b.distance.to_le_bytes());
        out.extend([b.nx as u8, b.nz as u8]);
    }
    for c in &p.landings.cuts {
        for f in [c.x, c.z, c.u, c.v, c.drive] {
            out.extend(f.to_le_bytes());
        }
    }
    for r in &p.returns.runs {
        for f in [r.x, r.z, r.u, r.v, r.len, r.blend, r.shift] {
            out.extend(f.to_le_bytes());
        }
    }
    for &(cell, bits) in &p.landings.aprons {
        out.extend(cell.to_le_bytes());
        out.extend(bits.to_le_bytes());
    }
    for (&low, &high) in p.lows.iter().zip(&p.highs) {
        out.extend(low.to_le_bytes());
        out.extend(high.to_le_bytes());
    }
    let mut i = 0;
    while i < p.walk_grade.len() {
        if p.walk_grade[i] == 0 {
            i += 1;
            continue;
        }
        let start = i;
        while i < p.walk_grade.len() && p.walk_grade[i] != 0 {
            i += 1;
        }
        out.extend((start as u16).to_le_bytes());
        out.extend((i as u16).to_le_bytes());
        for &d in &p.walk_grade[start..i] {
            out.extend(d.to_le_bytes());
        }
    }
    true
}

pub(super) fn split(bytes: &[u8]) -> Option<(&[u8], &[u8])> {
    let size = u32::from_le_bytes(bytes.get(EXTENT)?.try_into().ok()?) as usize;
    let (tile, cache) = bytes.split_at_checked(bytes.len().checked_sub(size)?)?;
    if size != 0 && (size < HEAD || !cache.starts_with(b"FIT1")) {
        return None;
    }
    Some((tile, cache))
}

/// Whether the fit behind a tile is the one this core would make of it.
pub(super) fn matches(p: &Pack, cache: &[u8]) -> bool {
    let key = |at: usize| cache.get(at..at + 8).and_then(|b| b.try_into().ok()).map(u64::from_le_bytes);
    STATE.with(|st| {
        let kerbs = if paved(p) { st.kerbs.borrow().survey } else { 0 };
        key(4) == Some(kerbs) && (!paved(p) || kerbs != 0) && key(12) == Some(st.rules_key.get())
    }) && fits_alike(p)
}

fn take<const N: usize>(bytes: &mut &[u8]) -> Option<[u8; N]> {
    let (chunk, tail) = bytes.split_first_chunk()?;
    *bytes = tail;
    Some(*chunk)
}

fn frame(bytes: &mut &[u8]) -> Option<[f32; 4]> {
    let mut f = [0.; 4];
    for v in &mut f {
        *v = f32::from_le_bytes(take(bytes)?);
    }
    let [x, z, u, v] = f;
    (x.abs() < 11e6 && z.abs() < 11e6 && (u * u + v * v - 1.).abs() < 0.01).then_some(f)
}

/// Answers whether any whole building stands on it. None where a record is malformed: the tile is then half fitted, and
/// `read_placed` reads it again and fits it itself.
pub(super) fn restore(p: &mut Pack, cache: &[u8]) -> Option<bool> {
    let mut bytes = cache.get(20..)?;
    let among = restore_lots(p, &mut bytes)?;
    if !paved(p) {
        return bytes.is_empty().then_some(among);
    }
    restore_walk(p, bytes)?;
    Some(among)
}

fn counts<const N: usize>(bytes: &mut &[u8]) -> Option<[usize; N]> {
    let mut counts = [0; N];
    for n in &mut counts {
        *n = u32::from_le_bytes(take(bytes)?) as usize;
    }
    Some(counts)
}

fn restore_lots(p: &mut Pack, bytes: &mut &[u8]) -> Option<bool> {
    let [eaves, edges, cells, among] = counts(bytes)?;
    if eaves > p.buildings.len()
        || edges > p.verts.len()
        || cells > p.class.len()
        || among > 1
    {
        return None;
    }
    for _ in 0..eaves {
        let i = u32::from_le_bytes(take(bytes)?) as usize;
        p.lot_edits.hide(i, p.buildings.get_mut(i)?);
    }
    p.lot_edits.edges.reserve_exact(edges);
    for _ in 0..edges {
        let i = u32::from_le_bytes(take(bytes)?) as usize;
        let x = i32::from_le_bytes(take(bytes)?);
        let z = i32::from_le_bytes(take(bytes)?);
        let long = f32::from_le_bytes(take(bytes)?);
        let (v, length) = (p.verts.get_mut(i)?, p.edge_len.get_mut(i)?);
        if x.unsigned_abs().max(z.unsigned_abs()) > 11_000_000 || !(0.0..=100_000.).contains(&long) {
            return None;
        }
        p.lot_edits.edges.push((i, *v, *length));
        (*v, *length) = ([x, z, v[2]], long);
    }
    p.lot_edits.cells.reserve_exact(cells);
    for _ in 0..cells {
        let word = u32::from_le_bytes(take(bytes)?);
        let (cell, i) = (word & 0xffffff, (word & 0xffffff) as usize);
        if i >= p.class.len() || p.lot_edits.cells.last().is_some_and(|c| c.0 >= cell) {
            return None;
        }
        p.save_cell(i);
        p.class[i] = (word >> 24) as u8;
        p.top[i] = i16::from_le_bytes(take(bytes)?);
        let [tint] = take(bytes)?;
        p.tint[i] = tint;
        if let Some(wall) = p.walls.get_mut(i) {
            *wall = u16::from_le_bytes(take(bytes)?);
        }
    }
    Some(among != 0)
}

fn restore_walk(p: &mut Pack, mut bytes: &[u8]) -> Option<()> {
    let [edits, banks, cuts, runs, grade, dividers, aprons, uncovered, reclaimed] = counts(&mut bytes)?;
    if p.ground.len() > u16::MAX as usize
        || edits > p.class.len()
        || banks > p.class.len()
        || dividers > grade
        || cuts > MAX_RECORDS
        || runs > MAX_RECORDS
        || aprons > p.class.len()
        || (uncovered != 0 && uncovered != p.class.len().div_ceil(64))
        || reclaimed > uncovered * 64
        || (grade != 0 && grade != p.ground.len())
    {
        return None;
    }
    p.lot_edits.uncovered.reserve_exact(uncovered);
    for _ in 0..uncovered {
        p.lot_edits.uncovered.push(u64::from_le_bytes(take(&mut bytes)?));
    }
    p.lot_edits.reclaimed.reserve_exact(reclaimed);
    for _ in 0..reclaimed {
        let cell = u32::from_le_bytes(take(&mut bytes)?);
        if !p.lot_edits.uncovered(cell as usize) {
            return None;
        }
        p.lot_edits.reclaimed.push(cell);
    }
    for _ in 0..edits {
        let word = u32::from_le_bytes(take(&mut bytes)?);
        let cell = word & 0xffffff;
        let new = (word >> 24) as u8;
        if !matches!(new & !CANOPY, super::ROAD | PAVEMENT)
            || p.walk_edits.last().is_some_and(|e| e.0 >= cell)
        {
            return None;
        }
        let c = p.class.get_mut(cell as usize)?;
        p.walk_edits.push((cell, *c));
        *c = new;
    }
    for _ in 0..dividers {
        let knot = u16::from_le_bytes(take(&mut bytes)?);
        let side = i16::from_le_bytes(take(&mut bytes)?);
        let upper = i16::from_le_bytes(take(&mut bytes)?);
        let table = &mut p.walk_back.dividers;
        if usize::from(knot) >= grade
            || table.samples.last().is_some_and(|q| q.knot >= knot)
            || upper.unsigned_abs() > 2048
            || side.unsigned_abs() > 3000
        {
            return None;
        }
        table.push(super::walk_dividers::Pair { knot, side, upper });
    }
    for _ in 0..banks {
        let w = u32::from_le_bytes(take(&mut bytes)?);
        let cell = w & 0xffffff;
        let back = match w >> 24 {
            0 => walk_banks::Back::Soil,
            1 => walk_banks::Back::Cut,
            2 => walk_banks::Back::Planting,
            3 => walk_banks::Back::Verge,
            4 => walk_banks::Back::Retained,
            _ => return None,
        };
        if cell as usize >= p.class.len()
            || p.walk_back.cells.last().is_some_and(|e| e.cell >= cell)
        {
            return None;
        }
        let distance = i16::from_le_bytes(take(&mut bytes)?);
        let [nx, nz] = take(&mut bytes)?;
        p.walk_back.push(Bench {
            cell,
            back,
            distance,
            nx: nx as i8,
            nz: nz as i8,
        });
    }
    for _ in 0..cuts {
        let [x, z, u, v] = frame(&mut bytes)?;
        let drive = f32::from_le_bytes(take(&mut bytes)?);
        if drive != -1. && !(0.0..=32.).contains(&drive) {
            return None;
        }
        p.landings.cuts.push(Landing { x, z, u, v, drive });
    }
    for _ in 0..runs {
        let [x, z, u, v] = frame(&mut bytes)?;
        let len = f32::from_le_bytes(take(&mut bytes)?);
        let blend = f32::from_le_bytes(take(&mut bytes)?);
        let shift = f32::from_le_bytes(take(&mut bytes)?);
        if !(0.0..=4000.).contains(&len)
            || !(0.0..=len).contains(&blend)
            || !(0.0..=16.).contains(&shift)
        {
            return None;
        }
        p.returns.runs.push(Return {
            x,
            z,
            u,
            v,
            len,
            blend,
            shift,
        });
    }
    for _ in 0..aprons {
        let cell = u32::from_le_bytes(take(&mut bytes)?);
        let bits = u32::from_le_bytes(take(&mut bytes)?);
        if cell as usize >= p.class.len() || p.landings.aprons.last().is_some_and(|a| a.0 >= cell) {
            return None;
        }
        p.landings.aprons.push((cell, bits));
    }
    for (lo, hi) in p.lows.iter_mut().zip(&mut p.highs) {
        *lo = (*lo).min(i16::from_le_bytes(take(&mut bytes)?));
        *hi = (*hi).max(i16::from_le_bytes(take(&mut bytes)?));
    }
    p.walk_grade.resize(grade, 0);
    let mut last = 0;
    while !bytes.is_empty() {
        let a = u16::from_le_bytes(take(&mut bytes)?) as usize;
        let b = u16::from_le_bytes(take(&mut bytes)?) as usize;
        if a < last || b <= a {
            return None;
        }
        for d in p.walk_grade.get_mut(a..b)? {
            *d = i16::from_le_bytes(take(&mut bytes)?);
            if d.unsigned_abs() > MAX_GRADE {
                return None;
            }
        }
        last = b;
    }
    let mut landings = std::mem::take(&mut p.landings);
    let mut returns = std::mem::take(&mut p.returns);
    landings.index(p);
    returns.index(p);
    p.landings = landings;
    p.returns = returns;
    Some(())
}
