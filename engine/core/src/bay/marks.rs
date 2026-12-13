//! San Francisco road markings, crosswalks, and `SFST`/`SFPT` binary overlay decoding (#450, #1499).
//!
//! Isolated on the SF-specific side of the `bay/` seam so Wave 3C (#1505) can extract SF markings
//! out of `core.wasm` into streamed data packs cleanly.

use super::*;

/// Paint and rails on the road, from the street graph (#450, the page's `marks`): lane lines, centre lines, crossings
/// and tracks. The march draws them as lines over the asphalt (page/marks.ts); sector workers only need where they are
/// drawn, for there the bake's own paint and rails (class bits 32 and 64, settled per 50 cm sample from the aerial)
/// are not: they were blocks and bands. Drawn as 10 cm cells here, a line at an angle to the cells was a staircase.
#[derive(Default)]
pub(super) struct Marks {
    pub(super) lines: road::Lines,
    pub(super) covers: Vec<[i32; 4]>,
}

pub(super) const MAX_MARK_BYTES: usize = 128 << 20;

/// Reserve the optional graph without trapping on memory pressure. Leave
/// the staging buffer usable for the smaller coverage file on refusal.
pub fn marks_room(bytes: usize) -> *mut u8 {
    if bytes < 12 || bytes % 4 != 0 || bytes > MAX_MARK_BYTES {
        return std::ptr::null_mut();
    }
    STATE.with(|st| state_with_mut(&st.room, |r| {
        r.clear();
        if r.try_reserve_exact(bytes).is_err() { return std::ptr::null_mut(); }
        r.resize(bytes, 0);
        r.as_mut_ptr()
    }))
}

/// Takes the marks in the room (`room`): little-endian words, `MARK`, how many covered squares and how many segments,
/// then the squares (x0, z0, x1, z1) and the segments (x0, z0, x1, z1, style). Returns the segments, or -1.
pub fn marks() -> i32 {
    load_marks(false)
}

#[derive(Debug, PartialEq)]
pub(super) enum MarkError {
    Invalid,
    Memory,
    Budget,
}

impl From<std::collections::TryReserveError> for MarkError {
    fn from(_: std::collections::TryReserveError) -> Self { Self::Memory }
}

pub fn load_marks(surface_only: bool) -> i32 {
    match decode_marks(STATE.with(|st| std::mem::take(&mut *st.room.borrow_mut())), surface_only) {
        Ok(n) => n,
        // Retain the original bay_marks ABI for legacy workers.
        Err(MarkError::Memory) if surface_only => -2,
        Err(MarkError::Budget) if surface_only => {
            // Do not retain a previous graph's relief on a live replacement.
            STATE.with(|st| state_with_mut(&st.marks, |held| held.lines = road::Lines::default()));
            bump_gen();
            -3
        }
        Err(_) => -1,
    }
}

pub(super) fn decode_marks(bytes: Vec<u8>, surface_only: bool) -> Result<i32, MarkError> {
    use MarkError::Invalid;
    if bytes.len() < 12 || bytes.len() % 4 != 0 || bytes.len() > MAX_MARK_BYTES { return Err(Invalid); }
    let mut w = Vec::new();
    w.try_reserve_exact(bytes.len() / 4)?;
    w.extend(bytes.as_chunks::<4>().0.iter().map(|b| i32::from_le_bytes([b[0], b[1], b[2], b[3]])));
    std::mem::drop(bytes);
    if w[0] != 0x4b52_414d { return Err(Invalid); }
    let nc = usize::try_from(w[1]).map_err(|_| Invalid)?;
    let ns = usize::try_from(w[2]).map_err(|_| Invalid)?;
    let end = nc.checked_mul(4).and_then(|n| n.checked_add(3)).ok_or(Invalid)?;
    if ns.checked_mul(5).and_then(|n| end.checked_add(n)) != Some(w.len()) { return Err(Invalid); }
    let mut covers = Vec::new();
    covers.try_reserve_exact(nc)?;
    covers.extend(w[3..end].as_chunks::<4>().0.iter().map(|c| [c[0], c[1], c[2], c[3]]));
    let lines = road::Lines::index(&w[end..], surface_only)?;
    STATE.with(|st| state_with_mut(&st.marks, |held| {
        // The page already has the coverage from marks-squares.bin. A
        // compact profile packet must not discard it.
        if !surface_only || !covers.is_empty() { held.covers = covers; }
        held.lines = lines;
    }));
    bump_gen();
    Ok(ns as i32)
}

/// Whether the graph's marks are drawn at a column: then the bake's paint and rails are not.
pub(super) fn marked_place(x: i32, z: i32) -> bool {
    STATE.with(|st| state_with_ref(&st.marks, |m| m.covers.iter().any(|c| x >= c[0] && z >= c[1] && x < c[2] && z < c[3])))
}

